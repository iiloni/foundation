import { execFile } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { scheduledFullRuns, taggedSquash } from './change-scope.ts';
import { prReader, requiredJobs, reusableMainRun } from './pr-ci-reuse.ts';

const runsSchema = z.object({
  workflow_runs: z.array(
    z.object({
      id: z.number().int().positive(),
      head_sha: z.string(),
      head_branch: z.string().nullable(),
      path: z.string(),
      event: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
      run_attempt: z.number().int().positive(),
      html_url: z.url(),
    }),
  ),
});
const jobsSchema = z.object({
  jobs: z.array(
    z.object({
      name: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
      run_attempt: z.number().int().positive(),
    }),
  ),
});
type ReadJobs = (runId: number) => Promise<unknown>;
/** GitHub's word for where `head` is from `base`, such as `ahead`. */
type Compare = (base: string, head: string) => Promise<string>;

/** Pauses before each further try of a read. */
const RETRY_PAUSES = [10_000, 30_000, 60_000];
/** The shortest one after a rate limit, as GitHub asks for. */
const LIMITED_PAUSE = 60_000;
const rateLimit = /rate limit|HTTP 429/i;

/** Whether a failed `gh` might work a little later: no connection, HTTP 5xx or a rate limit. */
function canPass(error: unknown) {
  const { killed, stderr, message } = error as { killed?: boolean; stderr?: string } & Error;
  // It gave no answer within its time.
  if (killed) return true;
  const said = stderr || message || '';
  const status = Number(said.match(/HTTP (\d{3})/)?.[1] ?? 0);
  if (status) return status >= 500 || status === 429 || (status === 403 && rateLimit.test(said));
  // The connection can also break in the middle of an answer, which `gh` words in other ways.
  return /^(Get "https:|error connecting to )|connection (reset|lost|timed out)|timeout|unexpected EOF|stream error/m.test(
    said,
  );
}

/**
 * Repeats a read that failed in a way that can pass, a few times and never beyond `until`, then
 * fails with the last error. Only for reads: a request to start CI may have worked all the same.
 */
export async function retryRead<T>(
  read: () => Promise<T>,
  until: number,
  now: () => number = Date.now,
  sleep: (ms: number) => Promise<unknown> = setTimeout,
): Promise<T> {
  for (const usual of RETRY_PAUSES) {
    try {
      return await read();
    } catch (error) {
      const pause = rateLimit.test(String(error)) ? Math.max(usual, LIMITED_PAUSE) : usual;
      if (!canPass(error) || now() + pause >= until) throw error;
      const reason = String(error).replace(/\s+/g, ' ').trim();
      console.log(`Could not read from GitHub. Trying again in ${pause / 1000} s. ${reason}`);
      await sleep(pause);
    }
  }
  return read();
}

function matchingRuns(sha: string, input: unknown) {
  return runsSchema
    .parse(input)
    .workflow_runs.filter(
      (run) =>
        run.head_sha === sha &&
        run.path === '.github/workflows/ci.yml' &&
        ((['push', 'schedule'].includes(run.event) && run.head_branch === 'main') ||
          run.event === 'workflow_dispatch'),
    )
    .sort((a, b) => b.id - a.id);
}

/** Skipped jobs in a duplicate CI request are not themselves proof the commit passed. */
export async function passedCi(
  sha: string,
  input: unknown,
  readJobs: ReadJobs,
  required: readonly string[] = requiredJobs,
) {
  for (const run of matchingRuns(sha, input)) {
    if (run.status !== 'completed' || run.conclusion !== 'success') continue;
    const { jobs } = jobsSchema.parse(await readJobs(run.id));
    if (
      required.every((name) =>
        jobs.some(
          (job) => job.name === name && job.status === 'completed' && job.conclusion === 'success',
        ),
      )
    )
      return run.html_url;
  }
  return null;
}

/**
 * Whether an unfinished run can only fail, which can be long before it ends: failures are repeated
 * in the same run. Any job counts, since a required one may only report the others' results. A
 * cancelled job counts too. A skipped one does not, just as it does not fail a finished run: what
 * made GitHub skip it counts if it failed, and otherwise the scope left it out.
 */
async function alreadyFailed(run: { id: number; run_attempt: number }, readJobs: ReadJobs) {
  const { jobs } = jobsSchema.parse(await readJobs(run.id));
  return jobs.some(
    (job) =>
      // A rerun also lists the failures that it repeats, under the earlier attempt.
      job.run_attempt === run.run_attempt &&
      job.status === 'completed' &&
      !['success', 'skipped'].includes(job.conclusion ?? ''),
  );
}

/**
 * A queued duplicate must not silently retry a failed suite. Reruns remain explicit. No other run
 * can still be going here: the workflow's concurrency group runs one at a time for each commit.
 */
export async function ciToReuse(
  sha: string,
  input: unknown,
  readJobs: ReadJobs,
  runId: number,
  attempt: number,
  scheduled = false,
) {
  const passed = await passedCi(sha, input, readJobs);
  if (passed) return passed;
  const failed = matchingRuns(sha, input).find(
    (run) =>
      run.id !== runId &&
      run.status === 'completed' &&
      run.conclusion !== 'success' &&
      // With a scheduled full run, a push was only checked. That says nothing about the suite.
      !(scheduled && run.event === 'push'),
  );
  if (failed && attempt === 1) {
    throw new Error(
      `CI did not pass for ${sha}. Rerun the failed CI explicitly: ${failed.html_url}`,
    );
  }
  return null;
}

/**
 * The full runs on `main` that failed, whatever started them, until that commit or a later one
 * passes in full. A failed run that is being repeated still counts as failed, and so does one that
 * has not ended yet but in which a job failed.
 */
export async function standingFailures(
  input: unknown,
  readJobs: ReadJobs,
  compare: Compare,
  required: readonly string[] = requiredJobs,
) {
  const runs = runsSchema
    .parse(input)
    .workflow_runs.filter(
      (run) =>
        run.path === '.github/workflows/ci.yml' &&
        ((run.event === 'schedule' && run.head_branch === 'main') ||
          run.event === 'workflow_dispatch'),
    )
    .sort((a, b) => b.id - a.id);

  // Anyone can start CI on a branch. Only a commit that `main` contains says something about it.
  const onMain = async ({ event, head_sha }: (typeof runs)[number]) =>
    event === 'schedule' || ['identical', 'behind'].includes(await compare('main', head_sha));

  async function passedSince(failed: string) {
    const seen = new Set<string>();
    let later = true;
    for (const run of runs) {
      const { head_sha: commit, event } = run;
      if (run.status !== 'completed' || run.conclusion !== 'success' || seen.has(commit)) continue;
      if (commit !== failed) {
        // Scheduled runs only ever move forward on `main`, so once one is not later, neither
        // are those before it.
        if (event === 'schedule' && !later) continue;
        const ahead = (await compare(failed, commit)) === 'ahead';
        if (event === 'schedule') later = ahead;
        if (!ahead || !(await onMain(run))) continue;
      }
      seen.add(commit);
      if (await passedCi(commit, input, readJobs, required)) return true;
    }
    return false;
  }

  const standing: typeof runs = [];
  const commits = new Set<string>();
  for (const run of runs) {
    const green = run.status === 'completed' && run.conclusion === 'success';
    if (green || commits.has(run.head_sha) || !(await onMain(run))) continue;
    const first = run.status !== 'completed' && run.run_attempt === 1;
    if (first && !(await alreadyFailed(run, readJobs))) continue;
    commits.add(run.head_sha);
    if (!(await passedSince(run.head_sha))) standing.push(run);
  }
  return standing;
}

/** Fails unless the release's own commit could clear every standing failure. */
export async function requireFixOf(
  failures: { head_sha: string; html_url: string }[],
  sha: string,
  compare: Compare,
) {
  for (const { head_sha, html_url } of failures) {
    if (head_sha === sha || (await compare(head_sha, sha)) === 'ahead') continue;
    throw new Error(
      `The last full run on main failed, so nothing older can be released: ${html_url}. Release that commit or a later one, or wait until main passes in full.`,
    );
  }
}

/** Observe existing CI, or request it for a tagged commit a batch push never tested. */
export async function waitForCi(
  shaInput: unknown,
  options: {
    runs: () => Promise<unknown>;
    jobs: ReadJobs;
    verifyPr?: (sha: string) => Promise<string | null>;
    start?: () => Promise<unknown>;
    now?: () => number;
    sleep?: (ms: number) => Promise<unknown>;
    timeoutMs?: number;
  },
) {
  const sha = z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .parse(shaInput);
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? setTimeout;
  const startedAt = now();
  const deadline = startedAt + (options.timeoutMs ?? 30 * 60_000);
  const retry = <T>(read: () => Promise<T>) => retryRead(read, deadline, now, sleep);
  let requested = false;
  let nextLook = startedAt;
  while (now() < deadline) {
    const input = await retry(options.runs);
    const passed = await passedCi(sha, input, (id) => retry(() => options.jobs(id)));
    if (passed) return passed;
    const runs = matchingRuns(sha, input);
    const active = runs.filter((run) => run.status !== 'completed');
    const finished = runs.length > 0 && !active.length;
    // Wait for active runs, as long as one of them can still pass. Asking about that once a
    // minute is enough, since every look is a request.
    if (active.length && now() >= nextLook) {
      nextLook = now() + 60_000;
      let hopeless = true;
      try {
        for (const run of active) hopeless &&= await alreadyFailed(run, options.jobs);
      } catch (error) {
        // This only tells of a failure sooner. A pass still needs the run to end and be read. The
        // next look comes within a minute anyway, so this one is not repeated.
        hopeless = false;
        console.log(`Could not read the jobs of a running CI run. Still waiting. ${error}`);
      }
      if (hopeless) {
        throw new Error(
          `CI did not pass for ${sha}. Fix it, or rerun CI once this run has ended: ${active[0].html_url}`,
        );
      }
    }
    // Never mask a failed suite with PR evidence.
    const failed = runs.find((run) => run.conclusion !== 'success');
    if (finished && failed) {
      throw new Error(`CI did not pass for ${sha}. Fix or rerun CI: ${failed.html_url}`);
    }
    // Give push CI a chance to appear before checking PR evidence or dispatching.
    const unseen = !runs.length && now() - startedAt >= 60_000;
    if (!requested && (finished || unseen)) {
      try {
        const verified = await options.verifyPr?.(sha);
        if (verified) return verified;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        console.log(
          `Could not verify PR validation. Full CI is required. ${reason.replace(/\s+/g, ' ')}`,
        );
      }
      if (!options.start) throw new Error(`CI did not pass for ${sha}. Fix or rerun CI.`);
      await options.start();
      requested = true;
    }
    await sleep(Math.max(0, Math.min(15_000, deadline - now())));
  }
  throw new Error(`Timed out waiting for CI on ${sha}. Let CI finish, then rerun the release.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const repository = z
      .string()
      .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
      .parse(process.env.GITHUB_REPOSITORY);
    const sha = z
      .string()
      .regex(/^[a-f0-9]{40}$/)
      .parse(process.env.GITHUB_SHA);
    const run = promisify(execFile);
    const scheduled = scheduledFullRuns();
    // How long reads outside of `waitForCi`, which repeats its own, may be repeated. The job that
    // runs `check` has 5 minutes for everything.
    let until = Date.now() + 2 * 60_000;
    const retry = <T>(request: () => Promise<T>) => retryRead(request, until);
    const read = async (endpoint: string) => {
      const { stdout } = await run(
        'gh',
        ['api', '--paginate', '--slurp', `repos/${repository}/${endpoint}`],
        {
          timeout: 30_000,
          maxBuffer: 10 * 1024 * 1024,
        },
      );
      return z.array(z.unknown()).parse(JSON.parse(stdout));
    };
    const options = {
      runs: async () => ({
        workflow_runs: (
          await read(`actions/workflows/ci.yml/runs?head_sha=${sha}&per_page=100`)
        ).flatMap((page) => runsSchema.parse(page).workflow_runs),
      }),
      // A rerun of failed jobs retains successful jobs from earlier attempts.
      jobs: async (id: number) => ({
        jobs: (await read(`actions/runs/${id}/jobs?filter=all&per_page=100`)).flatMap(
          (page) => jobsSchema.parse(page).jobs,
        ),
      }),
    };
    const jobs: ReadJobs = (id) => retry(() => options.jobs(id));
    const compare: Compare = async (base, head) => {
      try {
        const { stdout } = await retry(() =>
          run('gh', ['api', `repos/${repository}/compare/${base}...${head}?per_page=1`], {
            timeout: 30_000,
            maxBuffer: 10 * 1024 * 1024,
          }),
        );
        return z.object({ status: z.string() }).parse(JSON.parse(stdout)).status;
      } catch (error) {
        // The commit of a manual run can be gone with its branch. One on `main` never is.
        if (/HTTP 404/.test(String(error))) return 'missing';
        throw error;
      }
    };
    const failures = async () => {
      if (!scheduled) return [];
      const since = new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString().slice(0, 10);
      const all: z.infer<typeof runsSchema>['workflow_runs'] = [];
      // One after the other, so that neither is still retried once the other has failed.
      for (const event of ['schedule', 'workflow_dispatch']) {
        const found = await retry(() =>
          read(`actions/workflows/ci.yml/runs?event=${event}&created=%3E%3D${since}&per_page=100`),
        );
        const runs = found.flatMap((page) => runsSchema.parse(page).workflow_runs);
        const { total_count } = z.object({ total_count: z.number() }).parse(found[0]);
        if (runs.length < total_count) throw new Error(`GitHub left out some ${event} runs.`);
        all.push(...runs);
      }
      return standingFailures({ workflow_runs: all }, jobs, compare);
    };
    let url: string | null;
    if (process.argv[2] === 'check') {
      url = await ciToReuse(
        sha,
        await retry(options.runs),
        jobs,
        Number(process.env.GITHUB_RUN_ID ?? 0),
        Number(process.env.GITHUB_RUN_ATTEMPT ?? 1),
        scheduled,
      );
      if (process.env.GITHUB_OUTPUT) {
        appendFileSync(process.env.GITHUB_OUTPUT, `run_checks=${!url}\n`);
      }
    } else {
      const tag = z
        .string()
        .regex(/^v\d+\.\d+\.\d+(?:-preview)?$/)
        .parse(process.env.GITHUB_REF_NAME);
      const minutes = z.coerce
        .number()
        .int()
        .positive()
        .parse(process.env.CI_WAIT_MINUTES || 30);
      until = Date.now() + minutes * 60_000;
      const before = await failures();
      await requireFixOf(before, sha, compare);
      console.log(`Waiting for CI on ${sha}.`);
      url = await waitForCi(sha, {
        ...options,
        timeoutMs: until - Date.now(),
        verifyPr: async (commit) => {
          if (before.length) {
            console.log('The last full run on main failed, so this commit needs its own full run.');
            return null;
          }
          const squash = taggedSquash(commit);
          if (!squash) return null;
          const { parent, tree, expected } = squash;
          const source = await reusableMainRun(
            commit,
            parent,
            tree,
            // With a scheduled full run, the commit before this one may only have been checked.
            // A PR that needed part of the suite then says too little about both together.
            scheduled ? 'full' : expected,
            prReader(repository),
          );
          if (!source) return null;
          console.log(
            `Verified PR validation for tree ${tree} on ${parent} (required scope: ${scheduled ? 'full' : expected}).`,
          );
          return `${process.env.GITHUB_SERVER_URL}/${repository}/actions/runs/${source}`;
        },
        start: async () => {
          console.log(`No verified CI; requesting it on ${tag}.`);
          await run(
            'gh',
            [
              'api',
              '--method',
              'POST',
              `repos/${repository}/actions/workflows/ci.yml/dispatches`,
              '-f',
              `ref=${tag}`,
            ],
            { timeout: 30_000 },
          );
        },
      });
      // Also stops for a full run that failed while this one waited.
      const [failure] = await failures();
      if (failure) {
        throw new Error(
          `The last full run on main failed, so nothing can be released: ${failure.html_url}`,
        );
      }
    }
    console.log(url ? `Reusing successful CI: ${url}` : 'This commit needs checks and E2E.');
    if (url && process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `Verified [successful CI](${url}) for \`${sha}\`.\n`,
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
