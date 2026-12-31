/**
 * The one way for a client to read objects and links. GraphQL, REST, FHIR and CDM give the answers
 * their form and their errors; what the caller may see is decided here:
 *
 * 1. the request: whether it names something that does not exist, or a field hidden from the caller;
 * 2. permission, for the object or for each of a list;
 * 3. the consent of everybody whom an object or link is about, before a page is cut;
 * 4. the fields: those that the roles of the caller do not see are null.
 *
 * An answer never tells why there is nothing. Only somebody who has permission and names one object
 * is told that consent withholds it, or an older version of it: the numbers of the versions stay.
 */

import type { FieldDefinition, LinkDirective, ObjectType } from '@openfoundry/odl';
import type {
  AggregateQuery, AggregateResult, ErrorCode, FilterExpression, OntologyLink, OntologyObject, QueryOptions,
} from '@openfoundry/spi';
import { assertAggregateFields, ERROR_CODES, OpenFoundryError } from '@openfoundry/spi';
import { paginateWithConsent, STORAGE_QUERY_MAX } from '../consent-pagination.js';
import type { ConsentGate } from '../consent/subjects.js';
import { consentGateFor, consentingFilter, filterLinksByConsent, linkConsentGates } from '../consent/subjects.js';
import type { ApiDependencies, ResolverContext } from '../graphql/types.js';
import {
  aggregateSortSourceFields, isPrimaryField, isVirtualField, linkPages, mapPrimaryField, mapPrimarySort,
  restrictedFieldNames, restrictedSearchFieldNames, toSnakeCase, visibleSearchFields,
} from '../utils.js';

/** An object that the caller may see. Fields named in `hidden` are null in it. */
export interface Shown { is: 'shown'; object: OntologyObject; hidden: readonly string[] }
/** Permitted, but somebody whom it is about does not consent. There is nothing of it but the ID that was asked for. */
export interface Withheld { is: 'withheld'; id: string; hidden: readonly string[] }
export interface Denied { is: 'denied' }
export interface Missing { is: 'missing' }

export interface Page<T> {
  items: T[];
  /** Of all that match and that the caller may see, as far as they were looked at. */
  total: number;
  /** Whether there are more. */
  more: boolean;
}
export interface Range { offset: number; limit: number }
type OrderBy = QueryOptions['orderBy'];
export type Direction = 'outbound' | 'inbound';

/** What a field that follows links leads to: the links themselves, or the objects at their other end. */
export type Linked = { of: 'links'; links: OntologyLink[] } | { of: 'objects'; objects: Shown[] };

export interface Reads {
  get(type: string, id: string): Promise<Shown | Withheld | Denied | Missing>;
  /** Names of fields are those of the type, as the client sent them. */
  list(type: string, query: { filter?: FilterExpression; orderBy?: OrderBy } & Range): Promise<Page<Shown>>;
  search(type: string, query: { query: string; fields?: string[]; filter?: FilterExpression } & Range): Promise<Page<Shown & { score: number }>>;
  aggregate(type: string, query: AggregateQuery): Promise<AggregateResult>;
  /** The versions that the caller may see, oldest first. Whom a record is about can change between them. */
  versions(type: string, id: string): Promise<{ is: 'shown'; versions: Shown[] } | Denied | Missing>;
  links(type: string, id: string, linkType: string, direction: Direction, range: Range): Promise<({ is: 'shown' } & Page<OntologyLink>) | Denied>;
  /** All links that there are or were. */
  allLinks(type: string, id: string, linkType: string, direction: Direction): Promise<{ is: 'shown'; links: OntologyLink[] } | Denied>;
  /** What a field with `@link` leads to from an object that the caller was shown. */
  follow(type: ObjectType, id: string, field: FieldDefinition, link: LinkDirective): Promise<Linked>;
}

function refuse(code: ErrorCode & keyof typeof ERROR_CODES, message: string): never {
  throw new OpenFoundryError({ code, category: ERROR_CODES[code], message });
}

/** Every field that the filter names, whatever shape it has: a `field` must not hide the branches beside it. */
function fieldsOf(filter: unknown): string[] {
  if (typeof filter !== 'object' || filter === null) return [];
  const { field, and, or, not } = filter as { field?: unknown; and?: unknown; or?: unknown; not?: unknown };
  return [
    ...(typeof field === 'string' ? [field] : []),
    ...[and, or].flatMap((branches) => (Array.isArray(branches) ? branches.flatMap(fieldsOf) : [])),
    ...fieldsOf(not),
  ];
}

/** `false` or an empty text is given too: it is no filter, and storage has to refuse it. */
const isGiven = <T>(value: T): value is NonNullable<T> => value !== undefined && value !== null;
const stored = new WeakMap<ObjectType, { name: string; isPrimary: boolean }[]>();
/** The fields that are part of an object, in the order of the type, looked up once and not for each object. */
function storedFields(type: ObjectType): { name: string; isPrimary: boolean }[] {
  let fields = stored.get(type);
  if (!fields) stored.set(type, fields = type.fields.filter((f) => !isVirtualField(f)).map((f) => ({ name: f.name, isPrimary: isPrimaryField(f) })));
  return fields;
}
/** How many questions about permission are open at a time, where there is one for each link. */
const CHECKS_AT_ONCE = 50;

const primaryOf = (type: ObjectType): string | undefined => type.fields.find(isPrimaryField)?.name;

function make(deps: ApiDependencies, { user, requestContext: ctx }: Pick<ResolverContext, 'user' | 'requestContext'>): Reads {
  const authz = deps.authorizationService;
  /** Whether links may be followed from an object, asked once for each. */
  const followed = new Map<string, Promise<boolean>>();

  const typeNamed = (name: string): ObjectType => deps.schema.objectTypes.find((t) => t.name === name)
    ?? refuse('TYPE_NOT_FOUND', `Object type "${name}" not found in schema`);
  const asked = new Map<string, Promise<boolean>>();
  const mayView = (type: string, id: string): Promise<boolean> => {
    const object = `${toSnakeCase(type)}:${id}`;
    let answer = asked.get(object);
    if (!answer) asked.set(object, answer = authz.check(`user:${user.id}`, 'viewer', object));
    return answer;
  };
  const isWithheld = async (gate: ConsentGate | undefined, object: OntologyObject): Promise<boolean> => (
    gate !== undefined && gate.isRestricted(object, user.id, ctx.tenantId)
  );

  const visibleFields = (type: ObjectType): Set<string> | undefined => authz.getVisibleFields(user.id, user.roles, type.name);
  const refuseHidden = (hidden: string[], what: string): void => {
    if (hidden.length > 0) refuse('FORBIDDEN', `Cannot ${what} redacted fields: ${hidden.join(', ')}`);
  };

  const show = (type: ObjectType, object: OntologyObject): Shown => {
    // `hidden` also names fields without a value, as whether there is one is hidden too, but none that follow links.
    const values: Record<string, unknown> = {};
    for (const { name, isPrimary } of storedFields(type)) values[name] = isPrimary ? object[`_${name}`] ?? object[name] : object[name];
    const { data, _redactedFields } = authz.redactFields(user.id, user.roles, type.name, { ...values, ...object, ...values } as OntologyObject);
    return { is: 'shown', object: data, hidden: _redactedFields.filter((name) => Object.hasOwn(values, name)) };
  };

  /** The filter with the objects for which the caller has permission. */
  const permitted = async (type: ObjectType, filter: FilterExpression | undefined): Promise<FilterExpression> => {
    const objects = await authz.listObjects(`user:${user.id}`, 'viewer', toSnakeCase(type.name));
    // `*` is said in development only. Storage leaves out what is deleted, so this holds for every object.
    const allowed: FilterExpression = objects.length === 1 && objects[0] === '*'
      ? { field: '_deleted_at', operator: 'exists', value: false }
      : { field: '_id', operator: 'in', value: objects.map((object) => object.split(':').pop()).filter((id) => id !== undefined && id !== '') };
    return isGiven(filter) ? { and: [allowed, mapPrimaryField(filter, primaryOf(type))] } : allowed;
  };

  /** One page of what `read` finds, without what consent withholds. */
  const pageOf = async <T>(
    { offset, limit }: Range, isGated: boolean, read: (range: Range) => Promise<{ items: T[]; total: number }>, consented: (items: T[]) => Promise<T[]>,
  ): Promise<Page<T>> => {
    if (isGated) {
      const { items, totalCount, hasNextPage } = await paginateWithConsent(offset, limit, (most) => read({ offset: 0, limit: most }), consented);
      return { items, total: totalCount, more: hasNextPage };
    }
    const { items, total } = await read({ offset, limit });
    return { items, total, more: offset + items.length < total };
  };

  /** Links are read by an ID alone, and permission is asked for one type: it has to be the type at that end. */
  const requireLink = (type: string, linkType: string, direction: Direction): void => {
    const declared = deps.schema.linkTypes.find(({ name }) => name === linkType);
    if (declared?.[direction === 'outbound' ? 'from' : 'to'] !== type) refuse('TYPE_NOT_FOUND', `${type} has no ${direction} links of the type ${linkType}`);
  };
  /**
   * The links of an object that the caller may see: those to an object for which there is permission
   * too, as the link says that it exists, and with the consent of everybody whom either end is about.
   */
  const openLinks = async (linkType: string, direction: Direction, links: OntologyLink[]): Promise<OntologyLink[]> => {
    const [end, idOf] = direction === 'outbound' ? ['to', '_toId'] as const : ['from', '_fromId'] as const;
    const other = deps.schema.linkTypes.find(({ name }) => name === linkType)![end];
    const gates = linkConsentGates(linkType, deps);
    const ids = [...new Set(links.map((link) => link[idOf]))];
    const open = new Set<OntologyLink>();
    for (let i = 0; i < ids.length; i += CHECKS_AT_ONCE) {
      const some = ids.slice(i, i + CHECKS_AT_ONCE);
      const answers = await Promise.all(some.map((id) => mayView(other, id)));
      const permitted = new Set(some.filter((_, n) => answers[n]));
      const those = links.filter((link) => permitted.has(link[idOf]));
      for (const link of gates ? await filterLinksByConsent(those, gates, user.id, ctx) : those) open.add(link);
    }
    return links.filter((link) => open.has(link));
  };
  /** At least `need` of those links, if there are so many, oldest first. */
  const readLinks = async (
    id: string, linkType: string, direction: Direction, need: number, options: { includeDeleted?: boolean; pageSize: number },
  ): Promise<OntologyLink[]> => {
    const found: OntologyLink[] = [];
    for await (const page of linkPages(deps.linkManager, id, linkType, direction, options, ctx)) {
      found.push(...await openLinks(linkType, direction, page));
      if (found.length >= need) break;
    }
    return found;
  };
  const showLinks = (linkType: string, links: OntologyLink[]): OntologyLink[] => (
    authz.redactFieldsBatch(user.id, user.roles, linkType, links).map(({ data }) => data)
  );

  const get: Reads['get'] = async (typeName, id) => {
    const type = typeNamed(typeName);
    if (!(await mayView(type.name, id))) return { is: 'denied' };
    const object = await deps.objectManager.get(type.name, id, ctx);
    if (!object) return { is: 'missing' };
    const shown = show(type, object);
    return (await isWithheld(consentGateFor(type, deps), object)) ? { is: 'withheld', id, hidden: shown.hidden } : shown;
  };

  return {
    get,

    async list(typeName, { filter, orderBy, offset, limit }) {
      const type = typeNamed(typeName);
      const visible = visibleFields(type);
      if (visible) refuseHidden(restrictedFieldNames([...fieldsOf(filter), ...(orderBy ?? []).map((o) => o.field)], visible, primaryOf(type)), 'filter or sort on');
      const [where, order, gate] = [await permitted(type, filter), mapPrimarySort(orderBy, primaryOf(type)), consentGateFor(type, deps)];
      const { items, ...page } = await pageOf<OntologyObject>({ offset, limit }, gate !== undefined, async (range) => {
        const found = await deps.objectManager.query(type.name, where, { ...range, ...(order ? { orderBy: order } : {}) }, ctx);
        return { items: found.items, total: found.totalCount };
      }, (objects) => gate!.filter(objects, user.id, ctx.tenantId));
      return { ...page, items: items.map((object) => show(type, object)) };
    },

    async search(typeName, { query, fields, filter, offset, limit }) {
      const type = typeNamed(typeName);
      const visible = visibleFields(type);
      if (visible) {
        refuseHidden([...restrictedFieldNames(fieldsOf(filter), visible, primaryOf(type)), ...restrictedSearchFieldNames(fields ?? [], visible, primaryOf(type))], 'search or filter on');
      }
      // Without names the search would look in all fields, the hidden ones too.
      const searched = fields ?? (visible && visibleSearchFields(visible, type.fields));
      const [where, gate] = [await permitted(type, filter), consentGateFor(type, deps)];
      const { items, ...page } = await pageOf<{ object: OntologyObject; score: number }>({ offset, limit }, gate !== undefined, async (range) => {
        const found = await deps.objectManager.search(type.name, { query, fields: searched, filter: where, ...range }, ctx);
        return { items: found.hits, total: found.totalCount };
      }, async (hits) => {
        const allowed = new Set(await gate!.filter(hits.map(({ object }) => object), user.id, ctx.tenantId));
        return hits.filter(({ object }) => allowed.has(object));
      });
      return { ...page, items: items.map(({ object, score }) => ({ ...show(type, object), score })) };
    },

    async aggregate(typeName, query) {
      const type = typeNamed(typeName);
      assertAggregateFields(query.fields);
      const { fields } = query;
      const visible = visibleFields(type);
      if (visible) {
        refuseHidden([...new Set([
          ...fields.filter((f) => f.field !== '*').map((f) => f.field),
          ...(query.groupBy ?? []),
          ...fieldsOf(query.filter),
          // The name of a result is not a field, and what goes into it is checked above.
          ...aggregateSortSourceFields(query.orderBy, fields, type.fields.map((f) => f.name)),
        ])].filter((name) => !visible.has(name)), 'aggregate over');
      }
      const filter = await consentingFilter(type, await permitted(type, query.filter), { user, requestContext: ctx }, deps);
      return deps.objectManager.aggregate(type.name, { ...query, filter }, ctx);
    },

    async versions(typeName, id) {
      const type = typeNamed(typeName);
      if (!(await mayView(type.name, id))) return { is: 'denied' };
      const current = await deps.objectManager.get(type.name, id, ctx);
      if (!current) return { is: 'missing' };
      const versions: OntologyObject[] = [];
      for (let v = 1; v <= (current._version ?? 1); v += 1) {
        const version = await deps.storage.getObjectAtVersion(ctx, type.name, id, v);
        if (version) versions.push(version);
      }
      const allowed = await consentGateFor(type, deps)?.filter(versions, user.id, ctx.tenantId) ?? versions;
      return { is: 'shown', versions: allowed.map((version) => show(type, version)) };
    },

    async links(type, id, linkType, direction, range) {
      requireLink(type, linkType, direction);
      if (!(await mayView(type, id))) return { is: 'denied' };
      const end = range.offset + range.limit;
      const need = Math.max(STORAGE_QUERY_MAX, end + 1);
      const found = await readLinks(id, linkType, direction, need, { pageSize: STORAGE_QUERY_MAX });
      // Not all that were found, which would depend on how many between them are hidden.
      return { is: 'shown', items: showLinks(linkType, found.slice(range.offset, end)), total: Math.min(found.length, need), more: found.length > end };
    },

    async allLinks(type, id, linkType, direction) {
      requireLink(type, linkType, direction);
      if (!(await mayView(type, id))) return { is: 'denied' };
      return { is: 'shown', links: showLinks(linkType, await readLinks(id, linkType, direction, Infinity, { includeDeleted: true, pageSize: 100 })) };
    },

    async follow(type, id, { type: { name: target, isList } }, { type: linkType, direction: declared, history }) {
      const of = target === linkType ? 'links' : 'objects';
      const nothing: Linked = of === 'links' ? { of, links: [] } : { of, objects: [] };
      // The object itself is blank if consent withholds it, but its fields are asked for all the same.
      const gate = consentGateFor(type, deps);
      const key = `${type.name}:${id}`;
      let may = followed.get(key);
      if (!may) followed.set(key, may = gate ? gate.filterIds([id], user.id, ctx).then((allowed) => allowed.has(id)) : Promise.resolve(true));
      if (!(await may)) return nothing;

      const direction = declared === 'INBOUND' ? 'inbound' : 'outbound';
      const most = isList ? STORAGE_QUERY_MAX : 1;
      const links = (await readLinks(id, linkType, direction, most, { pageSize: most, includeDeleted: history === true })).slice(0, most);
      if (of === 'links') return { of, links: showLinks(linkType, links) };
      const objects: Shown[] = [];
      for (const other of new Set(links.map((link) => (direction === 'outbound' ? link._toId : link._fromId)))) {
        const found = await get(target, other);
        // The caller did not ask for this one by its ID, so is not told that it is withheld.
        if (found.is === 'shown') objects.push(found);
      }
      return { of, objects };
    },
  };
}

const made = new WeakMap<object, Reads>();
/** For one request of one caller: what it has asked once, it does not ask again. */
export function readsFor(deps: ApiDependencies, request: Pick<ResolverContext, 'user' | 'requestContext'>): Reads {
  let reads = made.get(request);
  if (!reads) made.set(request, reads = make(deps, request));
  return reads;
}

/** To be called at each event of a subscription, all of which have one context: each is a request of its own. */
export function forgetReads(request: object): void {
  made.delete(request);
}

/** The form of an object in GraphQL and REST. One that is withheld has its ID and says so. */
export function toJson(type: ObjectType, found: Shown | Withheld): Record<string, unknown> {
  const { hidden } = found;
  const json: Record<string, unknown> = {};
  for (const { name, isPrimary } of storedFields(type)) {
    json[name] = found.is === 'shown' ? found.object[name] : isPrimary && !hidden.includes(name) ? found.id : null;
  }
  json['_redactedFields'] = hidden.length > 0 ? hidden : null;
  json['_consentRestricted'] = found.is === 'withheld';
  return json;
}

/** `COUNT` as `count`, which names the result if there is no alias. A saved aggregation keeps what was saved. */
export function lowerCased(fields: AggregateQuery['fields']): AggregateQuery['fields'] {
  assertAggregateFields(fields);
  return fields.map(({ field, fn, alias }) => ({ field, fn: fn.toLowerCase() as typeof fn, alias }));
}
