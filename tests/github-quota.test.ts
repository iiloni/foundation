import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ask, forget, loadMemory, RateLimited, reader } from '../tools/github-quota.ts';

const NOW = Date.parse('2026-12-26T05:00:00Z');
const answer = (status: string, headers: Record<string, string>, body = '') =>
  [
    `HTTP/2.0 ${status}`,
    // As on every real answer, this names headers that it does not have.
    'Access-Control-Expose-Headers: ETag, Retry-After, X-RateLimit-Remaining, X-RateLimit-Reset',
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
    '',
    body,
  ].join('\r\n');
const json = { 'Content-Type': 'application/json; charset=utf-8' };
const usedUp = {
  ...json,
  'X-Ratelimit-Remaining': '0',
  'X-Ratelimit-Reset': String(NOW / 1000 + 1740),
};

/** Answers each request with the next of these, the last one from then on. */
function github(...answers: string[]) {
  const asked: string[][] = [];
  const waits: number[] = [];
  const memory = loadMemory('/nowhere');
  const gh = async (args: string[]) => {
    asked.push(args);
    return answers[Math.min(asked.length, answers.length) - 1];
  };
  const made = reader(
    gh,
    memory,
    () => NOW,
    async (ms) => waits.push(ms),
  );
  return { ...made, gh, asked, waits, memory };
}

test('an unchanged answer is asked for with its ETag, and is the same as before', async () => {
  const body = JSON.stringify({ id: 1, repository: { id: 2 }, runs: [{ actor: {}, name: 'ci' }] });
  const { read, asked, spent } = github(
    answer('200 OK', { ...json, Etag: 'W/"abc"' }, body),
    answer('304 Not Modified', { Etag: '"abc"' }),
  );
  const first = await read('runs');
  assert.deepEqual(first, { id: 1, runs: [{ name: 'ci' }] });
  assert.deepEqual(await read('runs'), first);
  assert.deepEqual(asked[0], ['api', '-i', 'runs']);
  assert.deepEqual(asked[1], ['api', '-i', '-H', 'If-None-Match: W/"abc"', 'runs']);
  assert.deepEqual(spent, { counted: 1, unchanged: 1 });
});

test('a file is read as text', async () => {
  const type = { 'Content-Type': 'application/vnd.github.raw+json; charset=utf-8' };
  const { read } = github(answer('200 OK', type, 'on:\n\n  schedule:\n'));
  assert.equal(await read('ci.yml'), 'on:\n\n  schedule:\n');
});

test('a used up quota is not asked again before the time that GitHub gives', async () => {
  const message = '{"message":"API rate limit exceeded for user ID 1."}';
  for (const [status, headers, minutes] of [
    ['403 Forbidden', usedUp, 29],
    ['429 Too Many Requests', usedUp, 29],
    ['403 Forbidden', { ...json, 'Retry-After': '120' }, 2],
    ['403 Forbidden', json, 15],
  ] as const) {
    const { read, asked } = github(answer(status, headers, message));
    await assert.rejects(
      read('runs'),
      (error) => error instanceof RateLimited && error.until === NOW + minutes * 60_000,
      `${status} ${minutes}`,
    );
    assert.equal(asked.length, 1);
  }
});

test('other failures are tried twice more, unless nothing is there', async () => {
  const refused = answer('403 Forbidden', { ...json, 'X-Ratelimit-Remaining': '9' }, '{}');
  const good = answer('200 OK', json, '[]');
  const works = github(refused, answer('502 Bad Gateway', {}), good);
  assert.deepEqual(await works.read('runs'), []);
  assert.equal(works.waits.length, 2);
  for (const [bad, times, error] of [
    [refused, 3, /HTTP 403/],
    ['', 3, /No answer/],
    [answer('304 Not Modified', {}), 3, /No answer/],
    [answer('404 Not Found', json, '{}'), 1, /HTTP 404/],
  ] as const) {
    const { read, asked } = github(bad);
    await assert.rejects(read('runs'), error);
    assert.equal(asked.length, times, String(error));
  }
});

test('a change is asked for once, and has an answer without a body', async () => {
  const { gh, asked } = github(answer('201 Created', json, '{}'), answer('204 No Content', {}));
  for (const status of [201, 204]) {
    assert.equal((await ask(gh, ['--method', 'POST', 'rerun'], NOW)).status, status);
  }
  assert.equal(asked.length, 2);
});

test('answers are kept for a day, and a broken file only costs requests', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'quota-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'memory.json');
  const old = { etag: '1', at: NOW - 25 * 60 * 60_000, body: 1 };
  const memory = { pausedUntil: 5, answers: { old, recent: { ...old, at: NOW } } };
  const kept = forget(memory, NOW);
  assert.deepEqual([kept.pausedUntil, Object.keys(kept.answers)], [5, ['recent']]);
  writeFileSync(path, JSON.stringify(kept));
  assert.deepEqual(loadMemory(path), kept);
  t.mock.method(console, 'error', () => {});
  writeFileSync(path, '{"answers":');
  assert.deepEqual(loadMemory(path), { pausedUntil: 0, answers: {} });
});
