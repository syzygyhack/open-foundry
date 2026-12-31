/**
 * Every way to read, against every reason to withhold. An answer that leaves out a record has to be the
 * answer that there would be if the record did not exist: no value, ID, total, page or error may differ.
 *
 * Routes and query fields are taken from what the API generates. One that this file does not know how to ask fails.
 */
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { buildSchema, getNamedType, graphql, isObjectType } from 'graphql';
import type { GraphQLFieldResolver, GraphQLObjectType, GraphQLSchema } from 'graphql';
import { describe, expect, it } from 'vitest';
import { EngineEventEmitter, InMemoryEventBus, InMemoryObjectSetStore, LinkManager, ObjectManager, ObjectSetManager } from '@openfoundry/engine';
import { accessTypeName, generateGraphQLSchema, pluralNames } from '@openfoundry/odl';
import type { ObjectType } from '@openfoundry/odl';
import { compilePacks, findPacks } from '@openfoundry/packs';
import { AuthorizationService, ConsentService, MemoryConsentStore } from '@openfoundry/security';
import type { OpenFgaClientInterface } from '@openfoundry/security';
import { MemoryStorageProvider } from '@openfoundry/storage-memory';
import { createCdmRouter, OBJECT_SOURCE_TYPES } from '../cdm/router.js';
import { createFhirRouter } from '../fhir/index.js';
import { encodeCursor } from '../graphql/pagination.js';
import { generateResolvers } from '../graphql/resolver-generator.js';
import type { ApiDependencies, ResolverContext } from '../graphql/types.js';
import { generateRestRoutes } from '../rest/route-generator.js';
import { toOntologySchema } from '../storage-schema.js';

const { schema, fieldPermissions, dataSubjects } = compilePacks(findPacks({ dirs: [resolve(import.meta.dirname, '../../../../domain-packs')], names: ['nhs-acute'] }));
// A list of links with a person at the other end, which the pack does not have: the stays on a ward.
const admissions = schema.objectTypes.find((t) => t.name === 'Patient')!.fields.find((f) => f.name === 'admissions')!;
schema.objectTypes.find((t) => t.name === 'Ward')!.fields.push({
  ...admissions, name: 'stays', directives: admissions.directives.map((d) => (d.kind === 'link' ? { ...d, direction: 'INBOUND' as const } : d)),
});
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
const isAbout = (name: string): boolean => name === PATIENT || typeNamed(name)!.fields.some((f) => f.type.name === PATIENT && !has(f, 'link', 'computed'));

/**
 * One object of each type that the user sees, `kept`, and one of the type `hidden`, linked to all that it can be.
 * `alone`: the user has permission for no other of that type, so that an answer to nobody may give it away.
 */
async function world(hidden: string, reason: Reason, against: Reason = reason, alone = false) {
  const storage = new MemoryStorageProvider();
  const mine = { tenantId: 't1', actorId: 'u' };
  await storage.applySchema(mine, toOntologySchema(schema));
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
    const { _id } = await storage.createLink(mine, link, from, to, { reason: `mark ${label}` });
    names.set(_id, `${label}${link}`);
  };

  const type = typeNamed(hidden)!;
  let id = 'there-is-none';
  if (reason !== 'absent') {
    const ctx = reason === 'another tenant' ? { tenantId: 't2', actorId: 'u' } : mine;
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
        if (link.to === hidden) await connect(link.name, kept.get(link.from)!, id, 'HIDDEN');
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

  // OpenFGA knows no tenants: a grant on an object of another one is there, and to be told from one on nothing by nobody.
  if (reason === 'absent' && against !== 'another tenant') denied.add(id);
  if (alone) denied.add(kept.get(hidden)!);
  const mayView = (object: string): boolean => names.has(object) && !denied.has(object);
  const authorizationService = new AuthorizationService({
    check: async ({ object }: { object: string }) => ({ allowed: mayView(object.split(':')[1]!) }),
    listObjects: async ({ type: of }: { type: string }) => {
      const { name } = schema.objectTypes.find((t) => accessTypeName(t.name) === of)!;
      const all = await Promise.all(['t1', 't2'].map((tenantId) => storage.queryObjects({ tenantId, actorId: 'u' }, name, { and: [] }, { limit: 100 })));
      return { objects: all.flatMap((page) => page.items).filter((o) => mayView(o._id)).map((o) => `${of}:${o._id}`) };
    },
  } as unknown as OpenFgaClientInterface, fieldPermissions);
  const consentService = new ConsentService(new MemoryConsentStore(), authorizationService);
  for (const person of names.keys()) await consentService.recordConsent({ type: PATIENT, id: person }, 'DIRECT_CARE', refusing.has(person) ? 'DENY' : 'GRANT', undefined, 't1');

  const eventEmitter = new EngineEventEmitter(new InMemoryEventBus());
  const objectManager = new ObjectManager({ storage, schema, eventEmitter } as never);
  const objectSetManager = new ObjectSetManager(new InMemoryObjectSetStore(), objectManager);
  const deps = {
    schema, storage, objectManager, objectSetManager, linkManager: new LinkManager({ storage, schema, eventEmitter } as never),
    authorizationService, consentService, dataSubjects, manifestRegistry: new Map(),
  } as unknown as ApiDependencies;
  const set = await objectSetManager.create({
    name: 's', objectType: hidden, isPublic: true, createdBy: 'u', tenantId: 't1', aggregation: { fields: [{ field: '*', fn: 'count', alias: 'n' }] },
  } as never, mine);
  names.set(set.id, 'set');

  const user = { id: 'u', name: '', email: '', roles: ['clinician'], groups: [], tenantId: 't1' };
  const context = (): ResolverContext => ({ requestContext: { ...mine, traceId: 'trace' }, user, deps });
  /** With labels in place of IDs and of the time of this run, which differ from one world to the next. Dates in the objects stay. */
  const text = (answer: unknown): string => [...names].reduce((s, [from, label]) => s.replaceAll(from, label), JSON.stringify(answer))
    .replace(/20\d\d-\d\d-\d\dT[\d:.]+Z/g, 'time').replace(/"traceId":"[^"]*"/g, '"traceId":""');
  return { id, kept, set: set.id, deps, user, context, text };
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
    return depth > 0 ? [`${field.name} ${selection(of, depth - 1)}`] : [];
  });
  return `{ ${fields.join(' ') || '__typename'} }`;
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
      return [[name, asking(ask(() => ''), { shows })], [`${name}, first page of one`, ask(() => '(first: 1)')], [`${name}, second page of one`, asking(ask(() => `(first: 1, after: "${encodeCursor(0)}")`), { shows })]];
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
const isBlank = (value: unknown): boolean => typeof value === 'object' && value !== null && (value as Json)['_consentRestricted'] === true
  && Object.entries(value).every(([key, v]) => (key === 'id' ? v === 'HIDDEN' : key === '_consentRestricted' || isEmpty(v)));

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

/**
 * What today's answer shows of a withheld record, and v0.5 will not: a link whose other end the caller
 * has no permission for, as `open` shows it to somebody who has, and the ID of somebody who refuses,
 * where a field of GraphQL leads to one object. Takes out these two and nothing else.
 */
function withoutKnown(answer: unknown, reason: Reason, open: string): unknown {
  const isLink = (value: unknown): boolean => {
    const { id, resource } = (value ?? {}) as { id?: string; resource?: { id?: string } };
    return schema.linkTypes.some(({ name }) => [id, resource?.id].includes(`HIDDEN${name}`)) && open.includes(JSON.stringify(value));
  };
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (typeof value !== 'object' || value === null) return value;
    let gone = 0;
    const entries = Object.entries(value).flatMap(([key, v]): [string, unknown][] => {
      if (reason === 'refusal' && isBlank(v)) return [[key, null]];
      if (reason !== 'no permission' || !Array.isArray(v)) return [[key, walk(v)]];
      const rest = v.filter((item) => !isLink(item));
      gone += v.length - rest.length;
      // An empty bundle of FHIR has no entries.
      return key === 'entry' && rest.length === 0 ? [] : [[key, walk(rest)]];
    });
    // The total is beside the list, or in `pagination`.
    const less = (key: string, v: unknown): unknown => (['total', 'totalCount'].includes(key) && typeof v === 'number' ? v - gone
      : key === 'pagination' ? Object.fromEntries(Object.entries(v as object).map(([k, n]) => [k, less(k, n)])) : v);
    return Object.fromEntries(entries.map(([key, v]) => [key, gone > 0 ? less(key, v) : v]));
  };
  return walk(answer);
}

const reasonsFor = (name: string): Reason[] => ['no permission', 'another tenant', ...(isAbout(name) ? ['refusal' as const] : [])];

describe.each(schema.objectTypes.map((t) => t.name))('%s', (hidden) => {
  const asks = [...restAsks(hidden), ...graphqlAsks(hidden), ...viewAsks(hidden)];
  it.each(reasonsFor(hidden).flatMap((reason) => [[reason, 'one of several', false], [reason, 'the only one', true]] as const))('that is withheld does not show anywhere: %s, %s', async (reason, _, alone) => {
    const [without, withheld, shown] = [await world(hidden, 'absent', reason, alone), await world(hidden, reason, reason, alone), await world(hidden, 'shown', 'shown', alone)];
    const differ: string[] = [];
    for (const [name, ask] of asks) {
      const [expected, answer, open] = [without.text(await ask(without)), withheld.text(await ask(withheld)), shown.text(await ask(shown))];
      if (ask.shows) {
        // To somebody who may see it. Or nothing would be proven.
        expect(open, name).not.toBe(expected);
        expect(open, name).toMatch(/^(\[200,|\{"data":)/);
      }
      if (answer === expected || (!ask.byId && JSON.stringify(withoutKnown(JSON.parse(answer), reason, open)) === expected)) continue;
      if (reason === 'refusal' && ask.byId && isRefusal(JSON.parse(answer))) continue;
      let at = 0;
      while (expected[at] === answer[at]) at += 1;
      differ.push(`${name}\n    without it: ${expected.slice(Math.max(0, at - 90), at + 130)}\n    withheld:   ${answer.slice(Math.max(0, at - 90), at + 230)}`);
    }
    expect(differ).toEqual([]);
    expect(asks.filter(([, ask]) => ask.shows).length).toBeGreaterThan(12);
  }, 60_000);
});
