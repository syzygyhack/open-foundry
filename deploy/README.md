# Open Foundry — Development Deployment

Local development environment via Docker Compose.

## Prerequisites

- Docker Engine 24+ with Compose v2

## Quick Start

```bash
# 1. Copy environment config and set passwords
cp .env.example .env
# Edit .env — at minimum, change POSTGRES_PASSWORD and KEYCLOAK_ADMIN_PASSWORD

# 2. Start all services (--build ensures images reflect latest source)
docker compose up -d --build

# 3. Open GraphQL Playground
open http://localhost:4000/graphql
```

## Services

| Service | Port | Description |
|---------|------|-------------|
| api-gateway | 4000 | GraphQL + REST + FHIR |
| ontology-engine | 4001 (internal) | Object lifecycle, validation |
| action-executor | 4002 (internal) | CEL-based action pipeline |
| sync-engine | 4003 (internal) | Overlay mode, CDC |
| security-service | 4004 (internal) | Login, hidden fields, audit |
| postgresql | 5432 | PostgreSQL 17 |
| redis | 6379 | Rate limiter + cache store |
| redpanda | 19092 | Kafka-compatible streaming |
| debezium | 8083 | Change Data Capture |
| otel-collector | 4317, 4318 | OpenTelemetry collector: OTLP gRPC and OTLP/HTTP (the services export over HTTP to 4318) |
| keycloak | 8180 | Identity provider (OIDC) |

## Development Mode vs Production Mode

**The shipped `docker-compose.yaml` runs every app service with
`NODE_ENV=development`.** Dev mode exists for fast local iteration and
**disables authorization**. In dev mode the api-gateway
(`packages/api/src/environment.ts`):

- **Everybody has every permission.** Consent still counts.
- **No login needed** — when no `Authorization` header is present, `extractUser`
  returns a **synthetic admin user** with the roles of every shipped pack.

The roles of actions, and the rules of the packs (preconditions, conditions and
constraints), are checked in both modes.

Development has to be asked for by that name. With any other `NODE_ENV`, or none, the gateway is
in production mode, and does not start until it has all that production needs: `OIDC_ISSUER`,
`OIDC_CLIENT_ID`, `POSTGRES_URL` and `DOMAIN_PACKS`, the names of the packs
to load. Development needs `POSTGRES_URL` too, as the database decides who may see what.

**Consequence:** a default `docker compose up` demonstrates none of the
ReBAC enforcement the platform is built for. To evaluate or
integrate against real governance, you **must** set `NODE_ENV=production` on the
app services (and satisfy the production requirements below).

### Starting in production mode

```bash
# The base file asks for development mode; the second file asks for production, with the Keycloak of this stack
docker compose -f docker-compose.yaml -f docker-compose.prod-test.yaml up -d api-gateway
```

For another login provider, copy `docker-compose.prod-test.yaml` and change its `OIDC_*` settings.

### Limits and connections

| Setting | Chart | Default | |
|---|---|---|---|
| `RATE_LIMIT_USER` | `rateLimit.user` | 200 | Requests a minute of one user |
| `RATE_LIMIT_ADDRESS` | `rateLimit.address` | 300 | HTTP requests a minute from one address, counted before the login. Health probes do not count, unless they come through an ingress. What is asked over an open WebSocket counts for the user and the tenant, not for the address. If many users come through one address, as from the network of a hospital, they share it: raise it |
| `RATE_LIMIT_TENANT` | `rateLimit.tenant` | none | Requests a minute of all users of a tenant together |
| `POSTGRES_POOL_SIZE` | `storage.postgres.poolSize` | 10 | Connections of one gateway to PostgreSQL |

With `REDIS_URL` the requests are counted for all gateways together, otherwise by each for itself. `max_connections` of
PostgreSQL has to cover the pool of every gateway, one more gateway during a rolling update, and what else connects, such
as backups. The values are whole numbers above 0; with another the gateway does not start.

### Redis rate limiting fails open while unavailable

When `REDIS_URL` is set, the gateway uses Redis for distributed rate limiting.
The client deliberately disables its offline command queue and uses short
timeouts because rate limiting is a quality-of-service control, not an access
control boundary. Requests that arrive during the initial Redis connection,
while Redis is reconnecting, or during an outage are therefore allowed rather
than delayed or rejected. Each affected rate-limit check increments
`openfoundry_rate_limiter_fail_open_total`; repeated request-path warnings are
throttled to once per minute per limiter. Connection errors are also logged at
most once per minute, including when no requests are arriving.

Monitor those warnings and `openfoundry_rate_limiter_redis_up` (1 when ready, 0
when unavailable) if distributed limits are an operational requirement.
Authorization and other security controls do not rely on this fail-open path.

### Changing a pack that is in use

The gateway makes the tables what the packs say when it starts, if no data gets lost by it. Otherwise
it does not start, changes nothing, and says in the log what is in the way, with the number of objects and up to ten IDs.
"Changing a Pack" in [the guide for packs](../docs/external-domain-packs.md#changing-a-pack) says what is
possible. For the operator:

- **Make a backup first.** v0.4 does not start on a database that this release has used.
- **Coming from v0.4, stop its gateways first.** One that still runs beside the new ones would credit its changes to
  the action before, as it does not know the column that names the writer.
- **Writes wait while an index is made:** about a second for a million objects, and ten for one for search. Do
  it when that does no harm.
- **During a rolling update the old gateways go on** with the old packs, for some seconds beside the new
  ones. They can still write what the new pack has just ruled out: a value taken out of an enum, or a field or
  link that refers to another type since. If a pack changes one of these, stop them first.

### Boot seeds land in the `system` tenant unless you set `SEED_TENANT`

Domain-pack boot seeds (`seeds:` entries in `pack.yaml`) are written under the
tenant in `SEED_TENANT`, which defaults to **`system`** — deliberately isolated
from ordinary request tenants. Every object is created and persisted correctly,
but because reads are tenant-scoped, an API query running under a different
tenant returns `totalCount: 0`. The boot log says `Seed: created N object(s)`,
so this reads as "the seed worked but the data vanished".

Set it to the tenant your API requests actually use when the seeded reference
data is meant to be readable through the API:

```bash
SEED_TENANT=default   # deploy/.env — the integration stack uses this
```

The gateway logs the tenant it seeded under, and warns when `SEED_TENANT` is
unset, so check the boot log first if seeded data appears to be missing.

> Looking for the seeded rows directly? Object data lives in the relational
> table `public.<snake_case_type>` (a column per property).

### Automated production-mode enforcement test

`deploy/docker-compose.prod-test.yaml` is an override that runs the api-gateway
in `NODE_ENV=production` with real OIDC wired (it encodes the
issuer/JWKS host split). The integration suite uses it to exercise enforcement
end-to-end:

- `tests/integration/src/security-enforcement.test.ts` (`SECURITY_E2E=1`) — boots
  the prod stack, mints real Keycloak tokens, and
  asserts the full picture: unauthenticated/invalid tokens are rejected (401);
  an authenticated clinician performs a governed action; a created patient is
  **not** visible without a grant (filtered list + 403 direct read);
  and after an admin grants `ward.assigned` through the governed relationships
  API, the same read flips **403 → 200**.
- `tests/integration/src/capability-gating.test.ts` (`CAPABILITY_E2E=1`) and
  `tests/integration/src/open-consent-vocab.test.ts` (`CONSENT_VOCAB_E2E=1`) —
  boot the stack with another pack set, or a pack with its own data subjects, and
  assert the corresponding gating.

These specs are destructive (they own the Docker lifecycle and reboot the stack
in a non-default mode on the shared ports), so they are env-gated and run in a
dedicated `enforcement-e2e` CI job rather than the standard integration suite.

## Installing a released version

Releases publish container images and a versioned Helm chart, so a deployment
does not have to build from source:

The chart needs an external PostgreSQL 17 server (see
"Database prerequisites"), an OIDC issuer and a
Kafka-compatible broker. Create the database Secret and the Secret holding
the source-system (PAS) database URL, which the chart requires, then install:

```bash
# Images: ghcr.io/syzygyhack/open-foundry/<service>:<version>
# PG_PASSWORD must be URI-safe (letters, digits, - . _ ~): the gateway reads
# it from a postgresql:// URL. For example: openssl rand -hex 24
kubectl create secret generic openfoundry-postgres \
  --from-literal=username=openfoundry --from-literal=password="$PG_PASSWORD"
kubectl create secret generic openfoundry-pas --from-literal=dbUrl="$PAS_DB_URL"

helm install openfoundry \
  oci://ghcr.io/syzygyhack/open-foundry/charts/openfoundry --version 0.4.5 \
  --set storage.postgres.host="$PG_HOST" \
  --set auth.oidc.issuer="$OIDC_ISSUER" \
  --set auth.oidc.clientId="$OIDC_CLIENT_ID" \
  --set auth.oidc.existingSecret= \
  --set eventBus.redpanda.bootstrapServers="$KAFKA_BOOTSTRAP"
```

- **JWKS.** The JWKS URL defaults to Keycloak's key path under the issuer
  (`<issuer>/protocol/openid-connect/certs`); for any other provider also set
  `auth.oidc.jwksUri`.
- **Event bus.** `--set` splits values on commas, so give one `host:port`
  there and a broker list (`a:9092,b:9092`) in a values file. Without a
  broker the gateway still starts, but events stay in each gateway process,
  so subscribers miss events published through another replica. Run a single
  gateway then: `--set apiGateway.replicaCount=1 --set
  apiGateway.autoscaling.enabled=false` instead of the broker flag.
- **`auth.oidc.existingSecret`.** The chart only checks, on upgrade, that a
  Secret of this name (default `openfoundry-oidc`) exists; nothing mounts it.
  Clearing it skips the check.
- **PAS database.** Required by the chart and passed to the sync engine as
  `PAS_DB_URL`; in this release the sync engine container serves only its
  health endpoint. To give the URL inline, set `sync.pas.dbUrl` and clear
  `sync.pas.existingSecret` (`--set sync.pas.existingSecret=`), which
  otherwise takes precedence.
- An OpenTelemetry collector (`observability.otlp.endpoint`, OTLP/HTTP on
  4318) is optional.

Install the chart of a release. The one on `main` belongs to the next release, but
still names the images of the last. The chart's `version` and `appVersion` always
match the platform release it deploys, and image tags are pinned to that exact version rather than a floating
minor. For immutable deployments, pin a service to its digest: every release
attaches `image-digests.txt` listing the digest for each image. Add the digest
to the install command, for example
`--set apiGateway.image.digest=sha256:<64 hex digits>`, using the part after `@` from the image's line in `image-digests.txt`. A
service's `image.digest` takes precedence over its tag and must be
`sha256:` followed by 64 lowercase hex digits; set it per service
(`apiGateway`, `ontologyEngine`, `actionExecutor`, `securityService`,
`syncEngine`). `image.repository` is a bare
repository path (registry host and port included), without a tag or digest.

Release assets also include the OpenAPI, GraphQL and AsyncAPI contracts, a
CycloneDX SBOM, and a build provenance attestation verifiable with
`gh attestation verify <file> --repo syzygyhack/open-foundry`.

### Database prerequisites

The chart does not deploy PostgreSQL. It needs an external PostgreSQL 17, reachable at
`storage.postgres.host` with the credentials in `storage.postgres.existingSecret`. No
extension is needed from v0.5 on. (The charts of v0.4 need Apache AGE 1.6 and a superuser.)

- **Privileges.** The init job and the services use the same role. It has to own the database, and
  need not be a superuser: the gateway makes its own schemas and tables.
- **A database that began with v0.4** also holds a copy of all objects as a graph, in the schema
  `openfoundry` and the extension Apache AGE. Nothing reads or writes the graph any more. Leave the
  schema and the extension in place all the same: saved sets and the history of the types may be
  in that schema too, and without the extension's library on the server the database cannot be backed up. Keep
  the role and its `search_path` as well, by which those tables are found.

`postgresql.enabled` is deprecated: it creates only a PersistentVolumeClaim
(no server). Claims the release created are kept: while one exists, every
upgrade keeps rendering it under its own name (with `helm.sh/resource-policy:
keep`, spec copied from the live claim), even after `postgresql.enabled=false`
or a rename through `fullnameOverride`/`nameOverride`, so no upgrade deletes
it or, under a `Delete` reclaim policy, its volume. A claim counts as the
release's when Helm's ownership annotations name the release and it is
labelled `app.kubernetes.io/component: postgresql` or named `*-postgresql`.
To find them, an upgrade lists the namespace's claims, so the account running
`helm upgrade` needs `list` on `persistentvolumeclaims` there (a fresh
install does not look). When the value is on and its claim exists, the claim
keeps its live access modes, storage class and volume binding and takes only
its size from the values. An upgrade that cannot list claims can skip the
namespace-wide lookup with `postgresql.retainExistingClaims=false` (the claim
the values ask for is still looked up by name), once every claim of the
release carries the keep annotation (any upgrade with the default does that)
or is gone: an unannotated claim that is no longer rendered is deleted. While
the claim exists, going back to an earlier chart version (rollback or
upgrade) with `postgresql.enabled=true` fails without touching it. Earlier versions of the chart
did not annotate the claim; upgrading straight from one is safe for the same
reason. To drop a claim once nothing mounts it, delete it with
`kubectl delete pvc <name>`; the next upgrade no longer renders it.
`helm template` and a client-side `--dry-run` cannot see live claims, so they
show one only while the value is on; `--dry-run=server` sees them.

## Identity Provider (OIDC) Integration

Production auth requires OIDC access tokens that satisfy
`OidcAuthenticator` (`packages/security/src/auth/oidc-authenticator.ts`). Two
requirements are easy to miss — each fails with an opaque `401 UNAUTHENTICATED`:

1. **`aud` must equal the configured client id.** The authenticator sets
   `audience = clientId` (`OIDC_CLIENT_ID`) and validates it. Keycloak access
   tokens default to `aud: "account"` and will be **rejected**. Add an
   **audience protocol mapper** that includes your client in the `aud` claim.
2. **A `tenant_id` claim is mandatory (unless a default is opted in).**
   `extractUser` throws `MISSING_TENANT` when the tenant claim is absent and no
   default tenant is configured. Either add a mapper (hardcoded claim or per-user
   attribute) that emits `tenant_id`, or — for a single-tenant deployment — set
   `OIDC_DEFAULT_TENANT` to opt into a fallback tenant. Leaving it unset preserves
   the fail-closed default (claimless tokens are rejected); a real `tenant_id`
   claim always takes precedence when present.

Required token claims:

| Claim | Requirement |
|-------|-------------|
| `sub` | Subject — used as the actor/user id |
| `aud` | Must equal `OIDC_CLIENT_ID` |
| `tenant_id` | Mandatory unless `OIDC_DEFAULT_TENANT` opts into a fallback tenant — otherwise the request is rejected. A text or a number; a list or a group is rejected, also with a fallback. `null` is the same as no claim |
| `roles` | A list of texts, or one text; anything else in it is no role. Without it the user has no roles, and actions that need one are refused |

If your provider puts the last two elsewhere, name the claims with `OIDC_TENANT_CLAIM` and `OIDC_ROLES_CLAIM` (chart:
`auth.oidc.tenantClaim` and `auth.oidc.rolesClaim`). Dots lead into nested claims: `OIDC_ROLES_CLAIM=realm_access.roles` reads the
realm roles of Keycloak without a mapper. A claim whose own name has dots, such as `https://example.org/roles`, is
found by its full name.

### Issuer vs JWKS host split

A token minted from the host (`iss=http://localhost:8180/...`) cannot be verified
by the in-container gateway unless JWKS is fetched **in-network**
(`http://keycloak:8080/...`). The gateway supports this via two separate env vars
— set both when the external issuer URL differs from the in-cluster address:

```bash
OIDC_ISSUER=http://localhost:8180/realms/openfoundry      # must match token `iss`
OIDC_JWKS_URI=http://keycloak:8080/realms/openfoundry/protocol/openid-connect/certs
```

### Keycloak realm auto-provisioning  *(resolved in v0.2.0 — A3)*

Keycloak now boots `start-dev --import-realm` and imports
`deploy/keycloak/openfoundry-realm.json` on first start: the `openfoundry`
realm, the `openfoundry` client, the pilot realm roles, two test users
(`dr-test`, `admin-test`, password `test-password`), and the **three protocol
mappers the OIDC authenticator requires** — audience (`aud == openfoundry`),
`tenant_id` (from a user attribute), and a flat top-level `roles` array
(realm-role mapper, not nested `realm_access.roles`). A host-minted token
therefore carries `aud`/`tenant_id`/`roles` and passes token validation.

> The realm is persisted in PostgreSQL (`KC_DB=postgres`); re-import only
> happens on a fresh DB volume. To force re-import, `docker compose down -v`.
>
> For the full non-stub end-to-end (a minted token driving a governed action
> against `NODE_ENV=production`), set `OIDC_ISSUER` to match the token issuer —
> note the issuer includes the `/auth` relative path,
> e.g. `http://keycloak:8080/auth/realms/openfoundry`.

## Grants for Actions

An action type names the roles that may run it and, for every object that is given to
it, the permission that the caller needs. For the NHS pack:

| Action | Roles | Permissions |
|---|---|---|
| `AdmitPatient` | `clinician`, `nurse_in_charge`, `admin` | `can_admit` on the patient, `viewer` on the ward and the consultant, `editor` on the bed if given |
| `DischargePatient` | `clinician`, `nurse_in_charge` | `can_discharge` on the patient |
| `TransferWard` | `clinician`, `nurse_in_charge` | `can_transfer` on the patient, `viewer` on the destination ward, `editor` on the bed if given |
| `CleanBed` | any | `can_clean` on the bed |
| `RegisterPatient` | `receptionist`, `clinician`, `nurse_in_charge` | none, as there is no patient yet |

Roles come from the token, permissions from grants and links; neither gives the other.
`patient.can_discharge`, for example, needs a grant of `clinician` or `nurse_in_charge`
on that patient.

`ward.viewer` comes from `assigned`, `bed.editor` from the bed's ward, and
`consultant.viewer` is a direct `[user]` grant. A clinician who transfers
patients to a ward they are not assigned to needs a grant there first. Denials
name the parameter, `not authorized to use the ward given as "toWard"`, or the roles,
`needs one of these roles: clinician, nurse_in_charge`.

Nobody has a grant on an object that has just been made, so that `can_admit`, `can_discharge` and
`can_transfer` are refused to everybody until somebody gives one:

```
POST   /api/v1/relationships   { "user", "relation", "objectType", "objectId" }
DELETE /api/v1/relationships   { ... }            # + GraphQL grant/revokeRelationship
```

It grants only relations the permission rules declare directly-assignable to
`user` (`patient.{clinician,nurse_in_charge,admin}`, `ward.{assigned,porter}`);
computed/link relations like `can_admit`/`admitted_to` are rejected. The object
must exist in the caller's tenant, or the call fails with `OBJECT_NOT_FOUND`. The caller
must hold a granter role — the generic platform default is `admin` only. A
deployment broadens it via `RELATIONSHIP_GRANTER_ROLES`; consent recording is
gated likewise by `CONSENT_RECORDER_ROLES`. Both default to `admin` in the
shipped manifests — NHS deployments add the clinical roles in `.env`
(`admin,nurse_in_charge` and `admin,nurse_in_charge,clinician`; see
`.env.example`). Every grant/revoke/denial is audited. Example — grant the
acting clinician on admission:

```
POST /api/v1/relationships { "user":"<sub>", "relation":"clinician", "objectType":"Patient", "objectId":"<id>" }
```

What follows from a link or a field, such as `admitted_to` and `bed_in_ward`, needs no grant: it is there as long as they are.

## Driving an Action via REST (with auth)

Actions are exposed at `POST /api/v1/actions/{ActionType}`. End-to-end against a
production stack:

```bash
# 1. Get a token (client-credentials or password grant; must carry aud + tenant_id)
TOKEN=$(curl -s -X POST \
  "http://localhost:8180/realms/openfoundry/protocol/openid-connect/token" \
  -d grant_type=password -d client_id=openfoundry \
  -d username=<user> -d password=<pass> | jq -r .access_token)

# 2. Call the action (body keys are the action's @param fields)
curl -X POST http://localhost:4000/api/v1/actions/AdmitPatient \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"patient":"<patient-id>","ward":"<ward-id>"}'

# 3. A 200 returns { success, data, warnings? }; a 403 usually means the
#    role, or the permission on one of the objects passed in, is missing (see "Grants for Actions" above).
```

## Action Pipeline Footguns (end-to-end)

Surfaced driving a real `AdmitPatient` to success (authorize → consent → CEL →
effects → audit). These bite a production single-trust pilot specifically.

- **A role and a permission are two things, and both must pass.** The role comes from
  the flat `roles` claim (see OIDC table), the permission from the per-object
  care-team grant above. Both fail as `AUTHORIZATION_DENIED`, and the message says
  which is missing.

- **Consent blocks admission of a not-yet-admitted patient.** The NHS pack names an
  exemption for direct care (NHS Act 2006, s251): whoever has `viewer` on the patient needs
  no recorded decision. It is off unless the deployment sets
  `CONSENT_DIRECT_CARE_EXEMPTION=true` (this NHS reference compose does). But
  `patient.viewer = viewer from admitted_to` derives from ward admission, so nobody has
  it on a freshly seeded or synced patient, and `AdmitPatient` fails with
  `CONSENT_DENIED`. Record the decision first, with `POST /api/v1/consent` or GraphQL
  `recordConsent` (role-gated and audited; the decision is `GRANT` or `DENY`, and has to be
  given).
  `RegisterPatient` records the
  answer that it is given: `consent: true` or `consent: false`. If it is left out, the
  patient is undecided, and the answer has to be recorded before the admission.

- **Whose consent counts is said by the packs,** under `dataSubjects` in `pack.yaml`, with
  the purpose that reads and actions are for: `Patient` and `DIRECT_CARE` in the NHS pack,
  nobody in the others. If packs name more than one type, the consent API needs
  `subjectType`. Consent is checked when one is read, when a record with a field
  referring to one is read (`DischargeRecord.patient`), when a link to or from one is
  listed, when either is counted in an aggregate, and when an action's parameters name one
  or a record about one: every subject involved must consent. Other types, such as wards,
  need no consent. The gateway logs the types covered at boot.
  Up to v0.4 this was set with `CONSENT_SUBJECT_TYPES`, `CONSENT_PURPOSES`,
  `DEFAULT_CONSENT_PURPOSE` and `CONSENT_EXEMPTION_PURPOSE`. Remove them. If one is
  still there and disagrees with the packs, the gateway does not start and says why.

- **Access through links and fields follows them at once.** `Patient.currentWard` follows `AdmittedTo` and has
  `@relation(name: "admitted_to")`, so whoever may see ward W may see patient P from the moment that P is admitted
  there, until the admission ends. The same goes for links from seeds, and for a field that holds an ID, such as the supplier of an
  order. A patient who was never admitted is seen by nobody through a ward.

- **Denied actions are audited,** with `result: 'denied'` in `detail` and `AUTHORIZATION_DENIED` or
  `CONSENT_DENIED` in `code`. An action that a precondition or a wrong parameter stops is not
  audited. See [Reading the audit](#reading-the-audit).

- **Boot-seed data lands under tenant `system`.** `server.ts` seeds with
  `bootCtx = { tenantId: 'system' }`. Object rows are tenant-scoped (`_tenant_id`)
  and `getObject` filters `WHERE _tenant_id = $1`, so pack `seed:` data is
  invisible to requests on any other tenant (symptom: the object resolves far
  enough to enter the pipeline, then fails a field-dependent CEL precondition with
  `no such key: <field>`). *Fix direction: make the seed tenant configurable or
  seed per-tenant; until then, clients must use the `system` tenant to read seeded
  reference data.*

## External Domain Packs

To load domain packs from outside the monorepo:

1. Set `DOMAIN_PACKS_HOST_DIR` in `.env` to the host path of your pack (or a parent directory containing multiple packs):
   ```bash
   DOMAIN_PACKS_HOST_DIR=../../silmaril-dp-rce
   DOMAIN_PACKS_EXTRA_DIRS=/external-packs
   ```

2. Add the pack name to `DOMAIN_PACKS` if you use an explicit pack list:
   ```bash
   DOMAIN_PACKS=core,nhs-acute,rce
   ```

3. Restart the api-gateway: `docker compose up -d --build api-gateway`

The host path is mounted read-only at `/external-packs` inside the container. The gateway looks there for packs as it does in the primary `domain-packs/` directory. If it finds none, or anything in a pack is wrong, it lists the problems and exits; `odl validate` gives the same list ([checking a pack](../docs/external-domain-packs.md#checking-a-pack)).

### Webhooks of actions

Actions can send webhooks to addresses that you give them as environment variables of
the api-gateway:

| Pack | Action | Variable |
|------|--------|----------|
| `aml` | `FreezeAccount` | `COREBANKING_WEBHOOK_URL` |
| `aml` | `SubmitReport` | `REGULATORY_WEBHOOK_URL` |
| `supply-chain` | `ReceiveShipment` | `INVENTORY_WEBHOOK_URL` |

With Compose, put them in `deploy/docker-compose.override.yaml`, which Compose reads by
itself unless you name files with `-f`:

```yaml
services:
  api-gateway:
    environment:
      REGULATORY_WEBHOOK_URL: "https://regulator.example.org/reports"
```

With Helm, put them in a Secret and name it in `webhooks.existingSecret`:

```bash
kubectl create secret generic openfoundry-webhooks \
  --from-literal=REGULATORY_WEBHOOK_URL=https://regulator.example.org/reports
```

Restart the gateway after a change. The chart lets it reach other hosts on port 443 only.
If a variable is missing, the action is done all the same, and the log says that the
webhook was not sent.

### Capability-gated facades (FHIR / CDM)

The FHIR facade (`/fhir/*`) and the FDP/CDM projection (`/api/v1/cdm/*`) are
NHS-shaped and **only mounted when a loaded pack opts in** via `capabilities:` in
its `pack.yaml`:

```yaml
capabilities:
  - fhir
  - cdm
```

`nhs-acute` declares both. A deployment that loads only non-NHS packs (e.g.
`aml`, `supply-chain`) does **not** expose these endpoints — the REST routes
return 404 **and** the GraphQL `cdm*` queries (`cdmMetadata`/`cdmRecord`/
`cdmRecords`/`cdmEncounters`) are omitted from the schema entirely (no SDL
fields, no resolvers). Boot logs the resolved capabilities
(`Capabilities: cdm=… fhir=…`).

For full details (pack.yaml format, Helm config, permissions, troubleshooting), see [docs/external-domain-packs.md](../docs/external-domain-packs.md).

## Rebuilding After Updates

After pulling source changes, always pass `--build` to pick up code changes:

```bash
docker compose up -d --build
```

To stamp the git revision into image labels (visible via `docker inspect`):

```bash
GIT_REVISION=$(git rev-parse HEAD) docker compose up -d --build
```

Without `--build`, Docker Compose reuses locally cached images and will not
reflect source changes.

**Domain-pack changes need an api-gateway rebuild too.** New or changed actions
(ODL `@actionType` + manifest), permissions, or seeds are baked into the
api-gateway image. A stale image will **404 a newly added action** (e.g. a
`POST /api/v1/actions/CleanBed` against an image built before the action existed).
After changing a pack, rebuild: `docker compose up -d --build api-gateway`.

## Reading the Audit

The table `audit.audit_records` has one record for each action that was done or denied, each change
of a grant, each consent that was recorded, and each read of a type that is audited. It is there to be read with SQL. Seeds are not in it, nor are
actions that had an invalid parameter, or that failed while they wrote, which the log has.

| Column | Holds |
|---|---|
| `id`, `timestamp`, `trace_id` | The record, when it was written, and the request, as in the logs |
| `tenant_id` | The tenant. Null in an old record whose tenant is not certain |
| `actor_type`, `actor_id`, `actor_roles`, `actor_ip` | Who |
| `op_type` | `action`; `link` and `unlink` for a grant and its end; `update` for a consent; `create` and `update` for emergency access that is opened and ended; `read` and `query` for reads |
| `op_action_type`, `op_action_id` | The action, and the ID of this one. The versions of objects that it wrote have that ID in `_written_by` |
| `op_object_type`, `op_object_id` | What a grant or a refusal is about. For a consent, `consent` and the person; for emergency access, `emergency_access` and the person. For a read the type, and the object if it was named and is there |
| `pack`, `pack_version` | Whose action it was |
| `changes` | What an action wrote: `[{ "type", "id", "change", "before", "after", "fields" }]`. `change` is `created`, `updated` or `deleted`, `before` and `after` are versions, and `fields` the names of the fields that it wrote. A link also has its ends, `from` and `to` |
| `objects` | What a read gave out, or an action used, and why it could. See below |
| `code` | Why it was refused or failed, such as `CONSENT_DENIED` |
| `detail` | `result`: `success`, `denied` or `error`. For a grant `subject` and `relation`; for a consent `subjectType`, `purpose` and `decision`. Consents that an action recorded are in `consent`. For emergency access `subjectType`, `purpose`, and its ID in `emergencyAccess`, by which `access.emergency` has the reason. For a read see below |

No record holds a value, evidence, or the text of an error. What a field held is in the history of the
object, by the version. An ID that somebody typed is only recorded if it was found in their tenant, or if they were allowed to
make the grant or record the consent.

Which actions have changed a patient, or a link that leads from the patient, and what the second version of the patient was. The first query
does not find grants, consents, refusals, or records of v0.4:

```sql
SELECT timestamp, actor_id, op_action_type, changes FROM audit.audit_records
 WHERE tenant_id = 'default' AND (changes @> '[{"type": "Patient", "id": "<id>"}]' OR changes @> '[{"from": {"type": "Patient", "id": "<id>"}}]')
 ORDER BY timestamp;
SELECT * FROM public.patient_history WHERE _tenant_id = 'default' AND _id = '<id>' AND _version = 2;
```

### Who Saw What

Reads are audited of each type that is about somebody whose consent counts, and of types that say `auditReads: true`, as all of the AML pack do. A type with `auditReads: false` is left out. A link is audited if the type at one of its ends is.
The record is stored before the answer goes out. **If it cannot be stored, the read fails.**

- `op_type` is `read` for an object, its history, its links, a field that leads to others, or an event that a subscriber was given. It is `query` for a list, a search, an aggregate or an export. `kind` in `detail` says which.
- `detail` also has `fields`, the names of the fields that the answer had of each object, and `field`, the one that was followed. Fields that are hidden from the user are not there.
- `objects` is `[{ "type", "id", "version", "about": [{ "type", "id", "purpose", "ground", "emergencyAccess" }] }]`. `about` has everybody whom the object is about, and `ground` is what let the user in:
  `consent`, `exemption`, or `emergency` with the ID of the access. Somebody without an `id` is not there: what the field holds may be any text. Links have `from` and `to`. Somebody who was only shown as withheld has `"withheld": true`.
- An action has in `objects` what it was given and what it looked at, in the version from before. The ground can also be `despiteRefusal`: nobody was asked, as the pack lets this action go on, such as a discharge.
  An object that was given like that and that the action also got in another way is there twice, with both grounds. Links that it followed are not listed, but the objects at their ends are, and links that it changed are in `changes`.
  If a condition does not hold (`PRECONDITION_FAILED`), that is recorded too, as the message tells something about the objects.
- A refusal has a `code`, and that of an action what it had gone by until then. Without permission (`FORBIDDEN`, or `AUTHORIZATION_DENIED` for what an action is given) it does not say which ID was asked for, as that is what somebody typed.

**A number names nobody.** The record of an aggregate, or of a total without its list, has the type and the fields, and not whom it counted. Only if it is grouped by people or records, and the answer says so, are those named. Who was asked for in a filter or a search is not recorded either, as that would be a value.

Who saw anything about a patient or did something with them, when, and why they could:

```sql
SELECT r.timestamp, r.actor_id, r.actor_roles, coalesce(r.op_action_type, r.detail ->> 'kind') AS kind, r.detail -> 'fields' AS fields, r.code, o ->> 'type' AS type, o ->> 'id' AS id, o ? 'withheld' AS withheld,
       (SELECT a ->> 'ground' FROM jsonb_array_elements(o -> 'about') a WHERE a @> '{"type": "Patient", "id": "<id>"}' LIMIT 1) AS ground
  FROM audit.audit_records r, jsonb_array_elements(r.objects) o
 WHERE r.tenant_id = 'default'
   AND (r.objects @> '[{"about": [{"type": "Patient", "id": "<id>"}]}]' OR r.objects @> '[{"type": "Patient", "id": "<id>"}]'
     OR r.objects @> '[{"from": {"type": "Patient", "id": "<id>"}}]' OR r.objects @> '[{"to": {"type": "Patient", "id": "<id>"}}]')
   AND (o -> 'about' @> '[{"type": "Patient", "id": "<id>"}]' OR o @> '{"type": "Patient", "id": "<id>"}'
     OR o @> '{"from": {"type": "Patient", "id": "<id>"}}' OR o @> '{"to": {"type": "Patient", "id": "<id>"}}')
 ORDER BY r.timestamp;
```

It finds customers of the AML pack as well, with `Customer` for `Patient`. They have no `about` and no `ground`, as nobody asks for their consent, and their accounts and alerts are found by the IDs of those. An object without a `version` was only named: nobody saw its fields.

**This table grows with use.** The record of a page of 20 patients takes about 2 KB. Nothing takes old records away: watch the size of the disk.

**Records of v0.4** stay as they were, with the values that they hold in `before` and `after` of `detail`, and the text of a
refusal in `denialReason`. The first start of v0.5 fills in the tenant of actions
that changed something, as those records name it. It does not for refusals, consents and grants: before v0.4.4 a grant could be on an object of another tenant.

**The database refuses to change or delete a record.** This is against faults and slips. It does not stop whoever owns the
table or the server: they can remove the triggers `keep_records` and `keep_all_records`. If you must delete old records,
that is also the way, and what you deleted is yours to write down. Copy the records elsewhere if they have to be safe from the administrator of the database.

## Upgrading from v0.4

v0.4 kept in OpenFGA who was given access to what. From v0.5 on that is in PostgreSQL, and the first start brings it over.

1. **Note which store the old gateway uses,** before you stop it. `init-services.sh` of v0.4 made a new one each time that it ran, so `.env` can name another, which is empty.
   In Compose: `docker compose exec api-gateway printenv OPENFGA_STORE_ID`. Set `OPENFGA_STORE_ID` in `.env` to it. With the chart, it is in the ConfigMap of the release.
2. **Stop every gateway of v0.4.** What one of them still writes to OpenFGA would be lost. In Compose: `docker compose stop api-gateway`. In Kubernetes, delete its
   HorizontalPodAutoscaler, if there is one, and scale the deployment to zero.
3. **Back up** the databases of the gateway, OpenFGA and the identity provider. In the Compose stack they are one:
   `docker compose exec -T postgresql sh -c 'pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB"' > ~/openfoundry-v0.4.sql`.
   This is the only way back: v0.4 does not start on a database that v0.5 has used.
4. **Start one gateway of v0.5** while OpenFGA runs, and keep users away from it until you have read the report. Give it all the packs that you use, as grants for the types of a pack
   that is not there are set aside. Packs of your own may need changes first: see [Migrating packs](../docs/migrating-packs.md). The gateway reads OpenFGA, and changes nothing there.
   - Compose: run `docker compose stop` with the files of v0.4. Then, with those of v0.5,
     `docker compose -f docker-compose.yaml -f docker-compose.import-v0.4.yaml up -d --build --wait api-gateway`. That file has the OpenFGA. If you use more files,
     such as one that sets production mode, name them in every command: `docker-compose.yaml` alone is development mode, where everybody may do everything.
   - Chart: upgrade with your own values, `authz.openfga.url` and `authz.openfga.storeId` as in v0.4, and for now `apiGateway.replicaCount=1` and `apiGateway.autoscaling.enabled=false`.

   In production mode it does not start on a database of v0.4 without `OPENFGA_URL` and `OPENFGA_STORE_ID`. In development it starts, without the grants: give and revoke
   nothing there before they are imported. Our test machine took 16 seconds for 300,000 grants and decisions.
5. **Check what came over.** The log says `Access: imported … grant(s)`. This happens once: if there are far too few, the store was the wrong one, so restore the backup and start again.
   Then read the report: `SELECT * FROM access.import_report ORDER BY kind;`
6. **Go back to your usual settings,** without the two for OpenFGA. With Compose, `docker compose up -d --build --remove-orphans`, with your usual files, also removes its container. Its tables
   stay in the database of the stack, and nothing reads them.

What is set aside or not certain gives nobody access until you decide. The lines about relations tell you what has changed already:

| `kind` | What it means |
|---|---|
| `grant set aside` | It is not certain what it was for. `reason` says why: two tenants have an object with this ID, there is no such object, or the rules have no such grant. Give it again with `POST /api/v1/relationships` if it was right |
| `relation only in OpenFGA` | Access that a link or field once gave and that was never taken back, as after a discharge. It ends |
| `relation only in the database` | A link gives access that OpenFGA had missed. It begins |
| `relation from now on` | A field that holds an ID gives access now, which it did not in v0.4. See `@relation` in the pack |
| `decision not certain` | v0.4 did not record of what type a person is, and more than one type has this ID, or none. A refusal counts for each of them, and a consent for none. Record it again with `POST /api/v1/consent` |
| `opt-out not certain` | The same. It counts for each |

Opt-outs that you wrote to `consent.opt_outs` by hand are now in `access.opt_outs`, with `subject_type`, the type of the person. The
old table is gone; `access.old_opt_outs` has a copy of it.

## Backup and Restore

Objects, permissions, consent and audit records are in one PostgreSQL database, and logins
in your identity provider. In the default Compose stack both share one database, so one dump
holds everything. Events waiting in Redpanda and counters in Redis are not
included.

Also keep a safe copy of `.env`. It holds the passwords.

### Back up

```bash
./backup.sh ~/openfoundry-backup.sql
```

This stops everything but PostgreSQL while it runs, then starts what was running
before. The file contains personal data and login secrets: it is readable only by
you, and should be encrypted before it goes anywhere else.

### Restore

Use the same release that made the backup, with its `.env` in place.

```bash
./restore.sh ~/openfoundry-backup.sql
```

The backup is loaded into a new database, which replaces the current one only if
everything worked. The previous database is kept under another name until you drop
it. On a new machine, start the stack afterwards the way you normally do.

Then sign in as an ordinary user and check that they see what they should. A
backup counts only once a restore of it has been tested.

If you restore with your own commands, restore into a database made from `template0`. The one that
the image creates already contains Apache AGE, and the restore stops at `schema "ag_catalog" already
exists`. The script takes care of that.

### Kubernetes and external services

The chart connects to the PostgreSQL and identity provider that you supply. Scale the gateway to
zero, back up the database of each while nothing is writing, and restore them from the same moment.

## Teardown

```bash
docker compose down        # Stop services (keep data)
docker compose down -v     # Stop and remove volumes
```
