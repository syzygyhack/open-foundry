/**
 * DDL generation for audit schema.
 *
 * Creates a separate 'audit' schema with:
 * - audit_records table matching all AuditRecord fields
 * - Indexes for common query patterns
 * - Triggers that refuse to change or delete a record
 */

/** Not in v0.4. They may be null, as nobody can tell what an old record should have. */
export const NEW_AUDIT_COLUMNS = ['"tenant_id" TEXT', '"pack" TEXT', '"pack_version" TEXT', '"changes" JSONB', '"code" TEXT', '"objects" JSONB'] as const;

/**
 * Generate DDL for the audit schema and tables.
 */
export function generateAuditDDL(): string[] {
  const statements: string[] = [];

  // Create audit schema
  statements.push(`CREATE SCHEMA IF NOT EXISTS "audit";`);

  // Audit records table
  // Maps to: AuditRecord { id, timestamp, traceId, actor, operation, detail }
  // Actor is flattened: actor_type, actor_id, actor_roles, actor_ip
  // Operation is flattened: op_type, op_object_type, op_object_id, op_action_type, op_action_id
  // The last six columns are not in the tables of v0.4: see `settleOldAudit`.
  statements.push(`CREATE TABLE IF NOT EXISTS "audit"."audit_records" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "timestamp" TIMESTAMPTZ NOT NULL,
  "trace_id" TEXT NOT NULL,
  "actor_type" TEXT NOT NULL,
  "actor_id" TEXT NOT NULL,
  "actor_roles" TEXT[] NOT NULL DEFAULT '{}',
  "actor_ip" TEXT,
  "op_type" TEXT NOT NULL,
  "op_object_type" TEXT,
  "op_object_id" TEXT,
  "op_action_type" TEXT,
  "op_action_id" TEXT,
  "detail" JSONB NOT NULL DEFAULT '{}',
${NEW_AUDIT_COLUMNS.map((column) => `  ${column}`).join(',\n')}
);`);

  // Index for time-range queries
  statements.push(
    `CREATE INDEX IF NOT EXISTS "idx_audit_records_timestamp" ON "audit"."audit_records" ("timestamp");`
  );

  // Index for actor lookups
  statements.push(
    `CREATE INDEX IF NOT EXISTS "idx_audit_records_actor" ON "audit"."audit_records" ("actor_id", "actor_type");`
  );

  // Index for trace correlation
  statements.push(
    `CREATE INDEX IF NOT EXISTS "idx_audit_records_trace" ON "audit"."audit_records" ("trace_id");`
  );

  // Index for object-specific audit trail
  statements.push(
    `CREATE INDEX IF NOT EXISTS "idx_audit_records_object" ON "audit"."audit_records" ("op_object_type", "op_object_id");`
  );

  // Who saw anything about a person: `objects @> '[{"about": [{"type": ..., "id": ...}]}]'`. Without a list of pending
  // entries, as whoever fills it up would wait with their read until all of it is in the index.
  statements.push(
    `CREATE INDEX IF NOT EXISTS "idx_audit_records_objects" ON "audit"."audit_records" USING gin ("objects" jsonb_path_ops) WITH (fastupdate = off) WHERE "objects" IS NOT NULL;`
  );

  // Against faults and slips. Somebody who owns the table can still take the triggers away.
  statements.push(`CREATE OR REPLACE FUNCTION "audit"."keep_records"() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- An erasure takes the values out of a record of v0.4, and changes nothing else.
    IF to_jsonb(NEW) = jsonb_set(to_jsonb(OLD), '{detail}', OLD.detail - 'before' - 'after' - 'denialReason') THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'Audit records cannot be changed or deleted' USING ERRCODE = 'insufficient_privilege';
END $$;`);
  statements.push(`CREATE OR REPLACE TRIGGER "keep_records" BEFORE UPDATE OR DELETE ON "audit"."audit_records" FOR EACH ROW EXECUTE FUNCTION "audit"."keep_records"();`);
  statements.push(`CREATE OR REPLACE TRIGGER "keep_all_records" BEFORE TRUNCATE ON "audit"."audit_records" FOR EACH STATEMENT EXECUTE FUNCTION "audit"."keep_records"();`);

  return statements;
}
