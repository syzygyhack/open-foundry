/** What the providers share of reading a list page by page. */

import type { OntologySchema, QueryOptions } from './ontology.js';
import { SchemaGuardError, systemFilterKey } from './schema-guards.js';

type Order = NonNullable<QueryOptions['orderBy']>;

/** What a list is ordered by: the given fields, each once, and then always creation time and ID, which no two objects share. */
export function fullOrder(orderBy: Order = []): Order {
  const order: Order = [];
  const asked = orderBy.map(({ field, direction }) => ({ field: systemFilterKey(field), direction }));
  for (const one of [...asked, { field: '_createdAt', direction: 'asc' as const }, { field: '_id', direction: 'asc' as const }]) {
    if (!order.some(({ field }) => field === one.field)) order.push(one);
    // Nothing after the ID can make a difference.
    if (one.field === '_id') break;
  }
  return order;
}

/** What a place begins with, so that it is only taken for the order that it is of. */
export const nameOfOrder = (order: Order): string => order.map(({ field, direction }) => `${field} ${direction}`).join(', ');

/** The values of the place at which the page begins or ends, in the form in which the provider wrote them, after the name of the order. */
export function placeOf({ after, before, offset, fromEnd }: QueryOptions, order: Order): unknown[] | undefined {
  const refuse = (message: string): never => { throw new SchemaGuardError('VALIDATION_ERROR', message); };
  if (after !== undefined && (before !== undefined || fromEnd)) refuse('A page begins after a place or ends before one, and not both');
  const place = after ?? before;
  if ((place !== undefined || fromEnd) && offset) refuse('A page is found by a place or by an offset, and not by both');
  if (place === undefined) return undefined;
  let values: unknown;
  try { values = JSON.parse(place); } catch { /* refused below */ }
  if (!Array.isArray(values) || values.length !== order.length + 1 || values[0] !== nameOfOrder(order) || values.some((v, n) => typeof v === 'object' && (v !== null || ['_createdAt', '_id'].includes(order[n - 1]?.field ?? '')))) return refuse('This is no place in a list with this order');
  return values.slice(1) as unknown[];
}

/** Throws VALIDATION_ERROR if a list is to be ordered by something that has no order. */
export function assertOrder(schema: OntologySchema | undefined, type: string, orderBy: QueryOptions['orderBy']): void {
  const properties = schema?.objectTypes.find(({ name }) => name === type)?.properties ?? [];
  const without = (orderBy ?? []).map(({ field }) => field).filter((field) => ['JSON', 'GeoPoint'].includes(properties.find(({ name }) => name === field)?.type ?? ''));
  if (without.length > 0) throw new SchemaGuardError('VALIDATION_ERROR', `${type} cannot be ordered by ${without.join(', ')}`);
}
