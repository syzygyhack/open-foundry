/**
 * Production configuration helpers.
 *
 * Reads the environment variables, and sets up what the gateway needs from them.
 */

import type { Caller, PostgresStorageConfig, RelationTuple } from '@openfoundry/storage-postgres';
import type { OidcAuthenticator } from '@openfoundry/security';
import { AuthenticationError } from '@openfoundry/security';
import type { SecurityLayer } from '@openfoundry/actions';
import type { CompiledPacks } from '@openfoundry/packs';
import type { Request } from 'express';
import type { Access } from './access.js';
import type { AuthenticatedUserInfo } from './graphql/types.js';
import { packNames } from './packs.js';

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

/** All that an OpenFGA of v0.4 holds, page by page, whatever rules it was written under. */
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
 * The types of people for whom the packs name an exemption from recorded consent. One setting turns it on, so
 * for now only one type can have it: otherwise a pack that is added later could bring
 * another into force without anybody having decided that.
 */
export function exemptedTypes(subjects: CompiledPacks['dataSubjects']): string[] {
  const types = [...subjects].flatMap(([type, { exemption }]) => (exemption === undefined ? [] : [type]));
  if (types.length > 1) {
    throw new Error(`CONSENT_DIRECT_CARE_EXEMPTION=true can turn on the exemption of one type only, and the packs name one for ${types.join(', ')}. Turn it off, or load fewer packs.`);
  }
  return types;
}

// ---------------------------------------------------------------------------
// SecurityLayer bridge (authz -> action pipeline)
// ---------------------------------------------------------------------------

/**
 * Checks who may run an action: the roles that it names, then the permission that it
 * states on every object that is given. Both are settled before anything is read, so a
 * refusal says nothing about whether an object exists.
 */
export function createSecurityLayer(access: Access, needs: CompiledPacks['access']): SecurityLayer {
  const mayAll = async (caller: Caller, permission: string, type: string, ids: readonly string[]): Promise<boolean> => {
    // In development, where an object that is not there is then said to be missing.
    if (access.everyoneMay) return true;
    const standing = await access.standing(caller, permission, type, ids);
    // One that is withheld is there, and consent is asked for all that the action reaches.
    return ids.every((id) => standing.has(id));
  };
  return {
    async checkPermission(actor, actionType, params, { tenantId }) {
      const need = needs.get(actionType);
      if (!need) return { allowed: false };
      const { roles, objects } = need;
      if (roles && !roles.some((role) => actor.roles.includes(role))) {
        return { allowed: false, reason: `Actor ${actor.id} needs one of these roles: ${roles.join(', ')}` };
      }
      for (const { param, type, permission, required } of objects) {
        const ids = [params[param] ?? []].flat();
        const isId = (id: unknown): id is string => typeof id === 'string' && id !== '';
        if ((required && ids.length === 0) || !ids.every(isId) || !(await mayAll({ tenantId, userId: actor.id }, permission, type, ids))) {
          return { allowed: false, reason: `Actor ${actor.id} is not authorized to use the ${type} given as "${param}"` };
        }
      }
      return { allowed: true };
    },
    subjects: (actor, type, ids, { tenantId }) => access.subjects({ tenantId, userId: actor.id }, type, ids),
    allowing: (actor, type, ids, { tenantId }) => access.allowing({ tenantId, userId: actor.id }, type, ids),
    consentingByLink: (actor, type, ids, { tenantId }) => access.consenting({ tenantId, userId: actor.id }, type, ids, 'links'),
    // `none` and what is missing never get here as a permission: the executor sees to both.
    async checkObject(actor, permission, type, id, { tenantId }) {
      return { allowed: await mayAll({ tenantId, userId: actor.id }, permission, type, [id]) };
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
