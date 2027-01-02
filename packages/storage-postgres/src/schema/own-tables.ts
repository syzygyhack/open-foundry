/** The tables of the platform itself that were made without the name of a schema up to v0.4.5. */

import { assertFilterFields, isDecimal } from '@openfoundry/spi';
import type { AggregateQuery, FilterExpression, OntologySchema } from '@openfoundry/spi';
import type { Queryable } from '../transactions/index.js';
import { NEW_AUDIT_COLUMNS } from './ddl-audit.js';
import { NEW_CONSENT_COLUMNS } from './ddl-consent.js';

/**
 * Moves them to "public" from wherever the search_path of this role leads: in the default stack
 * that was the schema of the graph, and whoever dropped the graph would have lost them.
 */
export async function moveOwnTables(q: Queryable): Promise<void> {
  for (const name of ['_object_sets', '_schema_registry', '_domain_packs']) {
    const { rows } = await q.query<{ here: string }>(
      `SELECT format('%I.%I', n.nspname, c.relname) here FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.oid = to_regclass($1) AND n.nspname <> 'public' AND to_regclass('public.' || $1) IS NULL`, [name]);
    if (rows[0]) await q.query(`ALTER TABLE ${rows[0].here} SET SCHEMA public`);
  }
  await q.query('CREATE TABLE IF NOT EXISTS public._domain_packs (name TEXT PRIMARY KEY, version TEXT NOT NULL, namespace TEXT NOT NULL, loaded_at TIMESTAMPTZ DEFAULT now())');
}

/** What packs declared under v0.4, oldest first, as far as it is needed: which field had which type. */
export async function typesUnderV04(q: Queryable): Promise<string[]> {
  const { rows: [found] } = await q.query<{ here: string | null }>(
    `SELECT coalesce(to_regclass('public._schema_registry'), to_regclass('_schema_registry'))::text here`);
  if (!found?.here) return [];
  interface Type { name: string; fields?: Array<{ name: string; type: { name: string } }> }
  const { rows } = await q.query<{ schema: Record<'objectTypes' | 'linkTypes', Type[] | undefined> }>(`SELECT schema FROM ${found.here} ORDER BY version`);
  const of = (types: Type[] = []) => types.map(({ name, fields = [] }) => ({ name, properties: fields.map((f) => ({ name: f.name, type: f.type.name })) }));
  return rows.map(({ schema }) => JSON.stringify({ objectTypes: of(schema.objectTypes), linkTypes: of(schema.linkTypes) }));
}

/**
 * Writes what saved sets compare with in the form that a field takes now: money, which was a
 * number, as text, and a day, which v0.4 gave as a time, as a day. What cannot be written so stays,
 * and is refused when the set is run.
 */
export async function settleSavedSets(q: Queryable, { objectTypes }: OntologySchema): Promise<void> {
  if (!(await q.query<{ there: boolean }>("SELECT to_regclass('public._object_sets') IS NOT NULL there")).rows[0]!.there) return;
  const forms = new Map(objectTypes.map(({ name, properties }) => [name, new Map(properties.map((p) => [p.name, p.type]))]));
  const { rows } = await q.query<{ id: string; type: string; filter: FilterExpression | null; aggregation: AggregateQuery | null }>(
    'SELECT id, object_type AS type, filter, aggregation FROM public._object_sets WHERE filter IS NOT NULL OR aggregation IS NOT NULL');
  for (const { id, type, filter, aggregation } of rows) {
    const fields = forms.get(type);
    if (!fields) continue;
    const now = JSON.stringify([filter && settled(filter, fields), aggregation && { ...aggregation, ...(aggregation.filter ? { filter: settled(aggregation.filter, fields) } : {}) }]);
    if (now !== JSON.stringify([filter, aggregation])) {
      await q.query('UPDATE public._object_sets SET filter = $2::jsonb -> 0, aggregation = $2::jsonb -> 1 WHERE id = $1', [id, now]);
    }
  }
}

/** v0.4 saved anything as a filter. What is none stays as it is: in part it could match everything. */
function settled(filter: FilterExpression, fields: ReadonlyMap<string, string>): FilterExpression {
  try {
    assertFilterFields(undefined, 'object', '', filter);
  } catch {
    return filter;
  }
  return withForms(filter, fields);
}

/** 1e-8 is 0.00000001. A large number with an exponent is no Decimal that a Float could hold. */
function plain(value: number): string {
  const [, sign, digits, zeros] = /^(-?)([\d.]+)e-(\d+)$/.exec(String(value)) ?? [];
  return digits ? `${sign}0.${'0'.repeat(Number(zeros) - 1)}${digits.replace('.', '')}` : String(value);
}

function withForms(node: FilterExpression, fields: ReadonlyMap<string, string>): FilterExpression {
  if ('field' in node) {
    const type = fields.get(node.field);
    const one = (value: unknown): unknown => {
      if (type === 'Decimal' && typeof value === 'number' && isDecimal(plain(value))) return plain(value);
      return type === 'Date' && typeof value === 'string' ? value.replace(/T00:00:00(\.0+)?Z$/, '') : value;
    };
    return { ...node, value: Array.isArray(node.value) ? node.value.map(one) : one(node.value) };
  }
  const { and, or, not } = node;
  return { ...(and ? { and: and.map((n) => withForms(n, fields)) } : {}), ...(or ? { or: or.map((n) => withForms(n, fields)) } : {}), ...(not ? { not: withForms(not, fields) } : {}) };
}

/** Whether the tables for audit, consent and access have all that this release needs. */
export async function ownTablesAreSettled(q: Queryable): Promise<boolean> {
  const { rows } = await q.query<{ of: string; name: string }>(`SELECT table_schema || '.' || table_name AS "of", quote_ident(column_name) name FROM information_schema.columns WHERE table_schema IN ('audit', 'consent', 'access')`);
  const has = (table: string, columns: readonly string[]): boolean => columns.every((column) => rows.some(({ of, name }) => of === table && column.replaceAll('"', '').startsWith(`${name} `)));
  return has('audit.audit_records', NEW_AUDIT_COLUMNS) && has('consent.consent_records', NEW_CONSENT_COLUMNS)
    && ['access.old_opt_outs', 'access.grants', 'access.consent', 'access.opt_outs', 'access.emergency', 'access.cursor_key', 'access.imported', 'access.import_report'].every((table) => rows.some(({ of }) => of === table));
}

/**
 * Gives the audit table of an earlier release its new columns, and the tenant to those records of v0.4
 * where it is certain: all that the action changed is in one tenant. A grant can be on an object of
 * another tenant, which v0.4.3 did not check, and for a refusal or a consent nothing was looked at.
 */
export async function settleOldAudit(q: Queryable): Promise<void> {
  const { rows: [table] } = await q.query<{ there: boolean; old: boolean }>(`SELECT count(*) > 0 there, NOT coalesce(bool_or(column_name = 'tenant_id'), false) old FROM information_schema.columns WHERE table_schema = 'audit' AND table_name = 'audit_records'`);
  if (!table!.there) return;
  await q.query(`ALTER TABLE audit.audit_records ${NEW_AUDIT_COLUMNS.map((column) => `ADD COLUMN IF NOT EXISTS ${column}`).join(', ')}`);
  if (!table!.old) return;
  await q.query(`
    UPDATE audit.audit_records r SET tenant_id = t.tenant FROM (
      SELECT id, min(s.tenant #>> '{}') tenant FROM audit.audit_records,
        LATERAL (SELECT jsonb_path_query(detail, '$.before.*._tenantId') UNION ALL SELECT jsonb_path_query(detail, '$.after.*._tenantId')) s (tenant)
      WHERE op_type = 'action' GROUP BY id HAVING count(DISTINCT s.tenant) = 1
    ) t WHERE r.id = t.id`);
}
