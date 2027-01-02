/**
 * @openfoundry/spi - Storage Provider Interface
 *
 * Core type definitions for the Open Foundry platform.
 * This package defines the contracts that all storage providers,
 * consent managers, and platform components implement.
 */

// Scalar types
export type { DateTime, Duration } from './scalars.js';
export { billionths, decimalFrom, isDay, isDecimal, isDuration, isPlace, isTime, isUri } from './scalars.js';

// Error model (Section 8.8)
export type { ErrorCategory, ErrorCode, PlatformError } from './errors.js';
export { ERROR_CATEGORIES, ERROR_CODES, isPlatformError, OpenFoundryError } from './errors.js';

// Core ontology types (Section 3.2)
export type {
  OntologyObject,
  OntologyLink,
  FilterExpression,
  FieldPredicate,
  LogicalPredicate,
  TraversalPath,
  TraversalStep,
  TraversalOptions,
  QueryOptions,
  RequestContext,
  BulkMutationRequest,
  BulkOperation,
  BulkMutationResult,
  BulkMutationError,
  ObjectPage,
  LinkPage,
  TraversalResult,
  OntologySchema,
  ObjectTypeDefinition,
  LinkTypeDefinition,
  PropertyDefinition,
  IndexDefinition,
  IndexType,
  MigrationResult,
  HealthStatus,
  ReplicationCapability,
  StorageCapabilities,
  AggregateFunction,
  AggregateField,
  AggregateQuery,
  AggregateGroup,
  AggregateResult,
  SearchQuery,
  SearchHit,
  SearchResult,
} from './ontology.js';

// Transaction (Section 3.4)
export type { Transaction } from './transaction.js';

// Storage Provider (Section 3.1)
export type { StorageProvider } from './storage-provider.js';

// CloudEvents (Section 4.2)
export type { CloudEvent, CloudEventType } from './events.js';

// Paging
export { MAX_COUNT } from './ontology.js';
export { assertOrder, fullOrder, nameOfOrder, placeOf } from './paging.js';

// Audit (Section 7.2)
export { everybody } from './audit.js';
export type {
  AuditRecord,
  AuditActor,
  AuditChange,
  AuditedObject,
  AuditedPerson,
  AuditOperation,
  AuditDetail,
  AuditStore,
  AuditFilter,
  AuditQueryOptions,
  AuditPage,
} from './audit.js';

// Field provenance (Section 4.6)
export type { FieldProvenance, ProvenanceSource } from './provenance.js';

// Consent (Section 7.3)
export type {
  ConsentManager,
  ConsentSubject,
  DataPurpose,
} from './consent.js';

// Backup/Restore (Section 3.9)
export type {
  BackupCapability,
  BackupOptions,
  BackupFilter,
  BackupHandle,
  RestoreOptions,
  RestoreResult,
} from './backup.js';

// Object Sets (Section 8.3)
export type {
  ObjectSetDefinition,
  ObjectSetStore,
} from './object-set.js';

// Keyset cursors for getLinks
export { encodeLinkCursor, decodeLinkCursor, assertCursorOrOffset } from './link-cursor.js';
export type { LinkCursor } from './link-cursor.js';

// New IDs
export { newId } from './ids.js';

// Schema guards shared by storage providers (unknown type / filter field)
export {
  SchemaGuardError,
  SYSTEM_FILTER_FIELDS,
  systemFilterKey,
  assertObjectType,
  assertLinkType,
  assertFilterFields,
  assertFields,
  assertAggregate,
  assertAggregateFields,
  decimalFields,
  filterFields,
} from './schema-guards.js';
