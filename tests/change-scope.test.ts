import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { changeScope, hasSchedule } from '../files/scripts/change-scope.ts';

const cron = "    - cron: '23 0/4 * * *'";

test('only a real schedule among the triggers switches an app over', () => {
  const on = ['on:', '  push:', '    branches: [main]', '  schedule:', cron, '', 'jobs:'];
  assert.equal(hasSchedule(on.join('\n')), true);
  assert.equal(hasSchedule(['on:', '  schedule:', '    # Late is fine.', cron].join('\n')), true);
  for (const off of [
    '',
    'on:\n  push:\njobs:\n',
    'on:\n  push:\n  # schedule:\n  #   - cron: x\njobs:\n',
    'on:\n  schedule:\njobs:\n',
    `on:\n  push:\njobs:\n  schedule:\n${cron}\n`,
    `jobs:\n  schedule:\n${cron}\n`,
  ]) {
    assert.equal(hasSchedule(off), false, off);
  }
});

test('the switch changes what a merge runs, and nothing for changes to the app', () => {
  const diffs = [
    'M\0README.md\0',
    'M\0e2e/a.spec.ts\0',
    'M\0apps/web/src/a.tsx\0',
    'M\0pnpm-lock.yaml\0',
    'D\0apps/web/src/a.tsx\0',
    'M\0docs/a\nb\0',
    '',
  ];
  for (const diff of diffs) {
    const docs = diff === diffs[0];
    const push = (scheduled?: boolean) => changeScope(diff, 'push', false, scheduled).scope;
    assert.equal(push(), docs ? 'docs' : 'full');
    assert.equal(push(true), docs ? 'docs' : 'merged');
    for (const event of ['pull_request', 'schedule', 'workflow_dispatch', 'merge_group', '']) {
      const plan = changeScope(diff, event, false, true);
      assert.deepEqual(plan, changeScope(diff, event, false));
      assert.notEqual(plan.scope, 'merged');
      if (event !== 'pull_request') assert.equal(plan.scope, 'full');
    }
    assert.equal(changeScope(diff, 'push', true, true).scope, 'full');
  }
});

test('the plan comes from the workflow in the checkout', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'acme-scope-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('commit', '-qm', 'base', '--allow-empty');
  const parent = git('rev-parse', 'HEAD');
  mkdirSync(join(cwd, 'e2e'));
  writeFileSync(join(cwd, 'e2e/a.spec.ts'), '');
  git('add', '.');
  git('commit', '-qm', 'squash');
  const plan = (event: string) => {
    writeFileSync(join(cwd, 'output'), '');
    const script = new URL('../files/scripts/change-scope.ts', import.meta.url).pathname;
    const env = { PATH: process.env.PATH, GITHUB_EVENT_NAME: event, BEFORE: parent };
    execFileSync(process.execPath, [script], { cwd, env: { ...env, GITHUB_OUTPUT: 'output' } });
    const lines = readFileSync(join(cwd, 'output'), 'utf8').trim().split('\n');
    const { scope, expected } = Object.fromEntries(lines.map((line) => line.split('=')));
    return [scope, expected];
  };
  assert.deepEqual(plan('push'), ['full', 'specs']);
  mkdirSync(join(cwd, '.github/workflows'), { recursive: true });
  writeFileSync(join(cwd, '.github/workflows/ci.yml'), `on:\n  schedule:\n${cron}\n`);
  // A reused PR still has to have run what its change needed.
  assert.deepEqual(plan('push'), ['merged', 'specs']);
  assert.deepEqual(plan('schedule'), ['full', 'full']);
  assert.deepEqual(plan('pull_request'), ['specs', 'specs']);
});
