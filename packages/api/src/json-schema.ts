/** The form of a field in JSON, for the OpenAPI document and for the tools that agents are offered. */

import type { ActionType, FieldDefinition, ParsedSchema } from '@openfoundry/odl';

type JsonSchema = Record<string, unknown>;

const SCALARS: Readonly<Record<string, JsonSchema>> = {
  // An ID is a text without a form of its own: those of v0.4 are no UUIDs.
  ID: { type: 'string' },
  String: { type: 'string' },
  Int: { type: 'integer' },
  Float: { type: 'number' },
  Decimal: { type: 'string', pattern: '^-?(0|[1-9][0-9]{0,28})(\\.[0-9]{1,9})?$', description: 'An exact number, such as "10.50"' },
  Boolean: { type: 'boolean' },
  Date: { type: 'string', format: 'date' },
  DateTime: { type: 'string', format: 'date-time' },
  Duration: { type: 'string' },
  URI: { type: 'string', format: 'uri' },
  GeoPoint: { type: 'object', properties: { lat: { type: 'number' }, lon: { type: 'number' } }, required: ['lat', 'lon'] },
  JSON: {},
};

/** `enumSchema` can refer to an enum where it is described elsewhere. */
export function jsonSchemaOf(
  field: FieldDefinition, schema: ParsedSchema,
  enumSchema: (name: string, values: string[]) => JsonSchema = (_name, values) => ({ type: 'string', enum: values }),
): JsonSchema {
  const { name, isList } = field.type;
  const values = schema.enums.find((e) => e.name === name)?.values.map((v) => v.name);
  // What is left refers to an object, by its ID.
  const one = SCALARS[name] ?? (values ? enumSchema(name, values) : { type: 'string', description: `ID of a ${name}` });
  const form = isList ? { type: 'array', items: one } : one;
  return field.description ? { ...form, description: field.description } : { ...form };
}

export const parametersOf = (action: ActionType): FieldDefinition[] => action.fields.filter(({ directives }) => directives.some(({ kind }) => kind === 'param'));

/** What an action answers, as REST and GraphQL give it. */
export const ACTION_RESULT: JsonSchema = {
  type: 'object',
  properties: {
    success: { type: 'boolean' },
    actionId: { type: 'string' },
    errors: {
      type: 'array', nullable: true,
      items: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' }, path: { type: 'string' } }, required: ['code', 'message'] },
    },
    affectedObjects: {
      type: 'array',
      items: {
        type: 'object',
        properties: { typeName: { type: 'string' }, id: { type: 'string' }, changeType: { type: 'string', enum: ['CREATED', 'UPDATED', 'DELETED'] } },
        required: ['typeName', 'id', 'changeType'],
      },
    },
  },
  required: ['success', 'actionId', 'errors', 'affectedObjects'],
};
