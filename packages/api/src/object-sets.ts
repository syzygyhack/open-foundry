/** Saved sets: what is refused when one is saved, so that it does not fail or mislead when it is run. */

import type { ObjectSetManager } from '@openfoundry/engine';
import type { ParsedSchema } from '@openfoundry/odl';
import { assertAggregate, assertFilterFields, MAX_COUNT, OpenFoundryError, SYSTEM_FILTER_FIELDS } from '@openfoundry/spi';
import type { AggregateQuery, FilterExpression, ObjectSetDefinition, RequestContext } from '@openfoundry/spi';
import { toOntologySchema } from './storage-schema.js';
import { mapPrimaryField } from './utils.js';

const FUNCTIONS = ['count', 'sum', 'avg', 'min', 'max'];

function refuse(message: string): never {
  throw new OpenFoundryError({ code: 'VALIDATION_ERROR', category: 'validation', message });
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
/** `false` or an empty text is given too: it is no filter, and must not pass for none. */
export const isGiven = <T>(value: T): value is NonNullable<T> => value !== undefined && value !== null;

/** Throws if the set could not be run. `set` is what a client sent, or that with what was saved before. */
export function checkSavedSet(schema: ParsedSchema, set: Readonly<Record<string, unknown>>): void {
  if (typeof set['name'] !== 'string' || set['name'].trim() === '') refuse('A saved set needs a "name".');
  const type = schema.objectTypes.find(({ name }) => name === set['objectType']) ?? refuse(`There is no object type ${JSON.stringify(set['objectType'] ?? null)}.`);
  const primary = type.fields.find(({ directives }) => directives.some(({ kind }) => kind === 'primary'))?.name;
  // Links and counts are not stored with the object.
  const fields = new Set(type.fields.filter(({ directives }) => !directives.some(({ kind }) => kind === 'link' || kind === 'computed')).map(({ name }) => name));
  const isStored = (name: unknown): name is string => typeof name === 'string' && fields.has(name);
  const field = (name: unknown, where: string, isThere = isStored(name)): void => {
    if (!isThere) refuse(`${where} names ${JSON.stringify(name ?? null)}, which is no stored field of ${type.name}.`);
  };
  const filter = (value: unknown): void => {
    if (isGiven(value)) assertFilterFields(toOntologySchema(schema), 'object', type.name, mapPrimaryField(value as FilterExpression, primary));
  };
  const order = (value: unknown, where: string, name: (value: unknown) => void): void => {
    if (!isGiven(value)) return;
    if (!Array.isArray(value)) refuse(`${where} must be a list.`);
    for (const item of value as unknown[]) {
      if (!isRecord(item) || (item['direction'] !== 'asc' && item['direction'] !== 'desc')) refuse(`${where} needs a "field" and a "direction", "asc" or "desc", for each.`);
      name((item as Record<string, unknown>)['field']);
    }
  };

  filter(set['filter']);
  order(set['orderBy'], '"orderBy"', (name) => {
    field(name, '"orderBy"', isStored(name) || (typeof name === 'string' && Object.hasOwn(SYSTEM_FILTER_FIELDS, name)));
    const of = type.fields.find((f) => f.name === name)?.type;
    if (of && (of.isList || ['JSON', 'GeoPoint'].includes(of.name))) refuse(`"orderBy" names ${JSON.stringify(name)}, which has no order.`);
  });
  if (isGiven(set['limit']) && !(Number.isInteger(set['limit']) && (set['limit'] as number) > 0)) refuse('"limit" must be a whole number above 0.');

  const aggregation = set['aggregation'];
  if (!isGiven(aggregation)) return;
  if (!isRecord(aggregation) || !Array.isArray(aggregation['fields']) || aggregation['fields'].length === 0) refuse('"aggregation" needs "fields", a list with what to count or sum.');
  const { fields: wanted, groupBy, filter: narrower, orderBy } = aggregation as { fields: unknown[]; groupBy?: unknown; filter?: unknown; orderBy?: unknown };
  // The ID is another value for each object: there is nothing to group or to sum.
  const value = (name: unknown, where: string): void => field(name, where, isStored(name) && name !== primary);
  const results: string[] = [];
  if (isGiven(groupBy)) {
    if (!Array.isArray(groupBy)) refuse('"groupBy" must be a list of fields.');
    for (const name of groupBy as unknown[]) { value(name, '"groupBy"'); results.push(name as string); }
  }
  for (const item of wanted) {
    const { field: name, fn, alias } = isRecord(item) ? item : {};
    if (typeof fn !== 'string' || !FUNCTIONS.includes(fn.toLowerCase())) refuse(`"aggregation" has no function ${JSON.stringify(fn ?? null)}; there are ${FUNCTIONS.join(', ')}.`);
    if (name !== '*' || (fn as string).toLowerCase() !== 'count') value(name, '"aggregation"');
    results.push(typeof alias === 'string' ? alias : `${fn as string}_${name as string}`);
  }
  assertAggregate(toOntologySchema(schema), type.name, { fields: wanted, groupBy: groupBy ?? [] } as AggregateQuery);
  filter(narrower);
  order(orderBy, '"orderBy" of "aggregation"', (name) => {
    if (!results.includes(name as string)) refuse(`"orderBy" of "aggregation" names ${JSON.stringify(name ?? null)}, which it does not give. It gives ${results.join(', ')}.`);
  });
}

/** Saves changes to a set, if it can still be run with them. */
export async function changeSavedSet(schema: ParsedSchema, sets: ObjectSetManager, id: string, changes: Record<string, unknown>, ctx: RequestContext): Promise<ObjectSetDefinition> {
  const before = await sets.get(id, ctx);
  // Without one, the store says that there is none, or that it is somebody else's.
  if (before) checkSavedSet(schema, { ...before, ...changes });
  return sets.update(id, changes as Parameters<ObjectSetManager['update']>[1], ctx);
}

/** A page of a set that has a limit of its own: how much to read, and what to say of the whole. */
export function limitedTo(setLimit: number | undefined, offset: number, pageSize: number) {
  const most = setLimit ?? Infinity;
  const limit = Math.max(0, Math.min(pageSize, most - offset));
  return {
    limit,
    // Of more than are counted, a set with a smaller limit has just that many.
    cut: (totalCount: number | null, hasNextPage: boolean) => ({ totalCount: totalCount === null ? (most <= MAX_COUNT ? most : null) : Math.min(totalCount, most), hasNextPage: hasNextPage && offset + limit < most }),
  };
}
