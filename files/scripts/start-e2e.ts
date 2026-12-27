// Starts this repo's `.github/workflows/e2e.yml` on GitHub and prints the link of the run. Repeats
// first wait for room there, since GitHub can hold up a merge to run them. Nothing else waits.
//
// It works on the repo it is called from, and needs no dependencies.
import { execFile } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';

/** Jobs that GitHub runs at once, over all of the owner's repos. */
const PLACES = 40;
/** Places that repeats leave to others. */
const KEEP_FREE = 10;
/** Jobs that one run may have at once. The limit itself is in each repo's `e2e.yml`. */
const OWN_JOBS = 4;
const LOOK_EVERY = 5 * 60_000;
const WAIT_AT_MOST = 60 * 60_000;

/** For each request, so that one that hangs can't hold up the start. */
const REQUEST_LIMIT = 20_000;
/** For the start itself. Giving up on it early leaves open whether there is a run. */
const START_LIMIT = 2 * 60_000;
/** What GitHub asks for when it refuses many requests at once and names no time. */
const SHORT_REFUSAL = 60_000;
// All agents share GitHub's limit of 5,000 requests an hour, so a look asks for little:
/** Repos without a push for this long are left out. */
const QUIET_AFTER = 7 * 24 * 60 * 60_000;
/** GitHub takes no more IDs than this in one query. */
const IDS_AT_ONCE = 100;
/** Jobs beside which repeats may start. */
const ROOM_AT = PLACES - KEEP_FREE - OWN_JOBS;

const HELP = `Starts chosen end-to-end tests on GitHub and prints the link of the run.

  node scripts/start-e2e.ts [--ref <branch>] [-f <input>=<value>]...

  -r, --ref        a pushed branch that has e2e.yml (default: the current one)
  -f, --raw-field  an input of e2e.yml, passed on as it is

  node scripts/start-e2e.ts -f specs='e2e/a.spec.ts e2e/b.spec.ts'
  node scripts/start-e2e.ts -f specs=e2e/a.spec.ts -f repeat=20

It first checks the inputs, as far as the branch's e2e.yml tells what they may be.
With a "repeat" above 1 it waits, for ${WAIT_AT_MOST / 60_000} minutes at most, until GitHub has room.
If GitHub refuses the start because all agents together have asked too much, repeats wait until
it takes requests again, up to an hour, then for room as before, and try once more. Anything
else fails at once. If it says that the run may have started, look before you start it again.
AGENTS: RUN REPEATS IN THE BACKGROUND, or the wait blocks you.
The run takes the newest commit that is on GitHub when it starts.`;

export type Run = (command: string, args: string[], limit?: number) => Promise<string>;
export type Api = {
  get: (path: string) => Promise<unknown>;
  query: (query: string, variables: object) => Promise<unknown>;
};
type Clock = {
  now: () => number;
  sleep: (ms: number) => Promise<unknown>;
  log: (line: string) => void;
};
const realClock: Clock = {
  now: Date.now,
  sleep: (ms) => setTimeout(ms),
  // Only the link goes to stdout.
  log: (line) => console.error(line),
};

/** Runs a command, for at most `usual` ms unless it is given a limit of its own. */
export const runner =
  (usual = REQUEST_LIMIT): Run =>
  async (command, args, limit = usual) => {
    try {
      const { stdout } = await promisify(execFile)(command, args, {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 ** 2,
        timeout: limit,
        killSignal: 'SIGKILL',
        // It has no one to ask for a password.
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' },
      });
      return stdout.trim();
    } catch (error) {
      const { killed, stdout, stderr, message } = error as Error & {
        killed?: boolean;
        stdout?: string;
        stderr?: string;
      };
      const name = `${command} ${args[0]}`;
      if (killed) throw new Error(`${name} gave no answer within ${limit / 1000} seconds`);
      throw new Error(`${name} failed: ${stderr?.trim() || message}`, { cause: stdout });
    }
  };

/**
 * GitHub's API without a process per request, as many run at once. It keeps what it reads: an
 * answer that has not changed since doesn't count towards GitHub's limit of requests.
 */
export function github(token: string, limit = REQUEST_LIMIT, url = 'https://api.github.com'): Api {
  const kept = new Map<string, { etag: string; answer: unknown }>();
  const ask = (path: string, headers: Record<string, string>, body?: string) =>
    fetch(`${url}/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        ...headers,
      },
      body,
      signal: AbortSignal.timeout(limit),
    });
  return {
    get: async (path) => {
      const known = kept.get(path);
      const response = await ask(path, known ? { 'if-none-match': known.etag } : {});
      if (known && response.status === 304) return known.answer;
      if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
      const answer: unknown = await response.json();
      const etag = response.headers.get('etag');
      if (etag) kept.set(path, { etag, answer });
      return answer;
    },
    query: async (query, variables) => {
      const response = await ask('graphql', {}, JSON.stringify({ query, variables }));
      if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
      // It answers 200 to a query that failed, wholly or in part.
      const { data, errors } = (await response.json()) as { data: unknown; errors?: unknown[] };
      if (errors) throw new Error(`GitHub answered ${JSON.stringify(errors).slice(0, 200)}`);
      return data;
    },
  };
}

const JOBS = `query ($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on WorkflowRun {
      checkSuite {
        queued: checkRuns(filterBy: { status: QUEUED }) { totalCount }
        running: checkRuns(filterBy: { status: IN_PROGRESS }) { totalCount }
      }
    }
  }
}`;
type Total = { totalCount: number };
type Jobs = { nodes: { checkSuite: { queued: Total; running: Total } }[] };

/** Jobs that run or wait in the owner's repos. Fails unless all of them are known. */
export async function countJobs(run: Run, { get, query }: Api, now = Date.now()) {
  const owner = await run('gh', ['repo', 'view', '--json', 'owner', '--jq', '.owner.login']);
  const fields = ['--no-archived', '--limit', '1000', '--json', 'nameWithOwner,pushedAt'];
  const repos: { nameWithOwner: string; pushedAt: string }[] = JSON.parse(
    await run('gh', ['repo', 'list', owner, ...fields]),
  );
  const active = repos.filter(({ pushedAt }) => now - Date.parse(pushedAt) < QUIET_AFTER);

  const lists = await Promise.all(
    active.flatMap(({ nameWithOwner: repo }) =>
      ['queued', 'in_progress'].map(async (status) => {
        const path = `repos/${repo}/actions/runs?status=${status}&per_page=100`;
        const { workflow_runs: runs } = (await get(path)) as {
          workflow_runs: { node_id: string }[];
        };
        return runs.map((entry) => entry.node_id);
      }),
    ),
  );
  // A run that starts between the two requests is in both lists.
  const ids = [...new Set(lists.flat())];
  const chunks = Array.from({ length: Math.ceil(ids.length / IDS_AT_ONCE) }, (_, index) =>
    ids.slice(index * IDS_AT_ONCE, (index + 1) * IDS_AT_ONCE),
  );
  const answers = await Promise.all(chunks.map((chunk) => query(JOBS, { ids: chunk })));
  return answers
    .flatMap((answer) => (answer as Jobs).nodes)
    .reduce((sum, { checkSuite: { queued, running } }) => {
      return sum + queued.totalCount + running.totalCount;
    }, 0);
}

function jobCounter(run: Run) {
  let api: Api | undefined;
  return async () => {
    api ??= github(await run('gh', ['auth', 'token']));
    return countJobs(run, api);
  };
}

/** Returns once repeats may start. A count that fails never stops them. */
export async function waitForRoom(count: () => Promise<number>, { now, sleep, log }: Clock) {
  const end = now() + WAIT_AT_MOST;
  while (true) {
    let busy: number;
    try {
      busy = await count();
    } catch (error) {
      const reason = error instanceof Error ? error.message : error;
      log(`Starting without a count of GitHub's jobs: ${reason}.`);
      return;
    }
    if (busy <= ROOM_AT) return;
    const left = end - now();
    if (left <= 0) {
      log(`Still ${busy} jobs on GitHub after ${WAIT_AT_MOST / 60_000} minutes. Starting anyway.`);
      return;
    }
    const pause = Math.min(LOOK_EVERY, left);
    log(
      `No room for repeats: ${busy} jobs run or wait on GitHub, and they start at ${ROOM_AT} or fewer. Looking again in ${Math.ceil(pause / 60_000)} min.`,
    );
    await sleep(pause);
  }
}

/**
 * When GitHub takes requests again, by its answer to one like the one it refused. It has a limit
 * per hour, and a second one for many requests at once that is over within minutes.
 */
async function limitResets(run: Run, now: number) {
  const workflow = 'repos/{owner}/{repo}/actions/workflows/e2e.yml';
  const answer = await run('gh', ['api', '--include', workflow]).catch((error) => error.cause);
  // An answer that is not a refusal counts another hour than the one that is used up.
  if (!/^HTTP\S* (403|429)/.test(String(answer))) return undefined;
  const header = (name: string) => String(answer).match(new RegExp(`^${name}: *(\\d+)`, 'im'))?.[1];
  const wait = header('retry-after');
  // Every answer says when the hour is over, also while it is not used up.
  const reset = header('x-ratelimit-remaining') === '0' && header('x-ratelimit-reset');
  if (!wait && !reset) return now + SHORT_REFUSAL;
  return Math.max(wait ? now + Number(wait) * 1000 : 0, Number(reset || 0) * 1000);
}

/** Fails if GitHub doesn't have the newest commit of the branch here. Returns the one it has. */
export async function requirePushed(run: Run, branch: string) {
  const ref = `refs/heads/${branch}`;
  const [remote] = (await run('git', ['ls-remote', 'origin', ref])).split(/\s/);
  if (!remote) throw new Error(`The branch ${branch} is not on GitHub. Push it first.`);
  const local = await run('git', ['for-each-ref', '--format=%(objectname)', ref]);
  if (!local || local === remote) return remote;
  // Someone else may have pushed since. Then the commit here is still part of what is there.
  await run('git', ['fetch', '--quiet', 'origin', ref]);
  const missing = await run('git', ['rev-list', '--count', local, `^${remote}`]);
  if (missing !== '0') {
    throw new Error(`The newest commit of ${branch} is not on GitHub. Push it first.`);
  }
  return remote;
}

/** The lines inside the first `key:` that has a line of its own. */
function block(lines: string[], key: string) {
  const start = lines.findIndex((line) => new RegExp(`^ *${key}: *(#.*)?$`).test(line));
  if (start < 0) return [];
  const depth = lines[start].search(/\S/);
  const inside = lines.slice(start + 1).filter((line) => /^ *[^\s#]/.test(line));
  const end = inside.findIndex((line) => line.search(/\S/) <= depth);
  return end < 0 ? inside : inside.slice(0, end);
}

/**
 * The inputs that a workflow takes, with their defaults. It reads YAML as these files are usually
 * written, and returns nothing if this one is written in another way.
 */
export function workflowInputs(workflow: string) {
  const lines = block(block(workflow.split(/\r?\n/), 'workflow_dispatch'), 'inputs');
  const depth = lines[0]?.search(/\S/);
  const inputs = new Map<string, string>();
  for (const line of lines.filter((each) => each.search(/\S/) === depth)) {
    const name = line.match(/^ *([\w-]+): *(#.*)?$/)?.[1];
    if (!name) return undefined;
    const own = block(lines, name);
    const setting = own
      .filter((each) => each.search(/\S/) === own[0].search(/\S/))
      .map((each) => each.match(/^ *default: *(?:'([^']*)'|"([^"]*)"|([^#]*?)) *(?:#.*)?$/))
      .find(Boolean);
    inputs.set(name, setting?.[1] ?? setting?.[2] ?? setting?.[3] ?? '');
  }
  return inputs.size ? inputs : undefined;
}

/**
 * Fails if GitHub would refuse the inputs, or the run would end at once because of them: nobody
 * should wait an hour for that. What the inputs mean is known only for a workflow that hands them
 * to the same chosen-e2e.ts as here. All others only have their names checked, and what can't be
 * read is let through.
 */
export async function checkInputs(run: Run, commit: string, given: Record<string, string>) {
  const show = () => run('git', ['show', `${commit}:.github/workflows/e2e.yml`]);
  const workflow = await show()
    // A branch that is only on GitHub.
    .catch(() => run('git', ['fetch', '--quiet', 'origin', commit]).then(show))
    .catch(() => '');
  const inputs = workflowInputs(workflow);
  if (!inputs) return;
  const unknown = Object.keys(given).filter((name) => !inputs.has(name));
  if (unknown.length) {
    throw new Error(
      `e2e.yml has no input ${unknown.join(', ')} on that branch, only ${[...inputs.keys()].join(', ')}.`,
    );
  }
  const known = ['specs', 'name', 'layout', 'repeat', 'machines'];
  if (!/\bscripts\/chosen-e2e\.ts plan\b/.test(workflow)) return;
  if (!known.every((name) => inputs.has(name))) return;
  const own = fileURLToPath(new URL('./chosen-e2e.ts', import.meta.url));
  const [theirs, ours] = await Promise.all([
    run('git', ['rev-parse', `${commit}:scripts/chosen-e2e.ts`]).catch(() => undefined),
    run('git', ['hash-object', own]).catch(() => undefined),
  ]);
  if (!theirs || theirs !== ours) return;
  // It needs a package, which may not be installed here. GitHub then finds what is wrong.
  const script = await import('./chosen-e2e.ts').catch(() => undefined);
  const files = await run('git', ['ls-tree', '-r', '--full-tree', '--name-only', commit, 'e2e/'])
    .then((list) => new Set(list.split('\n')))
    .catch(() => undefined);
  if (!script || !files) return;
  const values = Object.entries({ ...Object.fromEntries(inputs), ...given });
  const env = Object.fromEntries(values.map(([name, value]) => [name.toUpperCase(), value]));
  script.readInputs(env, (path) => files.has(path));
}

/** Failures of `gh` after which there is no run: GitHub refused it, or never heard of it. */
const NOT_STARTED =
  /HTTP 4\d\d|rate limit|connection refused|no such host|error connecting to|gh auth login|ENOENT/i;

/** The start failed in a way that leaves open whether GitHub had already accepted it. */
class MayHaveStarted extends Error {}

/** Starts the run that `args` asks for and returns its link, if `gh` tells it. */
export async function start(
  args: string[],
  run: Run = runner(),
  count = jobCounter(run),
  clock = realClock,
) {
  const { values } = parseArgs({
    args,
    options: {
      ref: { type: 'string', short: 'r' },
      'raw-field': { type: 'string', short: 'f', multiple: true, default: [] },
    },
  });
  const inputs = values['raw-field'];
  const bad = inputs.find((input) => !/^[^=]+=/.test(input));
  if (bad !== undefined) throw new Error(`"${bad}" is not an input such as repeat=20.`);
  const branch = values.ref ?? (await run('git', ['branch', '--show-current']));
  if (!branch) throw new Error('No branch is checked out here. Name one with --ref.');
  const commit = await requirePushed(run, branch);
  // Of an input given twice, the last one counts, as for `gh`.
  const given = Object.fromEntries(
    inputs.map((input) => [
      input.slice(0, input.indexOf('=')),
      input.slice(input.indexOf('=') + 1),
    ]),
  );
  await checkInputs(run, commit, given);

  const repeats = Number(given.repeat) > 1;
  if (repeats) await waitForRoom(count, clock);

  const fields = inputs.flatMap((input) => ['--raw-field', input]);
  const look = `gh run list --workflow e2e.yml --branch ${branch}`;
  const ask = () =>
    run('gh', ['workflow', 'run', 'e2e.yml', '--ref', branch, ...fields], START_LIMIT).catch(
      (error) => {
        const reason = error instanceof Error ? error.message : String(error);
        if (NOT_STARTED.test(reason)) throw error;
        throw new MayHaveStarted(
          `The run MAY HAVE STARTED: ${reason}. Look before you start it again, as it can take a minute to show up: ${look}`,
        );
      },
    );
  const said = await ask().catch(async (error) => {
    if (error instanceof MayHaveStarted || !/rate limit/i.test(String(error))) throw error;
    const short = /secondary rate limit/i.test(String(error));
    const refused = `The run was NOT started: ${short ? 'GitHub got too many requests at once' : "GitHub's limit of requests is used up"}.`;
    if (!repeats) throw new Error(`${refused} Try again ${short ? 'in a few minutes' : 'later'}.`);
    const reset =
      (await limitResets(run, clock.now())) ?? clock.now() + (short ? SHORT_REFUSAL : LOOK_EVERY);
    // A little later, as clocks differ.
    const pause = Math.min(Math.max(reset - clock.now(), 0) + 10_000, WAIT_AT_MOST);
    clock.log(`${refused} Trying once more in ${Math.ceil(pause / 60_000)} min.`);
    await clock.sleep(pause);
    // Others waited for the same moment.
    await waitForRoom(count, clock);
    return ask().catch((again) => {
      if (again instanceof MayHaveStarted) throw again;
      throw new Error(`The run was NOT started. ${again instanceof Error ? again.message : again}`);
    });
  });
  const link = said.match(/https:\S+\/actions\/runs\/\d+/)?.[0];
  if (!link) {
    clock.log(`Started. For its link: ${look}`);
  }
  return link;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(HELP);
  } else {
    try {
      const link = await start(args);
      if (link) console.log(link);
    } catch (error) {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    }
  }
}
