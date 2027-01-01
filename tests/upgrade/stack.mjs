/**
 * Runs the stack in compose.yaml, signs tokens for it, and records what each
 * user can see. Shared by capture.mjs and check.mjs. Node only, no packages.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const HERE = dirname(fileURLToPath(import.meta.url));
const GATEWAY = 'http://127.0.0.1:4482';
export const OPENFGA = 'http://127.0.0.1:8482';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const JWKS = JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k', alg: 'RS256', use: 'sig' }] });

/** Every user the fixture knows. Two tenants share the user ID `shared`. */
export const USERS = {
  adminA: { sub: 'admin-a', tenant: 'trust-a', roles: ['admin'] },
  clinicianA: { sub: 'clin-a', tenant: 'trust-a', roles: ['clinician'] },
  nurseB: { sub: 'nurse-b', tenant: 'trust-a', roles: ['nurse_in_charge'] },
  strangerA: { sub: 'stranger-a', tenant: 'trust-a', roles: ['clinician'] },
  officerA: { sub: 'officer-a', tenant: 'trust-a', roles: ['compliance_officer', 'bsa_officer', 'compliance_analyst'] },
  buyerA: { sub: 'buyer-a', tenant: 'trust-a', roles: ['supply_chain_admin'] },
  sharedA: { sub: 'shared', tenant: 'trust-a', roles: ['clinician'] },
  sharedB: { sub: 'shared', tenant: 'trust-b', roles: ['clinician'] },
  adminB: { sub: 'admin-b', tenant: 'trust-b', roles: ['admin'] },
};

const TYPES = {
  wards: 'Ward', beds: 'Bed', patients: 'Patient', consultants: 'Consultant', dischargeRecords: 'DischargeRecord',
  customers: 'Customer', accounts: 'Account', transactions: 'Transaction', alerts: 'Alert', cases: 'Case',
  suspiciousActivityReports: 'SuspiciousActivityReport', suppliers: 'Supplier', products: 'Product',
  facilitys: 'Facility', purchaseOrders: 'PurchaseOrder', shipments: 'Shipment',
};

// Set here because the caller's own COMPOSE_PROJECT_NAME would win over the name in
// compose.yaml, and `down` would then remove that project. Run one check at a time.
const PROJECT = { COMPOSE_PROJECT_NAME: 'of-upgrade' };

export function compose(args, env = {}, options = {}) {
  return execFileSync('docker', ['compose', '-f', `${HERE}/compose.yaml`, ...args], {
    env: { ...process.env, ...PROJECT, JWKS, ...env }, stdio: ['pipe', 'pipe', 'inherit'], maxBuffer: 1 << 28, ...options,
  });
}

export function sql(statement) {
  return compose(['exec', '-T', 'postgresql', 'psql', '-U', 'openfoundry', '-d', 'openfoundry', '-v', 'ON_ERROR_STOP=1', '-tAq'],
    IMAGES, { input: statement }).toString().trim();
}

let IMAGES = {};
export const useImages = (gateway, cel) => { IMAGES = { GATEWAY_IMAGE: gateway, ...(cel ? { CEL_IMAGE: cel } : {}) }; };
export const up = (services, env = {}) => compose(['up', '-d', '--quiet-pull', '--no-build', ...services], { ...IMAGES, ...env });
export const down = () => compose(['down', '-v', '--remove-orphans', '--timeout', '3'], IMAGES);
export const logs = (service) => compose(['logs', '--no-color', service], IMAGES).toString();

export async function until(what, check, seconds = 90) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end;) {
    if (await check().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** Start (or restart) the gateway and wait until it answers. */
export async function startGateway(env) {
  up(['--force-recreate', '--no-deps', 'api-gateway'], env);
  await gatewayReady();
}

/** Wait until a signed-in request is answered: that needs the token issuer too. */
export async function gatewayReady() {
  await until('the gateway', async () => (await call(USERS.adminA, 'GET', '/wards')).status === 200)
    .catch((err) => { console.error(logs('api-gateway').split('\n').slice(-25).join('\n')); throw err; });
}

function token({ sub, tenant, roles }) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const body = `${part({ alg: 'RS256', kid: 'k' })}.${part({
    iss: 'http://issuer.test', aud: 'openfoundry', sub, tenant_id: tenant, roles, iat: now, exp: now + 3600,
  })}`;
  return `${body}.${createSign('RSA-SHA256').update(body).sign(privateKey, 'base64url')}`;
}

export async function call(user, method, path, body) {
  const response = await fetch(`${GATEWAY}/api/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token(user)}`,
      // One address each: the gateway also limits requests per address.
      'x-forwarded-for': `10.0.0.${Object.values(USERS).indexOf(user) + 1}`,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

/** Run deploy/backup.sh or deploy/restore.sh against this stack. */
export function deployScript(name, file) {
  execFileSync(`${HERE}/../../deploy/${name}`, [file], {
    env: { ...process.env, ...PROJECT, JWKS, ...IMAGES, COMPOSE_FILE: `${HERE}/compose.yaml` }, stdio: ['ignore', 'ignore', 'inherit'],
  });
}

const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Lists that v0.4 named by adding an "s". What was seen is saved under the old name. */
const RENAMED = { facilitys: 'facilities' };

/** What every user gets from every list, every single read, and links. */
export async function observe() {
  const seen = {};
  for (const [name, user] of Object.entries(USERS)) {
    const mine = seen[name] = {};
    for (const [plural, type] of Object.entries(TYPES)) {
      const path = (!IMAGES.CEL_IMAGE && RENAMED[plural]) || plural; // only v0.4 has that image
      const list = await call(user, 'GET', `/${path}?limit=100`);
      mine[plural] = { status: list.status, total: list.body?.pagination?.totalCount, items: [...(list.body?.data ?? [])].sort(byId) };
      if (type === 'Patient' || type === 'Ward') {
        mine[plural].reads = {};
        const ids = sql(`SELECT DISTINCT _id FROM public."${type.toLowerCase()}" ORDER BY 1`).split('\n');
        for (const id of ids) {
          const read = await call(user, 'GET', `/${plural}/${id}`);
          const links = await call(user, 'GET', `/${plural}/${id}/links/AdmittedTo${type === 'Ward' ? '?direction=inbound' : ''}`);
          mine[plural].reads[id] = { status: read.status, data: read.body?.data, links: links.status === 200 ? links.body.data.map((l) => l._id ?? l.id).sort() : links.status };
        }
      }
    }
  }
  assert.ok(!JSON.stringify(seen).includes('"status":429'), 'a rate limit cut the observation short');
  return JSON.parse(JSON.stringify(seen)); // as it is saved: without undefined values
}

const eachTable = (columns) => {
  const tables = sql(`SELECT quote_ident(schemaname) || '.' || quote_ident(tablename) FROM pg_tables
    WHERE schemaname IN ('public', 'openfoundry', 'consent', 'audit', 'lineage', 'access') ORDER BY 1`).split('\n');
  return Object.fromEntries(sql(tables.map((t) => `SELECT '${t}', ${columns} FROM ${t} t`).join(' UNION ALL ') + ' ORDER BY 1')
    .split('\n').map((line) => line.split('|')));
};
/** The number of rows in every table. */
export const rowCounts = () => Object.fromEntries(Object.entries(eachTable('count(*)')).map(([t, n]) => [t, Number(n)]));
/** A digest of everything in every table. Zeros at the end of a number do not count: 1.50 is 1.5. */
const digest = (row) => {
  const text = String.raw`regexp_replace(regexp_replace((${row})::text, '(\.\d*[1-9])0+(?=[,}])', '\1', 'g'), '\.0+(?=[,}])', '', 'g')`;
  return eachTable(`md5(coalesce(string_agg(${text}, E'\\n' ORDER BY ${text}), ''))`);
};
export const contents = () => digest('to_jsonb(t)');
/** Without the columns that v0.4 does not have. */
export const contentsOfV04 = () => digest(`to_jsonb(t) - CASE WHEN t.tableoid = 'audit.audit_records'::regclass
  THEN ARRAY['tenant_id', 'pack', 'pack_version', 'changes', 'code', 'objects'] ELSE ARRAY['_written_by', 'subject_type', 'recorded_by'] END`);
/** Whom each table names as the writer of what it holds. */
export const writers = () => eachTable(`coalesce(string_agg(DISTINCT to_jsonb(t) ->> '_written_by', ','), '')`);

/** The permissions OpenFGA holds, and the model it checks them with. */
export async function permissions(store) {
  const get = async (path, body) => (await fetch(`${OPENFGA}/stores/${store}${path}`, body && {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })).json();
  const tuples = [];
  for (let token = ''; ;) {
    const page = await get('/read', { page_size: 100, continuation_token: token });
    tuples.push(...page.tuples.map(({ key, timestamp }) => ({ user: key.user, relation: key.relation, object: key.object, timestamp })));
    if (!(token = page.continuation_token)) break;
  }
  const [model] = (await get('/authorization-models?page_size=1')).authorization_models;
  return { model, tuples };
}
