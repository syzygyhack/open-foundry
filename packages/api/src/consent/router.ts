/**
 * Consent-record API — v0.2.0 Epic A2.
 *
 * Governed surface to record a consent decision, replacing the documented
 * footgun where integrators INSERT GRANT rows directly into
 * `consent.consent_records`. Wraps `ConsentService.recordConsent` (a raw
 * `store.put` with no auth/audit) with a granter-role gate and an audit record
 * per write (and per denial).
 *
 * NOTE: this does not change the relationship exemption that a pack can name for its
 * data subjects: a first admission still needs a recorded decision, or a relation to
 * the patient that was there before.
 */

import type { ERROR_CODES } from '@openfoundry/spi';
import type { ConsentSubject } from '@openfoundry/spi';
import type { ApiDependencies, ResolverContext } from '../graphql/types.js';
import type { RestRoute, RestRequest, RestResponse } from '../rest/types.js';
import { createRestErrorResponse } from '../rest/errors.js';

/**
 * Generic default roles permitted to record consent. `admin` is the universal
 * platform role; deployments broaden this via deps.consentRecorderRoles
 * (env CONSENT_RECORDER_ROLES) rather than hardcoding domain-specific roles
 * (an NHS deployment adds nurse_in_charge / clinician).
 */
export const DEFAULT_CONSENT_RECORDER_ROLES = ['admin'] as const;

export interface ConsentChangeResult {
  ok: boolean;
  code?: keyof typeof ERROR_CODES;
  category?: 'validation' | 'authorization' | 'system';
  message?: string;
  data?: Record<string, unknown>;
}

interface ConsentBody {
  subject?: string;
  subjectType?: string;
  purpose?: string;
  decision?: string;
  evidence?: string;
}

function callerCanRecord(roles: string[], recorderRoles: readonly string[]): boolean {
  return roles.some((r) => recorderRoles.includes(r));
}

/**
 * Core consent-record logic shared by REST and GraphQL: validate → authorize
 * (recorder role) → record → audit.
 */
export async function applyConsentRecord(
  deps: ApiDependencies,
  body: unknown,
  actor: { id: string; roles: string[] },
  tenantId: string,
  traceId: string | undefined,
): Promise<ConsentChangeResult> {
  const b = (body ?? {}) as ConsentBody;
  const recorderRoles = deps.consentRecorderRoles ?? DEFAULT_CONSENT_RECORDER_ROLES;
  const refuse = (code: keyof typeof ERROR_CODES, message: string): ConsentChangeResult => ({ ok: false, code, category: 'validation', message });

  const id = typeof b.subject === 'string' ? b.subject.trim() : '';
  if (!id) return refuse('VALIDATION_ERROR', 'Missing required field: subject');
  const types = [...deps.dataSubjects.keys()];
  if (types.length === 0) return refuse('NO_CONSENT_SUBJECTS', 'No loaded pack names anybody whose consent counts.');
  // With one type nobody has to say which.
  const type = b.subjectType ?? (types.length === 1 ? types[0]! : undefined);
  if (type === undefined || !deps.dataSubjects.has(type)) {
    return refuse('INVALID_SUBJECT_TYPE', `${type === undefined ? 'Missing required field: subjectType' : `Unknown subject type '${String(type)}'`}. Valid: ${types.join(', ')}.`);
  }
  const subject: ConsentSubject = { type, id };
  const purpose = (b.purpose ?? deps.dataSubjects.get(type)!.purpose).toString();
  if (!deps.consentPurposes.includes(purpose)) return refuse('INVALID_PURPOSE', `Unknown purpose '${purpose}'. Valid: ${deps.consentPurposes.join(', ')}.`);
  // Left out, it was once taken for a GRANT.
  const decision = typeof b.decision === 'string' ? b.decision.trim().toUpperCase() : '';
  if (!decision) return refuse('VALIDATION_ERROR', 'Missing required field: decision. It is GRANT or DENY.');
  if (decision !== 'GRANT' && decision !== 'DENY') return refuse('INVALID_DECISION', `Decision must be GRANT or DENY (got '${decision}').`);
  const evidence = typeof b.evidence === 'string' ? b.evidence : undefined;

  const auditActor = { type: 'user' as const, id: actor.id, roles: actor.roles };
  // The audited object is the consent record itself (keyed by data-subject id),
  // not a domain object — keep this pack-agnostic so non-NHS consent subjects
  // (e.g. an AML Customer) are not mislabelled as 'patient' in the audit trail.
  const auditOp = { type: 'update' as const, objectType: 'consent', objectId: id };

  if (!callerCanRecord(actor.roles, recorderRoles)) {
    await deps.auditWriter?.write({
      actor: auditActor, operation: auditOp,
      detail: { result: 'denied', denialReason: `Caller lacks a consent-recorder role (${recorderRoles.join('/')})`, after: { subjectType: type, purpose, decision } },
      traceId,
    });
    return { ok: false, code: 'FORBIDDEN', category: 'authorization', message: `Not permitted to record consent (requires one of: ${recorderRoles.join(', ')}).` };
  }

  if (!deps.consentService) {
    return { ok: false, code: 'CONSENT_NOT_CONFIGURED', category: 'system', message: 'Consent service is not configured.' };
  }

  try {
    await deps.consentService.recordConsent(subject, purpose, decision, evidence, tenantId);
    await deps.auditWriter?.write({
      actor: auditActor, operation: auditOp,
      detail: { result: 'success', consentDecision: decision === 'GRANT' ? 'granted' : 'denied', after: { subjectType: type, purpose, decision, evidence } },
      traceId,
    });
    return { ok: true, data: { subject: id, purpose, decision, recorded: true } };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Consent write failed';
    await deps.auditWriter?.write({
      actor: auditActor, operation: auditOp,
      detail: { result: 'error', denialReason: message, after: { subjectType: type, purpose, decision } },
      traceId,
    });
    // The audit keeps the store's message; the caller gets a generic one (a
    // connection error names hosts and ports).
    return { ok: false, code: 'CONSENT_WRITE_FAILED', category: 'system', message: 'Consent write failed' };
  }
}

/** Build the consent-record REST route (thin adapter over the core). */
export function generateConsentRoutes(deps: ApiDependencies): RestRoute[] {
  const handler = async (req: RestRequest, ctx: ResolverContext): Promise<RestResponse> => {
    const r = await applyConsentRecord(
      deps, req.body,
      { id: ctx.user.id, roles: ctx.user.roles }, ctx.requestContext.tenantId, ctx.requestContext.traceId,
    );
    if (!r.ok) {
      return createRestErrorResponse({
        code: r.code!, category: r.category!, message: r.message!,
        retryable: r.category === 'system', traceId: ctx.requestContext.traceId,
      });
    }
    return { status: 200, body: { data: r.data! } };
  };
  return [{ method: 'POST', pattern: '/api/v1/consent', handler }];
}
