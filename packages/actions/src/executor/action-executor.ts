/**
 * Action execution pipeline (Section 5.3).
 *
 * Pipeline order:
 *   Validate -> Authorise -> Consent -> Preconditions -> Execute -> Side-effects -> Audit -> Emit
 *
 * Effects execute in manifest order within a single SPI transaction.
 * CEL expressions are evaluated against a context captured before the first
 * effect. Created objects are injected back into this context so subsequent
 * effects can reference them (e.g. createObject → createLink).
 * Every effect is validated against the schema before it is written (types,
 * required fields, enums, @constraint, @immutable, @unique).
 * If any effect fails, the transaction is rolled back.
 *
 * While the transaction is open, everything is read and written through it,
 * never through the storage provider: that would take a second connection from
 * the pool, and enough actions at once would then each hold one connection
 * while waiting for another.
 */

import type {
  OntologyObject,
  OntologyLink,
  StorageProvider,
  Transaction,
  RequestContext,
  DateTime,
  DataPurpose,
} from '@openfoundry/spi';
import { isPlatformError, OpenFoundryError } from '@openfoundry/spi';
import type { ParsedSchema, ActionType, FieldDefinition } from '@openfoundry/odl';
import { createLogger } from '@openfoundry/observability';
import { validateLinkProperties, validateObjectProperties, validateParameterValues } from '@openfoundry/engine';
import type { ValidationFailure } from '@openfoundry/engine';
import type {
  ActionManifest,
  ActionEffect,
  UpdateObjectEffect,
  CreateLinkEffect,
  DeleteLinkEffect,
  CreateObjectEffect,
  RecordConsentEffect,
} from '../parser/types.js';
import type {
  ActionActor,
  ActionContext,
  ActionResult,
  ActionError,
  AffectedObject,
  ActionExecutorConfig,
} from './types.js';

/** Exported for tests. */
export const logger: ReturnType<typeof createLogger> = createLogger('action-executor');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let _actionCounter = 0;

function generateActionId(): string {
  return `act_${Date.now().toString(36)}_${(++_actionCounter).toString(36)}`;
}

/** Where an action reads objects and links: storage, or its open transaction. */
type Reader = Pick<Transaction, 'getObject' | 'getLinks'>;

/** Reads outside a transaction. */
function storageReader(storage: StorageProvider, ctx: RequestContext): Reader {
  return {
    getObject: (type, id) => storage.getObject(ctx, type, id),
    getLinks: (id, linkType, direction, options) => storage.getLinks(ctx, id, linkType, direction, options),
  };
}

/** The transaction as the storage that validation's @unique check queries. */
function uniquenessSource(txn: Transaction): Pick<StorageProvider, 'queryObjects'> {
  return { queryObjects: (_ctx, type, filter, options) => txn.queryObjects(type, filter, options) };
}

function now(): DateTime {
  return new Date().toISOString() as DateTime;
}

function failResult(actionId: string, errors: ActionError[]): ActionResult {
  return { success: false, actionId, errors, affectedObjects: [] };
}

/**
 * Every live link, read page by page with getLinks cursors (see
 * ActionExecutor.allLinks). A cursor continues after the last link read, so
 * links deleted behind it cannot move a later one past the scan, and the
 * provider decides hasNextPage in the same read as the page. At most
 * `maxPages` pages are read; more is an error rather than an endless loop, as
 * is a provider that returns a next page without a cursor or ignores `after`
 * (a page with nothing new).
 * @internal exported for tests
 */
export async function readLinkPages(
  fetch: (after: string | undefined, limit: number) => Promise<{ items: OntologyLink[]; hasNextPage: boolean; cursor?: string }>,
  what: string,
  pageSize = 1000,
  maxPages = 1000,
): Promise<OntologyLink[]> {
  const seen = new Set<string>();
  const out: OntologyLink[] = [];
  let after: string | undefined;
  for (let pageNo = 0; pageNo < maxPages; pageNo++) {
    const page = await fetch(after, pageSize);
    let fresh = 0;
    for (const link of page.items) {
      if (seen.has(link._id)) continue;
      seen.add(link._id);
      fresh++;
      if (!link._deletedAt) out.push(link);
    }
    if (!page.hasNextPage || page.items.length === 0) return out;
    if (!page.cursor || fresh === 0) {
      throw new Error(`${what} reports a next page but does not page by cursor`);
    }
    after = page.cursor;
  }
  throw new Error(`${what} did not reach its last page after ${maxPages} pages`);
}

/**
 * Add an `id` alias for `_id` on an OntologyObject so CEL expressions can
 * reference `object.id` (the ODL @primary name) as well as `object._id`.
 */
function addIdAlias(obj: OntologyObject): OntologyObject {
  if (!('id' in obj)) {
    (obj as Record<string, unknown>)['id'] = obj._id;
  }
  return obj;
}

/** System field prefixes that storage manages internally. */
const SYSTEM_FIELD_PREFIXES = new Set([
  '_id', '_tenantId', '_version', '_createdAt', '_updatedAt', '_deletedAt',
  '_type', '_fromId', '_toId', '_fromType', '_toType',
]);

/**
 * Strip system fields from an object snapshot before using it in compensation.
 * Storage providers manage these fields internally; including them in an
 * updateObject() call can cause column-mapping errors.
 */
function stripSystemFields(obj: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (!SYSTEM_FIELD_PREFIXES.has(key)) {
      result[key] = value;
    }
  }
  return result;
}

/**
 * What a client is told about an error while effects are applied: the text of a
 * platform error about the request, and nothing else. A database, network or
 * runtime error can name tables, hosts or code.
 */
function clientMessage(err: unknown): string {
  if (isPlatformError(err)) {
    if (err.category !== 'system' && err.category !== 'timeout') return err.message;
    return ACTION_FAILED;
  }
  // SQLSTATE: class 22 is a data exception, 23505 a unique violation, which two
  // actions at once can reach although each checks first.
  const code = String((err as { code?: unknown } | null)?.code ?? '');
  if (/^22[0-9A-Z]{3}$/.test(code)) return 'A value has the wrong format or is out of range';
  if (code === '23505') return 'A value that must be unique is already in use';
  return ACTION_FAILED;
}
const ACTION_FAILED = 'The action could not be applied';

/**
 * What is logged of an error. PostgreSQL and its triggers can put submitted values,
 * such as a patient's number, in the text of any error, so of those only the
 * SQLSTATE and the names are kept.
 */
function loggable(err: unknown): unknown {
  if (!(err instanceof Error)) return String(err);
  const { code, table, column, constraint } = err as { code?: unknown; table?: unknown; column?: unknown; constraint?: unknown };
  if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return { type: err.name, message: 'database error', code, table, column, constraint };
  return { type: err.name, message: err.message, stack: err.stack, code };
}

/** An effect that cannot be applied as the manifest describes it. */
const effectError = (message: string): OpenFoundryError =>
  new OpenFoundryError({ code: 'EFFECT_EXECUTION_ERROR', category: 'validation', message });

const fieldsOf = (schema: ParsedSchema, type: string): readonly FieldDefinition[] =>
  [...schema.objectTypes, ...schema.linkTypes].find((t) => t.name === type)?.fields ?? [];
/** Whether a field has a stored value of its own, so that leaving it out means null. */
const isStored = (field: FieldDefinition): boolean =>
  !field.directives.some((d) => d.kind === 'link' || d.kind === 'computed' || d.kind === 'primary');

/** An object's stored fields, without the linked objects resolved into it for rules. */
function storedFields(schema: ParsedSchema, obj: OntologyObject): Record<string, unknown> {
  const links = new Set(fieldsOf(schema, obj._type)
    .filter((f) => f.directives.some((d) => d.kind === 'link')).map((f) => f.name));
  return Object.fromEntries(Object.entries(obj).filter(([name]) => !links.has(name)));
}

/** A rule split at its string literals, which are the odd entries. */
const splitStrings = (expr: string): string[] => expr.split(/("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/);

/**
 * The first path in a rule that names a link or computed field whose value is not
 * known: a list of links, a link whose object cannot be read, or a computed field.
 * Leaving it to CEL would make `!has(x)` true. `thisType` is the type of `this`.
 */
function unknownPath(expr: string, context: Record<string, unknown>, schema: ParsedSchema, thisType?: string): string | undefined {
  const code = splitStrings(expr).filter((_, i) => i % 2 === 0).join(' ');
  for (const [path] of code.matchAll(/[a-zA-Z_]\w*(?:\s*\.\s*\w+)+/g)) {
    let current: unknown = context;
    for (const part of path.split(/\s*\.\s*/)) {
      if (typeof current !== 'object' || current === null) break;
      const obj = current as Record<string, unknown>;
      if (obj[part] === undefined && fieldsOf(schema, obj === context['this'] && thisType ? thisType : String(obj['_type'])).some((f) => (
        f.name === part && f.directives.some((d) => d.kind === 'link' || d.kind === 'computed')
      ))) return path;
      current = obj[part];
    }
  }
  return undefined;
}

/** An effect whose values the schema does not allow. */
class EffectValidationError extends Error {
  constructor(readonly target: string, readonly failures: ValidationFailure[]) {
    super(failures.map((f) => f.message).join('; '));
  }
}

// ---------------------------------------------------------------------------
// ActionExecutor
// ---------------------------------------------------------------------------

export class ActionExecutor {
  private readonly config: ActionExecutorConfig;

  constructor(config: ActionExecutorConfig) {
    this.config = config;
  }

  /**
   * Execute an action against the storage provider.
   *
   * @param manifest  - Parsed action manifest
   * @param params    - Action parameters (param name -> value or object ID)
   * @param actor     - The actor executing the action
   * @param ctx       - Execution context (tenant, consent, etc.)
   * @param schema    - Parsed ODL schema for param resolution
   */
  async execute(
    manifest: ActionManifest,
    params: Record<string, unknown>,
    actor: ActionActor,
    ctx: ActionContext,
    schema: ParsedSchema,
  ): Promise<ActionResult> {
    const actionId = generateActionId();
    const actionType = manifest.action;
    const reqCtx = ctx.requestContext;

    // Find the action type definition in the schema
    const actionTypeDef = schema.actionTypes.find(
      (at) => at.name === actionType,
    );

    // ------------------------------------------------------------------
    // Step 1: VALIDATE — schema validation of params
    // ------------------------------------------------------------------
    const validationErrors = this.validateParams(actionTypeDef, params, schema);
    if (validationErrors.length > 0) {
      return failResult(actionId, validationErrors);
    }

    // ------------------------------------------------------------------
    // Step 2: AUTHORISE — call SecurityLayer.checkPermission
    // ------------------------------------------------------------------
    const permResult = await this.config.security.checkPermission(
      actor,
      actionType,
      params,
      reqCtx,
    );
    if (!permResult.allowed) {
      const reason = permResult.reason ?? `Actor ${actor.id} is not authorized to execute ${actionType}`;
      await this.auditDenied(actionId, actor, actionType, reqCtx, reason);
      return failResult(actionId, [
        {
          code: 'AUTHORIZATION_DENIED',
          message: reason,
        },
      ]);
    }

    // ------------------------------------------------------------------
    // Step 3: CONSENT — call ConsentManager.checkConsent (if active)
    // ------------------------------------------------------------------
    const consentSubjects = new Set([
      ...(ctx.consentSubjectId ? [ctx.consentSubjectId] : []),
      ...(ctx.consentSubjectIds ?? []),
    ]);
    if (this.config.consentManager && ctx.consentPurpose) {
      for (const subjectId of consentSubjects) {
        const consentDecision = await this.config.consentManager.checkConsent(
          subjectId,
          ctx.consentPurpose,
          actor.id,
          reqCtx.tenantId,
        );
        if (consentDecision.allowed) continue;
        const reason = `Consent denied for purpose ${ctx.consentPurpose}`;
        await this.auditDenied(actionId, actor, actionType, reqCtx, reason, {
          consentDenied: true,
          subjectId,
        });
        return failResult(actionId, [
          {
            code: 'CONSENT_DENIED',
            message: reason,
          },
        ]);
      }
    }

    // ------------------------------------------------------------------
    // Step 4: PRECONDITIONS — resolve @param objects, evaluate CEL
    // ------------------------------------------------------------------
    // Resolve object params from SPI before CEL evaluation
    const resolvedVariables = await this.resolveParamObjects(
      actionTypeDef,
      params,
      schema,
      reqCtx,
    );

    // Add standard variables
    resolvedVariables['actor'] = { id: actor.id, roles: actor.roles, type: actor.type };
    resolvedVariables['now'] = now();
    resolvedVariables['params'] = params;

    // Pre-resolve @link field paths referenced by the manifest.
    // This populates link targets in the resolved objects so that
    // preconditions, effects, and side-effects can traverse them
    // (e.g. "patient.currentWard", "patient.currentBed").
    await this.preResolveLinkPaths(manifest, resolvedVariables, schema, reqCtx);

    for (const precondition of manifest.preconditions) {
      const result = await this.evaluateRule(precondition.expr, resolvedVariables, schema);
      if (result.error) {
        return failResult(actionId, [
          {
            code: 'PRECONDITION_EVAL_ERROR',
            message: `Failed to evaluate precondition: ${result.error}`,
          },
        ]);
      }
      if (result.value !== true) {
        return failResult(actionId, [
          {
            code: 'PRECONDITION_FAILED',
            message: precondition.error,
          },
        ]);
      }
    }

    // ------------------------------------------------------------------
    // Step 5: EXECUTE — apply effects in manifest order, single txn
    // ------------------------------------------------------------------
    // Capture effect context from resolved variables (spec Section 5.3).
    // Created objects are injected back into this context so subsequent
    // effects (e.g. createLink) can reference them by camelCase type name.
    const effectContext: Record<string, unknown> = { ...resolvedVariables };
    const affectedObjects: AffectedObject[] = [];
    const beforeStates: Map<string, Record<string, unknown>> = new Map();
    const afterStates: Map<string, Record<string, unknown>> = new Map();

    const txn = await this.config.storage.beginTransaction(reqCtx);

    try {
      for (const effect of manifest.effects) {
        await this.executeEffect(
          effect,
          effectContext,
          txn,
          reqCtx,
          schema,
          affectedObjects,
          beforeStates,
          afterStates,
        );
      }
      await txn.commit();
    } catch (err) {
      await txn.rollback();
      if (err instanceof EffectValidationError) {
        return failResult(actionId, err.failures.map((f) => ({
          code: 'VALIDATION_ERROR',
          message: f.message,
          path: f.field ? `${err.target}.${f.field}` : err.target,
        })));
      }
      const message = clientMessage(err);
      logger[message === ACTION_FAILED ? 'error' : 'warn']({ err: loggable(err), actionId, action: manifest.action }, 'Applying the effects failed; rolled back');
      return failResult(actionId, [{ code: 'EFFECT_EXECUTION_ERROR', message }]);
    }

    // ------------------------------------------------------------------
    // Step 6: SIDE-EFFECTS — execute inline with retry
    // ------------------------------------------------------------------
    if (this.config.sideEffectHandler && manifest.sideEffects.length > 0) {
      for (const se of manifest.sideEffects) {
        // Interpolate event `data` values against the action context so
        // payloads carry resolved IDs/values (e.g. "bed.id" → the bed's id),
        // not the literal expression strings. Link paths (e.g. "bed.ward.id")
        // were pre-resolved into the context by preResolveLinkPaths.
        const seConfig = this.resolveSideEffectConfig(se.type, se.config, effectContext);
        const seResult = await this.config.sideEffectHandler.execute(
          se.name,
          se.type,
          seConfig,
          effectContext,
          se.retries,
        );

        if (!seResult.success) {
          const policy = manifest.rollback?.onSideEffectFailure ?? 'LOG_AND_CONTINUE';
          logger.error({ err: seResult.error, actionId, sideEffect: se.name }, 'Side effect failed');
          if (policy === 'ROLLBACK_ALL') {
            // CQ-24: Attempt compensating transaction to undo committed effects.
            // Reverses both object and link effects using beforeStates snapshots.
            try {
              const compensatingTxn = await this.config.storage.beginTransaction(reqCtx);
              try {
                for (const affected of affectedObjects) {
                  // Discriminate links from objects via the schema, not the
                  // beforeStates key: a `link:<type>:<id>` snapshot is only
                  // written for DELETED links (executeDeleteLink), so keying on
                  // it would mis-route a CREATED link's compensation through the
                  // object branch (deleteObject) instead of deleteLink.
                  const isLink = schema.linkTypes.some((lt) => lt.name === affected.type);

                  if (isLink) {
                    if (affected.changeType === 'created') {
                      // Undo link creation by deleting the link
                      await compensatingTxn.deleteLink(affected.type, affected.id);
                    } else if (affected.changeType === 'deleted') {
                      // Undo link deletion by recreating from beforeStates snapshot
                      const before = beforeStates.get(`link:${affected.type}:${affected.id}`);
                      if (before && before['_fromId'] && before['_toId']) {
                        const { _fromId, _toId, _type, _id, _tenantId, _version, _createdAt, _updatedAt, _deletedAt, _fromType, _toType, ...props } = before;
                        await compensatingTxn.createLink(
                          affected.type,
                          _fromId as string,
                          _toId as string,
                          props,
                        );
                      }
                    }
                  } else {
                    const before = beforeStates.get(`${affected.type}:${affected.id}`);
                    if (affected.changeType === 'created') {
                      // Undo object create by soft-deleting
                      await compensatingTxn.deleteObject(affected.type, affected.id, 'soft');
                    } else if (affected.changeType === 'updated' && before) {
                      // Undo object update by restoring prior state.
                      // Strip system fields — storage manages these internally
                      // and they would cause column-mapping errors in Postgres.
                      const userProps = stripSystemFields(before);
                      await compensatingTxn.updateObject(affected.type, affected.id, userProps);
                    }
                    // 'deleted' object rollbacks are best-effort; recreating deleted objects
                    // requires the full prior state which may not always be available
                  }
                }
                await compensatingTxn.commit();
              } catch (innerErr) {
                logger.error({ err: loggable(innerErr), actionId }, 'Compensating transaction rollback failed');
                await compensatingTxn.rollback();
              }
            } catch (outerErr) {
              logger.error({ err: loggable(outerErr), actionId }, 'Failed to begin compensating transaction');
            }
            return failResult(actionId, [
              {
                code: 'SIDE_EFFECT_FAILURE',
                message: `Side-effect "${se.name}" failed. Compensating transaction attempted.`,
              },
            ]);
          }
          // LOG_AND_CONTINUE / RETRY_INDEFINITELY: continue execution
        }
      }
    }

    // ------------------------------------------------------------------
    // Step 7: AUDIT — write AuditRecord with before/after, actor, traceId
    // Step 8: EMIT — publish CloudEvents for affected objects/links
    // ------------------------------------------------------------------
    // These run AFTER the transaction has committed. Failures here must not
    // cause the action to appear failed — the data is already persisted.
    try {
      if (this.config.auditWriter) {
        await this.config.auditWriter.write({
          id: `audit_${actionId}`,
          timestamp: now(),
          traceId: reqCtx.traceId ?? actionId,
          actor: {
            type: actor.type,
            id: actor.id,
            roles: actor.roles,
            ip: actor.ip,
          },
          operation: {
            type: 'action',
            actionType,
            actionId,
          },
          detail: {
            before: Object.fromEntries(beforeStates),
            after: Object.fromEntries(afterStates),
            result: 'success',
          },
        });
      }

      if (this.config.eventPublisher) {
        const cause = { actionType, actionId, actor: actor.id };
        for (const affected of affectedObjects) {
          const linkKey = `link:${affected.type}:${affected.id}`;
          const isLink = beforeStates.has(linkKey) || afterStates.has(linkKey);

          if (isLink) {
            // Use publishLinkChange for link effects with fromId/toId
            const linkState = (afterStates.get(linkKey) ?? beforeStates.get(linkKey)) as Record<string, unknown> | undefined;
            const fromId = (linkState?.['_fromId'] as string) ?? '';
            const toId = (linkState?.['_toId'] as string) ?? '';
            await this.config.eventPublisher.publishLinkChange(
              affected.changeType as 'created' | 'deleted',
              affected.type,
              affected.id,
              fromId,
              toId,
              cause,
              reqCtx,
            );
            // Mint/remove the graph-derived ReBAC tuple for this link, so
            // `... from <link>` rules resolve without out-of-band provisioning.
            await this.syncLinkTuple(affected.type, affected.changeType, fromId, toId);
          } else {
            // Use publishObjectChange for object effects
            await this.config.eventPublisher.publishObjectChange(
              affected.changeType,
              affected.type,
              affected.id,
              beforeStates.get(`${affected.type}:${affected.id}`) as Record<string, unknown> | undefined,
              afterStates.get(`${affected.type}:${affected.id}`) as Record<string, unknown> | undefined,
              cause,
              reqCtx,
            );
          }
        }
      }
    } catch (postCommitErr) {
      logger.error({ err: loggable(postCommitErr), actionId }, 'Post-commit audit/event publishing failed');
      // Do not return failure — the transaction already committed successfully.
    }

    return {
      success: true,
      actionId,
      errors: [],
      affectedObjects,
    };
  }

  // ─── Step 1: Param validation ───

  private validateParams(
    actionTypeDef: ActionType | undefined,
    params: Record<string, unknown>,
    schema: ParsedSchema,
  ): ActionError[] {
    if (!actionTypeDef) {
      // If no schema definition, skip validation (structural-only mode)
      return [];
    }

    // A rule compares values of different types as different, so `consent: "false"`
    // sent as text counted as a yes. A misspelled name counted as left out.
    const parameters = actionTypeDef.fields.filter((f) => f.directives.some((d) => d.kind === 'param'));
    const known = new Set(parameters.map((f) => f.name));
    const errors: ActionError[] = [
      ...Object.keys(params).filter((name) => !known.has(name)).map((name) => (
        { code: 'INVALID_PARAM', message: `${actionTypeDef.name} has no parameter "${name}"`, path: `params.${name}` }
      )),
      ...validateParameterValues(schema, parameters, params).map((f) => (
        { code: 'INVALID_PARAM', message: f.message, path: `params.${f.field}` }
      )),
    ];
    for (const field of parameters) {
      if (field.type.nonNull && (params[field.name] === undefined || params[field.name] === null)) {
        errors.push({
          code: 'MISSING_REQUIRED_PARAM',
          message: `Required parameter "${field.name}" is missing`,
          path: `params.${field.name}`,
        });
        continue;
      }

      // An object parameter is an ID, looked up in storage. Anything else is
      // refused here: a caller-supplied object used to go into the context as
      // it was, so its made-up `_type`, `_id` and fields decided what the
      // preconditions saw and which stored object the effects wrote.
      const value = params[field.name];
      if (value === undefined || value === null) continue;
      if (!schema.objectTypes.some((ot) => ot.name === field.type.name)) continue;
      const isId = (v: unknown): boolean => typeof v === 'string';
      if (field.type.isList ? !(Array.isArray(value) && value.every(isId)) : !isId(value)) {
        errors.push({
          code: 'INVALID_PARAM',
          message: field.type.isList
            ? `Parameter "${field.name}" must be a list of ${field.type.name} IDs`
            : `Parameter "${field.name}" must be the ID of a ${field.type.name}`,
          path: `params.${field.name}`,
        });
      }
    }
    return errors;
  }

  // ─── Step 4: Resolve param objects from SPI ───

  private async resolveParamObjects(
    actionTypeDef: ActionType | undefined,
    params: Record<string, unknown>,
    schema: ParsedSchema,
    reqCtx: RequestContext,
  ): Promise<Record<string, unknown>> {
    const resolved: Record<string, unknown> = {};

    if (!actionTypeDef) {
      // No schema; pass params through as-is
      Object.assign(resolved, params);
      return resolved;
    }

    for (const field of actionTypeDef.fields) {
      const isParam = field.directives.some((d) => d.kind === 'param');
      if (!isParam) continue;

      const paramValue = params[field.name];
      if (paramValue === undefined || paramValue === null) {
        resolved[field.name] = null;
        continue;
      }

      // Check if this param type is an object type in the schema
      const isObjectType = schema.objectTypes.some(
        (ot) => ot.name === field.type.name,
      );

      if (isObjectType && typeof paramValue === 'string') {
        // Resolve the object from storage by ID
        const obj = await this.config.storage.getObject(
          reqCtx,
          field.type.name,
          paramValue,
        );
        resolved[field.name] = obj ? addIdAlias(obj) : null;
      } else {
        // Scalar param — pass through
        resolved[field.name] = paramValue;
      }
    }

    return resolved;
  }

  // ─── Step 4b: Pre-resolve link paths ───

  /**
   * Scan the manifest for dotted paths that traverse @link fields and
   * eagerly resolve them into the context. This allows sync resolveExpression
   * and precondition CEL evaluation to access linked objects without
   * needing async resolution at each call site.
   *
   * For example, "patient.currentBed" in a transfer-ward manifest triggers:
   *   1. Find Patient type in schema
   *   2. Find "currentBed" field with @link(type: "OccupiesBed", direction: OUTBOUND)
   *   3. Query getLinks(patientId, "OccupiesBed", "outbound")
   *   4. Fetch the target Bed object
   *   5. Cache it as patient.currentBed in the context
   */
  private async preResolveLinkPaths(
    manifest: ActionManifest,
    context: Record<string, unknown>,
    schema: ParsedSchema,
    reqCtx: RequestContext,
  ): Promise<void> {
    // Collect all dotted paths from the manifest
    const paths = new Set<string>();

    for (const pre of manifest.preconditions) {
      // Extract variable references from CEL: simple heuristic for dot paths
      for (const match of pre.expr.matchAll(/([a-zA-Z_]\w*(?:\.\w+)+)/g)) {
        paths.add(match[1]!);
      }
    }

    for (const effect of manifest.effects) {
      if ('condition' in effect) {
        for (const match of effect.condition?.matchAll(/([a-zA-Z_]\w*(?:\.\w+)+)/g) ?? []) paths.add(match[1]!);
      }
      if (effect.type === 'updateObject' && effect.target.includes('.')) {
        paths.add(effect.target);
      }
      if (effect.type === 'updateObject') {
        for (const expr of Object.values(effect.set)) {
          if (typeof expr === 'string' && expr.includes('.') && !expr.startsWith("'")) {
            paths.add(expr);
          }
        }
      }
      if (effect.type === 'createObject') {
        for (const expr of Object.values(effect.properties)) {
          if (typeof expr === 'string' && expr.includes('.') && !expr.startsWith("'")) {
            paths.add(expr);
          }
        }
      }
      if (effect.type === 'createLink' && effect.properties) {
        for (const expr of Object.values(effect.properties)) {
          if (typeof expr === 'string' && expr.includes('.') && !expr.startsWith("'")) {
            paths.add(expr);
          }
        }
      }
    }

    // Side-effect event `data` values may reference link paths (e.g.
    // "bed.ward.id"); scan them so the link prefix is pre-resolved and the
    // interpolation at emit time can read it from context.
    for (const se of manifest.sideEffects ?? []) {
      const cfg = se.config as Record<string, unknown> | undefined;
      const data = cfg?.['data'];
      if (data && typeof data === 'object') {
        for (const expr of Object.values(data as Record<string, unknown>)) {
          if (typeof expr === 'string' && expr.includes('.') && !expr.startsWith("'")) {
            paths.add(expr);
          }
        }
      }
    }

    // For each unique dotted path, resolve it via resolveTarget (which handles
    // link traversal and caches results in context).
    const resolved = new Set<string>();
    for (const path of paths) {
      // Extract the link path prefix (e.g. "patient.currentWard" from "patient.currentWard.name")
      const segments = path.split('.');
      // Try progressively longer prefixes to resolve nested links
      for (let i = 2; i <= segments.length; i++) {
        const prefix = segments.slice(0, i).join('.');
        if (resolved.has(prefix)) continue;
        await this.resolveTarget(prefix, context, schema, storageReader(this.config.storage, reqCtx));
        resolved.add(prefix);
      }
    }
  }

  // ─── Step 5: Effect execution ───

  private async executeEffect(
    effect: ActionEffect,
    context: Record<string, unknown>,
    txn: Transaction,
    reqCtx: RequestContext,
    schema: ParsedSchema,
    affectedObjects: AffectedObject[],
    beforeStates: Map<string, Record<string, unknown>>,
    afterStates: Map<string, Record<string, unknown>>,
  ): Promise<void> {
    switch (effect.type) {
      case 'updateObject':
        await this.executeUpdateObject(effect, context, txn, reqCtx, affectedObjects, beforeStates, afterStates, schema);
        break;
      case 'createLink':
        await this.executeCreateLink(effect, context, txn, schema, affectedObjects, afterStates);
        break;
      case 'deleteLink':
        await this.executeDeleteLink(effect, context, txn, affectedObjects, beforeStates, schema);
        break;
      case 'createObject':
        await this.executeCreateObject(effect, context, txn, reqCtx, schema, affectedObjects, afterStates);
        break;
      case 'recordConsent':
        await this.executeRecordConsent(effect, context, txn, reqCtx, schema);
        break;
    }
  }

  /**
   * Record a consent decision via the ConsentManager. Resolves `subject` from
   * context (e.g. a just-created patient), honours an optional CEL `condition`
   * (opt-out), and defaults purpose=DIRECT_CARE, decision=GRANT. No-op if no
   * consent manager is wired. The record is part of the action's transaction
   * when the consent store shares its database (PostgreSQL); the in-memory
   * store cannot roll back, so there it should be the last effect.
   */
  private async executeRecordConsent(
    effect: RecordConsentEffect,
    context: Record<string, unknown>,
    txn: Transaction,
    reqCtx: RequestContext,
    schema: ParsedSchema,
  ): Promise<void> {
    if (!this.config.consentManager) return;
    if (effect.condition) {
      if (!(await this.conditionHolds(effect.condition, context, schema))) return;
    }
    const subjectId = String(this.resolveExpression(effect.subject, context) ?? '');
    if (!subjectId) {
      throw effectError(`recordConsent: subject "${effect.subject}" did not resolve to an id`);
    }
    const purpose = (effect.purpose ?? 'DIRECT_CARE') as DataPurpose;
    const decision = (effect.decision ?? 'GRANT') === 'DENY' ? 'DENY' : 'GRANT';
    await this.config.consentManager.recordConsent(
      subjectId,
      purpose,
      decision,
      effect.evidence,
      reqCtx.tenantId,
      txn,
    );
  }

  private async executeUpdateObject(
    effect: UpdateObjectEffect,
    context: Record<string, unknown>,
    txn: Transaction,
    reqCtx: RequestContext,
    affectedObjects: AffectedObject[],
    beforeStates: Map<string, Record<string, unknown>>,
    afterStates: Map<string, Record<string, unknown>>,
    schema: ParsedSchema,
  ): Promise<void> {
    // Evaluate condition if present
    if (effect.condition) {
      if (!(await this.conditionHolds(effect.condition, context, schema))) return;
    }

    // Resolve target to an object (supports dotted paths like "patient.currentBed")
    const target = await this.resolveTarget(effect.target, context, schema, txn);
    if (!target) {
      throw effectError(`Target "${effect.target}" not found in context`);
    }

    // Resolve property values from CEL context
    const properties: Record<string, unknown> = {};
    for (const [key, expr] of Object.entries(effect.set)) {
      properties[key] = this.resolveExpression(expr, context);
    }

    // Capture before state
    const beforeKey = `${target._type}:${target._id}`;
    if (!beforeStates.has(beforeKey)) {
      beforeStates.set(beforeKey, storedFields(schema, target));
    }

    // Validate against the object as this action has left it so far: an earlier
    // effect may have updated it, and `target` was read before the first one.
    if (schema) {
      const current = { ...storedFields(schema, target), ...afterStates.get(beforeKey) };
      const merged = { ...stripSystemFields(current), ...properties };
      const { failures } = await validateObjectProperties(
        schema, target._type, merged, reqCtx, uniquenessSource(txn),
        target._id, new Set(Object.keys(properties)),
      );
      await this.assertValid(effect.target, failures, merged, schema, target._type);
    }

    const updated = await txn.updateObject(target._type, target._id, properties);

    afterStates.set(beforeKey, { ...updated });
    affectedObjects.push({
      type: target._type,
      id: target._id,
      changeType: 'updated',
    });
  }

  private async executeCreateLink(
    effect: CreateLinkEffect,
    context: Record<string, unknown>,
    txn: Transaction,
    schema: ParsedSchema,
    affectedObjects: AffectedObject[],
    afterStates: Map<string, Record<string, unknown>>,
  ): Promise<void> {
    // Evaluate condition if present
    if (effect.condition) {
      if (!(await this.conditionHolds(effect.condition, context, schema))) return;
    }

    const fromObj = await this.resolveTarget(effect.from, context, schema, txn);
    const toObj = await this.resolveTarget(effect.to, context, schema, txn);
    if (!fromObj) throw effectError(`createLink "from" param "${effect.from}" not found in context`);
    if (!toObj) throw effectError(`createLink "to" param "${effect.to}" not found in context`);

    // Resolve link properties
    const properties: Record<string, unknown> = {};
    if (effect.properties) {
      for (const [key, expr] of Object.entries(effect.properties)) {
        properties[key] = this.resolveExpression(expr, context);
      }
    }

    const { failures } = validateLinkProperties(schema, effect.linkType, properties);
    await this.assertValid(effect.linkType, failures, properties, schema, effect.linkType);

    const link = await txn.createLink(effect.linkType, fromObj._id, toObj._id, properties);

    const linkKey = `link:${effect.linkType}:${link._id}`;
    afterStates.set(linkKey, { ...link });
    affectedObjects.push({
      type: effect.linkType,
      id: link._id,
      changeType: 'created',
    });
  }

  private async executeDeleteLink(
    effect: DeleteLinkEffect,
    context: Record<string, unknown>,
    txn: Transaction,
    affectedObjects: AffectedObject[],
    beforeStates: Map<string, Record<string, unknown>>,
    schema?: ParsedSchema,
  ): Promise<void> {
    // Resolve filter to concrete link IDs (Section 5.3 deleteLink resolution)
    const matchingLinks = await this.resolveDeleteLinkFilter(
      effect,
      context,
      txn,
      schema,
    );

    const expect = effect.expect ?? 'ONE';

    if (expect === 'ONE') {
      if (matchingLinks.length !== 1) {
        throw effectError(
          `deleteLink ${effect.linkType}: expected exactly ONE matching link, found ${matchingLinks.length}`,
        );
      }
    }
    // expect === 'ALL': delete all matches (0 is valid for ALL)

    for (const link of matchingLinks) {
      const linkKey = `link:${effect.linkType}:${link._id}`;
      beforeStates.set(linkKey, { ...link });

      await txn.deleteLink(effect.linkType, link._id);

      affectedObjects.push({
        type: effect.linkType,
        id: link._id,
        changeType: 'deleted',
      });
    }
  }

  private async executeCreateObject(
    effect: CreateObjectEffect,
    context: Record<string, unknown>,
    txn: Transaction,
    reqCtx: RequestContext,
    schema: ParsedSchema,
    affectedObjects: AffectedObject[],
    afterStates: Map<string, Record<string, unknown>>,
  ): Promise<void> {
    // Resolve property values
    const properties: Record<string, unknown> = {};
    for (const [key, expr] of Object.entries(effect.properties)) {
      properties[key] = this.resolveExpression(expr, context);
    }

    const { failures } = await validateObjectProperties(
      schema, effect.objectType, properties, reqCtx, uniquenessSource(txn),
    );
    await this.assertValid(effect.objectType, failures, properties, schema, effect.objectType);

    const created = await txn.createObject(effect.objectType, properties);

    // Inject created object into context so subsequent effects (e.g. createLink)
    // can reference it. Key is the camelCase form of the objectType name:
    //   "CorpusEntry" → "corpusEntry", "Instance" → "instance"
    const contextKey = effect.objectType[0]!.toLowerCase() + effect.objectType.slice(1);
    if (!(contextKey in context)) {
      context[contextKey] = created;
    }

    const objKey = `${effect.objectType}:${created._id}`;
    afterStates.set(objKey, { ...created });
    affectedObjects.push({
      type: effect.objectType,
      id: created._id,
      changeType: 'created',
    });
  }

  /**
   * Throw if validation found an error. Constraints the engine cannot evaluate
   * inline come back as warnings; they are evaluated here with CEL (`value` is
   * the field, `this` the whole object). A field that is not set has nothing to
   * constrain. One that is false, or cannot be evaluated, fails the action.
   */
  private async assertValid(
    target: string,
    failures: ValidationFailure[],
    properties: Record<string, unknown>,
    schema: ParsedSchema,
    type: string,
  ): Promise<void> {
    const errors = failures.filter((f) => f.severity !== 'warning');
    // A field left out is null to a constraint, as it will be once stored.
    const whole = { ...Object.fromEntries(fieldsOf(schema, type).filter(isStored).map((f) => [f.name, null])), ...properties };
    for (const pending of failures) {
      if (pending.severity !== 'warning' || pending.expr === undefined) continue;
      const value = pending.field === undefined ? undefined : properties[pending.field];
      if (pending.field !== undefined && (value === undefined || value === null)) continue;
      const result = await this.evaluateRule(pending.expr, { value, this: whole }, schema, type);
      if (result.value === true) continue;
      if (typeof result.value !== 'boolean') {
        logger.warn({ target, field: pending.field, expr: pending.expr, err: result.error }, 'Constraint could not be evaluated');
        errors.push({
          step: 'constraint', field: pending.field, message: `Constraint on '${target}' cannot be checked: ${pending.expr}`,
        });
        continue;
      }
      errors.push({
        step: 'constraint',
        field: pending.field,
        message: pending.field === undefined
          ? `Constraint violated on '${target}': ${pending.expr}`
          : `Constraint violated on field '${pending.field}': ${pending.expr}`,
      });
    }
    if (errors.length > 0) throw new EffectValidationError(target, errors);
  }

  // ─── deleteLink filter resolution (Section 5.3) ───

  private async resolveDeleteLinkFilter(
    effect: DeleteLinkEffect,
    context: Record<string, unknown>,
    reader: Reader,
    schema?: ParsedSchema,
  ): Promise<OntologyLink[]> {
    // Resolve "from" and "to" filter references to object IDs
    let fromId: string | undefined;
    let toId: string | undefined;

    if (effect.filter.from) {
      const fromObj = await this.resolveTarget(effect.filter.from, context, schema, reader);
      if (fromObj) {
        fromId = fromObj._id;
      }
    }

    if (effect.filter.to) {
      const toObj = await this.resolveTarget(effect.filter.to, context, schema, reader);
      if (toObj) {
        toId = toObj._id;
      }
    }

    // Query links from SPI, every page: getLinks returns one page (100 links
    // by default), and a link past it would otherwise be silently missed.
    const results: OntologyLink[] = [];

    if (fromId) {
      const links = await this.allLinks(reader, fromId, effect.linkType, 'outbound');
      for (const link of links) {
        if (toId && link._toId !== toId) continue;
        if (effect.filter.active !== undefined && effect.filter.active && link._deletedAt) continue;
        results.push(link);
      }
    } else if (toId) {
      const links = await this.allLinks(reader, toId, effect.linkType, 'inbound');
      for (const link of links) {
        if (effect.filter.active !== undefined && effect.filter.active && link._deletedAt) continue;
        results.push(link);
      }
    }

    return results;
  }

  /**
   * Every live link of a type in one direction, every page of it.
   *
   * Pages are read with getLinks cursors, which continue after the last link
   * read: a link deleted or soft-deleted behind the cursor (directly, or with
   * an endpoint) cannot move a later one between two pages, as it could with
   * offsets. They include soft-deleted links, which are left out here, so
   * links to a soft-deleted object are still candidates, as they were before
   * getLinks hid them by default. A link committed during the scan is read
   * if it sorts after the cursor (it was not there when the scan began
   * either way).
   */
  private async allLinks(
    reader: Reader,
    objectId: string,
    linkType: string,
    direction: 'inbound' | 'outbound',
  ): Promise<OntologyLink[]> {
    return readLinkPages(
      (after, limit) =>
        reader.getLinks(objectId, linkType, direction, {
          limit,
          includeDeleted: true,
          ...(after !== undefined ? { after } : {}),
        }),
      `getLinks(${linkType}, ${direction})`,
    );
  }


  // ─── Expression resolution ───

  /**
   * Resolve a simple expression from the immutable action context.
   *
   * Resolution order:
   * 1. "'literal'" -> string literal (single-quoted within double-quoted YAML)
   * 2. "now" -> current timestamp
   * 3. Dot-path resolution: "params.field", "patient.status", etc.
   *    - If the root key exists in context, resolve the path
   *    - If an OntologyObject is reached, return its _id
   * 4. Fallback: if the root key is NOT in context, treat as literal string
   *    (e.g. "ACTIVE", "DISCHARGED", "OCCUPIED")
   */
  /**
   * For event side-effects, resolve each `data` value as a context expression
   * (string values only) so the emitted CloudEvent carries resolved values
   * rather than literal expression strings. Non-event configs are returned
   * unchanged. Returns a shallow copy; the original manifest config is not
   * mutated.
   */
  private resolveSideEffectConfig(
    type: string,
    config: Record<string, unknown>,
    context: Record<string, unknown>,
  ): Record<string, unknown> {
    if (type !== 'event') return config;
    const data = config['data'];
    if (!data || typeof data !== 'object') return config;
    const resolvedData: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
      resolvedData[key] = typeof value === 'string' ? this.resolveExpression(value, context) : value;
    }
    return { ...config, data: resolvedData };
  }

  /**
   * Write an audit record for a denied action (authorize/consent stage).
   * Denials return before the post-commit audit step, so without this the
   * immutable trail would record only successes — IG/security review needs
   * evidence of refused access too. Best-effort: audit failure never changes
   * the action's response.
   */
  private async auditDenied(
    actionId: string,
    actor: ActionActor,
    actionType: string,
    reqCtx: RequestContext,
    denialReason: string,
    opts?: { consentDenied?: boolean; subjectId?: string },
  ): Promise<void> {
    if (!this.config.auditWriter) return;
    try {
      await this.config.auditWriter.write({
        id: `audit_${actionId}`,
        timestamp: now(),
        traceId: reqCtx.traceId ?? actionId,
        actor: { type: actor.type, id: actor.id, roles: actor.roles, ip: actor.ip },
        operation: {
          type: 'action',
          actionType,
          actionId,
          ...(opts?.subjectId ? { objectId: opts.subjectId } : {}),
        },
        detail: {
          result: 'denied',
          denialReason,
          ...(opts?.consentDenied ? { consentDecision: 'denied' as const } : {}),
        },
      });
    } catch (err) {
      logger.warn({ err: loggable(err), actionId }, 'Failed to write denial audit record');
    }
  }

  /**
   * Mint or remove the OpenFGA relationship tuple for a created/deleted link,
   * per the configured linkTupleMap. Tuple is `(toType:toId, relation,
   * fromType:fromId)` — the `fromType` object holds the relation referencing
   * the `toType` object (e.g. patient `admitted_to` ward). Best-effort:
   * post-commit, so a tuple failure never fails the already-committed action.
   */
  private async syncLinkTuple(
    linkType: string,
    changeType: 'created' | 'updated' | 'deleted',
    fromId: string,
    toId: string,
  ): Promise<void> {
    const writer = this.config.relationshipWriter;
    const mapping = this.config.linkTupleMap?.get(linkType);
    if (!writer || !mapping || !fromId || !toId) return;
    if (changeType !== 'created' && changeType !== 'deleted') return;

    const user = `${mapping.toType}:${toId}`;
    const resource = `${mapping.fromType}:${fromId}`;
    try {
      if (changeType === 'created') {
        await writer.writeRelationship(user, mapping.relation, resource);
      } else {
        await writer.deleteRelationship(user, mapping.relation, resource);
      }
    } catch (err) {
      logger.warn({ err: loggable(err), linkType, relation: mapping.relation }, 'Failed to sync ReBAC tuple for link');
    }
  }

  /** Evaluate a rule. CEL's `has(x)` is true for a null; here a null counts as not there. */
  private async evaluateRule(expr: string, context: Record<string, unknown>, schema: ParsedSchema, thisType?: string): Promise<{ value?: unknown; error?: string }> {
    const unknown = unknownPath(expr, context, schema, thisType);
    if (unknown !== undefined) return { error: `the value of ${unknown} is not known` };
    const nullAware = splitStrings(expr)
      .map((part, i) => (i % 2 ? part : part.replace(/\bhas\(\s*([\w.\s]+?)\s*\)/g, '(has($1) && $1 != null)'))).join('');
    return this.config.cel.evaluate(nullAware, context);
  }

  /** Whether an effect's condition holds. One that cannot be evaluated fails the action. */
  private async conditionHolds(condition: string, context: Record<string, unknown>, schema: ParsedSchema): Promise<boolean> {
    const result = await this.evaluateRule(condition, context, schema);
    if (typeof result.value !== 'boolean') {
      logger.warn({ condition, err: result.error }, 'Condition could not be evaluated');
      throw effectError(`Condition cannot be checked: ${condition}`);
    }
    return result.value;
  }

  private resolveExpression(expr: string, context: Record<string, unknown>): unknown {
    // String literal: 'VALUE'
    if (expr.startsWith("'") && expr.endsWith("'")) {
      return expr.slice(1, -1);
    }

    // "now" -> timestamp
    if (expr === 'now') {
      return context['now'] ?? now();
    }

    // Dot-path resolution: "params.destination", "patient.currentWard", etc.
    const parts = expr.split('.');
    const rootKey = parts[0]!;

    // If the root key doesn't exist in context, treat the whole expression
    // as a literal string value (e.g. "ACTIVE", "DISCHARGED", "HOME")
    if (!(rootKey in context)) {
      return expr;
    }

    let current: unknown = context;

    for (const part of parts) {
      if (current === null || current === undefined) return null;
      if (typeof current === 'object') {
        current = (current as Record<string, unknown>)[part];
      } else {
        return null;
      }
    }

    // If the resolved value is an OntologyObject, return its _id
    // (used when setting properties like "patient" on a DischargeRecord)
    if (
      current !== null &&
      current !== undefined &&
      typeof current === 'object' &&
      '_id' in (current as Record<string, unknown>) &&
      '_type' in (current as Record<string, unknown>)
    ) {
      return (current as OntologyObject)._id;
    }

    return current ?? null;
  }

  /**
   * Resolve a dotted target path to an OntologyObject.
   *
   * Unlike resolveExpression (which returns _id for objects), this returns
   * the full object so the executor can read _type and _id from it.
   * Supports both flat keys ("patient") and dotted paths ("patient.currentBed").
   *
   * When a path segment refers to a @link field (e.g. "currentBed" on Patient),
   * the link is followed via `reader` to resolve the target object.
   * Resolved link targets are cached in context to avoid redundant queries.
   */
  private async resolveTarget(
    target: string,
    context: Record<string, unknown>,
    schema?: ParsedSchema,
    reader?: Reader,
  ): Promise<OntologyObject | null> {
    const parts = target.split('.');
    let current: unknown = context;

    for (const part of parts) {
      if (current === null || current === undefined) return null;
      if (typeof current !== 'object') return null;

      // A link that was absent is looked up again: an earlier effect may have made it.
      const next = (current as Record<string, unknown>)[part];
      if (next !== undefined && next !== null) {
        current = next;
        continue;
      }

      // Property not found directly. If current is an OntologyObject,
      // check if 'part' is a @link field and follow the link.
      const obj = current as Record<string, unknown>;
      if (schema && reader && obj['_type'] && obj['_id']) {
        const objTypeDef = schema.objectTypes.find((ot) => ot.name === obj['_type']);
        if (objTypeDef) {
          const linkField = objTypeDef.fields.find((f) => f.name === part);
          const linkDir = linkField?.directives.find((d) => d.kind === 'link') as
            | { kind: 'link'; type: string; direction: string }
            | undefined;

          // A list of links has no single target. Left out, so a rule that reads it is refused.
          if (linkDir && linkField?.type.isList) return null;
          if (linkDir) {
            const direction = linkDir.direction.toLowerCase() as 'outbound' | 'inbound';
            const page = await reader.getLinks(
              obj['_id'] as string,
              linkDir.type,
              direction,
            );
            const link = page.items[0];
            if (link) {
              const targetId = direction === 'outbound' ? link._toId : link._fromId;
              const targetType = direction === 'outbound' ? link._toType : link._fromType;
              const resolved = await reader.getObject(targetType, targetId);
              if (resolved) {
                addIdAlias(resolved);
                // Cache in context so subsequent references don't re-query
                (current as Record<string, unknown>)[part] = resolved;
                current = resolved;
                continue;
              }
            }
            // No link (e.g. patient has no current bed) is null to rules. One whose
            // object cannot be read is left out, so a rule that asks is refused.
            if (!link) (current as Record<string, unknown>)[part] = null;
            return null;
          }
        }
      }

      // Truly not found
      return null;
    }

    if (
      current !== null &&
      current !== undefined &&
      typeof current === 'object' &&
      '_id' in (current as Record<string, unknown>) &&
      '_type' in (current as Record<string, unknown>)
    ) {
      return current as OntologyObject;
    }

    return null;
  }
}
