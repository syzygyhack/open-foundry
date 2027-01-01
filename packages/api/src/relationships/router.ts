/**
 * Gives users a relation to an object, and takes it away: those that the permission rules define as `[user]`, such
 * as patient.clinician or ward.assigned. What follows from a link or a field, such as patient.admitted_to, nobody
 * gives: it is there as long as they are.
 *
 * Only for who holds a granter role (`admin`, unless the deployment says otherwise). Every change and every
 * refusal is audited, and a change is not made if that cannot be stored.
 */

import type { ApiDependencies, ResolverContext } from '../graphql/types.js';
import type { RestRoute, RestRequest, RestResponse } from '../rest/types.js';
import type { AccessRules } from '@openfoundry/odl';
import type { Transaction } from '@openfoundry/spi';
import { logger } from '../logger.js';
import { createRestErrorResponse } from '../rest/errors.js';
import { auditFailure, isStored } from '../together.js';
import { toSnakeCase } from '../utils.js';

/** objectType (snake_case) → set of directly-grantable `[user]` relations. */
export type GrantAllowlist = Map<string, Set<string>>;

/**
 * Generic default roles permitted to grant/revoke relationships. `admin` is the
 * universal platform role; deployments broaden this via deps.granterRoles
 * (env RELATIONSHIP_GRANTER_ROLES) rather than hardcoding domain-specific roles.
 */
export const DEFAULT_GRANTER_ROLES = ['admin'] as const;

/** The relations of each type that a user can be given: those that the permission rules define as `[user]`, alone or among others. */
export function grantableOf({ permissions }: AccessRules): GrantAllowlist {
  const grantable = [...permissions].map(([type, relations]) => (
    [type, new Set([...relations].filter(([name, paths]) => paths.some(({ hops, grants }) => hops.length === 0 && grants.includes(name))).map(([name]) => name))] as const
  ));
  return new Map(grantable.filter(([, relations]) => relations.size > 0));
}

interface GrantBody {
  user?: string;
  relation?: string;
  objectType?: string;
  objectId?: string;
}

function parseBody(body: unknown): Required<GrantBody> | { error: string } {
  const b = (body ?? {}) as GrantBody;
  const missing = (['user', 'relation', 'objectType', 'objectId'] as const).filter(
    (k) => typeof b[k] !== 'string' || !(b[k] as string).trim(),
  );
  if (missing.length > 0) {
    return { error: `Missing required field(s): ${missing.join(', ')}` };
  }
  return {
    user: b.user!.trim(),
    relation: b.relation!.trim(),
    objectType: b.objectType!.trim(),
    objectId: b.objectId!.trim(),
  };
}

/** The ID of one user, which can be given with `user:` before it. Nothing if it is for nobody, for everybody, or for what is no user. */
function userIdIn(text: string): string | undefined {
  const id = text.startsWith('user:') ? text.slice('user:'.length).trim() : text;
  return id === '' || id === '*' || id.includes('#') || (id === text && id.includes(':')) ? undefined : id;
}

function callerCanGrant(roles: string[], granterRoles: readonly string[]): boolean {
  return roles.some((r) => granterRoles.includes(r));
}

/**
 * Structured result of a relationship change — mapped to REST or GraphQL by
 * the respective adapter so both surfaces share validation/gate/audit/write.
 */
export interface RelationshipChangeResult {
  ok: boolean;
  code?: string;
  category?: 'validation' | 'authorization' | 'not_found' | 'system';
  message?: string;
  data?: Record<string, unknown>;
}

/**
 * Core grant/revoke logic shared by the REST routes and the GraphQL resolvers:
 * parse → validate allowlist → authorize (granter role) → check the object is in
 * the caller's tenant → write, together with the audit. Every grant/revoke and every denial is
 * audited.
 */
export async function applyRelationshipChange(
  deps: ApiDependencies,
  allowlist: GrantAllowlist,
  action: 'grant' | 'revoke',
  body: unknown,
  actor: { id: string; roles: string[]; tenantId: string },
  traceId: string | undefined,
): Promise<RelationshipChangeResult> {
  const parsed = parseBody(body);
  if ('error' in parsed) {
    return { ok: false, code: 'VALIDATION_ERROR', category: 'validation', message: parsed.error };
  }

  const userId = userIdIn(parsed.user);
  if (userId === undefined) return { ok: false, code: 'VALIDATION_ERROR', category: 'validation', message: '"user" has to be the ID of one user, with or without "user:" before it' };

  const granterRoles = deps.granterRoles ?? DEFAULT_GRANTER_ROLES;

  const objectTypeSnake = toSnakeCase(parsed.objectType);
  const grantable = allowlist.get(objectTypeSnake);

  // Validate the relation is directly grantable (never computed/link relations).
  const objectType = deps.schema.objectTypes.find((o) => toSnakeCase(o.name) === objectTypeSnake);
  if (!objectType || !grantable?.has(parsed.relation)) {
    return {
      ok: false, code: 'INVALID_RELATION', category: 'validation',
      message:
        `Relation '${parsed.relation}' is not a directly-grantable relation on ` +
        `'${parsed.objectType}'. Grantable: ${grantable ? [...grantable].join(', ') : '(none)'}.`,
    };
  }

  const subject = `user:${userId}`;
  const resource = `${objectTypeSnake}:${parsed.objectId}`;
  // Whom and what the caller names is only recorded once the object is found in their tenant.
  // Until then it is what somebody typed, which can be anything.
  const audit = (found: boolean, code: string | undefined, result: 'success' | 'denied' | 'error', txn?: Transaction) => deps.auditWriter.write({
    tenantId: actor.tenantId,
    actor: { type: 'user', id: actor.id, roles: actor.roles },
    operation: { type: action === 'grant' ? 'link' : 'unlink', objectType: objectTypeSnake, ...(found && { objectId: parsed.objectId }) },
    ...(code !== undefined && { code }),
    detail: { result, relation: parsed.relation, ...(found && { subject }) },
    traceId,
  }, txn);

  // Authorization gate: only granter roles may grant/revoke. Audit denials.
  if (!callerCanGrant(actor.roles, granterRoles)) {
    await audit(false, 'FORBIDDEN', 'denied');
    return {
      ok: false, code: 'FORBIDDEN', category: 'authorization',
      message: `Not permitted to ${action} relationships (requires one of: ${granterRoles.join(', ')}).`,
    };
  }

  const ctx = { tenantId: actor.tenantId, actorId: actor.id, ...(traceId ? { traceId } : {}) };
  if (!(await isStored(deps, objectType, parsed.objectId, ctx))) {
    await audit(false, 'OBJECT_NOT_FOUND', 'denied');
    return { ok: false, code: 'OBJECT_NOT_FOUND', category: 'not_found', message: `${objectType.name} ${parsed.objectId} not found` };
  }

  const grant = { tenantId: actor.tenantId, objectType: objectType.name, objectId: parsed.objectId, relation: parsed.relation, userId };
  try {
    await deps.access.change({ tenantId: actor.tenantId, userId: actor.id }, [{ kind: action }], async (txn) => {
      await (action === 'grant' ? deps.grants.add(grant, actor.id, txn) : deps.grants.remove(grant, txn));
      await audit(true, undefined, 'success', txn);
    });
    return {
      ok: true,
      data: { subject, relation: parsed.relation, object: resource, [action === 'grant' ? 'granted' : 'revoked']: true },
    };
  } catch (err) {
    logger.error({ err, traceId }, 'Relationship write failed');
    await auditFailure(() => audit(true, 'RELATIONSHIP_WRITE_FAILED', 'error'));
    // The log has the reason; the caller gets a general one, as for consent.
    return { ok: false, code: 'RELATIONSHIP_WRITE_FAILED', category: 'system', message: 'Relationship write failed' };
  }
}

/** Build the relationship grant/revoke REST routes (thin adapter over the core). */
export function generateRelationshipRoutes(
  deps: ApiDependencies,
  allowlist: GrantAllowlist,
): RestRoute[] {
  const handle = async (
    action: 'grant' | 'revoke',
    req: RestRequest,
    ctx: ResolverContext,
  ): Promise<RestResponse> => {
    const r = await applyRelationshipChange(
      deps, allowlist, action, req.body,
      { id: ctx.user.id, roles: ctx.user.roles, tenantId: ctx.requestContext.tenantId }, ctx.requestContext.traceId,
    );
    if (!r.ok) {
      return createRestErrorResponse({
        code: r.code!, category: r.category!, message: r.message!,
        retryable: r.category === 'system', traceId: ctx.requestContext.traceId,
      });
    }
    return { status: 200, body: { data: r.data! } };
  };

  return [
    { method: 'POST', pattern: '/api/v1/relationships', handler: (req, ctx) => handle('grant', req, ctx) },
    { method: 'DELETE', pattern: '/api/v1/relationships', handler: (req, ctx) => handle('revoke', req, ctx) },
  ];
}
