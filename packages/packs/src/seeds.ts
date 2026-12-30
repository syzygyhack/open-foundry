/**
 * What the seeds of packs refer to. Each object has a `ref`, by which links, and fields
 * that refer to an object, name it; `library:dune` is one of the pack "library". They come
 * out with the pack in front, and in an order in which everything is there when it is needed.
 */
import { validateParameterValues } from '@openfoundry/engine';
import type { FieldDefinition, ParsedSchema } from '@openfoundry/odl';
import { wrongConstant } from './fields.js';
import { SCALARS } from './names.js';
import type { SeedLink, SeedManifest, SeedObject } from './types.js';

/** A pack, as far as its seeds are concerned. */
export interface SeedPack {
  name: string;
  /** The names of the packs that it depends on. */
  needs: readonly string[];
  files: {
    objects: readonly SeedObject[];
    links: readonly SeedLink[];
    report(path: (string | number)[], message: string): void;
  }[];
}

interface Seeded {
  type: string;
  /** Two objects have this ref, which has been reported. */
  twice?: true;
  /** Its place among all files, and among all objects. */
  file: number;
  at: number;
}

/** The seeds of the packs; whatever is wrong is reported to their files. */
export function resolveSeeds(schema: ParsedSchema, packs: readonly SeedPack[]): SeedManifest[] {
  const inOrder = neededFirst(packs);
  const all = new Map<string, Seeded>();
  let count = 0;
  inOrder.flatMap((pack) => pack.files.map((file) => ({ pack, file }))).forEach(({ pack, file }, i) => file.objects.forEach(({ type, ref }, k) => {
    const key = `${pack.name}:${ref}`;
    const other = all.get(key);
    if (other) {
      other.twice = true;
      file.report(['objects', k, 'ref'], `The seeds of this pack have the ref "${ref}" twice.`);
    } else all.set(key, { type, file: i, at: count });
    count += 1;
  }));

  // A type that does not exist, or that belongs to two packs, has been reported.
  const isKnown = (type: string): boolean => schema.objectTypes.some((t) => t.name === type);
  let [fileNo, objectNo] = [-1, -1];
  return inOrder.flatMap((pack) => pack.files.map(({ objects, links, report }): SeedManifest => {
    fileNo += 1;
    /** The key of the object that is meant, if it can be one of this type and is there by then. */
    const find = (given: string, what: string, type: string, path: (string | number)[], isThere: (seeded: Seeded) => boolean): string => {
      const { key, wrong } = keyOf(given, pack, packs, all);
      const seeded = all.get(key);
      if (wrong !== undefined || !seeded) report(path, wrong!);
      else if (seeded.twice || !isKnown(type) || !isKnown(seeded.type)) return key;
      else if (seeded.type !== type) report(path, `${what} is a ${type}, and "${given}" a ${seeded.type}.`);
      else if (!isThere(seeded)) report(path, `"${given}" is made later. Move it up.`);
      return key;
    };
    return {
      packName: pack.name,
      objects: objects.map(({ type, ref, fields }, i) => {
        objectNo += 1;
        const now = objectNo;
        const resolved = checkFields(schema, 'objects', type, fields, (field, message) => report(['objects', i, ...field], message), (value, field) => (
          find(value, `"${field.name}"`, field.type.name, ['objects', i, 'fields', field.name], (seeded) => seeded.at < now)
        ));
        return { type, ref: `${pack.name}:${ref}`, fields: resolved };
      }),
      links: links.map(({ type, from, to, fields }, i) => {
        const ends = schema.linkTypes.find((t) => t.name === type);
        const end = (key: 'from' | 'to', given: string): string => (
          ends ? find(given, `"${key}" of ${type}`, ends[key], ['links', i, key], (seeded) => seeded.file <= fileNo) : given
        );
        const resolved = checkFields(schema, 'links', type, fields ?? {}, (field, message) => report(['links', i, ...field], message), (value) => value);
        return { type, from: end('from', from), to: end('to', to), ...(fields ? { fields: resolved } : {}) };
      }),
    };
  }));
}

/** Packs after those that they need. In a circle, whatever is needed too early is reported where it is used. */
function neededFirst(packs: readonly SeedPack[]): SeedPack[] {
  const result = new Set<SeedPack>();
  const visiting = new Set<SeedPack>();
  const visit = (pack: SeedPack): void => {
    if (visiting.has(pack)) return;
    visiting.add(pack);
    for (const other of packs) if (pack.needs.includes(other.name)) visit(other);
    result.add(pack);
  };
  packs.forEach(visit);
  return [...result];
}

function keyOf(given: string, pack: SeedPack, packs: readonly SeedPack[], all: ReadonlyMap<string, unknown>): { key: string; wrong?: string } {
  const colon = given.indexOf(':');
  if (colon < 0) {
    const key = `${pack.name}:${given}`;
    if (all.has(key)) return { key };
    const other = pack.needs.find((name) => all.has(`${name}:${given}`));
    const hint = other === undefined ? 'Name the "ref" of a seeded object; an ID cannot stand here.' : `The pack "${other}" has one: write "${other}:${given}".`;
    return { key, wrong: `There is no seed "${given}" in this pack. ${hint}` };
  }
  const [name, ref] = [given.slice(0, colon), given.slice(colon + 1)];
  const wrong = (): string | undefined => {
    if (name === pack.name) return `"${name}" is this pack. Write "${ref}".`;
    if (!packs.some((p) => p.name === name)) return `There is no pack "${name}".`;
    if (!pack.needs.includes(name)) return `"${name}" is not among the dependencies of this pack.`;
    if (!all.has(given)) return `The pack "${name}" has no seed "${ref}".`;
    // Neither can be applied first, and the order in which they were found must not decide.
    if (reaches(name, pack.name, packs)) return `The packs "${pack.name}" and "${name}" depend on each other, so the seeds of one cannot refer to those of the other.`;
    return undefined;
  };
  return { key: given, wrong: wrong() };
}

/** Whether a pack depends on another, directly or by way of others. */
function reaches(from: string, to: string, packs: readonly SeedPack[]): boolean {
  const seen = new Set([from]);
  for (const name of seen) for (const next of packs.find((p) => p.name === name)?.needs ?? []) seen.add(next);
  return from !== to && seen.has(to);
}

/** Checks the values, and gives them with every reference as `refer` has it. A name that is not known has been reported. */
function checkFields(
  schema: ParsedSchema, kind: 'objects' | 'links', typeName: string, values: Record<string, unknown>,
  report: (path: string[], message: string) => void, refer: (value: string, field: FieldDefinition) => string,
): Record<string, unknown> {
  const type = (kind === 'objects' ? schema.objectTypes : schema.linkTypes).find((t) => t.name === typeName);
  if (!type) return values;
  const has = (field: FieldDefinition, ...kinds: string[]): boolean => field.directives.some((d) => kinds.includes(d.kind));
  const stored = type.fields.filter((f) => !has(f, 'primary', 'link', 'computed'));
  const missing = stored.filter((f) => f.type.nonNull && !Object.hasOwn(values, f.name) && !has(f, 'default'));
  // It may be there under a wrong name, which has been reported.
  const unknown = Object.keys(values).some((name) => !stored.some((f) => f.name === name));
  if (missing.length > 0 && !unknown) report([], `A new ${typeName} needs ${missing.map((f) => `"${f.name}"`).join(', ')}.`);

  const result = { ...values };
  for (const field of stored) {
    if (!Object.hasOwn(values, field.name)) continue;
    const value = values[field.name];
    const say = (message: string): void => report(['fields', field.name], `"${field.name}" ${message}.`);
    const { name } = field.type;
    if (value === null) {
      if (field.type.nonNull) say('must have a value');
    } else if (schema.objectTypes.some((t) => t.name === name)) {
      if (typeof value === 'string') result[field.name] = refer(value, field);
      else say(`must be the "ref" of a ${name}`);
    } else if (name === 'JSON' && typeof value === 'object') {
      if (!isJson(value)) say('has a text with the character 0, which PostgreSQL cannot hold');
    } else if (SCALARS.has(name) && typeof value !== 'object') {
      const wrong = wrongConstant(value as string | number | boolean, name);
      if (wrong !== undefined) say(wrong);
    } else if (SCALARS.has(name) || schema.enums.some((e) => e.name === name)) {
      for (const { message } of validateParameterValues(schema, [field], values)) report(['fields', field.name], `${message.replace(/^Parameter /, '')}.`);
    }
    // That there is no such type has been reported.
  }
  return result;
}

/** The reader of YAML has refused numbers that JSON does not have. */
function isJson(value: unknown): boolean {
  if (typeof value === 'string') return !value.includes('\0');
  if (typeof value !== 'object' || value === null) return true;
  return Object.entries(value).every(([key, part]) => isJson(key) && isJson(part));
}
