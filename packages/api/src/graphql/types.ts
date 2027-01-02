import type { Cursors } from './cursors.js';
import type { ObjectManager, LinkManager, ObjectSetManager } from '@openfoundry/engine';
import type { ActionExecutor, ActionManifest } from '@openfoundry/actions';
import type {
  AuditWriter,
  FieldPermissions,
  OidcAuthenticator,
} from '@openfoundry/security';
import type { ParsedSchema } from '@openfoundry/odl';
import type { ConsentManager, RequestContext, StorageProvider } from '@openfoundry/spi';
import type { CompiledPacks } from '@openfoundry/packs';
import type { PostgresEmergencyStore, PostgresGrantStore } from '@openfoundry/storage-postgres';
import type { Access } from '../access.js';

/**
 * Registry that resolves action names to parsed YAML manifests.
 * Loaded at startup from domain-pack action files.
 */
export interface ManifestRegistry {
  get(actionName: string): ActionManifest | undefined;
}

/**
 * Dependencies injected into the GraphQL API layer.
 */
export interface ApiDependencies {
  schema: ParsedSchema;
  objectManager: ObjectManager;
  linkManager: LinkManager;
  actionExecutor: ActionExecutor;
  /** Who may see and do what. Reads ask it through `reads/`. */
  access: Access;
  /** Which fields of an object somebody sees. */
  fields: FieldPermissions;
  authenticator: OidcAuthenticator;
  /** Where decisions about consent are recorded. */
  consentService: ConsentManager;
  auditWriter: AuditWriter;
  storage: StorageProvider;
  /** Where grants are kept. */
  grants: PostgresGrantStore;
  /** Makes and reads the cursors of lists. */
  cursors: Cursors;
  /** Where emergency access to somebody who refused is kept. */
  emergencies: PostgresEmergencyStore;
  manifestRegistry?: ManifestRegistry;
  objectSetManager?: ObjectSetManager;
  /**
   * Allowlist of directly-grantable `[user]` relations per object type (snake),
   * as the permission rules define them. Powers the relationship grant/revoke
   * API (REST + GraphQL). Absent → the grant surface rejects everything.
   */
  grantAllowlist?: Map<string, Set<string>>;
  /**
   * Platform roles permitted to grant/revoke relationships. Deployment policy
   * (env RELATIONSHIP_GRANTER_ROLES). Absent → generic default (`admin`). NHS
   * deployments add clinical roles (e.g. nurse_in_charge) via config.
   */
  granterRoles?: readonly string[];
  /**
   * Platform roles permitted to record consent decisions. Deployment policy
   * (env CONSENT_RECORDER_ROLES). Absent → generic default (`admin`).
   */
  consentRecorderRoles?: readonly string[];
  /** The types of people whose consent counts, as the packs say, and what reads of them and actions on them are for. */
  dataSubjects: CompiledPacks['dataSubjects'];
  /** What consent can be recorded for, as the packs say. */
  consentPurposes: readonly string[];
  /**
   * Whether the FDP/CDM projection surface (REST `/api/v1/cdm/*` + the GraphQL
   * cdm* queries) is enabled — true only when a loaded pack declares the `cdm`
   * capability. `false` omits the CDM resolvers (and the server omits the SDL
   * fields + REST mount), so non-NHS deployments expose no CDM surface.
   * Absent/undefined is treated as enabled (back-compat for tests/spec dumps).
   */
  cdmEnabled?: boolean;
}

/**
 * Resolved context available in every GraphQL resolver.
 */
export interface ResolverContext {
  requestContext: RequestContext;
  user: AuthenticatedUserInfo;
  deps: ApiDependencies;
}

/**
 * Minimal authenticated user info passed through context.
 */
export interface AuthenticatedUserInfo {
  id: string;
  name: string;
  email: string;
  roles: string[];
  groups: string[];
  tenantId: string;
}

/**
 * Relay-style pagination arguments.
 */
export interface PaginationArgs {
  first?: number;
  after?: string;
  last?: number;
  before?: string;
}

/**
 * Relay-style connection result.
 */
export interface Connection<T> {
  edges: Edge<T>[];
  pageInfo: PageInfo;
  /** Null above 10,000. */
  totalCount: number | null;
}

export interface Edge<T> {
  node: T;
  cursor: string;
}

export interface PageInfo {
  hasNextPage: boolean;
  hasPreviousPage: boolean;
  startCursor: string | null;
  endCursor: string | null;
}

/**
 * Default page size when first/last not specified.
 */
export const DEFAULT_PAGE_SIZE = 20;

/**
 * Maximum page size.
 */
export const MAX_PAGE_SIZE = 100;
