/**
 * Consent on every way to learn about a data subject, not only reading the
 * object: aggregates, links, fields that follow links, the CDM projection, and
 * actions on more than one subject. Real engine and in-memory storage.
 */
import { resolve } from 'node:path';
import { PubSub } from 'graphql-subscriptions';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActionExecutor } from '@openfoundry/actions';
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
import { consentGateForType } from '../consent/subjects.js';
import { createFhirRouter } from '../fhir/index.js';
import { encodeCursor } from '../graphql/pagination.js';
import { generateResolvers } from '../graphql/resolver-generator.js';
import type { ApiDependencies, ResolverContext } from '../graphql/types.js';
import { generateRestRoutes } from '../rest/route-generator.js';
import { createIdFilteredSubscription } from '../subscriptions/subscription-manager.js';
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
  const consent = new ConsentService(new MemoryConsentStore(), authz);
  const dataSubjects = new Map([['Patient', { purpose: 'DIRECT_CARE' }]]);
  const emitter = new EngineEventEmitter(new InMemoryEventBus());
  const objectManager = new ObjectManager({ storage, schema, eventEmitter: emitter });
  const deps = {
    schema, storage, objectManager,
    linkManager: new LinkManager({ storage, schema, eventEmitter: emitter }),
    objectSetManager: new ObjectSetManager(new InMemoryObjectSetStore()),
    authorizationService: authz, consentService: consent, dataSubjects, manifestRegistry: manifests,
    actionExecutor: new ActionExecutor({
      storage, consentManager: consent, dataSubjects,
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
  const decide = (id: string, decision: 'GRANT' | 'DENY') => consent.recordConsent({ type: 'Patient', id }, 'DIRECT_CARE', decision, undefined, 't1');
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

  it('refuses to count nothing at all, as a mistake of the caller', async () => {
    const refused = { status: 400, error: { code: 'VALIDATION_ERROR', message: 'Aggregate query must specify at least one field', retryable: false } };
    expect(await env.rest('POST', '/api/v1/patients/aggregate', {}, { fields: [] })).toMatchObject(refused);
    expect(await env.rest('POST', '/api/v1/patients/aggregate', {}, {})).toMatchObject(refused);
    for (const fields of [[{}], [null], 'name', [{ field: '*', fn: 'median' }], [{ field: 7, fn: 'count' }]]) {
      expect(await env.rest('POST', '/api/v1/patients/aggregate', {}, { fields })).toMatchObject({ status: 400, error: { code: 'VALIDATION_ERROR', retryable: false } });
    }
    await expect(env.resolvers.Query.patientAggregate(null, { fields: [] }, env.context())).rejects.toMatchObject({ extensions: { openfoundry: { code: 'VALIDATION_ERROR' } } });
  });

  it('names the results of a saved aggregation as it was saved', async () => {
    const saved = (await env.rest('POST', '/api/v1/object-sets', {}, { name: 's', objectType: 'Ward', aggregation: { fields: [{ field: '*', fn: 'COUNT' }], groupBy: ['name'], orderBy: [{ field: 'COUNT_*', direction: 'asc' }] } })).data;
    expect((await env.rest('GET', '/api/v1/object-sets/:id/aggregate', { id: saved.id })).data.groups).toEqual([{ keys: { name: 'Ward' }, values: { 'COUNT_*': 1 } }]);
  });

  it('gives nothing if consent counts and cannot be asked for', async () => {
    env.deps.consentService = undefined;
    for (const [pattern, query] of [['/:id', {}], ['', {}], ['/search', { q: 'Consents' }], ['/:id/history', {}], ['/:id/links/:linkType', {}]] as const) {
      const answer = await env.rest('GET', `/api/v1/patients${pattern}`, { id: yes, linkType: 'AdmittedTo' }, undefined, query);
      expect([answer.status, answer.data], pattern).toEqual([500, undefined]);
    }
    expect((await env.rest('GET', '/api/v1/wards')).data).toHaveLength(1);
    const event = { object: { id: yes, _type: 'Patient' }, previousValues: { name: 'old' } };
    expect(await createIdFilteredSubscription(new PubSub(), 'patientChanged').resolve({ patientChanged: event }, {}, env.context())).toEqual({ ...event, previousValues: null });
  });

  it('believes storage that there are more links, where the count is older than the page', async () => {
    const consultant = await env.create('Consultant', { name: 'C', specialty: 's' });
    env.deps.schema = { ...packs.schema, linkTypes: [...packs.schema.linkTypes, { ...packs.schema.linkTypes[0]!, name: 'Leads', from: 'Consultant', to: 'Ward' }] };
    vi.spyOn(env.deps.linkManager, 'getLinks').mockImplementation(async (_id, _type, _direction, options) => (
      { items: [{ _id: options?.after ? 'second' : 'first', _fromId: consultant, _toId: ward } as never], totalCount: 1, hasNextPage: !options?.after, cursor: 'c' }
    ));
    expect((await env.rest('GET', '/api/v1/consultants/:id/links/:linkType', { id: consultant, linkType: 'Leads' }, undefined, { limit: '1' })).pagination).toMatchObject({ totalCount: 2, hasNextPage: true });
  });

  it('asks for consent again at each event of an open subscription', async () => {
    const pubsub = new PubSub();
    const [ctx, { subscribe, resolve: resolveEvent }] = [env.context(), createIdFilteredSubscription(pubsub, 'patientChanged')];
    const events = subscribe(null, { id: yes }, ctx);
    const wardAfterEvent = async () => {
      const next = events.next();
      await pubsub.publish('patientChanged', { patientChanged: { changeType: 'UPDATED', object: { id: yes, _type: 'Patient' }, previousValues: null, causedBy: null, timestamp: '' } });
      const { object } = await resolveEvent((await next).value, {}, ctx) as { object: Record<string, unknown> };
      return (await env.resolvers.Patient.currentWard(object, {}, ctx))?.id ?? null;
    };
    expect(await wardAfterEvent()).toBe(ward);
    await env.decide(yes, 'DENY');
    expect(await wardAfterEvent()).toBeNull();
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
    // What is wrong with the request comes first.
    expect(await env.rest('POST', '/api/v1/patients/aggregate', {}, { fields: [] })).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    await expect(env.resolvers.Query.patientAggregate(null, { fields: [] }, env.context())).rejects.toMatchObject({ extensions: { openfoundry: { code: 'VALIDATION_ERROR' } } });
    // Nor does a page past the end make up a total.
    const past = await env.resolvers.Query.patients(null, { first: 10, after: encodeCursor(1199) }, env.context());
    expect([past.edges, past.totalCount, past.pageInfo.hasNextPage]).toEqual([[], 1, true]);
  });

  it('hides a patient who refuses, and their admissions, in the FHIR and CDM views', async () => {
    const [fhir, cdm] = [createFhirRouter({ deps: env.deps }), createCdmRouter({ deps: env.deps })];
    const get = async (router: typeof cdm, path: string, query = {}) => (await router({ method: 'GET', path, query, user } as never)) as { status: number; body: { total?: number } };
    expect((await get(fhir as never, `Patient/${yes}`)).status).toBe(200);
    expect((await get(fhir as never, `Patient/${no}`)).status).toBe(403);
    // Both match the search, which must give neither the one who refuses nor their number.
    vi.spyOn(env.deps.authorizationService, 'listObjects').mockResolvedValue([`patient:${yes}`, `patient:${no}`]);
    const found = await get(fhir as never, 'Patient', { birthdate: '1950-01-01' });
    expect([found.body.total, JSON.stringify(found.body).includes(yes), JSON.stringify(found.body).includes(no)]).toEqual([1, true, false]);
    for (const router of [fhir as never, cdm]) {
      const admissions = async (patient: string) => (await get(router, 'Encounter', { patient })).body.total;
      expect([await admissions(yes), await admissions(no)]).toEqual([1, 0]);
    }
  });

  it('asks for the consent of whoever the ward is about in the Encounter views, as in the list of admissions', async () => {
    const patient = packs.schema.objectTypes.find((t) => t.name === 'Patient')!;
    const lead = { ...patient.fields.find((f) => f.name === 'name')!, name: 'lead', type: { name: 'Consultant', nonNull: false, isList: false } };
    env.deps.schema = { ...packs.schema, objectTypes: packs.schema.objectTypes.map((t) => (t.name === 'Ward' ? { ...t, fields: [...t.fields, lead as never] } : t)) };
    env.deps.dataSubjects = new Map([['Patient', { purpose: 'DIRECT_CARE' }], ['Consultant', { purpose: 'STAFFING' }]]);
    const stored = (await env.storage.getObject(T1, 'Ward', ward))!;
    const query = env.deps.objectManager.query.bind(env.deps.objectManager);
    vi.spyOn(env.deps.objectManager, 'query').mockImplementation(async (type, ...rest) => (
      type === 'Ward' ? { items: [{ ...stored, lead: 'doctor' }], totalCount: 1, hasNextPage: false } : query(type, ...rest)
    ));
    const admissions = async () => Promise.all([createFhirRouter({ deps: env.deps }) as never, createCdmRouter({ deps: env.deps })].map(async (router: ReturnType<typeof createCdmRouter>) => (
      ((await router({ method: 'GET', path: 'Encounter', query: { patient: yes }, user } as never)).body as { total: number }).total
    )));
    expect(await admissions()).toEqual([0, 0]);
    await env.deps.consentService!.recordConsent({ type: 'Consultant', id: 'doctor' }, 'STAFFING', 'GRANT', undefined, 't1');
    expect(await admissions()).toEqual([1, 1]);
  });

  it('applies restrictions on admission fields to the Encounter views too', async () => {
    env.deps.authorizationService = new AuthorizationService(
      { check: async () => ({ allowed: true }), listObjects: async () => ({ objects: ['*'] }) } as unknown as OpenFgaClientInterface,
      [{ objectType: 'AdmittedTo', alwaysVisible: ['id'], fieldsByRole: { admin: ['reason', 'admissionDate'] } }],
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

  it('gives links only of the types that the type in the path has, and in their direction', async () => {
    const links = (plural: string, linkType: string, direction: string, id = yes) => env.rest('GET', `/api/v1/${plural}/:id/links/:linkType`, { id, linkType }, undefined, { direction });
    expect((await links('patients', 'AdmittedTo', 'outbound')).data).toHaveLength(1);
    expect((await links('wards', 'AdmittedTo', 'inbound', ward)).data).toHaveLength(1);
    // An ID says nothing of its type: these are the links of the patient, asked for as those of a bed.
    for (const [plural, linkType, direction] of [['beds', 'AdmittedTo', 'outbound'], ['patients', 'AdmittedTo', 'inbound'], ['patients', 'Nothing', 'outbound']] as const) {
      const answer = await links(plural, linkType, direction);
      expect(answer).toMatchObject({ status: 404, error: { code: 'TYPE_NOT_FOUND', category: 'not_found' } });
      expect(answer.data).toBeUndefined();
    }
  });

  it('gives a full page of the FHIR and CDM views, and does not tell that somebody is withheld', async () => {
    const views = async () => {
      vi.spyOn(env.deps.authorizationService, 'listObjects').mockResolvedValue(all.map((id) => `patient:${id}`));
      const fhir = (await createFhirRouter({ deps: env.deps })({ method: 'GET', path: 'Patient', query: { birthdate: '1950-01-01' }, user } as never)).body as { total: number; entry: unknown[] };
      entries = fhir.entry.length;
      const cdm = (await createCdmRouter({ deps: env.deps })({ method: 'GET', path: '/Patient', query: {}, user })).body as { total: number; truncated: boolean };
      return [fhir.total, cdm.total, cdm.truncated];
    };
    let entries = 0;
    const all = [yes];
    const more = async (decision: 'GRANT' | 'DENY') => {
      const id = await env.create('Patient', { nhsNumber: `n${all.length}`, name: 'x', dateOfBirth: '1950-01-01', status: 'ACTIVE' });
      all.push(id);
      await env.decide(id, decision);
    };
    for (let i = 0; i < 50; i++) { await more('DENY'); await more('GRANT'); }
    for (let i = 0; i < 49; i++) await more('GRANT');
    expect(await views()).toEqual([100, 100, false]);
    await more('DENY');
    expect(await views()).toEqual([100, 100, false]);
    await more('GRANT');
    // In FHIR the total is of all that match, and in CDM of what is given.
    expect(await views()).toEqual([101, 100, true]);
    expect(entries).toBe(100);
  });

  it('gives only links to what the caller may see, however many there are', async () => {
    const [seen, unseen] = [[yes], [] as string[]];
    for (let i = 0; i < 120; i++) {
      const id = await env.create('Patient', { nhsNumber: `n${i}`, name: 'x', dateOfBirth: '1950-01-01', status: 'ACTIVE' });
      (i % 3 === 0 ? unseen : seen).push(id);
      await env.decide(id, 'GRANT');
      await env.storage.createLink(T1, 'AdmittedTo', id, ward, { admissionDate: '2026-01-01T00:00:00Z', reason: 'r' });
    }
    const check = vi.spyOn(env.deps.authorizationService, 'check').mockImplementation(async (_user, _relation, object) => !unseen.includes(object.split(':')[1]!));
    const from = async (limit: string, offset: string) => {
      const { data, pagination } = await env.rest('GET', '/api/v1/wards/:id/links/:linkType', { id: ward, linkType: 'AdmittedTo' }, undefined, { direction: 'inbound', limit, offset });
      return [data.map((l: { _fromId: string }) => l._fromId), pagination.totalCount, pagination.hasNextPage];
    };
    expect(await from('50', '0')).toEqual([seen.slice(0, 50), 81, true]);
    // The ward once, and each patient once.
    expect(check).toHaveBeenCalledTimes(123);
    expect(await from('50', '50')).toEqual([seen.slice(50), 81, false]);
  });

  describe('with more than a thousand links', () => {
    const admit = (patient: string, to = ward) => env.storage.createLink(T1, 'AdmittedTo', patient, to, { admissionDate: '2026-01-01T00:00:00Z', reason: 'r' });
    const patients = async (count: number) => {
      const ids: string[] = [];
      for (let i = 0; i < count; i++) {
        ids.push(await env.create('Patient', { nhsNumber: `n${i}`, name: 'x', dateOfBirth: '1950-01-01', status: 'ACTIVE' }));
        await env.decide(ids[i]!, 'GRANT');
      }
      return ids;
    };
    const inWard = async (id: string, offset = 0) => {
      const { data, pagination } = await env.rest('GET', '/api/v1/wards/:id/links/:linkType', { id, linkType: 'AdmittedTo' }, undefined, { direction: 'inbound', limit: '100', offset: String(offset) });
      return [data.map((l: { _fromId: string }) => l._fromId), pagination.hasNextPage, pagination.totalCount];
    };

    it('pages to the last of them', async () => {
      const full = await env.create('Ward', { name: 'Full', specialty: 's', capacity: 1 });
      const ids = await patients(1101);
      for (const id of ids) await admit(id, full);
      for (const offset of [0, 900, 1000, 1100, 1200]) expect((await inWard(full, offset)).slice(0, 2), String(offset)).toEqual([ids.slice(offset, offset + 100), offset + 100 < ids.length]);
      expect((await inWard(full, 1100))[2]).toBe(1101);
      // One that is hidden changes nothing in the count, which goes no further than it has to.
      expect((await inWard(full))[2]).toBe(1000);
      vi.spyOn(env.deps.authorizationService, 'check').mockImplementation(async (_user, _relation, object) => object !== `patient:${ids[0]}`);
      expect((await inWard(full))[2]).toBe(1000);
    });

    it('finds the one that the caller may see behind those that they may not', async () => {
      const full = await env.create('Ward', { name: 'Full', specialty: 's', capacity: 1 });
      const ids = await patients(1002);
      for (const id of ids) await admit(id, full);
      const [last, moved] = [ids.at(-1)!, ids[0]!];
      vi.spyOn(env.deps.authorizationService, 'check').mockImplementation(async (_user, _relation, object) => [`ward:${full}`, `patient:${last}`].includes(object));
      expect(await inWard(full)).toEqual([[last], false, 1]);

      // The same in the history of one patient, who has been in a hidden ward again and again.
      vi.spyOn(env.deps.authorizationService, 'check').mockImplementation(async (_user, _relation, object) => object !== `ward:${full}`);
      await env.storage.deleteLink(T1, 'AdmittedTo', (await env.storage.getLinks(T1, moved, 'AdmittedTo', 'outbound')).items[0]!._id);
      for (let i = 0; i < 1000; i++) await env.storage.deleteLink(T1, 'AdmittedTo', (await admit(moved, full))._id);
      const now = await admit(moved);
      const parent = await env.resolvers.Query.patient(null, { id: moved }, env.context());
      expect((await env.resolvers.Patient.admissions(parent, {}, env.context())).map((l: { id: string }) => l.id)).toEqual([now._id]);
    });
  });

  it('keeps the numbers of the versions of a record, if one of them was about somebody who refuses', async () => {
    const id = await env.create('Transfer', { patient: yes, reason: 'first' });
    for (const [patient, reason] of [[no, 'of somebody else'], [yes, 'corrected']]) await env.storage.updateObject(T1, 'Transfer', id, { patient, reason });
    const { data } = await env.rest('GET', '/api/v1/transfers/:id/history', { id });
    expect(data.map((v: Record<string, unknown>) => [v['_version'], v['reason']])).toEqual([[1, 'first'], [3, 'corrected']]);
    expect(JSON.stringify(data)).not.toContain(no);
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
type Review @actionType { notes: [Note!]! @param }
type Edit @actionType { note: Note! @param  text: String! @param }
type Paint @actionType { room: Room! @param  text: String! @param }
`);
  const manifest = (action: string, target: string, field: string, value: string): [string, ActionManifest] => (
    [action, { action, preconditions: [], effects: [{ type: 'updateObject', target, set: { [field]: value } }], sideEffects: [] }]
  );
  const manifests = new Map<string, ActionManifest>([
    manifest('Merge', 'drop', 'name', "'merged'"), manifest('Edit', 'note', 'text', 'params.text'),
    manifest('Paint', 'room', 'name', 'params.text'),
    ['Call', { ...manifest('Call', 'x', 'name', 'x')[1], effects: [] }],
    ['Review', { ...manifest('Review', 'x', 'name', 'x')[1], effects: [] }],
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

  it('asks everybody whom a list of records is about, also past one page of storage', async () => {
    const notes: string[] = [];
    for (let i = 0; i <= 1000; i += 1) notes.push(await env.create('Note', { patient: a }));
    const seen = async () => (await consentGateForType('Note', env.deps)!.filterIds(notes, 'u', T1)).size;
    expect(await seen()).toBe(1001);
    // An action takes 1,000 at most, and asks about the last of them too.
    expect([await run('Review', { notes }), await run('Review', { notes: notes.slice(1) })]).toEqual(['INVALID_PARAM', 'ok']);
    notes.push(await env.create('Note', { patient: refuses }));
    expect([await seen(), await run('Review', { notes: notes.slice(2) })]).toEqual([1001, 'CONSENT_DENIED']);
  });

  it('asks for no consent when no subject is involved', async () => {
    expect(await run('Paint', { room: await env.create('Room', { name: 'r' }), text: 'x' })).toBe('ok');
  });
});
