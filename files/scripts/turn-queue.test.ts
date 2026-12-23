import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
wait_for_turn check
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
    const child = spawn('bash', ['-c', command, library], {
      cwd: path,
      detached: true,
      env: { ...inherited, DEV_TURN_DIR: join(dir, 'slots'), ...env },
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

  return { dir, run };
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
