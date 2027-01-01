/**
 * Production configuration helpers.
 *
 * Parses environment variables and instantiates real service clients
 * for production deployment. Dev mode uses in-memory stubs instead.
 */

import type { PostgresStorageConfig, RelationTuple } from '@openfoundry/storage-postgres';
import type { ConsentExemption, OpenFgaClientInterface, OidcAuthenticator } from '@openfoundry/security';
import { AuthenticationError, AuthorizationService } from '@openfoundry/security';
import type { LinkTupleMap, SecurityLayer } from '@openfoundry/actions';
import type { ParsedSchema } from '@openfoundry/odl';
import type { CompiledPacks } from '@openfoundry/packs';
import type { Request } from 'express';
import type { AuthenticatedUserInfo } from './graphql/types.js';
import { packNames } from './packs.js';
import { toSnakeCase } from './utils.js';

// ---------------------------------------------------------------------------
// Postgres URL parsing
// ---------------------------------------------------------------------------

export function parsePostgresUrl(url: string): PostgresStorageConfig {
  const u = new URL(url);
  const sslmode = u.searchParams.get('sslmode') ?? u.searchParams.get('ssl');
  let ssl: PostgresStorageConfig['ssl'];
  if (sslmode && sslmode !== 'disable') {
    ssl = (sslmode === 'verify-full' || sslmode === 'verify-ca')
      ? { rejectUnauthorized: true }
      : { rejectUnauthorized: false };
  }
  return {
    host: u.hostname,
    port: parseInt(u.port || '5432', 10),
    database: u.pathname.replace(/^\//, ''),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    ssl,
  };
}

// ---------------------------------------------------------------------------
// OpenFGA client adapter
// ---------------------------------------------------------------------------

/** A client that asks by one set of rules: without its ID, OpenFGA takes the latest that anybody wrote. */
export async function createFgaClient(apiUrl: string, storeId: string, authorizationModelId: string): Promise<OpenFgaClientInterface> {
  // Dynamic import to avoid pulling @openfga/sdk in dev mode
  const { OpenFgaClient } = await import('@openfga/sdk');
  const client = new OpenFgaClient({ apiUrl, storeId, authorizationModelId });
  return {
    check: (body) => client.check(body),
    listObjects: (body) => client.listObjects(body),
    writeTuples: (tuples) => client.writeTuples(tuples),
    deleteTuples: (tuples) => client.deleteTuples(tuples),
  };
}

function modelIdIn(text: string): string | undefined {
  try {
    const id = (JSON.parse(text) as { authorization_model_id?: unknown } | null)?.authorization_model_id;
    return typeof id === 'string' ? id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Writes the permission rules to the store and gives their ID. Without that the gateway must
 * not start: OpenFGA would answer by the rules of another version. One that is still
 * starting is waited for.
 */
export async function writeAccessModel(
  apiUrl: string, storeId: string, model: object, { attempts = 15, waitMs = 2000 }: { attempts?: number; waitMs?: number } = {},
): Promise<string> {
  for (let attempt = 1; ; attempt += 1) {
    let reason: string;
    let final = false;
    try {
      const response = await fetch(`${apiUrl}/stores/${storeId}/authorization-models`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(model), signal: AbortSignal.timeout(10_000),
      });
      const text = await response.text();
      const id = response.ok ? modelIdIn(text) : undefined;
      if (id) return id;
      final = response.status >= 400 && response.status < 500 && response.status !== 429;
      reason = `${response.status} ${text}`;
    } catch (err) {
      reason = err instanceof Error ? err.message : 'unknown';
    }
    if (final || attempt >= attempts) throw new Error(`The permission rules could not be written to OpenFGA: ${reason}`);
    await new Promise((resolve) => { setTimeout(resolve, waitMs); });
  }
}

/** All that the store holds, page by page, whatever rules it was written under. */
export async function* readTuples(apiUrl: string, storeId: string): AsyncGenerator<RelationTuple[], void, undefined> {
  let token = '';
  do {
    const response = await fetch(`${apiUrl}/stores/${storeId}/read`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ page_size: 100, ...(token && { continuation_token: token }) }), signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`The permissions could not be read from OpenFGA: ${response.status} ${await response.text()}`);
    const page = (await response.json()) as { tuples: { key: { user: string; relation: string; object: string; condition?: unknown }; timestamp: string }[]; continuation_token: string };
    yield page.tuples.map(({ key, timestamp }) => ({ user: key.user, relation: key.relation, object: key.object, at: timestamp, conditional: Boolean(key.condition) }));
    token = page.continuation_token;
  } while (token);
}

/**
 * The exemption from recorded consent that the packs name. One setting turns it on, so
 * for now only one type can have it: otherwise a pack that is added later could bring
 * another into force without anybody having decided that.
 */
export function consentExemptionsOf(subjects: CompiledPacks['dataSubjects']): Map<string, ConsentExemption> {
  const exemptions = new Map([...subjects].flatMap(([type, { purpose, exemption }]) => (
    exemption === undefined ? [] : [[type, { purpose, permission: exemption, resource: toSnakeCase(type) }] as const]
  )));
  if (exemptions.size > 1) {
    throw new Error(`CONSENT_DIRECT_CARE_EXEMPTION=true can turn on the exemption of one type only, and the packs name one for ${[...exemptions.keys()].join(', ')}. Turn it off, or load fewer packs.`);
  }
  return exemptions;
}

/**
 * What OpenFGA has to be told of each link: the relations whose field follows links of
 * that type. Those of a field that holds an ID give no access until the gateway
 * answers from the database.
 */
export function linkTupleMapOf(schema: ParsedSchema, relations: CompiledPacks['relations']): LinkTupleMap {
  const map = new Map<string, { relation: string; objectIs: 'from' | 'to'; fromType: string; toType: string }[]>();
  for (const [key, source] of Object.entries(relations)) {
    if (source.kind !== 'link') continue;
    const { from, to } = schema.linkTypes.find((t) => t.name === source.link)!;
    const tuple = { relation: key.split('.')[1]!, objectIs: source.objectIs, fromType: toSnakeCase(from), toType: toSnakeCase(to) };
    map.set(source.link, [...map.get(source.link) ?? [], tuple]);
  }
  return map;
}

// ---------------------------------------------------------------------------
// SecurityLayer bridge (authz -> action pipeline)
// ---------------------------------------------------------------------------

/**
 * Checks who may run an action: the roles that it names, then the permission that it
 * states on every object that is given. Both are settled before anything is read, so a
 * refusal says nothing about whether an object exists.
 */
export function createSecurityLayer(authz: AuthorizationService, access: CompiledPacks['access']): SecurityLayer {
  return {
    async checkPermission(actor, actionType, params) {
      const needs = access.get(actionType);
      if (!needs) return { allowed: false };
      const { roles, objects } = needs;
      if (roles && !roles.some((role) => actor.roles.includes(role))) {
        return { allowed: false, reason: `Actor ${actor.id} needs one of these roles: ${roles.join(', ')}` };
      }
      for (const { param, type, permission, required } of objects) {
        const ids = new Set([params[param] ?? []].flat());
        const refusal = { allowed: false, reason: `Actor ${actor.id} is not authorized to use the ${type} given as "${param}"` };
        if (required && ids.size === 0) return refusal;
        for (const id of ids) {
          if (typeof id !== 'string' || id === '' || !(await authz.check(`user:${actor.id}`, permission, `${type}:${id}`))) return refusal;
        }
      }
      return { allowed: true };
    },
    // `none` and what is missing never get here as a permission: the executor sees to both.
    async checkObject(actor, permission, type, id) {
      return { allowed: await authz.check(`user:${actor.id}`, permission, `${toSnakeCase(type)}:${id}`) };
    },
  };
}

// ---------------------------------------------------------------------------
// Request authentication
// ---------------------------------------------------------------------------

export async function extractUser(
  req: Request,
  authenticator: OidcAuthenticator,
  isDev: boolean,
): Promise<AuthenticatedUserInfo> {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    if (isDev) {
      return {
        id: 'dev-user',
        name: 'Development User',
        email: 'dev@openfoundry.local',
        roles: ['admin', 'clinician', 'nurse_in_charge', 'compliance_analyst', 'compliance_officer', 'bsa_officer', 'supply_chain_admin', 'operator', 'governor', 'auditor'],
        groups: [],
        tenantId: 'default',
      };
    }
    throw Object.assign(new Error('Authorization header required'), { status: 401 });
  }
  const token = authHeader.slice(7);
  try {
    return await authenticator.authenticate(token);
  } catch (err) {
    // AuthenticationError (invalid/expired token) should map to 401, not 500
    if (err instanceof AuthenticationError) {
      throw Object.assign(err, { status: 401 });
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Required env vars for production
// ---------------------------------------------------------------------------

const REQUIRED_IN_PRODUCTION = [
  'OIDC_ISSUER',
  'OIDC_CLIENT_ID',
  'OPENFGA_URL',
  'OPENFGA_STORE_ID',
  'POSTGRES_URL',
  'DOMAIN_PACKS',
] as const;

/** A setting that is a whole number above 0. Nothing if it is left out, or empty as Compose passes it. */
export function wholeNumber(name: string, text: string | undefined): number | undefined {
  const digits = text?.trim();
  if (!digits) return undefined;
  const number = /^\d+$/.test(digits) ? Number(digits) : NaN;
  if (!Number.isSafeInteger(number) || number === 0) throw new Error(`${name} must be a whole number above 0, not "${digits}".`);
  return number;
}

/** What production needs and does not have. A list of packs that names none counts as missing. */
export function missingSettings(env: Readonly<Record<string, string | undefined>>): string[] {
  return REQUIRED_IN_PRODUCTION.filter((name) => (name === 'DOMAIN_PACKS' ? packNames(env[name]).length === 0 : !env[name]));
}
