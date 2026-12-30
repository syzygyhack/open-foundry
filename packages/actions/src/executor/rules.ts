/**
 * The rules of an action, with the names that exist where each of them stands.
 */
import type { ParsedSchema } from '@openfoundry/odl';
import { constraintRules, ruleType, shapeOfField, shapeOfType } from '@openfoundry/engine';
import type { Rule, RuleShape, RuleType } from '@openfoundry/engine';
import type { ActionEffect, ActionManifest } from '../manifest.js';

export interface ActionRules {
  /** In the order of the manifest's preconditions. */
  preconditions: Rule[];
  /** The conditions of those effects that have one. */
  conditions: Map<ActionEffect, Rule>;
  /** What can be named before each effect, and after the last. */
  names: Readonly<Record<string, RuleType>>[];
}

const ACTOR: RuleType = {
  fields: { id: { name: 'ID', isList: false }, roles: { name: 'String', isList: true }, type: { name: 'String', isList: false } },
};

/** The name by which later effects refer to an object that an effect made: `CorpusEntry` is `corpusEntry`. */
export const createdName = (objectType: string): string => objectType[0]!.toLowerCase() + objectType.slice(1);

const known = new WeakMap<ParsedSchema, WeakMap<ActionManifest, ActionRules>>();

export function rulesOfAction(manifest: ActionManifest, schema: ParsedSchema): ActionRules {
  if (!known.has(schema)) known.set(schema, new WeakMap());
  const ofSchema = known.get(schema)!;
  if (!ofSchema.has(manifest)) ofSchema.set(manifest, makeRules(manifest, schema));
  return ofSchema.get(manifest)!;
}

function makeRules(manifest: ActionManifest, schema: ParsedSchema): ActionRules {
  const declared = schema.actionTypes.find((a) => a.name === manifest.action)?.fields
    .filter((f) => f.directives.some((d) => d.kind === 'param')) ?? [];
  const isObject = (name: string): boolean => schema.objectTypes.some((o) => o.name === name);
  let types: Record<string, RuleType> = {
    ...Object.fromEntries(declared.map((f) => [f.name, { name: f.type.name, isList: f.type.isList, linked: true as const }])),
    actor: ACTOR, now: { name: 'DateTime', isList: false },
    params: { fields: Object.fromEntries(declared.map((f) => [f.name, ruleType(f)])) },
  };
  const shapes = declared.map((field) => [field.name, shapeOfField(schema, field)] as const);
  // `params` holds what the client sent, where an object is its ID.
  const sent = declared.map((field, i) => [field.name, isObject(field.type.name) ? 'Any' : shapes[i]![1]] as const);
  let variables: Record<string, RuleShape> = {
    ...Object.fromEntries(shapes), actor: 'Any', now: 'Any', params: { fields: Object.fromEntries(sent) },
  };

  const preconditions = manifest.preconditions.map((p, i): Rule => (
    { id: `${manifest.action}, precondition ${i + 1}`, expression: p.expr, variables, types }
  ));
  const conditions = new Map<ActionEffect, Rule>();
  const names = [types];
  manifest.effects.forEach((effect, i) => {
    if ('condition' in effect && effect.condition) {
      conditions.set(effect, { id: `${manifest.action}, condition of effect ${i + 1}`, expression: effect.condition, variables, types });
    }
    if (effect.type === 'createObject') {
      const name = createdName(effect.objectType);
      if (!Object.hasOwn(variables, name)) {
        variables = { ...variables, [name]: shapeOfType(schema, effect.objectType) };
        types = { ...types, [name]: { name: effect.objectType, isList: false } };
      }
    }
    names.push(types);
  });
  return { preconditions, conditions, names };
}

/** What the effects of an action can name, before each of them and after the last. */
export const namesOfAction = (manifest: ActionManifest, schema: ParsedSchema): ActionRules['names'] => rulesOfAction(manifest, schema).names;

/** Every rule of the loaded packs, for the evaluator to compile. */
export function packRules(schema: ParsedSchema, manifests: Iterable<ActionManifest>): Rule[] {
  const rules = constraintRules(schema);
  for (const manifest of manifests) {
    const { preconditions, conditions } = rulesOfAction(manifest, schema);
    rules.push(...preconditions, ...conditions.values());
  }
  return rules;
}
