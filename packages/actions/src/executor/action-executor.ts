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
  AuditChange,
  AuditDetail,
  AuditedObject,
  AuditedPerson,
  AuditRecord,
  OntologyObject,
  OntologyLink,
  StorageProvider,
  Transaction,
  RequestContext,
  DateTime,
  ConsentSubject,
  ErrorCategory,
} from '@openfoundry/spi';
import { ERROR_CODES, everybody, isPlatformError, newId, OpenFoundryError } from '@openfoundry/spi';
import type { ParsedSchema, ActionType, FieldDefinition } from '@openfoundry/odl';
import { createLogger } from '@openfoundry/observability';
import { checkWritable, isReference, ruleFacts, subjectsOf, withDefaults, validateLinkProperties, validateObjectProperties, validateParameterValues } from '@openfoundry/engine';
import type { Rule, ValidationFailure } from '@openfoundry/engine';
import type {
  ActionManifest,
  ActionEffect,
  UpdateObjectEffect,
  CreateLinkEffect,
  DeleteLinkEffect,
  CreateObjectEffect,
  RecordConsentEffect,
  SideEffect,
  Value,
} from '../manifest.js';
import type {
  ActionActor,
  ActionContext,
  ActionResult,
  ActionError,
  AffectedObject,
  ActionExecutorConfig,
} from './types.js';
import { createdName, rulesOfAction } from './rules.js';

/** Exported for tests. */
export const logger: ReturnType<typeof createLogger> = createLogger('action-executor');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Where an action reads objects and links: storage, or its open transaction. */
type Reader = Pick<Transaction, 'getObject' | 'getLinks'>;

/**
 * What an action reads before its transaction. Each object is read once, however many
 * ways lead to it, so that all steps see the same.
 */
class ReadOnce implements Reader {
  private readonly objects = new Map<string, OntologyObject | null>();

  constructor(private readonly storage: StorageProvider, private readonly ctx: RequestContext) {}

  async getObject(type: string, id: string): Promise<OntologyObject | null> {
    const key = `${type}:${id}`;
    if (!this.objects.has(key)) this.objects.set(key, await this.storage.getObject(this.ctx, type, id));
    const found = this.objects.get(key);
    // A copy, as links are put into it: two objects that lead to each other would go round in a circle.
    return found ? takeObject({ ...found }) : null;
  }

  getLinks(...[id, type, direction, options]: Parameters<Reader['getLinks']>): ReturnType<Reader['getLinks']> {
    return this.storage.getLinks(this.ctx, id, type, direction, options);
  }

  /** Those objects, deleted ones too, or undefined if one of them is not there at all. */
  async getAll(type: string, ids: ReadonlySet<string>): Promise<OntologyObject[] | undefined> {
    const known = [...ids].flatMap((id) => this.objects.get(`${type}:${id}`) ?? []);
    const missing = [...ids].filter((id) => !this.objects.get(`${type}:${id}`));
    for (let i = 0; i < missing.length; i += MAX_LIST) {
      const some = missing.slice(i, i + MAX_LIST);
      const { items } = await this.storage.queryObjects(
        this.ctx, type, { field: '_id', operator: 'in', value: some }, { limit: some.length, includeDeleted: true, count: 'none' },
      );
      if (items.length < some.length) return undefined;
      known.push(...items);
    }
    return known;
  }
}

/** The transaction as the storage that validation's @unique check queries. */
function uniquenessSource(txn: Transaction): Pick<StorageProvider, 'queryObjects'> {
  return { queryObjects: (_ctx, type, filter, options) => txn.queryObjects(type, filter, options) };
}

const usedOf = ({ _type: type, _id: id, _version: version }: OntologyObject, ...about: (readonly AuditedPerson[] | undefined)[]): AuditedObject => ({ type, id, version, ...everybody(...about) });

function now(): DateTime {
  return new Date().toISOString() as DateTime;
}

function failResult(actionId: string, errors: ActionError[], failure?: ErrorCategory): ActionResult {
  failure ??= ERROR_CODES[errors[0]!.code as keyof typeof ERROR_CODES] ?? 'validation';
  return { success: false, actionId, errors, failure, affectedObjects: [] };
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

/** The objects that storage gave to actions. JSON from a caller can have the same keys. */
const fromStorage = new WeakSet<object>();

function isObject(value: unknown): value is OntologyObject {
  return typeof value === 'object' && value !== null && fromStorage.has(value);
}

/**
 * Take an object from storage into the context of an action. It gets `id` as an alias
 * for `_id`, so that rules can use the ODL @primary name.
 */
function takeObject(obj: OntologyObject): OntologyObject {
  fromStorage.add(obj);
  if (!('id' in obj)) {
    (obj as Record<string, unknown>)['id'] = obj._id;
  }
  return obj;
}

/** A stored reference to an object, of which only the ID is known. */
class Reference {
  constructor(readonly id: string) {}
}

/** Whether a value is a text of its own, not a path. */
const isText = (value: string): boolean => value.length > 1 && value.startsWith("'") && value.endsWith("'");

/** How many objects a list can hold: each of them is asked about. */
const MAX_LIST = 1000;

/** What a path such as "patient.currentBed" leads to, along the links that have been followed. */
function objectAt(path: string, context: Record<string, unknown>): OntologyObject | null {
  let current: unknown = context;
  for (const name of path.split('.')) {
    if (typeof current !== 'object' || current === null || !Object.hasOwn(current, name)) return null;
    current = (current as Record<string, unknown>)[name];
  }
  return isObject(current) ? current : null;
}

type LinksToEnd = Map<DeleteLinkEffect, OntologyLink[]>;

/** The objects at the end of these links that the effect does not name. */
function otherEnds({ filter, linkType }: DeleteLinkEffect, links: readonly OntologyLink[], schema: ParsedSchema): { type: string; id: string }[] {
  if (filter.from !== undefined && filter.to !== undefined) return [];
  const { from, to } = schema.linkTypes.find((t) => t.name === linkType)!;
  return links.map((l) => (filter.from === undefined ? { type: from, id: l._fromId } : { type: to, id: l._toId }));
}

/** What an action changes without having been given it, with the permission that its manifest names. */
function changedUnasked(manifest: ActionManifest, context: Context, ending: LinksToEnd, schema: ParsedSchema): { permission: string | undefined; type: string; id: string; what: string }[] {
  return manifest.effects.flatMap((effect) => {
    const { permission } = effect as UpdateObjectEffect | DeleteLinkEffect;
    if (effect.type === 'deleteLink') {
      return otherEnds(effect, ending.get(effect) ?? [], schema).map((end) => ({ ...end, permission, what: `at the other end of "${effect.linkType}"` }));
    }
    const target = effect.type === 'updateObject' && effect.target.includes('.') ? objectAt(effect.target, context) : null;
    return target ? [{ type: target._type, id: target._id, permission, what: `at "${(effect as UpdateObjectEffect).target}"` }] : [];
  });
}

/** Every value that a manifest gives to a field, an event or a webhook. */
function valuesOf(manifest: ActionManifest): Value[] {
  const groups = manifest.effects.map((effect) => {
    switch (effect.type) {
      case 'updateObject': return effect.set;
      case 'createObject': case 'createLink': return effect.properties ?? {};
      case 'recordConsent': return { evidence: effect.evidence ?? null };
      default: return {};
    }
  });
  return [...groups, ...manifest.sideEffects.map(({ config }) => ('body' in config ? config.body : config.data ?? {}))].flatMap((group) => Object.values(group));
}

/** In the context of an action: its parameters that the caller left out. To rules and paths they are null. */
const LEFT_OUT = Symbol('left out');
type Context = Record<string, unknown> & { [LEFT_OUT]?: ReadonlySet<string> };

/** Whether a value is just a parameter that the caller left out: `params.x`, or `x`. */
function isLeftOut(expr: Value, context: Context): boolean {
  if (typeof expr !== 'string') return false;
  const [, name] = /^(?:params\.)?(\w+)$/.exec(expr) ?? [];
  return name !== undefined && (context[LEFT_OUT]?.has(name) ?? false);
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

/** Whose fault it is that an effect failed: of the values, of the state that the data is in, or ours. */
function failureOf(err: unknown): ErrorCategory {
  // What the action wants to change has gone.
  if (isPlatformError(err)) return err.category === 'not_found' ? 'conflict' : err.category;
  const code = String((err as { code?: unknown } | null)?.code ?? '');
  if (/^22[0-9A-Z]{3}$/.test(code)) return 'validation';
  return code === '23505' ? 'conflict' : 'system';
}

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
  new OpenFoundryError({ code: 'EFFECT_EXECUTION_ERROR', category: 'conflict', message });

const fieldsOf = (schema: ParsedSchema, type: string): readonly FieldDefinition[] =>
  [...schema.objectTypes, ...schema.linkTypes].find((t) => t.name === type)?.fields ?? [];
/** An object's stored fields, without the linked objects resolved into it for rules. */
function storedFields(schema: ParsedSchema, obj: OntologyObject): Record<string, unknown> {
  const links = new Set(fieldsOf(schema, obj._type)
    .filter((f) => f.directives.some((d) => d.kind === 'link')).map((f) => f.name));
  return Object.fromEntries(Object.entries(obj).filter(([name]) => !links.has(name)));
}

/** All of a new record but how the action ended. */
type NewAuditRecord = Omit<AuditRecord & { tenantId: string }, 'detail'>;

/**
 * What an action wrote, for the audit: one entry for each object and link, however often it wrote it.
 * It is taken from the writes and never from what was read before them, which another action may have
 * changed since.
 */
class Written {
  readonly changes = new Map<string, AuditChange>();
  readonly consent: NonNullable<AuditDetail['consent']> = [];

  object({ _type: type, _id: id, _version: after }: OntologyObject, fields: readonly string[], isNew = false): void {
    const known = this.changes.get(`object ${id}`);
    this.changes.set(`object ${id}`, {
      type, id, change: isNew ? 'created' : known?.change ?? 'updated', before: known ? known.before : isNew ? null : after - 1, after,
      fields: [...new Set([...(known?.fields ?? []), ...fields])],
    });
  }

  link(link: OntologyLink, change: 'created' | 'deleted', fields: readonly string[] = []): void {
    const isNew = change === 'created' || this.changes.has(`link ${link._id}`);
    this.changes.set(`link ${link._id}`, {
      type: link._type, id: link._id, change, before: isNew ? null : link._version, after: link._version + (change === 'deleted' ? 1 : 0), fields: [...fields],
      from: { type: link._fromType, id: link._fromId }, to: { type: link._toType, id: link._toId },
    });
  }
}

const withValue = (properties: Record<string, unknown>): string[] => Object.keys(properties).filter((name) => (properties[name] ?? null) !== null);

/** An effect whose values the schema does not allow. */
class EffectValidationError extends Error {
  constructor(readonly target: string, readonly failures: ValidationFailure[]) {
    super(failures.map((f) => f.message).join('; '));
  }
}

function assertWritable(schema: ParsedSchema, typeName: string, values: Record<string, unknown> | undefined): void {
  const failures = checkWritable(schema, typeName, Object.keys(values ?? {}));
  if (failures.length > 0) throw new EffectValidationError(typeName, failures);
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
    const actionId = newId();
    const actionType = manifest.action;
    const reqCtx = ctx.requestContext;

    // Find the action type definition in the schema
    const actionTypeDef = schema.actionTypes.find(
      (at) => at.name === actionType,
    );

    // ------------------------------------------------------------------
    // Step 1: VALIDATE — schema validation of params
    // ------------------------------------------------------------------
    if (typeof params !== 'object' || params === null || Array.isArray(params)) {
      return failResult(actionId, [{ code: 'INVALID_PARAM', message: 'The parameters must be an object', path: 'params' }]);
    }
    // What is checked here is what the rules and effects get, whatever the caller
    // does with its object meanwhile. It has no prototype, so that a parameter named
    // `constructor` is not there unless it was given.
    params = Object.assign(Object.create(null) as Record<string, unknown>, structuredClone(params));
    // Without its declaration nobody can tell what was left out, or which are objects.
    if (!actionTypeDef) return failResult(actionId, [{ code: 'UNKNOWN_ACTION', message: `There is no action type "${actionType}"` }]);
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
      await this.auditDenied(this.auditOf(actionId, actor, manifest, reqCtx), 'AUTHORIZATION_DENIED');
      return failResult(actionId, [
        {
          code: 'AUTHORIZATION_DENIED',
          message: reason,
        },
      ]);
    }

    // ------------------------------------------------------------------
    // Step 3: READ — the parameters, and all that the manifest reaches from them
    // ------------------------------------------------------------------
    // Everything is read here, once. What the later steps use is what was asked about.
    const reader = new ReadOnce(this.config.storage, reqCtx);
    const { resolved: resolvedVariables, missing } = await this.resolveParamObjects(
      actionTypeDef,
      params,
      schema,
      reader,
    );
    if (missing.length > 0) {
      return failResult(actionId, missing.map((name) => (
        { code: 'INVALID_PARAM', message: `Parameter "${name}" names an object that does not exist`, path: `params.${name}` }
      )));
    }
    resolvedVariables['actor'] = { id: actor.id, roles: actor.roles, type: actor.type };
    resolvedVariables['now'] = now();
    resolvedVariables['params'] = params;

    // Consent for the parameters first: whether something is allowed further on would tell where one that is withheld leads.
    const asked = new Set<string>();
    /** For the audit: what the action goes by, and what let the actor in for each whom it is about. */
    const used: AuditedObject[] = [];
    const consentTo = async (objects: readonly ConsentSubject[]): Promise<ActionResult | undefined> => {
      const open = objects.filter(({ type, id }) => !asked.has(`${type}:${id}`));
      for (const { type, id } of open) asked.add(`${type}:${id}`);
      const answer = await this.consentFor(open, schema, reader, actor, reqCtx);
      if ('used' in answer) {
        // Not with a spread: there can be more than a function takes.
        for (const one of answer.used) used.push(one);
        return undefined;
      }
      const { reason, object } = answer;
      // Whoever a stored reference names need not be there.
      const there = object && await reader.getAll(object.type, new Set([object.id])).catch(() => undefined);
      await this.auditDenied(this.auditOf(actionId, actor, manifest, reqCtx), 'CONSENT_DENIED', there && object, there ? [...used, { ...object!, withheld: true }] : used);
      return failResult(actionId, [{ code: 'CONSENT_DENIED', message: reason }]);
    };
    const objects = new Set(schema.objectTypes.map(({ name }) => name));
    // For the parameter itself, and not for whoever it is: what gets the action to the same person in another way asks them.
    const despiteRefusal = (field: FieldDefinition): boolean => field.directives.some((d) => d.kind === 'param' && d.despiteRefusal === true);
    const given = (despite: boolean): OntologyObject[] => actionTypeDef.fields.filter((field) => objects.has(field.type.name) && despiteRefusal(field) === despite)
      .flatMap(({ name }) => [resolvedVariables[name] as OntologyObject | OntologyObject[] | null | undefined].flat()).filter((o) => o != null);
    const excused = [...new Map(given(true).map((o) => [`${o._type}:${o._id}`, o])).values()];
    for (const type of new Set(excused.map((o) => o._type))) {
      const those = excused.filter((o) => o._type === type);
      const about = await this.config.security.subjects(actor, type, those.map((o) => o._id), reqCtx);
      // Somebody may consent, but the action did not go on for that.
      for (const object of those) used.push(usedOf(object, about.get(object._id)?.map(({ emergencyAccess: _access, ...person }) => ({ ...person, ground: 'despiteRefusal' }))));
    }
    const withheld = await consentTo(given(false).map((o) => ({ type: o._type, id: o._id })));
    if (withheld) return withheld;

    const reached = await this.followPaths(manifest, resolvedVariables, schema, reader);
    let ending: LinksToEnd;
    try {
      ending = await this.linksToEnd(manifest, resolvedVariables, reader);
    } catch (err) {
      logger.error({ err: loggable(err), actionId, action: manifest.action }, 'The links to delete could not be read');
      return failResult(actionId, [{ code: 'EFFECT_EXECUTION_ERROR', message: clientMessage(err) }], failureOf(err));
    }

    // The permission on what nobody gave to the action, but that it changes.
    for (const { permission, type, id, what } of changedUnasked(manifest, resolvedVariables, ending, schema)) {
      if (permission === 'none') continue;
      const allowed = permission !== undefined
        && (await this.config.security.checkObject?.(actor, permission, type, id, reqCtx))?.allowed === true;
      if (allowed) continue;
      const reason = `Actor ${actor.id} is not authorized to change the ${type} ${what}`;
      await this.auditDenied(this.auditOf(actionId, actor, manifest, reqCtx), 'AUTHORIZATION_DENIED', { type, id }, used);
      return failResult(actionId, [{ code: 'AUTHORIZATION_DENIED', message: reason }]);
    }

    // ------------------------------------------------------------------
    // Step 3b: CONSENT — of everybody whom any of that is about
    // ------------------------------------------------------------------
    const ends = [...ending].flatMap(([effect, links]) => otherEnds(effect, links, schema));
    const refused = await consentTo([...[...reached].map((o) => ({ type: o._type, id: o._id })), ...ends]);
    if (refused) return refused;

    // ------------------------------------------------------------------
    // Step 4: PRECONDITIONS
    // ------------------------------------------------------------------
    const rules = rulesOfAction(manifest, schema);
    for (const [i, rule] of rules.preconditions.entries()) {
      let holds: boolean;
      try {
        holds = await this.evaluateRule(rule, resolvedVariables, schema);
      } catch (err) {
        logger.warn({ rule: rule.id, err: loggable(err) }, 'Precondition could not be evaluated');
        const ours = isPlatformError(err);
        return failResult(actionId, [
          { code: 'PRECONDITION_EVAL_ERROR', message: ours ? clientMessage(err) : `Precondition cannot be checked: ${rule.expression}` },
        ], ours ? failureOf(err) : undefined);
      }
      if (!holds) {
        // What the pack says here tells something about the objects.
        await this.auditDenied(this.auditOf(actionId, actor, manifest, reqCtx), 'PRECONDITION_FAILED', undefined, used);
        return failResult(actionId, [{ code: 'PRECONDITION_FAILED', message: manifest.preconditions[i]!.error }]);
      }
    }

    // ------------------------------------------------------------------
    // Step 5: EXECUTE — apply effects in manifest order, single txn
    // ------------------------------------------------------------------
    // Capture effect context from resolved variables (spec Section 5.3).
    // Created objects are injected back into this context so subsequent
    // effects (e.g. createLink) can reference them by camelCase type name.
    const effectContext: Context = { ...resolvedVariables };
    const affectedObjects: AffectedObject[] = [];
    const beforeStates: Map<string, Record<string, unknown>> = new Map();
    const afterStates: Map<string, Record<string, unknown>> = new Map();
    const written = new Written();

    const txn = await this.config.storage.beginTransaction({ ...reqCtx, writtenBy: actionId });

    try {
      for (const effect of manifest.effects) {
        const condition = rules.conditions.get(effect);
        if (condition && !(await this.conditionHolds(condition, effectContext, schema))) continue;
        await this.executeEffect(
          effect,
          effectContext,
          txn,
          reqCtx,
          schema,
          affectedObjects,
          beforeStates,
          afterStates,
          ending,
          written,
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
        })), err.failures.every((f) => f.step === 'uniqueness') ? 'conflict' : 'validation');
      }
      const message = clientMessage(err);
      logger[message === ACTION_FAILED ? 'error' : 'warn']({ err: loggable(err), actionId, action: manifest.action }, 'Applying the effects failed; rolled back');
      return failResult(actionId, [{ code: 'EFFECT_EXECUTION_ERROR', message }], failureOf(err));
    }

    // ------------------------------------------------------------------
    // Step 6: SIDE-EFFECTS — execute inline with retry
    // ------------------------------------------------------------------
    for (const { name, type, object, config } of this.config.sideEffectHandler ? manifest.sideEffects : []) {
      const about = effectContext[object];
      let error: string | undefined = `"${object}" is no object of the action`;
      if (isObject(about)) {
        const subject = { action: manifest.action, object: { type: about._type, id: about._id } };
        try {
          ({ error } = await this.config.sideEffectHandler!.execute(name, type, this.withValues(config, effectContext, schema), subject));
        } catch (err) {
          // The action is done, whatever becomes of this.
          error = err instanceof Error ? err.message : String(err);
        }
      }
      if (error !== undefined) logger.error({ err: error, actionId, sideEffect: name }, 'Side effect failed');
    }

    // ------------------------------------------------------------------
    // Step 7: AUDIT — who, when, and which fields of what
    // Step 8: EMIT — publish CloudEvents for affected objects/links
    // ------------------------------------------------------------------
    // These run AFTER the transaction has committed. Failures here must not
    // cause the action to appear failed — the data is already persisted.
    try {
      if (this.config.auditWriter) {
        await this.config.auditWriter.write({
          ...this.auditOf(actionId, actor, manifest, reqCtx),
          changes: [...written.changes.values()],
          ...(used.length > 0 && { objects: used }),
          detail: { result: 'success', ...(written.consent.length > 0 && { consent: written.consent }) },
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
    actionTypeDef: ActionType,
    params: Record<string, unknown>,
    schema: ParsedSchema,
  ): ActionError[] {
    // A rule compares values of different types as different, so `consent: "false"`
    // sent as text counted as a yes. A misspelled name counted as left out. And an
    // object in place of an ID would decide what the preconditions see and which
    // stored object the effects write.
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
      }
      const value = params[field.name];
      if (Array.isArray(value) && value.length > MAX_LIST && schema.objectTypes.some((o) => o.name === field.type.name)) {
        errors.push({ code: 'INVALID_PARAM', message: `Parameter "${field.name}" can hold at most ${MAX_LIST} objects`, path: `params.${field.name}` });
      }
      if (Array.isArray(value) && value.includes(null) && schema.objectTypes.some((o) => o.name === field.type.name)) {
        errors.push({ code: 'INVALID_PARAM', message: `Parameter "${field.name}" is a list of objects, and none of them can be null`, path: `params.${field.name}` });
      }
      if (field.type.nonNull && Array.isArray(value) && value.length === 0 && schema.objectTypes.some((o) => o.name === field.type.name)) {
        errors.push({ code: 'INVALID_PARAM', message: `Parameter "${field.name}" needs at least one object`, path: `params.${field.name}` });
      }
    }
    return errors;
  }

  // ─── Step 4: Resolve param objects from SPI ───

  private async resolveParamObjects(
    actionTypeDef: ActionType,
    params: Record<string, unknown>,
    schema: ParsedSchema,
    reader: Reader,
  ): Promise<{ resolved: Context; missing: string[] }> {
    const leftOut = new Set<string>();
    const resolved: Context = { [LEFT_OUT]: leftOut };
    // An ID that leads nowhere is not the same as none: `bed == null` would hold.
    const missing: string[] = [];

    for (const field of actionTypeDef.fields) {
      const isParam = field.directives.some((d) => d.kind === 'param');
      if (!isParam) continue;

      const paramValue = params[field.name];
      if (paramValue === undefined || paramValue === null) {
        if (paramValue === undefined) leftOut.add(field.name);
        resolved[field.name] = null;
        continue;
      }

      // Check if this param type is an object type in the schema
      const isObjectType = schema.objectTypes.some(
        (ot) => ot.name === field.type.name,
      );

      if (isObjectType) {
        const objects: OntologyObject[] = [];
        for (const id of [paramValue].flat() as string[]) {
          const obj = await reader.getObject(field.type.name, id);
          if (obj) objects.push(obj);
          else if (!missing.includes(field.name)) missing.push(field.name);
        }
        resolved[field.name] = field.type.isList ? objects : objects[0] ?? null;
      } else {
        // Scalar param — pass through
        resolved[field.name] = paramValue;
      }
    }

    return { resolved, missing };
  }

  // ─── Step 3: What the manifest reaches ───

  /**
   * Follows every path of the manifest along its links, and puts what it finds into the
   * context: for "patient.currentBed" the bed of the patient. Nothing is followed again
   * later, so rules, values and effects see the links as they were before the action.
   * Gives every object that a path leads to or passes through, apart from the parameters themselves.
   */
  private async followPaths(manifest: ActionManifest, context: Context, schema: ParsedSchema, reader: Reader): Promise<Set<OntologyObject>> {
    const reached = new Set<OntologyObject>();
    const paths = new Set<string>();
    const { preconditions, conditions } = rulesOfAction(manifest, schema);
    for (const rule of [...preconditions, ...conditions.values()]) {
      for (const path of this.config.rules.pathsOf(rule.id)) paths.add(path.join('.'));
    }
    for (const effect of manifest.effects) if (effect.type === 'updateObject') paths.add(effect.target);
    for (const value of valuesOf(manifest)) if (typeof value === 'string' && !isText(value)) paths.add(value);

    for (const path of paths) {
      const [first, ...rest] = path.split('.');
      let current: unknown = context[first!];
      for (const name of rest) {
        if (typeof current !== 'object' || current === null) break;
        if (isObject(current) && !Object.hasOwn(current, name)) await this.followLink(current, name, schema, reader);
        // Of a list this can be one element, which was given as the list was.
        const isElement = Array.isArray(current);
        current = Object.hasOwn(current, name) ? (current as Record<string, unknown>)[name] : undefined;
        if (isObject(current) && !isElement) reached.add(current);
      }
    }
    return reached;
  }

  /** Puts the object that a link field leads to into the field, or null if there is no link. */
  private async followLink(object: OntologyObject, name: string, schema: ParsedSchema, reader: Reader): Promise<void> {
    const field = schema.objectTypes.find((t) => t.name === object._type)?.fields.find((f) => f.name === name);
    const link = field?.directives.find((d) => d.kind === 'link');
    // A list of links has no single target. Left out, so a rule that reads it is refused.
    if (!link || field!.type.isList) return;
    const outbound = link.direction === 'OUTBOUND';
    const { items: [found] } = await reader.getLinks(object._id, link.type, outbound ? 'outbound' : 'inbound');
    if (!found) {
      object[name] = null;
      return;
    }
    const target = await reader.getObject(field!.type.name, outbound ? found._toId : found._fromId);
    // One that cannot be read is left out as well.
    if (target) object[name] = target;
  }

  /** The links that each effect is to delete, as far as they are there before the action. */
  private async linksToEnd(manifest: ActionManifest, context: Context, reader: Reader): Promise<LinksToEnd> {
    const ending: LinksToEnd = new Map();
    for (const effect of manifest.effects) {
      if (effect.type !== 'deleteLink') continue;
      const { from, to } = effect.filter;
      // An end that the action creates has no links yet. One that is not given fails later.
      if ([from, to].some((end) => end !== undefined && !objectAt(end, context))) continue;
      ending.set(effect, await this.resolveDeleteLinkFilter(effect, context, reader));
    }
    return ending;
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
    ending: LinksToEnd,
    written: Written,
  ): Promise<void> {
    switch (effect.type) {
      case 'updateObject':
        await this.executeUpdateObject(effect, context, txn, reqCtx, affectedObjects, beforeStates, afterStates, schema, written);
        break;
      case 'createLink':
        await this.executeCreateLink(effect, context, txn, schema, affectedObjects, afterStates, written);
        break;
      case 'deleteLink':
        await this.executeDeleteLink(effect, context, txn, affectedObjects, beforeStates, afterStates, ending, written);
        break;
      case 'createObject':
        await this.executeCreateObject(effect, context, txn, reqCtx, schema, affectedObjects, afterStates, written);
        break;
      case 'recordConsent':
        await this.executeRecordConsent(effect, context, txn, reqCtx, schema, written);
        break;
    }
  }

  /**
   * Whether everybody whom these objects are about lets the action go on. If so, the objects with those people for the audit;
   * if not, why, and the person, or the record that a link makes one about them. Asked are those whom the objects named when
   * they were read, as that is what the action goes by.
   */
  private async consentFor(
    objects: readonly ConsentSubject[], schema: ParsedSchema, reader: ReadOnce, actor: ActionActor, reqCtx: RequestContext,
  ): Promise<{ used: AuditedObject[] } | { reason: string; object?: AuditedObject }> {
    const subjects = this.config.dataSubjects;
    const byType = (some: readonly ConsentSubject[]): [string, string[]][] => (
      [...new Set(some.map((o) => o.type))].map((type) => [type, [...new Set(some.filter((o) => o.type === type).map((o) => o.id))]])
    );
    const read: { object: OntologyObject; people: ConsentSubject[] }[] = [];
    for (const [type, ids] of byType(objects)) {
      const stored = await reader.getAll(type, new Set(ids));
      for (const object of stored ?? [undefined]) {
        const people = object && subjectsOf(schema, subjects, object);
        if (!people) return { reason: 'It cannot be told whose consent is needed' };
        read.push({ object, people });
      }
    }
    const { security } = this.config;
    const allowing = new Map<string, ReadonlyMap<string, readonly AuditedPerson[]>>();
    for (const [type, ids] of byType(read.flatMap(({ people }) => people))) {
      const those = await security.allowing(actor, type, ids, reqCtx);
      const id = ids.find((one) => !those.has(one));
      const { purpose } = subjects.get(type)!;
      if (id !== undefined) return { reason: `Consent denied for purpose ${purpose}`, object: { type, id, about: [{ type, id, purpose }] } };
      allowing.set(type, those);
    }
    const byLink = new Map<string, ReadonlyMap<string, readonly AuditedPerson[]>>();
    for (const [type, ids] of byType(objects)) {
      const those = await security.consentingByLink(actor, type, ids, reqCtx);
      const id = ids.find((one) => !those.has(one));
      // Who it is, only the database knows.
      if (id !== undefined) return { reason: 'Consent denied', object: { type, id } };
      byLink.set(type, those);
    }
    return { used: read.map(({ object, people }) => usedOf(object, people.flatMap(({ type, id }) => allowing.get(type)!.get(id)!), byLink.get(object._type)?.get(object._id))) };
  }

  /**
   * Record a consent decision via the ConsentManager. The subject is
   * somebody that the action has just created. Without a consent manager the action fails. The
   * record is part of the action's transaction when the consent store shares its database
   * (PostgreSQL); the in-memory store cannot roll back, so there it should be the last effect.
   */
  private async executeRecordConsent(
    effect: RecordConsentEffect,
    context: Record<string, unknown>,
    txn: Transaction,
    reqCtx: RequestContext,
    schema: ParsedSchema,
    written: Written,
  ): Promise<void> {
    // To go on would leave somebody as undecided who has just refused.
    if (!this.config.consentManager) throw effectError('recordConsent: there is nowhere to record it');
    const { subject, purpose, decision } = effect;
    const person = context[subject] as Partial<OntologyObject> | null | undefined;
    if (!person?._id || !person._type) throw effectError(`recordConsent: subject "${subject}" is no object`);
    const evidence = effect.evidence === undefined ? null : this.resolveExpression(effect.evidence, context, schema);
    if (evidence !== null && typeof evidence !== 'string') throw effectError(`recordConsent: the evidence "${effect.evidence}" is not a text`);
    await this.config.consentManager.recordConsent(
      { type: person._type, id: person._id },
      purpose,
      decision,
      evidence ?? undefined,
      reqCtx.tenantId,
      txn,
      (context['actor'] as ActionActor).id,
    );
    // The evidence stays with the consent.
    written.consent.push({ subjectType: person._type, subject: person._id, purpose, decision });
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
    written: Written,
  ): Promise<void> {
    // Resolve target to an object (supports dotted paths like "patient.currentBed")
    const target = objectAt(effect.target, context);
    if (!target) {
      throw effectError(`Target "${effect.target}" not found in context`);
    }

    if (schema) assertWritable(schema, target._type, effect.set);

    // Null empties a field. A parameter that was left out says nothing about it.
    const properties: Record<string, unknown> = {};
    for (const [key, expr] of Object.entries(effect.set)) {
      if (!isLeftOut(expr, context)) properties[key] = this.resolveExpression(expr, context, schema);
    }
    if (Object.keys(properties).length === 0) return;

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
        schema, target._type, merged, reqCtx, uniquenessSource(txn), this.config.rules,
        target._id, new Set(Object.keys(properties)),
      );
      if (failures.length > 0) throw new EffectValidationError(effect.target, failures);
    }

    const updated = await txn.updateObject(target._type, target._id, properties);
    written.object(updated, Object.keys(properties));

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
    written: Written,
  ): Promise<void> {
    const fromObj = objectAt(effect.from, context);
    const toObj = objectAt(effect.to, context);
    if (!fromObj) throw effectError(`createLink "from" param "${effect.from}" not found in context`);
    if (!toObj) throw effectError(`createLink "to" param "${effect.to}" not found in context`);

    assertWritable(schema, effect.linkType, effect.properties);
    const properties = this.newProperties(schema, effect.linkType, effect.properties, context);

    const { failures } = await validateLinkProperties(schema, effect.linkType, properties, this.config.rules);
    if (failures.length > 0) throw new EffectValidationError(effect.linkType, failures);

    const link = await txn.createLink(effect.linkType, fromObj._id, toObj._id, properties);
    written.link(link, 'created', withValue(properties));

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
    afterStates: ReadonlyMap<string, Record<string, unknown>>,
    ending: LinksToEnd,
    written: Written,
  ): Promise<void> {
    // Resolve filter to concrete link IDs (Section 5.3 deleteLink resolution)
    const matchingLinks = await this.resolveDeleteLinkFilter(
      effect,
      context,
      txn,
    );
    // Of any other link nobody has asked whether it may go.
    const asked = new Set(ending.get(effect)?.map((link) => link._id));
    if (matchingLinks.some(({ _id }) => !asked.has(_id) && !afterStates.has(`link:${effect.linkType}:${_id}`))) {
      throw effectError(`deleteLink ${effect.linkType}: the links changed while the action ran. Try again`);
    }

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
      written.link(link, 'deleted');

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
    written: Written,
  ): Promise<void> {
    assertWritable(schema, effect.objectType, effect.properties);
    const properties = this.newProperties(schema, effect.objectType, effect.properties, context);

    const { failures } = await validateObjectProperties(
      schema, effect.objectType, properties, reqCtx, uniquenessSource(txn), this.config.rules,
    );
    if (failures.length > 0) throw new EffectValidationError(effect.objectType, failures);

    const created = await txn.createObject(effect.objectType, properties);
    written.object(created, withValue(properties), true);

    // Inject created object into context so subsequent effects (e.g. createLink)
    // can reference it. Key is the camelCase form of the objectType name:
    //   "CorpusEntry" → "corpusEntry", "Instance" → "instance"
    const contextKey = createdName(effect.objectType);
    if (!(contextKey in context)) context[contextKey] = takeObject({ ...created });

    const objKey = `${effect.objectType}:${created._id}`;
    afterStates.set(objKey, { ...created });
    affectedObjects.push({
      type: effect.objectType,
      id: created._id,
      changeType: 'created',
    });
  }

  // ─── deleteLink filter resolution (Section 5.3) ───

  private async resolveDeleteLinkFilter(
    effect: DeleteLinkEffect,
    context: Record<string, unknown>,
    reader: Reader,
  ): Promise<OntologyLink[]> {
    // An end that is given has to lead to an object: without it the filter would match
    // the links of every other object as well.
    let fromId: string | undefined;
    let toId: string | undefined;

    if (effect.filter.from) {
      fromId = objectAt(effect.filter.from, context)?._id;
      if (!fromId) throw effectError(`deleteLink ${effect.linkType}: "from: ${effect.filter.from}" leads nowhere`);
    }

    if (effect.filter.to) {
      toId = objectAt(effect.filter.to, context)?._id;
      if (!toId) throw effectError(`deleteLink ${effect.linkType}: "to: ${effect.filter.to}" leads nowhere`);
    }

    // Query links from SPI, every page: getLinks returns one page (100 links
    // by default), and a link past it would otherwise be silently missed.
    const results: OntologyLink[] = [];

    if (fromId) {
      const links = await this.allLinks(reader, fromId, effect.linkType, 'outbound');
      for (const link of links) {
        if (toId && link._toId !== toId) continue;
        results.push(link);
      }
    } else if (toId) {
      const links = await this.allLinks(reader, toId, effect.linkType, 'inbound');
      for (const link of links) {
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

  /** What an event or webhook says, with its values worked out: `data` of the one, `body` of the other. */
  private withValues(config: SideEffect['config'], context: Record<string, unknown>, schema: ParsedSchema): Record<string, unknown> {
    const values = (group: Record<string, Value>) => (
      Object.fromEntries(Object.entries(group).map(([key, value]) => [key, this.resolveExpression(value, context, schema)]))
    );
    if ('body' in config) return { ...config, body: values(config.body) };
    return 'data' in config && config.data ? { ...config, data: values(config.data) } : { ...config };
  }

  private auditOf(actionId: string, actor: ActionActor, { action, pack }: ActionManifest, reqCtx: RequestContext): NewAuditRecord {
    return {
      id: actionId,
      timestamp: now(),
      traceId: reqCtx.traceId ?? actionId,
      tenantId: reqCtx.tenantId,
      actor: { type: actor.type, id: actor.id, roles: actor.roles, ip: actor.ip },
      operation: { type: 'action', actionType: action, actionId },
      ...(pack && { pack }),
    };
  }

  /**
   * Writes the audit record of a refused action, which ends before the step that audits what was
   * done. `object` is whom or what the refusal is about, if it was found in the tenant of the caller, and `objects` what the action had gone by until then.
   * If the record cannot be written, the action is refused all the same.
   */
  private async auditDenied(
    record: NewAuditRecord,
    code: 'AUTHORIZATION_DENIED' | 'CONSENT_DENIED' | 'PRECONDITION_FAILED',
    object?: { type: string; id: string },
    objects?: AuditedObject[],
  ): Promise<void> {
    if (!this.config.auditWriter) return;
    try {
      await this.config.auditWriter.write({
        ...record,
        operation: { ...record.operation, ...(object && { objectType: object.type, objectId: object.id }) },
        code,
        ...(objects?.length && { objects }),
        detail: { result: 'denied', ...(code === 'CONSENT_DENIED' && { consentDecision: 'denied' as const }) },
      });
    } catch (err) {
      logger.warn({ err: loggable(err), actionId: record.operation.actionId }, 'Failed to write denial audit record');
    }
  }

  /** Yes or no. Throws if there is no clear answer. */
  private evaluateRule(rule: Rule, context: Record<string, unknown>, schema: ParsedSchema): Promise<boolean> {
    const values = Object.fromEntries(Object.keys(rule.variables).filter((name) => Object.hasOwn(context, name)).map((name) => [name, context[name]]));
    const leftOut = (context as Context)[LEFT_OUT] ?? [];
    values['params'] = { ...values['params'] as Record<string, unknown>, ...Object.fromEntries([...leftOut].map((name) => [name, null])) };
    const facts = ruleFacts(schema, rule.types, values);
    return this.config.rules.evaluate(rule.id, facts.values, { unknown: facts.unknown });
  }

  /** Whether an effect's condition holds. One that cannot be evaluated fails the action. */
  private async conditionHolds(rule: Rule, context: Record<string, unknown>, schema: ParsedSchema): Promise<boolean> {
    try {
      return await this.evaluateRule(rule, context, schema);
    } catch (err) {
      logger.warn({ rule: rule.id, err: loggable(err) }, 'Condition could not be evaluated');
      if (isPlatformError(err)) throw err;
      throw effectError(`Condition cannot be checked: ${rule.expression}`);
    }
  }

  /** The values of a new object or link. A parameter that the caller left out leaves its field to `@default`. */
  private newProperties(
    schema: ParsedSchema, typeName: string, expressions: Record<string, Value> | undefined, context: Record<string, unknown>,
  ): Record<string, unknown> {
    const given: Record<string, unknown> = {};
    for (const [field, expr] of Object.entries(expressions ?? {})) {
      given[field] = isLeftOut(expr, context) ? undefined : this.resolveExpression(expr, context, schema);
    }
    const properties = withDefaults(schema, typeName, given);
    for (const field of Object.keys(given)) properties[field] ??= null;
    return properties;
  }

  /** The value that a manifest gives: itself, a text in quotes, or what a path leads to. */
  private resolveExpression(value: Value, context: Record<string, unknown>, schema: ParsedSchema): unknown {
    if (typeof value !== 'string') return value;
    if (isText(value)) return value.slice(1, -1);

    const parts = value.split('.');
    if (!Object.hasOwn(context, parts[0]!)) throw effectError(`"${value}" is not a name here. For a text write "'${value}'"`);

    let current: unknown = context;

    for (const part of parts) {
      if (current === null || current === undefined) return null;
      if (typeof current === 'object') {
        const next = Object.hasOwn(current, part) ? (current as Record<string, unknown>)[part] : undefined;
        current = isObject(current) && typeof next === 'string' && isReference(schema, current._type, part) ? new Reference(next) : next;
      } else {
        return null;
      }
    }

    // An object stands for its ID, as "patient" on a DischargeRecord does.
    if (isObject(current)) return current._id;
    if (current instanceof Reference) return current.id;
    if (Array.isArray(current)) return current.map((item: unknown) => (isObject(item) ? item._id : item));

    return current ?? null;
  }
}
