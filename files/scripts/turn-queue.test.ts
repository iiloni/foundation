import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

type Env = Record<string, string | undefined>;

const library = join(import.meta.dirname, 'turn-queue.sh');
// Stands in for dev.sh: takes a turn, then holds it until the test sends a line.
const command = `set -euo pipefail
repo_root=$PWD
source "$0"
eval "\${SETUP:-}"
wait_for_turn "\${KIND:-check}"
echo admitted
read -r finish`;

// Each test gets its own repos and slot pool, so it never queues behind (or holds up) real
// runs on the host's shared pool.
function slotFixture(t: TestContext) {
  if (spawnSync('flock', ['--version']).error) {
    t.skip('requires flock');
    return null;
  }
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'acme-turn-queue-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const slots = join(dir, 'slots');
  const repos = new Set<string>();

  function repo(name: string) {
    const root = join(dir, name);
    if (!repos.has(root)) {
      mkdirSync(root);
      const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args]);
      git('init', '-q');
      const author = ['-c', 'user.name=test', '-c', 'user.email=test@example.com'];
      git(...author, 'commit', '-qm', 'fixture', '--allow-empty');
      repos.add(root);
    }
    return root;
  }

  function run(tree: string, env: Env, repoName = 'repo') {
    const root = repo(repoName);
    const path = join(root, tree);
    if (!existsSync(path)) {
      execFileSync('git', ['-C', root, 'worktree', 'add', '-q', '--detach', path]);
    }
    const inherited: Env = { ...process.env };
    delete inherited.ACME_TEST_SLOTS;
    delete inherited.DEV_TEST_SLOTS;
    delete inherited.GITHUB_ACTIONS;
    const child = spawn('bash', ['-c', command, library], {
      cwd: path,
      detached: true,
      env: { ...inherited, DEV_TURN_DIR: slots, DEV_RUN_MEMORY_MB: '0', ...env },
    });
    const closed = once(child, 'close');
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.stdin.end('\n');
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (chunk) => {
        output += chunk;
      });
    }
    return {
      path,
      waitFor: async (message: string) => {
        const deadline = Date.now() + 10000;
        while (!output.includes(message)) {
          assert.ok(
            child.exitCode === null && Date.now() < deadline,
            `expected ${message}, got ${output}`,
          );
          await delay(20);
        }
      },
      output: () => output,
      exited: () => closed,
      interrupt: async () => {
        // A terminal sends Ctrl+C to the entire foreground process group.
        assert.ok(child.pid);
        process.kill(-child.pid, 'SIGINT');
        const [code, signal] = await closed;
        assert.ok(code === 130 || signal === 'SIGINT');
      },
      release: async () => {
        child.stdin.end('\n');
        assert.deepEqual(await closed, [0, null]);
      },
    };
  }

  return { dir, slots, run };
}

type Fixture = NonNullable<ReturnType<typeof slotFixture>>;
type Run = ReturnType<Fixture['run']>;

// Fills the pool from fresh worktrees, then checks the next run waits on the last slot and
// that no slot beyond it exists.
async function fill(fixture: Fixture, slots: number, env: Env) {
  const holders: Run[] = [];
  for (let i = 0; i < slots; i++) {
    const holder = fixture.run(`tree-${i}`, env);
    await holder.waitFor('admitted');
    holders.push(holder);
  }
  const waiting = fixture.run(`tree-${slots}`, env);
  await waiting.waitFor(`Slot ${slots}: check in`);
  assert.doesNotMatch(waiting.output(), /admitted/);
  assert.doesNotMatch(waiting.output(), new RegExp(`Slot ${slots + 1}:`));
  for (const holder of holders) assert.ok(waiting.output().includes(holder.path));
  return { holders, waiting };
}

for (const slots of [1, 2]) {
  test(`admits ${slots} concurrent worktrees and reuses a released slot`, async (t) => {
    const fixture = slotFixture(t);
    if (!fixture) return;
    const { holders, waiting } = await fill(fixture, slots, { ACME_TEST_SLOTS: String(slots) });
    const holder = holders.pop();
    assert.ok(holder);
    if (slots === 2) await holder.interrupt();
    else await holder.release();
    await waiting.waitFor('admitted');
    await waiting.release();
    for (const holder of holders) await holder.release();
  });
}

test('shares one slot pool between separate repos', async (t) => {
  const fixture = slotFixture(t);
  if (!fixture) return;
  const holder = fixture.run('tree', { DEV_TEST_SLOTS: '1' }, 'one');
  await holder.waitFor('admitted');
  const waiting = fixture.run('tree', { DEV_TEST_SLOTS: '1' }, 'two');
  await waiting.waitFor(`Slot 1: check in ${holder.path}`);
  assert.doesNotMatch(waiting.output(), /admitted/);
  await holder.release();
  await waiting.waitFor('admitted');
  await waiting.release();
});

test('admits waiting runs in the order they arrived', async (t) => {
  const fixture = slotFixture(t);
  if (!fixture) return;
  const env = { DEV_TEST_SLOTS: '1' };
  const holder = fixture.run('holder', env);
  await holder.waitFor('admitted');
  const first = fixture.run('first', env);
  await first.waitFor('Waiting for a free dev test slot');
  const second = fixture.run('second', env);
  await second.waitFor('Queued behind earlier runs');
  await holder.release();
  await first.waitFor('admitted');
  await second.waitFor(`Slot 1: check in ${first.path}`);
  assert.doesNotMatch(second.output(), /admitted/);
  await first.release();
  await second.waitFor('admitted');
  await second.release();
});

test('runs one command at a time in a worktree, even with free slots', async (t) => {
  const fixture = slotFixture(t);
  if (!fixture) return;
  const env = { DEV_TEST_SLOTS: '2' };
  const running = fixture.run('tree', env);
  await running.waitFor('admitted');
  const waiting = fixture.run('tree', env);
  await waiting.waitFor(`Waiting for another run in ${running.path}`);
  // Waiting on its own worktree holds no slot, so other worktrees still get in.
  const other = fixture.run('other', env);
  await other.waitFor('admitted');
  assert.doesNotMatch(waiting.output(), /admitted/);
  await running.release();
  await waiting.waitFor('admitted');
  await waiting.release();
  await other.release();
});

test('ACME_TEST_SLOTS takes precedence over DEV_TEST_SLOTS', async (t) => {
  const fixture = slotFixture(t);
  if (!fixture) return;
  const env = { ACME_TEST_SLOTS: '1', DEV_TEST_SLOTS: '2' };
  const { holders, waiting } = await fill(fixture, 1, env);
  await holders[0]?.release();
  await waiting.waitFor('admitted');
  await waiting.release();
});

for (const [env, setting] of [
  [{ DEV_TEST_SLOTS: '0' }, 'DEV_TEST_SLOTS'],
  [{ DEV_TEST_SLOTS: '' }, 'DEV_TEST_SLOTS'],
  [{ ACME_TEST_SLOTS: 'abc', DEV_TEST_SLOTS: '2' }, 'ACME_TEST_SLOTS'],
  [{ ACME_TEST_SLOTS: '1.5' }, 'ACME_TEST_SLOTS'],
] as const) {
  test(`rejects ${JSON.stringify(env)}`, async (t) => {
    const fixture = slotFixture(t);
    if (!fixture) return;
    const run = fixture.run('tree', env);
    assert.deepEqual(await run.exited(), [2, null]);
    assert.match(run.output(), new RegExp(`^${setting} must be a positive integer`, 'm'));
    assert.doesNotMatch(run.output(), /admitted/);
  });
}

const GiB = 1024 ** 3;
for (const [cpus, memory, slots] of [
  [16, 30 * GiB, 4],
  [32, 64 * GiB, 4],
  [12, 24 * GiB, 3],
  [11, 64 * GiB, 1],
  [16, 24 * GiB - 1, 1],
] as const) {
  test(`detects ${slots} slots on ${cpus} threads and ${memory} bytes`, async (t) => {
    const fixture = slotFixture(t);
    if (!fixture) return;
    // Preloaded into the queue's node, so detection sees this host shape.
    const stub = join(fixture.dir, 'host.cjs');
    writeFileSync(
      stub,
      `const os = require('node:os');
os.cpus = () => Array.from({ length: ${cpus} }, () => ({}));
os.totalmem = () => ${memory};
`,
    );
    const env = { NODE_OPTIONS: `--require ${stub}` };
    const { holders, waiting } = await fill(fixture, slots, env);
    for (const holder of holders) await holder.release();
    await waiting.waitFor('admitted');
    await waiting.release();
  });
}

// A made-up machine, whose clock runs fast while a run waits.
function memoryFixture(t: TestContext, totalGb = 32) {
  const fixture = slotFixture(t);
  if (!fixture) return null;
  if (!existsSync('/proc/locks')) {
    t.skip('requires /proc');
    return null;
  }
  const meminfo = join(fixture.dir, 'meminfo');
  const setFree = (gb: number, swapGb = 4) =>
    writeFileSync(
      meminfo,
      `MemTotal: ${totalGb * 1024 ** 2} kB\nMemFree: 1 kB\nMemAvailable: ${gb * 1024 ** 2} kB\nSwapFree: ${swapGb * 1024 ** 2} kB\n`,
    );
  const env = {
    DEV_TEST_SLOTS: '2',
    DEV_RUN_MEMORY_MB: '4096',
    SETUP: `meminfo=${meminfo} memory_limit=1000000; sleep() { command sleep 0.02; }`,
  };
  return { ...fixture, meminfo, setFree, env };
}

// For tests that need the queue to see which slots are held. Linux lists a lock under the process
// that took it, and in a container leaves it out once that process is gone, as `flock` is here.
// The queue itself runs on the host, where every lock is listed.
function heldSlotsFixture(t: TestContext) {
  const fixture = memoryFixture(t);
  if (!fixture) return null;
  const probe = `set -euo pipefail
exec 9>>"$0"
flock -n 9
inode=$(find "$0" -printf %i)
held=$(</proc/locks)
if [[ $held == *":$inode "* ]]; then echo listed; else echo unlisted; fi`;
  const lock = join(fixture.dir, 'probe.lock');
  if (execFileSync('bash', ['-c', probe, lock], { encoding: 'utf8' }) === 'unlisted\n') {
    t.skip('requires /proc/locks to list held locks, which it does not in a container');
    return null;
  }
  return fixture;
}

test('waits for memory outside the queue, and says so once', async (t) => {
  const fixture = memoryFixture(t);
  if (!fixture) return;
  const { setFree, env } = fixture;
  setFree(3);
  const waiting = fixture.run('tree', { ...env, SETUP: `memory_remind=1000000; ${env.SETUP}` });
  await waiting.waitFor('Waiting for memory to run check');
  assert.match(waiting.output(), /3072 MB is available and it needs 4096 MB\./);
  // It holds neither the gate nor a slot, so a run that needs no memory passes it.
  const other = fixture.run('other', { DEV_TEST_SLOTS: '1' });
  await other.waitFor('admitted');
  await other.release();
  assert.doesNotMatch(waiting.output(), /admitted/);
  setFree(5);
  await waiting.waitFor('admitted');
  assert.equal(waiting.output().match(/Waiting for memory/g)?.length, 1);
  await waiting.release();
});

test('reminds while it waits for memory, then gives up', async (t) => {
  const fixture = memoryFixture(t);
  if (!fixture) return;
  const { setFree, env } = fixture;
  setFree(1);
  const run = fixture.run('tree', {
    ...env,
    SETUP: `${env.SETUP}; memory_remind=60 memory_limit=120`,
  });
  assert.deepEqual(await run.exited(), [1, null]);
  assert.equal(run.output().match(/Waiting for memory/g)?.length, 2);
  assert.match(run.output(), /Gave up on check after waiting 2 minutes for memory: 1024 MB/);
  assert.match(run.output(), /DEV_RUN_MEMORY_MB/);
  assert.doesNotMatch(run.output(), /admitted/);
});

// Makes the slot's holder look like it started `seconds` ago.
function startedAgo(fixture: Fixture, slot: number, seconds: number) {
  const time = new Date(Date.now() - seconds * 1000);
  utimesSync(join(fixture.slots, `slot-${slot}.lock`), time, time);
}

test('sets less aside for a run the older it is', async (t) => {
  const fixture = heldSlotsFixture(t);
  if (!fixture) return;
  const env = { ...fixture.env, SETUP: `${fixture.env.SETUP}; memory_remind=5` };
  fixture.setFree(20);
  const holder = fixture.run('holder', env);
  await holder.waitFor('admitted');
  fixture.setFree(1);
  startedAgo(fixture, 1, 90);
  const waiting = fixture.run('tree', env);
  // Half of its 4096 MB, or a little less by the time the other looks.
  await waiting.waitFor(', as 1 just started.');
  const needed = Number(waiting.output().match(/it needs (\d+) MB, as 1/)?.[1]);
  assert.ok(needed <= 6144 && needed > 5600, `asked for ${needed} MB`);
  // The clock of a run that seems to start later must not raise it above the whole need.
  startedAgo(fixture, 1, -600);
  await waiting.waitFor('it needs 8192 MB, as 1 just started.');
  startedAgo(fixture, 1, 181);
  await waiting.waitFor('it needs 4096 MB.');
  fixture.setFree(5);
  await waiting.waitFor('admitted');
  await waiting.release();
  await holder.release();
});

test('does not take a lock on another device for a held slot', async (t) => {
  const fixture = heldSlotsFixture(t);
  if (!fixture) return;
  const { env } = fixture;
  fixture.setFree(20);
  const holder = fixture.run('holder', env);
  await holder.waitFor('admitted');
  fixture.setFree(5);
  // With the device of another file system, the holder's lock is one that only shares its inode.
  const elsewhere = `${env.SETUP}; lock_device() { printf ' ff:ff'; }`;
  const other = fixture.run('other', { ...env, SETUP: elsewhere });
  await other.waitFor('admitted');
  await other.release();
  // Where the device is unknown, the inode alone has to do.
  const unknown = `${env.SETUP}; lock_device() { :; }`;
  const waiting = fixture.run('unknown', { ...env, SETUP: unknown });
  await waiting.waitFor(', as 1 just started.');
  await holder.release();
  await waiting.waitFor('admitted');
  await waiting.release();
});

test('lets only one of several waiting runs start on the same free memory', async (t) => {
  const fixture = heldSlotsFixture(t);
  if (!fixture) return;
  const { setFree, env } = fixture;
  setFree(1);
  const runs = [fixture.run('one', env), fixture.run('two', env)];
  for (const run of runs) await run.waitFor('Waiting for memory');
  setFree(6);
  const started = () => runs.filter((run) => run.output().includes('admitted'));
  while (started().length === 0) await delay(20);
  await delay(500);
  const [first, ...others] = started();
  assert.ok(first);
  assert.equal(others.length, 0);
  const second = runs.find((run) => run !== first);
  assert.ok(second);
  // After three minutes the first has grown, so what is still available is really free.
  startedAgo(fixture, 1, 181);
  await second.waitFor('admitted');
  await first.release();
  await second.release();
});

test('gives its slot back if the memory went to something else while it queued', async (t) => {
  const fixture = memoryFixture(t);
  if (!fixture) return;
  const { setFree } = fixture;
  const env = { ...fixture.env, DEV_TEST_SLOTS: '1' };
  setFree(2);
  const holder = fixture.run('holder', { ...env, DEV_RUN_MEMORY_MB: '0' });
  await holder.waitFor('admitted');
  // It has said that it waits for memory once, and would not again for a long time.
  const waiting = fixture.run('tree', { ...env, SETUP: `memory_remind=1000000; ${env.SETUP}` });
  await waiting.waitFor('Waiting for memory');
  setFree(20);
  await waiting.waitFor('Waiting for a free dev test slot');
  setFree(3);
  await holder.release();
  await waiting.waitFor('3072 MB is available and it needs 4096 MB.');
  const other = fixture.run('other', { DEV_TEST_SLOTS: '1' });
  await other.waitFor('admitted');
  await other.release();
  assert.doesNotMatch(waiting.output(), /admitted/);
  setFree(20);
  await waiting.waitFor('admitted');
  await waiting.release();
});

test('asks for less for tests than for a check, and sets as much aside', async (t) => {
  const fixture = heldSlotsFixture(t);
  if (!fixture) return;
  const SETUP = `${fixture.env.SETUP}; memory_remind=60`;
  const env = { ...fixture.env, DEV_RUN_MEMORY_MB: undefined, SETUP };
  fixture.setFree(5);
  const check = fixture.run('check', env);
  await check.waitFor('5120 MB is available and it needs 6144 MB.');
  const e2e = fixture.run('e2e', { ...env, KIND: 'e2e' });
  await e2e.waitFor('admitted');
  await check.waitFor(', as 1 just started.');
  const asked = (run: Run) => Number(run.output().match(/needs (\d+) MB, as 1/)?.[1]);
  // Less what the seconds since took off.
  assert.ok(asked(check) > 10800 && asked(check) <= 11264, `asked for ${asked(check)} MB`);
  const second = fixture.run('test', { ...env, KIND: 'test' });
  await second.waitFor(', as 1 just started.');
  assert.ok(asked(second) > 8800 && asked(second) <= 9216, `asked for ${asked(second)} MB`);
  await e2e.release();
  // A run that is over needs nothing.
  await second.waitFor('admitted');
  await second.release();
  fixture.setFree(6);
  await check.waitFor('admitted');
  await check.release();
});

test('asks for more memory when swap is full', async (t) => {
  const fixture = memoryFixture(t);
  if (!fixture) return;
  fixture.setFree(4.5, 0);
  const run = fixture.run('tree', { ...fixture.env, DEV_RUN_MEMORY_MB: undefined, KIND: 'test' });
  await run.waitFor('4608 MB is available and it needs 5120 MB.');
  fixture.setFree(4.5, 1);
  await run.waitFor('admitted');
  await run.release();
});

test('asks for no more than a quarter of a smaller machine', async (t) => {
  const fixture = memoryFixture(t, 12);
  if (!fixture) return;
  fixture.setFree(3, 0);
  const run = fixture.run('tree', fixture.env);
  await run.waitFor('admitted');
  await run.release();
});

for (const [name, extra] of [
  ['on GitHub', { GITHUB_ACTIONS: 'true' }],
  ['with DEV_RUN_MEMORY_MB=0', { DEV_RUN_MEMORY_MB: '0' }],
  ['without /proc/meminfo', { SETUP: 'meminfo=/nonexistent' }],
] as const) {
  test(`does not look at memory ${name}`, async (t) => {
    const fixture = memoryFixture(t);
    if (!fixture) return;
    fixture.setFree(0);
    const run = fixture.run('tree', { ...fixture.env, ...extra });
    await run.waitFor('admitted');
    assert.doesNotMatch(run.output(), /memory/);
    await run.release();
  });
}

test('rejects a DEV_RUN_MEMORY_MB that is not a number', async (t) => {
  const fixture = slotFixture(t);
  if (!fixture) return;
  const run = fixture.run('tree', { DEV_RUN_MEMORY_MB: '4G' });
  assert.deepEqual(await run.exited(), [2, null]);
  assert.match(run.output(), /^DEV_RUN_MEMORY_MB must be a number of megabytes/m);
});
