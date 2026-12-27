// After a full run on `main` failed, repeats what failed on the same commit, 10 times by itself:
//
//   node scripts/repeat-failures.ts <directory of reports>
//
// Exits 1 when something failed again. Exits 0 when it did not, or when there was nothing to
// repeat. That is not a pass: the run stays red until the jobs that failed are rerun and pass.
import { spawnSync } from 'node:child_process';
import { appendFileSync, globSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

export const REPEATS = 10;
/** More failures than this are no coincidence, and repeating them all would take hours. */
export const MOST_TESTS = 10;

const specSchema = z.object({
  title: z.string(),
  file: z.string().min(1),
  line: z.number().int().positive(),
  column: z.number().int().nonnegative(),
  tests: z.array(
    z.object({
      projectName: z.string().min(1),
      status: z.enum(['expected', 'unexpected', 'flaky', 'skipped']),
      results: z.array(z.object({ status: z.string().optional() })),
    }),
  ),
});
type Suite = { title: string; specs?: z.infer<typeof specSchema>[]; suites?: Suite[] };
const suiteSchema: z.ZodType<Suite> = z.lazy(() =>
  z.object({
    title: z.string(),
    specs: z.array(specSchema).optional(),
    suites: z.array(suiteSchema).optional(),
  }),
);
const reportSchema = z.object({ suites: z.array(suiteSchema) });

export type FailedTest = {
  project: string;
  /** The spec file that runs the test. */
  spec: string;
  /** Where the test is written, which can be a helper that several specs call. */
  file: string;
  line: number;
  column: number;
  /** The titles of the groups around the test, then its own. */
  titles: string[];
};

function testsIn(report: unknown) {
  const found: (FailedTest & { status: string; attempts: (string | undefined)[] })[] = [];
  const walk = (suite: Suite, spec: string, above: string[]) => {
    for (const { title, file, line, column, tests } of suite.specs ?? []) {
      for (const { projectName: project, status, results } of tests) {
        const attempts = results.map((result) => result.status);
        const titles = [...above, title];
        found.push({ project, spec, file, line, column, titles, status, attempts });
      }
    }
    for (const inner of suite.suites ?? []) walk(inner, spec, [...above, inner.title]);
  };
  // The outermost suites are the files.
  for (const file of reportSchema.parse(report).suites) walk(file, file.title, []);
  return found;
}

const keyOf = ({ project, spec, file, line, column, titles }: FailedTest) =>
  JSON.stringify([project, spec, file, line, column, titles]);

export function describeTest({ project, spec, file, line, titles }: FailedTest) {
  const place = file === spec ? [`${file}:${line}`] : [spec, `${file}:${line}`];
  return `[${project}] ${[...place, ...titles].join(' › ')}`;
}

/** Tests that failed, or passed only when retried, in any of Playwright's JSON reports. */
export function failedTests(reports: unknown[]): FailedTest[] {
  const failed = new Map<string, FailedTest>();
  for (const { status, attempts: _, ...test } of reports.flatMap(testsIn)) {
    if (status === 'unexpected' || status === 'flaky') failed.set(keyOf(test), test);
  }
  return [...failed.values()];
}

/** Playwright also exits 0 when nothing matched, so only the counted passes are a pass. */
export function passedEveryTime(test: FailedTest, exitCode: number | null, report: unknown) {
  const runs = testsIn(report).filter((run) => keyOf(run) === keyOf(test));
  return (
    exitCode === 0 &&
    runs.length === REPEATS &&
    runs.every(
      ({ status, attempts }) =>
        status === 'expected' && attempts.length === 1 && attempts[0] === 'passed',
    )
  );
}

const literal = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

export function playwrightArguments({ project, spec, titles }: FailedTest) {
  // Playwright takes both as regular expressions, and looks for the second in "project file titles
  // tags". A place would not do: tests written in a loop share theirs, and Playwright finds no
  // test by a place in a helper.
  const name = [spec, ...titles.filter(Boolean)].map(literal).join(' ');
  return [
    `/${literal(spec)}$`,
    `--grep= ${name}( @\\S+)*$`,
    `--project=${project}`,
    `--repeat-each=${REPEATS}`,
    '--retries=0',
    '--workers=1',
    '--max-failures=1',
    '--reporter=list,json',
  ];
}

type Run = (command: string[], env?: Record<string, string>) => number | null;

export function repeatFailures(
  { reports, commands }: { reports: unknown[]; commands: string[] },
  run: Run,
  repeatTest: (test: FailedTest) => boolean,
) {
  const tests = failedTests(reports);
  const lines: string[] = [];
  let again = false;
  const report = (what: string, passed: boolean) => {
    if (!passed) again = true;
    lines.push(`${passed ? `Passed ${REPEATS} times` : 'Failed again'}: ${what}`);
    console.log(lines.at(-1));
  };
  if (tests.length > MOST_TESTS) {
    report(`${tests.length} tests failed, too many to be flakes`, false);
    return { again, lines };
  }
  // The first repeat that fails settles the run, so nothing after it is worth the time.
  for (const test of tests) {
    if (again) break;
    report(describeTest(test), repeatTest(test));
  }
  for (const command of commands) {
    if (again) break;
    let passed = true;
    for (let i = 0; passed && i < REPEATS; i++) passed = run(['bash', '-c', command]) === 0;
    report(command, passed);
  }
  if (!lines.length) {
    lines.push('No failed test to repeat. Rerun the failed jobs to see whether they fail again.');
    console.log(lines[0]);
  }
  return { again, lines };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const directory = z.string().min(1).parse(process.argv[2]);
  const run: Run = ([command, ...args], env = {}) =>
    spawnSync(command, args, { stdio: 'inherit', env: { ...process.env, ...env } }).status;
  // A report that can't be read ends this with an error, which counts as failing again.
  const reports = globSync('**/*.json', { cwd: directory }).map((path) =>
    JSON.parse(readFileSync(join(directory, path), 'utf8')),
  );
  // A job leaves `<name>.failed` for a command that failed outside of Playwright, holding the
  // command to repeat.
  const commands = new Set(
    globSync('**/*.failed', { cwd: directory }).map((path) => {
      const command = readFileSync(join(directory, path), 'utf8').trim();
      if (!command) throw new Error(`${basename(path)} names no command.`);
      return command;
    }),
  );
  if (process.env.CHECK_RESULT === 'failure') commands.add('bash scripts/ci-check.sh full');
  const scratch = mkdtempSync(join(tmpdir(), 'repeats-'));
  try {
    const { again, lines } = repeatFailures({ reports, commands: [...commands] }, run, (test) => {
      const file = join(scratch, 'report.json');
      rmSync(file, { force: true });
      const exitCode = run(['./scripts/dev.sh', 'e2e', ...playwrightArguments(test)], {
        PLAYWRIGHT_JSON_OUTPUT_FILE: file,
      });
      try {
        return passedEveryTime(test, exitCode, JSON.parse(readFileSync(file, 'utf8')));
      } catch (error) {
        console.error(`No usable report: ${error instanceof Error ? error.message : error}`);
        return false;
      }
    });
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `${lines.map((line) => `- ${line}`).join('\n')}\n`,
      );
    }
    process.exitCode = again ? 1 : 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
