/**
 * DDL generation for consent schema.
 *
 * Creates a separate 'consent' schema with:
 * - consent_records table for explicit consent decisions
 * - Indexes for subject lookup and ordering
 *
 * Tenant isolation is enforced at the application layer: every query in
 * PostgresConsentStore filters by tenant_id, threaded from RequestContext.
 * PostgreSQL Row-Level Security (RLS) policies are deferred post-MVP; the
 * current app-level enforcement is correct but does not provide defense-in-
 * depth at the database layer.
 *
 * Includes idempotent migration DDL (ALTER TABLE ADD COLUMN IF NOT EXISTS) so existing deployments that already have
 * consent tables without tenant_id are upgraded in-place.
 */

/** Not in v0.4. They may be null, as nobody can tell what an old record should have. */
export const NEW_CONSENT_COLUMNS = ['"subject_type" TEXT', '"recorded_by" TEXT'] as const;

/**
 * Generate DDL for the consent schema and tables.
 */
export function generateConsentDDL(): string[] {
  const statements: string[] = [];

  // Create consent schema
  statements.push(`CREATE SCHEMA IF NOT EXISTS "consent";`);

  // Consent records table (new deployments get tenant_id from the start)
  statements.push(`CREATE TABLE IF NOT EXISTS "consent"."consent_records" (
  "seq" BIGSERIAL NOT NULL,
  "tenant_id" TEXT NOT NULL DEFAULT 'default',
  "subject_id" TEXT NOT NULL,
  "purpose" TEXT NOT NULL,
  "decision" TEXT NOT NULL,
  "granted_at" TIMESTAMPTZ NOT NULL,
  "evidence" TEXT,
${NEW_CONSENT_COLUMNS.map((column) => `  ${column}`).join(',\n')},
  PRIMARY KEY ("seq")
);`);

  // Migration: add tenant_id to existing consent_records tables that lack it
  statements.push(
    `ALTER TABLE "consent"."consent_records" ADD COLUMN IF NOT EXISTS "tenant_id" TEXT NOT NULL DEFAULT 'default';`
  );

  statements.push(`ALTER TABLE "consent"."consent_records" ${NEW_CONSENT_COLUMNS.map((column) => `ADD COLUMN IF NOT EXISTS ${column}`).join(', ')};`);

  // Drop old non-tenant-scoped index (if it exists) and create tenant-scoped one
  statements.push(
    `DROP INDEX IF EXISTS "consent"."idx_consent_records_subject";`
  );
  statements.push(
    `CREATE INDEX IF NOT EXISTS "idx_consent_records_tenant_subject" ON "consent"."consent_records" ("tenant_id", "subject_id", "seq" DESC);`
  );

  return statements;
}
