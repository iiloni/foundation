// Opens or refreshes one sync PR in every app that is behind foundation's main branch.
//
//   node tools/rollout.ts [--app <slug>]... [--dry-run]
//
// In apps with `mergeSyncs` in apps.json these PRs carry a standing approval (see README.md), and
// elsewhere the owner approves each. This refuses to open one that holds anything but a sync: only
// files in the app's lock may change, and the lock must check out against foundation. It works in a
// throwaway worktree and never touches the app's checkout.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { type Lock, render } from '../files/scripts/foundation.ts';
import {
  type AppEntry,
  apps,
  checkoutOf,
  fileOnMain,
  foundation,
  mergesSyncs,
  run,
} from './apps.ts';
import { publishSync } from './sync-pr.ts';

const TOOL = 'scripts/foundation.ts';
const BRANCH = 'foundation/sync';
const TITLE = 'chore(foundation): sync shared files';
const { values } = parseArgs({
  options: {
    app: { type: 'string', multiple: true },
    'dry-run': { type: 'boolean' },
  },
});

/** Paths in a sync that no sync would touch. */
export function unexpectedPaths(changed: string[], lock: Lock) {
  const allowed = new Set(Object.keys(lock.files).map((path) => render(path, lock.app)));
  allowed.add('foundation.json');
  return changed.filter((path) => !allowed.has(path));
}

/** The tool as of foundation's main, which is what a sync gives the apps that take it. */
function toolOnMain() {
  run(foundation, 'git', 'fetch', '--quiet', 'origin', 'main');
  const text = fileOnMain(foundation, `files/${TOOL}`);
  if (!text) throw new Error(`foundation's main branch has no files/${TOOL}`);
  return text;
}

/**
 * Runs the app's own copy of the tool, or the one from `shared` in an app that does not take it.
 * The tool works on the folder it lies in, so that copy is there only while it runs.
 */
export function runTool(tree: string, lock: Lock, shared: () => string, ...args: string[]) {
  const tool = join(tree, TOOL);
  const start = () => run(tree, process.execPath, TOOL, ...args);
  if (TOOL in lock.files) return start();
  mkdirSync(dirname(tool), { recursive: true });
  // Fails if the app has a file of its own there.
  writeFileSync(tool, shared(), { flag: 'wx' });
  try {
    return start();
  } finally {
    rmSync(tool);
  }
}

async function rollOut(app: AppEntry) {
  const checkout = checkoutOf(app);
  run(checkout, 'git', 'fetch', '--quiet', 'origin', 'main');
  const before = fileOnMain(checkout, 'foundation.json');
  if (!before) return 'has not adopted foundation';

  const parent = mkdtempSync(join(tmpdir(), `foundation-${app.slug}-`));
  const tree = join(parent, app.slug);
  run(checkout, 'git', 'worktree', 'add', '--quiet', '--detach', tree, 'origin/main');
  try {
    const log = runTool(tree, JSON.parse(before), toolOnMain, 'sync');
    const lock: Lock = JSON.parse(run(tree, 'cat', 'foundation.json'));
    // A new commit alone, with every file this app takes unchanged, is not worth a CI run.
    if (JSON.stringify(lock.files) === JSON.stringify(JSON.parse(before).files))
      return 'up to date';
    runTool(tree, lock, toolOnMain, 'check', '--remote');
    run(tree, 'git', 'add', '--all');
    const changed = run(tree, 'git', 'diff', '--cached', '--name-only').split('\n');
    const unexpected = unexpectedPaths(changed, lock);
    if (unexpected.length) throw new Error(`the sync touched ${unexpected.join(', ')}`);
    if (values['dry-run']) return `would sync ${changed.length} files\n${log}`;

    const title = `${TITLE} to ${lock.commit.slice(0, 7)}`;
    // `main` requires every change to be attributed.
    const trailer = 'Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>';
    run(tree, 'git', 'commit', '--quiet', '-m', title, '-m', trailer);
    const [remote] = run(tree, 'git', 'ls-remote', 'origin', `refs/heads/${BRANCH}`).split('\t');
    const lease = `--force-with-lease=refs/heads/${BRANCH}:${remote}`;
    const push = () =>
      run(tree, 'git', 'push', '--quiet', lease, 'origin', `HEAD:refs/heads/${BRANCH}`);

    const merges = mergesSyncs(app);
    const body = [
      '## Change',
      '',
      `Takes the shared files from [foundation at \`${lock.commit.slice(0, 7)}\`](https://github.com/${lock.source}/commit/${lock.commit}). Opened by its \`tools/rollout.ts\`${merges ? ' under the standing approval for syncs' : ''}.`,
      '',
      '```text',
      log,
      '```',
      '',
      '## Validation',
      '',
      `\`foundation.ts check --remote\` passed: only shared files changed, and each matches foundation's main branch. ${merges ? `${app.repo}'s own CI decides the merge.` : 'It merges only once the owner approves it.'}`,
      '',
      '🤖 Generated with [Claude Code](https://claude.com/claude-code)',
    ].join('\n');
    const head = run(tree, 'git', 'rev-parse', 'HEAD');
    const gh = (...args: string[]) => run(tree, 'gh', ...args);
    const pr = { repo: app.repo, branch: BRANCH, head, title, body, merges };
    return await publishSync(gh, push, pr);
  } finally {
    run(checkout, 'git', 'worktree', 'remove', '--force', tree);
    rmSync(parent, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const app of apps) {
    if (values.app && !values.app.includes(app.slug)) continue;
    try {
      console.log(`${app.slug}: ${await rollOut(app)}`);
    } catch (error) {
      process.exitCode = 1;
      console.error(`${app.slug}: failed. ${error instanceof Error ? error.message : error}`);
    }
  }
}
