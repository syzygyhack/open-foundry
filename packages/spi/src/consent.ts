/**
 * Consent management types (Section 7.3).
 */

import type { Transaction } from './transaction.js';

/** What data is used for, such as `DIRECT_CARE` or `KYC`. Packs name the purposes that count. */
export type DataPurpose = string;

/** A person whose consent counts. Two types can have the same ID. */
export interface ConsentSubject {
  /** The name of the object type. */
  type: string;
  id: string;
}

/** Records what somebody decided. Whether they consent is part of the permission checks. */
export interface ConsentManager {
  /** Part of `txn`, and rolled back with it. */
  recordConsent(
    subject: ConsentSubject,
    purpose: DataPurpose,
    decision: 'GRANT' | 'DENY',
    evidence: string | undefined,
    tenantId: string,
    txn: Transaction,
    recordedBy: string,
  ): Promise<void>;
}
