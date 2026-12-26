// Starts this repo's `.github/workflows/e2e.yml` on GitHub and prints the link of the run. Repeats
// first wait for room there, since GitHub can hold up a merge to run them. Nothing else waits.
//
// It works on the repo it is called from, and needs no dependencies.
import { execFile } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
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

With a "repeat" above 1 it waits, for ${WAIT_AT_MOST / 60_000} minutes at most, until GitHub has room.
If GitHub refuses the start because all agents together have asked too much, repeats try once
more when that limit resets, up to an hour later. Anything else fails at once.
AGENTS: RUN REPEATS IN THE BACKGROUND, or the wait blocks you.
The run takes the newest commit that is on GitHub when it starts.`;

export type Run = (command: string, args: string[]) => Promise<string>;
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

/** Runs a command, for at most `limit` ms. */
export const runner =
  (limit = REQUEST_LIMIT): Run =>
  async (command, args) => {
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

/** When GitHub takes requests again, by its answer to one like the one it refused. */
async function limitResets(run: Run) {
  const workflow = 'repos/{owner}/{repo}/actions/workflows/e2e.yml';
  const answer = await run('gh', ['api', '--include', workflow]).catch((error) => error.cause);
  // An answer that is not a refusal counts another hour than the one that is used up.
  if (!/^HTTP\S* (403|429)/.test(String(answer))) return undefined;
  const seconds = String(answer).match(/^x-ratelimit-reset: (\d+)/im)?.[1];
  return seconds && Number(seconds) * 1000;
}

/** Fails if GitHub doesn't have the newest commit of the branch here. */
export async function requirePushed(run: Run, branch: string) {
  const ref = `refs/heads/${branch}`;
  const [remote] = (await run('git', ['ls-remote', 'origin', ref])).split(/\s/);
  if (!remote) throw new Error(`The branch ${branch} is not on GitHub. Push it first.`);
  const local = await run('git', ['for-each-ref', '--format=%(objectname)', ref]);
  if (!local || local === remote) return;
  // Someone else may have pushed since. Then the commit here is still part of what is there.
  await run('git', ['fetch', '--quiet', 'origin', ref]);
  const missing = await run('git', ['rev-list', '--count', local, `^${remote}`]);
  if (missing !== '0') {
    throw new Error(`The newest commit of ${branch} is not on GitHub. Push it first.`);
  }
}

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
  await requirePushed(run, branch);

  const repeat = inputs.findLast((input) => input.startsWith('repeat='))?.slice('repeat='.length);
  const repeats = Number(repeat) > 1;
  if (repeats) await waitForRoom(count, clock);

  const fields = inputs.flatMap((input) => ['--raw-field', input]);
  const ask = () => run('gh', ['workflow', 'run', 'e2e.yml', '--ref', branch, ...fields]);
  const said = await ask().catch(async (error) => {
    if (!/rate limit/i.test(String(error))) throw error;
    const refused = "The run was NOT started: GitHub's limit of requests is used up.";
    if (!repeats) throw new Error(`${refused} Try again later.`);
    const reset = (await limitResets(run)) || clock.now() + LOOK_EVERY;
    // A little later, as clocks differ.
    const pause = Math.min(Math.max(reset - clock.now(), 0) + 10_000, WAIT_AT_MOST);
    clock.log(`${refused} Trying once more in ${Math.ceil(pause / 60_000)} min.`);
    await clock.sleep(pause);
    return ask().catch((again) => {
      throw new Error(`The run was NOT started. ${again instanceof Error ? again.message : again}`);
    });
  });
  const link = said.match(/https:\S+\/actions\/runs\/\d+/)?.[0];
  if (!link) {
    clock.log(`Started. For its link: gh run list --workflow e2e.yml --branch ${branch}`);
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
