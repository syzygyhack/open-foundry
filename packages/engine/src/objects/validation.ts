/**
 * Validation pipeline for the Ontology Engine (Section 4.3).
 *
 * Every write operation passes through:
 * 1. Schema validation — field types, required fields, enum values
 * 2. Constraint evaluation — @constraint rules, in CEL
 * 3. Uniqueness check — @unique fields checked across all instances
 * 4. Cardinality check — link operations (delegated to link manager)
 * 5. Referential integrity — link targets must exist
 */

import type {
  PlatformError,
  RequestContext,
  StorageProvider,
} from '@openfoundry/spi';
import { isDay, isDecimal, isDuration, isPlace, isPlatformError, isTime, isUri } from '@openfoundry/spi';
import type {
  ParsedSchema,
  ObjectType,
  FieldDefinition,
} from '@openfoundry/odl';
import { createLogger } from '@openfoundry/observability';
import { constraintsOf, ruleFacts, type Rule, type Rules } from '../rules/index.js';

const logger = createLogger('engine');

/** A single validation failure. */
export interface ValidationFailure {
  /** The pipeline step that failed. */
  step: 'schema' | 'constraint' | 'uniqueness' | 'cardinality' | 'referential_integrity' | 'immutable' | 'readonly';
  /** The field that caused the failure (if applicable). */
  field?: string;
  /** Human-readable message. */
  message: string;
}

/** Result of running the validation pipeline. */
export interface ValidationResult {
  valid: boolean;
  failures: ValidationFailure[];
}

/**
 * Built-in scalar type names recognized by the engine.
 * Maps ODL type names to JS typeof checks.
 */
const SCALAR_TYPE_CHECKS: Record<string, (v: unknown) => boolean> = {
  ID: (v) => typeof v === 'string',
  String: (v) => typeof v === 'string',
  Int: (v) => typeof v === 'number' && Number.isInteger(v),
  Float: (v) => typeof v === 'number',
  Boolean: (v) => typeof v === 'boolean',
  // PostgreSQL takes much more: "02/03/1990" for the 3rd of February, and "tomorrow".
  Date: isDay,
  DateTime: isTime,
  Duration: isDuration,
  Decimal: isDecimal,
  GeoPoint: isPlace,
  // PostgreSQL reads a text as JSON, so "5" would be stored as the number and "a" not at
  // all. A Date and NaN are no JSON either.
  JSON: (v) => typeof v === 'object' && v !== null ? !(v instanceof Date) : typeof v === 'boolean' || Number.isFinite(v),
  URI: isUri,
};

/** How a value of the type is written, for a message. */
const EXAMPLES: Record<string, string> = { Date: ', such as 2026-01-31', DateTime: ', such as 2026-01-31T10:00:00Z', Duration: ', such as P1DT2H', Decimal: ', in quotes, such as "10.50"', GeoPoint: ', such as { "lat": 51.5, "lon": -0.13 }', URI: ', such as https://example.org' };

/**
 * Validates properties for an object create or update. No failure repeats a value: an
 * action can copy it from a field that is hidden from the caller.
 *
 * Runs the validation pipeline in the order specified by Section 4.3:
 * 1. Schema validation
 * 2. Constraint evaluation
 * 3. Uniqueness check
 *
 * Steps 4 (cardinality) and 5 (referential integrity) are for link
 * operations and are checked separately by the ObjectManager/LinkManager.
 *
 * On an update (`patchKeys` given) `properties` is the merged state, but only
 * the fields in the patch are checked one by one: a stored value this update
 * does not touch (written before a field became required, say) must not block
 * it. Type-level constraints see the whole merged object.
 */
export async function validateObjectProperties(
  schema: ParsedSchema,
  typeName: string,
  properties: Record<string, unknown>,
  ctx: RequestContext,
  storage: Pick<StorageProvider, 'queryObjects'>,
  rules: Rules | undefined,
  existingId?: string,
  patchKeys?: Set<string>,
): Promise<ValidationResult> {
  const failures: ValidationFailure[] = [];

  const objectType = schema.objectTypes.find((t) => t.name === typeName);
  if (!objectType) {
    return {
      valid: false,
      failures: [{
        step: 'schema',
        message: `Unknown object type: ${typeName}`,
      }],
    };
  }

  // Build enum lookup for the schema
  const enumMap = new Map<string, Set<string>>();
  for (const e of schema.enums) {
    enumMap.set(e.name, new Set(e.values.map((v) => v.name)));
  }

  // Step 1: Schema validation (on updates, of the patched fields)
  const schemaFailures = validateSchema(objectType.fields, properties, enumMap, patchKeys);
  failures.push(...schemaFailures);

  // Step 1b: Immutable field check (updates only, uses patch keys not merged state)
  if (existingId !== undefined && patchKeys) {
    const immutableFailures = checkImmutableFields(objectType, patchKeys);
    failures.push(...immutableFailures);
  }

  // Step 2: Constraints
  failures.push(...await checkConstraints(schema, objectType, properties, rules, failures, patchKeys, existingId));

  // Step 3: Uniqueness check (only if nothing is wrong so far)
  if (failures.length === 0) {
    failures.push(...await checkUniqueness(objectType, properties, ctx, storage, typeName, existingId, patchKeys));
  }

  return { valid: failures.length === 0, failures };
}

/**
 * Validates the properties of a link: names, required fields, types, enum values and
 * constraints. On an update, `properties` is the link as it will be, and `changed` what
 * is new.
 */
export async function validateLinkProperties(
  schema: ParsedSchema,
  linkTypeName: string,
  properties: Record<string, unknown>,
  rules: Rules | undefined,
  changed?: Set<string>,
  existingId?: string,
): Promise<ValidationResult> {
  const linkType = schema.linkTypes.find((t) => t.name === linkTypeName);
  if (!linkType) {
    return {
      valid: false,
      failures: [{ step: 'schema', message: `Unknown link type: ${linkTypeName}` }],
    };
  }
  const enumMap = new Map(schema.enums.map((e) => [e.name, new Set(e.values.map((v) => v.name))]));
  const failures = validateSchema(linkType.fields, properties, enumMap, changed);
  failures.push(...await checkConstraints(schema, linkType, properties, rules, failures, changed, existingId));
  return { valid: failures.length === 0, failures };
}

/**
 * The properties of a new object or link, with its `@default` values for the fields that
 * were left out. A null stays: it says that the value is not known, and a default in its
 * place would be a record of something that nobody said. Not for updates.
 */
export function withDefaults(schema: ParsedSchema, typeName: string, properties: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const result = { ...properties };
  const type = [...schema.objectTypes, ...schema.linkTypes].find((t) => t.name === typeName);
  for (const { name, directives } of type?.fields ?? []) {
    const directive = directives.find((d) => d.kind === 'default');
    if (directive && result[name] === undefined) result[name] = directive.value;
  }
  return result;
}

/** Fields that an action may not write: `@readonly` leaves them to seeds and imports. */
export function checkWritable(schema: ParsedSchema, typeName: string, fields: Iterable<string>): ValidationFailure[] {
  const type = [...schema.objectTypes, ...schema.linkTypes].find((t) => t.name === typeName);
  return [...fields]
    .filter((name) => type?.fields.some((f) => f.name === name && f.directives.some((d) => d.kind === 'readonly')))
    .map((field) => ({ step: 'readonly', field, message: `Field '${field}' is @readonly and cannot be set by an action` }));
}

/** What a client can send for a parameter, where that differs from what storage gives. */
const PARAMETER_TYPE_CHECKS: Record<string, (v: unknown) => boolean> = {
  ...SCALAR_TYPE_CHECKS,
  // 32 bits, as ODL says and PostgreSQL stores.
  Int: (v) => Number.isInteger(v) && (v as number) >= -(2 ** 31) && (v as number) < 2 ** 31,
  Float: (v) => Number.isFinite(v),
  JSON: () => true,
};

/**
 * Validates the values given for the parameters of an action: types, enum values,
 * and that an object is given by its ID. Parameters without a value are left out;
 * whether one is required is for the caller to say.
 */
export function validateParameterValues(
  schema: ParsedSchema,
  parameters: readonly FieldDefinition[],
  values: Record<string, unknown>,
): ValidationFailure[] {
  const failures: ValidationFailure[] = [];
  for (const { name, type } of parameters) {
    const value = values[name];
    if (value === undefined || value === null) continue;

    const enumValues = schema.enums.find((e) => e.name === type.name)?.values.map((v) => v.name);
    const isObject = schema.objectTypes.some((o) => o.name === type.name);
    const matches = (v: unknown): boolean => {
      if (enumValues) return typeof v === 'string' && enumValues.includes(v);
      if (isObject) return typeof v === 'string';
      return !Object.hasOwn(PARAMETER_TYPE_CHECKS, type.name) || PARAMETER_TYPE_CHECKS[type.name]!(v);
    };
    const valid = type.isList
      ? Array.isArray(value) && Array.from(value).every((v) => (v === null || v === undefined ? !type.listElementNonNull : matches(v)))
      : matches(value);
    if (valid) continue;

    const expected = enumValues ? `one of ${enumValues.join(', ')}` : isObject ? `the ID of a ${type.name}` : `of type ${type.name}${EXAMPLES[type.name] ?? ''}`;
    failures.push({
      step: 'schema',
      field: name,
      message: type.isList ? `Parameter "${name}" must be a list, each ${expected}` : `Parameter "${name}" must be ${expected}`,
    });
  }
  return failures;
}

/**
 * Step 1: Schema validation.
 * Checks field types, required fields, and enum values; with `patchKeys`, of
 * those fields only.
 */
function validateSchema(
  fields: readonly FieldDefinition[],
  properties: Record<string, unknown>,
  enumMap: Map<string, Set<string>>,
  patchKeys?: Set<string>,
): ValidationFailure[] {
  const failures: ValidationFailure[] = [];

  // Storage makes column names of these, so `review_status` would reach the column of
  // `reviewStatus` past every check of that field.
  for (const name of patchKeys ?? Object.keys(properties)) {
    const field = fields.find((f) => f.name === name);
    if (!field || isSystemField(field) || isComputedField(field) || isLinkField(field)) {
      failures.push({ step: 'schema', field: name, message: `The type has no field '${name}' that can be set` });
    }
  }

  for (const field of fields) {
    if (patchKeys && !patchKeys.has(field.name)) continue;
    // Skip system fields (_id, etc.) and computed/link/primary fields
    if (isSystemField(field) || isComputedField(field) || isLinkField(field)) {
      continue;
    }

    const value = properties[field.name];

    // Check required fields (nonNull means required)
    if (field.type.nonNull && (value === undefined || value === null)) {
      failures.push({
        step: 'schema',
        field: field.name,
        message: `Required field '${field.name}' is missing`,
      });
      continue;
    }

    // Skip further checks if value is not provided (optional field)
    if (value === undefined || value === null) {
      continue;
    }

    // Check enum values
    const enumValues = enumMap.get(field.type.name);
    if (enumValues) {
      if (field.type.isList) {
        if (!Array.isArray(value)) {
          failures.push({
            step: 'schema',
            field: field.name,
            message: `Field '${field.name}' must be an array of ${field.type.name}`,
          });
        } else {
          for (const item of value) {
            if (typeof item !== 'string' || !enumValues.has(item)) {
              failures.push({
                step: 'schema',
                field: field.name,
                message: `Invalid enum value for field '${field.name}'. Valid values: ${[...enumValues].join(', ')}`,
              });
            }
          }
        }
      } else if (typeof value !== 'string' || !enumValues.has(value)) {
        failures.push({
          step: 'schema',
          field: field.name,
          message: `Invalid enum value for field '${field.name}'. Valid values: ${[...enumValues].join(', ')}`,
        });
      }
      continue;
    }

    // Check scalar types
    const typeCheck = SCALAR_TYPE_CHECKS[field.type.name];
    if (typeCheck) {
      if (field.type.isList) {
        if (!Array.isArray(value)) {
          failures.push({
            step: 'schema',
            field: field.name,
            message: `Field '${field.name}' must be an array`,
          });
        } else {
          for (let i = 0; i < value.length; i++) {
            if (!typeCheck(value[i])) {
              failures.push({
                step: 'schema',
                field: field.name,
                message: `Field '${field.name}[${i}]' has invalid type. Expected ${field.type.name}${EXAMPLES[field.type.name] ?? ''}`,
              });
            }
          }
        }
      } else if (!typeCheck(value)) {
        failures.push({
          step: 'schema',
          field: field.name,
          message: `Field '${field.name}' has invalid type. Expected ${field.type.name}${EXAMPLES[field.type.name] ?? `, got ${typeof value}`}`,
        });
      }
    }
  }

  return failures;
}

/**
 * Step 2: Constraints. With `changed`, those of these fields only, and always those of
 * the type. `value` is the field and `this` the whole, in which a field left out is
 * null, as it will be once stored. Not known are the ID of an object still to be made,
 * links and computed fields, whatever the caller gives for them. A field that is
 * empty has nothing to constrain, and one that is wrong already is not asked about.
 * Whatever has no clear yes is a failure.
 */
async function checkConstraints(
  schema: ParsedSchema,
  type: Pick<ObjectType, 'name' | 'fields'>,
  properties: Record<string, unknown>,
  rules: Rules | undefined,
  earlier: readonly ValidationFailure[],
  changed?: Set<string>,
  existingId?: string,
): Promise<ValidationFailure[]> {
  const constraints = constraintsOf(schema, type.name);
  const stored = type.fields.filter((f) => !isSystemField(f) && !isComputedField(f) && !isLinkField(f)).map((f) => f.name);
  const notStored = new Set(type.fields.map((f) => f.name).filter((name) => !stored.includes(name)));
  const whole: Record<string, unknown> = {
    ...Object.fromEntries(stored.map((name) => [name, null])),
    ...Object.fromEntries(Object.entries(properties).filter(([name, value]) => value !== undefined && !notStored.has(name))),
  };
  const id = type.fields.find(isSystemField);
  if (id && existingId !== undefined) whole[id.name] = existingId;
  const failures: ValidationFailure[] = [];

  const check = async (rule: Rule, values: Record<string, unknown>, field?: string): Promise<void> => {
    const on = field === undefined ? `'${type.name}'` : `field '${field}'`;
    let message = `Constraint violated on ${on}: ${rule.expression}`;
    try {
      if (!rules) throw new Error('there is nothing to evaluate it with');
      const facts = ruleFacts(schema, rule.types, values);
      if (await rules.evaluate(rule.id, facts.values, { unknown: facts.unknown })) return;
    } catch (err) {
      // Nobody could be asked: that says nothing about the values.
      if (isPlatformError(err)) throw err;
      logger.warn({ rule: rule.id, err: err instanceof Error ? err.message : String(err) }, 'Constraint could not be evaluated');
      message = `Constraint on ${on} cannot be checked: ${rule.expression}`;
    }
    failures.push({ step: 'constraint', ...(field === undefined ? {} : { field }), message });
  };

  for (const field of type.fields) {
    const value = properties[field.name];
    if (value === undefined || value === null || (changed && !changed.has(field.name))) continue;
    if (earlier.some((f) => f.field === field.name)) continue;
    for (const rule of constraints.fields.get(field.name) ?? []) await check(rule, { value, this: whole }, field.name);
  }
  if (earlier.length === 0 && failures.length === 0) {
    for (const rule of constraints.whole) await check(rule, { this: whole });
  }
  return failures;
}

/**
 * Step 1b: Immutable field check (Section 2.3.3).
 *
 * On update operations, any property that has @immutable must not be present
 * in the update patch. Checks against the raw patch keys (not merged state)
 * so that existing immutable field values from creation don't trigger a false positive.
 */
function checkImmutableFields(
  objectType: ObjectType,
  patchKeys: Set<string>,
): ValidationFailure[] {
  const failures: ValidationFailure[] = [];

  for (const field of objectType.fields) {
    const isImmutable = field.directives.some((d) => d.kind === 'immutable');
    if (!isImmutable) continue;

    if (patchKeys.has(field.name)) {
      failures.push({
        step: 'immutable',
        field: field.name,
        message: `Field '${field.name}' is @immutable and cannot be changed after creation`,
      });
    }
  }

  return failures;
}

/**
 * Step 3: Uniqueness check.
 * Queries the storage provider to verify @unique field values don't conflict.
 *
 * CQ-01: TOCTOU race condition — This check is advisory only. The caller MUST
 * run within a serializable transaction or rely on DB UNIQUE constraints to
 * prevent concurrent inserts from creating duplicates between the check and
 * the subsequent INSERT. The PostgreSQL SPI provider should add UNIQUE indexes
 * on all @unique fields during schema migration.
 */
async function checkUniqueness(
  objectType: ObjectType,
  properties: Record<string, unknown>,
  ctx: RequestContext,
  storage: Pick<StorageProvider, 'queryObjects'>,
  typeName: string,
  existingId?: string,
  patchKeys?: Set<string>,
): Promise<ValidationFailure[]> {
  const failures: ValidationFailure[] = [];

  const uniqueFields = objectType.fields.filter((f) =>
    f.directives.some((d) => d.kind === 'unique'),
  );

  for (const field of uniqueFields) {
    if (patchKeys && !patchKeys.has(field.name)) continue;
    const value = properties[field.name];
    if (value === undefined || value === null) continue;

    const result = await storage.queryObjects(ctx, typeName, {
      field: field.name,
      operator: 'eq',
      value,
    }, { count: 'none' });

    // Filter out the current object (for updates)
    const conflicts = existingId
      ? result.items.filter((obj) => obj._id !== existingId)
      : result.items;

    if (conflicts.length > 0) {
      failures.push({
        step: 'uniqueness',
        field: field.name,
        message: `Uniqueness violation: there is already an object with this '${field.name}'`,
      });
    }
  }

  return failures;
}

/** Check if a field is a system-managed field (primary key). */
function isSystemField(field: FieldDefinition): boolean {
  return field.directives.some((d) => d.kind === 'primary');
}

/** Check if a field is computed. */
function isComputedField(field: FieldDefinition): boolean {
  return field.directives.some((d) => d.kind === 'computed');
}

/** Check if a field is a link reference. */
function isLinkField(field: FieldDefinition): boolean {
  return field.directives.some((d) => d.kind === 'link');
}

/** Refuses a write that expects another version than the one it is validated against. */
export function assertVersion(what: string, version: number, expected: number | undefined): void {
  if (expected === undefined || expected === version) return;
  const error: PlatformError = {
    code: 'VERSION_CONFLICT',
    category: 'conflict',
    message: `Version conflict on ${what}: expected ${expected}, found ${version}`,
    retryable: true,
  };
  throw error;
}

/**
 * Creates a structured PlatformError for validation failures.
 */
export function validationError(failures: ValidationFailure[]): PlatformError {
  return {
    code: 'VALIDATION_ERROR',
    category: 'validation',
    message: failures.map((f) => f.message).join('; '),
    retryable: false,
    details: { failures },
  };
}
