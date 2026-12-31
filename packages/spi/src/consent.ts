/**
 * Consent management types (Section 7.3).
 */

import type { DateTime } from './scalars.js';
import type { Transaction } from './transaction.js';

/** What data is used for, such as `DIRECT_CARE` or `KYC`. Packs name the purposes that count. */
export type DataPurpose = string;

/** A person whose consent counts. Two types can have the same ID. */
export interface ConsentSubject {
  /** The name of the object type. */
  type: string;
  id: string;
}

export interface ConsentDecision {
  allowed: boolean;
  purpose: DataPurpose;
  basis: 'explicit_consent' | 'legitimate_interest' | 'legal_obligation' | 'vital_interest';
  restrictions?: FieldRestriction[];
}

/** A field-level restriction applied even when consent is granted. */
export interface FieldRestriction {
  objectType: string;
  field: string;
  reason: string;
}

export interface ConsentRecord {
  /** The name of the object type. Records of v0.4 do not have it. */
  subjectType?: string;
  subjectId: string;
  purpose: DataPurpose;
  decision: 'GRANT' | 'DENY';
  grantedAt: string;
  evidence?: string;
  /** The user who recorded it. Records of v0.4 do not have it. */
  recordedBy?: string;
}

export interface ConsentManager {
  checkConsent(subject: ConsentSubject, purpose: DataPurpose, requestor: string, tenantId?: string): Promise<ConsentDecision>;
  /** In the order given. */
  checkConsentBatch(subjects: readonly ConsentSubject[], purpose: DataPurpose, requestor: string, tenantId?: string): Promise<ConsentDecision[]>;
  /**
   * With `txn`, the record is part of that transaction if the store shares its
   * database: it is then rolled back with it, and needs no second connection.
   */
  recordConsent(
    subject: ConsentSubject,
    purpose: DataPurpose,
    decision: 'GRANT' | 'DENY',
    evidence?: string,
    tenantId?: string,
    txn?: Transaction,
    recordedBy?: string,
  ): Promise<void>;
  revokeConsent(subject: ConsentSubject, purpose: DataPurpose, reason: string, tenantId?: string): Promise<RevocationResult>;
  getConsentRecord(subject: ConsentSubject, tenantId?: string): Promise<ConsentRecord[]>;
}

/** Result of a consent revocation (Section 7.3.4). */
export interface RevocationResult {
  subjectId: string;
  purpose: DataPurpose;
  revokedAt: DateTime;
  /** Count of in-flight requests that may still use prior consent. */
  activeSessions: number;
  /** Active subscriptions closed due to revocation. */
  subscriptionsTerminated: number;
}
