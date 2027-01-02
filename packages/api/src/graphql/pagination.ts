import { OpenFoundryError } from '@openfoundry/spi';
import type { Connection, Edge, PaginationArgs } from './types.js';
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from './types.js';

/**
 * Encode an offset into a cursor string.
 */
export function encodeCursor(offset: number): string {
  return Buffer.from(`cursor:${offset}`).toString('base64');
}

/**
 * Decode a cursor string back to an offset.
 */
export function decodeCursor(cursor: string): number {
  const decoded = Buffer.from(cursor, 'base64').toString('utf8');
  const match = decoded.match(/^cursor:(\d+)$/);
  if (!match || !match[1]) {
    // CQ-30: Throw on invalid cursor instead of silently returning 0
    throw new Error(`Invalid cursor format: ${cursor}`);
  }
  return parseInt(match[1], 10);
}

/** Which page a client asks for: the first ones, after a cursor if there is one, or the last ones, before one. */
export function pageAsked({ first, after, last, before }: PaginationArgs, open: (cursor: string) => string): { limit: number; after?: string; before?: string; fromEnd?: true } {
  const refuse = (message: string): never => { throw new OpenFoundryError({ code: 'VALIDATION_ERROR', category: 'validation', message }); };
  const backwards = last != null || before != null;
  if (backwards && (first != null || after != null)) refuse('A page is asked for with "first" and "after", or with "last" and "before"');
  const size = (backwards ? last : first) ?? DEFAULT_PAGE_SIZE;
  if (size < 0) refuse(`"${backwards ? 'last' : 'first'}" cannot be less than 0`);
  const limit = Math.min(size, MAX_PAGE_SIZE);
  if (backwards) return { limit, fromEnd: true, ...(before != null && { before: open(before) }) };
  return { limit, ...(after != null && { after: open(after) }) };
}

export function buildConnection<T>(
  items: readonly T[], { total, more, places, end }: { total: number | null; more: boolean; places: readonly string[]; end?: string },
  asked: ReturnType<typeof pageAsked>, seal: (place: string) => string,
): Connection<T> {
  const edges = items.map((node, n): Edge<T> => ({ node, cursor: seal(places[n]!) }));
  return {
    edges,
    pageInfo: {
      // In the other direction it only says that the client came from there.
      hasNextPage: asked.fromEnd ? asked.before !== undefined : more,
      hasPreviousPage: asked.fromEnd ? more : asked.after !== undefined,
      startCursor: edges[0]?.cursor ?? null,
      endCursor: end === undefined || end === places.at(-1) ? edges.at(-1)?.cursor ?? null : seal(end),
    },
    totalCount: total,
  };
}
