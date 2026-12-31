/**
 * Consent management service (Section 7.3).
 *
 * Implements the ConsentManager interface from SPI with:
 * - Consent check with direct care exemption (Section 7.3.3)
 * - Consent recording with evidence tracking
 * - Query pipeline integration: EXCLUDE mode for lists, _consentRestricted for singles (Section 7.3.1)
 * - Action pipeline integration: CONSENT_DENIED error (Section 7.3.2)
 */

import { getTracer, withSpan } from "@openfoundry/observability";
import type {
  ConsentDecision,
  ConsentManager,
  ConsentRecord,
  ConsentSubject,
  DataPurpose,
  RevocationResult,
  Transaction,
} from "@openfoundry/spi";

import type { AuthorizationService } from "../authz/authorization-service.js";

import type {
  ConsentExemption,
  ConsentFilterResult,
  ConsentManagerConfig,
  ConsentStore,
  SingleObjectConsentResult,
} from "./types.js";
import { ConsentError } from "./types.js";

const tracer = getTracer("security", "consent");

/**
 * Consent management service implementing Section 7.3.
 *
 * Usage:
 * ```ts
 * const consent = new ConsentService(store, authz, {});
 * const decision = await consent.checkConsent({ type: "Patient", id: "123" }, "DIRECT_CARE", "user:dr-smith", "tenant-1");
 * ```
 */
export class ConsentService implements ConsentManager {
  private readonly store: ConsentStore;
  private readonly authz: AuthorizationService;
  private readonly config: ConsentManagerConfig;

  constructor(
    store: ConsentStore,
    authz: AuthorizationService,
    config: ConsentManagerConfig = {},
  ) {
    this.store = store;
    this.authz = authz;
    this.config = config;
  }

  /**
   * Check whether access to a subject's data is consented for a given purpose.
   *
   * Evaluation order:
   * 1. Legitimate-relationship exemption (Section 7.3.3), if there is one for the type
   *    and purpose. If the relationship exists and the subject has not opted out,
   *    consent is presumed.
   * 2. Explicit consent record — look up the most recent consent record for the
   *    (subject, purpose) pair.
   * 3. Default deny — if no record found, consent is not given.
   */
  async checkConsent(
    subject: ConsentSubject,
    purpose: DataPurpose,
    requestor: string,
    tenantId?: string,
  ): Promise<ConsentDecision> {
    return withSpan(tracer, "consent.check", {}, async () => {
      // 1. Legitimate-relationship exemption (Section 7.3.3), for the purpose that the
      // pack names for people of this type.
      const exemption = this.config.exemptions?.get(subject.type);
      if (exemption?.purpose === purpose) {
        const decision = await this.evaluateExemption(exemption, subject, requestor, tenantId);
        if (decision) {
          return decision;
        }
      }

      // 2. Look up explicit consent record
      // Records are returned in insertion order (MemoryConsentStore: array order;
      // PostgresConsentStore: ORDER BY seq ASC). We reverse so the last matching
      // record is the most recent decision.
      const records = await this.store.getBySubject(subject.id, tenantId);
      const matching = records
        .filter(r => r.purpose === purpose)
        .reverse();

      if (matching.length > 0) {
        const latest = matching[0]!;
        return {
          allowed: latest.decision === "GRANT",
          purpose,
          basis: "explicit_consent" as const,
        };
      }

      // 3. Default deny
      return {
        allowed: false,
        purpose,
        basis: "explicit_consent" as const,
      };
    });
  }

  /**
   * Record a consent decision for a subject and purpose.
   */
  async recordConsent(
    subject: ConsentSubject,
    purpose: DataPurpose,
    decision: "GRANT" | "DENY",
    evidence?: string,
    tenantId?: string,
    txn?: Transaction,
    recordedBy?: string,
  ): Promise<void> {
    return withSpan(tracer, "consent.record", {}, async () => {
      const record = {
        subjectType: subject.type,
        subjectId: subject.id,
        purpose,
        decision,
        grantedAt: new Date().toISOString(),
        evidence,
        recordedBy,
      };
      await this.store.put(record, tenantId, txn);
    });
  }

  /**
   * Batch consent check for multiple subjects (Section 7.3.4).
   */
  async checkConsentBatch(
    subjects: readonly ConsentSubject[],
    purpose: DataPurpose,
    requestor: string,
    tenantId?: string,
  ): Promise<ConsentDecision[]> {
    return withSpan(tracer, "consent.checkBatch", {}, () => (
      Promise.all(subjects.map((subject) => this.checkConsent(subject, purpose, requestor, tenantId)))
    ));
  }

  /**
   * Revoke consent for a subject and purpose (Section 7.3.4).
   *
   * Records a DENY decision and returns a RevocationResult with
   * metadata about the revocation's impact.
   */
  async revokeConsent(
    subject: ConsentSubject,
    purpose: DataPurpose,
    reason: string,
    tenantId?: string,
  ): Promise<RevocationResult> {
    return withSpan(tracer, "consent.revoke", {}, async () => {
      await this.recordConsent(subject, purpose, "DENY", reason, tenantId);
      return {
        subjectId: subject.id,
        purpose,
        revokedAt: new Date().toISOString(),
        activeSessions: 0,
        subscriptionsTerminated: 0,
      };
    });
  }

  /**
   * Retrieve all consent records for a subject.
   */
  async getConsentRecord(subject: ConsentSubject, tenantId?: string): Promise<ConsentRecord[]> {
    return withSpan(tracer, "consent.getRecord", {}, async () => {
      return this.store.getBySubject(subject.id, tenantId);
    });
  }

  // ---------------------------------------------------------------------------
  // Query pipeline integration (Section 7.3.1)
  // ---------------------------------------------------------------------------

  /**
   * Filter a list of items by consent — EXCLUDE mode.
   *
   * Non-consented subjects are fully excluded from results:
   * - Excluded from edges
   * - totalCount reflects only visible items
   * - Prevents information leakage through counts, ordering gaps, or cursor positions
   *
   * @param items - The full list of items (already authorized via ReBAC)
   * @param getSubject - Whose consent an item needs
   * @param purpose - The data purpose for this query
   * @param requestor - The requesting user identifier
   * @param tenantId - Optional tenant scope for multi-tenant deployments
   * @returns Filtered items and consent-aware totalCount
   */
  async filterList<T>(
    items: T[],
    getSubject: (item: T) => ConsentSubject,
    purpose: DataPurpose,
    requestor: string,
    tenantId?: string,
  ): Promise<ConsentFilterResult<T>> {
    return withSpan(tracer, "consent.filterList", {}, async () => {
      // Batch consent check for all items
      const results = await Promise.all(
        items.map(async (item) => {
          const decision = await this.checkConsent(getSubject(item), purpose, requestor, tenantId);
          return { item, allowed: decision.allowed };
        }),
      );

      const edges = results
        .filter(r => r.allowed)
        .map(r => r.item);

      return {
        edges,
        totalCount: edges.length,
      };
    });
  }

  /**
   * Apply consent check to a single-object query (Section 7.3.1).
   *
   * If consent is denied, returns the object with _consentRestricted: true.
   * The caller should redact all fields except the primary key.
   *
   * @param item - The object to check
   * @param subject - The data subject
   * @param purpose - The data purpose
   * @param requestor - The requesting user
   * @param tenantId - Optional tenant scope for multi-tenant deployments
   * @returns The object with consent restriction status
   */
  async checkSingleObject<T>(
    item: T,
    subject: ConsentSubject,
    purpose: DataPurpose,
    requestor: string,
    tenantId?: string,
  ): Promise<SingleObjectConsentResult<T>> {
    return withSpan(tracer, "consent.checkSingle", {}, async () => {
      const decision = await this.checkConsent(subject, purpose, requestor, tenantId);
      return {
        data: item,
        _consentRestricted: !decision.allowed,
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Action pipeline integration (Section 7.3.2)
  // ---------------------------------------------------------------------------

  /**
   * Guard an action execution with consent check.
   *
   * If consent is denied for the subject and purpose, throws a ConsentError
   * with code CONSENT_DENIED, preventing action execution.
   *
   * @param subject - The data subject
   * @param purpose - The data purpose for this action
   * @param requestor - The requesting user
   * @param tenantId - Optional tenant scope for multi-tenant deployments
   * @throws ConsentError with code CONSENT_DENIED if consent is denied
   */
  async guardAction(
    subject: ConsentSubject,
    purpose: DataPurpose,
    requestor: string,
    tenantId?: string,
  ): Promise<void> {
    return withSpan(tracer, "consent.guardAction", {}, async () => {
      const decision = await this.checkConsent(subject, purpose, requestor, tenantId);
      if (!decision.allowed) {
        throw new ConsentError(
          "CONSENT_DENIED",
          `Consent denied for subject ${subject.id} with purpose ${purpose}`,
        );
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /**
   * Whether the exemption lets the requestor in without a recorded decision: they have
   * its permission on the subject, who has not opted out. Null if it does not apply.
   */
  private async evaluateExemption(
    exemption: ConsentExemption,
    subject: ConsentSubject,
    requestor: string,
    tenantId?: string,
  ): Promise<ConsentDecision | null> {
    const user = requestor.includes(':') ? requestor : `user:${requestor}`;
    if (!(await this.authz.check(user, exemption.permission, `${exemption.resource}:${subject.id}`))) return null;
    if (await this.store.hasOptOut(subject.id, tenantId)) return null;
    return { allowed: true, purpose: exemption.purpose, basis: "legitimate_interest" as const };
  }
}
