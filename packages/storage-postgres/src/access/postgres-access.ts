/**
 * What the gateway asks of the permission checks.
 *
 * Every question names its caller: a tenant and a user. Types are named as in the schema.
 */

import { fullOrder, MAX_COUNT, nameOfOrder, placeOf, SchemaGuardError } from '@openfoundry/spi';
import type { AggregateQuery, AggregateResult, AuditedPerson, FilterExpression, ObjectPage, OntologyLink, OntologyObject, QueryOptions, SearchQuery, SearchResult, Transaction } from '@openfoundry/spi';
import { accessTypeName } from '@openfoundry/odl';
import type { PostgresStorageProvider } from '../postgres-storage-provider.js';
import { withRetry } from '../retry.js';
import { inSnapshot, resolveQueryable } from '../transactions/index.js';
import type { Queryable } from '../transactions/index.js';
import { pgTransactionOf } from '../transactions/spi-transactions.js';
import { newCursorKey } from './index.js';
import type { AccessSql, LinkedQuestion, ReadFrom } from './index.js';
import { SMALL } from './lists.js';
import type { AccessChange } from './lock.js';

export interface Caller {
  tenantId: string;
  userId: string;
}

export interface Standing {
  /** `withheld`: there is permission, but somebody whom the object is about does not consent. */
  is: 'allowed' | 'withheld';
  /** Everybody whom it is about. */
  about: AuditedPerson[];
}

/** An object that a caller may see, with everybody whom it is about, and what let the caller in: found by the query that read it. */
export type VisibleObject = OntologyObject & { _about?: AuditedPerson[] };

/** Storage that holds only what one caller may see: totals and sums are of that, and pages are full. The objects are `VisibleObject`s. */
export interface VisibleObjects {
  query(type: string, filter: FilterExpression, options?: QueryOptions): Promise<ObjectPage>;
  search(type: string, query: SearchQuery): Promise<SearchResult>;
  aggregate(type: string, query: AggregateQuery): Promise<AggregateResult>;
  /** Those of these objects that the caller may see, in no order. At most as many as storage gives for one query. */
  named(type: string, ids: readonly string[]): Promise<VisibleObject[]>;
}

/** A link that leads to something the caller may see, and how they stand to that. */
export interface VisibleLink { link: OntologyLink; far: Standing; place: string }
export interface VisibleLinks {
  /** Oldest first. */
  links: VisibleLink[];
  more: boolean;
  /** Null if there are more than MAX_COUNT, or if nobody asked. */
  total: number | null;
}
export type LinksAsked = LinkedQuestion & { limit: number; offset?: number; after?: string; count: boolean };

/** Which rows of a table, called "o", a query may use, and whom a row is about. In both, $1 is the tenant and $2 the user. */
export interface VisibleRows {
  condition: string;
  /** If the caller sees few: the condition in two parts, so that consent is only asked until a page is full. */
  granted?: { among: string; allows: string };
  people: string;
  user: string;
}

type LinkRow = Record<string, unknown> & { _parent: string; _consented: boolean; _about: AuditedPerson[]; _place: [string, string] };

/** A mistake in the gateway must not ask in the name of nobody. */
function known({ tenantId, userId }: Caller): Caller {
  if (!tenantId?.trim() || !userId?.trim()) throw new Error('Access: the caller has no tenant or no user');
  return { tenantId, userId };
}

const aboutOf = (rows: { _id: string; about: AuditedPerson[] }[]): Map<string, AuditedPerson[]> => new Map(rows.map(({ _id, about }) => [_id, about]));

export class PostgresAccess {
  /** `few`: up to how many objects a user may reach for a list to begin at their grants. */
  constructor(private readonly storage: PostgresStorageProvider, private readonly sql: AccessSql, private readonly options: { few: number } = { few: SMALL }) {}

  /** Whether everybody has every permission, as in development. */
  get everyoneMay(): boolean {
    return this.sql.everyoneMay;
  }

  /** Of these objects, those for which the caller has the permission. The others are not in the answer, whatever the reason. */
  async standing(caller: Caller, permission: string, type: string, ids: readonly string[]): Promise<Map<string, Standing>> {
    const rows = await this.ask<{ _id: string; consented: boolean; about: AuditedPerson[] }>(this.sql.standing(accessTypeName(type), permission), caller, ids);
    return new Map(rows.map(({ _id, consented, about }) => [_id, { is: consented ? 'allowed' : 'withheld', about }]));
  }

  /** Whether the caller has the permission on the object, whoever consents, asked within a transaction of `change`. */
  async permits(caller: Caller, permission: string, type: string, id: string, txn: Transaction): Promise<boolean> {
    const { tenantId, userId } = known(caller);
    const db = resolveQueryable(this.storage.pool, pgTransactionOf(this.storage.pool, txn));
    const { rows } = await db.query<{ allowed: boolean }>(this.sql.permissionOnly.check(accessTypeName(type), permission), [tenantId, userId, id]);
    return rows[0]!.allowed;
  }

  /** Of these objects, deleted or not, those for which everybody whom they are about, or whom their links name, consents. It says nothing about permission. With each, who that is. */
  async consenting(caller: Caller, type: string, ids: readonly string[], through: 'everything' | 'links' = 'everything'): Promise<Map<string, AuditedPerson[]>> {
    return aboutOf(await this.ask(this.sql.consenting(accessTypeName(type), through), caller, ids));
  }

  /** Whom these objects are about, for the audit of what goes on despite a refusal. It allows nothing. */
  async subjects(caller: Caller, type: string, ids: readonly string[]): Promise<Map<string, AuditedPerson[]>> {
    return aboutOf(await this.ask(this.sql.subjects(accessTypeName(type)), caller, ids));
  }

  /** Of these people, deleted or not, those who consent themselves, whoever else their own record is about. With each, what lets the caller in. */
  async allowing(caller: Caller, type: string, ids: readonly string[]): Promise<Map<string, AuditedPerson[]>> {
    return aboutOf(await this.ask(this.sql.allowing(accessTypeName(type)), caller, ids));
  }

  /**
   * Changes who may see what. `work` runs in a transaction that holds the access lock as these changes need it, and
   * which is committed when it is done: what takes access away waits for every write that relies on it. It can
   * run again after a deadlock, so it must do nothing outside the database.
   */
  async change<T>(caller: Caller, changes: readonly AccessChange[], work: (txn: Transaction) => Promise<T>): Promise<T> {
    const { tenantId, userId } = known(caller);
    return this.storage.withAccessLock({ tenantId, actorId: userId }, this.sql.lockFor(changes), work);
  }

  /** What the cursors of lists are encrypted with: 32 bytes. */
  async cursorKey(): Promise<Buffer> {
    const read = async (): Promise<Buffer | undefined> => (await this.storage.pool.query<{ key: Buffer }>('SELECT "key" FROM "access"."cursor_key"')).rows[0]?.key;
    const key = await read();
    if (key) return key;
    // Somebody took it away, perhaps for a new one. Of several gateways one makes it.
    await this.storage.pool.query(newCursorKey('"access"'));
    return (await read())!;
  }

  /** What this caller may view, with the consent of everybody whom it is about. */
  visible(caller: Caller): VisibleObjects {
    const { tenantId, userId } = known(caller);
    const ctx = { tenantId, actorId: userId };
    const rows = (type: string, from: ReadFrom): VisibleRows => ({
      condition: this.sql.withConsent.condition(type, 'viewer', 'o', from), ...(from === 'grants' && { granted: this.sql.withConsent.granted(type, 'viewer', 'o') }),
      people: this.sql.people(type, 'viewer', 'o'), user: userId,
    });
    const all = this.storage.visibleObjects(ctx, async (typeName) => {
      const type = accessTypeName(typeName);
      const { rows: [reached] } = await withRetry(() => this.storage.pool.query<{ size: number }>(this.sql.size(type, 'viewer'), [tenantId, userId, this.options.few + 1]));
      // The answer is the same from either side. This only decides how long it takes.
      return rows(type, reached!.size > this.options.few ? 'objects' : 'grants');
    });
    // Each of a few objects is asked about by itself, however many the caller may see.
    const few = this.storage.visibleObjects(ctx, async (typeName) => rows(accessTypeName(typeName), 'objects'));
    return {
      ...all,
      named: async (type, ids) => (ids.length === 0 ? [] : (await few.query(type, { field: '_id', operator: 'in', value: [...new Set(ids)] }, { limit: ids.length, count: 'none' })).items),
    };
  }

  /**
   * A page of links for each of these objects, by their IDs: those that lead to what the caller may see. Whether they may see the
   * objects themselves is not asked here. All of it is of one moment.
   */
  async linked(caller: Caller, { limit, offset = 0, after, count, ...question }: LinksAsked, ids: readonly string[]): Promise<Map<string, VisibleLinks>> {
    const { tenantId, userId } = known(caller);
    const pages = new Map<string, VisibleLinks>(ids.map((id) => [id, { links: [], more: false, total: count ? 0 : null }]));
    if (pages.size === 0) return pages;
    const order = fullOrder();
    const place = placeOf({ after, offset }, order);
    const sql = this.sql.linked(question);
    const who = [tenantId, userId, [...pages.keys()]];
    const most = Math.min(limit, 1000);
    const read = async (on: Queryable): Promise<void> => {
      for (const page of pages.values()) { page.links.length = 0; page.more = false; }
      if (count) {
        const { rows } = await on.query<{ _parent: string; total: number }>(sql.count, [...who, MAX_COUNT + 1]);
        for (const { _parent, total } of rows) pages.get(_parent)!.total = total > MAX_COUNT ? null : total;
      }
      // One more than asked for says that there are more.
      const { rows } = await on.query<LinkRow>(place ? sql.after : sql.page, [...who, most + 1, offset, ...(place ?? [])]);
      for (const { _parent, _consented, _about, _place, ...row } of rows) {
        const page = pages.get(_parent)!;
        page.more = page.links.length === most;
        if (!page.more) page.links.push({ link: this.storage.linkOf(row), far: { is: _consented ? 'allowed' : 'withheld', about: _about }, place: JSON.stringify([nameOfOrder(order), ..._place]) });
      }
    };
    try {
      await withRetry(() => (count ? inSnapshot(this.storage.pool, read) : read(this.storage.pool)));
    } catch (err) {
      if (place && /^22/.test(String((err as { code?: unknown }).code))) throw new SchemaGuardError('VALIDATION_ERROR', 'This is no place in a list with this order');
      throw err;
    }
    return pages;
  }

  private async ask<R extends object>(sql: string, caller: Caller, ids: readonly string[]): Promise<R[]> {
    const { tenantId, userId } = known(caller);
    if (ids.length === 0) return [];
    return (await withRetry(() => this.storage.pool.query<R>(sql, [tenantId, userId, [...new Set(ids)]]))).rows;
  }
}
