/**
 * ODL Parser AST types.
 *
 * These types represent the parsed output of an ODL schema file.
 * ODL files are valid GraphQL SDL with Open Foundry directives.
 */

// ─── Directive argument value types ───

export type DirectiveArgValue = string | number | boolean | null | DirectiveArgValue[] | { [key: string]: DirectiveArgValue };

// ─── Cardinality & Direction enums ───

export type Cardinality = 'ONE_TO_ONE' | 'ONE_TO_MANY' | 'MANY_TO_ONE' | 'MANY_TO_MANY';

export type Direction = 'INBOUND' | 'OUTBOUND';

// ─── Field Directives ───

export interface PrimaryDirective {
  kind: 'primary';
}

export interface UniqueDirective {
  kind: 'unique';
}

export interface IndexedDirective {
  kind: 'indexed';
}

export interface ReadonlyDirective {
  kind: 'readonly';
}

export interface SensitiveDirective {
  kind: 'sensitive';
}

export interface ParamDirective {
  kind: 'param';
  /** What the caller needs on the object that is given: a relation of the permission rules of its type. */
  permission?: string;
  /**
   * The action goes on although whom the object is about refused, or was not asked. For this
   * parameter only: reached in another way, the same person has to consent.
   */
  despiteRefusal?: true;
}

export interface RelationDirective {
  kind: 'relation';
  /** A relation to another object, of the permission rules of the type. The field leads to that object. */
  name: string;
}

export interface LinkDirective {
  kind: 'link';
  type: string;
  direction: Direction;
  history?: boolean;
  /** The list says that something is withheld because somebody refused, where it is otherwise left out. */
  showWithheld?: true;
}

export interface ComputedDirective {
  kind: 'computed';
  fn: string;
  args?: DirectiveArgValue;
  /** The count covers also what the caller may not see. */
  operational?: true;
}

export interface ConstraintDirective {
  kind: 'constraint';
  expr: string;
}

export interface DefaultDirective {
  kind: 'default';
  value: DirectiveArgValue;
}

export interface SearchableDirective {
  kind: 'searchable';
}

export interface ImmutableDirective {
  kind: 'immutable';
}

export type FieldDirective =
  | PrimaryDirective
  | UniqueDirective
  | IndexedDirective
  | ReadonlyDirective
  | ImmutableDirective
  | SensitiveDirective
  | ParamDirective
  | LinkDirective
  | RelationDirective
  | ComputedDirective
  | ConstraintDirective
  | DefaultDirective
  | SearchableDirective;

// ─── Type Directives ───

export interface ObjectTypeDirective {
  kind: 'objectType';
  /** Such as `Facilities`; by the rules of English if it is left out. */
  plural?: string;
  /** Whether reads are audited. If it is left out: those of people whose consent counts, and of records about them. */
  auditReads?: boolean;
}

/** Whether the object at one end of a link is a record about the person at the other, and whether there has to be one. */
export type AboutSubject = 'NONE' | 'OPTIONAL' | 'REQUIRED';

export interface LinkTypeDirective {
  kind: 'linkType';
  from: string;
  to: string;
  cardinality: Cardinality;
  aboutSubject?: AboutSubject;
}

export interface ActionTypeDirective {
  kind: 'actionType';
  /** Only who has one of these roles may run the action. */
  roles?: string[];
}

/** Type-level @constraint directive (Section 2.3.2). Uses `this` to reference the object. */
export interface TypeConstraintDirective {
  kind: 'constraint';
  expr: string;
}

export type TypeDirective =
  | ObjectTypeDirective
  | LinkTypeDirective
  | ActionTypeDirective
  | TypeConstraintDirective;

// ─── Field type reference ───

export interface FieldTypeRef {
  /** The base type name (e.g., "String", "Patient", "PatientStatus"). */
  name: string;
  /** Whether the field is non-null (has !). */
  nonNull: boolean;
  /** Whether the field is a list type. */
  isList: boolean;
  /** Whether list elements are non-null (e.g., [Patient!]!). */
  listElementNonNull: boolean;
}

// ─── Field definition ───

export interface FieldDefinition {
  name: string;
  type: FieldTypeRef;
  description?: string;
  directives: FieldDirective[];
}

// ─── Object Type ───

export interface ObjectType {
  kind: 'objectType';
  name: string;
  description?: string;
  fields: FieldDefinition[];
  directives: TypeDirective[];
}

// ─── Link Type ───

export interface LinkType {
  kind: 'linkType';
  name: string;
  description?: string;
  from: string;
  to: string;
  cardinality: Cardinality;
  fields: FieldDefinition[];
  directives: TypeDirective[];
}

// ─── Action Type ───

export interface ActionType {
  kind: 'actionType';
  name: string;
  description?: string;
  fields: FieldDefinition[];
  directives: TypeDirective[];
}

// ─── Enum ───

export interface EnumValue {
  name: string;
  description?: string;
  directives: FieldDirective[];
}

export interface EnumDefinition {
  kind: 'enum';
  name: string;
  description?: string;
  values: EnumValue[];
}

// ─── Parsed Schema (top-level AST) ───

export interface ParsedSchema {
  objectTypes: ObjectType[];
  linkTypes: LinkType[];
  actionTypes: ActionType[];
  enums: EnumDefinition[];
}
