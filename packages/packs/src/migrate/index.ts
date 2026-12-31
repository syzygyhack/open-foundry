/**
 * Moves a pack for v0.4 over to the format of this version.
 *
 * It writes what is the same as before. What only the author can decide, and what means
 * something else now, goes on the list `unsettled` in pack.yaml, and the gateway refuses a
 * pack that has one: so nothing can be overlooked, and nothing is decided in silence.
 * Whatever v0.4 passed over and this version would act on is taken out.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseOdl } from '@openfoundry/odl';
import type { ParsedSchema } from '@openfoundry/odl';
import { LineCounter, isMap, parseDocument } from 'yaml';
import type { Document, YAMLMap } from 'yaml';
import { findPacks } from '../find.js';
import { readPermissionRules } from '../permissions.js';
import type { RuleType } from '../permissions.js';
import { PackError } from '../problems.js';
import type { Problem } from '../problems.js';
import { convertManifest, takeRoles } from './manifest.js';
import { convertOdl, readTypes } from './odl.js';
import type { OldTypes } from './odl.js';
import { convertFieldPermissions, convertSeeds, readRefs } from './permissions-and-seeds.js';
import { insertAfter, strings, takeOut, write, writeOut } from './yaml.js';

export interface Migration {
  /** The new text of every file that changes, by its path in the pack. */
  files: ReadonlyMap<string, string>;
  unsettled: readonly string[];
}

/** Notes something for the author to settle, about a file of the pack. */
export type Say = (message: string) => void;

const FIELD_PERMISSIONS = 'permissions/field-permissions.yaml';

const LIST = ' Written by "odl migrate": what only you can settle. Go through it, then delete it. docs/migrating-packs.md says more.';

interface OldPack {
  name: string;
  file(path: string): string;
  yaml: Document;
  schema: { path: string; text: string }[];
  actions: { path: string; doc: Document }[];
  rules: RuleType[];
  fieldPermissions?: Document;
  seeds: { path: string; doc: Document }[];
}

/**
 * What the files of a pack become; nothing is written. `others` are the packs that are
 * loaded with it, of either format: what v0.4 did depended on their types and seeds.
 */
export function migratePack(dir: string, others: readonly string[] = []): Migration {
  const problems: Problem[] = [];
  if (!existsSync(join(dir, 'pack.yaml'))) throw new PackError([{ file: dir, message: 'There is no pack.yaml in this folder. Name one pack.' }]);
  const pack = readPack(dir, problems, true);
  if (pack.yaml.has('format')) problems.push({ file: pack.file('pack.yaml'), message: 'This pack has "format" already, so it is not one for v0.4.' });
  const itself = realpathSync(dir);
  const loaded = others.length === 0 ? [] : findPacks({ dirs: others }).filter((other) => realpathSync(other.dir) !== itself).map((other) => readPack(other.dir, problems, false));
  const types = readTypes(pack.schema.map(({ path, text }) => ({ file: pack.file(path), text })), problems);
  const otherTypes = readTypes(loaded.flatMap((other) => other.schema.map(({ path, text }) => ({ file: other.file(path), text }))), problems);
  if (problems.length > 0) throw new PackError(problems);

  const unsettled: string[] = [];
  const sayOf = (path: string): Say => (message) => { unsettled.push(`${path}: ${message}`); };
  const files = new Map<string, string>();
  const rules = [pack, ...loaded].flatMap((p) => p.rules);

  const roles = new Map(pack.actions.flatMap(({ doc }) => takeRoles(doc)));
  const converted = pack.schema.map(({ path, text }) => ({ path, text: convertOdl(text, { types, otherTypes, rules, roles }, sayOf(path)) }));
  for (const { path, text } of converted) files.set(path, text);
  const schema = schemaOf([...converted, ...loaded.flatMap((other) => other.schema)].map(({ text }) => text));

  for (const { path, doc } of pack.actions) {
    convertManifest(doc, schema, sayOf(path));
    files.set(path, write(doc));
  }
  if (pack.fieldPermissions) {
    convertFieldPermissions(pack.fieldPermissions, schema, sayOf(FIELD_PERMISSIONS));
    files.set(FIELD_PERMISSIONS, write(pack.fieldPermissions));
  }
  const refs = new Map(loaded.map((other) => [other.name, readRefs(other.seeds.map(({ doc }) => doc))]));
  convertSeeds(pack.seeds.map(({ path, doc }) => ({ doc, say: sayOf(path) })), refs, schema);
  for (const { path, doc } of pack.seeds) files.set(path, write(doc));

  const own: string[] = [];
  convertPackYaml(pack, types, (message) => { own.push(`pack.yaml: ${message}`); });
  const list = [...own, ...unsettled];
  if (list.length > 0) {
    const pair = pack.yaml.createPair('unsettled', list);
    (pair.key as { commentBefore?: string }).commentBefore = LIST;
    (pack.yaml.contents as YAMLMap).items.push(pair as never);
  }
  files.set('pack.yaml', write(pack.yaml));

  const changed = [...files].flatMap(([path, now]): [string, string][] => {
    const before = readFileSync(join(dir, path), 'utf-8');
    // A file that only looks different because it was written again stays as it is.
    if (now === before || (path.endsWith('.yaml') && now === write(parseDocument(before)))) return [];
    return [[path, before.includes('\r\n') ? now.replace(/\r?\n/g, '\r\n') : now]];
  });
  return { files: new Map(changed), unsettled: list };
}

function readPack(dir: string, problems: Problem[], isOwn: boolean): OldPack {
  const manifest = readFileSync(join(dir, 'pack.yaml'), 'utf-8');
  const root = parseDocument(manifest);
  const name = String((isMap(root.contents) && root.contents.get('name')) || 'pack');
  const file = (path: string): string => `${name}/${path}`;
  const parse = (path: string, text: string): Document => {
    const lines = new LineCounter();
    const doc = parseDocument(text, { lineCounter: lines, prettyErrors: false });
    for (const { pos: [offset], message } of doc.errors) problems.push({ file: file(path), line: lines.linePos(offset).line, message });
    if (doc.errors.length === 0) writeOut(doc);
    return doc;
  };
  /** Whether it is there. Only what is really in this pack can be written to; the others are read. */
  const isThere = (path: string): boolean => {
    if (!existsSync(join(dir, path))) return false;
    const outside = isOwn && relative(realpathSync(dir), realpathSync(join(dir, path))).split(/[\\/]/)[0] === '..';
    if (outside) problems.push({ file: file('pack.yaml'), message: `"${path}" is outside of the pack.` });
    return !outside;
  };
  isThere('pack.yaml');
  const yaml = parse('pack.yaml', manifest);
  if (!isMap(yaml.contents)) problems.push({ file: file('pack.yaml'), message: 'This is no pack.yaml: it has no keys.' });
  const texts = (...keys: string[]): { path: string; text: string }[] => {
    // A list under the new name was passed over.
    const key = keys.find((k) => yaml.has(k));
    return (key === undefined ? [] : strings(yaml.get(key))).flatMap((path) => {
      // What is not there is reported when the pack is loaded.
      return isThere(path) ? [{ path, text: readFileSync(join(dir, path), 'utf-8') }] : [];
    });
  };
  if (problems.length > 0) return { name, file, yaml, schema: [], actions: [], rules: [], seeds: [] };
  const docs = (...keys: string[]) => texts(...keys).map(({ path, text }) => ({ path, doc: parse(path, text) }));
  const old = !yaml.has('format');
  return {
    name, file, yaml,
    schema: texts('schema'),
    actions: docs('actions'),
    rules: texts('permissions').flatMap(({ path, text }) => readPermissionRules(file(path), text, problems)),
    ...(old && isThere(FIELD_PERMISSIONS) ? { fieldPermissions: parse(FIELD_PERMISSIONS, readFileSync(join(dir, FIELD_PERMISSIONS), 'utf-8')) } : {}),
    seeds: old ? docs('seed') : docs('seeds'),
  };
}

/** What the packs define together, as far as it can be read. What is wrong is for the loader to say. */
function schemaOf(texts: readonly string[]): ParsedSchema {
  return parseOdl(texts.filter((text) => text.replace(/#.*/g, '').trim() !== '').join('\n\n') || 'type Nothing @objectType { id: ID! @primary }');
}

/** The keys of pack.yaml that v0.4 did not know. */
const NEW_KEYS = ['seeds', 'fieldPermissions', 'dataSubjects', 'consentPurposes', 'unsettled'];

function convertPackYaml(pack: OldPack, types: OldTypes, say: Say): void {
  const { yaml } = pack;
  const map = yaml.contents as YAMLMap;
  takeOut(map, NEW_KEYS, say);
  for (const key of ['provides', 'connectors']) map.delete(key);
  const seed = map.items.find((pair) => String(pair.key) === 'seed');
  if (seed) seed.key = yaml.createNode('seeds');

  // They were said twice, and only pack.yaml counts now.
  for (const key of ['version', 'namespace'] as const) {
    const said = types.namespace?.[key === 'namespace' ? 'name' : key];
    if (!map.has(key) && said !== undefined) insertAfter(yaml, map, key === 'version' ? 'name' : 'version', key, said);
  }
  const first = map.items[0];
  const format = yaml.createPair('format', 1);
  // The comment above the first key is about the file.
  if (first && !yaml.commentBefore) {
    const key = first.key as { commentBefore?: string | null; spaceBefore?: boolean };
    (format.key as { commentBefore?: string }).commentBefore = key.commentBefore ?? undefined;
    key.commentBefore = undefined;
  }
  map.items.unshift(format as never);
  if (pack.fieldPermissions) map.set('fieldPermissions', yaml.createNode([FIELD_PERMISSIONS]));

  if (!map.has('schema')) return;
  if (types.objects.size === 0) map.set('dataSubjects', yaml.createNode({}, { flow: true }));
  else {
    say('Say under "dataSubjects" which types are people whose consent counts, or {} for nobody. Until now it was the types in the setting CONSENT_SUBJECT_TYPES, by default Patient, '
      + `each for the purpose in DEFAULT_CONSENT_PURPOSE, by default DIRECT_CARE.${types.objects.has('Patient') ? ' This pack has a type Patient.' : ''} A link type with such a person at one end then needs "aboutSubject". If CONSENT_DIRECT_CARE_EXEMPTION is on, write "exemption: viewer" too, or it stops working. List under "consentPurposes" what else consent can be recorded for: until now the setting CONSENT_PURPOSES, by default also CARE_PLANNING, SERVICE_MANAGEMENT, RESEARCH and NATIONAL_REPORTING.`);
  }
}
