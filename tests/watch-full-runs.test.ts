import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { requiredJobs } from '../files/scripts/pr-ci-reuse.ts';
import { RateLimited } from '../tools/github-quota.ts';
import {
  type AppConfig,
  type AppState,
  act,
  checkApp,
  emptyState,
  loadState,
  parseConfig,
  saveState,
  statusOf,
  unchecked,
  uuidv7,
  type World,
} from '../tools/watch-full-runs.ts';

const HOUR = 60 * 60_000;
const start = Date.parse('2026-12-20T00:00:00Z');
const id = '01a2b0a5-f4df-70e5-9e76-28beb21824be';
const config: AppConfig = {
  watchFrom: '2026-12-19T00:00:00Z',
  project: id,
  status: id,
  tag: id,
  thread: 'orchestrator',
};
const sha = (name: number | string) => String(name).repeat(40);

type Job = { name: string; status: string; conclusion: string | null; run_attempt: number };
type FakeRun = Record<string, unknown> & { id: number; head_sha: string; jobs: Job[] };

function jobs(results: Record<string, string> = {}, attempt = 1): Job[] {
  const all = { ...Object.fromEntries(requiredJobs.map((name) => [name, 'success'])), ...results };
  return Object.entries(all).map(([name, conclusion]) => ({
    name,
    status: 'completed',
    conclusion,
    run_attempt: attempt,
  }));
}

/** GitHub, the board and the orchestrator's thread, for one app whose commits are 1 to 9. */
class Fake {
  hours = 10;
  /** Commits on `main`, oldest first, and the hour each merged. */
  merges: [number, number][] = [[1, 0]];
  runs: FakeRun[] = [];
  tasks = new Map<string, { key: string; text: string; category: string; comments: string[] }>();
  /** The task that each write was for, by its operation ID. */
  writes = new Map<string, string>();
  messages: string[] = [];
  posts: string[] = [];
  listening = true;
  saved = JSON.stringify(emptyState());
  /** Throws at this step, counted over everything with an effect. */
  crashAt = Number.POSITIVE_INFINITY;
  steps = 0;
  /** Whether that ends the process, or is an error it can go on after. */
  fatal = true;
  private dead = false;
  broken: RegExp | null = null;
  /** What GitHub's request limit stops. */
  limited: RegExp | null = null;

  now = () => start + this.hours * HOUR;

  run(run: number, commit: number | string, conclusion: string | null, more: object = {}) {
    const at = new Date(this.now()).toISOString();
    const made: FakeRun = {
      id: run,
      head_sha: sha(commit),
      head_branch: 'main',
      path: '.github/workflows/ci.yml',
      event: 'schedule',
      status: conclusion ? 'completed' : 'in_progress',
      conclusion,
      run_attempt: 1,
      created_at: at,
      run_started_at: at,
      html_url: `https://example.com/runs/${run}`,
      jobs: conclusion === 'success' ? jobs() : jobs({ 'e2e (desktop)': 'failure' }),
      ...more,
    };
    this.runs = [...this.runs.filter((other) => other.id !== run), made];
    return made;
  }

  /** Something outside changes. The process can end just before or just after. */
  private effect<T>(change: () => T) {
    this.step();
    const result = change();
    this.step();
    return result;
  }

  private step() {
    if (this.dead) throw new Error('crash');
    if (this.steps++ !== this.crashAt) return;
    this.dead = this.fatal;
    throw new Error('crash');
  }

  world(state: AppState): World {
    const commit = ([name, hour]: [number, number]) => ({
      sha: sha(name),
      commit: {
        message: `feat: merge ${name}\n\nMore`,
        committer: { date: new Date(start + hour * HOUR).toISOString() },
      },
    });
    return {
      now: this.now,
      read: async (endpoint) => {
        if (this.dead || this.broken?.test(endpoint)) throw new Error('offline');
        if (this.limited?.test(endpoint)) throw new RateLimited(this.now() + HOUR);
        const url = new URL(endpoint, 'https://example.com/');
        const query = url.searchParams;
        const page = Number(query.get('page') ?? 1);
        if (url.pathname.endsWith('/ci.yml/runs')) {
          const runs = this.runs.filter((run) =>
            query.has('head_sha')
              ? run.head_sha === query.get('head_sha')
              : run.event === query.get('event') &&
                Date.parse(String(run.created_at)) >=
                  Date.parse(String(query.get('created')).slice(2)),
          );
          return { total_count: runs.length, workflow_runs: page === 1 ? runs : [] };
        }
        const found = /runs\/(\d+)\/jobs/.exec(url.pathname);
        if (found) {
          const own = this.runs.find((run) => run.id === Number(found[1]))?.jobs ?? [];
          return { total_count: own.length, jobs: page === 1 ? own : [] };
        }
        if (url.pathname === '/commits') {
          const from = query.get('sha');
          const last = from === 'main' ? 9 : Number(from?.[0]);
          return this.merges
            .filter(([name]) => name <= last)
            .map(commit)
            .reverse();
        }
        const range = /compare\/(.+)\.\.\.(.+)$/.exec(url.pathname);
        assert.ok(range, endpoint);
        const newest = String(this.merges.at(-1)?.[0]);
        const [base, head] = [range[1] === 'main' ? newest : range[1][0], range[2][0]];
        if (/\D/.test(base + head)) throw new Error('gh: Not Found (HTTP 404)');
        const commits = this.merges.filter(([name]) => name > +base && name <= +head).map(commit);
        const status = base === head ? 'identical' : base < head ? 'ahead' : 'behind';
        return { status, total_commits: commits.length, commits };
      },
      post: async (endpoint) => {
        if (this.limited?.test(endpoint)) throw new RateLimited(this.now() + HOUR);
        this.effect(() => this.posts.push(endpoint));
      },
      reports: async (run) => {
        if (this.limited?.test(`reports ${run}`)) throw new RateLimited(this.now() + HOUR);
        return [];
      },
      board: async (tool, input) => {
        if (this.dead || this.broken?.test(tool)) throw new Error('offline');
        const all = [...this.tasks.values()];
        if (tool === 'list_tasks') {
          return {
            items: all.filter(
              (task) =>
                task.text.includes(String(input.query)) &&
                (!input.category || task.category === input.category),
            ),
          };
        }
        if (tool === 'get_task') {
          const task = this.tasks.get(String(input.task));
          // The board gives the newest 10 unless asked for more, and at most 20.
          const { limit = 10 } = (input.comments ?? {}) as { limit?: number };
          assert.ok(limit <= 20);
          return { ...task, comments: task?.comments.slice(-limit) };
        }
        return this.effect(() => {
          const write = String(input.operationId);
          if (tool === 'create_task') {
            // The server answers a repeated write with the task it made the first time.
            const key = this.writes.get(write) ?? `ACM-${this.tasks.size + 1}`;
            if (!this.writes.has(write)) {
              const text = `${input.title}\n${input.description}`;
              this.tasks.set(key, { key, text, category: 'active', comments: [] });
            }
            this.writes.set(write, key);
            return { task: { key } };
          }
          assert.equal(tool, 'add_comment');
          const key = String(input.task);
          if (!this.writes.has(write)) this.tasks.get(key)?.comments.push(String(input.body));
          this.writes.set(write, key);
          return {};
        });
      },
      tell: async (_thread, message) => {
        if (this.dead) throw new Error('crash');
        if (!this.listening) return false;
        this.effect(() => this.messages.push(message));
        return true;
      },
      save: () => {
        this.effect(() => {
          this.saved = JSON.stringify(state);
        });
      },
    };
  }

  /** One check by a new process, which only knows what was saved. */
  async check() {
    this.dead = false;
    const state: AppState = JSON.parse(this.saved);
    return checkApp('Acme', config, state, this.world(state));
  }
}

const repeats = (conclusion: string) => ({
  jobs: jobs({ 'e2e (desktop)': 'failure', 'repeat failures': conclusion }),
});
const red = (fake: Fake, run: number, commit: number, conclusion = 'failure', more = {}) =>
  fake.run(run, commit, 'failure', { ...repeats(conclusion), ...more });

test('green full runs are only read', async () => {
  const fake = new Fake();
  fake.run(1, 1, 'success');
  assert.deepEqual(await fake.check(), []);
  assert.deepEqual([fake.posts, fake.messages, fake.tasks.size], [[], [], 0]);
});

test('a confirmed failure becomes one task with what merged since, and one message', async () => {
  for (const event of ['schedule', 'workflow_dispatch']) {
    const fake = new Fake();
    fake.merges.push([2, 5], [3, 6]);
    fake.run(1, 1, 'success');
    red(fake, 2, 3, 'failure', { event, head_branch: event === 'schedule' ? 'main' : 'v1.2.3' });
    for (let i = 0; i < 3; i++) assert.deepEqual(await fake.check(), []);
    assert.equal(fake.tasks.size, 1);
    const [task] = fake.tasks.values();
    assert.match(task.text, /failed again when repeated/);
    assert.match(task.text, /\* e2e \(desktop\)/);
    assert.match(task.text, /last green full run, on 1111111:\n\n\* 2222222 feat: merge 2\n\* 333/);
    assert.equal(fake.messages.length, 1);
    assert.match(fake.messages[0], /No release goes out until .* The details are on ACM-1\./);
    assert.deepEqual(fake.posts, []);
  }
});

test('a repeat job that did not finish counts as failing again', async () => {
  for (const conclusion of ['cancelled', 'timed_out', 'startup_failure']) {
    const fake = new Fake();
    red(fake, 1, 1, conclusion);
    await fake.check();
    assert.equal(fake.tasks.size, 1, conclusion);
    assert.deepEqual(fake.posts, []);
  }
});

test('a failure that did not repeat is rerun once, and its outcome decides', async () => {
  for (const [before, passes] of [
    [repeats('success'), true],
    [repeats('success'), false],
    [repeats('skipped'), false],
    // Without the repeat job, or after a cancelled run.
    [{ jobs: jobs({ check: 'failure' }) }, false],
    [{ conclusion: 'cancelled', jobs: [] }, true],
  ] as const) {
    const fake = new Fake();
    fake.run(1, 1, 'failure', before);
    await fake.check();
    await fake.check();
    assert.deepEqual(fake.posts, ['actions/runs/1/rerun-failed-jobs']);
    assert.deepEqual([fake.tasks.size, fake.messages.length], [0, 0]);
    const first = fake.runs[0].jobs.length ? fake.runs[0].jobs : jobs({ check: 'cancelled' });
    fake.run(1, 1, null, { run_attempt: 2, jobs: first });
    await fake.check();
    assert.deepEqual([fake.tasks.size, fake.messages.length], [0, 0]);
    const second = jobs(passes ? {} : { 'e2e (desktop)': 'failure' }, 2);
    fake.run(1, 1, passes ? 'success' : 'failure', { run_attempt: 2, jobs: [...first, ...second] });
    for (let i = 0; i < 3; i++) assert.deepEqual(await fake.check(), []);
    assert.equal(fake.posts.length, 1);
    assert.equal(fake.tasks.size, passes ? 0 : 1);
    assert.equal(fake.messages.length, 1);
    assert.equal(/^Flake report/.test(fake.messages[0]), passes);
  }
});

test('a failed run that still repeats blocks releases, but nothing is decided yet', async () => {
  const fake = new Fake();
  const found = repeats('success').jobs.map((job) =>
    job.name === 'repeat failures' ? { ...job, status: 'in_progress', conclusion: null } : job,
  );
  fake.run(1, 1, null, { jobs: found });
  for (let i = 0; i < 2; i++) assert.deepEqual(await fake.check(), []);
  assert.deepEqual([fake.posts, fake.messages, fake.tasks.size], [[], [], 0]);
  const state: AppState = JSON.parse(fake.saved);
  assert.deepEqual([state.settled, state.reruns, state.incidents], [{}, {}, {}]);
  const { line } = await statusOf('Acme', config, state, fake.world(state));
  assert.match(
    line,
    /last full run in_progress.*releases blocked by https:\/\/example\.com\/runs\/1/,
  );
  // The repeats decide: here nothing failed again.
  red(fake, 1, 1, 'success');
  await fake.check();
  assert.deepEqual(fake.posts, ['actions/runs/1/rerun-failed-jobs']);
});

test('a rerun that never starts is reported instead of tried again', async () => {
  const fake = new Fake();
  red(fake, 1, 1, 'success');
  await fake.check();
  fake.hours += 2;
  await fake.check();
  assert.equal(fake.posts.length, 1);
  assert.match([...fake.tasks.values()][0].text, /could not be rerun/);
});

test('scheduled runs that stop on a commit known to be red add nothing', async () => {
  const fake = new Fake();
  red(fake, 1, 1);
  await fake.check();
  fake.run(2, 1, 'failure', { jobs: jobs({ reuse: 'failure', check: 'skipped' }) });
  await fake.check();
  assert.equal(fake.messages.length, 1);
  assert.equal([...fake.tasks.values()][0].comments.length, 0);
  assert.deepEqual(fake.posts, []);
});

test('the next failure joins an open task, and gets its own once that is closed', async () => {
  const fake = new Fake();
  fake.merges.push([2, 5], [3, 6]);
  red(fake, 1, 1);
  await fake.check();
  red(fake, 2, 2);
  await fake.check();
  const [task] = fake.tasks.values();
  assert.deepEqual([fake.tasks.size, task.comments.length, fake.messages.length], [1, 1, 2]);
  task.category = 'done';
  red(fake, 3, 3);
  await fake.check();
  assert.deepEqual([fake.tasks.size, task.comments.length, fake.messages.length], [2, 1, 3]);
});

test('a green run that is no full pass is reported, such as after a job was renamed', async () => {
  const fake = new Fake();
  const renamed = jobs().map((job) => ({ ...job, name: job.name.replace('android build', 'apk') }));
  fake.run(1, 1, 'success', { jobs: renamed });
  await fake.check();
  assert.match([...fake.tasks.values()][0].text, /green, but without every job/);

  // A scheduled run that skips a commit tested before the switch is fine.
  const skipped = new Fake();
  skipped.run(1, 1, 'success', { event: 'push' });
  skipped.run(2, 1, 'success', { jobs: jobs({ check: 'skipped' }) });
  await skipped.check();
  assert.equal(skipped.tasks.size, 0);
  // Nothing failed, so releases go on.
  assert.doesNotMatch(fake.messages[0], /No release/);
});

test('manual runs of commits that main does not contain are ignored', async () => {
  const fake = new Fake();
  fake.run(1, 1, 'success');
  fake.run(2, 'a', 'failure', { ...repeats('failure'), event: 'workflow_dispatch' });
  assert.deepEqual(await fake.check(), []);
  assert.equal(fake.tasks.size, 0);
});

test('a run that does not finish is reported, also when it was a rerun', async () => {
  for (const run_attempt of [1, 2]) {
    const fake = new Fake();
    fake.run(1, 1, null, { run_attempt });
    fake.hours += 3.9;
    await fake.check();
    assert.equal(fake.tasks.size, 0);
    fake.hours += 0.2;
    await fake.check();
    await fake.check();
    assert.match([...fake.tasks.values()][0].text, /has not finished after 4 hours/);
    assert.equal(fake.messages.length, 1);
  }
});

test('overdue counts from the oldest merge without a full run, however busy main is', async () => {
  const fake = new Fake();
  fake.merges = [
    [1, 0],
    [2, 5.5],
    [3, 7],
    [4, 9],
    [5, 10.4],
  ];
  fake.hours = 5;
  fake.run(1, 1, 'success');
  fake.hours = 10.4;
  await fake.check();
  assert.deepEqual(fake.posts, []);
  fake.hours = 10.6;
  await fake.check();
  await fake.check();
  assert.deepEqual(fake.posts, ['actions/workflows/ci.yml/dispatches']);
  assert.equal(fake.tasks.size, 0);
  // It never shows up. More merges must not hide that, nor start another one.
  fake.merges.push([6, 11.5]);
  fake.hours = 11.7;
  await fake.check();
  await fake.check();
  assert.equal(fake.posts.length, 1);
  assert.match([...fake.tasks.values()][0].text, /no full run since 2222222 merged 6 hours ago/);
  assert.equal(fake.messages.length, 1);
});

test('a started run that shows up settles it', async () => {
  const fake = new Fake();
  await fake.check();
  assert.equal(fake.posts.length, 1);
  fake.run(1, 1, null, { event: 'workflow_dispatch' });
  fake.hours += 1.5;
  await fake.check();
  assert.deepEqual([fake.posts.length, fake.tasks.size], [1, 0]);
});

test('missing answers from GitHub are errors, and never lead to an action', async () => {
  for (const broken of [/event=schedule/, /event=workflow/]) {
    const fake = new Fake();
    fake.broken = broken;
    assert.match((await fake.check()).join(), /offline/);
    assert.deepEqual([fake.posts, fake.messages], [[], []]);
    assert.equal(JSON.parse(fake.saved).checkedAt, 0);
  }
  const fake = new Fake();
  red(fake, 1, 1);
  fake.broken = /jobs/;
  assert.match((await fake.check()).join(), /offline/);
  assert.equal(fake.tasks.size + fake.posts.length, 0);
});

test('one problem does not hide another', async () => {
  const fake = new Fake();
  fake.merges.push([2, 5]);
  red(fake, 1, 1);
  red(fake, 2, 2, 'success');
  fake.broken = /create_task/;
  assert.match((await fake.check()).join(), /offline/);
  assert.deepEqual(fake.posts, ['actions/runs/2/rerun-failed-jobs']);
  fake.broken = null;
  assert.deepEqual(await fake.check(), []);
  assert.deepEqual([fake.tasks.size, fake.messages.length], [1, 1]);
});

test('a message waits while the thread would take it as an answer', async () => {
  const fake = new Fake();
  red(fake, 1, 1);
  fake.listening = false;
  assert.deepEqual(await fake.check(), []);
  fake.hours += 1.5;
  assert.match((await fake.check()).join(), /waits for an answer/);
  fake.listening = true;
  assert.deepEqual(await fake.check(), []);
  assert.deepEqual([fake.tasks.size, fake.messages.length], [1, 1]);
});

test('a crash at any step neither files twice, loses the message nor acts twice', async () => {
  const scenarios: [string, (fake: Fake) => void, object][] = [
    ['new task', (fake) => red(fake, 1, 1), { tasks: 1, comments: 0, posts: 0 }],
    [
      'open task',
      (fake) => {
        const text = 'Reference: full-run-7.';
        fake.tasks.set('ACM-1', { key: 'ACM-1', text, category: 'active', comments: [] });
        red(fake, 1, 1);
      },
      { tasks: 1, comments: 1, posts: 0 },
    ],
    [
      'flake',
      (fake) => {
        const both = [...repeats('success').jobs, ...jobs({}, 2)];
        fake.run(1, 1, 'success', { run_attempt: 2, jobs: both });
      },
      { tasks: 0, comments: 0, posts: 0 },
    ],
    ['rerun', (fake) => red(fake, 1, 1, 'success'), { tasks: 1, comments: 0, posts: 1 }],
    ['overdue', () => {}, { tasks: 1, comments: 0, posts: 1 }],
  ];
  const cases = scenarios.flatMap((scenario) =>
    [true, false].map((fatal) => [...scenario, fatal] as const),
  );
  for (const [name, prepare, expected, fatal] of cases) {
    for (let crashAt = 0; ; crashAt++) {
      const fake = new Fake();
      fake.fatal = fatal;
      prepare(fake);
      fake.crashAt = crashAt;
      // Two checks at first, then two after the time a started run or rerun has to show up.
      for (const wait of [0, 0, 2, 0, 0]) {
        fake.hours += wait;
        await fake.check().catch(() => {});
      }
      const at = `${name}, ${fatal ? 'crash' : 'error'} at step ${crashAt}`;
      const done = fake.steps < crashAt;
      fake.crashAt = Number.POSITIVE_INFINITY;
      const comments = [...fake.tasks.values()].flatMap((task) => task.comments).length;
      const { posts, ...board } = expected as { posts: number };
      assert.deepEqual({ tasks: fake.tasks.size, comments }, board, at);
      // A crash just before acting leaves it undone, which is then reported.
      assert.ok(fake.posts.length <= posts, at);
      assert.ok(fake.messages.length >= 1 && fake.messages.length <= 2, at);
      assert.deepEqual(await fake.check(), [], at);
      if (done) break;
    }
  }
});

test('without its state file, what is on the board is not filed again', async () => {
  const fake = new Fake();
  fake.merges.push([2, 5]);
  red(fake, 1, 1);
  await fake.check();
  red(fake, 2, 2);
  await fake.check();
  fake.saved = JSON.stringify(emptyState());
  await fake.check();
  const [task] = fake.tasks.values();
  assert.deepEqual([fake.tasks.size, task.comments.length], [1, 1]);

  // Nor when much was said since, or another task mentions a run and is listed first.
  task.comments.push(...Array(15).fill('Still looking.'));
  const other = { key: 'ACM-9', text: 'Reference: full-run-7.', category: 'active', comments: [] };
  fake.tasks = new Map([['ACM-9', other], ...fake.tasks]);
  fake.saved = JSON.stringify(emptyState());
  await fake.check();
  assert.deepEqual([fake.tasks.size, task.comments.length, other.comments.length], [2, 16, 0]);
});

test('the only changes on GitHub are a rerun and a start, in the apps with full runs', () => {
  const rerun = 'actions/runs/12/rerun-failed-jobs';
  const dispatch = 'actions/workflows/ci.yml/dispatches';
  assert.equal(act('iiloni/throw', rerun).at(-1), `repos/iiloni/throw/${rerun}`);
  assert.equal(act('iiloni/dial', dispatch, { ref: 'main' }).at(-1), 'ref=main');
  for (const [repo, endpoint, fields] of [
    ['iiloni/foundation', rerun, {}],
    ['someone/throw', rerun, {}],
    ['iiloni/audio', rerun, {}],
    ['iiloni/audio', dispatch, { ref: 'main' }],
    ['iiloni/throw', 'actions/runs/12/rerun', {}],
    ['iiloni/throw', `${rerun}/../../../releases`, {}],
    ['iiloni/throw', 'actions/workflows/release.yml/dispatches', { ref: 'main' }],
    ['iiloni/throw', dispatch, { ref: 'v1.2.3' }],
    ['iiloni/throw', dispatch, {}],
    ['iiloni/throw', 'pulls/1/merge', {}],
  ] as const) {
    assert.throws(() => act(repo, endpoint, fields), /Refusing/, `${repo} ${endpoint}`);
  }
});

test('a config that is missing something is an error', () => {
  const good = { boardHelper: 'scripts/throw_mcp.py', apps: { throw: config } };
  assert.equal(parseConfig(JSON.stringify(good)).apps.throw.thread, 'orchestrator');
  for (const bad of [
    '',
    '{}',
    JSON.stringify({ ...good, apps: {} }),
    JSON.stringify({ ...good, apps: { thrw: config } }),
    JSON.stringify({ ...good, apps: { audio: config } }),
    JSON.stringify({ ...good, apps: { throw: { ...config, thread: undefined } } }),
    JSON.stringify({ ...good, apps: { throw: { ...config, theard: 'x' } } }),
    JSON.stringify({ ...good, apps: { throw: { ...config, fullJobs: [] } } }),
  ]) {
    assert.throws(() => parseConfig(bad), Error, bad);
  }
});

test('the status fails when checks stopped, are overdue or could not report', async () => {
  const fake = new Fake();
  fake.run(1, 1, 'success');
  const status = async (state: Partial<AppState> = {}) => {
    const all = { ...emptyState(), checkedAt: fake.now(), ...state };
    return statusOf('Acme', config, all, fake.world(all));
  };
  assert.deepEqual((await status()).problems, []);
  assert.match((await status({ checkedAt: 0 })).problems.join(), /last checked never/);
  assert.match(
    (await status({ checkedAt: fake.now() - 1.1 * HOUR })).problems.join(),
    /last checked 1\.1 hours ago/,
  );
  red(fake, 2, 1);
  fake.runs.shift();
  const blocked = await status();
  assert.deepEqual(blocked.problems, []);
  assert.match(blocked.line, /releases blocked by https:\/\/example\.com\/runs\/2/);
  fake.merges.push([2, 3]);
  assert.match((await status()).problems.join(), /no full run since 2222222/);
  assert.deepEqual(fake.posts, []);
});

test('the state survives a restart, and a broken file is set aside', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'full-runs-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'deep/state.json');
  assert.deepEqual(loadState(path), {});
  const state = { throw: { ...emptyState(), checkedAt: 5 } };
  saveState(path, state);
  assert.deepEqual(loadState(path), state);
  t.mock.method(console, 'error', () => {});
  writeFileSync(path, '{"throw":');
  assert.throws(() => loadState(path, true), /could not be read/);
  assert.equal(existsSync(path), true);
  assert.deepEqual(loadState(path), {});
  assert.equal(readFileSync(`${path}.broken`, 'utf8'), '{"throw":');
  assert.equal(existsSync(path), false);
});

test('operation IDs are valid UUIDv7s', () => {
  const now = Date.parse('2026-12-26T00:00:00Z');
  const pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const ids = Array.from({ length: 50 }, () => uuidv7(now));
  for (const value of ids) assert.match(value, pattern);
  assert.equal(new Set(ids).size, 50);
  assert.equal(Number.parseInt(ids[0].replaceAll('-', '').slice(0, 12), 16), now);
});

test('used up quota says nothing about a run, and the next check goes on from there', async () => {
  // Wherever it stops, this ends as it would have without the limit.
  const cases: [string, (fake: Fake) => void, string, [number, number, number]][] = [
    ['confirmed', (fake) => red(fake, 1, 1), '', [0, 1, 1]],
    ['to rerun', (fake) => red(fake, 1, 1, 'success'), 'rerun', [1, 0, 0]],
    ['overdue', () => {}, 'dispatches', [1, 0, 0]],
  ];
  for (const [name, setUp, post, expected] of cases) {
    for (const limit of [
      /event=schedule/,
      /event=workflow/,
      /jobs/,
      /commits/,
      /reports/,
      /rerun|dispatches$/,
    ]) {
      const fake = new Fake();
      setUp(fake);
      fake.limited = limit;
      const at = `${name}, ${limit}`;
      const stopped = await fake.check().then(
        () => false,
        (error) => error instanceof RateLimited,
      );
      if (stopped) {
        assert.deepEqual([fake.tasks.size, fake.messages.length], [0, 0], at);
        assert.equal(JSON.parse(fake.saved).checkedAt, 0, at);
      }
      fake.limited = null;
      // Late enough that a rerun which was never made, but remembered, would now count as lost.
      fake.hours += fake.posts.length ? 0.25 : 1.5;
      assert.deepEqual(await fake.check(), [], at);
      const found = [fake.posts.length, fake.tasks.size, fake.messages.length];
      assert.deepEqual(found, expected, at);
      if (post) assert.match(fake.posts[0], new RegExp(post), at);
    }
  }
});

test('an app that the limit kept unchecked for over two hours is a problem', () => {
  const now = start + 10 * HOUR;
  const late = (hours: number, watchFrom = config.watchFrom) =>
    unchecked(
      { throw: { ...config, watchFrom } },
      { throw: { ...emptyState(), checkedAt: now - hours * HOUR }, dial: emptyState() },
      now,
    );
  assert.deepEqual(late(1.9), []);
  assert.deepEqual(late(2.1), ['throw']);
  // One that was only just switched over has had no time yet.
  assert.deepEqual(late(9, '2026-12-20T09:00:00Z'), []);
});
