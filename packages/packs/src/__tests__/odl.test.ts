import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { readOdl } from '../odl.js';
import type { Problem } from '../problems.js';

const TYPES = `type Book @objectType {
  id: ID! @primary
  isbn: String! @unique
  loans: [Member!]! @link(type: "BorrowedBy", direction: OUTBOUND)
}

type BorrowedBy @linkType(from: "Book", to: "Member", cardinality: MANY_TO_ONE) {
  id: ID! @primary
}
`;

function read(text: string) {
  const problems: Problem[] = [];
  return { ...readOdl('schema/book.odl', text, problems), problems };
}

describe('an ODL file', () => {
  it('says what it defines, and where', () => {
    const { definitions, uses, problems } = read(TYPES);
    expect(problems).toEqual([]);
    expect(definitions).toEqual([
      { name: 'Book', kind: 'object type', line: 1, fields: new Map([['id', 2], ['isbn', 3], ['loans', 4]]), primary: 'id', indexed: [{ field: 'isbn', unique: true }] },
      { name: 'BorrowedBy', kind: 'link type', line: 7, fields: new Map([['id', 8]]), primary: 'id', indexed: [], from: 'Book' },
    ]);
    expect(uses.map((u) => `${u.name}:${u.line}`)).toEqual(['ID:2', 'String:3', 'Member:4', 'BorrowedBy:4', 'Book:7', 'Member:7', 'ID:8']);
  });

  it('may hold no definition at all', () => {
    expect(read('# nothing yet\n')).toEqual({ definitions: [], uses: [], problems: [] });
  });

  it.each([
    ['a directive that is not known', TYPES.replace('@unique', '@uniqe'), 3, /"@uniqe" is not known here.*@unique/],
    ['a directive that nothing implements', TYPES.replace('@unique', '@deprecated(reason: "x")'), 3, /@deprecated/],
    ['a directive in the wrong place', TYPES.replace('@unique', '@objectType'), 3, /"@objectType" is not known here/],
    ['a directive given twice', TYPES.replace('@unique', '@unique @unique'), 3, /twice/],
    ['an argument that is not known', TYPES.replace('direction: OUTBOUND', 'direction: OUTBOUND, histroy: true'), 4, /"histroy".*type, direction, history/],
    ['an argument given twice', TYPES.replace('direction: OUTBOUND', 'direction: OUTBOUND, direction: INBOUND'), 4, /twice/],
    ['an argument of the wrong kind', TYPES.replace('direction: OUTBOUND', 'direction: OUTBOUND, history: "true"'), 4, /"history" must be true or false/],
    ['a word that is not one of the choices', TYPES.replace('OUTBOUND', 'OUTWARD'), 4, /"direction" must be one of: OUTBOUND, INBOUND/],
    ['a choice in quotes', TYPES.replace('OUTBOUND', '"OUTBOUND"'), 4, /without quotes/],
    ['a link type without a cardinality', TYPES.replace(', cardinality: MANY_TO_ONE', ''), 7, /"@linkType" needs "cardinality"/],
    ['a type that is not said to be anything', TYPES.replace(' @objectType', ''), 1, /"Book" must be one of: @objectType, @linkType, @actionType/],
    ['a type that is two things', TYPES.replace('@objectType', '@objectType @actionType'), 1, /"Book" must be one of/],
    ['a field given twice', TYPES.replace('isbn: String! @unique', 'isbn: String! @unique\n  isbn: Int'), 4, /field "isbn" twice/],
    ['a field with arguments', TYPES.replace('isbn:', 'isbn(a: Int):'), 3, /arguments/],
    ['a list of lists', TYPES.replace('[Member!]!', '[[Member!]!]!'), 4, /list of lists/],
    ['a union', `${TYPES}union Thing = Book\n`, 10, /union/i],
    ['an input type', `${TYPES}input Thing { a: Int }\n`, 10, /input/i],
    ['a type extended', `${TYPES}extend type Book { a: Int }\n`, 10, /extend/i],
    ['a namespace, which pack.yaml has', `extend schema @namespace(name: "a", version: "1.0.0")\n${TYPES}`, 1, /pack\.yaml/],
    ['a parameter with a constraint, which nothing would check', 'type Lend @actionType {\n  days: Int! @param @constraint(expr: "value > 0")\n}\n', 2, /"@constraint" is not known here\. Known: @param/],
    ['an action type with a constraint', 'type Lend @actionType @constraint(expr: "true") {\n  days: Int! @param\n}\n', 1, /precondition/],
    ['a field of an action type that is no parameter', 'type Lend @actionType {\n  days: Int!\n}\n', 2, /"days".*needs "@param"/],
    ['a parameter outside an action type', TYPES.replace('@unique', '@param'), 3, /"@param" is not known here/],
    ['a link property with a directive that does nothing there', TYPES.replace('MANY_TO_ONE) {', 'MANY_TO_ONE) {\n  note: String @unique'), 8, /"@unique" is not known here\. Known: @primary, @constraint/],
    ['a type with a constraint that is not said to be anything', TYPES.replace('@objectType', '@constraint(expr: "true")'), 1, /"Book" must be one of/],
    ['an argument with nothing in it', 'type Lend @actionType(permission: "") {\n  days: Int! @param\n}\n', 1, /"permission" must be text, in quotes, and not empty/],
    ['a directive called like something every object has', TYPES.replace('@unique', '@constructor(x: "1")'), 3, /"@constructor" is not known here/],
    ['a primary field that is no ID', TYPES.replace('id: ID! @primary\n  isbn', 'id: Int! @primary\n  isbn'), 2, /must be of the type ID!/],
    ['a primary field that can be left out', TYPES.replace('id: ID! @primary\n  isbn', 'id: ID @primary\n  isbn'), 2, /must be of the type ID!/],
    ['an enum value given twice', 'enum Status {\n  A\n  A\n}\n', 3, /value "A" twice/],
    ['text that is not ODL', 'type Book @objectType {\n  id ID!\n}\n', 2, /./],
  ])('refuses %s, and says where', (_name, text, line, message) => {
    const { problems } = read(text);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ file: 'schema/book.odl', line });
    expect(problems[0]!.message).toMatch(message);
  });

  it('takes constraints on whole types and on the properties of links', () => {
    const text = TYPES.replace('@objectType', '@objectType @constraint(expr: "true")')
      .replace('MANY_TO_ONE) {', 'MANY_TO_ONE) @constraint(expr: "true") {\n  note: String @constraint(expr: "true")')
      .replace('@unique', '@unique @constraint(expr: "size(value) > 9") @constraint(expr: "size(value) < 14")');
    expect(read(text).problems).toEqual([]);
  });

  it('reports everything at once', () => {
    const { problems } = read(TYPES.replace('@unique', '@uniqe').replace('OUTBOUND', 'OUTWARD').replace(', cardinality: MANY_TO_ONE', ''));
    expect(problems.map((p) => p.line)).toEqual([3, 4, 7]);
  });

  it('accepts the files of the shipped packs, but for the line that names the pack again', () => {
    const root = resolve(import.meta.dirname, '../../../../domain-packs');
    let files = 0;
    for (const pack of readdirSync(root)) {
      for (const file of readdirSync(resolve(root, pack, 'schema'))) {
        const { problems } = read(readFileSync(resolve(root, pack, 'schema', file), 'utf-8').replace(/^extend schema @namespace\(.*\)$/m, ''));
        expect(problems, `${pack}/${file}`).toEqual([]);
        files += 1;
      }
    }
    expect(files).toBeGreaterThan(20);
  });
});
