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

import { subjectsOf } from '@openfoundry/engine';
import type { FieldDefinition, LinkDirective, ObjectType } from '@openfoundry/odl';
import type {
  AggregateQuery, AggregateResult, ErrorCode, FilterExpression, OntologyLink, OntologyObject, QueryOptions,
} from '@openfoundry/spi';
import { assertAggregateFields, ERROR_CODES, OpenFoundryError } from '@openfoundry/spi';
import type { Standing } from '@openfoundry/storage-postgres';
import type { ApiDependencies, ResolverContext } from '../graphql/types.js';
import {
  aggregateSortSourceFields, isPrimaryField, isVirtualField, linkPages, mapPrimaryField, mapPrimarySort,
  restrictedFieldNames, restrictedSearchFieldNames, STORAGE_QUERY_MAX, visibleSearchFields,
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
export type Linked = { of: 'links'; links: OntologyLink[] } | { of: 'objects'; objects: (Shown | Withheld)[] };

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
  /** What a field with `@link` leads to from an object that the caller was shown. With `showWithheld`, those that consent withholds are in their place. */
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

const primaryOf = (type: ObjectType): string | undefined => type.fields.find(isPrimaryField)?.name;

function make({ access, fields: fieldPermissions, ...deps }: ApiDependencies, { user, requestContext: ctx }: Pick<ResolverContext, 'user' | 'requestContext'>): Reads {
  const caller = { tenantId: ctx.tenantId, userId: user.id };
  const visible = access.visible(caller);
  const typeNamed = (name: string): ObjectType => deps.schema.objectTypes.find((t) => t.name === name)
    ?? refuse('TYPE_NOT_FOUND', `Object type "${name}" not found in schema`);

  /** What was asked already, by type and ID. */
  const asked = new Map<string, Promise<Standing | undefined>>();
  /** How the caller stands to each of these objects, in their order. Undefined: without permission, or it is not there. */
  const standing = (type: string, ids: readonly string[]): Promise<(Standing | undefined)[]> => {
    const key = (id: string): string => `${type}:${id}`;
    const open = [...new Set(ids)].filter((id) => !asked.has(key(id)));
    if (open.length > 0) {
      const answer = access.standing(caller, 'viewer', type, open);
      for (const id of open) asked.set(key(id), answer.then((all) => all.get(id)));
    }
    return Promise.all(ids.map((id) => asked.get(key(id))!));
  };

  const visibleFields = (type: ObjectType): ReadonlySet<string> | undefined => fieldPermissions.visible(user.roles, type.name);
  const refuseHidden = (hidden: string[], what: string): void => {
    if (hidden.length > 0) refuse('FORBIDDEN', `Cannot ${what} redacted fields: ${hidden.join(', ')}`);
  };

  const show = (type: ObjectType, object: OntologyObject): Shown => {
    // `hidden` also names fields without a value, as whether there is one is hidden too, but none that follow links.
    const values: Record<string, unknown> = {};
    for (const { name, isPrimary } of storedFields(type)) values[name] = isPrimary ? object[`_${name}`] ?? object[name] : object[name];
    const { data, _redactedFields } = fieldPermissions.redact(user.roles, type.name, { ...values, ...object, ...values } as OntologyObject);
    return { is: 'shown', object: data, hidden: _redactedFields.filter((name) => Object.hasOwn(values, name)) };
  };
  const filterOf = (type: ObjectType, filter: FilterExpression | undefined): FilterExpression => (
    isGiven(filter) ? mapPrimaryField(filter, primaryOf(type)) : { and: [] }
  );

  /** Links are read by an ID alone, and permission is asked for one type: it has to be the type at that end. */
  const requireLink = (type: string, linkType: string, direction: Direction): void => {
    const declared = deps.schema.linkTypes.find(({ name }) => name === linkType);
    if (declared?.[direction === 'outbound' ? 'from' : 'to'] !== type) refuse('TYPE_NOT_FOUND', `${type} has no ${direction} links of the type ${linkType}`);
  };
  const farIdOf = (link: OntologyLink, direction: Direction): string => (direction === 'outbound' ? link._toId : link._fromId);
  /**
   * At least `need` of the links of an object that the caller may see, if there are so many, oldest first: those to
   * an object that they may see as well, as the link says that it exists. `withheld`: or whose consent is all that is missing.
   */
  const readLinks = async (
    id: string, linkType: string, direction: Direction, need: number, { withheld = false, ...options }: { includeDeleted?: boolean; pageSize: number; withheld?: boolean },
  ): Promise<OntologyLink[]> => {
    const far = deps.schema.linkTypes.find(({ name }) => name === linkType)![direction === 'outbound' ? 'to' : 'from'];
    const found: OntologyLink[] = [];
    for await (const page of linkPages(deps.linkManager, id, linkType, direction, options, ctx)) {
      const stands = await standing(far, page.map((link) => farIdOf(link, direction)));
      found.push(...page.filter((_, n) => stands[n] === 'allowed' || (withheld && stands[n] === 'withheld')));
      if (found.length >= need) break;
    }
    return found;
  };
  const showLinks = (linkType: string, links: OntologyLink[]): OntologyLink[] => (
    links.map((link) => fieldPermissions.redact(user.roles, linkType, link).data)
  );

  return {
    async get(typeName, id) {
      const type = typeNamed(typeName);
      // The object and whether it may be seen are one question: between two, it could become a record about somebody else.
      const [object] = await visible.named(type.name, [id]);
      if (object) return show(type, object);
      const stands = (await access.standing(caller, 'viewer', type.name, [id])).get(id);
      // To say that there is none would tell somebody without permission of the others. In development nobody is without.
      if (!stands) return { is: access.everyoneMay ? 'missing' : 'denied' };
      // With `allowed`, it was withheld until just now.
      return { is: 'withheld', id, hidden: show(type, {} as OntologyObject).hidden };
    },

    async list(typeName, { filter, orderBy, offset, limit }) {
      const type = typeNamed(typeName);
      const fields = visibleFields(type);
      if (fields) refuseHidden(restrictedFieldNames([...fieldsOf(filter), ...(orderBy ?? []).map((o) => o.field)], fields, primaryOf(type)), 'filter or sort on');
      const order = mapPrimarySort(orderBy, primaryOf(type));
      const { items, totalCount, hasNextPage } = await visible.query(type.name, filterOf(type, filter), { offset, limit, ...(order && { orderBy: order }) });
      return { items: items.map((object) => show(type, object)), total: totalCount, more: hasNextPage };
    },

    async search(typeName, { query, fields: named, filter, offset, limit }) {
      const type = typeNamed(typeName);
      const fields = visibleFields(type);
      if (fields) {
        refuseHidden([...restrictedFieldNames(fieldsOf(filter), fields, primaryOf(type)), ...restrictedSearchFieldNames(named ?? [], fields, primaryOf(type))], 'search or filter on');
      }
      // Without names the search would look in all fields, the hidden ones too.
      const searched = named ?? (fields && visibleSearchFields(fields, type.fields));
      const { hits, totalCount, hasNextPage } = await visible.search(type.name, { query, fields: searched, filter: filterOf(type, filter), offset, limit });
      return { items: hits.map(({ object, score }) => ({ ...show(type, object), score })), total: totalCount, more: hasNextPage };
    },

    async aggregate(typeName, query) {
      const type = typeNamed(typeName);
      assertAggregateFields(query.fields);
      const { fields } = query;
      const seen = visibleFields(type);
      if (seen) {
        refuseHidden(restrictedFieldNames([
          ...fields.filter((f) => f.field !== '*').map((f) => f.field),
          ...(query.groupBy ?? []),
          ...fieldsOf(query.filter),
          // The name of a result is not a field, and what goes into it is checked above.
          ...aggregateSortSourceFields(query.orderBy, fields, type.fields.map((f) => f.name)),
        ], seen, primaryOf(type)), 'aggregate over');
      }
      return visible.aggregate(type.name, { ...query, filter: filterOf(type, query.filter) });
    },

    async versions(typeName, id) {
      const type = typeNamed(typeName);
      if (!(await standing(type.name, [id]))[0]) return { is: access.everyoneMay ? 'missing' : 'denied' };
      const current = await deps.objectManager.get(type.name, id, ctx);
      if (!current) return { is: 'missing' };
      // Whom its links name counts for every version, as they are not part of any.
      if (!(await access.consenting(caller, type.name, [id], 'links')).has(id)) return { is: 'shown', versions: [] };
      const versions: OntologyObject[] = [];
      for (let v = 1; v <= (current._version ?? 1); v += 1) {
        const version = await deps.storage.getObjectAtVersion(ctx, type.name, id, v);
        if (version) versions.push(version);
      }
      // One whose people cannot be told is withheld.
      const about = versions.map((version) => subjectsOf(deps.schema, deps.dataSubjects, version));
      const people = new Map<string, Set<string>>();
      for (const person of about.flatMap((some) => some ?? [])) people.set(person.type, (people.get(person.type) ?? new Set()).add(person.id));
      const allowing = new Map(await Promise.all([...people].map(async ([of, ids]) => [of, await access.allowing(caller, of, [...ids])] as const)));
      const allowed = versions.filter((_, n) => about[n]?.every((person) => allowing.get(person.type)!.has(person.id)) ?? false);
      return { is: 'shown', versions: allowed.map((version) => show(type, version)) };
    },

    async links(type, id, linkType, direction, range) {
      requireLink(type, linkType, direction);
      const [stands] = await standing(type, [id]);
      if (!stands) return { is: 'denied' };
      // A link says something about both its ends.
      if (stands === 'withheld') return { is: 'shown', items: [], total: 0, more: false };
      const end = range.offset + range.limit;
      const need = Math.max(STORAGE_QUERY_MAX, end + 1);
      const found = await readLinks(id, linkType, direction, need, { pageSize: STORAGE_QUERY_MAX });
      // Not all that were found, which would depend on how many between them are hidden.
      return { is: 'shown', items: showLinks(linkType, found.slice(range.offset, end)), total: Math.min(found.length, need), more: found.length > end };
    },

    async allLinks(type, id, linkType, direction) {
      requireLink(type, linkType, direction);
      const [stands] = await standing(type, [id]);
      if (!stands) return { is: 'denied' };
      if (stands === 'withheld') return { is: 'shown', links: [] };
      return { is: 'shown', links: showLinks(linkType, await readLinks(id, linkType, direction, Infinity, { includeDeleted: true, pageSize: 100 })) };
    },

    async follow(type, id, { type: { name: target, isList } }, { type: linkType, direction: declared, history, showWithheld }) {
      const of = target === linkType ? 'links' : 'objects';
      // The object itself is blank if consent withholds it, but its fields are asked for all the same.
      if ((await standing(type.name, [id]))[0] !== 'allowed') return of === 'links' ? { of, links: [] } : { of, objects: [] };

      const direction = declared === 'INBOUND' ? 'inbound' : 'outbound';
      const most = isList ? STORAGE_QUERY_MAX : 1;
      const links = (await readLinks(id, linkType, direction, most, { pageSize: most, includeDeleted: history === true, withheld: of === 'objects' && isList && showWithheld === true })).slice(0, most);
      if (of === 'links') return { of, links: showLinks(linkType, links) };
      const ids = [...new Set(links.map((link) => farIdOf(link, direction)))];
      if (ids.length === 0) return { of, objects: [] };
      const far = typeNamed(target);
      // One that is not found although it was allowed is gone by now: nothing says that it is withheld.
      const stands = new Map((await standing(far.name, ids)).map((how, n) => [ids[n]!, how]));
      const found = new Map((await visible.named(far.name, ids.filter((one) => stands.get(one) === 'allowed'))).map((object) => [object._id, show(far, object)]));
      const { hidden } = show(far, {} as OntologyObject);
      return { of, objects: ids.map((one): Shown | Withheld | undefined => (stands.get(one) === 'withheld' ? { is: 'withheld', id: one, hidden } : found.get(one))).filter((o) => o !== undefined) };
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
