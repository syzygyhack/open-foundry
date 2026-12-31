import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  buildGrantAllowlist,
  generateRelationshipRoutes,
  type GrantAllowlist,
} from '../relationships/router.js';
import { generateResolvers } from '../graphql/resolver-generator.js';
import { logger } from '../logger.js';
import { fakeTransactions } from './fake-transactions.js';
import type { ApiDependencies, ResolverContext, AuthenticatedUserInfo } from '../graphql/types.js';
import type { RestRoute } from '../rest/types.js';

// ─── buildGrantAllowlist ───

describe('buildGrantAllowlist', () => {
  it('includes only directly-assignable [user] relations', () => {
    const model: Parameters<typeof buildGrantAllowlist>[0] = {
      type_definitions: [
        {
          type: 'patient',
          metadata: {
            relations: {
              clinician: { directly_related_user_types: [{ type: 'user' }] },
              nurse_in_charge: { directly_related_user_types: [{ type: 'user' }] },
              admitted_to: { directly_related_user_types: [{ type: 'ward' }] }, // link, not user
              viewer: { directly_related_user_types: [] }, // computed
            },
          },
        },
        { type: 'ward', metadata: { relations: { assigned: { directly_related_user_types: [{ type: 'user' }] } } } },
        { type: 'bed', metadata: { relations: { bed_in_ward: { directly_related_user_types: [{ type: 'ward' }] } } } },
      ],
    };
    const allow = buildGrantAllowlist(model);
    expect([...(allow.get('patient') ?? [])].sort()).toEqual(['clinician', 'nurse_in_charge']);
    expect([...(allow.get('ward') ?? [])]).toEqual(['assigned']);
    expect(allow.has('bed')).toBe(false); // only [ward] relation → not grantable
  });
});

// ─── grant/revoke routes ───

function mockUser(roles: string[]): AuthenticatedUserInfo {
  return { id: 'caller-1', name: 'Caller', email: 'c@x', roles, groups: [], tenantId: 'default' };
}

function mockDeps(granterRoles?: readonly string[]) {
  const writeRelationship = vi.fn().mockResolvedValue(undefined);
  const deleteRelationship = vi.fn().mockResolvedValue(undefined);
  const auditWrite = vi.fn().mockResolvedValue(undefined);
  const query = vi.fn(async (_type: string, filter: { value: string }, _options: unknown, ctx: { tenantId: string }) => ({
    items: filter.value === 'p-1' && ctx.tenantId === 'default' ? [{ _id: 'p-1' }] : [],
  }));
  const deps = {
    schema: { objectTypes: [{ name: 'Patient' }] },
    objectManager: { query },
    authorizationService: { writeRelationship, deleteRelationship },
    ...fakeTransactions(auditWrite),
    ...(granterRoles ? { granterRoles } : {}),
  } as unknown as ApiDependencies;
  return { deps, query, writeRelationship, deleteRelationship, auditWrite };
}

function ctxFor(roles: string[]): ResolverContext {
  return {
    requestContext: { tenantId: 'default', actorId: 'caller-1', traceId: 't1' },
    user: mockUser(roles),
    deps: {} as ApiDependencies,
  };
}

const ALLOW: GrantAllowlist = new Map([
  ['patient', new Set(['clinician', 'nurse_in_charge'])],
  ['ward', new Set(['assigned'])],
]);

function grantRoute(routes: RestRoute[]) { return routes.find((r) => r.method === 'POST')!; }
function revokeRoute(routes: RestRoute[]) { return routes.find((r) => r.method === 'DELETE')!; }

describe('relationship grant/revoke routes', () => {
  let d: ReturnType<typeof mockDeps>;
  let routes: RestRoute[];
  beforeEach(() => { d = mockDeps(); routes = generateRelationshipRoutes(d.deps, ALLOW); });

  const body = { user: 'alice', relation: 'clinician', objectType: 'Patient', objectId: 'p-1' };

  it('grants a directly-assignable relation for an authorized caller', async () => {
    const res = await grantRoute(routes).handler({ body } as never, ctxFor(['admin']));
    expect(res.status).toBe(200);
    expect(d.writeRelationship).toHaveBeenCalledWith('user:alice', 'clinician', 'patient:p-1');
    expect(d.auditWrite).toHaveBeenCalledWith(expect.objectContaining({
      operation: expect.objectContaining({ type: 'link', objectType: 'patient', objectId: 'p-1' }),
      detail: expect.objectContaining({ result: 'success' }),
    }));
  });

  it('refuses an object of another tenant, or none, for grant and revoke alike', async () => {
    // Tuples carry no tenant: an admin of one could give access to another's.
    const other = ctxFor(['admin']);
    other.requestContext.tenantId = 'other';
    const attempts = [
      [grantRoute(routes), body, other], [revokeRoute(routes), body, other],
      [grantRoute(routes), { ...body, objectId: 'nope' }, ctxFor(['admin'])],
    ] as const;
    for (const [route, b, ctx] of attempts) {
      const res = await route.handler({ body: b } as never, ctx);
      expect(res.status).toBe(404);
    }
    expect(d.writeRelationship).not.toHaveBeenCalled();
    expect(d.deleteRelationship).not.toHaveBeenCalled();
    expect(d.auditWrite).toHaveBeenCalledTimes(3);
    // What was typed can be anything, an address too.
    expect(d.auditWrite).toHaveBeenLastCalledWith(expect.objectContaining({
      code: 'OBJECT_NOT_FOUND', operation: { type: 'link', objectType: 'patient' }, detail: { result: 'denied', relation: body.relation },
    }));
  });

  it('looks for soft-deleted objects too, so their access can be revoked', async () => {
    expect((await revokeRoute(routes).handler({ body } as never, ctxFor(['admin']))).status).toBe(200);
    expect(d.query).toHaveBeenCalledWith('Patient', expect.anything(), expect.objectContaining({ includeDeleted: true }), expect.anything());
  });

  it('gives the reason of a failed write neither to the caller nor to the audit', async () => {
    const log = vi.spyOn(logger, 'error');
    d.writeRelationship.mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.7:8080'));
    const res = await grantRoute(routes).handler({ body } as never, ctxFor(['admin']));
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('10.0.0.7');
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ err: expect.objectContaining({ message: expect.stringContaining('10.0.0.7') }) }), expect.any(String));
    // It may have been written all the same.
    expect(d.auditWrite.mock.calls).toMatchObject([[{
      code: 'RELATIONSHIP_WRITE_FAILED', operation: { objectId: body.objectId }, detail: { result: 'error', relation: body.relation, subject: 'user:alice' },
    }]]);
    expect(JSON.stringify(d.auditWrite.mock.calls)).not.toContain('10.0.0.7');
  });

  it('gives a general message when a GraphQL grant or consent record throws', async () => {
    d.query.mockRejectedValue(new Error('relation "public.patient" does not exist'));
    d.auditWrite.mockRejectedValue(new Error('relation "audit.audit_records" does not exist'));
    const schema = { objectTypes: [{ name: 'Patient', fields: [], directives: [] }], linkTypes: [], actionTypes: [], enums: [] };
    const deps = { ...d.deps, schema, grantAllowlist: ALLOW, consentService: { recordConsent: async () => {} }, dataSubjects: new Map([['Patient', { purpose: 'DIRECT_CARE' }]]), consentPurposes: ['DIRECT_CARE'] } as unknown as ApiDependencies;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { Mutation } = generateResolvers(schema as never, deps).resolvers as any;
    for (const [name, input] of [['grantRelationship', body], ['recordConsent', { subject: 'p-1', decision: 'GRANT' }]] as const) {
      const err = await Mutation[name](null, { input }, ctxFor(['nobody', 'admin'])).then(() => null, (e: Error) => e);
      expect(err, name).toBeInstanceOf(Error);
      expect(err!.message, name).toBe('An internal error occurred');
    }
  });

  it('normalises an already-qualified user string', async () => {
    await grantRoute(routes).handler({ body: { ...body, user: 'user:bob' } } as never, ctxFor(['admin']));
    expect(d.writeRelationship).toHaveBeenCalledWith('user:bob', 'clinician', 'patient:p-1');
  });

  it('denies a caller without a granter role (403) and audits the denial', async () => {
    const res = await grantRoute(routes).handler({ body } as never, ctxFor(['clinician']));
    expect(res.status).toBe(403);
    expect(d.writeRelationship).not.toHaveBeenCalled();
    expect(d.auditWrite).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: 'default', code: 'FORBIDDEN', operation: { type: 'link', objectType: 'patient' }, detail: { result: 'denied', relation: body.relation },
    }));
  });

  it('defaults to admin-only: a non-admin (nurse_in_charge) is denied without config', async () => {
    // Generic platform default — NHS clinical roles are NOT granters unless a
    // deployment opts in via deps.granterRoles.
    const res = await grantRoute(routes).handler({ body } as never, ctxFor(['nurse_in_charge']));
    expect(res.status).toBe(403);
    expect(d.writeRelationship).not.toHaveBeenCalled();
  });

  it('honours configured granterRoles (deps.granterRoles) for non-NHS/NHS deployments', async () => {
    const configured = mockDeps(['admin', 'nurse_in_charge']);
    const configuredRoutes = generateRelationshipRoutes(configured.deps, ALLOW);
    const res = await grantRoute(configuredRoutes).handler({ body } as never, ctxFor(['nurse_in_charge']));
    expect(res.status).toBe(200);
    expect(configured.writeRelationship).toHaveBeenCalledWith('user:alice', 'clinician', 'patient:p-1');
  });

  it('rejects a non-grantable relation (400) without writing', async () => {
    const res = await grantRoute(routes).handler(
      { body: { ...body, relation: 'can_admit' } } as never, ctxFor(['admin']),
    );
    expect(res.status).toBe(400);
    expect(d.writeRelationship).not.toHaveBeenCalled();
  });

  it('rejects an unknown object type (400)', async () => {
    const res = await grantRoute(routes).handler(
      { body: { ...body, objectType: 'Nope' } } as never, ctxFor(['admin']),
    );
    expect(res.status).toBe(400);
  });

  it('rejects a missing field (400)', async () => {
    const res = await grantRoute(routes).handler(
      { body: { user: 'alice', relation: 'clinician' } } as never, ctxFor(['admin']),
    );
    expect(res.status).toBe(400);
  });

  it('revokes via deleteRelationship + unlink audit', async () => {
    const res = await revokeRoute(routes).handler({ body } as never, ctxFor(['admin']));
    expect(res.status).toBe(200);
    expect(d.deleteRelationship).toHaveBeenCalledWith('user:alice', 'clinician', 'patient:p-1');
    expect(d.auditWrite).toHaveBeenCalledWith(expect.objectContaining({
      operation: expect.objectContaining({ type: 'unlink' }),
    }));
  });
});
