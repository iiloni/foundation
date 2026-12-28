import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  countSkipped,
  countTests,
  divide,
  readInputs,
  runArguments,
  selection,
} from './chosen-e2e.ts';

const inputs = { SPECS: 'e2e/tasks.spec.ts', LAYOUT: 'desktop', REPEAT: '1', MACHINES: '1' };
const read = (changes: Record<string, string>) =>
  readInputs({ ...inputs, ...changes }, (path) => path !== 'e2e/missing.spec.ts');

test('reads specs, a name, or both', () => {
  assert.deepEqual(
    read({ SPECS: ' e2e/tasks.spec.ts  e2e/tags.spec.ts e2e/tasks.spec.ts' }).specs,
    ['tasks.spec.ts', 'tags.spec.ts'],
  );
  assert.equal(read({ SPECS: '', NAME: ' drag ' }).name, 'drag');
  assert.throws(() => read({ SPECS: ' ', NAME: ' ' }), /Give specs/);
});

test('refuses bad inputs', () => {
  for (const REPEAT of ['', '0', '-1', '1.5', '1e2', '201', 'two', '5; ls'])
    assert.throws(() => read({ REPEAT }), /repeat must be/, REPEAT);
  for (const MACHINES of ['', '0', '5', '40'])
    assert.throws(() => read({ MACHINES }), /machines must be/, MACHINES);
  for (const LAYOUT of ['', 'firefox', 'toString'])
    assert.throws(() => read({ LAYOUT }), /layout must be/, LAYOUT);
  for (const SPECS of [
    'tasks.spec.ts',
    'e2e/helpers.ts',
    'e2e/.*.spec.ts',
    'e2e/../a.spec.ts',
    '--ui',
  ])
    assert.throws(() => read({ SPECS }), /is not a spec/, SPECS);
  assert.throws(() => read({ SPECS: 'e2e/missing.spec.ts' }), /does not exist/);
});

test('records traces unless they are turned off', () => {
  for (const TRACE of [undefined, '', 'on'])
    assert.equal(read(TRACE === undefined ? {} : { TRACE }).trace, true, TRACE);
  assert.equal(read({ TRACE: 'off' }).trace, false);
  for (const TRACE of ['false', 'no', 'OFF', ' off', 'retain-on-failure'])
    assert.throws(() => read({ TRACE }), /trace must be on or off/, TRACE);
});

// Playwright compiles the pattern with these flags, so capitals don't matter.
test('a name is literal, and matches titles rather than file or project names', () => {
  const grep = selection([], 'moves (a|b) + c', 'desktop').at(-1)?.replace('--grep=', '') ?? '';
  assert.match('desktop board.spec.ts phone moves (a|b) + c again', new RegExp(grep, 'gi'));
  assert.doesNotMatch('desktop board.spec.ts moves a + c', new RegExp(grep, 'gi'));
  // As Playwright's own output separates a group from its test.
  assert.equal(selection([], 'phone › adds', 'desktop').at(-1), '--grep=\\.spec\\.ts .*phone adds');
  const board = selection([], 'board', 'desktop').at(-1)?.replace('--grep=', '') ?? '';
  assert.doesNotMatch('desktop board.spec.ts adds a card', new RegExp(board, 'gi'));
});

test('files are matched exactly and API tests run with every layout', () => {
  assert.deepEqual(selection(['tasks.spec.ts'], '', 'both'), [
    '/e2e/tasks\\.spec\\.ts$',
    '--project=desktop',
    '--project=android',
    '--project=api',
  ]);
});

/** As Playwright reports them: it calls a test skipped, too, that it never came to. */
const spec = (tests: number, status = 'expected', expectedStatus = 'passed') => ({
  tests: Array.from({ length: tests }, () => ({ status, expectedStatus })),
});

test('counts the tests of each file, also in describe blocks', () => {
  const suites = [
    { file: 'a.spec.ts', specs: [spec(2)], suites: [{ file: 'a.spec.ts', specs: [spec(1)] }] },
    { file: 'b.spec.ts', specs: [spec(1, 'skipped', 'skipped')] },
  ];
  assert.deepEqual(Object.fromEntries(countTests(suites)), { 'a.spec.ts': 3, 'b.spec.ts': 1 });
  assert.deepEqual(Object.fromEntries(countTests(suites, true)), {
    'a.spec.ts': 3,
    'b.spec.ts': 0,
  });
});

test('tests written in a helper count for the spec that runs them', () => {
  const sizes = (status?: string) => ({ file: 'sizes.ts', specs: [spec(3, status)] });
  const suites = [
    { file: 'a.spec.ts', specs: [spec(1)], suites: [sizes()] },
    {
      file: 'b.spec.ts',
      specs: [],
      suites: [{ file: 'b.spec.ts', specs: [], suites: [sizes(), sizes('skipped')] }],
    },
  ];
  assert.deepEqual([...countTests(suites)], Object.entries({ 'a.spec.ts': 4, 'b.spec.ts': 6 }));
  assert.deepEqual(
    [...countTests(suites, true)],
    Object.entries({ 'a.spec.ts': 4, 'b.spec.ts': 3 }),
  );
});

test('a skipped test is not a missing one', () => {
  const report = (...specs: ReturnType<typeof spec>[]) => [{ file: 'a.spec.ts', specs }];
  const ran = [spec(3), spec(1, 'unexpected'), spec(1, 'flaky'), spec(1, 'expected', 'failed')];
  const skipped = spec(4, 'skipped', 'skipped');
  assert.deepEqual(countSkipped(report(...ran, skipped), 10), { skipped: 4, missing: 0 });
  // Not in the report at all, or in it without having run.
  assert.deepEqual(countSkipped(report(...ran, skipped), 12), { skipped: 4, missing: 2 });
  assert.deepEqual(countSkipped(report(...ran, skipped, spec(2, 'skipped')), 12), {
    skipped: 4,
    missing: 2,
  });
  // More than planned hides nothing.
  assert.deepEqual(countSkipped(report(...ran, spec(1, 'skipped')), 2), { skipped: 0, missing: 1 });
  assert.deepEqual(countSkipped([], 3), { skipped: 0, missing: 3 });
});

test('every division runs each test as often as asked, with no idle machine', () => {
  const files = [7, 1, 1, 3, 2].map((count, index) => [`${index}.spec.ts`, count] as const);
  for (let size = 1; size <= files.length; size++) {
    for (let repeat = 1; repeat <= 21; repeat++) {
      for (let machines = 1; machines <= 4; machines++) {
        const shares = divide(new Map(files.slice(0, size)), repeat, machines);
        assert.ok(shares.length <= machines);
        assert.ok(shares.every((share) => share.repeat > 0 && share.specs.length > 0));
        for (const [file] of files.slice(0, size)) {
          const runs = shares.filter(({ specs }) => specs.includes(file));
          assert.equal(
            runs.reduce((sum, share) => sum + share.repeat, 0),
            repeat,
          );
        }
        const total = files.slice(0, size).reduce((sum, [, count]) => sum + count, 0);
        assert.equal(
          shares.reduce((sum, { runs }) => sum + runs, 0),
          total * repeat,
        );
      }
    }
  }
  assert.deepEqual(
    divide(new Map([['a.spec.ts', 1]]), 20, 3).map((share) => share.repeat),
    [7, 7, 6],
  );
});

test('one large file does not keep its repeats on one machine', () => {
  const tests = { 'a.spec.ts': 40, 'b.spec.ts': 1, 'c.spec.ts': 1, 'd.spec.ts': 1 };
  const shares = divide(new Map(Object.entries(tests)), 3, 4);
  assert.deepEqual(
    shares.map((share) => [share.repeat, share.specs.length]),
    [
      [1, 4],
      [1, 4],
      [1, 4],
    ],
  );
  const even = divide(new Map(Object.entries({ ...tests, 'a.spec.ts': 1 })), 1, 4);
  assert.deepEqual(
    even.map((share) => share.specs.length),
    [1, 1, 1, 1],
  );
});

test('runs have no retries, and keep a trace of a failure unless told not to', () => {
  const share = { number: 1, repeat: 5, specs: ['a.spec.ts'] };
  const args = runArguments(share, '', 'android', '1', true);
  for (const arg of ['--workers=1', '--repeat-each=5', '--retries=0', '--trace=retain-on-failure'])
    assert.ok(args.includes(arg), arg);
  const without = runArguments(share, '', 'android', '1', false);
  assert.deepEqual(
    without.filter((arg) => arg.startsWith('--trace')),
    ['--trace=off'],
  );
  assert.throws(() => runArguments(share, '', 'both', '', true), /workers/);
});

// The job has 60 minutes in every app's e2e.yml, and takes about 2 to get to the tests.
test('Playwright ends early enough to write its reports before the job does', () => {
  const args = runArguments({ number: 1, repeat: 1, specs: [] }, '', 'both', '1', true);
  const limit = args.find((arg) => arg.startsWith('--global-timeout='))?.split('=')[1];
  assert.ok(Number(limit) >= 45 * 60_000 && Number(limit) <= 55 * 60_000, limit);
});
