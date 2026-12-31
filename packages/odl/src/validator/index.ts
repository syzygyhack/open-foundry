/**
 * ODL Validator — type checking and constraint validation for parsed ODL schemas.
 *
 * Takes a ParsedSchema and checks structural correctness per the Open Foundry spec.
 */

import type {
  ParsedSchema,
  ObjectType,
  LinkType,
  FieldDefinition,
  FieldDirective,
} from '../parser/types.js';

import type { ValidationResult, ValidationIssue } from './types.js';

// Built-in GraphQL and ODL scalar types that don't need enum definitions.
const BUILTIN_SCALARS = new Set([
  'ID', 'String', 'Int', 'Float', 'Decimal', 'Boolean',
  // ODL spec scalars
  'Date', 'DateTime', 'Duration', 'GeoPoint', 'JSON', 'URI',
]);

/**
 * Validate a parsed ODL schema.
 *
 * @returns A ValidationResult with every error.
 */
export function validateSchema(schema: ParsedSchema): ValidationResult {
  const errors: ValidationIssue[] = [];

  // Build lookup sets for cross-referencing
  const objectTypeNames = new Set(schema.objectTypes.map(t => t.name));
  const linkTypeMap = new Map(schema.linkTypes.map(t => [t.name, t]));
  const enumValues = new Map(schema.enums.map(e => [e.name, e.values.map(v => v.name)]));
  // What a field can hold. A field with @link leads to objects or links, and is checked there.
  const allTypeNames = new Set([
    ...BUILTIN_SCALARS,
    ...objectTypeNames,
    ...enumValues.keys(),
  ]);

  // ─── Rule 1: Every ObjectType has exactly one @primary field ───
  for (const ot of schema.objectTypes) {
    validatePrimaryField(ot, errors);
  }

  // ─── Rule 11: LinkType has id: ID! @primary field ───
  for (const lt of schema.linkTypes) {
    validateLinkTypePrimary(lt, errors);
  }

  // ─── Rule 2: @linkType from/to reference valid ObjectTypes ───
  for (const lt of schema.linkTypes) {
    validateLinkTypeEndpoints(lt, objectTypeNames, errors);
  }

  // ─── Rule 3 & 12: @link fields reference valid LinkTypes with correct direction ───
  for (const ot of schema.objectTypes) {
    for (const field of ot.fields) {
      validateLinkFields(ot.name, field, linkTypeMap, objectTypeNames, errors);
    }
  }

  // ─── Rule 4: Cardinality constraints are coherent ───
  for (const lt of schema.linkTypes) {
    validateCardinality(lt, errors);
  }

  // ─── Rule 7: counts are of links that touch the type, from one end ───
  for (const ot of schema.objectTypes) {
    for (const field of ot.fields) {
      validateCount(ot.name, field, linkTypeMap, errors);
    }
  }

  // ─── Rule 5: defaults are values of the field ───
  for (const type of [...schema.objectTypes, ...schema.linkTypes]) {
    for (const field of type.fields) {
      validateDefault(type.name, field, objectTypeNames, enumValues, errors);
    }
  }

  // ─── Rule 8: @param fields only appear on @actionType or @function types ───
  validateParamUsage(schema, errors);

  // ─── Rule 10: Enum values referenced in field types exist ───
  for (const ot of schema.objectTypes) {
    for (const field of ot.fields) {
      validateFieldTypeRef(ot.name, field, allTypeNames, errors);
    }
  }
  for (const lt of schema.linkTypes) {
    for (const field of lt.fields) {
      validateFieldTypeRef(lt.name, field, allTypeNames, errors);
    }
  }
  for (const at of schema.actionTypes) {
    for (const field of at.fields) {
      validateFieldTypeRef(at.name, field, allTypeNames, errors);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

// ─── Validation helpers ───

function findDirectives<K extends FieldDirective['kind']>(
  directives: FieldDirective[],
  kind: K,
): Extract<FieldDirective, { kind: K }>[] {
  return directives.filter(d => d.kind === kind) as Extract<FieldDirective, { kind: K }>[];
}

function hasDirective(directives: FieldDirective[], kind: FieldDirective['kind']): boolean {
  return directives.some(d => d.kind === kind);
}

/**
 * Rule 1: Every ObjectType must have exactly one @primary field.
 */
function validatePrimaryField(ot: ObjectType, errors: ValidationIssue[]): void {
  const primaryFields = ot.fields.filter(f => hasDirective(f.directives, 'primary'));

  if (primaryFields.length === 0) {
    errors.push({
      severity: 'error',
      code: 'MISSING_PRIMARY',
      message: `ObjectType "${ot.name}" has no @primary field. Every ObjectType must have exactly one @primary field.`,
      typeName: ot.name,
    });
  } else if (primaryFields.length > 1) {
    errors.push({
      severity: 'error',
      code: 'MULTIPLE_PRIMARY',
      message: `ObjectType "${ot.name}" has ${primaryFields.length} @primary fields (${primaryFields.map(f => f.name).join(', ')}). Only one is allowed.`,
      typeName: ot.name,
    });
  }
}

/**
 * Rule 11: LinkType must have id: ID! @primary field.
 */
function validateLinkTypePrimary(lt: LinkType, errors: ValidationIssue[]): void {
  const primaryFields = lt.fields.filter(f => hasDirective(f.directives, 'primary'));

  if (primaryFields.length === 0) {
    errors.push({
      severity: 'error',
      code: 'LINKTYPE_MISSING_PRIMARY',
      message: `LinkType "${lt.name}" has no @primary field. LinkTypes must have an "id: ID! @primary" field.`,
      typeName: lt.name,
    });
    return;
  }

  if (primaryFields.length > 1) {
    errors.push({
      severity: 'error',
      code: 'LINKTYPE_MULTIPLE_PRIMARY',
      message: `LinkType "${lt.name}" has ${primaryFields.length} @primary fields. Only one is allowed.`,
      typeName: lt.name,
    });
    return;
  }

  const primary = primaryFields[0]!;
  if (primary.name !== 'id' || primary.type.name !== 'ID' || !primary.type.nonNull) {
    errors.push({
      severity: 'error',
      code: 'LINKTYPE_INVALID_PRIMARY',
      message: `LinkType "${lt.name}" @primary field must be "id: ID!". Found "${primary.name}: ${primary.type.name}${primary.type.nonNull ? '!' : ''}".`,
      typeName: lt.name,
      fieldName: primary.name,
    });
  }
}

/**
 * Rule 2: @linkType from and to must reference valid ObjectTypes.
 */
function validateLinkTypeEndpoints(
  lt: LinkType,
  objectTypeNames: Set<string>,
  errors: ValidationIssue[],
): void {
  if (!objectTypeNames.has(lt.from)) {
    errors.push({
      severity: 'error',
      code: 'INVALID_LINKTYPE_FROM',
      message: `LinkType "${lt.name}" references unknown ObjectType "${lt.from}" in "from".`,
      typeName: lt.name,
    });
  }
  if (!objectTypeNames.has(lt.to)) {
    errors.push({
      severity: 'error',
      code: 'INVALID_LINKTYPE_TO',
      message: `LinkType "${lt.name}" references unknown ObjectType "${lt.to}" in "to".`,
      typeName: lt.name,
    });
  }
}

/**
 * Rule 3: @link fields reference valid LinkTypes with correct direction.
 * Rule 12: @link(history: true) only on array fields.
 */
function validateLinkFields(
  typeName: string,
  field: FieldDefinition,
  linkTypeMap: Map<string, LinkType>,
  _objectTypeNames: Set<string>,
  errors: ValidationIssue[],
): void {
  const linkDirs = findDirectives(field.directives, 'link');

  for (const linkDir of linkDirs) {
    const lt = linkTypeMap.get(linkDir.type);
    if (!lt) {
      errors.push({
        severity: 'error',
        code: 'INVALID_LINK_TYPE_REF',
        message: `Field "${typeName}.${field.name}" references unknown LinkType "${linkDir.type}" in @link.`,
        typeName,
        fieldName: field.name,
      });
      continue;
    }

    // Validate direction matches the link type endpoints
    if (linkDir.direction === 'OUTBOUND') {
      // OUTBOUND: this type should be the "from" of the link type
      if (lt.from !== typeName) {
        errors.push({
          severity: 'error',
          code: 'LINK_DIRECTION_MISMATCH',
          message: `Field "${typeName}.${field.name}" uses @link(type: "${linkDir.type}", direction: OUTBOUND) but LinkType "${lt.name}" has from="${lt.from}", not "${typeName}".`,
          typeName,
          fieldName: field.name,
        });
      }
    } else if (linkDir.direction === 'INBOUND') {
      // INBOUND: this type should be the "to" of the link type
      if (lt.to !== typeName) {
        errors.push({
          severity: 'error',
          code: 'LINK_DIRECTION_MISMATCH',
          message: `Field "${typeName}.${field.name}" uses @link(type: "${linkDir.type}", direction: INBOUND) but LinkType "${lt.name}" has to="${lt.to}", not "${typeName}".`,
          typeName,
          fieldName: field.name,
        });
      }
    }

    // The field gives what the link leads to, or the links themselves.
    const target = linkDir.direction === 'INBOUND' ? lt.from : lt.to;
    // One link by itself would look like the object to a path in a manifest.
    const itself = field.type.name === lt.name && field.type.isList;
    if (field.type.name !== target && !itself) {
      errors.push({
        severity: 'error',
        code: 'LINK_FIELD_TYPE_MISMATCH',
        message: `Field "${typeName}.${field.name}" must be of the type "${target}"${field.type.isList ? ` or "${lt.name}"` : ''}, as its @link says, not "${field.type.name}".`,
        typeName,
        fieldName: field.name,
      });
    }

    // Without a list, the field would give one of several, and nobody could say which.
    const several = linkDir.direction === 'INBOUND' ? lt.cardinality.startsWith('MANY_') : lt.cardinality.endsWith('_MANY');
    if (several && !field.type.isList) {
      errors.push({
        severity: 'error',
        code: 'LINK_FIELD_NOT_LIST',
        message: `Field "${typeName}.${field.name}" must be a list, since "${lt.name}" can lead to several.`,
        typeName,
        fieldName: field.name,
      });
    } else if (!field.type.isList && field.type.nonNull) {
      errors.push({
        severity: 'error',
        code: 'LINK_FIELD_REQUIRED',
        message: `Field "${typeName}.${field.name}" cannot be required, since an object need not have the link; remove the "!".`,
        typeName,
        fieldName: field.name,
      });
    }

    // Rule 12: @link(history: true) only on array fields
    if (linkDir.history && !field.type.isList) {
      errors.push({
        severity: 'error',
        code: 'LINK_HISTORY_NOT_ARRAY',
        message: `Field "${typeName}.${field.name}" uses @link(history: true) but is not an array type. History links must be array fields.`,
        typeName,
        fieldName: field.name,
      });
    }
  }
}

/**
 * Rule 4: Cardinality constraints are coherent.
 */
function validateCardinality(lt: LinkType, errors: ValidationIssue[]): void {
  const valid: Set<string> = new Set(['ONE_TO_ONE', 'ONE_TO_MANY', 'MANY_TO_ONE', 'MANY_TO_MANY']);
  if (!valid.has(lt.cardinality)) {
    errors.push({
      severity: 'error',
      code: 'INVALID_CARDINALITY',
      message: `LinkType "${lt.name}" has invalid cardinality "${lt.cardinality}". Must be one of: ${[...valid].join(', ')}.`,
      typeName: lt.name,
    });
  }
}

/**
 * Rule 7: a `@computed` field counts links that start or end at the type. `direction`
 * says which end, and is needed where both are of this type.
 */
function validateCount(typeName: string, field: FieldDefinition, linkTypes: ReadonlyMap<string, LinkType>, errors: ValidationIssue[]): void {
  const report = (message: string): void => {
    errors.push({ severity: 'error', code: 'INVALID_COUNT', message: `Field "${typeName}.${field.name}": ${message}`, typeName, fieldName: field.name });
  };
  for (const { args } of findDirectives(field.directives, 'computed')) {
    const { type, direction } = (args ?? {}) as { type?: string; direction?: string };
    const linkType = linkTypes.get(type ?? '');
    if (!linkType) {
      report(`there is no link type "${type}".`);
      continue;
    }
    const possible = [...(linkType.from === typeName ? ['OUTBOUND'] : []), ...(linkType.to === typeName ? ['INBOUND'] : [])];
    if (possible.length === 0) report(`"${type}" does not start or end at "${typeName}".`);
    else if (direction === undefined && possible.length > 1) report(`"${type}" leads from "${typeName}" to itself, so "args" needs a "direction".`);
    else if (direction !== undefined && !possible.includes(direction)) report(`links of the type "${type}" are ${possible[0]} here.`);
  }
}

/** Rule 5: a default is a value that the field can have. */
function validateDefault(
  typeName: string, field: FieldDefinition, objectTypes: ReadonlySet<string>, enumValues: ReadonlyMap<string, readonly string[]>, errors: ValidationIssue[],
): void {
  if (hasDirective(field.directives, 'link')) return;
  const report = (code: string, message: string): void => {
    errors.push({ severity: 'error', code, message: `Field "${typeName}.${field.name}" ${message}`, typeName, fieldName: field.name });
  };
  const isObject = objectTypes.has(field.type.name);
  for (const { value } of findDirectives(field.directives, 'default')) {
    const values = enumValues.get(field.type.name);
    if (isObject) report('INVALID_DEFAULT', 'cannot have a default, as it holds an object.');
    else if (values && !values.includes(String(value))) report('INVALID_DEFAULT', `has the default ${String(value)}, which is not one of: ${values.join(', ')}.`);
  }
}

/**
 * Rule 8: @param fields only appear on @actionType or @function types.
 */
function validateParamUsage(schema: ParsedSchema, errors: ValidationIssue[]): void {
  // Check objectTypes — @param should NOT be used here
  for (const ot of schema.objectTypes) {
    for (const field of ot.fields) {
      if (hasDirective(field.directives, 'param')) {
        errors.push({
          severity: 'error',
          code: 'PARAM_ON_NON_ACTION',
          message: `Field "${ot.name}.${field.name}" uses @param but "${ot.name}" is an ObjectType, not an ActionType or Function.`,
          typeName: ot.name,
          fieldName: field.name,
        });
      }
    }
  }

  // Check linkTypes — @param should NOT be used here
  for (const lt of schema.linkTypes) {
    for (const field of lt.fields) {
      if (hasDirective(field.directives, 'param')) {
        errors.push({
          severity: 'error',
          code: 'PARAM_ON_NON_ACTION',
          message: `Field "${lt.name}.${field.name}" uses @param but "${lt.name}" is a LinkType, not an ActionType or Function.`,
          typeName: lt.name,
          fieldName: field.name,
        });
      }
    }
  }
}

/**
 * Rule 10: Field type references must resolve to known types (objects, enums, scalars, interfaces).
 */
function validateFieldTypeRef(
  typeName: string,
  field: FieldDefinition,
  allTypeNames: Set<string>,
  errors: ValidationIssue[],
): void {
  if (!allTypeNames.has(field.type.name) && !hasDirective(field.directives, 'link')) {
    errors.push({
      severity: 'error',
      code: 'UNKNOWN_TYPE_REF',
      message: `Field "${typeName}.${field.name}" cannot be of the type "${field.type.name}": it is not a scalar, an enum or an object type.`,
      typeName,
      fieldName: field.name,
    });
  }
}

export type { ValidationResult, ValidationIssue, ValidationSeverity } from './types.js';
