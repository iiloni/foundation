// Runs on the development server every 15 minutes (tools/units/) and looks after the scheduled
// full runs on `main` of the apps that have one:
//
//   node tools/watch-full-runs.ts --config <file>            check every app once
//   node tools/watch-full-runs.ts --config <file> --status   only report; fails if checks stopped
//
// GitHub is asked, so nothing has to reach this server. A failed run that a repeat confirms gets
// one task on the app's board, and its orchestrator is told. On GitHub the tool can do two things
// (see `act`): rerun the failed jobs of a full run once, and start a full run that is overdue.
//
// The state file remembers what was already done. Every step is saved before the next one, so a
// crash repeats a step at worst: the board ignores a repeated write, and a message may come twice.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { z } from 'zod';
import { hasSchedule } from '../files/scripts/change-scope.ts';
import { requiredJobs } from '../files/scripts/pr-ci-reuse.ts';
import { failedTests } from '../files/scripts/repeat-failures.ts';
import { passedCi, standingFailures } from '../files/scripts/wait-for-ci.ts';
import { apps as knownApps } from './apps.ts';
import { ask, forget, type Gh, loadMemory, RateLimited, reader } from './github-quota.ts';

const HOUR = 60 * 60_000;
/** The schedule is every 4 hours, and GitHub can start it late. */
const OVERDUE = 5 * HOUR;
const LONGEST_RUN = 4 * HOUR;
/** GitHub's request limit starts anew every hour, so two hours without a check is a problem. */
const LONGEST_PAUSE = 2 * HOUR;
const DAY = 24 * HOUR;
/** How long a run that was started, or a rerun, may take to show up. */
const APPEARS = HOUR;
const REPEAT_JOB = 'repeat failures';

const appSchema = z.strictObject({
  /** Runs and merges before this are not looked at. */
  watchFrom: z.iso.datetime(),
  project: z.uuid(),
  status: z.uuid(),
  tag: z.uuid(),
  thread: z.string().min(1),
  /** The jobs of a full pass, if not the usual four. */
  fullJobs: z.array(z.string().min(1)).min(1).optional(),
});
const configSchema = z.strictObject({
  /** The board helper, from the config's own folder. */
  boardHelper: z.string().min(1),
  apps: z.record(z.string(), appSchema).refine((apps) => Object.keys(apps).length > 0),
});
export type AppConfig = z.infer<typeof appSchema>;

export function parseConfig(text: string) {
  const config = configSchema.parse(JSON.parse(text));
  for (const slug of Object.keys(config.apps)) {
    if (!knownApps.some((app) => app.slug === slug)) throw new Error(`Unknown app: ${slug}`);
  }
  return config;
}

const incidentSchema = z.object({
  operationId: z.string(),
  at: z.number(),
  /** What goes on the board, or null for a flake, which is only a message. */
  task: z.object({ title: z.string(), body: z.string() }).nullable(),
  message: z.string(),
  /** Decided before anything is written: a new task, or the key of the open one. */
  target: z.string().optional(),
  key: z.string().optional(),
  told: z.boolean().default(false),
});
type Incident = z.infer<typeof incidentSchema>;
const appStateSchema = z.object({
  checkedAt: z.number().default(0),
  /** Per commit, the runs that were already dealt with. */
  settled: z.record(z.string(), z.string()).default({}),
  reruns: z.record(z.string(), z.number()).default({}),
  started: z.object({ at: z.number(), oldest: z.string() }).nullable().default(null),
  incidents: z.record(z.string(), incidentSchema).default({}),
});
export type AppState = z.infer<typeof appStateSchema>;
const stateSchema = z.record(z.string(), appStateSchema);
export const emptyState = (): AppState => appStateSchema.parse({});

const runSchema = z.object({
  id: z.number().int().positive(),
  head_sha: z.string(),
  head_branch: z.string().nullable(),
  path: z.string(),
  event: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  run_attempt: z.number().int().positive(),
  created_at: z.string(),
  run_started_at: z.string(),
  html_url: z.string(),
});
type Run = z.infer<typeof runSchema>;
const jobsSchema = z.object({
  total_count: z.number(),
  jobs: z.array(
    z.object({
      name: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
      run_attempt: z.number(),
    }),
  ),
});
const commitSchema = z.object({
  sha: z.string(),
  commit: z.object({ message: z.string(), committer: z.object({ date: z.string() }) }),
});

/** Everything outside this process, for one app. */
export type World = {
  now: () => number;
  /** Reads from the app's repository on GitHub. Throws `RateLimited` like the next two. */
  read: (endpoint: string) => Promise<unknown>;
  /** Changes something there. */
  post: (endpoint: string, fields?: Record<string, string>) => Promise<void>;
  /** The Playwright reports of a failed run. */
  reports: (runId: number) => Promise<unknown[]>;
  board: (tool: string, input: Record<string, unknown>) => Promise<unknown>;
  /** False when the thread waits for an answer, which the message would become. */
  tell: (thread: string, message: string) => Promise<boolean>;
  save: () => void;
};

/** The only two changes this tool may make on GitHub, and only in the four apps. */
export function act(repo: string, endpoint: string, fields: Record<string, string> = {}) {
  const rerun = /^actions\/runs\/[1-9]\d*\/rerun-failed-jobs$/.test(endpoint);
  const start = endpoint === 'actions/workflows/ci.yml/dispatches';
  const allowed =
    knownApps.some((app) => app.repo === repo) &&
    ((rerun && Object.keys(fields).length === 0) ||
      (start && JSON.stringify(fields) === '{"ref":"main"}'));
  if (!allowed) throw new Error(`Refusing to change ${repo}: ${endpoint}`);
  return [
    'api',
    '--method',
    'POST',
    `repos/${repo}/${endpoint}`,
    ...Object.entries(fields).flatMap(([key, value]) => ['-f', `${key}=${value}`]),
  ];
}

export function uuidv7(now: number) {
  const hex = now.toString(16).padStart(12, '0') + randomBytes(10).toString('hex');
  const variant = ((Number.parseInt(hex[16], 16) & 3) | 8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const failed = (run: { status: string; conclusion: string | null }) =>
  run.status === 'completed' && run.conclusion !== 'success';

/** What GitHub knows about one app's `main`, asked for at most once per check. */
function github(world: World, config: AppConfig) {
  const required = config.fullJobs ?? requiredJobs;
  const remember = <T>(load: (key: string) => Promise<T>) => {
    const known = new Map<string, Promise<T>>();
    return (key: string) => {
      const value = known.get(key) ?? load(key);
      known.set(key, value);
      return value;
    };
  };
  const jobs = remember(async (id) => {
    const found: z.infer<typeof jobsSchema>['jobs'] = [];
    for (let page = 1; ; page++) {
      const part = jobsSchema.parse(
        await world.read(`actions/runs/${id}/jobs?filter=all&per_page=100&page=${page}`),
      );
      found.push(...part.jobs);
      if (found.length >= part.total_count) return { jobs: found };
      if (!part.jobs.length) throw new Error(`GitHub left out some jobs of run ${id}.`);
    }
  });
  const compared = remember(async (range) => {
    try {
      const found = await world.read(`compare/${range}`);
      return z
        .object({ status: z.string(), total_commits: z.number(), commits: z.array(commitSchema) })
        .parse(found);
    } catch (error) {
      if (/HTTP 404/.test(String(error)))
        return { status: 'missing', total_commits: 0, commits: [] };
      throw error;
    }
  });
  const compare = async (base: string, head: string) =>
    (await compared(`${base}...${head}`)).status;
  const list = async (query: string) => {
    const found: Run[] = [];
    for (let page = 1; ; page++) {
      const part = z
        .object({ total_count: z.number(), workflow_runs: z.array(runSchema) })
        .parse(
          await world.read(`actions/workflows/ci.yml/runs?${query}&per_page=100&page=${page}`),
        );
      found.push(...part.workflow_runs);
      if (found.length >= part.total_count) return found;
      if (!part.workflow_runs.length) throw new Error(`GitHub left out some runs (${query}).`);
    }
  };

  return {
    jobs,
    compared,
    passed: async (sha: string, input: unknown) =>
      !!(await passedCi(sha, input, (id) => jobs(String(id)), required)),
    standing: (runs: Run[]) =>
      standingFailures({ workflow_runs: runs }, (id) => jobs(String(id)), compare, required),
    ofCommit: async (sha: string) => ({ workflow_runs: await list(`head_sha=${sha}`) }),
    /** Every full run on `main`, whatever started it, oldest first. */
    fullRuns: async () => {
      // A whole day, so that the next check asks the same and an unchanged answer is free.
      const month = Math.floor(world.now() / DAY - 30) * DAY;
      const from = Math.max(Date.parse(config.watchFrom), month);
      const created = `created=%3E%3D${new Date(from).toISOString().slice(0, 19)}Z`;
      const scheduled = await list(`event=schedule&branch=main&${created}`);
      const manual: Run[] = [];
      for (const run of await list(`event=workflow_dispatch&${created}`)) {
        // Anyone can start CI on a branch, which says nothing about `main`.
        if (['identical', 'behind'].includes(await compare('main', run.head_sha))) manual.push(run);
      }
      // A run can turn up twice when a new one moves the pages.
      return [...new Map([...scheduled, ...manual].map((run) => [run.id, run])).values()]
        .filter((run) => run.path === '.github/workflows/ci.yml')
        .sort((a, b) => a.id - b.id);
    },
    /** The oldest merge that no full run has reached yet, and the newest commit. */
    uncovered: async (runs: Run[]) => {
      const reached = new Set(runs.map((run) => run.head_sha));
      const commits = z
        .array(commitSchema)
        .min(1)
        .parse(await world.read('commits?sha=main&per_page=100'));
      let oldest: { sha: string; at: number } | null = null;
      for (const { sha, commit } of commits) {
        const at = Date.parse(commit.committer.date);
        if (reached.has(sha) || at < Date.parse(config.watchFrom)) break;
        oldest = { sha, at };
      }
      return oldest;
    },
  };
}
type Github = ReturnType<typeof github>;

type Verdict = 'passed' | 'flake' | 'again' | 'rerun' | 'wait' | 'not-full';

/** What the runs of one commit say, oldest run first. */
async function verdictOf(hub: Github, sha: string, runs: Run[], reran: (run: Run) => boolean) {
  const answer = (verdict: Verdict, run: Run) => ({ verdict, run });
  const running = runs.find((run) => run.status !== 'completed');
  if (running) return answer('wait', running);
  const input = { workflow_runs: runs };
  const passed = await hub.passed(sha, input);
  // A later run on a commit that failed stops at once, so the first one has the evidence.
  for (const run of runs) {
    if (!failed(run) && run.run_attempt === 1) continue;
    const { jobs } = await hub.jobs(String(run.id));
    const bad = jobs.filter((job) => !['success', 'skipped'].includes(job.conclusion ?? ''));
    if (bad.some((job) => job.name === REPEAT_JOB)) return answer('again', run);
    // Someone repeated a run that had passed.
    if (!failed(run) && !bad.length) continue;
    if (passed) return answer('flake', run);
    if (run.run_attempt > 1 || runs.some((other) => other.run_attempt > 1)) {
      return answer('again', run);
    }
    return reran(run) ? answer('wait', run) : answer('rerun', run);
  }
  if (passed || (await hub.passed(sha, await hub.ofCommit(sha)))) return answer('passed', runs[0]);
  // Green, yet not what a release accepts: a job was renamed, skipped or left out.
  return answer('not-full', runs[0]);
}

/** Ends in a period, so that no reference is the start of another. */
const reference = (key: string) => `Reference: ${key}.`;
const firstLine = (text: string) => text.split('\n')[0];
const shortSha = (sha: string) => sha.slice(0, 7);

async function mergesSince(
  hub: Github,
  world: World,
  state: AppState,
  runs: Run[],
  failedSha: string,
) {
  const green = runs
    .filter((run) => /^(passed|flake) /.test(state.settled[run.head_sha] ?? ''))
    .map((run) => run.head_sha);
  for (const sha of new Set(green.reverse())) {
    const { status, commits, total_commits } = await hub.compared(`${sha}...${failedSha}`);
    if (status !== 'ahead') continue;
    const more = total_commits - commits.length;
    return [
      `Merged since the last green full run, on ${shortSha(sha)}:`,
      '',
      ...commits.map((c) => `* ${shortSha(c.sha)} ${firstLine(c.commit.message)}`),
      ...(more > 0 ? [`* and ${more} more`] : []),
    ];
  }
  const recent = z
    .array(commitSchema)
    .parse(await world.read(`commits?sha=${failedSha}&per_page=20`));
  return [
    'No earlier green full run is known. The last merges before it:',
    '',
    ...recent.map((c) => `* ${shortSha(c.sha)} ${firstLine(c.commit.message)}`),
  ];
}

async function whatFailed(hub: Github, world: World, run: Run) {
  const { jobs } = await hub.jobs(String(run.id));
  const names = new Set(
    jobs
      .filter((job) => !['success', 'skipped'].includes(job.conclusion ?? ''))
      .map((job) => job.name)
      .filter((name) => !['validation', REPEAT_JOB].includes(name)),
  );
  let tests: string[] = [];
  try {
    tests = failedTests(await world.reports(run.id)).map(
      ({ project, file, line, title }) => `[${project}] ${file}:${line} › ${title}`,
    );
  } catch (error) {
    if (error instanceof RateLimited) throw error;
    // The jobs' names and the link still say where to look.
  }
  return { jobs: [...names], tests };
}

/**
 * Checks one app. Problems are collected, so that one of them does not hide the others. Only
 * GitHub's limit ends the check, with `RateLimited`: a later one goes on where this one stopped.
 */
export async function checkApp(name: string, config: AppConfig, state: AppState, world: World) {
  const errors: string[] = [];
  const attempt = async (what: string, step: () => Promise<void>) => {
    try {
      await step();
    } catch (error) {
      if (error instanceof RateLimited) throw error;
      errors.push(`${name}, ${what}: ${error instanceof Error ? error.message : error}`);
    }
  };
  const hub = github(world, config);
  const open = (key: string, incident: Pick<Incident, 'task' | 'message'>) => {
    if (state.incidents[key]) return;
    state.incidents[key] = incidentSchema.parse({
      ...incident,
      task: incident.task && {
        title: incident.task.title,
        body: `${incident.task.body}\n\n${reference(key)}`,
      },
      operationId: uuidv7(world.now()),
      at: world.now(),
    });
    world.save();
  };

  /** Saved first, so that no crash can lead to a second one. GitHub's limit means it did nothing. */
  const change = async (endpoint: string, undo: () => void, fields?: Record<string, string>) => {
    world.save();
    try {
      await world.post(endpoint, fields);
    } catch (error) {
      if (error instanceof RateLimited) {
        undo();
        world.save();
      }
      throw error;
    }
  };

  async function report(key: string, title: string, facts: string[], run?: Run) {
    if (state.incidents[key]) return;
    const body = [...facts];
    if (run) {
      const { jobs, tests } = await whatFailed(hub, world, run);
      if (jobs.length) body.push('', 'Failed jobs:', '', ...jobs.map((job) => `* ${job}`));
      if (tests.length) body.push('', 'Failed tests:', '', ...tests.map((test) => `* ${test}`));
      body.push('', ...(await mergesSince(hub, world, state, runs, run.head_sha)));
    }
    open(key, {
      task: { title: title.slice(0, 200), body: body.join('\n').slice(0, 40_000) },
      message: `${facts.join(' ')} Please start a worker on it.${
        failed(run ?? { status: '', conclusion: null })
          ? ' No release goes out until a full run on this commit or a later one passes.'
          : ''
      }`,
    });
  }

  let runs: Run[] = [];
  let limited: unknown;
  await attempt('full runs', async () => {
    runs = await hub.fullRuns();
    for (const sha of new Set(runs.map((run) => run.head_sha))) {
      const own = runs.filter((run) => run.head_sha === sha);
      await attempt(shortSha(sha), async () => {
        const seen = own.map((run) => `${run.id}:${run.run_attempt}:${run.conclusion}`).join(',');
        if (state.settled[sha]?.endsWith(` ${seen}`)) return;
        const { verdict, run } = await verdictOf(hub, sha, own, (it) => it.id in state.reruns);
        const at = `${name}'s full run on main at ${shortSha(sha)}`;
        const age = world.now() - Date.parse(run.run_started_at);
        if (verdict === 'wait') {
          if (run.status !== 'completed') {
            if (age <= LONGEST_RUN) return;
            await report(
              `full-run-${run.id}-${run.run_attempt}-unfinished`,
              `Full run on main does not finish (${shortSha(sha)})`,
              [`${at} has not finished after ${Math.floor(age / HOUR)} hours: ${run.html_url}`],
            );
          } else if (world.now() - state.reruns[run.id] > APPEARS) {
            await report(
              `full-run-${run.id}`,
              `Full run on main failed (${shortSha(sha)})`,
              [`${at} failed, and its jobs could not be rerun: ${run.html_url}`],
              run,
            );
          }
          return;
        }
        if (verdict === 'rerun') {
          state.reruns[run.id] = world.now();
          await change(`actions/runs/${run.id}/rerun-failed-jobs`, () => {
            delete state.reruns[run.id];
          });
          return;
        }
        if (verdict === 'again') {
          await report(
            `full-run-${run.id}`,
            `Full run on main failed (${shortSha(sha)})`,
            [`${at} failed, and failed again when repeated: ${run.html_url}`],
            run,
          );
        } else if (verdict === 'not-full') {
          await report(
            `full-run-${run.id}-partial`,
            `Full run on main is green but incomplete (${shortSha(sha)})`,
            [
              `${at} is green, but without every job of a full pass: ${run.html_url}`,
              'Was a job renamed, skipped or removed?',
            ],
          );
        } else if (verdict === 'flake') {
          const { jobs, tests } = await whatFailed(hub, world, run);
          const what = (tests.length ? tests : jobs).join('; ') || 'unknown';
          open(`full-run-${run.id}-flake`, {
            task: null,
            message: `Flake report. ${at} failed and passed when repeated: ${run.html_url} What failed: ${what}. Nothing is on the board yet. PLAYBOOK.md §4 has the steps.`,
          });
        }
        state.settled[sha] = `${verdict} ${seen}`;
        world.save();
      });
    }

    // Without the list of runs, every merge would look like one that no full run has reached.
    await attempt('overdue runs', async () => {
      const oldest = await hub.uncovered(runs);
      if (!oldest || world.now() - oldest.at <= OVERDUE) return;
      if (state.started?.oldest === oldest.sha) {
        if (world.now() - state.started.at <= APPEARS) return;
        await report(
          `full-run-missing-${shortSha(oldest.sha)}`,
          'Full run on main does not start',
          [
            `${name}'s main has had no full run since ${shortSha(oldest.sha)} merged ${Math.floor((world.now() - oldest.at) / HOUR)} hours ago. Starting one did not help.`,
          ],
        );
        return;
      }
      const before = state.started;
      state.started = { at: world.now(), oldest: oldest.sha };
      const undo = () => {
        state.started = before;
      };
      await change('actions/workflows/ci.yml/dispatches', undo, { ref: 'main' });
    });
  }).catch((error) => {
    limited = error;
  });

  for (const [key, incident] of Object.entries(state.incidents)) {
    if (incident.told) continue;
    await attempt(key, () => deliver(name, key, incident, config, world));
  }
  if (limited) throw limited;
  if (!errors.length) {
    state.checkedAt = world.now();
    world.save();
  }
  return errors;
}

const tasksSchema = z.object({ items: z.array(z.object({ key: z.string() })) });

/** Puts an incident on the board, then tells the orchestrator. Safe to repeat from any point. */
async function deliver(
  name: string,
  key: string,
  incident: Incident,
  config: AppConfig,
  world: World,
) {
  if (incident.task && !incident.key) {
    const find = async (query: string, category?: string) =>
      tasksSchema.parse(
        await world.board('list_tasks', {
          projectId: config.project,
          query,
          limit: 50,
          ...(category && { category }),
        }),
      ).items;
    if (!incident.target) {
      // Only matters if the state file was lost: it may be on the board already.
      const [filed] = await find(reference(key));
      const open = [
        ...(await find('Reference: full-run-', 'active')),
        ...(await find('Reference: full-run-', 'backlog')),
      ];
      for (const { key: task } of filed ? [] : open) {
        const comments = { limit: 20 };
        const shown = JSON.stringify(await world.board('get_task', { task, comments }));
        if (shown.includes(reference(key))) incident.key ??= task;
      }
      if (filed) incident.key = filed.key;
      if (!incident.key) incident.target = open[0]?.key ?? 'new';
      world.save();
    }
    if (!incident.key) {
      const { operationId, target, task } = incident;
      if (target === 'new') {
        const created = await world.board('create_task', {
          operationId,
          projectId: config.project,
          statusId: config.status,
          primaryTagId: config.tag,
          priority: 2,
          title: task.title,
          description: task.body,
        });
        incident.key = z.object({ task: z.object({ key: z.string() }) }).parse(created).task.key;
      } else {
        await world.board('add_comment', { operationId, task: target, body: task.body });
        incident.key = target;
      }
      world.save();
    }
  }
  const where = incident.key ? ` The details are on ${incident.key}.` : '';
  if (!(await world.tell(config.thread, `${incident.message}${where}`))) {
    if (world.now() - incident.at > APPEARS) {
      throw new Error(`${name}'s orchestrator waits for an answer, so it can't be told yet.`);
    }
    return;
  }
  incident.told = true;
  world.save();
}

/** For a person or an agent to read. Returns what is wrong with the checks themselves. */
export async function statusOf(name: string, config: AppConfig, state: AppState, world: World) {
  const problems: string[] = [];
  const hub = github(world, config);
  const runs = await hub.fullRuns();
  const hours = (at: number) => `${((world.now() - at) / HOUR).toFixed(1)} hours ago`;
  if (world.now() - state.checkedAt > HOUR) {
    problems.push(`last checked ${state.checkedAt ? hours(state.checkedAt) : 'never'}`);
  }
  const oldest = await hub.uncovered(runs);
  if (oldest && world.now() - oldest.at > OVERDUE + APPEARS) {
    problems.push(`no full run since ${shortSha(oldest.sha)} merged ${hours(oldest.at)}`);
  }
  const waiting = Object.values(state.incidents).filter((incident) => !incident.told).length;
  if (waiting) problems.push(`${waiting} report(s) not delivered`);
  const last = runs.at(-1);
  const facts = [
    last
      ? `last full run ${last.conclusion ?? last.status}, started ${hours(Date.parse(last.created_at))}`
      : 'no full run yet',
    ...(await hub.standing(runs)).map((run) => `releases blocked by ${run.html_url}`),
  ];
  return { problems, line: `${name}: ${[...facts, ...problems].join('; ')}` };
}

/** A state file that can't be read is set aside: the board still shows what was reported. */
export function loadState(path: string, readOnly = false) {
  if (!existsSync(path)) return {};
  try {
    return stateSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    if (readOnly) throw new Error(`${path} could not be read. The next check sets it aside.`);
    renameSync(path, `${path}.broken`);
    console.error(`${path} could not be read. It is now ${path}.broken, and a new one starts.`);
    return {};
  }
}

export function saveState(path: string, state: object) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.new`, JSON.stringify(state, null, 1));
  renameSync(`${path}.new`, path);
}

/** The apps that GitHub's limit has kept from being checked for too long. */
export function unchecked(
  apps: Record<string, AppConfig>,
  state: Record<string, AppState>,
  now: number,
) {
  return Object.entries(state)
    .filter(([slug, { checkedAt }]) => {
      const app = apps[slug];
      return app && now - Math.max(checkedAt, Date.parse(app.watchFrom)) > LONGEST_PAUSE;
    })
    .map(([slug]) => slug);
}

async function main() {
  const { values } = parseArgs({
    options: {
      config: { type: 'string' },
      status: { type: 'boolean' },
      state: {
        type: 'string',
        default: join(homedir(), '.local/state/foundation/full-runs.json'),
      },
    },
  });
  if (!values.config) throw new Error('Pass --config <file>.');
  const configPath = resolve(values.config);
  const config = parseConfig(readFileSync(configPath, 'utf8'));
  const helper = resolve(dirname(configPath), config.boardHelper);
  if (!existsSync(helper)) throw new Error(`No board helper at ${helper}.`);
  const statePath = resolve(values.state);
  const state = loadState(statePath, values.status);
  const exec = promisify(execFile);
  const run = async (command: string, args: string[]) =>
    (await exec(command, args, { timeout: 60_000, maxBuffer: 64 * 1024 * 1024 })).stdout;
  const gh: Gh = async (args) => {
    try {
      return await run('gh', args);
    } catch (error) {
      // It also fails on answers such as "not modified", after printing them.
      const { stdout } = error as { stdout?: string };
      if (stdout?.startsWith('HTTP/')) return stdout;
      throw error;
    }
  };

  const memoryPath = `${statePath.replace(/\.json$/, '')}-github.json`;
  const memory = loadMemory(memoryPath);
  const { read, spent } = reader(gh, memory);
  const problems: string[] = [];
  let limited = memory.pausedUntil > Date.now() ? new RateLimited(memory.pausedUntil) : null;
  for (const { slug, name, repo } of limited ? [] : knownApps) {
    try {
      const raw = ['-H', 'Accept: application/vnd.github.raw+json'];
      const endpoint = `repos/${repo}/contents/.github/workflows/ci.yml?ref=main`;
      const switchedOn = hasSchedule(z.string().parse(await read(endpoint, raw)));
      const app = config.apps[slug];
      if (!switchedOn) {
        console.log(`${name}: no scheduled full run`);
        // Nothing to look at is a check too, for an app that was switched back.
        if (state[slug] && !values.status) {
          state[slug].checkedAt = Date.now();
          saveState(statePath, state);
        }
        continue;
      }
      if (!app) throw new Error('has a scheduled full run, but the config leaves it out');
      state[slug] ??= emptyState();
      const world: World = {
        now: Date.now,
        read: (path) => read(`repos/${repo}/${path}`),
        post: async (path, fields) => {
          await ask(gh, act(repo, path, fields).slice(1), Date.now());
          console.log(`${name}: ${path}`);
        },
        reports: async (id) => {
          const directory = mkdtempSync(join(tmpdir(), 'full-run-'));
          try {
            await run('gh', [
              ...['run', 'download', String(id), '--repo', repo],
              ...['--pattern', 'e2e-report-*', '--dir', directory],
            ]);
            return globSync('**/*.json', { cwd: directory }).map((path) =>
              JSON.parse(readFileSync(join(directory, path), 'utf8')),
            );
          } catch (error) {
            // This command does not say when the limit ends, which takes an hour at most.
            if (/rate limit/i.test(String(error))) throw new RateLimited(Date.now() + HOUR);
            throw error;
          } finally {
            rmSync(directory, { recursive: true, force: true });
          }
        },
        board: async (tool, input) =>
          JSON.parse(await run('python3', [helper, 'call', tool, JSON.stringify(input)])),
        tell: async (thread, message) => {
          const shown = await run('t3', ['thread', 'show', '--messages', '1', '--json', thread]);
          const { pendingRequestCount } = z
            .object({ thread: z.object({ pendingRequestCount: z.number() }) })
            .parse(JSON.parse(shown)).thread;
          if (pendingRequestCount) return false;
          await run('t3', ['thread', 'send', thread, message]);
          return true;
        },
        save: () => saveState(statePath, state),
      };
      if (values.status) {
        const found = await statusOf(name, app, state[slug], world);
        console.log(found.line);
        problems.push(...found.problems.map((problem) => `${name}: ${problem}`));
      } else {
        problems.push(...(await checkApp(name, app, state[slug], world)));
      }
    } catch (error) {
      if (error instanceof RateLimited) {
        limited = error;
        break;
      }
      problems.push(`${name}: ${error instanceof Error ? error.message : error}`);
    }
  }
  if (!values.status) {
    memory.pausedUntil = limited?.until ?? 0;
    saveState(memoryPath, forget(memory, Date.now()));
  }
  console.log(`GitHub: ${spent.counted} answers counted, ${spent.unchanged} unchanged`);
  if (limited) {
    console.log(limited.message);
    const late = unchecked(config.apps, state, Date.now());
    if (values.status) problems.push(`${limited.message} This status is incomplete.`);
    else if (late.length) problems.push(`Not checked for over 2 hours: ${late.join(', ')}`);
  }
  if (problems.length) throw new Error(problems.join('\n'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
