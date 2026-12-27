import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import {
  type Api,
  countJobs,
  github,
  type Run,
  runner,
  start,
  waitForRoom,
  workflowInputs,
} from './start-e2e.ts';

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
        { nameWithOwner: 'example/other', pushedAt: '2026-01-25T00:00:00Z' },
        { nameWithOwner: 'example/quiet', pushedAt: '2026-01-23T00:00:00Z' },
      ]);
const lists: Record<string, unknown> = {
  'repos/example/acme/actions/runs?status=queued&per_page=100': {
    workflow_runs: [{ node_id: 'A' }],
  },
  'repos/example/acme/actions/runs?status=in_progress&per_page=100': {
    workflow_runs: [{ node_id: 'A' }, { node_id: 'B' }],
  },
  'repos/example/other/actions/runs?status=queued&per_page=100': { workflow_runs: [] },
  'repos/example/other/actions/runs?status=in_progress&per_page=100': {
    workflow_runs: [{ node_id: 'C' }],
  },
};
const jobsOf = (queued: number, running: number) => ({
  checkSuite: { queued: { totalCount: queued }, running: { totalCount: running } },
});
const jobs: Record<string, unknown> = { A: jobsOf(2, 0), B: jobsOf(1, 3), C: jobsOf(0, 1) };
const api: Api = {
  get: async (path) => lists[path],
  query: async (_, variables) => ({
    nodes: (variables as { ids: string[] }).ids.map((id) => jobs[id]),
  }),
};

test('counts jobs in every repo in use, and each run once, with one query', async () => {
  const asked: string[] = [];
  const queried: object[] = [];
  const total = await countJobs(
    gh,
    {
      get: (path) => {
        asked.push(path);
        return api.get(path);
      },
      query: (query, variables) => {
        queried.push(variables);
        return api.query(query, variables);
      },
    },
    now,
  );
  assert.equal(total, 7);
  assert.deepEqual(asked.sort(), Object.keys(lists).sort());
  assert.deepEqual(queried, [{ ids: ['A', 'B', 'C'] }]);
});

test('asks for at most 100 runs in one query, and for none if there are none', async () => {
  for (const [runs, sizes] of [
    [0, []],
    [100, [100]],
    [201, [100, 100, 1]],
  ] as const) {
    const asked: number[] = [];
    const total = await countJobs(
      gh,
      {
        get: async (path) => ({
          workflow_runs: Array.from({ length: path.includes('acme') ? runs : 0 }, (_, id) => ({
            node_id: String(id),
          })),
        }),
        query: async (_, variables) => {
          const { ids } = variables as { ids: string[] };
          asked.push(ids.length);
          return { nodes: ids.map(() => jobsOf(1, 0)) };
        },
      },
      now,
    );
    assert.equal(total, runs);
    assert.deepEqual(asked, sizes);
  }
});

test('the lists are asked for side by side', async () => {
  let open = 0;
  let most = 0;
  const get: Api['get'] = async (path) => {
    most = Math.max(most, ++open);
    await new Promise(setImmediate);
    open--;
    return lists[path];
  };
  await countJobs(gh, { ...api, get }, now);
  assert.equal(most, 4);
});

test('repeats start when a count is missing, partial or not understood', async () => {
  const failures: [Run, Api][] = [
    [() => Promise.reject(new Error('gh repo failed')), api],
    [async () => 'not JSON', api],
    [gh, { ...api, get: async () => ({ message: 'something else' }) }],
    [gh, { ...api, query: () => Promise.reject(new Error('GitHub answered 403')) }],
    // One run that GitHub has no jobs for.
    [gh, { ...api, query: async () => ({ nodes: [jobs.A, null, jobs.C] }) }],
    // Any single list that fails.
    ...Object.keys(lists).map((lost): [Run, Api] => [
      gh,
      {
        ...api,
        get: async (path) => {
          if (path === lost) throw new Error('GitHub answered 502');
          return lists[path];
        },
      },
    ]),
  ];
  for (const [run, broken] of failures) {
    const clock = fakeClock();
    await waitForRoom(() => countJobs(run, broken, now), clock);
    assert.equal(clock.minutes(), 0);
    assert.equal(clock.lines.length, 1);
    assert.match(clock.lines[0], /^Starting without a count/);
  }
});

/** A server in place of GitHub's. */
async function serve(t: TestContext, listener: RequestListener) {
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test('a request that hangs is given up, and repeats start', { timeout: 10_000 }, async (t) => {
  for (const hanging of ['other/actions/runs?status=queued', 'graphql']) {
    // That one gets its headers and part of a body.
    const url = await serve(t, (request, response) => {
      const path = request.url?.slice(1) ?? '';
      if (path.includes(hanging)) response.write('{"');
      else response.end(JSON.stringify(lists[path]));
    });
    const clock = fakeClock();
    await waitForRoom(() => countJobs(gh, github('x', 300, url), now), clock);
    assert.match(clock.lines[0], /^Starting without a count.*timeout/);
  }
});

test('a query that GitHub answers with errors has failed', async (t) => {
  const url = await serve(t, (_, response) => {
    response.end(JSON.stringify({ data: { nodes: [] }, errors: [{ type: 'RATE_LIMITED' }] }));
  });
  await assert.rejects(github('x', 5_000, url).query('', {}), /RATE_LIMITED/);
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
  const own = join(import.meta.dirname, 'start-e2e.ts');
  const cli = (args: string[], says = LINK, script = own) =>
    spawnSync(process.execPath, [script, ...args], {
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
  /** Pushes a branch with this workflow and one spec. */
  const push = (
    workflow: string,
    script = readFileSync(join(import.meta.dirname, 'chosen-e2e.ts'), 'utf8'),
  ) => {
    for (const [path, text] of [
      ['.github/workflows/e2e.yml', workflow],
      ['scripts/chosen-e2e.ts', script],
      ['e2e/a.spec.ts', ''],
    ]) {
      mkdirSync(join(dir, 'work', path, '..'), { recursive: true });
      writeFileSync(join(dir, 'work', path), text);
    }
    git('add', '.');
    commit();
    git('push', '--quiet', 'origin', 'feature');
  };
  return { dir, git, commit, cli, asked, push };
}

const WORKFLOW = `name: Chosen
on:
  workflow_dispatch:
    inputs:
      # What to run.
      specs:
        description: Specs, such as e2e/a.spec.ts
        default: ''
      name:
        default: ""

      layout:
        type: choice
        options: [desktop, android, both]
        default: desktop # the wide one
      repeat:
        default: '1'
      machines:
        type: choice
        options:
          - '1'
          - '2'
        default: '1'

permissions:
  contents: read
jobs:
  plan:
    steps:
      - run: node scripts/chosen-e2e.ts plan
`;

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

test('a start refused by the limit of requests says so, and repeats try once more', async () => {
  const limited = 'gh workflow failed: HTTP 403: API rate limit exceeded';
  const attempt = async (repeat: string, message: string, failures: number, answer: string) => {
    const clock = fakeClock();
    let tries = 0;
    const run: Run = async (command, args) => {
      if (command !== 'gh') return args[0] === 'ls-remote' ? 'abc\tref' : 'abc';
      if (args[0] === 'api') throw new Error('gh api failed', { cause: answer });
      if (tries++ < failures) throw new Error(message);
      return LINK;
    };
    const uncounted = () => Promise.reject(new Error('GitHub answered 403'));
    const said = await start(['-f', `repeat=${repeat}`], run, uncounted, clock).catch(String);
    return { said, tries, minutes: Math.floor(clock.minutes()), lines: clock.lines };
  };
  const refusal = 'HTTP/2.0 403 Forbidden\nX-Ratelimit-Remaining: 0\nX-Ratelimit-Reset: 1200\n';

  const second = await attempt('2', limited, 1, refusal);
  assert.deepEqual([second.said, second.tries, second.minutes], [LINK, 2, 20]);
  assert.match(second.lines[1], /^The run was NOT started: .* once more in 21 min\.$/);
  // An answer that is no refusal, or none at all, does not tell when.
  for (const answer of [refusal.replace('403 Forbidden', '200 OK'), '']) {
    assert.equal((await attempt('2', limited, 1, answer)).minutes, 5);
  }
  // Never more than an hour, whatever the header says.
  assert.equal((await attempt('2', limited, 1, refusal.replace('1200', '999999'))).minutes, 60);

  const never = await attempt('2', limited, 9, refusal);
  assert.match(String(never.said), /The run was NOT started\. .*rate limit/);
  assert.equal(never.tries, 2);
  const single = await attempt('1', limited, 1, refusal);
  assert.match(String(single.said), /The run was NOT started/);
  assert.deepEqual([single.tries, single.minutes], [1, 0]);
  assert.equal((await attempt('2', 'HTTP 422: Unexpected inputs', 1, refusal)).tries, 1);
});

test('asks only for what changed since the last look', async (t) => {
  let changed = 1;
  const statuses: number[] = [];
  const url = await serve(t, (request, response) => {
    const etag = `"${changed}"`;
    response.statusCode = request.headers['if-none-match'] === etag ? 304 : 200;
    statuses.push(response.statusCode);
    response.setHeader('etag', etag);
    response.end(response.statusCode === 200 ? JSON.stringify({ changed }) : undefined);
  });
  const { get } = github('x', 5_000, url);
  assert.deepEqual([await get('a'), await get('a')], [{ changed: 1 }, { changed: 1 }]);
  changed = 2;
  assert.deepEqual(await get('a'), { changed: 2 });
  assert.deepEqual(statuses, [200, 304, 200]);
});

test('reads the inputs of a workflow and their defaults', () => {
  const inputs = { specs: '', name: '', layout: 'desktop', repeat: '1', machines: '1' };
  assert.deepEqual(Object.fromEntries(workflowInputs(WORKFLOW) ?? []), inputs);
  for (const other of [
    '',
    'on: workflow_dispatch',
    'on:\n  workflow_dispatch:\njobs:\n  inputs:\n    a:\n',
    'on:\n  workflow_dispatch:\n    inputs: { specs: { default: x } }',
    'on:\n  workflow_dispatch:\n    inputs:\n      a:\n      "b": { default: x }\n',
  ]) {
    assert.equal(workflowInputs(other), undefined, other);
  }
});

test('mistakes in the inputs show up before the wait', (t) => {
  const { cli, asked, push } = fixture(t);
  push(WORKFLOW);
  const repeats = ['-f', 'repeat=20'];
  for (const [args, message] of [
    [['-f', 'spec=e2e/a.spec.ts', ...repeats], /has no input spec on .* only specs, name, layout/],
    [['-f', 'specs=e2e/a.spec.ts', '-f', 'repeat=201'], /repeat must be .* 1 to 200/],
    [['-f', 'specs=e2e/a.spec.ts e2e/b.spec.ts', ...repeats], /e2e\/b\.spec\.ts does not exist/],
    [['-f', 'specs=e2e/a.spec.ts', '-f', 'layout=phone', ...repeats], /layout must be/],
    [repeats, /Give specs/],
  ] as const) {
    const result = cli([...args]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  }
  // Neither a count nor a start.
  assert.deepEqual(asked(), []);
  assert.equal(cli(['-f', 'specs=e2e/a.spec.ts']).stdout, `${LINK}\n`);
});

test('a branch that is only on GitHub has its inputs checked too', (t) => {
  const { dir, git, cli, asked, push } = fixture(t);
  // Pushed from another checkout, so this one doesn't have the commit.
  const [work, other] = [join(dir, 'work'), join(dir, 'other')];
  cpSync(work, other, { recursive: true });
  push(WORKFLOW);
  git('push', '--quiet', 'origin', 'feature:elsewhere');
  rmSync(work, { recursive: true });
  renameSync(other, work);
  assert.throws(() => git('cat-file', '-e', 'origin/elsewhere'));
  const result = cli(['--ref', 'elsewhere', '-f', 'specs=e2e/b.spec.ts']);
  assert.match(result.stderr, /e2e\/b\.spec\.ts does not exist/);
  assert.deepEqual(asked(), []);
});

test('inputs that mean something else elsewhere are let through', (t) => {
  const { dir, cli, push } = fixture(t);
  const odd = ['-f', 'specs=all', '-f', 'machines=9'];
  // Another script reads them.
  push(WORKFLOW.replace('chosen-e2e.ts', 'other.ts'));
  assert.equal(cli(odd).stdout, `${LINK}\n`);
  // The same script, but not all of its inputs.
  push(WORKFLOW.replace(/ {6}repeat:\n.*\n/, ''));
  assert.equal(cli(odd).stdout, `${LINK}\n`);
  assert.match(cli(['-f', 'repeat=2']).stderr, /has no input repeat/);
  push('on: { workflow_dispatch: { inputs: { specs: {} } } }');
  assert.equal(cli(odd).stdout, `${LINK}\n`);
  // The branch has a script with rules of its own.
  push(WORKFLOW, '// Takes any number of machines.');
  assert.equal(cli(odd).stdout, `${LINK}\n`);
  // Without its packages, only the names are checked.
  push(WORKFLOW);
  for (const name of ['start-e2e.ts', 'chosen-e2e.ts']) {
    cpSync(join(import.meta.dirname, name), join(dir, 'bare', name));
  }
  const bare = join(dir, 'bare', 'start-e2e.ts');
  assert.equal(cli(odd, LINK, bare).stdout, `${LINK}\n`);
  assert.match(cli(['-f', 'spec=x'], LINK, bare).stderr, /has no input spec/);
});

/** Starts repeats with a `gh` that fails with `failures` before it starts them. */
async function startAgainst(failures: string[], answer = '', busy: number[] = [0], repeat = 2) {
  const clock = fakeClock();
  const { count, looks } = counts(...busy);
  const limits: (number | undefined)[] = [];
  const run: Run = async (command, args, limit) => {
    if (command !== 'gh') return args[0] === 'ls-remote' ? 'abc\tref' : 'abc';
    if (args[0] === 'api') throw new Error('gh api failed', { cause: answer });
    limits.push(limit);
    const failure = failures[limits.length - 1];
    if (failure) throw new Error(failure);
    return LINK;
  };
  const said = await start(['-f', `repeat=${repeat}`], run, count, clock).catch(String);
  return { said, limits, looks: looks(), minutes: clock.minutes(), lines: clock.lines };
}

test('a start gets more time, and one without an answer may have worked', async () => {
  const { limits } = await startAgainst([]);
  assert.ok((limits[0] ?? 0) >= 60_000);
  const limited = 'gh workflow failed: HTTP 403: API rate limit exceeded';
  for (const lost of [
    'gh workflow gave no answer within 120 seconds',
    'gh workflow failed: HTTP 502: Bad Gateway',
    'gh workflow failed: read tcp 10.0.0.1:5->10.0.0.2:443: read: connection timed out',
    'gh workflow failed: http2: client connection lost',
  ]) {
    for (const failures of [[lost], [limited, lost]]) {
      const { said } = await startAgainst(failures);
      assert.match(
        String(said),
        /MAY HAVE STARTED: .* gh run list --workflow e2e\.yml --branch abc/,
      );
      assert.doesNotMatch(String(said), /NOT started/);
    }
  }
  for (const refused of [
    'gh workflow failed: HTTP 422: Unexpected inputs provided: ["timeout"]',
    'gh workflow failed: error connecting to api.github.com',
  ]) {
    const { said } = await startAgainst([refused]);
    assert.equal(said, `Error: ${refused}`);
  }
});

test('after the limit resets, repeats look for room again', async () => {
  const limited = 'HTTP 403: API rate limit exceeded';
  const answer = 'HTTP/2.0 403 Forbidden\nX-Ratelimit-Remaining: 0\nX-Ratelimit-Reset: 1200\n';
  const { said, looks, minutes } = await startAgainst([limited], answer, [0, 40, 0]);
  assert.deepEqual([said, looks, Math.floor(minutes)], [LINK, 3, 25]);
});

test('a refusal of many requests at once is waited out, not the hour', async () => {
  const short = 'HTTP 403: You have exceeded a secondary rate limit';
  const wait = async (answer: string) => (await startAgainst([short], answer)).minutes * 60 - 10;
  const hourly = 'X-Ratelimit-Remaining: 4000\nX-Ratelimit-Reset: 3000\n';
  assert.equal(await wait(`HTTP/2.0 403 Forbidden\nRetry-After: 90\n${hourly}`), 90);
  assert.equal(await wait(`HTTP/2.0 429 Too Many Requests\n${hourly}`), 60);
  // It is over by the time of the second look.
  assert.equal(await wait(`HTTP/2.0 200 OK\n${hourly}`), 60);
  // The hour's requests are used up as well.
  assert.equal(await wait(`HTTP/2.0 403 Forbidden\n${hourly.replace('4000', '0')}`), 3000);
  const both = `Retry-After: 90\n${hourly.replace('4000', '0')}`;
  assert.equal(await wait(`HTTP/2.0 403 Forbidden\n${both}`), 3000);
  const { said } = await startAgainst([short], '', [0], 1);
  assert.match(String(said), /NOT started: .* at once\. Try again in a few minutes/);
});
