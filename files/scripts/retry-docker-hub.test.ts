import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';

const script = join(import.meta.dirname, 'retry-docker-hub.sh');

// Each entry is what one run of the stub `docker` prints before it fails. After the last one it
// passes. The stub `sleep` only notes how long it was asked to wait.
function run(t: TestContext, failures: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'acme-retry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [index, output] of failures.entries())
    writeFileSync(join(dir, `${index + 1}`), output);
  const stub = (name: string, body: string) =>
    writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  stub('sleep', `echo "$1" >> '${dir}/pauses'`);
  stub(
    'docker',
    `echo "$*" >> '${dir}/calls'
try=$(wc -l < '${dir}/calls')
[[ -f '${dir}/'$try ]] || { echo pulled; exit 0; }
cat '${dir}/'$try >&2
exit 17`,
  );
  const result = spawnSync('bash', [script, 'docker', 'compose', 'pull', 'two words'], {
    encoding: 'utf8',
    env: { PATH: `${dir}:${process.env.PATH}`, TMPDIR: dir },
  });
  assert.ifError(result.error);
  const lines = (name: string) =>
    existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8').trim().split('\n') : [];
  return {
    status: result.status,
    output: result.stdout,
    calls: lines('calls'),
    pauses: lines('pauses'),
    warnings: result.stdout.split('\n').filter((line) => line.startsWith('::warning::')),
  };
}

const badGateway =
  'failed to solve: failed to resolve source metadata for docker.io/docker/dockerfile:1.7: unexpected status from HEAD request to https://registry-1.docker.io/v2/docker/dockerfile/manifests/1.7: 502 Bad Gateway\n\n';

const downloads = {
  'a registry error': badGateway,
  'a refused token':
    'Error response from daemon: unknown: failed to resolve reference "docker.io/moby/buildkit:buildx-stable-1": failed to authorize: failed to fetch oauth token: unexpected status from POST request to https://auth.docker.io/token: 403 Forbidden\n',
  'a broken connection':
    'failed to copy: httpReadSeeker: failed open: failed to do request: Get "https://production.cloudfront.docker.com/registry-v2/data?Expires=1": read tcp 10.1.0.174:41674->3.170.185.54:443: read: connection reset by peer\n',
  'a broken connection without an address':
    'ERROR: failed to build: failed to solve: node:24-bookworm-slim: failed to copy: read tcp 10.1.0.174:41674->3.170.185.54:443: read: connection reset by peer\n',
  'a failed lookup':
    'Error response from daemon: failed to resolve reference "docker.io/pgvector/pgvector:pg17": failed to do request: Head "https://registry-1.docker.io/v2/pgvector/pgvector/manifests/pg17": dial tcp: lookup registry-1.docker.io on 127.0.0.53:53: server misbehaving\n',
  'a timeout':
    'Error response from daemon: Get "https://registry-1.docker.io/v2/": net/http: request canceled while waiting for connection (Client.Timeout exceeded while awaiting headers)\n',
  'a reset HTTP/2 stream':
    'ERROR: failed to build: failed to solve: node:24-bookworm-slim: failed to copy: stream error: stream ID 7; INTERNAL_ERROR; received from peer\n',
  'an HTTP/2 connection the server closed':
    'failed to copy: httpReadSeeker: failed open: failed to do request: Get "https://production.cloudfront.docker.com/data": http2: server sent GOAWAY and closed the connection; LastStreamID=1\n',
  'a lost HTTP/2 connection':
    'failed to copy: httpReadSeeker: failed open: failed to do request: Get "https://production.cloudfront.docker.com/data": http2: client connection lost\n',
  'a broken HTTP/1 connection':
    'Error response from daemon: Get "https://registry-1.docker.io/v2/": net/http: HTTP/1.x transport connection broken: malformed HTTP response "\\x00\\x00\\x12\\x04"\n',
  'a connection that was already closed':
    'failed to copy: read tcp 10.1.0.174:41674->3.170.185.54:443: use of closed network connection\n',
  'a download the daemon gave up on':
    'error pulling image configuration: download failed after attempts=6: dial tcp 104.16.98.215:443: i/o timeout\n',
  'a status without an address':
    'Error response from daemon: received unexpected HTTP status: 503 Service Unavailable\n',
  "an error with the registry's answer below it":
    'ERROR: failed to build: failed to solve: failed to compute cache key: failed to copy: httpReadSeeker: failed open: unexpected status from GET request to https://registry-1.docker.io/v2/library/node/blobs/sha256:3d5a: 503 Service Unavailable\nunavailable\n',
  'a rate limit with the answer below it':
    'ERROR: failed to build: failed to solve: failed to compute cache key: failed to copy: httpReadSeeker: failed open: unexpected status from GET request to https://registry-1.docker.io/v2/library/node/blobs/sha256:823d: 429 Too Many Requests\ntoomanyrequests: retry-after: 1ms\n',
  "the daemon's error for an unavailable registry":
    'error from registry: unavailable\nunavailable\n',
  "the daemon's error for a rate limit": 'error from registry: retry-after: 1ms\n',
  'a layer that was cut off':
    'ERROR: failed to build: failed to solve: failed to compute cache key: short read: expected 199000 bytes but got 0: unexpected EOF\n',
  'an idle connection the server closed':
    'Error response from daemon: Get "https://registry-1.docker.io/v2/": http: server closed idle connection\n',
  'a damaged TLS record':
    'ERROR: failed to build: failed to solve: node:24-bookworm-slim: failed to copy: local error: tls: bad record MAC\n',
};

for (const [name, output] of Object.entries(downloads)) {
  test(`${name} is tried again, with a warning`, (t) => {
    const result = run(t, [output]);
    assert.equal(result.status, 0);
    assert.deepEqual(result.calls, Array(2).fill('compose pull two words'));
    assert.equal(result.warnings.length, 1);
    assert.ok(result.output.includes(output.trim()));
    assert.match(result.output, /^pulled$/m);
  });
}

test('a download that keeps failing ends with its own error and status', (t) => {
  const result = run(t, Array(9).fill(badGateway));
  assert.equal(result.status, 17);
  assert.equal(result.calls.length, 4);
  assert.deepEqual(result.pauses, ['10', '20', '40']);
  assert.equal(result.warnings.length, 3);
  assert.ok(result.output.endsWith(badGateway));
});

const others = {
  'a failed build step':
    'ERROR: failed to solve: process "/bin/sh -c apt-get update" did not complete successfully: exit code: 100\n',
  // BuildKit repeats some downloads itself, and logs them.
  'a build that broke after a repeated download': `#5 error: ${badGateway}#5 retrying in 1s\nfailed to solve: process "/bin/sh -c make" did not complete successfully: exit code: 2\n`,
  'a mistake in the Dockerfile':
    'failed to solve: dockerfile parse error on line 3: unknown instruction: FORM\n',
  'an image that does not exist':
    'failed to solve: node:99: failed to resolve source metadata for docker.io/library/node:99: docker.io/library/node:99: not found\n',
  'an image the registry refuses': 'error from registry: access denied\ndenied: access denied\n',
  "an answer that isn't about a download":
    'failed to solve: process "/bin/sh -c make" did not complete successfully: exit code: 2\nunavailable\n',
  'a failed install': 'ERR_PNPM_FETCH_502  GET https://registry.npmjs.org/zod: Bad Gateway - 502\n',
  'a server that does not start':
    'dependency failed to start: container acme_main_1-app-1 is unhealthy\n',
  'a failure without output': '',
};

for (const [name, output] of Object.entries(others)) {
  test(`${name} is not tried again`, (t) => {
    const result = run(t, [output]);
    assert.equal(result.status, 17);
    assert.equal(result.calls.length, 1);
    assert.deepEqual(result.pauses, []);
    assert.equal(result.output, output);
  });
}
