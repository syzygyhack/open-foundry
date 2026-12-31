/**
 * `odl migrate`, on a pack for v0.4 in which each thing that it has to move over occurs. What
 * the shipped packs of the last release become is compared in tests/contract.
 */
import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { compilePacks, findPacks, migratePack } from '../index.js';
import { PackError } from '../problems.js';
import { onDisk } from './packs-on-disk.js';
import type { Files } from './packs-on-disk.js';

const OLD: Files = {
  'pack.yaml': `# The library
name: library
version: 1.2.0
namespace: example.library
provides:
  objectTypes: 3
schema:
  - schema/library.odl
actions:
  - actions/lend.yaml # Lending
permissions:
  - permissions/library.fga
connectors:
  - connectors/catalogue.yaml
seed:
  - seeds/books.yaml
`,
  'connectors/catalogue.yaml': 'connector: jdbc\n',
  'schema/library.odl': `extend schema @namespace(name: "example.library", version: "1.2.0")

scalar Date

interface Named {
  name: String!
}

enum BookStatus {
  IN
  OUT @deprecated(reason: "no")
}

# A book
type Book implements Named @objectType {
  id: ID! @primary
  name: String! @searchable(weight: 2.0)
  status: BookStatus!
  lent: Int @computed(fn: "countLinks", args: { type: "BorrowedBy" }, cache: LAZY)
  borrower: Member! @link(type: "BorrowedBy", direction: OUTBOUND) # who has it
  earlier: [BorrowedBy!]! @link(type: "BorrowedBy", direction: OUTBOUND, history: true)
}
type Member @objectType {
  id: ID! @primary
  name: String!
  code: String @terminology(system: "x")
  note: String
  sponsor: Member
}
type BorrowedBy @linkType(from: "Book", to: "Member", cardinality: MANY_TO_ONE) {
  id: ID! @primary
  until: Date
  by: String
}
type Likes @linkType(from: "Member", to: "Book") {
  id: ID! @primary
}
type LendBook @actionType {
  book: Book! @param
  member: Member! @param
  others: [Book] @param
  until: Date @param
  note: String @param
}
`,
  'actions/lend.yaml': `action: LendBook
version: 1
reversible: false

preconditions:
  - expr: "book.status == 'IN'"
    error: "The book is out."
  - expr: "actor.hasRole('librarian') || actor.hasRole('admin')"
    error: "Not you."

effects:
  # It goes out
  - type: updateObject
    target: book
    set:
      status: OUT
  - type: createLink
    linkType: BorrowedBy
    from: book
    to: member
    properties:
      until: until
      by: "actor.id"

sideEffects:
  - name: told
    type: event
    config:
      type: library.lent
      data: { member: member, book: "book.id", kind: loan, days: 14 }

rollback:
  onSideEffectFailure: LOG_AND_CONTINUE
`,
  'permissions/library.fga': `model
  schema 1.1

type user

type book
  relations
    define borrowed_by: [member]
    define librarian: [user]
    define viewer: librarian or viewer from borrowed_by
    define can_lend: librarian

type member
  relations
    define viewer: [user]
`,
  'permissions/field-permissions.yaml': `- objectType: Member
  alwaysVisible: [id, name]
  fieldsByRelation:
    librarian: [id, name, code]
`,
  'seeds/books.yaml': `objects:
  - type: Book
    fields: { name: Dune, status: IN }
  - type: Member
    ref: Ada L.
    fields: { name: Ada }
links:
  - type: BorrowedBy
    from: x
    to: Ada L.
`,
};

/** The pack with one text replaced in one file. */
function changed(file: string, from: string, to: string, files = OLD): Files {
  const parts = files[file]!.split(from);
  if (parts.length !== 2) throw new Error(`"${from}" is ${parts.length - 1} times in ${file}`);
  return { ...files, [file]: parts.join(to) };
}

/** The files after it, and what it did not settle. */
function migrate(files: Files, others: Record<string, Files> = {}): { files: Files; unsettled: readonly string[]; dir: string } {
  const root = onDisk({ library: files, ...others });
  const dir = join(root, 'library');
  const result = migratePack(dir, Object.keys(others).map((name) => join(root, name)));
  return { files: { ...files, ...Object.fromEntries(result.files) }, unsettled: result.unsettled, dir };
}

const LEND = 'actions/lend.yaml';
const ODL = 'schema/library.odl';
const about = (unsettled: readonly string[], what: RegExp): readonly string[] => unsettled.filter((text) => what.test(text));

/** What it says about this change that it does not say of the pack as it is. */
const saidOf = (file: string, from: string, to: string): string[] => {
  const before = migrate(OLD).unsettled;
  return migrate(changed(file, from, to)).unsettled.filter((text) => !before.includes(text));
};

describe('odl migrate', () => {
  it('writes what is the same, and leaves the rest of each file as it is', () => {
    const { files } = migrate(OLD);
    expect(files[ODL]).toBe(`enum BookStatus {
  IN
  OUT
}

# A book
type Book @objectType {
  id: ID! @primary
  name: String! @searchable
  status: BookStatus!
  lent: Int @computed(fn: "countLinks", args: { type: "BorrowedBy" })
  borrower: Member @link(type: "BorrowedBy", direction: OUTBOUND) @relation(name: "borrowed_by") # who has it
  earlier: [BorrowedBy!]! @link(type: "BorrowedBy", direction: OUTBOUND, history: true)
}
type Member @objectType {
  id: ID! @primary
  name: String!
  code: String
  note: String
  sponsor: Member
}
type BorrowedBy @linkType(from: "Book", to: "Member", cardinality: MANY_TO_ONE) {
  id: ID! @primary
  until: Date
  by: String
}
type Likes @linkType(from: "Member", to: "Book", cardinality: MANY_TO_MANY) {
  id: ID! @primary
}
type LendBook @actionType(roles: ["librarian", "admin"]) {
  book: Book! @param(permission: "can_lend")
  member: Member! @param(permission: "viewer")
  others: [Book!] @param(permission: "viewer")
  until: Date @param
  note: String @param
}
`);
    expect(files[LEND]).toBe(`action: LendBook

preconditions:
  - expr: "book.status == 'IN'"
    error: "The book is out."

effects:
  # It goes out
  - type: updateObject
    target: book
    set:
      status: "'OUT'"
  - type: createLink
    linkType: BorrowedBy
    from: book
    to: member
    properties:
      until: "params.until"
      by: "actor.id"

sideEffects:
  - name: told
    type: event
    config:
      type: library.lent
      data: { member: "member.id", book: "book.id", kind: "'loan'", days: 14 }
`);
    expect(files['permissions/field-permissions.yaml']).toBe(`- objectType: Member
  alwaysVisible: [ name ]
  fieldsByRole:
    librarian: [ code ]
  hidden:
    - note
    - sponsor
`);
    expect(files['seeds/books.yaml']).toBe(`objects:
  - type: Book
    ref: book-1
    fields: { name: Dune, status: IN }
  - type: Member
    ref: Ada-L.
    fields: { name: Ada }
links:
  - type: BorrowedBy
    from: x
    to: Ada-L.
`);
    expect(files['pack.yaml']).toMatch(/^# The library\nformat: 1\nname: library\nversion: 1\.2\.0\nnamespace: example\.library\nschema:\n {2}- schema\/library\.odl\nactions:\n {2}- actions\/lend\.yaml # Lending\npermissions:\n {2}- permissions\/library\.fga\nseeds:\n {2}- seeds\/books\.yaml\nfieldPermissions:\n {2}- permissions\/field-permissions\.yaml\n# .*\nunsettled:\n/);
    expect(files['permissions/library.fga']).toBe(OLD['permissions/library.fga']);
  });

  it('lists what the author has to settle, with what applied until now', () => {
    expect(migrate(OLD).unsettled).toEqual([
      expect.stringMatching(/^pack\.yaml: Say under "dataSubjects" which types are people whose consent counts.*CONSENT_SUBJECT_TYPES.*Patient.*DIRECT_CARE.*CONSENT_DIRECT_CARE_EXEMPTION.*exemption: viewer.*CONSENT_PURPOSES/),
      expect.stringMatching(/^schema\/library\.odl: LendBook: "viewer" was asked for on member, others\. Is it enough for what the action does with them\?$/),
      expect.stringMatching(/^actions\/lend\.yaml: LendBook: sideEffects\[0\]: It needs "object".*book, member\.$/),
      expect.stringMatching(/^seeds\/books\.yaml: The link BorrowedBy goes from "x", which is no "ref"/),
    ]);
  });

  it('makes a pack that the gateway refuses until the list is gone, and takes once all is settled', () => {
    const { files, dir } = migrate(OLD);
    const write = (now: Files): void => Object.entries(now).forEach(([file, text]) => writeFileSync(join(dir, file), text));
    const load = (): string[] => {
      try {
        compilePacks(findPacks({ dirs: [dir] }));
        return [];
      } catch (err) {
        return (err as PackError).problems.map((p) => p.message);
      }
    };
    const settled = {
      ...files,
      [LEND]: files[LEND]!.replace('    type: event\n', '    type: event\n    object: book\n'),
      'seeds/books.yaml': files['seeds/books.yaml']!.replace('from: x', 'from: book-1'),
      'pack.yaml': files['pack.yaml']!.replace('fieldPermissions:', 'dataSubjects: {}\nfieldPermissions:'),
    };
    write(files);
    // What else is wrong is said while the list is there.
    expect(load()).toEqual([expect.stringMatching(/needs "dataSubjects"/)]);
    write(settled);
    expect(load()).toEqual(['"odl migrate" left 4 points that only you can settle. Settle them, and then delete "unsettled".']);
    write({ 'pack.yaml': settled['pack.yaml']!.replace(/# .*\nunsettled:[^]*$/, '') });
    expect(load()).toEqual([]);
  });

  it('writes nothing itself, and refuses a pack that is not for v0.4', () => {
    const root = onDisk({ library: OLD });
    expect(() => migratePack(root)).toThrow(/There is no pack\.yaml in this folder/);
    expect(() => migratePack(join(root, 'x'))).toThrow(/There is no pack\.yaml in this folder/);
    const dir = join(onDisk({ library: OLD }), 'library');
    migratePack(dir);
    for (const [file, text] of Object.entries(OLD)) expect(readFileSync(join(dir, file), 'utf-8')).toBe(text);
    expect(existsSync(join(dir, 'schema'))).toBe(true);
    expect(() => migrate({ ...OLD, 'pack.yaml': `format: 1\n${OLD['pack.yaml']!}` })).toThrow(/pack\.yaml.*has "format" already/);
    expect(() => migrate(changed(LEND, 'action: LendBook', 'action: ['))).toThrow(/lend\.yaml:\d+/);
    expect(() => migrate(changed(ODL, 'enum BookStatus {', 'enum BookStatus {{'))).toThrow(/library\.odl:\d+/);
    const more: Files = { 'pack.yaml': 'name: more\n', 'a.odl': '' };
    expect(() => migrate(changed('pack.yaml', 'schema/library.odl', '../more/a.odl'), { more })).toThrow(/"\.\.\/more\/a\.odl" is outside of the pack/);
  });

  describe('who may run an action', () => {
    const permissions = (files: Files): string[] => [...migrate(files).files[ODL]!.matchAll(/^ {2}(book|member|others): .*@param(.*)$/gm)].map(([, name, rest]) => `${name}${rest}`);

    it('takes the permission that the action named', () => {
      const named = changed(ODL, 'LendBook @actionType', 'LendBook @actionType(permission: "viewer")');
      expect(permissions(named)[0]).toBe('book(permission: "viewer")');
      expect(migrate(named).files[ODL]).toContain('LendBook @actionType(roles: ["librarian", "admin"])');
    });

    it('makes up the name as v0.4 did, from the types of all packs', () => {
      const lend: Files = { 'pack.yaml': 'name: lend\nschema:\n  - a.odl\n', 'a.odl': 'type Lend @objectType {\n  id: ID! @primary\n}\n' };
      const rules = changed('permissions/library.fga', 'define can_lend: librarian', 'define can_lend: librarian\n    define can_lend_book: librarian');
      expect(migrate(rules).files[ODL]).toContain('book: Book! @param(permission: "can_lend")');
      expect(about(migrate(rules).unsettled, /can_lend/)).toEqual([expect.stringMatching(/the name "can_lend" was made up.*also has can_lend_book/)]);
      // All words of the name are types now, so that the whole was taken.
      expect(migrate(rules, { lend }).files[ODL]).toContain('book: Book! @param(permission: "can_lend_book")');
    });

    it.each([
      ['a permission that the rules do not have, which refused everybody', 'permissions/library.fga', 'define can_lend: ', 'define can_loan: ', /"can_lend" on book, which its rules do not have, so nobody could run it/],
      ['an object that could be left out, which was refused then', ODL, 'book: Book! @param', 'book: Book @param', /"can_lend" on book.*refused if it was left out/],
      ['a list, which was asked for as if it were one object', ODL, 'book: Book! @param', 'book: [Book!]! @param', /"can_lend" on book.*as if it were one object/],
    ])('does not write %s', (_name, file, from, to, message) => {
      expect(permissions(changed(file, from, to))[0]).toBe('book');
      expect(saidOf(file, from, to)).toEqual([expect.stringMatching(message)]);
    });

    it.each([
      ['with something else', "actor.hasRole('admin')\"", "actor.id == 'x'\""],
      ['with "and"', "|| actor.hasRole('admin')\"", "&& actor.hasRole('admin')\""],
    ])('leaves a rule about roles %s', (_name, from, to) => {
      const { files } = migrate(changed(LEND, from, to));
      expect(files[ODL]).toContain('type LendBook @actionType {');
      expect(files[LEND]).toContain(to);
    });

    it('leaves two rules about roles, as both must hold', () => {
      const { files } = migrate(changed(LEND, '\neffects:', `  - expr: "actor.hasRole('x')"\n    error: "No."\n\neffects:`));
      expect(files[ODL]).toContain('type LendBook @actionType {');
      expect(files[LEND]!.match(/hasRole/g)).toHaveLength(3);
    });

    it('says that an action without an object and without roles was open to everybody', () => {
      const open = changed(ODL, 'type LendBook', 'type Count @actionType {\n  n: Int! @param\n}\ntype LendBook');
      expect(about(migrate(open).unsettled, /Count/)).toEqual([expect.stringMatching(/Count: Anybody who was logged in could run it.*roles/)]);
    });
  });

  describe('what a manifest gives', () => {
    const giving = (value: string, field = 'by') => migrate(changed(LEND, field === 'by' ? 'by: "actor.id"' : 'status: OUT', `${field}: ${value}`));
    const written = (value: string, field = 'by'): string => new RegExp(` ${field}: (.*)`).exec(giving(value, field).files[LEND]!)![1]!;

    it.each([
      ['a text', 'Desk', `"'Desk'"`],
      ['a text of several words', '"At the desk. Today"', `"'At the desk. Today'"`],
      ['a text in quotes', `"'Desk'"`, `"'Desk'"`],
      ['the time', 'now', 'now'],
      ['a number, as text', '5', `"'5'"`],
      ['a parameter', 'note', '"params.note"'],
      ['a parameter by its path', 'params.note', 'params.note'],
      ['an object', 'member', '"member.id"'],
      ['an object by the ID that storage gives', 'member._id', '"member.id"'],
      ['what has no such ID, and was empty', 'actor._id', 'actor._id'],
      ['a field that refers to an object', 'member.sponsor', '"member.sponsor.id"'],
      ['what has a dot and leads nowhere', 'membr.name', 'membr.name'],
      ['null, which was a text', 'null', 'null'],
    ])('converts %s', (_name, value, result) => {
      expect(written(value)).toBe(result);
    });

    it('says that a number or a yes works now, where it failed as a text', () => {
      const odl = changed(ODL, '  note: String\n', '  note: String\n  age: Int\n  extra: JSON\n', changed(ODL, '  until: Date\n  by: String\n', '  until: Date\n  by: String\n  days: Int\n'));
      const set = (value: string) => migrate(changed(LEND, '    target: book\n    set:\n      status: OUT\n', `    target: member\n    set: { ${value} }\n`, changed(LEND, 'by: "actor.id"', 'days: 5', odl)));
      expect(set('age: 5').files[LEND]).toContain('set: { age: 5 }');
      expect(about(set('age: 5').unsettled, /age/)).toEqual([expect.stringMatching(/effects\[0\]: "age" was given the text "5", which an Int refuses, so the action always failed\. It works now/)]);
      // JSON and links took it.
      expect(about(set('extra: 5').unsettled, /failed/)).toEqual([]);
    });

    it('says what was stored as text by mistake', () => {
      expect(about(giving('membr.name').unsettled, /membr/)).toEqual([expect.stringMatching(/"membr\.name" is no name here, so this text itself was stored/)]);
      expect(about(giving('null').unsettled, /null/)).toEqual([expect.stringMatching(/null stored the text "null"/)]);
    });

    it('takes the object, not its ID, for a field that refers to one', () => {
      const make = '  - type: createObject\n    objectType: Member\n    properties: { name: "\'Eve\'", sponsor: member.id }\n';
      const { files, unsettled } = migrate(changed(LEND, '\nsideEffects:', `${make}\nsideEffects:`));
      expect(files[LEND]).toContain('sponsor: "member" }');
      expect(about(unsettled, /Eve/)).toEqual([]);
    });

    it('says that a field is left alone now if an optional parameter was left out', () => {
      const update = '    target: member\n    set:\n      note: params.note\n';
      const said = saidOf(LEND, '    target: book\n    set:\n      status: OUT\n', update);
      expect(said).toEqual([expect.stringMatching(/effects\[0\]: "note" of Member was emptied if params\.note was left out, and now stays as it is/)]);
    });

    it('says that the ID of a new object is sent now', () => {
      const files = changed(LEND, '\nsideEffects:', '  - type: createObject\n    objectType: Loan\n    properties: { name: x }\n\nsideEffects:',
        changed(LEND, 'member: member,', 'member: loan.id,', changed(ODL, 'type LendBook', 'type Loan @objectType {\n  id: ID! @primary\n  name: String\n}\ntype LendBook')));
      expect(about(migrate(files).unsettled, /loan\.id/)).toEqual([expect.stringMatching(/sideEffects\[0\]: loan\.id was empty, and is the ID of the new object now/)]);
    });

    it('says that an ID is there now that was empty, also where it is stored', () => {
      expect(about(giving('member.sponsor.id').unsettled, /sponsor/)).toEqual([expect.stringMatching(/effects\[1\]: member\.sponsor\.id was empty, and is the ID of that object now/)]);
      const twice = (by: string) => migrate(changed(LEND, '\nsideEffects:', `  - { type: createObject, objectType: Loan, properties: { name: x } }\n  - { type: createObject, objectType: Slip, properties: { loan: ${by} } }\n\nsideEffects:`,
        changed(ODL, 'type LendBook', 'type Loan @objectType {\n  id: ID! @primary\n  name: String\n}\ntype Slip @objectType {\n  id: ID! @primary\n  loan: String\n}\ntype LendBook')));
      expect(about(twice('loan.id').unsettled, /loan\.id/)).toEqual([expect.stringMatching(/effects\[3\]: loan\.id was empty, and is the ID of the new object now/)]);
      expect(about(twice('loan').unsettled, /loan\.id/)).toEqual([]);
      expect(twice('loan._id').files[LEND]).toContain('properties: { loan: "loan.id" }');
      expect(about(twice('loan._id').unsettled, /was empty/)).toEqual([]);
    });

    it('writes none where nothing was asked, and says so', () => {
      const path = migrate(changed(LEND, 'target: book', 'target: book.borrower', changed(LEND, 'status: OUT', 'name: X')));
      expect(path.files[LEND]).toContain('target: book.borrower\n    permission: none\n');
      expect(about(path.unsettled, /permission: none/)).toEqual([expect.stringMatching(/effects\[0\]: No permission was asked for on book\.borrower/)]);

      const end = migrate(changed(LEND, '\nsideEffects:', '  - type: deleteLink\n    linkType: BorrowedBy\n    filter: { from: book, active: true }\n    expect: ALL\n\nsideEffects:'));
      expect(end.files[LEND]).toContain('  - type: deleteLink\n    linkType: BorrowedBy\n    permission: none\n    filter: { from: book }\n    expect: ALL\n');
      expect(about(end.unsettled, /permission: none/)).toEqual([expect.stringMatching(/effects\[2\]: No permission was asked for on the Member at the other end/)]);
    });

    it('writes the purpose and the decision that applied, and keeps the evidence as a text', () => {
      const record = (more: string) => migrate(changed(LEND, '\nsideEffects:', `  - type: recordConsent\n    subject: member\n${more}\nsideEffects:`));
      const plain = record('    evidence: actor.id\n');
      expect(plain.files[LEND]).toContain(`    subject: member\n    decision: GRANT\n    purpose: DIRECT_CARE\n    evidence: "'actor.id'"\n`);
      expect(about(plain.unsettled, /was left out, which counted as (DIRECT_CARE|GRANT)/)).toHaveLength(2);
      const said = record(`    purpose: X\n    decision: DENY\n    evidence: "'Form'"\n`);
      expect(said.files[LEND]).toContain(`    purpose: X\n    decision: DENY\n    evidence: "'Form'"\n`);
      expect(about(said.unsettled, /evidence/)).toEqual([expect.stringMatching(/with its quotes/)]);
    });

    it('says what changes for a webhook', () => {
      const hook = (more: string) => migrate(changed(LEND, '\nrollback:', `  - name: hook\n    type: webhook\n${more}\nrollback:`));
      const { files, unsettled } = hook('    retries: 5\n    retryDelay: PT1S\n    config:\n      url: "${LIB_WEBHOOK_URL}"\n      method: POST\n      body: { to: member, kind: LOAN }\n');
      expect(files[LEND]).toContain(`    config:\n      url: "\${LIB_WEBHOOK_URL}"\n      body: { to: "member.id", kind: "'LOAN'" }\n`);
      expect(about(unsettled, /sideEffects\[1\]/)).toEqual([
        expect.stringMatching(/It needs "object"/), expect.stringMatching(/tried 5 times.*three times/), expect.stringMatching(/text of the manifest.*\$\{LIB_WEBHOOK_URL\}/),
      ]);
      expect(about(hook('    config: { url: "https://example.org/x" }\n').unsettled, /"body"/)).toEqual([expect.stringMatching(/everything that the action had read/)]);
    });

    it('names the object of an event if there is only one', () => {
      const { files, unsettled } = migrate(changed(ODL, 'member: Member! @param', 'member: Member @param'));
      expect(files[LEND]).toContain('    type: event\n    object: book\n    config:');
      expect(about(unsettled, /"object"/)).toEqual([]);
    });

    it('says that ROLLBACK_ALL is gone, and that numbers divide in another way', () => {
      expect(saidOf(LEND, 'LOG_AND_CONTINUE', 'ROLLBACK_ALL')).toEqual([expect.stringMatching(/ROLLBACK_ALL/)]);
      expect(saidOf(LEND, "book.status == 'IN'", "size(book.name) / 2 == 1")).toEqual([expect.stringMatching(/preconditions\[0\].*5 \/ 2/)]);
      expect(saidOf(LEND, "book.status == 'IN'", "book.name != 'a/b'")).toEqual([]);
    });
  });

  it.each<[string, string, string, string, RegExp]>([
    ['pack.yaml', 'provides:\n  objectTypes: 3\n', 'dataSubjects: {}\n', 'dataSubjects', /pack\.yaml: v0\.4 passed over "dataSubjects"/],
    [LEND, '    target: book\n', '    target: book\n    discloses: [book.name]\n', 'discloses', /effects\[0\]: v0\.4 passed over "discloses"/],
    [LEND, '    type: event\n', '    type: event\n    object: member\n', 'object: member', /sideEffects\[0\]: v0\.4 passed over "object"/],
    ['permissions/field-permissions.yaml', '  fieldsByRelation:', '  hidden: [code]\n  fieldsByRelation:', 'hidden: [code]', /Member: v0\.4 passed over "hidden"/],
    [ODL, 'book: Book! @param', 'book: Book! @param(permission: "x")', '"x"', /LendBook\.book: v0\.4 passed over "permission"/],
  ])('takes out of %s what was passed over and would count now', (file, from, to, gone, message) => {
    const { files, unsettled } = migrate(changed(file, from, to));
    expect(about(unsettled, /passed over/)).toEqual([expect.stringMatching(message)]);
    expect(files[file]!.split(/\n# .*\nunsettled:/)[0]).not.toContain(gone);
  });

  it('says what the rules did without a word', () => {
    expect(saidOf('permissions/library.fga', 'define borrowed_by: [member]\n', 'define borrowed_by: [member]\n    define kept_by: [member]\n')).toEqual([
      expect.stringMatching(/book: No link type is called KeptBy, so "kept_by" gave nobody anything/),
    ]);
    expect(saidOf(ODL, '  borrower: Member! @link(type: "BorrowedBy", direction: OUTBOUND) # who has it\n', '')).toEqual([
      expect.stringMatching(/book: "borrowed_by" stands for links of the type BorrowedBy, and no field of Book leads along them/),
    ]);
    expect(saidOf('permissions/library.fga', '\ntype member\n  relations\n    define viewer: [user]\n', '')).toEqual([expect.stringMatching(/Member: v0\.4 made up its permission rules/)]);
  });

  it('finds the field at the right end of a link from a type to itself', () => {
    const odl = `type Folder @objectType {
  id: ID! @primary
  holds: [Folder!] @link(type: "InFolder", direction: INBOUND)
  within: Folder @link(type: "InFolder", direction: OUTBOUND)
}
type InFolder @linkType(from: "Folder", to: "Folder", cardinality: MANY_TO_ONE) {
  id: ID! @primary
}
`;
    const { files, unsettled } = migrate({
      'pack.yaml': 'name: files\nschema:\n  - a.odl\npermissions:\n  - a.fga\n', 'a.odl': odl,
      'a.fga': 'type folder\n  relations\n    define in_folder: [folder]\n    define owner: [user]\n    define viewer: owner or owner from in_folder\n',
    });
    expect(files['a.odl']).toBe(odl.replace('direction: OUTBOUND)', 'direction: OUTBOUND) @relation(name: "in_folder")'));
    expect(about(unsettled, /in_folder/)).toEqual([]);
  });

  it('says what @default does now, and who can see the ID', () => {
    expect(saidOf(ODL, 'note: String\n', 'note: String @default(value: "x")\n')).toEqual([expect.stringMatching(/Member\.note: @default/)]);
    expect(saidOf('permissions/field-permissions.yaml', '[id, name]', '[name]')).toEqual([expect.stringMatching(/Member: "id" was not visible to everybody/)]);
  });

  it('takes out a seeded link that was passed over, and gives an object whose ref was no text another', () => {
    const seeds = 'objects:\n  - { type: Book, ref: 1, fields: { name: A, status: IN } }\n  - { type: Member, ref: b, fields: { name: B, sponsor: b } }\nlinks:\n  - { type: BorrowedBy, from: 1, to: b }\n  - { type: BorrowedBy, from: "1", to: b }\n';
    const { files, unsettled } = migrate({ ...OLD, 'seeds/books.yaml': seeds });
    expect(files['seeds/books.yaml']).toBe('objects:\n  - { type: Book, ref: book-1, fields: { name: A, status: IN } }\n  - { type: Member, ref: b, fields: { name: B, sponsor: b } }\nlinks:\n  - { type: BorrowedBy, from: "1", to: b }\n');
    expect(about(unsettled, /seeds/)).toEqual([
      expect.stringMatching(/The ref 1 is no text, so nothing could refer to it.*"book-1"/),
      expect.stringMatching(/"sponsor" of "b" is "b", which was taken for an ID.*it has to be the "ref" of an object/),
      expect.stringMatching(/A link BorrowedBy from 1 to b was passed over.*taken out/),
      expect.stringMatching(/goes from "1", which is no "ref"/),
    ]);
  });

  it('does not call an object what some text in the seeds says already', () => {
    const seeds = 'objects:\n  - { type: Book, ref: "", fields: { name: A, status: IN } }\n  - { type: Member, ref: Ada L., fields: { name: Ada-L., sponsor: book-1 } }\nlinks:\n  - { type: BorrowedBy, from: "", to: Ada L. }\n';
    const { files, unsettled } = migrate({ ...OLD, 'seeds/books.yaml': seeds });
    expect(files['seeds/books.yaml']).toBe('objects:\n  - { type: Book, ref: book-2, fields: { name: A, status: IN } }\n  - { type: Member, ref: Ada-L.-2, fields: { name: Ada-L., sponsor: book-1 } }\nlinks:\n  - { type: BorrowedBy, from: "", to: Ada-L.-2 }\n');
    expect(about(unsettled, /seeds/)).toEqual([expect.stringMatching(/The ref "" is empty/), expect.stringMatching(/"sponsor" of "Ada-L.-2" is "book-1", which was taken for an ID/), expect.stringMatching(/goes from "", which is no "ref"/)]);
  });

  it('keeps line ends, comments within a directive, and what an alias stands for', () => {
    const windows = migrate(Object.fromEntries(Object.entries(OLD).map(([file, text]) => [file, text.replaceAll('\n', '\r\n')])));
    const unix = migrate(OLD);
    for (const [file, text] of Object.entries(unix.files)) expect(windows.files[file], file).toBe(text.replaceAll('\n', '\r\n'));
    expect(windows.unsettled).toEqual(unix.unsettled);

    const said = migrate(changed(ODL, 'LendBook @actionType {', 'LendBook @actionType(\n  # Only on some\n  permission: "can_lend" # books\n) {')).files[ODL]!;
    expect(said).toContain('type LendBook @actionType(roles: ["librarian", "admin"]) # Only on some\n # books\n {\n');

    const alias = changed(LEND, 'by: "actor.id"', 'by: &desk Desk', changed(LEND, '\nsideEffects:', '  - type: recordConsent\n    subject: member\n    evidence: *desk\n\nsideEffects:'));
    expect(migrate(alias).files[LEND]).toContain(`by: "'Desk'"`);
    expect(migrate(alias).files[LEND]).toContain(`evidence: "'Desk'"`);
  });

  it('writes to nothing outside of the pack, whatever leads there', () => {
    for (const file of [LEND, 'permissions/field-permissions.yaml', 'pack.yaml']) {
      const root = onDisk({ library: OLD, other: { 'shared.yaml': OLD[file]! } });
      rmSync(join(root, 'library', file));
      symlinkSync(join(root, 'other/shared.yaml'), join(root, 'library', file));
      expect(() => migratePack(join(root, 'library')), file).toThrow(`"${file}" is outside of the pack.`);
    }
  });

  it('names what another pack seeds, and leaves its own names where both have one', () => {
    const more: Files = {
      'pack.yaml': 'name: more\nseed:\n  - s.yaml\n',
      's.yaml': 'objects:\n  - { type: Member, ref: x, fields: { name: X } }\n  - { type: Member, ref: Ada L., fields: { name: Y } }\n',
    };
    const { files, unsettled } = migrate(OLD, { more });
    expect(files['seeds/books.yaml']).toContain('from: "more:x"\n    to: Ada-L.\n');
    expect(about(unsettled, /seeds/)).toEqual([expect.stringMatching(/"x" is in the seeds of the pack "more".*only if that pack was loaded first/)]);
  });

  it('takes the version and namespace from the schema if pack.yaml has none', () => {
    const { files } = migrate(changed('pack.yaml', 'version: 1.2.0\nnamespace: example.library\n', ''));
    expect(files['pack.yaml']).toMatch(/version: 1\.2\.0\nnamespace: example\.library\n/);
  });

  it('asks nothing of a pack that has no types', () => {
    const { files, unsettled } = migrate({ 'pack.yaml': 'name: library\nversion: 1.0.0\nnamespace: a\nschema:\n  - a.odl\n', 'a.odl': 'scalar Date\n' });
    expect([unsettled, files['pack.yaml'], files['a.odl']]).toEqual([[], 'format: 1\nname: library\nversion: 1.0.0\nnamespace: a\nschema:\n  - a.odl\ndataSubjects: {}\n', '']);
  });
});
