/** Which seeds each tenant has had, whatever became of what they made. */

import type { Pool } from 'pg';
import type { Transaction } from '@openfoundry/spi';
import { resolveQueryable, withTransaction } from '../transactions/index.js';
import { pgTransactionOf } from '../transactions/spi-transactions.js';

export class PostgresAppliedSeeds {
  constructor(private readonly pool: Pool) {}

  /** Each seed with the ID of the object, or null for a link. */
  async of(tenantId: string): Promise<Map<string, string | null>> {
    if (!(await this.pool.query<{ there: boolean }>("SELECT to_regclass('public._applied_seeds') IS NOT NULL there")).rows[0]!.there) {
      // One gateway at a time: two that make a table at once get in each other's way.
      await withTransaction(this.pool, undefined, async (q) => {
        await q.query('SELECT pg_advisory_xact_lock($1)', [0x4F46]);
        await q.query('CREATE TABLE IF NOT EXISTS public._applied_seeds (tenant_id TEXT NOT NULL, seed TEXT NOT NULL, object_id TEXT, applied_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (tenant_id, seed), UNIQUE (tenant_id, object_id))');
      });
    }
    const { rows } = await this.pool.query<{ seed: string; object_id: string | null }>('SELECT seed, object_id FROM public._applied_seeds WHERE tenant_id = $1', [tenantId]);
    return new Map(rows.map((row) => [row.seed, row.object_id]));
  }

  /** Fails if the seed is known, so that a transaction which has made it again is rolled back, or if the object is that of another seed. */
  async remember(tenantId: string, seed: string, objectId: string | null, txn?: Transaction): Promise<void> {
    await resolveQueryable(this.pool, pgTransactionOf(this.pool, txn)).query('INSERT INTO public._applied_seeds (tenant_id, seed, object_id) VALUES ($1, $2, $3)', [tenantId, seed, objectId]);
  }
}
