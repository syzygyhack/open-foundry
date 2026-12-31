/**
 * Rules written in CEL, as the engine and the action executor ask about them. Who
 * evaluates them is for the gateway to say (`@openfoundry/cel-evaluator`).
 */
import type { FieldDefinition, ParsedSchema } from '@openfoundry/odl';

/** What is known of a value beforehand: whole numbers, and where to find them. */
export type RuleShape = 'Int' | 'Decimal' | 'Any' | { list: RuleShape } | { fields: Readonly<Record<string, RuleShape>> };

export interface Rule {
  /** Where the rule stands, such as `AdmitPatient, precondition 2`. */
  id: string;
  expression: string;
  /** The names that exist there. */
  variables: Readonly<Record<string, RuleShape>>;
  /** What each of them is. */
  types: Readonly<Record<string, RuleType>>;
}

/** The declared type of a value. `linked`: the objects that its links lead to are looked up. `reference`: of an object, only the ID is there. */
export type RuleType = { name: string; isList: boolean; linked?: true; reference?: true } | { fields: Readonly<Record<string, RuleType>> };

export const ruleType = ({ type: { name, isList } }: FieldDefinition): RuleType => ({ name, isList });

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
  const types = constrainedTypes(schema);
  const shapes = new Map<string, { fields: Record<string, RuleShape> }>(types.map((t) => [t.name, { fields: { _version: 'Int' } }]));
  for (const type of types) {
    for (const field of type.fields) shapes.get(type.name)!.fields[field.name] = fieldShape(field, shapes);
  }
  return shapes;
});

function fieldShape(field: FieldDefinition, shapes: ReadonlyMap<string, RuleShape>): RuleShape {
  const one = field.type.name === 'Int' || field.type.name === 'Decimal' ? field.type.name : shapes.get(field.type.name) ?? 'Any';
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
  const number = (id: string, variables: Rule['variables'], types: Rule['types']) => (expression: string, i: number): Rule => (
    { id: `${id}, constraint ${i + 1}`, expression, variables, types }
  );
  const self: RuleType = { name: type.name, isList: false };
  return [type.name, {
    whole: expressions(type.directives).map(number(type.name, whole, { this: self })),
    fields: new Map(type.fields.map((field) => (
      [field.name, expressions(field.directives).map(number(`${type.name}.${field.name}`, { ...whole, value: shapeOfField(schema, field) }, { this: self, value: { ...ruleType(field), reference: true } }))]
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

/** Of an object type: the fields it does not hold itself, and those that refer to an object. */
interface Held { derived: string[]; references: ReadonlyMap<string, string>; links: ReadonlyMap<string, string> }

const heldBy = once((schema) => {
  const objects = new Set(schema.objectTypes.map((t) => t.name));
  return new Map<string, Held>(constrainedTypes(schema).map((type) => {
    const derived = type.fields.filter((f) => has(f, 'link', 'computed'));
    const ofObjects = (fields: readonly FieldDefinition[]) => new Map(fields.filter((f) => objects.has(f.type.name)).map((f) => [f.name, f.type.name]));
    return [type.name, { derived: derived.map((f) => f.name), references: ofObjects(type.fields.filter((f) => !derived.includes(f))), links: ofObjects(derived) }];
  }));
});

/** Whether a field of a type holds the ID of an object. In rules and paths it is that object, of which only `id` is known. */
export function isReference(schema: ParsedSchema, typeName: string, field: string): boolean {
  return heldBy(schema).get(typeName)?.references.has(field) ?? false;
}

/**
 * The values of a rule as it sees them. A reference becomes `{ id }`. Not known, which
 * is not the same as null, are everything else about it, and links and computed fields
 * that nobody has looked up: a list of links, one whose object cannot be read.
 * Goes by the declared types, as JSON can look like an object.
 */
export function ruleFacts(
  schema: ParsedSchema, types: Rule['types'], values: Readonly<Record<string, unknown>>,
): { values: Record<string, unknown>; unknown: string[][] } {
  const held = heldBy(schema);
  const unknown: string[][] = [];
  const see = (value: unknown, typeName: string, path: string[], within: readonly unknown[]): unknown => {
    if (Array.isArray(value)) return value.map((item, i) => see(item, typeName, [...path, String(i)], within));
    if (typeof value === 'string') {
      const fields = schema.objectTypes.find((t) => t.name === typeName)?.fields ?? [];
      // `_type`, so that something is not known of a type that has only an ID: else it would differ from the object itself.
      unknown.push(...['_type', ...fields.map((f) => f.name).filter((name) => name !== 'id')].map((name) => [...path, name]));
      return { id: value };
    }
    if (typeof value !== 'object' || value === null || within.includes(value)) return value;
    const seen: Record<string, unknown> = { ...value };
    const { derived = [], references = new Map<string, string>(), links = new Map<string, string>() } = held.get(typeName) ?? {};
    for (const name of derived) if (seen[name] === undefined) unknown.push([...path, name]);
    for (const [name, to] of [...references, ...links]) {
      if (seen[name] !== undefined) seen[name] = see(seen[name], to, [...path, name], [...within, value]);
    }
    return seen;
  };
  return {
    values: Object.fromEntries(Object.entries(values).map(([name, value]) => {
      const type = Object.hasOwn(types, name) ? types[name]! : undefined;
      if (!type) return [name, value];
      if ('fields' in type) return [name, value ?? {}];
      return [name, held.has(type.name) ? see(value, type.name, [name], []) : value];
    })),
    unknown,
  };
}
