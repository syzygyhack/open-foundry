# Repository map

What lives where in the monorepo, the storage provider matrix, and how the
test suites are layered. Linked from the README rather than inlined so the
landing page stays focused on using the platform.

## Packages

The monorepo is organised across four workspace roots:

### Core Platform (`packages/`)

| Package | Purpose |
|---------|---------|
| `@openfoundry/spi` | Storage Provider Interface -- core type definitions |
| `@openfoundry/odl` | ODL parser, validator, code generator |
| `@openfoundry/packs` | Finds, checks and compiles domain packs; JSON Schemas of their files; the `odl` command |
| `@openfoundry/engine` | Object lifecycle, links, computed fields, events, lineage |
| `@openfoundry/actions` | Action execution pipeline, side-effects, tool registry |
| `@openfoundry/api` | GraphQL (Apollo), REST, FHIR R4, WebSocket subscriptions, governance |
| `@openfoundry/security` | OIDC auth, OpenFGA ReBAC, consent manager, audit trail |
| `@openfoundry/storage-memory` | In-memory SPI implementation (tests and development) |
| `@openfoundry/storage-postgres` | PostgreSQL 17 + Apache AGE SPI implementation |
| `@openfoundry/sync` | JDBC connectors, Debezium CDC, overlay mode, conflict resolution (a library; no service runs it yet) |
| `@openfoundry/observability` | OpenTelemetry traces, metrics, and structured logging |
| `@openfoundry/sdk` | Generated TypeScript types; client calls are not implemented yet |
| `@openfoundry/cel-evaluator` | Evaluates the CEL rules of the packs inside the gateway: Go, compiled to WebAssembly, on worker threads |

### Domain Packs (`domain-packs/`)

| Pack | Namespace | Contents |
|------|-----------|----------|
| `@openfoundry/domain-pack-core` | `openfoundry.core` | No types; other packs name it as a dependency |
| `@openfoundry/domain-pack-nhs-acute` | `nhs.acute` | ODL schema, actions, PAS connector, permissions |
| `@openfoundry/domain-pack-aml` | `aml` | ODL schema, actions, TMS connector, permissions |
| `@openfoundry/domain-pack-supply-chain` | `supply.chain` | ODL schema, actions, ERP connector, permissions |

### Tests (`tests/`)

| Package | Purpose |
|---------|---------|
| `@openfoundry/spi-conformance` | Reusable SPI conformance suite (10 categories) |
| `@openfoundry/pilot-scenarios` | NHS pilot scenario tests |
| `@openfoundry/integration-tests` | Full Docker Compose stack integration — governed action pipeline over REST/GraphQL/FHIR, plus env-gated production-mode security, capability-gating, and consent-vocabulary E2E specs |

### Tools (`tools/`)

| Package | Purpose |
|---------|---------|
| `@openfoundry/seed-nhs-acute` | Synthetic NHS data generator (CLI, JSON, SQL output) |

---


## Storage Provider Interface

All persistence goes through a pluggable SPI. The platform ships two implementations:

| Provider | Use Case | Conformance |
|----------|----------|-------------|
| PostgreSQL 17 + Apache AGE | Production | Live integration suite + SPI conformance |
| In-memory | Tests and development | SPI conformance suite (10 categories) |

### PostgreSQL Capabilities

| Capability | Status |
|-----------|--------|
| Full-text search | Supported |
| Graph traversal | Supported over the relational link tables (max depth 10, max nodes 10,000); AGE holds a graph mirror |
| Transactions | Supported (configurable isolation level) |
| Temporal queries | Supported |
| Bulk mutations | Supported (with idempotency cache) |
| Multi-tenancy | Supported (tenant isolation on all operations) |
| Soft deletes | Supported (with `includeDeleted` query option) |

---

## Test Coverage

Tests run at every layer:

| Layer | Coverage | When it runs |
|-------|----------|--------------|
| Unit tests | Per-package behaviour across all packages | Always |
| SPI conformance suite | Storage-provider contract (10 categories), shared by the in-memory and Postgres providers | Always (in-memory); with `PG_TEST_URL` (Postgres) |
| Postgres integration | Live PostgreSQL + Apache AGE provider — DDL, graph traversal, multi-tenancy | When `PG_TEST_URL` is set |
| Docker-stack integration | Full Compose stack — governed action pipeline, REST/GraphQL/FHIR, subscriptions | Against a running stack |
| Enforcement E2E | Production-mode security (real OIDC + OpenFGA), capability gating, and a pack with its own data subjects | Env-gated (`SECURITY_E2E` / `CAPABILITY_E2E` / `CONSENT_VOCAB_E2E`); a dedicated CI job |
| Upgrade check (`tests/upgrade`) | A saved, filled v0.4.5 deployment is restored and started on the current build: no row is lost, every user sees what they saw but for listed changes, and actions work | `node tests/upgrade/check.mjs` with built images; part of the enforcement CI job |
| Contract check (`tests/contract`) | The APIs, event formats, settings and chart values have lost nothing since the last release, and its packs still load, after `odl migrate` if they are for v0.4. Intended breaks are listed in `accepted.txt` | `node tests/contract/check.mjs` after a build; part of the unit test CI job |

The enforcement E2E specs boot the stack in non-default modes (production mode, a
distinct pack set, or a pack with its own data subjects) on the shared ports, so they
self-manage the Docker lifecycle and are gated behind env flags rather than run
in the standard suite. CI exercises them in a dedicated `enforcement-e2e` job so
real authentication, authorization, capability gating, and consent-vocabulary
enforcement are verified on every push and pull request.

---

