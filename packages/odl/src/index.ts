/**
 * @openfoundry/odl - Ontology Definition Language parser, validator, and codegen.
 *
 * Parses GraphQL SDL files extended with Open Foundry directives
 * into a structured ParsedSchema AST, validates structural correctness,
 * and generates GraphQL API schemas per the Open Foundry spec.
 */

export { parseOdl } from './parser/index.js';
export { pluralOf } from './plural.js';
export { validateSchema } from './validator/index.js';
export { generateGraphQLSchema } from './codegen/index.js';
export { canonicalJson } from './canonical.js';
export { diff, classify, reverseDiff } from './diff/index.js';
export { InMemorySchemaRegistry } from './registry/index.js';
export {
  generateOpenFGASchema,
  actionPermissionRelation,
  generateOpenFGAModel,
  renderOpenFGADSL,
  mergeOpenFGAOverrides,
  toSnakeCase as accessTypeName,
} from './codegen/openfga.js';
export { parseAccessRules, AccessRuleError, MAX_ACCESS_HOPS, MAX_ACCESS_PATHS } from './access/index.js';
export type { AccessHop, AccessPath, AccessRules } from './access/index.js';
export { generateSdk } from './codegen/sdk.js';

export type { SdkOutput } from './codegen/sdk.js';

export type {
  ValidationResult,
  ValidationIssue,
  ValidationSeverity,
} from './validator/types.js';

export type {
  SchemaDiff,
  SchemaChange,
  MigrationClass,
  FieldAddition,
  FieldRemoval,
  FieldModification,
  TypeAddition,
  TypeRemoval,
  EnumValueAddition,
  EnumValueRemoval,
  LinkModification,
  TypeModification,
} from './diff/types.js';

export type {
  ParsedSchema,
  ObjectType,
  LinkType,
  ActionType,
  EnumDefinition,
  EnumValue,
  FieldDefinition,
  FieldTypeRef,
  FieldDirective,
  TypeDirective,
  DirectiveArgValue,
  Cardinality,
  Direction,
  PrimaryDirective,
  UniqueDirective,
  IndexedDirective,
  ReadonlyDirective,
  ImmutableDirective,
  SensitiveDirective,
  ParamDirective,
  LinkDirective,
  ComputedDirective,
  ConstraintDirective,
  DefaultDirective,
  SearchableDirective,
  ObjectTypeDirective,
  LinkTypeDirective,
  ActionTypeDirective,
  TypeConstraintDirective,
} from './parser/types.js';

export type {
  SchemaRegistry,
  SchemaVersion,
  ApplySchemaOptions,
  MigrationPlan,
} from './registry/types.js';
