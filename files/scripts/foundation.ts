// Keeps this app's copies of shared files in step with https://github.com/iiloni/foundation.
//
//   node scripts/foundation.ts check [--remote]     fail if a shared file was edited here
//   node scripts/foundation.ts sync [--to <ref>]    take the files as of a commit on main
//   node scripts/foundation.ts propose <checkout>   carry edits made here into a foundation checkout
//
// foundation.json names the commit the copies came from and a hash of each. Shared files are
// written for an app called Acme; `render` puts this app's names in. This file is the one
// exception, copied as it is. It has no dependencies: it must run before any are installed.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export type App = {
  slug: string;
  name: string;
  env: string;
  /** Not always org.iloni.<slug>: `catch` and `throw` are Java keywords. */
  javaPackage: string;
  /** What the app's users keep in it, as in "Local notes are kept". */
  records: string;
};

export type Lock = {
  source: string;
  commit: string;
  app: App;
  /** Path in foundation's `files/` to the SHA-256 of the copy here. */
  files: Record<string, string>;
  /** Copies this app keeps its own version of, and why. They are neither checked nor synced. */
  forks: Record<string, string>;
};

const LOCK = 'foundation.json';
const SELF = 'scripts/foundation.ts';
const HELP = `Edit shared files here as usual, then see "Shared files" in AGENTS.md.`;

/** The text or path of a shared file with this app's names in place of Acme's. */
export function render(text: string, app: App) {
  return text.replace(/org([./])iloni[./]acme|acme records|ACME|Acme|acme/g, (match, separator) => {
    if (separator) return app.javaPackage.replaceAll('.', separator);
    if (match === 'acme records') return app.records;
    if (match === 'ACME') return app.env;
    return match === 'Acme' ? app.name : app.slug;
  });
}

const renderFile = (path: string, text: string, app: App) =>
  path === SELF ? text : render(text, app);
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

export function readLock(root: string): Lock {
  return JSON.parse(readFileSync(join(root, LOCK), 'utf8'));
}

function writeLock(root: string, lock: Lock) {
  const sorted = (entries: Record<string, string>) =>
    Object.fromEntries(Object.entries(entries).sort(([a], [b]) => (a < b ? -1 : 1)));
  const next = { ...lock, files: sorted(lock.files), forks: sorted(lock.forks) };
  writeFileSync(join(root, LOCK), `${JSON.stringify(next, null, 2)}\n`);
}

/** Shared paths whose copy here is missing or is not the one that was synced. */
export function editedFiles(root: string, lock: Lock) {
  return Object.keys(lock.files).filter((path) => {
    if (path in lock.forks) return false;
    const copy = join(root, render(path, lock.app));
    return !existsSync(copy) || hash(readFileSync(copy, 'utf8')) !== lock.files[path];
  });
}

/** Applies the change from `base` to `theirs` on top of `ours`, marking any conflicts. */
function merge(ours: string, base: string, theirs: string, app: App) {
  const dir = mkdtempSync(join(tmpdir(), 'foundation-merge-'));
  try {
    const paths = Object.entries({ ours, base, theirs }).map(([name, text]) => {
      writeFileSync(join(dir, name), text);
      return join(dir, name);
    });
    const labels = ['-L', 'foundation', '-L', 'synced', '-L', app.slug];
    const result = spawnSync('git', ['merge-file', '-p', ...labels, ...paths], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.status === null || result.status > 127) throw new Error(result.stderr);
    return { text: result.stdout, conflicts: result.status };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export type Source = {
  commit: (ref: string) => string;
  onMain: (commit: string) => boolean;
  read: (commit: string, path: string) => { text: string; executable: boolean } | null;
  log: (from: string, to: string, paths: string[]) => string;
};

/** Reads foundation from a git directory. Only committed files count. */
export function gitSource(dir: string): Source {
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return {
    commit: (ref) => git('rev-parse', '--verify', `${ref}^{commit}`).trim(),
    onMain: (commit) =>
      spawnSync('git', ['-C', dir, 'merge-base', '--is-ancestor', commit, 'main']).status === 0,
    read: (commit, path) => {
      const [mode] = git('ls-tree', commit, '--', `files/${path}`).split(' ');
      if (!mode) return null;
      return { text: git('show', `${commit}:files/${path}`), executable: mode === '100755' };
    },
    log: (from, to, paths) => {
      // An app that tried out a branch has a commit that main never got.
      if (spawnSync('git', ['-C', dir, 'cat-file', '-e', `${from}^{commit}`]).status) return '';
      const files = paths.map((path) => `files/${path}`);
      return git('log', '--format=%h %s', `${from}..${to}`, '--', ...files);
    },
  };
}

/** Problems with the lock file itself, which editing a hash by hand would cause. */
export function lockProblems(lock: Lock, source: Source) {
  if (!source.onMain(lock.commit)) {
    return [`${lock.commit} is not on foundation's main branch. Merge it there, then sync.`];
  }
  return Object.entries(lock.files).flatMap(([path, expected]) => {
    if (path in lock.forks) return [];
    const file = source.read(lock.commit, path);
    if (file && hash(renderFile(path, file.text, lock.app)) === expected) return [];
    return [
      `${path}: ${LOCK} does not match foundation at ${lock.commit.slice(0, 7)}. Sync again.`,
    ];
  });
}

export type SyncOptions = { to?: string; add?: string[]; remove?: string[]; force?: boolean };

/** Writes every shared file as of `to` and records it. Returns the paths that changed here. */
export function sync(root: string, source: Source, options: SyncOptions = {}) {
  const lock = readLock(root);
  const { app } = lock;
  const commit = source.commit(options.to ?? 'main');
  const edited = new Set(editedFiles(root, lock));
  const paths = new Set([...Object.keys(lock.files), ...(options.add ?? [])]);
  for (const path of options.remove ?? []) paths.delete(path);

  // Everything is read and checked before anything is written.
  const files = [...paths]
    .filter((path) => !(path in lock.forks))
    .map((path) => {
      const file = source.read(commit, path);
      if (!file) {
        throw new Error(
          `foundation has no files/${path} at ${commit.slice(0, 7)}. If it was removed there, run sync --remove ${path}; the copy here stays and becomes this app's own.`,
        );
      }
      const text = renderFile(path, file.text, app);
      const target = join(root, render(path, app));
      const current = existsSync(target) ? readFileSync(target, 'utf8') : null;
      return { path, text, target, current, executable: file.executable };
    });
  const lost = files.filter(({ path, text, current }) => {
    if (!edited.has(path) || current === null || current === text) return false;
    // Once foundation has taken an edit in, merging it again changes nothing.
    const synced = source.read(lock.commit, path);
    return !synced || merge(text, renderFile(path, synced.text, app), current, app).text !== text;
  });
  if (lost.length && !options.force) {
    throw new Error(
      `Syncing would discard edits made here:\n${lost.map(({ path }) => `  ${render(path, app)}`).join('\n')}\nPropose them to foundation first, or pass --force to drop them.`,
    );
  }

  const next: Lock = { ...lock, commit, files: {} };
  for (const path of Object.keys(lock.forks)) {
    if (lock.files[path]) next.files[path] = lock.files[path];
  }
  for (const { path, text, target, executable } of files) {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
    chmodSync(target, executable ? 0o755 : 0o644);
    next.files[path] = hash(text);
  }
  writeLock(root, next);
  return files.filter(({ text, current }) => text !== current).map(({ path }) => render(path, app));
}

/**
 * Merges edits made to the copies here into a foundation checkout's working tree. The names
 * cannot simply be swapped back (`throw` and `catch` are also JavaScript), so each edit is
 * merged as a change against the copy as it was synced.
 */
export function propose(root: string, source: Source, checkout: string) {
  const lock = readLock(root);
  const { app } = lock;
  return editedFiles(root, lock).map((path) => {
    const copy = join(root, render(path, app));
    const target = join(checkout, 'files', path);
    const synced = source.read(lock.commit, path);
    if (!existsSync(copy)) throw new Error(`${render(path, app)} was deleted here.`);
    if (!synced || !existsSync(target)) throw new Error(`foundation no longer has ${path}.`);
    const before = readFileSync(target, 'utf8');
    const base = renderFile(path, synced.text, app);
    const merged = merge(before, base, readFileSync(copy, 'utf8'), app);
    writeFileSync(target, merged.text);
    // A new line naming this app needs Acme's name instead, which only a reader can tell
    // from a keyword. The unambiguous forms are worth pointing out.
    const known = new Set(before.split('\n'));
    const { env, name, slug } = app;
    const own = new RegExp(`\\b${env}_|\\b${name}\\b|@${slug}/|iiloni/${slug}\\b|\\b${slug}-`);
    const named = merged.text.split('\n').filter((line) => !known.has(line) && own.test(line));
    return { path, conflicts: merged.conflicts, named };
  });
}

/** Runs `use` with a fresh clone, or with a local checkout's committed files for `from`. */
function withSource<T>(lock: Lock, from: string | undefined, use: (source: Source) => T) {
  if (from) return use(gitSource(resolve(from)));
  const dir = mkdtempSync(join(tmpdir(), 'foundation-'));
  try {
    const url = `https://github.com/${lock.source}.git`;
    execFileSync('git', ['clone', '--quiet', '--bare', '--single-branch', url, dir], {
      stdio: ['ignore', 'inherit', 'inherit'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return use(gitSource(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function main() {
  const root = resolve(import.meta.dirname, '..');
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      remote: { type: 'boolean' },
      to: { type: 'string' },
      from: { type: 'string' },
      add: { type: 'string', multiple: true },
      remove: { type: 'string', multiple: true },
      force: { type: 'boolean' },
    },
  });
  const [command, checkout] = positionals;
  const lock = readLock(root);

  if (command === 'check') {
    const problems = editedFiles(root, lock).map((path) => {
      const copy = render(path, lock.app);
      return `${copy}: ${existsSync(join(root, copy)) ? 'edited here' : 'missing'}`;
    });
    for (const [path, reason] of Object.entries(lock.forks)) {
      if (!reason.trim()) problems.push(`${path}: a fork needs a reason in ${LOCK}`);
    }
    if (values.remote) {
      problems.push(...withSource(lock, values.from, (source) => lockProblems(lock, source)));
    }
    if (problems.length) {
      throw new Error(`Shared files differ from foundation:\n  ${problems.join('\n  ')}\n${HELP}`);
    }
    console.log(`${Object.keys(lock.files).length} shared files match ${lock.commit.slice(0, 7)}.`);
  } else if (command === 'sync') {
    withSource(lock, values.from, (source) => {
      const changed = sync(root, source, values);
      const { commit, files } = readLock(root);
      console.log(`Synced to ${commit.slice(0, 7)}. ${changed.length} files changed.`);
      for (const path of changed) console.log(`  ${path}`);
      const log = source.log(lock.commit, commit, Object.keys(files)).trimEnd();
      if (log) console.log(log);
    });
  } else if (command === 'propose' && checkout) {
    const target = resolve(checkout);
    const results = withSource(lock, values.from ?? target, (source) => {
      return propose(root, source, target);
    });
    if (!results.length) console.log('No shared file was edited here.');
    for (const { path, conflicts, named } of results) {
      console.log(`files/${path}${conflicts ? `: resolve ${conflicts} conflict(s)` : ''}`);
      for (const line of named) console.log(`  names this app, use Acme's: ${line.trim()}`);
    }
  } else {
    throw new Error(
      'Usage: foundation.ts check [--remote] | sync [--to <ref>] | propose <checkout>',
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
