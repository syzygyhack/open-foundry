/** PostgreSQL cuts its connections when it restarts or fails over. Whoever has one open has to live on. Set PG_TEST_URL or this is skipped. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PostgresStorageProvider } from '../postgres-storage-provider.js';
import { pgTransactionOf } from '../transactions/spi-transactions.js';

const PG_TEST_URL = process.env['PG_TEST_URL'];

describe.skipIf(!PG_TEST_URL)('a connection that the database cuts', () => {
  const url = new URL(PG_TEST_URL ?? 'postgresql://localhost');
  const open = () => new PostgresStorageProvider({
    host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1),
    user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), maxPoolSize: 1,
  });
  let provider: PostgresStorageProvider;
  let other: PostgresStorageProvider;
  const uncaught: unknown[] = [];
  const note = (err: unknown) => { uncaught.push(err); };
  let before: NodeJS.UncaughtExceptionListener[];

  beforeEach(() => {
    [provider, other] = [open(), open()];
    uncaught.length = 0;
    // In the gateway an exception that nobody catches ends the process.
    before = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    process.on('uncaughtException', note);
  });
  afterEach(async () => {
    process.removeListener('uncaughtException', note);
    for (const listener of before) process.on('uncaughtException', listener);
    await Promise.all([provider.close(), other.close()]);
  });

  const cut = async (pid: number) => {
    await other.pool.query('SELECT pg_terminate_backend($1)', [pid]);
    await new Promise((done) => { setTimeout(done, 200); });
  };
  const PID = 'SELECT pg_backend_pid() pid';

  it('is replaced if it was idle', async () => {
    const { rows } = await provider.pool.query<{ pid: number }>(PID);
    await cut(rows[0]!.pid);
    expect(uncaught).toEqual([]);
    expect((await provider.pool.query<{ pid: number }>(PID)).rows[0]!.pid).not.toBe(rows[0]!.pid);
  });

  it('fails its transaction, and is replaced after it', async () => {
    const txn = await provider.beginTransaction({ tenantId: 't', actorId: 'a' });
    await cut((await pgTransactionOf(provider.pool, txn)!.client.query<{ pid: number }>(PID)).rows[0]!.pid);
    expect(uncaught).toEqual([]);
    await expect(txn.commit()).rejects.toThrow();
    expect((await provider.pool.query('SELECT 1 one')).rows).toEqual([{ one: 1 }]);
  });
});
