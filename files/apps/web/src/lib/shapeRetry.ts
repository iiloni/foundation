/**
 * The longest random wait between two tries, Electric's own included. Every shape of each visible
 * tab asks a server that is away.
 */
export const MAX_WAIT_MS = 10_000;
/**
 * The least between a stream's try and one that another stream's return brings forward, so that a
 * connection that comes and goes does not have a failing stream ask over and over.
 */
const MIN_APART_MS = 1000;

/** How many times there was reason to think that the server can be reached again. */
let returns = 0;
const waiting = new Set<() => void>();

/** Has every stream that waits try again. */
export function tryAgainSoon() {
  returns += 1;
  for (const hurry of [...waiting]) hurry();
}

/**
 * Waits until `end`, or only until `soonest` once the server may be back. Rejects when Electric
 * calls the request off.
 */
function waitForReturn(end: number, soonest: number, signal?: AbortSignal | null) {
  return new Promise<void>((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      waiting.delete(hurry);
      signal?.removeEventListener('abort', finish);
      if (signal?.aborted) reject(signal.reason);
      else resolve();
    };
    const finishAt = (time: number) => setTimeout(finish, Math.max(0, time - performance.now()));
    let timer = finishAt(end);
    const hurry = () => {
      clearTimeout(timer);
      timer = finishAt(Math.min(end, soonest));
    };
    waiting.add(hurry);
    signal?.addEventListener('abort', finish, { once: true });
    if (signal?.aborted) finish();
  });
}

/**
 * Tries one stream's requests until they are answered. Electric's client would do so too, but each
 * of its streams waits by itself, for up to 32 seconds, and nothing ends that wait: one collection
 * could stay behind long after the others were syncing again. Here all of them try again once one
 * gets through, once the server says that it speaks this app's protocol (`checkCompatibility`), or
 * once the device has a connection.
 */
export function retryingShape(fetchShape: typeof fetch): typeof fetch {
  /** Outlives a request: Electric calls one off and asks again after 45 seconds. */
  let away = false;
  return async (input, init) => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    let failures = 0;
    let seen = returns;
    for (;;) {
      const soonest = performance.now() + MIN_APART_MS;
      try {
        const response = await fetchShape(input, init);
        const { status, headers } = response;
        if (status !== 429 && status < 500) {
          // A stream that synced all along must not hurry one that keeps failing.
          if (away) tryAgainSoon();
          away = false;
          return response;
        }
        // Electric's client waits at least as long as the server asks for.
        if (status === 429 || headers.has('retry-after')) {
          away = true;
          return response;
        }
        await response.body?.cancel();
      } catch (error) {
        if (signal?.aborted) throw error;
      }
      away = true;
      // The server may have come back during the try or the wait before it. A connection is often
      // announced a moment before it works, so what failed until then no longer counts.
      const returnedMeanwhile = returns !== seen;
      if (returnedMeanwhile) failures = 0;
      seen = returns;
      // At random, so that devices do not all return in the same instant.
      const wait = Math.random() * Math.min(1000 * 2 ** failures, MAX_WAIT_MS);
      failures += 1;
      await waitForReturn(returnedMeanwhile ? soonest : performance.now() + wait, soonest, signal);
    }
  };
}
