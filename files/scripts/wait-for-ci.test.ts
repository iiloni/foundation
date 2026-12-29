import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ciToReuse, passedCi, requireFixOf, standingFailures, waitForCi } from './wait-for-ci.ts';

const sha = 'a'.repeat(40);
const run = {
  id: 1,
  head_sha: sha,
  head_branch: 'main',
  path: '.github/workflows/ci.yml',
  event: 'push',
  status: 'completed',
  conclusion: 'success',
  run_attempt: 1,
  html_url: 'https://github.com/example/acme/actions/runs/1',
};
const jobs = ['check', 'android build', 'e2e (desktop)', 'e2e (android)'].map((name) => ({
  name,
  status: 'completed',
  conclusion: 'success',
  run_attempt: 1,
}));
const going = { status: 'in_progress', conclusion: null };
/** The jobs of a run, where those named have not simply passed. */
const jobsWith = (results: Record<string, string | null>, attempt = 1) =>
  Object.entries({
    ...Object.fromEntries(jobs.map(({ name }) => [name, 'success'])),
    ...results,
  }).map(([name, conclusion]) => ({
    name,
    status: conclusion ? 'completed' : 'in_progress',
    conclusion,
    run_attempt: attempt,
  }));
const repeating = jobsWith({ 'e2e (desktop)': 'failure', 'repeat failures': null });

test('a release waits for CI to appear and finish, then reuses all four successful jobs', async () => {
  let time = 0;
  let calls = 0;
  let inspected = 0;
  const url = await waitForCi(sha, {
    runs: async () => ({
      workflow_runs:
        calls++ === 0 ? [] : [{ ...run, status: calls < 4 ? 'in_progress' : 'completed' }],
    }),
    jobs: async (id) => {
      assert.equal(id, run.id);
      inspected++;
      return { jobs };
    },
    now: () => time,
    sleep: async (ms) => {
      time += ms;
    },
  });
  assert.equal(url, run.html_url);
  assert.equal(calls, 4);
  // Once while it ran, and once for the pass.
  assert.equal(inspected, 2);
});

test('other commits, branches, events and workflows cannot satisfy release CI', async () => {
  for (const other of [
    { head_sha: 'b'.repeat(40) },
    { head_branch: 'feature' },
    { event: 'pull_request' },
    { path: '.github/workflows/release.yml' },
  ]) {
    let time = 0;
    await assert.rejects(
      waitForCi(sha, {
        runs: async () => ({ workflow_runs: [{ ...run, ...other }] }),
        jobs: async () => {
          assert.fail('Unrelated CI must not be inspected');
        },
        now: () => time,
        sleep: async (ms) => {
          time += ms;
        },
        timeoutMs: 1,
      }),
      /Timed out waiting for CI/,
    );
  }
});

test('failed, cancelled or skipped CI without a previous pass blocks a release', async () => {
  for (const conclusion of ['failure', 'cancelled', 'skipped']) {
    await assert.rejects(
      waitForCi(sha, {
        runs: async () => ({ workflow_runs: [{ ...run, conclusion }] }),
        jobs: async () => {
          assert.fail('Unsuccessful CI must not be reused');
        },
      }),
      /CI did not pass/,
    );
  }
});

test('an untested commit requests CI once on its tag after allowing push CI to appear', async () => {
  let time = 0;
  let requests = 0;
  const url = await waitForCi(sha, {
    runs: async () => ({
      workflow_runs:
        time < 90_000
          ? []
          : [{ ...run, event: 'workflow_dispatch', head_branch: 'v0.2.2-preview' }],
    }),
    jobs: async () => ({ jobs }),
    start: async () => {
      assert.equal(time, 60_000);
      requests++;
    },
    now: () => time,
    sleep: async (ms) => {
      time += ms;
    },
  });
  assert.equal(url, run.html_url);
  assert.equal(requests, 1);
});

test('CI reuse finds the actual tested run behind duplicate requests with skipped jobs', async () => {
  const input = {
    workflow_runs: [
      { ...run, id: 2, event: 'workflow_dispatch', head_branch: 'v0.2.2-preview' },
      run,
    ],
  };
  const readJobs = async (id: number) => ({ jobs: id === 1 ? jobs : [] });
  assert.equal(await passedCi(sha, input, readJobs), run.html_url);
  assert.equal(await waitForCi(sha, { runs: async () => input, jobs: readJobs }), run.html_url);
});

test('an existing push CI run is awaited without requesting another one', async () => {
  let time = 0;
  assert.equal(
    await waitForCi(sha, {
      runs: async () => ({
        workflow_runs: [{ ...run, status: time < 90_000 ? 'in_progress' : 'completed' }],
      }),
      jobs: async () => ({ jobs }),
      start: async () => {
        assert.fail('Existing CI must not be dispatched again');
      },
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      },
    }),
    run.html_url,
  );
});

test('an overall green run must include successful checks, native builds and both E2E projects', async () => {
  for (const required of jobs) {
    for (const invalid of [
      jobs.filter((job) => job !== required),
      jobs.map((job) => (job === required ? { ...job, conclusion: 'skipped' } : job)),
      jobs.map((job) => (job === required ? { ...job, status: 'in_progress' } : job)),
    ]) {
      await assert.rejects(
        waitForCi(sha, {
          runs: async () => ({ workflow_runs: [run] }),
          jobs: async () => ({ jobs: invalid }),
        }),
        /CI did not pass/,
      );
    }
  }
});

test('a documentation-only push without PR evidence is tested on the release tag', async () => {
  let time = 0;
  let requests = 0;
  const tagged = { ...run, id: 2, event: 'workflow_dispatch', head_branch: 'v0.2.2-preview' };
  const url = await waitForCi(sha, {
    runs: async () => ({
      workflow_runs: [
        ...(requests && time >= 30_000
          ? [{ ...tagged, status: time < 90_000 ? 'in_progress' : 'completed' }]
          : []),
        run,
      ],
    }),
    jobs: async (id) => ({ jobs: id === tagged.id ? jobs : jobs.slice(0, 1) }),
    start: async () => {
      assert.equal(time, 0);
      requests++;
    },
    now: () => time,
    sleep: async (ms) => {
      time += ms;
    },
  });
  assert.equal(url, tagged.html_url);
  assert.equal(requests, 1);
});

test('a requested run that fails blocks the release instead of being requested again', async () => {
  let time = 0;
  let requests = 0;
  let attempts = 0;
  await assert.rejects(
    waitForCi(sha, {
      runs: async () => ({
        workflow_runs: [
          ...(requests
            ? [{ ...run, id: 2, event: 'workflow_dispatch', conclusion: 'failure' }]
            : []),
          run,
        ],
      }),
      jobs: async () => ({ jobs: jobs.slice(0, 1) }),
      verifyPr: async () => (++attempts === 1 ? null : 'unexpected PR pass'),
      start: async () => {
        requests++;
      },
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      },
    }),
    /CI did not pass/,
  );
  assert.equal(requests, 1);
  assert.equal(attempts, 1);
});

test('CI that never finishes times out without starting replacement checks', async () => {
  let time = 0;
  await assert.rejects(
    waitForCi(sha, {
      runs: async () => ({ workflow_runs: [{ ...run, status: 'in_progress', conclusion: null }] }),
      jobs: async () => ({ jobs }),
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      },
      timeoutMs: 10,
    }),
    /Timed out waiting for CI/,
  );
});

test('a queued duplicate does not retry failed CI, but an explicit rerun can', async () => {
  const input = {
    workflow_runs: [
      { ...run, conclusion: 'failure' },
      { ...run, id: 2, status: 'in_progress', conclusion: null },
    ],
  };
  const readJobs = async () => {
    assert.fail('There is no successful run to inspect');
  };
  await assert.rejects(ciToReuse(sha, input, readJobs, 2, 1), /Rerun the failed CI explicitly/);
  assert.equal(await ciToReuse(sha, input, readJobs, 2, 2), null);
});

test('a green summary without verifiable PR evidence dispatches full CI only once', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const pr = { ...run, id: 2, event: 'pull_request' };
  const release = { ...run, id: 3, event: 'workflow_dispatch', head_branch: 'v1.0.0' };
  const reused = [
    ...jobs.map((job) => ({ ...job, conclusion: 'skipped' })),
    { ...jobs[0], name: 'validation' },
  ];
  let dispatched = 0;
  const input = { workflow_runs: [pr, run] };
  const read = async (id: number) => ({ jobs: id === run.id ? reused : jobs });
  assert.equal(await ciToReuse(sha, input, read, 3, 1), null);
  assert.equal(
    await waitForCi(sha, {
      runs: async () => (dispatched ? { workflow_runs: [release, pr, run] } : input),
      jobs: read,
      verifyPr: async () => {
        throw new Error('PR lookup unavailable');
      },
      start: async () => {
        dispatched++;
      },
      sleep: async () => {},
    }),
    release.html_url,
  );
  assert.equal(dispatched, 1);
  assert.match(log.mock.calls[0].arguments[0], /PR lookup unavailable/);
});

test('PR evidence cannot bypass pending or failed exact CI, and a full retry takes precedence', async () => {
  const retry = {
    ...run,
    id: 2,
    event: 'workflow_dispatch',
    html_url: 'https://example.com/retry',
  };
  let attempts = 0;
  for (const conclusion of ['failure', 'cancelled', 'success']) {
    let polls = 0;
    const result = waitForCi(sha, {
      runs: async () => ({
        workflow_runs: [
          run,
          polls++ === 0
            ? { ...retry, status: 'in_progress', conclusion: null }
            : { ...retry, conclusion },
        ],
      }),
      jobs: async (id) => ({ jobs: id === retry.id ? jobs : [] }),
      verifyPr: async () => {
        attempts++;
        return 'PR pass';
      },
      start: async () => assert.fail('No automatic retries'),
      sleep: async () => {},
    });
    if (conclusion === 'success') assert.equal(await result, retry.html_url);
    else await assert.rejects(result, /CI did not pass/);
    assert.equal(polls, 2);
  }
  assert.equal(attempts, 0);
});

// One digit per commit, in the order they reached `main`. Letters never did.
const commit = (name: number | string) => String(name).repeat(40);
const compare = async (base: string, head: string) => {
  const [from, to] = [base === 'main' ? '9' : base[0], head[0]];
  if (from === to) return 'identical';
  if (/\D/.test(from + to)) return 'diverged';
  return from < to ? 'ahead' : 'behind';
};
const full = (id: number, name: number | string, overrides = {}) => ({
  ...run,
  id,
  head_sha: commit(name),
  event: 'schedule',
  run_attempt: 1,
  html_url: `https://example.com/${id}`,
  ...overrides,
});
const red = { conclusion: 'failure' };
const standing = async (
  runs: object[],
  read = async (_id: number): Promise<unknown> => ({ jobs }),
) => (await standingFailures({ workflow_runs: runs }, read, compare)).map(({ id }) => id);

test('a scheduled run on main is a full pass for a release, but only with every job', async () => {
  const input = { workflow_runs: [{ ...run, event: 'schedule' }] };
  assert.equal(await passedCi(sha, input, async () => ({ jobs })), run.html_url);
  const skipped = jobs.map((job) => ({ ...job, conclusion: 'skipped' }));
  const renamed = jobs.map((job) => ({ ...job, name: `${job.name} 2` }));
  for (const other of [skipped, renamed, jobs.slice(1), []]) {
    assert.equal(await passedCi(sha, input, async () => ({ jobs: other })), null);
  }
  const branch = { workflow_runs: [{ ...run, event: 'schedule', head_branch: 'feature' }] };
  assert.equal(await passedCi(sha, branch, async () => ({ jobs })), null);
});

test('a merge that was only checked is no full pass, and its failure no failed full run', async () => {
  const checked = [
    jobs[0],
    ...jobs.slice(1).map((job) => ({ ...job, conclusion: 'skipped' })),
    { ...jobs[0], name: 'validation' },
  ];
  assert.equal(
    await passedCi(sha, { workflow_runs: [run] }, async () => ({ jobs: checked })),
    null,
  );
  const input = { workflow_runs: [{ ...run, ...red }] };
  const read = async () => assert.fail('Nothing passed');
  assert.equal(await ciToReuse(sha, input, read, 2, 1, true), null);
  await assert.rejects(ciToReuse(sha, input, read, 2, 1), /Rerun the failed CI explicitly/);
  // A full run that failed is not quietly tried again until it passes.
  for (const event of ['schedule', 'workflow_dispatch']) {
    const failed = { workflow_runs: [{ ...run, ...red, event }] };
    await assert.rejects(ciToReuse(sha, failed, read, 2, 1, true), /Rerun the failed CI/);
  }
});

test('a failed full run stands until its commit or a later one passes, whatever started it', async () => {
  for (const event of ['schedule', 'workflow_dispatch']) {
    const failed = full(10, 5, { ...red, event });
    assert.deepEqual(await standing([failed]), [10]);
    assert.deepEqual(await standing([failed, full(8, 4)]), [10], 'an older pass');
    assert.deepEqual(await standing([failed, full(12, 4, { event: 'workflow_dispatch' })]), [10]);
    for (const later of [5, 6]) {
      assert.deepEqual(await standing([failed, full(12, later)]), []);
      assert.deepEqual(
        await standing([failed, full(12, later, { event: 'workflow_dispatch' })]),
        [],
      );
    }
    // Neither a green run that tested nothing nor one still going clears it.
    assert.deepEqual(await standing([failed, full(12, 6)], async () => ({ jobs: [] })), [10]);
    assert.deepEqual(await standing([failed, full(12, 6, going)]), [10]);
  }
  assert.deepEqual(await standing([full(8, 4), full(10, 5)]), []);
  assert.deepEqual(await standing([]), []);
});

test('every end but success is a failed full run, also while it is being repeated', async () => {
  for (const conclusion of ['failure', 'cancelled', 'timed_out', 'startup_failure', null]) {
    assert.deepEqual(await standing([full(10, 5, { conclusion })]), [10], String(conclusion));
  }
  for (const status of ['queued', 'in_progress']) {
    const again = { status, conclusion: null, run_attempt: 2 };
    assert.deepEqual(await standing([full(10, 5, again)]), [10], status);
    assert.deepEqual(await standing([full(10, 5, { ...again, run_attempt: 1 })]), []);
  }
  // The rerun passed. A scheduled run on the same commit had stopped in between.
  assert.deepEqual(await standing([full(10, 5, { run_attempt: 2 }), full(12, 5, red)]), []);
});

test('a full run has failed as soon as one of its jobs has, while the others still run', async () => {
  const unfinished = full(10, 5, going);
  const read = (found: object[]) => async () => ({ jobs: found });
  assert.deepEqual(await standing([unfinished], read(repeating)), [10]);
  // Whatever its status is while nothing runs, and for a manual run too.
  for (const more of [{ status: 'queued' }, { event: 'workflow_dispatch' }]) {
    assert.deepEqual(await standing([{ ...unfinished, ...more }], read(repeating)), [10]);
  }
  for (const conclusion of ['failure', 'cancelled', 'timed_out', 'startup_failure']) {
    const found = jobsWith({ check: conclusion, 'e2e (desktop)': null });
    assert.deepEqual(await standing([unfinished], read(found)), [10], conclusion);
  }
  // The required job only reports a failed shard once the other shards are done.
  const shard = jobsWith({ 'e2e desktop (1/3)': 'failure', 'e2e desktop (2/3)': null }).filter(
    (job) => job.name !== 'e2e (desktop)',
  );
  assert.deepEqual(await standing([unfinished], read(shard)), [10]);

  // Nothing failed so far. A skipped job does not fail a finished run either.
  for (const found of [
    [],
    jobs,
    jobsWith({ check: null, 'android build': null, 'e2e (desktop)': null, 'e2e (android)': null }),
    jobsWith({ 'e2e (desktop)': null }),
    jobsWith({ 'android build': 'skipped', validation: null }),
  ]) {
    assert.deepEqual(await standing([unfinished], read(found)), []);
  }
  await assert.rejects(standing([unfinished], async () => ({})));
  await assert.rejects(standing([unfinished], async () => Promise.reject(new Error('offline'))));
});

test('a later full pass clears a failed run that still repeats, and an older one does not', async () => {
  const read = async (id: number) => ({ jobs: id === 10 ? repeating : jobs });
  const unfinished = full(10, 5, going);
  assert.deepEqual(await standing([unfinished, full(12, 6)], read), []);
  assert.deepEqual(await standing([unfinished, full(8, 4)], read), [10]);
  // The failure behind a newer run that is fine so far still counts.
  assert.deepEqual(await standing([full(12, 6, going), unfinished], read), [10]);
});

test('jobs are read only of unfinished runs that can add a failure', async () => {
  const seen: number[] = [];
  const read = async (id: number) => {
    seen.push(id);
    return { jobs };
  };
  await standing(
    [
      full(16, 6, going),
      full(14, 5, { ...going, run_attempt: 2 }),
      full(12, 5, going),
      full(10, 4, red),
      full(9, 'a', { ...going, event: 'workflow_dispatch' }),
      full(8, 3, { ...going, event: 'push' }),
    ],
    read,
  );
  assert.deepEqual(seen, [16]);
});

test('a release hears of its failed run while the rest of it still runs', async () => {
  for (const found of [
    repeating,
    jobsWith({ check: 'failure', 'e2e (desktop)': null }),
    jobsWith({ check: 'cancelled', 'e2e (desktop)': null }),
  ]) {
    await assert.rejects(
      waitForCi(sha, {
        runs: async () => ({ workflow_runs: [{ ...run, ...going }] }),
        jobs: async () => ({ jobs: found }),
        verifyPr: async () => assert.fail('A failure must not be masked'),
        start: async () => assert.fail('No automatic retries'),
        sleep: async () => assert.fail('There is nothing to wait for'),
      }),
      new RegExp(`CI did not pass .*${run.html_url}`),
    );
  }
});

test('a release keeps waiting while a newer run, or a rerun, can still pass', async () => {
  const newer = { ...run, id: 2, event: 'workflow_dispatch', html_url: 'https://example.com/2' };
  const rerun = { ...run, run_attempt: 2 };
  const before = jobsWith({ 'e2e (desktop)': 'failure' });
  const skipped = jobsWith({ 'android build': 'skipped', check: null });
  const cases: [string, object[], object, Record<number, object[]>][] = [
    ['newer run', [{ ...run, ...going }], newer, { 1: repeating, 2: jobs }],
    ['newer run, failed one done', [{ ...run, ...red }], newer, { 1: before, 2: jobs }],
    ['rerun', [], rerun, { 1: [...before, ...jobsWith({}, 2)] }],
    ['skipped job', [], run, { 1: skipped }],
  ];
  for (const [name, others, last, found] of cases) {
    let time = 0;
    const url = await waitForCi(sha, {
      runs: async () => ({
        workflow_runs: [...others, time < 90_000 ? { ...last, ...going } : last],
      }),
      jobs: async (id) => ({ jobs: time < 90_000 ? found[id] : jobs }),
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      },
    });
    assert.equal(url, (last as typeof run).html_url, name);
  }
  // Once that one has failed as well, nothing is left to wait for.
  const again = [...before, ...jobsWith({ 'e2e (desktop)': 'failure', validation: null }, 2)];
  for (const [workflow_runs, found] of [
    [[{ ...rerun, ...going }], again],
    [
      [
        { ...run, ...going },
        { ...newer, ...going },
      ],
      repeating,
    ],
  ]) {
    await assert.rejects(
      waitForCi(sha, {
        runs: async () => ({ workflow_runs }),
        jobs: async () => ({ jobs: found }),
        sleep: async () => assert.fail('There is nothing to wait for'),
      }),
      /CI did not pass/,
    );
  }
});

test('a waiting release reads the jobs of a running run once a minute at most', async () => {
  let time = 0;
  let reads = 0;
  await assert.rejects(
    waitForCi(sha, {
      runs: async () => ({ workflow_runs: [{ ...run, ...going }] }),
      jobs: async () => {
        reads++;
        return { jobs: time < 100_000 ? jobsWith({ check: null }) : repeating };
      },
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      },
    }),
    /CI did not pass/,
  );
  assert.deepEqual([time, reads], [120_000, 3]);
});

test('a look at a running run that GitHub does not answer neither ends nor passes a release', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  let time = 0;
  const options = {
    jobs: async () => {
      if (time < 90_000) throw new Error('HTTP 502');
      return { jobs };
    },
    now: () => time,
    sleep: async (ms: number) => {
      time += ms;
    },
  };
  const runs = async () => ({ workflow_runs: [time < 90_000 ? { ...run, ...going } : run] });
  assert.equal(await waitForCi(sha, { ...options, runs }), run.html_url);
  assert.match(log.mock.calls[0].arguments[0], /HTTP 502/);
  time = 0;
  const unfinished = async () => ({ workflow_runs: [{ ...run, ...going }] });
  const waiting = waitForCi(sha, { ...options, runs: unfinished, timeoutMs: 80_000 });
  await assert.rejects(waiting, /Timed out/);
});

/** As `gh` fails, by what it says. */
const refused = (stderr: string) =>
  Object.assign(new Error(`Command failed: gh api\n${stderr}`), { stderr });
/** A release that waits for a run that passed, where the first reads of a kind fail. */
async function release(
  { runs = [], jobs: jobErrors = [] }: { runs?: Error[]; jobs?: Error[] },
  timeoutMs?: number,
) {
  const reads = { runs: 0, jobs: 0 };
  let time = 0;
  const answer = async (kind: keyof typeof reads, errors: Error[], good: object) => {
    const error = errors[reads[kind]++];
    if (error) throw error;
    return good;
  };
  const url = waitForCi(sha, {
    runs: () => answer('runs', runs, { workflow_runs: [run] }),
    jobs: () => answer('jobs', jobErrors, { jobs }),
    start: async () => assert.fail('A failed read must not start CI'),
    now: () => time,
    sleep: async (ms) => {
      time += ms;
    },
    timeoutMs,
  });
  const [result] = await Promise.allSettled([url]);
  return { result, reads, time };
}

test('a release outlasts a read that fails for a moment', async (t) => {
  t.mock.method(console, 'log', () => {});
  for (const error of [
    refused('gh: Server Error (HTTP 502)'),
    refused('gh: HTTP 503'),
    refused('gh: API rate limit exceeded for installation. (HTTP 403)'),
    refused('gh: You have exceeded a secondary rate limit. (HTTP 429)'),
    refused('error connecting to api.github.com\ncheck your internet connection'),
    refused('Get "https://api.github.com/repos": dial tcp: lookup api.github.com: i/o timeout'),
    refused('unexpected EOF'),
    refused('read tcp 10.1.0.4:51234->192.0.2.1:443: i/o timeout'),
    refused('http2: client connection lost'),
    Object.assign(new Error('Command failed: gh api'), { killed: true, stderr: '' }),
  ]) {
    for (const kind of ['runs', 'jobs'] as const) {
      const { result, reads, time } = await release({ [kind]: [error] });
      assert.equal(time, /rate limit/.test(error.message) ? 60_000 : 10_000, error.message);
      assert.deepEqual(result, { status: 'fulfilled', value: run.html_url }, String(error));
      assert.deepEqual(reads, { runs: 1, jobs: 1, [kind]: 2 });
    }
  }
});

test('a read that keeps failing ends a release with its own error, never with a pass', async (t) => {
  t.mock.method(console, 'log', () => {});
  const errors = Array.from({ length: 50 }, (_, index) => refused(`gh: HTTP 502 (${index})`));
  for (const kind of ['runs', 'jobs'] as const) {
    const { result, reads, time } = await release({ [kind]: errors });
    assert.deepEqual(result, { status: 'rejected', reason: errors[3] });
    assert.equal(reads[kind], 4);
    assert.equal(time, 100_000);
    // With less time than that left, it gives up sooner.
    const short = await release({ [kind]: errors }, 40_000);
    assert.deepEqual(short.result, { status: 'rejected', reason: errors[1] });
    assert.equal(short.time, 10_000);
  }
});

test('an error that cannot pass ends a release at once', async () => {
  for (const error of [
    refused('gh: Bad credentials (HTTP 401)'),
    refused('gh: Resource not accessible by integration (HTTP 403)'),
    refused('gh: Not Found (HTTP 404)'),
    refused('To use GitHub CLI in a GitHub Actions workflow, set the GH_TOKEN'),
    Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }),
    new SyntaxError('Unexpected end of JSON input'),
  ]) {
    for (const kind of ['runs', 'jobs'] as const) {
      const { result, reads, time } = await release({ [kind]: [error] });
      assert.deepEqual(result, { status: 'rejected', reason: error });
      assert.deepEqual([reads[kind], time], [1, 0], String(error));
    }
  }
});

test('the request that starts CI is sent once, however it or the reads around it fail', async (t) => {
  t.mock.method(console, 'log', () => {});
  const down = refused('gh: Server Error (HTTP 502)');
  const manual = { ...run, id: 2, event: 'workflow_dispatch' };
  for (const fails of [true, false]) {
    let [time, starts, reads] = [0, 0, 0];
    const waiting = waitForCi(sha, {
      runs: async () => {
        if (reads++ % 2 === 0) throw down;
        return { workflow_runs: starts ? [manual] : [] };
      },
      jobs: async () => ({ jobs }),
      start: async () => {
        starts++;
        if (fails) throw down;
      },
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      },
    });
    if (fails) await assert.rejects(waiting, down);
    else assert.equal(await waiting, manual.html_url);
    assert.equal(starts, 1);
  }
});

test('a look at a running run is not repeated, since the next one follows anyway', async (t) => {
  t.mock.method(console, 'log', () => {});
  let [time, looks] = [0, 0];
  const waiting = waitForCi(sha, {
    runs: async () => ({ workflow_runs: [{ ...run, ...going }] }),
    jobs: async () => {
      looks++;
      throw refused('gh: HTTP 502');
    },
    now: () => time,
    sleep: async (ms) => {
      time += ms;
    },
    timeoutMs: 180_000,
  });
  await assert.rejects(waiting, /Timed out/);
  assert.equal(looks, 3);
});

test('runs elsewhere do not block releases, and missing answers never clear a failure', async () => {
  const manual = { ...red, event: 'workflow_dispatch' };
  assert.deepEqual(await standing([full(10, 'a', manual)]), []);
  assert.deepEqual(await standing([full(10, 5, { ...red, event: 'push' })]), []);
  // A fix that passed on its branch is not on `main` yet, even though it is ahead of the failure.
  const passed = full(12, 'b', { event: 'workflow_dispatch' });
  const branched = async (base: string, head: string) =>
    head === commit('b') ? (base === 'main' ? 'diverged' : 'ahead') : compare(base, head);
  const left = await standingFailures(
    { workflow_runs: [full(10, 5, red), passed] },
    async () => ({ jobs }),
    branched,
  );
  assert.deepEqual(left.length, 1);
  assert.deepEqual(await standing([full(10, 5, { ...red, path: 'other.yml' })]), []);
  const failed = [full(10, 5, red), full(12, 6)];
  await assert.rejects(standing(failed, async () => ({})));
  await assert.rejects(standing(failed, async () => Promise.reject(new Error('offline'))));
  await assert.rejects(standing([{ ...full(10, 5, red), run_attempt: undefined }]));
  const offline = async () => Promise.reject(new Error('offline'));
  await assert.rejects(
    standingFailures({ workflow_runs: failed }, async () => ({ jobs }), offline),
  );
});

test('while main is red, only the failed commit or a later one can be released', async () => {
  const failures = [full(10, 5, red)];
  for (const name of [5, 6]) await requireFixOf(failures, commit(name), compare);
  for (const name of [4, 'a']) {
    await assert.rejects(requireFixOf(failures, commit(name), compare), /nothing older can be/);
  }
  await requireFixOf([], commit(4), compare);
});

test('stable and preview verify the tagged squash against full or scoped PR jobs', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'acme-release-ci-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('commit', '-qm', 'base', '--allow-empty');
  const parent = git('rev-parse', 'HEAD');
  mkdirSync(join(cwd, 'e2e'));
  writeFileSync(join(cwd, 'e2e/first.spec.ts'), '');
  git('add', 'e2e');
  git('commit', '-qm', 'squash');
  const commit = git('rev-parse', 'HEAD');
  const tree = git('rev-parse', 'HEAD^{tree}');
  const head = 'b'.repeat(40);
  const merge = 'c'.repeat(40);
  const pr = {
    number: 7,
    base: { ref: 'main' },
    head: { sha: head },
    merged_at: 'today',
    merge_commit_sha: commit,
  };
  const approval = { ...run, id: 2, event: 'pull_request', head_sha: head };
  const passed = (name: string) => ({ ...jobs[0], name });
  // The CLI reads paginated exact-commit results, then individual PR endpoints.
  writeFileSync(
    join(cwd, 'gh'),
    `#!/bin/sh
case "$*" in
  *"runs?head_sha=${commit}"*) echo '[{"workflow_runs":[${JSON.stringify({ ...run, head_sha: commit })}]}]' ;;
  *runs/1/jobs*) echo '[{"jobs":[]}]' ;;
  *commits/${commit}/pulls) echo '[${JSON.stringify(pr)}]' ;;
  *"runs?event=pull_request&head_sha=${head}"*) echo '{"workflow_runs":[${JSON.stringify(approval)}]}' ;;
  *runs/2/jobs*) cat jobs.json ;;
  *"POST repos/example/acme/actions/workflows/ci.yml/dispatches -f ref=$GITHUB_REF_NAME") echo 'Requested full CI' >&2; exit 1 ;;
  *) echo "Unexpected request $*" >&2; exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  const release = (tag: string) =>
    spawnSync(process.execPath, [new URL('./wait-for-ci.ts', import.meta.url).pathname], {
      cwd,
      encoding: 'utf8',
      env: {
        PATH: `${cwd}:${process.env.PATH}`,
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_REPOSITORY: 'example/acme',
        GITHUB_REF_NAME: tag,
        GITHUB_SHA: commit,
      },
    });
  for (const scope of ['specs', 'full']) {
    const marker = passed(
      `Validated PR 7 on ${parent} with tree ${tree} using ${scope} at ${merge}`,
    );
    const gate = { ...passed('validation'), steps: [marker] };
    const selected =
      scope === 'specs'
        ? [passed('check'), passed('changed E2E specs (1)')]
        : [
            { ...passed('check'), steps: [passed(`Full CI for PR 7 at ${merge}`)] },
            ...jobs.slice(1),
          ];
    writeFileSync(join(cwd, 'jobs.json'), JSON.stringify({ jobs: [gate, ...selected] }));
    for (const tag of ['v1.2.3', 'v1.2.3-preview']) {
      const output = release(tag);
      assert.equal(output.status, 0, output.stderr);
      assert.match(
        output.stdout,
        /Reusing successful CI: https:\/\/github.com\/example\/acme\/actions\/runs\/2/,
      );
    }
    // The stub stops at dispatch. Even successful jobs cannot cover a different base.
    const wrongBase = { ...gate, steps: [passed(marker.name.replace(parent, head))] };
    writeFileSync(join(cwd, 'jobs.json'), JSON.stringify({ jobs: [wrongBase, ...selected] }));
    assert.match(release('v1.2.3').stderr, /Requested full CI/);
  }
});

test('with a scheduled full run, a release takes no partial PR pass and stops while main is red', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'acme-release-scheduled-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  mkdirSync(join(cwd, '.github/workflows'), { recursive: true });
  const schedule = "  schedule:\n    - cron: '23 0/4 * * *'\n";
  const workflow = (triggers: string) =>
    writeFileSync(join(cwd, '.github/workflows/ci.yml'), `on:\n  push:\n${triggers}\njobs:\n`);
  workflow(schedule);
  git('add', '.');
  git('commit', '-qm', 'base');
  const parent = git('rev-parse', 'HEAD');
  writeFileSync(join(cwd, 'README.md'), 'A change to the documentation\n');
  git('add', '.');
  git('commit', '-qm', 'squash');
  const tagged = git('rev-parse', 'HEAD');
  const tree = git('rev-parse', 'HEAD^{tree}');
  const [head, merge] = ['b'.repeat(40), 'c'.repeat(40)];
  const passed = (name: string) => ({ ...jobs[0], name });
  const file = (name: string, content: unknown) =>
    writeFileSync(join(cwd, name), JSON.stringify(content));
  file('pr.json', [
    {
      number: 7,
      base: { ref: 'main' },
      head: { sha: head },
      merged_at: 'today',
      merge_commit_sha: tagged,
    },
  ]);
  file('approval.json', {
    workflow_runs: [{ ...run, id: 2, event: 'pull_request', head_sha: head }],
  });
  file('own.json', [{ workflow_runs: [{ ...run, head_sha: tagged }] }]);
  writeFileSync(
    join(cwd, 'gh'),
    `#!/bin/sh
echo "$*" >> requests
if [ -n "$FAILS_ONCE" ] && [ "$(grep -c -- "$FAILS_ONCE" requests)" = 1 ]; then
  echo 'gh: Server Error (HTTP 502)' >&2
  exit 1
fi
case "$*" in
  *"runs?head_sha="*) cat own.json ;;
  *"runs?event=schedule&"*) cat scheduled.json ;;
  *"runs?event=workflow_dispatch&"*) echo '[{"total_count":0,"workflow_runs":[]}]' ;;
  *runs/1/jobs*) echo '[{"jobs":[${JSON.stringify(passed('check'))}]}]' ;;
  *commits/*/pulls) cat pr.json ;;
  *"runs?event=pull_request"*) cat approval.json ;;
  *runs/2/jobs*) cat jobs.json ;;
  *runs/9/jobs*) echo '[{"jobs":${JSON.stringify(repeating)}}]' ;;
  *compare/${'d'.repeat(40)}...${tagged}*) echo '{"status":"behind"}' ;;
  *compare/${parent}...${tagged}*) echo '{"status":"ahead"}' ;;
  *dispatches*) echo 'Requested full CI' >&2; exit 1 ;;
  *) echo "Unexpected request $*" >&2; exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  const pull = (scope: string) => {
    const gate = {
      ...passed('validation'),
      steps: [passed(`Validated PR 7 on ${parent} with tree ${tree} using ${scope} at ${merge}`)],
    };
    const check = { ...passed('check'), steps: [passed(`Full CI for PR 7 at ${merge}`)] };
    file('jobs.json', { jobs: [gate, check, ...(scope === 'full' ? jobs.slice(1) : [])] });
  };
  const scheduled = (...runs: object[]) =>
    file('scheduled.json', [{ total_count: runs.length, workflow_runs: runs }]);
  // No test waits for the pauses.
  const quick = `data:text/javascript,${encodeURIComponent(
    "import timers from 'node:timers/promises'; import { syncBuiltinESMExports } from 'node:module'; timers.setTimeout = async () => {}; syncBuiltinESMExports();",
  )}`;
  const release = (env = {}, ...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      ['--import', quick, new URL('./wait-for-ci.ts', import.meta.url).pathname, ...args],
      {
        cwd,
        encoding: 'utf8',
        env: {
          PATH: `${cwd}:${process.env.PATH}`,
          GITHUB_SERVER_URL: 'https://github.com',
          GITHUB_REPOSITORY: 'example/acme',
          GITHUB_REF_NAME: 'v1.2.3',
          GITHUB_SHA: tagged,
          ...env,
        },
      },
    );
    return { status, output: stdout + stderr };
  };
  const failure = { ...run, id: 9, event: 'schedule', run_attempt: 1, ...red };

  scheduled();
  pull('docs');
  assert.match(release().output, /Requested full CI/);
  pull('full');
  const accepted = release();
  assert.equal(accepted.status, 0, accepted.output);

  // The fix for a failed commit needs a full run of its own, even after a full PR pass.
  scheduled({ ...failure, head_sha: parent });
  assert.match(release().output, /needs its own full run[\s\S]*Requested full CI/);
  scheduled({ ...failure, head_sha: 'd'.repeat(40) });
  const blocked = release();
  assert.equal(blocked.status, 1);
  assert.match(blocked.output, /nothing older can be released/);
  // So does one that still repeats its failures, by the attempt that GitHub's answer gives.
  scheduled({ ...failure, ...going, head_sha: 'd'.repeat(40) });
  assert.match(release().output, /nothing older can be released/);
  // Every read outlasts a moment without GitHub, with the same outcome. The start is no read.
  const failsOnce = (request: string, ...args: string[]) => {
    writeFileSync(join(cwd, 'requests'), '');
    const { output } = release({ FAILS_ONCE: request }, ...args);
    const requests = readFileSync(join(cwd, 'requests'), 'utf8').split('\n');
    return { output, sent: requests.filter((line) => line.includes(request)).length };
  };
  for (const request of ['runs?event=schedule', 'runs/9/jobs', 'compare/']) {
    const { output, sent } = failsOnce(request);
    assert.match(output, /Trying again in 10 s[\s\S]*nothing older can be released/, request);
    assert.equal(sent, 2, request);
  }
  scheduled();
  pull('docs');
  assert.match(failsOnce('runs?head_sha=').output, /Trying again[\s\S]*Requested full CI/);
  const started = failsOnce('/dispatches');
  assert.match(started.output, /HTTP 502/);
  assert.equal(started.sent, 1);
  for (const request of ['runs?head_sha=', 'runs/1/jobs']) {
    const { output, sent } = failsOnce(request, 'check');
    assert.match(output, /Trying again[\s\S]*needs checks and E2E/, request);
    assert.equal(sent, 2, request);
  }
  // GitHub said there are more runs than it listed.
  file('scheduled.json', [{ total_count: 3, workflow_runs: [] }]);
  assert.match(release().output, /GitHub left out some schedule runs/);

  // Without the schedule nothing of this applies, and nothing asks about it.
  workflow('');
  pull('docs');
  scheduled({ ...failure, head_sha: 'd'.repeat(40) });
  writeFileSync(join(cwd, 'requests'), '');
  const before = release();
  assert.equal(before.status, 0, before.output);
  assert.doesNotMatch(readFileSync(join(cwd, 'requests'), 'utf8'), /event=schedule|compare/);
});
