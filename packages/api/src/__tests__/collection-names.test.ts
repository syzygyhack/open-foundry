/** A type has one plural, the declared one, and every part of the API uses it. */
import { parseOdl, generateGraphQLSchema } from '@openfoundry/odl';
import { buildSchema } from 'graphql';
import { describe, expect, it } from 'vitest';
import { generateResolvers } from '../graphql/resolver-generator.js';
import type { ApiDependencies } from '../graphql/types.js';
import { generateOpenApiSpec } from '../rest/openapi.js';
import { generateRestRoutes } from '../rest/route-generator.js';
import { generateAsyncApiSpec } from '../spec/asyncapi-generator.js';

const schema = parseOdl(`
extend schema @namespace(name: "test", version: "0.1.0")
type Facility @objectType { id: ID! @primary  name: String! }
type Staff @objectType(plural: "StaffMembers") { id: ID! @primary  name: String! }
type Book @objectType { id: ID! @primary  name: String! }
`);
const NAMES = ['facilities', 'staffMembers', 'books'];
const upperFirst = (name: string): string => name.charAt(0).toUpperCase() + name.slice(1);
const deps = { cdmEnabled: false } as unknown as ApiDependencies;

describe('the plural of a type', () => {
  const sdl = buildSchema(generateGraphQLSchema(schema, { cdm: false }));
  const { resolvers } = generateResolvers(schema, deps);
  const fields = (type: 'Query' | 'Subscription'): string[] => Object.keys(sdl.getType(type)!.toConfig() && (sdl.getType(type) as unknown as { getFields(): object }).getFields());

  it('names lists, searches and subscriptions in GraphQL', () => {
    expect(fields('Query')).toEqual(expect.arrayContaining(NAMES.flatMap((name) => [name, `search${upperFirst(name)}`])));
    expect(fields('Subscription').filter((name) => NAMES.some((many) => name === `${many}Changed`))).toHaveLength(3);
  });

  it('is the same for what answers', () => {
    for (const type of ['Query', 'Subscription'] as const) expect(Object.keys(resolvers[type]!).sort(), type).toEqual(fields(type).sort());
  });

  it('is the same in REST and in both documents', () => {
    const paths = new Set(generateRestRoutes(schema, deps).map(({ pattern }) => pattern.split('/')[3]));
    const documented = new Set(Object.keys(generateOpenApiSpec(schema)['paths'] as object).map((path) => path.split('/')[3]));
    for (const found of [paths, documented]) expect([...found].filter((name) => /^(facil|staff|book)/i.test(name!)).sort()).toEqual([...NAMES].sort());
    const channels = Object.keys((generateAsyncApiSpec(schema) as { channels: object }).channels);
    expect(channels).toEqual(expect.arrayContaining(NAMES.map((name) => `${name}Changed`)));
  });
});
