import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach } from 'vitest';

/** The files of a pack, by path. */
export type Files = Record<string, string>;

const made: string[] = [];
afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true }); });

/** Writes packs into a folder of their own, each under its key, and gives the folder. */
export function onDisk(packs: Record<string, Files>): string {
  const root = mkdtempSync(join(tmpdir(), 'of-packs-'));
  made.push(root);
  for (const [pack, files] of Object.entries(packs)) {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, pack, file)), { recursive: true });
      writeFileSync(join(root, pack, file), text);
    }
  }
  return root;
}

export const LIBRARY: Files = {
  'pack.yaml': `format: 1
name: library
version: 1.2.0
namespace: example.library
schema:
  - schema/library.odl
actions:
  - actions/lend.yaml
permissions:
  - permissions/library.fga
fieldPermissions:
  - permissions/fields.yaml
seeds:
  - seeds/books.yaml
dataSubjects: {}
`,
  'schema/library.odl': `enum BookStatus {
  IN
  OUT
}
type Book @objectType {
  id: ID! @primary
  title: String! @constraint(expr: "size(this.title) > 0")
  status: BookStatus!
  borrower: Member @link(type: "BorrowedBy", direction: OUTBOUND)
}
type Member @objectType {
  id: ID! @primary
  name: String!
  email: String
}
type BorrowedBy @linkType(from: "Book", to: "Member", cardinality: MANY_TO_ONE) {
  id: ID! @primary
  note: String
}
type Lend @actionType {
  book: Book! @param(permission: "can_lend")
  member: Member! @param(permission: "viewer")
}
`,
  'actions/lend.yaml': `action: Lend
preconditions:
  - expr: "book.status == 'IN'"
    error: "The book is out."
effects:
  - type: updateObject
    target: book
    set:
      status: "'OUT'"
  - type: createLink
    linkType: BorrowedBy
    from: book
    to: member
`,
  'permissions/library.fga': `model
  schema 1.1

type user

type book
  relations
    define viewer: [user]
    define can_lend: viewer

type member
  relations
    define viewer: [user]
`,
  'permissions/fields.yaml': `- objectType: Member
  alwaysVisible: [name]
  fieldsByRole:
    librarian: [email]
`,
  'seeds/books.yaml': `objects:
  - type: Book
    ref: dune
    fields: { title: Dune, status: IN }
  - type: Member
    ref: ada
    fields: { name: Ada }
links:
  - type: BorrowedBy
    from: dune
    to: ada
`,
};

/** A second pack, which uses the first. */
export const BRANCHES: Files = {
  'pack.yaml': `format: 1
name: branches
version: 0.1.0
namespace: example.branches
dependencies:
  example.library: ">=1.2.0"
schema:
  - schema/branches.odl
permissions:
  - permissions/branches.fga
dataSubjects: {}
`,
  'schema/branches.odl': `type Branch @objectType {
  id: ID! @primary
  name: String!
  books: [Book!]! @link(type: "KeptAt", direction: INBOUND)
}
type KeptAt @linkType(from: "Book", to: "Branch", cardinality: MANY_TO_ONE) {
  id: ID! @primary
}
`,
  'permissions/branches.fga': `model
  schema 1.1

type user

type branch
  relations
    define viewer: [user]
`,
};
