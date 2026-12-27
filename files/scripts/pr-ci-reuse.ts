import { execFile } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';

export const e2eJobs = ['e2e (desktop)', 'e2e (android)'] as const;
export const requiredJobs = ['check', 'android build', ...e2eJobs] as const;
// GitHub adds the matrix entry (`shard: [1]` in ci.yml) to the job's name. Only a job
// skipped or cancelled before its matrix expands keeps the plain name.
const selectedJob = 'changed E2E specs (1)';

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const id = z.coerce.number().int().positive();
const plan = z.enum(['full', 'web', 'server', 'native', 'specs', 'docs']);

const runsSchema = z.object({
  workflow_runs: z.array(
    z.object({
      id: z.number().int().positive(),
      head_sha: sha.optional(),
      path: z.string(),
      event: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
    }),
  ),
});
const resultSchema = z.object({
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
});
const jobsSchema = z.object({
  jobs: z.array(resultSchema.extend({ steps: z.array(resultSchema).default([]) })),
});
function passed(result: { status: string; conclusion: string | null } | undefined) {
  return result?.status === 'completed' && result.conclusion === 'success';
}

export async function reusablePrRun(
  { runId, prNumber, mergeSha }: { runId: number; prNumber: number; mergeSha: string },
  input: unknown,
  readJobs: (id: number) => Promise<unknown>,
) {
  const runs = runsSchema
    .parse(input)
    .workflow_runs.filter(
      (run) =>
        run.id < runId &&
        run.path === '.github/workflows/ci.yml' &&
        run.event === 'pull_request' &&
        run.status === 'completed',
    )
    .sort((a, b) => b.id - a.id);

  // GitHub reports the PR head as head_sha. The checkout step verifies the merge SHA
  // and records it in GitHub's step metadata with the PR number.
  const marker = `Full CI for PR ${prNumber} at ${mergeSha}`;
  for (const run of runs) {
    const { jobs } = jobsSchema.parse(await readJobs(run.id));
    const check = jobs.find((job) => job.name === 'check');
    const recorded = check?.steps.find((step) => step.name === marker);
    if (!recorded) continue;
    if (
      recorded.conclusion === 'skipped' &&
      passed(check) &&
      jobs.every(
        (job) => job.name === 'validation' || passed(job) || job.conclusion === 'skipped',
      ) &&
      e2eJobs.every((name) =>
        jobs.some(
          (job) => job.name === name && job.status === 'completed' && job.conclusion === 'skipped',
        ),
      )
    ) {
      // A passing check and skipped aggregates identify a run without full E2E.
      continue;
    }

    // A newer attempt to test this snapshot takes precedence over an older pass.
    // The gate can fail for lack of approval even when every test job passed.
    const completed = run.conclusion === 'success' || run.conclusion === 'failure';
    return completed &&
      passed(recorded) &&
      requiredJobs.every((name) => passed(jobs.find((job) => job.name === name)))
      ? run.id
      : null;
  }
  return null;
}

// A squash has a new commit id. Bind the successful gate to the introducing
// PR, its head, the base used to choose tests, and the tree checked out there.
// Never search past a newer failure, cancellation or incomplete run.
// `android` is false only where the caller found that this diff needs no Android build. Releases
// never say so, because a PR without one is not a full pass.
export async function reusableMainRun(
  commit: string,
  parent: string,
  tree: string,
  expected: z.infer<typeof plan>,
  read: (endpoint: string) => Promise<unknown>,
  android = true,
) {
  const [pr] = z
    .array(
      z.object({
        number: z.number().int().positive(),
        merged_at: z.string().min(1),
        merge_commit_sha: sha,
        base: z.object({ ref: z.literal('main') }),
        head: z.object({ sha }),
      }),
    )
    .length(1)
    .parse(await read(`commits/${sha.parse(commit)}/pulls`));
  if (pr.merge_commit_sha !== commit) return null;
  const input = await read(
    `actions/workflows/ci.yml/runs?event=pull_request&head_sha=${pr.head.sha}&per_page=20`,
  );
  const runs = runsSchema.parse(input).workflow_runs;
  const [run] = runs.sort((a, b) => b.id - a.id);
  if (
    run?.path !== '.github/workflows/ci.yml' ||
    run.event !== 'pull_request' ||
    run.head_sha !== pr.head.sha ||
    !passed(run)
  )
    return null;
  const readJobs = (id: number) => read(`actions/runs/${id}/jobs?filter=latest&per_page=100`);
  const { jobs } = jobsSchema.parse(await readJobs(run.id));
  const gate = jobs.find((job) => job.name === 'validation');
  const marker = `Validated PR ${pr.number} on ${sha.parse(parent)} with tree ${sha.parse(tree)} using `;
  const step = gate?.steps.find((step) => step.name.startsWith(marker));
  if (!passed(gate) || !step || !passed(step)) return null;
  const evidence = z.tuple([plan, sha]).safeParse(step.name.slice(marker.length).split(' at '));
  if (!evidence.success) return null;
  const [scope, mergeSha] = evidence.data;
  if (scope !== 'full' && scope !== expected) return null;

  const check = jobs.find((job) => job.name === 'check');
  if (scope === 'full') {
    // An approval may have reused a draft's full pass. Verify the actual test
    // jobs on that merge commit again, even if this approval skipped them.
    if (check?.conclusion === 'skipped') {
      const source = await reusablePrRun(
        { runId: run.id, prNumber: pr.number, mergeSha },
        { workflow_runs: runs.filter((candidate) => candidate.head_sha === pr.head.sha) },
        readJobs,
      );
      return source ? run.id : null;
    }
    const full = check?.steps.find((s) => s.name === `Full CI for PR ${pr.number} at ${mergeSha}`);
    if (!passed(full)) return null;
  }
  // Names cannot show that a matrix entry is missing. Unless the one expected spec
  // job is the only one, the matrix changed and main needs fresh CI.
  const specJobs = jobs.map((job) => job.name).filter((n) => n.startsWith('changed E2E specs'));
  if (scope === 'specs' && (specJobs.length !== 1 || specJobs[0] !== selectedJob)) {
    console.log(`Expected only the job "${selectedJob}", got ${JSON.stringify(specJobs)}.`);
    return null;
  }
  const required = {
    full: requiredJobs,
    web: requiredJobs,
    server: ['check', ...e2eJobs],
    native: ['check', 'android build'],
    specs: ['check', selectedJob],
    docs: ['check'],
  };
  return required[scope].every((name) => {
    const job = jobs.find((job) => job.name === name);
    const leftOut = !android && name === 'android build' && job?.conclusion === 'skipped';
    return leftOut || passed(job);
  })
    ? run.id
    : null;
}

export function prReader(repo: string) {
  // Leave time for fresh CI even if we have to inspect many earlier draft runs.
  const deadline = AbortSignal.timeout(60_000);
  const exec = promisify(execFile);
  return async (endpoint: string): Promise<unknown> => {
    const signal = AbortSignal.any([deadline, AbortSignal.timeout(12_000)]);
    const { stdout } = await exec('gh', ['api', `repos/${repo}/${endpoint}`], { signal });
    return JSON.parse(stdout);
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const output = z.string().min(1).parse(process.env.GITHUB_OUTPUT);
  let source: number | null = null;
  try {
    const { GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_SHA, PR_HEAD_SHA, PR_NUMBER } = process.env;
    const repo = z
      .string()
      .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
      .parse(GITHUB_REPOSITORY);
    const read = prReader(repo);
    if (process.env.GITHUB_EVENT_NAME === 'push') {
      source = await reusableMainRun(
        sha.parse(GITHUB_SHA),
        sha.parse(process.env.BEFORE),
        sha.parse(process.env.TREE),
        plan.parse(process.env.EXPECTED_SCOPE),
        read,
        process.env.EXPECTED_ANDROID !== 'false',
      );
    } else {
      const head = sha.parse(PR_HEAD_SHA);
      source = await reusablePrRun(
        {
          runId: id.parse(GITHUB_RUN_ID),
          prNumber: id.parse(PR_NUMBER),
          mergeSha: sha.parse(GITHUB_SHA),
        },
        await read(`actions/workflows/ci.yml/runs?event=pull_request&head_sha=${head}&per_page=20`),
        // GitHub carries successful jobs forward when only failed jobs are rerun.
        (run) => read(`actions/runs/${run}/jobs?filter=latest&per_page=100`),
      );
    }
  } catch {
    // Evidence is an optimization. Unavailable or unexpected API data requests fresh CI.
    source = null;
    console.log('Could not verify previous PR checks. Running fresh CI.');
  }

  if (source !== null) console.log(`Reusing PR CI from run ${source}.`);
  appendFileSync(
    output,
    source === null ? 'run_checks=true\n' : `run_checks=false\npr_ci_source=${source}\n`,
  );
}
