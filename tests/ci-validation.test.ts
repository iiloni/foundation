import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const script = new URL('../files/scripts/ci-validation.sh', import.meta.url).pathname;

const approved = {
  EVENT_NAME: 'pull_request',
  EVENT_ACTION: 'synchronize',
  E2E_REQUESTED: 'true',
  SCOPE: 'full',
  FORCE_FULL: 'false',
  MERGE_APPROVED: 'true',
  PR_APPROVED_NOW: 'true',
  REUSE_RESULT: 'success',
  RUN_CHECKS: 'true',
  CHECK_RESULT: 'success',
  NATIVE_RESULT: 'success',
  DESKTOP_RESULT: 'success',
  ANDROID_RESULT: 'success',
  SELECTED_RESULT: 'success',
};

function gate(env: Record<string, string>) {
  const result = spawnSync('bash', [script], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ...env },
  });
  assert.ifError(result.error);
  return { status: result.status, output: result.stdout.trim() };
}

// The gate reaches an app on a sync PR nobody reads. An app whose ci.yml does not set
// BEFORE_APPROVAL must see the results and wording it had before that existed.
test('without the opt-in, a PR that waits for approval still fails, with the same words', () => {
  const label =
    'Apply the "merge on pass" label once functionality and design are approved for merging after tests pass.';
  const notRequested =
    'E2E has not been requested. Apply "run e2e" for testing, or "merge on pass" once approved.';
  const waiting = { ...approved, MERGE_APPROVED: 'false', PR_APPROVED_NOW: '' };
  const passed = {
    full: 'Checks and both E2E projects passed',
    web: 'Checks and both E2E projects passed',
    server: 'Checks and both E2E projects passed',
    specs: 'Checks and changed E2E specs passed',
    native: 'Native Android checks passed',
    docs: 'Checks passed. Nothing else tests this kind of change; likewise, E2E is not required for a documentation-only change',
  };
  const optOuts: Record<string, string>[] = [
    {},
    { BEFORE_APPROVAL: '' },
    { BEFORE_APPROVAL: 'false' },
  ];
  for (const [SCOPE, summary] of Object.entries(passed)) {
    const needsE2e = !['native', 'docs'].includes(SCOPE);
    for (const optOut of optOuts) {
      const tested = { ...waiting, ...optOut, SCOPE, E2E_REQUESTED: String(needsE2e) };
      assert.deepEqual(gate(tested), {
        status: 1,
        output: `${summary}, but merge approval is still required. ${label}`,
      });
      if (needsE2e) {
        const untested = { ...tested, E2E_REQUESTED: 'false' };
        assert.deepEqual(gate(untested), { status: 1, output: notRequested });
      }
      assert.deepEqual(gate({ ...tested, MERGE_APPROVED: 'true', PR_APPROVED_NOW: 'true' }), {
        status: 0,
        output: `${summary} for the tested commit.`,
      });
    }
  }
});

test('the opt-in passes what ran before approval and can never stand in for approval', () => {
  const waiting = {
    ...approved,
    BEFORE_APPROVAL: 'true',
    MERGE_APPROVED: 'false',
    PR_APPROVED_NOW: '',
    E2E_REQUESTED: 'false',
    DESKTOP_RESULT: 'skipped',
    ANDROID_RESULT: 'skipped',
    SELECTED_RESULT: 'skipped',
  };
  for (const SCOPE of ['full', 'web', 'server', 'specs', 'native', 'docs']) {
    const result = gate({ ...waiting, SCOPE });
    assert.equal(result.status, 0, SCOPE);
    assert.match(result.output, /Merging still needs the "merge on pass" label\.$/);
    for (const key of ['CHECK_RESULT', 'REUSE_RESULT']) {
      assert.equal(gate({ ...waiting, SCOPE, [key]: 'failure' }).status, 1, `${SCOPE} ${key}`);
    }
  }
  assert.equal(gate({ ...waiting, NATIVE_RESULT: 'failure' }).status, 1);
  // Requested E2E counts whether or not the PR is approved.
  assert.equal(gate({ ...waiting, E2E_REQUESTED: 'true' }).status, 1);
  assert.equal(gate({ ...approved, BEFORE_APPROVAL: 'true' }).status, 1);
  assert.equal(gate({ ...waiting, EVENT_NAME: 'push' }).status, 1);
});

const merged = {
  EVENT_NAME: 'push',
  SCOPE: 'merged',
  E2E_REQUESTED: 'false',
  REUSE_RESULT: 'success',
  RUN_CHECKS: 'true',
  CHECK_RESULT: 'success',
  NATIVE_RESULT: 'skipped',
  DESKTOP_RESULT: 'skipped',
  ANDROID_RESULT: 'skipped',
};

test('a merge that is only checked passes on its checks, and says it is no full pass', () => {
  assert.deepEqual(gate(merged), {
    status: 0,
    output:
      'Checks passed (not a full pass: the rest waits for the scheduled run on main) for the tested commit.',
  });
  for (const value of ['failure', 'cancelled', 'skipped', '']) {
    assert.equal(gate({ ...merged, CHECK_RESULT: value }).status, 1);
    assert.equal(gate({ ...merged, REUSE_RESULT: value }).status, 1);
  }
  assert.equal(gate({ ...merged, RUN_CHECKS: '' }).status, 1);
  assert.equal(gate({ ...merged, E2E_REQUESTED: 'true' }).status, 1);
  for (const EVENT_NAME of ['pull_request', 'schedule', 'workflow_dispatch', 'merge_group']) {
    const approval = { MERGE_APPROVED: 'true', PR_APPROVED_NOW: 'true' };
    assert.equal(gate({ ...merged, ...approval, EVENT_NAME }).status, 1, EVENT_NAME);
  }
});

test('a scheduled run needs every job, or an earlier full pass of its commit', () => {
  const scheduled = {
    ...approved,
    EVENT_NAME: 'schedule',
    EVENT_ACTION: '',
    MERGE_APPROVED: 'false',
  };
  assert.equal(gate(scheduled).status, 0);
  for (const job of ['CHECK_RESULT', 'NATIVE_RESULT', 'DESKTOP_RESULT', 'ANDROID_RESULT']) {
    for (const value of ['failure', 'cancelled', 'skipped', '']) {
      assert.equal(gate({ ...scheduled, [job]: value }).status, 1, `${job}=${value}`);
    }
  }
  for (const SCOPE of ['web', 'server', 'specs', 'native', 'docs', '']) {
    assert.equal(gate({ ...scheduled, SCOPE }).status, 1, SCOPE);
  }
  const reused = { ...scheduled, RUN_CHECKS: 'false', CHECK_RESULT: 'skipped' };
  assert.equal(gate(reused).status, 0);
  assert.equal(gate({ ...reused, REUSE_RESULT: 'failure' }).status, 1);
  assert.equal(gate({ ...reused, PR_CI_SOURCE: '12' }).status, 1);
});

test('an Android build may be missing only when the plan of a PR leaves it out', () => {
  const skipped = { ...approved, NATIVE_RESULT: 'skipped' };
  const planned = { ...skipped, BUILD_ANDROID: 'false' };
  for (const SCOPE of ['full', 'web']) {
    const { status, output } = gate({ ...planned, SCOPE });
    assert.equal(status, 0, SCOPE);
    assert.match(output, /^No Android build: this PR changes nothing that it uses\.$/m);
    // Without the answer, as in an app whose ci.yml doesn't pass it on, and with any other one.
    for (const BUILD_ANDROID of [undefined, '', 'true', 'no', 'False']) {
      const env = BUILD_ANDROID === undefined ? skipped : { ...skipped, BUILD_ANDROID };
      assert.equal(gate({ ...env, SCOPE }).status, 1, `${SCOPE} ${BUILD_ANDROID}`);
    }
    for (const NATIVE_RESULT of ['failure', 'cancelled', '']) {
      assert.equal(gate({ ...planned, SCOPE, NATIVE_RESULT }).status, 1, NATIVE_RESULT);
    }
    for (const key of ['CHECK_RESULT', 'DESKTOP_RESULT', 'ANDROID_RESULT', 'REUSE_RESULT']) {
      assert.equal(gate({ ...planned, SCOPE, [key]: 'skipped' }).status, 1, key);
    }
    // It ran although it didn't have to.
    assert.equal(gate({ ...planned, SCOPE, NATIVE_RESULT: 'success' }).status, 0);
  }
  assert.equal(gate({ ...planned, FORCE_FULL: 'true' }).status, 1);
  assert.equal(gate({ ...planned, SCOPE: 'native', E2E_REQUESTED: 'false' }).status, 1);
  for (const EVENT_NAME of ['push', 'schedule', 'workflow_dispatch', 'workflow_call']) {
    assert.equal(gate({ ...planned, EVENT_NAME }).status, 1, EVENT_NAME);
  }
  const waiting = { MERGE_APPROVED: 'false', PR_APPROVED_NOW: '', E2E_REQUESTED: 'false' };
  assert.equal(gate({ ...planned, ...waiting, BEFORE_APPROVAL: 'true' }).status, 0);
  assert.equal(gate({ ...planned, MERGE_APPROVED: 'false' }).status, 1);
});
