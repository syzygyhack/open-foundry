/**
 * Consent belongs to a data subject: it applies to the subject's own object and
 * to records that refer to it, and to nothing else.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseOdl } from '@openfoundry/odl';
import { ConsentService, MemoryConsentStore } from '@openfoundry/security';
import type { AuthorizationService } from '@openfoundry/security';
import type { FilterExpression, OntologyObject } from '@openfoundry/spi';
import { consentGateFor } from '../consent/subjects.js';
import { generateResolvers } from '../graphql/resolver-generator.js';
import { generateRestRoutes } from '../rest/route-generator.js';
import type { ApiDependencies, ResolverContext } from '../graphql/types.js';

const parsed = parseOdl(`
extend schema @namespace(name: "test", version: "0.1.0")

type Patient @objectType { id: ID! @primary  name: String! }
type Ward @objectType { id: ID! @primary  name: String! @searchable }
type DischargeRecord @objectType { id: ID! @primary  patient: Patient!  notes: String @searchable }
type Incident @objectType { id: ID! @primary  patient: Patient  summary: String }
`);

const object = (type: string, id: string, props: Record<string, unknown>): OntologyObject => ({
  _tenantId: 't1', _type: type, _id: id, _version: 1, _createdAt: '', _updatedAt: '', ...props,
}) as OntologyObject;

const STORED: Record<string, OntologyObject[]> = {
  Patient: [object('Patient', 'yes', { name: 'A' }), object('Patient', 'no', { name: 'B' })],
  Ward: [object('Ward', 'w1', { name: 'Cardiology' })],
  DischargeRecord: [
    object('DischargeRecord', 'd1', { patient: 'yes', notes: 'n1' }),
    object('DischargeRecord', 'd2', { patient: 'no', notes: 'n2' }),
    object('DischargeRecord', 'd3', { notes: 'n3' }),
  ],
  Incident: [
    object('Incident', 'i1', { patient: 'no', summary: 's' }),
    object('Incident', 'i2', { summary: 's' }),
  ],
};

const user = { id: 'u1', name: 'U', email: 'u@example.com', roles: [], groups: [], tenantId: 't1' };

describe('which records consent applies to', () => {
  let deps: ApiDependencies;
  let ctx: ResolverContext;
  let hidden: string[];

  beforeEach(async () => {
    hidden = [];
    const authz = {
      check: vi.fn().mockResolvedValue(true),
      listObjects: vi.fn(async (_u: string, _r: string, fga: string) =>
        Object.entries(STORED)
          .filter(([t]) => t.toLowerCase() === fga.replace(/_/g, ''))
          .flatMap(([, objs]) => objs.map((o) => `${fga}:${o._id}`))),
      getVisibleFields: vi.fn(),
      redactFields: vi.fn((_u: string, _r: string[], _t: string, o: Record<string, unknown>) => redact(o)),
      redactFieldsBatch: vi.fn((_u: string, _r: string[], _t: string, os: Record<string, unknown>[]) => os.map(redact)),
      clearFieldCache: vi.fn(),
    };
    const redact = (o: Record<string, unknown>) => ({
      data: Object.fromEntries(Object.entries(o).filter(([k]) => !hidden.includes(k))),
      _redactedFields: hidden.filter((k) => k in o),
    });
    const consent = new ConsentService(new MemoryConsentStore(), authz as unknown as AuthorizationService);
    await consent.recordConsent({ type: 'Patient', id: 'yes' }, 'DIRECT_CARE', 'GRANT', undefined, 't1');
    const page = (type: string, _f: FilterExpression, p: { limit: number; offset: number }) => ({
      items: STORED[type]!.slice(p.offset, p.offset + p.limit),
      totalCount: STORED[type]!.length,
      hasNextPage: p.offset + p.limit < STORED[type]!.length,
    });
    deps = {
      schema: parsed,
      objectManager: {
        get: vi.fn(async (type: string, id: string) => STORED[type]!.find((o) => o._id === id)),
        query: vi.fn(async (type: string, f: FilterExpression, p: { limit: number; offset: number }) => page(type, f, p)),
        search: vi.fn(async (type: string) => ({
          hits: STORED[type]!.map((o) => ({ object: o, score: 1 })), totalCount: STORED[type]!.length, hasNextPage: false,
        })),
      },
      linkManager: {}, actionExecutor: {}, authorizationService: authz, authenticator: {},
      manifestRegistry: { get: () => undefined },
      consentService: consent,
      dataSubjects: new Map([['Patient', { purpose: 'DIRECT_CARE' }]]),
      storage: {},
    } as unknown as ApiDependencies;
    ctx = { requestContext: { tenantId: 't1', actorId: 'u1', traceId: 't' }, user, deps };
  });

  const query = async (name: string, args: Record<string, unknown>) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (generateResolvers(parsed, deps).resolvers as any).Query[name](null, args, ctx);
  const ids = (c: { edges: { node: { id: string } }[] }) => c.edges.map((e) => e.node.id);
  const hitIds = (r: { hits: { node: { id: string } }[] }) => r.hits.map((h) => h.node.id);
  const rest = async (pattern: string, params: Record<string, string> = {}, q: Record<string, string> = {}) => {
    const route = generateRestRoutes(parsed, deps).find((r) => r.method === 'GET' && r.pattern === pattern)!;
    const res = await route.handler(
      { method: 'GET', path: pattern, params, query: q, body: undefined, user } as Parameters<typeof route.handler>[0], ctx,
    );
    expect(res.status).toBe(200);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (res.body as any).data;
  };

  it('does not apply to a type with no subject, such as a ward', async () => {
    expect(ids(await query('wards', { first: 10 }))).toEqual(['w1']);
    expect(await query('ward', { id: 'w1' })).toMatchObject({ name: 'Cardiology', _consentRestricted: false });
    expect(hitIds(await query('searchWards', { query: 'card' }))).toEqual(['w1']);
    expect(await rest('/api/v1/wards')).toHaveLength(1);
    expect(await rest('/api/v1/wards/:id', { id: 'w1' })).toMatchObject({ name: 'Cardiology' });
  });

  it('applies to the subject itself', async () => {
    const patients = await query('patients', { first: 10 });
    expect(ids(patients)).toEqual(['yes']);
    expect(patients.totalCount).toBe(1);
    expect(await query('patient', { id: 'no' })).toMatchObject({ id: 'no', name: null, _consentRestricted: true });
    expect((await rest('/api/v1/patients')).map((p: { id: string }) => p.id)).toEqual(['yes']);
  });

  it('applies to a record through the subject it refers to, not its own ID', async () => {
    expect(ids(await query('dischargeRecords', { first: 10 }))).toEqual(['d1']);
    expect(hitIds(await query('searchDischargeRecords', { query: 'n' }))).toEqual(['d1']);
    expect(await query('dischargeRecord', { id: 'd1' })).toMatchObject({ notes: 'n1' });
    expect(await query('dischargeRecord', { id: 'd2' })).toMatchObject({ notes: null, _consentRestricted: true });
  });

  it('still applies when the reference is redacted for the caller', async () => {
    hidden = ['patient'];
    expect(ids(await query('dischargeRecords', { first: 10 }))).toEqual(['d1']);
    expect(await query('dischargeRecord', { id: 'd2' })).toMatchObject({ _consentRestricted: true });
  });

  it('withholds a record whose required subject is missing, but not one with none', async () => {
    expect(await query('dischargeRecord', { id: 'd3' })).toMatchObject({ _consentRestricted: true });
    expect(ids(await query('incidents', { first: 10 }))).toEqual(['i2']);
  });

  it('asks for the purpose of each type, and of nobody whom no pack names', async () => {
    await deps.consentService!.recordConsent({ type: 'Patient', id: 'no' }, 'RESEARCH', 'GRANT', undefined, 't1');
    deps.dataSubjects = new Map([['Patient', { purpose: 'RESEARCH' }]]);
    expect(ids(await query('patients', { first: 10 }))).toEqual(['no']);
    expect(ids(await query('dischargeRecords', { first: 10 }))).toEqual(['d2']);
    deps.dataSubjects = new Map([['Ward', { purpose: 'DIRECT_CARE' }]]);
    expect(ids(await query('patients', { first: 10 }))).toEqual(['yes', 'no']);
    expect(ids(await query('wards', { first: 10 }))).toEqual([]);
  });

  it('does not take the decision of one type for that of another with the same ID', async () => {
    const asked: string[] = [];
    deps.dataSubjects = new Map([['Patient', { purpose: 'DIRECT_CARE' }], ['Ward', { purpose: 'KYC' }]]);
    deps.consentService = {
      checkConsentBatch: async (people: { type: string; id: string }[], purpose: string) => people.map(({ type, id }) => {
        asked.push(`${type}:${id} ${purpose}`);
        return { allowed: type === 'Patient' };
      }),
    } as unknown as ApiDependencies['consentService'];
    const wardAsPatient = object('Ward', 'yes', { name: 'W' });
    const filter = (type: string) => consentGateFor(parsed.objectTypes.find((t) => t.name === type)!, deps)!.filter;
    expect(await filter('Ward')([wardAsPatient], 'u1', 't1')).toEqual([]);
    expect(await filter('Patient')(STORED['Patient']!, 'u1', 't1')).toHaveLength(2);
    expect(asked).toEqual(['Ward:yes KYC', 'Patient:yes DIRECT_CARE', 'Patient:no DIRECT_CARE']);
  });
});
