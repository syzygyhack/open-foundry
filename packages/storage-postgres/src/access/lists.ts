/**
 * Lists and totals of what a user may see.
 *
 * No single query is fast for every user. Starting at the objects is fast for someone
 * who sees many of them, starting at the grants for someone who sees few. The answer
 * is the same either way, so this only decides how long it takes.
 */

import type { AccessQueries, AccessSql, ReadFrom } from './index.js';

export interface AccessDatabase {
  query<R extends object>(sql: string, values: unknown[]): Promise<{ rows: R[] }>;
}

export type VisibleQuestion = {
  type: string;
  permission: string;
  tenant: string;
  user: string;
} & (
  /** Only what everyone concerned allows for this purpose. `null`, a request that names none, shows nothing. */
  | { purpose: string | null; permissionOnly?: never }
  /** Without asking anyone's consent. */
  | { permissionOnly: true; purpose?: never }
);

/** Up to here, finding and sorting everything that was granted takes a few tens of milliseconds. */
const SMALL = 12_000;
/**
 * How many objects to look at, one after another, for a page. Enough for someone who
 * sees more than SMALL of a million, if theirs are spread evenly over time.
 */
const SCAN = 10_000;
/** From here, going on to look is better than finding everything, however long it takes. */
const LARGE = 60_000;
/** As a LIMIT: none. */
const EVERYTHING = null;

function ask(sql: AccessSql, { tenant, user, purpose, permissionOnly }: VisibleQuestion): { queries: AccessQueries; values: unknown[] } {
  if (purpose !== undefined) return { queries: sql.withConsent, values: [tenant, user, purpose] };
  // Forgotten is not the same as not wanted.
  if (permissionOnly !== true) throw new TypeError('A question without a purpose: use null if the request names none');
  return { queries: sql.permissionOnly, values: [tenant, user] };
}

/** Where a page ended, exactly. */
export interface Place {
  at: string;
  id: string;
}

export interface VisiblePage<R> {
  rows: R[];
  /** The last of these rows, if more come after it. */
  next?: Place;
}

/** At most `limit` rows, the oldest first, after the given place. */
export async function readPage<R extends { _id: string }>(
  db: AccessDatabase, sql: AccessSql, question: VisibleQuestion, limit: number, after?: Place,
): Promise<VisiblePage<R>> {
  positive(limit);
  const { type, permission, tenant, user } = question;
  const { queries, values } = ask(sql, question);
  const sees = async (more: number): Promise<boolean> =>
    (await db.query<{ size: number }>(sql.size(type, permission), [tenant, user, more + 1])).rows[0]!.size > more;
  const page = async (from: ReadFrom, ...scan: (number | null)[]): Promise<VisiblePage<R>> => {
    const { rows } = await db.query<R & { _place: string }>(
      queries.page(type, permission, from, after !== undefined), [...values, limit + 1, ...(after ? [after.at, after.id] : []), ...scan],
    );
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    return {
      rows: rows.slice(0, limit).map(({ _place, ...row }) => row as unknown as R),
      ...(last ? { next: { at: last._place, id: last._id } } : {}),
    };
  };

  if (!await sees(SMALL)) return page('grants');
  const found = await page('objects', SCAN);
  if (found.next) return found;
  // This is the end, or what the user sees comes much later. Whole pages are read again,
  // so that each comes from one moment, whatever others change meanwhile.
  return await sees(LARGE) ? page('objects', EVERYTHING) : page('grants');
}

/** How many objects there are, or `max + 1` if there are more than `max`. */
export async function countVisible(db: AccessDatabase, sql: AccessSql, question: VisibleQuestion, max: number): Promise<number> {
  positive(max);
  const { type, permission } = question;
  const { queries, values } = ask(sql, question);
  const count = async (from: ReadFrom, stop: number): Promise<{ objects: number; found: number }> =>
    (await db.query<{ objects: number; found: number }>(queries.count(type, permission, from), [...values, stop])).rows[0]!;
  // An object is found again for each way to reach it, so look somewhat further than needed.
  for (const stop of [max + 1, 10 * (max + 1)]) {
    const { objects, found } = await count('grants', stop);
    if (objects > max) return max + 1;
    if (found < stop) return objects;
  }
  // So many ways that it is better to look at each object once.
  return (await count('objects', max + 1)).objects;
}

function positive(n: number): void {
  if (!Number.isInteger(n) || n < 1 || n > 100_000_000) throw new RangeError(`Not a number of rows: ${n}`);
}
