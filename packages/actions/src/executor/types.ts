/**
 * Action executor types (Section 5.3 & 5.4).
 *
 * Defines the interfaces for the action execution pipeline including
 * security, consent, CEL evaluation, audit, and result types.
 */

import type { SideEffect } from '../manifest.js';
import type { AuditRecord, ErrorCategory, StorageProvider, RequestContext } from '@openfoundry/spi';

// ---------------------------------------------------------------------------
// Actor identity
// ---------------------------------------------------------------------------

/** The actor executing an action. Passed through the pipeline for authz/audit. */
export interface ActionActor {
  id: string;
  type: 'user' | 'system' | 'connector';
  roles: string[];
  ip?: string;
}

// ---------------------------------------------------------------------------
// Execution context
// ---------------------------------------------------------------------------

/** Context for a single action execution. */
export interface ActionContext {
  /** SPI request context (tenant, traceId). */
  requestContext: RequestContext;
}

// ---------------------------------------------------------------------------
// Security layer (injected dependency)
// ---------------------------------------------------------------------------

/**
 * Checks whether an actor has permission to execute an action.
 * Maps to spec Section 5.3 "Authorise" step.
 */
export interface SecurityLayer {
  checkPermission(
    actor: ActionActor,
    actionType: string,
    params: Record<string, unknown>,
    ctx: RequestContext,
  ): Promise<PermissionResult>;

  /**
   * Whether the actor has a permission on an object that an action changes without having
   * been given it: at the end of a path, or of a link that it deletes. Without this
   * method, an action for which a manifest names such a permission is refused.
   */
  checkObject?(
    actor: ActionActor,
    permission: string,
    /** The object type, as the schema names it. */
    type: string,
    id: string,
    ctx: RequestContext,
  ): Promise<PermissionResult>;
}

export interface PermissionResult {
  allowed: boolean;
  reason?: string;
}

// ---------------------------------------------------------------------------
// Side-effect handler (injected dependency)
// ---------------------------------------------------------------------------

/** Executes side effects (webhooks, events) after effects commit. */
export interface SideEffectHandler {
  /** The values in `config` are worked out. Nothing else of the action is passed on. */
  execute(
    name: string,
    type: SideEffect['type'],
    config: Record<string, unknown>,
    about: SideEffectSubject,
  ): Promise<SideEffectResult>;
}

/** The action that a side effect belongs to, and the object that it is about. */
export interface SideEffectSubject {
  action: string;
  object: { type: string; id: string };
}

export interface SideEffectResult {
  success: boolean;
  error?: string;
}

// ---------------------------------------------------------------------------
// Audit writer (injected dependency)
// ---------------------------------------------------------------------------

/** Writes audit records for completed actions. */
export interface AuditWriter {
  write(record: AuditRecord & { tenantId: string }): Promise<void>;
}

// ---------------------------------------------------------------------------
// Event publisher (injected dependency)
// ---------------------------------------------------------------------------

/** Publishes CloudEvents for affected objects/links after action completion. */
export interface ActionEventPublisher {
  publishObjectChange(
    changeType: 'created' | 'updated' | 'deleted',
    objectType: string,
    objectId: string,
    before: Record<string, unknown> | undefined,
    after: Record<string, unknown> | undefined,
    cause: { actionType: string; actionId: string; actor: string },
    ctx: RequestContext,
  ): Promise<void>;

  publishLinkChange(
    changeType: 'created' | 'deleted',
    linkType: string,
    linkId: string,
    fromId: string,
    toId: string,
    cause: { actionType: string; actionId: string; actor: string },
    ctx: RequestContext,
  ): Promise<void>;
}

// ---------------------------------------------------------------------------
// Action result (Section 5.4)
// ---------------------------------------------------------------------------

export interface ActionResult {
  success: boolean;
  actionId: string;
  errors: ActionError[];
  /** Why it failed, from which REST takes the status. Not there if it succeeded. */
  failure?: ErrorCategory;
  affectedObjects: AffectedObject[];
  /** Non-blocking warnings (e.g. dry-run partial validation). */
  warnings?: string[];
}

export interface ActionError {
  code: string;
  message: string;
  /** Dot-path to relevant field, if applicable. */
  path?: string;
}

export type ChangeType = 'created' | 'updated' | 'deleted';

export interface AffectedObject {
  type: string;
  id: string;
  changeType: ChangeType;
}

// ---------------------------------------------------------------------------
// Executor configuration
// ---------------------------------------------------------------------------

/**
 * Writes/deletes OpenFGA relationship tuples. Structurally matches
 * `AuthorizationService` (`writeRelationship`/`deleteRelationship`), so the
 * service instance can be injected directly. Tuple shape: (user, relation,
 * resource) — e.g. `("ward:W", "admitted_to", "patient:P")`.
 */
export interface RelationshipWriter {
  writeRelationship(user: string, relation: string, resource: string): Promise<void>;
  deleteRelationship(user: string, relation: string, resource: string): Promise<void>;
}

/**
 * What each link type says to OpenFGA: the relations that packs put on its fields. A
 * link type that is not here says nothing.
 */
export type LinkTupleMap = ReadonlyMap<string, readonly {
  relation: string;
  /** The end at which the object with the relation is. */
  objectIs: 'from' | 'to';
  /** The types at both ends, as the permission rules name them. */
  fromType: string;
  toType: string;
}[]>;

/** The relationships that a link stands for, as `writeRelationship` takes them: user, relation, resource. */
export function linkTuples(map: LinkTupleMap | undefined, link: { type: string; fromId: string; toId: string }): [string, string, string][] {
  return (map?.get(link.type) ?? []).map(({ relation, objectIs, fromType, toType }) => {
    const [from, to] = [`${fromType}:${link.fromId}`, `${toType}:${link.toId}`];
    return objectIs === 'from' ? [to, relation, from] : [from, relation, to];
  });
}

/** Dependencies injected into the ActionExecutor. */
export interface ActionExecutorConfig {
  storage: StorageProvider;
  security: SecurityLayer;
  /** Holds the rules that `packRules` gives for the schema and the manifests. */
  rules: import('@openfoundry/engine').Rules;
  consentManager?: import('@openfoundry/spi').ConsentManager;
  /** Whose consent counts, by the name of their type, and what an action on them is for. Required with a `consentManager`. */
  dataSubjects?: ReadonlyMap<string, { readonly purpose: string }>;
  sideEffectHandler?: SideEffectHandler;
  auditWriter?: AuditWriter;
  eventPublisher?: ActionEventPublisher;
  /** Optional ReBAC tuple writer — mints graph-derived tuples from link effects. */
  relationshipWriter?: RelationshipWriter;
  /** Which link types to sync to ReBAC tuples (and how). */
  linkTupleMap?: LinkTupleMap;
}
