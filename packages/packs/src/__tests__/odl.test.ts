import { describe, it, expect } from 'vitest';
import { globSync, readFileSync } from 'node:fs';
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
    // Removed from the language
    ['an interface', `${TYPES}interface Located {\n  place: String\n}\n`, 10, /ODL has no "interface Located"/],
    ['a type with an interface', TYPES.replace('Book @objectType', 'Book implements Located @objectType'), 1, /interfaces/],
    ['a scalar of its own', `${TYPES}scalar Money\n`, 10, /ODL has no "scalar Money"/],
    ['a weight for searches', TYPES.replace('@unique', '@searchable(weight: 2.0)'), 3, /"@searchable" has no "weight"/],
    ['a cache for a count', TYPES.replace('@unique', '@computed(fn: "countLinks", args: { type: "BorrowedBy" }, cache: LAZY)').replace('isbn: String!', 'isbn: Int'), 3, /"@computed" has no "cache"/],

    // Directives that would do nothing
    ['a unique link', TYPES.replace('OUTBOUND)', 'OUTBOUND) @unique'), 4, /"@link" stands alone.*"@unique"/],
    ['a constraint on a count', TYPES.replace('isbn: String! @unique', 'n: Int @computed(fn: "countLinks", args: { type: "BorrowedBy" }) @constraint(expr: "value > 0")'), 3, /"@computed" stands alone.*"@constraint"/],
    ['an immutable ID, which every one is', TYPES.replace('id: ID! @primary\n  isbn', 'id: ID! @primary @immutable\n  isbn'), 2, /"@primary" stands alone.*"@immutable"/],
    ['a link that is a count', TYPES.replace('OUTBOUND)', 'OUTBOUND) @computed(fn: "countLinks", args: { type: "BorrowedBy" })'), 4, /stands alone/],
    ['a search in numbers', TYPES.replace('String! @unique', 'Int @searchable'), 3, /"@searchable" needs a field of the type String/],
    ['an index on JSON', TYPES.replace('String! @unique', 'JSON @indexed'), 3, /"@indexed" cannot be on a field of the type JSON/],

    // Counts
    ['a function that does not exist', TYPES.replace('isbn: String! @unique', 'n: Int @computed(fn: "sumLinks", args: { type: "BorrowedBy" })'), 3, /"fn" must be "countLinks"/],
    ['a count of nothing', TYPES.replace('isbn: String! @unique', 'n: Int @computed(fn: "countLinks")'), 3, /"@computed" needs "args"/],
    ['a count without a link type', TYPES.replace('isbn: String! @unique', 'n: Int @computed(fn: "countLinks", args: { direction: INBOUND })'), 3, /"args" needs "type"/],
    ['a count with a key that is not known', TYPES.replace('isbn: String! @unique', 'n: Int @computed(fn: "countLinks", args: { type: "BorrowedBy", dir: INBOUND })'), 3, /"args" has no "dir"/],
    ['a count that is text', TYPES.replace('isbn: String! @unique', 'n: String @computed(fn: "countLinks", args: { type: "BorrowedBy" })'), 3, /must be of the type Int/],

    // What a later version acts on
    ['an action that heeds a refusal, which every one does', TYPES.replace('@unique', '@param(despiteRefusal: false)').replace('Book @objectType', 'Book @actionType').replace('id: ID! @primary', 'id: ID! @param').replace(/ @link.*/, ' @param'), 3, /"despiteRefusal" must be true, or left out/],
    ['a count that is not operational, which none is', TYPES.replace('isbn: String! @unique', 'n: Int @computed(fn: "countLinks", args: { type: "BorrowedBy" }, operational: false)'), 3, /"operational" must be true, or left out/],
    ['a link that hides what is withheld, which every one does', TYPES.replace('OUTBOUND', 'OUTBOUND, showWithheld: false'), 4, /"showWithheld" must be true, or left out/],
    ['an audit of some reads', TYPES.replace('@objectType', '@objectType(auditReads: "some")'), 1, /"auditReads" must be true or false/],

    // Defaults
    ['a default without a value', TYPES.replace('@unique', '@default'), 3, /"@default" needs "value"/],
    ['a default of another type', TYPES.replace('@unique', '@default(value: 7)'), 3, /default.*must be text, in quotes/],
    ['a whole number as a fraction', TYPES.replace('String! @unique', 'Int! @default(value: 1.5)'), 3, /default.*must be a whole number/],
    ['a whole number too large to store', TYPES.replace('String! @unique', 'Int! @default(value: 2147483648)'), 3, /whole number/],
    ['a word in quotes', TYPES.replace('String! @unique', 'BookStatus! @default(value: "IN")'), 3, /default.*without quotes/],
    ['a day that does not exist', TYPES.replace('String! @unique', 'Date! @default(value: "2026-02-30")'), 3, /default.*a day such as "2026-01-31"/],
    ['a time without a zone', TYPES.replace('String! @unique', 'DateTime! @default(value: "2026-01-31T10:00:00")'), 3, /default.*a time such as "2026-01-31T10:00:00Z"/],
    ['a time on a day that does not exist', TYPES.replace('String! @unique', 'DateTime! @default(value: "2026-02-30T10:00:00Z")'), 3, /default.*a time such as/],
    ['a time at 24 hours', TYPES.replace('String! @unique', 'DateTime! @default(value: "2026-01-31T24:00:00Z")'), 3, /default.*a time such as/],
    ['a default of nothing', TYPES.replace('@unique', '@default(value: null)'), 3, /default/],
    ['a default for a place', TYPES.replace('String! @unique', 'GeoPoint @default(value: { lat: 1 })'), 3, /cannot have a default/],
    ['one default for a field that must be unique', TYPES.replace('@unique', '@unique @default(value: "x")'), 3, /"@unique".*"@default"/],
    ['a default for a parameter', 'type Lend @actionType {\n  days: Int @param @default(value: 7)\n}\n', 2, /"@default" is not known here/],

    // What the API could not say
    ['an enum without values', 'enum Status\n', 1, /"Status" has no values/],
    ['an action without parameters', 'type Lend @actionType\n', 1, /"Lend" needs at least one parameter/],
    ['a plural that is no name', TYPES.replace('@objectType', '@objectType(plural: "all books")'), 1, /plural.*capital letter/],
    ['a field given twice', TYPES.replace('isbn: String! @unique', 'isbn: String! @unique\n  isbn: Int'), 4, /field "isbn" twice/],
    ['a field with arguments', TYPES.replace('isbn:', 'isbn(a: Int):'), 3, /arguments/],
    ['a stored list', TYPES.replace('String! @unique', '[String!]!'), 3, /"\w+" cannot be a list.*JSON.*@link/],
    ['a stored list with an index', TYPES.replace('String! @unique', '[String!] @unique'), 3, /cannot be a list/],
    ['a number that would be rounded', TYPES.replace('String! @unique', 'Float! @default(value: 9007199254740993)'), 3, /default.*stored as written/],
    ['a number that would be rounded, with an exponent', TYPES.replace('String! @unique', 'Float! @default(value: 9007199254740993e0)'), 3, /default.*stored as written/],
    ['a number with more digits than are kept', TYPES.replace('String! @unique', 'Float! @default(value: 3.14159265358979323846)'), 3, /default.*stored as written/],
    ['a number too large', TYPES.replace('String! @unique', 'Float! @default(value: 1e400)'), 3, /default.*stored as written/],
    ['a number so small that it would be 0', TYPES.replace('String! @unique', 'Float! @default(value: 1e-400)'), 3, /default.*stored as written/],
    ['a day in the year 0', TYPES.replace('String! @unique', 'Date! @default(value: "0000-01-01")'), 3, /default.*a day such as/],
    ['a time further from UTC than PostgreSQL takes', TYPES.replace('String! @unique', 'DateTime! @default(value: "2026-01-31T10:00:00+16:00")'), 3, /default.*a time such as/],
    ['a default that is no URI', TYPES.replace('String! @unique', 'URI! @default(value: "not a uri")'), 3, /default.*URI/],
    ['a character that PostgreSQL cannot store', TYPES.replace('@unique', '@default(value: "a\\u0000b")'), 3, /default.*text/],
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
    ['an argument with nothing in it', 'type Lend @actionType {\n  book: Book! @param(permission: "")\n}\n', 2, /"permission" must be text, in quotes, and not empty/],
    ['the permission of a whole action', 'type Lend @actionType(permission: "can_lend") {\n  days: Int! @param\n}\n', 1, /"@actionType" has no "permission".*write it on the parameter/],
    ['no roles', 'type Lend @actionType(roles: []) {\n  days: Int! @param\n}\n', 1, /"roles" must be a list of texts, .*not empty/],
    ['a role that is not in a list', 'type Lend @actionType(roles: "admin") {\n  days: Int! @param\n}\n', 1, /"roles" must be a list of texts/],
    ['a role without quotes', 'type Lend @actionType(roles: [admin]) {\n  days: Int! @param\n}\n', 1, /"roles" must be a list of texts/],
    ['a role of spaces', 'type Lend @actionType(roles: ["admin", " "]) {\n  days: Int! @param\n}\n', 1, /"roles" must be a list of texts/],
    ['a role given twice', 'type Lend @actionType(roles: ["admin", "admin"]) {\n  days: Int! @param\n}\n', 1, /"roles" has "admin" twice/],
    ['a directive called like something every object has', TYPES.replace('@unique', '@constructor(x: "1")'), 3, /"@constructor" is not known here/],
    ['a primary field that is no ID', TYPES.replace('id: ID! @primary\n  isbn', 'id: Int! @primary\n  isbn'), 2, /must be of the type ID!/],
    ['a primary field that can be left out', TYPES.replace('id: ID! @primary\n  isbn', 'id: ID @primary\n  isbn'), 2, /must be of the type ID!/],
    ['an enum value that GraphQL keeps for itself', 'enum Status {\n  A\n  __PENDING\n}\n', 3, /value "__PENDING" cannot begin with "__"/],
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

  it('takes a default of every type that can have one', () => {
    const fields = [
      'a: String! @default(value: "x")', 'b: Int! @default(value: -3)', 'c: Float @default(value: 1)', 'd: Float @default(value: 1.5)',
      'e: Boolean! @default(value: false)', 'f: Date @default(value: "2028-02-29")', 'g: DateTime @default(value: "2026-01-31T10:00:00+01:00")',
      'h: URI @default(value: "https://example.org")', 'k: String! @default(value: "")', 'l: Float @default(value: 1e300)', 'm: Float @default(value: 0.0)', 'p: Float @default(value: -0.10)', 'q: Float @default(value: 1200)', 'r: Float @default(value: 1.5E-7)', 'n: DateTime @default(value: "2026-01-31T10:00:00-15:59")', 'o: URI @default(value: "urn:oid:2.16.840")', 'i: BookStatus! @default(value: IN) @immutable', 'j: BookStatus! @default(value: IN) @readonly',
    ];
    expect(read(TYPES.replace('isbn: String! @unique', fields.join('\n  '))).problems).toEqual([]);
    expect(read(TYPES.replace('MANY_TO_ONE) {', 'MANY_TO_ONE) {\n  days: Int! @default(value: 14)\n  by: String @readonly')).problems).toEqual([]);
  });

  it('takes lists as parameters of actions, which are not stored', () => {
    expect(read('type Lend @actionType {\n  notes: [String!] @param\n  books: [Book!]! @param\n}\n').problems).toEqual([]);
  });

  it('knows the link type that a count names', () => {
    const { uses } = read(TYPES.replace('isbn: String! @unique', 'n: Int @computed(fn: "countLinks", args: { type: "Lent", direction: INBOUND })'));
    expect(uses).toContainEqual({ name: 'Lent', line: 3 });
  });

  it('reports everything at once', () => {
    const { problems } = read(TYPES.replace('@unique', '@uniqe').replace('OUTBOUND', 'OUTWARD').replace(', cardinality: MANY_TO_ONE', ''));
    expect(problems.map((p) => p.line)).toEqual([3, 4, 7]);
  });

  it('accepts the files of the shipped packs', () => {
    const root = resolve(import.meta.dirname, '../../../../domain-packs');
    let files = 0;
    for (const file of globSync('*/schema/*.odl', { cwd: root })) {
      expect(read(readFileSync(resolve(root, file), 'utf-8')).problems, file).toEqual([]);
      files += 1;
    }
    expect(files).toBeGreaterThan(20);
  });
});
