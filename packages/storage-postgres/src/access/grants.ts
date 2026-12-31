/**
 * Who was given which relation to which object, for the permission checks in SQL. One row for each,
 * for as long as it holds; when it was given or taken away, and by whom, is in the audit.
 */

import type { Pool } from 'pg';
import type { Transaction } from '@openfoundry/spi';
import { resolveQueryable } from '../transactions/index.js';
import type { Queryable } from '../transactions/index.js';
import { pgTransactionOf } from '../transactions/spi-transactions.js';

export interface Grant {
  tenantId: string;
  /** The name of the object type, as in the schema. */
  objectType: string;
  objectId: string;
  relation: string;
  userId: string;
}

export class PostgresGrantStore {
  constructor(private readonly pool: Pool) {}

  /** Nothing changes if the user has it already. */
  async add(grant: Grant, grantedBy: string, txn: Transaction): Promise<void> {
    const { tenantId, objectType, objectId, relation, userId } = grant;
    const db = await this.locked(grant, txn);
    await db.query(
      `INSERT INTO "access"."grants" ("tenant_id", "object_type", "object_id", "relation", "user_id", "granted_by") VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
      [tenantId, objectType, objectId, relation, userId, grantedBy],
    );
  }

  async remove(grant: Grant, txn: Transaction): Promise<void> {
    const { tenantId, objectType, objectId, relation, userId } = grant;
    const db = await this.locked(grant, txn);
    await db.query(
      `DELETE FROM "access"."grants" WHERE "tenant_id" = $1 AND "object_type" = $2 AND "object_id" = $3 AND "relation" = $4 AND "user_id" = $5`,
      [tenantId, objectType, objectId, relation, userId],
    );
  }

  /**
   * On the connection of the transaction, as beside it a grant could stay without its audit record.
   * Until that ends, nobody else gives or takes the same grant: there may be no row yet that could be locked.
   */
  private async locked({ tenantId, objectType, objectId, relation, userId }: Grant, txn: Transaction): Promise<Queryable> {
    const db = resolveQueryable(this.pool, pgTransactionOf(this.pool, txn));
    await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('openfoundry.grant:' || $1, 0))`, [JSON.stringify([tenantId, objectType, objectId, relation, userId])]);
    return db;
  }
}
