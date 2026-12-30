/**
 * Production configuration helpers.
 *
 * Parses environment variables and instantiates real service clients
 * for production deployment. Dev mode uses in-memory stubs instead.
 */

import type { PostgresStorageConfig } from '@openfoundry/storage-postgres';
import type { OpenFgaClientInterface, OidcAuthenticator } from '@openfoundry/security';
import { AuthenticationError, AuthorizationService } from '@openfoundry/security';
import type { SecurityLayer } from '@openfoundry/actions';
import type { CompiledPacks } from '@openfoundry/packs';
import type { Request } from 'express';
import type { AuthenticatedUserInfo } from './graphql/types.js';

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

export async function createFgaClient(apiUrl: string, storeId: string): Promise<OpenFgaClientInterface> {
  // Dynamic import to avoid pulling @openfga/sdk in dev mode
  const { OpenFgaClient } = await import('@openfga/sdk');
  const client = new OpenFgaClient({ apiUrl, storeId });
  return {
    check: (body) => client.check(body),
    listObjects: (body) => client.listObjects(body),
    writeTuples: (tuples) => client.writeTuples(tuples),
    deleteTuples: (tuples) => client.deleteTuples(tuples),
  };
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

export const REQUIRED_PROD_VARS = [
  'OIDC_ISSUER',
  'OIDC_CLIENT_ID',
  'OPENFGA_URL',
  'OPENFGA_STORE_ID',
  'POSTGRES_URL',
] as const;
