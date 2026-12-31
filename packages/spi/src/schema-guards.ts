/**
 * Schema guards shared by storage providers, so every provider answers an
 * unknown type or filter field the same way.
 *
 * - An unknown object or link type is a TYPE_NOT_FOUND error (category
 *   not_found). A missing row of a known type is not an error: reads return
 *   null or an empty page as before.
 * - A filter naming a field the type does not declare is an INVALID_FILTER
 *   error (category validation). It is checked before any row is read, so
 *   the answer does not depend on whether the type has rows. Without this, a
 *   typo returned an empty page on the memory provider, and on Postgres a
 *   pg "column does not exist" error that the API reported as a retryable 500.
 *
 * Names are checked only once a schema has been applied: a provider used without
 * one (some unit tests do) keeps accepting any type. The form of a filter always is.
 */

import type { AggregateQuery, FieldPredicate, FilterExpression, OntologySchema } from './ontology.js';
import { isDay, isDecimal, isDuration, isTime, isUri } from './scalars.js';
import type { ErrorCategory, ErrorCode } from './errors.js';

/** An Error carrying a platform error code, as the API's error mapping reads it. */
export class SchemaGuardError extends Error {
  readonly code: ErrorCode;
  /** Not found for an undeclared type, validation otherwise: a PlatformError. */
  readonly category: ErrorCategory;
  readonly retryable = false;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'SchemaGuardError';
    this.code = code;
    this.category = code === 'TYPE_NOT_FOUND' ? 'not_found' : 'validation';
  }
}

/**
 * System fields a filter may name on any object or link, in either spelling
 * (the platform uses `_deleted_at` and `_id` in its own filters). Each maps to
 * the record's camelCase key.
 */
export const SYSTEM_FILTER_FIELDS: Readonly<Record<string, string>> = {
  _id: '_id',
  _type: '_type',
  _version: '_version',
  _tenantId: '_tenantId',
  _tenant_id: '_tenantId',
  _createdAt: '_createdAt',
  _created_at: '_createdAt',
  _updatedAt: '_updatedAt',
  _updated_at: '_updatedAt',
  _deletedAt: '_deletedAt',
  _deleted_at: '_deletedAt',
};

const LINK_SYSTEM_FILTER_FIELDS: Readonly<Record<string, string>> = {
  ...SYSTEM_FILTER_FIELDS,
  _fromType: '_fromType',
  _from_type: '_fromType',
  _fromId: '_fromId',
  _from_id: '_fromId',
  _toType: '_toType',
  _to_type: '_toType',
  _toId: '_toId',
  _to_id: '_toId',
};

/**
 * The record key a filter field reads: a system field's camelCase key, or the
 * field itself. Own keys only, so an inherited name is not a system field.
 */
export function systemFilterKey(field: string): string {
  return Object.hasOwn(SYSTEM_FILTER_FIELDS, field) ? SYSTEM_FILTER_FIELDS[field]! : field;
}

function hasSchema(schema: OntologySchema | undefined): schema is OntologySchema {
  return schema !== undefined;
}

/** Throws TYPE_NOT_FOUND unless the schema declares the object type. */
export function assertObjectType(schema: OntologySchema | undefined, type: string): void {
  if (!hasSchema(schema)) return;
  if (!schema.objectTypes.some((t) => t.name === type)) {
    throw new SchemaGuardError('TYPE_NOT_FOUND', `Object type ${type} is not declared in the schema`);
  }
}

/** Throws TYPE_NOT_FOUND unless the schema declares the link type. */
export function assertLinkType(schema: OntologySchema | undefined, type: string): void {
  if (!hasSchema(schema)) return;
  if (!schema.linkTypes.some((t) => t.name === type)) {
    throw new SchemaGuardError('TYPE_NOT_FOUND', `Link type ${type} is not declared in the schema`);
  }
}

/** Field names a filter references, recursively. */
export function filterFields(filter: FilterExpression | undefined): string[] {
  if (!filter) return [];
  const f = filter as unknown as Record<string, unknown>;
  if ('field' in f && 'operator' in f) return [f['field'] as string];
  const out: string[] = [];
  for (const key of ['and', 'or'] as const) {
    const list = f[key];
    if (Array.isArray(list)) for (const sub of list) out.push(...filterFields(sub as FilterExpression));
  }
  if (f['not']) out.push(...filterFields(f['not'] as FilterExpression));
  return out;
}

const OPERATORS: ReadonlySet<unknown> = new Set<FieldPredicate['operator']>(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'contains', 'startsWith', 'exists']);
/** Null is a value to these: the field is not set. */
const TAKE_NULL: ReadonlySet<unknown> = new Set<FieldPredicate['operator']>(['eq', 'neq']);

/**
 * What is wrong with the form of a filter. A part that nobody understands must not be passed
 * over: what is left of the filter finds more than was asked for, up to everything.
 */
function filterProblem(filter: unknown): string | undefined {
  if (typeof filter !== 'object' || filter === null || Array.isArray(filter)) return `${JSON.stringify(filter)} is not a filter`;
  const node = filter as Record<string, unknown>;
  const keys = Object.keys(node);
  if ('field' in node) {
    const { field, operator, value } = node;
    if (typeof field !== 'string') return '"field" must be the name of a field';
    if (!OPERATORS.has(operator)) return operator === undefined ? `"${field}" has no "operator"` : `there is no operator ${JSON.stringify(operator)}; there are ${[...OPERATORS].join(', ')}`;
    const extra = keys.find((key) => !['field', 'operator', 'value'].includes(key));
    if (extra !== undefined) return `"${extra}" cannot stand beside "field"`;
    if (operator === 'in' && !Array.isArray(value)) return `"in" on "${field}" needs a list`;
    if (operator === 'exists' && typeof value !== 'boolean') return `"exists" on "${field}" needs true or false`;
    if (operator !== 'exists' && (value === undefined || (value === null && !TAKE_NULL.has(operator)))) return `"${operator as string}" on "${field}" has no value`;
    return undefined;
  }
  if (keys.length > 1) return `${keys.map((key) => `"${key}"`).join(' and ')} cannot stand side by side; put them in one "and"`;
  const [key] = keys;
  if (key === undefined) return undefined;
  if (key === 'not') return filterProblem(node['not']);
  if (key !== 'and' && key !== 'or') return `"${key}" is not a part of a filter; it has "field", "and", "or" or "not"`;
  const members = node[key];
  if (!Array.isArray(members)) return `"${key}" needs a list of filters`;
  for (const member of members) {
    const problem = filterProblem(member);
    if (problem) return problem;
  }
  return undefined;
}

/** The types of the fields that can be named: the declared properties and the system fields. */
function typesOf(schema: OntologySchema, kind: 'object' | 'link', type: string): Map<string, string> {
  const def = (kind === 'object' ? schema.objectTypes : schema.linkTypes).find((t) => t.name === type);
  const system = Object.entries(kind === 'object' ? SYSTEM_FILTER_FIELDS : LINK_SYSTEM_FILTER_FIELDS);
  return new Map([
    ...system.map(([name, key]) => [name, key.endsWith('At') ? 'DateTime' : key === '_version' ? 'Int' : 'String'] as const),
    ...(def?.properties ?? []).map((p) => [p.name, p.type] as const),
  ]);
}

/** Those that are neither declared properties of the type nor system fields. */
function undeclared(schema: OntologySchema, kind: 'object' | 'link', type: string, fields: readonly string[]): string[] {
  if (!(kind === 'object' ? schema.objectTypes : schema.linkTypes).some((t) => t.name === type)) return [];
  const types = typesOf(schema, kind, type);
  return [...new Set(fields)].filter((f) => !types.has(f));
}

const FORMS: Readonly<Record<string, { is: (value: unknown) => boolean; what: string }>> = {
  Date: { is: isDay, what: 'a day such as 2026-01-31' },
  DateTime: { is: isTime, what: 'a time such as 2026-01-31T10:00:00Z' },
  Duration: { is: isDuration, what: 'a duration such as P1DT2H' },
  Decimal: { is: isDecimal, what: 'a Decimal in quotes, such as "10.50"' },
  URI: { is: isUri, what: 'a URI such as https://example.org' },
  GeoPoint: { is: () => false, what: 'null only, as a place cannot be looked up yet' },
};

/** The fields of a type that are Decimals. */
export function decimalFields(schema: OntologySchema | undefined, kind: 'object' | 'link', type: string): ReadonlySet<string> {
  const def = (kind === 'object' ? schema?.objectTypes : schema?.linkTypes)?.find((t) => t.name === type);
  return new Set((def?.properties ?? []).filter((p) => p.type === 'Decimal').map((p) => p.name));
}

/** What is wrong with a comparison with a value of these types. The value is not repeated. */
function wrongValue({ field, operator, value }: FieldPredicate, type: string | undefined): string | undefined {
  const form = type !== undefined && Object.hasOwn(FORMS, type) ? FORMS[type]! : undefined;
  if (!form || operator === 'exists') return undefined;
  if (operator === 'contains' || operator === 'startsWith') return type === 'URI' ? undefined : `"${operator}" is for text, and "${field}" is of type ${type}`;
  const values = operator === 'in' ? value as unknown[] : [value];
  return values.every((v) => v === null || v === undefined || form.is(v)) ? undefined : `"${field}" is compared with ${form.what}`;
}

/**
 * Throws VALIDATION_ERROR if a sort or an aggregate names a field that the type does not have. The
 * column of a field that was taken out of a pack is still there, with its data.
 */
export function assertFields(schema: OntologySchema | undefined, kind: 'object' | 'link', type: string, fields: readonly string[]): void {
  if (!hasSchema(schema)) return;
  const unknown = undeclared(schema, kind, type, fields);
  if (unknown.length > 0) throw new SchemaGuardError('VALIDATION_ERROR', `${type} has no field ${unknown.join(', ')}`);
}

/** Throws VALIDATION_ERROR if this is no list of what to calculate, whatever type it is about. */
export function assertAggregateFields(fields: unknown): asserts fields is AggregateQuery['fields'] {
  const refuse = (message: string): never => { throw new SchemaGuardError('VALIDATION_ERROR', message); };
  if (!Array.isArray(fields) || fields.length === 0) return refuse('Aggregate query must specify at least one field');
  for (const item of fields as unknown[]) {
    const { field, fn } = (item ?? {}) as { field?: unknown; fn?: unknown };
    if (typeof field !== 'string') refuse('Each field of an aggregate needs a "field", or "*" to count objects');
    if (typeof fn !== 'string' || !['count', 'sum', 'avg', 'min', 'max'].includes(fn.toLowerCase())) refuse(`Invalid aggregate function: ${String(fn)}`);
  }
}

/** Throws VALIDATION_ERROR if an aggregate names a field that the type does not have, or calculates with one that is no number. */
export function assertAggregate(schema: OntologySchema | undefined, type: string, { fields = [], groupBy = [] }: AggregateQuery): void {
  assertAggregateFields(fields);
  if (!hasSchema(schema)) return;
  const calculated = fields.filter(({ fn }) => ['sum', 'avg', 'min', 'max'].includes(fn.toLowerCase()));
  assertFields(schema, 'object', type, [...groupBy, ...fields.filter((f) => f.field !== '*' || calculated.includes(f)).map((f) => f.field)]);
  const types = typesOf(schema, 'object', type);
  const place = groupBy.find((field) => types.get(field) === 'GeoPoint');
  if (place !== undefined) throw new SchemaGuardError('VALIDATION_ERROR', `${type}.${place} is a place, by which nothing can be grouped yet`);
  for (const { fn, field } of calculated) {
    const of = types.get(field);
    if (of !== undefined && !['Int', 'Float', 'Decimal'].includes(of)) {
      throw new SchemaGuardError('VALIDATION_ERROR', `"${fn}" needs a number, and ${type}.${field} is of type ${of}`);
    }
  }
}

/**
 * Throws INVALID_FILTER if a part of the filter cannot be understood, or names a field that is
 * neither a declared property of the type nor a system field. Assumes the type itself is known.
 */
export function assertFilterFields(
  schema: OntologySchema | undefined,
  kind: 'object' | 'link',
  type: string,
  filter: FilterExpression | undefined,
): void {
  if (filter === undefined || filter === null) return;
  const problem = filterProblem(filter);
  if (problem) throw new SchemaGuardError('INVALID_FILTER', `Filter on ${type}: ${problem}`);
  if (!hasSchema(schema)) return;
  const unknown = undeclared(schema, kind, type, filterFields(filter));
  if (unknown.length > 0) {
    throw new SchemaGuardError(
      'INVALID_FILTER',
      `Filter on ${type} names undeclared field(s): ${unknown.join(', ')}`,
    );
  }
  const types = typesOf(schema, kind, type);
  const check = (node: FilterExpression): void => {
    if ('field' in node) {
      const wrong = wrongValue(node, types.get(node.field));
      if (wrong) throw new SchemaGuardError('INVALID_FILTER', `Filter on ${type}: ${wrong}`);
      return;
    }
    for (const inner of [...(node.and ?? []), ...(node.or ?? []), ...(node.not ? [node.not] : [])]) check(inner);
  };
  check(filter);
}
