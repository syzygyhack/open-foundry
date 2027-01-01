# External Domain Packs

> Building a pack for the first time? Start with the
> [tutorial](first-domain-pack.md), which walks through a complete worked
> example. This document is the reference. To move a pack over from v0.4, see
> [migrating packs](migrating-packs.md).

Load domain packs from outside the Open Foundry monorepo — for proprietary schemas,
partner integrations, or tenant-specific ontologies that live in separate repositories.

## Overview

The schema loader discovers packs in two locations:

1. **Primary directory** — `domain-packs/` inside the monorepo (ships with `core`, `nhs-acute`, etc.)
2. **Extra directories** — any additional paths declared via `DOMAIN_PACKS_EXTRA_DIRS`

External packs use the same `pack.yaml` manifest format as built-in packs. They are
merged into a single unified schema at boot time.

## Pack Structure

A minimal external pack:

```
my-pack/
  pack.yaml                # Required — manifest
  schema/
    types.odl              # ODL schema files
    links.odl
    actions.odl
  actions/
    activate-widget.yaml   # Action manifests (CEL preconditions + effects)
  seeds/
    bootstrap.yaml         # Bootstrap seed data (optional)
  permissions/
    roles.fga              # Who may see and do what (required for object types)
    field-permissions.yaml # Who sees which fields (optional)
```

The examples below whose first line names one of these files make up this pack, and it loads.

### pack.yaml

```yaml
# pack.yaml
format: 1
name: my-pack
version: 0.1.0
namespace: com.example
description: "Example external domain pack"

dependencies:
  openfoundry.core: ">=1.0.0"

# Optional: platform capabilities this pack opts into. The FHIR facade (/fhir/*)
# and the FDP/CDM projection (/api/v1/cdm/*) are NHS-shaped and only mounted when
# a loaded pack declares them — so a deployment without an NHS-style pack does
# not expose these endpoints. Most packs omit this.
# capabilities:
#   - cdm
#   - fhir

# The types that are people whose consent counts, here nobody.
dataSubjects: {}

schema:
  - schema/types.odl
  - schema/links.odl
  - schema/actions.odl

actions:
  - actions/activate-widget.yaml

seeds:
  - seeds/bootstrap.yaml

permissions:
  - permissions/roles.fga

fieldPermissions:
  - permissions/field-permissions.yaml
```

| Field | Required | Description |
|-------|----------|-------------|
| `format` | Yes | The version of the pack language: `1` |
| `name` | Yes | Unique pack identifier, lower-case words joined by hyphens (used in the `DOMAIN_PACKS` filter) |
| `version` | Yes | Three numbers, such as `1.2.3` (used in dependency checks and metrics) |
| `namespace` | Yes | Unique, lower-case words joined by dots. Other packs name it to depend on this one |
| `description` | No | Human-readable summary |
| `dependencies` | No | Map of `namespace: ">=X.Y.Z"` constraints |
| `capabilities` | No | Capability-gated facades this pack opts into (`cdm`, `fhir`). Omit unless the pack provides NHS/CDM-shaped data. |
| `dataSubjects` | With `schema` | The object types that are people whose consent counts, or `{}`. See [Whose Consent Counts](#whose-consent-counts) |
| `consentPurposes` | No | What else consent can be recorded for |
| `schema` | No | ODL files to compile |
| `actions` | No | Action manifest YAML files |
| `permissions` | With object types | Permission rules in the OpenFGA language, for every object type of the pack |
| `fieldPermissions` | No | YAML files that say who sees which fields |
| `seeds` | No | YAML files with objects and links to create at the start |

Paths start at the folder of the pack. **Nothing is ignored:** a key that is not in
this table stops the pack from loading, and so does a pack file in `schema`,
`actions`, `permissions` or `seeds` that `pack.yaml` does not list.
The formats of all YAML files are published as JSON Schemas in
[`packages/packs/schemas/`](../packages/packs/schemas/). An editor with a YAML language
server checks a file as you type if it begins with a line such as:

```yaml
# yaml-language-server: $schema=../../open-foundry/packages/packs/schemas/action.schema.json
```

### Checking a pack

```bash
pnpm --filter @openfoundry/packs... build
node packages/packs/dist/cli.js validate path/to/my-pack domain-packs/core
```

This checks the packs as the gateway does when it starts, and prints everything that is
wrong with its file and line. Name the packs that yours depends on as well. It does not know the
settings of a deployment, which the gateway compares with the packs: the
[exemption from consent](#whose-consent-counts), for example.
If nothing is wrong, it lists what the actions of each pack send and where. Read that
before you install a pack.

A pack for v0.4 has to be [moved over](migrating-packs.md) first.

### ODL Schema Files

```graphql
# schema/types.odl
type Widget @objectType {
  id: ID! @primary
  serialNumber: String @unique @indexed
  name: String! @searchable
  status: WidgetStatus!
}

enum WidgetStatus {
  ACTIVE
  INACTIVE
  RETIRED
}
```

```graphql
# schema/links.odl
type PartOf @linkType(from: "Widget", to: "Widget", cardinality: MANY_TO_ONE) {
  id: ID! @primary
}
```

```graphql
# schema/actions.odl
type ActivateWidget @actionType {
  widget: Widget! @param(permission: "can_activate")
  reason: String @param
}
```

Link types use `type ... @linkType(...)` syntax with a body containing at least `id: ID! @primary`.

**Names.** Types, actions and enums start with a capital letter, fields and
parameters with a small one, and both have only letters and digits. Enum values cannot begin
with `__`. Names of the
platform, such as `User`, and names that end like a generated type (`Connection`,
`Edge`, `Filter`, `OrderBy`, `ChangeEvent`, `Input`) are refused, and so are two names
that would become one in the API or the database, such as `Bed` and `Beds`.

Lists in the API are named after the plural of a type. `Facility` becomes
`Facilities` by itself; where the rules of English give a wrong word, or the type is a
plural already, say it: `type Staff @objectType(plural: "StaffMembers")`. Lists are then at
`/api/v1/staffMembers`, and in GraphQL `staffMembers`, `searchStaffMembers` and
`staffMembersChanged`.

**Fields.** `@default(value: ...)` gives a new object or link a constant where a field
was left out; an explicit `null` stays. No action can set a `@readonly` field; seeds can.
When an action changes an object, a parameter that the caller left out leaves its field as
it is, and an explicit `null` empties it.
A field with `@link` is a list if there can be several; one that is not a list cannot be
required. A stored field cannot be a list: use `JSON` for values, a link type for
objects. Interfaces and own scalars do not exist. The
[specification](open-foundry-spec-v2.md#23-directives-reference) has every directive.

**Who sees which fields** is in the files under `fieldPermissions`, for object and link
types, by the roles that a login gives:

```yaml
# permissions/field-permissions.yaml
- objectType: Widget
  alwaysVisible: [name, status]
  fieldsByRole:
    engineer: [serialNumber]
```

A type that is listed has to name every stored field but the ID: under `fieldsByRole`,
`alwaysVisible`, or `hidden`. A type with a `@sensitive` field has to be listed, and
that field cannot always be visible.

A type belongs to the pack that defines it: only that pack gives it permissions, and
other packs that use it must list its namespace under `dependencies`.

### Action Manifests

```yaml
# actions/activate-widget.yaml
action: ActivateWidget

preconditions:
  - expr: "widget.status == 'INACTIVE'"
    error: "Widget must be inactive to activate"

effects:
  - type: updateObject
    target: "widget"
    set:
      status: "'ACTIVE'"

sideEffects:
  - type: event
    name: widgetActivated
    object: widget
    config:
      type: example.widget.activated
      data:
        widgetId: "widget.id"

  - type: webhook
    name: tellMaintenance
    object: widget
    config:
      url: "${MAINTENANCE_WEBHOOK_URL}"
      body:
        widgetId: "widget.id"
```

Action names must match an `@actionType` declared in the pack's ODL schema. A value is a
path, such as `widget.name` or `params.reason`, or a text in quotes of its own, as above.
Paths, types and required fields are checked when the pack loads.

**Events and webhooks** are sent once the effects are stored. One that cannot be sent is logged,
and does not undo the action. Each names the `object` that it is about. An event carries the ID of that
object, the name of the action, the time, and what stands under `data`. A webhook sends what stands under
`body`, and nothing else of the action. The `url` of a webhook is an address, or takes it from a setting of the
gateway, as here; `headers` can do the same. A pack can read only settings whose name contains
`WEBHOOK` and consists of capital letters, digits and `_`, and two packs cannot read the same one. The
[deployment guide](../deploy/README.md#webhooks-of-actions) says where to set them.

If an action sends a field that not everybody may see, or copies it to where others see
it, list the path under `discloses` of that effect, event or webhook. The
[specification](open-foundry-spec-v2.md#513-restricted-fields) says when.

### Seed Data (Bootstrap)

Seed manifests declare objects and links to create at startup. This solves the
bootstrap problem: a pack can need data that is there before any action can run.

```yaml
# seeds/bootstrap.yaml
objects:
  - type: Widget
    ref: pump                 # What the other seeds call it
    fields:
      serialNumber: "W-0001"
      name: "Pump"
      status: ACTIVE

  - type: Widget
    ref: valve
    fields:
      serialNumber: "W-0002"
      name: "Valve"
      status: INACTIVE

links:
  - type: PartOf
    from: valve
    to: pump
```

**Seed format:**

| Field | Description |
|-------|-------------|
| `objects[].type` | Object type |
| `objects[].ref` | Required: what the pack calls this object. At most 128 letters, digits, `.`, `_` and `-`, beginning with a letter or digit. Once in the pack |
| `objects[].fields` | The values. A field that refers to an object takes its `ref` |
| `links[].type` | Link type |
| `links[].from`, `links[].to` | The `ref` of each end |
| `links[].fields` | Optional link properties |

An object of another pack is `library:dune`, the name of the pack and the `ref` there. The
pack has to be among the `dependencies`, and its seeds are applied first. The seeds of packs
that depend on each other cannot refer to each other. For an object of the same pack, write
the `ref` alone. An ID cannot
stand for an object. Within a pack, an object has to come before those that refer to it, and links
are made after the objects of their file.

**Never change a `ref`, and never use it for another object.** It is how the gateway knows which
object is meant.

All of this is checked when the pack loads, together with the types of the values and
required fields. Constraints are checked when the object is written: one that breaks a
constraint is left out, with a warning in the log.

**Each object and link is made once for a tenant.** The database remembers them by pack and `ref`, whatever becomes of
them: one that was renamed, changed or deleted is not made again. A new version of the pack can bring more. If it has other
values for an object that is there, they are not written. One that was refused is tried again at the next start.

An object that is not remembered yet may be there all the same, made by v0.4 or by somebody. It is looked for once, by its `@unique` fields, or if
the seed gives none, by `name` or `title`, and is then taken for the seed. One that has another `@unique` value than the seed, or
one where the seed has none, is somebody else. Coming from v0.4:

- v0.4 looked for a `name` only, and tried to make an object without one at every start. Without a `@unique` value there can be several of it: one is
  taken for the seed if it has the `title`, and otherwise one more is made. Delete those that are too many.
- Of two seeds with the same `name` v0.4 made only one. The other is made now.
- An object that was deleted before the update is made once more. Delete it again, and it stays away.

To have a deleted object again, delete its row in `public._applied_seeds`, and restart the gateway. If it has a `@unique` value, the deleted
object still holds that, and the seed is refused. A link that was removed is made again by an action, and not in this way.

**No action is involved,** so nobody's permission or consent is asked, and there is no audit
record. The tenant is `$SEED_TENANT`, by default `system`.

> **Seeds are invisible to API reads unless `SEED_TENANT` matches your request
> tenant.** `system` is deliberately isolated from ordinary request tenants, so
> with the default the objects are created and stored correctly but a query under
> another tenant returns `totalCount: 0`. Set `SEED_TENANT` to the tenant your
> requests use (e.g. `default`) when seeded reference data should be readable
> through the API. The gateway logs the seed tenant at boot and warns when
> `SEED_TENANT` is unset.
>
> Inspecting the database directly? Object data lives in the relational table
> `public.<snake_case_type>` (one column per property).

Add seeds to `pack.yaml`:

```yaml
seeds:
  - seeds/bootstrap.yaml
```

### Permission Rules

```
# permissions/roles.fga
type widget
  relations
    define owner: [user]
    define viewer: owner
    define can_activate: owner
```

The rules use the OpenFGA language and say who has which permission on an object. They
are exactly what your files say: nothing is generated or added. Each object type needs
rules in the pack that defines it, with at least `viewer`, which every read asks for. The
type is written in lower case, as `purchase_order` for `PurchaseOrder`.

A relation can lead to another object, so that whoever may see a ward may see its beds. Write
on a field of the type what stands behind it:

```
type bed
  relations
    define in_ward: [ward]
    define viewer: viewer from in_ward
```

```graphql
type Bed @objectType {
  id: ID! @primary
  ward: Ward @link(type: "BedInWard", direction: OUTBOUND) @relation(name: "in_ward")
}
```

Each such relation needs exactly one field, on that type, that leads to the type that the
rule names. The field can be a link, or hold an ID (`supplier: Supplier!`). Names do not
have to match. Access through it begins and ends with the link, or with the value of the field.

### Who May Run an Action

```graphql
type TransferWard @actionType(roles: ["clinician", "nurse_in_charge"]) {
  patient: Patient! @param(permission: "can_transfer")
  toWard: Ward! @param(permission: "viewer")
  toBed: Bed @param(permission: "editor")
  reason: String @param
}
```

- **`permission`** is required on every object. It is a relation that a user can have on
  that type. An optional object is only checked if it is given. In a list every object is
  checked; write it `[Ward!]`, and add `!` if it has to hold at least one.
- **`roles`** are those that the login gives, and one of them is enough. They are optional
  if the action has a required object, and required if it has none. Names match exactly.
- **Both** must be fulfilled if both are there. They are checked before anything is read: the
  answer, `AUTHORIZATION_DENIED`, depends on the roles and grants of the caller, not on
  what is stored.

Use `actor.hasRole(...)` in a precondition only where a role depends on the facts, such as
`params.amount < 1000.0 || actor.hasRole('manager')`.

**Check that objects belong together.** The permissions are asked for one object at a
time. If an action takes a report and its case, a caller could give the case of another
report. Add a precondition: `sar.caseRef == investigationCase.id`.

**Objects that nobody gave to the action.** An effect can change an object at the end of a
path, or delete links and so change what is at their other end. Say what the caller needs
there, or `none`:

```yaml
effects:
  - type: updateObject
    target: "patient.currentBed"
    permission: can_clean
    set:
      status: "'CLEANING'"
  - type: deleteLink
    linkType: "OccupiesBed"
    filter:
      from: "patient"
    permission: none
    expect: ALL
```

If the target is a parameter, or both ends of the link are named, leave it out: that is
said where they come from. `none` never waives consent: everybody whom the action
reaches by a path is asked, also where it only reads something.

### Whose Consent Counts

A pack with a schema says which of its types are people whose consent counts:

```yaml
dataSubjects:
  Client:
    purpose: KYC           # what reads of a client, and actions on one, are for
    exemption: manager     # optional: who has this permission needs no recorded decision
consentPurposes:           # optional: what else consent can be recorded for
  - MARKETING
```

Without a recorded `GRANT` for that purpose, nobody sees a client, or a record about one: one that
refers to them in a field (`client: Client!`) or by a link that says so, see below. No action on them runs. `{}` means that
nobody is asked. Each type is named by the pack that defines it.

The `exemption` is a permission of the type. A recorded refusal wins over it. It is in force only if the deployment sets
`CONSENT_DIRECT_CARE_EXEMPTION=true`, and then only one type of all packs can have one, or the
gateway does not start. The Compose stack sets it, for `nhs-acute`: to load another pack with an exemption
beside that one, set it to `false`, or leave one of the two out.

The purpose is the text under which consent is recorded. If you have records already, keep
it exactly as it was.

A link type with such a person at one end has to say whether the object at the other end
is a record about them:

```graphql
type NoteAbout @linkType(from: "Note", to: "Client", cardinality: MANY_TO_ONE, aboutSubject: REQUIRED) {
  id: ID! @primary
}
```

`REQUIRED` and `OPTIONAL` mean that it is, with or without a link always being there.
`NONE` means that it is not: a ward is no record about its patients. Everybody whom a record is about
has to consent. Where the link is `REQUIRED` and missing, nobody sees the record.

The fields of a link cannot refer to objects. Use another link.

You can say where a refusal must not stand in the way:

| Write | For |
|---|---|
| `@param(permission: "...", despiteRefusal: true)` | An action that has to go on for somebody who refused, such as the discharge of a patient. Only the pack that names the person under `dataSubjects` can say so. It is for this parameter only: a record about the same person that the action gets or reaches otherwise still needs their consent. Its events are sent about them too, so send no more than the receivers need |
| `@link(..., showWithheld: true)` | A list that says that somebody is withheld, with their ID and no other value, instead of leaving them out. The link has to allow several. Think of what the list itself tells: one of the patients of a ward says little, one of the patients of a specialist may say what they have |
| `emergencyAccess: editor` under `dataSubjects` | The permission of the type with which a user can open emergency access: for an hour, the refusal of one person does not count for them. They have to give a reason. That it was opened is in the audit, and the reason is kept with it in `access.emergency`. Without this key there is no emergency access |

**Who read what is audited** for types that are about somebody whose consent counts. For others, such as the customers of a bank, say `@objectType(auditReads: true)`; with `false` no reads of the type are. What is recorded is in [Reading the Audit](../deploy/README.md#reading-the-audit).

## Changing a Pack

Raise the `version` in `pack.yaml` and start the gateway with the new pack. It makes the tables what
the pack says, if no data gets lost by it. `odl diff old/schema new/schema` tells you beforehand.

| Change | What happens |
|--------|--------------|
| New type, new field that may be empty, new enum value, new index | Made |
| Field made optional; `@unique` removed; more links allowed | Made |
| Type or field removed | It is gone from the API. The data stays in the database, and is there again if you put it back |
| Field made required; `@unique`; fewer links allowed; enum value removed; `String` to an enum | Made if all objects fit. Deleted ones need not |
| New required field | Needs a `@default`, which the objects that are there get |
| `Int` to `Float` or `Decimal`; an enum, or a field that refers to an object, to `String` | Made |
| `Float` to `Decimal` | Made if every number fits, with at most 9 digits after the point and below 2^53, in deleted objects and the history too. [Nothing is rounded](#money) |
| Any other change of a type, or of the ends of a link | Only if there is no value, or no link. Otherwise add a new field or link type |

If something does not fit, the gateway does not start and nothing is changed: correct the objects
with the old pack, and start again. Removing personal data from the API does not erase it.

### Money

Use `Decimal` for amounts. A `Float` cannot hold most of them exactly: 0.1 + 0.2 is stored as
0.30000000000000004. A client sends and gets a `Decimal` as text, `"10.50"`; seeds and defaults write it
in quotes as well.

If numbers of a `Float` do not fit into a `Decimal`, the gateway names their objects. Whether they may be rounded is for you to say.
If so, stop the gateway and round them, here the field `amount` of the type `Transaction`:

```sql
BEGIN;
UPDATE public.transaction         SET amount = round(amount::text::numeric, 9)::float8 WHERE amount::text::numeric <> round(amount::text::numeric, 9);
UPDATE public.transaction_history SET amount = round(amount::text::numeric, 9)::float8 WHERE amount::text::numeric <> round(amount::text::numeric, 9);
COMMIT;
```

From 2^53 (9,007,199,254,740,992) on a `Float` does not hold every whole number. Write what such an amount should be yourself.

**Versions matter.** A gateway whose pack has a lower version than the last one, or the types of an earlier
one without a higher version, counts as one that is out of date: it changes no table, and starts only if it can
work with those of the newer pack and with what is in them, such as the values of an enum. That is what happens to an old gateway that restarts during an update, or when you go
back. To really return to earlier types, give them a new version.

## Configuration

### Environment Variables

| Variable | Description | Example |
|----------|-------------|---------|
| `DOMAIN_PACKS` | Comma-separated pack names to activate. Production needs it; in development mode all discovered packs are loaded if it is left out. `core` is always included. | `core,nhs-acute,my-pack` |
| `DOMAIN_PACKS_EXTRA_DIRS` | Path-separated directories to scan for external packs. Colon-separated on Linux, semicolon on Windows. Each entry is either a parent directory (subdirectories scanned) or a direct pack directory (containing `pack.yaml`). | `/external-packs:/opt/packs` |
| `DOMAIN_PACKS_HOST_DIR` | Docker Compose only — host path mounted at `/external-packs` in the container. | `../../my-pack` |
| `SEED_TENANT` | Tenant that `seeds:` bootstrap data is written under. Default `system`, which is isolated from request tenants — seeds are stored but **not** readable by API queries in another tenant. Set to your request tenant to make seeded reference data visible. | `default` |

**Governance is deployment policy, not NHS-fixed.** A deployment decides who may grant
relationships and record consent (`RELATIONSHIP_GRANTER_ROLES`,
`CONSENT_RECORDER_ROLES`, default `admin`), and whether the exemptions that packs name are
in force (`CONSENT_DIRECT_CARE_EXEMPTION`, default off, but on in the Compose stack). Whose consent counts, and for
what, is said by the packs. See `deploy/.env.example` and `deploy/README.md`.

### Docker Compose

In `deploy/.env`:

```bash
# Activate specific packs (omit for all discovered)
DOMAIN_PACKS=core,nhs-acute,my-pack

# Host path to mount into the container
DOMAIN_PACKS_HOST_DIR=../../my-pack

# Container-side path (matches the volume mount)
DOMAIN_PACKS_EXTRA_DIRS=/external-packs
```

The `docker-compose.yaml` mounts `DOMAIN_PACKS_HOST_DIR` read-only at `/external-packs`:

```yaml
api-gateway:
  environment:
    DOMAIN_PACKS_EXTRA_DIRS: ${DOMAIN_PACKS_EXTRA_DIRS:-}
  volumes:
    - ${DOMAIN_PACKS_HOST_DIR:-./empty-packs}:/external-packs:ro
```

Restart after changes:

```bash
docker compose up -d api-gateway
```

### Helm / Kubernetes

Add the pack to `domainPacks` and its volume to `domainPacksExtra.sources` in your values:

```yaml
# The packs to load.
domainPacks:
  - name: nhs-acute
  - name: my-pack

domainPacksExtra:
  sources:
    - name: my-pack
      mountPath: /external-packs/my-pack
      persistentVolumeClaim:
        claimName: my-pack-pvc
```

Each source creates a volume mount in the api-gateway pod. The `mountPath` values are
automatically joined into `DOMAIN_PACKS_EXTRA_DIRS` via the configmap.

Supported volume types:

| Type | Use Case |
|------|----------|
| `persistentVolumeClaim` | Pre-provisioned PVC with pack files |
| `configMap` | The name of a ConfigMap. It has no folders, so `pack.yaml` lists the files by their names alone |
| `emptyDir` | A folder that something else fills before the gateway starts. The chart has no setting for that: add an init container to the deployment yourself, for example with Kustomize |

## Boot Sequence

When the api-gateway starts:

1. **Discovery** — Scans primary `domain-packs/` and all `DOMAIN_PACKS_EXTRA_DIRS` paths for `pack.yaml` files. A folder that is not there, or has no packs, stops the start.

2. **Filtering** — Only the packs in `DOMAIN_PACKS` are loaded (`core` is always included). A name that is not found, or found twice, stops the start.

3. **Compilation** — Every file of the packs is read and checked: their structure, their references to each other, and every rule. If anything is wrong, the gateway lists all of it and exits before it has written anything.

4. **Storage** — The schema is converted to an `OntologySchema` and applied.

5. **Registration** — Each loaded pack is recorded in the `_domain_packs` table.

6. **Access** — On a database of v0.4, grants and decisions about consent are brought over, once. See "Upgrading from v0.4" in `deploy/README.md`.

7. **Seeds** — Seeds that this tenant has not had yet are created.

8. **Serving** — The API is made from the merged schema, with its OpenAPI 3.0.3 specification at `/api/v1/openapi.json`. The gauge `openfoundry_pack_loaded{name,version,origin}` names each pack.

## Introspection

### GET /admin/packs

Returns metadata about all loaded packs. It needs the role `admin`, which everybody has in
development mode:

```bash
curl -H "Authorization: Bearer $TOKEN" http://localhost:4000/admin/packs | jq .
```

```json
{
  "packs": [
    {
      "name": "core",
      "version": "1.0.0",
      "namespace": "openfoundry.core",
      "description": "Core domain pack ...",
      "external": false,
      "objectTypes": 0,
      "linkTypes": 0,
      "actionTypes": 0,
      "permissions": 0
    },
    {
      "name": "my-pack",
      "version": "0.1.0",
      "namespace": "com.example",
      "description": "Example external domain pack",
      "external": true,
      "objectTypes": 1,
      "linkTypes": 1,
      "actionTypes": 1,
      "permissions": 1
    }
  ],
  "totals": {
    "objectTypes": 1,
    "linkTypes": 1,
    "actionTypes": 1
  }
}
```

### GET /api/v1/openapi.json

Returns a full OpenAPI 3.0.3 specification for the REST API, auto-generated from the
merged schema. Includes the routes that read each object type, action execution endpoints,
filter parameters, component schemas (with enums), and security definitions.

```bash
curl http://localhost:4000/api/v1/openapi.json | jq .info
```

Use this to generate client SDKs in any language via tools like
[openapi-generator](https://openapi-generator.tech/) or
[oapi-codegen](https://github.com/oapi-codegen/oapi-codegen):

```bash
# Generate a Python client
openapi-generator-cli generate -i http://localhost:4000/api/v1/openapi.json -g python -o ./client-python

# Generate a Rust client
openapi-generator-cli generate -i http://localhost:4000/api/v1/openapi.json -g rust -o ./client-rust
```

### Prometheus Metrics

```
openfoundry_pack_loaded{name="core", version="1.0.0", origin="primary"} 1
openfoundry_pack_loaded{name="my-pack", version="0.1.0", origin="external"} 1
```

## Dependency Constraints

Packs can declare dependencies on other packs by namespace:

```yaml
dependencies:
  openfoundry.core: ">=1.0.0"
  nhs.acute: ">=0.2.0"
```

The constraint format is `>=X.Y.Z` (minimum version), and no other. The gateway does not
start if a dependency is not loaded or too old.

## Troubleshooting

| Symptom | Cause | Fix |
|---------|-------|-----|
| Pack not discovered | `DOMAIN_PACKS_EXTRA_DIRS` is not set | Set it to the folder of the pack, or of several packs |
| "This folder of packs is not there" | A path in `DOMAIN_PACKS_EXTRA_DIRS` does not exist in the container | Check the mount |
| Pack discovered but not loaded | `DOMAIN_PACKS` filter doesn't include the pack name | Add pack name to `DOMAIN_PACKS` |
| The gateway exits with "The packs cannot be loaded" | Something in a pack is wrong or unknown | The message lists every problem with file and line; `odl validate` gives the same list |
| "this is a pack for v0.4" | `pack.yaml` has no `format: 1` | [Move the pack over](migrating-packs.md) |
| "odl migrate" left points to settle | `pack.yaml` still has the list `unsettled` | Go through it, then delete it |
| Boot log says `Seed: created N object(s)` but API queries return `totalCount: 0` | Seeds were written under the default `system` tenant, which is isolated from request tenants | Set `SEED_TENANT` to the tenant your API requests use (e.g. `default`) and re-seed |
| An action is denied with `AUTHORIZATION_DENIED` | The caller lacks a role, or a permission on one of the objects | The message names the roles, or the object. Roles come from the login, permissions from `POST /api/v1/relationships` or from links |

## Testing

`odl validate` finds what the gateway would refuse in the pack itself. It does not know the settings of
the deployment. To see the actions work, load it in development mode, as the [tutorial](first-domain-pack.md#6-load-the-pack) does,
and run each of them. To see roles and permissions refuse somebody, run in
[production mode](../deploy/README.md#development-mode-vs-production-mode).

The repository tests the loading of an external pack with the one in
`packages/api/src/__tests__/fixtures/external-pack/`, and the examples on this page:

```bash
pnpm --filter @openfoundry/packs exec vitest run guide
```
