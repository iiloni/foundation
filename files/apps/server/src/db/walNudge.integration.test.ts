import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { nudgeWalAfterCommits } from './walNudge';

const base = process.env.ACME_TEST_POSTGRES;

describe.skipIf(!base)('the WAL nudge against Postgres', () => {
  const name = `acme_wal_nudge_${randomUUID().replaceAll('-', '')}`;
  const url = (user?: string) => {
    const result = new URL(base!);
    result.pathname = name;
    if (user) {
      result.username = user;
      result.password = user;
    }
    return result.href;
  };
  let control: postgres.Sql;
  let admin: postgres.Sql;
  let sender: postgres.Sql;

  beforeAll(async () => {
    control = postgres(base!, { max: 1 });
    await control`CREATE DATABASE ${control(name)}`;
    // As an app's own role on a shared server: Postgres hides the WAL sender's position from it.
    await control.unsafe(`CREATE ROLE ${name} LOGIN REPLICATION PASSWORD '${name}'`);
    admin = postgres(url(), { max: 1 });
    await admin`CREATE TABLE things (id int)`;
    await admin`GRANT ALL ON things TO ${admin(name)}`;
    await admin`CREATE PUBLICATION alltables FOR ALL TABLES`;
    // Decodes to text, nudges included, so a test can count them.
    await admin`SELECT pg_create_logical_replication_slot(${name}, 'test_decoding')`;
    // Connects to replicate, as Electric does.
    sender = postgres(url(), { max: 1, publications: 'alltables' });
    await sender.subscribe('*', () => {});
  }, 60_000);

  afterAll(async () => {
    await sender?.end();
    await admin?.end();
    if (control) {
      // The replication client can finish closing before Postgres has ended its connection, and a
      // database with an active logical slot can't be dropped, even with FORCE.
      await vi.waitUntil(
        async () =>
          !(await control`SELECT FROM pg_replication_slots WHERE database = ${name} AND active`)
            .length,
        { timeout: 10_000 },
      );
      await control`SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = ${name}`;
      await control`DROP DATABASE IF EXISTS ${control(name)} WITH (FORCE)`;
      await control`DROP ROLE IF EXISTS ${control(name)}`;
      await control.end();
    }
  }, 60_000);

  const nudges = async () =>
    (
      await admin`SELECT data FROM pg_logical_slot_peek_changes(${name}, NULL, NULL)
        WHERE data LIKE '%prefix: acme_nudge%'`
    ).length;

  it('can check as a superuser', async () => {
    const log = vi.spyOn(console, 'error');
    const queries: string[] = [];
    const client = postgres(url(), { max: 1, debug: (_, query) => queries.push(query) });
    nudgeWalAfterCommits(client, 10);
    await client.begin((tx) => tx`INSERT INTO things VALUES (1)`);
    await vi.waitFor(() =>
      expect(queries).toContainEqual(expect.stringContaining('pg_stat_replication')),
    );
    await client.end();
    expect(log).not.toHaveBeenCalled();
  });

  it('wakes the WAL sender after a write as a role that may not see it', async () => {
    const log = vi.spyOn(console, 'error');
    const client = postgres(url(name), { max: 1 });
    nudgeWalAfterCommits(client, 10);
    const before = await nudges();
    await client.begin((tx) => tx`INSERT INTO things VALUES (2)`);
    await vi.waitFor(async () => expect(await nudges()).toBeGreaterThan(before));
    await client.end();
    expect(log).not.toHaveBeenCalled();
  });
});
