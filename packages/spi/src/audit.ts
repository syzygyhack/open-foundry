/**
 * Audit record types (Section 7.2).
 */

import type { DateTime } from './scalars.js';

export interface AuditRecord {
  id: string;
  timestamp: DateTime;
  traceId: string;
  /** Every new record has it. Of an old one it is only there if it is certain. */
  tenantId?: string;
  actor: AuditActor;
  operation: AuditOperation;
  /** Whose action it was. */
  pack?: { name: string; version: string };
  /** What an action has written, one entry for each object and link. */
  changes?: AuditChange[];
  /** Why it was refused or failed, as the caller got it. */
  code?: string;
  detail: AuditDetail;
}

/** Names of fields and never a value. What a field held is in the history, by the version. */
export interface AuditChange {
  type: string;
  id: string;
  change: 'created' | 'updated' | 'deleted';
  /** Null for something new. */
  before: number | null;
  /** Null if nothing remains of it. */
  after: number | null;
  fields: string[];
  /** The ends of a link. */
  from?: { type: string; id: string };
  to?: { type: string; id: string };
}

export interface AuditActor {
  type: 'user' | 'system' | 'connector';
  id: string;
  roles: string[];
  ip?: string;
}

export interface AuditOperation {
  type: 'read' | 'create' | 'update' | 'delete' | 'action' | 'query' | 'link' | 'unlink';
  objectType?: string;
  objectId?: string;
  actionType?: string;
  actionId?: string;
}

/** No values, evidence, or texts of errors and refusals. Records of v0.4 have those, as `before`, `after` and `denialReason`. */
export interface AuditDetail {
  result?: 'success' | 'denied' | 'error';
  /** What a check of consent came to. */
  consentDecision?: 'granted' | 'denied' | 'not_required';
  /** Of a grant: who got what. */
  subject?: string;
  relation?: string;
  /** Of a consent that was recorded, and of emergency access. */
  subjectType?: string;
  purpose?: string;
  decision?: string;
  /** The ID of an emergency access that was opened or ended. */
  emergencyAccess?: string;
  /** Consents that an action recorded. */
  consent?: { subjectType: string; subject: string; purpose: string; decision: string }[];
}

// ---------------------------------------------------------------------------
// Audit Query API (Section 7.2.1)
// ---------------------------------------------------------------------------

export interface AuditStore {
  queryAuditRecords(filter: AuditFilter, options?: AuditQueryOptions): Promise<AuditPage>;
  getAuditRecord(id: string): Promise<AuditRecord | null>;
  getAuditTrail(objectType: string, objectId: string, options?: AuditQueryOptions): Promise<AuditPage>;
}

export interface AuditFilter {
  actorId?: string;
  actorType?: 'user' | 'system' | 'connector';
  operationType?: ('read' | 'create' | 'update' | 'delete' | 'action' | 'query' | 'link' | 'unlink')[];
  objectType?: string;
  objectId?: string;
  actionType?: string;
  result?: 'success' | 'denied' | 'error';
  timeRange?: { from: DateTime; to: DateTime };
  traceId?: string;
}

export interface AuditQueryOptions {
  limit?: number;
  offset?: number;
  orderBy?: { field: 'timestamp'; direction: 'asc' | 'desc' };
}

export interface AuditPage {
  records: AuditRecord[];
  totalCount: number;
  hasMore: boolean;
}
