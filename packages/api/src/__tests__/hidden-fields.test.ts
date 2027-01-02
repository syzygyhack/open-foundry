/**
 * What the field permissions of the shipped packs hide is hidden on every way to read an
 * object over REST, GraphQL, CDM and FHIR, and in subscriptions: each value is a marker
 * that no answer may contain. The same requests by a user
 * who may see the field have to show it, or nothing would be proven.
 */
import { resolve } from 'node:path';
import { PubSub } from 'graphql-subscriptions';
import { buildSchema, graphql, isObjectType } from 'graphql';
import type { GraphQLFieldResolver } from 'graphql';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  EngineEventEmitter, InMemoryEventBus, InMemoryObjectSetStore, LinkManager, ObjectManager, ObjectSetManager,
} from '@openfoundry/engine';
import { generateGraphQLSchema, pluralNames } from '@openfoundry/odl';
import type { ObjectType } from '@openfoundry/odl';
import { compilePacks, findPacks } from '@openfoundry/packs';
import { FieldPermissions } from '@openfoundry/security';
import { MemoryStorageProvider } from '@openfoundry/storage-memory';
import { createCdmRouter } from '../cdm/index.js';
import { createFhirRouter } from '../fhir/index.js';
import { generateResolvers } from '../graphql/resolver-generator.js';
import type { ApiDependencies, ResolverContext } from '../graphql/types.js';
import { generateRestRoutes } from '../rest/route-generator.js';
import { toOntologySchema } from '../storage-schema.js';
import { fakeAccess, testCursors } from './fake-access.js';
import { createFilteredSubscription, createIdFilteredSubscription, TENANT } from '../subscriptions/subscription-manager.js';

const { schema, fieldPermissions, dataSubjects } = compilePacks(findPacks({ dirs: [resolve(import.meta.dirname, '../../../../domain-packs')] }));
const ctx = { tenantId: 't1', actorId: 'u' };
const lower = (name: string): string => name.charAt(0).toLowerCase() + name.slice(1);
const is = (field: ObjectType['fields'][number], kind: string): boolean => field.directives.some((d) => d.kind === kind);

const isStored = (f: ObjectType['fields'][number]): boolean => !['primary', 'link', 'computed'].some((k) => is(f, k));

const types = fieldPermissions.map(({ objectType, alwaysVisible, fieldsByRole }) => {
  const type = schema.objectTypes.find((t) => t.name === objectType)!;
  return {
    name: objectType,
    type,
    restricted: type.fields.filter((f) => isStored(f) && !alwaysVisible.includes(f.name)),
    /** A user without a role that matters, and one for each role. */
    viewers: [['nobody', [] as string[]] as const, ...Object.entries(fieldsByRole)],
  };
});
const COUNT = [{ field: '*', fn: 'COUNT', alias: 'n' }];

interface Requests {
  rest: (method: string, pattern: string, params?: Record<string, string>, query?: Record<string, string>, body?: unknown) => Promise<{ status: number; text: string }>;
  gql: (source: string) => Promise<string>;
  /** The answers of CDM and FHIR. */
  view: (path: string, query?: Record<string, string>) => Promise<string>;
}

async function newStorage(): Promise<MemoryStorageProvider> {
  const storage = new MemoryStorageProvider();
  await storage.applySchema(ctx, toOntologySchema(schema));
  return storage;
}

/** The API on this storage. Its users may see every object, and the subjects consent. */
async function setup(permissions: typeof fieldPermissions, given?: MemoryStorageProvider, subjects: readonly string[] = []) {
  const storage = given ?? await newStorage();
  const consenting = new Set(subjects);
  const access = fakeAccess({ schema, storage, dataSubjects }, { consents: ({ id }) => consenting.has(id) });
  const eventEmitter = new EngineEventEmitter(new InMemoryEventBus());
  const objectManager = new ObjectManager({ storage, schema, eventEmitter });
  const deps = {
    schema, storage, objectManager, linkManager: new LinkManager({ storage, schema, eventEmitter }),
    objectSetManager: new ObjectSetManager(new InMemoryObjectSetStore()),
    access, cursors: testCursors(), fields: new FieldPermissions(permissions), dataSubjects, manifestRegistry: new Map(), auditWriter: { writeAll: async () => undefined },
  } as unknown as ApiDependencies;

  const routes = generateRestRoutes(schema, deps);
  const graph = buildSchema(generateGraphQLSchema(schema));
  for (const [typeName, fields] of Object.entries(generateResolvers(schema, deps).resolvers as Record<string, Record<string, unknown>>)) {
    const target = graph.getType(typeName);
    if (!isObjectType(target)) continue;
    for (const [field, resolver] of Object.entries(fields)) {
      if (typeof resolver === 'function' && target.getFields()[field]) target.getFields()[field]!.resolve = resolver as GraphQLFieldResolver<unknown, unknown>;
    }
  }
  const run = (roles: string[]): Requests => {
    const user = { id: 'u', name: '', email: '', roles, groups: [], tenantId: 't1' };
    const context = (): ResolverContext => ({ requestContext: { ...ctx, traceId: 't' }, user, deps });
    return {
      rest: async (method, pattern, params = {}, query = {}, body = undefined) => {
        const route = routes.find((r) => r.method === method && r.pattern === pattern);
        if (!route) throw new Error(`no route ${method} ${pattern}`);
        const res = await route.handler({ method, path: pattern, params, query, body, user } as never, context());
        return { status: res.status, text: JSON.stringify(res.body) };
      },
      gql: async (source) => JSON.stringify(await graphql({ schema: graph, source, contextValue: context() })),
      view: async (path, query = {}) => {
        const request = { method: 'GET', path, query, user };
        return JSON.stringify([await createCdmRouter({ deps })(request), await createFhirRouter({ deps })(request as never)].map((r) => r.body));
      },
    };
  };
  return { deps, run, consenting };
}

/** Written out, so that a wrong role or field in a pack is not taken for what was meant. */
it('the shipped packs give these fields to these roles', () => {
  const identity = ['name', 'dateOfBirth', 'taxId'];
  const person = ['nhsNumber', 'name', 'family', 'given', 'dateOfBirth'];
  const record = ['patient', 'ward', 'destination'];
  expect(Object.fromEntries(fieldPermissions.map(({ objectType, fieldsByRole }) => [objectType, fieldsByRole]))).toEqual({
    Patient: {
      clinician: [...person, 'triageCategory', 'presentingComplaint'], nurse_in_charge: [...person, 'triageCategory', 'presentingComplaint'],
      admin: person, viewer: ['name', 'family', 'given'],
    },
    DischargeRecord: { clinician: [...record, 'notes'], nurse_in_charge: [...record, 'notes'], viewer: record },
    Customer: { compliance_analyst: identity, compliance_officer: identity, bsa_officer: identity },
    Account: { compliance_analyst: ['accountNumber'], compliance_officer: ['accountNumber'], bsa_officer: ['accountNumber'] },
    Supplier: { procurement_manager: ['contactEmail'], supply_chain_admin: ['contactEmail'] },
  });
});

describe.each(types)('hidden fields of $name', ({ name, type, restricted, viewers }) => {
  const { Many, many: plural } = pluralNames(type);
  const markers = new Map<string, unknown>();
  let id: string;
  let deps: ApiDependencies;
  let run: (roles: string[]) => Requests;

  beforeAll(async () => {
    const storage = await newStorage();
    const values: Record<string, unknown> = {};
    for (const [i, field] of type.fields.entries()) {
      if (!isStored(field)) continue;
      const hidden = restricted.includes(field);
      const members = schema.enums.find((e) => e.name === field.type.name)?.values;
      const marker = field.type.name.startsWith('Date') ? `19${10 + i}-07-13` : members ? members.at(-1)!.name : `mark${name}${field.name}`;
      if (hidden) markers.set(field.name, marker);
      values[field.name] = field.type.name === 'DateTime' ? `${marker}T00:00:00.000Z` : ['Int', 'Float'].includes(field.type.name) ? 1 : marker;
    }
    ({ _id: id } = await storage.createObject(ctx, name, values));
    // Another version, for the history.
    await storage.updateObject(ctx, name, id, values);

    ({ deps, run } = await setup(fieldPermissions, storage, [id, String(values['patient'])]));
  });

  const found = (text: string): string[] => [...markers].filter(([, marker]) => text.includes(String(marker))).map(([field]) => field).sort();
  const sees = (fields: readonly string[], among = restricted.map((f) => f.name)): string[] => among.filter((f) => fields.includes(f)).sort();
  /** A reference cannot be read as text over GraphQL: its field gives the object. */
  const plain = type.fields.filter((f) => isStored(f) && !schema.objectTypes.some((t) => t.name === f.type.name)).map((f) => f.name);
  const selection = `{ id ${plain.join(' ')} _redactedFields }`;
  const byRole = async (check: (as: ReturnType<typeof run>, fields: readonly string[], role: string) => Promise<void>): Promise<void> => {
    for (const [role, fields] of viewers) await check(run([role]), fields, role);
  };

  it('are some, and some role sees each', () => {
    expect(restricted.length).toBeGreaterThan(0);
    for (const { name: field } of restricted) expect(viewers.some(([, fields]) => fields.includes(field)), field).toBe(true);
  });

  it.each(['', '/:id', '/:id/history'])(`are not in the answer of GET ${plural}%s`, async (path) => {
    await byRole(async (as, fields, role) => {
      const { status, text } = await as.rest('GET', `/api/v1/${plural}${path}`, { id });
      expect(status).toBe(200);
      expect(text).toContain(id);
      expect(found(text), role).toEqual(sees(fields));
    });
  });

  it('are not in the answers of GraphQL', async () => {
    await byRole(async (as, fields, role) => {
      for (const source of [`{ ${lower(name)}(id: "${id}") ${selection} }`, `{ ${plural} { edges { node ${selection} } } }`]) {
        const text = await as.gql(source);
        expect(text).toContain(id);
        expect(found(text), role).toEqual(sees(fields, restricted.map((f) => f.name).filter((f) => plain.includes(f))));
      }
    });
  });

  const holders = schema.objectTypes.flatMap((t) => t.fields.flatMap((field) => {
    const link = field.directives.find((d) => d.kind === 'link');
    return link && field.type.name === name ? [{ holder: t.name, field: field.name, link, isList: field.type.isList }] : [];
  }));
  it.runIf(holders.length > 0)('are not in an object that a link leads to', async () => {
    for (const { holder, field, link, isList } of holders) {
      const { _id: from } = await deps.storage.createObject(ctx, holder, {});
      await (link.direction === 'OUTBOUND' ? deps.storage.createLink(ctx, link.type, from, id, {}) : deps.storage.createLink(ctx, link.type, id, from, {}));
      await byRole(async (as, fields, role) => {
        const text = await as.gql(`{ ${lower(holder)}(id: "${from}") { ${field} ${isList ? `{ edges { node ${selection} } }` : selection} } }`);
        expect(text, `${holder}.${field}`).toContain(id);
        expect(found(text), `${holder}.${field} for ${role}`).toEqual(sees(fields, restricted.map((f) => f.name).filter((f) => plain.includes(f))));
      });
    }
  });

  const virtual = type.fields.filter((f) => is(f, 'link') || is(f, 'computed')).map((f) => f.name);
  it.runIf(virtual.length > 0)('do not include fields that follow or count links, which are not in the answer at all', async () => {
    // As if storage had something under such a name.
    vi.spyOn(deps.objectManager, 'get').mockImplementationOnce(async () => (
      { ...(await deps.storage.getObject(ctx, name, id))!, ...Object.fromEntries(virtual.map((field) => [field, 'markVirtual'])) }
    ));
    const { text } = await run([]).rest('GET', `/api/v1/${plural}/:id`, { id });
    expect(text).not.toContain('markVirtual');
    const { data } = JSON.parse(text) as { data: { _redactedFields: string[] } };
    expect([...data._redactedFields].sort()).toEqual(restricted.map((f) => f.name).sort());
    const graph = JSON.parse(await run([]).gql(`{ ${lower(name)}(id: "${id}") { _redactedFields } }`)) as { data: Record<string, { _redactedFields: string[] }> };
    expect([...graph.data[lower(name)]!._redactedFields].sort()).toEqual(restricted.map((f) => f.name).sort());
    for (const field of virtual) {
      expect(Object.keys(data)).not.toContain(field);
      expect((await run([]).rest('GET', `/api/v1/${plural}`, {}, { [`filter[${field}]`]: 'x' })).status, field).toBeGreaterThanOrEqual(400);
      expect((await run([]).rest('POST', `/api/v1/${plural}/aggregate`, {}, {}, { fields: COUNT, groupBy: [field] })).status, field).toBeGreaterThanOrEqual(400);
    }
  });

  it('are not in the changes that a subscription sends, nor are any without consent', async () => {
    const topic = `${lower(name)}Changed`;
    const sent = async (object: string, role: string) => {
      const event = {
        changeType: 'UPDATED', object: { id: object, _type: name }, causedBy: null, timestamp: '',
        // Without the patient of a record: such a change does not show that there is one.
        previousValues: Object.fromEntries([...markers].filter(([field]) => field !== 'patient').map(([field, old]) => [field, { old, new: old }])),
      };
      const context = { user: { id: 'u', roles: [role] }, requestContext: ctx, deps } as unknown as ResolverContext;
      // Through the whole of a subscription, which may not deliver it at all.
      const answers = await Promise.all([createIdFilteredSubscription, createFilteredSubscription].map(async (create) => {
        const pubsub = new PubSub();
        const { subscribe, resolve: resolveEvent } = create(pubsub, topic);
        const events = subscribe(null, { id: object }, context);
        const next = events.next();
        await pubsub.publish(topic, { [TENANT]: 't1', [topic]: event });
        await new Promise((done) => { setTimeout(done, 5); });
        await events.return!();
        const { done, value } = await next;
        return done ? [] : [await resolveEvent(value, {}, context) as { object: { id: string }; previousValues: Record<string, unknown> | null }];
      }));
      return answers.flat();
    };
    const { _id: silent } = await deps.storage.createObject(ctx, name, { patient: 'nobody-asked' });
    for (const [role, fields] of viewers) {
      const events = await sent(id, role);
      expect(events, role).toHaveLength(2);
      for (const { previousValues } of events) {
        // Not even that a hidden field has changed.
        // The event does not say whose record it was, so consent cannot be checked.
        const expected = name === 'DischargeRecord' ? [] : sees(fields);
        expect(previousValues && Object.keys(previousValues).sort(), role).toEqual(expected.length > 0 ? expected : null);
        expect(Object.values(previousValues ?? {}), role).not.toContain(null);
      }
      if (!['Patient', 'DischargeRecord'].includes(name)) continue;
      // They do not even hear that there was a change.
      expect(await sent(silent, role), role).toEqual([]);
    }
  });

  it.runIf(name === 'Patient')('are not in the answer about a patient who does not consent, which has no other field either', async () => {
    const { _id: other } = await deps.storage.createObject(ctx, name, { name: 'markOther', status: 'ACTIVE' });
    const { data } = JSON.parse((await run(['clinician']).rest('GET', '/api/v1/patients/:id', { id: other })).text) as { data: Record<string, unknown> };
    expect(data).toMatchObject({ id: other, name: null, status: null, _consentRestricted: true });
    for (const field of virtual) expect(Object.keys(data)).not.toContain(field);
  });

  it('do not keep anybody from adding up by what the platform itself keeps of an object', async () => {
    for (const field of ['_createdAt', '_updatedAt']) {
      const filter = { field, operator: 'gt', value: '2000-01-01T00:00:00Z' };
      expect((await run(['clinician']).rest('POST', `/api/v1/${plural}/aggregate`, {}, {}, { fields: COUNT, filter })).status, field).toBe(200);
    }
  });

  it('are not in a saved set', async () => {
    await byRole(async (as, fields, role) => {
      const created = JSON.parse((await as.rest('POST', '/api/v1/object-sets', {}, {}, { name: 's', objectType: name })).text);
      const { status, text } = await as.rest('GET', '/api/v1/object-sets/:id/execute', { id: created.data.id });
      expect(status).toBe(200);
      expect(text).toContain(id);
      expect(found(text), role).toEqual(sees(fields));
    });
  });

  it('cannot be asked about by filter, order or group', async () => {
    await byRole(async (as, fields, role) => {
      for (const { name: field } of restricted) {
        const expected = fields.includes(field);
        const where = `${field} for ${role}`;
        const answers = async (request: Promise<{ status: number }>) => expect((await request).status, where).toBe(expected ? 200 : 403);
        await answers(as.rest('GET', `/api/v1/${plural}`, {}, { [`filter[${field}]`]: String(markers.get(field)) }));
        await answers(as.rest('POST', `/api/v1/${plural}/aggregate`, {}, {}, { fields: COUNT, groupBy: [field] }));
        await answers(as.rest('POST', `/api/v1/${plural}/aggregate`, {}, {}, { fields: [{ field, fn: 'COUNT' }] }));
        const has = { field, operator: 'exists', value: true };
        for (const filter of [has, { not: has }, { or: [{ and: [has] }] }]) await answers(as.rest('POST', `/api/v1/${plural}/aggregate`, {}, {}, { fields: COUNT, filter }));

        const saved = { filter: { field, operator: 'exists', value: true }, orderBy: [{ field, direction: 'asc' }], aggregation: { fields: [{ field: '*', fn: 'count', alias: 'n' }], groupBy: [field] } };
        for (const [key, run_] of [['filter', 'execute'], ['orderBy', 'execute'], ['aggregation', 'aggregate']] as const) {
          const made = JSON.parse((await as.rest('POST', '/api/v1/object-sets', {}, {}, { name: 's', objectType: name, [key]: saved[key] })).text);
          await answers(as.rest('GET', `/api/v1/object-sets/:id/${run_}`, { id: made.data.id }));
        }

        const refused = /redacted fields/;
        const asks = async (source: string) => (expected ? expect(await as.gql(source), where).not.toMatch(refused) : expect(await as.gql(source), where).toMatch(refused));
        await asks(`{ ${lower(name)}Aggregate(fields: [{ field: "*", fn: COUNT, alias: "n" }], groupBy: ["${field}"]) { groups { keys } } }`);
        if (plain.includes(field)) await asks(`{ ${plural}(orderBy: { ${field}: ASC }) { totalCount } }`);
        if (restricted.find((f) => f.name === field)!.type.name === 'String') {
          for (const filter of [`{ ${field}: { eq: "x" } }`, `{ NOT: { ${field}: { eq: "x" } } }`]) await asks(`{ search${Many}(query: "x", filter: ${filter}) { totalCount } }`);
        }
      }
    });
  });

  const searchable = type.fields.find((f) => is(f, 'searchable'))?.name;
  it.runIf(searchable)('are neither found nor shown by a search', async () => {
    const q = `mark${name}${searchable}`;
    await byRole(async (as, fields, role) => {
      const finds = fields.includes(searchable!) || !markers.has(searchable!);
      for (const text of [
        (await as.rest('GET', `/api/v1/${plural}/search`, {}, { q })).text,
        await as.gql(`{ search${Many}(query: "${q}") { hits { node ${selection} } } }`),
      ]) {
        expect(text.includes(id), role).toBe(finds);
        expect(found(text), role).toEqual(finds ? sees(fields) : []);
      }
      if (!finds) {
        expect((await as.rest('GET', `/api/v1/${plural}/search`, {}, { q, fields: searchable! })).status).toBe(403);
        expect(await as.gql(`{ search${Many}(query: "${q}", fields: ["${searchable}"]) { hits { node { id } } } }`)).toMatch(/redacted fields/);
      }
    });
  });

  it.runIf(['Patient', 'DischargeRecord'].includes(name))('are not in the CDM and FHIR views', async () => {
    await byRole(async (as, fields, role) => {
      for (const path of [`/${name}`, `/${name}/${id}`, `/${name}/export`]) {
        const seen = found(await as.view(path));
        expect(sees(seen, seen), `${path} ${role}`).toEqual(sees(fields, seen));
      }
      if (name !== 'Patient') return;
      const bundle = (await as.view('/Patient', { name: String(markers.get('name')) })).split('"Bundle"')[1] ?? '';
      expect(bundle.includes(id), role).toBe(fields.includes('name'));
      expect(sees(fields, found(bundle)), role).toEqual(found(bundle));
    });
    // They do show something to somebody.
    expect(found(await run(['clinician']).view(`/${name}/${id}`))).not.toEqual([]);
  });
});

describe('hidden fields of a link type', () => {
  it('are not in the links of an object, nor in a field that gives them', async () => {
    const { deps, run, consenting } = await setup([...fieldPermissions, { objectType: 'AdmittedTo', alwaysVisible: ['id', 'admissionDate'], fieldsByRole: { clinician: ['reason'] } }]);
    const { _id: patient } = await deps.storage.createObject(ctx, 'Patient', { name: 'P' });
    const { _id: ward } = await deps.storage.createObject(ctx, 'Ward', { name: 'W' });
    await deps.storage.createLink(ctx, 'AdmittedTo', patient, ward, { reason: 'markReason', admissionDate: '2026-01-01T00:00:00.000Z' });
    consenting.add(patient);
    for (const [role, sees] of [['clinician', true], ['nurse_in_charge', false]] as const) {
      for (const text of [
        (await run([role]).rest('GET', '/api/v1/patients/:id/links/:linkType', { id: patient, linkType: 'AdmittedTo' })).text,
        await run([role]).gql(`{ patient(id: "${patient}") { admissions { edges { node { admissionDate reason } } } } }`),
      ]) {
        expect(text).toContain('2026-01-01');
        expect(text.includes('markReason'), role).toBe(sees);
      }
    }
  });
});
