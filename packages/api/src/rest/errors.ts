/**
 * REST error handling.
 *
 * Unified error model (Section 8.8) adapted for REST responses.
 * Maps error categories to HTTP status codes and produces the
 * standard error envelope described in the spec.
 */

import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { ERROR_CODES } from '@openfoundry/spi';
import type { ErrorCategory, ErrorCode } from '@openfoundry/spi';
import type { RestResponse } from './types.js';
import { toClientError } from '../client-error.js';
import { logger } from '../logger.js';

interface RestErrorOptions {
  code: ErrorCode;
  category: ErrorCategory;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
  traceId?: string;
}

/**
 * Map error category to HTTP status code.
 * Mirrors the GraphQL error categories but uses standard HTTP semantics.
 */
export function mapErrorToHttpStatus(category: ErrorCategory): number {
  const mapping: Record<string, number> = {
    validation: 400,
    authorization: 403,
    consent: 403,
    not_found: 404,
    conflict: 409,
    rate_limit: 429,
    quota: 429,
    timeout: 504,
    system: 500,
  };
  return mapping[category] ?? 500;
}

/**
 * Create a REST error response with the unified error envelope.
 *
 * Response body format matches Section 8.8:
 * {
 *   "error": {
 *     "code": "CONSENT_DENIED",
 *     "category": "consent",
 *     "message": "...",
 *     "retryable": false,
 *     "details": { ... },
 *     "traceId": "...",
 *     "timestamp": "..."
 *   }
 * }
 */
export function createRestErrorResponse(opts: RestErrorOptions): RestResponse {
  const status = mapErrorToHttpStatus(opts.category);

  return {
    status,
    body: {
      error: {
        code: opts.code,
        category: opts.category,
        message: opts.message,
        retryable: opts.retryable,
        details: opts.details ?? {},
        traceId: opts.traceId ?? randomUUID(),
        timestamp: new Date().toISOString(),
      },
    },
  };
}

/**
 * Convert an unknown error into a REST error response. Only a platform
 * error keeps its code and message (see toClientError); anything else is
 * INTERNAL_ERROR.
 */
export function wrapErrorToRest(err: unknown, traceId?: string): RestResponse {
  return createRestErrorResponse({ ...toClientError(err), traceId });
}

/** Answers with an error of the platform, where there is no route to do it. */
export function sendError(res: Response, code: keyof typeof ERROR_CODES, message: string, status?: number): void {
  const category = ERROR_CODES[code];
  const answer = createRestErrorResponse({ code, category, message, retryable: category === 'rate_limit' || category === 'system' });
  res.status(status ?? answer.status).json(answer.body);
}

/** Answers for something thrown. A missing or bad login is told as no more than that. */
export function sendThrown(res: Response, err: unknown, where: string): void {
  if ((err as { status?: unknown } | null)?.status === 401) {
    sendError(res, 'UNAUTHENTICATED', 'Authentication required', 401);
    return;
  }
  const traceId = randomUUID();
  const { status, body } = wrapErrorToRest(err, traceId);
  if (status >= 500) logger.error({ traceId, err: err instanceof Error ? err.message : 'unknown' }, `${where} failed`);
  res.status(status).json(body);
}

/** After all routes: Express itself would answer with a page of HTML. */
export function answerUnknownAddress(req: Request, res: Response): void {
  sendError(res, 'NOT_FOUND', `There is no ${req.method} ${req.path}`);
}

/** For what Express could not read, and whatever a route let through. It takes four parameters, by which Express knows it. */
export function answerUnreadable(err: unknown, _req: Request, res: Response, next: NextFunction): void {
  if (res.headersSent) {
    next(err);
    return;
  }
  const { status, type } = (err ?? {}) as { status?: unknown; type?: unknown };
  if (typeof status !== 'number' || status < 400 || status > 499 || status === 401) sendThrown(res, err, 'A request');
  else sendError(res, 'VALIDATION_ERROR', type === 'entity.parse.failed' ? 'The body is not valid JSON' : status === 413 ? 'The body is too large' : 'The request cannot be read', status);
}
