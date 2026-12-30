/** Moves over who sees which fields, and the seeds. */
import { accessTypeName } from '@openfoundry/odl';
import type { ParsedSchema } from '@openfoundry/odl';
import { isMap, isScalar, isSeq, visit } from 'yaml';
import type { Document, YAMLMap } from 'yaml';
import type { Say } from './index.js';
import { insertAfter, mapAt, mapsIn, setText, strings, takeOut, textAt } from './yaml.js';

export function convertFieldPermissions(doc: Document, schema: ParsedSchema, sayOfFile: Say): void {
  for (const { map } of mapsIn(doc.contents)) {
    const typeName = textAt(map, 'objectType');
    const say: Say = (message) => sayOfFile(`${typeName}: ${message}`);
    takeOut(map, ['fieldsByRole', 'hidden'], say);
    const roles = map.items.find((pair) => String(pair.key) === 'fieldsByRelation');
    if (roles) roles.key = doc.createNode('fieldsByRole');

    const everybody = new Set(strings(map.get('alwaysVisible')));
    if (!everybody.has('id')) say('"id" was not visible to everybody, who could not filter by it. Now it always is.');
    const named = new Set<string>();
    /** Takes out what is said elsewhere, or twice, and the list itself if nothing remains. */
    const tidy = (of: YAMLMap, key: string, elsewhere: ReadonlySet<string>): void => {
      const list: unknown = of.get(key, true);
      if (!isSeq(list)) return;
      const seen = new Set<string>(['id', ...elsewhere]);
      list.items = list.items.filter((item) => {
        const field = isScalar(item) ? String(item.value) : '';
        const isNew = !seen.has(field);
        seen.add(field);
        named.add(field);
        return isNew;
      });
      if (list.items.length === 0) of.delete(key);
    };
    tidy(map, 'alwaysVisible', new Set());
    const byRole = mapAt(map, 'fieldsByRole');
    for (const pair of [...byRole?.items ?? []]) tidy(byRole!, String(pair.key), everybody);
    if (byRole?.items.length === 0) map.delete('fieldsByRole');

    // Whatever was not named was hidden from everybody, though nobody was told.
    const type = [...schema.objectTypes, ...schema.linkTypes].find((t) => t.name === typeName);
    const stored = type?.fields.filter((f) => !f.directives.some((d) => ['primary', 'link', 'computed'].includes(d.kind))) ?? [];
    const hidden = stored.map((f) => f.name).filter((field) => !named.has(field));
    if (hidden.length > 0) map.set('hidden', doc.createNode(hidden));
  }
}

/** The refs in seeds, and what each is called now. */
export function readRefs(docs: readonly Document[]): Map<string, string> {
  // An empty one was passed over.
  const given = docs.flatMap(objectsOf).flatMap(({ map }) => textAt(map, 'ref') || []);
  const refs = new Map(given.filter(isRef).map((ref) => [ref, ref]));
  const taken = textsIn(docs);
  for (const ref of given) if (!refs.has(ref)) refs.set(ref, free(ref.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 100) || 'seed', new Set([...taken, ...refs.values()])));
  return refs;
}

/** `others` are the refs in the seeds of the other packs, by the name of the pack. */
export function convertSeeds(files: readonly { doc: Document; say: Say }[], others: ReadonlyMap<string, ReadonlyMap<string, string>>, schema: ParsedSchema): void {
  const own = readRefs(files.map(({ doc }) => doc));
  const taken = new Set([...textsIn(files.map(({ doc }) => doc)), ...own.values()]);
  const counts = new Map<string, number>();
  /** Not made from a name or number of the object, which would get into logs. */
  const makeUp = (type: string): string => {
    let ref: string;
    do {
      counts.set(type, (counts.get(type) ?? 0) + 1);
      ref = `${type}-${counts.get(type)!}`;
    } while (taken.has(ref));
    taken.add(ref);
    return ref;
  };
  for (const { doc, say } of files) {
    for (const { map } of objectsOf(doc)) {
      const typeName = textAt(map, 'type') ?? 'object';
      const given: unknown = map.get('ref');
      if (typeof given === 'string' && given !== '') rename(map, 'ref', own.get(given)!);
      else {
        const ref = makeUp(accessTypeName(typeName));
        if (given !== undefined) say(`The ref ${given === '' ? '"" is empty' : `${String(given)} is no text`}, so nothing could refer to it. The object is called "${ref}" now.`);
        map.delete('ref');
        insertAfter(doc, map, 'type', 'ref', ref);
      }
      const fields = mapAt(map, 'fields');
      for (const { name, type } of schema.objectTypes.find((t) => t.name === typeName)?.fields ?? []) {
        const ref = fields && schema.objectTypes.some((t) => t.name === type.name) ? textAt(fields, name) : undefined;
        if (ref === undefined) continue;
        say(`"${name}" of "${String(map.get('ref'))}" is "${ref}", which was taken for an ID as it stands. Now it has to be the "ref" of an object, and gives its ID. Check which is meant.`);
        if (own.has(ref)) rename(fields!, name, own.get(ref)!);
      }
    }
    const links = mapsIn(isMap(doc.contents) ? doc.contents.get('links') : undefined);
    for (const { map, at } of [...links].reverse()) {
      if (['type', 'from', 'to'].every((key) => textAt(map, key) !== undefined)) continue;
      say(`A link ${['type', 'from', 'to'].map((key, i) => `${['', 'from ', 'to '][i]}${String(map.get(key))}`).join(' ')} was passed over, as not all of these are texts, and is taken out. Write it again if it is meant.`);
      (doc.contents as YAMLMap).deleteIn(['links', at]);
    }
    for (const { map } of mapsIn(isMap(doc.contents) ? doc.contents.get('links') : undefined)) {
      for (const end of ['from', 'to'] as const) {
        const ref = textAt(map, end)!;
        const other = [...others].find(([, theirs]) => theirs.has(ref));
        if (own.has(ref)) rename(map, end, own.get(ref)!);
        else if (other) {
          rename(map, end, `${other[0]}:${other[1].get(ref)!}`);
          say(`"${ref}" is in the seeds of the pack "${other[0]}", and the link ${textAt(map, 'type')} names it now. Before, it was made only if that pack was loaded first.`);
        } else say(`The link ${textAt(map, 'type')} goes ${end} "${ref}", which is no "ref" of these packs, so it was taken for an ID. Seed the object, or name the pack that does.`);
      }
    }
  }
}

const isRef = (ref: string): boolean => /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(ref);

const objectsOf = (doc: Document): { map: YAMLMap }[] => mapsIn(isMap(doc.contents) ? doc.contents.get('objects') : undefined);

function rename(map: YAMLMap, key: string, to: string): void {
  const node: unknown = map.get(key, true);
  if (!isScalar(node) || node.value === to) return;
  if (to.includes(':')) setText(node, to);
  else node.value = to;
}

function free(name: string, taken: ReadonlySet<string>): string {
  let result = name;
  for (let i = 2; taken.has(result); i++) result = `${name}-${i}`;
  return result;
}

/** All texts in the files. A new ref must be none of them, or something that led nowhere would lead to its object. */
function textsIn(docs: readonly Document[]): Set<string> {
  const texts = new Set<string>();
  for (const doc of docs) visit(doc, { Scalar: (_key, { value }) => { if (typeof value === 'string') texts.add(value); } });
  return texts;
}
