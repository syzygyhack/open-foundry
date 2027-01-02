/**
 * The one way for a client to read objects and links. GraphQL, REST, FHIR and CDM give the answers
 * their form and their errors; what the caller may see is decided here:
 *
 * 1. the request: whether it names something that does not exist, or a field hidden from the caller;
 * 2. permission, for the object or for each of a list;
 * 3. the consent of everybody whom an object or link is about, before a page is cut;
 * 4. the fields: those that the roles of the caller do not see are null;
 * 5. the audit: no answer about a type whose reads are audited is given before its record is stored.
 *
 * An answer never tells why there is nothing. Only somebody who has permission and names one object
 * is told that consent withholds it, or an older version of it: the numbers of the versions stay.
 */

import { subjectsOf } from '@openfoundry/engine';
import type { FieldDefinition, LinkDirective, LinkType, ObjectType } from '@openfoundry/odl';
import type {
  AggregateQuery, AggregateResult, ErrorCode, FilterExpression, OntologyLink, OntologyObject, QueryOptions,
} from '@openfoundry/spi';
import { assertAggregateFields, ERROR_CODES, everybody, OpenFoundryError } from '@openfoundry/spi';
import type { AuditedObject, AuditedPerson } from '@openfoundry/spi';
import type { LinksAsked, Standing, VisibleLink, VisibleLinks, VisibleObject } from '@openfoundry/storage-postgres';
import type { ApiDependencies, ResolverContext } from '../graphql/types.js';
import { isAudited, recorderFor } from './record.js';
import type { ReadRecord } from './record.js';
import {
  aggregateSortSourceFields, isPrimaryField, isVirtualField, mapPrimaryField, mapPrimarySort,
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
  total: number | null;
  /** Whether there are more. */
  more: boolean;
}
export interface Range { offset: number; limit: number }
/** Where a page begins or ends, instead of an offset. */
export type Place = Pick<QueryOptions, 'after' | 'before' | 'fromEnd'>;
type OrderBy = QueryOptions['orderBy'];
export type Direction = 'outbound' | 'inbound';

/** What a field that follows links leads to: the links themselves, or the objects at their other end. */
export type Linked = ({ of: 'links'; links: OntologyLink[] } | { of: 'objects'; objects: (Shown | Withheld)[] }) & {
  /** Of all that the caller may see, up to 10,000. Null above, or if nobody asked. */
  total: number | null;
  more: boolean;
  places: string[];
  /** Where the page ends, also if the last one on it is gone by now. */
  end?: string;
};

/**
 * For the audit: the fields that the answer will have of each object, by their names in the type. `all`: every field that
 * the caller may see, which is taken if nothing is said. `none`: nothing at all of the objects, such as a total alone.
 */
export type Given = readonly string[] | 'all' | 'none';

export interface Reads {
  get(type: string, id: string, given?: Given): Promise<Shown | Withheld | Denied | Missing>;
  /** Names of fields are those of the type, as the client sent them. */
  list(type: string, query: { filter?: FilterExpression; orderBy?: OrderBy; given?: Given; isExport?: boolean; place?: Place; count?: boolean } & Range): Promise<Page<Shown> & { places: string[] }>;
  search(type: string, query: { query: string; fields?: string[]; filter?: FilterExpression; given?: Given } & Range): Promise<Page<Shown & { score: number }>>;
  /** `keysGiven`: whether the answer says what it was grouped by, for the audit. */
  aggregate(type: string, query: AggregateQuery, keysGiven?: boolean): Promise<AggregateResult>;
  /** The versions that the caller may see, oldest first. Whom a record is about can change between them. */
  versions(type: string, id: string): Promise<{ is: 'shown'; versions: Shown[] } | Denied | Missing>;
  links(type: string, id: string, linkType: string, direction: Direction, range: Range): Promise<({ is: 'shown' } & Page<OntologyLink>) | Denied>;
  /** All links that there are or were. */
  allLinks(type: string, id: string, linkType: string, direction: Direction, given?: Given): Promise<{ is: 'shown'; links: OntologyLink[] } | Denied>;
  /** What a field with `@link` leads to from an object that the caller was shown. With `showWithheld`, those that consent withholds are in their place. */
  follow(type: ObjectType, id: string, field: FieldDefinition, link: LinkDirective, given?: Given, page?: { limit: number; after?: string; count: boolean }): Promise<Linked>;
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

function make(all: ApiDependencies, request: Pick<ResolverContext, 'user' | 'requestContext'>): Reads {
  const { access, fields: fieldPermissions, ...deps } = all;
  const { user, requestContext: ctx } = request;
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

  /** What the query that read these objects said of each, so that nobody asks again when their fields are followed. */
  const known = <T extends OntologyObject>(type: ObjectType, objects: T[]): T[] => {
    for (const object of objects) asked.set(`${type.name}:${object._id}`, Promise.resolve({ is: 'allowed', about: (object as VisibleObject)._about ?? [] }));
    return objects;
  };

  const visibleFields = (type: ObjectType): ReadonlySet<string> | undefined => fieldPermissions.visible(user.roles, type.name);
  const refuseHidden = async (type: ObjectType, kind: ReadRecord['kind'], hidden: string[], what: string): Promise<void> => {
    if (hidden.length === 0) return;
    if (isAudited(all, type)) await record({ kind, type: type.name, code: 'FORBIDDEN' });
    refuse('FORBIDDEN', `Cannot ${what} redacted fields: ${hidden.join(', ')}`);
  };

  const show = (type: ObjectType, object: OntologyObject): Shown => {
    // `hidden` also names fields without a value, as whether there is one is hidden too, but none that follow links.
    const values: Record<string, unknown> = {};
    for (const { name, isPrimary } of storedFields(type)) values[name] = isPrimary ? object[`_${name}`] ?? object[name] : object[name];
    // Whom it is about, and why the caller may see it, is for the audit.
    const { _about, ...rest } = object as VisibleObject;
    const { data, _redactedFields } = fieldPermissions.redact(user.roles, type.name, { ...values, ...rest, ...values } as OntologyObject);
    return { is: 'shown', object: data, hidden: _redactedFields.filter((name) => Object.hasOwn(values, name)) };
  };

  // ── The audit ──

  const record = recorderFor(all, request);
  /** The names of the fields that the answer has. */
  const fieldsGiven = ({ name, fields }: { name: string; fields: readonly FieldDefinition[] }, given: Given): string[] => {
    const seen = fieldPermissions.visible(user.roles, name);
    const names = fields.filter((f) => !isVirtualField(f) && (!seen || seen.has(f.name)));
    return (given === 'all' ? names : names.filter((f) => given !== 'none' && (given.includes(f.name) || (isPrimaryField(f) && given.includes('_id'))))).map((f) => f.name);
  };
  const entry = (object: OntologyObject | OntologyLink, ...about: (readonly AuditedPerson[] | undefined)[]): AuditedObject => (
    { type: object._type, id: object._id, version: object._version, ...everybody(...about) }
  );
  const entryOf = (object: OntologyObject): AuditedObject => entry(object, (object as VisibleObject)._about);
  /** If everybody allows it by now, somebody did not when it was read: what holds now let nobody in. */
  const withheld = (type: string, id: string, { is, about }: Standing): AuditedObject => (
    { type, id, withheld: true, ...everybody(is === 'allowed' ? about.map(({ ground: _ground, emergencyAccess: _access, ...person }) => person) : about) }
  );
  /** That it has no links, which says something about it too. */
  const nothingOf = (type: string, id: string, { about }: Standing): AuditedObject => ({ type, id, ...everybody(about) });
  /** Without permission. What was named can be anything that somebody typed, so that it is not recorded. */
  const denied = async (kind: ReadRecord['kind'], ...types: ObjectType[]): Promise<Denied | Missing> => {
    if (access.everyoneMay) return { is: 'missing' };
    if (types.some((type) => isAudited(all, type))) await record({ kind, type: types[0]!.name, code: 'FORBIDDEN' });
    return { is: 'denied' };
  };
  /** A page of a list or a search, also if there is nothing on it. */
  const recordPage = async (kind: ReadRecord['kind'], type: ObjectType, objects: OntologyObject[], given: Given): Promise<void> => {
    if (!isAudited(all, type)) return;
    await record({ kind, type: type.name, fields: fieldsGiven(type, given), objects: given === 'none' ? [] : objects.map(entryOf) });
  };

  const filterOf = (type: ObjectType, filter: FilterExpression | undefined): FilterExpression => (
    isGiven(filter) ? mapPrimaryField(filter, primaryOf(type)) : { and: [] }
  );

  /** Links are read by an ID alone, and permission is asked for one type: it has to be the type at that end. */
  const requireLink = (type: string, linkType: string, direction: Direction): { ends: [ObjectType, ObjectType]; declared: LinkType } => {
    const declared = deps.schema.linkTypes.find(({ name }) => name === linkType);
    const [near, far] = direction === 'outbound' ? ['from', 'to'] as const : ['to', 'from'] as const;
    if (declared?.[near] !== type) refuse('TYPE_NOT_FOUND', `${type} has no ${direction} links of the type ${linkType}`);
    return { ends: [typeNamed(type), typeNamed(declared[far])], declared };
  };
  const farIdOf = (link: OntologyLink, direction: Direction): string => (direction === 'outbound' ? link._toId : link._fromId);
  /** What several ask for at once, such as a field of all objects on a page, goes into one question. */
  const together = <T>(ask: (ids: string[]) => Promise<ReadonlyMap<string, T>>): ((ids: readonly string[]) => Promise<ReadonlyMap<string, T>>) => {
    let next: { ids: Set<string>; answer: Promise<ReadonlyMap<string, T>> } | undefined;
    return (ids) => {
      if (!next) {
        const all = new Set<string>();
        next = { ids: all, answer: new Promise<void>((done) => { setImmediate(done); }).then(() => { next = undefined; return ask([...all]); }) };
      }
      for (const id of ids) next.ids.add(id);
      return next.answer;
    };
  };
  const questions = new Map<string, ReturnType<typeof together<VisibleLinks>>>();
  /** The links of an object to what the caller may see. Whether they may see the object itself has to be asked before. */
  const linked = async (question: LinksAsked, id: string): Promise<VisibleLinks> => {
    const key = JSON.stringify(question);
    let ask = questions.get(key);
    if (!ask) questions.set(key, ask = together((ids) => access.linked(caller, question, ids)));
    return (await ask([id])).get(id)!;
  };
  const objects = new Map<string, ReturnType<typeof together<OntologyObject>>>();
  const objectsOf = async (type: ObjectType, ids: readonly string[]): Promise<ReadonlyMap<string, OntologyObject>> => {
    if (ids.length === 0) return new Map();
    let ask = objects.get(type.name);
    if (!ask) {
      objects.set(type.name, ask = together(async (all) => {
        const found = new Map<string, OntologyObject>();
        for (let from = 0; from < all.length; from += STORAGE_QUERY_MAX) {
          for (const object of known(type, await visible.named(type.name, all.slice(from, from + STORAGE_QUERY_MAX)))) found.set(object._id, object);
        }
        return found;
      }));
    }
    return ask(ids);
  };
  /** Of each link, as it is about the people at both its ends. */
  const linkEntries = (near: Standing, links: readonly VisibleLink[]): AuditedObject[] => links.map(({ link, far }) => ({
    ...entry(link, near.about, far.about),
    from: { type: link._fromType, id: link._fromId }, to: { type: link._toType, id: link._toId },
  }));
  const showLinks = (linkType: string, links: OntologyLink[]): OntologyLink[] => (
    links.map((link) => fieldPermissions.redact(user.roles, linkType, link).data)
  );

  /** The links of an object that the caller names, as `read` finds them. */
  const linksOf = async (
    type: string, id: string, linkType: string, direction: Direction, fields: Given, read: () => Promise<VisibleLinks>,
  ): Promise<{ is: 'shown'; items: OntologyLink[]; total: number | null; more: boolean } | Denied> => {
    const { ends: [near, far], declared } = requireLink(type, linkType, direction);
    const audit = isAudited(all, near) || isAudited(all, far);
    const [stands] = await standing(type, [id]);
    if (!stands) {
      await denied('links', near, far);
      return { is: 'denied' };
    }
    // A link says something about both its ends.
    if (stands.is === 'withheld') {
      if (audit) await record({ kind: 'links', type, id, objects: [withheld(type, id, stands)], code: 'CONSENT_DENIED' });
      return { is: 'shown', items: [], total: 0, more: false };
    }
    const { links, total, more } = await read();
    if (audit) await record({ kind: 'links', type, id, fields: fieldsGiven(declared, fields), objects: links.length > 0 ? linkEntries(stands, links) : [nothingOf(type, id, stands)] });
    return { is: 'shown', items: showLinks(linkType, links.map(({ link }) => link)), total, more };
  };

  return {
    async get(typeName, id, given = 'all') {
      const type = typeNamed(typeName);
      // The object and whether it may be seen are one question: between two, it could become a record about somebody else.
      const [object] = known(type, await visible.named(type.name, [id]));
      const fields = fieldsGiven(type, given);
      if (object) {
        if (isAudited(all, type)) await record({ kind: 'object', type: type.name, id, fields, objects: [entryOf(object)] });
        return show(type, object);
      }
      const stands = (await access.standing(caller, 'viewer', type.name, [id])).get(id);
      // To say that there is none would tell somebody without permission of the others. In development nobody is without.
      if (!stands) return denied('object', type);
      // With `allowed`, it was withheld until just now.
      if (isAudited(all, type)) await record({ kind: 'object', type: type.name, id, objects: [withheld(type.name, id, stands)], code: 'CONSENT_DENIED' });
      return { is: 'withheld', id, hidden: show(type, {} as OntologyObject).hidden };
    },

    async list(typeName, { filter, orderBy, offset, limit, given = 'all', isExport = false, place, count = true }) {
      const kind = isExport ? 'export' : 'list';
      const type = typeNamed(typeName);
      const fields = visibleFields(type);
      if (fields) await refuseHidden(type, kind, restrictedFieldNames([...fieldsOf(filter), ...(orderBy ?? []).map((o) => o.field)], fields, primaryOf(type)), 'filter or sort on');
      const order = mapPrimarySort(orderBy, primaryOf(type));
      const { items, totalCount, hasNextPage, places } = await visible.query(type.name, filterOf(type, filter), { offset, limit, ...place, count: count ? 'bounded' : 'none', ...(order && { orderBy: order }) });
      await recordPage(kind, type, known(type, items), given);
      return { items: items.map((object) => show(type, object)), total: totalCount, more: hasNextPage, places };
    },

    async search(typeName, { query, fields: named, filter, offset, limit, given = 'all' }) {
      const type = typeNamed(typeName);
      const fields = visibleFields(type);
      if (fields) {
        await refuseHidden(type, 'search', [...restrictedFieldNames(fieldsOf(filter), fields, primaryOf(type)), ...restrictedSearchFieldNames(named ?? [], fields, primaryOf(type))], 'search or filter on');
      }
      // Without names the search would look in all fields, the hidden ones too.
      const searched = named ?? (fields && visibleSearchFields(fields, type.fields));
      const { hits, totalCount, hasNextPage } = await visible.search(type.name, { query, fields: searched, filter: filterOf(type, filter), offset, limit });
      await recordPage('search', type, known(type, hits.map(({ object }) => object)), given);
      return { items: hits.map(({ object, score }) => ({ ...show(type, object), score })), total: totalCount, more: hasNextPage };
    },

    async aggregate(typeName, query, keysGiven = true) {
      const type = typeNamed(typeName);
      assertAggregateFields(query.fields);
      const { fields } = query;
      const seen = visibleFields(type);
      if (seen) {
        await refuseHidden(type, 'aggregate', restrictedFieldNames([
          ...fields.filter((f) => f.field !== '*').map((f) => f.field),
          ...(query.groupBy ?? []),
          ...fieldsOf(query.filter),
          // The name of a result is not a field, and what goes into it is checked above.
          ...aggregateSortSourceFields(query.orderBy, fields, type.fields.map((f) => f.name)),
        ], seen, primaryOf(type)), 'aggregate over');
      }
      const result = await visible.aggregate(type.name, { ...query, filter: filterOf(type, query.filter) });
      if (isAudited(all, type)) {
        // Whom the numbers are made of is not recorded, only who is named: by groups that are people or records.
        const objects: AuditedObject[] = [];
        for (const name of keysGiven ? query.groupBy ?? [] : []) {
          const of = name === '_id' ? type : deps.schema.objectTypes.find((t) => t.name === type.fields.find((f) => f.name === name)?.type.name);
          if (!of || !isAudited(all, of)) continue;
          const ids = [...new Set(result.groups.map(({ keys }) => keys[name]))].filter((id) => typeof id === 'string');
          const about = await access.consenting(caller, of.name, ids);
          objects.push(...ids.map((id) => ({ type: of.name, id, ...everybody(about.get(id)) })));
        }
        const over = new Set([...fields.map((f) => f.field), ...(query.groupBy ?? [])].map((name) => (name === '_id' ? primaryOf(type) ?? name : name)));
        await record({ kind: 'aggregate', type: type.name, fields: [...over].filter((name) => name !== '*'), objects });
      }
      return result;
    },

    async versions(typeName, id) {
      const type = typeNamed(typeName);
      const [stands] = await standing(type.name, [id]);
      if (!stands) return denied('history', type);
      const current = await deps.objectManager.get(type.name, id, ctx);
      if (!current) return { is: 'missing' };
      // Whom its links name counts for every version, as they are not part of any.
      const named = (await access.consenting(caller, type.name, [id], 'links')).get(id);
      if (!named) {
        if (isAudited(all, type)) await record({ kind: 'history', type: type.name, id, objects: [withheld(type.name, id, stands)], code: 'CONSENT_DENIED' });
        return { is: 'shown', versions: [] };
      }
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
      if (isAudited(all, type)) {
        // With the people whom each of them names, and what let the caller in.
        const objects = versions.flatMap((version, n) => (allowed.includes(version) ? [entry(version, about[n]!.flatMap((person) => allowing.get(person.type)!.get(person.id)!), named)] : []));
        await record({ kind: 'history', type: type.name, id, ...(objects.length > 0 ? { fields: fieldsGiven(type, 'all'), objects } : { objects: [withheld(type.name, id, stands)], code: 'CONSENT_DENIED' }) });
      }
      return { is: 'shown', versions: allowed.map((version) => show(type, version)) };
    },

    links: (type, id, linkType, direction, range) => (
      linksOf(type, id, linkType, direction, 'all', () => linked({ linkType, direction, ...range, count: true }, id))
    ),

    async allLinks(type, id, linkType, direction, given = 'all') {
      const found = await linksOf(type, id, linkType, direction, given, async () => {
        const links: VisibleLink[] = [];
        for (let after: string | undefined, more = true; more;) {
          const page = await linked({ linkType, direction, history: true, limit: STORAGE_QUERY_MAX, after, count: false }, id);
          for (const link of page.links) links.push(link);
          ({ more } = page);
          const end = page.links.at(-1)?.place;
          if (more && (end === undefined || end === after)) throw new Error(`The links "${linkType}" of ${id} do not go on from page to page`);
          after = end;
        }
        return { links, more: false, total: links.length };
      });
      return found.is === 'denied' ? found : { is: 'shown', links: found.items };
    },

    async follow(type, id, { name: field, type: { name: target, isList } }, { type: linkType, direction: declared, history, showWithheld }, given = 'all', { limit, after, count } = { limit: 1, count: false }) {
      const isLinks = target === linkType;
      const [near] = await standing(type.name, [id]);
      // The object itself is blank if consent withholds it, but its fields are asked for all the same.
      if (near?.is !== 'allowed') return { ...(isLinks ? { of: 'links', links: [] } : { of: 'objects', objects: [] }), total: count ? 0 : null, more: false, places: [] };

      const direction = declared === 'INBOUND' ? 'inbound' : 'outbound';
      const { ends: [, far], declared: followed } = requireLink(type.name, linkType, direction);
      const { links, total, more } = await linked({
        linkType, direction, history: history === true, withheld: !isLinks && isList && showWithheld === true, once: !isLinks, limit, after, count,
      }, id);
      const isRecorded = isAudited(all, type) || isAudited(all, far);
      /** What the links say of their ends is part of the answer, also where the object at the end is about nobody. */
      const recordField = async (of: readonly VisibleLink[], fields: string[], objects: AuditedObject[] = []): Promise<void> => {
        if (!isRecorded) return;
        const entries = given === 'none' ? [] : [...linkEntries(near, of), ...objects];
        await record({ kind: 'field', type: type.name, field, fields, objects: entries.length > 0 ? entries : [nothingOf(type.name, id, near)] });
      };
      if (isLinks) {
        await recordField(links, fieldsGiven(followed, given));
        return { of: 'links', links: showLinks(linkType, links.map(({ link }) => link)), total, more, places: links.map(({ place }) => place) };
      }
      const found = await objectsOf(far, links.filter((one) => one.far.is === 'allowed').map(({ link }) => farIdOf(link, direction)));
      const { hidden } = show(far, {} as OntologyObject);
      const named = links.map((one) => ({ ...one, farId: farIdOf(one.link, direction), object: one.far.is === 'allowed' ? found.get(farIdOf(one.link, direction)) : undefined }));
      // One that is not found although it was allowed is gone by now: nothing says that it is withheld.
      const shown = named.filter((one) => one.object ?? one.far.is === 'withheld');
      // Of somebody who is withheld only their own entry, as the answer has nothing of the link.
      await recordField(shown.filter(({ object }) => object), fieldsGiven(far, given),
        shown.flatMap(({ object, farId, far: stands }) => (object ? (isAudited(all, far) ? [entryOf(object)] : []) : [withheld(far.name, farId, stands)])));
      return {
        of: 'objects', objects: shown.map(({ object, farId }) => (object ? show(far, object) : { is: 'withheld' as const, id: farId, hidden })),
        total, more, places: shown.map(({ place }) => place), end: links.at(-1)?.place,
      };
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
