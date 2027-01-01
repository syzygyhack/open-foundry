/**
 * Emergency access to a person who refused: for an hour their decision does not count for the one who opens it. Only
 * with the permission that the pack names for it, and with a reason. Opening, ending and every refusal are audited,
 * and nothing is opened or ended if that cannot be stored.
 */

import type { ERROR_CODES, ErrorCategory, Transaction } from '@openfoundry/spi';
import type { ApiDependencies, ResolverContext } from '../graphql/types.js';
import { logger } from '../logger.js';
import { createRestErrorResponse } from '../rest/errors.js';
import type { RestRequest, RestResponse, RestRoute } from '../rest/types.js';
import { auditFailure } from '../together.js';

const LONGEST_REASON = 1000;

export interface EmergencyAccess {
  id: string;
  subjectType: string;
  subject: string;
  purpose: string;
  expiresAt: string;
}
interface Refused { ok: false; code: keyof typeof ERROR_CODES; category: ErrorCategory; message: string }
type Result<T> = { ok: true; data: T } | Refused;
type Request = Pick<ResolverContext, 'user' | 'requestContext'>;

/** Writes what was done, or refused, to the audit. The reason is only kept with the access itself. */
function auditOf({ auditWriter }: ApiDependencies, { user, requestContext: { tenantId, traceId } }: Request, type: 'create' | 'update') {
  return (about: { subjectType?: string; subject?: string; purpose?: string; emergencyAccess?: string }, result: 'success' | 'denied' | 'error', code?: string, txn?: Transaction) => {
    const { subject, ...detail } = about;
    return auditWriter.write({
      tenantId,
      actor: { type: 'user', id: user.id, roles: user.roles },
      operation: { type, objectType: 'emergency_access', ...(subject !== undefined && { objectId: subject }) },
      ...(code !== undefined && { code }),
      detail: { result, ...detail },
      traceId,
    }, txn);
  };
}

/** The log has the reason of a failure; the caller gets a general one, as an error of the database names hosts and ports. */
function failed(err: unknown, traceId: string | undefined): Refused {
  logger.error({ err, traceId }, 'Emergency access could not be written');
  return { ok: false, code: 'EMERGENCY_ACCESS_WRITE_FAILED', category: 'system', message: 'Emergency access could not be written' };
}

export async function openEmergencyAccess(deps: ApiDependencies, input: unknown, request: Request): Promise<Result<EmergencyAccess>> {
  const { user, requestContext: { tenantId, traceId } } = request;
  const given = (input ?? {}) as Record<string, unknown>;
  const invalid = (code: 'VALIDATION_ERROR' | 'INVALID_SUBJECT_TYPE', message: string): Refused => ({ ok: false, code, category: 'validation', message });

  const subject = typeof given['subject'] === 'string' ? given['subject'].trim() : '';
  if (!subject) return invalid('VALIDATION_ERROR', 'Missing required field: subject');
  const reason = typeof given['reason'] === 'string' ? given['reason'].trim() : '';
  if (!reason) return invalid('VALIDATION_ERROR', 'Missing required field: reason');
  // In characters, as OpenAPI counts them.
  if ([...reason].length > LONGEST_REASON) return invalid('VALIDATION_ERROR', `"reason" can have at most ${LONGEST_REASON} characters`);
  const types = [...deps.dataSubjects].flatMap(([type, { emergencyAccess }]) => (emergencyAccess === undefined ? [] : [type]));
  // With one type nobody has to say which.
  const subjectType = given['subjectType'] ?? (types.length === 1 ? types[0] : undefined);
  const definition = typeof subjectType === 'string' ? deps.dataSubjects.get(subjectType) : undefined;
  if (definition?.emergencyAccess === undefined) {
    return invalid('INVALID_SUBJECT_TYPE', types.length === 0 ? 'No loaded pack names a permission for emergency access' : `"subjectType" has to be one of: ${types.join(', ')}`);
  }
  const type = subjectType as string;
  const { purpose, emergencyAccess: permission } = definition;

  const audit = auditOf(deps, request, 'create');
  const caller = { tenantId, userId: user.id };
  const about = { subjectType: type, purpose };
  let opened: EmergencyAccess | undefined;
  try {
    opened = await deps.access.change(caller, [{ kind: 'emergency', change: 'opened' }], async (txn) => {
      if (!(await deps.access.permits(caller, permission, type, subject, txn))) return undefined;
      const { id, expiresAt } = await deps.emergencies.open(caller, { type, id: subject }, purpose, reason, txn);
      await audit({ ...about, subject, emergencyAccess: id }, 'success', undefined, txn);
      return { id, subjectType: type, subject, purpose, expiresAt };
    });
  } catch (err) {
    await auditFailure(() => audit(about, 'error', 'EMERGENCY_ACCESS_WRITE_FAILED'));
    return failed(err, traceId);
  }
  if (opened) return { ok: true, data: opened };
  // Whether there is nobody, or only no permission, is not said. Nor does the audit get the ID, which is what somebody typed.
  await audit(about, 'denied', 'FORBIDDEN');
  return { ok: false, code: 'FORBIDDEN', category: 'authorization', message: `Access denied to ${type} ${subject}` };
}

export async function endEmergencyAccess(deps: ApiDependencies, id: string, request: Request): Promise<Result<true>> {
  const { user, requestContext: { tenantId, traceId } } = request;
  const audit = auditOf(deps, request, 'update');
  const caller = { tenantId, userId: user.id };
  try {
    const found = await deps.access.change(caller, [{ kind: 'emergency', change: 'ended' }], async (txn) => {
      const end = await deps.emergencies.end(caller, id, txn);
      for (const { id: emergencyAccess, purpose } of end?.ended ?? []) {
        await audit({ subjectType: end!.subject.type, subject: end!.subject.id, purpose, emergencyAccess }, 'success', undefined, txn);
      }
      return end !== undefined;
    });
    return found ? { ok: true, data: true } : { ok: false, code: 'OBJECT_NOT_FOUND', category: 'not_found', message: 'There is no such emergency access of this user' };
  } catch (err) {
    await auditFailure(() => audit({}, 'error', 'EMERGENCY_ACCESS_WRITE_FAILED'));
    return failed(err, traceId);
  }
}

export function generateEmergencyRoutes(deps: ApiDependencies): RestRoute[] {
  const answer = <T>(result: Result<T>, done: (data: T) => RestResponse, traceId: string | undefined): RestResponse => (
    result.ok ? done(result.data) : createRestErrorResponse({ code: result.code, category: result.category, message: result.message, retryable: result.category === 'system', traceId })
  );
  return [
    {
      method: 'POST', pattern: '/api/v1/emergency-access',
      handler: async ({ body }: RestRequest, ctx: ResolverContext) => answer(await openEmergencyAccess(deps, body, ctx), (data) => ({ status: 200, body: { data } }), ctx.requestContext.traceId),
    },
    {
      method: 'DELETE', pattern: '/api/v1/emergency-access/:id',
      handler: async ({ params }: RestRequest, ctx: ResolverContext) => answer(await endEmergencyAccess(deps, params['id']!, ctx), () => ({ status: 204, body: {} }), ctx.requestContext.traceId),
    },
  ];
}
