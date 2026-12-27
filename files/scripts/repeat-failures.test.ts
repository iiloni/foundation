import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import {
  describeTest,
  type FailedTest,
  failedTests,
  MOST_TESTS,
  passedEveryTime,
  playwrightArguments,
  REPEATS,
} from './repeat-failures.ts';

const failure: FailedTest = {
  project: 'desktop',
  spec: 'board (old).spec.ts',
  file: 'board (old).spec.ts',
  line: 4,
  column: 3,
  titles: ['group › odd', 'moves a "card"'],
};

/** A report as Playwright 1.6x writes it, with one entry per repeat of a test. */
function report(tests: { status: string; results?: string[]; line?: number }[]) {
  const specs = tests.map(({ status, results = ['passed'], line = failure.line }) => ({
    title: 'moves a "card"',
    ok: true,
    file: failure.file,
    line,
    column: failure.column,
    tests: [
      {
        projectName: failure.project,
        status,
        results: results.map((result) => ({ status: result })),
      },
    ],
  }));
  const suite = { title: 'group › odd', specs };
  return { config: {}, suites: [{ title: failure.file, specs: [], suites: [suite] }], errors: [] };
}
const times = (count: number, status = 'expected', results?: string[]) =>
  Array.from({ length: count }, () => ({ status, results }));

test('a test that passed only when retried is a failed one, and is listed once', () => {
  const flaky = report([{ status: 'flaky' }, { status: 'expected', line: 9 }]);
  const failed = report([{ status: 'unexpected' }, { status: 'skipped', line: 12 }]);
  assert.deepEqual(failedTests([flaky, failed]), [failure]);
  assert.deepEqual(failedTests([report([{ status: 'expected' }])]), []);
});

test('only ten counted passes are a pass', () => {
  assert.equal(passedEveryTime(failure, 0, report(times(REPEATS))), true);
  for (const [why, code, tests] of [
    ['failed exit', 1, times(REPEATS)],
    ['killed', null, times(REPEATS)],
    ['nothing matched', 0, []],
    ['too few', 0, times(REPEATS - 1)],
    ['too many', 0, times(REPEATS + 1)],
    ['one failed', 0, [...times(REPEATS - 1), { status: 'unexpected' }]],
    ['all skipped', 0, times(REPEATS, 'skipped', ['skipped'])],
    ['retried', 0, times(REPEATS, 'expected', ['failed', 'passed'])],
    ['never ran', 0, times(REPEATS, 'expected', [])],
    ['expected to fail', 0, times(REPEATS, 'expected', ['failed'])],
    ['another test', 0, times(REPEATS).map((entry) => ({ ...entry, line: 5 }))],
  ] as const) {
    assert.equal(passedEveryTime(failure, code, report([...tests])), false, why);
  }
});

test('Playwright gets the exact test, without retries', () => {
  const [path, ...options] = playwrightArguments(failure);
  assert.equal(path, '/board \\(old\\)\\.spec\\.ts$');
  assert.ok(options.includes('--project=desktop'));
  assert.ok(options.includes('--retries=0'));
  assert.ok(options.includes(`--repeat-each=${REPEATS}`));

  // Playwright joins the project, the file, every title and then the tags.
  const chosen = (test: FailedTest, searched: string) => {
    const grep = playwrightArguments(test).find((option) => option.startsWith('--grep='));
    return new RegExp(grep?.slice('--grep='.length) ?? '', 'i').test(searched);
  };
  const searched = 'desktop board (old).spec.ts group › odd moves a "card"';
  assert.ok(chosen(failure, searched));
  assert.ok(chosen(failure, `${searched} @api @alone`));
  // Tests written in a loop share a place, and one's title can begin or end like another's.
  assert.ok(!chosen(failure, `${searched} twice`));
  assert.ok(!chosen(failure, 'desktop board (old).spec.ts group › odd again moves a "card"'));
  // Playwright leaves out a group without a title.
  assert.ok(chosen({ ...failure, titles: ['', ...failure.titles] }, searched));
});

test('a test written in a helper is repeated in the spec that ran it', () => {
  const inHelper = (spec: string, status: string) => {
    const { suites } = report([{ status }]);
    return { suites: suites.map((suite) => ({ ...suite, title: spec })) };
  };
  const failed = failedTests([
    inHelper('bar.spec.ts', 'unexpected'),
    inHelper('shell.spec.ts', 'unexpected'),
  ]);
  assert.deepEqual(
    failed.map(({ spec, file }) => [spec, file]),
    [
      ['bar.spec.ts', failure.file],
      ['shell.spec.ts', failure.file],
    ],
  );
  assert.equal(
    describeTest(failed[1]),
    '[desktop] shell.spec.ts › board (old).spec.ts:4 › group › odd › moves a "card"',
  );
  assert.equal(playwrightArguments(failed[1])[0], '/shell\\.spec\\.ts$');
  // The same helper's passes in another spec don't count.
  const passes = report(times(REPEATS));
  assert.equal(passedEveryTime(failed[1], 0, passes), false);
});

/** Runs the script in an app whose `dev.sh` writes the given report. */
function repeat(
  t: TestContext,
  files: Record<string, unknown>,
  { answer, env = {} }: { answer?: unknown; env?: Record<string, string> } = {},
) {
  const cwd = mkdtempSync(join(tmpdir(), 'acme-repeat-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'scripts'));
  mkdirSync(join(cwd, 'reports/shard'), { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const text = typeof content === 'string' ? content : JSON.stringify(content);
    writeFileSync(join(cwd, 'reports/shard', name), text);
  }
  if (answer !== undefined) writeFileSync(join(cwd, 'answer.json'), JSON.stringify(answer));
  const log = 'echo run >> runs\n';
  const dev = `${log}[ ! -f answer.json ] || cp answer.json "$PLAYWRIGHT_JSON_OUTPUT_FILE"\n`;
  writeFileSync(join(cwd, 'scripts/dev.sh'), `#!/bin/sh\n${dev}`, { mode: 0o755 });
  writeFileSync(join(cwd, 'scripts/ci-check.sh'), `${log}[ "$(wc -l < runs)" -lt 3 ]\n`);
  const script = new URL('./repeat-failures.ts', import.meta.url).pathname;
  const { status, stdout } = spawnSync(process.execPath, [script, 'reports'], {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ...env },
  });
  const runs = spawnSync('sh', ['-c', 'wc -l < runs'], { cwd, encoding: 'utf8' }).stdout.trim();
  return { status, stdout, runs: Number(runs || 0) };
}

test('a flake passes, and everything unclear counts as failing again', (t) => {
  const failed = { 'e2e.json': report([{ status: 'unexpected' }]) };
  const flake = repeat(t, failed, { answer: report(times(REPEATS)) });
  assert.deepEqual([flake.status, flake.runs], [0, 1]);
  assert.match(flake.stdout, /Passed 10 times: \[desktop\] board \(old\)\.spec\.ts:4/);
  // It exits 0 without a report, or with one that lists no test.
  assert.equal(repeat(t, failed).status, 1);
  assert.equal(repeat(t, failed, { answer: { suites: [] } }).status, 1);
  assert.equal(repeat(t, failed, { answer: {} }).status, 1);
  assert.equal(repeat(t, { 'e2e.json': '{"suites":' }).status, 1);
  assert.equal(repeat(t, { 'e2e.json': {} }).status, 1);
  assert.equal(repeat(t, { 'server.failed': '\n' }).status, 1);
});

test('the first repeat that fails ends it, and too many failures are not repeated', (t) => {
  const two = report([{ status: 'unexpected' }, { status: 'flaky', line: 20 }]);
  const again = repeat(t, { 'e2e.json': two }, { answer: { suites: [] } });
  assert.deepEqual([again.status, again.runs], [1, 1]);
  const many = Array.from({ length: MOST_TESTS + 1 }, (_, line) => ({
    status: 'unexpected',
    line: line + 1,
  }));
  const all = repeat(t, { 'e2e.json': report(many) }, { answer: report(times(REPEATS)) });
  assert.deepEqual([all.status, all.runs], [1, 0]);
});

test('a failed command is repeated until it fails', (t) => {
  const check = repeat(t, {}, { env: { CHECK_RESULT: 'failure' } });
  assert.deepEqual([check.status, check.runs], [1, 3]);
  const passes = repeat(t, { 'server.failed': 'echo run >> runs' });
  assert.deepEqual([passes.status, passes.runs], [0, REPEATS]);
});

test('nothing to repeat is said to be undecided, not passed', (t) => {
  const none = repeat(t, {}, { env: { CHECK_RESULT: 'cancelled' } });
  assert.deepEqual([none.status, none.runs], [0, 0]);
  assert.match(none.stdout, /Rerun the failed jobs/);
});
