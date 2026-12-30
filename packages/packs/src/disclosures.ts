/**
 * Where an action gives a field to people who may not see it: by sending it, or by
 * copying it to where others look. A manifest has to say so, under `discloses`, for
 * whoever installs the pack.
 */
import { namesOfAction } from '@openfoundry/actions';
import type { ActionEffect, ActionManifest, SideEffect, Value } from '@openfoundry/actions';
import type { RuleType } from '@openfoundry/engine';
import type { ParsedSchema } from '@openfoundry/odl';
import { lookAtPath } from './rule-types.js';
import type { FieldPermissions, Sent } from './types.js';
import type { ManifestProblem } from './values.js';

type Names = Readonly<Record<string, RuleType>>;
type At = ManifestProblem['at'];
/** The roles that may see a field, or undefined for everybody. */
type Audience = ReadonlySet<string> | undefined;

/** A stored field, and the path of the object that it is read from or written to. */
interface Field { object?: string; type: string; name: string }

/** Values that go to one place, and who reads them there: those who may see a field, or a description. */
interface Given { at: At; values: Readonly<Record<string, Value>>; to: ((field: string) => Field) | string }

/** What a manifest gives away without saying so, and what it says without doing it. */
export function checkDisclosures(
  schema: ParsedSchema, manifest: ActionManifest, permissions: readonly FieldPermissions[], names: readonly Names[],
): ManifestProblem[] {
  const problems: ManifestProblem[] = [];
  const check = ({ at, values, to }: Given, discloses: readonly string[], place: At, here: Names): void => {
    for (const [key, value] of Object.entries(values)) {
      const from = typeof value === 'string' ? storedFieldOf(schema, here, value) : undefined;
      const readers = from && audienceOf(permissions, from);
      if (!from || !readers || discloses.includes(String(value))) continue;
      const target = typeof to === 'string' ? undefined : to(key);
      if (target && staysWithin(from, readers, target, audienceOf(permissions, target))) continue;
      const whom = target ? `those who may see "${target.name}" of ${a(target.type)}` : String(to);
      problems.push({
        at: [...at, key],
        message: `${value} gives away ${from.name} of ${a(from.type)}, which not everybody may see, to ${whom}. If that is meant, add "${value}" to "discloses".`,
      });
    }
    const paths = pathsAmong(values);
    // A field that everybody may see by now can stay there: its own pack may have allowed that.
    discloses.forEach((path, i) => {
      if (!paths.includes(path)) problems.push({ at: [...place, 'discloses', i], message: `"${path}" is not among the values here.` });
    });
  };

  manifest.effects.forEach((effect, i) => {
    const given = givenBy(schema, effect, ['effects', i], names[i]!);
    if (given) check(given, ('discloses' in effect ? effect.discloses : undefined) ?? [], ['effects', i], names[i]!);
  });
  manifest.sideEffects.forEach((effect, i) => {
    const [key, values] = saidBy(effect);
    check({ at: ['sideEffects', i, 'config', key], values, to: 'whoever gets this' }, effect.discloses ?? [], ['sideEffects', i], names.at(-1)!);
  });
  return problems;
}

/** What an action sends, and which restricted fields it says that it copies, for whoever installs the pack. */
export function sentBy(schema: ParsedSchema, manifest: ActionManifest, permissions: readonly FieldPermissions[]): Sent[] {
  const { action, effects, sideEffects } = manifest;
  const names = namesOfAction(manifest, schema);
  const sent = (by: string, paths: readonly string[], here: Names): Sent => ({
    action, by, paths: [...paths], restricted: paths.filter((path) => {
      const field = storedFieldOf(schema, here, path);
      return field !== undefined && audienceOf(permissions, field) !== undefined;
    }),
  });
  return [
    ...effects.flatMap((effect, i) => (
      'discloses' in effect && effect.discloses ? [sent(`effect ${i + 1} (${effect.type})`, effect.discloses, names[i]!)] : []
    )),
    ...sideEffects.map((effect) => {
      const paths = pathsAmong(saidBy(effect)[1]);
      const here = names.at(-1)!;
      // The envelope of an event has the ID of its object.
      if (effect.type === 'event') return sent(`event ${effect.config.type} about ${effect.object}`, [...new Set([`${effect.object}.id`, ...paths])], here);
      const settings = [...new Set(Object.values(effect.config.headers ?? {}).flatMap((text) => text.match(/\$\{[^}]*\}/g) ?? []))];
      return sent(`webhook ${effect.config.url}${settings.length > 0 ? ` with ${settings.join(', ')}` : ''}`, paths, here);
    }),
  ];
}

const saidBy = (effect: SideEffect): readonly ['data' | 'body', Readonly<Record<string, Value>>] => (
  effect.type === 'event' ? ['data', effect.config.data ?? {}] : ['body', effect.config.body]
);

const pathsAmong = (values: Readonly<Record<string, Value>>): string[] => (
  [...new Set(Object.values(values).filter((value): value is string => typeof value === 'string' && !value.startsWith("'")))]
);

function audienceOf(permissions: readonly FieldPermissions[], { type, name }: Field): Audience {
  const known = permissions.find((p) => p.objectType === type);
  if (!known || known.alwaysVisible.includes(name)) return undefined;
  return new Set(Object.keys(known.fieldsByRole).filter((role) => known.fieldsByRole[role]!.includes(name)));
}

/** The first stored field on a path, which is what it gives away: of `record.patient.id`, the patient of the record. */
function storedFieldOf(schema: ParsedSchema, names: Names, path: string): Field | undefined {
  const parts = path.split('.');
  for (let i = 1; i < parts.length; i += 1) {
    const object = parts.slice(0, i).join('.');
    const known = lookAtPath(schema, names, object, () => {});
    if (known.is !== 'object') return undefined;
    const field = schema.objectTypes.find((t) => t.name === known.name)?.fields.find((f) => f.name === parts[i]);
    if (!field || field.directives.some((d) => d.kind === 'primary')) return undefined;
    if (!field.directives.some((d) => d.kind === 'link')) return { object, type: known.name, name: field.name };
  }
  return undefined;
}

function givenBy(schema: ParsedSchema, effect: ActionEffect, at: At, names: Names): Given | undefined {
  switch (effect.type) {
    case 'updateObject': {
      const target = lookAtPath(schema, names, effect.target, () => {});
      return target.is === 'object' ? { at: [...at, 'set'], values: effect.set, to: (name) => ({ object: effect.target, type: target.name, name }) } : undefined;
    }
    case 'createObject': return { at: [...at, 'properties'], values: effect.properties, to: (name) => ({ type: effect.objectType, name }) };
    case 'createLink': return { at: [...at, 'properties'], values: effect.properties ?? {}, to: (name) => ({ type: effect.linkType, name }) };
    case 'recordConsent': return { at, values: { evidence: effect.evidence ?? null }, to: 'whoever may read consent records' };
    default: return undefined;
  }
}

/** Whether nobody can see a copy who cannot see the original. The same roles on another object are other people. */
function staysWithin(from: Field, readers: ReadonlySet<string>, to: Field, audience: Audience): boolean {
  if (audience?.size === 0) return true;
  return audience !== undefined && from.object === to.object && [...audience].every((role) => readers.has(role));
}

const a = (type: string): string => `${/^[AEIO]/.test(type) ? 'an' : 'a'} ${type}`;
