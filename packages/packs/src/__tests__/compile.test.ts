import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { compilePacks, findPacks } from '../index.js';
import { PackError } from '../problems.js';
import type { Problem } from '../problems.js';
import { BRANCHES, LIBRARY, onDisk } from './packs-on-disk.js';
import type { Files } from './packs-on-disk.js';

const load = (packs: Record<string, Files>, names?: string[]) => compilePacks(findPacks({ dirs: [onDisk(packs)], names }));

function problemsOf(run: () => unknown): readonly Problem[] {
  try {
    run();
  } catch (err) {
    if (err instanceof PackError) return err.problems;
    throw err;
  }
  return [];
}

function without(files: Files, file: string): Files {
  const { [file]: _gone, ...others } = files;
  return others;
}

/** The library with one text replaced in one file. */
function changed(files: Files, file: string, from: string, to: string): Files {
  const parts = files[file]!.split(from);
  if (parts.length < 2) throw new Error(`"${from}" is not in ${file}`);
  return { ...files, [file]: `${parts[0]}${to}${parts.slice(1).join(from)}` };
}

const HEADER = 'model\n  schema 1.1\n\ntype user\n';

describe('compiling packs', () => {
  it('gives everything that the packs say, as one', () => {
    const { packs, schema, manifests, access, permissionRules, fieldPermissions, seeds, rules } = load({ library: LIBRARY, branches: BRANCHES });
    expect(packs.map((p) => [p.name, p.version, p.namespace, p.types.objectTypes])).toEqual([
      ['branches', '0.1.0', 'example.branches', 1], ['library', '1.2.0', 'example.library', 2],
    ]);
    expect(schema.objectTypes.map((t) => t.name)).toEqual(['Branch', 'Book', 'Member']);
    expect(manifests.get('Lend')?.effects).toHaveLength(2);
    expect(permissionRules).toBe(`${BRANCHES['permissions/branches.fga']}${LIBRARY['permissions/library.fga']!.replace(HEADER, '')}`);
    expect([...access]).toEqual([['Lend', { objects: [
      { param: 'book', type: 'book', permission: 'can_lend', required: true }, { param: 'member', type: 'member', permission: 'viewer', required: true },
    ] }]]);
    expect(fieldPermissions).toEqual([{ objectType: 'Member', alwaysVisible: ['id', 'name'], fieldsByRole: { librarian: ['email'] } }]);
    expect(seeds).toEqual([{ packName: 'library', objects: expect.any(Array), links: [{ type: 'BorrowedBy', from: 'library:dune', to: 'library:ada' }] }]);
    expect(rules.map((r) => r.expression)).toEqual(['size(this.title) > 0', "book.status == 'IN'"]);
  });

  it('puts the core pack first, and the others in order', () => {
    const core = { 'pack.yaml': 'format: 1\nname: core\nversion: 1.0.0\nnamespace: openfoundry.core\n' };
    const names = (list?: string[]) => load({ core, branches: BRANCHES, library: LIBRARY }, list).packs.map((p) => p.name);
    expect(names()).toEqual(['core', 'branches', 'library']);
    expect(names(['library', 'branches'])).toEqual(['core', 'library', 'branches']);
    expect(names(['library'])).toEqual(['core', 'library']);
  });

  const inLibrary = (file: string, from: string, to: string) => ({ library: changed(LIBRARY, file, from, to) });
  const odl = 'schema/library.odl';
  it.each<[string, Record<string, Files>, string, number | undefined, RegExp]>([
    ['a file that is not there', { library: without(LIBRARY, 'actions/lend.yaml') }, 'library/pack.yaml', 8, /"actions\/lend\.yaml" is not there/],
    ['a file that pack.yaml does not list', { library: { ...LIBRARY, 'actions/more/return.yaml': 'x' } }, 'library/actions/more/return.yaml', undefined, /not listed in pack\.yaml/],
    ['a file listed as the wrong thing', inLibrary('pack.yaml', 'permissions/library.fga', 'permissions/fields.yaml'), 'library/pack.yaml', 10, /\.fga/],
    ['a type defined twice in one pack', inLibrary(odl, 'type Member @objectType {', 'type Book @objectType {\n  id: ID! @primary\n}\ntype Member @objectType {'), `library/${odl}`, 11, /"Book" is defined twice.*library\.odl:5/],
    ['a type defined in two packs', { library: LIBRARY, branches: changed(BRANCHES, 'schema/branches.odl', 'type Branch @', 'enum BookStatus { A }\ntype Branch @') }, `library/${odl}`, 1, /"BookStatus" is defined twice.*branches\.odl:1/],
    ['a name that no pack may use', inLibrary(odl, 'enum BookStatus {', 'enum User { A }\nenum BookStatus {'), `library/${odl}`, 1, /"User" is a name of the platform/],
    ['a type that does not exist', inLibrary(odl, 'status: BookStatus!', 'status: BookState!'), `library/${odl}`, 8, /There is no type "BookState"/],
    ['a link type that does not exist', inLibrary(odl, '(type: "BorrowedBy"', '(type: "BorowedBy"'), `library/${odl}`, 9, /There is no type "BorowedBy"/],
    ['an end of a link that does not exist', inLibrary(odl, 'to: "Member"', 'to: "Membre"'), `library/${odl}`, 16, /There is no type "Membre"/],
    ['the type of a pack that it does not depend on', { library: LIBRARY, branches: changed(BRANCHES, 'pack.yaml', 'dependencies:\n  example.library: ">=1.2.0"\n', '') }, 'branches/schema/branches.odl', 4, /"Book" belongs to the pack "library".*example\.library/],
    ['what the validator refuses', inLibrary(odl, 'note: String', 'note: ID! @primary'), `library/${odl}`, 16, /primary/i],
    ['a dependency that is not loaded', { branches: BRANCHES }, 'branches/pack.yaml', 6, /needs "example\.library"/],
    ['a dependency that is too old', { library: changed(LIBRARY, 'pack.yaml', '1.2.0', '1.1.9'), branches: BRANCHES }, 'branches/pack.yaml', 6, /1\.1\.9/],
    ['an action without a manifest', { library: without(changed(LIBRARY, 'pack.yaml', 'actions:\n  - actions/lend.yaml\n', ''), 'actions/lend.yaml') }, `library/${odl}`, 20, /"Lend" has no manifest/],
    ['a manifest for no action', inLibrary('actions/lend.yaml', 'action: Lend', 'action: Lent'), 'library/actions/lend.yaml', 1, /no action type "Lent"/],
    ['two manifests for one action', { library: { ...changed(LIBRARY, 'pack.yaml', '  - actions/lend.yaml\n', '  - actions/lend.yaml\n  - actions/lend2.yaml\n'), 'actions/lend2.yaml': LIBRARY['actions/lend.yaml']! } }, 'library/actions/lend2.yaml', 1, /"Lend" has a manifest already/],
    ['an effect on a link type that does not exist', inLibrary('actions/lend.yaml', 'linkType: BorrowedBy', 'linkType: LentTo'), 'library/actions/lend.yaml', 11, /LentTo/],
    ['a rule that cannot be compiled', inLibrary('actions/lend.yaml', "book.status == 'IN'", 'book.status =='), 'library/actions/lend.yaml', 3, /Syntax error/i],
    ['a constraint that cannot be compiled', inLibrary(odl, 'size(this.title) > 0', 'size(this.title) >'), `library/${odl}`, 7, /Syntax error/i],
    ['a rule about a field that does not exist', inLibrary('actions/lend.yaml', "book.status == 'IN'", "book.state == 'IN'"), 'library/actions/lend.yaml', 3, /^Lend, precondition 1: .*Book has no field "state"/],
    ['a rule that can never hold', inLibrary('actions/lend.yaml', "book.status == 'IN'", "book.status == 'INN'"), 'library/actions/lend.yaml', 3, /"INN" is not a value of BookStatus/],
    ['a constraint that follows a link', inLibrary(odl, 'size(this.title) > 0', 'this.borrower == null'), `library/${odl}`, 7, /this\.borrower is a link/],
    ['a value without its quotes', inLibrary('actions/lend.yaml', `status: "'OUT'"`, 'status: OUT'), 'library/actions/lend.yaml', 9, /^"OUT" is not a name here/],
    ['a restricted field that is copied to where everybody sees it', inLibrary('actions/lend.yaml', '    to: member\n', '    to: member\n    properties: { note: member.email }\n'), 'library/actions/lend.yaml', 14, /member\.email gives away email of a Member.*"note" of a BorrowedBy/],
    ['a condition that is no question', inLibrary('actions/lend.yaml', '    target: book\n', '    target: book\n    condition: book.title\n'), 'library/actions/lend.yaml', 8, /yes or no, and book\.title is a String/],
    ['permission rules that cannot be read', inLibrary('permissions/library.fga', 'define can_lend: viewer', 'define can_lend: viewr'), 'library/permissions/library.fga', 9, /viewr/],
    ['permission rules for no type', inLibrary('permissions/library.fga', 'type member', 'type membre'), 'library/permissions/library.fga', 11, /no object type for "membre"/],
    ['permission rules for the type of another pack', { library: LIBRARY, branches: changed(BRANCHES, 'permissions/branches.fga', 'type branch\n', 'type book\n  relations\n    define viewer: [user]\ntype branch\n') }, 'branches/permissions/branches.fga', 6, /"book" belongs to the pack "library"/],
    ['a type with more behind it', inLibrary('permissions/library.fga', 'type member', 'type member extra'), 'library/permissions/library.fga', 11, /Cannot read "type member extra"/],
    ['a rule before any type', inLibrary('permissions/library.fga', 'type user\n', 'define viewer: [user]\ntype user\n'), 'library/permissions/library.fga', 4, /belongs to no type/],
    ['relations of the user', inLibrary('permissions/library.fga', 'type user\n', 'type user\n  relations\n    define boss: [user]\n'), 'library/permissions/library.fga', 5, /"user" cannot have relations/],
    ['a field of a type that is an action', inLibrary(odl, 'email: String', 'email: Lend'), `library/${odl}`, 14, /"Lend"/],
    ['a field of a type that is a link', inLibrary(odl, 'email: String', 'email: BorrowedBy'), `library/${odl}`, 14, /"BorrowedBy"/],
    ['a link field of the wrong type', inLibrary(odl, 'borrower: Member @link', 'borrower: Book @link'), `library/${odl}`, 9, /must be of the type "Member", as/],
    ['a stored list of objects', inLibrary(odl, 'email: String', 'email: String\n  friends: [Member!]'), `library/${odl}`, 15, /"friends" cannot be a list.*@link/],
    ['one link itself, which paths would take for the object', inLibrary(odl, 'borrower: Member @link', 'borrower: BorrowedBy @link'), `library/${odl}`, 9, /"Book.borrower" must be of the type "Member"/],
    ['one object where there can be several', inLibrary(odl, 'email: String', 'email: String\n  loan: Book @link(type: "BorrowedBy", direction: INBOUND)'), `library/${odl}`, 15, /"Member.loan" must be a list/],
    ['an object that must be there, though its link need not', inLibrary(odl, 'borrower: Member @link', 'borrower: Member! @link'), `library/${odl}`, 9, /"Book.borrower" cannot be required/],
    ['a count of a type that is no link type', inLibrary(odl, 'email: String', 'email: String\n  n: Int @computed(fn: "countLinks", args: { type: "Book" })'), `library/${odl}`, 15, /"Member.n".*no link type "Book"/],
    ['a count of links that do not touch the type', { library: changed(changed(LIBRARY, odl, 'type Lend', 'type Shelf @objectType {\n  id: ID! @primary\n  n: Int @computed(fn: "countLinks", args: { type: "BorrowedBy" })\n}\ntype Lend'), 'permissions/library.fga', 'type member', 'type shelf\n  relations\n    define viewer: [user]\n\ntype member') }, `library/${odl}`, 22, /"BorrowedBy" does not start or end at "Shelf"/],
    ['a count from the wrong end', inLibrary(odl, 'email: String', 'email: String\n  n: Int @computed(fn: "countLinks", args: { type: "BorrowedBy", direction: OUTBOUND })'), `library/${odl}`, 15, /"Member.n".*INBOUND/],
    ['a count of links from a type to itself, without a direction', { library: changed(changed(LIBRARY, odl, 'type Lend', 'type FriendOf @linkType(from: "Member", to: "Member", cardinality: MANY_TO_MANY) {\n  id: ID! @primary\n}\ntype Lend'), odl, 'email: String', 'email: String\n  n: Int @computed(fn: "countLinks", args: { type: "FriendOf" })') }, `library/${odl}`, 15, /"Member.n".*"direction"/],
    ['a default that the enum does not have', inLibrary(odl, 'status: BookStatus!', 'status: BookStatus! @default(value: LOST)'), `library/${odl}`, 8, /"Book.status".*LOST.*IN, OUT/],
    ['a default for an object', inLibrary(odl, 'status: BookStatus!', 'status: BookStatus!\n  friend: Member @default(value: ADA)'), `library/${odl}`, 9, /"Book.friend" cannot have a default/],
    ['a role with no name', inLibrary('permissions/fields.yaml', 'librarian:', '"":'), 'library/permissions/fields.yaml', 4, /must be the name of a role/],
    ['a user declared twice in one file', inLibrary('permissions/library.fga', 'type user\n', 'type user\ntype user\n'), 'library/permissions/library.fga', 5, /"user" is declared twice/],
    ['a folder listed as a file', { library: { ...without(LIBRARY, 'actions/lend.yaml'), 'actions/lend.yaml/x.txt': '' } }, 'library/pack.yaml', 8, /"actions\/lend\.yaml" is not a file/],
    ['field permissions for no type', inLibrary('permissions/fields.yaml', 'Member', 'Membre'), 'library/permissions/fields.yaml', 1, /no type "Membre"/],
    ['field permissions for no field', inLibrary('permissions/fields.yaml', '[email]', '[e-mail]'), 'library/permissions/fields.yaml', 4, /"Member" has no stored field "e-mail"/],
    ['field permissions given twice', inLibrary('permissions/fields.yaml', '- objectType', '- objectType: Member\n  hidden: [name, email]\n- objectType'), 'library/permissions/fields.yaml', 3, /"Member" twice/],
    ['a seed of no type', inLibrary('seeds/books.yaml', 'type: Member', 'type: Membre'), 'library/seeds/books.yaml', 5, /no object type "Membre"/],
    ['a seed with no such field', inLibrary('seeds/books.yaml', 'title: Dune', 'titel: Dune'), 'library/seeds/books.yaml', 4, /"Book" has no stored field "titel"/],
    ['two seeds with one ref', inLibrary('seeds/books.yaml', '{ name: Ada }\n', '{ name: Ada }\n  - { type: Member, ref: ada, fields: { name: Eve } }\n'), 'library/seeds/books.yaml', 8, /"ada" twice/],
    ['a seeded link of no type', inLibrary('seeds/books.yaml', 'type: BorrowedBy', 'type: LentTo'), 'library/seeds/books.yaml', 9, /no link type "LentTo"/],
  ])('refuses %s, and says where', (_name, packs, file, line, message) => {
    const problems = problemsOf(() => load(packs));
    expect(problems).toHaveLength(1);
    expect(problems[0]!.message).toMatch(message);
    expect([problems[0]!.file, problems[0]!.line]).toEqual([file, line]);
  });

  it('takes any later version of a dependency', () => {
    for (const version of ['1.2.0', '1.10.0', '2.0.0']) {
      expect(load({ library: changed(LIBRARY, 'pack.yaml', '1.2.0', version), branches: BRANCHES }).packs).toHaveLength(2);
    }
  });

  describe('keeps one pack out of another', () => {
    const adding = (key: string, file: string, text: string, from = BRANCHES) => (
      { library: LIBRARY, branches: { ...from, 'pack.yaml': `${from['pack.yaml']}${key}:\n  - ${file}\n`, [file]: text } }
    );
    const only = (packs: Record<string, Files>): string => {
      const problems = problemsOf(() => load(packs));
      expect(problems).toHaveLength(1);
      return `${problems[0]!.file}:${problems[0]!.line} ${problems[0]!.message}`;
    };

    it('for the manifest of its action', () => {
      const library = without(changed(LIBRARY, 'pack.yaml', 'actions:\n  - actions/lend.yaml\n', ''), 'actions/lend.yaml');
      const problems = problemsOf(() => load({ ...adding('actions', 'actions/lend.yaml', LIBRARY['actions/lend.yaml']!), library }));
      expect(problems.map((p) => `${p.file}:${p.line} ${p.message}`)).toEqual([
        'branches/actions/lend.yaml:1 This pack has no action type "Lend".',
        `library/${odl}:20 The action type "Lend" has no manifest.`,
      ]);
    });

    it('for the settings of its webhooks, in the address and in headers', () => {
      const hook = (url: string, header = 'x') => `sideEffects:\n  - name: tell\n    type: webhook\n    object: book\n    config:\n      url: "${url}"\n      headers: { Authorization: "${header}" }\n      body: { id: book.id }\n`;
      const library = changed(LIBRARY, 'actions/lend.yaml', '    to: member\n', `    to: member\n${hook('${LIB_WEBHOOK_URL}/lent', '${LIB_WEBHOOK_TOKEN}')}${hook('${LIB_WEBHOOK_URL}/told').replace('sideEffects:\n', '')}`);
      const branches = (url: string, header?: string) => {
        const files = adding('actions', 'actions/close.yaml', `action: Close\n${hook(url, header)}`).branches;
        return { ...files, 'schema/branches.odl': `${files['schema/branches.odl']}type Close @actionType {\n  book: Book! @param(permission: "viewer")\n}\n` };
      };
      expect(load({ library, branches: branches('${BRANCH_WEBHOOK_URL}') }).packs).toHaveLength(2);
      for (const [url, header, name, line] of [['${LIB_WEBHOOK_URL}', 'x', 'LIB_WEBHOOK_URL', 19], ['https://example.org', 'Bearer ${LIB_WEBHOOK_TOKEN}', 'LIB_WEBHOOK_TOKEN', 20]] as const) {
        expect(only({ library, branches: branches(url, header) })).toMatch(new RegExp(`:${line} The packs "branches" and "library" both use the setting "${name}"`));
      }
      expect(problemsOf(() => load({ library, branches: branches('${LIB_WEBHOOK_URL}', '${LIB_WEBHOOK_TOKEN}') })).map((p) => p.line)).toEqual([19, 20]);
    });

    it('for who sees its fields', () => {
      expect(only(adding('fieldPermissions', 'permissions/fields.yaml', '- objectType: Book\n  alwaysVisible: [title, status]\n')))
        .toMatch(/^branches\/permissions\/fields\.yaml:1 This pack has no type "Book"/);
    });

    it('for who may see what belongs to its objects, unless it depends on it', () => {
      const alone: Files = {
        'pack.yaml': 'format: 1\nname: branches\nversion: 0.1.0\nnamespace: example.branches\ndataSubjects: {}\nschema:\n  - schema/a.odl\npermissions:\n  - permissions/a.fga\n',
        'schema/a.odl': 'type Shelf @objectType {\n  id: ID! @primary\n  book: Book @relation(name: "holds")\n}\n',
        'permissions/a.fga': 'type user\n\ntype shelf\n  relations\n    define holds: [book]\n    define viewer: viewer from holds\n',
      };
      expect(problemsOf(() => load({ library: LIBRARY, branches: alone })).map((p) => `${p.file}:${p.line} ${p.message}`)).toEqual([
        expect.stringMatching(/^branches\/schema\/a\.odl:3 "Book" belongs to the pack "library"/), expect.stringMatching(/^branches\/permissions\/a\.fga:5 "Book" belongs to the pack "library"/),
      ]);
      const depends = alone['pack.yaml']!.replace('schema:', 'dependencies: { example.library: ">=1.0.0" }\nschema:');
      expect(load({ library: LIBRARY, branches: { ...alone, 'pack.yaml': depends } }).packs).toHaveLength(2);
    });

    it('for seeds and effects on its types, unless it depends on it', () => {
      const alone: Files = {
        'pack.yaml': 'format: 1\nname: branches\nversion: 0.1.0\nnamespace: example.branches\ndataSubjects: {}\nschema:\n  - schema/a.odl\nactions:\n  - actions/buy.yaml\n',
        'schema/a.odl': 'type Buy @actionType(roles: ["buyer"]) {\n  title: String! @param\n}\n',
        'actions/buy.yaml': 'action: Buy\neffects:\n  - type: createObject\n    objectType: Book\n    properties: { title: title }\n',
      };
      expect(only({ library: LIBRARY, branches: alone })).toMatch(/^branches\/actions\/buy\.yaml:4 "Book" belongs to the pack "library"/);
      const seeds = adding('seeds', 'seeds/a.yaml', 'objects:\n  - type: Book\n    ref: emma\n    fields: { title: Emma, status: IN }\n');
      expect(load(seeds).seeds).toHaveLength(2);
      const seedsOnly = { 'pack.yaml': 'format: 1\nname: branches\nversion: 0.1.0\nnamespace: example.branches\nseeds:\n  - seeds/a.yaml\n', 'seeds/a.yaml': seeds.branches['seeds/a.yaml']! };
      expect(only({ library: LIBRARY, branches: seedsOnly })).toMatch(/^branches\/seeds\/a\.yaml:2 "Book" belongs to the pack "library"/);
    });
  });

  it('reports the problems of all files at once', () => {
    const library = changed(changed(LIBRARY, odl, '@constraint', '@constrain'), 'actions/lend.yaml', 'effects', 'efects');
    const problems = problemsOf(() => load({ library, branches: changed(BRANCHES, 'pack.yaml', 'version: 0.1.0', 'version: one') }));
    expect(problems.map((p) => p.file)).toEqual(['branches/pack.yaml', `library/${odl}`, 'library/actions/lend.yaml']);
  });

  it('gives permission rules in one form, however they are written', () => {
    const clean = LIBRARY['permissions/library.fga']!;
    const messy = clean.replaceAll('  ', '\t').replace('type member', ' type member # who borrows').replace('define viewer:', 'define  viewer :').replace('[user]', '[ user ]').replaceAll('\n', '\r\n');
    expect(messy).not.toBe(clean);
    expect(load({ library: { ...LIBRARY, 'permissions/library.fga': messy } }).permissionRules).toBe(clean);
    // A file need not declare the user, and may hold nothing but a note.
    expect(load({ library: { ...LIBRARY, 'permissions/library.fga': clean.replace('type user\n\n', '') } }).permissionRules).toBe(clean);
    const note = { ...changed(LIBRARY, 'pack.yaml', 'permissions:\n', 'permissions:\n  - permissions/a.fga\n'), 'permissions/a.fga': '# nothing yet\n' };
    expect(load({ library: note }).permissionRules).toBe(clean);
  });

  describe('who may run an action', () => {
    const lend = 'type Lend @actionType {\n  book: Book! @param(permission: "can_lend")\n  member: Member! @param(permission: "viewer")\n}\n';
    const withAction = (text: string) => load(inLibrary(odl, lend, `${text}\n`));
    const refused = (text: string): string[] => problemsOf(() => withAction(text)).map((p) => `${p.file}:${p.line} ${p.message}`);
    const book = 'book: Book! @param(permission: "can_lend")';
    const member = 'member: Member! @param(permission: "viewer")';

    it.each([
      ['an object without a permission', `${book}\n  member: Member! @param`, 22, /"member" is a Member, so say what the caller needs on it: @param\(permission: "\.\.\."\)\. Its rules have: viewer\./],
      ['an optional one', `${book}\n  ${member}\n  other: Member @param`, 23, /"other" is a Member/],
      ['a list of them', `${book}\n  ${member}\n  others: [Member!] @param`, 23, /"others" is a Member/],
      ['a permission that does not exist', `book: Book! @param(permission: "can_lent")\n  ${member}`, 21, /"book" has no permission "can_lent".*Its rules have: viewer, can_lend\./s],
      ['a permission of another type', `${book}\n  member: Member! @param(permission: "can_lend")`, 22, /"member" has no permission "can_lend"/],
      ['the word none', `${book}\n  member: Member! @param(permission: "none")`, 22, /"member" has no permission "none"/],
      ['a permission on what is no object', `${book}\n  ${member}\n  note: String @param(permission: "viewer")`, 23, /"note" is no object/],
      ['a permission on an enum', `${book}\n  ${member}\n  status: BookStatus @param(permission: "viewer")`, 23, /"status" is no object/],
      ['a list that can hold nothing', `${book}\n  ${member}\n  others: [Member] @param(permission: "viewer")`, 23, /"others" must be \[Member!\]/],
    ])('refuses %s', (_name, params, line, message) => {
      const problems = refused(`type Lend @actionType {\n  ${params}\n}`);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(message);
      expect(problems[0]).toMatch(new RegExp(`^library/${odl}:${line} `));
    });

    it('says nothing about it as long as a type is missing', () => {
      expect(refused(`type Lend @actionType {\n  book: Boook! @param(permission: "can_lend")\n  ${member}\n}`)).toEqual([expect.stringMatching(/There is no type "Boook"/)]);
    });

    it('refuses an object relation as a permission', () => {
      const library = changed(changed(LIBRARY, 'permissions/library.fga', '    define can_lend: viewer\n', '    define can_lend: viewer\n    define owner: [member]\n'), odl, '"can_lend"', '"owner"');
      library[odl] = library[odl]!.replace('OUTBOUND)', 'OUTBOUND) @relation(name: "owner")');
      expect(problemsOf(() => load({ library })).map((p) => p.message)).toEqual([expect.stringMatching(/"book" has no permission "owner"/)]);
    });

    it('asks for roles where no object has to be given', () => {
      // The manifest of the library needs its two objects, so another action is added.
      const adding = (head: string, params: string) => problemsOf(() => load({ library: {
        ...changed(changed(LIBRARY, 'pack.yaml', '  - actions/lend.yaml\n', '  - actions/lend.yaml\n  - actions/buy.yaml\n'), odl, 'type Lend', `type Buy ${head} {\n  ${params}\n}\ntype Lend`),
        'actions/buy.yaml': 'action: Buy\n',
      } })).map((p) => `${p.line} ${p.message}`);
      const says = [expect.stringMatching(/^20 "Buy" can be run without an object, so say who may run it: @actionType\(roles: \["\.\.\."\]\)\./)];
      expect(adding('@actionType', 'title: String! @param')).toEqual(says);
      expect(adding('@actionType', 'book: Book @param(permission: "viewer")')).toEqual(says);
      expect(adding('@actionType', 'books: [Book!] @param(permission: "viewer")')).toEqual(says);
      expect(adding('@actionType', 'books: [Book!]! @param(permission: "viewer")')).toEqual([]);
      expect(adding('@actionType(roles: ["buyer"])', 'title: String! @param')).toEqual([]);
      expect(adding('@actionType(roles: ["buyer"])', 'book: Book @param(permission: "viewer")')).toEqual([]);
    });

    it('gives the roles and every object to the gateway', () => {
      const { access } = withAction(`type Lend @actionType(roles: ["librarian", "Chief Librarian"]) {\n  ${book}\n  ${member}\n  others: [Member!] @param(permission: "viewer")\n  note: String @param\n}`);
      expect(access.get('Lend')).toEqual({ roles: ['librarian', 'Chief Librarian'], objects: [
        { param: 'book', type: 'book', permission: 'can_lend', required: true },
        { param: 'member', type: 'member', permission: 'viewer', required: true },
        { param: 'others', type: 'member', permission: 'viewer', required: false },
      ] });
    });

    it('needs the permission of another pack where the type is its own', () => {
      const branches = (permission: string) => ({
        ...changed(BRANCHES, 'schema/branches.odl', 'type Branch @', `type Close @actionType {\n  book: Book! @param(permission: "${permission}")\n}\ntype Branch @`),
        'pack.yaml': `${BRANCHES['pack.yaml']}actions:\n  - actions/close.yaml\n`, 'actions/close.yaml': 'action: Close\n',
      });
      expect(problemsOf(() => load({ library: LIBRARY, branches: branches('can_lend') }))).toEqual([]);
      expect(problemsOf(() => load({ library: LIBRARY, branches: branches('can_shut') })).map((p) => `${p.file}:${p.line}`)).toEqual(['branches/schema/branches.odl:2']);
    });
  });

  describe('what stands behind a relation from object to object', () => {
    const RULES = 'permissions/library.fga';
    const field = 'borrower: Member @link(type: "BorrowedBy", direction: OUTBOUND)';
    /** The library, where a book may be seen by its borrower's readers. `books` are further fields of a book, `members` of a member. */
    const related = (borrower: string, books = '', members = '', rules = 'define borrowed_by: [member]') => {
      const pack = changed(changed(LIBRARY, RULES, '    define viewer: [user]\n    define can_lend', `    ${rules}\n    define viewer: [user]\n    define can_lend`), odl, `  ${field}\n`, `  ${borrower}\n${books}`);
      return { library: members ? changed(pack, odl, '  email: String\n', `  email: String\n${members}`) : pack };
    };
    const refused = (...given: Parameters<typeof related>) => problemsOf(() => load(related(...given))).map((p) => `${p.file}:${p.line} ${p.message}`);

    it('is the field that says so: a link, from either end, or a reference', () => {
      expect(load({ library: LIBRARY }).relations).toEqual({});
      expect(load(related(`${field} @relation(name: "borrowed_by")`)).relations).toEqual({ 'book.borrowed_by': { kind: 'link', link: 'BorrowedBy', objectIs: 'from' } });
      expect(load(related(field, '  owner: Member @relation(name: "borrowed_by")\n')).relations).toEqual({ 'book.borrowed_by': { kind: 'reference', field: 'owner' } });
      const reader = changed(LIBRARY, RULES, 'type member\n  relations\n', 'type member\n  relations\n    define has: [book]\n');
      expect(load({ library: changed(reader, odl, '  email: String\n', '  email: String\n  books: [Book!]! @link(type: "BorrowedBy", direction: INBOUND) @relation(name: "has")\n') }).relations)
        .toEqual({ 'member.has': { kind: 'link', link: 'BorrowedBy', objectIs: 'to' } });
    });

    it.each<[string, Parameters<typeof related>, RegExp]>([
      ['no field', [field], /^library\/permissions\/library\.fga:8 Nothing says which field of a Book stands behind "borrowed_by"\. Write @relation\(name: "borrowed_by"\) on the field that leads to its Member\.$/],
      ['two fields', [`${field} @relation(name: "borrowed_by")`, '  owner: Member @relation(name: "borrowed_by")\n'], /^library\/schema\/library\.odl:10 "borrower" stands behind "borrowed_by" already\.$/],
      ['a relation that the rules lack', [`${field} @relation(name: "borrowed_by")`, '  owner: Member @relation(name: "owned_by")\n'], /library\.odl:10 The rules of "book" have no relation "owned_by" to another object\. They have: borrowed_by\.$/],
      ['a permission of users', [`${field} @relation(name: "borrowed_by")`, '  owner: Member @relation(name: "viewer")\n'], /library\.odl:10 The rules of "book" have no relation "viewer" to another object/],
      ['a field that leads to another type', ['other: Book @relation(name: "borrowed_by")'], /library\.odl:9 "borrowed_by" leads to a Member, and "other" to a Book\.$/],
      ['a field that is no object', [field, '  note: String @relation(name: "borrowed_by")\n'], /library\.odl:10 "note" leads to no object, so it cannot stand behind a relation\.$/],
      ['links that are over', ['borrower: Member @link(type: "BorrowedBy", direction: OUTBOUND, history: true) @relation(name: "borrowed_by")'], /library\.odl:9 "borrower" also gives links that are over, which would still give access\. Use a field without "history"\.$/],
    ])('refuses %s', (_name, given, message) => {
      expect(refused(...given)).toEqual([expect.stringMatching(message)]);
    });

    it('is refused on the fields of links and actions', () => {
      expect(problemsOf(() => load(inLibrary(odl, '  note: String\n', '  note: String @relation(name: "x")\n'))).map((p) => p.message)).toEqual([expect.stringMatching(/"@relation" is not known here/)]);
    });
  });

  describe('the people whose consent counts', () => {
    const PACK = 'pack.yaml';
    /** The library, with this in pack.yaml in place of `dataSubjects: {}`, and this at the end of the link type. */
    const library = (subjects: string, about = ', aboutSubject: OPTIONAL') => changed(
      changed(LIBRARY, PACK, 'dataSubjects: {}\n', subjects), odl, 'cardinality: MANY_TO_ONE)', `cardinality: MANY_TO_ONE${about})`,
    );
    const MEMBER = 'dataSubjects:\n  Member:\n    purpose: LENDING\n';
    const refused = (...packs: Files[]) => problemsOf(() => load({ library: packs[0]!, ...(packs[1] ? { branches: packs[1] } : {}) })).map((p) => `${p.file}:${p.line} ${p.message}`);

    it('are types, each with what their consent is for', () => {
      const none = load({ library: LIBRARY });
      expect([[...none.dataSubjects], none.consentPurposes]).toEqual([[], []]);
      const some = load({ library: library(`${MEMBER}    exemption: viewer\nconsentPurposes: [RESEARCH, LENDING]\n`) });
      expect([...some.dataSubjects]).toEqual([['Member', { purpose: 'LENDING', exemption: 'viewer' }]]);
      expect(some.consentPurposes).toEqual(['LENDING', 'RESEARCH']);
    });

    it.each(['care.direct', 'urn:bank:kyc', '1234', 'Know your customer', 'Soin_é'])('can have the purpose %j, under which consent may be recorded already', (purpose) => {
      const { dataSubjects } = load({ library: library(`dataSubjects:\n  Member:\n    purpose: "${purpose}"\n`) });
      expect(dataSubjects.get('Member')).toEqual({ purpose });
    });

    it('have to be named by every pack with a schema, also if there are none', () => {
      expect(refused(library('', ''))).toEqual([expect.stringMatching(/^library\/pack\.yaml:1 The file needs "dataSubjects", the types that are people whose consent counts, or \{\} for nobody\.$/)]);
      expect(load({ library: LIBRARY, branches: { 'pack.yaml': 'format: 1\nname: branches\nversion: 0.1.0\nnamespace: example.branches\n' } }).packs).toHaveLength(2);
    });

    it.each<[string, string, RegExp]>([
      ['a type that does not exist', 'dataSubjects:\n  Membr:\n    purpose: LENDING\n', /pack\.yaml:17 There is no object type "Membr"\.$/],
      ['a link type', 'dataSubjects:\n  BorrowedBy:\n    purpose: LENDING\n', /pack\.yaml:17 There is no object type "BorrowedBy"\.$/],
      ['an exemption that is no permission', `${MEMBER}    exemption: reader\n`, /pack\.yaml:18 The rules of "member" have no permission "reader"\. They have: viewer\.$/],
      ['emergency access that is no permission', `${MEMBER}    emergencyAccess: reader\n`, /pack\.yaml:18 The rules of "member" have no permission "reader"/],
      ['a purpose of spaces', 'dataSubjects:\n  Member:\n    purpose: "  "\n', /pack\.yaml:17 "dataSubjects\.Member\.purpose" must be a text without spaces around it/],
      ['a purpose with a control character', 'dataSubjects:\n  Member:\n    purpose: "A\\x85B"\n', /pack\.yaml:17 "dataSubjects\.Member\.purpose" must be a text without spaces around it/],
      ['a purpose with a space behind it', 'dataSubjects:\n  Member:\n    purpose: "KYC "\n', /pack\.yaml:17 "dataSubjects\.Member\.purpose" must be a text without spaces around it/],
      ['no purpose', 'dataSubjects:\n  Member: {}\n', /pack\.yaml:16 "dataSubjects\.Member" needs "purpose"\.$/],
      ['a purpose twice', `${MEMBER}consentPurposes: [RESEARCH, RESEARCH]\n`, /pack\.yaml:18 "consentPurposes" names the same thing twice\.$/],
    ])('are not %s', (_name, subjects, message) => {
      expect(refused(library(subjects, message.source.includes('Member') || message.source.includes('member') || message.source.includes('consentPurposes') ? undefined : ''))).toEqual([expect.stringMatching(message)]);
    });

    it('are named by the pack that has the type', () => {
      const branches = changed(BRANCHES, PACK, 'dataSubjects: {}\n', 'dataSubjects:\n  Member:\n    purpose: LENDING\n');
      expect(refused(LIBRARY, branches)).toEqual([expect.stringMatching(/^branches\/pack\.yaml:13 "Member" belongs to the pack "library", which says whether its consent counts\.$/)]);
    });

    it('need every link type at one end of which they are to say whether the other end is about them', () => {
      expect(refused(library(MEMBER, ''))).toEqual([expect.stringMatching(/library\.odl:16 "BorrowedBy" leads from a Book to a Member, and the consent of a Member counts\. Say whether the Book is a record about the Member: aboutSubject: NONE, OPTIONAL or REQUIRED\.$/)]);
      expect(refused(library(MEMBER, ', aboutSubject: SOMETIMES'))).toEqual([expect.stringMatching(/"aboutSubject" must be one of: NONE, OPTIONAL, REQUIRED\.$/)]);
      const { schema } = load({ library: library(MEMBER, ', aboutSubject: REQUIRED') });
      expect(schema.linkTypes[0]!.directives).toEqual([expect.objectContaining({ kind: 'linkType', aboutSubject: 'REQUIRED' })]);
    });

    it('need nothing said of a link type with none of them, or two', () => {
      const says = /library\.odl:16 "aboutSubject" is only for a link type with somebody whose consent counts at one end, and BorrowedBy has/;
      expect(refused(library('dataSubjects: {}\n'))).toEqual([expect.stringMatching(new RegExp(`${says.source} nobody\\.$`))]);
      const both = `${MEMBER}  Book:\n    purpose: LENDING\n`;
      expect(refused(library(both))).toEqual([expect.stringMatching(new RegExp(`${says.source} one at both\\.$`))]);
      expect(load({ library: library(both, '') }).dataSubjects.size).toBe(2);
    });

    it('count also at the links of another pack', () => {
      const branches = changed(BRANCHES, 'schema/branches.odl', 'type KeptAt', 'type MemberOf @linkType(from: "Member", to: "Branch", cardinality: MANY_TO_ONE) {\n  id: ID! @primary\n}\ntype KeptAt');
      expect(refused(library(MEMBER), branches)).toEqual([expect.stringMatching(/^branches\/schema\/branches\.odl:6 "MemberOf" leads from a Member to a Branch/)]);
    });

    describe('and what a pack says of a refusal', () => {
      const lend = (more: string, packs = library(MEMBER)) => changed(packs, odl, 'member: Member! @param(permission: "viewer")', `member: Member! @param(permission: "viewer", despiteRefusal: true)${more}`);
      const LIST = '  loans: [Book!] @link(type: "BorrowedBy", direction: INBOUND, showWithheld: true)\n';
      const listed = (packs: Files, field = LIST) => changed(packs, odl, '  email: String\n', `  email: String\n${field}`);

      it('is kept', () => {
        const { schema } = load({ library: listed(lend('')) });
        const param = schema.actionTypes[0]!.fields.find((f) => f.name === 'member')!;
        expect(param.directives).toEqual([{ kind: 'param', permission: 'viewer', despiteRefusal: true }]);
        const loans = schema.objectTypes.find((t) => t.name === 'Member')!.fields.find((f) => f.name === 'loans')!;
        expect(loans.directives).toEqual([expect.objectContaining({ kind: 'link', showWithheld: true })]);
      });

      it('goes for a record about somebody, by a link or by a reference', () => {
        const book = (packs: Files) => changed(packs, odl, '@param(permission: "can_lend")', '@param(permission: "can_lend", despiteRefusal: true)');
        expect(refused(book(library(MEMBER)))).toEqual([]);
        expect(refused(book(library(MEMBER, ', aboutSubject: NONE')))).toEqual([`library/${odl}:21 "book" is a Book, which is about nobody whose consent counts, so no refusal can stand in the way.`]);
        const reference = changed(library(MEMBER, ', aboutSubject: NONE'), odl, '  status: BookStatus!\n', '  status: BookStatus!\n  owner: Member\n');
        expect(refused(book(reference))).toEqual([]);
      });

      it('is refused where nobody could refuse', () => {
        const nobody = changed(LIBRARY, odl, 'member: Member! @param(permission: "viewer")', 'member: Member! @param(permission: "viewer", despiteRefusal: true)');
        expect(refused(nobody)).toEqual([`library/${odl}:22 "member" is a Member, which is about nobody whose consent counts, so no refusal can stand in the way.`]);
        expect(refused(lend('\n  note: String @param(despiteRefusal: true)'))).toEqual([`library/${odl}:23 "note" is no object, so no refusal can stand in the way.`]);
        expect(refused(listed(LIBRARY))).toEqual([expect.stringMatching(/"loans" leads to a Book, which is about nobody whose consent counts, so nothing is withheld\.$/)]);
      });

      it('is refused of one object, or of links that are over, where it would tell who somebody is', () => {
        const one = changed(library(MEMBER), odl, 'direction: OUTBOUND)', 'direction: OUTBOUND, showWithheld: true)');
        expect(refused(one)).toEqual([expect.stringMatching(/"borrower" leads to one object, and "showWithheld" is for a list\.$/)]);
        // As a list this could still only hold one.
        const single = changed(listed(library(MEMBER)), odl, 'cardinality: MANY_TO_ONE', 'cardinality: ONE_TO_ONE');
        expect(refused(single)).toEqual([expect.stringMatching(/"loans" can hold one object at most, as BorrowedBy is ONE_TO_ONE, and "showWithheld" is for a list of several\.$/)]);
        const outwards = changed(library(MEMBER), odl, 'borrower: Member @link(type: "BorrowedBy", direction: OUTBOUND)', 'borrower: [Member!] @link(type: "BorrowedBy", direction: OUTBOUND, showWithheld: true)');
        expect(refused(outwards)).toEqual([expect.stringMatching(/"borrower" can hold one object at most, as BorrowedBy is MANY_TO_ONE/)]);
        expect(refused(changed(outwards, odl, 'cardinality: MANY_TO_ONE', 'cardinality: ONE_TO_MANY'))).toEqual([]);
        const past = '  loans: [BorrowedBy!] @link(type: "BorrowedBy", direction: INBOUND, history: true, showWithheld: true)\n';
        expect(refused(listed(library(MEMBER), past))).toEqual([expect.stringMatching(/"loans" gives links, and "showWithheld" is for a list of objects\.$/)]);
      });

      it('lies with the pack whose people they are', () => {
        const theirs = 'type Remind @actionType {\n  member: Member! @param(permission: "viewer", despiteRefusal: true)\n}\n';
        const branches = {
          ...changed(changed(BRANCHES, PACK, 'dataSubjects: {}\n', 'dataSubjects: {}\nactions:\n  - actions/remind.yaml\n'), 'schema/branches.odl', 'type KeptAt', `${theirs}type KeptAt`),
          'actions/remind.yaml': 'action: Remind\neffects:\n  - type: updateObject\n    target: member\n    set: { email: null }\n',
        };
        expect(refused(library(MEMBER), branches)).toEqual([expect.stringMatching(/^branches\/schema\/branches\.odl:\d+ "member" is about a Member, and only the pack "library" can say that an action goes on despite the refusal of one\.$/)]);
      });
    });

    describe('in an action that records it', () => {
      /** Makes a member, and records the consent of `subject` for `purpose`. */
      const joining = (purpose: string, subject = 'member') => ({
        ...changed(changed(library(MEMBER), PACK, '  - actions/lend.yaml\n', '  - actions/lend.yaml\n  - actions/join.yaml\n'), odl, 'type Lend', 'type Join @actionType(roles: ["librarian"]) {\n  name: String! @param\n}\ntype Lend'),
        'actions/join.yaml': `action: Join\neffects:\n  - type: createObject\n    objectType: Member\n    properties: { name: params.name }\n  - type: createObject\n    objectType: Book\n    properties: { title: params.name, status: "'IN'" }\n  - type: recordConsent\n    subject: ${subject}\n    purpose: ${purpose}\n    decision: GRANT\n`,
      });

      it('can be recorded for what the packs name', () => {
        expect(refused(joining('LENDING'))).toEqual([]);
        expect(refused(changed(joining('RESEARCH'), PACK, MEMBER, `${MEMBER}consentPurposes: [RESEARCH]\n`))).toEqual([]);
        expect(refused(joining('LENDNG'))).toEqual([expect.stringMatching(/join\.yaml:11 The packs name no purpose "LENDNG"\. They name: LENDING\.$/)]);
      });

      it('is that of somebody whose consent counts', () => {
        expect(refused(joining('LENDING', 'book'))).toEqual([expect.stringMatching(/join\.yaml:10 book is a Book, and nobody asks for the consent of one\. Name the type under "dataSubjects" in pack\.yaml\.$/)]);
      });
    });
  });

  it('keeps what it says of counts and of the audit', () => {
    const files = changed(changed(LIBRARY, odl, 'type Book @objectType', 'type Book @objectType(auditReads: true)'), odl, '  email: String\n', '  email: String\n  lent: Int @computed(fn: "countLinks", args: { type: "BorrowedBy" }, operational: true)\n');
    const { objectTypes: [book, member] } = load({ library: files }).schema;
    expect(book!.directives).toEqual([{ kind: 'objectType', auditReads: true }]);
    expect(member!.fields.at(-1)!.directives).toEqual([expect.objectContaining({ kind: 'computed', operational: true })]);
  });

  it('refuses a reference to an object on a link, which no check would follow', () => {
    expect(problemsOf(() => load(inLibrary(odl, '  note: String\n', '  note: String\n  witness: Member\n'))).map((p) => `${p.file}:${p.line} ${p.message}`))
      .toEqual([`library/${odl}:19 "witness" is a Member. The fields of a link cannot refer to objects; use another link.`]);
  });

  describe('seeds', () => {
    const books = 'seeds/books.yaml';
    const said = (packs: Record<string, Files>) => problemsOf(() => load(packs)).map((p) => `${p.file}:${p.line} ${p.message}`);
    /** The branches, with these seeds. */
    const branches = (text: string, more = ''): Files => ({
      ...changed(changed(BRANCHES, 'pack.yaml', 'dataSubjects: {}\n', 'dataSubjects: {}\nseeds:\n  - seeds/a.yaml\n'), 'schema/branches.odl', '  name: String!\n', `  name: String!\n${more}`),
      'seeds/a.yaml': text,
    });
    const TOWN = 'objects:\n  - { type: Branch, ref: town, fields: { name: Town } }\n';

    it('name each other, also from one pack to another that it depends on', () => {
      const town = 'objects:\n  - { type: Branch, ref: town, fields: { name: Town, first: "library:dune" } }\nlinks:\n  - { type: KeptAt, from: "library:dune", to: town }\n';
      const { packs, seeds } = load({ library: LIBRARY, branches: branches(town, '  first: Book\n') });
      // The library comes later in the alphabet, but its books are needed.
      expect([packs.map((p) => p.name), seeds.map((s) => s.packName)]).toEqual([['branches', 'library'], ['library', 'branches']]);
      expect(seeds[1]).toEqual({
        packName: 'branches',
        objects: [{ type: 'Branch', ref: 'branches:town', fields: { name: 'Town', first: 'library:dune' } }],
        links: [{ type: 'KeptAt', from: 'library:dune', to: 'branches:town' }],
      });
    });

    it.each<[string, string, string, RegExp]>([
      ['an object without a ref', '    ref: ada\n', '', /:5 "objects\[1\]" needs "ref"\.$/],
      ['a ref with a space', 'ref: ada', 'ref: "ada l"', /:6 "objects\[1\]\.ref" must begin with a letter or digit, and have only letters, digits, "\.", "_" and "-", at most 128\.$/],
      ['a ref that looks like one of another pack', 'ref: ada', 'ref: "x:ada"', /:6 "objects\[1\]\.ref" must begin with/],
      ['a link to what is not there, such as an ID', 'to: ada', 'to: 0190-7a', /:11 There is no seed "0190-7a" in this pack\. Name the "ref" of a seeded object; an ID cannot stand here\.$/],
      ['a link to the wrong type', 'to: ada', 'to: dune', /:11 "to" of BorrowedBy is a Member, and "dune" a Book\.$/],
      ['a link to a pack that is not there', 'to: ada', 'to: "libary:ada"', /:11 There is no pack "libary"\.$/],
      ['a value of the wrong type', 'title: Dune', 'title: 12', /:4 "title" must be text, in quotes, without the character 0\.$/],
      ['a text that PostgreSQL does not have', 'title: Dune', 'title: "Du\\0ne"', /:4 "title" must be text, in quotes, without the character 0\.$/],
      ['a link that is an object type', 'type: BorrowedBy', 'type: Book', /:9 There is no link type "Book"\.$/],
      ['the pack in front of its own ref', 'to: ada', 'to: "library:ada"', /:11 "library" is this pack\. Write "ada"\.$/],
      ['a value that the enum does not have', 'status: IN', 'status: INN', /:4 "status" must be one of IN, OUT\.$/],
      ['an object without what it needs', 'title: Dune, ', '', /:2 A new Book needs "title"\.$/],
      ['nothing where something must be', 'title: Dune', 'title: null', /:4 "title" must have a value\.$/],
    ])('cannot have %s', (_name, from, to, message) => {
      expect(said({ library: changed(LIBRARY, books, from, to) })).toEqual([expect.stringMatching(message)]);
    });

    it('say whose seed is meant', () => {
      const link = (from: string) => ({ library: LIBRARY, branches: branches(`${TOWN}links:\n  - { type: KeptAt, from: ${from}, to: town }\n`) });
      expect(said(link('dune'))).toEqual([expect.stringMatching(/a\.yaml:4 There is no seed "dune" in this pack\. The pack "library" has one: write "library:dune"\.$/)]);
      expect(said(link('"library:emma"'))).toEqual([expect.stringMatching(/a\.yaml:4 The pack "library" has no seed "emma"\.$/)]);
      const back = changed(LIBRARY, books, 'to: ada', 'to: "branches:town"');
      expect(said({ library: back, branches: branches(TOWN) })).toEqual([expect.stringMatching(/books\.yaml:11 "branches" is not among the dependencies of this pack\.$/)]);
    });

    it('cannot refer to one that is made later', () => {
      const two = (first: string, second: string) => said({ library: LIBRARY, branches: branches(`objects:\n${first}${second}`, '  main: Branch\n') });
      const town = '  - { type: Branch, ref: town, fields: { name: Town } }\n';
      const quay = '  - { type: Branch, ref: quay, fields: { name: Quay, main: town } }\n';
      expect(two(town, quay)).toEqual([]);
      expect(two(quay, town)).toEqual([expect.stringMatching(/a\.yaml:2 "town" is made later\. Move it up\.$/)]);
      expect(two(quay.replace('main: town', 'main: quay'), town)).toEqual([expect.stringMatching(/"quay" is made later/)]);
    });

    it('may leave out what has a default, and hold whatever JSON can', () => {
      const more = '  floors: Int! @default(value: 1)\n  plan: JSON\n  since: Date\n';
      const { seeds } = load({ library: LIBRARY, branches: branches('objects:\n  - { type: Branch, ref: town, fields: { name: Town, plan: [1, { a: b }], since: 2020-01-31 } }\n', more) });
      expect(seeds[1]!.objects[0]!.fields).toEqual({ name: 'Town', plan: [1, { a: 'b' }], since: '2020-01-31' });
    });

    it.each([
      ['Date', '2026-02-30', 'must be a day such as "2026-01-31"'],
      ['DateTime', 'rubbish', 'must be a time such as "2026-01-31T10:00:00Z"'],
      ['Duration', 'rubbish', 'must be a duration such as PT2H or P1DT12H'],
      ['Int', '4294967296', 'must be a whole number of at most 32 bits'],
      ['URI', 'rubbish', 'must be a URI such as "https://example.org"'],
      ['JSON', '{ a: [{ b: "x\\0" }] }', 'has a text with the character 0, which PostgreSQL cannot hold'],
    ])('cannot give a field of type %s the value %s, which could not be written', (type, value, message) => {
      const packs = { library: LIBRARY, branches: branches(`objects:\n  - { type: Branch, ref: town, fields: { name: Town, extra: ${value} } }\n`, `  extra: ${type}\n`) };
      expect(said(packs)).toEqual([`branches/seeds/a.yaml:2 "extra" ${message}.`]);
    });

    it('say nothing of a value whose type does not exist', () => {
      const packs = { library: LIBRARY, branches: branches('objects:\n  - { type: Branch, ref: town, fields: { name: Town, extra: rubbish } }\n', '  extra: __proto__\n') };
      expect(said(packs)).toEqual([expect.stringMatching(/branches\.odl:\d+ .*__proto__/)]);
    });

    it('of packs that depend on each other cannot refer to each other, whichever comes first', () => {
      const library = changed(LIBRARY, 'pack.yaml', 'schema:', 'dependencies:\n  example.branches: ">=0.1.0"\nschema:');
      const link = `${TOWN}links:\n  - { type: KeptAt, from: "library:dune", to: town }\n`;
      expect(said({ library, branches: branches(TOWN) })).toEqual([]);
      for (const [a, b] of [['a', 'b'], ['b', 'a']] as const) {
        expect(said({ [a]: library, [b]: branches(link) }), a).toEqual([
          expect.stringMatching(/a\.yaml:4 The packs "branches" and "library" depend on each other, so the seeds of one cannot refer to those of the other\.$/),
        ]);
      }
    });

    it('cannot put a bare text into a JSON field', () => {
      const packs = { library: LIBRARY, branches: branches('objects:\n  - { type: Branch, ref: town, fields: { name: Town, plan: big } }\n', '  plan: JSON\n') };
      expect(said(packs)).toEqual([expect.stringMatching(/a\.yaml:2 "plan" is JSON, and cannot be a text by itself\.$/)]);
    });

    it('are checked over all files of a pack', () => {
      const files = (second: string): Record<string, Files> => ({ library: {
        ...changed(LIBRARY, 'pack.yaml', '  - seeds/books.yaml\n', '  - seeds/books.yaml\n  - seeds/more.yaml\n'), 'seeds/more.yaml': second,
      } });
      expect(load(files('links:\n  - { type: BorrowedBy, from: dune, to: ada }\n')).seeds).toHaveLength(2);
      expect(said(files('objects:\n  - { type: Member, ref: ada, fields: { name: Eve } }\n'))).toEqual([expect.stringMatching(/more\.yaml:2 The seeds of this pack have the ref "ada" twice\.$/)]);
      const early = files('objects:\n  - { type: Member, ref: eve, fields: { name: Eve } }\n');
      early['library'] = changed(early['library']!, books, 'to: ada', 'to: eve');
      expect(said(early)).toEqual([expect.stringMatching(/books\.yaml:11 "eve" is made later\. Move it up\.$/)]);
    });
  });

  it('needs rules for every object type, with who may see it', () => {
    const none = problemsOf(() => load(inLibrary('permissions/library.fga', '\ntype member\n  relations\n    define viewer: [user]\n', '')));
    expect(none.map((p) => `${p.file}:${p.line}`)).toEqual([`library/${odl}:11`]);
    expect(none[0]!.message).toBe('No permission rules say who may see a Member. Add them to a file under "permissions" in pack.yaml, for example:\n\ntype member\n  relations\n    define viewer: [user]\n');
    const unseen = problemsOf(() => load(inLibrary('permissions/library.fga', 'type member\n  relations\n    define viewer', 'type member\n  relations\n    define reader')));
    expect(unseen.map((p) => `${p.file}:${p.line} ${p.message}`)).toEqual(['library/permissions/library.fga:11 "member" needs a relation "viewer", which says who may see a Member.']);
    const link = problemsOf(() => load(inLibrary('permissions/library.fga', 'type member\n  relations\n    define viewer: [user]', 'type member\n  relations\n    define viewer: [book]')));
    expect(link.map((p) => p.message)).toEqual([expect.stringMatching(/^"member" needs a relation "viewer"/)]);
  });

  it('names the right file where rules are wrong in the second', () => {
    const problems = problemsOf(() => load({ library: LIBRARY, branches: changed(BRANCHES, 'permissions/branches.fga', 'type user\n', 'type user\n    define orphan: [user]\n') }));
    expect(problems.map((p) => `${p.file}:${p.line}`)).toEqual(['branches/permissions/branches.fga:5']);
  });

  it('takes a link field that gives the links or what they lead to, now or ever', () => {
    const fields = ['loans: [BorrowedBy!]! @link(type: "BorrowedBy", direction: OUTBOUND)', 'past: [Member!]! @link(type: "BorrowedBy", direction: OUTBOUND, history: true)'];
    expect(load(inLibrary(odl, '  borrower:', `  ${fields.join('\n  ')}\n  borrower:`)).packs).toHaveLength(1);
  });

  it('takes counts from either end, and of links from a type to itself', () => {
    const files = changed(changed(LIBRARY, odl, 'type Lend', 'type FriendOf @linkType(from: "Member", to: "Member", cardinality: MANY_TO_MANY) {\n  id: ID! @primary\n}\ntype Lend'), odl, '  email: String',
      '  email: String\n  loans: Int @computed(fn: "countLinks", args: { type: "BorrowedBy" })\n  liked: Int @computed(fn: "countLinks", args: { type: "FriendOf", direction: INBOUND })');
    expect(load({ library: files }).packs).toHaveLength(1);
  });

  describe('who sees which fields', () => {
    const at = 'permissions/fields.yaml';
    const fields = (text: string, library = LIBRARY) => problemsOf(() => load({ library: { ...library, [at]: text } }))
      .map((p) => `${p.file}:${p.line} ${p.message}`);
    const sensitive = changed(LIBRARY, odl, 'email: String', 'email: String @sensitive');

    it.each([
      ['a field that is not named', '- objectType: Member\n  alwaysVisible: [name]\n', 1, /"email" of "Member" is not named.*fieldsByRole.*alwaysVisible.*hidden/],
      ['the ID', '- objectType: Member\n  alwaysVisible: [id, name, email]\n', 2, /"id" is always visible/],
      ['the ID as hidden', '- objectType: Member\n  alwaysVisible: [name, email]\n  hidden:\n    - id\n', 4, /"id" is always visible/],
      ['a field for everybody and for a role', '- objectType: Member\n  alwaysVisible: [name, email]\n  fieldsByRole:\n    librarian: [email]\n', 4, /"email" is under "alwaysVisible" and under a role/],
      ['a field for a role and for nobody', '- objectType: Member\n  alwaysVisible: [name]\n  fieldsByRole:\n    librarian: [email]\n  hidden: [email]\n', 5, /"email" is under a role and under "hidden"/],
      ['a field for everybody and for nobody', '- objectType: Member\n  alwaysVisible: [name, email]\n  hidden: [email]\n', 3, /"email" is under "alwaysVisible" and under "hidden"/],
      ['a hidden field that does not exist', '- objectType: Member\n  alwaysVisible: [name, email]\n  hidden: [phone]\n', 3, /no stored field "phone"/],
      ['a field that leads to an object', '- objectType: Book\n  alwaysVisible: [title, status, borrower]\n', 2, /no stored field "borrower"/],
      ['the old key', '- objectType: Member\n  alwaysVisible: [name]\n  fieldsByRelation:\n    librarian: [email]\n', 3, /fieldsByRelation" is not known here/],
      ['a role that sees nothing', '- objectType: Member\n  alwaysVisible: [name, email]\n  fieldsByRole:\n    librarian: []\n', 4, /librarian/],
    ])('may not name %s', (_what, text, line, message) => {
      const problems = fields(text);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(new RegExp(`^library/${at}:${line} `));
      expect(problems[0]).toMatch(message);
    });

    it.each([
      ['a role that YAML reads as a number', '    01: [email]\n', 4, /in quotes/],
      ['a role that YAML reads as nothing', '    null: [email]\n', 4, /in quotes/],
      ['a role of spaces', '    "  ": [email]\n', 4, /name of a role/],
      ['a role with a control character', '    "a\\tb": [email]\n', 4, /name of a role/],
      ['two roles as one key', '    [librarian, admin]: [email]\n', 4, /key.*text/],
      ['a group as a key', '    {a: 1}: [email]\n', 4, /key.*text/],
      ['a role that every JavaScript object has', '    __proto__: [email]\n', 4, /"__proto__" is a name that JavaScript/],
      ['another such role', '    constructor: [email]\n', 4, /"constructor" is a name that JavaScript/],
      ['no role at all', '    {}\n', 3, /./],
    ])('may not have %s', (_what, roles, line, message) => {
      const problems = fields(`- objectType: Member\n  alwaysVisible: [name]\n  fieldsByRole:\n${roles}`);
      expect(problems.length).toBeGreaterThan(0);
      expect(problems[0]).toMatch(new RegExp(`^library/${at}:(${line}|${line + 1}) `));
      expect(problems[0]).toMatch(message);
      expect(fields('- objectType: Member\n  alwaysVisible: [name]\n  fieldsByRole:\n    "01": [email]\n')).toEqual([]);
    });

    it('takes a field for several roles, a hidden one, and the fields of a link type', () => {
      expect(fields('- objectType: Member\n  hidden: [name]\n  fieldsByRole:\n    librarian: [email]\n    admin: [email]\n- objectType: BorrowedBy\n  hidden: [note]\n')).toEqual([]);
    });

    it('has nothing to say for a type without fields of its own', () => {
      const library = changed(LIBRARY, odl, '  note: String\n', '');
      expect(fields(`${LIBRARY[at]}- objectType: BorrowedBy\n`, library)).toEqual([expect.stringMatching(/:5 "BorrowedBy" has no stored fields/)]);
    });

    it('is needed for a type with a @sensitive field', () => {
      const none = without(changed(sensitive, 'pack.yaml', 'fieldPermissions:\n  - permissions/fields.yaml\n', ''), at);
      expect(problemsOf(() => load({ library: none })).map((p) => `${p.file}:${p.line} ${p.message}`))
        .toEqual([expect.stringMatching(/library\.odl:14 "Member\.email" is @sensitive.*field permissions/)]);
      const link = changed(LIBRARY, odl, 'note: String', 'note: String @sensitive');
      expect(problemsOf(() => load({ library: link })).map((p) => p.message)).toEqual([expect.stringMatching(/"BorrowedBy\.note" is @sensitive/)]);
    });

    it('may not show a @sensitive field to everybody', () => {
      expect(fields('- objectType: Member\n  alwaysVisible:\n    - name\n    - email\n', sensitive)).toEqual([expect.stringMatching(/:4 "email" is @sensitive/)]);
      expect(fields(LIBRARY[at]!, sensitive)).toEqual([]);
      expect(fields('- objectType: Member\n  alwaysVisible: [name]\n  hidden: [email]\n', sensitive)).toEqual([]);
    });
  });

  it('takes rules with brackets in a text', () => {
    expect(load(inLibrary(odl, 'size(this.title) > 0', "!value.contains('(')")).rules).toHaveLength(2);
  });

  it('passes over the hidden folders of a volume', () => {
    expect(problemsOf(() => load({ library: { ...LIBRARY, 'schema/..2026_12_29/library.odl': LIBRARY[odl]! } }))).toEqual([]);
  });

  it('gives the same from inside the folder of the pack', () => {
    const before = process.cwd();
    process.chdir(join(onDisk({ library: { ...LIBRARY, 'actions/more.yaml': 'x' } }), 'library'));
    try {
      expect(problemsOf(() => compilePacks(findPacks({ dirs: ['.'] }))).map((p) => p.file)).toEqual(['library/actions/more.yaml']);
    } finally {
      process.chdir(before);
    }
  });

  it('passes over notes and hidden files between the others', () => {
    expect(problemsOf(() => load({ library: { ...LIBRARY, 'schema/README.md': 'x', 'schema/.library.odl.swp': 'x' } }))).toEqual([]);
  });
});

describe('finding packs', () => {
  it('takes a folder of packs, or a pack', () => {
    const root = onDisk({ library: LIBRARY, other: BRANCHES, notes: { 'README.md': 'x' } });
    expect(findPacks({ dirs: [root] }).map((p) => p.name)).toEqual(['library', 'branches']);
    expect(findPacks({ dirs: [join(root, 'other')] }).map((p) => p.name)).toEqual(['branches']);
    expect(findPacks({ dirs: [join(root, 'library'), join(root, 'other')], names: ['branches'] }).map((p) => p.dir)).toEqual([join(root, 'other')]);
  });

  it('refuses a pack that is not there, and says what is', () => {
    expect(problemsOf(() => load({ library: LIBRARY }, ['libary']))[0]!.message).toMatch(/no pack "libary".*library/);
  });

  it('refuses two packs with one name, and two with one namespace', () => {
    expect(problemsOf(() => load({ a: LIBRARY, b: LIBRARY }))[0]!.message).toMatch(/"library"/);
    const twin = changed(LIBRARY, 'pack.yaml', 'name: library', 'name: twin');
    expect(problemsOf(() => load({ a: LIBRARY, b: { 'pack.yaml': twin['pack.yaml']!.split('schema:')[0]! } }))[0]!.message).toMatch(/example\.library/);
  });

  it('passes over hidden folders, where a volume may keep a second copy', () => {
    expect(findPacks({ dirs: [onDisk({ library: LIBRARY, '..data': LIBRARY })] })).toHaveLength(1);
  });

  it('refuses a folder that is not there, or has no packs', () => {
    expect(problemsOf(() => findPacks({ dirs: ['/nowhere/at/all'] }))[0]!.message).toMatch(/not there/);
    expect(problemsOf(() => findPacks({ dirs: [onDisk({ notes: { 'README.md': 'x' } })] }))[0]!.message).toMatch(/no packs/);
  });

  it('does not take a folder called pack.yaml for a pack', () => {
    expect(findPacks({ dirs: [onDisk({ library: LIBRARY, odd: { 'pack.yaml/x.txt': '' } })] })).toHaveLength(1);
  });

  it('refuses a file in place of a folder, and says of an unreadable pack.yaml what is wrong with it', () => {
    const root = onDisk({ library: LIBRARY, broken: { 'pack.yaml': 'format: 1\nname: broken\ndescription: *missing\n' } });
    expect(problemsOf(() => findPacks({ dirs: [join(root, 'library/pack.yaml')] }))[0]!.message).toMatch(/not a folder/);
    expect(problemsOf(() => compilePacks(findPacks({ dirs: [join(root, 'broken')] })))[0]!.message).toMatch(/alias/i);
  });

  it('does not let an old pack that nobody asked for stop the others', () => {
    const old = { 'pack.yaml': 'name: old\nversion: 1.0.0\nnamespace: old\n' };
    expect(load({ library: LIBRARY, old }, ['library']).packs.map((p) => p.name)).toEqual(['library']);
    expect(problemsOf(() => load({ library: LIBRARY, old }))[0]!.message).toMatch(/v0\.4/);
  });
});
