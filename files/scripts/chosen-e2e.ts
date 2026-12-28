import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

// The logic of `.github/workflows/e2e.yml`: `plan` checks the inputs and divides the work,
// `run` does one machine's share of it against that machine's stack.

type Env = Record<string, string | undefined>;
/** What one machine runs. `specs` are file names in `e2e/`. */
const shareSchema = z.object({
  number: z.number(),
  repeat: z.number(),
  specs: z.array(z.string()),
});
export type Share = z.infer<typeof shareSchema>;
const plannedSchema = shareSchema.extend({
  /** How often a test runs on it in all, with those that turn out to be skipped. */
  runs: z.number(),
});
export type PlannedShare = z.infer<typeof plannedSchema>;

const MAX_MACHINES = 4;
const MAX_REPEATS = 200;
/**
 * Playwright writes its reports only at the end, so it has to end before its job does. This
 * belongs with the `timeout-minutes: 60` of the job `run` in each app's `e2e.yml`: change both
 * together. The 10 minutes between them are for setting up, which takes about 2, and for saving
 * the reports.
 */
const PLAYWRIGHT_MINUTES = 50;
const layouts: Record<string, string[]> = {
  desktop: ['desktop'],
  android: ['android'],
  both: ['desktop', 'android'],
};

function wholeNumber(label: string, value: string | undefined, max: number) {
  const number = /^[1-9]\d{0,5}$/.test(value ?? '') ? Number(value) : 0;
  if (number < 1 || number > max) {
    throw new Error(`${label} must be a whole number from 1 to ${max}, not "${value ?? ''}".`);
  }
  return number;
}

export function readInputs(env: Env, exists: (path: string) => boolean) {
  const repeat = wholeNumber('repeat', env.REPEAT, MAX_REPEATS);
  const machines = wholeNumber('machines', env.MACHINES, MAX_MACHINES);
  const layout = env.LAYOUT ?? '';
  if (!Object.hasOwn(layouts, layout)) {
    throw new Error(`layout must be ${Object.keys(layouts).join(', ')}, not "${layout}".`);
  }
  // Recording slows a page enough to hide some races, so it can be left out.
  const trace = env.TRACE || 'on';
  if (!['on', 'off'].includes(trace)) throw new Error(`trace must be on or off, not "${trace}".`);
  const name = env.NAME?.trim() ?? '';
  const paths = env.SPECS?.split(/\s+/).filter(Boolean) ?? [];
  if (!paths.length && !name) throw new Error('Give specs, part of a test’s name, or both.');
  const specs = paths.map((path) => {
    const spec = path.match(/^e2e\/([\w-]+\.spec\.ts)$/)?.[1];
    if (!spec) throw new Error(`"${path}" is not a spec such as e2e/tasks.spec.ts.`);
    if (!exists(path)) throw new Error(`${path} does not exist on this branch.`);
    return spec;
  });
  return { specs: [...new Set(specs)], name, layout, repeat, machines, trace: trace === 'on' };
}

const literal = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

/** Which tests to run. Playwright takes files and names as regular expressions. */
export function selection(specs: string[], name: string, layout: string) {
  return [
    ...specs.map((spec) => `/e2e/${literal(spec)}$`),
    // A test tagged @api has a project of its own, whatever the layout.
    ...[...layouts[layout], 'api'].map((project) => `--project=${project}`),
    // Playwright looks for this in "project file titles", and only the titles are meant.
    ...(name ? [`--grep=\\.spec\\.ts .*${literal(name.replaceAll(' › ', ' '))}`] : []),
  ];
}

const suiteSchema = z.object({
  file: z.string(),
  specs: z.array(
    z.object({ tests: z.array(z.object({ status: z.string(), expectedStatus: z.string() })) }),
  ),
  get suites() {
    return z.array(suiteSchema).optional();
  },
});
type Suite = z.infer<typeof suiteSchema>;
/** The parts used here of what Playwright's JSON reporter writes. */
const reportSchema = z.object({
  suites: z.array(suiteSchema),
  errors: z.array(z.object({ message: z.string().optional() })),
  stats: z.object({
    expected: z.number(),
    unexpected: z.number(),
    flaky: z.number(),
    skipped: z.number(),
  }),
});

/** A suite of which no more is known than what `T` says of its tests. */
type SuiteOf<T> = { file: string; specs: { tests: T[] }[]; suites?: SuiteOf<T>[] };

const testsIn = <T>({ specs, suites = [] }: SuiteOf<T>): T[] => [
  ...specs.flatMap(({ tests }) => tests),
  ...suites.flatMap((suite) => testsIn(suite)),
];

/**
 * Tests per spec in a report, without those that were skipped if `ran` is set. Only the suites at
 * the top are specs: one inside them names the file it is written in, which can be a helper.
 */
export function countTests(suites: SuiteOf<{ status: string }>[], ran = false) {
  return new Map(
    suites.map((suite) => {
      const tests = testsIn(suite);
      const counted = ran ? tests.filter((test) => test.status !== 'skipped') : tests;
      return [suite.file, counted.length];
    }),
  );
}

/**
 * How many of the planned runs were skipped on purpose, and how many never came to run. Playwright
 * calls both skipped, but expects it only of the first.
 */
export function countSkipped(suites: Suite[], planned: number) {
  const tests = suites.flatMap((suite) => testsIn(suite));
  const notRun = tests.filter((test) => test.status === 'skipped');
  const skipped = notRun.filter((test) => test.expectedStatus === 'skipped').length;
  const absent = Math.max(planned - tests.length, 0);
  return { skipped, missing: absent + notRun.length - skipped };
}

/**
 * Divides the repeats or the files, whichever leaves the busiest machine with less to do.
 * Playwright's own `--shard` never splits a file and can leave a machine with nothing to run.
 */
export function divide(
  tests: Map<string, number>,
  repeat: number,
  machines: number,
): PlannedShare[] {
  const specs = [...tests.keys()];
  const total = [...tests.values()].reduce((sum, count) => sum + count, 0);

  const parts = Math.min(machines, repeat);
  const byRepeats = Array.from({ length: parts }, (_, index) => {
    const own = Math.floor(repeat / parts) + (index < repeat % parts ? 1 : 0);
    return { number: index + 1, repeat: own, specs, runs: own * total };
  });

  const byFiles = Array.from({ length: Math.min(machines, specs.length) }, (_, index) => ({
    number: index + 1,
    repeat,
    specs: [] as string[],
    runs: 0,
  }));
  // The largest file first, each to the machine with the least to do.
  for (const [spec, count] of [...tests].sort((a, b) => b[1] - a[1])) {
    const least = byFiles.reduce((a, b) => (b.runs < a.runs ? b : a));
    least.specs.push(spec);
    least.runs += count * repeat;
  }

  const busiest = Math.max(...byFiles.map(({ runs }) => runs));
  return byRepeats[0].runs <= busiest ? byRepeats : byFiles;
}

export function runArguments(
  share: Share,
  name: string,
  layout: string,
  workers: string,
  trace: boolean,
) {
  return [
    ...selection(share.specs, name, layout),
    `--workers=${wholeNumber('workers', workers, 16)}`,
    `--repeat-each=${share.repeat}`,
    // A retry would hide the failure that repeats are for. It is also what records a trace in
    // CI, so here every run records one, kept when the test fails.
    '--retries=0',
    // Without an answer here, the app's own configuration would decide.
    `--trace=${trace ? 'retain-on-failure' : 'off'}`,
    // Fails the run, as the job's own limit would.
    `--global-timeout=${PLAYWRIGHT_MINUTES * 60_000}`,
    '--reporter=list,github,html,json',
  ];
}

function output(file: string | undefined, text: string) {
  if (file) appendFileSync(file, `${text}\n`);
}

function plan(env: Env) {
  const { specs, name, layout, repeat, machines } = readInputs(env, existsSync);
  const args = ['exec', 'playwright', 'test', ...selection(specs, name, layout)];
  const listed = spawnSync('pnpm', [...args, '--list', '--reporter=json'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 ** 2,
    // Listing reaches no stack, but the configuration asks for one.
    env: { ...process.env, E2E_BASE_URL: 'http://localhost' },
  });
  let report: z.infer<typeof reportSchema>;
  try {
    report = reportSchema.parse(JSON.parse(listed.stdout));
  } catch {
    throw new Error(`Playwright could not list the tests.\n${listed.stdout}${listed.stderr}`);
  }
  const tests = countTests(report.suites);
  if (!tests.size) {
    const reason = report.errors.map((error) => error.message).join('\n');
    throw new Error(`Nothing to run with these specs, name and layout. ${reason}`);
  }
  if (listed.status !== 0) {
    throw new Error(report.errors.map((error) => error.message).join('\n') || 'Listing failed.');
  }
  // One bad file among several must not go unnoticed.
  const empty = specs.filter((spec) => !tests.has(spec));
  if (empty.length) throw new Error(`No test to run in ${empty.join(', ')}.`);

  const shares = divide(tests, repeat, machines);
  const count = [...tests.values()].reduce((a, b) => a + b, 0);
  const summary = `${count} tests × ${repeat} = ${count * repeat} runs on ${shares.length} of ${machines} machines`;
  console.log(summary, shares);
  output(env.GITHUB_STEP_SUMMARY, summary);
  output(env.GITHUB_OUTPUT, `shares=${JSON.stringify(shares)}`);
}

function run(env: Env) {
  const { specs, name, layout, trace } = readInputs(env, existsSync);
  const share = plannedSchema.parse(JSON.parse(env.SHARE ?? ''));
  const results = join(process.cwd(), 'playwright-report', 'results.json');
  const { status } = spawnSync(
    './scripts/dev.sh',
    ['e2e', ...runArguments(share, name, layout, env.WORKERS ?? '', trace)],
    {
      stdio: 'inherit',
      env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_NAME: results, PLAYWRIGHT_HTML_OPEN: 'never' },
    },
  );
  process.exitCode = status ?? 1;
  if (!existsSync(results)) {
    if (status === 0) throw new Error('Playwright left no report, so nothing shows what ran.');
    return;
  }
  const { stats, suites } = reportSchema.parse(JSON.parse(readFileSync(results, 'utf8')));
  const ran = stats.expected + stats.unexpected + stats.flaky;
  const { skipped, missing } = countSkipped(suites, share.runs);
  const summary = `Machine ${share.number}: ${ran} runs, ${stats.unexpected} failed, ${skipped} skipped, ${missing} never ran`;
  console.log(summary);
  output(env.GITHUB_STEP_SUMMARY, summary);
  // Left unset when all were skipped: the last job asks for one machine that ran some.
  if (ran) output(env.GITHUB_OUTPUT, 'ran=true');
  // After a failure Playwright may well leave tests out, and says so itself.
  if (status === 0 && missing) {
    throw new Error(`${missing} of the ${share.runs} planned runs never ran.`);
  }
  // Listing counts skipped tests, so only now is it known that a named spec never ran. A name
  // alone may well match a file that this layout skips.
  const counts = countTests(suites, true);
  const idle = share.specs.filter((spec) => specs.includes(spec) && !counts.get(spec));
  if (status === 0 && idle.length) {
    throw new Error(`Every chosen test in ${idle.join(', ')} is skipped on this layout.`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv[2] === 'plan') plan(process.env);
    else if (process.argv[2] === 'run') run(process.env);
    else throw new Error('Usage: chosen-e2e.ts plan|run');
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
