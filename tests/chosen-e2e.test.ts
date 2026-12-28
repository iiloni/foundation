import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import type { Share } from '../files/scripts/chosen-e2e.ts';

// `files/scripts/chosen-e2e.ts` with the real Playwright, but without a browser or a stack: no test
// here opens a page.

const root = join(import.meta.dirname, '..');

const files: Record<string, string> = {
  'package.json': '{ "type": "module" }',
  'playwright.config.ts': `
    import { defineConfig } from '@playwright/test';
    const page = { grepInvert: /@api/ };
    export default defineConfig({
      testDir: './e2e',
      projects: [
        { name: 'desktop', ...page },
        { name: 'android', ...page, use: { isMobile: true } },
        { name: 'api', grep: /@api/ },
      ],
    });`,
  // As in the apps, where it also needs the stack.
  'scripts/dev.sh': '#!/usr/bin/env bash\nshift\nexec pnpm exec playwright test "$@" $EXTRA\n',
  'e2e/sizes.ts': `
    import { test } from '@playwright/test';
    export const testEverySize = (what: string) =>
      test.describe(what + ' in reach', () => {
        for (const part of ['small', 'large'])
          test(part, () => {
            test.skip(!!test.info().project.use.isMobile, 'Once is enough');
          });
      });`,
  'e2e/a.spec.ts': `
    import { test } from '@playwright/test';
    import { testEverySize } from './sizes';
    testEverySize('a');
    test('other', () => {});`,
  'e2e/b.spec.ts': `
    import { test } from '@playwright/test';
    import { testEverySize } from './sizes';
    testEverySize('b');
    test('the server has it in reach @api', () => {});
    test.skip('not yet in reach', () => {});`,
  'e2e/fails.spec.ts': `
    import { test } from '@playwright/test';
    test('fails', () => { throw new Error('as it should'); });`,
  'e2e/slow.spec.ts': `
    import { test } from '@playwright/test';
    for (const each of [1, 2, 3])
      test('slow ' + each, () => new Promise((resolve) => setTimeout(resolve, 60_000)));`,
};

function project(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'foundation-chosen-e2e-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  chmodSync(join(dir, 'scripts/dev.sh'), 0o755);
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'));

  const step = (name: 'plan' | 'run', env: Record<string, string>) => {
    const output = join(dir, 'output');
    writeFileSync(output, '');
    const { GITHUB_STEP_SUMMARY: _, NODE_TEST_CONTEXT: __, ...rest } = process.env;
    const inputs = { SPECS: '', NAME: '', LAYOUT: 'both', REPEAT: '1', MACHINES: '1' };
    const script = join(root, 'files/scripts/chosen-e2e.ts');
    const { status, stdout, stderr } = spawnSync(process.execPath, [script, name], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...rest, ...inputs, WORKERS: '2', GITHUB_OUTPUT: output, ...env },
    });
    return { status, said: stdout + stderr, output: readFileSync(output, 'utf8') };
  };
  const plan = (env: Record<string, string>): Share[] => {
    const { status, said, output } = step('plan', env);
    assert.equal(status, 0, said);
    return JSON.parse(output.replace('shares=', ''));
  };
  return { dir, plan, step };
}

test('a name that matches tests written in a helper runs all of them', (t) => {
  const { plan, step } = project(t);
  const env = { NAME: 'reach', REPEAT: '2' };
  const shares = plan(env);
  // Two of the helper in each spec and one skipped, all in both layouts, and one without a layout.
  assert.deepEqual(shares, [{ number: 1, repeat: 2, specs: ['a.spec.ts', 'b.spec.ts'], runs: 22 }]);
  const { status, said, output } = step('run', { ...env, SHARE: JSON.stringify(shares[0]) });
  assert.equal(status, 0, said);
  assert.match(said, /Machine 1: 10 runs, 0 failed, 12 skipped, 0 never ran/);
  assert.equal(output, 'ran=true\n');
});

test('no machine is left with only a helper', (t) => {
  const shares = project(t).plan({ SPECS: 'e2e/a.spec.ts', MACHINES: '2' });
  assert.deepEqual(
    shares.map(({ specs }) => specs),
    [['a.spec.ts']],
  );
});

test('a machine that leaves out planned tests fails', (t) => {
  const { plan, step } = project(t);
  const env = { NAME: 'reach' };
  const [share] = plan(env);
  const without = { ...share, specs: ['a.spec.ts'] };
  const { status, said } = step('run', { ...env, SHARE: JSON.stringify(without) });
  assert.equal(status, 1);
  assert.match(said, /7 of the 11 planned runs never ran/);
});

test('without traces nothing records one, whatever the configuration says', (t) => {
  const { dir, plan, step } = project(t);
  const config = join(dir, 'playwright.config.ts');
  const text = readFileSync(config, 'utf8');
  writeFileSync(config, text.replace("testDir: './e2e',", "$& use: { trace: 'on' },"));
  const env = { SPECS: 'e2e/fails.spec.ts', LAYOUT: 'desktop' };
  const SHARE = JSON.stringify(plan(env)[0]);
  const traces = (TRACE: string) => {
    const { status, said } = step('run', { ...env, SHARE, TRACE });
    assert.equal(status, 1, said);
    assert.match(said, /as it should/);
    return globSync('test-results/**/trace*.zip', { cwd: dir }).length;
  };
  assert.equal(traces('on'), 1);
  assert.equal(traces('off'), 0);
  // A value that means nothing ends it before the stack is asked for anything.
  for (const name of ['plan', 'run'] as const) {
    const { status, said } = step(name, { ...env, SHARE, TRACE: 'no' });
    assert.equal(status, 1);
    assert.match(said, /trace must be on or off/);
    assert.doesNotMatch(said, /as it should/);
  }
});

test('a run that takes too long fails and still has its report', (t) => {
  const { plan, step } = project(t);
  const env = { SPECS: 'e2e/slow.spec.ts', LAYOUT: 'desktop' };
  const [share] = plan(env);
  // The last limit given is the one that counts.
  const extra = { EXTRA: '--global-timeout=3000', SHARE: JSON.stringify(share) };
  const { status, said } = step('run', { ...env, ...extra });
  assert.equal(status, 1);
  assert.match(said, /Machine 1: 0 runs, 0 failed, 0 skipped, 3 never ran/);
});
