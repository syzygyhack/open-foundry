/**
 * The limits HTTP applies to a GraphQL operation, for the WebSocket transport.
 *
 * graphql-ws runs queries and mutations as well as subscriptions, against the
 * schema directly: Apollo's plugins, its introspection switch and the rate
 * limit in the HTTP handler never see them.
 */

import { GraphQLError, NoSchemaIntrospectionCustomRule, parse, specifiedRules, validate } from 'graphql';
import type { DocumentNode, GraphQLSchema } from 'graphql';
import { createOpenFoundryError } from '../graphql/errors.js';
import type { QueryComplexityAnalyzer, RateLimiter } from '../governance/index.js';

export interface OperationGuardConfig {
  schema: GraphQLSchema;
  /** Introspection is refused outside development, as over HTTP. */
  isDev: boolean;
  analyzer: QueryComplexityAnalyzer;
  rateLimiter: RateLimiter;
}

/** The errors that refuse the operation, or undefined to let it run. */
export type OperationGuard = (
  user: { id: string; tenantId: string },
  query: string,
) => Promise<readonly GraphQLError[] | undefined>;

export function createOperationGuard(config: OperationGuardConfig): OperationGuard {
  const rules = config.isDev ? specifiedRules : [...specifiedRules, NoSchemaIntrospectionCustomRule];
  return async (user, query) => {
    // First, as over HTTP: a refused operation counts too.
    const rate = await config.rateLimiter.check({ tenantId: user.tenantId, principalId: user.id });
    if (!rate.allowed) {
      return [createOpenFoundryError({
        code: 'RATE_LIMITED', category: 'rate_limit', message: `Rate limit exceeded (by ${rate.exceededBy})`, retryable: true,
        extensions: { retryAfter: Math.ceil((rate.resetAt - Date.now()) / 1000) },
      })];
    }

    let document: DocumentNode;
    try {
      document = parse(query);
    } catch (err) {
      return [err instanceof GraphQLError ? err : new GraphQLError('Invalid query')];
    }
    // Before the analysis, which expands fragments and needs them well formed.
    const errors = validate(config.schema, document, rules);
    if (errors.length > 0) return errors;
    const analysis = config.analyzer.analyze(document, config.schema);
    return analysis.valid ? undefined : [config.analyzer.createComplexityError(analysis)];
  };
}
