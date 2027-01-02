# Open Foundry — Technical Specification v2.0

**Status:** Draft
**Date:** February 2026

---

## 1. Overview

Open Foundry is an open-source ontology platform for building operational digital twins. It provides the semantic, kinetic, and security layers needed to turn commodity data infrastructure into a coherent, queryable, actionable model of a real-world system.

The platform is domain-neutral. Domain-specific functionality is delivered through **Domain Packs** — composable schema and connector bundles. The first Domain Pack targets NHS acute healthcare.

### 1.1 What This Document Is

This is an engineering specification. It defines the components, interfaces, data models, protocols, and contracts needed to build Open Foundry. It does not cover funding, staffing, timelines, or business strategy.

### 1.2 Design Principles

1. **Open source** — Apache 2.0 licence. No proprietary dependencies.
2. **Composable** — every layer is independently replaceable via defined interfaces.
3. **Storage-agnostic** — all persistence goes through a Storage Provider Interface (SPI). No hardcoded database.
4. **Standards-native** — GraphQL, CloudEvents, OpenTelemetry, OIDC, FHIR where applicable.
5. **Federation-first** — multi-instance, multi-tenant from day one. Not bolted on later.
6. **Schema-driven** — the ontology schema is the single source of truth. APIs are generated from it.
7. **Observable** — every layer emits structured traces, metrics, and logs via OpenTelemetry. Instrumentation is specified alongside interfaces, not added after the fact.

### 1.3 Architecture Summary

```
┌─────────────────────────────────────────────────────────┐
│                   Application Framework                  │
│            (widgets, dashboards, app builder)             │
├─────────────────────────────────────────────────────────┤
│                    Query & API Layer                      │
│                 (GraphQL, REST, FHIR)                    │
├─────────────────────────────────────────────────────────┤
│                    Action Framework                       │
│        (action types, execution, side-effects)           │
├──────────────────────┬──────────────────────────────────┤
│   Security Layer     │        Sync Engine                │
│  (ReBAC, audit,      │  (CDC, connectors, mapping,      │
│   consent)           │   conflict resolution)            │
├──────────────────────┴──────────────────────────────────┤
│                    Ontology Engine                        │
│    (schema registry, object store, relationship index)   │
├─────────────────────────────────────────────────────────┤
│               Storage Provider Interface                 │
│            (TypeDB | Neo4j | PostgreSQL | …)             │
└─────────────────────────────────────────────────────────┘
```

Each layer communicates only with adjacent layers through defined interfaces. No layer MAY bypass the stack — in particular, no application or API MAY bypass the Security Layer to reach the Ontology Engine directly.

### 1.4 Normative Language

The key words `MUST`, `MUST NOT`, `REQUIRED`, `SHALL`, `SHALL NOT`, `SHOULD`, `SHOULD NOT`, and `MAY` in this document are to be interpreted as described in RFC 2119 and RFC 8174.

Unless a section explicitly says otherwise, code snippets and examples are informative (non-normative).

### 1.5 What Is Built

This document describes the full design, which is larger than what exists. From
chapter 2 on, a note under a heading says where the two differ:

- **Not built.** Nothing you can use, although types or library code may exist.
- **Partly built.** The note says what is missing or works differently.
- No note: it works as described, apart from details, or the section only
  introduces others.

"This covers" in a note means that the sections below have no note of their own.

The largest parts that are not built are the sync engine (6), federation (9),
functions (2.1.5), computed fields (4.4), bulk actions (5.5), undo (5.6) and the
application framework (8.5).

The notes are about features. To report a security problem, see
[`SECURITY.md`](../SECURITY.md).

---

## 2. Ontology Definition Language (ODL)

ODL is the schema language for Open Foundry. It is an **extension of GraphQL SDL** — any valid ODL schema is parseable by standard GraphQL tooling, with Open Foundry-specific semantics expressed through directives.

This decision means: developers already know the syntax, existing GraphQL tooling (linters, formatters, IDE plugins) works out of the box, and the API layer can generate a GraphQL API directly from the schema with minimal transformation.

### 2.1 Core Types

ODL adds the following semantic concepts on top of GraphQL SDL via directives.

#### 2.1.1 Object Types

An ObjectType models a real-world entity or event. It is declared as a standard GraphQL `type` with the `@objectType` directive.

```graphql
type Patient @objectType {
  id: ID! @primary
  nhsNumber: String @unique @indexed
  name: String!
  dateOfBirth: Date!
  status: PatientStatus!
  triageCategory: TriageCategory
  currentWard: Ward @link(type: "AdmittedTo", direction: OUTBOUND)
}

enum PatientStatus {
  ACTIVE
  DISCHARGED
  DECEASED
  TRANSFERRED
}

enum TriageCategory {
  P1_IMMEDIATE
  P2_URGENT
  P3_DELAYED
  P4_EXPECTANT
}
```

Every ObjectType MUST have exactly one field marked `@primary`. This is the globally unique identifier for instances of this type.

#### 2.1.2 Interfaces

> **Not built.** A pack with an interface is refused.

Interfaces define shared shapes that ObjectTypes can implement. They work exactly as in GraphQL.

```graphql
interface Identifiable {
  id: ID! @primary
}

interface Locatable {
  location: GeoPoint
  address: String
}

interface Auditable {
  createdAt: DateTime! @readonly
  createdBy: String! @readonly
  updatedAt: DateTime! @readonly
  updatedBy: String! @readonly
}

type Ward implements Identifiable & Locatable & Auditable @objectType {
  id: ID! @primary
  name: String!
  specialty: String!
  capacity: Int!
  currentOccupancy: Int @computed(fn: "countLinks", args: { type: "AdmittedTo" })
  location: GeoPoint
  address: String
  createdAt: DateTime! @readonly
  createdBy: String! @readonly
  updatedAt: DateTime! @readonly
  updatedBy: String! @readonly
}
```

#### 2.1.3 Link Types

Links are first-class relationships between ObjectTypes. They are declared as GraphQL types with the `@linkType` directive.

```graphql
type AdmittedTo @linkType(from: "Patient", to: "Ward", cardinality: MANY_TO_ONE, aboutSubject: NONE) {
  id: ID! @primary
  admissionDate: DateTime!
  expectedDischarge: DateTime
  admittingConsultant: Consultant @link(type: "REFERRED_BY")
  reason: String
}
```

Every LinkType MUST have an `id` field of type `ID!` marked `@primary`. This is REQUIRED because the same pair of objects can be linked multiple times by the same LinkType (e.g., a patient readmitted to the same ward). The link `id` disambiguates these cases and is required for targeted deletion and history queries.

**IDs:** The platform gives every object, link, action, audit record and event a UUIDv7 (time-ordered, globally unique). A caller of the SPI may pass the ID of a new link, which the provider MUST store as it is; if there is none, the provider generates it. Older IDs have other forms and stay. To a client an ID is a text without meaning.

Links can carry their own properties (unlike simple GraphQL field references). Cardinality options: `ONE_TO_ONE`, `ONE_TO_MANY`, `MANY_TO_ONE`, `MANY_TO_MANY`. Note that cardinality constrains the number of *active* links at any point in time — historical (terminated) links do not count against cardinality limits.

On ObjectTypes, links are referenced via the `@link` field directive:

```graphql
type Patient @objectType {
  # ...
  currentWard: Ward @link(type: "AdmittedTo", direction: OUTBOUND)
  admissions: [AdmittedTo!]! @link(type: "AdmittedTo", direction: OUTBOUND, history: true)
}

type Ward @objectType {
  # ...
  patients: [Patient!]! @link(type: "AdmittedTo", direction: INBOUND)
}
```

The `history: true` flag returns all links (including terminated ones), not just the currently active link.

**Directive disambiguation:** The `@linkType` directive (on a `type` declaration) defines a new LinkType in the schema. The `@link` directive (on a field within an ObjectType) creates a traversal reference to an existing LinkType. These are distinct directives with different signatures and cannot be confused.

#### 2.1.4 Action Types

ActionTypes define validated, auditable mutations. They are declared with `@actionType`, and say who may run them (Section 7.1.4).

```graphql
type DischargePatient @actionType(roles: ["clinician", "nurse_in_charge"]) {
  """The patient to discharge"""
  patient: Patient! @param(permission: "can_discharge")
  """Where the patient is going"""
  destination: DischargeDestination! @param
  """Clinical notes for the discharge"""
  notes: String @param
}

enum DischargeDestination {
  HOME
  CARE_HOME
  VIRTUAL_WARD
  TRANSFER
  DECEASED
}
```

Action behaviour (preconditions, effects, side-effects) is defined in a companion YAML manifest. See Section 5.

#### 2.1.5 Functions

> **Not built.** A pack with `@function` is refused.

Functions are named computations over the ontology. They are declared with `@function` and implemented in code (TypeScript or Python).

```graphql
type WaitingListRisk @function(
  runtime: "typescript"
  entry: "src/functions/waitingListRisk.ts"
) {
  patient: Patient! @param
  riskScore: Float!
  riskFactors: [String!]!
  recommendedAction: String
}
```

Functions execute in a sandboxed runtime with read-only access to the ontology. They cannot mutate state — all mutations go through Actions.

Function sandbox requirements:

1. Runtime isolation MUST use either WASM isolation (preferred) or V8 isolates with syscall/network restrictions enforced by policy.
2. Functions MUST run with no ambient filesystem access and no outbound network access unless explicitly allowlisted per function.
3. CPU, memory, and execution-time limits MUST be enforced per invocation (timeouts are reported as `TIMEOUT` errors).
4. Dependency loading MUST be deterministic and pinned (hash-locked package set per Domain Pack version).
5. Function logs MUST inherit request trace context and automatically redact fields marked `@sensitive`.

### 2.2 Scalar Types

> **Partly built.** `GeoPoint` has no geographic queries.

ODL extends GraphQL's built-in scalars with types commonly needed in operational systems.

| Scalar | Description | Example |
|--------|-------------|---------|
| `ID` | Global unique identifier | `"patient-abc-123"` |
| `String` | UTF-8 text | `"John Smith"` |
| `Int` | 32-bit signed integer | `42` |
| `Float` | IEEE 754 double | `98.6` |
| `Decimal` | Exact number, for money, as text. At most 29 digits before the point and 9 after it | `"10.50"` |
| `Boolean` | True/false | `true` |
| `Date` | ISO 8601 date | `"2026-02-06"` |
| `DateTime` | ISO 8601 datetime with timezone | `"2026-02-06T14:30:00Z"` |
| `Duration` | ISO 8601 duration | `"P18W"` (18 weeks) |
| `GeoPoint` | Latitude/longitude pair | `{ lat: 51.5074, lon: -0.1278 }` |
| `JSON` | Arbitrary JSON blob | `{ "key": "value" }` |
| `URI` | RFC 3986 URI | `"https://fhir.nhs.uk/Patient/123"` |

A value in another form is refused, in parameters, in what is stored, and in filters. A `DateTime` needs its zone, `Z` or such as `+01:00`. It comes back in UTC to the millisecond, `2026-02-06T14:30:00.000Z`. A `Duration` comes back as the same length, but not always in the same words: `PT90M` as `PT1H30M`, and `P2W` as `P14D`.

A `Decimal` is text wherever it goes, as a JSON number would be rounded by many clients. It is never rounded: a value with more digits is refused, and so is a number without quotes. It comes back without zeros at the end, `"10.5"` for `"10.50"`. It is compared and sorted as a number. `sum`, `min` and `max` are exact and `avg` has 9 digits after the point; they give text too.

These need no declaration. A Domain Pack cannot define more. A stored field cannot be a list: use `JSON` for a list of values, and a link type for objects. A `JSON` field takes an object, a list, a number or a boolean, but not a bare text.

#### 2.2.1 CodeableConcept

> **Not built.** There is no `CodeableConcept`. Use text fields for the code and its system.

`CodeableConcept` is a structured type (not a scalar) representing a terminology-bound code. It is defined as a GraphQL type so that its constituent fields are individually queryable and filterable.

```graphql
type CodeableConcept {
  system: URI!
  code: String!
  display: String!
}

input CodeableConceptInput {
  system: URI!
  code: String!
  display: String!
}

input CodeableConceptFilter {
  system: URIFilter
  code: StringFilter
  display: StringFilter
}
```

This design allows queries like "all patients with a SNOMED code starting with `7321`" without needing to deserialise an opaque scalar. Fields using `CodeableConcept` are declared normally:

```graphql
type Diagnosis @objectType {
  id: ID! @primary
  code: CodeableConcept! @terminology(system: "http://snomed.info/sct")
  patient: Patient! @link(type: "DiagnosedWith", direction: OUTBOUND)
}
```

### 2.3 Directives Reference

> **Partly built.** Not built, and refused in a pack: `@function`, `@deprecated`, `@terminology`, `cache` and `ttl` of `@computed`, `weight` and `analyzer` of `@searchable`. `@computed` fields can only count links (`countLinks`), and are not filled in yet. `@sensitive` makes field permissions a must (Section 7.1.3); it does not affect logs. A directive or argument that is not known is refused, and so is one where it would do nothing, such as `@constraint` on a parameter of an action.

| Directive | Applies To | Description |
|-----------|-----------|-------------|
| `@objectType(plural?, auditReads?)` | type | Marks a type as an ontology ObjectType. `auditReads`: whether reads are audited; if it is left out, those of data subjects and of records about them are. `plural` is the name of its lists where the rules of English give a wrong one, as in `@objectType(plural: "StaffMembers")` for `Staff`: `/api/v1/staffMembers`, `searchStaffMembers`, `staffMembersChanged` |
| `@linkType(from, to, cardinality, aboutSubject?)` | type | Marks a type as a LinkType. `aboutSubject`: whether the object at one end is a record about the person at the other. See Section 7.3 |
| `@link(type, direction, history?, showWithheld?)` | field | References a link from an ObjectType field. `showWithheld`: see Section 7.3.5 |
| `@relation(name)` | field | Names the relation of the permission rules that this field stands behind. See Section 7.1.1 |
| `@actionType(roles)` | type | Marks a type as an ActionType. `roles`: who may run it. See Section 7.1.4 |
| `@function(runtime, entry)` | type | Marks a type as a Function |
| `@primary` | field | Marks the primary identifier field |
| `@unique` | field | Enforces uniqueness across all instances |
| `@indexed` | field | Creates a storage-level index for fast lookup |
| `@readonly` | field | No action can set the field; seed data can |
| `@computed(fn, args)` | field | Number of links: `fn: "countLinks"`, with `args: { type, direction }`. It covers all live links, whoever may see them, so a pack should not declare one that tells too much to somebody who can see the object. `direction` is needed only for links from a type to itself. See Section 4.4. |
| `@deprecated(reason)` | any | Marks schema element as deprecated |
| `@param(permission, despiteRefusal?)` | field (on @actionType) | Marks a field as an input parameter. `permission`: what the caller needs on it, required if it is an object. See Section 7.1.4. `despiteRefusal`: see Section 7.3.5 |
| `@constraint(expr)` | field, type | Validation expression. Field-level: `value` refers to the field (e.g., `"value >= 0"`). Type-level: `this` refers to the object (e.g., `"this.endDate > this.startDate"`). See Section 2.3.2. |
| `@default(value)` | field | Constant that a new object or link gets if the field is left out. See Section 2.3.4. |
| `@immutable` | field | Field value cannot be changed after object creation. See Section 2.3.3. |
| `@sensitive` | field | Not everybody may see the field: the pack needs field permissions for the type that do not make it visible to all. See Section 7.1.3 |
| `@terminology(system)` | field | Binds a CodeableConcept field to a terminology system |
| `@searchable` | field | Includes a `String` field in the full-text index when supported |

#### 2.3.1 `@searchable` Directive Semantics

> **Partly built.** See 8.1.5. `weight` and `analyzer` do not exist, and a pack with them is refused.

The `@searchable` directive controls full-text index inclusion and is distinct from `@indexed` (which creates structured/exact-match indices for filter predicates).

```graphql
type Patient @objectType {
  id: ID! @primary
  nhsNumber: String @unique @indexed          # Exact-match index only
  name: String! @searchable(weight: 2.0)      # Full-text indexed, boosted
  clinicalNotes: String @searchable(analyzer: "english")  # Full-text with language analyzer
  dateOfBirth: Date!                          # Not indexed at all
}
```

Behaviour:

1. `@searchable` fields are included in the full-text index used by `searchFoos`, `searchAll`, and `typeahead` queries.
2. `weight` (default `1.0`) controls relevance boosting. Higher weight means matches on this field rank higher.
3. `analyzer` (default `"standard"`) selects the text analysis pipeline (tokenisation, stemming, stop words). Common values: `"standard"`, `"english"`, `"keyword"` (no analysis).
4. `@searchable` is only effective when the storage provider reports `supportsFullTextSearch: true`. When `false`, the directive is accepted by the compiler but has no runtime effect.
5. A field MAY have both `@indexed` and `@searchable` — they create independent indices for different query paths.

#### 2.3.2 `@constraint` Directive Semantics

> **Partly built.** Expressions are not type-checked when a pack loads. A violation has the code `VALIDATION_ERROR`, not `CONSTRAINT_VIOLATION`.

The `@constraint` directive validates values using CEL expressions. It can be applied at two levels:

**Field-level constraints** validate a single field's value. The implicit variable `value` refers to the proposed field value:

```graphql
type Ward @objectType {
  id: ID! @primary
  capacity: Int! @constraint(expr: "value > 0")
  name: String! @constraint(expr: "value.size() >= 2 && value.size() <= 100")
}
```

**Type-level constraints** validate cross-field invariants. The implicit variable `this` refers to the full proposed object state:

```graphql
type TheatreSlot @objectType @constraint(expr: "this.endTime > this.startTime") {
  id: ID! @primary
  startTime: DateTime!
  endTime: DateTime!
  procedure: String
}
```

Multiple constraints can be stacked. Each is evaluated independently; all must pass.

```graphql
type WaitingListEntry @objectType
  @constraint(expr: "this.targetDate > this.referralDate")
  @constraint(expr: "this.priority >= 1 && this.priority <= 4")
{
  id: ID! @primary
  referralDate: DateTime!
  targetDate: DateTime!
  priority: Int!
}
```

Constraint evaluation rules:

1. Field-level constraints are evaluated first, then type-level constraints. If a field-level constraint fails, type-level constraints are skipped (the object state may be invalid).
2. `value` (field-level) and `this` (type-level) are the only implicit variables. Constraints cannot reference other objects or links — use data quality rules (Section 4.7) for cross-object validation.
3. On `updateObject`, field-level constraints evaluate only for fields included in the update. Type-level constraints always evaluate against the full merged state (existing values + proposed changes).
4. Constraint expressions use CEL and are type-checked at schema compilation time against the ODL type system (Section 5.2.3).
5. Constraint failures produce `CONSTRAINT_VIOLATION` errors with the failing expression and the field(s) involved.

#### 2.3.3 `@immutable` Directive Semantics

> **Partly built.** A violation has the code `VALIDATION_ERROR`, not `IMMUTABLE_FIELD`. A pack with `@immutable` on a property of a link, or beside `@link`, is refused.

The `@immutable` directive prevents a field's value from being changed after object creation. The field MUST be set during `createObject` (if required) and is rejected on any subsequent `updateObject` that includes the field.

```graphql
type DischargeRecord @objectType {
  id: ID! @primary
  patient: Patient! @link(type: "DischargedPatient", direction: OUTBOUND) @immutable
  dischargeDate: DateTime! @immutable
  destination: DischargeDestination! @immutable
  notes: String                    # Mutable — can be amended after discharge
}
```

Behaviour:

1. `@immutable` fields are writable during `createObject` and read-only on all subsequent `updateObject` calls. Any update that includes an immutable field returns an `IMMUTABLE_FIELD` error.
2. `@immutable` is distinct from `@readonly`. No action can set a `@readonly` field, not even when the object is created. `@immutable` fields are set by the user at creation time and frozen thereafter.
3. `@immutable` MAY be combined with `@constraint` — the constraint is evaluated at creation time only.
4. Soft-delete and hard-delete are not affected by `@immutable` — the directive constrains field-level updates, not object lifecycle operations.
5. The ODL compiler rejects `@immutable` on `@computed` fields (they are engine-managed) and on `@primary` fields (already immutable by definition).

#### 2.3.4 `@default` Directive Semantics

```graphql
type Case @objectType {
  id: ID! @primary
  title: String!
  status: CaseStatus! @default(value: OPEN)
  reviewDays: Int! @default(value: 14)
}
```

1. The value is a constant of the field's type: text, a number, `true` or `false`, a date or time in quotes, or a value of the enum. Objects, `ID`, `Duration`, `GeoPoint` and `JSON` cannot have one.
2. It applies when an action or seed data creates an object or a link, if the field was left out, or takes its value from an optional parameter that the caller left out. An explicit `null` stays `null`, and is refused for a required field.
3. It is filled in before constraints are checked. An update never fills it in, and cannot empty a required field.
4. It cannot be combined with `@unique`.

### 2.4 Namespaces

> **Partly built.** Types of all loaded packs share one set of names: packs that define the same name are refused. A namespace identifies a pack to those that depend on it.

Every Domain Pack has a namespace. It is given in `pack.yaml`, with the version.

```yaml
format: 1
name: nhs-acute
version: 1.4.0
namespace: nhs.acute
dependencies:
  openfoundry.core: ">=1.0.0"
```

Namespaces are dot-separated. The `openfoundry.core` namespace is always available.

### 2.5 Schema Lifecycle

> **Works differently.** There is no approval and there are no migration plans. At its start the gateway makes the tables what the packs say if no data gets lost, and otherwise changes nothing and does not start; see "Changing a Pack" in `docs/external-domain-packs.md`. Earlier versions are stored but cannot be queried.

1. **Author** — write or modify `.odl` files (which are valid `.graphql` files).
2. **Validate** — the ODL compiler checks type consistency, directive correctness, link cardinality coherence, and constraint expressions.
3. **Diff** — the compiler produces a migration diff showing additions, modifications, and removals. The diff tool also supports generating a **reverse diff** for rollback purposes.
4. **Classify** — changes are classified as safe (additive), compatible (backward-compatible modification), or breaking (requires migration).
5. **Apply** — safe and compatible changes are auto-applied. Breaking changes require an explicit migration plan.
6. **Version** — the applied schema is stored in the schema registry as an immutable, versioned snapshot.

Schema versions are monotonic. Clients MAY query the ontology at any historical schema version.

#### 2.5.1 Schema Rollback

> **Not built.** To return to earlier types, load them with a higher version of the pack.

Schema versions are forward-only — there is no "undo" operation. To roll back a problematic schema change, the operator generates a reverse diff from the failed version and applies it as a new, higher-numbered version. The ODL compiler provides a command for this:

```bash
odl rollback --from-version 15 --to-version 14 --output rollback-migration.yaml
odl apply --migration rollback-migration.yaml
# This creates version 16, which has the same effective schema as version 14
```

The reverse diff is subject to the same classify step as any other migration. If the original change was additive (e.g., adding an ObjectType), the rollback is a removal, which is a breaking change and requires an explicit migration plan that addresses any data created under the schema being rolled back.

#### 2.5.2 Data Migration Plans

> **Not built.**

Breaking schema changes that require data reshaping MUST include a machine-readable data migration plan. The plan is executed by the migration runner before the new schema version is activated for writes.

```yaml
# migrations/2026-02-ward-specialty-split.yaml
migration:
  id: "mig-2026-02-ward-specialty-split"
  fromSchemaVersion: 21
  toSchemaVersion: 22
  mode: ONLINE               # ONLINE | MAINTENANCE
  dryRunSupported: true

  prechecks:
    - expr: "count('Ward', specialty != null) > 0"
      error: "No wards with specialty found"

  transforms:
    - objectType: Ward
      set:
        specialtyCode: "mapSpecialtyCode(specialty)"
        specialtyDisplay: "specialty"

  verification:
    - expr: "count('Ward', specialtyCode == null) == 0"
      error: "specialtyCode backfill incomplete"

  rollback:
    strategy: REVERSE_TRANSFORM
    window: "PT2H"
```

**Migration expression language:** All expressions in migration `prechecks`, `transforms`, and `verification` blocks use **CEL** — the same expression language used by the Action Framework (Section 5.2). Transform `set` values are CEL expressions evaluated against the current object state. Custom functions (like `mapSpecialtyCode` in the example above) are registered as CEL extension functions via a migration function registry, which is a map of `name → (args) → value` callables loaded from the Domain Pack's `functions/` directory. This ensures a single expression language across the platform.

Migration execution contract:

1. `dry-run` MUST produce a row/object impact report before execution.
2. Transform steps are idempotent and resumable.
3. Verification checks are REQUIRED; failed verification aborts activation.
4. Every migration run emits an immutable run record with status, duration, and failed-object sample.
5. The ODL toolchain MUST ship a **JSON Schema** (`migration-manifest.schema.json`) that validates migration YAML structure. The `odl validate` command MUST validate migration manifests against this schema before execution. CI pipelines SHOULD include schema validation as a pre-merge gate.

### 2.6 Schema Workspaces

> **Not built.**

Ontology development supports isolated workspaces to allow branching and validation before production apply.

```typescript
interface SchemaWorkspace {
  id: string;
  name: string;
  baseSchemaVersion: number;
  headSchemaVersion?: number;
  owner: string;
  createdAt: DateTime;
  status: 'ACTIVE' | 'MERGED' | 'ABANDONED';
}
```

Workspace lifecycle:

1. **Fork** — create workspace from a base schema version.
2. **Develop** — apply schema and migration drafts in workspace scope.
3. **Preview** — deploy ephemeral API sandbox for contract and UI testing.
4. **Validate** — run schema, migration, and conformance checks.
5. **Merge** — produce a reviewed migration package for production.

Workspaces MUST be isolated by default and MUST NOT affect production reads/writes until merge.

---

## 3. Storage Provider Interface (SPI)

The SPI defines the contract between the Ontology Engine and the persistence backend. Any database that implements the SPI MAY serve as the storage layer.

### 3.1 SPI Operations

> **Partly built.** TypeScript only. The gateway does not use bulk mutation, traversal, reads by time, or index management.

The SPI is defined as an interface (TypeScript shown; equivalent definitions in Java, Python, Go).

```typescript
interface StorageProvider {
  // ─── Schema ───
  applySchema(schema: OntologySchema): Promise<MigrationResult>;
  getSchema(version?: number): Promise<OntologySchema>;

  // ─── Objects ───
  createObject(type: string, properties: Record<string, any>): Promise<OntologyObject>;
  getObject(type: string, id: string): Promise<OntologyObject | null>;
  updateObject(type: string, id: string, properties: Record<string, any>, expectedVersion?: number): Promise<OntologyObject>;
  deleteObject(type: string, id: string, mode: 'soft' | 'hard'): Promise<void>;
  queryObjects(type: string, filter: FilterExpression, options?: QueryOptions): Promise<ObjectPage>;
  bulkMutate(request: BulkMutationRequest): Promise<BulkMutationResult>;

  // ─── Links ───
  createLink(type: string, fromId: string, toId: string, properties?: Record<string, any>): Promise<OntologyLink>;
  getLink(type: string, linkId: string): Promise<OntologyLink | null>;
  updateLink(type: string, linkId: string, properties: Record<string, any>, expectedVersion?: number): Promise<OntologyLink>;
  deleteLink(type: string, linkId: string): Promise<void>;
  getLinks(objectId: string, linkType: string, direction: 'inbound' | 'outbound', options?: QueryOptions): Promise<LinkPage>;
  traverse(startId: string, path: TraversalPath, options?: TraversalOptions): Promise<TraversalResult>;

  // ─── Transactions ───
  beginTransaction(): Promise<Transaction>;
  
  // ─── Versioning ───
  getObjectAtVersion(type: string, id: string, version: number): Promise<OntologyObject | null>;
  getObjectAtTime(type: string, id: string, timestamp: DateTime): Promise<OntologyObject | null>;

  // ─── Indices ───
  ensureIndex(type: string, index: IndexDefinition): Promise<void>;
  dropIndex(type: string, field: string): Promise<void>;
  listIndexes(type: string): Promise<IndexDefinition[]>;

  // ─── Health ───
  healthCheck(): Promise<HealthStatus>;
  capabilities(): StorageCapabilities;
}
```

### 3.2 Key Types

> **Partly built.** `asOfVersion` and `asOfTime` in query options are ignored.

```typescript
interface OntologyObject {
  _tenantId: string;         // Tenant boundary key
  _type: string;            // ObjectType name
  _id: string;              // Primary identifier
  _version: number;         // Monotonic version counter
  _createdAt: DateTime;
  _updatedAt: DateTime;
  _deletedAt?: DateTime;    // Soft-delete marker
  [key: string]: any;       // Property values
}

interface OntologyLink {
  _tenantId: string;         // Tenant boundary key
  _type: string;            // LinkType name
  _id: string;              // Link's own unique identifier
  _fromType: string;
  _fromId: string;
  _toType: string;
  _toId: string;
  _version: number;         // Monotonic version counter for link properties
  _createdAt: DateTime;
  _updatedAt: DateTime;
  _deletedAt?: DateTime;    // Soft-delete marker (terminated link)
  [key: string]: any;       // Link property values
}

type FilterExpression = FieldPredicate | LogicalPredicate;

interface FieldPredicate {
  field: string;
  operator: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'contains' | 'startsWith' | 'exists';
  value?: any; // Required; true or false for 'exists'
}

interface LogicalPredicate {
  and?: FilterExpression[];
  or?: FilterExpression[];
  not?: FilterExpression;
}

interface TraversalPath {
  steps: TraversalStep[];
}

interface TraversalStep {
  linkType: string;
  direction: 'inbound' | 'outbound';
  filter?: FilterExpression;  // Filter objects at this step
  maxDepth?: number;
}

interface QueryOptions {
  limit?: number;
  offset?: number;
  after?: string;             // Continue after a LinkPage.cursor, or one of ObjectPage.places
  before?: string;            // queryObjects only: the page that ends before this place
  fromEnd?: boolean;          // queryObjects only: the last ones, in the same order
  count?: 'exact' | 'bounded' | 'none';  // queryObjects only. Bounded: null above 10,000
  orderBy?: { field: string; direction: 'asc' | 'desc' }[];
  includeDeleted?: boolean;
  asOfVersion?: number;
  asOfTime?: DateTime;
}

interface RequestContext {
  tenantId: string;
  actorId?: string;
  traceId?: string;
}

interface StorageCapabilities {
  supportsTransactions: boolean;
  supportsTemporalQueries: boolean;
  supportsFullTextSearch: boolean;
  supportsGeoQueries: boolean;
  supportsGraphTraversal: boolean;
  supportsBulkMutations: boolean;
  maxTraversalDepth: number;
  replicationSupport: ReplicationCapability;
}

type ReplicationCapability = 
  | 'NONE'                    // No replication (e.g., in-memory provider)
  | 'STREAMING_REPLICATION'   // WAL shipping or streaming replication to standby
  | 'POINT_IN_TIME_RECOVERY'  // Continuous archival with PITR capability
  | 'BOTH';                   // Supports both streaming and PITR

interface BulkMutationRequest {
  idempotencyKey: string;
  operations: BulkOperation[];
}

type BulkOperation =
  | { type: 'createObject'; objectType: string; properties: Record<string, any> }
  | { type: 'updateObject'; objectType: string; id: string; properties: Record<string, any> }
  | { type: 'deleteObject'; objectType: string; id: string; mode: 'soft' | 'hard' };

interface BulkMutationResult {
  accepted: number;
  failed: number;
  errors: BulkMutationError[];
}

interface BulkMutationError {
  operationIndex: number;
  code: string;
  message: string;
}

type IndexType = 'BTREE' | 'HASH' | 'GIN' | 'GIST' | 'FULLTEXT';

interface IndexDefinition {
  field: string;
  indexType: IndexType;
  unique?: boolean;          // When true, enforces uniqueness. Default: false.
}
```

All SPI operations execute in a tenant-scoped `RequestContext`. Signatures omit `ctx: RequestContext` for readability, but provider implementations MUST require it and enforce tenant isolation.

Filter validity rules:

1. A `FieldPredicate` MUST include `field` and `operator`. `value` is required; for `exists` it is `true` or `false`.
2. A `LogicalPredicate` MUST include exactly one of `and`, `or`, or `not`.
3. An empty `and` holds for every object, an empty `or` for none. So does an empty filter `{}` for every object.
4. Mixed nodes (e.g., both `field` and `and`) are invalid and MUST be rejected at validation time.
5. An operator that is not listed, a member that is no filter, `in` without a list, and `null` for anything but `eq` and `neq` MUST be rejected too. A part of a filter is never passed over, as the rest would find more than was asked for.

> **Current implementation:** both providers reject such a filter with `INVALID_FILTER`, and so do GraphQL, for an operator whose value is `null` and for a field without an operator (mostly a variable that was not set; GraphQL itself removes an operator whose variable was left out, so beside another operator it cannot be told), and REST, for `filter[name]` with anything but one value. Once a schema is applied, a filter naming an undeclared field is rejected with `INVALID_FILTER` as well.

Property and error rules (both reference providers):

1. A declared property that was never set reads back as `null` (or its schema default on current objects). A property added to a type in a later schema version reads its declared default (or `null`) on existing current objects, and `null` on existing links and historical versions.
2. `eq null` and an `in` list containing `null` match unset properties; `neq 'x'` and `not(eq 'x')` match them too.
3. Once a schema is applied, an object or link data operation (create, read, update, delete, query, links, traversal, search, aggregate; not `bulkMutate`) on an undeclared object or link type fails with `TYPE_NOT_FOUND`, and a filter on an undeclared field with `INVALID_FILTER`; the REST API maps them to 404 and 400 when such an error reaches its error wrapper. Index and schema-introspection calls and `bulkMutate` are not guarded: in a bulk mutation an undeclared type can be accepted (memory) or fail as `INTERNAL_ERROR` (PostgreSQL). A missing object of a declared type still reads as `null` (or an empty page).

Object paging: `queryObjects` orders by `orderBy`, then by creation time and ID, so that no two objects share a place. What has no value is last, in both directions. `places` of an `ObjectPage` says where each item stands, and is opaque outside the provider. A place of another order is refused with `VALIDATION_ERROR`. The total and the page are of one moment, except in a transaction of the caller, which has its own rules.

Link paging: `getLinks` returns links oldest first (creation time, then ID), 100 per page by default and at most 1,000. A non-empty `LinkPage` carries a `cursor`; passing it back as `after` continues after the last link returned, and unlike an offset it does not shift when earlier links are deleted or inserted. A cursor is opaque and only valid with the provider that issued it. A cursor combined with a non-zero `offset`, a malformed cursor, or a `limit`/`offset` that is not a non-negative safe integer fails with `VALIDATION_ERROR`. The `deleteLink` effect, which reads page after page, stops at an empty page; on a non-empty page that reports a next page it fails rather than truncate when the provider returns no cursor or no link not already seen, or when the walk exceeds its page bound (cursor values are not compared). Encounter history fails if a page does not go on from the one before; the SPI conformance suite covers cursor continuation, deletion between pages and invalid arguments.

### 3.3 Soft-Delete Semantics

> **Partly built.** There is no retention period, automatic purge or archive, and no API to delete an object.

Soft-deleted objects (those with a non-null `_deletedAt`) follow these rules:

1. `queryObjects` **excludes** soft-deleted objects by default. Set `includeDeleted: true` in `QueryOptions` to include them.
2. `getObject` returns soft-deleted objects with the `_deletedAt` field populated. Callers MUST check this field if they need to distinguish live from deleted objects.
3. **Links to/from soft-deleted objects** remain in the store but are excluded from traversal and `getLinks` results by default. Setting `includeDeleted: true` includes them. Active links to/from a soft-deleted object are NOT automatically soft-deleted — they remain active but unreachable through default queries. This preserves link history for audit and lineage purposes while preventing traversal to deleted nodes.
4. **Link cardinality** is evaluated against active (non-deleted) links only. A soft-deleted link does not count against cardinality limits. An active link pointing to a soft-deleted object does not count against cardinality limits either, since the target is not a valid endpoint.
5. **New links to soft-deleted objects** are rejected. The `createLink` operation MUST verify that both `fromId` and `toId` reference non-deleted objects (i.e., `_deletedAt` is null). Attempting to link to or from a soft-deleted object returns a `REFERENTIAL_INTEGRITY` error.

6. **Hard-delete** physically removes the object and all its inbound and outbound links from the store. This is irreversible and SHOULD be restricted to data retention compliance workflows.

> **Current implementation:** the part of rule 4 about active links whose endpoint was soft-deleted is not yet implemented: such a link keeps its cardinality slot.

7. **Soft-delete TTL and auto-purge:** ObjectTypes MAY declare a soft-delete retention period via schema configuration. When configured, the Ontology Engine schedules automatic hard-deletion of soft-deleted objects after the TTL expires.

```yaml
# Schema-level soft-delete retention policy (per ObjectType)
retention:
  Patient:
    softDeleteTTL: "P7Y"        # 7 years (NHS records retention)
    purgeStrategy: HARD_DELETE   # HARD_DELETE | ARCHIVE
  DischargeRecord:
    softDeleteTTL: "P10Y"       # 10 years
    purgeStrategy: ARCHIVE       # Move to cold storage before deletion
```

TTL auto-purge rules:

- The purge job runs on a configurable schedule (default: daily). It queries for soft-deleted objects where `_deletedAt + softDeleteTTL < now`.
- `HARD_DELETE` permanently removes the object and its links via the existing hard-delete path (rule 6).
- `ARCHIVE` exports the object (including links and lineage) to a configured archive store (e.g., object storage) before hard-deleting. The archive record includes sufficient metadata for regulatory retrieval.
- Purge operations are audited. Each purge run emits an `openfoundry.retention.purge` event with counts per ObjectType.
- When no `softDeleteTTL` is configured for an ObjectType, soft-deleted objects are retained indefinitely (current default behaviour).

### 3.4 Transaction Semantics

> **Partly built.** The PostgreSQL provider only. The in-memory provider, for tests, writes at once and has no isolation.

The SPI requires ACID transactions for all write operations. A single Action execution maps to a single transaction — all effects either commit together or roll back.

```typescript
interface Transaction {
  createObject(type: string, properties: Record<string, any>): Promise<OntologyObject>;
  updateObject(type: string, id: string, properties: Record<string, any>, expectedVersion?: number): Promise<OntologyObject>;
  deleteObject(type: string, id: string, mode: 'soft' | 'hard'): Promise<void>;
  createLink(type: string, fromId: string, toId: string, properties?: Record<string, any>): Promise<OntologyLink>;
  updateLink(type: string, linkId: string, properties: Record<string, any>, expectedVersion?: number): Promise<OntologyLink>;
  deleteLink(type: string, linkId: string): Promise<void>;
  getObject(type: string, id: string): Promise<OntologyObject | null>;
  queryObjects(type: string, filter: FilterExpression, options?: QueryOptions): Promise<ObjectPage>;
  getLinks(objectId: string, linkType: string, direction: 'inbound' | 'outbound', options?: QueryOptions): Promise<LinkPage>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}
```

The reads see the transaction's own uncommitted writes and use its connection. While a caller holds a transaction it MUST read through it rather than through the `StorageProvider`: with a connection pool, a second connection per caller deadlocks the pool as soon as there are as many callers as connections.

On PostgreSQL, an object's row and its version history are written in one transaction. A hard delete runs at `READ COMMITTED`: standalone it opens its own transaction; inside a caller's transaction it requires that isolation level and fails with `VALIDATION_ERROR` otherwise.

### 3.5 Optimistic Concurrency

> **Partly built.** The providers support `expectedVersion`, but no API or action passes it on, and there is no `If-Match`.

The SPI supports optimistic concurrency control via the `expectedVersion` parameter on `updateObject` and `updateLink`.

1. When `expectedVersion` is provided, the SPI MUST compare it against the object's current `_version`. If they do not match, the operation MUST fail with a `VERSION_CONFLICT` error containing the current version.
2. When `expectedVersion` is omitted, the update proceeds unconditionally (last-write-wins).
3. The Ontology Engine SHOULD pass `expectedVersion` for all Action-initiated updates to prevent concurrent action executions from silently overwriting each other's effects.
4. The API layer exposes optimistic concurrency via:
   - **GraphQL:** An optional `expectedVersion: Int` field on mutation inputs.
   - **REST:** The `If-Match` header, where the ETag value is the object's `_version`.
5. `VERSION_CONFLICT` errors are retryable. The caller SHOULD re-read the object, resolve the conflict, and retry.

### 3.6 Replication Requirements

> **Not built.** Both providers report `NONE`. Set up replication in PostgreSQL itself.

Storage providers used in production deployments MUST support data replication sufficient to meet the RPO target of < 1 hour defined in Section 13.4. Acceptable replication methods:

- **Streaming replication** — WAL shipping or streaming replication to a standby (`STREAMING_REPLICATION` or `BOTH`).
- **Point-in-time recovery** — continuous archival with PITR capability at intervals no greater than 1 hour (`POINT_IN_TIME_RECOVERY` or `BOTH`).

Providers declare their replication capability via `StorageCapabilities.replicationSupport`. The deployment tooling will warn if a provider reporting `NONE` is used in a production configuration. Either `STREAMING_REPLICATION` or `POINT_IN_TIME_RECOVERY` (or `BOTH`) satisfies the production requirement.

### 3.7 Provider Implementations

The project maintains reference implementations for the following backends. Third parties MAY implement additional providers.

| Provider | Status | Notes |
|----------|--------|-------|
| TypeDB | Planned | Best ontological fit. Native polymorphism, rule inference, strong typing. Not in this repository yet. |
| Neo4j | Planned | Mature graph DB. Needs schema enforcement wrapper. Community edition for OSS. Not in this repository yet. |
| PostgreSQL | Reference (shipped) | Lowest barrier to entry. SPI traversal runs over the relational link tables. Best for teams already on PostgreSQL. |
| In-Memory | Testing (shipped) | For unit/integration tests. Not for production. |

Each provider MUST pass the SPI conformance test suite (see Section 11).

### 3.8 Bulk Mutation Contract

> **Not built.** The providers have a simple `bulkMutate` that nothing calls.

User-initiated bulk operations MUST execute through SPI bulk primitives so that validation, audit, and idempotency are consistent across providers.

Bulk mutation requirements:

1. Providers that advertise `supportsBulkMutations: true` MUST implement server-side chunking and resumable execution.
2. Bulk operations MUST support idempotency keys for safe retries.
3. Per-item failures are reported without dropping successful items unless the caller requests `allOrNothing`.
4. Bulk execution MUST emit structured progress events and final result summaries.
5. Bulk operations remain tenant-scoped and MUST never cross tenant boundaries inside a single request.

### 3.9 Backup and Restore Contract

> **Not built.** For the Compose stack, use the scripts described in [`deploy/README.md`](../deploy/README.md#backup-and-restore).

Storage providers used in production MUST expose backup and restore capabilities to meet the RPO/RTO targets in Section 13.4.

```typescript
interface BackupCapability {
  // Initiate a backup. Returns a handle for tracking.
  createBackup(options: BackupOptions): Promise<BackupHandle>;

  // List available backups.
  listBackups(filter?: BackupFilter): Promise<BackupHandle[]>;

  // Restore from a backup. The provider enters read-only mode during restore.
  restoreFromBackup(backupId: string, options?: RestoreOptions): Promise<RestoreResult>;

  // Point-in-time restore (when replicationSupport includes POINT_IN_TIME_RECOVERY).
  restoreToPointInTime(timestamp: DateTime, options?: RestoreOptions): Promise<RestoreResult>;
}

interface BackupOptions {
  label?: string;              // Human-readable label
  includeAuditLog?: boolean;   // Default: true. Audit log is in a separate schema.
  tenantScope?: string;        // Tenant-scoped backup (when supported). Null = all tenants.
}

interface BackupHandle {
  id: string;
  label?: string;
  createdAt: DateTime;
  sizeBytes: number;
  status: 'IN_PROGRESS' | 'COMPLETED' | 'FAILED';
  tenantScope?: string;
  includesAuditLog: boolean;
}

interface RestoreOptions {
  dryRun?: boolean;            // Validate backup integrity without restoring
  targetTenant?: string;       // Restore into a specific tenant (cross-tenant restore)
}

interface RestoreResult {
  backupId: string;
  restoredAt: DateTime;
  objectsRestored: number;
  linksRestored: number;
  auditRecordsRestored: number;
  warnings: string[];
}
```

Backup/restore requirements:

1. Providers MUST support `createBackup` and `restoreFromBackup` at minimum. PITR restore is capability-gated by `POINT_IN_TIME_RECOVERY`.
2. `restoreFromBackup` MUST place the provider in read-only mode during the restore operation. The Ontology Engine returns `SERVICE_DEGRADED` for write requests during this window.
3. `dryRun: true` validates the backup's integrity (checksums, schema compatibility) without modifying state.
4. Backup handles are retained until explicitly deleted. Operators configure retention policies externally (e.g., S3 lifecycle rules).
5. The `BackupCapability` interface is optional on `StorageProvider`. Providers that do not implement it MUST declare `replicationSupport: 'NONE'` and the deployment tooling will warn when used in production.

---

## 4. Ontology Engine

> **Partly built.** The engine runs inside the API gateway, not as its own service.

The Ontology Engine sits above the SPI and provides schema-aware operations. It is the core service that all other layers interact with.

### 4.1 Responsibilities

> **Partly built.** Not built: computed fields, field provenance, data quality rules, queries for a point in time.

1. **Schema registry** — stores, versions, and serves ontology schemas. Validates schema changes and computes migrations (including reverse diffs for rollback).
2. **Object lifecycle** — creates, reads, updates, and (soft-)deletes objects through the SPI, enforcing schema validation, constraints, and computed fields.
3. **Relationship management** — manages links between objects, enforcing cardinality and referential integrity. Links are identified by their own primary ID, not solely by the (type, from, to) tuple.
4. **Computed fields** — evaluates `@computed` fields according to the configured evaluation strategy (see Section 4.4).
5. **Event emission** — publishes CloudEvents for every state change (object created, updated, deleted; link created, updated, deleted).
6. **Temporal queries** — supports point-in-time queries via the SPI's versioning capabilities.
7. **Lineage capture** — records field-level provenance for every mutation source (see Section 4.6).
8. **Data quality evaluation** — evaluates cross-object and temporal quality rules (see Section 4.7).

### 4.2 Event Format

> **Partly built.** Of these, only `object.created`, `object.updated`, `link.created` and `link.deleted` are published. Those from actions always carry version 1 and no list of changes. Actions also publish the events that their pack defines.

All state changes produce CloudEvents published to the event bus.

```json
{
  "specversion": "1.0",
  "id": "evt-abc-123",
  "source": "openfoundry://instance-1/ontology",
  "type": "openfoundry.object.updated",
  "subject": "Patient/patient-abc-123",
  "time": "2026-02-06T14:30:00Z",
  "datacontenttype": "application/json",
  "tenantid": "st-marys",
  "data": {
    "objectType": "Patient",
    "objectId": "patient-abc-123",
    "version": 42,
    "changes": {
      "status": { "old": "ACTIVE", "new": "DISCHARGED" }
    },
    "causedBy": {
      "actionType": "DischargePatient",
      "actionId": "action-xyz-789",
      "actor": "user:dr.smith@nhs.net"
    }
  }
}
```

`tenantid` is an extension attribute: two tenants can have objects with the same ID. An event of the platform without it is given to no subscriber.

Event types:

| Type | Trigger |
|------|---------|
| `openfoundry.object.created` | New object instantiated |
| `openfoundry.object.updated` | Object properties changed |
| `openfoundry.object.deleted` | Object soft- or hard-deleted |
| `openfoundry.link.created` | New link established |
| `openfoundry.link.updated` | Link properties changed |
| `openfoundry.link.deleted` | Link removed |
| `openfoundry.action.submitted` | Action submitted (before execution) |
| `openfoundry.action.completed` | Action executed successfully |
| `openfoundry.action.failed` | Action execution failed |
| `openfoundry.schema.updated` | Schema version applied |

#### 4.2.1 Event Ordering Guarantees

> **Partly built.** Events are sent after the transaction commits, so a crash in between loses them. The partition key has no tenant, and consumers cannot use the version to order or deduplicate.

Events are partitioned and ordered as follows:

1. **Partition key:** Events are partitioned by `(tenantId, objectType, objectId)` for object events and `(tenantId, linkType, linkId)` for link events. Action-level events are partitioned by `(tenantId, actionId)`.
2. **Per-partition ordering:** Within a partition, events are strictly ordered by the object's `_version`. Consumers processing a single partition are guaranteed to see events in causal order.
3. **Cross-partition ordering:** No global ordering is guaranteed across partitions. Consumers that need cross-object consistency MUST use the `causedBy.actionId` field to correlate events from the same action transaction.
4. **Action atomicity:** All events produced by a single action execution share the same `causedBy.actionId`. The event bus publishes these events atomically (all or none) when the action's transaction commits. Consumers SHOULD NOT observe partial action event sets.
5. **Idempotency:** Each event has a unique `id`. Consumers MUST handle duplicate delivery (at-least-once semantics). The `(objectId, version)` pair is a natural deduplication key for object events.

### 4.3 Validation Pipeline

> **Partly built.** A missing required property of a link is refused by PostgreSQL, not by this validation.

Every write operation passes through:

1. **Schema validation** — field types, required fields, enum values.
2. **Constraint evaluation** — `@constraint` expressions evaluated against the proposed state.
3. **Uniqueness check** — `@unique` fields checked across all instances of the type.
4. **Cardinality check** — link operations validated against declared cardinality (counting active links only). Cardinality enforcement MUST be serializable: when two concurrent transactions attempt to create links that would violate cardinality constraints (e.g., two `MANY_TO_ONE` links from the same object), at most one transaction succeeds. Providers MUST implement this via row-level locking, serializable isolation, or equivalent mechanism to prevent race conditions.
5. **Referential integrity** — link targets MUST exist (or be created in the same transaction). Soft-deleted targets are not valid link targets.

Validation failures return structured errors with the specific constraint that failed.

### 4.4 Computed Field Cache Invalidation

> **Not built.** `@computed` fields can only count links, and are not filled in yet. `cache` and `ttl` do not exist: a pack with them is refused. This covers 4.4.1 to 4.4.3.

Computed fields (declared with `@computed`) have an evaluation strategy specified by the `cache` argument:

```graphql
type Ward @objectType {
  # Eager: recomputed on every write that could affect it
  currentOccupancy: Int @computed(
    fn: "countLinks",
    args: { type: "AdmittedTo" },
    cache: EAGER
  )

  # Lazy: recomputed on every read (default)
  bedUtilisationRate: Float @computed(
    fn: "bedUtilisation",
    cache: LAZY
  )

  # TTL: cached with time-based expiry
  riskScore: Float @computed(
    fn: "wardRiskScore",
    cache: TTL,
    ttl: "PT5M"
  )
}
```

#### 4.4.1 Evaluation Strategies

| Strategy | Behaviour | Trade-off |
|----------|-----------|-----------|
| `LAZY` | Evaluated on every read. No caching. | Default. Simplest. Adds read latency proportional to computation cost. |
| `EAGER` | Re-evaluated on every write to the source object or any object/link that the function reads. Stored as a materialised value. | Guarantees fresh reads. Adds write latency. Requires dependency tracking. |
| `TTL` | Cached for the specified duration. Stale reads possible within the TTL window. | Good for expensive computations where slight staleness is acceptable. |

#### 4.4.2 Dependency Tracking for EAGER Fields

When a computed field uses `cache: EAGER`, the Ontology Engine MUST track which objects and links affect the computation. The engine does this by:

1. On first evaluation, recording which SPI reads the function makes (object gets, link queries).
2. Registering those read paths as **invalidation triggers**.
3. When any write matches an invalidation trigger, re-evaluating the computed field and storing the updated value.

The dependency tracker is an internal component of the Ontology Engine. It is not exposed via the SPI. Functions that use non-deterministic inputs (e.g., `now`) cannot use `EAGER` caching and the compiler will reject this combination.

**Static dependency analysis:** For built-in computed functions (`countLinks`, `sumField`, etc.), the ODL compiler SHOULD perform static dependency analysis at schema compilation time rather than relying solely on runtime observation. The compiler knows that `countLinks(args: { type: "AdmittedTo" })` on `Ward` depends on `AdmittedTo` link creation/deletion events targeting that ward. Static analysis produces a deterministic dependency graph that:

1. Catches missing invalidation triggers before deployment (e.g., a function that reads `Patient.status` but is not triggered by `Patient.updated` events).
2. Enables the compiler to emit a `dependencyGraph` artifact alongside the compiled schema, documenting which writes trigger which recomputations.
3. For custom functions (user-defined TypeScript), static analysis is best-effort. The compiler emits a warning if it cannot determine dependencies statically, and the function falls back to runtime observation on first evaluation.

#### 4.4.3 Cache Interface

```typescript
interface ComputedFieldCache {
  get(objectType: string, objectId: string, fieldName: string): Promise<CachedValue | null>;
  set(objectType: string, objectId: string, fieldName: string, value: any, ttl?: Duration): Promise<void>;
  invalidate(objectType: string, objectId: string, fieldName: string): Promise<void>;
  invalidateByTrigger(trigger: InvalidationTrigger): Promise<void>;
}

interface InvalidationTrigger {
  // Which write event caused this invalidation
  eventType: 'object.created' | 'object.updated' | 'object.deleted' | 'link.created' | 'link.updated' | 'link.deleted';
  objectType?: string;
  objectId?: string;
  linkType?: string;
  linkId?: string;
}
```

### 4.5 Observability

> **Partly built.** See 4.5.1 and 4.5.2.

The Ontology Engine emits OpenTelemetry traces and metrics for all operations.

#### 4.5.1 Traces

> **Partly built.** The engine and security layers emit spans, with shorter names and fewer attributes. Actions, sync and federation have none.

Every operation creates a span. Span naming follows the convention `openfoundry.<layer>.<operation>`.

| Span Name | Attributes | Notes |
|-----------|-----------|-------|
| `openfoundry.engine.getObject` | `object.type`, `object.id` | Includes child spans for SPI call and computed field evaluation |
| `openfoundry.engine.queryObjects` | `object.type`, `filter.summary`, `result.count` | |
| `openfoundry.engine.createObject` | `object.type`, `object.id` | Includes validation pipeline spans |
| `openfoundry.engine.traverse` | `start.id`, `path.depth`, `result.count` | |
| `openfoundry.action.execute` | `action.type`, `action.id`, `actor` | Parent span for the full action pipeline |
| `openfoundry.action.preconditions` | `action.type`, `result` | Child of action.execute |
| `openfoundry.action.effects` | `action.type`, `effect.count` | Child of action.execute |
| `openfoundry.action.sideeffects` | `action.type`, `sideeffect.name` | Async, linked to parent via trace context |
| `openfoundry.security.check` | `actor`, `resource`, `permission`, `result` | |
| `openfoundry.security.consent` | `subject`, `purpose`, `result` | |
| `openfoundry.sync.extract` | `connector`, `table`, `record.count` | |
| `openfoundry.sync.map` | `connector`, `object.type`, `record.count` | |
| `openfoundry.federation.query` | `source.instance`, `target.instance`, `dsa.id` | |

#### 4.5.2 Metrics

> **Not built.** `/metrics` has other metrics: HTTP requests, storage health, loaded packs and rate limiting.

| Metric | Type | Labels |
|--------|------|--------|
| `openfoundry.engine.operations` | Counter | `operation`, `object_type`, `result` |
| `openfoundry.engine.latency` | Histogram | `operation`, `object_type` |
| `openfoundry.action.executions` | Counter | `action_type`, `result` |
| `openfoundry.action.duration` | Histogram | `action_type` |
| `openfoundry.security.checks` | Counter | `permission`, `result` |
| `openfoundry.security.check_latency` | Histogram | `permission` |
| `openfoundry.sync.records_processed` | Counter | `connector`, `operation` |
| `openfoundry.sync.lag_seconds` | Gauge | `connector` |
| `openfoundry.sync.conflicts` | Counter | `connector`, `resolution` |
| `openfoundry.computed.evaluations` | Counter | `field`, `strategy`, `cache_hit` |
| `openfoundry.federation.queries` | Counter | `source`, `target`, `result` |
| `openfoundry.federation.latency` | Histogram | `source`, `target` |

All metrics MUST be exported via the OpenTelemetry SDK and MAY be scraped by Prometheus or pushed to any OTLP-compatible backend.

### 4.6 Lineage and Provenance

> **Partly built.** Each version of an object keeps the ID of the action that wrote it in the column `_written_by`, and so does its history. A link has no history and keeps that of its last change. For a seed it is `seed:<pack>:<ref>`, and for a link of a seed `seed:<pack>:<link type>:<from>-><to>`. The audit record of the action says who did it and when. The column is null in what v0.4 wrote. The API does not give it, and there are no records for single values.

Open Foundry tracks value provenance so operators can answer: where did this value come from, when, and through which transformation path.

```typescript
interface FieldProvenance {
  tenantId: string;
  objectType: string;
  objectId: string;
  field: string;
  valueHash: string;
  producedAt: DateTime;
  source:
    | { kind: 'ACTION'; actionType: string; actionId: string; actor: string }
    | { kind: 'SYNC'; connector: string; sourceSystem: string; syncRunId: string; mappingVersion: string; sourcePointer: string }
    | { kind: 'FUNCTION'; functionName: string; functionVersion: string; inputRefs: string[] };
}
```

Lineage requirements:

1. Every write to a non-system field MUST produce a provenance record.
2. Query APIs MUST support opt-in lineage expansion (`includeLineage: true`) for authorised users.
3. Provenance records are immutable and retained on the same policy as audit logs unless stricter regulation applies.
4. Federation responses MUST preserve lineage origin metadata (source instance + provenance reference) for shared fields.

### 4.7 Data Quality Rules

> **Not built.**

Beyond schema validation, deployments MAY register cross-object and temporal data quality rules.

```yaml
# quality/rules/ward-occupancy.yaml
rule: ward_occupancy_over_capacity
severity: HIGH
scope: Ward
window: "PT4H"
expr: "ward.currentOccupancy > ward.capacity * 1.2"
action:
  type: alert
  channel: ops_oncall
```

Quality rule requirements:

1. Rules MAY reference related objects and time windows.
2. Violations generate `openfoundry.quality.violation` events with severity and evidence.
3. Rule evaluation MUST NOT block primary write paths by default; blocking mode is opt-in per rule.
4. Rule packs MUST be versioned and MAY be enabled/disabled per tenant.

---

## 5. Action Framework

The Action Framework is the kinetic layer. It defines how the ontology changes in response to operational decisions.

### 5.1 Action Manifest

> **Partly built.** There is no `deleteObject` effect, and `createObject` takes no `condition`.

Each ActionType declared in ODL has a companion YAML manifest that defines its behaviour.

```yaml
# actions/discharge-patient.yaml
action: DischargePatient

preconditions:
  - expr: "patient.status == 'ACTIVE'"
    error: "Patient is not currently active"
  - expr: "patient.currentWard != null"
    error: "Patient is not currently admitted"

effects:
  - type: updateObject
    target: "patient"
    set:
      status: "'DISCHARGED'"

  # The bed of before the action, which nobody gave to it (Section 5.3)
  - type: updateObject
    target: "patient.currentBed"
    permission: none
    condition: "patient.currentBed != null"
    set:
      status: "'CLEANING'"

  - type: deleteLink
    linkType: "AdmittedTo"
    filter:
      from: "patient"
    permission: none
    # When filter matches multiple links, `expect: ONE` (default) fails the action.
    # Use `expect: ALL` to delete all matching links.
    expect: ONE

  - type: createObject
    objectType: "DischargeRecord"
    properties:
      patient: "patient"
      ward: "patient.currentWard"
      destination: "params.destination"
      dischargeDate: "now"
      notes: "params.notes"

sideEffects:
  - name: notifyDestination
    type: webhook
    object: "patient"
    config:
      url: "https://integration.nhs.uk/discharge-notifications"
      headers:
        Authorization: "Bearer ${DISCHARGE_WEBHOOK_TOKEN}"
      body:
        patientId: "patient.id"
        destination: "params.destination"

  - name: emitDischargeEvent
    type: event
    object: "patient"
    config:
      type: "nhs.acute.patient.discharged"
      data:
        patientId: "patient.id"
        ward: "patient.currentWard.name"
```

#### 5.1.1 Values

A value in `set`, `properties`, `evidence`, `data` and `body` is one of:

1. a path: a parameter that is an object and its fields (`patient.name`), any other parameter (`params.reason`), `now`, `actor.id`, or an object that an earlier effect created, by its type (`dischargeRecord.id`);
2. a text in quotes of its own: `"'CLEANING'"`;
3. a number, `true`, `false` or `null`.

Anything else is refused: `CLEANING` without the inner quotes would be a name. `type`, `decision`, `purpose` and `expect` are no values, and are written as they are.

When a pack loads, the gateway checks that every path leads to something, by the same rules as in Section 5.2.3, and:

1. **The value fits the field.** An `Int` can go into a `Float`, an `ID`, `URI` or enum into a `String`, and a text into an enum that has it. A field that refers to an object takes the object itself, of the right type. Everywhere else an object is given by its `id`. What `JSON` holds is checked when the action runs.
2. **The field can be set.** It is stored, not `@readonly`, and on an update not `@immutable`. A required field is not `null`, and a new object or link is given every required field without a `@default`.
3. **Links have the right ends.** `from` and `to` are parameters or created objects, of the types that the link type names.
4. **Names are clear.** A created object does not have the name of a parameter or of another one.
5. **Consent is recorded only for somebody new.** The `subject` of `recordConsent` is an object that an earlier effect created. For everybody else there is the consent API.

Whether an optional value is there is only known when the action runs.

#### 5.1.2 Side Effects

An `event` or `webhook` names the `object` that it is about: a required parameter, or an object that the action creates. A webhook is sent with `POST`, and must say what it sends in `body`.

In `url` and `headers`, `${NAME}` is replaced by the environment variable of that name, which must have `WEBHOOK` in it, so that a pack cannot send away other settings. The address must begin with `http://` or `https://`.

Side effects are sent once the effects are committed. A webhook is tried three times. An event that the broker does not take goes to its dead-letter topic. What cannot be sent at all is logged, and does not undo the action.

**What a manifest names is sent, whoever runs the action.** Field permissions say what users see, and do not apply to events and webhooks: another system may need a field that the user cannot see. Section 5.1.3 says how a manifest shows it.

Two packs cannot use the same `WEBHOOK` setting: one could send away the token that the other was given. The type of an event cannot begin with `openfoundry.`, in small or capital letters, as those of the platform do.

#### 5.1.3 Restricted Fields

A field is *restricted* if its type has field permissions that do not list it under `alwaysVisible`. An effect, event or webhook that gives such a field to people who may not see it has to say so:

```yaml
sideEffects:
  - name: requestCoreBankingFreeze
    type: webhook
    object: "account"
    discloses: ["account.accountNumber"]
    config:
      url: "${COREBANKING_WEBHOOK_URL}"
      body:
        accountNumber: "account.accountNumber"
```

The gateway does not start if a path is missing from `discloses`:

1. **Events, webhooks and `evidence`** need it for every restricted field.
2. **A copy to another object or link** needs it unless nobody can see the field written to. The same roles on another object are other people.
3. **A copy within the object that is updated** needs it if a role sees the field written to, but not the one read from.

What counts is the first stored field on the path: `record.patient.id` gives away `patient` of the record. An entry that is not among the values is refused. One that is not needed is accepted, so a pack can let everybody see a field without breaking the packs that declare it.

`discloses` has no effect when the action runs. `odl validate` lists what every action sends, and the copies that it declares, so that whoever installs a pack can see it. None of this covers types without field permissions, what a user types into a parameter, or what the answer of a precondition or condition gives away. A pack can declare whatever it likes, so install only packs that you trust.

### 5.2 Expression Language

> **Partly built.** Preconditions, conditions and constraints are CEL. Values in effects are a literal or a path such as `patient.currentWard`. The gateway does not start with a rule that cannot work (Section 5.2.3).

Preconditions and effect expressions use **CEL (Common Expression Language)**, Google's open-source expression language designed for exactly this use case: evaluating security policies and business rules in a safe, sandboxed, performant manner.

CEL is chosen because it is well-specified with a formal grammar, type-checked at schema compilation time (not just at runtime), fast to evaluate (microsecond-scale), safe by design (no loops, no I/O, no side-effects, guaranteed termination), and has production-quality implementations in Go, Java, and C++.

#### 5.2.1 CEL Environment

> **Partly built.** The gateway does not start with a rule that uses `has_link`, `count_links` or `actor.hasPermission`, because it does not supply links or permissions. `now` is text: write `timestamp(now)` to compare or add to it.

Actions execute CEL expressions within a defined environment. The following variables and functions are available.

**Variables:**

| Variable | Type | Description |
|----------|------|-------------|
| `params` | dynamic | The action's input parameters |
| `actor` | Actor | The user or system executing the action |
| `now` | `google.protobuf.Timestamp` | Current UTC timestamp. This is a variable, not a function — use `now`, not `now()`. |

**Parameter variables:** each `@param` field whose type is an ObjectType is a top-level variable. For example, `patient` refers to the fully-resolved `Patient` object passed as a parameter, not just the ID. These variables are immutable snapshots resolved at action start. Every other parameter is only in `params`, as `params.reason`. No parameter can be called `actor`, `now` or `params`.

**References and links:** a field that refers to an object, such as `transfer.toWard`, is that object, but only its `id` is known: `transfer.toWard.id == ward.id`. A link that leads to one object, such as `patient.currentWard`, is followed from a parameter, any number of times, and all fields of the object can be read.

**Functions:**

| Function | Signature | Description |
|----------|-----------|-------------|
| `has_link` | `(object, linkType: string) -> bool` | Whether the object has at least one active link of the given type |
| `count_links` | `(object, linkType: string) -> int` | Count of active links of the given type |
| `actor.hasRole` | `(role: string) -> bool` | Whether the actor has the specified role |
| `actor.hasPermission` | `(permission: string, resource: string) -> bool` | Whether the actor has the specified permission on the resource |
| `duration` | `(iso8601: string) -> google.protobuf.Duration` | Parses an ISO 8601 duration string into a Duration value |

**Duration arithmetic:** CEL supports timestamp + duration and timestamp - duration natively via `google.protobuf.Timestamp` and `google.protobuf.Duration`. Use the `duration()` function to construct durations:

```yaml
# Correct: use duration() to create a Duration value
expectedArrival: "now + duration('PT2H')"

# Wrong: CEL does not support bare literals like "2h"
expectedArrival: "now + 2h"      # INVALID
expectedArrival: "now() + 2h"    # INVALID — now is a variable, not a function
```

#### 5.2.2 Null Propagation

> **Partly built.** A missing link, or a field left out, is `null`, and `has()` is false for null. An optional parameter left out is `null`, under its own name and as `params.x`. A rule that fails to evaluate refuses the action.

CEL uses explicit null checking. Accessing a property on a null value is a runtime error, not null propagation. Action authors MUST guard against nulls explicitly:

```yaml
# WRONG — will error if currentWard is null
- expr: "patient.currentWard.name == 'Ward A'"

# CORRECT — guard the null case
- expr: "patient.currentWard != null && patient.currentWard.name == 'Ward A'"

# ALSO CORRECT — use has() macro
- expr: "has(patient.currentWard) && patient.currentWard.name == 'Ward A'"
```

The compiler does not warn about such paths yet.

#### 5.2.3 Type System

> **Partly built.** `Int` is `int` and every other number a `double`, by the declared type. Dates, times and durations are text. A `Decimal` is exact, and has no type in CEL.

When a pack loads, the types in every precondition, condition and constraint are checked. The gateway does not start with a rule that:

1. names a field that the type does not have, or a parameter that the action does not have;
2. reads a list of links, a computed field or a part of a `GeoPoint`, or a link where none is followed: in a constraint, or of an object in a list or one that the action creates;
3. reads anything but `id` of a reference;
4. compares two values with `==`, `!=` or `in` that can never be equal: of different types, or an enum with a text that is not one of its values. `null` can be compared with anything, `JSON` with anything but an object, and a text with `ID`, `URI` and, if it is a day such as `2026-01-31`, with `Date`. A `Decimal` can be compared with another and with a number, and stands first: `order.total > 100`;
5. compares objects; their `id` can be compared;
6. compares a `DateTime` or `Duration` without `timestamp()` or `duration()` around both sides, as the same time can be written in several ways, or asks for the order of enum values;
7. gives a function or operator what it cannot take: a whole number and a `Float` are not added or multiplied without `double()`, and numbers in `JSON` are Floats. Rules cannot calculate with a `Decimal`;
8. reads a place that depends on a value, such as `ward[params.which]`, or has a condition whose two results are of different types;
9. is not yes or no, or uses something else where yes or no is needed.

A rule can use the operators of CEL, its macros, `size`, `contains`, `startsWith`, `endsWith`, `matches`, `int`, `double`, `string`, `decimal`, `timestamp`, `duration`, the `get` functions of times, and `actor.hasRole`. Texts, numbers, `true`, `false`, `null` and lists can be written in it.

Rules see a `Date`, a `DateTime` and a `Duration` as ISO 8601 text, a `Date` as `2026-01-31`. `timestamp()` reads times to the millisecond. `duration()` reads days, hours, minutes and whole seconds, such as `P1DT2H`. Years and months have no fixed length, so a rule that is given one is refused when it runs. `decimal('10.50')` makes a `Decimal` of a text. A number written in a rule with more digits than a `Float` keeps is refused, as the rule would see another one.

CEL expressions are type-checked against the ODL schema. The compiler maps ODL types to CEL types:

| ODL Type | CEL Type |
|----------|----------|
| `String` | `string` |
| `Int` | `int` |
| `Float` | `double` |
| `Decimal` | none (compared only) |
| `Boolean` | `bool` |
| `DateTime` | `google.protobuf.Timestamp` |
| `Duration` | `google.protobuf.Duration` |
| `Date` | `string` (ISO 8601) |
| ObjectTypes | `map` (property access via dot notation) |
| Enums | `string` (compared by enum value name) |

#### 5.2.4 CEL Runtime Strategy

> **Partly built.** The reference implementation in Go runs inside the gateway, as WebAssembly on worker threads, in development too. A rule that takes too long, too many steps or too much memory is stopped, and the action refused. Values in effects are not CEL.

The platform core MAY be implemented in TypeScript, but CEL evaluation MUST use a canonical evaluator with compatibility guarantees:

1. Preferred: WASM-compiled CEL engine derived from a reference implementation.
2. Allowed alternative: sidecar evaluator service (Go/Rust) with gRPC contract and deterministic test vectors.
3. Pure TypeScript CEL implementations MAY be used only for tooling/linting, not as authoritative runtime evaluators.
4. Runtime conformance tests MUST verify parity across compilation, precondition execution, and effect expression execution.

### 5.3 Execution Pipeline

> **Partly built.** Side effects run once the transaction has committed, within the same request. The receiver of a webhook is not told its `object`, only what `body` says. `deleteLink` errors have the code `EFFECT_EXECUTION_ERROR`. Audit records and events are written after the commit.

```
     ┌──────────┐
     │  Submit   │  User or system calls API with action type + parameters
     └────┬─────┘
          │
     ┌────▼──────┐
     │  Validate  │  Schema validation of parameters
     └────┬──────┘
          │
     ┌────▼──────┐
     │ Authorise  │  Roles, then a permission on every parameter (7.1.4)
     └────┬──────┘
          │
     ┌────▼──────┐
     │    Read    │  Everything that the manifest names, once
     └────┬──────┘
          │
     ┌────▼──────┐
     │  Consent   │  Of everybody whom a parameter is about (7.3.2).
     │            │  Then the permission on what the action changes beside
     │            │  the parameters, and then consent for all that it reaches
     └────┬──────┘
          │
     ┌────▼──────────┐
     │  Preconditions │  Evaluate all CEL precondition expressions
     └────┬──────────┘
          │
     ┌────▼──────┐
     │  Execute   │  Apply effects in a single SPI transaction
     └────┬──────┘
          │
     ┌────▼────────┐
     │ Side-effects │  Orchestrated via workflow engine (async)
     └────┬────────┘
          │
     ┌────▼──────┐
     │   Audit    │  Write immutable audit record
     └────┬──────┘
          │
     ┌────▼──────┐
     │   Emit     │  Publish CloudEvents
     └──────────┘
```

**Pipeline ordering rationale:** Authorise and Consent run *before* Preconditions. This is a security requirement: precondition expressions read object state (e.g., `patient.status == 'ACTIVE'`), and their error messages can leak protected information. If preconditions ran first, an unauthorised user could probe object state by submitting actions and observing which precondition failed. Running authorisation first ensures that only users with permission to access the target objects can trigger precondition evaluation.

**Objects that nobody gave to the action:** a manifest can reach further than its parameters, by a path such as `patient.currentBed`, or to the other end of links that it deletes.

1. All of it is read once, before the first effect. Later effects do not change what a path leads to.
2. An `updateObject` whose `target` is a path, and a `deleteLink` that names one end, MUST say what the caller needs on these objects: `permission: can_clean`, or `permission: none`. The gateway does not start otherwise. It is asked also if the effect has a `condition` that does not hold.
3. `none` waives the permission, never consent.
4. If `deleteLink` finds a link that was not there when the action asked, the action fails. A link that is made after `deleteLink` has looked is not deleted, and does not fail the action.
5. What a manifest only reads needs no permission of the caller. Restricted fields that it passes on have to be declared (Section 5.1.3).

**Effect evaluation semantics:** Effect execution is deterministic and ordered:

1. Effects run strictly in manifest order, inside one transaction.
2. CEL expressions inside effects are evaluated against the immutable action context (`params`, resolved parameter variables, `actor`, `now`) captured before the first effect.
3. Effects do not implicitly re-bind parameter variables to post-effect database state.
4. If any effect fails, the transaction is rolled back and no effects are committed.

**Parameters that were left out:** An optional parameter that the caller leaves out is not the same as one that is `null`.

1. On `updateObject`, a field whose value is a parameter that was left out stays as it is. An explicit `null` empties the field, and is refused for a required one. `false`, `0` and an empty text are values.
2. On `createObject` and `createLink`, such a field gets its `@default`, if it has one (Section 2.3.4).
3. In rules and in the data of events, both are `null`.
4. An `updateObject` of which nothing remains writes nothing: no version, no history and no object event. Its target must exist all the same. The action is audited, and its side effects run.
5. The ID of an object that does not exist, or is deleted, is refused like one that the caller may not use, with `AUTHORIZATION_DENIED`, and in development mode with `INVALID_PARAM`. It does not count as left out.

**`deleteLink` filter resolution:** When an effect specifies `type: deleteLink` with a `filter` (rather than a direct link ID), the Action Executor resolves the filter to concrete link IDs before issuing the SPI `deleteLink(type, linkId)` call. Resolution steps:

1. The executor calls `getLinks(fromId, linkType, 'outbound')` within the transaction to find matching active links.
2. It applies the filter predicates (`from`, `to`; at least one is given) to the returned set.
3. If `expect: ONE` (default) and the matched set contains != 1 link, the action fails with `LINK_RESOLUTION_AMBIGUOUS` or `LINK_NOT_FOUND`.
4. If `expect: ALL`, all matched links are deleted.
5. The resolved link IDs are recorded in the audit trail for traceability.

> **Current implementation:** the executor resolves links with cursor-paged reads inside the action transaction (outbound from `from`, or inbound to `to` when only `to` is given), skips deleted links, and deletes the matches inside the transaction. An `expect: ONE` mismatch fails the action with `EFFECT_EXECUTION_ERROR`. Links created earlier in the same action are therefore included.

The **Consent** step is REQUIRED when the Security Layer's consent manager is active (i.e., when a Domain Pack enables it). It runs after authorisation because a user can be authorised to perform an action in general but the specific data subject might have withheld consent for the relevant purpose. Consent failures produce a structured error distinct from authorisation failures:

```json
{
  "code": "CONSENT_DENIED",
  "message": "Data subject has not consented to CARE_PLANNING purpose",
  "subject": "patient-abc-123",
  "purpose": "CARE_PLANNING"
}
```

If the Execute step fails, nothing is committed. If a side effect fails, the action stands (Section 5.1.2).

### 5.4 Action API

> **Partly built.** `AffectedObject` has `typeName` instead of `type`. Links are reported as `CREATED` or `DELETED`.

```graphql
# Auto-generated mutation from the DischargePatient ActionType
type Mutation {
  dischargePatient(input: DischargePatientInput!): DischargePatientResult!
}

input DischargePatientInput {
  patient: ID!
  destination: DischargeDestination!
  notes: String
}

type DischargePatientResult {
  success: Boolean!
  actionId: ID!
  errors: [ActionError!]
  affectedObjects: [AffectedObject!]
}

type ActionError {
  code: String!
  message: String!
  field: String
}

type AffectedObject {
  type: String!
  id: ID!
  changeType: ChangeType!
}

enum ChangeType {
  CREATED
  UPDATED
  DELETED
  LINK_CREATED
  LINK_UPDATED
  LINK_DELETED
}
```

`ActionError` entries use the platform-wide error code taxonomy defined in Section 8.8.

### 5.5 Bulk Action Execution

> **Not built.**

Bulk user operations execute through the same validation/authorisation/consent/audit pipeline as single actions.

```graphql
type Mutation {
  submitBulkAction(input: BulkActionInput!): BulkActionJob!
}

input BulkActionInput {
  actionType: String!
  items: [JSON!]!
  idempotencyKey: String!
  allOrNothing: Boolean = false
  dryRun: Boolean = false
}

type BulkActionJob {
  id: ID!
  status: BulkJobStatus!
  submittedAt: DateTime!
  completedAt: DateTime
  progress: BulkProgress!
  summary: BulkSummary
  errors: [BulkItemError!]
}
```

Execution contract:

1. Each item is validated and authorised independently.
2. `dryRun: true` performs validation/authorisation/consent checks and returns impact without mutation.
3. `allOrNothing: true` runs items in a single transaction scope where supported; otherwise request is rejected.
4. Results include per-item status, error code, and correlation IDs for audit/lineage lookup.
5. Bulk jobs emit `openfoundry.bulk.progress`, `openfoundry.bulk.completed`, and `openfoundry.bulk.failed` events.
6. If `supportsBulkMutations` is `false`, the action executor MAY emulate bulk execution via chunked single-item transactions, but MUST preserve idempotency and per-item reporting semantics.

**Relationship to SPI bulk mutations:** `submitBulkAction` and `SPI.bulkMutate` operate at different layers. `submitBulkAction` is an API-layer operation that runs N action instances through the full pipeline (validation, auth, consent, preconditions, effects, audit). Each action instance produces one or more SPI mutations. When `allOrNothing: true` and the SPI advertises `supportsBulkMutations: true`, the Action Executor batches the SPI-level mutations from all items into a single `bulkMutate` call for atomicity. When `allOrNothing: false` (default), each action item executes in its own SPI transaction independently. The SPI's `bulkMutate` is never exposed directly to API consumers — it is an internal optimisation path only.

### 5.6 Action Undo

> **Not built.** Manifests with `reversible` or `undo` are refused. This covers 5.6.1 and 5.6.2.

The Action Framework supports reversible actions via auto-generated reverse manifests.

#### 5.6.1 Reversibility Declaration

Each action manifest declares its reversibility:

```yaml
action: DischargePatient
reversible: true   # Default: false

# ... preconditions, effects, sideEffects as before

undo:
  # Auto-generated from effects (createObject → deleteObject, updateObject → restore previous, deleteLink → createLink)
  # Override specific effects when auto-generation is insufficient:
  overrides:
    - effect: 0                    # Index into effects array
      undoEffect:
        type: updateObject
        target: "patient"
        set:
          status: "'ACTIVE'"

  # Side-effects triggered on undo
  sideEffects:
    - name: notifyUndoDischarge
      type: event
      config:
        type: "nhs.acute.patient.discharge_reversed"
        data:
          patientId: "patient.id"

  # Time window within which undo is permitted
  window: "PT4H"
```

#### 5.6.2 Undo Semantics

1. When `reversible: true`, the Action Executor captures a snapshot of all affected objects and links *before* applying effects. This snapshot is stored alongside the audit record.
2. The undo operation is itself an Action that passes through the full execution pipeline (validate, authorise, consent, execute, audit, emit). The actor requesting undo MUST have permission to execute the undo.
3. Auto-generated undo effects invert the original effects in reverse order: `createObject` becomes `deleteObject(soft)`, `updateObject` restores the pre-effect field values from the snapshot, `deleteLink` becomes `createLink` with the original properties.
4. The `window` field limits how long after execution an undo is permitted. After the window expires, undo requests are rejected with `UNDO_WINDOW_EXPIRED`.
5. Undo is not recursive — undoing an undo is not supported. To re-apply, the original action must be submitted again.
6. Actions with non-reversible side-effects (e.g., sent emails, external API calls) SHOULD set `reversible: false` or document that undo reverses only ontology state, not external side-effects.

### 5.7 AI-Ready Action Envelope

Actions and Functions are designed to be invocable as tools by external AI agents (LLMs, workflow orchestrators). The platform exposes a machine-readable tool registry.

#### 5.7.1 Tool Discovery Endpoint

> **Partly built.** `availableTools` lists actions, not functions. `dryRunSupported` is always false and `tags` is empty. `requiredPermissions` are those that the pack states on the parameters, as `patient:can_admit`; `requiredRoles` are those of `@actionType(roles: ...)`, of which the caller needs one, or none if the list is empty. The consent of whoever an object is about comes on top.

```graphql
type Query {
  """Returns all ActionTypes and Functions as tool descriptions."""
  availableTools(filter: ToolFilter): [ToolDescriptor!]!
}

input ToolFilter {
  kind: ToolKind           # ACTION, FUNCTION, or both
  tags: [String!]          # Domain Pack tags
}

type ToolDescriptor {
  name: String!
  kind: ToolKind!
  description: String!
  parameters: JSON!          # JSON Schema for input parameters
  returnType: JSON!          # JSON Schema for output
  requiredPermissions: [String!]!
  requiredRoles: [String!]!
  dryRunSupported: Boolean!
  tags: [String!]!
}

enum ToolKind { ACTION FUNCTION }
```

#### 5.7.2 Agent Execution Mode

> **Not built.**

When an external agent invokes an action, it uses the standard action API with an additional `agentContext` header:

```json
{
  "agentId": "agent-scheduling-bot",
  "conversationId": "conv-xyz",
  "dryRun": true,
  "policyGuard": true
}
```

Agent execution semantics:

1. `dryRun: true` validates the action, evaluates preconditions, and returns the projected effects *without* committing. This allows the agent to preview consequences before applying.
2. `policyGuard: true` (default for agent context) requires explicit human approval for actions tagged as `highRisk` in the manifest. The action is held in `PENDING_APPROVAL` state until a human confirms or rejects.
3. All agent-initiated actions are tagged in the audit trail with the `agentId` and `conversationId` for traceability.
4. The `ToolDescriptor.parameters` field exports a JSON Schema that is directly compatible with OpenAI function-calling, Anthropic tool-use, and similar LLM tool interfaces.

---

## 6. Sync Engine

> **Not built.** No data is synchronised. Libraries for connectors, mapping, transforms, conflicts and overlays exist in `packages/sync`, but no service runs them, and the `sync-engine` service only answers health checks. A pack's connector files are read and logged. This covers the whole chapter.

The Sync Engine keeps the ontology in sync with external source systems.

### 6.1 Connector Interface

```typescript
interface Connector {
  // Identity
  name: string;
  version: string;

  // Lifecycle
  initialize(config: ConnectorConfig): Promise<void>;
  shutdown(): Promise<void>;
  healthCheck(): Promise<HealthStatus>;

  // Discovery
  discoverSchema(): Promise<SourceSchema>;

  // Extraction
  fullExtract(table: string, options?: ExtractOptions): AsyncIterable<SourceRecord>;
  incrementalExtract(table: string, since: Checkpoint): AsyncIterable<SourceRecord>;

  // Backpressure
  pause(): Promise<void>;
  resume(): Promise<void>;

  // Writeback (optional)
  write?(record: WritebackRecord): Promise<WritebackResult>;
}

interface SourceRecord {
  table: string;
  key: Record<string, any>;
  data: Record<string, any>;
  operation: 'INSERT' | 'UPDATE' | 'DELETE';
  timestamp: DateTime;
  checkpoint: Checkpoint;
}

interface ExtractOptions {
  batchSize?: number;           // Max records per batch. Default: 1000.
  maxRecordsPerSecond?: number; // Rate limit. Default: unlimited.
}
```

### 6.2 Backpressure and Flow Control

The Sync Engine implements backpressure to prevent overwhelming the Ontology Engine during high-throughput ingestion (e.g., initial full extracts or batch reconciliation from busy source systems).

#### 6.2.1 Pull-Based Consumption

The `AsyncIterable` pattern in the connector interface is inherently pull-based — the Sync Engine requests the next batch only when it has capacity. Connectors MUST NOT push records faster than the engine pulls them.

#### 6.2.2 Rate Limiting

Each datasource binding MAY configure a rate limit:

```yaml
sync:
  mode: CDC
  rateLimit:
    maxRecordsPerSecond: 500    # Max throughput from this connector
    maxConcurrentBatches: 4     # Max batches being mapped/written concurrently
    burstSize: 2000             # Allow short bursts up to this size
```

#### 6.2.3 Circuit Breaker

The Sync Engine monitors the Ontology Engine's response latency and error rate. If the engine becomes overloaded, the Sync Engine:

1. Pauses all connectors via `pause()`.
2. Waits for the engine to recover (latency returns below threshold).
3. Resumes connectors via `resume()`.

This prevents cascade failures during load spikes.

#### 6.2.4 Initial Full Extract

The CDC sync latency target of < 30 seconds (Section 13.1) applies to **steady-state incremental sync only**. Initial full extracts are not subject to this target and are expected to take significantly longer depending on source data volume. Full extracts run at the configured `rateLimit` and produce progress events (`openfoundry.sync.fullextract.progress`) reporting records processed and estimated time remaining.

### 6.3 Datasource Mapping

Each Datasource binding maps source records to ontology objects. Mappings are declared in YAML.

```yaml
# datasources/pas-patients.yaml
datasource: PAS_Patients
connector: jdbc
connection:
  url: "jdbc:postgresql://pas-db:5432/pas"
  table: "patients"

mapping:
  objectType: Patient
  primaryKey:
    source: "patient_id"
    target: "id"
    transform: "prefix('patient-')"

  properties:
    nhsNumber:
      source: "nhs_no"
    name:
      source: "surname"
      transform: "concat(title, ' ', forename, ' ', surname)"
    dateOfBirth:
      source: "dob"
      transform: "parseDate('dd/MM/yyyy')"
    status:
      source: "discharge_date"
      transform: "ifPresent('DISCHARGED', 'ACTIVE')"

  links:
    - linkType: AdmittedTo
      toType: Ward
      toKey:
        source: "ward_code"
        target: "id"
        transform: "prefix('ward-')"
      properties:
        admissionDate:
          source: "admission_datetime"

sync:
  mode: CDC           # CDC | POLLING | BATCH
  interval: null      # Only for POLLING/BATCH
  conflictResolution: SOURCE_PRIORITY
  rateLimit:
    maxRecordsPerSecond: 500
```

### 6.4 Overlay Ingestion Mode

Open Foundry supports an **overlay** (read-through) ingestion mode that maps existing source system schemas to ODL types without requiring a full data migration. This reduces time-to-value by allowing the ontology to query source data in place.

```yaml
# datasources/pas-patients-overlay.yaml
datasource: PAS_Patients_Overlay
connector: jdbc
connection:
  url: "jdbc:postgresql://pas-db:5432/pas"
  table: "patients"

mapping:
  objectType: Patient
  primaryKey:
    source: "patient_id"
    target: "id"
    transform: "prefix('patient-')"
  properties:
    nhsNumber: { source: "nhs_no" }
    name: { source: "surname", transform: "concat(title, ' ', forename, ' ', surname)" }
    dateOfBirth: { source: "dob", transform: "parseDate('dd/MM/yyyy')" }
    status: { source: "discharge_date", transform: "ifPresent('DISCHARGED', 'ACTIVE')" }

sync:
  mode: OVERLAY          # New mode: read-through, no local copy
  cacheStrategy: TTL
  cacheTTL: "PT5M"       # Cache reads for 5 minutes
  writeback: false        # Read-only projection
```

#### 6.4.1 Overlay Semantics

1. In `OVERLAY` mode, the Sync Engine does **not** extract and store objects in the ontology store. Instead, when the Ontology Engine receives a query for the mapped ObjectType, it delegates to the connector in real time, applies the mapping transforms, and returns the result as if it were a native ontology object.
2. Overlay results are cached locally (using the specified `cacheStrategy` and `cacheTTL`) to avoid redundant source queries. Cache invalidation is time-based only — CDC is not used in overlay mode.
3. Overlay objects are **read-only**. Mutations (Actions) that target overlay objects are rejected with `OVERLAY_READ_ONLY` unless the datasource binding sets `writeback: true` and the connector implements the `write` method.
4. Overlay objects participate in the security pipeline (ReBAC checks, field redaction, consent) identically to native objects. The source system is not aware of Open Foundry's permission model.
5. Overlay objects do **not** have version histories or lineage records. Lineage is reported as `{ kind: 'OVERLAY', connector, sourceSystem, sourcePointer }`.
6. A datasource MAY be migrated from `OVERLAY` to `CDC`/`POLLING`/`BATCH` mode without changing the ODL schema. The migration triggers a full extract that populates the ontology store, after which the overlay cache is disabled.

This mode enables a phased rollout: connect, demonstrate value via queries and dashboards, then migrate to full ingestion when ready.

### 6.5 Transform Functions

Mapping transforms are composable functions.

| Function | Description | Example |
|----------|-------------|---------|
| `concat(...)` | Concatenate strings | `concat(first, ' ', last)` |
| `prefix(str)` | Prepend a string | `prefix('patient-')` |
| `suffix(str)` | Append a string | |
| `parseDate(fmt)` | Parse date with format | `parseDate('dd/MM/yyyy')` |
| `parseDateTime(fmt)` | Parse datetime with format | |
| `toUpper()` | Uppercase | |
| `toLower()` | Lowercase | |
| `trim()` | Strip whitespace | |
| `ifPresent(thenVal, elseVal)` | If the source field is non-null, return `thenVal`; otherwise return `elseVal` | `ifPresent('DISCHARGED', 'ACTIVE')` |
| `coalesce(fallback)` | Return the source value if non-null, otherwise return the fallback | `coalesce('UNKNOWN')` |
| `map(mapping)` | Value mapping | `map({ 'M': 'MALE', 'F': 'FEMALE' })` |
| `lookup(datasource, key)` | Cross-reference another datasource | `lookup('wards', 'ward_code')` |
| `hash(algorithm)` | Hash for pseudonymisation | `hash('sha256')` |
| `custom(fn)` | Call a registered custom function | `custom('nhsNumberChecksum')` |

### 6.6 Conflict Resolution

When multiple sources provide conflicting data for the same object.

| Strategy | Behaviour |
|----------|-----------|
| `LAST_WRITE_WINS` | Most recent timestamp wins. Default. |
| `SOURCE_PRIORITY` | Configurable priority ordering of sources. Highest-priority source wins. |
| `MERGE` | Non-conflicting fields merged. Conflicting fields flagged for manual resolution. |
| `CUSTOM` | Delegated to a registered conflict resolution function. |

Conflicts are logged as events (`openfoundry.sync.conflict`) with full details of both values and the resolution applied.

### 6.7 Reference Connectors

| Connector | Protocol | Notes |
|-----------|----------|-------|
| `jdbc` | JDBC (any SQL DB) | CDC via Debezium. Polling fallback. Requires Debezium connector configuration tuned for the < 30s CDC target (e.g., `poll.interval.ms` ≤ 1000). |
| `fhir` | FHIR R4 REST | Maps FHIR Resources to ObjectTypes natively. |
| `hl7v2` | MLLP / TCP | Parses ADT, ORM, ORU message types. |
| `csv` | File system | For manual imports. Watches a directory. |
| `rest` | HTTP REST | Generic REST API connector with configurable auth. |
| `kafka` | Kafka consumer | Consume events from an existing Kafka topic. |
| `nhs-spine` | NHS Spine SMSP | PDS (demographics), SDS (directory), e-RS (referrals). Part of Healthcare Domain Pack. |

---

## 7. Security and Governance

### 7.1 Access Control Model

Open Foundry uses Relationship-Based Access Control (ReBAC), after the model of Google Zanzibar. Permissions are derived from the ontology graph itself — not from static role tables. The rules are written in the OpenFGA language, and checked in the database that holds the objects, by the same query that reads them. No OpenFGA server is needed.

#### 7.1.1 Authorisation Model

Packs define the authorisation model in the OpenFGA language. Every ObjectType needs rules in the pack that defines it, with at least `viewer`, which every read asks for. Nothing is generated or added.

```
model
  schema 1.1

type user

type ward
  relations
    define assigned: [user]
    define viewer: assigned
    define editor: assigned

type patient
  relations
    define admitted_to: [ward]
    define viewer: viewer from admitted_to
    define editor: editor from admitted_to
    define clinician: [user]
    define can_discharge: clinician
```

This model encodes: a user assigned to a ward can view and edit patients admitted to that ward. A user designated as a patient's clinician can discharge that patient. Permissions traverse the graph — when a patient moves wards, their visibility changes automatically.

**Relations between objects.** `admitted_to: [ward]` leads from a patient to a ward. The schema says what stands behind it:

```graphql
type Patient @objectType {
  id: ID! @primary
  currentWard: Ward @link(type: "AdmittedTo", direction: OUTBOUND) @relation(name: "admitted_to")
}
```

1. Each relation to another object MUST have exactly one field with `@relation`, on the type that has the relation. The field leads to the type that the rule names. A pack where one is missing, or stands behind nothing, is refused.
2. The field is a link, from either end, or holds an ID. A list of links counts with every link in it. A field with `history: true` is refused, since links that are over would still give access.
3. Access through a link or a field is never stored by itself: it begins and ends with the link, or with the value of the field.

**Grants.** What the rules define as `[user]`, such as `assigned`, is given to one user for one object, and taken away again, through the relationships API. The object has to be in the tenant of the caller, and a grant counts in that tenant only. A grant or its removal is stored together with its audit record, or not at all.

#### 7.1.2 Permission Levels

> **Partly built.** There is no permission for a whole type, or for editing a single field.

| Level | Scope | Examples |
|-------|-------|---------|
| Schema-level | Which ObjectTypes/Properties a role can access | "Analysts can read Patient but not the `name` field" |
| Object-level | Which specific instances, derived from graph relationships | "Nurse Alice can see patients on her ward" |
| Action-level | Which ActionTypes a role can execute on which objects | "Only Consultants can execute ScheduleSurgery" |
| Field-level | Which properties are visible/editable per role | "Receptionists can see demographics but not clinical notes" |

#### 7.1.3 Field-Level Security Behaviour

> **Partly built.** The primary field keeps the nullability declared for it, and must be named `id`.

**Field permissions.** A pack says which roles see which fields of an object or link type:

```yaml
- objectType: Patient
  alwaysVisible: [status]
  fieldsByRole:
    clinician: [nhsNumber, name, clinicalNotes]
    receptionist: [nhsNumber, name]
  hidden: [importKey]
```

1. The roles are those of the caller's login, matched by their exact name. A caller sees what any of their roles sees.
2. If a type is listed, each of its stored fields MUST be named: under roles, under `alwaysVisible`, or under `hidden`, and in only one of the three. A pack where one is missing is refused. The primary field is always visible and MUST NOT be named.
3. A type with a `@sensitive` field MUST be listed, and the field MUST NOT be under `alwaysVisible`.
4. A type that is not listed shows all its fields to whoever may see the object.

Returning `null` for a non-null (`!`) field would trigger GraphQL's null-bubbling behaviour, which propagates the null up to the nearest nullable parent and can destroy entire response subtrees. Because Open Foundry always supports field-level redaction, the generated GraphQL API wraps non-primary ObjectType fields in a nullable envelope in all deployments.

**Schema transformation:** The ODL compiler generates the *public* GraphQL schema with all non-primary ObjectType fields as nullable, regardless of their ODL nullability. The ODL-declared nullability (`!`) is enforced at the Ontology Engine level (writes are rejected if a required field is missing), not at the GraphQL transport level. This means:

- ODL: `name: String!` → Generated GraphQL: `name: String` (nullable in transport)
- ODL: `id: ID! @primary` → Generated GraphQL: `id: ID!` (primary keys are never redacted)

Fields marked `@primary` are always non-null in the generated schema because they are never redacted — you cannot see an object at all if you lack permission for its identifier.

When a user requests an object but lacks permission for specific fields, the API returns the object with **unpermitted fields set to `null`** and a `_redactedFields` metadata array listing which fields were withheld:

```json
{
  "data": {
    "patient": {
      "id": "patient-abc-123",
      "nhsNumber": "1234567890",
      "name": null,
      "clinicalNotes": null,
      "_redactedFields": ["name", "clinicalNotes"]
    }
  }
}
```

Every generated ObjectType includes `_redactedFields: [String!]` and `_consentRestricted: Boolean` (see Section 7.3.1). Clients MAY inspect `_redactedFields` to distinguish "null because the value is null" from "null because you lack permission".

**Field restrictions on query inputs.** A caller cannot reach a hidden field through a query either. Each check uses the names the client sent, and applies only when the caller has field restrictions:

- **Lists.** REST checks the filter (a REST list takes no sort); GraphQL checks the filter and `orderBy`. `_id` counts as the type's primary field, and only the platform's system fields (`_createdAt`, `_deletedAt`, ...) are exempt.
- **Saved Object Sets** (REST): executing a set checks its stored filter and sort by the list rules; aggregating over a set checks the set's filter and the aggregation's fields, `groupBy`, filter and `orderBy` by the aggregate rules (the set's own sort is not used). The `limit` of a set is for executing it; its aggregation covers all that match.
- **Aggregates** (REST and GraphQL): fields, `groupBy`, filter, and on REST the fields behind `orderBy` (GraphQL aggregates take no `orderBy`). Each name must be in the caller's visible set (`count(*)` names none); there is no system-field exemption. An `orderBy` may name the aggregate's outputs, by alias or by implicit name (`<fn>_<field>`, such as `count_*`), unless the name is also a declared field, which is then checked as that field.
- **Search** (REST and GraphQL): named fields must be visible (`_id` as the primary field; no system-field exemption); a GraphQL search's `filter` follows the list rules. If such a caller names no fields, the API searches the visible, stored (not primary, `@computed` or `@link`), single-valued `String` properties whose names do not start with `_`. An empty list searches nothing: GraphQL `fields: []`, or a REST `fields` value with only separators (`fields=,`); an empty REST `fields=` counts as naming no fields. REST reads every `fields` parameter (`?fields=a&fields=b`, each comma-separated).

The request is checked first, whether or not there is anything to see, and an empty result has one form: a count is 0, and a page states the offset that was asked for. Otherwise the answer would tell somebody who has permission that a person has refused. Totals, groups and pages cover only what the caller may see, however much matches.

A hidden field is refused: REST answers 403 (`FORBIDDEN`), GraphQL with `extensions.openfoundry.code` `FORBIDDEN`. Callers without field restrictions are not checked, and their searches use the provider defaults (§8.1).

#### 7.1.4 Permission Evaluation

Every API request:

1. Authenticates the caller (via OIDC token), which gives their user ID, roles and tenant.
2. Reads only what the caller may see. The permission `viewer`, and the consent of everybody whom an object is about (Section 7.3), are conditions of the query itself, so that a list, its total, a search and an aggregate agree.
3. Redacts fields per Section 7.1.3. Which fields a user sees depends on the roles in their token and the pack's field permissions, not on grants.

An object that the tenant does not have is answered like one that the caller may not see, with `FORBIDDEN` (403), also if somebody once had a grant on it. In development mode, where everybody has every permission, asking for it by its ID is a 404.

**Actions.** An ActionType says what its caller needs:

```graphql
type TransferWard @actionType(roles: ["clinician", "nurse_in_charge"]) {
  patient: Patient! @param(permission: "can_transfer")
  toWard: Ward! @param(permission: "viewer")
  toBed: Bed @param(permission: "editor")
}
```

1. **Every parameter that is an object** names a permission, which the rules of its type must have. An optional object is checked if it is given. In a list every object is checked. A list holds at most 1,000, and a required one at least one.
2. **`roles`** are those of the token, and one of them is enough. An action without a required object must have them.
3. **Both are checked before anything is read.** The answer is `AUTHORIZATION_DENIED`. It depends on the roles and grants of the caller, not on what is stored. The refusal is audited.
4. **What else the action changes** needs what its manifest says (Section 5.3).
5. **Whether the objects belong together** is not a question of permission. A precondition has to check it, such as `sar.caseRef == investigationCase.id`.

#### 7.1.5 How Much a Check Costs

> **Partly built.** The total of a search is exact. For a user who sees tens of thousands of objects among a million, that takes seconds.

1. A list, a search or an aggregate MUST be answered by queries that hold the conditions of Section 7.1.4, not by reading first and filtering after. The same holds for the links of an object, and one query finds those of all objects on a page.
2. The query starts from what the user was given if that is little, and otherwise from the objects.
3. Nothing is kept from one request to the next, so that a change counts from the next request on. Within a request, whether somebody may see an object whose links they ask for is asked once. At each event of a subscription it is asked again.

#### 7.1.6 If a Check Cannot Be Made

Permissions, grants and consent are in the same database as the objects. If it cannot be reached, a request fails with an error of the category `system`; nothing is shown, and no action is run. The system MUST NOT degrade to allowing what it cannot check. A token is verified with the keys of the identity provider, and refused if there are none.

### 7.2 Audit Trail

> **Partly built.** Actions, relationship changes, consent records, emergency access and reads are audited. Actions that have an invalid parameter, or that fail while they write, are not. The record of an action is written after it has been committed. Retention cannot be configured.

Every operation produces an immutable audit record.

```typescript
interface AuditRecord {
  id: string;
  timestamp: DateTime;
  traceId: string;          // OpenTelemetry trace ID for correlation
  tenantId?: string;        // Missing only in records of v0.4 whose tenant is not certain
  actor: {
    type: 'user' | 'system' | 'connector';
    id: string;
    roles: string[];
    ip?: string;
  };
  operation: {
    type: 'read' | 'create' | 'update' | 'delete' | 'action' | 'query' | 'link' | 'unlink';
    objectType?: string;
    objectId?: string;
    actionType?: string;
    actionId?: string;
  };
  pack?: { name: string; version: string };  // Whose action it was
  changes?: {                                // What it wrote, one entry for each object and link
    type: string;
    id: string;
    change: 'created' | 'updated' | 'deleted';
    before: number | null;                   // Versions
    after: number | null;
    fields: string[];                        // Names of the fields that it wrote
    from?: { type: string; id: string };     // The ends of a link
    to?: { type: string; id: string };
  }[];
  objects?: {                                // What a read gave out, or an action used, one entry for each object and link
    type: string;
    id: string;
    version?: number;                        // Not of one that was only named
    withheld?: true;                         // Only shown as withheld
    from?: { type: string; id: string };     // The ends of a link
    to?: { type: string; id: string };
    about?: {                                // Everybody whom it is about
      type: string;
      id?: string;                           // Missing if nobody has the ID that is stored
      purpose?: string;
      ground?: 'consent' | 'exemption' | 'emergency' | 'despiteRefusal';  // What let the user in. Missing if this person withholds it
      emergencyAccess?: string;
    }[];
  }[];
  code?: string;                             // Why it was refused or failed
  detail: {
    result?: 'success' | 'denied' | 'error';
    consentDecision?: 'granted' | 'denied' | 'not_required';
    subject?: string;                        // Of a grant
    relation?: string;
    subjectType?: string;                    // Of a consent, and of emergency access
    purpose?: string;
    decision?: string;
    emergencyAccess?: string;                // The ID of one that was opened (`create`) or ended (`update`)
    kind?: 'object' | 'history' | 'links' | 'field' | 'list' | 'search' | 'aggregate' | 'export' | 'event';  // Of a read
    fields?: string[];                       // Names of the fields that the answer has of each object
    field?: string;                          // The field that was followed
    event?: string;                          // The ID of the event that a subscriber was given
    consent?: { subjectType: string; subject: string; purpose: string; decision: string }[];  // That an action recorded
  };
}
```

An audit record MUST NOT hold the values of fields, evidence of consent, or texts of errors. What a field held is in the history of the object, by the version. A refusal names an object or a person only if it was found in the tenant of the caller. Records of v0.4 keep what they hold: values in `before` and `after`, and texts in `denialReason`.

Audit records are stored in an append-only log, separate from the ontology store. The database refuses to modify or delete them. The one exception is that the values in a record of v0.4 can be taken out. Retention is configurable per deployment.

A grant, a revocation, a decision about consent, or emergency access that is opened or ended through the API is stored in one transaction with its audit record. If the record cannot be stored, nothing has changed. The record of an action, which can also hold decisions, is written just after it commits.

**Reads.** A read by a user is audited if the type says `auditReads: true`, or says nothing and is about a data subject. A read of links is audited if the type at either end is.

1. The record MUST be stored before the answer is given, by every interface, and before a subscriber is given an event. If it cannot be stored, the read fails with an error of the category `system`.
2. It names each object and link that the answer has, by type, ID and version, everybody whom it is about, and the ground on which consent let the reader in, as it was found by the query that read it.
3. It has the names of the fields that the answer has, without those that are hidden from the reader. It MUST NOT have values, filters, or the text of a search.
4. What a read refuses is audited with a `code`. Without permission, the ID that was asked for is not recorded.
5. An aggregate, and a total without its list, are recorded with the type and fields, and not with the objects that were counted. Groups that are audited objects are named.
6. The definition of a saved set is no data about anybody, and reading it is not audited. Running the set is.

**Actions.** The record of an action names in `objects` what it was given and what its rules and effects looked at, with everybody whom these are about and the ground for each. Nobody is asked about a parameter with `despiteRefusal`, and the record says so; if the action also got the same object in another way, it is there twice, with both grounds. Links that were only followed are not listed. If a precondition does not hold, the action is audited as refused, without the message. A refusal has in `objects` what the action had gone by until then.

Audit records MUST include the OpenTelemetry `traceId` so that they can be correlated with distributed traces for debugging.

#### 7.2.1 Audit Query API

> **Not built.** Read `audit.audit_records` in the database.

The platform MUST expose a query interface for audit records. Audit queries are themselves audited.

```typescript
interface AuditStore {
  queryAuditRecords(filter: AuditFilter, options?: AuditQueryOptions): Promise<AuditPage>;
  getAuditRecord(id: string): Promise<AuditRecord | null>;
  getAuditTrail(objectType: string, objectId: string, options?: AuditQueryOptions): Promise<AuditPage>;
}

interface AuditFilter {
  actorId?: string;
  actorType?: 'user' | 'system' | 'connector';
  operationType?: ('read' | 'create' | 'update' | 'delete' | 'action' | 'query' | 'link' | 'unlink')[];
  objectType?: string;
  objectId?: string;
  actionType?: string;
  result?: 'success' | 'denied' | 'error';
  timeRange?: { from: DateTime; to: DateTime };
  traceId?: string;
}

interface AuditQueryOptions {
  limit?: number;
  offset?: number;
  orderBy?: { field: 'timestamp'; direction: 'asc' | 'desc' };
}

interface AuditPage {
  records: AuditRecord[];
  totalCount: number;
  hasMore: boolean;
}
```

The GraphQL API exposes audit queries as:

```graphql
type Query {
  auditRecords(filter: AuditFilterInput, first: Int, after: String): AuditRecordConnection!
  auditTrail(objectType: String!, objectId: ID!, first: Int, after: String): AuditRecordConnection!
}
```

Audit query access MUST be restricted to users with the `audit:read` permission. Records of v0.4 hold values, to which field-level redaction applies: auditors see only the fields they are permitted to view on the underlying object type.

### 7.3 Consent Management

> **Partly built.** There is no API to read consent records or manage opt-outs.

Every decision is kept, with the type and ID of the person, the purpose, the evidence, and who recorded it and when. The last one for a person and purpose counts. A decision is only taken for somebody whom the tenant has, deleted or not.

The consent layer is **integrated into the Action and Query execution pipelines** (not a standalone bolt-on). When activated by a Domain Pack, consent checks run as part of every data access operation.

Whether somebody consents is part of the checks of Section 7.1.4. What the packs and the API record goes through:

```typescript
interface ConsentManager {
  // Part of the transaction, and rolled back with it
  recordConsent(subject: ConsentSubject, purpose: DataPurpose, decision: 'GRANT' | 'DENY', evidence: string | undefined,
                tenantId: string, txn: Transaction, recordedBy: string): Promise<void>;
}

// What data is used for, such as DIRECT_CARE or KYC. The packs name the purposes.
type DataPurpose = string;

// Two types can have the same ID.
interface ConsentSubject { type: string; id: string }
```

**Whose consent counts** is said in the `pack.yaml` of the pack that defines the type. A pack with a schema MUST say it, `{}` for nobody:

```yaml
dataSubjects:
  Patient:
    purpose: DIRECT_CARE   # what reads of a patient, and actions on one, are for
    exemption: viewer      # Section 7.3.3
consentPurposes:           # what else consent can be recorded for
  - RESEARCH
```

1. The consent of each person is asked for the purpose of their type.
2. The settings of v0.4 (`CONSENT_SUBJECT_TYPES`, `CONSENT_PURPOSES`, `DEFAULT_CONSENT_PURPOSE`, `CONSENT_EXEMPTION_PURPOSE`) may still be set if they say the same as the packs. Otherwise the gateway does not start.
3. A LinkType with such a person at exactly one end MUST have `aboutSubject`. `REQUIRED` and `OPTIONAL` make the object at the other end a record about them; `NONE` does not.
4. The fields of a LinkType cannot refer to objects.

#### 7.3.1 Consent in the Query Pipeline

> **Partly built.** A FHIR or CDM read of one record is refused (403) instead of giving a reduced record.

For read operations, consent is a condition of the query beside the permission (Section 7.1.4):

1. Without permission, nothing is said about consent.
2. An object is about a data subject if it is one (e.g., Patient), refers to one in a field (e.g., `DischargeRecord.patient`), or has a link to one whose type says so with `aboutSubject`. Everybody whom it is about has to consent, each for the purpose of their type. If a field or link that is required leads to nobody, the object is withheld. Objects of any other type have no data subject and are not subject to consent.
3. If consent is denied, the object is either excluded from results (for list queries) or returned with all fields redacted except the identifier (if the client asked for it by that identifier), with `_consentRestricted: true`. This field is part of the generated schema (see Section 8.1.1).
4. A link needs permission for the objects at both its ends, and the consent of a data subject at either, whichever end it is listed from: it says that both exist. Otherwise it is left out, and so is the object that a field leads to, unless the field says `showWithheld` (Section 7.3.5). Fields that follow links from a withheld object return nothing.
   A history leaves out the versions of a record that were about somebody who refuses, checked with the people whom the version names and those to whom links lead now, and keeps the numbers of the others, by which they are found in the audit. So a gap tells that a version is withheld, but not whom it was about.
5. Lists, totals, searches and aggregates cover only objects whose subjects consent, however many match. Section 7.3.5 has the one exception.

#### 7.3.2 Consent in the Action Pipeline

For write operations, the consent check is a dedicated step in the execution pipeline (see Section 5.3). It covers every data subject that the action reaches: in its parameters, at the end of a path or on the way, in a rule, a value, an event or a target, at the other end of links that it deletes, and whomever one of these objects refers to. If the subject of one of them cannot be identified, the action is refused. An exception are parameters with `despiteRefusal` (Section 7.3.5). Somebody whom the action has just created is not asked. A consent denial prevents the action from executing and returns a `CONSENT_DENIED` error.

#### 7.3.3 Legitimate-Relationship Exemption (NHS Direct Care)

A pack can name an **`exemption`** for a type of person: a permission of that type. Whoever has it on the subject needs no recorded decision for the purpose of the type. It is **off by default** and enabled per deployment (`CONSENT_DIRECT_CARE_EXEMPTION`). A recorded refusal wins over it. For now only one type can have an exemption that is enabled; with more the gateway does not start. The NHS pack names `viewer`, which is the direct-care exemption under Section 251 of the NHS Act 2006; the mechanism itself is purpose-agnostic. It MAY be overridden by subject-level opt-outs (e.g. the NHS National Data Opt-Out service).

#### 7.3.4 Consent Revocation

> **Partly built.** Nothing is published when somebody refuses, and a subscription stays open, without showing anything more about them.

Consent is taken back by recording a `DENY`:

1. **From the next request on** it counts everywhere, as no decision is kept in a cache. What has passed its check before may still be answered.
2. **Waiting for grants.** A refusal through the API is stored only once grants and decisions that the API is storing in the tenant at the time are done.
3. **Active subscriptions.** Each event is checked when it is delivered. Subscriptions that deliver data about the subject SHOULD be terminated with a `CONSENT_REVOKED` close reason.
4. **Audit:** a decision through the API is stored together with its audit record, or not at all. That of an action is stored with the action, whose audit record follows (Section 5.3).
5. **Event emission:** An `openfoundry.consent.revoked` event SHOULD be published, enabling downstream consumers to react (e.g., purging cached query results).

#### 7.3.5 What a Refusal Does Not Stop

A pack can say where a refusal must not stand in the way:

| Declaration | Meaning |
|---|---|
| `@param(despiteRefusal: true)` | The action goes on although a person whom the object is about refused, or has decided nothing. Nobody is asked |
| `@link(showWithheld: true)` | The list has a withheld object in its place, with its ID and `_consentRestricted: true`, and every other field null, as if it was asked for by its ID. Otherwise it is left out |
| `dataSubjects.<Type>.emergencyAccess` | The permission with which somebody can see a person who refused, in an emergency. Without it there is no emergency access to people of this type |

1. `despiteRefusal` MUST be on an object that is about a data subject, in the pack that names that subject under `dataSubjects`.
2. It is for what the parameter gives, and for nothing else. If the action reaches the same person in another way (by another parameter, a path, or a link that it deletes), their consent is needed there as always, unless that parameter has `despiteRefusal` too. The caller needs the permission of the parameter all the same.
   The answer of an action names what it changed by type and ID, with no values. What a precondition says when it fails is said to everybody who may run the action, so a pack should not say there what a refusal withholds.
   Events and webhooks of the action are sent for those who refused, too.
3. `showWithheld` MUST be on a list of objects that are about data subjects, by a link type that can lead to several of them. It is for that field in GraphQL. Links themselves are still left out (Section 7.3.1), and what the caller has no permission for never shows.
4. The two arguments are `true`, or left out.

**Emergency access.** `openEmergencyAccess` (GraphQL) and `POST /api/v1/emergency-access` take a person and a `reason`. For one hour the decision of this person, an opt-out, or the lack of a decision does not count for the user who opened it, for the purpose of the type of the person.

1. It gives no permission. Whoever opens it MUST have the permission that the pack names, on that person. Without it, or if there is nobody with this ID, the answer is the same: `FORBIDDEN`.
2. It counts wherever consent does: for the person and for records about them, in lists, totals, links, histories, actions, subscriptions, FHIR and CDM. A record that is about somebody else too still needs their consent.
3. It ends after an hour, or when the one who opened it ends it, with `endEmergencyAccess` or `DELETE /api/v1/emergency-access/{id}`. This ends all that they have open to this person. To end one that is over changes nothing.
4. Somebody who loses the permission that opened it within the hour keeps the access to what they still have another permission for, such as the record of a discharge.
5. Opening and ending are stored together with their audit record, or not at all. An attempt without permission is audited, without the ID that was given. The reason is kept with the access, in `access.emergency`, and is not in the audit.
6. The refusal itself stays on record, and counts for everybody else.

### 7.4 Authentication

> **Partly built.** OIDC only: no SAML, mTLS or API keys. Groups are not turned into relationships.

Open Foundry does not manage credentials. It delegates to external identity providers via:

| Protocol | Use Case |
|----------|----------|
| OIDC (OpenID Connect) | Web and API authentication. Primary method. |
| SAML 2.0 | Enterprise SSO federation. |
| mTLS | Service-to-service authentication (inter-instance, connectors). |
| API Key | System integrations where OIDC is impractical. Scoped and rotatable. |

The platform extracts user identity, roles, and group memberships from the OIDC token and maps them to the authorisation model.

### 7.5 Multi-Tenancy Model

> **Partly built.** Objects, links and consent are kept per tenant. There are no quotas per tenant.

Open Foundry uses a **shared control plane + logically isolated tenant data planes** model.

Tenant model contract:

1. Every request MUST carry a required `tenantId` resolved from auth context or API key scope.
2. SPI reads/writes are tenant-scoped and MUST reject missing/invalid tenant context.
3. A grant belongs to one tenant, and gives access to an object of that tenant only, also if another has an object with the same ID.
4. Event topics/streams include tenant partition keys; consumers MUST subscribe within tenant scope only.
5. Audit and lineage records include `tenantId` and are queryable only within tenant boundary.
6. Federation is instance-to-instance and tenant-scoped; cross-tenant federation within the same instance is forbidden unless explicitly bridged by an admin-controlled export workflow.
7. Quotas and rate limits are enforced at tenant and principal levels (see Section 8.7).

Deployment profiles:

- **Shared cluster** — multiple tenants in one cluster with strict logical isolation.
- **Dedicated tenant cluster** — one tenant per cluster for stronger isolation/compliance.

Both profiles MUST expose the same API and security semantics.

---

## 8. Query and API Layer

### 8.1 Auto-Generated GraphQL API

> **Partly built.** The FHIR and CDM parts depend on the capabilities that packs declare, not on those of the storage provider.

The ODL schema is compiled into a full GraphQL API. The compilation is deterministic for a given ODL schema and capability profile (from `StorageCapabilities`) — the same inputs produce the same GraphQL API.

#### 8.1.1 Generated Query Types

> **Partly built.** Search returns `SearchResult_Foo` with scored hits. `searchAll` and `typeahead` do not exist, and `last` works only with `before`.

For each ObjectType `Foo`, the compiler generates:

```graphql
type Query {
  # Single object by ID
  foo(id: ID!): Foo

  # Filtered list with pagination
  foos(
    filter: FooFilter
    orderBy: FooOrderBy
    first: Int
    after: String
    last: Int
    before: String
  ): FooConnection!

  # Full-text search across all indexed fields
  # Generated only when supportsFullTextSearch = true
  searchFoos(query: String!, first: Int): FooConnection!

  # Cross-type discovery search
  # Generated only when supportsFullTextSearch = true
  searchAll(query: String!, types: [String!], first: Int): SearchResultConnection!

  # Low-latency typeahead
  # Generated only when supportsFullTextSearch = true
  typeahead(query: String!, types: [String!], limit: Int = 10): [TypeaheadHit!]!
}

# Relay-style pagination
type FooConnection {
  edges: [FooEdge!]!
  pageInfo: PageInfo!
  totalCount: Int              # Exact up to 10,000, and null above
}

type FooEdge {
  node: Foo!
  cursor: String!
}

type SearchResultConnection {
  edges: [SearchResultEdge!]!
  pageInfo: PageInfo!
}

type SearchResultEdge {
  node: SearchResult!
  score: Float!
  cursor: String!
}

union SearchResult = Foo

type TypeaheadHit {
  type: String!
  id: ID!
  label: String!
}

# Auto-generated filter input
input FooFilter {
  id: IDFilter
  # ... one filter field per property; for one that refers to an object an IDFilter, for its ID
  AND: [FooFilter!]
  OR: [FooFilter!]
  NOT: FooFilter
}
```

**Links to many.** A field with `@link` whose type is a list is a connection, with `first` and `after`: `patients(first: Int, after: String): PatientConnection`. Links are in the order of their creation, and an object that several lead to is there once, by the earliest. Links to what the caller may not see are not there and do not count. Somebody who is withheld has a place and counts only if the field says `showWithheld: true`. A cursor belongs to one field of one object.

**Paging.** `first` with `after` reads forwards, and `last` with `before` backwards; both at once are refused. A page has 20 objects if nothing is said, and at most 100. A cursor MUST belong to one tenant, type, filter and order, and is refused for any other. It MUST be encrypted, as it holds the values that the list is sorted by, which the reader did not ask for and the audit does not know of. It only says where a page begins: each object is checked as always. All gateways of a deployment share the key, which the database holds.


If `supportsFullTextSearch` is `false`, `searchFoos` is omitted from the generated schema for that deployment.

> **Current implementation:** the generator emits per-type search for every ObjectType as `searchFoos(query: String!, fields: [String!], filter: FooFilter, first: Int, after: String): SearchResult_Foo!`, whose result carries scored `hits` (`node`, `score`), `totalCount` and `hasNextPage`. `searchAll` and `typeahead` are not generated yet.

Every generated ObjectType includes `_redactedFields: [String!]` and `_consentRestricted: Boolean` for security and consent transparency (see Sections 7.1.3 and 7.3.1).

#### 8.1.2 Generated Mutation Types

For each ActionType, the compiler generates a mutation (as shown in Section 5.4).

#### 8.1.3 FHIR Mapping for Mutations

> **Not built.** The FHIR API is read-only.

When a loaded pack declares the `fhir` capability (Section 10.2) and a FHIR `POST`, `PUT`, or `DELETE` request is received for a resource type that maps to an ObjectType, the FHIR API facade translates the request into the appropriate Action:

1. The facade identifies which ActionType corresponds to the FHIR operation and HTTP method (configured in the Domain Pack's FHIR mapping — see `fhir.mutations` in Section 10.2).
2. It extracts the Action parameters from the FHIR resource payload (for POST/PUT) or the resource identifier (for DELETE).
3. It submits the Action through the normal Action execution pipeline.
4. It translates the Action result back into a FHIR OperationOutcome.

This ensures that all mutations — including those arriving via FHIR — pass through the full Action pipeline (validation, authorisation, consent, preconditions, audit). Every FHIR write method (POST, PUT, DELETE) MUST have a corresponding ActionType mapping in the Domain Pack; unmapped methods return `405 Method Not Allowed`. There MUST be no direct FHIR write bypass around the Action pipeline.

#### 8.1.4 Generated Subscription Types

> **Partly built.** WebSocket only. An event carries the object's ID and type, not its fields, so a filter works on `id`, `_type` and `changeType` only. No `changeTypes`, `OVERFLOW` or `resumeAfter`.

```graphql
type Subscription {
  # Subscribe to changes on a specific object
  fooChanged(id: ID!): FooChangeEvent!

  # Subscribe to all changes on a type (with optional filter)
  foosChanged(filter: FooFilter): FooChangeEvent!
}

type FooChangeEvent {
  changeType: ChangeType!
  object: Foo!
  previousValues: JSON
  causedBy: ActionReference
  timestamp: DateTime!
}
```

Subscriptions are delivered via WebSocket (GraphQL Subscriptions protocol) or Server-Sent Events.

Subscription filtering and delivery:

1. **Server-side filter evaluation:** The `filter` argument on `foosChanged` is evaluated server-side against each change event before delivery. Only events matching the filter are sent to the subscriber. This prevents bandwidth waste and information leakage — clients never receive events they would discard.
2. **Security filtering:** Subscription events pass through the same ReBAC and consent checks as query responses. If a permission or consent change causes an object to become invisible to the subscriber, no further events for that object are delivered. The subscription remains open for other matching objects.
3. **Change type filtering:** Subscribers MAY include a `changeTypes: [ChangeType!]` argument to receive only specific change types (e.g., `[UPDATED, DELETED]` but not `CREATED`).
4. **Backpressure:** If a subscriber cannot consume events fast enough, the server buffers up to a configurable limit (default: 1000 events). If the buffer overflows, the subscription is terminated with an `OVERFLOW` close reason and the client must reconnect.
5. **Reconnection:** Subscriptions support a `resumeAfter: DateTime` argument for reconnection. On reconnect, the server replays events that occurred after the given timestamp (subject to event retention, default: 1 hour). Events older than the retention window are lost; the client should perform a full query to catch up.

#### 8.1.5 Search and Discovery

> **Partly built.** Per-type search only. See the note below.

Search is capability-gated and security-aware.

If `supportsFullTextSearch = true`, the API MUST expose:

1. Per-type full-text search (`searchFoos`).
2. Cross-type search (`searchAll`) with typed result unions.
3. Typeahead endpoints for low-latency prefix/fuzzy matching.

Search contract:

1. Ranking SHOULD default to BM25-style relevance with optional recency boost.
2. Authorisation and consent filters are applied before result delivery; non-visible matches MUST NOT leak through counts, snippets, or score distributions.
3. `@indexed` controls exact/structured index creation; a separate `@searchable` directive (or equivalent config) controls full-text inclusion.
4. Search responses MUST include stable cursors and MAY include highlight snippets when permitted.

> **Current implementation:** only per-type search exists (REST `GET /api/v1/{plural}/search`, GraphQL `searchFoos`). Matching is case-insensitive: PostgreSQL matches the whole query as a substring and scores a hit by the number of matching fields; the memory provider scores by occurrences of each whitespace-separated term. With no `fields` named, PostgreSQL looks in the table's non-system text columns and the memory provider in the object's non-system string values; for a caller with field restrictions who names no fields, the API names that caller's visible, stored, single-valued `String` properties instead (§7.1.3). An empty field list searches nothing (GraphQL `fields: []`, REST `fields=,`; REST `fields=` counts as no fields named). A hidden named field is refused (§7.1.3). PostgreSQL resolves named fields against the table's columns: a name first as it always has been (`_id`, `_type`, `_tenantId`, a column such as `family_name`), and only when that names no column, a declared property by its own column (a declared `_label` is column `label`); a name with no column, or whose column ILIKE cannot match (one that is not a string type or implicitly text), is `VALIDATION_ERROR` naming it. The memory provider searches the named fields whose values are strings and ignores the others. A page of none (`first: 0`, or a negative `first`, which counts as 0) still reports the total and whether hits follow. `@searchable` requests an index but does not decide which fields are searched. Paging is by offset (GraphQL `after` encodes an offset); no result cursor is returned.

### 8.2 REST API

> **Partly built.** Paths use the plural with a lower-case first letter, as in `/api/v1/dischargeRecords`. A list of links returns the link records, not the objects they lead to.

A REST API is auto-generated alongside GraphQL for clients that prefer it. It follows standard conventions:

```
GET    /api/v1/{objectType}              # List (with query params for filtering)
GET    /api/v1/{objectType}/{id}         # Get by ID
POST   /api/v1/actions/{actionType}      # Execute action
GET    /api/v1/{objectType}/{id}/links/{linkType}  # Get linked objects
GET    /api/v1/{objectType}/{id}/history  # Version history
GET    /health                            # Aggregate health (see below)
```

#### 8.2.1 Aggregate Health Endpoint

> **Not built.** `/health` reports storage only, and `/healthz` that the process is running.

The platform exposes a single `/health` endpoint that aggregates health status from all subsystems. This is intended for load balancer probes, monitoring dashboards, and ops runbooks.

```json
GET /health

{
  "status": "DEGRADED",
  "timestamp": "2026-02-06T14:30:00Z",
  "subsystems": {
    "storage":       { "status": "HEALTHY", "latencyMs": 2 },
    "eventBus":      { "status": "DEGRADED", "latencyMs": 450, "message": "Elevated latency" },
    "rules":         { "status": "HEALTHY", "latencyMs": 1 },
    "syncEngine":    { "status": "HEALTHY", "connectors": { "healthy": 1, "unhealthy": 0 } },
    "auditStore":    { "status": "HEALTHY", "latencyMs": 4 }
  }
}
```

Health endpoint contract:

1. **Aggregate status** is the worst status across all subsystems: `HEALTHY` if all are healthy, `DEGRADED` if any subsystem is degraded, `UNHEALTHY` if any critical subsystem (storage) is down.
2. The endpoint MUST respond within 5 seconds. Subsystem health checks that do not respond within 3 seconds are reported as `TIMEOUT`.
3. The endpoint is unauthenticated (for load balancer probes) but returns only status information, never data. A separate authenticated `/health/detail` endpoint MAY expose additional diagnostics (connection pool stats, queue depths).
4. HTTP status codes: `200` for HEALTHY, `200` for DEGRADED (service is still accepting requests), `503` for UNHEALTHY.

### 8.3 FHIR R4 API

> **Partly built.** FHIR covers reading and searching `Patient`, and searching `Encounter` by patient. No writes, `_include`, `_revinclude` or paging.

When a loaded domain pack declares the `fhir` capability (Section 10.2), ObjectTypes that map to FHIR Resources are additionally available via a FHIR R4-compliant API. The facade is **capability-gated**: a deployment whose loaded packs do not declare `fhir` does not mount `/fhir/*` and those routes return `404`.

```
GET    /fhir/Patient/{id}
GET    /fhir/Patient?identifier=https://fhir.nhs.uk/Id/nhs-number|1234567890
POST   /fhir/Patient
GET    /fhir/Encounter?patient=Patient/123
```

The FHIR API is generated from FHIR StructureDefinition profiles linked to ObjectTypes via the Domain Pack. It supports FHIR search parameters, `_include`, `_revinclude`, and pagination.

All FHIR write operations (POST, PUT, DELETE) are routed through the Action pipeline as described in Section 8.1.3. There MUST be no direct write path from the FHIR API to the Ontology Engine. Every FHIR write method MUST have a corresponding ActionType mapping in the Domain Pack's `fhir.mutations` configuration (see Section 10.2); unmapped methods return `405 Method Not Allowed`.

**FDP/CDM projection API.** A second read-only projection facade exposes ObjectTypes under a Common Data Model profile, gated by the `cdm` capability (Section 10.2). When a loaded pack declares `cdm`:

```
GET /api/v1/cdm/metadata               # public: profile, compatibility matrix, gap register
GET /api/v1/cdm/{ResourceType}/{id}    # authenticated per-resource projection
GET /api/v1/cdm/{ResourceType}/export  # dataset export (NDJSON | CSV)
```

The equivalent GraphQL queries (`cdmMetadata`, `cdmRecord`, `cdmRecords`, `cdmEncounters`) are generated alongside the REST mount and gated identically — the `cdm*` fields are omitted from the generated schema when no loaded pack declares the capability. Every projected record carries a `_provenance` envelope (source type/version/timestamp plus the list of lossy fields), and reads reuse the same authorization, field-level redaction, and consent pipeline as the native API. The reference profile and gap register are documented in `docs/nhs/cdm-mapping-profile.md`. As with FHIR, a deployment whose packs do not declare `cdm` returns `404` on `/api/v1/cdm/*`.

### 8.4 Client SDKs

There is no SDK of our own. A typed client is made from the GraphQL schema of the deployment with a standard generator, such as GraphQL Code Generator for TypeScript. `DOMAIN_PACKS=core,nhs-acute pnpm --filter @openfoundry/api spec:graphql spec/schema.graphql` writes that schema for the packs that it names. REST clients can be made from `/api/v1/openapi.json` in the same way.

### 8.5 Application Framework

> **Not built.**

The Application Framework provides the operational UI layer (widgets, dashboards, app builder) on top of ontology queries and actions.

```typescript
interface WidgetDefinition {
  id: string;
  type: 'TABLE' | 'KANBAN' | 'FORM' | 'CHART' | 'TIMELINE' | 'CUSTOM';
  query: QueryBinding;
  props: Record<string, any>;
  actions?: UIActionBinding[];
}

interface QueryBinding {
  query: string;               // GraphQL document or named query reference
  variables?: Record<string, any>;
  refresh: 'MANUAL' | 'POLL' | 'SUBSCRIPTION';
}

interface UIActionBinding {
  trigger: 'CLICK' | 'SUBMIT' | 'ROW_SELECT' | 'SCHEDULE';
  actionType: string;
  inputMapping: Record<string, string>;
}
```

Application framework requirements:

1. Layouts are declarative and versioned (dashboard/page definitions stored as configuration objects).
2. Data bindings are type-checked against generated API schema.
3. UI-triggered actions execute through the standard Action pipeline (no bypass path).
4. Builder mode supports non-developer composition with permission-aware component palettes.
5. Every rendered query/action in the UI carries trace/audit correlation metadata.

### 8.6 Webhook Integrations

> **Not built.** An action can send a webhook as a side effect, unsigned (5.1).

External systems MAY subscribe to platform events without operating a Kafka consumer.

```yaml
# webhooks/discharge-events.yaml
name: discharge_webhook
tenantId: trust-leeds
eventTypes:
  - openfoundry.action.completed
filter: "data.causedBy.actionType == 'DischargePatient'"
endpoint: "https://example.org/hooks/discharge"
signing:
  algorithm: HMAC_SHA256
  secretRef: "vault://webhooks/discharge"
retry:
  maxAttempts: 8
  backoff: EXPONENTIAL
deadLetter: "kafka://integration.deadletter"
```

Webhook requirements:

1. Delivery is at-least-once with idempotency keys.
2. Payloads are signed; receivers verify signature and timestamp.
3. Failures use retry + dead-letter routing.
4. Registrations are tenant-scoped and permission-controlled.
5. **Signing key rotation:** The platform MUST support zero-downtime signing key rotation. During rotation, both the old and new keys are valid for a configurable overlap window (default: 24 hours). The webhook payload includes a `X-OpenFoundry-Key-Id` header identifying which key was used to sign, allowing receivers to select the correct verification key. After the overlap window expires, the old key is deactivated and deliveries use only the new key. Key rotation events are audited.

### 8.7 API Governance and Quotas

> **Partly built.** Rate limits per user, tenant and address, and a limit on GraphQL complexity. PostgreSQL stops a statement after 30 seconds. No quotas, limits per application, overall time limit or response size limit.

API governance applies across GraphQL, REST, FHIR, and federation ingress.

Required controls:

1. Rate limiting by tenant, principal, and client app.
2. Request quotas (daily/monthly) with budget exhaustion signals.
3. GraphQL depth, breadth, and complexity limits with configurable cost weights.
4. Server-side execution timeouts and response size caps.
5. CORS policy (allowed origins/methods/headers) and strict CSP for hosted UI surfaces.
6. Federation-specific caller quotas per remote instance and DSA.

Governance denials return structured `RATE_LIMITED` or `QUOTA_EXCEEDED` errors (Section 8.8).

### 8.8 Unified Error Model

All APIs return a consistent machine-readable error envelope.

```json
{
  "error": {
    "code": "CONSENT_DENIED",
    "category": "consent",
    "message": "Data subject has not consented to CARE_PLANNING purpose",
    "retryable": false,
    "details": { "subject": "patient-abc-123", "purpose": "CARE_PLANNING" },
    "traceId": "8f19b56a9f174f8e",
    "timestamp": "2026-02-06T14:31:00Z"
  }
}
```

Codes of the platform:

| Category | Codes |
|---|---|
| `validation` | `VALIDATION_ERROR`, `INVALID_FILTER`, `INVALID_ARGUMENT`, `INVALID_OPERATION`, `INVALID_PARAM`, `INVALID_RELATION`, `INVALID_LINK_TYPE`, `NO_CONSENT_SUBJECTS`, `INVALID_SUBJECT_TYPE`, `INVALID_PURPOSE`, `INVALID_DECISION`, `MISSING_REQUIRED_PARAM`, `MISSING_QUERY`, `UNKNOWN_ACTION`, `SCHEMA_VIOLATION`, `REFERENTIAL_INTEGRITY`, `QUERY_TOO_COMPLEX` |
| `authorization` | `UNAUTHENTICATED`, `UNAUTHORIZED`, `FORBIDDEN`, `AUTHORIZATION_DENIED` |
| `consent` | `CONSENT_DENIED` |
| `conflict` | `PRECONDITION_FAILED`, `PRECONDITION_EVAL_ERROR`, `EFFECT_EXECUTION_ERROR`, `CARDINALITY_VIOLATION`, `VERSION_CONFLICT`, `OPTIMISTIC_LOCK_FAILED` |
| `rate_limit` | `RATE_LIMITED` |
| `quota` | `QUOTA_EXCEEDED` |
| `not_found` | `NOT_FOUND`, `OBJECT_NOT_FOUND`, `LINK_NOT_FOUND`, `TYPE_NOT_FOUND`, `OBJECT_SET_NOT_FOUND`, `MANIFEST_NOT_FOUND` |
| `system` | `INTERNAL_ERROR`, `PROVIDER_ERROR`, `NOT_CONFIGURED`, `CONSENT_WRITE_FAILED`, `RELATIONSHIP_WRITE_FAILED`, `EMERGENCY_ACCESS_WRITE_FAILED` |
| `timeout` | `OPERATION_TIMEOUT` |

None of them goes away or changes its category within a major version; new ones can come. A storage provider may add its own.

Transport mapping:

1. GraphQL: error envelope appears in `errors[].extensions.openfoundry`, and the same `code` in `errors[].extensions.code`, where GraphQL clients and gateways look for it.
2. REST: envelope is returned in the response body (`{ "error": { ... } }`) with HTTP status mapping: `validation` 400, `authorization` and `consent` 403 (401 without a valid login), `not_found` 404, `conflict` 409, `rate_limit` and `quota` 429, `timeout` 504, `system` 500. An address that does not exist and a body that cannot be read are answered in the same form; `/metrics` and the health routes, which are for operators, have their own. **An action that is refused** keeps the body of an action result, with `success: false`, and answers 403 (permission, consent), 409 (the state of the data does not allow it) or 422 (a parameter or value is wrong); 500 or 504 if it broke off, and then nothing was written. FHIR: the FHIR handler, including its own authentication and rate-limit answers, returns errors as an `OperationOutcome`; the gateway-wide pre-authentication rate limiter runs first and can answer a FHIR URL with `429` and the REST envelope.
3. Only a platform error reaches the client with its own code, message and details: a thrown `PlatformError` (`code`, `category`, `message`, `retryable`; `OpenFoundryError` in the SPI is one), or an error carrying one of the well-known codes above. A provider marks an error, including one with its own extension code, that way. Any other error -- a database error with its SQLSTATE, a Node error (`ERR_INVALID_URL`, `ECONNREFUSED`), an SDK error -- is `INTERNAL_ERROR` with a generic message. System and timeout errors never carry their own message or details.

### 8.9 API Versioning Strategy

> **Partly built.** Paths carry a version. There is no deprecation process or compatibility manifest yet.

Schema versioning and API versioning are related but distinct.

Versioning rules:

1. GraphQL MUST follow additive evolution by default; removals require deprecation period and major API release.
2. REST uses explicit path versioning (`/api/v1`, `/api/v2`) with compatibility guarantees per major version.
3. FHIR version remains R4 at protocol layer; Domain Pack mappings are versioned independently.
4. Every release publishes a machine-readable compatibility manifest (added/changed/removed operations and types).

---

## 9. Federation Protocol

> **Not built.** This covers the whole chapter.

### 9.1 Instance Identity

Each Open Foundry instance has:

- A globally unique **instance ID** (UUID).
- A human-readable **instance name** (e.g., `nhs-trust-leeds`).
- A **federation endpoint** URL for inter-instance communication.
- A **public key** for mutual authentication (mTLS or JWT).

Instances register with each other explicitly. There is no automatic discovery.

### 9.2 Data Sharing Agreements

Cross-instance data sharing requires a machine-readable Data Sharing Agreement (DSA) signed by both instances.

```yaml
# dsa/leeds-to-bradford.yaml
agreement:
  id: "dsa-001"
  tenantScope:
    providerTenant: "acute-leeds"
    consumerTenant: "acute-bradford"
  parties:
    - instance: "nhs-trust-leeds"
      role: PROVIDER
    - instance: "nhs-trust-bradford"
      role: CONSUMER
  
  purposes:
    - DIRECT_CARE  # Patient transfers between the two trusts
  
  scope:
    objectTypes:
      - Patient:
          fields: [id, nhsNumber, name, dateOfBirth, status]
          filter: "status == 'ACTIVE'"
      - AdmittedTo:
          fields: [admissionDate, expectedDischarge]
  
  accessControl:
    # Authorisation conditions — failure returns 403
    - type: authorisation
      expr: "consumer.actor.hasRole('clinician')"
      error: "Only clinicians can access cross-trust patient data"
  
  consentConditions:
    # Consent conditions — failure returns partial/redacted results
    - type: consent
      expr: "patient.hasConsent(DIRECT_CARE) || purpose == DIRECT_CARE"
      onDenial: REDACT  # Options: REDACT | EXCLUDE | REJECT
  
  pagination:
    maxPageSize: 100
    defaultPageSize: 20
  
  audit: BOTH_PARTIES
  expires: "2027-02-06"
```

The `accessControl` and `consentConditions` sections are evaluated separately with different failure modes: authorisation failures return HTTP 403; consent failures return partial results (with redacted or excluded objects) depending on the `onDenial` policy.

### 9.3 Cross-Instance Query

An authorised user at Instance A queries Instance B via the federation protocol.

```
┌──────────┐         ┌──────────────┐         ┌──────────┐
│Instance A│────1────▶│ Federation   │────2────▶│Instance B│
│ (caller) │         │   Gateway    │         │ (data)   │
│          │◀───5────│              │◀───3────│          │
└──────────┘         └──────────────┘         └──────────┘
                            │4
                     ┌──────▼──────┐
                     │  Audit Log  │
                     │ (both sides)│
                     └─────────────┘
```

1. User submits query through their local instance.
2. Local instance identifies that the query targets a remote instance. Checks DSA access control. Forwards request with the user's identity, tenant context, purpose, and pagination parameters.
3. Remote instance validates the DSA, checks access control conditions, evaluates consent conditions, applies field filtering (only DSA-scoped fields), and returns paginated results.
4. Both instances write audit records.
5. Results returned to the user.

Cross-instance queries are always synchronous request/response over mTLS. The federation gateway handles connection pooling, retries, and circuit breaking.

#### 9.3.1 Pagination

Cross-instance queries use cursor-based pagination to prevent unbounded result sets:

```graphql
# Federation query request
{
  patients(
    filter: { status: { eq: "ACTIVE" } }
    first: 20
    after: "cursor-abc"
  ) {
    edges {
      node { id, nhsNumber, name, dateOfBirth, status }
      cursor
    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
}
```

The DSA's `pagination.maxPageSize` is enforced by the remote instance — requests for more records than the maximum are silently capped.

### 9.4 Federated Aggregation

For national/regional analytics where individual-level data SHOULD NOT leave the source instance.

```yaml
# Federated query: total waiting list by trust
query:
  type: AGGREGATE
  objectType: Patient
  filter:
    status: { eq: "ACTIVE" }
    has_link: { type: "WaitingListEntry" }
  aggregation:
    - function: COUNT
      groupBy: ["currentWard.trust"]
  
  privacy:
    method: DIFFERENTIAL_PRIVACY
    epsilon: 1.0
    minGroupSize: 10  # Suppress groups smaller than 10
```

Each instance evaluates the aggregation locally and returns only the aggregate result. The coordinating instance combines results. Privacy-enhancing techniques (differential privacy, k-anonymity, suppression of small groups) are applied at the source instance before results leave.

### 9.5 Object Handoff

When an entity moves between instances (e.g., patient transfer between trusts):

1. Source instance creates a **handoff record** containing the object state and relevant links.
2. Handoff is encrypted and sent to the destination instance.
3. Destination instance creates a local copy of the object and acknowledges receipt.
4. Source instance marks the object as `TRANSFERRED` and stores a reference to the destination instance.
5. Both instances audit the handoff.

The source instance retains its historical data. The destination instance starts a new version history. The handoff record links the two.

#### 9.5.1 Handoff Conflict Resolution

The destination instance MAY already have a local object with the same identity (e.g., a patient previously transferred away and now returning). The handoff protocol MUST handle this:

| Scenario | Resolution |
|----------|------------|
| No existing object at destination | Normal handoff: create new object with full state from source. |
| Existing object with status `TRANSFERRED` | **Return handoff:** Reactivate the existing object, merge the incoming state as a new version. The object's version history spans both instances. |
| Existing object with active status | **Conflict:** The handoff is rejected with `HANDOFF_CONFLICT`. Both instances are notified. An operator must resolve the conflict manually — either merge the objects (keeping one identity) or fork them (two distinct records). |
| Existing object that was hard-deleted | Normal handoff: create new object. The hard-deleted object's history is not recoverable. |

Conflict resolution requirements:

1. Handoff conflicts MUST NOT be auto-resolved — they produce a quarantine record at the destination instance, analogous to the sync identity conflict quarantine (Section 6.6).
2. Both instances emit `openfoundry.federation.handoff_conflict` events with the conflicting object states.
3. The source instance does NOT mark the object as `TRANSFERRED` until the destination acknowledges successful receipt. On conflict, the source object remains in its current state.

---

## 10. Domain Packs

### 10.1 Structure

> **Partly built.** Loaded: `schema`, `actions`, `permissions`, `fieldPermissions` and `seeds`. Not `connectors`, `functions`, `consent`, `quality`, `webhooks` or `apps`.

A Domain Pack is a distributable bundle containing:

```
nhs-acute/
├── schema/
│   ├── patient.odl          # ObjectType definitions
│   ├── ward.odl
│   ├── theatre.odl
│   ├── waiting-list.odl
│   └── links.odl            # LinkType definitions
├── actions/
│   ├── discharge-patient.yaml
│   ├── schedule-surgery.yaml
│   ├── transfer-ward.yaml
│   └── admit-patient.yaml
├── connectors/
│   ├── nhs-spine.yaml        # Connector configurations
│   └── fhir-mapping.yaml     # FHIR resource → ObjectType + ActionType mapping
├── functions/
│   ├── src/
│   │   ├── waitingListRisk.ts
│   │   └── bedPressureScore.ts
│   └── package.json
├── permissions/
│   └── nhs-roles.fga         # OpenFGA model extensions
├── consent/
│   └── nhs-opt-out.yaml      # National opt-out integration config
├── quality/
│   └── rules.yaml            # Data quality rules
├── webhooks/
│   └── registrations.yaml    # Outbound webhook registrations
├── apps/                      # Reference applications (optional)
│   ├── waiting-list-manager/
│   └── discharge-planner/
├── pack.yaml                  # Pack metadata and dependencies
└── README.md
```

### 10.2 Pack Manifest

> **Partly built.** `fhir` and `terminology` do not exist, and a pack with them is refused, as with any key that is not known. The JSON Schemas in `packages/packs/schemas` say what a pack may contain.

```yaml
# pack.yaml
format: 1
name: nhs-acute
version: 1.0.0
description: "NHS acute healthcare domain pack for Open Foundry"
namespace: nhs.acute

dependencies:
  openfoundry.core: ">=1.0.0"

# Platform capabilities this pack opts into. The FHIR (/fhir/*) and FDP/CDM
# (/api/v1/cdm/*) projection facades — and their GraphQL equivalents — are
# mounted ONLY when a loaded pack declares the corresponding capability. A
# deployment whose loaded packs declare neither returns 404 on those routes and
# omits the cdm* GraphQL fields, keeping non-healthcare deployments free of the
# NHS-shaped surface.
capabilities:
  - fhir
  - cdm

fhir:
  profiles:
    Patient: "https://fhir.nhs.uk/StructureDefinition/NHSDigital-Patient"
    Encounter: "https://fhir.nhs.uk/StructureDefinition/NHSDigital-Encounter"
  mutations:
    # Maps FHIR write operations (POST/PUT/DELETE) to ActionTypes
    Patient:
      create: AdmitPatient
      update: UpdatePatientDemographics
      delete: DeactivatePatient
    Encounter:
      create: RecordEncounter
      delete: VoidEncounter

terminology:
  - system: "http://snomed.info/sct"
    version: "2025-01"
  - system: "https://datadictionary.nhs.uk"
```

### 10.3 Core Domain Pack

> **Partly built.** The pack exists so that other packs can depend on it, but it defines no types. The scalars belong to the platform; interfaces and `CodeableConcept` do not exist.

The `openfoundry.core` pack ships with every installation and provides:

```graphql
# openfoundry.core — always available

interface Identifiable {
  id: ID! @primary
}

interface Auditable {
  createdAt: DateTime! @readonly
  createdBy: String! @readonly
  updatedAt: DateTime! @readonly
  updatedBy: String! @readonly
}

interface Locatable {
  location: GeoPoint
  address: String
}

interface Temporal {
  validFrom: DateTime
  validTo: DateTime
}

type CodeableConcept {
  system: URI!
  code: String!
  display: String!
}

scalar Date
scalar DateTime
scalar Duration
scalar GeoPoint
scalar JSON
scalar URI
```

### 10.4 Healthcare Domain Pack — Key Object Types

> **Partly built.** `Theatre`, `TheatreSlot`, `WaitingListEntry`, `VaccinationRecord` and `Trust` do not exist. The pack's own schema files are authoritative.

The initial `nhs-acute` pack includes the following ObjectTypes (non-exhaustive):

| ObjectType | Key Properties | Key Links |
|------------|---------------|-----------|
| `Patient` | nhsNumber, name, dateOfBirth, status, triageCategory | → Ward (AdmittedTo), → Consultant (Under) |
| `Ward` | name, specialty, capacity, currentOccupancy | → Trust (BelongsTo), ← Patient (AdmittedTo) |
| `Consultant` | gmcNumber, name, specialty | → Ward (WorksAt), ← Patient (Under) |
| `Theatre` | name, specialty, operatingHours | → Ward (LocatedIn) |
| `TheatreSlot` | startTime, endTime, status, procedure | → Theatre (In), → Patient (BookedFor) |
| `WaitingListEntry` | referralDate, pathway, clockStart, priority | → Patient (For), → Consultant (AssignedTo) |
| `Bed` | number, type, status | → Ward (In), → Patient (OccupiedBy) |
| `DischargeRecord` | dischargeDate, destination, notes | → Patient (For), → Ward (From) |
| `VaccinationRecord` | vaccineType, doseNumber, administeredDate | → Patient (For) |
| `Trust` | odsCode, name, region | ← Ward (BelongsTo) |

### 10.5 Seeds

A pack can bring objects and links that no action creates, in the files listed under `seeds`:

```yaml
objects:
  - type: Ward
    ref: ward-a
    fields: { name: "Ward A", specialty: "General", capacity: 20 }
  - type: Bed
    ref: bed-a1
    fields: { number: "A1", type: STANDARD, status: AVAILABLE }
links:
  - { type: BedInWard, from: bed-a1, to: ward-a }
```

1. Every object MUST have a `ref`, unique among the seeds of its pack: at most 128 letters, digits, `.`, `_` and `-`, beginning with a letter or digit. It MUST NOT be changed, or used for another object, once the pack is in use.
2. `from`, `to` and fields that refer to an object take the `ref` of an object of the right type, or `<pack>:<ref>` of another pack, which MUST be among the `dependencies` and MUST NOT depend on this one, directly or by way of others. An ID MUST be refused.
3. Seeds of a pack are applied after those of the packs that it depends on; within a pack, in the order in which they are listed, the links of a file after its objects. An object MUST come before those that refer to it.
4. Unknown types and fields, values of the wrong type and missing required fields MUST be refused when the pack loads. Constraints are checked when the object is written.
5. Each object and link is made once for a tenant, by whichever gateway starts first. It MUST be remembered by pack and `ref` in the transaction that makes it, whatever becomes of it later. One that is not remembered is looked for by its unique values, or its `name` or `title`, and if it is there it is taken for the seed.
6. No action is involved, so no permission or consent is asked and nothing is audited.

---

## 11. Testing and Conformance

### 11.1 SPI Conformance Suite

> **Partly built.** No separate categories for bulk, traversal, governance or performance.

Every Storage Provider MUST pass a standardised conformance test suite covering:

| Category | Tests | Description |
|----------|-------|-------------|
| Schema | 25+ | Apply schemas, version schemas, validate migrations, handle breaking changes |
| CRUD | 40+ | Create, read, update, soft-delete, hard-delete for all scalar types |
| Links | 35+ | Create links, delete links by ID, update link properties, enforce cardinality, referential integrity, multiple links between same pair |
| Bulk | 20+ | Bulk mutation job lifecycle, idempotency, per-item results, `allOrNothing` handling (capability-gated by `supportsBulkMutations`) |
| Queries | 50+ | Filter predicates, logical composition (AND/OR/NOT), invalid mixed-node rejection, pagination, ordering, soft-delete exclusion/inclusion; full-text and geo query tests are capability-gated by `supportsFullTextSearch` and `supportsGeoQueries` |
| Traversal | 20+ | Multi-hop traversal, filtered traversal, depth limits, cycle handling, soft-delete exclusion (capability-gated by `supportsGraphTraversal`) |
| Transactions | 15+ | Atomic commits, rollbacks, concurrent writes, isolation |
| Temporal | 15+ | Point-in-time queries, version history, as-of queries (capability-gated by `supportsTemporalQueries`) |
| Multi-tenancy | 25+ | Tenant boundary enforcement, tenant-scoped indexing, event partitioning, isolation failure tests |
| Governance | 20+ | Rate limits, quotas, query complexity limits, CORS/CSP policy enforcement |
| Lineage | 20+ | Field provenance capture, lineage query expansion, immutability checks |
| Performance | 10+ | Latency benchmarks at defined data volumes (10K, 100K, 1M objects) |

A provider is **fully conformant** when it passes all REQUIRED categories (Schema, CRUD, Links, Queries, Transactions, Multi-tenancy, Governance, Lineage) and all capability-gated categories for capabilities it advertises as `true`.

A provider is **basic conformant** when it passes all REQUIRED categories and explicitly advertises one or more optional capabilities as `false` (`supportsGraphTraversal`, `supportsTemporalQueries`, `supportsFullTextSearch`, `supportsGeoQueries`, `supportsBulkMutations`). Capability-gated API surface MUST follow the advertised flags.

The conformance suite includes capability-consistency checks that verify advertised `StorageCapabilities` match runtime behaviour and generated API surface.

### 11.2 Integration Test Harness

> **Partly built.** The stack is tested with a handful of records, not 50,000 patients.

An end-to-end test harness exercises the full stack from API to storage. It uses the Healthcare Domain Pack as its test fixture, deploying a complete instance with test data representing a synthetic NHS trust with 50,000 patients, 30 wards, and 200 consultants.

### 11.3 Action Conformance

> **Partly built.** The actions of the shipped packs are tested, but not from their manifests in a systematic way.

Each ActionType's manifest is testable in isolation. The test framework:

1. Sets up an ontology state matching the action's preconditions.
2. Executes the action.
3. Asserts that all effects were applied.
4. Asserts that side-effects were triggered (via mock side-effect handlers).
5. Asserts that the audit record is correct (including consent decisions).
6. Tests each precondition violation individually.
7. Tests consent denial scenarios (when consent manager is active).
8. Verifies deterministic effect execution semantics (manifest order + immutable action context bindings).
9. Verifies `deleteLink` expectation modes (`expect: ONE` fails on multiple matches; `expect: ALL` removes all matches).

### 11.4 API and App Conformance

> **Partly built.** Errors, complexity limits and search are tested. Webhook registrations, applications and degraded mode do not exist.

Cross-layer conformance tests validate API contracts and app-builder behaviour:

1. Unified error envelope presence and code/category mappings across GraphQL/REST/FHIR.
2. GraphQL complexity limit enforcement (depth/cost/time) and denial semantics.
3. Webhook registration, signature verification, retry, and dead-letter flows.
4. Search security guarantees (no leak via counts/snippets for inaccessible objects).
5. Application Framework bindings: widget query typing, UI action trigger mapping, permission-aware rendering.
6. Degraded mode behaviour matrix (auth outage, storage read-only, federation partial failure).

### 11.5 Governance Enforcement Conformance

> **Partly built.** Only the security suite runs in production mode. The other two use the development setup, which still checks tokens, hidden fields and consent, and evaluates rules.

A development deployment (`NODE_ENV=development`; anything else is production) gives **everybody every permission** for fast local iteration, and an absent `Authorization` header yields a synthetic admin user. It needs PostgreSQL as production does. Functional tests that run in this mode therefore **do not** exercise authentication or ReBAC authorization. Consent counts in both modes.

Conformance therefore REQUIRES a set of enforcement tests that run against `NODE_ENV=production` with real OIDC (token validation) and the permission rules of the packs. These verify the guarantees dev mode bypasses:

1. **Authentication** — requests with no token or an invalid token are rejected (`401`); a valid token is accepted.
2. **Authorization filtering** — an authenticated principal sees only objects it has a `viewer` path to: an object the principal cannot view is absent from lists and returns `403` on direct read. A grant written through the governed relationships API flips a previously-denied read to allowed.
3. **Capability gating** — a deployment whose loaded packs declare neither `fhir` nor `cdm` returns `404` on `/fhir/*` and `/api/v1/cdm/*` and omits the `cdm*` GraphQL fields.
4. **Open consent vocabulary** — the recordable consent purposes are deployment-configured (Section 7.3); a purpose outside the configured vocabulary is rejected, and a request omitting a purpose falls back to the configured default.

Because these boot the stack in non-default modes (production, a distinct pack set, or a custom consent vocabulary), they are environment-gated and run as a dedicated continuous-integration job, separate from the standard functional suite.

---

## 12. Deployment

### 12.1 Container Architecture

> **Partly built.** The API gateway does all the work, with the rule evaluator beside it. `ontology-engine`, `action-executor`, `sync-engine` and `security-service` only answer health checks. `audit-writer` and `federation-gateway` do not exist, nor do providers for TypeDB and Neo4j.

Open Foundry ships as a set of OCI-compliant container images.

| Service | Image | Scaling |
|---------|-------|---------|
| `ontology-engine` | Core engine, schema registry | Horizontal (stateless) |
| `api-gateway` | GraphQL/REST/FHIR API | Horizontal (stateless) |
| `action-executor` | Action validation and effect execution | Horizontal (stateless) |
| `sync-engine` | Connector runtime, CDC pipeline | Horizontal (per-connector) |
| `security-service` | Token validation, hidden fields, audit | Horizontal (stateless) |
| `audit-writer` | Append-only audit log writer | Horizontal (stateless) |
| `federation-gateway` | Cross-instance communication | Horizontal (stateless) |
| `event-bus` | Kafka/RedPanda (or external) | Per vendor guidance |
| `storage` | TypeDB/Neo4j/PostgreSQL (or external) | Per vendor guidance |

### 12.2 Kubernetes Deployment

> **Partly built.** To run a single replica without a broker, lower the replica count and turn off autoscaling in the chart values.

A Helm chart provides production-grade deployment. It needs an external PostgreSQL 17 server (the chart does not run a database server), an OIDC issuer, a Kafka-compatible broker (the gateway starts without one, but then delivers subscriptions only within each replica, so run a single replica), and a source-system (PAS) database URL, which the chart requires. `deploy/README.md` ("Installing a released version", "Database prerequisites") explains each value used here; `values.yaml` documents every value.

```bash
# PG_PASSWORD must be URI-safe (letters, digits, - . _ ~): the gateway reads
# it from a postgresql:// URL. For example: openssl rand -hex 24
kubectl create secret generic openfoundry-postgres \
  --from-literal=username=openfoundry --from-literal=password="$PG_PASSWORD"
kubectl create secret generic openfoundry-pas --from-literal=dbUrl="$PAS_DB_URL"

helm install my-instance oci://ghcr.io/syzygyhack/open-foundry/charts/openfoundry \
  --version "$OPENFOUNDRY_VERSION" \
  --set storage.postgres.host="$PG_HOST" \
  --set auth.oidc.issuer="$OIDC_ISSUER" \
  --set auth.oidc.jwksUri="$OIDC_JWKS_URI" \
  --set auth.oidc.clientId="$OIDC_CLIENT_ID" \
  --set auth.oidc.existingSecret= \
  --set eventBus.redpanda.bootstrapServers="$KAFKA_BOOTSTRAP" \
  --set 'domainPacks[0].name=nhs-acute' \
  --set observability.otlp.endpoint="$OTLP_HTTP_ENDPOINT"
```

`--set` splits values on commas, so `KAFKA_BOOTSTRAP` is one `host:port`; give a broker list in a values file. `auth.oidc.jwksUri` is needed for any issuer other than Keycloak (the JWKS URL defaults to Keycloak's path under the issuer). `auth.oidc.existingSecret=` skips the chart's upgrade-time check for an `openfoundry-oidc` Secret, which nothing mounts.

Domain packs are chosen by name, from the packs built into the gateway image and any mounted through `domainPacksExtra`. The gateway does not start in production if none is named. `core` is always loaded. Two packs with one name are refused. The version loaded is the one in the pack's manifest, listed for admins at `/admin/packs`. Federation settings are not in the chart yet.

### 12.3 Minimal Development Deployment

For local development, a single Docker Compose file (`deploy/docker-compose.yaml`) starts the entire stack, with PostgreSQL 17 as the storage provider. `deploy/README.md` has the full quick start:

```bash
cd deploy
cp .env.example .env          # set POSTGRES_PASSWORD (URI-safe: letters, digits, - . _ ~) and KEYCLOAK_ADMIN_PASSWORD
docker compose up -d --build
# API available at http://localhost:4000/graphql
# Loaded domain packs at http://localhost:4000/admin/packs
```

### 12.4 Degraded Mode and Outage Behaviour

> **Not built.** If a required service cannot be reached, requests that need it fail.

Deployments MUST define deterministic behaviour for dependency outages.

| Dependency Degraded | Required Behaviour |
|---------------------|--------------------|
| OIDC/SAML provider unavailable | Existing short-lived sessions continue until expiry; new login attempts fail closed with `AUTH_PROVIDER_UNAVAILABLE`. |
| Primary storage unavailable but read replica healthy | Read-only mode MAY be enabled for approved APIs; write/actions return `SERVICE_DEGRADED`. |
| Consent service unavailable | Consent-protected operations fail closed unless explicit emergency override policy is enabled and audited. |
| Federation target unavailable | Query returns partial federated result with per-target error entries; local instance remains available. |
| Event bus degraded | Writes continue only if audit + lineage durability guarantees are preserved; otherwise system enters controlled write-shed mode. |

Degraded mode requirements:

1. State transitions (`NORMAL`, `READ_ONLY`, `DEGRADED`, `MAINTENANCE`) are explicit and observable.
2. Every degraded response includes machine-readable mode metadata.
3. Emergency overrides require break-glass permissions and immutable audit records.

---

## 13. Non-Functional Requirements

### 13.1 Performance Targets

> **Targets, not results.** They have not been measured at these volumes.

| Operation | Target (p99) | Notes |
|-----------|-------------|-------|
| Single object read | < 50ms | Includes LAZY computed field evaluation for simple fields |
| Filtered list (1000 results) | < 200ms | |
| 3-hop graph traversal (1M objects) | < 200ms | |
| Action execution (2 side-effects) | < 500ms | Excludes async side-effects |
| Bulk action validation (10K items, dry-run) | < 30 seconds | Includes per-item validation/auth/consent checks |
| CDC sync latency (source → ontology) | < 30 seconds | Steady-state incremental only. Does not apply during initial full extract. |
| Permission check | < 5ms | |
| Consent check | < 10ms | |
| GraphQL subscription delivery | < 100ms after state change | |

### 13.2 Scalability Targets

> **Targets, not results.** They have not been measured.

| Dimension | Target |
|-----------|--------|
| Objects per instance | 100M |
| Concurrent API users per instance | 1,000 |
| Federated instances | 250 |
| Cross-instance query latency | < 2 seconds |
| Connectors per instance | 50 |
| Events per second (sustained) | 10,000 |

### 13.3 Security Requirements

> **Partly built.** Provide encryption at rest and TLS in your own infrastructure. No SAML, mTLS, quotas, function sandbox or Vault integration.

| Requirement | Specification |
|-------------|---------------|
| Encryption at rest | AES-256 |
| Encryption in transit | TLS 1.3 |
| Authentication | OIDC / SAML 2.0 / mTLS |
| Authorisation | ReBAC, checked in the database that holds the objects |
| Consent | Integrated into query and action pipelines when Domain Pack activates it |
| API abuse protection | Rate limits, quotas, GraphQL complexity limits |
| Browser hardening | Explicit CORS allowlists and CSP for hosted UI surfaces |
| Function isolation | WASM or V8 isolate sandbox with resource/network restrictions |
| Secrets management | No plaintext secrets. Integrate with Vault/K8s Secrets. |
| Audit retention | Configurable. Default: indefinite. |
| Vulnerability scanning | All images scanned on build. No critical CVEs in release. |

### 13.4 Availability

> **Partly built.** The uptime and recovery targets have not been measured, and replication must be set up in PostgreSQL.

| Metric | Target | Notes |
|--------|--------|-------|
| Uptime | 99.9% per instance | |
| Deployment | Zero-downtime rolling updates | |
| RPO | < 1 hour | Requires storage provider with streaming replication and/or point-in-time recovery capability (see Section 3.6) |
| RTO | < 4 hours | |

---

## 14. Open Technical Decisions

### 14.1 Remaining Open Decisions

| # | Decision | Options | Notes |
|---|----------|---------|-------|
| 1 | Tenant placement policy | Shared cluster, dedicated cluster, hybrid | Multi-tenancy model is fixed; deployment policy remains operator choice. |

### 14.2 Decisions Resolved in This Version

- **Expression language** — CEL (Common Expression Language). See Section 5.2.
- **Computed field evaluation** — Hybrid (LAZY/EAGER/TTL per field). See Section 4.4.
- **Multi-tenancy model** — shared control plane with logical tenant data-plane isolation. See Section 7.5.
- **CEL runtime strategy** — canonical evaluator via WASM or sidecar service, not pure TypeScript runtime. See Section 5.2.4.
- **Migration expression language** — CEL, same as Action Framework. See Section 2.5.2.
- **ODL compiler implementation language** — TypeScript. Aligns with GraphQL ecosystem tooling (parsers, formatters, IDE plugins). The compiler is not on the hot path; performance is not a concern here.
- **Side-effect orchestration** — Temporal.io. Most mature workflow engine with durable execution, retry semantics, and visibility tooling. In MVP, side-effects MAY be executed inline with retry via a lightweight wrapper; Temporal integration is required for production.
- **Federation transport** — gRPC with Protobuf payloads. Performance and strong typing outweigh the convenience of GraphQL Federation. The federation gateway exposes a gRPC service definition; the API layer translates federated GraphQL queries to gRPC calls internally.
- **Schema storage** — Git-backed (GitOps) as primary, with database-backed registry as runtime cache. ODL files live in Git repositories and are applied via CI/CD pipelines. The schema registry stores compiled snapshots for runtime access.
- **FHIR API implementation** — Custom TypeScript facade (sidecar). Avoids Java dependency (HAPI) while allowing rapid iteration. The facade translates between FHIR R4 and the GraphQL API, using Domain Pack FHIR mappings.
- **v1 storage provider** — PostgreSQL as sole reference provider. Lowest barrier to entry, best operational familiarity for NHS infrastructure teams. TypeDB and Neo4j providers are deferred to post-v1. The SPI conformance suite ships with v1 to enable third-party providers.

---

## Appendix A: Glossary

| Term | Definition |
|------|-----------|
| **ODL** | Ontology Definition Language. The GraphQL SDL-based schema language for Open Foundry. |
| **ObjectType** | A schema definition of a real-world entity or event (e.g., Patient, Ward). |
| **Object** | A single instance of an ObjectType. |
| **LinkType** | A schema definition of a relationship between two ObjectTypes, with optional properties. Links have their own identity (ID). |
| **ActionType** | A schema definition of a validated, auditable mutation with preconditions and side-effects. |
| **Function** | A named, sandboxed computation over ontology objects. Read-only. |
| **Domain Pack** | A distributable bundle of schemas, actions, connectors, functions, and apps for a specific domain. |
| **SPI** | Storage Provider Interface. The abstraction layer between the Ontology Engine and persistence. |
| **CDC** | Change Data Capture. Capturing row-level changes from source databases. |
| **CEL** | Common Expression Language. Google's safe, fast expression language used for preconditions and effects. |
| **ReBAC** | Relationship-Based Access Control. Permissions derived from graph relationships. |
| **DSA** | Data Sharing Agreement. Machine-readable contract governing cross-instance data access. |
| **CloudEvent** | CNCF standard envelope format for events. Used for all ontology state changes. |
| **Tenant** | An isolated security and data boundary within an Open Foundry instance. |
| **Schema Workspace** | An isolated branch-like environment for developing and validating schema/migration changes before merge. |
| **Provenance** | Metadata describing where a field value originated and how it was produced. |
| **Bulk Action Job** | An asynchronous execution record for batch action submissions with per-item outcomes. |
| **Digital Twin** | A live, continuously updated model of a real-world system. |
| **Federation** | Architecture pattern where multiple independent instances share data selectively. |
| **PET** | Privacy-Enhancing Technology (differential privacy, secure aggregation, etc.). |
| **Overlay Mode** | A Sync Engine mode where source data is queried in place via read-through mapping rather than extracted into the ontology store. |
| **Tool Descriptor** | A machine-readable description of an Action or Function, compatible with LLM tool-use interfaces. |
| **Reverse Action** | An auto-generated or manually specified undo operation for a reversible Action. |

## Appendix B: Event Type Registry

> **Partly built.** Only `object.created`, `object.updated`, `link.created` and `link.deleted` are published, besides the events that packs define (4.2).

| Event Type | Trigger | Payload |
|------------|---------|---------|
| `openfoundry.object.created` | Object instantiated | Full object state |
| `openfoundry.object.updated` | Object properties changed | Changed fields with old/new values |
| `openfoundry.object.deleted` | Object soft/hard deleted | Object ID, deletion mode |
| `openfoundry.link.created` | Link established | Link ID, link type, from/to IDs, link properties |
| `openfoundry.link.updated` | Link properties changed | Link ID, changed fields with old/new values |
| `openfoundry.link.deleted` | Link removed | Link ID, link type, from/to IDs |
| `openfoundry.action.submitted` | Action submitted | Action type, parameters, actor |
| `openfoundry.action.completed` | Action succeeded | Action ID, affected objects |
| `openfoundry.action.failed` | Action failed | Action ID, error details |
| `openfoundry.schema.updated` | Schema version applied | Old version, new version, diff summary |
| `openfoundry.sync.completed` | Sync batch completed | Connector, records processed, errors |
| `openfoundry.sync.conflict` | Sync conflict detected | Object ID, conflicting values, resolution |
| `openfoundry.sync.fullextract.progress` | Full extract progress | Connector, records processed, estimated remaining |
| `openfoundry.bulk.progress` | Bulk job progress updated | Job ID, processed count, failed count |
| `openfoundry.bulk.completed` | Bulk job completed | Job ID, summary, duration |
| `openfoundry.bulk.failed` | Bulk job failed | Job ID, failure reason, failed item sample |
| `openfoundry.webhook.delivery_failed` | Webhook delivery exhausted retries | Registration ID, event ID, endpoint, dead-letter reference |
| `openfoundry.quality.violation` | Data quality rule violation detected | Rule ID, severity, object refs, evidence |
| `openfoundry.federation.query` | Cross-instance query executed | Source instance, target instance, query summary |
| `openfoundry.federation.handoff` | Object handed off between instances | Object type/ID, source, destination |
| `openfoundry.security.denied` | Access denied | Actor, resource, reason |
| `openfoundry.consent.denied` | Consent check failed | Subject, purpose, actor |

## Appendix C: Directive Quick Reference

> **Partly built.** Not all of them exist (2.3).

| Directive | Target | Signature |
|-----------|--------|-----------|
| `@objectType` | type | `@objectType(plural: String, auditReads: Boolean)` |
| `@linkType` | type | `@linkType(from: String!, to: String!, cardinality: Cardinality!, aboutSubject: NONE \| OPTIONAL \| REQUIRED)` |
| `@link` | field | `@link(type: String!, direction: Direction!, history: Boolean, showWithheld: true)` |
| `@relation` | field | `@relation(name: String!)` |
| `@actionType` | type | `@actionType(roles: [String!])` |
| `@function` | type | `@function(runtime: String!, entry: String!)` |
| `@primary` | field | `@primary` |
| `@unique` | field | `@unique` |
| `@indexed` | field | `@indexed` |
| `@readonly` | field | `@readonly` |
| `@computed` | field | `@computed(fn: String!, args: JSON!)` |
| `@deprecated` | any | `@deprecated(reason: String!)` |
| `@param` | field | `@param(permission: String, despiteRefusal: true)` |
| `@constraint` | field, type | `@constraint(expr: String!)` |
| `@default` | field | `@default(value: Any!)` |
| `@immutable` | field | `@immutable` |
| `@sensitive` | field | `@sensitive` |
| `@terminology` | field | `@terminology(system: String!)` |
| `@searchable` | field | `@searchable` |

## Appendix D: Directory Structure

```
openfoundry/
├── packages/
│   ├── core/                    # Ontology Engine
│   │   ├── src/
│   │   │   ├── schema/          # ODL compiler, schema registry
│   │   │   ├── engine/          # Object lifecycle, validation, events
│   │   │   ├── computed/        # Computed field evaluation & caching
│   │   │   ├── spi/             # Storage Provider Interface definition
│   │   │   └── index.ts
│   │   └── package.json
│   ├── storage-typedb/          # TypeDB storage provider
│   ├── storage-neo4j/           # Neo4j storage provider
│   ├── storage-postgres/        # PostgreSQL storage provider
│   ├── storage-memory/          # In-memory provider (testing)
│   ├── sync/                    # Sync Engine
│   │   ├── src/
│   │   │   ├── connectors/      # Connector interface + built-in connectors
│   │   │   ├── mapping/         # Datasource mapping engine
│   │   │   ├── conflict/        # Conflict resolution
│   │   │   └── flow/            # Backpressure, rate limiting, circuit breaker
│   │   └── package.json
│   ├── actions/                 # Action Framework
│   │   ├── src/
│   │   │   ├── parser/          # Action manifest parser
│   │   │   ├── executor/        # Execution pipeline
│   │   │   └── sideeffects/     # Side-effect orchestration
│   │   └── package.json
│   ├── security/                # Security Layer
│   │   ├── src/
│   │   │   ├── auth/            # OIDC/SAML integration
│   │   │   ├── authz/           # Which fields somebody sees
│   │   │   └── audit/           # Audit trail writer
│   │   └── package.json
│   ├── api/                     # Query & API Layer
│   │   ├── src/
│   │   │   ├── graphql/         # GraphQL schema compiler, resolvers
│   │   │   ├── rest/            # REST API generator
│   │   │   ├── fhir/            # FHIR R4 facade (optional)
│   │   │   └── subscriptions/   # WebSocket/SSE subscription manager
│   │   └── package.json
│   ├── app-framework/           # Widgets, dashboards, app-builder runtime
│   │   ├── src/
│   │   │   ├── widgets/
│   │   │   ├── layouts/
│   │   │   └── bindings/
│   │   └── package.json
│   ├── governance/              # Rate limits, quotas, query complexity controls
│   │   ├── src/
│   │   │   ├── limits/
│   │   │   ├── quotas/
│   │   │   └── policies/
│   │   └── package.json
│   ├── lineage/                 # Provenance capture and lineage query APIs
│   │   ├── src/
│   │   │   ├── capture/
│   │   │   └── query/
│   │   └── package.json
│   ├── webhooks/                # Declarative webhook registry + delivery worker
│   │   ├── src/
│   │   │   ├── registry/
│   │   │   └── delivery/
│   │   └── package.json
│   ├── federation/              # Federation Protocol
│   │   ├── src/
│   │   │   ├── gateway/         # Federation gateway service
│   │   │   ├── dsa/             # Data Sharing Agreement engine
│   │   │   ├── handoff/         # Object handoff protocol
│   │   │   └── aggregation/     # Federated aggregation with PETs
│   │   └── package.json
│   ├── observability/           # Shared OpenTelemetry instrumentation
│   │   ├── src/
│   │   │   ├── traces/          # Span definitions and context propagation
│   │   │   └── metrics/         # Metric definitions and exporters
│   │   └── package.json
│   └── cli/                     # Command-line tool (`odl`)
├── domain-packs/
│   ├── core/                    # openfoundry.core (always installed)
│   └── nhs-acute/               # NHS acute healthcare domain pack
├── deploy/
│   ├── helm/                    # Helm chart (with version-pinned domain packs)
│   ├── docker-compose.yaml      # Local development
│   └── terraform/               # Infrastructure examples
├── tests/
│   ├── spi-conformance/         # Storage provider conformance suite
│   ├── integration/             # End-to-end integration tests
│   ├── governance/              # Rate limit/quota/query-cost tests
│   ├── multitenancy/            # Tenant isolation and boundary tests
│   ├── lineage/                 # Provenance capture/query tests
│   └── performance/             # Load and latency benchmarks
└── docs/
    ├── spec/                    # This specification
    ├── guides/                  # Developer guides
    └── api/                     # Auto-generated API docs
```
