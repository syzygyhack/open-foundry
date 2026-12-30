/**
 * Security-enforcement E2E (NODE_ENV=production).
 *
 * The standard integration suite runs the gateway in development mode, where
 * authentication is bypassed (synthetic dev-user) and authorization is an
 * allow-all stub — so OIDC validation, the OpenFGA model, and the listObjects
 * authz filter are NEVER exercised end-to-end. This test boots the gateway in
 * production mode against real Keycloak (OIDC) + OpenFGA and asserts the
 * enforcement that dev mode hides:
 *
 *   - no / invalid bearer token  → 401 (authentication enforced)
 *   - a valid token performs an authorized action (RegisterPatient as a
 *     clinician) → success (proves OIDC + role authz)
 *   - the authenticated clinician then lists patients and CANNOT see the
 *     patient it just created (no `viewer` tuple — patient is not admitted),
 *     and a direct read of it is 403 (proves the OpenFGA listObjects/check
 *     filter, vs dev allow-all which would return it);
 *   - an action is refused until the caller is a `viewer` of every object
 *     passed to it, not only allowed to act on the first.
 *
 * Production prerequisites the harness wires up in beforeAll:
 *   1. bring up Keycloak (realm `openfoundry` auto-imported with users
 *      dr-test/admin-test) + OpenFGA, on the base compose (dev-mode gateway not
 *      yet started);
 *   2. create an OpenFGA store (the gateway needs OPENFGA_STORE_ID at boot);
 *   3. bring the gateway up with the prod-test override (NODE_ENV=production +
 *      OIDC + the store id) so it syncs the authz model into that store;
 *   4. mint a real password-grant token for dr-test (public client, direct
 *      access grants).
 *
 * DESTRUCTIVE + ISOLATED: owns the Docker stack lifecycle and boots it in a
 * non-default (production) mode on the same ports, so it is gated behind
 * SECURITY_E2E=1 and must run on its OWN — never alongside the standard suite.
 * After it completes the stack is DOWN; bring the normal dev stack back up
 * before running the rest of the suite. Run with, e.g.:
 *
 *   SECURITY_E2E=1 pnpm --filter @openfoundry/integration-tests exec \
 *     vitest run security-enforcement
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dockerAvailable } from './setup.js';
import { waitForEndpoint } from './docker.js';
import { CONFIG } from './config.js';

const ENABLED = process.env['SECURITY_E2E'] === '1';
const describeMaybe = dockerAvailable && ENABLED ? describe : describe.skip;

const DEPLOY_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../deploy');
const BASE = `${DEPLOY_DIR}/docker-compose.yaml`;
const PROD = `${DEPLOY_DIR}/docker-compose.prod-test.yaml`;
// Seed override (reference wards/beds/consultants under tenant `default`) — the
// positive-read path needs an existing object to authorize a read against.
const TEST = `${DEPLOY_DIR}/docker-compose.test.yaml`;

const OPENFGA_URL = 'http://localhost:8280';
const KEYCLOAK_TOKEN_URL =
  'http://localhost:8180/auth/realms/openfoundry/protocol/openid-connect/token';
const HEALTH_URL = `${CONFIG.apiBaseUrl}/.well-known/apollo/server-health`;
const PATIENTS_URL = `${CONFIG.restBaseUrl}/patients`;
const WARDS_URL = `${CONFIG.restBaseUrl}/wards`;
const RELATIONSHIPS_URL = `${CONFIG.restBaseUrl}/relationships`;

function compose(files: string[], cmd: string, env?: Record<string, string>): void {
  const fileArgs = files.map((f) => `-f "${f}"`).join(' ');
  execSync(`docker compose ${fileArgs} ${cmd}`, {
    stdio: 'inherit',
    env: { ...process.env, ...env },
  });
}

/** Run a SQL query in the stack's Postgres and return the trimmed scalar result. */
function psqlScalar(files: string[], sql: string): string {
  const fileArgs = files.map((f) => `-f "${f}"`).join(' ');
  const out = execSync(
    `docker compose ${fileArgs} exec -T postgresql ` +
      `psql -U openfoundry -d openfoundry -tA -c "${sql}"`,
    { env: { ...process.env }, encoding: 'utf-8' },
  );
  return out.trim();
}

/**
 * Extract the `sub` claim from a JWT without verifying it. The gateway derives
 * user.id from the token's `sub` (a Keycloak UUID), so ReBAC grants must target
 * that id — not the username — for the read-side `check` to match.
 */
function jwtSub(token: string): string {
  const payload = token.split('.')[1]!;
  const json = Buffer.from(payload, 'base64url').toString('utf-8');
  return (JSON.parse(json) as { sub: string }).sub;
}

/** Create an OpenFGA store and return its id. */
async function createOpenFgaStore(): Promise<string> {
  const res = await fetch(`${OPENFGA_URL}/stores`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'security-e2e' }),
  });
  if (!res.ok) throw new Error(`OpenFGA store creation failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { id: string };
  return body.id;
}

/** Mint a password-grant access token for a realm user (public client). */
async function mintToken(username: string, password = 'test-password'): Promise<string> {
  const form = new URLSearchParams({
    grant_type: 'password',
    client_id: 'openfoundry',
    username,
    password,
    scope: 'openid',
  });
  // Keycloak realm import can lag behind the master-realm healthcheck; retry.
  let lastErr = '';
  for (let attempt = 0; attempt < 20; attempt++) {
    const res = await fetch(KEYCLOAK_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form,
    });
    if (res.ok) {
      const body = (await res.json()) as { access_token: string };
      return body.access_token;
    }
    lastErr = `${res.status} ${await res.text()}`;
    await new Promise((r) => setTimeout(r, 3_000));
  }
  throw new Error(`Token mint for ${username} failed after retries: ${lastErr}`);
}

/** 10-digit NHS number with a valid mod-11 check digit (nhsNumber is @unique). */
function makeNhsNumber(seed: number): string {
  for (let s = seed; ; s++) {
    const base = String(s).padStart(9, '0').slice(-9);
    let sum = 0;
    for (let i = 0; i < 9; i++) sum += Number(base[i]) * (10 - i);
    const check = 11 - (sum % 11);
    const checkDigit = check === 11 ? 0 : check;
    if (checkDigit !== 10) return base + String(checkDigit);
  }
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

describeMaybe('security enforcement (production mode)', () => {
  // The gateway runs with base + seed + prod overrides; psql/teardown must use
  // the same file set.
  const FILES = [BASE, TEST, PROD];
  let drToken: string;
  let drSub: string;
  let adminToken: string;
  let createdPatientId: string;
  let seededWardId: string;

  beforeAll(async () => {
    // 1. Clean slate, then bring up Keycloak + OpenFGA (base compose only — the
    //    dev-mode gateway must NOT start; the prod gateway needs a store id).
    compose([BASE], 'down -v --remove-orphans');
    compose([BASE], 'up -d --wait keycloak openfga');

    // 2. Wait for OpenFGA (no healthcheck → poll) and create a store.
    await waitForEndpoint(`${OPENFGA_URL}/healthz`, 60, 2_000);
    const storeId = await createOpenFgaStore();

    // 3. Bring the gateway up in production with the store id (+ the seed
    //    override so reference wards exist). It syncs the authz model into the
    //    store at boot, then seeds reference data under tenant `default`.
    compose(FILES, 'up -d --wait', { OPENFGA_STORE_ID: storeId, DOMAIN_PACKS: 'core,nhs-acute,aml,supply-chain,integration-fixtures' });
    await waitForEndpoint(HEALTH_URL, 90, 3_000);

    // 4. Mint real tokens (clinician + admin) and capture dr-test's subject id.
    drToken = await mintToken('dr-test');
    drSub = jwtSub(drToken);
    adminToken = await mintToken('admin-test');

    // 5. Discover a seeded ward id (objects are invisible over the API until a
    //    viewer tuple exists, so read it straight from Postgres to bootstrap).
    //    The exec only needs to locate the running postgresql container (compose
    //    resolves it by project name), so use the BASE file alone — including the
    //    prod-test override here would re-interpolate its required OPENFGA_STORE_ID
    //    var, which is not set for this call.
    seededWardId = psqlScalar(
      [BASE],
      "SELECT _id FROM public.ward WHERE _tenant_id = 'default' LIMIT 1",
    );
    if (!seededWardId) throw new Error('No seeded ward found to authorize a read against');
  }, 600_000);

  afterAll(() => {
    compose([BASE], 'down -v --remove-orphans');
  });

  it('rejects an unauthenticated request (401)', async () => {
    const res = await fetch(PATIENTS_URL);
    expect(res.status).toBe(401);
  });

  it('rejects an invalid bearer token (401)', async () => {
    const res = await fetch(PATIENTS_URL, { headers: auth('not-a-real-token') });
    expect(res.status).toBe(401);
  });

  it('rejects an unauthenticated action (401)', async () => {
    const res = await fetch(`${CONFIG.restBaseUrl}/actions/RegisterPatient`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nhsNumber: makeNhsNumber(1), name: 'X', dateOfBirth: '1990-01-01' }),
    });
    expect(res.status).toBe(401);
  });

  it('tells only an admin which packs are loaded', async () => {
    const url = new URL('/admin/packs', CONFIG.restBaseUrl).toString();
    expect((await fetch(url)).status).toBe(401);
    expect((await fetch(url, { headers: auth(drToken) })).status).toBe(403);
    const res = await fetch(url, { headers: auth(adminToken) });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { packs: { name: string }[] }).packs.map(({ name }) => name)).toContain('nhs-acute');
  });

  it('admits a valid token and performs an authorized action (RegisterPatient as clinician)', async () => {
    const res = await fetch(`${CONFIG.restBaseUrl}/actions/RegisterPatient`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth(drToken) },
      body: JSON.stringify({
        nhsNumber: makeNhsNumber(Date.now() % 1_000_000_000),
        name: 'Prod Security Test',
        dateOfBirth: '1985-03-12',
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { success: boolean; affectedObjects: { typeName: string; id: string }[] };
    };
    expect(body.data.success).toBe(true);
    const created = body.data.affectedObjects.find((o) => o.typeName === 'Patient');
    expect(created).toBeDefined();
    createdPatientId = created!.id;
  });

  it('filters the list: the clinician cannot see the patient it created (no viewer tuple)', async () => {
    const res = await fetch(PATIENTS_URL, { headers: auth(drToken) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { id: string }[];
      pagination: { totalCount: number };
    };
    // The patient exists (created above) but is not admitted to any ward, so the
    // clinician has no `viewer` path to it — the OpenFGA listObjects filter
    // excludes it. In dev allow-all this list would contain it.
    expect(body.data.some((p) => p.id === createdPatientId)).toBe(false);
    expect(body.pagination.totalCount).toBe(0);
  });

  it('denies a direct read of the unauthorized patient (403)', async () => {
    const res = await fetch(`${PATIENTS_URL}/${createdPatientId}`, { headers: auth(drToken) });
    expect(res.status).toBe(403);
  });

  // ── Positive authorized-read path ──────────────────────────────────────────
  // The deny assertions above prove enforcement blocks; these prove a real grant
  // through the governed relationships API GRANTS access under real OpenFGA —
  // i.e. enforcement is bidirectional, not fail-everything. A seeded ward starts
  // invisible to the clinician; an admin grants `assigned` (ward.viewer =
  // assigned) and the same read flips 403 → 200.

  it('a seeded ward is NOT readable by the clinician before any grant (403)', async () => {
    const res = await fetch(`${WARDS_URL}/${seededWardId}`, { headers: auth(drToken) });
    expect(res.status).toBe(403);
  });

  it('rejects a relationship grant from a non-granter role (clinician → 403)', async () => {
    // dr-test is clinician/nurse_in_charge, not a granter (RELATIONSHIP_GRANTER_ROLES
    // defaults to admin) — the governed grant API must refuse.
    const res = await fetch(RELATIONSHIPS_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth(drToken) },
      body: JSON.stringify({ user: drSub, relation: 'assigned', objectType: 'ward', objectId: seededWardId }),
    });
    expect(res.status).toBe(403);
  });

  it('an admin grants ward `assigned`, after which the clinician can read it (403 → 200)', async () => {
    // Admin (granter role) writes a real ReBAC tuple via the governed API.
    const grant = await fetch(RELATIONSHIPS_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth(adminToken) },
      body: JSON.stringify({ user: drSub, relation: 'assigned', objectType: 'ward', objectId: seededWardId }),
    });
    expect(grant.status).toBe(200);

    // The clinician now has ward.viewer (= assigned) → the previously-403 read
    // succeeds under real OpenFGA enforcement (dev allow-all can't distinguish
    // this from the pre-grant state).
    const read = await fetch(`${WARDS_URL}/${seededWardId}`, { headers: auth(drToken) });
    expect(read.status).toBe(200);
    const body = (await read.json()) as { data: { id: string } };
    expect(body.data.id).toBe(seededWardId);
    // NOTE: the direct read uses a strongly-consistent OpenFGA `check`. The list
    // endpoint uses `listObjects`, which is eventually consistent and can lag a
    // just-written tuple — so a "ward now appears in the list" assertion would be
    // flaky here. The 403 → 200 single-read flip already proves the grant took
    // effect under real enforcement.
  });

  it('refuses AdmitPatient until the caller may view the ward and consultant it names', async () => {
    const scalar = (sql: string) => psqlScalar([BASE], sql);
    const wardId = scalar(
      `SELECT _id FROM public.ward WHERE _tenant_id = 'default' AND _id <> '${seededWardId}' LIMIT 1`,
    );
    const consultantId = scalar(
      "SELECT _id FROM public.consultant WHERE _tenant_id = 'default' LIMIT 1",
    );
    expect(wardId).toBeTruthy();
    expect(consultantId).toBeTruthy();

    const asAdmin = async (url: string, body: Record<string, unknown>) => {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...auth(adminToken) },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
    };
    const grant = (relation: string, objectType: string, objectId: string) =>
      asAdmin(RELATIONSHIPS_URL, { user: drSub, relation, objectType, objectId });
    const admit = async () => {
      const res = await fetch(`${CONFIG.restBaseUrl}/actions/AdmitPatient`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...auth(drToken) },
        body: JSON.stringify({ patient: createdPatientId, ward: wardId, consultant: consultantId }),
      });
      const { data } = (await res.json()) as {
        data: { success: boolean; errors: { code: string; message: string }[] | null };
      };
      expect(res.status).toBe(data.success ? 200 : 403);
      return data;
    };

    // The clinician may admit this patient, who consents: only the other
    // objects can be the reason for a refusal.
    await grant('clinician', 'patient', createdPatientId);
    await asAdmin(`${CONFIG.restBaseUrl}/consent`, { subject: createdPatientId, decision: 'GRANT' });

    const noWard = await admit();
    expect(noWard.success).toBe(false);
    expect(noWard.errors![0]).toMatchObject({ code: 'AUTHORIZATION_DENIED' });
    expect(noWard.errors![0]!.message).toContain('"ward"');

    await grant('assigned', 'ward', wardId);
    const noConsultant = await admit();
    expect(noConsultant.success).toBe(false);
    expect(noConsultant.errors![0]!.message).toContain('"consultant"');

    await grant('viewer', 'consultant', consultantId);
    expect(await admit()).toMatchObject({ success: true, errors: null });
  });
});
