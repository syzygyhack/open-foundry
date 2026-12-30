# Tutorial: build your first domain pack

Open Foundry ships no domain of its own. Everything a deployment knows — its
object types, the actions that may change them, and who is allowed to do what —
comes from a **domain pack**. This tutorial builds one from scratch.

The worked example is a small **library lending** domain, chosen because it is
recognisable and has nothing to do with healthcare: the bundled `nhs-acute` pack
is a reference implementation, not a template you have to follow.

The finished pack is in [`../examples/library-pack/`](../examples/library-pack/)
if you would rather read it whole first.

**You will build:** two object types, a link between them, two governed actions
with preconditions, a permission model, and seed data — then load it and lend a
book through the API.

**Prerequisites:** the stack running per the [deployment
guide](../deploy/README.md), and about twenty minutes.

---

## 1. The manifest

A pack is a directory with a `pack.yaml` that lists its parts. In your checkout of
this repository, create `library-pack/pack.yaml`:

```yaml
format: 1
name: library
version: 0.1.0
namespace: example.library
description: "A small library lending domain"

dependencies:
  openfoundry.core: ">=1.0.0"

# Nobody is asked for consent before their records are read.
dataSubjects: {}

schema:
  - schema/enums.odl
  - schema/book.odl
  - schema/member.odl
  - schema/links.odl
  - schema/actions.odl

actions:
  - actions/borrow-book.yaml
  - actions/return-book.yaml

permissions:
  - permissions/library-roles.fga

fieldPermissions:
  - permissions/field-permissions.yaml

seeds:
  - seeds/catalogue.yaml
```

`format`, `name`, `version` and `namespace` are required; every other section is
optional. `format` is the version of the pack language. The order of schema and
action files does not matter; seeds are applied in the order given. Every file must
be listed: one that is not listed stops the pack
from loading, and so does a key that the platform does not know.

## 2. Model the domain

ODL is GraphQL SDL plus semantic directives. `schema/enums.odl`:

```graphql
enum BookStatus {
  AVAILABLE
  ON_LOAN
  WITHDRAWN
}
```

`schema/book.odl`:

```graphql
type Book @objectType {
  id: ID! @primary
  isbn: String @unique @indexed
  title: String! @indexed @searchable
  author: String!
  status: BookStatus!

  borrower: Member @link(type: "BorrowedBy", direction: OUTBOUND)
}
```

`@objectType` makes it a first-class entity: it gets storage, REST and GraphQL
surfaces, version history, and an entry in the authorization model. `@unique`
and `@indexed` shape the database; `@searchable` requests a search index; it does not decide which fields a
search looks in. A search names its fields or, by default, looks in the
type's text fields (for a caller with field restrictions, the visible, stored, non-primary,
single-valued `String` properties whose names do not start with `_`).

`schema/member.odl` introduces one more idea:

```graphql
type Member @objectType {
  id: ID! @primary
  memberNumber: String @unique @indexed
  name: String! @indexed
  email: String @sensitive

  books: [Book!]! @link(type: "BorrowedBy", direction: INBOUND)
}
```

`@sensitive` marks a field as one that not everybody may see. The pack does not load
until a field-permissions file says who does, which we write in step 4.

Relationships are their own type, so they can carry properties.
`schema/links.odl`:

```graphql
type BorrowedBy @linkType(from: "Book", to: "Member", cardinality: MANY_TO_ONE) {
  id: ID! @primary
  borrowedAt: DateTime!
  dueAt: DateTime
}
```

`MANY_TO_ONE` means many books to one member, and the engine enforces it.

## 3. Declare the actions

**Objects are never created or edited directly.** There is no generic CRUD write
path — every mutation goes through an action, which is what makes preconditions,
authorization, audit and events unavoidable rather than optional.

An action has two halves. The ODL declares its shape, in `schema/actions.odl`:

```graphql
type BorrowBook @actionType(roles: ["librarian", "admin"]) {
  book: Book! @param(permission: "can_borrow")
  member: Member! @param(permission: "viewer")
  dueAt: DateTime @param
}

type ReturnBook @actionType(roles: ["librarian", "admin"]) {
  book: Book! @param(permission: "can_return")
}
```

Every object says which **permission** the caller needs on it: here `can_borrow` on the
book and `viewer` on the member. The names come from the permission rules, which we
write in step 4. `roles` says who may run the action at all: one of them is enough. An
action without a required object needs `roles`, since nothing else would protect it.

Both are checked before anything is read, so a refusal says nothing about the book.

The manifest supplies the behaviour, in `actions/borrow-book.yaml`:

```yaml
action: BorrowBook

preconditions:
  - expr: "book.status == 'AVAILABLE'"
    error: "That book is not available to borrow"

effects:
  - type: updateObject
    target: "book"
    set:
      status: "'ON_LOAN'"

  - type: createLink
    linkType: "BorrowedBy"
    from: "book"
    to: "member"
    properties:
      borrowedAt: "now"
      dueAt: "params.dueAt"

sideEffects:
  - name: emitBorrowedEvent
    type: event
    object: "book"
    config:
      type: "example.library.book.borrowed"
      data:
        bookId: "book.id"
        memberId: "member.id"
```

Preconditions are CEL expressions evaluated against the resolved parameters;
failing one aborts the action with your error message and nothing is written.
All effects run in a single transaction. Side effects are sent *after* commit; one
that cannot be sent is logged, and does not undo the action.

A value is a path, such as `params.dueAt`, or a text in quotes of its own:
`"'ON_LOAN'"`. Without the inner quotes `ON_LOAN` would be a name, and refused.

`ReturnBook` is the mirror image — set the status back and delete the link. In
`actions/return-book.yaml`, with its preconditions and side effects left out here:

```yaml
action: ReturnBook

effects:
  - type: updateObject
    target: "book"
    set:
      status: "'AVAILABLE'"

  - type: deleteLink
    linkType: "BorrowedBy"
    filter:
      from: "book"
    permission: none
    expect: ALL
```

Nobody gives the borrower to `ReturnBook`, but ending the loan changes something for them
too. So the effect has to say what the caller needs on that member: here `none`, as
whoever may return the book may end its loan.

## 4. Write the permission model

This is the step most first packs get wrong, so it is worth slowing down.

The rules say who has which permission on an object. Every object type needs them, with
at least **`viewer`**: who may see it. Beside that, define the permissions that your
actions ask for, here `can_borrow` and `can_return`.

`permissions/library-roles.fga`:

```
model
  schema 1.1

type user

type book
  relations
    define librarian: [user]
    define admin: [user]
    define viewer: [user] or librarian or admin
    define editor: librarian or admin
    define can_borrow: librarian or admin
    define can_return: librarian or admin

type member
  relations
    define librarian: [user]
    define admin: [user]
    define viewer: librarian or admin
    define editor: admin
```

Type names are snake_case of the ODL name. `[user]` means directly assignable —
someone must be granted it explicitly, through the relationships API. The other
relations are computed from those grants.

If a type has no `viewer`, or an action asks for a permission that the rules do not have,
the pack does not load, and the message names the file and the line.

### Field-level redaction

The `.fga` model decides who may read an *object*. Which *fields* they get back
is a separate file, `permissions/field-permissions.yaml`, listed under
`fieldPermissions:` in `pack.yaml`.

```yaml
- objectType: Member
  alwaysVisible:
    - memberNumber
    - name
  fieldsByRole:
    librarian:
      - email
    admin:
      - email
```

The roles are those that a user's login gives, and the names have to be the same. They
are not relations of the `.fga` file: a member who is made `viewer` there sees the
object, but no `email` without one of these roles.

A type that is not in this file shows all its fields to whoever sees the object. Once it
is there, every stored field has to be named, under roles, under `alwaysVisible`, or
under `hidden` for those that nobody sees; the ID is always visible and not listed. So a
field that you add later is neither shown nor hidden by oversight. A type with a
`@sensitive` field has to be in the file, and that field cannot be under
`alwaysVisible`.

Virtual `@link` fields such as `books` are not stored object fields and do not
belong in this file. Link traversal independently checks whether the caller can
view each target object, then applies that target type's own field-redaction
rules.

Responses carry a `_redactedFields` array naming what was withheld.

## 5. Seed reference data

Books and members have no creating action — they exist before anyone borrows
anything. Boot seeds fill that gap, in `seeds/catalogue.yaml`:

```yaml
objects:
  - type: Book
    ref: book-dune
    fields:
      isbn: "9780441013593"
      title: "Dune"
      author: "Frank Herbert"
      status: AVAILABLE

  - type: Member
    ref: member-ada
    fields:
      memberNumber: "M-0001"
      name: "Ada Lovelace"
      email: "ada@example.org"

links: []
```

Restarting does not make them again. Every object needs a `ref`, by which links and other
objects name it. Keep it as it is once the pack is in use.

> **The trap:** seeds are written under `SEED_TENANT`, which defaults to the
> isolated `system` tenant. Reads are tenant-scoped, so with the default your
> data is stored correctly but **invisible** to API queries — the boot log will
> cheerfully say `Seed: created 2 object(s)`. Set `SEED_TENANT` to the tenant
> your requests use.

## 6. Load the pack

Check it first, from the root of the checkout. This prints what is wrong with its file
and line:

```bash
pnpm --filter @openfoundry/packs... build
node packages/packs/dist/cli.js validate library-pack domain-packs/core
```

Point the gateway at your pack directory and name it in `DOMAIN_PACKS`:

```bash
cd deploy
DOMAIN_PACKS_HOST_DIR=../library-pack \
DOMAIN_PACKS_EXTRA_DIRS=/external-packs \
DOMAIN_PACKS=core,library \
SEED_TENANT=default \
docker compose -f docker-compose.yaml up -d --wait
```

`DOMAIN_PACKS_HOST_DIR` is the host path mounted into the container;
`DOMAIN_PACKS_EXTRA_DIRS` is where the gateway looks inside it. Omit
`DOMAIN_PACKS` to load every pack it discovers.

Check the boot log first — it reports what loaded and warns about anything
missing:

```bash
docker compose logs api-gateway | grep -E "Schema:|Seed:|Capabilities:"
```

You should see your object and link types counted, and `Seed: created 2
object(s) ... (tenant 'default')`. At a later start nothing is created again.

## 7. Lend a book

The default stack runs in development mode, so no token is needed. Reads are on
the plural, lower-cased type name:

```bash
curl -s localhost:4000/api/v1/books | jq '.data[] | {id, title, status}'
```

Borrow one by calling the action with the two object ids:

```bash
curl -s -X POST localhost:4000/api/v1/actions/BorrowBook \
  -H 'content-type: application/json' \
  -d '{"book":"<book-id>","member":"<member-id>","dueAt":"2026-12-01T00:00:00Z"}' | jq
```

A success returns `data.success: true` and the objects it changed. Read the book
back and its status is `ON_LOAN`. Call the same action again and the precondition
rejects it — `That book is not available to borrow` — with nothing written.

Everything else follows from the schema: the book is queryable over GraphQL, its
history is at `/api/v1/books/<id>/history`, and the borrow emitted an event on
the bus.

> Development mode checks roles and evaluates your rules, but allows every caller every permission,
> and a request without a token comes from a user who holds the usual roles. To see
> role checks and permissions bite, run in production mode — see
> [development vs production](../deploy/README.md#development-mode-vs-production-mode).

## Where to go next

- [`external-domain-packs.md`](external-domain-packs.md) — the full reference:
  connectors, capabilities, configuration, and troubleshooting.
- [`open-foundry-spec-v2.md`](open-foundry-spec-v2.md) — ODL directives, the
  action framework, and the security model in depth.
- The bundled packs under [`../domain-packs/`](../domain-packs/) as larger worked
  examples — `aml` and `supply-chain` are non-healthcare; `nhs-acute` exercises
  the most platform features.

### The four that catch people out

1. **A role is not a permission.** To lend a book, a user needs the role `librarian`
   from the login *and* `can_borrow` on that book from a grant. One does not give the
   other.
2. **Seeds default to the `system` tenant.** Set `SEED_TENANT` or your data is
   there but invisible.
3. **Roles come from the login.** Field permissions match the names of its roles
   exactly; `nurse` is not `nurse_in_charge`, and a wrong name hides the fields.
4. **Development mode enforces nothing.** A passing action in dev proves the
   pipeline ran, not that your permissions are correct — the synthetic dev user
   may do everything. It has only the roles of the platform and the shipped packs, so
   fields that need another role, such as `librarian`, are hidden from it.
