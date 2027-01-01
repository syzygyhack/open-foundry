/**
 * Where decisions about consent are recorded: every one in "consent"."consent_records", and the last one for each
 * person and purpose in "access"."consent" too, which the permission checks read.
 */

import type { Pool } from 'pg';
import type { ConsentManager, ConsentSubject, DataPurpose, Transaction } from '@openfoundry/spi';
import { resolveQueryable } from '../transactions/index.js';
import { pgTransactionOf } from '../transactions/spi-transactions.js';

export class PostgresConsentStore implements ConsentManager {
  constructor(private readonly pool: Pool) {}

  /**
   * As part of `txn`: it then commits or rolls back with the rest of the action.
   *
   * The current decision is written first: its row is locked until the end, so of two
   * decisions at the same time the later one is the last in both tables.
   */
  async recordConsent(
    { type, id }: ConsentSubject, purpose: DataPurpose, decision: 'GRANT' | 'DENY', evidence: string | undefined, tenantId: string, txn: Transaction, recordedBy: string,
  ): Promise<void> {
    await resolveQueryable(this.pool, pgTransactionOf(this.pool, txn)).query(
      `WITH now AS (
        INSERT INTO "access"."consent" ("tenant_id", "subject_type", "subject_id", "purpose", "decision", "recorded_by", "recorded_at")
        VALUES ($1, $6, $2, $3, CASE $4 WHEN 'GRANT' THEN 'granted' ELSE 'refused' END, $7, clock_timestamp())
        ON CONFLICT ("tenant_id", "subject_type", "subject_id", "purpose")
          DO UPDATE SET "decision" = excluded."decision", "recorded_by" = excluded."recorded_by", "recorded_at" = excluded."recorded_at"
        RETURNING "recorded_at")
       INSERT INTO "consent"."consent_records"
        ("tenant_id", "subject_id", "purpose", "decision", "granted_at", "evidence", "subject_type", "recorded_by")
       SELECT $1, $2, $3, $4, "recorded_at", $5, $6, $7 FROM now`,
      [tenantId, id, purpose, decision, evidence ?? null, type, recordedBy],
    );
  }
}
