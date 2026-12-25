import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { docsOnly } from '../files/scripts/change-scope.ts';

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
    docs: 'Checks passed; E2E is not required for a documentation-only change',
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

test('agent rules count as documentation, and other agent settings do not', () => {
  assert.equal(docsOnly(['.claude/rules/motion.md', 'AGENTS.md']), true);
  for (const path of ['.claude/settings.json', '.claude/rules', 'apps/web/.claude/rules/a.md']) {
    assert.equal(docsOnly([path]), false, path);
  }
});
