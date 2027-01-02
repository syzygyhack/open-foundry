/**
 * The OpenAPI 3.0 document of the REST API. documents.test.ts asks every route and holds
 * its answer to what is said here.
 */

import { pluralNames } from '@openfoundry/odl';
import type { ParsedSchema, ObjectType, ActionType, FieldDefinition } from '@openfoundry/odl';
import { ERROR_CATEGORIES, ERROR_CODES } from '@openfoundry/spi';
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from '../graphql/types.js';
import { ACTION_RESULT, jsonSchemaOf, parametersOf } from '../json-schema.js';
import { isPrimaryField, isVirtualField } from '../utils.js';

// ─── Parts ───

type Json = Record<string, unknown>;

const ref = (name: string): Json => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: Json): Json => ({ 'application/json': { schema } });
const answer = (description: string, schema: Json): Json => ({ description, content: json(schema) });
const object = (properties: Json, required = Object.keys(properties)): Json => ({ type: 'object', properties, ...(required.length > 0 ? { required } : {}) });
const list = (items: Json): Json => ({ type: 'array', items });
const nullable = (schema: Json): Json => ({ ...schema, nullable: true });

/** What every route can answer besides what it is for. */
const ALWAYS = {
  '401': { $ref: '#/components/responses/Unauthorized' },
  '429': { $ref: '#/components/responses/RateLimited' },
  '500': { $ref: '#/components/responses/Failed' },
};
const refusals = (reasons: Record<string, string>): Json =>
  Object.fromEntries(Object.entries(reasons).map(([status, description]) => [status, answer(description, ref('ErrorResponse'))]));

const PAGE = [
  {
    name: 'limit', in: 'query', schema: { type: 'integer', default: DEFAULT_PAGE_SIZE, minimum: 1, maximum: MAX_PAGE_SIZE },
    description: 'Page size; 0 or a value that is not a number means the default, a larger value the maximum.',
  },
  { name: 'offset', in: 'query', schema: { type: 'integer', default: 0, minimum: 0 } },
];
const ID = { name: 'id', in: 'path', required: true, schema: { type: 'string' } };
const page = (items: Json): Json => object({ data: list(items), pagination: ref('Pagination') });

/** The form of a field, which in 3.0 can only be null if its type stands beside, and an enum only if it has null itself. */
function component(field: FieldDefinition, schema: ParsedSchema, mayBeNull: boolean): Json {
  const orNull = mayBeNull && !field.type.isList ? [null] : [];
  const form = jsonSchemaOf(field, schema, (_name, values) => ({ type: 'string', enum: [...values, ...orNull] }));
  // JSON has no type here, so that null is a value of it.
  return mayBeNull && (field.type.name !== 'JSON' || field.type.isList) ? nullable(form) : form;
}

function objectSchema(obj: ObjectType, schema: ParsedSchema, more: Json = {}): Json {
  return object({
    // Every field is there. Any but the ID is null for who may not see it.
    ...Object.fromEntries(obj.fields.filter((f) => !isVirtualField(f)).map((f) => [f.name, component(f, schema, !isPrimaryField(f))])),
    _redactedFields: { ...nullable(list({ type: 'string' })), description: 'Fields that are null because the caller may not see them' },
    _consentRestricted: { type: 'boolean', description: 'Everything but the ID is null, as somebody has not consented' },
    ...more,
  });
}

// ─── Objects ───

function objectPaths(obj: ObjectType, schema: ParsedSchema): Json {
  const { Many, many } = pluralNames(obj);
  const base = `/api/v1/${many}`;
  const get = (operationId: string, summary: string, parameters: Json[], ok: Json, reasons: Record<string, string>): Json => ({
    get: { tags: [obj.name], summary, operationId, parameters, responses: { '200': ok, ...refusals(reasons), ...ALWAYS } },
  });
  const links = schema.linkTypes.filter((l) => l.from === obj.name || l.to === obj.name).map((l) => l.name);
  const ofOne = { '403': 'No permission for this object', '404': 'Not found' };

  return {
    [base]: get(`list${Many}`, `List ${obj.name} objects`, [
      ...PAGE,
      // A list and JSON have no plain value that could stand in an address.
      ...obj.fields.filter((f) => !isVirtualField(f) && !f.type.isList && f.type.name !== 'JSON' && f.type.name !== 'GeoPoint').map((f) => ({
        name: `filter[${f.name}]`, in: 'query', schema: jsonSchemaOf({ ...f, description: undefined }, schema), description: `Only those whose ${f.name} is this`,
      })),
    ], answer('Objects that the caller may see', page(ref(obj.name))), { '400': 'A filter that cannot be understood', '403': 'A filter on a field that is hidden from the caller' }),

    [`${base}/aggregate`]: {
      post: {
        tags: [obj.name], summary: `Count and sum ${obj.name} objects`, operationId: `aggregate${Many}`,
        requestBody: { required: true, content: json(ref('Aggregation')) },
        responses: {
          '200': answer('One group for each combination of the values of `groupBy`', object({ data: ref('AggregateResult') })),
          ...refusals({ '400': 'Something in it does not exist, or cannot be understood', '403': 'It names a field that is hidden from the caller' }), ...ALWAYS,
        },
      },
    },

    [`${base}/search`]: get(`search${Many}`, `Full-text search ${obj.name} objects`, [
      { name: 'q', in: 'query', required: true, schema: { type: 'string' }, description: 'Search query' },
      {
        name: 'fields', in: 'query', schema: { type: 'string' },
        description: 'Fields to search, comma-separated; the parameter may be repeated. '
          + 'Omitted or empty: the provider\'s default text fields, or, for a caller with field '
          + 'restrictions, that caller\'s visible String properties. Only separators (`,`) searches nothing. '
          + 'On PostgreSQL, a name that is not a text column of the type is a 400 VALIDATION_ERROR.',
      },
      ...PAGE,
    ], answer('Search results, best match first', page(object({ node: ref(obj.name), score: { type: 'number' } }))), { '400': 'Missing q, or a field that cannot be searched', '403': 'A named field is redacted for the caller' }),

    [`${base}/{id}`]: get(`get${obj.name}`, `Get ${obj.name} by ID`, [ID], answer(`${obj.name} object`, object({ data: ref(obj.name) })), ofOne),

    [`${base}/{id}/links/{linkType}`]: get(`get${obj.name}Links`, `Get the links of a ${obj.name}`, [
      ID,
      { name: 'linkType', in: 'path', required: true, schema: { type: 'string' }, description: links.length > 0 ? `One of ${links.join(', ')}` : `No link type has a ${obj.name} at an end` },
      { name: 'direction', in: 'query', schema: { type: 'string', enum: ['outbound', 'inbound'], default: 'outbound' }, description: `Outbound if the link type leads from ${obj.name}, inbound if it leads to it` },
      ...PAGE,
    ], answer('Links, not the objects that they lead to. A link to an object that the caller may not see is left out', page(ref('Link'))), { '400': 'No such direction', '403': 'No permission for this object', '404': 'No such link type' }),

    [`${base}/{id}/history`]: get(`get${obj.name}History`, `Get all versions of a ${obj.name}`, [ID], answer('Versions, oldest first', object({
      data: list(objectSchema(obj, schema, { _version: { type: 'integer' }, _updatedAt: { type: 'string', format: 'date-time' } })),
    })), ofOne),
  };
}

// ─── Actions ───

const actionResult = (description: string): Json => answer(description, ref('ActionResult'));
/** The action itself can say so, or what is around it. */
const failed = (description: string): Json => answer(description, { oneOf: [ref('ActionResult'), ref('ErrorResponse')] });

function actionPath(action: ActionType, schema: ParsedSchema): Json {
  const parameters = parametersOf(action);
  return {
    [`/api/v1/actions/${action.name}`]: {
      post: {
        tags: ['Actions'],
        summary: action.description ?? `Execute ${action.name}`,
        operationId: `execute${action.name}`,
        requestBody: {
          required: true,
          content: json(object(
            Object.fromEntries(parameters.map((f) => [f.name, component(f, schema, !f.type.nonNull)])),
            parameters.filter((f) => f.type.nonNull).map((f) => f.name),
          )),
        },
        responses: {
          '200': actionResult('Done'),
          '403': actionResult('Refused: no permission, or no consent'),
          '409': actionResult('Refused: the state of the data does not allow it'),
          '422': actionResult('Refused: a parameter or a value is wrong'),
          '400': failed('The body cannot be read'),
          ...ALWAYS,
          '500': failed('Not done, through a fault of the platform. Nothing was written'),
          '504': failed('Not done, as it took too long. Nothing was written'),
        },
      },
    },
  };
}

// ─── Saved sets, relationships and consent ───

function savedSetPaths(): Json {
  const body = (required: boolean): Json => ({ required: true, content: json(required ? { allOf: [ref('SavedSetInput')], required: ['name', 'objectType'] } : ref('SavedSetInput')) });
  const one = answer('The saved set', object({ data: ref('SavedSet') }));
  const none = { '404': 'There is none, or none that the caller may see' };
  const missing = { '403': 'It is public, and belongs to somebody else', ...none };
  const op = (operationId: string, summary: string, responses: Json, more: Json = {}): Json => ({ tags: ['Saved sets'], summary, operationId, ...more, responses: { ...responses, ...ALWAYS } });
  const byId = { parameters: [ID] };
  return {
    '/api/v1/object-sets': {
      get: op('listObjectSets', 'List saved sets: those of the caller and those that are public', { '200': answer('Saved sets', object({ data: list(ref('SavedSet')) })) },
        { parameters: [{ name: 'objectType', in: 'query', schema: { type: 'string' }, description: 'Only those of this type' }] }),
      post: op('createObjectSet', 'Save a set', { '201': one, ...refusals({ '400': 'It could not be run' }) }, { requestBody: body(true) }),
    },
    '/api/v1/object-sets/{id}': {
      get: op('getObjectSet', 'Get a saved set', { '200': one, ...refusals(none) }, byId),
      put: op('updateObjectSet', 'Change a saved set. What is left out stays; `objectType` cannot change', { '200': one, ...refusals({ '400': 'It could not be run', ...missing }) }, { ...byId, requestBody: body(false) }),
      delete: op('deleteObjectSet', 'Delete a saved set', { '204': { description: 'Deleted' }, ...refusals(missing) }, byId),
    },
    '/api/v1/object-sets/{id}/execute': {
      get: op('executeObjectSet', 'The objects of a saved set that the caller may see', {
        '200': answer('Objects of the type of the set', page({ type: 'object', additionalProperties: true })), ...refusals({ '400': 'It cannot be run', ...none, '403': 'It names a field that is hidden from the caller' }),
      }, { parameters: [ID, ...PAGE] }),
    },
    '/api/v1/object-sets/{id}/aggregate': {
      get: op('aggregateObjectSet', 'The aggregation of a saved set, over all objects that match', {
        '200': answer('Groups', object({ data: ref('AggregateResult') })), ...refusals({ '400': 'It has no aggregation, or one that cannot be run', ...none, '403': 'It names a field that is hidden from the caller' }),
      }, byId),
    },
  };
}

function governancePaths(): Json {
  const relationship = (operationId: string, summary: string, done: 'granted' | 'revoked'): Json => ({
    tags: ['Governance'], summary, operationId,
    requestBody: {
      required: true,
      content: json(object({
        user: { type: 'string', description: 'Subject user id (bare or `user:<id>`).' },
        relation: { type: 'string', description: 'A relation that can be given to a user, by the permission rules of the packs.' },
        objectType: { type: 'string', description: 'Object type (e.g. Patient, Ward).' },
        objectId: { type: 'string' },
      })),
    },
    responses: {
      '200': answer(`Relationship ${done}`, object({ data: object({ subject: { type: 'string' }, relation: { type: 'string' }, object: { type: 'string' }, [done]: { type: 'boolean' } }) })),
      ...refusals({ '400': 'Invalid/non-grantable relation or missing field', '403': 'Caller lacks a granter role', '404': 'No such object in the caller\'s tenant' }), ...ALWAYS,
    },
  });
  return {
    '/api/v1/relationships': {
      post: relationship('grantRelationship', 'Give a user a relation to an object', 'granted'),
      delete: relationship('revokeRelationship', 'Take a relation away', 'revoked'),
    },
    '/api/v1/consent': {
      post: {
        tags: ['Governance'],
        summary: 'Record a consent decision for a data subject',
        operationId: 'recordConsent',
        requestBody: {
          required: true,
          content: json(object({
            subject: { type: 'string', description: 'Consent subject id.' },
            subjectType: { type: 'string', description: 'The object type of the subject. Required if the packs name more than one under "dataSubjects".' },
            purpose: { type: 'string', description: 'One that the packs name; default is that of the type of the subject.' },
            decision: { type: 'string', enum: ['GRANT', 'DENY'] },
            evidence: { type: 'string' },
          }, ['subject', 'decision'])),
        },
        responses: {
          '200': answer('Consent recorded', object({ data: object({ subject: { type: 'string' }, purpose: { type: 'string' }, decision: { type: 'string', enum: ['GRANT', 'DENY'] }, recorded: { type: 'boolean' } }) })),
          ...refusals({ '400': 'Validation error (unknown purpose / missing or invalid decision / missing subject)', '403': 'Caller lacks a consent-recorder role', '404': 'The tenant has nobody with this ID' }), ...ALWAYS,
        },
      },
    },
    '/api/v1/emergency-access': {
      post: {
        tags: ['Governance'], operationId: 'openEmergencyAccess',
        summary: 'See somebody who refused, in an emergency: for an hour, their decision does not count for the caller',
        requestBody: {
          required: true,
          content: json(object({
            subject: { type: 'string', description: 'The ID of the person.' },
            subjectType: { type: 'string', description: 'The object type of the person. Required if the packs have emergency access to more than one.' },
            reason: { type: 'string', maxLength: 1000, description: 'Why. It is kept with the access.' },
          }, ['subject', 'reason'])),
        },
        responses: {
          '200': answer('Opened', object({ data: object({ id: { type: 'string' }, subjectType: { type: 'string' }, subject: { type: 'string' }, purpose: { type: 'string' }, expiresAt: { type: 'string', format: 'date-time' } }) })),
          ...refusals({ '400': 'Something is missing, or the packs have no emergency access to this type', '403': 'The caller lacks the permission that the pack names for it, or there is nobody with this ID' }), ...ALWAYS,
        },
      },
    },
    '/api/v1/emergency-access/{id}': {
      delete: {
        tags: ['Governance'], operationId: 'endEmergencyAccess', summary: 'End it before the hour is over: all that the caller has open to this person', parameters: [ID],
        responses: { '204': { description: 'Ended, or it had ended already' }, ...refusals({ '404': 'The caller has opened no such access' }), ...ALWAYS },
      },
    },
  };
}

// ─── Shared components ───

function sharedSchemas(): Json {
  const text = { type: 'string' };
  const time = { type: 'string', format: 'date-time' };
  const order = list(object({ field: text, direction: { type: 'string', enum: ['asc', 'desc'] } }));
  const filter = {
    type: 'object', additionalProperties: true,
    description: 'One of { field, operator, value }, { and: [...] }, { or: [...] } and { not: ... }. Operators: eq, neq, gt, gte, lt, lte, in, contains, startsWith, exists.',
  };
  const aggregation = object({
    fields: { ...list(object({ field: { ...text, description: 'A field, or `*` to count objects' }, fn: { ...text, description: 'COUNT, SUM, AVG, MIN or MAX' }, alias: text }, ['field', 'fn'])), minItems: 1 },
    groupBy: list(text), filter, orderBy: { ...order, description: 'By a field of `groupBy`, or an alias' }, limit: { type: 'integer' }, offset: { type: 'integer' },
  }, ['fields']);
  const set = {
    name: text, description: nullable(text), objectType: text, filter: nullable(filter), orderBy: nullable(order),
    limit: nullable({ type: 'integer', minimum: 1 }), aggregation: nullable(aggregation), isPublic: { type: 'boolean' },
  };
  return {
    Pagination: object({
      totalCount: nullable({ type: 'integer', description: 'Matches across all pages that the caller may see. Null if a list has more than 10,000 objects. For links it can be too low if there are more than 1,000' }),
      limit: { type: 'integer' }, offset: { type: 'integer' }, hasNextPage: { type: 'boolean' }, hasPreviousPage: { type: 'boolean' },
    }),
    Link: {
      ...object({ _id: text, _type: text, _fromType: text, _fromId: text, _toType: text, _toId: text, _version: { type: 'integer' }, _createdAt: time }),
      additionalProperties: true, description: 'With the fields of its type',
    },
    Aggregation: aggregation,
    AggregateResult: object({
      groups: list(object({ keys: { type: 'object', additionalProperties: true }, values: { type: 'object', additionalProperties: { anyOf: [{ type: 'number', nullable: true }, { type: 'string', description: 'Calculated from a Decimal' }] } } })),
      totalGroups: { type: 'integer' },
    }),
    SavedSetInput: object(set, []),
    SavedSet: object({ id: text, ...set, createdBy: text, createdAt: time, updatedAt: time }),
    ActionResult: object({ data: ACTION_RESULT }),
    ErrorResponse: object({
      error: object({
        code: { ...text, description: `One of ${Object.keys(ERROR_CODES).join(', ')}, or one that a storage provider adds` },
        category: { ...text, description: `One of ${ERROR_CATEGORIES.join(', ')}` },
        message: text, retryable: { type: 'boolean' }, details: { type: 'object', additionalProperties: true }, traceId: text, timestamp: time,
      }),
    }),
  };
}

// ─── Public API ───

/**
 * @param version - Version of the document (defaults to '1.0.0').
 *                  Dump CLIs pass the platform version from package.json.
 */
export function generateOpenApiSpec(schema: ParsedSchema, version = '1.0.0'): Record<string, unknown> {
  return {
    openapi: '3.0.3',
    info: {
      title: 'Open Foundry API',
      version,
      description: 'Auto-generated REST API for the Open Foundry ontology platform.',
      license: { name: 'Apache-2.0', url: 'https://www.apache.org/licenses/LICENSE-2.0' },
    },
    servers: [
      { url: '/', description: 'Current server' },
    ],
    paths: Object.assign({}, ...schema.objectTypes.map((obj) => objectPaths(obj, schema)), ...schema.actionTypes.map((action) => actionPath(action, schema)), savedSetPaths(), governancePaths()) as Json,
    components: {
      schemas: {
        ...Object.fromEntries(schema.objectTypes.map((obj) => [obj.name, objectSchema(obj, schema)])),
        ...Object.fromEntries(schema.enums.map((e) => [e.name, { type: 'string', enum: e.values.map((v) => v.name) }])),
        ...sharedSchemas(),
      },
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
      responses: {
        Unauthorized: answer('Authentication required', ref('ErrorResponse')),
        Failed: answer('A fault of the platform', ref('ErrorResponse')),
        RateLimited: {
          description: 'Rate limit exceeded',
          headers: { 'Retry-After': { schema: { type: 'integer' }, description: 'Seconds until the rate limit resets' } },
          content: json(ref('ErrorResponse')),
        },
      },
    },
    security: [{ bearerAuth: [] }],
  };
}
