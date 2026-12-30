/**
 * Queries and mutations sent over the WebSocket used to skip the rate limit,
 * the complexity limits and the production ban on introspection.
 */
import { describe, expect, it } from 'vitest';
import { buildSchema } from 'graphql';
import { QueryComplexityAnalyzer, SlidingWindowRateLimiter } from '../governance/index.js';
import { createOperationGuard } from '../subscriptions/operation-guard.js';

const schema = buildSchema('type Query { a: Node } type Node { a: Node  b: String }');
const user = { id: 'u1', tenantId: 't1' };
const guard = (isDev = false, maxRequests = 100) => createOperationGuard({
  schema, isDev, analyzer: new QueryComplexityAnalyzer(),
  rateLimiter: new SlidingWindowRateLimiter({ principal: { windowMs: 60_000, maxRequests } }),
});
const codes = (errors: Awaited<ReturnType<ReturnType<typeof guard>>>) => errors?.map((e) => e.extensions['code']);

describe('limits on operations over the WebSocket', () => {
  it('lets an ordinary query through', async () => {
    expect(await guard()(user, '{ a { b } }')).toBeUndefined();
  });

  it('refuses a query that is too wide or too deep', async () => {
    const wide = `{ ${Array.from({ length: 60 }, (_, i) => `f${i}: a { b }`).join(' ')} }`;
    const deep = `{ ${'a { '.repeat(12)} b ${'} '.repeat(12)} }`;
    expect(codes(await guard()(user, wide))).toEqual(['QUERY_TOO_COMPLEX']);
    expect(codes(await guard()(user, deep))).toEqual(['QUERY_TOO_COMPLEX']);
  });

  it('counts operations against the caller\'s rate limit, refused ones too', async () => {
    const check = guard(false, 2);
    expect(await check(user, '{ a { b } }')).toBeUndefined();
    expect(await check(user, '{ nope }')).toHaveLength(1);
    const refused = await check(user, '{ a { b } }');
    expect(codes(refused)).toEqual(['RATE_LIMITED']);
    expect(refused![0]!.extensions).toMatchObject({ retryAfter: expect.any(Number), openfoundry: { category: 'rate_limit', retryable: true, traceId: expect.any(String) } });
    expect(await check({ id: 'u2', tenantId: 't1' }, '{ a { b } }')).toBeUndefined();
  });

  it('refuses introspection in production only', async () => {
    const introspect = '{ __schema { types { name } } }';
    expect(await guard(false)(user, introspect)).not.toBeUndefined();
    expect(await guard(true)(user, introspect)).toBeUndefined();
  });

  it('reports a malformed query, and one whose fragments form a cycle', async () => {
    expect(await guard()(user, '{ a {')).toHaveLength(1);
    expect(await guard()(user, '{ a { ...F } } fragment F on Node { a { ...F } }')).not.toBeUndefined();
  });
});
