/**
 * Unified error model (Section 8.8).
 */

import type { DateTime } from './scalars.js';

/** Error category determines HTTP status mapping and client handling. */
export type ErrorCategory =
  | 'validation'
  | 'authorization'
  | 'consent'
  | 'conflict'
  | 'rate_limit'
  | 'quota'
  | 'not_found'
  | 'system'
  | 'timeout';

/**
 * Every code of the platform, with its category. A client can rely on them: none goes away
 * or changes its category within a major version, new ones can come. A storage provider may
 * add its own.
 */
export const ERROR_CODES = {
  VALIDATION_ERROR: 'validation',
  INVALID_FILTER: 'validation',
  INVALID_ARGUMENT: 'validation',
  INVALID_OPERATION: 'validation',
  INVALID_PARAM: 'validation',
  INVALID_RELATION: 'validation',
  INVALID_LINK_TYPE: 'validation',
  NO_CONSENT_SUBJECTS: 'validation',
  INVALID_SUBJECT_TYPE: 'validation',
  INVALID_PURPOSE: 'validation',
  INVALID_DECISION: 'validation',
  MISSING_REQUIRED_PARAM: 'validation',
  MISSING_QUERY: 'validation',
  UNKNOWN_ACTION: 'validation',
  SCHEMA_VIOLATION: 'validation',
  REFERENTIAL_INTEGRITY: 'validation',
  AGGREGATE_TOO_LARGE: 'validation',
  QUERY_TOO_COMPLEX: 'validation',
  UNAUTHENTICATED: 'authorization',
  UNAUTHORIZED: 'authorization',
  FORBIDDEN: 'authorization',
  AUTHORIZATION_DENIED: 'authorization',
  CONSENT_DENIED: 'consent',
  CONSENT_UNKNOWN: 'consent',
  PRECONDITION_FAILED: 'conflict',
  PRECONDITION_EVAL_ERROR: 'conflict',
  EFFECT_EXECUTION_ERROR: 'conflict',
  CARDINALITY_VIOLATION: 'conflict',
  VERSION_CONFLICT: 'conflict',
  OPTIMISTIC_LOCK_FAILED: 'conflict',
  NOT_FOUND: 'not_found',
  OBJECT_NOT_FOUND: 'not_found',
  LINK_NOT_FOUND: 'not_found',
  TYPE_NOT_FOUND: 'not_found',
  OBJECT_SET_NOT_FOUND: 'not_found',
  MANIFEST_NOT_FOUND: 'not_found',
  RATE_LIMITED: 'rate_limit',
  QUOTA_EXCEEDED: 'quota',
  INTERNAL_ERROR: 'system',
  PROVIDER_ERROR: 'system',
  NOT_CONFIGURED: 'system',
  CONSENT_NOT_CONFIGURED: 'system',
  CONSENT_WRITE_FAILED: 'system',
  RELATIONSHIP_WRITE_FAILED: 'system',
  OPERATION_TIMEOUT: 'timeout',
} as const satisfies Record<string, ErrorCategory>;

/** A code of the platform, or one that a provider adds. */
export type ErrorCode = keyof typeof ERROR_CODES | (string & {});

/** Structured error returned by all platform operations. */
export interface PlatformError {
  code: ErrorCode;
  category: ErrorCategory;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
  traceId?: string;
  timestamp?: DateTime;
}

/** Every ErrorCategory, for checking a value at run time. */
export const ERROR_CATEGORIES: readonly ErrorCategory[] = [
  'validation', 'authorization', 'consent', 'conflict', 'rate_limit', 'quota', 'not_found', 'system', 'timeout',
];

const CATEGORY_SET: ReadonlySet<string> = new Set(ERROR_CATEGORIES);

/**
 * Whether a thrown value is a platform error: an object carrying the
 * PlatformError fields with valid types (a string code, one of the
 * ErrorCategory values, a string message, a boolean retryable). This is how
 * the API tells an error meant for the client from a database, runtime or
 * SDK error, whose code is not the client's business; a provider marks an
 * error, including one with its own extension code, by throwing a
 * PlatformError or an OpenFoundryError.
 */
export function isPlatformError(value: unknown): value is PlatformError {
  if (value === null || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return typeof v['code'] === 'string' && v['code'] !== ''
    && typeof v['category'] === 'string' && CATEGORY_SET.has(v['category'])
    && typeof v['message'] === 'string'
    && typeof v['retryable'] === 'boolean';
}

/** An Error that is also a PlatformError, so it keeps a stack trace. */
export class OpenFoundryError extends Error implements PlatformError {
  readonly code: ErrorCode;
  readonly category: ErrorCategory;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;
  constructor(opts: { code: ErrorCode; category: ErrorCategory; message: string; retryable?: boolean; details?: Record<string, unknown> }) {
    super(opts.message);
    this.name = 'OpenFoundryError';
    this.code = opts.code;
    this.category = opts.category;
    this.retryable = opts.retryable ?? false;
    if (opts.details) this.details = opts.details;
  }
}

