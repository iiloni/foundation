import type { Sql } from 'postgres';

/** Long enough for the WAL sender to have gone to sleep, short enough that nobody notices. */
export const WAL_NUDGE_MS = 250;

/** What a query fails with while the pool closes or Postgres restarts. The next check finds out. */
const isConnectionError = (error: unknown) =>
  error instanceof Error &&
  'code' in error &&
  /^(CONNECTION_|CONNECT_TIMEOUT|ECONN|EPIPE|57P0)/.test(String(error.code));

/**
 * Checks shortly after each transaction that Postgres is sending it to Electric, and wakes it
 * with an empty commit if not.
 *
 * Postgres 16 and later can miss the wakeup for a commit that lands just as its WAL sender, the
 * process that feeds Electric, goes to sleep. On a quiet server nothing wakes it again for up to
 * 20 seconds. Until then no shape gets the change, and a client's outbox holds everything queued
 * behind it. It was found when a rename waited more than five seconds to be sent, because the row
 * created just before it had not streamed back. Any later commit wakes the process, and it then
 * sends what it missed.
 *
 * Only `begin` is covered, so write synced tables in a transaction, single statements too.
 *
 * Fixed upstream in postgres/postgres@212624da5b. Remove this once every supported Postgres is a
 * release that has it; 17.12 and 18.7 do not.
 */
export function nudgeWalAfterCommits(client: Sql, delay = WAL_NUDGE_MS) {
  const begin = client.begin.bind(client) as (...args: unknown[]) => Promise<unknown>;
  let timer: NodeJS.Timeout | undefined;
  let again = false;
  let warned = false;
  // Only for a role that may not see how far the WAL sender is; see `isBehind`.
  let lastSnapshot: string | undefined;
  let followUp = false;

  const snapshot = async () =>
    (await client`SELECT pg_current_snapshot()::text AS snapshot`)[0]?.snapshot as string;

  /**
   * Postgres shows a WAL sender's position only to superusers and `pg_read_all_stats`. For any
   * other role, such as an app's own on a shared server, `behind` is null, and this goes by whether
   * anything was written since the last check. It then says so once more, for a commit that the
   * first nudge came too soon after. Reads and an idle server write nothing.
   */
  async function isBehind() {
    const [sender] = await client`
      SELECT count(*)::int AS senders, bool_or(sent_lsn < pg_current_wal_flush_lsn()) AS behind
      FROM pg_stat_replication JOIN pg_stat_activity USING (pid)
      WHERE datname = current_database()`;
    if (!sender?.senders) return false;
    if (sender.behind !== null) return sender.behind as boolean;
    const wrote = (await snapshot()) !== lastSnapshot;
    const nudge = wrote || followUp;
    followUp = wrote;
    return nudge;
  }

  async function check() {
    timer = undefined;
    if (again) schedule();
    try {
      if (await isBehind()) {
        // The message goes to the WAL and to no table, so Electric has nothing to stream for it.
        await client`SELECT pg_logical_emit_message(true, 'acme_nudge', '')`;
        lastSnapshot = await snapshot();
      }
      warned = false;
    } catch (error) {
      if (warned || isConnectionError(error)) return;
      warned = true;
      console.error('Could not check that Postgres is sending changes to Electric.', error);
    }
  }

  function schedule() {
    again = false;
    timer = setTimeout(check, delay).unref();
  }

  client.begin = (async (...args: unknown[]) => {
    const result = await begin(...args);
    // Never put off a check that is due: a transaction that only read wakes nobody. One more
    // follows it, for a commit too recent for that check to help.
    if (timer) again = true;
    else schedule();
    return result;
  }) as typeof client.begin;
}
