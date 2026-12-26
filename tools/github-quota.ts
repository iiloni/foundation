// Reads GitHub through `gh` with as few requests as possible. Everything on the server that uses the
// owner's sign-in shares 5,000 requests an hour. An answer that did not change costs none of them
// when the request names the ETag of the last one, so those are kept between checks.
import { existsSync, readFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { z } from 'zod';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** The quota is used up. Nothing is known about what was asked, and nothing was changed. */
export class RateLimited extends Error {
  readonly until: number;
  constructor(until: number) {
    super(`GitHub's request limit is used up until ${new Date(until).toISOString()}.`);
    this.until = until;
  }
}

const memorySchema = z.object({
  /** No request before this. */
  pausedUntil: z.number().default(0),
  answers: z
    .record(z.string(), z.object({ etag: z.string(), at: z.number(), body: z.unknown() }))
    .default({}),
});
export type Memory = z.infer<typeof memorySchema>;

/** Losing this costs some requests and nothing else. */
export function loadMemory(path: string): Memory {
  try {
    if (existsSync(path)) return memorySchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    console.error(`${path} could not be read, so everything is asked again.`);
  }
  return memorySchema.parse({});
}

export function forget(memory: Memory, now: number): Memory {
  const recent = Object.entries(memory.answers).filter(([, { at }]) => now - at < DAY);
  return { ...memory, answers: Object.fromEntries(recent) };
}

/** Runs `gh` and returns what it printed, also when GitHub's answer made it fail. */
export type Gh = (args: string[]) => Promise<string>;

/** One request. `gh api -i` prints the status and headers above the body. */
export async function ask(gh: Gh, args: string[], now: number) {
  const printed = await gh(['api', '-i', ...args]);
  const [, status, head, body] =
    /^HTTP\/\S+ (\d{3})[^\n]*\n((?:[^\r\n]+\r?\n)*)\r?\n?([\s\S]*)$/.exec(printed) ?? [];
  if (!status) throw new Error(`No answer from GitHub: ${printed.slice(0, 200)}`);
  const header = (name: string) =>
    new RegExp(`^${name}: *(.*?)\\r?$`, 'im').exec(head)?.[1] || undefined;
  const code = Number(status);
  if (code === 403 || code === 429) {
    const wait = Number(header('retry-after'));
    if (wait) throw new RateLimited(now + wait * 1000);
    if (header('x-ratelimit-remaining') === '0') {
      // An hour is the longest that the limit lasts.
      const reset = Number(header('x-ratelimit-reset')) * 1000 || now + 60 * MINUTE;
      throw new RateLimited(Math.max(reset, now + MINUTE));
    }
    if (/rate limit/i.test(body)) throw new RateLimited(now + 15 * MINUTE);
  }
  if (code !== 304 && (code < 200 || code > 299)) {
    throw new Error(`HTTP ${code} for ${args.at(-1)}: ${body.slice(0, 200)}`);
  }
  return { status: code, etag: header('etag'), json: isJson(header('content-type')), body };
}
const isJson = (type = '') => type.startsWith('application/json');

/** Large parts of GitHub's answers that nothing here reads. */
const unused = new Set(['repository', 'head_repository', 'actor', 'triggering_actor', 'files']);

export function reader(
  gh: Gh,
  memory: Memory,
  now: () => number = Date.now,
  sleep: (ms: number) => Promise<unknown> = setTimeout,
) {
  const spent = { counted: 0, unchanged: 0 };
  const once = async (endpoint: string, headers: string[]) => {
    const known = memory.answers[endpoint];
    const condition = known ? ['-H', `If-None-Match: ${known.etag}`] : [];
    const { status, etag, json, body } = await ask(gh, [...headers, ...condition, endpoint], now());
    if (status === 304) {
      if (!known) throw new Error(`No answer for ${endpoint}.`);
      spent.unchanged++;
      known.at = now();
      return known.body;
    }
    spent.counted++;
    const read: unknown = json
      ? JSON.parse(body, (key, value) => (unused.has(key) ? undefined : value))
      : body;
    if (etag) memory.answers[endpoint] = { etag, at: now(), body: read };
    return read;
  };
  /** Other errors are often over in seconds. The limit is not, and asking on makes it worse. */
  const read = async (endpoint: string, headers: string[] = []) => {
    for (const wait of [5_000, 20_000]) {
      try {
        return await once(endpoint, headers);
      } catch (error) {
        if (error instanceof RateLimited || /HTTP 404/.test(String(error))) throw error;
        await sleep(wait);
      }
    }
    return once(endpoint, headers);
  };
  return { read, spent };
}
