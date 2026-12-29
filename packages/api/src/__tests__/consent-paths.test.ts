/**
 * Consent on every way to learn about a data subject, not only reading the
 * object: aggregates, links, fields that follow links, the CDM projection, and
 * actions on more than one subject. Real engine and in-memory storage.
 */
import { resolve } from 'node:path';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActionExecutor, parseActionManifest } from '@openfoundry/actions';
import type { ActionManifest } from '@openfoundry/actions';
import {
  EngineEventEmitter, InMemoryEventBus, InMemoryObjectSetStore, LinkManager, ObjectManager, ObjectSetManager,
} from '@openfoundry/engine';
import { parseOdl } from '@openfoundry/odl';
import type { ParsedSchema } from '@openfoundry/odl';
import { AuthorizationService, ConsentService, MemoryConsentStore } from '@openfoundry/security';
import type { OpenFgaClientInterface } from '@openfoundry/security';
import type { OntologySchema } from '@openfoundry/spi';
import { MemoryStorageProvider } from '@openfoundry/storage-memory';
import { createCdmRouter } from '../cdm/index.js';
import { createFhirRouter } from '../fhir/index.js';
import { generateResolvers } from '../graphql/resolver-generator.js';
import type { ApiDependencies, ResolverContext } from '../graphql/types.js';
import { generateRestRoutes } from '../rest/route-generator.js';
import { compilePacks, findPacks } from '@openfoundry/packs';
import { toOntologySchema } from '../storage-schema.js';

const T1 = { tenantId: 't1', actorId: 'u' };
const user = { id: 'u', name: '', email: '', roles: ['clinician'], groups: [], tenantId: 't1' };

function setup(schema: ParsedSchema, spiSchema: OntologySchema, manifests: Map<string, ActionManifest>) {
  const storage = new MemoryStorageProvider();
  // The caller may view everything: only consent can hide anything here.
  const authz = new AuthorizationService({
    check: async () => ({ allowed: true }), listObjects: async () => ({ objects: ['*'] }),
    writeTuples: async () => ({}), deleteTuples: async () => ({}),
  } as unknown as OpenFgaClientInterface);
  const consent = new ConsentService(new MemoryConsentStore(), authz, { directCareExemptionEnabled: false });
  const emitter = new EngineEventEmitter(new InMemoryEventBus());
  const objectManager = new ObjectManager({ storage, schema, eventEmitter: emitter });
  const deps = {
    schema, storage, objectManager,
    linkManager: new LinkManager({ storage, schema, eventEmitter: emitter }),
    objectSetManager: new ObjectSetManager(new InMemoryObjectSetStore(), objectManager),
    authorizationService: authz, consentService: consent, manifestRegistry: manifests,
    actionExecutor: new ActionExecutor({
      storage, consentManager: consent,
      security: { checkPermission: async () => ({ allowed: true }) },
      rules: { pathsOf: () => [], evaluate: async () => true },
    }),
  } as unknown as ApiDependencies;
  const context = (): ResolverContext => ({ requestContext: { ...T1, traceId: 't' }, user, deps });
  const rest = async (method: string, pattern: string, params: Record<string, string> = {}, body?: unknown, query = {}) => {
    const route = generateRestRoutes(schema, deps).find((r) => r.method === method && r.pattern === pattern)!;
    const res = await route.handler({ method, path: pattern, params, query, body, user } as never, context());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.status, ...(res.body as any) };
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const resolvers = generateResolvers(schema, deps).resolvers as any;
  const decide = (id: string, decision: 'GRANT' | 'DENY') => consent.recordConsent(id, 'DIRECT_CARE', decision, undefined, 't1');
  const create = async (type: string, props: Record<string, unknown>) =>
    (await storage.createObject(T1, type, props))._id;
  return { storage, deps, context, rest, resolvers, decide, create, applySchema: () => storage.applySchema(T1, spiSchema) };
}

describe('consent on the NHS pack', () => {
  let packs: ReturnType<typeof compilePacks>;
  let env: ReturnType<typeof setup>;
  let yes: string, no: string, ward: string, recordYes: string, recordNo: string;

  beforeAll(async () => {
    packs = compilePacks(findPacks({ dirs: [resolve(import.meta.dirname, '../../../../domain-packs')], names: ['core', 'nhs-acute'] }));
  });

  beforeEach(async () => {
    env = setup(packs.schema, toOntologySchema(packs.schema), new Map());
    await env.applySchema();
    const patient = (nhsNumber: string, name: string) =>
      env.create('Patient', { nhsNumber, name, dateOfBirth: '1950-01-01', status: 'ACTIVE' });
    yes = await patient('1', 'Consents');
    no = await patient('2', 'Refuses');
    ward = await env.create('Ward', { name: 'Ward', specialty: 's', capacity: 5 });
    const record = (p: string) => env.create('DischargeRecord', { patient: p, ward, destination: 'HOME', dischargedAt: '2026-01-01T00:00:00Z' });
    [recordYes, recordNo] = [await record(yes), await record(no)];
    for (const p of [no, yes]) await env.storage.createLink(T1, 'AdmittedTo', p, ward, { admissionDate: '2026-01-01T00:00:00Z', reason: `r-${p}` });
    await env.decide(yes, 'GRANT');
    await env.decide(no, 'DENY');
  });

  const aggregation = { fields: [{ field: '*', fn: 'COUNT', alias: 'n' }], groupBy: ['name'] };
  const names = (r: { groups: { keys: { name: string } }[] }) => r.groups.map((g) => g.keys.name);

  it('aggregates over consenting subjects only, over REST, GraphQL and saved sets', async () => {
    expect(names((await env.rest('POST', '/api/v1/patients/aggregate', {}, aggregation)).data)).toEqual(['Consents']);
    expect(names(await env.resolvers.Query.patientAggregate(null, aggregation, env.context()))).toEqual(['Consents']);
    const saved = (await env.rest('POST', '/api/v1/object-sets', {}, {
      name: 's', objectType: 'Patient', aggregation: { ...aggregation, fields: [{ field: '*', fn: 'count', alias: 'n' }] },
    })).data;
    expect(names((await env.rest('GET', '/api/v1/object-sets/:id/aggregate', { id: saved.id })).data)).toEqual(['Consents']);
  });

  it('aggregates records by their subject\'s consent, and types without one in full', async () => {
    const count = async (plural: string) =>
      (await env.rest('POST', `/api/v1/${plural}/aggregate`, {}, { fields: aggregation.fields })).data.groups[0].values.n;
    expect(await count('dischargeRecords')).toBe(1);
    expect(await count('wards')).toBe(1);
  });

  it('refuses an aggregate over more subjects than it can check, rather than guess', async () => {
    const more = async (n: number) => {
      for (let i = 0; i < n; i++) await env.create('Patient', { nhsNumber: `n${i}`, name: 'x', dateOfBirth: '1950-01-01', status: 'ACTIVE' });
    };
    await more(998);
    expect(await env.rest('POST', '/api/v1/patients/aggregate', {}, aggregation)).toMatchObject({ status: 200 });
    await more(1);
    // The message must give the limit that really applies.
    expect(await env.rest('POST', '/api/v1/patients/aggregate', {}, aggregation)).toMatchObject({
      status: 400, error: { code: 'AGGREGATE_TOO_LARGE', message: expect.stringContaining('at most 1000 ') },
    });
  });

  it('applies restrictions on admission fields to the Encounter views too', async () => {
    env.deps.authorizationService = new AuthorizationService(
      { check: async () => ({ allowed: true }), listObjects: async () => ({ objects: ['*'] }) } as unknown as OpenFgaClientInterface,
      [{ objectType: 'AdmittedTo', alwaysVisible: ['id'], fieldsByRelation: { admin: ['reason', 'admissionDate'] } }],
    );
    const request = { method: 'GET', path: '/Encounter', query: { patient: `Patient/${yes}` } };
    const seen = async (roles: string[]) => {
      const cdm = await createCdmRouter({ deps: env.deps })({ ...request, user: { ...user, roles } });
      const fhir = await createFhirRouter({ deps: env.deps })({ ...request, user: { ...user, roles } } as never);
      expect([cdm.status, fhir.status]).toEqual([200, 200]);
      const [a, b] = [JSON.stringify(cdm.body), JSON.stringify(fhir.body)];
      return [a.includes(`r-${yes}`), a.includes('2026-01-01'), b.includes('2026-01-01')];
    };
    expect(await seen(['admin'])).toEqual([true, true, true]);
    expect(await seen(['clinician'])).toEqual([false, false, false]);
  });

  it('pages a search past the first 1,000 matches', async () => {
    for (let i = 0; i < 1004; i++) {
      await env.decide(await env.create('Patient', { nhsNumber: `n${i}`, name: 'Findable', dateOfBirth: '1950-01-01', status: 'ACTIVE' }), 'GRANT');
    }
    const page = await env.rest('GET', '/api/v1/patients/search', {}, undefined, { q: 'Findable', limit: '10', offset: '1000' });
    expect(page.data).toHaveLength(4);
    expect(page.pagination).toMatchObject({ totalCount: 1004, hasNextPage: false });
  });

  it('says when a CDM export was cut short', async () => {
    const exported = async () => {
      const res = await createCdmRouter({ deps: env.deps })({ method: 'GET', path: '/Ward/export', query: {}, user });
      return { rows: String(res.body).split('\n').length, truncated: res.headers['X-CDM-Export-Truncated'], limit: res.headers['X-CDM-Export-Limit'] };
    };
    for (let i = 0; i < 999; i++) await env.create('Ward', { name: `w${i}`, specialty: 's', capacity: 1 });
    expect(await exported()).toEqual({ rows: 1000, truncated: 'false', limit: '1000' });
    await env.create('Ward', { name: 'one more', specialty: 's', capacity: 1 });
    expect(await exported()).toEqual({ rows: 1000, truncated: 'true', limit: '1000' });
  });

  it('lists no link of a subject who refuses, from either end, and pages over the rest', async () => {
    const links = (plural: string, id: string, query = {}) =>
      env.rest('GET', `/api/v1/${plural}/:id/links/:linkType`, { id, linkType: 'AdmittedTo' }, undefined, query);
    expect((await links('patients', yes)).data).toHaveLength(1);
    expect(await links('patients', no)).toMatchObject({ data: [], pagination: { totalCount: 0 } });
    const inbound = await links('wards', ward, { direction: 'inbound', limit: '1' });
    expect(inbound.data.map((l: { _fromId: string }) => l._fromId)).toEqual([yes]);
    expect(inbound.pagination).toMatchObject({ totalCount: 1, hasNextPage: false });
  });

  it('follows no GraphQL link field from a subject who refuses', async () => {
    const { Query, Patient, Ward } = env.resolvers;
    for (const [id, expected] of [[yes, 1], [no, 0]] as const) {
      const ctx = env.context();
      const parent = await Query.patient(null, { id }, ctx);
      expect(await Patient.admissions(parent, {}, ctx)).toHaveLength(expected);
      expect((await Patient.currentWard(parent, {}, ctx))?.id ?? null).toBe(expected ? ward : null);
    }
    const ctx = env.context();
    const patients = await Ward.patients(await Query.ward(null, { id: ward }, ctx), {}, ctx);
    expect(patients.map((p: { id: string }) => p.id)).toEqual([yes]);
  });

  it('projects no CDM record about a subject who refuses', async () => {
    const cdm = createCdmRouter({ deps: env.deps });
    const get = (path: string) => cdm({ method: 'GET', path, query: {}, user });
    expect((await get(`/DischargeRecord/${recordYes}`)).status).toBe(200);
    expect((await get(`/DischargeRecord/${recordNo}`)).status).toBe(403);
    expect((await get('/DischargeRecord')).body).toMatchObject({ total: 1 });
    expect((await get(`/Patient/${no}`)).status).toBe(403);
    expect((await get('/Patient')).body).toMatchObject({ total: 1 });
  });
});

describe('consent for actions on more than one subject', () => {
  const schema = parseOdl(`
extend schema @namespace(name: "t", version: "0.1.0")
type Patient @objectType { id: ID! @primary  name: String! }
type Note @objectType { id: ID! @primary  patient: Patient!  text: String }
type Room @objectType { id: ID! @primary  name: String! }
type Merge @actionType { keep: Patient! @param  drop: Patient! @param }
type Call @actionType { patients: [Patient!]! @param }
type Edit @actionType { note: Note! @param  text: String! @param }
type Paint @actionType { room: Room! @param  text: String! @param }
`);
  const manifest = (action: string, target: string, field: string, value: string) =>
    [action, parseActionManifest(`action: ${action}\nversion: 1\nreversible: false\neffects:\n  - type: updateObject\n    target: "${target}"\n    set:\n      ${field}: "${value}"\n`).manifest!] as const;
  const manifests = new Map<string, ActionManifest>([
    manifest('Merge', 'drop', 'name', "'merged'"), manifest('Edit', 'note', 'text', 'params.text'),
    manifest('Paint', 'room', 'name', 'params.text'),
    ['Call', { ...manifest('Call', 'x', 'name', 'x')[1], effects: [] }],
  ]);
  let env: ReturnType<typeof setup>;
  let a: string, b: string, refuses: string;

  beforeEach(async () => {
    env = setup(schema, toOntologySchema(schema), manifests);
    await env.applySchema();
    [a, b, refuses] = [await env.create('Patient', { name: 'a' }), await env.create('Patient', { name: 'b' }), await env.create('Patient', { name: 'c' })];
    for (const p of [a, b]) await env.decide(p, 'GRANT');
    await env.decide(refuses, 'DENY');
  });

  /** The outcome over REST and GraphQL, which must agree. */
  const run = async (action: string, input: Record<string, unknown>) => {
    const outcome = (r: { success: boolean; errors?: { code: string }[] | null }) => (r.success ? 'ok' : r.errors![0]!.code);
    const rest = outcome((await env.rest('POST', `/api/v1/actions/${action}`, {}, input)).data);
    const name = action[0]!.toLowerCase() + action.slice(1);
    expect(outcome(await env.resolvers.Mutation[name](null, { input }, env.context()))).toBe(rest);
    return rest;
  };

  it('needs the consent of every subject, wherever it is in the parameters', async () => {
    expect(await run('Merge', { keep: a, drop: b })).toBe('ok');
    expect(await run('Merge', { keep: refuses, drop: a })).toBe('CONSENT_DENIED');
    expect(await run('Merge', { keep: a, drop: refuses })).toBe('CONSENT_DENIED');
    expect((await env.storage.getObject(T1, 'Patient', refuses))!['name']).toBe('c');
    expect(await run('Call', { patients: [a, b] })).toBe('ok');
    expect(await run('Call', { patients: [a, refuses] })).toBe('CONSENT_DENIED');
  });

  it('looks nothing up for a parameter of the wrong form', async () => {
    const id = await env.create('Note', { patient: a, text: 'x' });
    const query = vi.spyOn(env.storage, 'queryObjects');
    for (const input of [{ note: [id], text: 'y' }, { note: id, text: false }, { note: id, text: 'y', extra: 1 }]) {
      expect(await run('Edit', input)).toBe('INVALID_PARAM');
    }
    expect(query).not.toHaveBeenCalled();
  });

  it('needs the consent of the subject a record is about, and refuses if it is unknown', async () => {
    const note = (props: Record<string, unknown>) => env.create('Note', props);
    expect(await run('Edit', { note: await note({ patient: a }), text: 'x' })).toBe('ok');
    expect(await run('Edit', { note: await note({ patient: refuses }), text: 'x' })).toBe('CONSENT_DENIED');
    expect(await run('Edit', { note: await note({ text: 'no patient' }), text: 'x' })).toBe('CONSENT_DENIED');
  });

  it('asks for no consent when no subject is involved', async () => {
    expect(await run('Paint', { room: await env.create('Room', { name: 'r' }), text: 'x' })).toBe('ok');
  });
});
