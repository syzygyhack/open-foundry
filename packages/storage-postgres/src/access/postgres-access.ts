/**
 * What the gateway asks of the permission checks.
 *
 * Every question names its caller: a tenant and a user. Types are named as in the schema.
 */

import type { AggregateQuery, AggregateResult, FilterExpression, ObjectPage, QueryOptions, SearchQuery, SearchResult } from '@openfoundry/spi';
import { accessTypeName } from '@openfoundry/odl';
import type { PostgresStorageProvider } from '../postgres-storage-provider.js';
import { withRetry } from '../retry.js';
import type { AccessSql } from './index.js';
import { SMALL } from './lists.js';

export interface Caller {
  tenantId: string;
  userId: string;
}

/** `withheld`: there is permission, but somebody whom the object is about does not consent. */
export type Standing = 'allowed' | 'withheld';

/** Storage that holds only what one caller may see: totals and sums are of that, and pages are full. */
export interface VisibleObjects {
  query(type: string, filter: FilterExpression, options?: QueryOptions): Promise<ObjectPage>;
  search(type: string, query: SearchQuery): Promise<SearchResult>;
  aggregate(type: string, query: AggregateQuery): Promise<AggregateResult>;
}

/** Which rows of a table, called "o", a query may use. In the condition, $1 is the tenant and $2 the user. */
export interface VisibleRows {
  condition: string;
  user: string;
}

/** A mistake in the gateway must not ask in the name of nobody. */
function known({ tenantId, userId }: Caller): Caller {
  if (!tenantId?.trim() || !userId?.trim()) throw new Error('Access: the caller has no tenant or no user');
  return { tenantId, userId };
}

export class PostgresAccess {
  /** `few`: up to how many objects a user may reach for a list to begin at their grants. */
  constructor(private readonly storage: PostgresStorageProvider, private readonly sql: AccessSql, private readonly options: { few: number } = { few: SMALL }) {}

  /** Whether everybody has every permission, as in development. */
  get everyoneMay(): boolean {
    return this.sql.everyoneMay;
  }

  /** Of these objects, those for which the caller has the permission. The others are not in the answer, whatever the reason. */
  async standing(caller: Caller, permission: string, type: string, ids: readonly string[]): Promise<Map<string, Standing>> {
    const rows = await this.ask<{ _id: string; consented: boolean }>(this.sql.standing(accessTypeName(type), permission), caller, ids);
    return new Map(rows.map(({ _id, consented }) => [_id, consented ? 'allowed' : 'withheld']));
  }

  /** Of these objects, deleted or not, those for which everybody whom they are about, or whom their links name, consents. It says nothing about permission. */
  async consenting(caller: Caller, type: string, ids: readonly string[], through: 'everything' | 'links' = 'everything'): Promise<Set<string>> {
    return new Set((await this.ask<{ _id: string }>(this.sql.consenting(accessTypeName(type), through), caller, ids)).map(({ _id }) => _id));
  }

  /** Of these people, deleted or not, those who consent themselves, whoever else their own record is about. */
  async allowing(caller: Caller, type: string, ids: readonly string[]): Promise<Set<string>> {
    return new Set((await this.ask<{ _id: string }>(this.sql.allowing(accessTypeName(type)), caller, ids)).map(({ _id }) => _id));
  }

  /** What this caller may view, with the consent of everybody whom it is about. */
  visible(caller: Caller): VisibleObjects {
    const { tenantId, userId } = known(caller);
    return this.storage.visibleObjects({ tenantId, actorId: userId }, async (typeName) => {
      const type = accessTypeName(typeName);
      const { rows } = await withRetry(() => this.storage.pool.query<{ size: number }>(this.sql.size(type, 'viewer'), [tenantId, userId, this.options.few + 1]));
      // The answer is the same from either side. This only decides how long it takes.
      const from = rows[0]!.size > this.options.few ? 'objects' : 'grants';
      return { condition: this.sql.withConsent.condition(type, 'viewer', 'o', from), user: userId };
    });
  }

  private async ask<R extends object>(sql: string, caller: Caller, ids: readonly string[]): Promise<R[]> {
    const { tenantId, userId } = known(caller);
    if (ids.length === 0) return [];
    return (await withRetry(() => this.storage.pool.query<R>(sql, [tenantId, userId, [...new Set(ids)]]))).rows;
  }
}
