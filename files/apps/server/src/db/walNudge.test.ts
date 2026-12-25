import type { Sql } from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nudgeWalAfterCommits, WAL_NUDGE_MS } from './walNudge';

/** A client whose transactions run their callback, on a server in the state `server` describes. */
function fakeClient(server: { senders?: number; behind?: boolean | null; error?: Error } = {}) {
  const state = { senders: 1, behind: true as boolean | null, xid: 1, checks: 0, nudges: 0 };
  Object.assign(state, server);
  const client = Object.assign(
    async (strings: TemplateStringsArray) => {
      const query = strings.join('?');
      if (query.includes('pg_stat_replication')) {
        state.checks++;
        if (server.error) throw server.error;
        return [{ senders: state.senders, behind: state.behind }];
      }
      if (query.includes('pg_logical_emit_message')) {
        state.nudges++;
        state.xid++;
      }
      return [{ snapshot: `${state.xid}:${state.xid}:` }];
    },
    { begin: async (run: () => Promise<unknown>) => run() },
  ) as unknown as Sql;
  nudgeWalAfterCommits(client);
  const read = () => client.begin(async () => null);
  const write = () => client.begin(async () => void state.xid++);
  return { client, state, read, write };
}

const wait = (ms = WAL_NUDGE_MS) => vi.advanceTimersByTimeAsync(ms);

describe('nudgeWalAfterCommits', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('wakes a WAL sender that is behind, and returns what the transaction did', async () => {
    const { client, state } = fakeClient();
    expect(await client.begin(async () => 42)).toBe(42);
    expect(state.checks).toBe(0);
    await wait();
    expect(state).toMatchObject({ checks: 1, nudges: 1 });
    await wait(WAL_NUDGE_MS * 10);
    expect(state.checks).toBe(1);
  });

  it.each([
    ['has caught up', { behind: false }],
    ['is not there', { senders: 0, behind: null }],
  ])('writes nothing when the WAL sender %s', async (_, server) => {
    const { state, write } = fakeClient(server);
    await write();
    await wait();
    expect(state).toMatchObject({ checks: 1, nudges: 0 });
  });

  it('is not put off by later transactions, and checks again after the last', async () => {
    const { state, write } = fakeClient();
    await write();
    await wait(WAL_NUDGE_MS - 1);
    await write();
    await wait(1);
    expect(state.checks).toBe(1);
    await wait();
    expect(state.checks).toBe(2);
    await wait(WAL_NUDGE_MS * 10);
    expect(state.checks).toBe(2);
  });

  it('goes by what was written when it may not see the WAL sender', async () => {
    const { state, read, write } = fakeClient({ behind: null });
    await write();
    await wait();
    expect(state.nudges).toBe(1);
    // Once more, in case the first came too soon after a commit.
    await read();
    await wait();
    expect(state.nudges).toBe(2);
    for (let i = 0; i < 5; i++) {
      await read();
      await wait();
    }
    expect(state.nudges).toBe(2);
    await write();
    await wait();
    expect(state.nudges).toBe(3);
  });

  it('leaves a transaction that failed alone', async () => {
    const { client, state } = fakeClient();
    await expect(client.begin(() => Promise.reject(new Error('refused')))).rejects.toThrow(
      'refused',
    );
    await wait();
    expect(state.checks).toBe(0);
  });

  it('says once that it cannot check, and keeps trying', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { state, write } = fakeClient({ error: new Error('permission denied') });
    for (let i = 0; i < 2; i++) {
      await write();
      await wait();
    }
    expect(state.checks).toBe(2);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it.each(['CONNECTION_ENDED', 'ECONNREFUSED', '57P01', '57P03'])(
    'says nothing about %s, when Postgres or the server is stopping',
    async (code) => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { write } = fakeClient({ error: Object.assign(new Error(code), { code }) });
      await write();
      await wait();
      expect(log).not.toHaveBeenCalled();
    },
  );
});
