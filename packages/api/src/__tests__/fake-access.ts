/**
 * In place of the checks in PostgreSQL, for tests of something else: a test says who may see what and who consents,
 * and the objects are those of the storage in memory. What the checks decide is tested on PostgreSQL, by
 * `access-matrix.integration.test.ts` and in the storage package.
 */
import { randomBytes } from 'node:crypto';
import { vi } from 'vitest';
import { subjectsOf } from '@openfoundry/engine';
import type { DataSubjects, LinkManager, ObjectManager } from '@openfoundry/engine';
import type { ParsedSchema } from '@openfoundry/odl';
import type { AuditedPerson, ConsentSubject, FilterExpression, LinkPage, OntologyLink, OntologyObject, QueryOptions, StorageProvider } from '@openfoundry/spi';
import type { Caller, LinksAsked, Standing, VisibleLinks } from '@openfoundry/storage-postgres';
import type { FieldPermissions } from '@openfoundry/security';
import type { Access } from '../access.js';
import { Cursors } from '../graphql/cursors.js';

interface World { schema: ParsedSchema; storage: StorageProvider; dataSubjects?: DataSubjects }
export interface Said {
  /** Whether somebody has a permission on an object. Yes, if it is left out. */
  may?: (type: string, id: string, permission: string, caller: Caller) => boolean | Promise<boolean>;
  /** Whether somebody consents. Yes, if it is left out. */
  consents?: (person: ConsentSubject, caller: Caller) => boolean | Promise<boolean>;
  everyoneMay?: boolean;
}

type GetLinks = (id: string, linkType: string, direction: 'inbound' | 'outbound', options: QueryOptions) => Promise<Partial<LinkPage>>;
/** The pages that PostgreSQL gives, from all links that there are. A place is the ID of a link. */
async function linkedOver(getLinks: GetLinks, standing: (type: string, ids: string[]) => Promise<Map<string, Standing>>, ask: LinksAsked, ids: readonly string[]): Promise<Map<string, VisibleLinks>> {
  const { linkType, direction, history = false, withheld = false, once = false, limit, offset = 0, after, count } = ask;
  const pages = new Map<string, VisibleLinks>();
  for (const id of new Set(ids)) {
    const all: OntologyLink[] = [];
    for (let cursor: string | undefined, more = true; more;) {
      const page = await getLinks(id, linkType, direction, { includeDeleted: history, limit: 1000, ...(cursor !== undefined && { after: cursor }) });
      all.push(...page.items ?? []);
      [cursor, more] = [page.cursor, page.hasNextPage === true && page.cursor !== undefined];
    }
    const farOf = (link: OntologyLink): string => (direction === 'outbound' ? link._toId : link._fromId);
    const stands = await standing(all[0]?.[direction === 'outbound' ? '_toType' : '_fromType'] as string, all.map(farOf));
    const seen = all.filter((link, n) => (stands.get(farOf(link))?.is === 'allowed' || (withheld && stands.has(farOf(link)))) && (!once || all.findIndex((l) => farOf(l) === farOf(link)) === n));
    const start = after === undefined ? offset : seen.findIndex((link) => link._id === after) + 1;
    pages.set(id, {
      links: seen.slice(start, start + limit).map((link) => ({ link, far: stands.get(farOf(link))!, place: link._id })), more: seen.length > start + limit, total: count ? seen.length : null,
    });
  }
  return pages;
}

export function fakeAccess({ schema, storage, dataSubjects = new Map() }: World, { may = () => true, consents = () => true, everyoneMay = false }: Said = {}): Access {
  const all = async ({ tenantId, userId }: Caller, type: string, filter: FilterExpression, more: object = {}): Promise<OntologyObject[]> => {
    const found: OntologyObject[] = [];
    for (let offset = 0; ; offset += 1000) {
      const page = await storage.queryObjects({ tenantId, actorId: userId }, type, filter, { ...more, offset, limit: 1000 });
      found.push(...page.items);
      if (!page.hasNextPage) return found;
    }
  };
  const named = (ids: readonly string[]): FilterExpression => ({ field: '_id', operator: 'in', value: [...ids] });
  const isOpen = async (caller: Caller, object: OntologyObject): Promise<boolean> => {
    const people = subjectsOf(schema, dataSubjects, object);
    return people !== undefined && !(await Promise.all(people.map((person) => consents(person, caller)))).includes(false);
  };
  const those = async <T>(items: readonly T[], holds: (item: T) => boolean | Promise<boolean>): Promise<T[]> => {
    const answers = await Promise.all(items.map(holds));
    return items.filter((_, n) => answers[n]);
  };
  /** Whom a person is, with the ground that there is here. */
  const people = (object: OntologyObject): AuditedPerson[] => (subjectsOf(schema, dataSubjects, object) ?? []).map((person) => ({ ...person, purpose: dataSubjects.get(person.type)!.purpose, ground: 'consent' }));
  const standing: Access['standing'] = async (caller, permission, type, ids) => {
    const permitted = await those(await all(caller, type, named(ids)), (o) => may(type, o._id, permission, caller));
    return new Map(await Promise.all(permitted.map(async (o) => [o._id, { is: await isOpen(caller, o) ? 'allowed' : 'withheld', about: people(o) }] as [string, Standing])));
  };
  return {
    everyoneMay,
    standing,
    consenting: async (caller, type, ids, through) => new Map(through === 'links' ? ids.map((id) => [id, []])
      : (await those(await all(caller, type, named(ids), { includeDeleted: true }), (o) => isOpen(caller, o))).map((o) => [o._id, people(o)])),
    allowing: async (caller, type, ids) => new Map((await those(ids, (id) => consents({ type, id }, caller))).map((id) => [id, [{ type, id, ground: 'consent' as const }]])),
    subjects: async (caller, type, ids) => new Map((await all(caller, type, named(ids), { includeDeleted: true })).map((o) => [o._id, people(o)])),
    permits: async (caller, permission, type, id) => (await standing(caller, permission, type, [id])).has(id),
    linked: (caller, ask, ids) => linkedOver((...args) => storage.getLinks({ tenantId: caller.tenantId, actorId: caller.userId }, ...args), (type, far) => standing(caller, 'viewer', type, far), ask, ids),
    change: async ({ tenantId, userId }, _changes, work) => {
      const txn = await storage.beginTransaction({ tenantId, actorId: userId });
      try {
        const result = await work(txn);
        await txn.commit();
        return result;
      } catch (err) {
        await txn.rollback();
        throw err;
      }
    },
    visible: (caller) => {
      const ctx = { tenantId: caller.tenantId, actorId: caller.userId };
      const open = async (type: string, filter: FilterExpression, more?: object): Promise<OntologyObject[]> => (
        (await those(await all(caller, type, filter, more), async (o) => await may(type, o._id, 'viewer', caller) && isOpen(caller, o))).map((o) => ({ ...o, _about: people(o) }))
      );
      return {
        query: async (type, filter, options) => {
          const seen = new Map((await open(type, filter)).map((o) => [o._id, o]));
          const page = await storage.queryObjects(ctx, type, named([...seen.keys()]), options);
          return { ...page, items: page.items.map((o) => seen.get(o._id)!) };
        },
        named: (type, ids) => open(type, named(ids)),
        search: async (type, { offset = 0, limit = 100, filter, ...query }) => {
          const ids = (await open(type, filter ?? { and: [] })).map((o) => o._id);
          return storage.searchObjects(ctx, type, { ...query, filter: named(ids), offset, limit });
        },
        aggregate: async (type, { filter, ...query }) => (
          storage.aggregateObjects(ctx, type, { ...query, filter: named((await open(type, filter ?? { and: [] })).map((o) => o._id)) })
        ),
      };
    },
  };
}

/** For a test that says itself what storage answers: lists, searches and sums are what it says, and everything in them may be seen. */
export function accessThrough(objects: Pick<ObjectManager, 'get' | 'query' | 'search' | 'aggregate'>, may: (type: string, id: string) => boolean = () => true, links: () => Pick<LinkManager, 'getLinks'> = () => { throw new Error('This test has no links'); }): Access {
  const all = async (_caller: Caller, _type: string, ids: readonly string[]): Promise<Map<string, AuditedPerson[]>> => new Map(ids.map((id) => [id, []]));
  const access: Access = {
    everyoneMay: false,
    standing: vi.fn<Access['standing']>(async (_caller, _permission, type, ids) => new Map(ids.filter((id) => may(type, id)).map((id) => [id, { is: 'allowed', about: [] }]))),
    consenting: all,
    allowing: all,
    subjects: all,
    permits: async (_caller, _permission, type, id) => may(type, id),
    linked: ({ tenantId, userId }, ask, ids) => linkedOver((...args) => links().getLinks(...args, { tenantId, actorId: userId }), (type, far) => access.standing({ tenantId, userId }, 'viewer', type, far), ask, ids),
    change: async () => { throw new Error('This test changes nobody\'s access'); },
    visible: ({ tenantId, userId }) => {
      const ctx = { tenantId, actorId: userId };
      return {
        named: async (type, ids) => {
          const stands = await access.standing({ tenantId, userId }, 'viewer', type, ids);
          const found = await Promise.all(ids.filter((id) => stands.get(id)?.is === 'allowed').map((id) => objects.get(type, id, ctx)));
          return found.filter((o) => Boolean(o)) as OntologyObject[];
        },
        query: (type, filter, options) => objects.query(type, filter, options, ctx),
        search: (type, query) => objects.search(type, query, ctx),
        aggregate: (type, query) => objects.aggregate(type, query, ctx),
      };
    },
  };
  return access;
}

/** As if these fields were hidden from everybody, whatever the type. */
export function hiding(...names: string[]): FieldPermissions {
  return {
    visible: () => undefined,
    redact: (_roles: readonly string[], _type: string, object: object) => ({ data: { ...object, ...Object.fromEntries(names.map((name) => [name, null])) }, _redactedFields: names }),
  } as unknown as FieldPermissions;
}

/** Cursors as the gateway makes them, with a key of their own. */
export const testCursors = (): Cursors => new Cursors(randomBytes(32));
