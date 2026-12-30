/**
 * What stands behind each relation from object to object in the permission rules: the
 * field that says so with `@relation`. A name alone was not enough: where the link type was
 * called something else, the rule gave nobody anything, and nobody was told.
 */
import { accessTypeName } from '@openfoundry/odl';
import type { AccessRules, ObjectType, ParsedSchema } from '@openfoundry/odl';
import type { RelationSource } from './types.js';

export interface RelationProblem {
  type: string;
  /** Without one, the rule itself is meant. */
  field?: string;
  relation: string;
  message: string;
}

export function relationsOf(schema: ParsedSchema, rules: AccessRules): { relations: Record<string, RelationSource>; problems: RelationProblem[] } {
  const relations: Record<string, RelationSource> = {};
  const problems: RelationProblem[] = [];
  for (const type of schema.objectTypes) {
    const access = accessTypeName(type.name);
    const known = rules.objectRelations.get(access) ?? new Map<string, string>();
    const claimed = new Map<string, string>();
    for (const field of type.fields) {
      const relation = field.directives.find((d) => d.kind === 'relation')?.name;
      if (relation === undefined) continue;
      const wrong = whatIsWrong(schema, access, known, claimed, field, relation);
      if (wrong) problems.push({ type: type.name, field: field.name, relation, message: wrong });
      else relations[`${access}.${relation}`] = sourceOf(field);
      if (!claimed.has(relation)) claimed.set(relation, field.name);
    }
    for (const [relation, to] of known) {
      if (claimed.has(relation)) continue;
      const target = schema.objectTypes.find((t) => accessTypeName(t.name) === to)?.name ?? to;
      problems.push({
        type: type.name, relation,
        message: `Nothing says which field of a ${type.name} stands behind "${relation}". Write @relation(name: "${relation}") on the field that leads to its ${target}.`,
      });
    }
  }
  return { relations, problems };
}

type Field = ObjectType['fields'][number];

function whatIsWrong(
  schema: ParsedSchema, access: string, known: ReadonlyMap<string, string>, claimed: ReadonlyMap<string, string>, { name, type, directives }: Field, relation: string,
): string | undefined {
  if (!schema.objectTypes.some((t) => t.name === type.name)) return `"${name}" leads to no object, so it cannot stand behind a relation.`;
  const to = known.get(relation);
  if (to === undefined) {
    return `The rules of "${access}" have no relation "${relation}" to another object.${known.size > 0 ? ` They have: ${[...known.keys()].join(', ')}.` : ''}`;
  }
  if (claimed.has(relation)) return `"${claimed.get(relation)!}" stands behind "${relation}" already.`;
  if (accessTypeName(type.name) !== to) {
    const target = schema.objectTypes.find((t) => accessTypeName(t.name) === to)?.name ?? to;
    return `"${relation}" leads to a ${target}, and "${name}" to a ${type.name}.`;
  }
  if (directives.some((d) => d.kind === 'link' && d.history)) return `"${name}" also gives links that are over, which would still give access. Use a field without "history".`;
  return undefined;
}

function sourceOf({ name, directives }: Field): RelationSource {
  const link = directives.find((d) => d.kind === 'link');
  return link ? { kind: 'link', link: link.type, objectIs: link.direction === 'OUTBOUND' ? 'from' : 'to' } : { kind: 'reference', field: name };
}
