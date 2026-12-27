import assert from 'node:assert/strict';
import { test } from 'node:test';
import { e2eJobs, requiredJobs, reusableMainRun, reusablePrRun } from './pr-ci-reuse.ts';

const mergeSha = 'a'.repeat(40);
const request = { runId: 50, prNumber: 17, mergeSha };
const marker = `Full CI for PR 17 at ${mergeSha}`;

function run(id: number, overrides: Record<string, string> = {}) {
  return {
    id,
    path: '.github/workflows/ci.yml',
    event: 'pull_request',
    status: 'completed',
    conclusion: 'failure',
    ...overrides,
  };
}

function result(name: string, conclusion = 'success') {
  return { name, status: 'completed', conclusion };
}

function fullJobs(stepName = marker) {
  return [
    { ...result('check'), steps: [result(stepName)] },
    ...requiredJobs.slice(1).map((name) => ({
      ...result(name),
      steps: [],
    })),
  ];
}

test('draft CI can be reused after all four required jobs pass', async () => {
  assert.equal(
    await reusablePrRun(request, { workflow_runs: [run(20)] }, async () => ({ jobs: fullJobs() })),
    20,
  );
});

test('a draft gate that passes before approval keeps its full run reusable', async () => {
  const waiting = result('checks before approval');
  const green = { conclusion: 'success' };
  const full = { jobs: [waiting, ...fullJobs()] };
  assert.equal(
    await reusablePrRun(request, { workflow_runs: [run(20, green)] }, async () => full),
    20,
  );
  // Removing `run e2e` starts a run without E2E, which must not hide the full one before it.
  const withoutE2e = [
    waiting,
    { ...result('check'), steps: [result(marker, 'skipped')] },
    ...e2eJobs.map((name) => result(name, 'skipped')),
  ];
  const runs = { workflow_runs: [run(20, green), run(30, green)] };
  const reused = await reusablePrRun(request, runs, async (id) =>
    id === 20 ? full : { jobs: withoutE2e },
  );
  assert.equal(reused, 20);
});

test('a PR run must record the exact PR number and checked-out merge SHA', async () => {
  for (const stepName of [
    'Run pnpm check',
    `Full CI for PR 18 at ${mergeSha}`,
    `Full CI for PR 17 at ${'b'.repeat(40)}`,
  ]) {
    assert.equal(
      await reusablePrRun(request, { workflow_runs: [run(20)] }, async () => ({
        jobs: fullJobs(stepName),
      })),
      null,
    );
  }
});

test('failed, canceled, skipped or missing jobs cannot supply evidence', async () => {
  for (const required of fullJobs()) {
    for (const conclusion of ['failure', 'cancelled', 'skipped', null]) {
      const jobs = fullJobs().map((job) =>
        job.name === required.name ? { ...job, conclusion } : job,
      );
      assert.equal(
        await reusablePrRun(request, { workflow_runs: [run(20)] }, async () => ({ jobs })),
        null,
      );
    }
  }
  for (const jobs of [
    fullJobs().slice(0, -1),
    fullJobs().map((job) =>
      job.name === 'check' ? { ...job, steps: [result(marker, 'failure')] } : job,
    ),
  ]) {
    assert.equal(
      await reusablePrRun(request, { workflow_runs: [run(20)] }, async () => ({ jobs })),
      null,
    );
  }
});

test('ignore other workflows, current runs, and label runs that did not request E2E', async () => {
  const response = {
    workflow_runs: [
      run(25),
      run(60),
      run(50),
      run(45, { event: 'push' }),
      run(40, { path: '.github/workflows/other.yml' }),
      run(35, { status: 'in_progress' }),
      run(32),
      run(30),
    ],
  };
  const read: number[] = [];
  const reused = await reusablePrRun(request, response, async (id) => {
    read.push(id);
    if (id === 32) {
      return {
        jobs: [
          { ...result('check'), steps: [result(marker, 'skipped')] },
          ...e2eJobs.map((name) => ({ ...result(name, 'skipped'), steps: [] })),
        ],
      };
    }
    return { jobs: id === 30 ? [] : fullJobs() };
  });
  assert.equal(reused, 25);
  assert.deepEqual(read, [32, 30, 25]);
});

test('a newer failed or canceled run with a skipped marker blocks reuse', async () => {
  for (const conclusion of ['cancelled', 'failure']) {
    const response = { workflow_runs: [run(25), run(30, { conclusion })] };
    const check = { ...result('check', conclusion), steps: [result(marker, 'skipped')] };
    const desktop = { ...result(e2eJobs[0], conclusion), steps: [] };
    const android = { ...result(e2eJobs[1], 'skipped'), steps: [] };
    for (const jobs of [
      [check, desktop, android],
      [check, android],
      [check, { ...desktop, conclusion: 'skipped' }, android],
      [{ ...check, conclusion: 'success' }, desktop, android],
    ]) {
      const reused = await reusablePrRun(request, response, async (id) => {
        assert.equal(id, 30);
        return { jobs };
      });
      assert.equal(reused, null);
    }
  }
});

test('a scoped run cannot supply a full pass or hide a failed selected job', async () => {
  const runs = { workflow_runs: [run(30), run(25)] };
  const scoped = [
    { ...result('check'), steps: [result(marker, 'skipped')] },
    ...e2eJobs.map((name) => ({ ...result(name, 'skipped'), steps: [] })),
    { ...result('changed E2E specs (1)', 'failure'), steps: [] },
  ];
  assert.equal(
    await reusablePrRun(request, runs, async (id) => ({ jobs: id === 30 ? scoped : fullJobs() })),
    null,
  );
  const web = fullJobs().map((job) =>
    job.name === 'check' ? { ...job, steps: [result(marker, 'skipped')] } : job,
  );
  assert.equal(await reusablePrRun(request, runs, async () => ({ jobs: web })), null);
});

test('a later canceled or failing test run supersedes an earlier pass for the same snapshot', async () => {
  for (const conclusion of ['cancelled', 'failure']) {
    const response = { workflow_runs: [run(25), run(30, { conclusion })] };
    const reused = await reusablePrRun(request, response, async (id) => {
      assert.equal(id, 30);
      return { jobs: conclusion === 'failure' ? fullJobs().slice(0, -1) : fullJobs() };
    });
    assert.equal(reused, null);
  }
});

const parent = 'b'.repeat(40);
const tree = 'c'.repeat(40);
const head = 'd'.repeat(40);
const pr = {
  number: 17,
  merged_at: '2026-12-14T12:00:00Z',
  merge_commit_sha: mergeSha,
  head: { sha: head },
  base: { ref: 'main' },
};
const approved = run(23, { head_sha: head, conclusion: 'success' });
const prefix = `Validated PR 17 on ${parent} with tree ${tree}`;
const evidence = result(`${prefix} using full at ${mergeSha}`);
const gate = { ...result('validation'), steps: [evidence] };

async function mainRun(
  pulls: unknown = [pr],
  runs: unknown = [approved],
  jobs: unknown = [gate, ...fullJobs()],
  expected: Parameters<typeof reusableMainRun>[3] = 'full',
  draftJobs = fullJobs(),
  android?: boolean,
) {
  const read = async (endpoint: string) => {
    switch (endpoint) {
      case `commits/${mergeSha}/pulls`:
        return pulls;
      case `actions/workflows/ci.yml/runs?event=pull_request&head_sha=${head}&per_page=20`:
        return { workflow_runs: runs };
      case 'actions/runs/20/jobs?filter=latest&per_page=100':
        return { jobs: draftJobs };
      case 'actions/runs/23/jobs?filter=latest&per_page=100':
        return { jobs };
      default:
        assert.fail(endpoint);
    }
  };
  return reusableMainRun(mergeSha, parent, tree, expected, read, android);
}

test('main reuses a successful approval for this squash, tested base and tree', async () => {
  assert.equal(await mainRun(), 23);
  for (const other of [tree, parent, head]) {
    assert.equal(await mainRun([{ ...pr, merge_commit_sha: other }]), null);
  }
  for (const pulls of [
    [],
    [pr, pr],
    [{ ...pr, merged_at: null }],
    [{ ...pr, base: { ref: 'other' } }],
  ]) {
    await assert.rejects(mainRun(pulls));
  }
});

test('a missing, incomplete or failed latest PR run never falls back to an older pass', async () => {
  assert.equal(await mainRun([pr], []), null);
  for (const changes of [
    { event: 'push' },
    { path: '.github/workflows/other.yml' },
    { head_sha: tree },
    { status: 'in_progress' },
    { conclusion: 'cancelled' },
    { conclusion: 'failure' },
    { conclusion: 'skipped' },
  ]) {
    assert.equal(await mainRun([pr], [approved, { ...approved, id: 24, ...changes }]), null);
  }
});

test('a green run before approval is not validation, even beside an older approved run', async () => {
  const jobs = [{ ...gate, name: 'checks before approval' }, ...fullJobs()];
  assert.equal(await mainRun([pr], [approved], jobs), null);
  const older = run(20, { head_sha: head, conclusion: 'success' });
  assert.equal(await mainRun([pr], [older, approved], jobs, 'full', [gate, ...fullJobs()]), null);
});

test('main requires the successful validation step for the exact tree, PR and parent', async () => {
  for (const jobs of [
    [],
    [{ ...gate, steps: [result(prefix)] }],
    [{ ...gate, conclusion: 'failure' }],
    [{ ...gate, steps: [] }],
    ...['failure', 'cancelled', 'skipped'].map((conclusion) => [
      { ...gate, steps: [{ ...evidence, conclusion }] },
    ]),
    ...[
      evidence.name.replace(tree, head),
      evidence.name.replace(parent, head),
      evidence.name.replace('17', '18'),
    ].map((name) => [{ ...gate, steps: [result(name)] }]),
  ])
    assert.equal(await mainRun([pr], [approved], [...jobs, ...fullJobs()]), null);
});

test('a matching tree needs the independently selected scope and every promised job', async () => {
  for (const [scope, names] of [
    ['web', requiredJobs],
    ['server', ['check', ...e2eJobs]],
    ['native', ['check', 'android build']],
    ['specs', ['check', 'changed E2E specs (1)']],
    ['docs', ['check']],
  ] as const) {
    const marker = { ...gate, steps: [result(`${prefix} using ${scope} at ${mergeSha}`)] };
    const jobs = [marker, ...names.map((name) => result(name))];
    assert.equal(await mainRun([pr], [approved], jobs, scope), 23);
    assert.equal(await mainRun([pr], [approved], jobs, 'full'), null);
    for (const name of names) {
      const missing = jobs.filter((job) => job.name !== name);
      assert.equal(await mainRun([pr], [approved], missing, scope), null);
      for (const conclusion of ['failure', 'skipped', 'cancelled']) {
        const invalid = [...missing, result(name, conclusion)];
        assert.equal(await mainRun([pr], [approved], invalid, scope), null);
      }
    }
    assert.equal(await mainRun([pr], [approved], [gate, ...fullJobs()], scope), 23);
  }
});

test('main reuses a spec-only run only when its one spec job passed', async () => {
  const marker = { ...gate, steps: [result(`${prefix} using specs at ${mergeSha}`)] };
  const reuse = (...specJobs: ReturnType<typeof result>[]) =>
    mainRun(
      [pr],
      [approved],
      // The other names and results are from a real spec-only run.
      [
        marker,
        result('check'),
        ...specJobs,
        ...['android build', ...e2eJobs].map((name) => result(name, 'skipped')),
      ],
      'specs',
    );
  const name = 'changed E2E specs (1)';
  assert.equal(await reuse(result(name)), 23);
  assert.equal(await reuse(), null);
  for (const conclusion of ['failure', 'cancelled', 'skipped']) {
    assert.equal(await reuse(result(name, conclusion)), null);
    // GitHub drops the matrix entry from a job that never started.
    assert.equal(await reuse(result('changed E2E specs', conclusion)), null);
    assert.equal(await reuse(result(name), result('changed E2E specs (2)', conclusion)), null);
    assert.equal(await reuse(result(name, conclusion), result('changed E2E specs (2)')), null);
  }
  // An unexpected set of jobs asks for fresh CI even when all of them passed.
  assert.equal(await reuse(result(name), result('changed E2E specs (2)')), null);
  assert.equal(await reuse(result(name), result(name)), null);
  assert.equal(await reuse(result('changed E2E specs (2)')), null);
  assert.equal(await reuse(result('changed E2E specs')), null);
});

test('even a successful full gate must prove a complete test run on the merge commit', async () => {
  for (const jobs of [
    [],
    fullJobs().slice(1),
    fullJobs('different commit'),
    fullJobs().map((job) =>
      job.name === 'android build' ? { ...job, conclusion: 'skipped' } : job,
    ),
    fullJobs().map((job) =>
      job.name === 'check' ? { ...job, steps: [result(marker, 'skipped')] } : job,
    ),
  ])
    assert.equal(await mainRun([pr], [approved], [gate, ...jobs]), null);
  const reused = [gate, result('check', 'skipped')];
  const runs = [approved, run(20, { head_sha: head })];
  assert.equal(await mainRun([pr], runs, reused), 23);
  assert.equal(await mainRun([pr], runs, reused, 'full', fullJobs().slice(0, -1)), null);
  assert.equal(await mainRun([pr], [approved], reused), null);
  assert.equal(await mainRun([pr], [approved, run(20, { head_sha: tree })], reused), null);
});

test('only a merge that needs no Android build itself reuses a PR without one', async () => {
  for (const scope of ['full', 'web'] as const) {
    const marker = { ...gate, steps: [result(`${prefix} using ${scope} at ${mergeSha}`)] };
    const reuse = (build: string | null, android?: boolean, others = 'success') =>
      mainRun(
        [pr],
        [approved],
        [
          marker,
          ...fullJobs()
            .filter((job) => job.name !== 'android build')
            .map((job) => (job.name === 'e2e (android)' ? { ...job, conclusion: others } : job)),
          ...(build ? [result('android build', build)] : []),
        ],
        scope,
        fullJobs(),
        android,
      );
    assert.equal(await reuse('skipped', false), 23, scope);
    assert.equal(await reuse('success', false), 23, scope);
    // Releases ask without saying anything about Android.
    assert.equal(await reuse('skipped'), null, scope);
    assert.equal(await reuse('skipped', true), null, scope);
    for (const build of ['failure', 'cancelled', null]) {
      assert.equal(await reuse(build, false), null, `${scope} ${build}`);
    }
    assert.equal(await reuse('skipped', false, 'skipped'), null, scope);
  }
  const native = { ...gate, steps: [result(`${prefix} using native at ${mergeSha}`)] };
  const jobs = [native, result('check'), result('android build', 'skipped')];
  assert.equal(await mainRun([pr], [approved], jobs, 'native'), null);
});

test('a run without an Android build is not a full pass for a later approval', async () => {
  const jobs = fullJobs().map((job) =>
    job.name === 'android build' ? { ...job, conclusion: 'skipped' } : job,
  );
  const runs = { workflow_runs: [run(40), run(30)] };
  const read = async (id: number) => ({ jobs: id === 40 ? jobs : fullJobs() });
  assert.equal(await reusablePrRun(request, runs, read), null);
});
