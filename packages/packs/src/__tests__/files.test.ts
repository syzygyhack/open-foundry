import { describe, it, expect } from 'vitest';
import { globSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isMap, isScalar, parseDocument, visit } from 'yaml';
import { readYaml } from '../read.js';
import type { Kind } from '../read.js';
import type { Problem } from '../problems.js';

const root = resolve(import.meta.dirname, '../../../..');
const SHIPPED: Record<Exclude<Kind, 'pack'>, string> = {
  action: '{domain-packs,examples}/*/actions/*.yaml',
  'field-permissions': '{domain-packs,examples}/*/permissions/*.yaml',
  seeds: '{examples,tests/*,tests/*/fixtures}/*/seeds/*.yaml',
  connector: 'domain-packs/*/connectors/*.yaml',
};
/** Groups whose keys are the author's own names; they are checked against the schema of the pack. */
const NAMES = new Set(['set', 'properties', 'data', 'body', 'headers', 'fields', 'fieldsByRelation']);

function read(kind: Kind, text: string): Problem[] {
  const problems: Problem[] = [];
  readYaml(kind, 'file.yaml', text, problems);
  return problems;
}

/** The text with one key misspelt, for every key that the platform gives a meaning. */
function misspelt(text: string): { key: string; line: number; text: string }[] {
  const result: { key: string; line: number; text: string }[] = [];
  visit(parseDocument(text), {
    Pair(_index, pair, ancestors) {
      const owner = ancestors.at(-2);
      if (owner && 'key' in owner && isScalar(owner.key) && NAMES.has(String(owner.key.value)) && isMap(ancestors.at(-1))) return visit.SKIP;
      if (!isScalar(pair.key)) return undefined;
      const [start, end] = pair.key.range!;
      result.push({
        key: String(pair.key.value),
        line: text.slice(0, start).split('\n').length,
        text: `${text.slice(0, start)}${String(pair.key.value)}x${text.slice(end)}`,
      });
      return undefined;
    },
  });
  return result;
}

describe.each(Object.entries(SHIPPED) as [Exclude<Kind, 'pack'>, string][])('the shipped files of the kind "%s"', (kind, pattern) => {
  const files = globSync(pattern, { cwd: root }).map((file) => ({ file, text: readFileSync(resolve(root, file), 'utf-8') }));

  it('are there, and are read', () => {
    expect(files.length).toBeGreaterThan(1);
    for (const { file, text } of files) expect(read(kind, text), file).toEqual([]);
  });

  it.skipIf(kind === 'connector')('are refused with any one key misspelt, at its line', () => {
    let tried = 0;
    for (const { file, text } of files) {
      for (const mutant of misspelt(text)) {
        const problems = read(kind, mutant.text);
        // An effect without a type is reported where it starts; nothing can be said about its keys.
        const said = problems.some((p) => (p.line === mutant.line && p.message.includes(`${mutant.key}x" is not known here`))
          || (mutant.key === 'type' && p.line! <= mutant.line && p.message.includes('needs "type"')));
        expect(said, `${file}:${mutant.line} ${mutant.key}: ${JSON.stringify(problems)}`).toBe(true);
        tried += 1;
      }
    }
    expect(tried).toBeGreaterThan(8);
  });
});

describe('an action manifest', () => {
  const of = (effect: string): string => `action: Lend\nversion: 1\nreversible: false\neffects:\n  - ${effect}\n`;

  it.each([
    ['an effect that does not exist', of('{ type: updateObjekt, target: book, set: {} }'), 5, /"effects\[0\]\.type" must be one of: updateObject, createLink, deleteLink, createObject, recordConsent/],
    ['an effect without a type', of('{ target: book, set: {} }'), 5, /"effects\[0\]" needs "type"/],
    ['an effect without what it needs', of('{ type: updateObject, target: book }'), 5, /"effects\[0\]" needs "set"/],
    ['a condition that is no text', of('{ type: updateObject, target: book, set: {}, condition: false }'), 5, /"effects\[0\]\.condition" must be text/],
    ['a condition with nothing in it', of('{ type: updateObject, target: book, set: {}, condition: "" }'), 5, /must not be empty/],
    ['a condition where none is looked at', of('{ type: createObject, objectType: Book, properties: {}, condition: "true" }'), 5, /"effects\[0\]\.condition" is not known here/],
    ['a value that is a group', of('{ type: updateObject, target: book, set: { a: { b: 1 } } }'), 5, /"effects\[0\]\.set\.a" must be text, a number, true or false or nothing/],
    ['a side effect that does not exist', of('{ type: createObject, objectType: Book, properties: {} }') + 'sideEffects:\n  - { name: x, type: mail, config: {} }\n', 7, /must be one of: event, webhook/],
    ['a side effect with a key of the other kind', of('{ type: createObject, objectType: Book, properties: {} }') + 'sideEffects:\n  - { name: x, type: event, config: { type: a, url: b } }\n', 7, /"sideEffects\[0\]\.config\.url" is not known here/],
    ['an undo, which nothing carries out', of('{ type: createObject, objectType: Book, properties: {} }') + 'undo: { window: 24h }\n', 6, /"undo" is not known here/],
    ['reversible as text', of('{ type: createObject, objectType: Book, properties: {} }').replace('false', '"no"'), 3, /"reversible" must be true or false/],
  ])('is refused for %s', (_name, text, line, message) => {
    const problems = read('action', text);
    expect(problems.map((p) => p.message).join('\n')).toMatch(message);
    expect(problems.map((p) => p.line)).toEqual([line]);
  });
});

it('refuses a file with nothing in it', () => {
  for (const kind of ['pack', 'action', 'field-permissions', 'seeds', 'connector'] as const) {
    expect(read(kind, ''), kind).toHaveLength(1);
    expect(read(kind, '# a note\n'), kind).toHaveLength(1);
  }
});
