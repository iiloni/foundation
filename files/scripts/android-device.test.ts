import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { type TestContext, test } from 'node:test';

const library = join(import.meta.dirname, 'android-device.sh');

// Logs each call with the device it goes to, and never reaches a real one.
const fakeAdb = `#!/usr/bin/env bash
[[ $1 == help ]] || echo "\${ANDROID_SERIAL:-none} $*" >>"$FAKE_ADB/log"
if [[ $1 != help && -e "$FAKE_ADB/gone" ]]; then
  [[ $1 != install || ! -e "$FAKE_ADB/returns" ]] || rm "$FAKE_ADB/gone"
  echo "adb: device '$ANDROID_SERIAL' not found" >&2
  exit 1
fi
pm() {
  [[ -e "$FAKE_ADB/installed.apk" ]] || return 1
  echo "package:$FAKE_ADB/installed.apk"
}
case "$1 $2" in
  "devices -l" | "devices ") cat "$FAKE_ADB/devices" ;;
  "help ") cat "$FAKE_ADB/help" 2>/dev/null || echo "--fastdeploy: use fast deploy" ;;
  "emu avd") [[ ! -e "$FAKE_ADB/console" ]] || { cat "$FAKE_ADB/console"; exit 0; }; printf 'pixel_api36\\r\\nOK\\r\\n' ;;
  "install -r")
    [[ $* == *fastdeploy* ]] && kind=fast || kind=full
    [[ ! -e "$FAKE_ADB/$kind" ]] || { cat "$FAKE_ADB/$kind" >&2; exit 1; }
    cat "$FAKE_ADB/note" 2>/dev/null
    # Fast deploy can say nothing and succeed when Android refused the app.
    [[ $kind != fast || ! -e "$FAKE_ADB/silent" ]] || exit 0
    cp "\${!#}" "$FAKE_ADB/installed.apk"
    # The connection can drop once the app is there.
    [[ ! -e "$FAKE_ADB/drops" ]] || mv "$FAKE_ADB/drops" "$FAKE_ADB/gone"
    echo Success
    ;;
  "shell pm" | "shell pm "*) eval "\${*:2}" ;;
  "shell cksum") [[ ! -e "$FAKE_ADB/no-cksum" ]] || exit 127; cksum "$3" ;;
  "shell am") cat "$FAKE_ADB/launch" 2>/dev/null || echo Starting ;;
esac
`;

// Stands in for `cap run android --list --json`.
const fakePnpm = `#!/usr/bin/env bash
[[ "$*" == "--dir "*"/apps/web exec cap run android --list --json" ]] || exit 64
cat "$FAKE_ADB/targets"
[[ ! -e "$FAKE_ADB/targets-fail" ]]
`;

const PHONE = 'PHONE1 device usb:1-1 product:one model:Slab_One device:granite transport_id:1';
const TABLET = 'TABLET1 device product:two model:Slab_Two device:marble transport_id:2';
const NETWORK = '192.0.2.10:5555 device product:three model:Fold_Three device:hinge transport_id:3';
const EMULATOR =
  'emulator-5554 device product:sdk_gphone64_x86_64 model:sdk_gphone64_x86_64 device:emu64xa transport_id:4';
const EMULATOR_2 = EMULATOR.replace('5554', '5556');
const REMOTE_EMULATOR = EMULATOR.replace('emulator-5554', '192.0.2.20:5555');
const UNAUTHORIZED = 'LOCKED1 unauthorized usb:1-2 transport_id:5';
const OFFLINE = 'GONE1 offline transport_id:6';

type Options = { target?: string; serial?: string; extra?: Record<string, string> };
const AGENT_VARIABLES = ['AI_AGENT', 'CLAUDECODE', 'CODEX_THREAD_ID', 'ANTIGRAVITY_AGENT'];

function fixture(t: TestContext, devices: string[] = [PHONE]) {
  const dir = mkdtempSync(join(tmpdir(), 'acme-android-device-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name: string, text: string) => writeFileSync(join(dir, name), text);
  write('adb', fakeAdb);
  write('pnpm', fakePnpm);
  for (const name of ['adb', 'pnpm']) chmodSync(join(dir, name), 0o755);
  write('devices', `List of devices attached\n${devices.map((line) => `${line}\n`).join('')}\n`);

  const env = (serial?: string) => {
    const inherited: Record<string, string | undefined> = { ...process.env };
    // Agents often run these tests.
    for (const name of ['ANDROID_SERIAL', ...AGENT_VARIABLES]) delete inherited[name];
    // Bash reads this file before any script, even with --norc, and it could change PATH.
    delete inherited.BASH_ENV;
    return {
      ...inherited,
      // `script` starts its command with this, and bash could read ~/.bashrc there too.
      SHELL: '/bin/sh',
      PATH: `${dir}${delimiter}${process.env.PATH}`,
      FAKE_ADB: dir,
      ...(serial === undefined ? {} : { ANDROID_SERIAL: serial }),
    };
  };
  // Stands in for dev.sh, which runs under the same options.
  const script = (body: string) => `set -euo pipefail\nsource "${library}"\n${body}`;
  const select = 'android_select_device "$1"\necho "selected=$ANDROID_SERIAL"';

  function run(body: string, { target = '', serial, extra }: Options = {}) {
    // Without --norc, bash may take itself for a remote login and read ~/.bashrc, which can put
    // the real adb first on PATH.
    const result = spawnSync('bash', ['--norc', '-c', script(body), 'dev.sh', target], {
      encoding: 'utf8',
      env: { ...env(serial), ...extra },
    });
    assert.ifError(result.error);
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  return {
    dir,
    write,
    run,
    log: () =>
      existsSync(join(dir, 'log')) ? readFileSync(join(dir, 'log'), 'utf8').trim().split('\n') : [],
    select: (options?: Options) => run(select, options),
    /** Runs on a terminal of its own, typing one of `keys` each time it asks. */
    selectOnTerminal: async (
      t: TestContext,
      keys: Iterable<string> = '',
      { target = '', extra }: Omit<Options, 'serial'> = {},
    ) => {
      write('dev.sh', script(select));
      const command = onTerminal(['bash', '--norc', join(dir, 'dev.sh'), target]);
      if (!command) {
        t.skip('requires script or python3 to open a terminal');
        return null;
      }
      const child = spawn(command[0]!, command.slice(1), { env: { ...env(), ...extra } });
      const pending = [...keys];
      let output = '';
      for (const stream of [child.stdout, child.stderr]) {
        stream.on('data', (chunk) => {
          output += chunk;
          if (!output.endsWith(']: ')) return;
          const key = pending.shift();
          assert.ok(key, `asked again: ${output}`);
          child.stdin.write(key);
        });
      }
      const [status] = await once(child, 'close');
      return { status, output: output.replaceAll('\r', '') };
    },
  };
}

// Node cannot open a terminal itself. The apps' containers have `script` but no Python, and the
// development server the reverse.
function onTerminal(command: string[]) {
  if (!spawnSync('script', ['--version']).error) {
    const quoted = command.map((word) => `'${word}'`).join(' ');
    return ['script', '-qec', quoted, '/dev/null'];
  }
  if (spawnSync('python3', ['--version']).error) return null;
  const relay = 'import os, pty, sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))';
  return ['python3', '-c', relay, ...command];
}

const listing = 'none devices -l';

test('never uses an adb that ~/.bashrc puts first', async (t) => {
  const adb = fixture(t);
  const home = fixture(t, [TABLET]);
  home.write('.bashrc', `export PATH="${home.dir}:$PATH" FAKE_ADB="${home.dir}"\n`);
  // With these, bash can take itself for a remote login.
  const extra = { HOME: home.dir, SHLVL: '0', SSH_CLIENT: '192.0.2.1 1 22' };
  const options = { target: 'PHONE1', extra };
  const result = adb.select(options);
  assert.match(result.stdout, /^selected=PHONE1$/m, result.stderr);
  const terminal = await adb.selectOnTerminal(t, '', options);
  if (terminal) assert.match(terminal.output, /^selected=PHONE1$/m);
  assert.deepEqual(home.log(), []);
});

for (const [name, options, serial] of [
  ['a whole serial', { target: 'PHONE1' }, 'PHONE1'],
  ['the start of a serial', { target: '192.0.2' }, '192.0.2.10:5555'],
  ['a serial in another case', { target: 'tablet' }, 'TABLET1'],
  ['part of a model', { target: 'fold' }, '192.0.2.10:5555'],
  ['part of a device name', { target: 'Marb' }, 'TABLET1'],
  ['an emulator, once named', { target: 'emulator-5554' }, 'emulator-5554'],
  ['ANDROID_SERIAL', { serial: 'fold' }, '192.0.2.10:5555'],
  ['--target before ANDROID_SERIAL', { target: 'PHONE1', serial: 'TABLET1' }, 'PHONE1'],
] as const) {
  test(`takes ${name}`, (t) => {
    const result = fixture(t, [PHONE, TABLET, NETWORK, EMULATOR]).select(options);
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stdout,
      new RegExp(`^Using ${serial} \\(\\w+\\)\\.\nselected=${serial}\n$`),
    );
  });
}

test('a whole serial wins over longer ones that start with it', (t) => {
  const result = fixture(t, [PHONE.replace('PHONE1', 'PHONE12'), PHONE]).select({
    target: 'PHONE1',
  });
  assert.match(result.stdout, /^selected=PHONE1$/m);
});

test('a target that several devices match lists only those', (t) => {
  const result = fixture(t, [PHONE, TABLET, NETWORK]).select({ target: 'slab' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^slab matches several devices/);
  assert.match(result.stderr, /\n {2}PHONE1 \(Slab_One\)\n {2}TABLET1 \(Slab_Two\)\n$/);
});

// Not a pattern, nor the middle of a serial, which could be another phone's address.
for (const target of ['missing', '*', '@', 'Slab.One', '2.10', 'emulator-5558']) {
  test(`refuses ${target}, which names no device`, (t) => {
    const { select, log } = fixture(t, [NETWORK, EMULATOR]);
    const result = select({ target });
    assert.equal(result.status, 1);
    assert.ok(result.stderr.startsWith(`No connected device matches ${target}. Connected:\n`));
    assert.match(result.stderr, / {2}192\.0\.2\.10:5555 \(Fold_Three\)\n {2}emulator-5554 /);
    assert.equal(result.stdout, '');
    assert.equal(log().length, 1);
  });
}

test('a whole address does not match a longer one', (t) => {
  const { select } = fixture(t, [NETWORK]);
  assert.equal(select({ target: '192.0.2.1' }).status, 1);
  assert.match(select({ target: '192.0.2.10' }).stdout, /^selected=192\.0\.2\.10:5555$/m);
});

test('an address with a port does not match a longer port', (t) => {
  const { select } = fixture(t, [
    NETWORK.replace(':5555', ':55555'),
    NETWORK.replace('192.0.2.10', 'fold.example'),
  ]);
  for (const target of ['192.0.2.10:555', '192.0.2.10:5555', 'fold.example:555']) {
    const result = select({ target });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /^No connected device matches /);
  }
  assert.match(select({ target: '192.0.2.10:55555' }).stdout, /^selected=192\.0\.2\.10:55555$/m);
  assert.match(select({ target: 'Fold.example:5555' }).stdout, /^selected=fold\.example:5555$/m);
});

test('a target that an unauthorized device matches too is ambiguous, unlike an offline one', (t) => {
  const locked = fixture(t, [PHONE, 'PHONE2 unauthorized transport_id:7']);
  const result = locked.select({ target: 'phone' });
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /^phone matches several devices.*\n {2}PHONE1 .*\n {2}PHONE2: unauth/,
  );
  assert.match(locked.select({ target: 'PHONE1' }).stdout, /^selected=PHONE1$/m);

  const stale = fixture(t, [PHONE, 'PHONE2 offline transport_id:7']);
  assert.match(stale.select({ target: 'phone' }).stdout, /^selected=PHONE1$/m);
});

test('takes a serial with a space in it, and a name typed with one', (t) => {
  const serial = 'adb-ONE (2)._adb-tls-connect._tcp';
  const { select } = fixture(t, [PHONE.replace('PHONE1', serial), TABLET]);
  for (const target of [serial, 'slab one']) {
    assert.ok(select({ target }).stdout.endsWith(`selected=${serial}\n`));
  }
  const offline = fixture(t, [`${serial} offline transport_id:7`]).select({ target: 'adb-ONE' });
  assert.ok(offline.stderr.includes(`  ${serial}: offline`));
});

test('no device is an error that says how to connect one', (t) => {
  for (const options of [{}, { target: 'PHONE1' }]) {
    const result = fixture(t, []).select(options);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^No Android device connected\. .*adb connect/);
  }
});

for (const [name, devices] of [
  ['the only physical device', [PHONE]],
  ['the only emulator', [EMULATOR]],
  ['either of a physical device and an emulator', [PHONE, EMULATOR]],
] as const) {
  test(`without a terminal, never picks ${name}`, (t) => {
    const { select, log } = fixture(t, [...devices]);
    const result = select();
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^Name the device to install on with --target or ANDROID_SERIAL\./);
    for (const device of devices) assert.ok(result.stderr.includes(`  ${device.split(' ')[0]} (`));
    assert.deepEqual(log(), [listing]);
  });
}

for (const [name, devices] of [
  ['alone', [PHONE]],
  ['beside emulators', [EMULATOR, PHONE, REMOTE_EMULATOR]],
] as const) {
  test(`on a terminal, takes the only physical device ${name}`, async (t) => {
    const result = await fixture(t, [...devices]).selectOnTerminal(t);
    if (!result) return;
    assert.deepEqual(result, { status: 0, output: 'Using PHONE1 (Slab_One).\nselected=PHONE1\n' });
  });
}

for (const variable of AGENT_VARIABLES) {
  test(`on a terminal, never picks or asks for an agent with ${variable}`, async (t) => {
    const extra = { [variable]: '1' };
    for (const devices of [[PHONE], [PHONE, TABLET], [EMULATOR]]) {
      const adb = fixture(t, devices);
      const result = await adb.selectOnTerminal(t, '', { extra });
      if (!result) return;
      assert.equal(result.status, 1, result.output);
      assert.match(
        result.output,
        /^Name the device to install on .* for an agent or without a ter/,
      );
      for (const device of devices)
        assert.ok(result.output.includes(`  ${device.split(' ')[0]} (`));
      assert.deepEqual(adb.log(), [listing]);
    }
    const named = await fixture(t).selectOnTerminal(t, '', { extra, target: 'slab' });
    assert.deepEqual(named, { status: 0, output: 'Using PHONE1 (Slab_One).\nselected=PHONE1\n' });
  });
}

test('on a terminal, asks before using even the only emulator', async (t) => {
  const result = await fixture(t, [EMULATOR]).selectOnTerminal(t, '1');
  if (!result) return;
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /1\) emulator-5554 \(sdk_gphone64_x86_64\)\nDevice \[1-1\]: /);
  assert.match(result.output, /^selected=emulator-5554$/m);
});

test('on a terminal, asks which of several, physical devices first, until the answer fits', async (t) => {
  const result = await fixture(t, [EMULATOR, PHONE, EMULATOR_2, TABLET]).selectOnTerminal(t, '92');
  if (!result) return;
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /1\) PHONE1 .*\n {2}2\) TABLET1 .*\n {2}3\) emulator-5554 /);
  assert.match(result.output, /Pick a number from 1 to 4/);
  assert.match(result.output, /^selected=TABLET1$/m);
});

test('on a terminal, asks before using an emulator on the network, whatever its image', async (t) => {
  for (const names of [
    'product:sdk_gtablet_x86_64 model:Tablet device:emu64x',
    'product:sdk_gwear_x86_64 model:Watch device:generic_x86_64',
    'product:vbox86p model:Phone device:vbox86p',
    'product:aosp_cf_x86_64_phone model:Cuttlefish_x86_64_phone device:vsoc_x86_64',
  ]) {
    const devices = [`192.0.2.20:5555 device ${names} transport_id:8`];
    const result = await fixture(t, devices).selectOnTerminal(t, '1');
    if (!result) return;
    assert.match(result.output, /Pick a device:/);
  }
});

test('on a terminal, a key that sends a digit in a sequence picks nothing', async (t) => {
  const result = await fixture(t, [PHONE, TABLET, NETWORK]).selectOnTerminal(t, ['\x1b[3~', '1']);
  if (!result) return;
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /^selected=PHONE1$/m);
});

test('on a terminal, Ctrl+D picks nothing', async (t) => {
  const result = await fixture(t, [PHONE, TABLET]).selectOnTerminal(t, '\x04');
  if (!result) return;
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /No device picked\./);
  assert.doesNotMatch(result.output, /selected=/);
});

test('a device that is not ready is never used, and says why', async (t) => {
  const locked = '  LOCKED1: unauthorized, so accept the debugging prompt on its screen\n';
  const gone = '  GONE1: offline, so reconnect it\n';
  const denied = 'NOACCESS1 no permissions (missing udev rules?); see [http://example.com] usb:1-3';

  const alone = fixture(t, [UNAUTHORIZED, OFFLINE, denied]).select();
  assert.equal(alone.status, 1);
  assert.equal(
    alone.stderr,
    `No Android device is ready:\n${locked}${gone}  NOACCESS1: no permissions\n`,
  );

  const mixed = fixture(t, [UNAUTHORIZED, PHONE, OFFLINE]);
  const named = mixed.select({ target: 'locked' });
  assert.equal(named.status, 1);
  assert.equal(named.stderr, `locked is not ready:\n${locked}`);
  assert.ok(mixed.select().stderr.endsWith(`  PHONE1 (Slab_One)\n${locked}${gone}`));

  const picked = await mixed.selectOnTerminal(t);
  if (!picked) return;
  assert.equal(
    picked.output,
    `Not ready:\n${locked}${gone}Using PHONE1 (Slab_One).\nselected=PHONE1\n`,
  );
});

const FAST = 'install -r -t --fastdeploy';
const FULL = 'install -r -t';
const REFUSED = 'adb: failed to install: Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: why]\n';
/** Installs a new version over an old one. `calls` leaves out the questions about what is there. */
const install = (
  t: TestContext,
  files: Record<string, string> = {},
  old: string | null = 'old version',
) => {
  const adb = fixture(t);
  adb.write('app.apk', 'new version');
  if (old !== null) adb.write('installed.apk', old);
  for (const [name, text] of Object.entries(files)) adb.write(name, text);
  const result = adb.run('android_install "$FAKE_ADB/app.apk"\necho launched', {
    serial: 'PHONE1',
  });
  const log = adb.log();
  for (const call of log) assert.match(call, /^PHONE1 (install -r|shell (pm path|cksum)) /);
  const calls = log.flatMap((call) => call.match(/install -r.*(?= \S+\/app\.apk$)/) ?? []);
  return { ...result, calls };
};

test('installs with fast deploy alone when that works', (t) => {
  for (const old of ['old version', null]) {
    const result = install(t, {}, old);
    assert.equal(result.stdout, 'Success\nlaunched\n');
    assert.equal(result.stderr, '');
    assert.deepEqual(result.calls, [FAST]);
  }
});

test('uses the name that newer versions of adb have for fast deploy', (t) => {
  const result = install(t, { help: '--deprecated-fastdeploy: use fast deploy (temporary)\n' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, ['install -r -t --deprecated-fastdeploy']);
});

test('says so when adb ignored fast deploy', (t) => {
  const note =
    'Fast Deploy is only compatible with devices of API version 24 or higher, ignoring.\n';
  const result = install(t, { note });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Success\nThis version of adb sent the whole app\. Update/);
  assert.deepEqual(result.calls, [FAST]);
});

for (const [name, files] of [
  ['fails', { fast: 'Fast deploy is not supported\n' }],
  ['arrives damaged', { fast: 'Failure [INSTALL_PARSE_FAILED_NOT_APK: why]\n' }],
  ['claims success but leaves the old version', { silent: '' }],
  ['cannot be checked', { 'no-cksum': '' }],
] as const) {
  test(`sends the whole app when fast deploy ${name}`, (t) => {
    const result = install(t, files);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /sending the whole app/);
    assert.match(result.stdout, /launched/);
    assert.deepEqual(result.calls, [FAST, FULL]);
  });
}

for (const [name, files] of [
  ['with a silent fast deploy', { silent: '', full: REFUSED }],
  ['with an error from both', { fast: REFUSED, full: REFUSED }],
] as const) {
  test(`fails when Android refuses the app, ${name}, and never uninstalls`, (t) => {
    const result = install(t, files);
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout, /launched/);
    assert.match(result.stderr, /INSTALL_FAILED_UPDATE_INCOMPATIBLE/);
    assert.match(result.stderr, /NOT installed\. The old version is still .* data is kept/);
    assert.deepEqual(result.calls, [FAST, FULL]);
  });
}

test('mentions no old version when there was none', (t) => {
  const result = install(t, { fast: 'error: closed\n', full: 'error: closed\n' }, null);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /The app was NOT installed\.\n$/);
  assert.doesNotMatch(result.stderr, /old version/);
});

for (const [name, files] of [
  ['the connection drops', { drops: '' }],
  ['the installed app cannot be read', { 'no-cksum': '', full: 'error: closed\n' }],
] as const) {
  test(`says it could not tell what is installed when ${name}`, (t) => {
    for (const old of ['old version', null]) {
      const result = install(t, files, old);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Could not tell whether the new version was installed\..*\n$/);
      assert.doesNotMatch(result.stderr, /old version|NOT installed/);
      assert.deepEqual(result.calls, [FAST, FULL]);
    }
  });
}

test('finds the new version there when the connection comes back', (t) => {
  const result = install(t, { drops: '', returns: '' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /not found\nThe new version is on the device after all\.\n$/);
  assert.match(result.stdout, /launched/);
});

/** What `cap run` is told to use when it lists `ids`. The emulators are called pixel_api36. */
function capTarget(t: TestContext, ids: string[], emulators = [EMULATOR]) {
  const adb = fixture(t, [PHONE, ...emulators]);
  adb.write(
    'targets',
    `${JSON.stringify(ids.map((id) => ({ name: 'Any', api: 'API 36', id })))}\n`,
  );
  const target = (serial = 'emulator-5554') =>
    adb.run('target=$(android_cap_target)\necho "$target"', { serial });
  return { adb, target };
}

test('gives cap run the serial of any device but an emulator, without asking', (t) => {
  const { adb, target } = capTarget(t, []);
  assert.equal(target('192.0.2.10:5555').stdout, '192.0.2.10:5555\n');
  assert.deepEqual(adb.log(), []);
});

test('stops when the serial has a space, which cap run cannot read', (t) => {
  const { adb, target } = capTarget(t, []);
  const result = target('adb-ONE (2)._adb-tls-connect._tcp');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^Live reload can't use adb-ONE \(2\)\..* space .*--static\.\n$/);
  assert.deepEqual(adb.log(), []);
});

test('gives cap run the serial of an emulator it lists by serial, even if two share a name', (t) => {
  const ids = ['PHONE1', 'emulator-5554', 'emulator-5556', 'pixel_api36'];
  const { target } = capTarget(t, ids, [EMULATOR, EMULATOR_2]);
  for (const serial of ['emulator-5554', 'emulator-5556']) {
    assert.equal(target(serial).stdout, `${serial}\n`);
  }
});

test('gives cap run the name of an emulator it lists only by name', (t) => {
  const { adb, target } = capTarget(t, ['PHONE1', 'emulator-55541', 'pixel_api36']);
  const result = target();
  assert.equal(result.stdout, 'pixel_api36\n', result.stderr);

  for (const reply of ['', 'KO: unknown command\r\n']) {
    adb.write('console', reply);
    const nameless = target();
    assert.equal(nameless.status, 1);
    assert.match(nameless.stderr, /Could not read the name of the virtual device on emulator-5554/);
  }
});

test('stops when another emulator may have the only name cap run lists', (t) => {
  const result = capTarget(t, ['pixel_api36'], [EMULATOR, EMULATOR_2]).target();
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /emulator-5554 only as pixel_api36, and another emulator may/);
});

test('stops when cap run lists neither the serial nor the name, or cannot list', (t) => {
  const { adb, target } = capTarget(t, ['PHONE1', 'pixel_api36_two']);
  const unlisted = target();
  assert.equal(unlisted.status, 1);
  assert.match(unlisted.stderr, /emulator-5554 neither by serial nor by its name, pixel_api36\./);

  adb.write('targets', 'no SDK\n');
  adb.write('targets-fail', '');
  const failed = target();
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /^no SDK\nCould not list the devices/);
});

test('forwards a port and opens the dev app on the chosen device', (t) => {
  const adb = fixture(t);
  const options = { serial: 'PHONE1' };
  assert.equal(adb.run('android_forward_port 5173\nandroid_launch', options).stderr, '');
  assert.deepEqual(adb.log(), [
    'PHONE1 reverse tcp:5173 tcp:5173',
    'PHONE1 shell am start -n org.iloni.acme.dev/org.iloni.acme.MainActivity',
  ]);
  // am can print an error and still succeed.
  adb.write('launch', 'Error type 3\n');
  const failed = adb.run('android_launch', options);
  assert.equal(failed.status, 0);
  assert.match(failed.stderr, /Error type 3\nInstalled, but it did not open by itself\./);
});
