/**
 * Validation pipeline for the Ontology Engine (Section 4.3).
 *
 * Every write operation passes through:
 * 1. Schema validation — field types, required fields, enum values
 * 2. Constraint evaluation — @constraint CEL expressions
 * 3. Uniqueness check — @unique fields checked across all instances
 * 4. Cardinality check — link operations (delegated to link manager)
 * 5. Referential integrity — link targets must exist
 */

import type {
  PlatformError,
  RequestContext,
  StorageProvider,
} from '@openfoundry/spi';
import type {
  ParsedSchema,
  ObjectType,
  FieldDefinition,
} from '@openfoundry/odl';

/** A single validation failure. */
export interface ValidationFailure {
  /** The pipeline step that failed. */
  step: 'schema' | 'constraint' | 'uniqueness' | 'cardinality' | 'referential_integrity' | 'immutable';
  /** The field that caused the failure (if applicable). */
  field?: string;
  /** Human-readable message. */
  message: string;
  /** Severity: 'error' (default, blocks write) or 'warning' (informational, does not block). */
  severity?: 'error' | 'warning';
  /**
   * Set on a 'constraint' warning: the expression that could not be evaluated
   * inline. A caller with a CEL evaluator evaluates it (`value` is the field,
   * `this` the whole object).
   */
  expr?: string;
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
  // PostgreSQL returns DATE/TIMESTAMPTZ columns as Date and INTERVAL as an
  // object, so a value copied from a stored object arrives in that form.
  Date: (v) => typeof v === 'string' || v instanceof Date,
  DateTime: (v) => typeof v === 'string' || v instanceof Date,
  Duration: (v) => typeof v === 'string' || (typeof v === 'object' && v !== null),
  GeoPoint: (v) => typeof v === 'object' && v !== null,
  JSON: (_v) => true,
  URI: (v) => typeof v === 'string',
};

/**
 * Validates properties for an object create or update.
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

  // Step 2: Constraint evaluation (field-level).
  // On updates, only evaluate constraints for fields in the patch.
  // On creates, evaluate all field constraints.
  const constraintFailures = evaluateConstraints(objectType.fields, properties, patchKeys);
  failures.push(...constraintFailures);

  // Step 2b: Type-level constraint evaluation (uses merged state, gated on field-level)
  const fieldConstraintErrors = constraintFailures.filter((f) => f.severity !== 'warning');
  if (fieldConstraintErrors.length === 0) {
    const typeConstraintFailures = evaluateTypeConstraints(objectType, properties);
    failures.push(...typeConstraintFailures);
  }

  // Step 3: Uniqueness check (only if no blocking errors so far)
  const errorsSoFar = failures.filter((f) => f.severity !== 'warning');
  if (errorsSoFar.length === 0) {
    const uniquenessFailures = await checkUniqueness(
      objectType,
      properties,
      ctx,
      storage,
      typeName,
      existingId,
      patchKeys,
    );
    failures.push(...uniquenessFailures);
  }

  // Only errors (non-warning) failures block the write
  const errors = failures.filter((f) => f.severity !== 'warning');
  return {
    valid: errors.length === 0,
    failures,
  };
}

/**
 * Validates the properties given for a link: types, enum values and field
 * constraints. Required link fields that are absent are not reported, because
 * no provider has ever refused them and shipped packs rely on that (AdmitPatient
 * creates OccupiesBed without its `assignedAt`).
 */
export function validateLinkProperties(
  schema: ParsedSchema,
  linkTypeName: string,
  properties: Record<string, unknown>,
): ValidationResult {
  const linkType = schema.linkTypes.find((t) => t.name === linkTypeName);
  if (!linkType) {
    return {
      valid: false,
      failures: [{ step: 'schema', message: `Unknown link type: ${linkTypeName}` }],
    };
  }
  const enumMap = new Map(schema.enums.map((e) => [e.name, new Set(e.values.map((v) => v.name))]));
  const given = new Set(Object.keys(properties));
  const failures = [
    ...validateSchema(linkType.fields, properties, enumMap, given),
    ...evaluateConstraints(linkType.fields, properties, given),
  ];
  return { valid: failures.every((f) => f.severity === 'warning'), failures };
}

/** What a client can send for a parameter, where that differs from what storage gives. */
const PARAMETER_TYPE_CHECKS: Record<string, (v: unknown) => boolean> = {
  ...SCALAR_TYPE_CHECKS,
  // 32 bits, as ODL says and PostgreSQL stores.
  Int: (v) => Number.isInteger(v) && (v as number) >= -(2 ** 31) && (v as number) < 2 ** 31,
  Float: (v) => Number.isFinite(v),
  Duration: (v) => typeof v === 'string',
  GeoPoint: (v) => typeof v === 'object' && !Array.isArray(v),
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
      return PARAMETER_TYPE_CHECKS[type.name]?.(v) ?? true;
    };
    const valid = type.isList
      ? Array.isArray(value) && Array.from(value).every((v) => (v === null || v === undefined ? !type.listElementNonNull : matches(v)))
      : matches(value);
    if (valid) continue;

    const expected = enumValues ? `one of ${enumValues.join(', ')}` : isObject ? `the ID of a ${type.name}` : `of type ${type.name}`;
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

  for (const field of fields) {
    if (patchKeys && !patchKeys.has(field.name)) continue;
    // Skip system fields (_id, etc.) and computed/link/primary fields
    if (isSystemField(field) || isComputedField(field) || isLinkField(field)) {
      continue;
    }

    const value = properties[field.name];

    // Check required fields (nonNull means required)
    if (field.type.nonNull && (value === undefined || value === null)) {
      // Skip if field has a @default directive
      const hasDefault = field.directives.some((d) => d.kind === 'default');
      if (!hasDefault) {
        failures.push({
          step: 'schema',
          field: field.name,
          message: `Required field '${field.name}' is missing`,
        });
        continue;
      }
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
                message: `Invalid enum value '${typeof item === 'string' ? item : typeof item}' for field '${field.name}'. Valid values: ${[...enumValues].join(', ')}`,
              });
            }
          }
        }
      } else if (typeof value !== 'string' || !enumValues.has(value)) {
        failures.push({
          step: 'schema',
          field: field.name,
          message: `Invalid enum value '${typeof value === 'string' ? value : typeof value}' for field '${field.name}'. Valid values: ${[...enumValues].join(', ')}`,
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
                message: `Field '${field.name}[${i}]' has invalid type. Expected ${field.type.name}`,
              });
            }
          }
        }
      } else if (!typeCheck(value)) {
        failures.push({
          step: 'schema',
          field: field.name,
          message: `Field '${field.name}' has invalid type. Expected ${field.type.name}, got ${typeof value}`,
        });
      }
    }
  }

  return failures;
}

/**
 * Step 2: Constraint evaluation.
 * Evaluates @constraint CEL expressions against proposed state.
 *
 * NOTE: Full CEL evaluation requires the cel-evaluator gRPC sidecar.
 * For now, we support a minimal set of inline expressions:
 * - Comparison: field > N, field < N, field >= N, field <= N
 * - String length: size(field) > N, size(field) <= N
 * - Regex match: field.matches("pattern")
 *
 * Complex CEL expressions are passed through (always valid) until
 * the CEL sidecar integration is implemented.
 */
function evaluateConstraints(
  fields: readonly FieldDefinition[],
  properties: Record<string, unknown>,
  patchKeys?: Set<string>,
): ValidationFailure[] {
  const failures: ValidationFailure[] = [];

  for (const field of fields) {
    // On updates, only evaluate constraints for fields in the patch
    if (patchKeys && !patchKeys.has(field.name)) continue;

    const constraints = field.directives.filter(
      (d): d is { kind: 'constraint'; expr: string } => d.kind === 'constraint',
    );

    for (const constraint of constraints) {
      const result = evaluateCelExpr(constraint.expr, field.name, properties);
      if (result === false) {
        failures.push({
          step: 'constraint',
          field: field.name,
          message: `Constraint violated on field '${field.name}': ${constraint.expr}`,
        });
      } else if (result === null) {
        // Expression requires CEL sidecar — record as a warning so callers
        // know the constraint was NOT evaluated, rather than silently passing.
        failures.push({
          step: 'constraint',
          field: field.name,
          message: `Constraint on field '${field.name}' could not be evaluated inline (requires CEL sidecar): ${constraint.expr}`,
          severity: 'warning',
          expr: constraint.expr,
        });
      }
    }
  }

  return failures;
}

/**
 * Evaluate a simple CEL-like expression inline.
 * Returns true (pass), false (fail), or null (cannot evaluate).
 */
function evaluateCelExpr(
  expr: string,
  fieldName: string,
  properties: Record<string, unknown>,
): boolean | null {
  // Simple comparison: "this.fieldName > N" or "this.fieldName >= N"
  const comparisonMatch = expr.match(
    /^this\.(\w+)\s*(>=|<=|!=|==|>|<)\s*(.+)$/,
  );
  if (comparisonMatch) {
    const [, refField, op, rawValue] = comparisonMatch;
    const fieldValue = properties[refField!];
    if (typeof fieldValue !== 'number') return null;
    const numValue = Number(rawValue!.trim());
    if (isNaN(numValue)) return null;

    return applyNumericOp(fieldValue, op!, numValue);
  }

  // Bare "value OP N" — for field-level constraints where `value` refers to the field
  const valueCompMatch = expr.match(
    /^value\s*(>=|<=|!=|==|>|<)\s*(.+)$/,
  );
  if (valueCompMatch) {
    const [, op, rawValue] = valueCompMatch;
    const fieldValue = properties[fieldName];
    if (typeof fieldValue !== 'number') return null;
    const numValue = Number(rawValue!.trim());
    if (isNaN(numValue)) return null;

    return applyNumericOp(fieldValue, op!, numValue);
  }

  // size() check: "size(this.fieldName) > N"
  const sizeMatch = expr.match(
    /^size\(this\.(\w+)\)\s*(>|<|>=|<=|==|!=)\s*(\d+)$/,
  );
  if (sizeMatch) {
    const [, refField, op, rawValue] = sizeMatch;
    const fieldValue = properties[refField!];
    return applySizeOp(fieldValue, op!, Number(rawValue));
  }

  // size(value) check: "size(value) > N" — for field-level constraints
  const sizeValueMatch = expr.match(
    /^size\(value\)\s*(>|<|>=|<=|==|!=)\s*(\d+)$/,
  );
  if (sizeValueMatch) {
    const [, op, rawValue] = sizeValueMatch;
    const fieldValue = properties[fieldName];
    return applySizeOp(fieldValue, op!, Number(rawValue));
  }

  // Cannot evaluate — delegate to CEL sidecar
  return null;
}

/** Apply a numeric comparison operator. */
function applyNumericOp(left: number, op: string, right: number): boolean | null {
  switch (op) {
    case '>': return left > right;
    case '<': return left < right;
    case '>=': return left >= right;
    case '<=': return left <= right;
    case '==': return left === right;
    case '!=': return left !== right;
    default: return null;
  }
}

/** Apply a size comparison. Returns null if value type is unsupported. */
function applySizeOp(fieldValue: unknown, op: string, target: number): boolean | null {
  let size: number;
  if (typeof fieldValue === 'string') {
    size = fieldValue.length;
  } else if (Array.isArray(fieldValue)) {
    size = fieldValue.length;
  } else {
    return null;
  }
  return applyNumericOp(size, op, target);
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
 * Step 2b: Type-level constraint evaluation (Section 2.3.2).
 *
 * Evaluates @constraint directives applied to the type itself (not fields).
 * These use `this` to reference the full object state.
 */
function evaluateTypeConstraints(
  objectType: ObjectType,
  properties: Record<string, unknown>,
): ValidationFailure[] {
  const failures: ValidationFailure[] = [];

  const constraints = objectType.directives.filter(
    (d): d is { kind: 'constraint'; expr: string } => d.kind === 'constraint',
  );

  for (const constraint of constraints) {
    const result = evaluateCelExpr(constraint.expr, '', properties);
    if (result === false) {
      failures.push({
        step: 'constraint',
        message: `Type constraint violated on '${objectType.name}': ${constraint.expr}`,
      });
    } else if (result === null) {
      failures.push({
        step: 'constraint',
        message: `Type constraint on '${objectType.name}' could not be evaluated inline (requires CEL sidecar): ${constraint.expr}`,
        severity: 'warning',
        expr: constraint.expr,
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
    });

    // Filter out the current object (for updates)
    const conflicts = existingId
      ? result.items.filter((obj) => obj._id !== existingId)
      : result.items;

    if (conflicts.length > 0) {
      failures.push({
        step: 'uniqueness',
        field: field.name,
        message: `Uniqueness violation: field '${field.name}' with value '${String(value)}' already exists`,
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
