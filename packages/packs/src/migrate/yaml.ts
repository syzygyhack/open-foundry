/** Small things for changing YAML in place, with its comments and its order. */
import { isMap, isScalar, isSeq, visit } from 'yaml';
import type { Document, Pair, Scalar, YAMLMap } from 'yaml';

/** The document as text, without breaking long lines. */
export const write = (doc: Document): string => (doc.contents === null ? '' : doc.toString({ lineWidth: 0 }));

/** Writes out what aliases stand for, as a pack cannot have any now. */
export function writeOut(doc: Document): void {
  visit(doc, { Alias: (_key, node) => node.resolve(doc)?.clone() as Scalar | undefined });
  visit(doc, { Node: (_key, node) => { if ('anchor' in node) delete node.anchor; } });
}

export const itemsOf = (node: unknown): unknown[] => (isSeq(node) ? node.items : []);

export const mapsIn = (node: unknown): { map: YAMLMap; at: number }[] => (
  itemsOf(node).flatMap((item, at) => (isMap(item) ? [{ map: item as YAMLMap, at }] : []))
);

/** The values of a list that are texts. */
export const strings = (node: unknown): string[] => itemsOf(node).flatMap((item) => (isScalar(item) && typeof item.value === 'string' ? [item.value] : []));

/** A text under a key. */
export function textAt(map: YAMLMap, key: string): string | undefined {
  const value: unknown = map.get(key);
  return typeof value === 'string' ? value : undefined;
}

export const mapAt = (map: YAMLMap, key: string): YAMLMap | undefined => {
  const value: unknown = map.get(key, true);
  return isMap(value) ? value as YAMLMap : undefined;
};

/** The keys of a map with their values, where those are no lists or maps. */
export const scalarsOf = (map: YAMLMap | undefined): { key: string; node: Scalar }[] => (
  (map?.items as Pair[] | undefined ?? []).flatMap(({ key, value }) => (isScalar(value) ? [{ key: isScalar(key) ? String(key.value) : String(key), node: value }] : []))
);

/** Gives a scalar another text, in quotes. */
export function setText(node: Scalar, text: string): void {
  node.value = text;
  node.type = 'QUOTE_DOUBLE';
}

/** Puts a key behind another, or last if that is not there. */
export function insertAfter(doc: Document, map: YAMLMap, after: string, key: string, value: unknown): void {
  const at = map.items.findIndex((pair) => String(pair.key) === after);
  map.items.splice(at < 0 ? map.items.length : at + 1, 0, doc.createPair(key, value) as never);
}

/** Takes out keys that v0.4 did not know, so that they do not begin to count by themselves. */
export function takeOut(map: YAMLMap, keys: readonly string[], say: (message: string) => void): void {
  for (const key of keys) if (map.delete(key)) say(`v0.4 passed over "${key}", so it is taken out. Write it again if it is meant.`);
}
