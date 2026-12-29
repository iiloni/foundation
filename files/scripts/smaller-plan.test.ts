import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { changeScope, needsAndroid } from './change-scope.ts';
import { requiredJobs, reusableMainRun } from './pr-ci-reuse.ts';
import { passedCi } from './wait-for-ci.ts';

/** Finds in these files as `git grep` would, which the test in a real checkout does for real. */
function finder(files: Record<string, string>) {
  return (pattern: string) => {
    const rule = new RegExp(pattern.replaceAll('[:alnum:]', 'A-Za-z0-9'), 'm');
    return Object.keys(files).filter((path) => rule.test(files[path]));
  };
}

/** What CI would run for a PR in an app with these files, or for another event. */
function planner(files: Record<string, string>, scheduled = true) {
  const find = finder(files);
  return (paths: string[], { event = 'pull_request', label = false, status = 'M' } = {}) => {
    const diff = paths.map((path) => `${status}\0${path}\0`).join('');
    const { scope, specs } = changeScope(diff, event, label, scheduled, find);
    return [scope, ...specs].join(' ');
  };
}

const app = {
  'apps/web/src/lib/a.ts': 'export const a = 1;',
  'apps/web/src/lib/a.test.ts': "import { a } from './a';",
  'apps/server/src/b.test.ts': '',
  'apps/server/src/b.integration.test.ts': '',
  'packages/shared/src/c.test.ts': '',
  'scripts/release.ts': '',
  'scripts/release.sh': 'node scripts/release.ts',
  'scripts/release.test.ts': "import './release.ts';",
  'scripts/dev.sh': 'source scripts/turn-queue.sh',
  'scripts/turn-queue.sh': '',
  'scripts/turn-queue.test.ts': "'scripts/turn-queue.sh'",
  '.github/workflows/release.yml': 'run: bash scripts/release.sh',
  'package.json': '{"check": "node scripts/foundation.ts check"}',
  'scripts/foundation.ts': '',
  'foundation.json': '{"apps/web/src/lib/a.test.ts": "", "scripts/release.ts": ""}',
  'docs/testing.md': 'See a.test.ts and e2e/drag.ts.',
  'e2e/one.spec.ts': "import { drag } from './drag';",
  'e2e/two.spec.ts': "import { board } from './board.ts';",
  'e2e/three.spec.ts': '',
  'e2e/board.ts': 'import { drag } from "./drag"; import "./two.spec.ts";',
  'e2e/drag.ts': '',
  'e2e/unused.ts': '',
};

test('with a schedule, a PR that only `check` can test runs nothing else', () => {
  const plan = planner(app);
  for (const path of [
    '.claude/settings.json',
    'foundation.json',
    'apps/web/src/lib/a.test.ts',
    'apps/web/src/lib/new.test.tsx',
    'apps/server/src/b.test.ts',
    'packages/shared/src/c.test.ts',
    'scripts/turn-queue.test.ts',
    'scripts/release.ts',
    'scripts/release.sh',
    'scripts/foundation.ts',
  ]) {
    assert.equal(plan([path]), 'docs', path);
    // One other path that may need more is enough for the plan that it always had.
    assert.match(plan([path, 'apps/web/src/lib/a.ts']), /^(web|full)$/, path);
    assert.equal(plan([path, 'pnpm-lock.yaml']), 'full', path);
  }
  const sync = ['foundation.json', 'scripts/release.ts', 'scripts/release.test.ts', 'AGENTS.md'];
  assert.equal(plan(sync), 'docs');
  assert.equal(plan(sync, { label: true }), 'full');
  assert.equal(plan(sync, { event: 'push' }), 'merged');
  for (const event of ['workflow_dispatch', 'schedule', 'merge_group']) {
    assert.equal(plan(sync, { event }), 'full');
  }
});

test('with a schedule, whatever the stack, the app or CI is made of keeps its plan', () => {
  const plan = planner(app);
  for (const path of [
    '.github/workflows/ci.yml',
    '.github/workflows/release.yml',
    'package.json',
    'playwright.config.ts',
    'Dockerfile',
    'docker-compose.dev.yml',
    'scripts/dev.sh',
    'scripts/turn-queue.sh',
    'scripts/retry-docker-hub.sh',
    'scripts/backup.sh',
    'scripts/new.ts',
    'packages/shared/src/c.ts',
    'packages/shared/src/c.integration.test.ts',
    'apps/web/src/fixture.test.json',
    'e2e/fixtures/a.json',
    'e2e/fixtures/a.ts',
  ]) {
    assert.equal(plan([path]), 'full', path);
    assert.equal(plan([path, 'foundation.json']), 'full', path);
  }
  assert.equal(plan(['apps/web/src/lib/a b.test.ts']), 'web');
  assert.equal(plan(['apps/web/src/routes/page.test.tsx']), 'web');
  assert.equal(plan(['apps/server/src/b.integration.test.ts']), 'server');
  for (const path of ['foundation.json', 'scripts/release.test.ts', '.claude/rules']) {
    assert.equal(plan([path], { status: 'D' }), 'full', path);
    assert.equal(plan([path], { status: 'T' }), 'full', path);
  }
});

test('a unit test or gate script that something else uses keeps the plan it had', () => {
  for (const [path, users] of Object.entries({
    'apps/web/src/lib/a.test.ts': {
      'apps/web/src/lib/other.ts': "import './a.test';",
      'apps/web/vite.config.ts': "setupFiles: ['./src/lib/a.test.ts']",
      'e2e/one.spec.ts': "import '../apps/web/src/lib/a.test.js';",
      'apps/server/src/b.integration.test.ts': "import '../../web/src/lib/a.test.ts';",
      '.github/workflows/ci.yml': `on:\n  schedule:\n    - cron: '23 0/4 * * *'\nrun: a.test.ts\n`,
    },
    'scripts/release.ts': {
      'scripts/dev.sh': 'node "$root/scripts/release.ts"',
      'docker-compose.dev.yml': 'command: node scripts/release.ts',
      'apps/web/vite.config.ts': "import '../../scripts/release';",
    },
  })) {
    for (const [user, text] of Object.entries(users)) {
      const plan = planner({ ...app, [user]: text });
      assert.notEqual(plan([path]), 'docs', `${path} in ${user}`);
      // Also through a test of its own kind.
      const between = path.replace(/[a-z]+(\.test)?\.ts$/, 'between.test.ts');
      const name = basename(path);
      const files = {
        [between]: `import './${name}';`,
        [user]: text.replace(name, basename(between)),
      };
      if (text.includes(name) && path.endsWith('.test.ts'))
        assert.notEqual(planner({ ...app, ...files })([path]), 'docs', `through ${user}`);
    }
  }
});

test('with a schedule, a browser test helper runs the specs that use it', () => {
  const plan = planner(app);
  const both = 'specs e2e/one.spec.ts e2e/two.spec.ts';
  assert.equal(plan(['e2e/drag.ts']), both);
  assert.equal(plan(['e2e/board.ts', 'foundation.json']), 'specs e2e/two.spec.ts');
  assert.equal(
    plan(['e2e/board.ts', 'e2e/three.spec.ts']),
    'specs e2e/three.spec.ts e2e/two.spec.ts',
  );
  assert.equal(plan(['e2e/drag.ts', 'scripts/release.ts', 'AGENTS.md']), both);
  // Beside specs, `check` leaves out the unit tests of the packages.
  assert.equal(plan(['e2e/drag.ts', 'apps/web/src/lib/a.test.ts']), 'full');
  assert.equal(
    plan(['e2e/three.spec.ts', 'apps/server/src/b.test.ts']),
    'server e2e/three.spec.ts',
  );
  assert.equal(plan(['e2e/drag.ts', 'apps/web/src/lib/a.ts']), 'full');
  assert.equal(plan(['e2e/unused.ts']), 'full');
  assert.equal(plan(['e2e/drag.ts'], { status: 'D' }), 'full');
  for (const [user, text] of Object.entries({
    'docker-compose.dev.yml': 'command: node e2e/drag.ts',
    'playwright.config.ts': "globalSetup: './e2e/drag'",
    'apps/web/src/lib/a.test.ts': "import '../../../../e2e/drag';",
    'e2e/flows/four.spec.ts': "import '../drag';",
    'e2e/odd.name.ts': "import './drag';",
  })) {
    assert.equal(planner({ ...app, [user]: text })(['e2e/drag.ts']), 'full', user);
  }
  // `check` runs the scripts' tests in every plan.
  const inScript = { ...app, 'scripts/drag.test.ts': "import '../e2e/drag.ts';" };
  assert.equal(planner(inScript)(['e2e/drag.ts']), both);
});

test('a helper that many specs use runs everything', () => {
  const specs = (count: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => [`e2e/s${i}.spec.ts`, "import './wide';"]),
    );
  const wide = { 'e2e/wide.ts': '' };
  assert.match(
    planner({ ...wide, ...specs(8) })(['e2e/wide.ts']),
    /^specs( e2e\/s\d\.spec\.ts){8}$/,
  );
  assert.equal(planner({ ...wide, ...specs(9) })(['e2e/wide.ts']), 'full');
});

test('without a schedule, or without an answer from Git, no plan gets smaller', () => {
  const plan = planner(app, false);
  assert.equal(plan(['foundation.json']), 'full');
  assert.equal(plan(['apps/web/src/lib/a.test.ts']), 'web');
  assert.equal(plan(['e2e/drag.ts']), 'full');
  const broken = () => {
    throw new Error('git grep failed');
  };
  const scope = (path: string) =>
    changeScope(`M\0${path}\0`, 'pull_request', false, true, broken).scope;
  assert.equal(scope('apps/web/src/lib/a.test.ts'), 'web');
  assert.equal(scope('e2e/drag.ts'), 'full');
});

const androidApp = {
  'apps/web/vite.config.ts': `
    import { releases } from '../../packages/shared/src/releases.ts';
    import { developmentServerUrl } from '../../scripts/dev-server.ts';
    import { icons } from './src/lib/icons';
    proxy: { '/api': 'http://localhost:3000' }`,
  'apps/web/capacitor.config.ts': "import { buildChannel } from '../../scripts/build-channel.ts';",
  'apps/web/package.json': '{"android:sync": "bash ../../scripts/sync.sh && cap sync android"}',
  'scripts/dev-server.ts': "import './hosts.mjs';",
  // Names a file without being part of how Android is built.
  'apps/web/src/main.tsx': "import './lib/page.ts';",
};

/** Whether a PR that changes these paths builds Android. */
function androidPlanner(files: Record<string, string> = androidApp, scheduled = true) {
  return (paths: string[], { event = 'pull_request', label = false, status = 'M' } = {}) =>
    needsAndroid(
      paths.map((path) => `${status}\0${path}\0`).join(''),
      event,
      label,
      scheduled,
      finder(files),
    );
}

const besideAndroid = [
  'README.md',
  'docs/ci.md',
  '.claude/settings.json',
  'foundation.json',
  'apps/web/src/lib/page.ts',
  'apps/web/src/lib/api.ts',
  'apps/web/src/routes/_app.$id.(x.tsx',
  'apps/web/src/styles.css',
  'apps/web/src/icons/new.svg',
  'apps/server/src/app.ts',
  'apps/server/drizzle/0001_first.sql',
  'packages/shared/src/schema.ts',
  'e2e/one.spec.ts',
  'e2e/fixtures/a.json',
  'scripts/dev.sh',
  'scripts/production-smoke.mjs',
  'scripts/anything.test.ts',
  'scripts/release.ts',
  'Dockerfile',
  'docker-compose.dev.yml',
  'playwright.config.ts',
  '.env.example',
];

test('with a schedule, a PR builds Android only for what that build uses', () => {
  const builds = androidPlanner();
  assert.equal(builds(besideAndroid), false);
  for (const path of besideAndroid) assert.equal(builds([path]), false, path);
  for (const path of [
    'apps/web/android/app/build.gradle',
    'apps/web/android/app/src/main/java/org/iloni/acme/MainActivity.java',
    'apps/web/android/app/src/main/res/values/strings.xml',
    'apps/web/capacitor.config.ts',
    'apps/web/vite.config.ts',
    'apps/web/package.json',
    'apps/web/index.html',
    'apps/web/public/pwa-192x192.png',
    'apps/web/tsconfig.json',
    'apps/web/src/data.json',
    'apps/server/package.json',
    'packages/shared/package.json',
    'packages/shared/tsconfig.json',
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    '.pnpmfile.mjs',
    '.nvmrc',
    'tsconfig.base.json',
    'patches/@scope__package@1.0.0.patch',
    'scripts/build-channel.ts',
    'scripts/dev-server.ts',
    'scripts/new.ts',
    'scripts/nested/dev.sh',
    '.github/workflows/ci.yml',
    'new-folder/file.ts',
  ]) {
    assert.equal(builds([path]), true, path);
    assert.equal(builds([...besideAndroid, path]), true, path);
  }
});

test('a file that the Android build setup names is part of that build', () => {
  const builds = androidPlanner();
  for (const path of [
    'packages/shared/src/releases.ts',
    'apps/web/src/lib/icons.ts',
    'scripts/sync.sh',
    'scripts/hosts.mjs',
  ])
    assert.equal(builds([path]), true, path);
  const gradle = { 'apps/web/android/app/build.gradle': 'apply from: "../../../scripts/x.sh"' };
  assert.equal(androidPlanner(gradle)(['scripts/x.sh']), true);
  assert.equal(androidPlanner(gradle)(['scripts/y.sh']), false);
});

test('a deletion, a rename, an unreadable diff and a failed search build Android', () => {
  const builds = androidPlanner();
  for (const status of ['D', 'T', 'U', 'R100']) {
    assert.equal(builds(['apps/web/src/lib/page.ts'], { status }), true, status);
    assert.equal(builds(['README.md'], { status }), true, status);
  }
  for (const diff of ['', 'M', 'M\0apps/web/src/a.ts', 'M\0\0', 'M\0e2e/a\nb.ts\0'])
    assert.equal(needsAndroid(diff, 'pull_request', false, true, finder({})), true, diff);
  const broken = () => {
    throw new Error('git grep failed');
  };
  assert.equal(needsAndroid('M\0e2e/a.ts\0', 'pull_request', false, true, broken), true);
});

test('only the Android build setup is searched, however many files a PR changes', () => {
  const searched: (RegExp | undefined)[] = [];
  const find = (_: string, within?: RegExp) => {
    searched.push(within);
    return [];
  };
  const diff = Array.from({ length: 500 }, (_, index) => `M\0apps/web/src/${index}.ts\0`).join('');
  assert.equal(needsAndroid(diff, 'pull_request', false, true, find), false);
  assert.equal(searched.length, 1);
  for (const path of Object.keys(androidApp))
    assert.equal(searched[0]?.test(path), path !== 'apps/web/src/main.tsx', path);
});

test('without a schedule, with `run e2e` and for anything but a PR, Android always builds', () => {
  assert.equal(androidPlanner(androidApp, false)(besideAndroid), true);
  const builds = androidPlanner();
  assert.equal(builds(besideAndroid, { label: true }), true);
  for (const event of ['push', 'schedule', 'workflow_dispatch', 'workflow_call', 'merge_group', ''])
    assert.equal(builds(besideAndroid, { event }), true, event);
});

test('in a real checkout, the PR and its merge agree on the smaller plan', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'acme-plan-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const write = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), text);
    }
    git('add', '.');
    git('commit', '-qm', 'change');
  };
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  const ci = { '.github/workflows/ci.yml': `on:\n  schedule:\n    - cron: '23 0/4 * * *'\n` };
  write({ ...app, ...androidApp, ...ci });
  const base = git('rev-parse', 'HEAD');
  const script = new URL('./change-scope.ts', import.meta.url).pathname;
  const outputs = (event: string, FORCE_FULL = 'false') => {
    const GITHUB_OUTPUT = join(cwd, '.git/output');
    writeFileSync(GITHUB_OUTPUT, '');
    const env = { PATH: process.env.PATH, GITHUB_EVENT_NAME: event, BEFORE: base, FORCE_FULL };
    const trace = { GIT_TRACE: join(cwd, '.git/trace') };
    writeFileSync(trace.GIT_TRACE, '');
    execFileSync(process.execPath, [script], { cwd, env: { ...env, ...trace, GITHUB_OUTPUT } });
    const lines = readFileSync(GITHUB_OUTPUT, 'utf8').trim().split('\n');
    return Object.fromEntries(lines.map((line) => line.split('=')));
  };
  const plan = (event: string) => {
    const { scope, expected, specs } = outputs(event);
    return [scope, expected, specs];
  };
  const both = 'e2e/one.spec.ts e2e/two.spec.ts';
  for (const [changed, scope, specs] of [
    [{ 'e2e/drag.ts': '1', 'scripts/release.ts': '1' }, 'specs', both],
    [{ 'apps/web/src/lib/a.test.ts': '1', 'foundation.json': '{}' }, 'docs', ''],
    // Nothing names this one, which is an error to `git grep`.
    [{ 'apps/web/src/lib/new.test.ts': '1' }, 'docs', ''],
  ] as const) {
    git('reset', '-q', '--hard', base);
    write(changed);
    assert.deepEqual(plan('pull_request'), [scope, scope, specs]);
    // The merge reuses a PR that ran this, and otherwise runs `check`.
    assert.deepEqual(plan('push'), ['merged', scope, '']);
    assert.deepEqual(plan('schedule'), ['full', 'full', '']);
  }
  const android = (event: string, label?: string) => {
    const { android, expected_android } = outputs(event, label);
    return [android, expected_android];
  };
  for (const [changed, build] of [
    [{ 'apps/web/src/lib/api.ts': '1', 'scripts/turn-queue.sh': '1' }, 'false'],
    [{ 'apps/web/src/routes/_app.$id.tsx': '1' }, 'false'],
    // No answer at all, which CI reads as yes.
    [{ 'packages/shared/src/releases.ts': '1' }, undefined],
    [{ 'apps/web/src/lib/api.ts': '1', 'pnpm-lock.yaml': '1' }, undefined],
  ] as const) {
    git('reset', '-q', '--hard', base);
    write(changed);
    assert.deepEqual(android('pull_request'), [build, build]);
    // The last search is the one for Android, and leaves out the app's own files.
    const searches = readFileSync(join(cwd, '.git/trace'), 'utf8').match(/git .*grep .*/g);
    if (!('pnpm-lock.yaml' in changed)) {
      assert.match(searches?.at(-1) ?? '', / -- .*apps\/web\/vite\.config\.ts/);
      assert.doesNotMatch(searches?.at(-1) ?? '', / -- .*main\.tsx/);
    }
    assert.deepEqual(android('pull_request', 'true'), [undefined, undefined]);
    // Only what the merge expects of the PR goes by the change. What it runs itself does not.
    assert.deepEqual(android('push'), [undefined, build]);
    assert.deepEqual(android('schedule'), [undefined, undefined]);
  }
});

test('a run that only checked or ran chosen specs never counts as a full one', async () => {
  const sha = 'a'.repeat(40);
  const runs = {
    workflow_runs: [
      {
        id: 1,
        head_sha: sha,
        head_branch: 'main',
        path: '.github/workflows/ci.yml',
        event: 'workflow_dispatch',
        status: 'completed',
        conclusion: 'success',
        run_attempt: 1,
        html_url: 'https://example.com/1',
      },
    ],
  };
  const pull = {
    number: 7,
    merged_at: 'now',
    merge_commit_sha: sha,
    base: { ref: 'main' },
    head: { sha },
  };
  for (const [scope, ran] of [
    ['docs', ['check']],
    ['specs', ['check', 'changed E2E specs (1)']],
  ] as const) {
    const job = (name: string, conclusion: string, steps: object[] = []) => ({
      name,
      status: 'completed',
      conclusion,
      run_attempt: 1,
      steps,
    });
    const marker = `Validated PR 7 on ${sha} with tree ${sha} using ${scope} at ${sha}`;
    const jobs = {
      jobs: [
        ...ran.map((name) => job(name, 'success')),
        ...requiredJobs.filter((name) => name !== 'check').map((name) => job(name, 'skipped')),
        job('validation', 'success', [job(marker, 'success')]),
      ],
    };
    assert.equal(await passedCi(sha, runs, async () => jobs), null);
    const read = async (endpoint: string) => {
      if (endpoint.startsWith('commits/')) return [pull];
      if (endpoint.includes('/jobs?')) return jobs;
      return { workflow_runs: [{ ...runs.workflow_runs[0], event: 'pull_request' }] };
    };
    // What a release asks for, then what the merge itself needs.
    assert.equal(await reusableMainRun(sha, sha, sha, 'full', read), null);
    assert.equal(await reusableMainRun(sha, sha, sha, scope, read), 1);
  }
});

test('beside other files, more specs than one machine can run take the full plan', () => {
  const plan = planner(app);
  const specs = Array.from({ length: 9 }, (_, i) => `e2e/s${i}.spec.ts`);
  assert.match(plan([...specs.slice(1), 'scripts/release.ts']), /^specs /);
  assert.equal(plan([...specs, 'scripts/release.ts']), 'full');
  // A comment that names a spec doesn't make its helpers any wider.
  const named = { ...app, 'apps/web/src/lib/a.test.ts': '// Like e2e/one.spec.ts.' };
  assert.equal(planner(named)(['e2e/drag.ts']), 'specs e2e/one.spec.ts e2e/two.spec.ts');
});
