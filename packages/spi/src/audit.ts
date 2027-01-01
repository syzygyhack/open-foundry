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
  /** What a read gave out, or an action used of what was there before, one entry for each object and link. */
  objects?: AuditedObject[];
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

/** Something that a read gave out, or that an action used. */
export interface AuditedObject {
  type: string;
  id: string;
  /** Missing where there was nothing of it but the ID: if it is withheld, has no links where somebody asked for them, is a group of an aggregate, or what an event is about. */
  version?: number;
  /** Shown as withheld, as somebody whom it is about does not consent. */
  withheld?: true;
  /** The ends of a link. */
  from?: { type: string; id: string };
  to?: { type: string; id: string };
  /** Everybody whom it is about, of the types whose consent counts. */
  about?: AuditedPerson[];
}

export interface AuditedPerson {
  type: string;
  /** Missing if there is nobody with the ID that is stored, which can be any text. */
  id?: string;
  purpose?: string;
  /**
   * What let the user in: a recorded consent, the exemption of the deployment, or emergency access. `despiteRefusal`: nobody was
   * asked, as the pack lets this action go on. Missing if this person withholds it.
   */
  ground?: 'consent' | 'exemption' | 'emergency' | 'despiteRefusal';
  /** Which one, if that is the ground. */
  emergencyAccess?: string;
}

/** Each person once, as an object can name them in a field and by a link too. Nothing for one that is about nobody. */
export function everybody(...about: (readonly AuditedPerson[] | undefined)[]): Pick<AuditedObject, 'about'> {
  const people = new Map(about.flatMap((some) => some ?? []).map((person) => [`${person.type}:${person.id}`, person]));
  return people.size > 0 ? { about: [...people.values()] } : {};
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
  /** Of a read: what was asked for. */
  kind?: 'object' | 'history' | 'links' | 'field' | 'list' | 'search' | 'aggregate' | 'export' | 'event';
  /** Names of the fields that the answer has of each object, as far as the reader may see them. */
  fields?: string[];
  /** The field whose links were followed. */
  field?: string;
  /** The ID of the event that a subscriber was given. */
  event?: string;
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
