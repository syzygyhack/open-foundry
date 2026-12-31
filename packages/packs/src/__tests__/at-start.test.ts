import { diff, parseOdl } from '@openfoundry/odl';
import { describe, expect, it } from 'vitest';
import { atStart } from '../at-start.js';

const base = {
  fields: ['a: String', 'n: Int', 'f: Float', 'k: Kind', 'r: String!'], kinds: 'A B', link: 'from: "Item", to: "Box", cardinality: MANY_TO_MANY',
};
const pack = ({ fields, kinds, link }: typeof base): string => `
type Item @objectType { id: ID! @primary ${fields.map((f) => `\n  ${f}`).join('')}
}
type Box @objectType { id: ID! @primary }
enum Kind { ${kinds} }
type ItemInBox @linkType(${link}) { id: ID! @primary }
type Move @actionType { item: Item! @param }
`;
const said = (change: Partial<typeof base>): Array<string | undefined> => {
  const [old, now] = [parseOdl(pack(base)), parseOdl(pack({ ...base, ...change }))];
  const { additions, modifications, removals } = diff(old, now);
  return [...additions, ...modifications, ...removals].map((c) => atStart(c, now));
};
const fields = (...changed: string[]): { fields: string[] } => {
  const named = new Map([...base.fields, ...changed].map((f) => [f.split(':')[0], f]));
  return { fields: [...named.values()] };
};

describe('what odl diff says of a start', () => {
  it.each<[string, Partial<typeof base>, RegExp]>([
    ['a new field', fields('x: String'), /^made$/],
    ['a new required field', fields('x: String!'), /^refused if there are any objects/],
    ['a new required field with a default', fields('x: String! @default(value: "y")'), /^made; .*@default/],
    ['a removed field', { fields: base.fields.slice(1) }, /the data stays/],
    ['a field made required', fields('a: String!'), /^refused if an object has no value$/],
    ['a field made optional', fields('r: String'), /^made$/],
    ['a unique field', fields('a: String @unique'), /^refused if two objects have the same value$/],
    ['a whole number made a fraction', fields('n: Float'), /^made$/],
    ['a whole number made a Decimal', fields('n: Decimal'), /^made$/],
    ['a fraction made a Decimal', fields('f: Decimal'), /^refused if an object has a number with more than 9 digits after the point, or one from 2\^53 on$/],
    ['a number made a text', fields('n: String'), /^refused if any object has a value$/],
    ['a text made an enum', fields('a: Kind'), /^refused if an object has a value that Kind does not have$/],
    ['a text made a reference', fields('a: Box'), /^refused if any object has a value$/],
    ['an enum made a text', fields('k: String'), /^made$/],
    ['a new value', { kinds: 'A B C' }, /^made$/],
    ['a removed value', { kinds: 'A' }, /^refused if an object has the value$/],
    ['fewer links', { link: base.link.replace('MANY_TO_MANY', 'MANY_TO_ONE') }, /^refused if an object has more links than that$/],
    ['another end', { link: base.link.replace('"Box"', '"Item"') }, /^refused if there are any links$/],
  ])('%s', (_what, change, expected) => {
    expect(said(change)).toEqual([expect.stringMatching(expected)]);
  });
});
