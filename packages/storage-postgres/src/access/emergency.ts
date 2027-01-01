/**
 * Emergency access: for an hour the decision of one person about their consent does not count for one user. It gives
 * no permission. Each stays as a record; only an erasure takes it away.
 */

import type { Pool } from 'pg';
import { newId } from '@openfoundry/spi';
import type { ConsentSubject, Transaction } from '@openfoundry/spi';
import { resolveQueryable } from '../transactions/index.js';
import type { Queryable } from '../transactions/index.js';
import { pgTransactionOf } from '../transactions/spi-transactions.js';
import type { Caller } from './postgres-access.js';

/** By the clock, as `now()` is when the transaction began, before it waited for the lock. */
const IS_OPEN = `"ended_at" IS NULL AND "expires_at" > clock_timestamp()`;

/** Within `PostgresAccess.change`, whose lock keeps opening and ending apart. */
export class PostgresEmergencyStore {
  constructor(private readonly pool: Pool) {}

  /** Who opens it has to have the permission that the pack names: see `PostgresAccess.permits`. */
  async open({ tenantId, userId }: Caller, subject: ConsentSubject, purpose: string, reason: string, txn: Transaction): Promise<{ id: string; expiresAt: string }> {
    const id = newId();
    const { rows } = await this.db(txn).query<{ expires_at: Date }>(
      `INSERT INTO "access"."emergency" ("id", "tenant_id", "user_id", "subject_type", "subject_id", "purpose", "reason", "expires_at")
       VALUES ($1, $2, $3, $4, $5, $6, $7, now() + interval '1 hour') RETURNING "expires_at"`,
      [id, tenantId, userId, subject.type, subject.id, purpose, reason],
    );
    return { id, expiresAt: new Date(rows[0]!.expires_at).toISOString() };
  }

  /**
   * Ends all that the user has open to the person whom this one is for, as it may have been opened twice. Gives those that
   * it ended, each with its purpose: none if this one has ended already, since a late repeat must not take a new one away. Undefined if the user has no such access.
   */
  async end({ tenantId, userId }: Caller, id: string, txn: Transaction): Promise<{ subject: ConsentSubject; ended: { id: string; purpose: string }[] } | undefined> {
    const db = this.db(txn);
    const { rows: [found] } = await db.query<{ subject_type: string; subject_id: string; open: boolean }>(
      `SELECT "subject_type", "subject_id", ${IS_OPEN} AS "open" FROM "access"."emergency" WHERE "id" = $1 AND "tenant_id" = $2 AND "user_id" = $3`, [id, tenantId, userId]);
    if (!found) return undefined;
    const { rows } = !found.open ? { rows: [] } : await db.query<{ id: string; purpose: string }>(
      `UPDATE "access"."emergency" SET "ended_at" = now() WHERE "tenant_id" = $1 AND "user_id" = $2 AND "subject_type" = $3 AND "subject_id" = $4 AND ${IS_OPEN} RETURNING "id", "purpose"`,
      [tenantId, userId, found.subject_type, found.subject_id]);
    return { subject: { type: found.subject_type, id: found.subject_id }, ended: rows };
  }

  /** On the connection of the transaction, as beside it an access could stay without its audit record. */
  private db(txn: Transaction): Queryable {
    return resolveQueryable(this.pool, pgTransactionOf(this.pool, txn));
  }
}
