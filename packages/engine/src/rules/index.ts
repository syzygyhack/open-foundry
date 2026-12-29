/**
 * Rules written in CEL, as the engine and the action executor ask about them. Who
 * evaluates them is for the gateway to say (`@openfoundry/cel-evaluator`).
 */
import type { FieldDefinition, ParsedSchema } from '@openfoundry/odl';

/** What is known of a value beforehand: whole numbers, and where to find them. */
export type RuleShape = 'Int' | 'Any' | { list: RuleShape } | { fields: Readonly<Record<string, RuleShape>> };

export interface Rule {
  /** Where the rule stands, such as `AdmitPatient, precondition 2`. */
  id: string;
  expression: string;
  /** The names that exist there. */
  variables: Readonly<Record<string, RuleShape>>;
}

/** Evaluates rules that it was given beforehand. It is asked for them by their ID. */
export interface Rules {
  /** The paths that the rule names, such as ['patient', 'currentWard', 'id']. */
  pathsOf(id: string): readonly (readonly string[])[];
  /** Yes or no. Whatever has no clear answer is an error, and the caller must refuse. */
  evaluate(id: string, values: Readonly<Record<string, unknown>>, question?: { unknown?: readonly (readonly string[])[] }): Promise<boolean>;
}

type Constrained = { name: string; fields: readonly FieldDefinition[]; directives: readonly { kind: string }[] };

const constrainedTypes = (schema: ParsedSchema): readonly Constrained[] => [...schema.objectTypes, ...schema.linkTypes];

const has = (field: FieldDefinition, ...kinds: string[]): boolean => field.directives.some((d) => kinds.includes(d.kind));

/** What a schema gives is worked out once. */
function once<T>(make: (schema: ParsedSchema) => T): (schema: ParsedSchema) => T {
  const made = new WeakMap<ParsedSchema, T>();
  return (schema) => {
    if (!made.has(schema)) made.set(schema, make(schema));
    return made.get(schema)!;
  };
}

/** By type. Shapes refer to each other in a circle, as types do. */
const shapesOf = once((schema) => {
  const types = [...constrainedTypes(schema), ...schema.interfaces];
  const shapes = new Map<string, { fields: Record<string, RuleShape> }>(types.map((t) => [t.name, { fields: { _version: 'Int' } }]));
  for (const type of types) {
    for (const field of type.fields) shapes.get(type.name)!.fields[field.name] = fieldShape(field, shapes);
  }
  return shapes;
});

function fieldShape(field: FieldDefinition, shapes: ReadonlyMap<string, RuleShape>): RuleShape {
  const one = field.type.name === 'Int' ? 'Int' : shapes.get(field.type.name) ?? 'Any';
  return field.type.isList ? { list: one } : one;
}

/** The shape of a field, a parameter, or whatever has a declared type. */
export function shapeOfField(schema: ParsedSchema, field: FieldDefinition): RuleShape {
  return fieldShape(field, shapesOf(schema));
}

export function shapeOfType(schema: ParsedSchema, typeName: string): RuleShape {
  return shapesOf(schema).get(typeName) ?? 'Any';
}

interface Constraints {
  /** On the type itself, about `this`. */
  whole: Rule[];
  /** By field, about `value` and `this`. */
  fields: Map<string, Rule[]>;
}

const constraintsByType = once((schema) => new Map<string, Constraints>(constrainedTypes(schema).map((type) => {
  const expressions = (directives: readonly { kind: string }[]) => directives
    .filter((d): d is { kind: 'constraint'; expr: string } => d.kind === 'constraint').map((d) => d.expr);
  const whole = { this: shapeOfType(schema, type.name) };
  const number = (id: string, variables: Rule['variables']) => (expression: string, i: number): Rule => (
    { id: `${id}, constraint ${i + 1}`, expression, variables }
  );
  return [type.name, {
    whole: expressions(type.directives).map(number(type.name, whole)),
    fields: new Map(type.fields.map((field) => (
      [field.name, expressions(field.directives).map(number(`${type.name}.${field.name}`, { ...whole, value: shapeOfField(schema, field) }))]
    ))),
  }];
})));

/** Every constraint of the schema, for the evaluator to compile. */
export function constraintRules(schema: ParsedSchema): Rule[] {
  return [...constraintsByType(schema).values()].flatMap((c) => [...c.whole, ...[...c.fields.values()].flat()]);
}

export function constraintsOf(schema: ParsedSchema, typeName: string): Constraints {
  return constraintsByType(schema).get(typeName) ?? { whole: [], fields: new Map() };
}

/** Links and computed fields, which an object does not hold itself, by type. */
const derivedFields = once((schema) => new Map(constrainedTypes(schema).map((type) => (
  [type.name, type.fields.filter((f) => has(f, 'link', 'computed')).map((f) => f.name)]
))));

/**
 * Paths to links and computed fields that nobody has looked up: a list of links, one
 * whose object cannot be read, a computed field. That is not the same as null, which
 * says that there is none. `thisType` is the type of `this`.
 */
export function unknownPaths(schema: ParsedSchema, values: Readonly<Record<string, unknown>>, thisType?: string): string[][] {
  const paths: string[][] = [];
  const look = (value: unknown, path: string[], within: readonly unknown[], typeName?: string): void => {
    if (typeof value !== 'object' || value === null || within.includes(value)) return;
    const object = value as Record<string, unknown>;
    for (const field of derivedFields(schema).get(typeName ?? String(object['_type'])) ?? []) {
      if (object[field] === undefined) paths.push([...path, field]);
      else look(object[field], [...path, field], [...within, value]);
    }
  };
  for (const [name, value] of Object.entries(values)) look(value, [name], [], name === 'this' ? thisType : undefined);
  return paths;
}
