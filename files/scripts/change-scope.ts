import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

const documentation = [
  /^docs\//,
  /^[^/]+\.md$/,
  /^\.github\/pull_request_template\.md$/,
  /^LICENSE$/,
  /^\.gitignore$/,
  /^cubic\.yaml$/,
];

export function docsOnly(paths: string[]) {
  return paths.length > 0 && paths.every((path) => documentation.some((rule) => rule.test(path)));
}

/**
 * Whether this app runs its full suite on `main` on a schedule instead of after each merge.
 * The schedule in ci.yml is the only switch. CI and releases both read it here, from the commit
 * they run on, so a merge never gets fewer tests than a release assumes, and an app without a
 * schedule keeps the full run after each merge.
 */
export function scheduledFullRuns() {
  const path = '.github/workflows/ci.yml';
  return existsSync(path) && hasSchedule(readFileSync(path, 'utf8'));
}

export function hasSchedule(workflow: string) {
  const lines = workflow.split('\n').filter((line) => line.trim() && !line.trim().startsWith('#'));
  const start = lines.indexOf('on:') + 1;
  const length = lines.slice(start).findIndex((line) => !line.startsWith(' '));
  const triggers = lines.slice(start, length < 0 ? undefined : start + length);
  const schedule = triggers.indexOf('  schedule:');
  return start > 0 && schedule >= 0 && /^ +- cron: \S/.test(triggers[schedule + 1] ?? '');
}

// `docs` stands for every change that only `check` tests, not just documentation.
type Scope = 'docs' | 'native' | 'specs' | 'web' | 'server' | 'merged' | 'full';
type Plan = { scope: Scope; specs: string[] };
const full: Plan = { scope: 'full', specs: [] };

const spec = /^e2e\/[a-zA-Z0-9_-]+\.spec\.ts$/;
const e2eHelper = /^e2e\/[a-zA-Z0-9_-]+\.(ts|mjs)$/;
const scriptTest = /^scripts\/[\w.-]+\.test\.ts$/;
// Not those that need Postgres, which `check` skips, nor those among the routes, where the router
// makes a page of any file whose name doesn't start with a dash. Tailwind also reads these files:
// a class that the app builds from parts and only a test spells out would go with that test.
const unitTest =
  /^(apps\/web\/src\/(?!routes\/)|apps\/server\/src\/|packages\/[\w-]+\/src\/)(?!.*\.integration\.)[\w./-]+\.test\.tsx?$/;
// Only scripts that `check` tests and that a full run would not test any further. Those that the
// stack or the browser tests use, such as retry-docker-hub.sh and turn-queue.sh, don't belong here.
const gateScript =
  /^scripts\/((change-scope|changelog|chosen-e2e|foundation|pr-ci-reuse|release|repeat-failures|start-e2e|tag-release|wait-for-ci)\.ts|(ci-check|ci-validation|release)\.sh)$/;
// Where a gate script is started from.
const caller = /^(package\.json|\.github\/workflows\/[\w-]+\.yml)$/;
const agentSettings = /^\.claude\//;
const lock = /^foundation\.json$/;
/** One machine runs the chosen specs, in both layouts and within its time limit. */
const maxSpecs = 8;

const matches = (path: string, ...rules: RegExp[]) => rules.some((rule) => rule.test(path));

/**
 * The tracked files with a line that matches this extended regular expression. With `within`, only
 * those whose path it accepts have to be searched.
 */
type Find = (pattern: string, within?: RegExp) => string[];

/**
 * Every file that names this one, directly or through files that `follow` accepts. It goes by
 * text, so a comment counts too. That can only add files, and more files mean more tests.
 */
function usersOf(path: string, follow: RegExp[], find: Find) {
  const files = new Set([path]);
  // A set also visits what is added on the way.
  for (const file of files) {
    if (file !== path && !matches(file, ...follow)) continue;
    const [name, stem] = [basename(file), basename(file).replace(/\.\w+$/, '')].map((text) =>
      text.replaceAll('.', '\\.'),
    );
    // As in './clock', './clock.js', "e2e/clock.ts" or `source "$root/scripts/clock.sh"`.
    const pattern = `/${stem}["'\`]|(^|[^[:alnum:]_.-])(${name}|${stem}\\.[cm]?[jt]sx?)`;
    for (const user of find(pattern)) files.add(user);
  }
  files.delete(path);
  return [...files].filter((file) => !docsOnly([file]) && !lock.test(file));
}

function onlyChecked(path: string, find: Find) {
  if (matches(path, agentSettings, lock)) return true;
  const tests = [unitTest, scriptTest];
  if (matches(path, ...tests))
    return usersOf(path, tests, find).every((user) => matches(user, ...tests));
  return (
    gateScript.test(path) &&
    usersOf(path, [gateScript, scriptTest], find).every((user) =>
      matches(user, gateScript, scriptTest, caller),
    )
  );
}

/**
 * The plan for a PR that changes nothing the app is made of, or null if it might. `main` has to
 * run everything on a schedule for this: that run is what finds a mistake in these rules.
 */
function smallerPlan(changes: { status: string; path: string }[], find: Find): Plan | null {
  const known = [spec, e2eHelper, unitTest, scriptTest, gateScript, agentSettings, lock];
  const paths = changes.filter(({ path }) => !docsOnly([path])).map(({ path }) => path);
  if (changes.some(({ status, path }) => status === 'D' && paths.includes(path))) return null;
  if (!paths.every((path) => matches(path, ...known))) return null;

  const browser = paths.filter((path) => matches(path, spec, e2eHelper));
  const others = paths.filter((path) => !browser.includes(path));
  // Beside chosen specs, `check` runs the scripts' tests but not the packages' own.
  if (browser.length && others.some((path) => unitTest.test(path))) return null;
  if (!others.every((path) => onlyChecked(path, find))) return null;
  if (!browser.length) return { scope: 'docs', specs: [] };

  const specs = new Set(browser.filter((path) => spec.test(path)));
  const helpers = browser.filter((path) => !specs.has(path));
  for (const helper of helpers) {
    const users = usersOf(helper, [e2eHelper], find).filter((user) => !scriptTest.test(user));
    if (!users.some((user) => spec.test(user))) return null;
    if (!users.every((user) => matches(user, spec, e2eHelper))) return null;
    for (const user of users) if (spec.test(user)) specs.add(user);
  }
  // A PR of nothing but specs has always run them all this way.
  if ((helpers.length || others.length) && specs.size > maxSpecs) return null;
  return { scope: 'specs', specs: [...specs].sort() };
}

// What the `android build` job of ci.yml doesn't read, or reads only to bundle the web app. `check`
// bundles it too, but for the dev channel alone: a fault in only another channel's bundle waits for
// the full run on `main`. Anything else builds, also what nobody thought of.
const besideAndroid = [
  /^apps\/web\/src\/.+\.(tsx?|css|svg)$/,
  /^apps\/server\/(src|drizzle)\//,
  /^packages\/[\w-]+\/src\/.+\.ts$/,
  /^e2e\//,
  /^scripts\/[\w.-]+\.(sh|mjs)$/,
  /^(Dockerfile|docker-compose[\w.]*\.yml|playwright\.config\.ts|\.env\.example)$/,
  scriptTest,
  gateScript,
  agentSettings,
  lock,
];
// What decides how that job builds. A file that one of these names itself is part of the build. A
// script that the job in ci.yml starts would have to be added here.
const androidSetup =
  /^(apps\/web\/(package\.json|[\w.-]+\.config\.ts|android\/.+\.gradle)|scripts\/(build-channel|dev-server)\.ts)$/;

/**
 * Whether a PR has to build the Android app. Only `main`'s scheduled full run makes it safe not to,
 * so without one every PR does, as do the `run e2e` label and every event but a PR.
 */
export function needsAndroid(
  diff: string,
  event: string,
  forceFull: boolean,
  scheduled: boolean,
  find: Find = filesWith,
) {
  if (event !== 'pull_request' || forceFull || !scheduled) return true;
  const changes = parseDiff(diff);
  if (!changes) return true;
  if (changes.some(({ status }) => status === 'D')) return true;
  const paths = changes.map(({ path }) => path).filter((path) => !docsOnly([path]));
  if (!paths.every((path) => matches(path, ...besideAndroid))) return true;
  if (!paths.length) return false;
  try {
    // As in '../../scripts/dev-server.ts' or './dev-server'.
    const named = paths.map((path) => {
      const [stem, folder] = [basename(path).replace(/\.\w+$/, ''), basename(dirname(path))].map(
        (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
      );
      return `(^|[^[:alnum:]_-])(${folder}|[.])/${stem}([^[:alnum:]_-]|$)`;
    });
    // Many names in every file would take longer than the job has.
    return find(named.join('|'), androidSetup).some((user) => androidSetup.test(user));
  } catch (error) {
    console.log(`Could not tell what the Android build uses, so it runs. ${error}`);
    return true;
  }
}

/** The changes in Git's `--name-status -z` output, or null if any of it is not as expected. */
function parseDiff(diff: string) {
  const fields = diff.split('\0');
  if (fields.pop() !== '' || !fields.length || fields.length % 2) return null;
  const changes: { status: string; path: string }[] = [];
  for (let i = 0; i < fields.length; i += 2) {
    const [status, path] = [fields[i], fields[i + 1]];
    if (!path || /[\r\n]/.test(path) || !['A', 'M', 'D'].includes(status)) return null;
    changes.push({ status, path });
  }
  return changes;
}

// Only plain, existing spec names go to Playwright. A deletion, rename, type change,
// helper or unknown input takes the full suite, but for what `smallerPlan` knows on a PR of an app
// with a scheduled full run. Git supplies both sides of a rename.
export function changeScope(
  diff: string,
  event: string,
  forceFull: boolean,
  scheduled = false,
  find: Find = filesWith,
): Plan {
  if (forceFull || !['pull_request', 'push'].includes(event)) return full;
  if (scheduled && event === 'push') {
    // `merged` runs all of `check` and leaves the rest to the scheduled run. It can't pass for
    // a full run, because releases look for the jobs of one.
    const plan = changeScope(diff, event, false);
    return plan.scope === 'full' ? { scope: 'merged', specs: [] } : plan;
  }
  const changes = parseDiff(diff);
  if (!changes) return full;
  const paths: string[] = [];
  const specs: string[] = [];
  if (scheduled) {
    try {
      const plan = smallerPlan(changes, find);
      if (plan) return plan;
    } catch (error) {
      console.log(`Could not tell what uses the changed files, so nothing is left out. ${error}`);
    }
  }
  for (const { status, path } of changes) {
    if (docsOnly([path])) continue;
    if (status === 'D') return full;
    if (spec.test(path)) specs.push(path);
    else paths.push(path);
  }
  if (!paths.length && !specs.length) return { scope: 'docs', specs };
  // When the merged tree wasn't verified, main is our integration test. Only
  // full runs there may supply all four job names used by the release gate.
  if (event !== 'pull_request') return full;
  if (!paths.length) return { scope: 'specs', specs };
  if (paths.every((path) => /^apps\/web\/src\/.+\.(tsx?|css|svg)$/.test(path)))
    return { scope: 'web', specs };
  if (paths.every((path) => /^apps\/server\/src\/.+\.ts$/.test(path)))
    return { scope: 'server', specs };
  if (
    !specs.length &&
    paths.every((path) => /^apps\/web\/android\/app\/src\/.+\.(java|kt|xml|png)$/.test(path))
  ) {
    return { scope: 'native', specs };
  }
  return full;
}

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' });
const diffFrom = (parent: string) =>
  git('diff', '--name-status', '--no-renames', '-z', parent, 'HEAD', '--');

function filesWith(pattern: string, within?: RegExp) {
  const list = (output: string) => output.split('\0').filter(Boolean);
  const paths = within && list(git('ls-files', '-z')).filter((path) => within.test(path));
  // Without a path, Git would search them all.
  if (paths && !paths.length) return [];
  try {
    const search = ['grep', '-lzIE', '-e', pattern, '--', ...(paths ?? [])];
    return list(git('--literal-pathspecs', ...search));
  } catch (error) {
    // Git's answer when no file matches.
    if ((error as { status?: number }).status === 1) return [];
    throw error;
  }
}

// A tag has no push "before" value. Only a single-parent checkout of that
// exact commit can supply the base and diff of a squash.
export function taggedSquash(commit: string) {
  const [head, parent, other] = git('rev-list', '--parents', '-1', 'HEAD').trim().split(' ');
  if (head !== commit || !parent || other) return null;
  const diff = diffFrom(parent);
  if (!diff) return null;
  const tree = git('rev-parse', 'HEAD^{tree}').trim();
  const { scope } = changeScope(diff, 'pull_request', false);
  return { parent, tree, expected: scope as Exclude<Scope, 'merged'> };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_EVENT_NAME: event = '', GITHUB_OUTPUT, BEFORE, FORCE_FULL } = process.env;
  const tree = git('rev-parse', 'HEAD^{tree}').trim();
  let diff = '';
  let parent = '';
  let singlePush = false;
  try {
    // A label event's base SHA can lag behind the merge ref. Record the same
    // first parent we actually diff, so the gate can verify it independently.
    parent = git('rev-parse', '--verify', '--quiet', 'HEAD^1').trim();
    singlePush =
      event === 'push' &&
      BEFORE === parent &&
      git('rev-list', '--parents', '-1', 'HEAD').trim().split(' ').length === 2;
    if (event === 'pull_request' || singlePush) {
      diff = diffFrom(parent);
    }
  } catch {
    console.log('Could not determine the change. Running everything this event can run.');
  }
  const scheduled = scheduledFullRuns();
  const { scope, specs } = changeScope(diff, event, FORCE_FULL === 'true', scheduled);
  // A single squash can reuse the same plan its diff required on the PR.
  // Without a scheduled full run, the fallback for a fresh run on main remains full.
  const expected = singlePush ? changeScope(diff, 'pull_request', false, scheduled).scope : scope;
  // Main reuses a PR without an Android build only if the same diff needs none here either.
  const android = needsAndroid(diff, event, FORCE_FULL === 'true', scheduled);
  const expectedAndroid = singlePush
    ? needsAndroid(diff, 'pull_request', false, scheduled)
    : android;
  console.log('CI scope:', scope, ...specs);
  if (!android) console.log('No Android build: nothing that it uses has changed.');
  appendFileSync(
    GITHUB_OUTPUT!,
    [
      `scope=${scope}`,
      `expected=${expected}`,
      // Only written when it is no, so that CI builds wherever the answer is missing.
      ...(android ? [] : ['android=false']),
      ...(expectedAndroid ? [] : ['expected_android=false']),
      `specs=${specs.join(' ')}`,
      `parent=${parent}`,
      `tree=${tree}`,
      `single_push=${singlePush && !!diff}`,
      '',
    ].join('\n'),
  );
}
