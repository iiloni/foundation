import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const documentation = [
  /^docs\//,
  /^\.claude\/rules\//,
  /^[^/]+\.md$/,
  /^\.github\/pull_request_template\.md$/,
  /^LICENSE$/,
  /^\.gitignore$/,
  /^cubic\.yaml$/,
];

export function docsOnly(paths: string[]) {
  return paths.length > 0 && paths.every((path) => documentation.some((rule) => rule.test(path)));
}

type Scope = 'docs' | 'native' | 'specs' | 'web' | 'server' | 'full';
type Plan = { scope: Scope; specs: string[] };
const full: Plan = { scope: 'full', specs: [] };

// Only plain, existing spec names go to Playwright. A deletion, rename, type change,
// helper or unknown input takes the full suite. Git supplies both sides of a rename.
export function changeScope(diff: string, event: string, forceFull: boolean): Plan {
  if (forceFull || !['pull_request', 'push'].includes(event)) return full;
  const fields = diff.split('\0');
  if (fields.pop() !== '' || !fields.length || fields.length % 2) return full;
  const paths: string[] = [];
  const specs: string[] = [];
  for (let i = 0; i < fields.length; i += 2) {
    const [status, path] = [fields[i], fields[i + 1]];
    if (!path || /[\r\n]/.test(path) || !['A', 'M', 'D'].includes(status)) return full;
    if (docsOnly([path])) continue;
    if (status === 'D') return full;
    if (/^e2e\/[a-zA-Z0-9_-]+\.spec\.ts$/.test(path)) specs.push(path);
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

// A tag has no push "before" value. Only a single-parent checkout of that
// exact commit can supply the base and diff of a squash.
export function taggedSquash(commit: string) {
  const [head, parent, other] = git('rev-list', '--parents', '-1', 'HEAD').trim().split(' ');
  if (head !== commit || !parent || other) return null;
  const diff = diffFrom(parent);
  if (!diff) return null;
  const tree = git('rev-parse', 'HEAD^{tree}').trim();
  return { parent, tree, expected: changeScope(diff, 'pull_request', false).scope };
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
    console.log('Could not determine the change. Running full CI.');
  }
  const { scope, specs } = changeScope(diff, event, FORCE_FULL === 'true');
  // A single squash can reuse the same plan its diff required on the PR.
  // The fallback for a fresh run on main remains full.
  const expected = singlePush ? changeScope(diff, 'pull_request', false).scope : scope;
  console.log('CI scope:', scope, ...specs);
  appendFileSync(
    GITHUB_OUTPUT!,
    [
      `scope=${scope}`,
      `expected=${expected}`,
      `specs=${specs.join(' ')}`,
      `parent=${parent}`,
      `tree=${tree}`,
      `single_push=${singlePush && !!diff}`,
      '',
    ].join('\n'),
  );
}
