import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { describe, type TestContext, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const library = join(import.meta.dirname, 'android-device.sh');

// How long the script may take in a test, in milliseconds. One that hangs fails its test.
const limit = 40_000;

// Logs each call with the device it goes to, and never reaches a real one.
const fakeAdb = `#!/usr/bin/env bash
# Bash ignores a SIGINT that comes just as the command it waits for ends normally. The real adb
# always dies of one, so this has to as well.
trap 'trap - INT; kill -INT $$' INT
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
# Raises what the fake ss reports to each number in the file "sends". Two calls of ss after each
# change mean that the script has read it and said so.
send() {
  local sent
  echo $$ >"$FAKE_ADB/pid"
  # Whatever followed an earlier install has to end first.
  [[ $kind == fast ]] || sleep 1
  cat "$FAKE_ADB/equal-$kind" >&2 2>/dev/null
  asked; asked
  for sent in $(cat "$FAKE_ADB/sends-$kind" 2>/dev/null || cat "$FAKE_ADB/sends"); do
    echo "$sent" >"$FAKE_ADB/acked"
    asked; asked
  done
}
asked() {
  local try
  rm -f "$FAKE_ADB/asked"
  for ((try = 0; try < 500; try++)); do
    [[ ! -e "$FAKE_ADB/asked" ]] || return 0
    sleep 0.02
  done
  exit 65
}
case "$1 $2" in
  "devices -l" | "devices ") cat "$FAKE_ADB/devices" ;;
  "help ") cat "$FAKE_ADB/help" 2>/dev/null || echo "--fastdeploy: use fast deploy" ;;
  "emu avd") [[ ! -e "$FAKE_ADB/console" ]] || { cat "$FAKE_ADB/console"; exit 0; }; printf 'pixel_api36\\r\\nOK\\r\\n' ;;
  "install -r")
    [[ $* == *fastdeploy* ]] && kind=fast || kind=full
    [[ ! -e "$FAKE_ADB/sends" ]] || send
    [[ ! -e "$FAKE_ADB/interrupted-$kind" ]] || kill -INT $$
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

// Two connections of adb's server, as `ss` prints them, and with the file "dead" one that adb closed.
// Linux drops that one once the app is being sent.
const fakeSs = `#!/usr/bin/env bash
case "$*" in
  "-tniH state established dst $ANDROID_SERIAL") all='' ;;
  "-tniH dst $ANDROID_SERIAL") all=1 ;;
  *) exit 64 ;;
esac
touch "$FAKE_ADB/asked"
acked=$(cat "$FAKE_ADB/acked" 2>/dev/null || echo 0)
if [[ $all && -e "$FAKE_ADB/dead" && $acked == 0 ]]; then
  echo "FIN-WAIT-1 0 9000 192.0.2.1:39999 $ANDROID_SERIAL"
  echo "	 cubic rto:204 bytes_sent:99999999 bytes_acked:30000000 bytes_received:50"
fi
for bytes in 1000 $((acked + 1)); do
  # With a state asked for, it leaves out that column.
  echo "\${all:+ESTAB }0 0 192.0.2.1:40000 $ANDROID_SERIAL"
  echo "	 cubic rto:204 bytes_sent:99999999 bytes_acked:$bytes bytes_received:50"
done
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
  write('ss', fakeSs);
  for (const name of ['adb', 'pnpm', 'ss']) chmodSync(join(dir, name), 0o755);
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
      timeout: limit,
      killSignal: 'SIGKILL',
    });
    assert.ifError(result.error);
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  async function runOnTerminal(
    t: TestContext,
    body: string,
    { target = '', extra }: Omit<Options, 'serial'> = {},
    keys: Iterable<string> = '',
  ) {
    write('dev.sh', script(body));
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
    const [status] = await inTime(once(child, 'close'), () => {
      child.kill('SIGKILL');
      return output;
    });
    return { status, output: output.replaceAll('\r', '') };
  }

  return {
    dir,
    write,
    run,
    log: () =>
      existsSync(join(dir, 'log')) ? readFileSync(join(dir, 'log'), 'utf8').trim().split('\n') : [],
    select: (options?: Options) => run(select, options),
    /** Runs on a terminal of its own, typing one of `keys` each time it asks. */
    selectOnTerminal: (
      t: TestContext,
      keys: Iterable<string> = '',
      options: Omit<Options, 'serial'> = {},
    ) => runOnTerminal(t, select, options, keys),
    runOnTerminal,
    /** Starts it in a process group of its own. */
    start: (body: string, { serial, extra }: Options = {}) =>
      spawn('bash', ['--norc', '-c', script(body)], {
        env: { ...env(serial), ...extra },
        detached: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
  };
}

/** Fails if `done` takes longer than a script may, with what `stop` says after ending it. */
async function inTime<T>(done: Promise<T>, stop: () => string) {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`still running after ${limit / 1000} seconds: ${stop()}`)),
      limit,
    );
  });
  return Promise.race([done, late]).finally(() => clearTimeout(timer));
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

const EVERY = [PHONE, TABLET, NETWORK, EMULATOR];
const NAMES = [
  ['the start of a serial', '192.0.2', '192.0.2.10:5555'],
  ['a serial in another case', 'tablet1', 'TABLET1'],
  ['part of a model', 'fold', '192.0.2.10:5555'],
  ['part of a device name', 'Marb', 'TABLET1'],
  ['a name typed with a space', 'slab one', 'PHONE1'],
] as const;

for (const [name, options, serial] of [
  ['a whole serial', { target: 'PHONE1' }, 'PHONE1'],
  ['a whole address', { target: '192.0.2.10:5555' }, '192.0.2.10:5555'],
  ['an emulator, once named', { target: 'emulator-5554' }, 'emulator-5554'],
  ['a whole serial in ANDROID_SERIAL', { serial: 'TABLET1' }, 'TABLET1'],
  ['--target before ANDROID_SERIAL', { target: 'PHONE1', serial: 'TABLET1' }, 'PHONE1'],
] as const) {
  test(`without a terminal, takes ${name}`, (t) => {
    const result = fixture(t, EVERY).select(options);
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stdout,
      new RegExp(`^Using ${serial} \\(\\w+\\)\\.\nselected=${serial}\n$`),
    );
  });
}

for (const [name, target, serial] of NAMES) {
  test(`on a terminal, takes ${name}`, async (t) => {
    for (const options of [{ target }, { extra: { ANDROID_SERIAL: target } }]) {
      const result = await fixture(t, EVERY).selectOnTerminal(t, '', options);
      if (!result) return;
      assert.equal(result.status, 0, result.output);
      assert.match(result.output, new RegExp(`^Using ${serial} .*\nselected=${serial}\n$`));
    }
  });

  test(`without a terminal, refuses ${name}, even of the only device`, (t) => {
    const only = EVERY.filter((device) => device.startsWith(`${serial} `));
    for (const devices of [EVERY, only]) {
      for (const options of [{ target }, { serial: target }]) {
        const { select, log } = fixture(t, devices);
        const result = select(options);
        assert.equal(result.status, 1);
        assert.equal(result.stdout, '');
        assert.ok(
          result.stderr.startsWith(`No connected device has the serial ${target}. `),
          result.stderr,
        );
        assert.match(result.stderr, /^.* pass one whole serial from this list .*:\n/);
        for (const device of devices)
          assert.ok(result.stderr.includes(`\n  ${device.split(' ')[0]} (`), result.stderr);
        assert.deepEqual(log(), [`${'serial' in options ? target : 'none'} devices -l`]);
      }
    }
  });
}

test('without a terminal, a refused name also lists the devices that are not ready', (t) => {
  const result = fixture(t, [PHONE, UNAUTHORIZED]).select({ target: 'locked' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /:\n {2}PHONE1 \(Slab_One\)\n {2}LOCKED1: unauthorized, .*\n$/);
});

test('a whole serial wins over longer ones that start with it', async (t) => {
  const adb = fixture(t, [PHONE.replace('PHONE1', 'PHONE12'), PHONE]);
  assert.match(adb.select({ target: 'PHONE1' }).stdout, /^selected=PHONE1$/m);
  const person = await adb.selectOnTerminal(t, '', { target: 'PHONE1' });
  if (person) assert.match(person.output, /^selected=PHONE1$/m);
});

test('a target that several devices match lists only those', async (t) => {
  const adb = fixture(t, [PHONE, TABLET, NETWORK]);
  const result = await adb.selectOnTerminal(t, '', { target: 'slab' });
  if (!result) return;
  assert.equal(result.status, 1);
  assert.match(result.output, /^slab matches several devices/);
  assert.match(result.output, /\n {2}PHONE1 \(Slab_One\)\n {2}TABLET1 \(Slab_Two\)\n$/);
});

// Not a pattern, nor the middle of a serial, which could be another phone's address.
for (const target of ['missing', '*', '@', 'Slab.One', '2.10', 'emulator-5558']) {
  test(`refuses ${target}, which names no device`, async (t) => {
    const { selectOnTerminal, log } = fixture(t, [NETWORK, EMULATOR]);
    const result = await selectOnTerminal(t, '', { target });
    if (!result) return;
    assert.equal(result.status, 1);
    assert.ok(result.output.startsWith(`No connected device matches ${target}. Connected:\n`));
    assert.match(result.output, / {2}192\.0\.2\.10:5555 \(Fold_Three\)\n {2}emulator-5554 /);
    assert.doesNotMatch(result.output, /selected=/);
    assert.equal(log().length, 1);
  });
}

test('a whole address does not match a longer one', async (t) => {
  const { selectOnTerminal } = fixture(t, [NETWORK]);
  const other = await selectOnTerminal(t, '', { target: '192.0.2.1' });
  if (!other) return;
  assert.equal(other.status, 1);
  const same = await selectOnTerminal(t, '', { target: '192.0.2.10' });
  assert.match(same!.output, /^selected=192\.0\.2\.10:5555$/m);
});

test('an address with a port does not match a longer port', async (t) => {
  const { selectOnTerminal } = fixture(t, [
    NETWORK.replace(':5555', ':55555'),
    NETWORK.replace('192.0.2.10', 'fold.example'),
  ]);
  for (const target of ['192.0.2.10:555', '192.0.2.10:5555', 'fold.example:555']) {
    const result = await selectOnTerminal(t, '', { target });
    if (!result) return;
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /^No connected device matches /);
  }
  const address = await selectOnTerminal(t, '', { target: '192.0.2.10:55555' });
  assert.match(address!.output, /^selected=192\.0\.2\.10:55555$/m);
  const host = await selectOnTerminal(t, '', { target: 'Fold.example:5555' });
  assert.match(host!.output, /^selected=fold\.example:5555$/m);
});

test('a target that an unauthorized device matches too is ambiguous, unlike an offline one', async (t) => {
  const locked = fixture(t, [PHONE, 'PHONE2 unauthorized transport_id:7']);
  const result = await locked.selectOnTerminal(t, '', { target: 'phone' });
  if (!result) return;
  assert.equal(result.status, 1);
  assert.match(
    result.output,
    /^phone matches several devices.*\n {2}PHONE1 .*\n {2}PHONE2: unauth/,
  );
  assert.match(locked.select({ target: 'PHONE1' }).stdout, /^selected=PHONE1$/m);

  const stale = fixture(t, [PHONE, 'PHONE2 offline transport_id:7']);
  const ready = await stale.selectOnTerminal(t, '', { target: 'phone' });
  assert.match(ready!.output, /^selected=PHONE1$/m);
});

test('takes a serial with a space in it', async (t) => {
  const serial = 'adb-ONE (2)._adb-tls-connect._tcp';
  const { select } = fixture(t, [PHONE.replace('PHONE1', serial), TABLET]);
  assert.ok(select({ target: serial }).stdout.endsWith(`selected=${serial}\n`));
  const offline = fixture(t, [`${serial} offline transport_id:7`]);
  assert.ok(offline.select({ target: serial }).stderr.includes(`  ${serial}: offline`));
  const named = await offline.selectOnTerminal(t, '', { target: 'adb-ONE' });
  if (named) assert.ok(named.output.includes(`  ${serial}: offline`));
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
    assert.match(
      result.stderr,
      /^Pass the whole serial of the device to install on with --target or ANDROID_SERIAL\./,
    );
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
        /^Pass the whole serial of the device .* for an agent or without a ter/,
      );
      for (const device of devices)
        assert.ok(result.output.includes(`  ${device.split(' ')[0]} (`));
      assert.deepEqual(adb.log(), [listing]);
    }
    for (const target of ['slab', 'PHONE']) {
      const named = await fixture(t).selectOnTerminal(t, '', { extra, target });
      assert.equal(named!.status, 1, named!.output);
      assert.match(
        named!.output,
        /^No connected device has the serial .*\n {2}PHONE1 \(Slab_One\)\n$/,
      );
    }
    const whole = await fixture(t).selectOnTerminal(t, '', { extra, target: 'PHONE1' });
    assert.deepEqual(whole, { status: 0, output: 'Using PHONE1 (Slab_One).\nselected=PHONE1\n' });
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
  const whole = mixed.select({ target: 'LOCKED1' });
  assert.equal(whole.status, 1);
  assert.equal(whole.stderr, `LOCKED1 is not ready:\n${locked}`);
  assert.ok(mixed.select().stderr.endsWith(`  PHONE1 (Slab_One)\n${locked}${gone}`));

  const picked = await mixed.selectOnTerminal(t);
  if (!picked) return;
  const named = await mixed.selectOnTerminal(t, '', { target: 'locked' });
  assert.deepEqual(named, { status: 1, output: `locked is not ready:\n${locked}` });
  assert.equal(
    picked.output,
    `Not ready:\n${locked}${gone}Using PHONE1 (Slab_One).\nselected=PHONE1\n`,
  );
});

const FAST = 'install -r -t --fastdeploy';
const FULL = 'install -r -t';
const refusal = (code: string) => `adb: failed to install: Failure [${code}: why]\n`;
const REFUSED = refusal('INSTALL_FAILED_UPDATE_INCOMPATIBLE');
const DAMAGED = refusal('INSTALL_PARSE_FAILED_NOT_APK');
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
  ['arrives damaged', { fast: DAMAGED }],
  ['fails for a reason the script does not know', { fast: refusal('INSTALL_FAILED_NEW') }],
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
  ['with an error from both', { fast: DAMAGED, full: REFUSED }],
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

for (const code of [
  'INSTALL_FAILED_UPDATE_INCOMPATIBLE',
  'INSTALL_FAILED_VERSION_DOWNGRADE',
  'INSTALL_FAILED_OLDER_SDK',
]) {
  test(`sends nothing again after ${code}`, (t) => {
    for (const [old, said] of [
      ['old version', /^The new version was NOT installed\. The old version is still .*\n$/],
      [null, /^The app was NOT installed\.\n$/],
    ] as const) {
      const result = install(t, { fast: refusal(code) }, old);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, `${refusal(code)}`);
      assert.match(result.stderr, said);
      assert.deepEqual(result.calls, [FAST]);
    }
  });
}

test('a refusal counts even when adb claims success', (t) => {
  const result = install(t, { silent: '', note: REFUSED });
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout, /launched/);
  assert.match(result.stderr, /^The new version was NOT installed\./);
  assert.deepEqual(result.calls, [FAST]);
});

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

const ADDRESS = '192.0.2.10:5555';
/** Installs an app of 20 MB, while the device confirms the bytes in `sends` one after the other. */
function installing(t: TestContext, sends: number[], files: Record<string, string> = {}) {
  const adb = fixture(t);
  adb.write('app.apk', '');
  truncateSync(join(adb.dir, 'app.apk'), 20_000_000);
  if (sends.length > 0) adb.write('sends', sends.join('\n'));
  for (const [name, text] of Object.entries(files)) adb.write(name, text);
  const tmp = join(adb.dir, 'tmp');
  mkdirSync(tmp);
  return {
    adb,
    tmp,
    // It looks more often than every half second here.
    body: 'sleep() { command sleep 0.05; }\nandroid_install "$FAKE_ADB/app.apk"\necho launched',
    extra: { TMPDIR: tmp },
  };
}
const sending = (total: number, ...percents: number[]) =>
  percents.map((percent) => `Sending the app: ${percent}% of ${total} MB\n`).join('');

describe('says how much of the app has arrived', { skip: process.platform !== 'linux' }, () => {
  // These also show that nothing is left running: it would hold the output open.
  test('in steps of 5%, or of INSTALL_STEP', (t) => {
    const sends = [300_000, 1_500_000, 2_000_001, 9_300_000, 20_000_000];
    for (const [step, percents] of [
      [undefined, [5, 10, 45, 95]],
      ['1', [1, 7, 10, 46, 99]],
    ] as const) {
      const { adb, tmp, body, extra } = installing(t, sends);
      const result = adb.run(body, {
        serial: ADDRESS,
        extra: { ...extra, ...(step ? { INSTALL_STEP: step } : {}) },
      });
      assert.deepEqual(result, {
        status: 0,
        stdout: `${sending(20, ...percents)}Success\nlaunched\n`,
        stderr: '',
      });
      assert.deepEqual(readdirSync(tmp), []);
    }
  });

  test('of only the changes with fast deploy', (t) => {
    const equal = '16000000 bytes are equal out of 19900000 (80.40%)\n';
    const { adb, body, extra } = installing(t, [2_000_001, 3_000_001], { 'equal-fast': equal });
    const result = adb.run(body, { serial: ADDRESS, extra });
    assert.equal(result.stdout, `${sending(4, 50, 75)}Success\n${equal}launched\n`);
    assert.equal(result.stderr, '');
  });

  test('without counting a dead connection to the same device', (t) => {
    const { adb, body, extra } = installing(t, [2_000_001, 10_000_001], { dead: '' });
    const result = adb.run(body, { serial: ADDRESS, extra });
    assert.equal(result.stdout, `${sending(20, 10, 50)}Success\nlaunched\n`);
  });

  test('not when hardly anything has to be sent', (t) => {
    const equal = '19900000 bytes are equal out of 19950000 (99.75%)\n';
    const { adb, body, extra } = installing(t, [90_000], { 'equal-fast': equal });
    const result = adb.run(body, { serial: ADDRESS, extra });
    assert.equal(result.stdout, `Success\n${equal}launched\n`);
  });

  test('in both installs, and keeps the errors and exit status of one that fails', (t) => {
    // What the first install sent does not count in the second.
    const { adb, tmp, body, extra } = installing(t, [10_000_001, 14_000_001], {
      fast: DAMAGED,
      full: REFUSED,
      'sends-full': '18100001',
      'installed.apk': 'old version',
    });
    const result = adb.run(body, { serial: ADDRESS, extra });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, `${sending(20, 50, 70)}${DAMAGED}${sending(20, 20)}`);
    assert.match(
      result.stderr,
      /^Could not confirm .*\nadb: failed to install: .*\nThe new version was NOT installed\./,
    );
    assert.deepEqual(readdirSync(tmp), []);
  });

  test('on one line in a terminal', async (t) => {
    const { adb, body, extra } = installing(t, [2_000_001, 5_200_001]);
    const result = await adb.runOnTerminal(t, body, {
      extra: { ...extra, ANDROID_SERIAL: ADDRESS },
    });
    if (!result) return;
    assert.equal(result.status, 0, result.output);
    assert.equal(
      result.output,
      `${sending(20, 10)}\x1b[A\x1b[K${sending(20, 26)}Success\nlaunched\n`,
    );
  });

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    test(`until ${signal} stops it, along with adb`, async (t) => {
      const { adb, tmp, body, extra } = installing(t, [2_000_001, ...Array(400).fill(3_000_001)]);
      const child = adb.start(body, { serial: ADDRESS, extra });
      let output = '';
      child.stdout.on('data', (chunk) => {
        // A terminal, and the review page, send it to every process of the script.
        if (!output) process.kill(-child.pid!, signal);
        output += chunk;
      });
      const [, by] = await inTime(once(child, 'close'), () => {
        process.kill(-child.pid!, 'SIGKILL');
        return output;
      });
      assert.equal(by, signal);
      assert.equal(output, sending(20, 10));
      const command = `/proc/${readFileSync(join(adb.dir, 'pid'), 'utf8').trim()}/cmdline`;
      const adbRuns = () => {
        try {
          // Empty once it has exited, until its parent collects it.
          return readFileSync(command, 'utf8') !== '';
        } catch (error) {
          // Gone, perhaps between opening and reading the file.
          if (['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? ''))
            return false;
          throw error;
        }
      };
      for (let i = 0; i < 100 && adbRuns(); i++) await delay(50);
      assert.ok(!adbRuns(), 'adb still runs');
      assert.deepEqual(readdirSync(tmp), []);
    });
  }
});

for (const [name, serial, before] of [
  ['over USB', 'PHONE1', ''],
  ['on a local emulator', 'emulator-5554', ''],
  ['without ss', ADDRESS, 'command() { [[ $2 != ss ]] && builtin command "$@"; }\n'],
  ['when ss fails', ADDRESS, 'ss() { echo broken >&2; return 1; }\n'],
] as const) {
  test(`installs without progress ${name}`, (t) => {
    const { adb, tmp, extra } = installing(t, []);
    const result = adb.run(`${before}android_install "$FAKE_ADB/app.apk"`, { serial, extra });
    assert.deepEqual(result, { status: 0, stdout: 'Success\n', stderr: '' });
    assert.ok(serial === ADDRESS || !existsSync(join(adb.dir, 'asked')));
    assert.deepEqual(readdirSync(tmp), []);
  });
}

// Ctrl+C can reach adb a moment before the script, and bash then drops the script's own.
for (const [name, serial] of [
  ['on the network', ADDRESS],
  ['over USB', 'PHONE1'],
] as const) {
  for (const [kind, files, installs] of [
    ['first', { 'interrupted-fast': '' }, 1],
    ['second', { fast: DAMAGED, 'interrupted-full': '' }, 2],
  ] as const) {
    test(`stops when SIGINT ended only adb, in the ${kind} install ${name}`, async (t) => {
      const { adb, tmp, body, extra } = installing(t, [], files);
      const child = adb.start(body, { serial, extra });
      let output = '';
      child.stdout.on('data', (chunk) => {
        output += chunk;
      });
      const [, by] = await inTime(once(child, 'close'), () => {
        process.kill(-child.pid!, 'SIGKILL');
        return output;
      });
      assert.equal(by, 'SIGINT');
      assert.equal(output, kind === 'first' ? '' : DAMAGED);
      // Nor does it ask the device anything afterwards.
      assert.equal(adb.log().length, installs);
      assert.deepEqual(readdirSync(tmp), []);
    });
  }
}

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

// Stands in for the emulator, under the name its process has. `$FAKE/proc` lists it, so that the
// script sees no real one.
const fakeEmulator = `#!/usr/bin/env bash
echo "$*" >>"$FAKE/started"
[[ ! -e "$FAKE/broken" ]] || { echo "no luck today"; exit 1; }
if [[ -e "$FAKE/grows" ]]; then head -c 256M /dev/zero | tail -n 1 >/dev/null; exit 137; fi
[[ ! -e "$FAKE/slow" ]] || sleep 1.5
ln -s "/proc/$$" "$FAKE/proc/$$"
qemu="$ANDROID_HOME/emulator/qemu/linux-x86_64/qemu-system-x86_64-headless"
exec -a "$qemu" bash -c 'trap "[[ ! -e \\$FAKE/lingers ]] || sleep 2; exit 0" TERM; while :; do sleep 0.1; done' "$@"
`;

// Answers for the emulator that was started last, and logs each call.
const fakeEmulatorAdb = `#!/usr/bin/env bash
echo "$*" >>"$FAKE/adb-log"
case "$*" in
  devices) printf 'List of devices attached\\nPHONE1\\tdevice\\n'; cat "$FAKE/devices" 2>/dev/null ;;
  "-s emulator-"*" emu avd name") tail -n 1 "$FAKE/started" | cut -d' ' -f2; echo OK ;;
  "-s emulator-"*" shell getprop sys.boot_completed") echo 1 ;;
esac
exit 0
`;

type Checkout = { root: string; home: string };

// A host of its own: its checkouts, turns, memory, processes and Android SDK.
function emulatorFixture(t: TestContext) {
  if (!existsSync('/proc/locks') || spawnSync('setpriv', ['--version']).error) {
    t.skip('requires Linux and util-linux');
    return null;
  }
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'acme-emulator-')));
  const at = (...path: string[]) => join(dir, ...path);
  for (const path of ['bin', 'proc', 'turns', 'cache', 'sdk/emulator']) {
    mkdirSync(at(path), { recursive: true });
  }
  mkdirSync(at('sdk/system-images/android-36/google_apis/x86_64'), { recursive: true });
  writeFileSync(at('sdk/emulator/emulator'), fakeEmulator, { mode: 0o755 });
  writeFileSync(at('bin/adb'), fakeEmulatorAdb, { mode: 0o755 });
  const setFree = (gb: number) =>
    writeFileSync(
      at('meminfo'),
      `MemTotal: ${32 * 1024 ** 2} kB\nMemAvailable: ${gb * 1024 ** 2} kB\nSwapFree: ${4 * 1024 ** 2} kB\n`,
    );
  setFree(20);

  const env: Record<string, string | undefined> = {
    ...process.env,
    PATH: `${at('bin')}${delimiter}${process.env.PATH}`,
    FAKE: dir,
    ANDROID_HOME: at('sdk'),
    XDG_CACHE_HOME: at('cache'),
    DEV_TURN_DIR: at('turns'),
  };
  for (const name of ['BASH_ENV', 'ANDROID_SERIAL', 'DEV_RUN_MEMORY_MB', 'GITHUB_ACTIONS']) {
    delete env[name];
  }

  function checkout(name: string): Checkout {
    const root = at(name);
    mkdirSync(join(root, 'scripts'), { recursive: true });
    for (const file of ['android-device.sh', 'turn-queue.sh', 'memory-limit.sh']) {
      copyFileSync(join(import.meta.dirname, file), join(root, 'scripts', file));
    }
    spawnSync('git', ['init', '-q', root]);
    const id = spawnSync('bash', ['-c', 'printf %s "$0" | sha256sum | cut -c 1-10', root]);
    return { root, home: at('cache/acme-emulator', `acme-${id.stdout.toString().trim()}`) };
  }

  // Everything that a test started here, by the variable that only those have.
  const processes = () =>
    readdirSync('/proc').filter((pid) => {
      try {
        return (
          /^\d+$/.test(pid) &&
          readFileSync(join('/proc', pid, 'environ'), 'utf8')
            .split('\0')
            .includes(`FAKE=${dir}`)
        );
      } catch {
        return false; // Another user's, or gone.
      }
    });
  const commands: ReturnType<typeof spawn>[] = [];

  function run({ root }: Checkout, command: string, setup = '') {
    const script = `set -euo pipefail
for file in turn-queue memory-limit android-device; do source "$0/scripts/$file.sh"; done
emulator_proc=$FAKE/proc emulator_kvm=/dev/null meminfo=$FAKE/meminfo memory_poll=1
${setup}
emulator_main "$1"`;
    const child = spawn('bash', ['--norc', '-c', script, root, command], { env });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (chunk) => {
        output += chunk;
      });
    }
    commands.push(child);
    const ended = (event: 'close' | 'exit') =>
      inTime(once(child, event), () => {
        child.kill('SIGKILL');
        return output;
      }).then(([status]) => ({ status: status as number | null, output }));
    const closed = ended('close');
    // A test that failed before it waits for this has said why.
    closed.catch(() => {});
    return {
      closed,
      /** Unlike `closed`, does not wait for what a killed command leaves behind. */
      exited: () => (child.exitCode === null && child.signalCode === null ? ended('exit') : null),
      kill: () => child.kill('SIGTERM'),
      waitFor: (text: string) =>
        until(
          () => output.includes(text),
          () => output,
        ),
    };
  }

  /** Holds a lock of the queue until released, as one of Fetch's runs does. */
  async function hold(path: string) {
    const holder = spawn('flock', [path, 'sh', '-c', 'echo held; cat']);
    commands.push(holder);
    await once(holder.stdout, 'data');
    return () => {
      holder.stdin.end();
      return once(holder, 'close');
    };
  }

  const started = () =>
    existsSync(at('started')) ? readFileSync(at('started'), 'utf8').trim().split('\n') : [];
  const running = () => readdirSync(at('proc')).filter((pid) => existsSync(join('/proc', pid)));
  // Whether nobody has the turn.
  const isFree = () =>
    spawnSync('flock', ['-n', at('turns/fetch-emulator.lock'), 'true']).status === 0;
  t.after(async () => {
    try {
      // One that still waits for the turn would start another emulator, and one may hold it.
      for (const command of commands) command.kill('SIGKILL');
      for (const pid of running()) process.kill(Number(pid), 'SIGKILL');
      await until(isFree, () => 'the turn is still taken');
    } finally {
      await until(
        () => {
          const left = processes();
          for (const pid of left) {
            try {
              process.kill(Number(pid), 'SIGKILL');
            } catch {} // It ended meanwhile.
          }
          return left.length === 0;
        },
        () => `still running: ${processes().join(', ')}`,
      );
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return { dir, at, checkout, run, hold, setFree, started, running, isFree };
}

async function until(done: () => boolean, describe: () => string) {
  const deadline = Date.now() + 20_000;
  while (!done()) {
    assert.ok(Date.now() < deadline, `waited too long: ${describe()}`);
    await delay(50);
  }
}

async function listens(server: Server, port: number) {
  server.listen(port, '127.0.0.1');
  return once(server, 'listening').then(
    () => true,
    () => false,
  );
}

/** Makes the last `start` look like it was `minutes` ago. */
function startedAgo({ home }: Checkout, minutes: number) {
  const time = new Date(Date.now() - minutes * 60_000);
  utimesSync(join(home, 'since'), time, time);
}

describe('this checkout’s own emulator', { concurrency: 4 }, () => {
  test('starts one, keeps it for the next command, and stops it', async (t) => {
    const host = emulatorFixture(t);
    if (!host) return;
    const own = host.checkout('one');
    const first = await host.run(own, 'start').closed;
    assert.equal(first.status, 0, first.output);
    const [, serial] = first.output.match(/^Ready: .* --static --target (emulator-\d+)$/m) ?? [];
    assert.ok(serial, first.output);
    // The shell that started it is gone, and the turn is still taken and signed.
    assert.equal(host.isFree(), false);
    const note = readFileSync(host.at('turns/fetch-emulator.lock'), 'utf8');
    assert.match(note, new RegExp(`^\\d+ emulator in ${own.root} since \\d\\d:\\d\\d\n$`));

    startedAgo(own, 20);
    const second = await host.run(own, 'start').closed;
    assert.equal(second.status, 0, second.output);
    assert.match(second.output, /already running/);
    assert.ok(second.output.includes(`--target ${serial}\n`));
    assert.equal(host.started().length, 1);
    assert.match(host.started()[0] ?? '', /-no-window/);

    const stopped = await host.run(own, 'stop').closed;
    assert.equal(stopped.status, 0, stopped.output);
    assert.match(
      stopped.output,
      /^Stopped the emulator of this checkout\.\n(.*\n)?It ended at .* told to stop\.\n$/,
    );
    assert.deepEqual(host.running(), []);
    assert.equal(existsSync(own.home), false);
    assert.equal(host.isFree(), true);

    // Everything but the look at what is connected names the emulator, and nothing ends the server.
    const calls = readFileSync(host.at('adb-log'), 'utf8').trim().split('\n');
    const others = calls.filter((call) => !call.startsWith(`-s ${serial} `));
    assert.deepEqual(others, ['start-server', 'devices']);
  });

  test('stop leaves the emulator of another checkout alone', async (t) => {
    const host = emulatorFixture(t);
    if (!host) return;
    const own = host.checkout('one');
    assert.equal((await host.run(own, 'start').closed).status, 0);
    const other = await host.run(host.checkout('two'), 'stop').closed;
    assert.deepEqual(other, { status: 0, output: 'No emulator of this checkout is running.\n' });
    assert.equal(host.running().length, 1);
    assert.equal(host.isFree(), false);
    await host.run(own, 'stop').closed;
  });

  test('waits for the line, then the turn, and gives up in the end', async (t) => {
    const host = emulatorFixture(t);
    if (!host) return;
    const releaseTurn = await host.hold(host.at('turns/fetch-emulator.lock'));
    writeFileSync(host.at('turns/fetch-emulator.lock'), '1 e2e in /somewhere since 09:41');
    const own = host.checkout('one');
    const late = await host.run(own, 'start', 'emulator_wait=1').closed;
    assert.equal(late.status, 1);
    assert.match(late.output, /Now: e2e in \/somewhere since 09:41\./);
    assert.match(late.output, /Gave up after waiting/);

    const releaseLine = await host.hold(host.at('turns/fetch-emulator-queue.lock'));
    const waiting = host.run(own, 'start');
    await waiting.waitFor('Waiting for a turn');
    // Not yet first in line, it does not reach for the turn.
    await releaseTurn();
    assert.equal(host.isFree(), true);
    assert.deepEqual(host.started(), []);
    await releaseLine();
    const { status, output } = await waiting.closed;
    assert.equal(status, 0, output);
    // Whoever comes next can stand in line while it runs.
    const line = host.at('turns/fetch-emulator-queue.lock');
    assert.equal(spawnSync('flock', ['-n', line, 'true']).status, 0);
    await host.run(own, 'stop').closed;
  });

  test('waits for an emulator without a turn, and holds up nobody meanwhile', async (t) => {
    const host = emulatorFixture(t);
    if (!host) return;
    const name = '/sdk/emulator/qemu/linux-x86_64/qemu-system-x86_64';
    const script = 'exec -a "$0" bash -c "read -r _" -avd theirs -port 5554';
    const theirs = spawn('bash', ['-c', script, name]);
    t.after(() => theirs.stdin.end());
    symlinkSync(`/proc/${theirs.pid}`, host.at('proc', String(theirs.pid)));
    const own = host.checkout('one');
    const waiting = host.run(own, 'start');
    await waiting.waitFor(`only one may run at a time: theirs (process ${theirs.pid})`);
    await until(host.isFree, () => 'it holds the turn');
    assert.equal(theirs.exitCode, null);
    theirs.stdin.end();
    const { status, output } = await waiting.closed;
    assert.equal(status, 0, output);
    await host.run(own, 'stop').closed;
  });

  test('waits for memory without the turn, then gives up', async (t) => {
    const host = emulatorFixture(t);
    if (!host) return;
    host.setFree(5);
    const own = host.checkout('one');
    const late = await host.run(own, 'start', 'memory_limit=2').closed;
    assert.equal(late.status, 1);
    assert.match(
      late.output,
      /Waiting for memory to run an emulator.* 5120 MB is available and it/,
    );
    assert.match(late.output, /it needs 7168 MB/);
    assert.match(late.output, /Gave up on an emulator/);
    const waiting = host.run(own, 'start');
    await waiting.waitFor('Waiting for memory');
    assert.equal(host.isFree(), true);
    host.setFree(8);
    const { status, output } = await waiting.closed;
    assert.equal(status, 0, output);
    await host.run(own, 'stop').closed;
  });

  test('ends one that nobody asked more time for', async (t) => {
    const host = emulatorFixture(t);
    if (!host) return;
    const own = host.checkout('one');
    await host.run(own, 'start').closed;
    startedAgo(own, 59);
    await delay(2500);
    assert.equal(host.running().length, 1);
    startedAgo(own, 60);
    await until(host.isFree, () => 'the turn is still taken');
    assert.deepEqual(host.running(), []);
    assert.equal(existsSync(join(own.home, 'avd')), false);
    // The next command says what happened, once.
    const { output } = await host.run(own, 'stop').closed;
    assert.match(output, /^No emulator of this checkout is running\.$/m);
    assert.match(output, /^It ended at .* as nobody asked for more time in 60 minutes\.$/m);
    assert.doesNotMatch((await host.run(own, 'stop').closed).output, /It ended/);
  });

  test('gives way after half an hour to whoever waits, and gets no more time then', async (t) => {
    const host = emulatorFixture(t);
    if (!host) return;
    // Linux lists a lock under the process that took it, and in a container not once that is gone.
    const probe = `exec 9>>"$0"; flock -n 9; grep -q ":$(stat -c %i "$0") " /proc/locks`;
    if (spawnSync('bash', ['-c', probe, host.at('probe')]).status !== 0) {
      t.skip('requires /proc/locks to list held locks, which it does not in a container');
      return;
    }
    const [own, other] = [host.checkout('one'), host.checkout('two')];
    await host.run(own, 'start').closed;
    startedAgo(own, 29);
    const waiting = host.run(other, 'start');
    await waiting.waitFor(`Now: emulator in ${own.root}`);
    const again = await host.run(own, 'start').closed;
    assert.match(again.output, /Another checkout is waiting for a turn, so it gets no more time/);
    assert.equal(host.started().length, 1);
    startedAgo(own, 30);
    const { status, output } = await waiting.closed;
    assert.equal(status, 0, output);
    assert.equal(host.started().length, 2);
    const ended = readFileSync(join(own.home, 'ended'), 'utf8');
    assert.match(ended, /as another checkout was waiting for a turn/);
    await host.run(other, 'stop').closed;
  });

  test('ends with its checkout, and leaves nothing behind', async (t) => {
    const host = emulatorFixture(t);
    if (!host) return;
    const own = host.checkout('one');
    const first = await host.run(own, 'start').closed;
    assert.equal(first.status, 0, first.output);
    rmSync(own.root, { recursive: true });
    await until(host.isFree, () => 'the turn is still taken');
    assert.deepEqual(host.running(), []);
    assert.equal(existsSync(own.home), false);
  });

  test('says so when the emulator does not start', async (t) => {
    const host = emulatorFixture(t);
    if (!host) return;
    writeFileSync(host.at('broken'), '');
    const { status, output } = await host.run(host.checkout('one'), 'start').closed;
    assert.equal(status, 1);
    assert.match(output, /by itself\. This is the end of its log\.\n(.*\n)*no luck today\n$/);
    await until(host.isFree, () => 'the turn is still taken');
  });

  test('waits for the process that keeps the emulator, however slow the host is', async (t) => {
    const host = emulatorFixture(t);
    if (!host) return;
    const own = host.checkout('one');
    // Until it runs a program of its own, a new process looks like the shell that started it.
    const slow = 'setsid() { sleep 1; exec setsid "$@"; }';
    const { status, output } = await host.run(own, 'start', slow).closed;
    assert.equal(status, 0, output);
    await host.run(own, 'stop').closed;
  });

  test('waits for that process while it changes from one program to the next', async (t) => {
    const host = emulatorFixture(t);
    if (!host) return;
    // For a moment then, Linux shows no arguments for it.
    const slow = `#!/bin/bash
sleep 0.3
export SCRIPT=$2 PORT=$4 STARTER=$5
exec bash -c 'sleep 1; exec bash "$SCRIPT" keep "$PORT" "$STARTER"'
`;
    writeFileSync(host.at('bin/setsid'), slow, { mode: 0o755 });
    const own = host.checkout('one');
    const { status, output } = await host.run(own, 'start').closed;
    assert.equal(status, 0, output);
    await host.run(own, 'stop').closed;
  });

  test('says so when its memory limit ended the emulator', async (t) => {
    // As the script asks for one: GitHub's runners refuse only --slice-inherit.
    const probe = ['--user', '--scope', '--quiet', '--slice-inherit', '-p', 'OOMPolicy=continue'];
    if (spawnSync('systemd-run', [...probe, 'true']).status !== 0) {
      t.skip('requires systemd scopes');
      return;
    }
    const host = emulatorFixture(t);
    if (!host) return;
    const own = host.checkout('one');
    writeFileSync(host.at('grows'), '');
    const limits = join(own.root, 'scripts/memory-limit.sh');
    const text = readFileSync(limits, 'utf8');
    writeFileSync(limits, `${text}\nswap_limit=0 emulator_memory=64M\n`);
    const { status, output } = await host.run(own, 'start').closed;
    assert.equal(status, 1);
    assert.match(
      output,
      /It ended at .* as it reached its memory limit of 64M\. .* start a new one/,
    );
  });

  test('a start that is killed while it waits holds up nobody', async (t) => {
    const host = emulatorFixture(t);
    if (!host) return;
    const release = await host.hold(host.at('turns/fetch-emulator.lock'));
    const own = host.checkout('one');
    const killed = host.run(own, 'start');
    await killed.waitFor('Waiting for a turn');
    await delay(200);
    killed.kill();
    await killed.closed;
    const line = host.at('turns/fetch-emulator-queue.lock');
    await until(
      () => spawnSync('flock', ['-n', line, 'true']).status === 0,
      () => 'the line is still taken',
    );
    const { status, output } = await host.run(own, 'stop').closed;
    assert.equal(status, 0, output);
    await release();
  });

  test('takes up the emulator of a start that was interrupted', async (t) => {
    const host = emulatorFixture(t);
    if (!host) return;
    writeFileSync(host.at('slow'), '');
    const own = host.checkout('one');
    const interrupted = host.run(own, 'start');
    await interrupted.waitFor('Starting an emulator');
    interrupted.kill();
    await interrupted.closed;
    const { status, output } = await host.run(own, 'start').closed;
    assert.equal(status, 0, output);
    assert.match(output, /already running/);
    assert.equal(host.started().length, 1);
    await host.run(own, 'stop').closed;
  });

  // Each ends the `start` right after it launched the process that is to keep the emulator.
  for (const [moment, setup] of [
    [
      'before it signed for the turn',
      `set -T; trap '[[ $BASH_COMMAND != "printf "*" emulator in "* ]] || kill -KILL $$' DEBUG`,
    ],
    [
      'before that process runs its own program',
      'setsid() { sleep 0.5; kill -KILL $$; sleep 1; exec setsid "$@"; }',
    ],
  ] as const) {
    for (const next of ['start', 'stop']) {
      test(`a start that is killed ${moment} does not hold up the next ${next}`, async (t) => {
        const host = emulatorFixture(t);
        if (!host) return;
        writeFileSync(host.at('slow'), '');
        const own = host.checkout('one');
        const killed = await host.run(own, 'start', setup).closed;
        assert.equal(killed.status, null, killed.output);
        const { status, output } = await host.run(own, next).closed;
        assert.equal(status, 0, output);
        if (next === 'start') {
          assert.equal(host.isFree(), false);
          assert.equal((await host.run(own, 'stop').closed).status, 0);
        }
        await until(host.isFree, () => 'the turn is still taken');
        // Never a second one, also not once the slow process gets to it.
        assert.equal(host.started().length, next === 'start' ? 1 : 0);
        assert.deepEqual(host.running(), []);
      });
    }
  }

  test('a start that is killed just as it begins to wait holds up nobody', async (t) => {
    const host = emulatorFixture(t);
    if (!host) return;
    const release = await host.hold(host.at('turns/fetch-emulator.lock'));
    // Too late to hear that the shell that started it is gone.
    const slow = '#!/usr/bin/env bash\nkill -KILL $PPID\nsleep 0.5\nrm "$0"\nexec setpriv "$@"\n';
    writeFileSync(host.at('bin/setpriv'), slow, { mode: 0o755 });
    const own = host.checkout('one');
    const killed = await host.run(own, 'start').closed;
    assert.equal(killed.status, null, killed.output);
    const line = host.at('turns/fetch-emulator-queue.lock');
    await until(
      () => spawnSync('flock', ['-n', line, 'true']).status === 0,
      () => 'the line is still taken',
    );
    const { status, output } = await host.run(own, 'stop').closed;
    assert.equal(status, 0, output);
    await release();
  });

  test('a start that is killed while it waits for memory does not hold up the next', async (t) => {
    const host = emulatorFixture(t);
    if (!host) return;
    host.setFree(5);
    const own = host.checkout('one');
    const killed = host.run(own, 'start', 'memory_poll=30');
    await killed.waitFor('Waiting for memory');
    await delay(200);
    killed.kill();
    await killed.exited();
    const stopped = await host.run(own, 'stop').closed;
    assert.equal(stopped.status, 0, stopped.output);
    host.setFree(20);
    const { status, output } = await host.run(own, 'start').closed;
    assert.equal(status, 0, output);
    assert.doesNotMatch(output, /Waiting for another start/);
    await host.run(own, 'stop').closed;
  });

  test('ends one whose files were gone before it was known', async (t) => {
    const host = emulatorFixture(t);
    if (!host) return;
    const own = host.checkout('one');
    // The process that keeps it looks again only once the files are gone.
    const limits = join(own.root, 'scripts/memory-limit.sh');
    writeFileSync(limits, `${readFileSync(limits, 'utf8')}\nemulator_poll=3\n`);
    const first = await host.run(own, 'start').closed;
    assert.equal(first.status, 0, first.output);
    rmSync(host.at('cache'), { recursive: true });
    rmSync(own.root, { recursive: true });
    await until(host.isFree, () => 'the turn is still taken');
    assert.deepEqual(host.running(), []);
  });

  test('stops one whose files are gone', async (t) => {
    const host = emulatorFixture(t);
    if (!host) return;
    const own = host.checkout('one');
    const first = await host.run(own, 'start').closed;
    assert.equal(first.status, 0, first.output);
    rmSync(host.at('cache'), { recursive: true });
    const again = await host.run(own, 'start').closed;
    assert.equal(again.status, 0, again.output);
    rmSync(host.at('cache'), { recursive: true });
    const { status, output } = await host.run(own, 'stop').closed;
    assert.equal(status, 0, output);
    assert.deepEqual(host.running(), []);
    assert.equal(host.isFree(), true);
  });

  test('starts a new one while the last is ending', async (t) => {
    const host = emulatorFixture(t);
    if (!host) return;
    writeFileSync(host.at('lingers'), '');
    const own = host.checkout('one');
    await host.run(own, 'start').closed;
    startedAgo(own, 60);
    await until(
      () => existsSync(join(own.home, 'ending')),
      () => 'it is not ending',
    );
    const { status, output } = await host.run(own, 'start').closed;
    assert.equal(status, 0, output);
    assert.match(output, /just ending\.\n(.*\n)*It ended at .* nobody asked for more time/);
    assert.equal(host.started().length, 2);
    await host.run(own, 'stop').closed;
  });

  test('takes a port that nothing else has', async (t) => {
    const host = emulatorFixture(t);
    if (!host) return;
    writeFileSync(host.at('devices'), 'emulator-5554\toffline\n');
    // The first that is free, as other checkouts may run this test too.
    const server = createServer().unref();
    t.after(() => server.close());
    let held = 5557;
    while (!(await listens(server, held))) held += 2;
    const own = host.checkout('one');
    const { output } = await host.run(own, 'start').closed;
    const port = Number(output.match(/--target emulator-(\d+)$/m)?.[1]);
    assert.ok(port > 5554 && port !== held - 1, output);
    await host.run(own, 'stop').closed;
  });
});
