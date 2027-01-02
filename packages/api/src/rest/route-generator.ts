/**
 * Auto-generated REST route factory (Section 8.2).
 *
 * Takes a ParsedSchema and ApiDependencies, produces REST route definitions.
 * Each ObjectType gets:
 *   GET  /api/v1/{plural}            — list with query params
 *   GET  /api/v1/{plural}/:id        — get by ID
 *   GET  /api/v1/{plural}/:id/links/:linkType — linked objects
 *   GET  /api/v1/{plural}/:id/history — version history
 *
 * Each ActionType gets:
 *   POST /api/v1/actions/{ActionName} — execute action
 *
 * All routes go through the same security pipeline (auth, authz, consent)
 * as the GraphQL layer. Error responses use the unified error model (Section 8.8).
 */

import { pluralNames } from '@openfoundry/odl';
import type { ParsedSchema, ObjectType, ActionType } from '@openfoundry/odl';
import type { AggregateQuery, FilterExpression, ObjectSetDefinition } from '@openfoundry/spi';
import { OpenFoundryError } from '@openfoundry/spi';
import type { ActionActor, ActionContext, ActionResult } from '@openfoundry/actions';
import type { ApiDependencies, ResolverContext } from '../graphql/types.js';
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from '../graphql/types.js';
import type { Reads } from '../reads/index.js';
import { lowerCased, readsFor, toJson } from '../reads/index.js';
import type { RestRequest, RestResponse, RestRoute } from './types.js';
import { createRestErrorResponse, mapErrorToHttpStatus, wrapErrorToRest } from './errors.js';
import { checkSavedSet, changeSavedSet, isGiven, limitedTo } from '../object-sets.js';

// ─── Helpers ───

/**
 * Parse REST query params into a FilterExpression.
 * Supports filter[field]=value format for simple equality filters.
 */
function parseQueryFilter(
  query: Record<string, unknown>,
  { fields }: ObjectType,
): FilterExpression | undefined {
  const predicates: FilterExpression[] = [];

  const refuse = (message: string): never => {
    throw new OpenFoundryError({ code: 'INVALID_FILTER', category: 'validation', message });
  };
  const read = (field: string, text: string): unknown => {
    const type = fields.find(({ name }) => name === field)?.type.name;
    if (type === 'Boolean') return text === 'true' || (text === 'false' ? false : refuse(`filter[${field}] takes true or false.`));
    if (type !== 'Int' && type !== 'Float') return text;
    const number = /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(text) ? Number(text) : NaN;
    if (!(type === 'Int' ? number === (number | 0) : Number.isFinite(number))) refuse(`filter[${field}] takes a ${type === 'Int' ? 'whole ' : ''}number.`);
    return number;
  };
  const addPredicate = (field: string, value: unknown): void => {
    if (typeof value !== 'string') return refuse(`filter[${field}] takes one value, which the field must be equal to.`);
    predicates.push({ field, operator: 'eq', value: read(field, value) });
  };

  // Express's default (qs) query parser turns `filter[specialty]=x` into a
  // nested object: req.query.filter = { specialty: 'x' }. Handle that form...
  const nested = query['filter'];
  if (nested !== undefined && (typeof nested !== 'object' || nested === null || Array.isArray(nested))) refuse('A filter names its field: filter[name]=value.');
  if (nested) {
    for (const [fieldName, value] of Object.entries(nested as Record<string, unknown>)) {
      addPredicate(fieldName, value);
    }
  }

  // ...and the flat form `filter[specialty]` as a literal key (simple parsers).
  for (const [key, value] of Object.entries(query)) {
    if (value == null || !key.startsWith('filter[')) continue;
    const field = /^filter\[(\w+)\]$/.exec(key)?.[1];
    if (field === undefined) refuse(`"${key}" is not a filter. It is written filter[name]=value.`);
    else addPredicate(field, value);
  }

  if (predicates.length === 0) return undefined;
  if (predicates.length === 1) return predicates[0];
  return { and: predicates };
}

/**
 * Parse pagination from query params.
 */
function parsePagination(query: Record<string, string | string[] | undefined>): { offset: number; limit: number } {
  const limitStr = typeof query['limit'] === 'string' ? query['limit'] : undefined;
  const offsetStr = typeof query['offset'] === 'string' ? query['offset'] : undefined;

  const limit = Math.max(0, Math.min(
    limitStr ? parseInt(limitStr, 10) || DEFAULT_PAGE_SIZE : DEFAULT_PAGE_SIZE,
    MAX_PAGE_SIZE,
  ));
  const offset = Math.max(0, offsetStr ? parseInt(offsetStr, 10) || 0 : 0);

  return { offset, limit };
}

// ─── Public API ───

/**
 * Generate REST route definitions from ParsedSchema and dependencies.
 */
export function generateRestRoutes(
  schema: ParsedSchema,
  deps: ApiDependencies,
): RestRoute[] {
  const routes: RestRoute[] = [];

  for (const obj of schema.objectTypes) {
    routes.push(...generateObjectRoutes(obj, deps));
  }

  for (const action of schema.actionTypes) {
    routes.push(generateActionRoute(action, schema, deps));
  }

  // Object Set routes
  routes.push(...generateObjectSetRoutes(schema, deps));

  return routes;
}

// ─── Object routes ───

function generateObjectRoutes(
  obj: ObjectType,
  deps: ApiDependencies,
): RestRoute[] {
  const { many: plural } = pluralNames(obj);

  // Route order matters for Express: static path segments must come before
  // parameterized segments (e.g., /search before /:id) to avoid shadowing.
  return [
    generateListRoute(obj, plural, deps),
    generateAggregateRoute(obj, plural, deps),
    generateSearchRoute(obj, plural, deps),
    generateGetByIdRoute(obj, plural, deps),
    generateLinksRoute(obj, plural, deps),
    generateHistoryRoute(obj, plural, deps),
  ];
}

type Handler = (req: RestRequest, ctx: ResolverContext, reads: Reads) => Promise<RestResponse>;

function route(deps: ApiDependencies, method: RestRoute['method'], pattern: string, handler: Handler): RestRoute {
  return {
    method,
    pattern,
    handler: async (req, ctx) => {
      try {
        return await handler(req, ctx, readsFor(deps, ctx));
      } catch (err) {
        return wrapErrorToRest(err, ctx.requestContext.traceId);
      }
    },
  };
}

function refuse(code: 'FORBIDDEN' | 'OBJECT_NOT_FOUND', message: string): never {
  throw new OpenFoundryError({ code, category: code === 'FORBIDDEN' ? 'authorization' : 'not_found', message });
}

/** A page as it is sent. */
function pageToRest(data: unknown[], { total, more }: { total: number | null; more: boolean }, { offset, limit }: { offset: number; limit: number }): RestResponse {
  return { status: 200, body: { data, pagination: { totalCount: total, limit, offset, hasNextPage: more, hasPreviousPage: offset > 0 } } };
}

/** GET /api/v1/{plural} — list with query params for filtering and pagination. */
function generateListRoute(obj: ObjectType, plural: string, deps: ApiDependencies): RestRoute {
  return route(deps, 'GET', `/api/v1/${plural}`, async ({ query }, _ctx, reads) => {
    const range = parsePagination(query);
    const page = await reads.list(obj.name, { filter: parseQueryFilter(query, obj), ...range });
    return pageToRest(page.items.map((item) => toJson(obj, item)), page, range);
  });
}

/** GET /api/v1/{plural}/:id — get single object by ID. */
function generateGetByIdRoute(obj: ObjectType, plural: string, deps: ApiDependencies): RestRoute {
  return route(deps, 'GET', `/api/v1/${plural}/:id`, async ({ params }, _ctx, reads) => {
    const id = params['id']!;
    const found = await reads.get(obj.name, id);
    if (found.is === 'denied') return refuse('FORBIDDEN', `Access denied to ${obj.name} ${id}`);
    if (found.is === 'missing') return refuse('OBJECT_NOT_FOUND', `${obj.name} ${id} not found`);
    return { status: 200, body: { data: toJson(obj, found) } };
  });
}

/** GET /api/v1/{plural}/:id/links/:linkType — links of an object. */
function generateLinksRoute(obj: ObjectType, plural: string, deps: ApiDependencies): RestRoute {
  return route(deps, 'GET', `/api/v1/${plural}/:id/links/:linkType`, async ({ params, query }, _ctx, reads) => {
    const id = params['id']!;
    const direction = query['direction'] ?? 'outbound';
    if (direction !== 'outbound' && direction !== 'inbound') {
      throw new OpenFoundryError({ code: 'INVALID_ARGUMENT', category: 'validation', message: '"direction" is "outbound" or "inbound".' });
    }
    const range = parsePagination(query);
    const found = await reads.links(obj.name, id, params['linkType']!, direction, range);
    if (found.is === 'denied') return refuse('FORBIDDEN', `Access denied to ${plural} ${id}`);
    return pageToRest(found.items, found, range);
  });
}

/** GET /api/v1/{plural}/:id/history — version history. */
function generateHistoryRoute(obj: ObjectType, plural: string, deps: ApiDependencies): RestRoute {
  return route(deps, 'GET', `/api/v1/${plural}/:id/history`, async ({ params }, _ctx, reads) => {
    const id = params['id']!;
    const found = await reads.versions(obj.name, id);
    if (found.is === 'denied') return refuse('FORBIDDEN', `Access denied to ${obj.name} ${id}`);
    if (found.is === 'missing') return refuse('OBJECT_NOT_FOUND', `${obj.name} ${id} not found`);
    const data = found.versions.map((version) => ({ ...toJson(obj, version), _version: version.object._version, _updatedAt: version.object._updatedAt }));
    return { status: 200, body: { data } };
  });
}

/** POST /api/v1/{plural}/aggregate — aggregate query. */
function generateAggregateRoute(obj: ObjectType, plural: string, deps: ApiDependencies): RestRoute {
  return route(deps, 'POST', `/api/v1/${plural}/aggregate`, async (req, _ctx, reads) => {
    const { fields, groupBy, filter, orderBy, limit, offset } = (req.body ?? {}) as AggregateQuery;
    return { status: 200, body: { data: await reads.aggregate(obj.name, { fields: lowerCased(fields), groupBy, filter, orderBy, limit, offset }) } };
  });
}

/** GET /api/v1/{plural}/search?q=term&fields=f1,f2&limit=20&offset=0 — full-text search. */
function generateSearchRoute(obj: ObjectType, plural: string, deps: ApiDependencies): RestRoute {
  return route(deps, 'GET', `/api/v1/${plural}/search`, async ({ query }, _ctx, reads) => {
    const q = typeof query['q'] === 'string' ? query['q'] : '';
    if (q.trim().length === 0) {
      throw new OpenFoundryError({ code: 'MISSING_QUERY', category: 'validation', message: 'The "q" query parameter is required for search' });
    }
    // Fields: comma-separated, in one `fields` parameter or several. An empty `fields=` names none.
    const given = query['fields'] === undefined ? [] : [query['fields']].flat();
    const fields = given.some((some) => some.length > 0)
      ? given.flatMap((some) => some.split(',')).map((f) => f.trim()).filter((f) => f.length > 0)
      : undefined;
    const range = parsePagination(query);
    const page = await reads.search(obj.name, { query: q, fields, ...range });
    return pageToRest(page.items.map((item) => ({ node: toJson(obj, item), score: item.score })), page, range);
  });
}

// ─── Action routes ───

/** 200, or by the reason: 403 permission or consent, 409 the state does not allow it, 422 the input is wrong. */
export function actionStatus({ success, failure }: Pick<ActionResult, 'success' | 'failure'>): number {
  if (success) return 200;
  return failure === undefined || failure === 'validation' ? 422 : mapErrorToHttpStatus(failure);
}

/**
 * POST /api/v1/actions/{ActionName} — execute action.
 */
function generateActionRoute(
  action: ActionType,
  schema: ParsedSchema,
  deps: ApiDependencies,
): RestRoute {
  return {
    method: 'POST',
    pattern: `/api/v1/actions/${action.name}`,
    handler: async (req: RestRequest, ctx: ResolverContext): Promise<RestResponse> => {
      try {
        const { user, requestContext } = ctx;
        const input = (req.body ?? {}) as Record<string, unknown>;

        const actor: ActionActor = {
          id: user.id,
          type: 'user',
          roles: user.roles,
        };

        const actionCtx: ActionContext = { requestContext };

        // Resolve manifest from registry — fail closed if not found
        const manifest = deps.manifestRegistry?.get(action.name);
        if (!manifest) {
          return createRestErrorResponse({
            code: 'MANIFEST_NOT_FOUND',
            category: 'not_found',
            message: `No manifest registered for action "${action.name}"`,
            retryable: false,
            traceId: requestContext.traceId,
          });
        }

        const result = await deps.actionExecutor.execute(
          manifest,
          input,
          actor,
          actionCtx,
          schema,
        );

        return {
          status: actionStatus(result),
          body: {
            data: {
              success: result.success,
              actionId: result.actionId,
              errors: result.errors.length > 0 ? result.errors : null,
              affectedObjects: result.affectedObjects.map(o => ({
                typeName: o.type,
                id: o.id,
                changeType: o.changeType.toUpperCase(),
              })),
            },
          },
        };
      } catch (err) {
        return wrapErrorToRest(err, ctx.requestContext.traceId);
      }
    },
  };
}

// ─── Object Set routes ───

function objectSetToRest(def: ObjectSetDefinition): Record<string, unknown> {
  return {
    id: def.id,
    name: def.name,
    description: def.description ?? null,
    objectType: def.objectType,
    filter: def.filter ?? null,
    orderBy: def.orderBy ?? null,
    limit: def.limit ?? null,
    aggregation: def.aggregation ?? null,
    isPublic: def.isPublic,
    createdBy: def.createdBy,
    createdAt: def.createdAt,
    updatedAt: def.updatedAt,
  };
}

function generateObjectSetRoutes(schema: ParsedSchema, deps: ApiDependencies): RestRoute[] {
  return [
    // GET /api/v1/object-sets — list
    {
      method: 'GET',
      pattern: '/api/v1/object-sets',
      handler: async (req: RestRequest, ctx: ResolverContext): Promise<RestResponse> => {
        try {
          if (!deps.objectSetManager) {
            return { status: 200, body: { data: [] } };
          }
          const objectType = typeof req.query['objectType'] === 'string' ? req.query['objectType'] : undefined;
          const defs = await deps.objectSetManager.list(objectType, ctx.requestContext);
          return { status: 200, body: { data: defs.map(objectSetToRest) } };
        } catch (err) {
          return wrapErrorToRest(err, ctx.requestContext.traceId);
        }
      },
    },
    // GET /api/v1/object-sets/:id — get
    {
      method: 'GET',
      pattern: '/api/v1/object-sets/:id',
      handler: async (req: RestRequest, ctx: ResolverContext): Promise<RestResponse> => {
        try {
          if (!deps.objectSetManager) {
            return createRestErrorResponse({
              code: 'NOT_CONFIGURED',
              category: 'system',
              message: 'Object set manager is not configured',
              retryable: false,
              traceId: ctx.requestContext.traceId,
            });
          }
          const id = req.params['id']!;
          const def = await deps.objectSetManager.get(id, ctx.requestContext);
          if (!def) {
            return createRestErrorResponse({
              code: 'OBJECT_SET_NOT_FOUND',
              category: 'not_found',
              message: `Object set ${id} not found`,
              retryable: false,
              traceId: ctx.requestContext.traceId,
            });
          }
          return { status: 200, body: { data: objectSetToRest(def) } };
        } catch (err) {
          return wrapErrorToRest(err, ctx.requestContext.traceId);
        }
      },
    },
    // POST /api/v1/object-sets — create
    {
      method: 'POST',
      pattern: '/api/v1/object-sets',
      handler: async (req: RestRequest, ctx: ResolverContext): Promise<RestResponse> => {
        try {
          if (!deps.objectSetManager) {
            return createRestErrorResponse({
              code: 'NOT_CONFIGURED',
              category: 'system',
              message: 'Object set manager is not configured',
              retryable: false,
              traceId: ctx.requestContext.traceId,
            });
          }
          const body = (req.body ?? {}) as Record<string, unknown>;
          checkSavedSet(schema, body);
          const def = await deps.objectSetManager.create(
            {
              name: body['name'] as string,
              description: body['description'] as string | undefined,
              objectType: body['objectType'] as string,
              filter: body['filter'] as FilterExpression | undefined,
              orderBy: body['orderBy'] as { field: string; direction: 'asc' | 'desc' }[] | undefined,
              limit: (body['limit'] ?? undefined) as number | undefined,
              aggregation: body['aggregation'] as AggregateQuery | undefined,
              isPublic: (body['isPublic'] as boolean) ?? false,
              createdBy: ctx.user.id,
              tenantId: ctx.requestContext.tenantId,
            },
            ctx.requestContext,
          );
          return { status: 201, body: { data: objectSetToRest(def) } };
        } catch (err) {
          return wrapErrorToRest(err, ctx.requestContext.traceId);
        }
      },
    },
    // PUT /api/v1/object-sets/:id — update
    {
      method: 'PUT',
      pattern: '/api/v1/object-sets/:id',
      handler: async (req: RestRequest, ctx: ResolverContext): Promise<RestResponse> => {
        try {
          if (!deps.objectSetManager) {
            return createRestErrorResponse({
              code: 'NOT_CONFIGURED',
              category: 'system',
              message: 'Object set manager is not configured',
              retryable: false,
              traceId: ctx.requestContext.traceId,
            });
          }
          const id = req.params['id']!;
          const body = (req.body ?? {}) as Record<string, unknown>;
          const ALLOWED_UPDATE_FIELDS = new Set(['name', 'description', 'filter', 'orderBy', 'limit', 'aggregation', 'isPublic']);
          const updates: Record<string, unknown> = {};
          for (const [key, value] of Object.entries(body)) {
            if (value !== undefined && ALLOWED_UPDATE_FIELDS.has(key)) {
              updates[key] = value;
            }
          }
          const def = await changeSavedSet(schema, deps.objectSetManager, id, updates, ctx.requestContext);
          return { status: 200, body: { data: objectSetToRest(def) } };
        } catch (err) {
          return wrapErrorToRest(err, ctx.requestContext.traceId);
        }
      },
    },
    // DELETE /api/v1/object-sets/:id — delete
    {
      method: 'DELETE',
      pattern: '/api/v1/object-sets/:id',
      handler: async (req: RestRequest, ctx: ResolverContext): Promise<RestResponse> => {
        try {
          if (!deps.objectSetManager) {
            return createRestErrorResponse({
              code: 'NOT_CONFIGURED',
              category: 'system',
              message: 'Object set manager is not configured',
              retryable: false,
              traceId: ctx.requestContext.traceId,
            });
          }
          const id = req.params['id']!;
          await deps.objectSetManager.delete(id, ctx.requestContext);
          return { status: 204, body: {} };
        } catch (err) {
          return wrapErrorToRest(err, ctx.requestContext.traceId);
        }
      },
    },
    // GET /api/v1/object-sets/:id/execute?limit=&offset= — run saved query
    {
      method: 'GET',
      pattern: '/api/v1/object-sets/:id/execute',
      handler: async (req: RestRequest, ctx: ResolverContext): Promise<RestResponse> => {
        try {
          if (!deps.objectSetManager) {
            return createRestErrorResponse({
              code: 'NOT_CONFIGURED',
              category: 'system',
              message: 'Object set manager is not configured',
              retryable: false,
              traceId: ctx.requestContext.traceId,
            });
          }
          const id = req.params['id']!;

          // Look up the object set to determine the objectType for auth
          const def = await deps.objectSetManager.get(id, ctx.requestContext);
          if (!def) {
            return createRestErrorResponse({
              code: 'OBJECT_SET_NOT_FOUND',
              category: 'not_found',
              message: `Object set ${id} not found`,
              retryable: false,
              traceId: ctx.requestContext.traceId,
            });
          }

          // Validate schema type before querying storage — fail closed if unknown
          const obj = schema.objectTypes.find((o) => o.name === def.objectType);
          if (!obj) {
            return createRestErrorResponse({
              code: 'TYPE_NOT_FOUND',
              category: 'not_found',
              message: `Object type "${def.objectType}" not found in schema`,
              retryable: false,
              traceId: ctx.requestContext.traceId,
            });
          }

          const { offset, limit: pageSize } = parsePagination(req.query);
          const { limit, cut } = limitedTo(def.limit, offset, pageSize);
          const page = await readsFor(deps, ctx).list(obj.name, { filter: def.filter, orderBy: def.orderBy, offset, limit });
          const { totalCount: total, hasNextPage: more } = cut(page.total, page.more);
          return pageToRest(page.items.map((item) => toJson(obj, item)), { total, more }, { offset, limit: pageSize });
        } catch (err) {
          return wrapErrorToRest(err, ctx.requestContext.traceId);
        }
      },
    },
    // GET /api/v1/object-sets/:id/aggregate — run saved aggregation
    {
      method: 'GET',
      pattern: '/api/v1/object-sets/:id/aggregate',
      handler: async (req: RestRequest, ctx: ResolverContext): Promise<RestResponse> => {
        try {
          if (!deps.objectSetManager) {
            return createRestErrorResponse({
              code: 'NOT_CONFIGURED',
              category: 'system',
              message: 'Object set manager is not configured',
              retryable: false,
              traceId: ctx.requestContext.traceId,
            });
          }
          const id = req.params['id']!;

          // Look up the object set for auth scoping
          const def = await deps.objectSetManager.get(id, ctx.requestContext);
          if (!def) {
            return createRestErrorResponse({
              code: 'OBJECT_SET_NOT_FOUND',
              category: 'not_found',
              message: `Object set ${id} not found`,
              retryable: false,
              traceId: ctx.requestContext.traceId,
            });
          }
          if (!def.aggregation) {
            return createRestErrorResponse({
              code: 'INVALID_OPERATION',
              category: 'validation',
              message: `Object set ${id} has no aggregation defined`,
              retryable: false,
              traceId: ctx.requestContext.traceId,
            });
          }

          // Both the filter of the set and that of its aggregation hold.
          const filters = [def.filter, def.aggregation.filter].filter(isGiven);
          const filter = filters.length > 1 ? { and: filters } : filters[0];
          return { status: 200, body: { data: await readsFor(deps, ctx).aggregate(def.objectType, { ...def.aggregation, filter }) } };
        } catch (err) {
          return wrapErrorToRest(err, ctx.requestContext.traceId);
        }
      },
    },
  ];
}
