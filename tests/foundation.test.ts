import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import {
  editedFiles,
  gitSource,
  type Lock,
  lockProblems,
  propose,
  readLock,
  render,
  sync,
} from '../files/scripts/foundation.ts';

const app = {
  slug: 'throw',
  name: 'Throw',
  env: 'THROW',
  javaPackage: 'org.iloni.throwtasks',
  records: 'tasks',
};
const java = 'android/java/org/iloni/acme/Repaint.java';
const appJava = 'android/java/org/iloni/throwtasks/Repaint.java';
const guard = `export function guard(ok: boolean) {
  // Acme stops here.
  if (!ok) throw new Error('acme-guard');
}

export const wait = 1;

export const last = 'end';
`;

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'foundation-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const upstream = join(dir, 'foundation');
  const root = join(dir, 'app');
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', upstream, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      encoding: 'utf8',
    }).trim();
  const write = (path: string, text: string, mode = 0o644) => {
    mkdirSync(dirname(join(upstream, 'files', path)), { recursive: true });
    writeFileSync(join(upstream, 'files', path), text, { mode });
  };
  const commit = (message: string) => {
    git('add', '-A');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  mkdirSync(upstream);
  mkdirSync(root);
  git('init', '-q', '-b', 'main');
  write('guard.ts', guard);
  write('run.sh', 'echo "$ACME_PORT"\n', 0o755);
  write(java, 'package org.iloni.acme;\n');
  const first = commit('first');
  const empty: Lock = { source: 'iiloni/foundation', commit: '0', app, files: {}, forks: {} };
  writeFileSync(join(root, 'foundation.json'), JSON.stringify(empty));
  const source = gitSource(upstream);
  sync(root, source, { add: ['guard.ts', 'run.sh', java] });
  const read = (path: string) => readFileSync(join(root, path), 'utf8');
  const edit = (path: string, from: string, to: string) => {
    assert.ok(read(path).includes(from));
    writeFileSync(join(root, path), read(path).replace(from, to));
  };
  return { dir, upstream, root, source, git, write, commit, first, read, edit };
}

test('puts the app names in text and paths', () => {
  assert.equal(
    render('Acme ACME_PORT @acme/web org.iloni.acme org/iloni/acme Local acme records', app),
    'Throw THROW_PORT @throw/web org.iloni.throwtasks org/iloni/throwtasks Local tasks',
  );
});

test('syncs rendered copies, their modes and a lock that matches them', (t) => {
  const { root, source, first, read } = fixture(t);
  assert.match(
    read('guard.ts'),
    /Throw stops here\.\n {2}if \(!ok\) throw new Error\('throw-guard'/,
  );
  assert.equal(read(appJava), 'package org.iloni.throwtasks;\n');
  assert.ok(statSync(join(root, 'run.sh')).mode & 0o100);
  const lock = readLock(root);
  assert.equal(lock.commit, first);
  assert.deepEqual(editedFiles(root, lock), []);
  assert.deepEqual(lockProblems(lock, source), []);
});

test('reports edited and missing copies, and leaves forks alone', (t) => {
  const { root, edit } = fixture(t);
  edit('guard.ts', 'wait = 1', 'wait = 2');
  rmSync(join(root, 'run.sh'));
  const lock = readLock(root);
  assert.deepEqual(editedFiles(root, lock), ['guard.ts', 'run.sh']);
  lock.forks['guard.ts'] = 'waits longer';
  assert.deepEqual(editedFiles(root, lock), ['run.sh']);
});

test('never drops an edit unless forced, and writes nothing when it refuses', (t) => {
  const { root, source, write, commit, read, edit } = fixture(t);
  edit('guard.ts', 'wait = 1', 'wait = 2');
  write('run.sh', 'echo changed\n', 0o755);
  commit('second');
  const before = read('foundation.json');
  assert.throws(() => sync(root, source), /discard edits made here:\n {2}guard\.ts/);
  assert.equal(read('foundation.json'), before);
  assert.equal(read('run.sh'), 'echo "$THROW_PORT"\n');
  assert.deepEqual(sync(root, source, { force: true }), ['guard.ts', 'run.sh']);
  assert.match(read('guard.ts'), /wait = 1/);
});

test('a fork keeps its copy and its place in the lock through a sync', (t) => {
  const { root, source, write, commit, read, edit } = fixture(t);
  edit('guard.ts', 'wait = 1', 'wait = 2');
  const lock = readLock(root);
  lock.forks['guard.ts'] = 'waits longer';
  writeFileSync(join(root, 'foundation.json'), JSON.stringify(lock));
  write('guard.ts', guard.replace("'end'", "'done'"));
  commit('second');
  assert.deepEqual(sync(root, source), []);
  assert.match(read('guard.ts'), /wait = 2/);
  assert.ok(readLock(root).files['guard.ts']);
});

test('carries an edit upstream past the names, then syncs it back cleanly', (t) => {
  const { root, upstream, source, write, commit, read, edit } = fixture(t);
  // Someone else changed another part of the file in the meantime.
  write('guard.ts', guard.replace("'end'", "'done'"));
  commit('second');
  edit('guard.ts', 'wait = 1;', "wait = 2;\nexport const port = 'THROW_PORT';");
  assert.deepEqual(propose(root, source, upstream), [
    { path: 'guard.ts', conflicts: 0, named: ["export const port = 'THROW_PORT';"] },
  ]);
  const merged = readFileSync(join(upstream, 'files/guard.ts'), 'utf8');
  assert.equal(
    merged,
    guard
      .replace("'end'", "'done'")
      .replace('wait = 1;', "wait = 2;\nexport const port = 'THROW_PORT';"),
  );
  write('guard.ts', merged.replace('THROW_PORT', 'ACME_PORT'));
  commit('third');
  assert.deepEqual(sync(root, source), ['guard.ts']);
  assert.match(read('guard.ts'), /wait = 2;\nexport const port = 'THROW_PORT';.*'done'/s);
  assert.deepEqual(editedFiles(root, readLock(root)), []);
});

test('keeps an edit that foundation took only part of', (t) => {
  const { root, source, write, commit, read, edit } = fixture(t);
  edit('guard.ts', 'wait = 1', 'wait = 2');
  edit('guard.ts', "'end'", "'stop'");
  write('guard.ts', guard.replace('wait = 1', 'wait = 2'));
  commit('second');
  assert.throws(() => sync(root, source), /discard edits/);
  assert.match(read('guard.ts'), /'stop'/);
});

test('marks a conflicting proposal instead of choosing a side', (t) => {
  const { root, upstream, source, write, commit, edit } = fixture(t);
  write('guard.ts', guard.replace('wait = 1', 'wait = 3'));
  commit('second');
  edit('guard.ts', 'wait = 1', 'wait = 2');
  assert.equal(propose(root, source, upstream)[0]?.conflicts, 1);
  assert.match(readFileSync(join(upstream, 'files/guard.ts'), 'utf8'), /<<<<<<< foundation/);
});

test('rejects a hash changed by hand and a commit that is not on main', (t) => {
  const { root, upstream, source, git, write, commit } = fixture(t);
  const lock = readLock(root);
  const forged = { ...lock, files: { ...lock.files, 'guard.ts': '0'.repeat(64) } };
  assert.match(lockProblems(forged, source).join(), /guard\.ts: .* does not match/);
  git('checkout', '-qb', 'draft');
  write('guard.ts', 'draft\n');
  const draft = commit('draft');
  sync(root, gitSource(upstream), { to: draft });
  assert.match(lockProblems(readLock(root), source).join(), /is not on foundation's main branch/);
});

test('lists what a sync brought, or nothing when the last commit is unknown', (t) => {
  const { source, first, write, commit } = fixture(t);
  write('run.sh', 'echo changed\n', 0o755);
  write('other.ts', '\n');
  const second = commit('second');
  assert.match(source.log(first, second, ['run.sh']), /^\w+ second\n$/);
  assert.equal(source.log(first, second, ['guard.ts']), '');
  for (const unknown of ['0', '1'.repeat(40)]) {
    assert.equal(source.log(unknown, second, ['run.sh']), '');
  }
});

test('a file foundation dropped stops the sync until the app lets go of it', (t) => {
  const { root, upstream, source, commit, read } = fixture(t);
  rmSync(join(upstream, 'files/run.sh'));
  commit('second');
  assert.throws(() => sync(root, source), /sync --remove run\.sh/);
  sync(root, source, { remove: ['run.sh'] });
  assert.equal(read('run.sh'), 'echo "$THROW_PORT"\n');
  assert.equal(readLock(root).files['run.sh'], undefined);
});

test('the command line checks, fails and explains', (t) => {
  const { root, upstream, edit } = fixture(t);
  mkdirSync(join(root, 'scripts'));
  const script = join(root, 'scripts/foundation.ts');
  copyFileSync(new URL('../files/scripts/foundation.ts', import.meta.url), script);
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  const passing = run('check', '--remote', '--from', upstream);
  assert.equal(passing.status, 0, passing.stderr);
  assert.match(passing.stdout, /3 shared files match/);
  edit('guard.ts', 'wait = 1', 'wait = 2');
  const failing = run('check');
  assert.equal(failing.status, 1);
  assert.match(failing.stderr, /guard\.ts: edited here/);
  assert.equal(run('nonsense').status, 1);
});
