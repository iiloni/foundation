import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';

const library = join(import.meta.dirname, 'memory-limit.sh');
// `tail` keeps the last line in memory, and this one is 256 MB long: more than the limit below,
// and harmless should the limit not work.
const [line, keep] = ['head -c 256M /dev/zero', 'tail -n 1 >/dev/null'];
const setup = 'set -euo pipefail; source "$0"; swap_limit=0;';

function environment(extra: Record<string, string> = {}) {
  const env: Record<string, string | undefined> = { ...process.env };
  // Bash reads this file before any script, even with --norc, and it could change PATH.
  delete env.BASH_ENV;
  delete env.GITHUB_ACTIONS;
  delete env.ACME_APP_MEMORY;
  delete env.ACME_APP_MEMORY_SWAP;
  delete env.ACME_DATABASE_MEMORY;
  delete env.ACME_DATABASE_MEMORY_SWAP;
  return { ...env, ...extra };
}

function bash(script: string, extra?: Record<string, string>) {
  // Without --norc, bash may take itself for a remote login and read ~/.bashrc, which can put the
  // real commands before the stand-ins on PATH.
  return spawnSync('bash', ['--norc', '-c', `${setup} ${script}`, library], {
    encoding: 'utf8',
    env: environment(extra),
    timeout: 20_000,
  });
}

// Containers and most CI runners have no systemd that a user can ask for a scope.
function needsScopes(t: TestContext) {
  const probe = ['--user', '--scope', '--quiet', '--slice-inherit', '-p', 'OOMPolicy=continue'];
  if (spawnSync('systemd-run', [...probe, 'true']).status === 0) return true;
  t.skip('requires systemd scopes');
  return false;
}

// A directory of stand-ins for commands, first on the PATH.
function stubs(t: TestContext, commands: Record<string, string>) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'acme-memory-limit-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  for (const [name, script] of Object.entries(commands)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  }
  return { dir, PATH: `${bin}:${process.env.PATH}` };
}

test('runs in a scope with the limit, in the slice it was started from', (t) => {
  if (!needsScopes(t)) return;
  const { stdout, stderr, status } = bash(`
    exec 9</dev/null
    VALUE=kept run_with_memory_limit 256M bash -c '
      group=$(</proc/self/cgroup)
      echo "\${group#0::}" "$(<"/sys/fs/cgroup\${group#0::}/memory.max")" "$VALUE" "$1"
      [[ -e /proc/self/fd/9 ]] || echo "lost a descriptor"
      exit 7
    ' bash 'two words'`);
  const [group = '', limit, ...rest] = stdout.trim().split(' ');
  assert.equal(limit, String(256 * 1024 ** 2));
  assert.deepEqual(rest, ['kept', 'two', 'words']);
  const own = readFileSync('/proc/self/cgroup', 'utf8').trim().replace('0::', '');
  assert.notEqual(group, own);
  // The limit is on a group inside the scope, for the command alone.
  assert.match(group, /\.scope\/run$/);
  assert.equal(group.replace(/[^/]*\/run$/, ''), own.replace(/[^/]*(\/run)?$/, ''));
  assert.equal(stderr, '');
  assert.equal(status, 7);
});

test('ends a run that grows past its limit, and says why', (t) => {
  if (!needsScopes(t)) return;
  // Only `tail` is under the limit, so Linux has nothing else to end.
  const { stderr, status } = bash(`${line} | run_with_memory_limit 64M ${keep}`);
  assert.equal(status, 137);
  assert.match(stderr, /reached its limit of 64M of memory, so Linux ended 1 of its processes/);
});

test('says why whichever processes of the run Linux ends', (t) => {
  if (!needsScopes(t)) return;
  // Linux often ends a second process before it has the memory of the first back. Any of these may
  // be it, so the count varies.
  for (let i = 0; i < 5; i++) {
    const { stderr, status } = bash(`run_with_memory_limit 64M bash -c '${line} | ${keep}'`);
    assert.equal(status, 137);
    assert.match(
      stderr,
      /reached its limit of 64M of memory, so Linux ended [1-4] of its processes/,
    );
  }
});

test('does not blame its own limit for what another one ended', (t) => {
  if (!needsScopes(t)) return;
  // The smaller limit is on a group inside the run, which counts for it as one around it would.
  const { stderr, status } = bash(`${line} | run_with_memory_limit 512M bash -c '
    group=$(</proc/self/cgroup)
    group=/sys/fs/cgroup\${group#0::}
    mkdir "$group/inner"
    echo "$$" >"$group/inner/cgroup.procs"
    echo +memory >"$group/cgroup.subtree_control"
    echo 64M >"$group/inner/memory.max"
    { echo 0 >"$group/inner/memory.swap.max"; } 2>/dev/null
    exec ${keep}
  '`);
  assert.match(
    stderr,
    /Linux ended 1 of the processes of this run .* not because of its own limit of 512M/,
  );
  assert.doesNotMatch(stderr, /reached its limit/);
  assert.equal(status, 137);
});

test('leaves what looks like a variable in the command alone', (t) => {
  if (!needsScopes(t)) return;
  const { stdout } = bash(`run_with_memory_limit 64M echo '$HOME' '\${HOME}' 'a$$b'`);
  assert.equal(stdout, `$HOME \${HOME} a$$b\n`);
});

test('stops with what it was started from, whatever that is called', async (t) => {
  if (!needsScopes(t)) return;
  const unit = `acme\\x2dtest-${process.pid}.scope`;
  const script = `${setup} run_with_memory_limit 64M bash -c 'echo started; exec sleep 20'`;
  const args = ['--user', '--scope', '--quiet', '--collect', `--unit=${unit}`];
  const child = spawn('systemd-run', [...args, 'bash', '--norc', '-c', script, library], {
    env: environment(),
  });
  // Only once the run is gone too, as it has the same output.
  const closed = once(child, 'close');
  await once(child.stdout, 'data');
  const stopped = Date.now();
  assert.equal(spawnSync('systemctl', ['--user', 'stop', unit]).status, 0);
  await closed;
  assert.ok(Date.now() - stopped < 15_000, 'the run went on without it');
});

// Pages of 4 KB.
const getconf = (gb: number) => `[ "$1" = PAGE_SIZE ] && echo 4096 || echo ${(gb * 1024 ** 2) / 4}`;

test('gives Node the heap it has without a limit', (t) => {
  const big = stubs(t, { getconf: getconf(15) }).PATH;
  const small = stubs(t, { getconf: getconf(14) }).PATH;
  const show = `node_options ''; node_options '--no-warnings'`;
  const heap = '--max-old-space-size=4096';
  assert.equal(bash(show, { PATH: big }).stdout, `${heap}\n${heap} --no-warnings\n`);
  assert.equal(bash(show, { PATH: small }).stdout, '\n--no-warnings\n');
  const onGitHub = { PATH: big, GITHUB_ACTIONS: 'true' };
  assert.equal(bash(show, onGitHub).stdout, '\n--no-warnings\n');
  if (!needsScopes(t)) return;
  const size = `'console.log(require("v8").getHeapStatistics().heap_size_limit / 1024 ** 2)'`;
  const heapWith = (NODE_OPTIONS: string) =>
    Number(bash(`run_with_memory_limit 1G node -e ${size}`, { PATH: big, NODE_OPTIONS }).stdout);
  assert.ok(heapWith('') >= 4096);
  // What is set already wins.
  assert.ok(heapWith('--max-old-space-size=512') < 1024);
});

test('Ctrl+C ends the run', async (t) => {
  if (!needsScopes(t)) return;
  const script = `${setup} run_with_memory_limit 64M bash -c 'echo started; exec sleep 30'; echo on`;
  const child = spawn('bash', ['--norc', '-c', script, library], {
    detached: true,
    env: environment(),
  });
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  const closed = once(child, 'close');
  await once(child.stdout, 'data');
  assert.ok(child.pid);
  // A terminal sends it to the entire foreground process group.
  process.kill(-child.pid, 'SIGINT');
  const [code, signal] = await closed;
  assert.ok(code === 130 || signal === 'SIGINT');
  assert.equal(output, 'started\n');
});

test('keeps the limit where systemd-run is too old for an option', (t) => {
  const { PATH } = stubs(t, {
    'systemd-run': `case "$*" in *--expand-environment*) exit 1 ;; esac
[ "$1" = --help ] || echo "asked for a scope"`,
  });
  // The first one, which tries whether it works, is not shown.
  const { stdout, stderr } = bash('run_with_memory_limit 64M true', { PATH });
  assert.deepEqual([stdout, stderr], ['asked for a scope\n', '']);
});

// Linux may count a process that just ended for a moment longer, and refuses the limit until then.
// These leave one that is still there, which it refuses in the same way.
for (const [name, seconds, limited] of [
  ['waits until Linux lets it set the limit', 0.3, true],
  ['runs without a limit, and says why, where Linux refuses one', 15, false],
] as const) {
  test(name, (t) => {
    if (!needsScopes(t)) return;
    const { PATH } = stubs(t, {
      mkdir: `sleep ${seconds} >/dev/null 2>&1 &\nPATH=\${PATH#*:} exec mkdir "$@"`,
    });
    const run = bash(
      `run_with_memory_limit 64M bash -c '
        group=$(</proc/self/cgroup)
        cat "/sys/fs/cgroup\${group#0::}/memory.max" 2>/dev/null
        exit 7
      '`,
      { PATH },
    );
    assert.equal(run.stdout === `${64 * 1024 ** 2}\n`, limited);
    assert.match(
      run.stderr,
      limited ? /^$/ : /^This run has no memory limit, as Linux refused .* busy\n$/,
    );
    assert.equal(run.status, 7);
  });
}

const withoutLimit = `VALUE=kept run_with_memory_limit 64M sh -c 'echo "$VALUE"; exit 7'`;

test('runs without a limit where systemd-run fails, and says why if systemd is there', (t) => {
  const { PATH } = stubs(t, { 'systemd-run': 'printf "no bus\\nat all\\n" >&2; exit 1' });
  const run = bash(withoutLimit, { PATH });
  const said = 'This run has no memory limit, as systemd-run failed: no bus at all\n';
  const expected = existsSync('/run/systemd/system') ? said : '';
  assert.deepEqual([run.stdout, run.stderr, run.status], ['kept\n', expected, 7]);
});

test('runs without a limit on GitHub, and says nothing', (t) => {
  const { PATH } = stubs(t, { 'systemd-run': 'echo "asked for a scope"' });
  const run = bash(withoutLimit, { GITHUB_ACTIONS: 'true', PATH });
  assert.deepEqual([run.stdout, run.stderr, run.status], ['kept\n', '', 7]);
});

test('runs without a limit where there is no systemd-run, and says nothing', (t) => {
  const { dir } = stubs(t, {});
  const PATH = join(dir, 'bin');
  for (const name of ['bash', 'sh', 'cut', 'getconf']) {
    const path = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
    symlinkSync(path, join(PATH, name));
  }
  const run = bash(withoutLimit, { PATH });
  assert.deepEqual([run.stdout, run.stderr, run.status], ['kept\n', '', 7]);
});

test('gives Compose limits for the containers, except on GitHub', () => {
  const names = ['APP_MEMORY', 'APP_MEMORY_SWAP', 'DATABASE_MEMORY', 'DATABASE_MEMORY_SWAP'];
  const show = `printenv ${names.map((name) => `ACME_${name}`).join(' ')} || true`;
  assert.match(bash(show).stdout, /^(\d+g\n){4}$/);
  assert.equal(bash(show, { GITHUB_ACTIONS: 'true' }).stdout, '');
});

// Stands in for `docker compose` and `docker`. The container's counts are in $STATE: how many of its
// processes were ended, and how often it reached its limit. `run` changes them to $AFTER. "gone" is
// for a container that Linux ended, "stopped" for one that someone stopped, and "unreadable" for
// one that is still there.
const docker = `case "$*" in
  *'printenv NODE_OPTIONS') [ -n "$SET" ] && echo "$SET" ;;
  *memory.events*) case $(cat "$STATE") in gone|stopped|unreadable) exit 1 ;; *) cat "$STATE" ;; esac ;;
  *'ps -aq app') echo id ;;
  inspect*) case $(cat "$STATE") in
    gone) echo false true 137 ;; stopped) echo false true 143 ;; *) echo true true 0 ;;
  esac ;;
  *) echo "$*"; echo "$AFTER" >"$STATE"; exit "$STATUS" ;;
esac`;

for (const [name, before, after, status, expected] of [
  ['a run that passes', '0 0', '1 1', 0, /^$/],
  ['a failure of its own', '2 1', '2 1', 3, /^$/],
  ['a process ended by the limit', '2 1', '3 2', 137, /^The app's container reached its limit of /],
  [
    'a process ended for another reason',
    '2 1',
    '3 1',
    137,
    /^Linux ended .* not because of its limit of 10 GB: the machine ran out/,
  ],
  ['a container that was made anew', '2 1', '0 0', 1, /^$/],
  ['a process ended in a new container', '2 1', '1 1', 137, /reached its limit of/],
  ['a container that someone stopped', '2 1', 'stopped', 143, /^$/],
  ['no count from before the run', 'unreadable', '3 1', 137, /^$/],
  ['no count from after the run', '2 1', 'unreadable', 137, /^$/],
  [
    'a container that was ended',
    '0 0',
    'gone',
    137,
    /^The app's container stopped; .*\n.* its limit of 10 GB, or the machine ran out/,
  ],
] as const) {
  test(`reports ${name} in the container`, (t) => {
    const { dir, PATH } = stubs(t, { docker, getconf: getconf(14) });
    const STATE = join(dir, 'state');
    writeFileSync(STATE, `${before}\n`);
    const run = bash(`compose=(docker compose); run_in_app -e A=b app pnpm test 'two words'`, {
      PATH,
      STATE,
      AFTER: after,
      STATUS: String(status),
    });
    assert.equal(run.stdout, 'compose exec -T -e A=b app pnpm test two words\n');
    assert.match(run.stderr, expected);
    assert.equal(run.status, status);
  });
}

test('gives Node in the container its heap, and keeps what is set there', (t) => {
  const { dir, PATH } = stubs(t, { docker, getconf: getconf(32) });
  const STATE = join(dir, 'state');
  writeFileSync(STATE, '0 0\n');
  const run = (SET: string) =>
    bash('compose=(docker compose); run_in_app -e A=b app pnpm test', {
      PATH,
      STATE,
      SET,
      AFTER: '0 0',
      STATUS: '0',
    }).stdout;
  const heap = '-e NODE_OPTIONS=--max-old-space-size=4096';
  assert.equal(run(''), `compose exec -T ${heap} -e A=b app pnpm test\n`);
  assert.equal(
    run('--no-warnings'),
    `compose exec -T ${heap} --no-warnings -e A=b app pnpm test\n`,
  );
});

// An app passes 0 after a run in a container that is new.
for (const [counts, expected] of [
  ['0 0', /^$/],
  ['1 1', /reached its limit of/],
  ['1 0', /not because of its limit of/],
] as const) {
  test(`explains counts of ${counts} in a new container`, (t) => {
    const { dir, PATH } = stubs(t, { docker });
    const STATE = join(dir, 'state');
    writeFileSync(STATE, `${counts}\n`);
    const run = bash('compose=(docker compose); explain_app_memory 0', { PATH, STATE });
    assert.match(run.stderr, expected);
    assert.equal(run.status, 0);
  });
}
