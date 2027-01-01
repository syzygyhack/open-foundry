/**
 * Audit writer for the Open Foundry platform (Section 7.2).
 *
 * Every platform operation produces an immutable audit record.
 * The AuditWriter captures actor, operation, and detail information
 * and correlates records with OpenTelemetry traces.
 *
 * Integration points:
 * - Called by Action Executor after every action
 * - Called by query layer for read auditing
 * - Called by security layer for denied access
 */

import type {
  AuditRecord,
  AuditActor,
  AuditOperation,
  AuditDetail,
  Transaction,
} from "@openfoundry/spi";
import { newId } from "@openfoundry/spi";
import { getTracer, getTraceId, withSpan } from "@openfoundry/observability";

import type { AuditStore } from "./types.js";

const tracer = getTracer("security", "audit");

/**
 * Writes immutable audit records to the configured AuditStore.
 *
 * Usage:
 * ```ts
 * const writer = new AuditWriter(store);
 * await writer.write({
 *   actor: { type: 'user', id: 'u1', roles: ['clinician'] },
 *   tenantId: 't1',
 *   operation: { type: 'link', objectType: 'patient', objectId: 'p1' },
 *   detail: { subject: 'user:u2', relation: 'clinician', result: 'success' },
 * });
 * ```
 */
export class AuditWriter {
  private readonly store: AuditStore;

  constructor(store: AuditStore) {
    this.store = store;
  }

  /**
   * Write an audit record.
   *
   * Automatically populates id, timestamp, and traceId (from the
   * active OpenTelemetry span context). The caller provides actor,
   * operation, and detail.
   *
   * @param input - Actor, operation, and detail for the audit record.
   *   A traceId can be provided explicitly; otherwise it is resolved
   *   from the active OTel context.
   * @param txn - If given, the record commits or rolls back with it, if the
   *   store shares its database.
   */
  async write(input: AuditWriteInput, txn?: Transaction): Promise<AuditRecord> {
    const record = recordOf(input);
    await withSpan(tracer, "audit.write", {}, () => this.store.append(record, txn));
    return record;
  }

  /** Writes all of them, in one statement, or none. */
  async writeAll(inputs: readonly AuditWriteInput[]): Promise<void> {
    await withSpan(tracer, "audit.write", {}, () => this.store.appendAll(inputs.map(recordOf)));
  }
}

function recordOf(input: AuditWriteInput): AuditRecord {
  return {
    id: newId(),
    timestamp: new Date().toISOString(),
    traceId: input.traceId ?? getTraceId() ?? "no-trace",
    tenantId: input.tenantId,
    actor: input.actor,
    operation: input.operation,
    ...(input.pack && { pack: input.pack }),
    ...(input.changes && { changes: input.changes }),
    ...(input.objects && { objects: input.objects }),
    ...(input.code !== undefined && { code: input.code }),
    detail: input.detail,
  };
}

/** Input for writing an audit record (id, timestamp, traceId auto-populated). */
export interface AuditWriteInput {
  /** The tenant of the caller. */
  tenantId: string;
  actor: AuditActor;
  operation: AuditOperation;
  detail: AuditDetail;
  pack?: AuditRecord["pack"];
  changes?: AuditRecord["changes"];
  objects?: AuditRecord["objects"];
  code?: string;
  /** Override traceId instead of resolving from OTel context. */
  traceId?: string;
}
