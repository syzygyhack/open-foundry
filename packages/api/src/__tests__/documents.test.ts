/**
 * The OpenAPI document says what the gateway does: it has each route and no other, each
 * parameter that is read and no other, and every answer has the form that it gives.
 */
import { Ajv } from 'ajv';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseOdl } from '@openfoundry/odl';
import { EngineEventEmitter, InMemoryObjectSetStore, LinkManager, ObjectManager, ObjectSetManager, isDay, isTime } from '@openfoundry/engine';
import { MemoryStorageProvider } from '@openfoundry/storage-memory';
import { PostgresStorageProvider } from '@openfoundry/storage-postgres';
import { generateConsentRoutes } from '../consent/router.js';
import { generateEmergencyRoutes } from '../emergency/router.js';
import { generateResolvers } from '../graphql/resolver-generator.js';
import type { ApiDependencies, AuthenticatedUserInfo, ResolverContext } from '../graphql/types.js';
import { generateRelationshipRoutes } from '../relationships/router.js';
import { generateOpenApiSpec } from '../rest/openapi.js';
import { generateRestRoutes } from '../rest/route-generator.js';
import type { RestRequest, RestResponse } from '../rest/types.js';
import { toOntologySchema } from '../storage-schema.js';
import { fakeAccess } from './fake-access.js';

const schema = parseOdl(`
extend schema @namespace(name: "test", version: "0.1.0")
enum Kind { GENERAL SPECIAL }
type Ward @objectType {
  id: ID! @primary
  name: String! @searchable
  kind: Kind!
  other: Kind
  beds: Int
  tags: JSON
  opened: Date
  cleaned: DateTime
  turnover: Duration
  place: GeoPoint
  page: URI
  budget: Decimal
  lead: Nurse
}
type Nurse @objectType { id: ID! @primary  name: String! }
type Room @objectType { id: ID! @primary }
type WorksIn @linkType(from: "Nurse", to: "Ward", cardinality: MANY_TO_MANY) { id: ID! @primary  since: Date }
"""Moves somebody"""
type Move @actionType(roles: ["matron", "admin"]) {
  "Who moves"
  nurse: Nurse! @param(permission: "can_move")
  to: [Ward!]! @param(permission: "editor")
  from: Ward @param(permission: "editor")
  seen: Ward @param(permission: "none")
  kind: Kind @param
  on: Date! @param
  hours: Int @param
  details: JSON @param
}
`);

/* eslint-disable @typescript-eslint/no-explicit-any */
const document = generateOpenApiSpec(schema) as any;
const user: AuthenticatedUserInfo = { id: 'u', name: 'U', email: '', roles: ['admin'], groups: [], tenantId: 't' };
const requestContext = { tenantId: 't', actorId: 'u', traceId: 'x' };
let deps: ApiDependencies;
let ward: string;
let nurse: string;

/** As it is, but that nothing may be there that is not described. Ajv takes `nullable` as OpenAPI 3.0 does: only beside a `type`, and an enum has to have null itself. */
const jsonSchema = (node: any): any => {
  if (Array.isArray(node)) return node.map(jsonSchema);
  if (typeof node !== 'object' || node === null) return node;
  const form = Object.fromEntries(Object.entries(node).map(([key, value]) => [key, jsonSchema(value)])) as any;
  if (form.type === 'object' && form.properties && form.additionalProperties === undefined) form.additionalProperties = false;
  return form;
};
const ajv = new Ajv({ strict: false, formats: { date: isDay, 'date-time': isTime, uri: (text) => URL.canParse(text), int32: true } });
ajv.addSchema({ $id: 'doc', components: jsonSchema(document.components) });

const templated = (pattern: string): string => pattern.replace(/:(\w+)/g, '{$1}');
const routes = () => [...generateRestRoutes(schema, deps), ...generateRelationshipRoutes(deps, new Map([['ward', new Set(['editor'])]]) as never), ...generateConsentRoutes(deps), ...generateEmergencyRoutes(deps)];

/** Asks a route, and holds the answer to the document. */
async function ask(method: string, pattern: string, status: number, request: Partial<RestRequest> = {}): Promise<any> {
  const res: RestResponse = await routes().find((r) => r.method === method && r.pattern === pattern)!.handler(
    { method, path: pattern, params: {}, query: {}, body: undefined, user, ...request }, { requestContext, user, deps } as ResolverContext,
  );
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  let described = document.paths[templated(pattern)]?.[method.toLowerCase()]?.responses?.[status];
  if (described?.$ref) described = document.components.responses[described.$ref.split('/').at(-1)];
  expect(described, `${method} ${pattern} ${status}`).toBeDefined();
  if (status === 204) return undefined;
  const form = jsonSchema(described.content['application/json'].schema);
  const valid = ajv.compile(JSON.parse(JSON.stringify(form).replaceAll('"#/components', '"doc#/components')));
  // As it is sent: without what is undefined.
  expect(valid(JSON.parse(JSON.stringify(res.body))) ? [] : valid.errors, `${method} ${pattern}: ${JSON.stringify(res.body)}`).toEqual([]);
  return res.body;
}

/** With PG_TEST_URL set the answers are those on PostgreSQL. */
const dataSchema = `documents_${process.pid}`;
let postgres: PostgresStorageProvider | undefined;

beforeAll(async () => {
  if (process.env['PG_TEST_URL']) {
    const url = new URL(process.env['PG_TEST_URL']);
    postgres = new PostgresStorageProvider({
      host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1), user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), dataSchema,
    });
    await postgres.pool.query(`CREATE SCHEMA ${dataSchema}`);
  }
  const storage = postgres ?? new MemoryStorageProvider();
  await storage.applySchema(requestContext, toOntologySchema(schema));
  const eventEmitter = new EngineEventEmitter({ publish: async () => undefined } as never);
  const objectManager = new ObjectManager({ storage, schema, eventEmitter });
  const linkManager = new LinkManager({ storage, schema, eventEmitter });
  deps = {
    schema, storage, auditWriter: { write: async () => undefined, writeAll: async () => undefined }, objectManager, linkManager, objectSetManager: new ObjectSetManager(new InMemoryObjectSetStore()),
    dataSubjects: new Map([['Nurse', { purpose: 'CARE', emergencyAccess: 'viewer' }]]), consentPurposes: ['CARE'],
    access: fakeAccess({ schema, storage, dataSubjects: new Map([['Nurse', { purpose: 'CARE' }]]) }),
    // Says that `beds` is hidden, and gives it.
    fields: { visible: () => undefined, redact: (_roles: readonly string[], _type: string, data: object) => ({ data, _redactedFields: ['beds'] }) },
    emergencies: { open: async () => ({ id: 'e', expiresAt: '2026-07-01T10:30:00Z' }), end: async (_caller: unknown, id: string) => (id === 'e' ? { subject: { type: 'Nurse', id: 'n' }, ended: [] } : undefined) },
    grants: { add: async () => undefined, remove: async () => undefined },
    manifestRegistry: { get: () => ({}) },
    actionExecutor: { execute: async () => ({ success: true, actionId: 'a', errors: [], affectedObjects: [{ type: 'Ward', id: ward, changeType: 'updated' }] }) },
  } as unknown as ApiDependencies;
  nurse = (await objectManager.create('Nurse', { name: 'Ada' }, requestContext))._id;
  ward = (await objectManager.create('Ward', { name: 'North', kind: 'GENERAL', beds: 3, tags: ['a', 1], opened: '2020-01-01', cleaned: '2026-07-01T10:30:00+01:00', turnover: 'PT45M', place: { lat: 51.5, lon: -0.1 }, page: 'https://example.org', budget: '12345678901234567890.10', lead: nurse }, requestContext))._id;
  await objectManager.create('Ward', { name: 'South', kind: 'SPECIAL' }, requestContext);
  await linkManager.createLink('WorksIn', nurse, ward, { since: '2021-01-01' }, requestContext);
});

afterAll(async () => {
  await postgres?.pool.query(`DROP SCHEMA ${dataSchema} CASCADE`);
  await postgres?.close();
});

describe('the OpenAPI document', () => {
  it('has every route, and no other', () => {
    const there = routes().map(({ method, pattern }) => `${method} ${templated(pattern)}`).sort();
    const described = Object.entries<object>(document.paths).flatMap(([path, methods]) => Object.keys(methods).map((method) => `${method.toUpperCase()} ${path}`)).sort();
    expect(described).toEqual(there);
  });

  it('is a valid schema in each of its parts, also for a type without links', () => {
    const forms: unknown[] = Object.values(document.components.schemas);
    const collect = (node: any): void => { if (typeof node === 'object' && node !== null) for (const [key, value] of Object.entries(node)) if (key === 'schema') forms.push(value); else collect(value); };
    collect(document.paths);
    for (const form of forms) expect(() => ajv.compile(JSON.parse(JSON.stringify(jsonSchema(form)).replaceAll('"#/components', '"doc#/components')))).not.toThrow();
  });

  it('has the parameters that are read, with their limits', async () => {
    const parameters = (path: string) => Object.fromEntries(document.paths[path].get.parameters.map(({ name, schema: form }: any) => [name, form]));
    expect(Object.keys(parameters('/api/v1/wards'))).toEqual(['limit', 'offset', ...['id', 'name', 'kind', 'other', 'beds', 'opened', 'cleaned', 'turnover', 'page', 'budget', 'lead'].map((f) => `filter[${f}]`)]);
    for (const path of ['/api/v1/wards', '/api/v1/wards/search', '/api/v1/wards/{id}/links/{linkType}', '/api/v1/object-sets/{id}/execute']) {
      expect(parameters(path)['limit'], path).toMatchObject({ default: 20, maximum: 100 });
    }
    expect((await ask('GET', '/api/v1/wards', 200)).pagination.limit).toBe(20);
    expect((await ask('GET', '/api/v1/wards', 200, { query: { limit: '5000' } })).pagination.limit).toBe(100);
    expect(parameters('/api/v1/wards/{id}/links/{linkType}')['direction']).toEqual({ type: 'string', enum: ['outbound', 'inbound'], default: 'outbound' });
  });

  it('gives the form of objects, lists, searches and histories', async () => {
    const list = await ask('GET', '/api/v1/wards', 200);
    expect(list.data).toHaveLength(2);
    expect((await ask('GET', '/api/v1/wards', 200, { query: { 'filter[beds]': '3' } })).data).toHaveLength(1);
    await ask('GET', '/api/v1/wards', 400, { query: { 'filter[nope]': 'x' } });
    for (const text of ['abc', '1.5', '', ' 3', '0x3', '1e999', '3000000000']) {
      expect((await ask('GET', '/api/v1/wards', 400, { query: { 'filter[beds]': text } })).error, text).toMatchObject({ code: 'INVALID_FILTER', message: 'filter[beds] takes a whole number.' });
    }
    expect((await ask('GET', '/api/v1/wards/:id', 200, { params: { id: ward } })).data.lead).toBe(nurse);
    await ask('GET', '/api/v1/wards/:id', 403, { params: { id: 'hidden' } });
    expect((await ask('GET', '/api/v1/wards/search', 200, { query: { q: 'North' } })).data).toHaveLength(1);
    await ask('GET', '/api/v1/wards/search', 400);
    expect((await ask('GET', '/api/v1/wards/:id/history', 200, { params: { id: ward } })).data).toHaveLength(1);
    await ask('GET', '/api/v1/wards/:id/history', 403, { params: { id: 'hidden' } });
  });

  it('says that there is no such object only in development, where nobody is without permission', async () => {
    const { access } = deps;
    for (const [everyoneMay, status] of [[false, 403], [true, 404]] as const) {
      deps.access = { ...access, everyoneMay };
      for (const path of ['/api/v1/wards/:id', '/api/v1/wards/:id/history']) await ask('GET', path, status, { params: { id: 'nobody' } });
    }
    deps.access = access;
  });

  it('takes a date that there is, and no other', async () => {
    const opened = (text: string, status: number) => ask('GET', '/api/v1/wards', status, { query: { 'filter[opened]': text } });
    expect((await opened('2020-01-01', 200)).data).toHaveLength(1);
    for (const text of ['nonsense', '2020-02-30', '2020-01-01T00:00:00Z', '1.1.2020']) expect((await opened(text, 400)).error, text).toMatchObject({ code: 'INVALID_FILTER', message: 'Filter on Ward: "opened" is compared with a day such as 2026-01-31' });
  });

  it('takes a time that there is, and no other', async () => {
    const cleaned = (text: string, status: number) => ask('GET', '/api/v1/wards', status, { query: { 'filter[cleaned]': text } });
    for (const text of ['2026-01-31T09:30:00Z', '2026-01-31T00:30:00+02:00', '2026-01-31T09:30:00.123Z']) await cleaned(text, 200);
    for (const text of ['nonsense', '2026-02-30T09:30:00Z', '2026-02-29T00:30:00+02:00', '2026-01-31T25:00:00Z', '31 Jan 2026', '2024-02-29', '2026-01-31T09:30:00']) expect((await cleaned(text, 400)).error, text).toMatchObject({ code: 'INVALID_FILTER', message: 'Filter on Ward: "cleaned" is compared with a time such as 2026-01-31T10:00:00Z' });
  });

  it('gives the form of links, whose direction is one of two', async () => {
    const links = (query: object, status = 200) => ask('GET', '/api/v1/wards/:id/links/:linkType', status, { params: { id: ward, linkType: 'WorksIn' }, query: query as never });
    expect((await links({ direction: 'inbound' })).data).toHaveLength(1);
    expect((await links({}, 404)).error.message).toBe('Ward has no outbound links of the type WorksIn');
    for (const direction of ['sideways', '', ['inbound', 'outbound']]) expect((await links({ direction }, 400)).error.message).toBe('"direction" is "outbound" or "inbound".');
    await ask('GET', '/api/v1/wards/:id/links/:linkType', 403, { params: { id: 'hidden', linkType: 'WorksIn' }, query: { direction: 'inbound' } as never });
    await ask('GET', '/api/v1/wards/:id/links/:linkType', 404, { params: { id: ward, linkType: 'Nothing' } });
  });

  it('gives the form of aggregates and saved sets', async () => {
    const aggregation = { fields: [{ field: 'beds', fn: 'SUM', alias: 'beds' }], groupBy: ['kind'] };
    expect((await ask('POST', '/api/v1/wards/aggregate', 200, { body: aggregation })).data.groups).toHaveLength(2);
    await ask('POST', '/api/v1/wards/aggregate', 400, { body: { ...aggregation, filter: 'x' } });
    const { data: { id } } = await ask('POST', '/api/v1/object-sets', 201, { body: { name: 'all', objectType: 'Ward', aggregation } });
    await ask('POST', '/api/v1/object-sets', 400, { body: { name: 'all' } });
    // What would be refused when it is run.
    const budget = async (fn: string) => (await ask('POST', '/api/v1/wards/aggregate', 200, { body: { fields: [{ field: 'budget', fn, alias: 'it' }] } })).data.groups[0].values.it;
    expect([await budget('SUM'), await budget('COUNT')]).toEqual(['12345678901234567890.1', 1]);
    expect((await ask('GET', '/api/v1/wards', 200, { query: { 'filter[budget]': '12345678901234567890.100' } })).data).toHaveLength(1);
    await ask('GET', '/api/v1/wards', 400, { query: { 'filter[budget]': '1e5' } });
    for (const field of ['opened', 'name', '*']) await ask('POST', '/api/v1/object-sets', 400, { body: { name: 'all', objectType: 'Ward', aggregation: { fields: [{ field, fn: 'max' }] } } });
    const params = { id };
    await ask('GET', '/api/v1/object-sets', 200);
    await ask('GET', '/api/v1/object-sets/:id', 200, { params });
    await ask('PUT', '/api/v1/object-sets/:id', 200, { params, body: { limit: 1, filter: { field: 'kind', operator: 'eq', value: 'SPECIAL' }, orderBy: [{ field: 'name', direction: 'asc' }] } });
    expect((await ask('GET', '/api/v1/object-sets/:id/execute', 200, { params })).data).toHaveLength(1);
    await ask('GET', '/api/v1/object-sets/:id/aggregate', 200, { params });
    await ask('DELETE', '/api/v1/object-sets/:id', 204, { params });
    for (const [method, tail] of [['GET', ''], ['PUT', ''], ['DELETE', ''], ['GET', '/execute'], ['GET', '/aggregate']]) await ask(method!, `/api/v1/object-sets/:id${tail}`, 404, { params, body: {} });
  });

  it('gives the form of actions, relationships and consent', async () => {
    await ask('POST', '/api/v1/actions/Move', 200, { body: {} });
    const editor = { user: 'x', relation: 'editor', objectType: 'Ward', objectId: ward };
    await ask('POST', '/api/v1/relationships', 200, { body: editor });
    await ask('DELETE', '/api/v1/relationships', 200, { body: editor });
    await ask('POST', '/api/v1/relationships', 400, { body: {} });
    await ask('POST', '/api/v1/consent', 400, { body: {} });
    (deps as any).consentService = { recordConsent: async () => undefined };
    await ask('POST', '/api/v1/consent', 200, { body: { subject: nurse, decision: 'GRANT' } });
    await ask('POST', '/api/v1/consent', 404, { body: { subject: 'nobody', decision: 'GRANT' } });
    await ask('POST', '/api/v1/emergency-access', 400, { body: {} });
    await ask('POST', '/api/v1/emergency-access', 200, { body: { subject: nurse, reason: 'r' } });
    await ask('POST', '/api/v1/emergency-access', 403, { body: { subject: 'nobody', reason: 'r' } });
    await ask('DELETE', '/api/v1/emergency-access/:id', 204, { params: { id: 'e' } });
    await ask('DELETE', '/api/v1/emergency-access/:id', 404, { params: { id: 'other' } });
  });
});

describe('what an action takes', () => {
  const properties = {
    nurse: { type: 'string', description: 'Who moves' },
    to: { type: 'array', items: { type: 'string', description: 'ID of a Ward' } },
    from: { type: 'string', description: 'ID of a Ward' },
    seen: { type: 'string', description: 'ID of a Ward' },
    kind: { type: 'string', enum: ['GENERAL', 'SPECIAL'] },
    on: { type: 'string', format: 'date' },
    hours: { type: 'integer' },
    details: {},
  };

  it('is what availableTools says, with the permissions and roles that it needs', () => {
    const { resolvers } = generateResolvers(schema, { ...deps, cdmEnabled: false });
    const [tool] = (resolvers['Query']!['availableTools'] as any)(null, {}, {});
    expect(tool).toMatchObject({
      name: 'Move', kind: 'ACTION', description: 'Moves somebody',
      requiredPermissions: ['nurse:can_move', 'ward:editor'], requiredRoles: ['matron', 'admin'],
    });
    expect(tool.parameters).toEqual({ type: 'object', properties, required: ['nurse', 'to', 'on'], additionalProperties: false });
    expect(Object.keys(tool.returnType.properties)).toEqual(['success', 'actionId', 'errors', 'affectedObjects']);
  });

  it('is the same in OpenAPI', () => {
    const { schema: form } = document.paths['/api/v1/actions/Move'].post.requestBody.content['application/json'];
    expect(form.required).toEqual(['nurse', 'to', 'on']);
    expect(form.properties.to).toEqual(properties.to);
    expect(form.properties.kind).toEqual({ type: 'string', enum: ['GENERAL', 'SPECIAL', null], nullable: true });
    expect(form.properties.hours).toEqual({ type: 'integer', nullable: true });
  });
});
