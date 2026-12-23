import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diffLines, neutral } from '../tools/port-check.ts';
import { unexpectedPaths } from '../tools/rollout.ts';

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
