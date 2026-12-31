/**
 * Consent management types for the Open Foundry security layer.
 *
 * Implements consent management per spec Section 7.3.
 * Re-exports SPI interfaces and adds implementation-specific types.
 */

/**
 * The legitimate-relationship exemption for one type of person (Section 7.3.3): who has
 * this permission needs no recorded decision for this purpose. The NHS case is direct
 * care, under Section 251 of the NHS Act 2006.
 */
export interface ConsentExemption {
  purpose: string;
  /** As the permission rules name it. */
  permission: string;
  /** The type, as the permission rules name it. */
  resource: string;
}

/** Configuration for the consent manager. */
export interface ConsentManagerConfig {
  /** By the name of the object type. Without one, only what is recorded counts. */
  exemptions?: ReadonlyMap<string, ConsentExemption>;
}

/**
 * Result of applying consent filtering to a list query (Section 7.3.1).
 */
export interface ConsentFilterResult<T> {
  /** Items that passed consent filtering. */
  edges: T[];
  /** Count reflecting only consent-visible items. */
  totalCount: number;
}

/**
 * Result of applying consent check to a single-object query (Section 7.3.1).
 */
export interface SingleObjectConsentResult<T> {
  /** The object data (redacted to id-only if consent denied). */
  data: T;
  /** True if the object was restricted due to consent denial. */
  _consentRestricted: boolean;
}

/**
 * Error thrown when an action is denied due to consent (Section 7.3.2).
 */
export class ConsentError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ConsentError";
    this.code = code;
  }
}

/**
 * Interface for the consent record store.
 * Production implementations back this with a database;
 * tests use the in-memory implementation.
 */
export interface ConsentStore {
  /** Store a decision, within `txn` if the store can take part in it. */
  put(
    record: import("@openfoundry/spi").ConsentRecord & { subjectType: string },
    tenantId?: string,
    txn?: import("@openfoundry/spi").Transaction,
  ): Promise<void>;
  /** Retrieve all consent records for a subject. */
  getBySubject(subjectId: string, tenantId?: string): Promise<import("@openfoundry/spi").ConsentRecord[]>;
  /** Check if a subject has opted out (national data opt-out). */
  hasOptOut(subjectId: string, tenantId?: string): Promise<boolean>;
  /** Record a national data opt-out for a subject. */
  setOptOut(subjectId: string, optedOut: boolean, tenantId?: string): Promise<void>;
}
