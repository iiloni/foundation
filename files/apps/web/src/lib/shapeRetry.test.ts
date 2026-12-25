import { BackoffDefaults, ShapeStream } from '@electric-sql/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_WAIT_MS, retryingShape, tryAgainSoon } from './shapeRetry';

const shape = 'https://acme.example/api/shapes/tags';
const refused = () => Promise.reject(new TypeError('Failed to fetch'));
const answer = (status = 200, headers = {}) => new Response('[]', { status, headers });

beforeEach(() => {
  vi.useFakeTimers();
  // Every wait at its longest.
  vi.spyOn(Math, 'random').mockReturnValue(1);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A stream's requests, refused until `reachable` is set. */
function stream(server: { reachable: boolean }) {
  const fetcher = vi.fn<typeof fetch>(async () => (server.reachable ? answer() : refused()));
  return { fetcher, fetchShape: retryingShape(fetcher) };
}

describe('shape retries', () => {
  it('waits longer after each failure, but never more than ten seconds', async () => {
    const server = { reachable: false };
    const { fetcher, fetchShape } = stream(server);
    const pending = fetchShape(shape);
    let calls = 1;
    for (const wait of [1000, 2000, 4000, 8000, 10_000, 10_000]) {
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(fetcher).toHaveBeenCalledTimes(calls);
      await vi.advanceTimersByTimeAsync(1);
      calls += 1;
      expect(fetcher).toHaveBeenCalledTimes(calls);
    }
    server.reachable = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await pending).status).toBe(200);
  });

  it('has every stream try again when one gets through', async () => {
    const server = { reachable: false };
    const tags = stream(server);
    const pending = tags.fetchShape(shape);
    // Tags are a second into their wait of eight.
    await vi.advanceTimersByTimeAsync(8000);
    const homes = stream(server);
    const first = homes.fetchShape(shape);
    await vi.advanceTimersByTimeAsync(0);
    server.reachable = true;
    await vi.advanceTimersByTimeAsync(1010);
    expect((await first).status).toBe(200);
    expect((await pending).status).toBe(200);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('tries at once when told that the server may be back', async () => {
    const server = { reachable: false };
    const { fetchShape } = stream(server);
    const pending = fetchShape(shape);
    await vi.advanceTimersByTimeAsync(8000);
    server.reachable = true;
    tryAgainSoon();
    await vi.advanceTimersByTimeAsync(10);
    expect((await pending).status).toBe(200);
  });

  it('hears of a return that came while its request was failing', async () => {
    let fail = () => {};
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(refused)
      .mockImplementationOnce(refused)
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            fail = () => reject(new TypeError('Failed to fetch'));
          }),
      )
      .mockResolvedValueOnce(answer());
    const pending = retryingShape(fetcher)(shape);
    await vi.advanceTimersByTimeAsync(3000);
    tryAgainSoon();
    await vi.advanceTimersByTimeAsync(500);
    fail();
    // A second after that request, not the four seconds it would wait.
    await vi.advanceTimersByTimeAsync(500);
    expect((await pending).status).toBe(200);
  });

  it('starts over with short waits when a return was announced before it worked', async () => {
    const { fetcher, fetchShape } = stream({ reachable: false });
    const controller = new AbortController();
    const stopped = expect(fetchShape(shape, { signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    await vi.advanceTimersByTimeAsync(30_000);
    fetcher.mockClear();
    tryAgainSoon();
    // At once, then after one second, two and four, and not another ten.
    await vi.advanceTimersByTimeAsync(7500);
    expect(fetcher.mock.calls.length).toBeGreaterThanOrEqual(3);
    controller.abort();
    await stopped;
  });

  it('asks no more than once a second, however often others return', async () => {
    const { fetcher, fetchShape } = stream({ reachable: false });
    const controller = new AbortController();
    const stopped = expect(fetchShape(shape, { signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    for (let tick = 0; tick < 100; tick++) {
      tryAgainSoon();
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(fetcher.mock.calls.length).toBeLessThanOrEqual(11);
    controller.abort();
    await stopped;
  });

  it('is not hurried by a stream that syncs all along', async () => {
    const failing = stream({ reachable: false });
    const controller = new AbortController();
    const pending = failing.fetchShape(shape, { signal: controller.signal });
    const stopped = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(7000);
    expect(failing.fetcher).toHaveBeenCalledTimes(4);
    const syncing = stream({ reachable: true });
    for (let poll = 0; poll < 5; poll++) await syncing.fetchShape(shape);
    await vi.advanceTimersByTimeAsync(0);
    expect(failing.fetcher).toHaveBeenCalledTimes(4);
    controller.abort();
    await stopped;
  });

  it.each([
    [429, {}],
    [503, { 'retry-after': '3' }],
  ])('does not take a %s for the server being back', async (status, headers) => {
    const tags = stream({ reachable: false });
    const controller = new AbortController();
    const stopped = expect(
      tags.fetchShape(shape, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(8000);
    tags.fetcher.mockClear();
    const homes = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(refused)
      .mockResolvedValueOnce(answer(status, headers))
      .mockResolvedValueOnce(answer());
    const fetchHomes = retryingShape(homes);
    const busy = fetchHomes(shape);
    await vi.advanceTimersByTimeAsync(1010);
    expect((await busy).status).toBe(status);
    await vi.advanceTimersByTimeAsync(10);
    expect(tags.fetcher).not.toHaveBeenCalled();
    // But the answer that follows is.
    await fetchHomes(shape);
    await vi.advanceTimersByTimeAsync(10);
    expect(tags.fetcher).toHaveBeenCalledTimes(1);
    controller.abort();
    await stopped;
  });

  it('stops waiting, and leaves nothing behind, once Electric calls the request off', async () => {
    const { fetcher, fetchShape } = stream({ reachable: false });
    const controller = new AbortController();
    const pending = fetchShape(shape, { signal: controller.signal });
    const stopped = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await stopped;
    expect(vi.getTimerCount()).toBe(0);
    tryAgainSoon();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([500, 502, 503])('tries again after a %s', async (status) => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(answer(status))
      .mockResolvedValueOnce(answer());
    const pending = retryingShape(fetcher)(shape);
    await vi.advanceTimersByTimeAsync(1000);
    expect((await pending).status).toBe(200);
  });

  it.each([
    [409, {}],
    [429, {}],
    [503, { 'retry-after': '20' }],
  ])('leaves a %s to Electric, which knows when to come back', async (status, headers) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(answer(status, headers));
    expect((await retryingShape(fetcher)(shape)).status).toBe(status);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  describe('under Electric’s own client', () => {
    const caughtUp = () =>
      new Response('[{"headers":{"control":"up-to-date"}}]', {
        headers: {
          'electric-handle': 'handle',
          'electric-offset': '0_0',
          'electric-schema': '{}',
          'electric-up-to-date': '',
        },
      });
    const follow = (fetcher: typeof fetch) => {
      const electric = new ShapeStream({
        url: shape,
        subscribe: false,
        fetchClient: retryingShape(fetcher),
        backoffOptions: { ...BackoffDefaults, maxDelay: MAX_WAIT_MS },
      });
      return new Promise((resolve) => electric.subscribe(resolve));
    };

    it('ends the wait', async () => {
      let reachable = false;
      const fetcher = vi.fn<typeof fetch>(async () => (reachable ? caughtUp() : refused()));
      const synced = follow(fetcher);
      await vi.advanceTimersByTimeAsync(8000);
      const calls = fetcher.mock.calls.length;
      reachable = true;
      tryAgainSoon();
      await vi.advanceTimersByTimeAsync(10);
      expect(fetcher).toHaveBeenCalledTimes(calls + 1);
      await synced;
    });

    it('waits as long as the server asked for, whatever returns meanwhile', async () => {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(answer(503, { 'retry-after': '20' }))
        .mockImplementation(async () => caughtUp());
      const synced = follow(fetcher);
      for (let second = 0; second < 19; second++) {
        await vi.advanceTimersByTimeAsync(1000);
        tryAgainSoon();
      }
      expect(fetcher).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1000);
      await synced;
      expect(fetcher).toHaveBeenCalledTimes(2);
    });
  });
});
