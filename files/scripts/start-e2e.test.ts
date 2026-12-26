import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { countJobs, type Get, type Run, reader, runner, start, waitForRoom } from './start-e2e.ts';

// No test reaches GitHub: `gh` is always a stand-in, and the remote is a directory.

const LINK = 'https://github.com/example/acme/actions/runs/7';
const MINUTE = 60_000;

function fakeClock() {
  let time = 0;
  const lines: string[] = [];
  return {
    lines,
    minutes: () => time / MINUTE,
    now: () => time,
    sleep: async (ms: number) => {
      time += ms;
    },
    log: (line: string) => {
      lines.push(line);
    },
  };
}

/** Counts that follow each other, the last one for good. */
function counts(...values: number[]) {
  let looks = 0;
  return {
    looks: () => looks,
    count: async () => values[Math.min(looks++, values.length - 1)],
  };
}

test('repeats start at once while 10 places stay free beside their own 4', async () => {
  const clock = fakeClock();
  await waitForRoom(counts(26).count, clock);
  assert.equal(clock.minutes(), 0);
  assert.deepEqual(clock.lines, []);
});

test('without room, repeats say so in one line and look again every 5 minutes', async () => {
  const clock = fakeClock();
  const { count, looks } = counts(27, 60, 26);
  await waitForRoom(count, clock);
  assert.equal(clock.minutes(), 10);
  assert.equal(looks(), 3);
  assert.equal(clock.lines.length, 2);
  assert.match(clock.lines[0], /^No room for repeats: 27 jobs .* 5 min\.$/);
});

test('repeats start after an hour without room', async () => {
  const clock = fakeClock();
  const { count, looks } = counts(80);
  await waitForRoom(count, clock);
  assert.equal(clock.minutes(), 60);
  assert.equal(looks(), 13);
  assert.match(clock.lines.at(-1) ?? '', /Starting anyway/);
});

const now = Date.parse('2026-01-31T00:00:00Z');
const gh: Run = async (_, args) =>
  args[1] === 'view'
    ? 'example'
    : JSON.stringify([
        { nameWithOwner: 'example/acme', pushedAt: '2026-01-30T00:00:00Z' },
        { nameWithOwner: 'example/other', pushedAt: '2026-01-01T00:00:00Z' },
        { nameWithOwner: 'example/quiet', pushedAt: '2025-01-01T00:00:00Z' },
      ]);
const answers: Record<string, unknown> = {
  'repos/example/acme/actions/runs?status=queued&per_page=100': { workflow_runs: [{ id: 1 }] },
  'repos/example/acme/actions/runs?status=in_progress&per_page=100': {
    workflow_runs: [{ id: 1 }, { id: 2 }],
  },
  'repos/example/other/actions/runs?status=queued&per_page=100': { workflow_runs: [] },
  'repos/example/other/actions/runs?status=in_progress&per_page=100': {
    workflow_runs: [{ id: 3 }],
  },
  'repos/example/acme/actions/runs/1/jobs?per_page=100': {
    jobs: [{ status: 'queued' }, { status: 'waiting' }],
  },
  'repos/example/acme/actions/runs/2/jobs?per_page=100': {
    jobs: [{ status: 'completed' }, { status: 'in_progress' }],
  },
  'repos/example/other/actions/runs/3/jobs?per_page=100': { jobs: [{ status: 'in_progress' }] },
};

test('counts unfinished jobs in every repo in use, and each run once', async () => {
  const asked: string[] = [];
  const get: Get = async (path) => {
    asked.push(path);
    return answers[path];
  };
  assert.equal(await countJobs(gh, get, now), 4);
  assert.deepEqual(asked.sort(), Object.keys(answers).sort());
});

test('requests of one kind run side by side', async () => {
  let open = 0;
  let most = 0;
  const get: Get = async (path) => {
    most = Math.max(most, ++open);
    await new Promise(setImmediate);
    open--;
    return answers[path];
  };
  await countJobs(gh, get, now);
  assert.equal(most, 4);
});

test('repeats start when a count is missing, partial or not understood', async () => {
  const failures: [Run, Get][] = [
    [() => Promise.reject(new Error('gh repo failed')), async (path) => answers[path]],
    [async () => 'not JSON', async (path) => answers[path]],
    [gh, async () => ({ message: 'something else' })],
    // Any single request that fails.
    ...Object.keys(answers).map((lost): [Run, Get] => [
      gh,
      async (path) => {
        if (path === lost) throw new Error('GitHub answered 502');
        return answers[path];
      },
    ]),
  ];
  for (const [run, get] of failures) {
    const clock = fakeClock();
    await waitForRoom(() => countJobs(run, get, now), clock);
    assert.equal(clock.minutes(), 0);
    assert.equal(clock.lines.length, 1);
    assert.match(clock.lines[0], /^Starting without a count/);
  }
});

test('a request that hangs is given up, and repeats start', { timeout: 10_000 }, async (t) => {
  // Answers all but one: that one gets its headers and half a body.
  const server = createServer((request, response) => {
    const answer = JSON.stringify(answers[request.url?.slice(1) ?? '']);
    if (request.url?.includes('/runs/2/')) response.write(answer.slice(0, 5));
    else response.end(answer);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  const clock = fakeClock();
  await waitForRoom(() => countJobs(gh, reader('x', 300, `http://127.0.0.1:${port}`), now), clock);
  assert.match(clock.lines[0], /^Starting without a count.*timeout/);
});

test('a command that hangs is given up', { timeout: 10_000 }, async () => {
  await assert.rejects(runner(200)('sleep', ['60']), /gave no answer within 0.2 seconds/);
});

/** A checkout on `feature` with one pushed commit, and a `gh` that logs what it is asked. */
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'acme-start-e2e-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => {
    const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com'];
    return execFileSync('git', ['-C', join(dir, 'work'), ...identity, ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim();
  };
  const commit = () => git('commit', '--quiet', '--allow-empty', '--no-gpg-sign', '-m', 'change');
  execFileSync('git', ['init', '--quiet', '--bare', join(dir, 'remote')]);
  execFileSync('git', ['init', '--quiet', '-b', 'feature', join(dir, 'work')]);
  git('remote', 'add', 'origin', join(dir, 'remote'));
  commit();
  git('push', '--quiet', 'origin', 'feature');

  const log = join(dir, 'log');
  writeFileSync(
    join(dir, 'gh'),
    `#!/usr/bin/env bash\nprintf '%s\\0' "$@" >>"$FAKE_GH_LOG"\n[[ $1 == workflow ]] && echo "$FAKE_GH_SAYS"\n`,
  );
  chmodSync(join(dir, 'gh'), 0o755);
  const cli = (args: string[], says = LINK) =>
    spawnSync(process.execPath, [join(import.meta.dirname, 'start-e2e.ts'), ...args], {
      cwd: join(dir, 'work'),
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}${delimiter}${process.env.PATH}`,
        FAKE_GH_LOG: log,
        FAKE_GH_SAYS: says,
      },
    });
  const asked = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\0').slice(0, -1) : []);
  return { dir, git, commit, cli, asked };
}

test('without repeats it counts nothing, and passes inputs on as they are', (t) => {
  const { cli, asked } = fixture(t);
  const inputs = [
    'specs=e2e/a.spec.ts e2e/b.spec.ts',
    `name=it's "quoted" $HOME = \`x\` | é`,
    'repeat=1',
    'empty=',
  ];
  const result = cli(inputs.flatMap((input) => ['-f', input]));
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, `${LINK}\n`);
  assert.deepEqual(asked(), [
    ...['workflow', 'run', 'e2e.yml', '--ref', 'feature'],
    ...inputs.flatMap((input) => ['--raw-field', input]),
  ]);
});

test('says how to find the run if gh does not tell its link', (t) => {
  const result = fixture(t).cli([], '');
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /gh run list --workflow e2e.yml --branch feature/);
});

test('refuses a branch whose newest commit is not pushed', (t) => {
  const { git, commit, cli, asked } = fixture(t);
  commit();
  const result = cli(['-f', 'repeat=20']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /newest commit of feature is not on GitHub/);
  git('branch', 'local');
  assert.match(cli(['--ref', 'local']).stderr, /branch local is not on GitHub/);
  assert.deepEqual(asked(), []);
});

test('takes a branch that has newer commits on GitHub, or is only there', (t) => {
  const { git, commit, cli } = fixture(t);
  commit();
  git('push', '--quiet', 'origin', 'feature', 'feature:elsewhere');
  git('reset', '--quiet', '--hard', 'HEAD~1');
  assert.equal(cli([]).status, 0);
  assert.equal(cli(['--ref', 'elsewhere']).status, 0);
  // But not one that has gone another way here.
  git('commit', '--quiet', '--allow-empty', '--no-gpg-sign', '-m', 'another');
  assert.match(cli([]).stderr, /newest commit of feature is not on GitHub/);
});

test('refuses what is not an input or an option', (t) => {
  const { cli, asked } = fixture(t);
  assert.match(cli(['-f', 'repeat']).stderr, /"repeat" is not an input/);
  assert.equal(cli(['--repeat', '20']).status, 1);
  assert.match(cli(['--help']).stdout, /IN THE BACKGROUND/);
  assert.deepEqual(asked(), []);
});

test('repeats wait before the run starts, and other runs do not', async () => {
  for (const [repeat, waited] of [
    ['1', 0],
    ['2', 5],
    ['20', 5],
  ] as const) {
    const clock = fakeClock();
    let startedAt = -1;
    const run: Run = async (command, args) => {
      if (command === 'gh') startedAt = clock.minutes();
      return command === 'gh' ? LINK : args[0] === 'ls-remote' ? 'abc\tref' : 'abc';
    };
    const link = await start(['-f', `repeat=${repeat}`], run, counts(40, 0).count, clock);
    assert.equal(link, LINK);
    assert.equal(startedAt, waited, repeat);
  }
});

test('only repeats try again when the limit of requests stops the start', async () => {
  const attempt = async (repeat: string, message: string, failures: number) => {
    const clock = fakeClock();
    let tries = 0;
    const run: Run = async (command, args) => {
      if (command !== 'gh') return args[0] === 'ls-remote' ? 'abc\tref' : 'abc';
      if (tries++ < failures) throw new Error(message);
      return LINK;
    };
    const uncounted = () => Promise.reject(new Error('GitHub answered 403'));
    const link = await start(['-f', `repeat=${repeat}`], run, uncounted, clock).catch(String);
    return { link, tries, minutes: clock.minutes() };
  };
  const limited = 'HTTP 403: API rate limit exceeded';
  assert.deepEqual(await attempt('2', limited, 2), { link: LINK, tries: 3, minutes: 10 });
  assert.deepEqual(await attempt('2', limited, 99), {
    link: `Error: ${limited}`,
    tries: 13,
    minutes: 60,
  });
  assert.equal((await attempt('1', limited, 1)).tries, 1);
  assert.equal((await attempt('2', 'HTTP 422: Unexpected inputs', 1)).tries, 1);
});

test('asks only for what changed since the last look', async (t) => {
  let changed = 1;
  const statuses: number[] = [];
  const server = createServer((request, response) => {
    const etag = `"${changed}"`;
    response.statusCode = request.headers['if-none-match'] === etag ? 304 : 200;
    statuses.push(response.statusCode);
    response.setHeader('etag', etag);
    response.end(response.statusCode === 200 ? JSON.stringify({ changed }) : undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  const get = reader('x', 5_000, `http://127.0.0.1:${port}`);
  assert.deepEqual([await get('a'), await get('a')], [{ changed: 1 }, { changed: 1 }]);
  changed = 2;
  assert.deepEqual(await get('a'), { changed: 2 });
  assert.deepEqual(statuses, [200, 304, 200]);
});
