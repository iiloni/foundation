import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { App } from '../files/scripts/foundation.ts';

export type AppEntry = App & {
  repo: string;
  /** Whether the owner gave this app's sync PRs a standing approval. See `mergesSyncs`. */
  mergeSyncs?: boolean;
  /** Whether tools/watch-full-runs.ts looks at this app, and may act there. */
  fullRuns?: boolean;
};

export const foundation = resolve(import.meta.dirname, '..');

export const apps: AppEntry[] = JSON.parse(
  readFileSync(join(foundation, 'apps.json'), 'utf8'),
).apps;

/** Only a plain `true` counts, so a field that is missing or mistyped leaves the merge to the owner. */
export const mergesSyncs = (app: AppEntry) => app.mergeSyncs === true;

// The primary checkouts sit side by side, wherever this file runs from: a foundation worktree
// lives elsewhere, so the parent is taken from the primary checkout.
const primary = execFileSync('git', ['-C', foundation, 'worktree', 'list', '--porcelain'], {
  encoding: 'utf8',
})
  .split('\n')[0]
  .slice('worktree '.length);

export const checkoutOf = (app: AppEntry) => join(primary, '..', app.slug);

export function run(cwd: string, command: string, ...args: string[]) {
  return execFileSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
}

/** A file as of `origin/main`, or null when it is not there. */
export function fileOnMain(cwd: string, path: string) {
  const result = spawnSync('git', ['show', `origin/main:${path}`], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return result.status === 0 ? result.stdout : null;
}
