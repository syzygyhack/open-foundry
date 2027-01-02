/**
 * Core ontology types (Section 3.2).
 */

import type { DateTime } from './scalars.js';

// ---------------------------------------------------------------------------
// Domain objects & links
// ---------------------------------------------------------------------------

/** A persisted ontology object with tenant isolation. */
export interface OntologyObject {
  _tenantId: string;
  _type: string;
  _id: string;
  _version: number;
  _createdAt: DateTime;
  _updatedAt: DateTime;
  _deletedAt?: DateTime;
  [key: string]: unknown;
}

/** A typed, directed relationship between two ontology objects. */
export interface OntologyLink {
  _tenantId: string;
  _type: string;
  _id: string;
  _fromType: string;
  _fromId: string;
  _toType: string;
  _toId: string;
  _version: number;
  _createdAt: DateTime;
  _updatedAt: DateTime;
  _deletedAt?: DateTime;
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Filtering
// ---------------------------------------------------------------------------

export type FilterExpression = FieldPredicate | LogicalPredicate;

export interface FieldPredicate {
  field: string;
  operator:
    | 'eq'
    | 'neq'
    | 'gt'
    | 'gte'
    | 'lt'
    | 'lte'
    | 'in'
    | 'contains'
    | 'startsWith'
    | 'exists';
  value?: unknown;
}

export interface LogicalPredicate {
  and?: FilterExpression[];
  or?: FilterExpression[];
  not?: FilterExpression;
}

// ---------------------------------------------------------------------------
// Traversal
// ---------------------------------------------------------------------------

export interface TraversalPath {
  steps: TraversalStep[];
}

export interface TraversalStep {
  linkType: string;
  direction: 'inbound' | 'outbound';
  filter?: FilterExpression;
  maxDepth?: number;
}

export interface TraversalOptions {
  limit?: number;
  offset?: number;
  includeDeleted?: boolean;
}

// ---------------------------------------------------------------------------
// Query options
// ---------------------------------------------------------------------------

export interface QueryOptions {
  limit?: number;
  offset?: number;
  /**
   * Continue after a place of a previous page: the `cursor` of a page of links, or one of the `places` of a
   * page of objects that was read with the same `orderBy`. Unlike an offset it does not shift when something
   * before it is added or deleted. Not combined with a non-zero offset. Opaque, and only valid with the
   * provider that issued it.
   */
  after?: string;
  /** queryObjects only: the page that ends just before this place. Not combined with `after` or an offset. */
  before?: string;
  /** queryObjects only: the last `limit` objects, in the same order as always. So it is with `before`. */
  fromEnd?: boolean;
  /**
   * queryObjects only: whether `totalCount` is exact (if nothing is said), is null above MAX_COUNT, or is not
   * counted and null.
   */
  count?: 'exact' | 'bounded' | 'none';
  orderBy?: { field: string; direction: 'asc' | 'desc' }[];
  includeDeleted?: boolean;
  asOfVersion?: number;
  asOfTime?: DateTime;
}

// ---------------------------------------------------------------------------
// Request context
// ---------------------------------------------------------------------------

/** Tenant-scoped context passed to every SPI operation. */
export interface RequestContext {
  tenantId: string;
  actorId?: string;
  traceId?: string;
  /** What writes: the ID of an action, or `seed:` and the ref of a seed. Each version that is written keeps it. */
  writtenBy?: string;
}

// ---------------------------------------------------------------------------
// Bulk mutations
// ---------------------------------------------------------------------------

export interface BulkMutationRequest {
  idempotencyKey: string;
  operations: BulkOperation[];
}

export type BulkOperation =
  | { type: 'createObject'; objectType: string; properties: Record<string, unknown> }
  | { type: 'updateObject'; objectType: string; id: string; properties: Record<string, unknown> }
  | { type: 'deleteObject'; objectType: string; id: string; mode: 'soft' | 'hard' };

export interface BulkMutationResult {
  accepted: number;
  failed: number;
  errors: BulkMutationError[];
}

export interface BulkMutationError {
  operationIndex: number;
  code: string;
  message: string;
}

// ---------------------------------------------------------------------------
// Pagination result types
// ---------------------------------------------------------------------------

/** Up to here a bounded total is exact. */
export const MAX_COUNT = 10_000;

/** In the order that was asked for, and then by creation time and ID. What has no value is last, in both directions. */
export interface ObjectPage {
  items: OntologyObject[];
  /** Of all pages. See `count`. */
  totalCount: number | null;
  /** Whether there are more in the direction in which the page was read: before it, with `before` or `fromEnd`. */
  hasNextPage: boolean;
  /** Where each of the items stands, for `after` and `before`. It holds the values that the page is ordered by. */
  places: string[];
}

export interface LinkPage {
  items: OntologyLink[];
  totalCount: number;
  /**
   * Whether links follow this page, decided by the same read as the page, so
   * it is exact at that moment (totalCount may come from an earlier one).
   */
  hasNextPage: boolean;
  /** Where this page ends (set when it has items): pass it as `after`. */
  cursor?: string;
}

export interface TraversalResult {
  nodes: OntologyObject[];
  edges: OntologyLink[];
  totalCount: number;
}

// ---------------------------------------------------------------------------
// Schema representation
// ---------------------------------------------------------------------------

/** Parsed representation of an ODL ontology schema (Section 2). */
export interface OntologySchema {
  version: number;
  /** The packs that it is made of, with their versions, by which an older one is told from a changed one. */
  packs?: Record<string, string>;
  objectTypes: ObjectTypeDefinition[];
  linkTypes: LinkTypeDefinition[];
}

export interface ObjectTypeDefinition {
  name: string;
  properties: PropertyDefinition[];
  indexes?: IndexDefinition[];
}

export interface LinkTypeDefinition {
  name: string;
  fromType: string;
  toType: string;
  cardinality: 'ONE_TO_ONE' | 'ONE_TO_MANY' | 'MANY_TO_ONE' | 'MANY_TO_MANY';
  properties?: PropertyDefinition[];
}

export interface PropertyDefinition {
  name: string;
  type: string;
  required?: boolean;
  defaultValue?: unknown;
  description?: string;
  /** If the type is an enum, the values that it has. */
  values?: string[];
}

export interface IndexDefinition {
  field: string;
  indexType: IndexType;
  /** If true, a unique index is created instead of a regular one. Default: false. */
  unique?: boolean;
}

// ---------------------------------------------------------------------------
// Storage metadata types
// ---------------------------------------------------------------------------

export type IndexType = 'BTREE' | 'HASH' | 'GIN' | 'GIST' | 'FULLTEXT';

export interface MigrationResult {
  success: boolean;
  fromVersion: number;
  toVersion: number;
  appliedAt: DateTime;
  details?: string;
  /** The packs are older than the last ones, so that nothing was changed. */
  outdated?: boolean;
}

export interface HealthStatus {
  healthy: boolean;
  provider: string;
  latencyMs: number;
  details?: Record<string, unknown>;
}

export type ReplicationCapability =
  | 'NONE'
  | 'STREAMING_REPLICATION'
  | 'POINT_IN_TIME_RECOVERY'
  | 'BOTH';

export interface StorageCapabilities {
  supportsTransactions: boolean;
  supportsTemporalQueries: boolean;
  supportsFullTextSearch: boolean;
  supportsGeoQueries: boolean;
  supportsGraphTraversal: boolean;
  supportsBulkMutations: boolean;
  maxTraversalDepth: number;
  replicationSupport: ReplicationCapability;
}

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------

export type AggregateFunction = 'count' | 'sum' | 'avg' | 'min' | 'max';

export interface AggregateField {
  field: string;          // Property name ('*' for count)
  fn: AggregateFunction;
  alias?: string;         // Optional result key alias
}

export interface AggregateQuery {
  fields: AggregateField[];
  groupBy?: string[];
  filter?: FilterExpression;
  orderBy?: { field: string; direction: 'asc' | 'desc' }[];
  limit?: number;
  offset?: number;
}

export interface AggregateGroup {
  keys: Record<string, unknown>;
  /** Text where a Decimal was calculated with. */
  values: Record<string, number | string | null>;
}

export interface AggregateResult {
  groups: AggregateGroup[];
  totalGroups: number;
}

// ---------------------------------------------------------------------------
// Full-text search
// ---------------------------------------------------------------------------

export interface SearchQuery {
  query: string;
  fields?: string[];
  filter?: FilterExpression;
  limit?: number;
  offset?: number;
}

export interface SearchHit {
  object: OntologyObject;
  score: number;
  highlights?: Record<string, string[]>;
}

export interface SearchResult {
  hits: SearchHit[];
  totalCount: number;
  hasNextPage: boolean;
}
