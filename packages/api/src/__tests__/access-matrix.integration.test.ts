/**
 * Every way to read, against every reason to withhold. An answer that leaves out a record has to be the
 * answer that there would be if the record did not exist: no value, ID, total, page or error may differ.
 *
 * Routes and query fields are taken from what the API generates. One that this file does not know how to ask fails.
 *
 * Requires PostgreSQL; set PG_TEST_URL or this is skipped.
 */
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { buildSchema, getNamedType, graphql, isObjectType } from 'graphql';
import type { GraphQLFieldResolver, GraphQLObjectType, GraphQLSchema } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EngineEventEmitter, InMemoryEventBus, InMemoryObjectSetStore, LinkManager, ObjectManager, ObjectSetManager } from '@openfoundry/engine';
import { accessTypeName, generateGraphQLSchema, pluralNames } from '@openfoundry/odl';
import type { LinkType, ObjectType } from '@openfoundry/odl';
import type { AuditRecord } from '@openfoundry/spi';
import { compilePacks, findPacks } from '@openfoundry/packs';
import { FieldPermissions } from '@openfoundry/security';
import { PostgresAccess, PostgresStorageProvider } from '@openfoundry/storage-postgres';
import { accessSqlOf } from '../access.js';
import { createCdmRouter, OBJECT_SOURCE_TYPES } from '../cdm/router.js';
import { parsePostgresUrl } from '../config.js';
import { createFhirRouter } from '../fhir/index.js';
import type { Cursors } from '../graphql/cursors.js';
import { generateResolvers } from '../graphql/resolver-generator.js';
import type { ApiDependencies, ResolverContext } from '../graphql/types.js';
import { readsFor } from '../reads/index.js';
import { generateRestRoutes } from '../rest/route-generator.js';
import { toOntologySchema } from '../storage-schema.js';

const { schema, fieldPermissions, dataSubjects } = compilePacks(findPacks({ dirs: [resolve(import.meta.dirname, '../../../../domain-packs')], names: ['nhs-acute'] }));
// A list of links with a person at the other end, which the pack does not have: the stays on a ward.
const admissions = schema.objectTypes.find((t) => t.name === 'Patient')!.fields.find((f) => f.name === 'admissions')!;
schema.objectTypes.find((t) => t.name === 'Ward')!.fields.push({
  ...admissions, name: 'stays', directives: admissions.directives.map((d) => (d.kind === 'link' ? { ...d, direction: 'INBOUND' as const } : d)),
});
const PG_TEST_URL = process.env['PG_TEST_URL'];
const dataSchema = `matrix_${process.pid}`;
let storage: PostgresStorageProvider;
let access: PostgresAccess;
beforeAll(async () => {
  if (!PG_TEST_URL) return;
  storage = new PostgresStorageProvider({ ...parsePostgresUrl(PG_TEST_URL), dataSchema });
  await storage.pool.query(`CREATE SCHEMA "${dataSchema}"`);
  await storage.applySchema({ tenantId: 'x', actorId: 'x' }, toOntologySchema(schema));
  // One grant for each object, so that each can be seen or not whatever it is linked to. What the rules of packs give is tested elsewhere.
  const permissionRules = ['type user', ...schema.objectTypes.map((t) => `type ${accessTypeName(t.name)}\n  relations\n    define viewer: [user]`)].join('\n');
  access = new PostgresAccess(storage, accessSqlOf({ schema, dataSubjects, permissionRules, relations: {} }, { exemption: false, everyoneMay: false, dataSchema }));
});
afterAll(async () => {
  await storage?.pool.query(`DROP SCHEMA "${dataSchema}" CASCADE`);
  for (const table of ['grants', 'consent']) await storage?.pool.query(`DELETE FROM access.${table} WHERE tenant_id LIKE $1`, [`${dataSchema}_%`]);
  await storage?.close();
});
let worlds = 0;

const sdl = generateGraphQLSchema(schema);
const graph = buildSchema(sdl);
const lower = (name: string): string => name.charAt(0).toLowerCase() + name.slice(1);
const typeNamed = (name: string): ObjectType | undefined => schema.objectTypes.find((t) => t.name === name);
const has = (field: ObjectType['fields'][number], ...kinds: string[]): boolean => field.directives.some((d) => kinds.includes(d.kind));
const stored = (type: ObjectType) => type.fields.filter((f) => !has(f, 'primary', 'link', 'computed'));

const isSearched = (type: ObjectType): boolean => type.fields.some((f) => has(f, 'searchable'));

/** No value of the hidden object is that of another. */
const HIDDEN_DAY = '1991-03-04';

/** Why the hidden object of a type is not given out. `absent` is the world without it. */
type Reason = 'absent' | 'shown' | 'no permission' | 'refusal' | 'another tenant';
const PATIENT = 'Patient';
/** Whether the object at one end is a record about the person at the other. */
const isRecord = ({ directives }: LinkType): boolean => directives.some((d) => d.kind === 'linkType' && (d.aboutSubject ?? 'NONE') !== 'NONE');
const isAbout = (name: string): boolean => name === PATIENT || typeNamed(name)!.fields.some((f) => f.type.name === PATIENT && !has(f, 'link', 'computed'));

/**
 * One object of each type that the user sees, `kept`, and one of the type `hidden`, linked to all that it can be.
 * `alone`: the user has permission for no other of that type, so that an answer to nobody may give it away.
 */
async function world(hidden: string, reason: Reason, alone = false) {
  const mine = { tenantId: `${dataSchema}_${worlds += 1}`, actorId: 'u' };
  const other = { tenantId: `${mine.tenantId}_other`, actorId: 'u' };
  const names = new Map<string, string>();
  const denied = new Set<string>();
  const refusing = new Set<string>();
  const kept = new Map<string, string>();
  const make = async (type: ObjectType, label: string, ctx = mine, patient = kept.get(PATIENT)): Promise<string> => {
    const isHidden = label === 'HIDDEN';
    const day = isHidden ? HIDDEN_DAY : '1990-01-02';
    const values = Object.fromEntries(stored(type).map(({ name, type: of }) => [name, of.name === PATIENT ? patient
      : typeNamed(of.name) ? kept.get(of.name)
        : of.name === 'Date' ? day : of.name === 'DateTime' ? `${day}T00:00:00.000Z` : ['Int', 'Float'].includes(of.name) ? (isHidden ? 8 : 7)
          : of.name === 'Boolean' ? isHidden : schema.enums.find((e) => e.name === of.name)?.values.at(isHidden ? -1 : 0)!.name ?? `mark ${label}`]));
    const { _id } = await storage.createObject(ctx, type.name, values);
    // Another version, for the history.
    await storage.updateObject(ctx, type.name, _id, values);
    names.set(_id, label);
    return _id;
  };
  for (const type of [...schema.objectTypes].sort((a, b) => Number(isAbout(a.name)) - Number(isAbout(b.name)) || Number(b.name === PATIENT) - Number(a.name === PATIENT))) {
    kept.set(type.name, await make(type, `kept${type.name}`));
  }

  const connect = async (link: string, from: string, to: string, label: string): Promise<void> => {
    const day = label === 'HIDDEN' ? HIDDEN_DAY : '1990-01-02';
    const own = schema.linkTypes.find((l) => l.name === link)!.fields.filter((f) => !has(f, 'primary', 'computed'));
    const values = Object.fromEntries(own.map(({ name, type: of }) => [name, of.name === 'Date' ? day : of.name === 'DateTime' ? `${day}T00:00:00.000Z` : ['Int', 'Float'].includes(of.name) ? 7
      : of.name === 'Boolean' ? true : schema.enums.find((e) => e.name === of.name)?.values[0]!.name ?? `mark ${label}`]));
    const { _id } = await storage.createLink(mine, link, from, to, values);
    names.set(_id, `${label}${link}`);
  };

  const type = typeNamed(hidden)!;
  let id = 'there-is-none';
  if (reason !== 'absent') {
    const ctx = reason === 'another tenant' ? other : mine;
    // Somebody whom the user may see, and who refuses.
    let person = kept.get(PATIENT)!;
    if (reason === 'refusal' && hidden !== PATIENT) {
      person = await make(typeNamed(PATIENT)!, 'refuses');
      refusing.add(person);
    }
    id = await make(type, 'HIDDEN', ctx, person);
    if (reason === 'no permission') denied.add(id);
    if (reason === 'refusal') refusing.add(id);
    if (reason !== 'another tenant') {
      for (const link of schema.linkTypes) {
        if (link.from === hidden) await connect(link.name, id, kept.get(link.to)!, 'HIDDEN');
        // Not one that makes the other object a record about the hidden person, as it would be withheld too: see below.
        if (link.to === hidden && !(hidden === PATIENT && isRecord(link))) await connect(link.name, kept.get(link.from)!, id, 'HIDDEN');
      }
    }
  } else if (hidden !== PATIENT && isAbout(hidden)) {
    // As in the world with a refusal, where there is one more person.
    refusing.add(await make(typeNamed(PATIENT)!, 'refuses'));
  }
  names.set(id, 'HIDDEN');
  for (const link of schema.linkTypes) {
    // Where an object can have one such link only, it is the one to the hidden object, in no world another.
    if ((link.to === hidden && link.cardinality.endsWith('_TO_ONE')) || (link.from === hidden && link.cardinality.startsWith('ONE_TO_'))) continue;
    await connect(link.name, kept.get(link.from)!, kept.get(link.to)!, 'kept');
  }

  if (alone) denied.add(kept.get(hidden)!);
  const types = new Map<string, string>();
  for (const { name } of schema.objectTypes) {
    for (const { tenantId } of [mine, other]) for (const o of (await storage.queryObjects({ tenantId, actorId: 'u' }, name, { and: [] }, { limit: 100 })).items) types.set(o._id, name);
  }
  for (const [object, type] of types) {
    // For an object of another tenant there is a grant in both, as somebody may have mistaken it for one of theirs.
    const tenants = object === id && reason === 'another tenant' ? [mine, other] : [mine];
    for (const { tenantId } of tenants) {
      if (!denied.has(object)) await storage.pool.query(`INSERT INTO access.grants (tenant_id, object_type, object_id, relation, user_id) VALUES ($1, $2, $3, 'viewer', 'u')`, [tenantId, type, object]);
      if (type === PATIENT) await storage.pool.query(`INSERT INTO access.consent (tenant_id, subject_type, subject_id, purpose, decision) VALUES ($1, $2, $3, 'DIRECT_CARE', $4)`, [tenantId, type, object, refusing.has(object) ? 'refused' : 'granted']);
    }
  }

  const records: AuditRecord[] = [];
  /** All that the audit has to name if it is in an answer: what is about a patient, and the links of such objects. */
  const audited = new Set([...types].filter(([, name]) => isAbout(name)).map(([object]) => object));
  for (const { name } of schema.linkTypes.filter((l) => isAbout(l.from) || isAbout(l.to))) {
    for (const row of (await storage.pool.query<{ _id: string }>(`SELECT "_id" FROM "${dataSchema}"."${accessTypeName(name)}" WHERE "_tenant_id" = $1`, [mine.tenantId])).rows) audited.add(row._id);
  }
  const eventEmitter = new EngineEventEmitter(new InMemoryEventBus());
  const objectManager = new ObjectManager({ storage, schema, eventEmitter } as never);
  const objectSetManager = new ObjectSetManager(new InMemoryObjectSetStore());
  const deps = {
    schema, storage, objectManager, objectSetManager, linkManager: new LinkManager({ storage, schema, eventEmitter } as never),
    access, cursors: numbered(), fields: new FieldPermissions(fieldPermissions), dataSubjects, manifestRegistry: new Map(),
    auditWriter: { writeAll: async (reads: AuditRecord[]) => { records.push(...reads); } },
  } as unknown as ApiDependencies;
  const set = await objectSetManager.create({
    name: 's', objectType: hidden, isPublic: true, createdBy: 'u', tenantId: mine.tenantId, aggregation: { fields: [{ field: '*', fn: 'count', alias: 'n' }] },
  } as never, mine);
  names.set(set.id, 'set');

  const user = { id: 'u', name: '', email: '', roles: ['clinician'], groups: [], tenantId: mine.tenantId };
  const context = (): ResolverContext => ({ requestContext: { ...mine, traceId: 'trace' }, user, deps });
  /** With labels in place of IDs and of the time of this run, which differ from one world to the next. Dates in the objects stay. */
  const text = (answer: unknown): string => [...names].reduce((s, [from, label]) => s.replaceAll(from, label), JSON.stringify(answer))
    .replaceAll(mine.tenantId, 'tenant').replace(/20\d\d-\d\d-\d\dT[\d:.]+Z/g, 'time').replace(/"traceId":"[^"]*"/g, '"traceId":""')
    // How many came before says nothing to a client: real ones are encrypted.
    .replace(/"cursor \d+"/g, '"cursor"');
  return { id, kept, set: set.id, deps, user, context, text, records, audited };
}
type World = Awaited<ReturnType<typeof world>>;
interface Ask {
  (w: World): Promise<unknown>;
  /** It names the hidden object. If consent is what withholds it, the answer says so, and nothing else. */
  byId?: boolean;
  /** Whoever may see the hidden object sees it here. */
  shows?: boolean;
}
const asking = (ask: Ask, about: { byId?: boolean; shows?: boolean }): Ask => Object.assign(ask, about);
const byId = (ask: Ask, isHidden: boolean): Ask => asking(ask, { byId: isHidden, shows: isHidden });

/** Every field that can be asked for, two objects deep. */
function selection(type: GraphQLObjectType, depth = 2): string {
  const fields = Object.values(type.getFields()).flatMap((field) => {
    const of = getNamedType(field.type);
    if (field.args.some((a) => a.type.toString().endsWith('!'))) return [];
    // An object that a stored reference names cannot be read yet: D8.
    const own = typeNamed(type.name)?.fields.find((f) => f.name === field.name);
    if (own && typeNamed(own.type.name) && !has(own, 'link')) return [];
    if (!isObjectType(of)) return [field.name];
    // The form of a page is no step further.
    return depth > 0 ? [`${field.name} ${selection(of, /(Connection|Edge|PageInfo)$/.test(of.name) ? depth : depth - 1)}`] : [];
  });
  return `{ __typename ${fields.join(' ')} }`;
}

function restAsks(hidden: string): [string, Ask][] {
  const routes = generateRestRoutes(schema, { schema } as never).filter((r) => !r.pattern.startsWith('/api/v1/actions/'));
  return routes.flatMap(({ method, pattern }): [string, Ask][] => {
    const type = schema.objectTypes.find((t) => pattern.split('/')[3] === pluralNames(t).many);
    const ask = (params: (w: World) => Record<string, string>, query = {}, body: unknown = undefined, roles = ['clinician']): Ask => async (w) => {
      const route = generateRestRoutes(schema, w.deps).find((r) => r.method === method && r.pattern === pattern)!;
      const user = { ...w.user, roles };
      const { status, body: answer } = await route.handler({ method, path: pattern, params: params(w), query, body, user } as never, { ...w.context(), user });
      return [status, answer];
    };
    const name = `${method} ${pattern}`;
    if (!type) {
      // They write a definition, and give no object.
      if (['POST /api/v1/object-sets', 'PUT /api/v1/object-sets/:id', 'DELETE /api/v1/object-sets/:id'].includes(name)) return [];
      if (!/^GET \/api\/v1\/object-sets(\/:id(\/execute|\/aggregate)?)?$/.test(name)) throw new Error(`This test does not know ${name}`);
      return [[name, asking(ask((w) => ({ id: w.set })), { shows: /execute|aggregate/.test(name) })]];
    }
    const theirs = (w: World): string => (type.name === hidden ? w.id : w.kept.get(type.name)!);
    const shows = type.name === hidden;
    const rest = pattern.slice(`/api/v1/${pluralNames(type).many}`.length);
    // Asked by somebody who sees no field, of one that there is.
    const field = stored(type).find((f) => f.type.name === 'String')?.name ?? 'id';
    const unseen = `${name} by a field that the user does not see`;
    switch (rest) {
      case '': return [[name, asking(ask(() => ({})), { shows })], [`${name}, first page of one`, ask(() => ({}), { limit: '1' })], [`${name}, second page of one`, asking(ask(() => ({}), { limit: '1', offset: '1' }), { shows })], [unseen, ask(() => ({}), { [`filter[${field}]`]: 'x' }, undefined, ['nobody'])]];
      case '/aggregate': return [[name, asking(ask(() => ({}), {}, { fields: [{ field: '*', fn: 'COUNT', alias: 'n' }] }), { shows })], [unseen, ask(() => ({}), {}, { fields: [{ field: '*', fn: 'COUNT', alias: 'n' }], groupBy: [field] }, ['nobody'])]];
      case '/search': return [[name, asking(ask(() => ({}), { q: 'mark' }), { shows: shows && isSearched(type) })], [`${name} for the hidden one`, asking(ask(() => ({}), { q: 'HIDDEN' }), { shows: shows && isSearched(type) })], [unseen, ask(() => ({}), { q: 'x', fields: field }, undefined, ['nobody'])]];
      case '/:id': case '/:id/history': return [[name, byId(ask((w) => ({ id: theirs(w) })), type.name === hidden)], [`${name} of one that is seen`, ask((w) => ({ id: w.kept.get(type.name)! }))]];
      case '/:id/links/:linkType': {
        const all = schema.linkTypes.flatMap((link) => (['outbound', 'inbound'] as const).filter((d) => link[d === 'outbound' ? 'from' : 'to'] === type.name)
        .flatMap((direction): [string, Ask][] => [
          [`${name} ${link.name} ${direction}`, byId(ask((w) => ({ id: theirs(w), linkType: link.name }), { direction }), type.name === hidden)],
          [`${name} ${link.name} ${direction} of one that is seen`, ask((w) => ({ id: w.kept.get(type.name)!, linkType: link.name }), { direction })],
        ]));
        // A type without links has the route too.
        return all.length > 0 ? all : [[name, asking(ask((w) => ({ id: theirs(w), linkType: schema.linkTypes[0]!.name })), { byId: type.name === hidden })]];
      }
      default: throw new Error(`This test does not know ${name}`);
    }
  });
}

const graphs = new WeakMap<World, GraphQLSchema>();
/** The schema with the resolvers of a world. Building it takes longer than all that is asked of it. */
function graphOf(w: World): GraphQLSchema {
  let own = graphs.get(w);
  if (own) return own;
  graphs.set(w, own = buildSchema(sdl));
  for (const [typeName, fields] of Object.entries(generateResolvers(schema, w.deps).resolvers as Record<string, Record<string, unknown>>)) {
    const target = own.getType(typeName);
    if (!isObjectType(target)) continue;
    for (const [name, resolver] of Object.entries(fields)) {
      if (typeof resolver === 'function' && target.getFields()[name]) target.getFields()[name]!.resolve = resolver as GraphQLFieldResolver<unknown, unknown>;
    }
  }
  return own;
}

/** In their order, as those of the gateway differ each time, and two answers are compared here. What is in one is encrypted: see `cursors.test.ts`. */
function numbered(): Cursors {
  const places: string[] = [];
  return {
    of: () => ({
      seal: (place: string) => `cursor ${(places.includes(place) ? places.indexOf(place) : places.push(place) - 1)}`,
      open: (cursor: string) => places[Number(cursor.slice('cursor '.length))]!,
    }),
  } as unknown as Cursors;
}

function graphqlAsks(hidden: string): [string, Ask][] {
  return Object.values(graph.getQueryType()!.getFields()).flatMap((field): [string, Ask][] => {
    const of = getNamedType(field.type);
    const wanted = isObjectType(of) ? selection(of, 4) : '';
    const ask = (args: (w: World) => string): Ask => async (w) => {
      return graphql({ schema: graphOf(w), source: `{ ${field.name}${args(w)} ${wanted} }`, contextValue: w.context() });
    };
    const type = schema.objectTypes.find((t) => [lower(t.name), pluralNames(t).many, `${lower(t.name)}Aggregate`, `search${pluralNames(t).Many}`].includes(field.name));
    const name = `query ${field.name}`;
    if (type) {
      const shows = type.name === hidden;
      if (field.name === lower(type.name)) {
        return [[name, byId(ask((w) => `(id: "${type.name === hidden ? w.id : w.kept.get(type.name)!}")`), type.name === hidden)], [`${name} that is seen`, ask((w) => `(id: "${w.kept.get(type.name)!}")`)]];
      }
      if (field.name.endsWith('Aggregate')) return [[name, asking(ask(() => '(fields: [{ field: "*", fn: COUNT, alias: "n" }])'), { shows })]];
      if (field.name.startsWith('search')) return [[name, asking(ask(() => '(query: "mark")'), { shows: shows && isSearched(type) })], [`${name} for the hidden one`, asking(ask(() => '(query: "HIDDEN")'), { shows: shows && isSearched(type) })]];
      return [[name, asking(ask(() => ''), { shows })], [`${name}, first page of one`, ask(() => '(first: 1)')], [`${name}, second page of one`, asking(async (w) => {
        const first = await graphql({ schema: graphOf(w), source: `{ page: ${field.name}(first: 1) { pageInfo { endCursor } } }`, contextValue: w.context() }) as unknown as { data: { page: { pageInfo: { endCursor: string } } } };
        w.records.length = 0;
        return ask(() => `(first: 1, after: "${first.data.page.pageInfo.endCursor}")`)(w);
      }, { shows })]];
    }
    switch (field.name) {
      case 'availableTools': case 'objectSets': case 'cdmMetadata': return [[name, ask(() => '')]];
      case 'objectSet': return [[name, ask((w) => `(id: "${w.set}")`)]];
      case 'cdmRecord': return OBJECT_SOURCE_TYPES.map((source) => [`${name} ${source}`, byId(ask((w) => `(sourceType: "${source}", id: "${source === hidden ? w.id : w.kept.get(source)!}")`), source === hidden)]);
      case 'cdmRecords': return OBJECT_SOURCE_TYPES.map((source) => [`${name} ${source}`, asking(ask(() => `(sourceType: "${source}")`), { shows: source === hidden })]);
      case 'cdmEncounters': return [[name, byId(ask((w) => `(patient: "${hidden === PATIENT ? w.id : w.kept.get(PATIENT)!}")`), hidden === PATIENT)]];
      default: throw new Error(`This test does not know ${name}`);
    }
  });
}

function viewAsks(hidden: string): [string, Ask][] {
  const theirs = (w: World, name: string): string => (name === hidden ? w.id : w.kept.get(name)!);
  const ask = (kind: 'CDM' | 'FHIR', path: (w: World) => string, query: (w: World) => Record<string, string> = () => ({})): Ask => async (w) => {
    const { status, body } = await (kind === 'CDM' ? createCdmRouter : createFhirRouter)({ deps: w.deps })({ method: 'GET', path: path(w), query: query(w), user: w.user } as never);
    return [status, body];
  };
  return [
    ...OBJECT_SOURCE_TYPES.flatMap((source): [string, Ask][] => [
      [`CDM ${source}`, asking(ask('CDM', () => `/${source}`), { shows: source === hidden })], [`CDM ${source}/:id`, byId(ask('CDM', (w) => `/${source}/${theirs(w, source)}`), source === hidden)], [`CDM ${source}/export`, asking(ask('CDM', () => `/${source}/export`), { shows: source === hidden })],
    ]),
    ['CDM Encounter', byId(ask('CDM', () => '/Encounter', (w) => ({ patient: theirs(w, PATIENT) })), hidden === PATIENT)],
    ['CDM Encounter of one that is seen', ask('CDM', () => '/Encounter', (w) => ({ patient: w.kept.get(PATIENT)! }))],
    ['FHIR Patient/:id', byId(ask('FHIR', (w) => `/Patient/${theirs(w, PATIENT)}`), hidden === PATIENT)],
    ['FHIR Patient by name', asking(ask('FHIR', () => '/Patient', () => ({ name: 'mark HIDDEN' })), { shows: hidden === PATIENT })],
    ['FHIR Patient by birthdate', asking(ask('FHIR', () => '/Patient', () => ({ birthdate: HIDDEN_DAY })), { shows: hidden === PATIENT })],
    ['FHIR Encounter', byId(ask('FHIR', () => '/Encounter', (w) => ({ patient: theirs(w, PATIENT) })), hidden === PATIENT)],
    ['FHIR Encounter of one that is seen', ask('FHIR', () => '/Encounter', (w) => ({ patient: w.kept.get(PATIENT)! }))],
  ];
}

type Json = Record<string, unknown>;
const isEmpty = (value: unknown): boolean => value === null || (Array.isArray(value) && value.length === 0);
/** A withheld object: its ID, that consent is why, and nothing else. */
const isEmptyPage = (value: unknown): boolean => isDeepStrictEqual({ ...value as object, __typename: '' }, {
  __typename: '', edges: [], pageInfo: { __typename: 'PageInfo', hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null }, totalCount: 0,
});
const isBlank = (value: unknown): boolean => typeof value === 'object' && value !== null && (value as Json)['_consentRestricted'] === true
  && Object.entries(value).every(([key, v]) => (key === 'id' ? v === 'HIDDEN' : key === '_consentRestricted' || key === '__typename' || isEmpty(v) || isEmptyPage(v)));

/** The whole of what may be said to somebody who has permission and names an object that consent withholds. */
function isRefusal(answer: unknown): boolean {
  const [status, body] = (Array.isArray(answer) ? answer : [200, answer]) as [number, Json];
  if (status === 403) {
    const denied = { code: 'CONSENT_DENIED', category: 'consent', message: 'Consent denied for this record.', retryable: false, details: {}, traceId: '', timestamp: 'time' };
    return [{ error: denied }, { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'forbidden', diagnostics: 'Consent denied for this patient' }] }]
      .some((said) => isDeepStrictEqual(body, said));
  }
  const errors = body['errors'] as { extensions: { code: string }; message: string }[] | undefined;
  if (errors) return errors.length === 1 && errors[0]!.message === 'Consent denied for this record.' && Object.values(body['data'] as Json).every((v) => v === null);
  const nothing = { resourceType: 'Encounter', total: 0, records: [] };
  return status === 200 && (isBlank(body['data']) || isBlank(Object.values((body['data'] ?? {}) as Json)[0]) || [
    { data: [] }, { data: [], pagination: { totalCount: 0, limit: 20, offset: 0, hasNextPage: false, hasPreviousPage: false } },
    nothing, { data: { cdmEncounters: nothing } }, { resourceType: 'Bundle', type: 'searchset', total: 0 },
  ].some((said) => isDeepStrictEqual(body, said)));
}

type Told = { edges: { node: unknown }[]; totalCount: number; pageInfo: Json };
/** The answer without the blanks that a field with `showWithheld` has for those who are withheld: nowhere else may there be any. */
function withoutTold(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutTold);
  if (typeof value !== 'object' || value === null) return value;
  const tells = typeNamed((value as Json)['__typename'] as string)?.fields.filter((f) => f.directives.some((d) => d.kind === 'link' && d.showWithheld)).map((f) => f.name) ?? [];
  const without = (page: Told): Told => {
    const edges = page.edges.filter(({ node }) => !isBlank(node));
    return {
      ...page, edges, totalCount: page.totalCount - (page.edges.length - edges.length),
      ...(edges.length === 0 && { pageInfo: { ...page.pageInfo, startCursor: null, endCursor: null } }),
    };
  };
  return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, withoutTold(v !== null && tells.includes(key) ? without(v as Told) : v)]));
}

/** Asks, and adds to `wrong` what the audit has too little or too much of. */
async function asked(w: World, name: string, ask: Ask, wrong: string[]): Promise<string> {
  w.records.length = 0;
  const answer = await ask(w);
  const said = JSON.stringify(answer);
  const objects = w.records.flatMap((r) => r.objects ?? []);
  const named = new Set(objects.flatMap(({ id, from, to, about = [] }) => [id, from?.id, to?.id, ...about.map((person) => person.id)]));
  // The answer repeats the ID that was asked for, and the audit does not.
  const denied = w.records.some((r) => r.code === 'FORBIDDEN');
  for (const id of w.audited) if (said.includes(id) && !named.has(id) && !denied) wrong.push(`${name}: the answer has ${w.text(id)}, and no record does`);
  for (const { type, id, version, withheld, about = [] } of objects) {
    if (typeNamed(type) && version !== undefined && !said.includes(id)) wrong.push(`${name}: a record has ${w.text(id)}, and the answer does not`);
    if (!withheld && about.some(({ ground }) => ground !== 'consent')) wrong.push(`${name}: ${w.text(id)} was given without a ground`);
    if (withheld && about.every(({ ground }) => ground)) wrong.push(`${name}: ${w.text(id)} was withheld, and everybody consents`);
  }
  // Values are never in the audit. Each text that there is has this word, and each date is of the nineties. An ID can have `1995-74` in it, but does not begin so.
  if (/mark |"199\d-\d\d-\d\d/.test(JSON.stringify(w.records))) wrong.push(`${name}: a record has a value`);
  return w.text(answer);
}

const reasonsFor = (name: string): Reason[] => ['no permission', 'another tenant', ...(isAbout(name) ? ['refusal' as const] : [])];

describe.skipIf(!PG_TEST_URL).each(schema.objectTypes.map((t) => t.name))('%s', (hidden) => {
  const asks = [...restAsks(hidden), ...graphqlAsks(hidden), ...viewAsks(hidden)];
  it.each(reasonsFor(hidden).flatMap((reason) => [[reason, 'one of several', false], [reason, 'the only one', true]] as const))('that is withheld does not show anywhere: %s, %s', async (reason, _, alone) => {
    const [without, withheld, shown] = [await world(hidden, 'absent', alone), await world(hidden, reason, alone), await world(hidden, 'shown', alone)];
    const differ: string[] = [];
    const wrong: string[] = [];
    let told = 0;
    for (const [name, ask] of asks) {
      const [expected, answer, open] = [await asked(without, name, ask, wrong), await asked(withheld, name, ask, wrong), await asked(shown, name, ask, wrong)];
      if (ask.shows && isAbout(hidden) && shown.records.length === 0) wrong.push(`${name}: no record`);
      if (ask.shows) {
        // To somebody who may see it. Or nothing would be proven.
        expect(open, name).not.toBe(expected);
        expect(open, name).toMatch(/^(\[200,|\{"data":)/);
      }
      if (answer === expected) continue;
      if (reason === 'refusal' && ask.byId && isRefusal(JSON.parse(answer))) continue;
      if (reason === 'refusal' && isDeepStrictEqual(withoutTold(JSON.parse(answer)), JSON.parse(expected))) {
        told += 1;
        continue;
      }
      let at = 0;
      while (expected[at] === answer[at]) at += 1;
      differ.push(`${name}\n    without it: ${expected.slice(Math.max(0, at - 90), at + 130)}\n    withheld:   ${answer.slice(Math.max(0, at - 90), at + 230)}`);
    }
    expect(differ).toEqual([]);
    expect([...new Set(wrong)]).toEqual([]);
    // Only a list of patients says so, that of a ward.
    expect(told > 0).toBe(reason === 'refusal' && hidden === PATIENT);
    expect(asks.filter(([, ask]) => ask.shows).length).toBeGreaterThan(12);
  }, 60_000);
});

describe.skipIf(!PG_TEST_URL)('a record about somebody by a link', () => {
  const link = schema.linkTypes.find((l) => isRecord(l) && l.to === PATIENT)!;

  it('is withheld if they refuse, whoever its fields name', async () => {
    const w = await world(link.from, 'shown');
    const reads = () => readsFor(w.deps, w.context());
    expect((await reads().get(link.from, w.id)).is).toBe('shown');
    // It names somebody who consents. Now a link says that it is about somebody else as well.
    const ctx = { tenantId: w.user.tenantId, actorId: 'u' };
    const { _id: person } = await storage.createObject(ctx, PATIENT, { nhsNumber: '1', name: 'R', dateOfBirth: '1950-01-01', status: schema.enums.find((e) => e.name === typeNamed(PATIENT)!.fields.find((f) => f.name === 'status')!.type.name)!.values[0]!.name });
    for (const old of (await storage.getLinks(ctx, w.id, link.name, 'outbound')).items) await storage.deleteLink(ctx, link.name, old._id);
    await storage.createLink(ctx, link.name, w.id, person, {});
    for (const [decision, is] of [['refused', 'withheld'], ['granted', 'shown']] as const) {
      await storage.pool.query(`INSERT INTO access.consent (tenant_id, subject_type, subject_id, purpose, decision) VALUES ($1, $2, $3, 'DIRECT_CARE', $4) ON CONFLICT (tenant_id, subject_type, subject_id, purpose) DO UPDATE SET decision = excluded.decision`, [ctx.tenantId, PATIENT, person, decision]);
      expect((await reads().get(link.from, w.id)).is, decision).toBe(is);
      // No version is given out either, though each names somebody who consents.
      expect(await reads().versions(link.from, w.id), decision).toMatchObject({ is: 'shown', versions: is === 'shown' ? [{}, {}] : [] });
      expect((await reads().list(link.from, { offset: 0, limit: 10 })).items.some((one) => one.object._id === w.id), decision).toBe(is === 'shown');
    }
  });
});

describe.skipIf(!PG_TEST_URL)('more than storage gives at once', () => {
  it('a page, a total and a sum are of all that the user may see, if only the last consent', async () => {
    const w = await world('Ward', 'absent');
    const ctx = { tenantId: w.user.tenantId, actorId: 'u' };
    await storage.pool.query(`INSERT INTO "${dataSchema}"."patient" ("_tenant_id", "_id", "_type", "nhs_number", "name", "date_of_birth", "status", "_created_at")
      SELECT $1, 'many' || n, 'Patient', 'n' || n, 'Many ' || n, '1950-01-01', p."status", now() + n * interval '1 second' FROM generate_series(1, 1500) n, "${dataSchema}"."patient" p WHERE p."_tenant_id" = $1 AND p."_id" = $2`, [ctx.tenantId, w.kept.get(PATIENT)]);
    await storage.pool.query(`INSERT INTO access.grants (tenant_id, object_type, object_id, relation, user_id) SELECT $1, 'Patient', 'many' || n, 'viewer', 'u' FROM generate_series(1, 1500) n`, [ctx.tenantId]);
    await storage.pool.query(`INSERT INTO access.consent (tenant_id, subject_type, subject_id, purpose, decision) SELECT $1, 'Patient', 'many' || n, 'DIRECT_CARE', CASE WHEN n > 1400 THEN 'granted' ELSE 'refused' END FROM generate_series(1, 1500) n`, [ctx.tenantId]);
    const reads = readsFor(w.deps, w.context());
    const filter = { field: 'name', operator: 'startsWith', value: 'Many' } as never;
    const page = await reads.list(PATIENT, { filter, offset: 90, limit: 20 });
    expect([page.items.map((one) => one.object._id), page.total, page.more]).toEqual([Array.from({ length: 10 }, (_, n) => `many${1491 + n}`), 100, false]);
    expect((await reads.aggregate(PATIENT, { filter, fields: [{ field: '*', fn: 'count', alias: 'n' }] })).groups[0]!.values['n']).toBe(100);
    expect((await reads.search(PATIENT, { query: 'Many', offset: 0, limit: 5 })).total).toBe(100);
    // A saved set with a limit.
    const set = await w.deps.objectSetManager!.create({ name: 'm', objectType: PATIENT, isPublic: true, createdBy: 'u', tenantId: ctx.tenantId, filter, limit: 7 } as never, ctx);
    const route = generateRestRoutes(schema, w.deps).find((r) => r.pattern === '/api/v1/object-sets/:id/execute')!;
    expect(await route.handler({ method: 'GET', path: '', params: { id: set.id }, query: {}, user: w.user } as never, w.context())).toMatchObject({ status: 200, body: { data: { length: 7 } } });
  });
});
