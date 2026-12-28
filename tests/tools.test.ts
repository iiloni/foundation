import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { type TestContext, test } from 'node:test';
import { type Lock, readLock } from '../files/scripts/foundation.ts';
import { type AppEntry, apps, mergesSyncs } from '../tools/apps.ts';
import { diffLines, neutral } from '../tools/port-check.ts';
import { runTool, unexpectedPaths } from '../tools/rollout.ts';

const app = {
  slug: 'throw',
  name: 'Throw',
  env: 'THROW',
  javaPackage: 'org.iloni.throwtasks',
  records: 'tasks',
  repo: 'iiloni/throw',
};

test('a sync PR may hold only shared files and the lock', () => {
  const lock = {
    source: 'iiloni/foundation',
    commit: 'abc',
    app,
    files: { 'scripts/turn-queue.sh': 'x', 'android/org/iloni/acme/Repaint.java': 'x' },
    forks: {},
  };
  const synced = [
    'foundation.json',
    'scripts/turn-queue.sh',
    'android/org/iloni/throwtasks/Repaint.java',
  ];
  assert.deepEqual(unexpectedPaths(synced, lock), []);
  assert.deepEqual(unexpectedPaths([...synced, 'package.json'], lock), ['package.json']);
});

test('names compare equal between apps, and keywords stay code', () => {
  assert.equal(
    neutral("throw new Error('@throw/web THROW_PORT Throw org.iloni.throwtasks');", app),
    "throw new Error('@acme/web ACME_PORT Acme org.iloni.acme');",
  );
});

test('only the substantial lines of a fix count', () => {
  const diff =
    '--- a/x\n+++ b/x\n-  }\n-\n-  frame.update(step, true);\n+  frame.setup(step, true);';
  assert.deepEqual(diffLines(diff, '-'), ['frame.update(step, true);']);
  assert.deepEqual(diffLines(diff, '+'), ['frame.setup(step, true);']);
});

test('syncs merge by themselves only where the field is exactly true', () => {
  assert.equal(mergesSyncs({ ...app, mergeSyncs: true }), true);
  for (const entry of [
    app,
    { ...app, mergeSyncs: false },
    { ...app, mergeSyncs: 'true' },
    { ...app, mergeSyncs: 1 },
    { ...app, mergeSync: true },
  ]) {
    assert.equal(mergesSyncs(entry as AppEntry), false, JSON.stringify(entry));
  }
  for (const slug of ['catch', 'throw', 'bounce', 'dial']) {
    const entry = apps.find((known) => known.slug === slug);
    assert.ok(entry && mergesSyncs(entry) && entry.fullRuns === true, slug);
  }
});

const TOOL = 'scripts/foundation.ts';
const shared = () => readFileSync(resolve(import.meta.dirname, '../files', TOOL), 'utf8');

/** An app that takes one script, and a foundation whose main branch has it. */
function oneScript(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'foundation-rollout-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const upstream = join(dir, 'foundation');
  const tree = join(dir, 'app');
  mkdirSync(join(upstream, 'files/scripts'), { recursive: true });
  mkdirSync(tree);
  writeFileSync(join(upstream, 'files/scripts/run.sh'), 'echo org.iloni.acme\n');
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', upstream, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'first');
  const files = { 'scripts/run.sh': 'old' };
  const lock: Lock = { source: 'iiloni/foundation', commit: '0', app, files, forks: {} };
  writeFileSync(join(tree, 'foundation.json'), JSON.stringify(lock));
  return { tree, upstream, lock };
}

test('an app without the tool is synced and checked with the copy here', (t) => {
  const { tree, upstream, lock } = oneScript(t);
  const from = ['--from', upstream];
  assert.match(runTool(tree, lock, shared, 'sync', ...from), /1 files changed/);
  assert.equal(readFileSync(join(tree, 'scripts/run.sh'), 'utf8'), 'echo org.iloni.throwtasks\n');
  assert.deepEqual(Object.keys(readLock(tree).files), ['scripts/run.sh']);
  assert.match(runTool(tree, lock, shared, 'check', '--remote', ...from), /1 shared files match/);

  // The check is as strict as in an app that has the tool, and the copy goes even when it fails.
  const synced = readLock(tree);
  const files = { 'scripts/run.sh': 'wrong' };
  writeFileSync(join(tree, 'foundation.json'), JSON.stringify({ ...synced, files }));
  assert.throws(
    () => runTool(tree, lock, shared, 'check', '--remote', ...from),
    /edited here[\s\S]*Sync again/,
  );
  assert.ok(!existsSync(join(tree, TOOL)));
});

test('a tool that is not in the lock is neither run nor replaced', (t) => {
  const { tree, lock } = oneScript(t);
  mkdirSync(join(tree, 'scripts'));
  writeFileSync(join(tree, TOOL), "console.log('own')");
  assert.throws(() => runTool(tree, lock, shared, 'sync'), /EEXIST/);
  assert.equal(readFileSync(join(tree, TOOL), 'utf8'), "console.log('own')");
});

test('an app that takes the tool runs its own copy', (t) => {
  const { tree, lock } = oneScript(t);
  mkdirSync(join(tree, 'scripts'));
  writeFileSync(join(tree, TOOL), "console.log('own')");
  const files = { ...lock.files, [TOOL]: 'x' };
  assert.equal(runTool(tree, { ...lock, files }, shared, 'sync'), 'own');
  assert.ok(existsSync(join(tree, TOOL)));
});
