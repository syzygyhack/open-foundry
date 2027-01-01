/**
 * Brings over, once, what v0.4 kept elsewhere: grants, which only OpenFGA had, and without a tenant; and
 * decisions about consent, which did not say of what type the person was. What is not certain gives
 * nobody access: it goes into `access.import_report`, and whoever gives access decides.
 */

import { accessTypeName } from '@openfoundry/odl';
import type { ParsedSchema } from '@openfoundry/odl';
import { escapeLiteral } from 'pg';
import type { Pool, PoolClient } from 'pg';
import { pgIdent, physicalName, snakeCase } from '../schema/type-mapping.js';
import { PgTransaction } from '../transactions/index.js';
import type { ObjectRelationSource } from './index.js';

/** As OpenFGA gives it: `user:jo`, `clinician`, `patient:1`. */
export interface RelationTuple {
  user: string;
  relation: string;
  object: string;
  /** When it was written. */
  at?: string;
  conditional?: boolean;
}

export interface AccessImportOptions {
  schema: ParsedSchema;
  /** What stands behind each relation from object to object, by `type.relation`. */
  sources: Readonly<Record<string, ObjectRelationSource>>;
  /** The relations that a user can be given, by type as in the permission rules. */
  grantable: ReadonlyMap<string, ReadonlySet<string>>;
  /** The object types whose consent counts. */
  people: readonly string[];
  /** All that OpenFGA has. Without it grants are not imported, and not counted as imported either. */
  tuples?: AsyncIterable<readonly RelationTuple[]>;
  dataSchema?: string;
}

export interface AccessImported {
  grants: number;
  decisions: number;
  optOuts: number;
  /** How many lines the report has now. */
  report: number;
}

/** One gateway at a time. Another number than that of a change to the tables. */
const IMPORT_LOCK = 0x4F47;

export function generateImportDDL(accessSchema: string): string[] {
  return [
    `CREATE TABLE IF NOT EXISTS ${accessSchema}."imported" ("what" TEXT PRIMARY KEY, "at" TIMESTAMPTZ NOT NULL DEFAULT NOW());`,
    // The opt-outs of v0.4 as they were: for a type of person that comes later they are asked again.
    `CREATE TABLE IF NOT EXISTS ${accessSchema}."old_opt_outs" ("tenant_id" TEXT NOT NULL, "subject_id" TEXT NOT NULL, "opted_out_at" TIMESTAMPTZ NOT NULL, PRIMARY KEY ("tenant_id", "subject_id"));`,
    `CREATE TABLE IF NOT EXISTS ${accessSchema}."import_report" (
  "kind" TEXT NOT NULL,
  "tenant_id" TEXT,
  "object_type" TEXT,
  "object_id" TEXT,
  "relation" TEXT,
  "other" TEXT,
  "reason" TEXT NOT NULL,
  "at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);`,
  ];
}

/** What is not in yet of a database of v0.4: `grants`, without which the checks refuse what somebody was given, and `consent of` a type of person, without which a refusal does not count. */
export async function notImported(pool: Pool, people: readonly string[]): Promise<string[]> {
  const { rows } = await pool.query<{ what: string }>('SELECT what FROM access.imported');
  return ['grants', ...people.map((type) => `consent of ${type}`)].filter((what) => !rows.some((row) => row.what === what));
}

/** Nothing if all of it was imported before. Either all of it is, or nothing. */
export async function importAccess(pool: Pool, options: AccessImportOptions): Promise<AccessImported | undefined> {
  interface Todo { grants: boolean; people: string[]; known: string[]; optOuts: boolean }
  const todo = async (q: Pool | PoolClient): Promise<Todo> => {
    const { rows } = await q.query<{ what: string }>('SELECT what FROM access.imported');
    const { rows: [old] } = await q.query<{ there: boolean }>(`SELECT to_regclass('consent.opt_outs') IS NOT NULL there`);
    const done = new Set(rows.map(({ what }) => what));
    return {
      grants: options.tuples !== undefined && !done.has('grants'),
      people: options.people.filter((type) => !done.has(`consent of ${type}`)),
      known: [...done].flatMap((what) => (what.startsWith('consent of ') ? [what.slice('consent of '.length)] : [])),
      optOuts: old!.there,
    };
  };
  const isNothing = ({ grants, people, optOuts }: Todo): boolean => !grants && people.length === 0 && !optOuts;
  if (isNothing(await todo(pool))) return undefined;

  // READ COMMITTED whatever the default is: what a gateway that held the lock before has done must be seen.
  const txn = await PgTransaction.begin(pool, 'READ COMMITTED');
  const q = txn.client;
  try {
    await q.query('SET LOCAL statement_timeout = 0');
    // A temporary table, and never one of the same name in `public`.
    await q.query('SET LOCAL search_path = pg_catalog, pg_temp');
    await q.query('SELECT pg_advisory_xact_lock($1)', [IMPORT_LOCK]);
    const now = await todo(q);
    const result: AccessImported = { grants: 0, decisions: 0, optOuts: 0, report: 0 };
    if (!isNothing(now)) {
      const lines = async () => Number((await q.query<{ n: string }>('SELECT count(*) n FROM access.import_report')).rows[0]!.n);
      // Moved, so that an opt-out that somebody still writes there fails, and is not lost.
      if (now.optOuts) await q.query('LOCK TABLE consent.opt_outs; INSERT INTO access.old_opt_outs SELECT tenant_id, subject_id, opted_out_at FROM consent.opt_outs ON CONFLICT DO NOTHING; DROP TABLE consent.opt_outs');
      if (now.grants) result.grants = await importGrants(q, options, options.tuples!);
      if (now.people.length > 0) Object.assign(result, await importConsent(q, options, now.people, now.known));
      result.report = await lines();
      await q.query('INSERT INTO access.imported (what) SELECT unnest($1::text[])', [[...(now.grants ? ['grants'] : []), ...now.people.map((type) => `consent of ${type}`)]]);
    }
    await txn.commit();
    return isNothing(now) ? undefined : result;
  } catch (err) {
    if (txn.isOpen) await txn.rollback().catch(() => undefined);
    throw err;
  }
}

const tableOf = (options: AccessImportOptions, type: string): string => `${pgIdent(options.dataSchema ?? 'public')}.${pgIdent(snakeCase(type))}`;

async function importGrants(q: PoolClient, options: AccessImportOptions, tuples: AsyncIterable<readonly RelationTuple[]>): Promise<number> {
  const { schema, sources, grantable } = options;
  await q.query(`CREATE TEMP TABLE tuples (object_type text, object_id text, relation text, user_type text, user_id text, at timestamptz, conditional boolean) ON COMMIT DROP;
    CREATE TEMP TABLE places (object_type text, object_id text, tenant_id text) ON COMMIT DROP;
    CREATE TEMP TABLE rules (object_type text, relation text) ON COMMIT DROP;
    CREATE TEMP TABLE types (object_type text, name text) ON COMMIT DROP`);
  // Only the first colon divides the type from the ID.
  const halves = (text: string): [string, string] => { const at = text.indexOf(':'); return [text.slice(0, Math.max(at, 0)), text.slice(at + 1)]; };
  for await (const page of tuples) {
    const rows = page.map((t) => [...halves(t.object), t.relation, ...halves(t.user), t.at ?? null, t.conditional === true]);
    await q.query(`INSERT INTO tuples SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::timestamptz[], $7::boolean[])`,
      [0, 1, 2, 3, 4, 5, 6].map((column) => rows.map((row) => row[column])));
  }
  await q.query('CREATE INDEX ON tuples (object_type, object_id, relation); ANALYZE tuples');
  const rules = [...grantable].flatMap(([type, relations]) => [...relations].map((relation) => [type, relation] as const));
  await q.query('INSERT INTO rules SELECT * FROM unnest($1::text[], $2::text[])', [rules.map(([type]) => type), rules.map(([, relation]) => relation)]);
  for (const { name } of schema.objectTypes) {
    const type = accessTypeName(name);
    await q.query('INSERT INTO types VALUES ($1, $2)', [type, name]);
    await q.query(`INSERT INTO places SELECT $1, o."_id", o."_tenant_id" FROM ${tableOf(options, name)} o
      WHERE o."_id" IN (SELECT object_id FROM tuples WHERE object_type = $1 AND user_type = 'user')`, [type]);
  }
  await q.query('CREATE INDEX ON places (object_type, object_id); ANALYZE places');

  // Relations between objects are compared below. The rest was given to somebody.
  const relations = Object.entries(sources).map(([key, source]) => ({ type: key.split('.')[0]!, relation: key.split('.')[1]!, source }));
  const isRelation = relations.length === 0 ? 'false' : `(t.object_type, t.relation) IN (${relations.map((r) => `(${escapeLiteral(r.type)}, ${escapeLiteral(r.relation)})`).join(', ')})`;
  await q.query(`CREATE TEMP TABLE given ON COMMIT DROP AS
    SELECT t.*, types.name, p.tenant_id, CASE
      WHEN types.name IS NULL THEN 'there is no such object type'
      WHEN NOT EXISTS (SELECT 1 FROM rules r WHERE r.object_type = t.object_type AND r.relation = t.relation) THEN 'the permission rules have no such grant'
      WHEN t.user_type <> 'user' OR t.user_id IN ('', '*') OR t.user_id <> btrim(t.user_id) OR t.user_id LIKE '%#%' THEN 'it is not for one user'
      WHEN t.conditional THEN 'it has a condition'
      WHEN p.tenants IS NULL THEN 'there is no such object'
      WHEN p.tenants > 1 THEN 'more than one tenant has an object with this ID' END AS reason
    FROM tuples t LEFT JOIN types USING (object_type)
      LEFT JOIN (SELECT object_type, object_id, min(tenant_id) tenant_id, count(DISTINCT tenant_id) tenants FROM places GROUP BY 1, 2) p USING (object_type, object_id)
    WHERE NOT ${isRelation}`);
  await q.query(`INSERT INTO access.import_report (kind, object_type, object_id, relation, other, reason)
    SELECT 'grant set aside', object_type, object_id, relation, user_type || ':' || user_id, reason FROM given WHERE reason IS NOT NULL`);
  const { rowCount } = await q.query(`INSERT INTO access.grants (tenant_id, object_type, object_id, relation, user_id, granted_at)
    SELECT tenant_id, name, object_id, relation, user_id, coalesce(at, now()) FROM given WHERE reason IS NULL ON CONFLICT DO NOTHING`);

  for (const { type, relation, source } of relations) await compareRelation(q, options, type, relation, source);
  return rowCount ?? 0;
}

/** From now on the database says which object belongs to which. Where OpenFGA said otherwise, somebody gets access or loses it. */
async function compareRelation(q: PoolClient, options: AccessImportOptions, type: string, relation: string, source: ObjectRelationSource): Promise<void> {
  const { objectTypes, linkTypes } = options.schema;
  let pairs: string;
  let other: string;
  if (source.kind === 'link') {
    const link = linkTypes.find((t) => t.name === source.link)!;
    const isFrom = source.objectIs === 'from';
    other = isFrom ? link.to : link.from;
    pairs = `SELECT DISTINCT "_tenant_id", ${isFrom ? '"_from_id", "_to_id"' : '"_to_id", "_from_id"'} FROM ${tableOf(options, link.name)} WHERE "_deleted_at" IS NULL`;
  } else {
    const { name, fields } = objectTypes.find((t) => accessTypeName(t.name) === type)!;
    const column = pgIdent(physicalName(source.field));
    other = fields.find((f) => f.name === source.field)!.type.name;
    pairs = `SELECT "_tenant_id", "_id", ${column} FROM ${tableOf(options, name)} WHERE "_deleted_at" IS NULL AND ${column} IS NOT NULL`;
  }
  await q.query(`CREATE TEMP TABLE pairs (tenant_id, object_id, other_id) ON COMMIT DROP AS ${pairs}`);
  await q.query('CREATE INDEX ON pairs (object_id, other_id); ANALYZE pairs');
  const values = [type, relation, accessTypeName(other)];
  const same = `t.object_type = $1 AND t.relation = $2 AND t.user_type = $3 AND NOT t.conditional AND t.object_id = p.object_id AND t.user_id = p.other_id`;
  await q.query(`INSERT INTO access.import_report (kind, object_type, object_id, relation, other, reason)
    SELECT 'relation only in OpenFGA', t.object_type, t.object_id, t.relation, t.user_type || ':' || t.user_id, 'no ${source.kind === 'link' ? 'link' : 'field'} says so, so the access that it gave ends'
      FROM tuples t WHERE t.object_type = $1 AND t.relation = $2 AND NOT EXISTS (SELECT 1 FROM pairs p WHERE ${same})`, values);
  const added = `FROM pairs p WHERE NOT EXISTS (SELECT 1 FROM tuples t WHERE ${same})`;
  // v0.4 never told OpenFGA of a field, so that there would be a line for nearly every object.
  await (source.kind === 'link'
    ? q.query(`INSERT INTO access.import_report (kind, tenant_id, object_type, object_id, relation, other, reason)
        SELECT 'relation only in the database', p.tenant_id, $1, p.object_id, $2, $3 || ':' || p.other_id, 'a link says so, so the access that it gives begins' ${added}`, values)
    : q.query(`INSERT INTO access.import_report (kind, object_type, relation, reason)
        SELECT 'relation from now on', $1, $2, count(*) || ' more objects refer to another one in a field, which v0.4 did not count' ${added} HAVING count(*) > 0`, values));
  await q.query('DROP TABLE pairs');
}

/**
 * The type of the person is that of the object with this ID. If there is none, or more than one, a refusal
 * and an opt-out count for every type that it could be, and a consent for none.
 */
async function importConsent(q: PoolClient, options: AccessImportOptions, types: readonly string[], known: readonly string[]): Promise<{ decisions: number; optOuts: number }> {
  // Also those whose pack is not loaded now: their people are still there.
  const candidates = [...options.people];
  for (const type of known) {
    if (!candidates.includes(type) && (await q.query<{ there: boolean }>('SELECT to_regclass($1) IS NOT NULL there', [tableOf(options, type)])).rows[0]!.there) candidates.push(type);
  }
  await q.query(`CREATE TEMP TABLE last_decisions ON COMMIT DROP AS
      SELECT DISTINCT ON (tenant_id, subject_id, purpose) tenant_id, subject_id, purpose, decision, granted_at
        FROM consent.consent_records WHERE subject_type IS NULL ORDER BY tenant_id, subject_id, purpose, seq DESC;
    CREATE TEMP TABLE named ON COMMIT DROP AS SELECT tenant_id, subject_id FROM last_decisions UNION SELECT tenant_id, subject_id FROM access.old_opt_outs;
    CREATE TEMP TABLE people (subject_type text, tenant_id text, subject_id text) ON COMMIT DROP`);
  for (const type of candidates) {
    await q.query(`INSERT INTO people SELECT $1, n.tenant_id, n.subject_id FROM named n
      WHERE EXISTS (SELECT 1 FROM ${tableOf(options, type)} o WHERE o."_tenant_id" = n.tenant_id AND o."_id" = n.subject_id)`, [type]);
  }
  await q.query(`CREATE TEMP TABLE could_be ON COMMIT DROP AS
    SELECT n.tenant_id, n.subject_id, t.subject_type, count(p.subject_type) OVER (PARTITION BY n.tenant_id, n.subject_id) found, p.subject_type IS NOT NULL is_this
      FROM named n CROSS JOIN unnest($1::text[]) t (subject_type) LEFT JOIN people p USING (tenant_id, subject_id, subject_type)`, [candidates]);

  // A type that came later can make a consent uncertain that was not.
  await q.query(`UPDATE access.consent a SET decision = 'unplaced' FROM last_decisions d JOIN could_be c USING (tenant_id, subject_id)
    WHERE c.is_this AND c.found > 1 AND a.decision = 'granted'
      AND NOT EXISTS (SELECT 1 FROM consent.consent_records r WHERE r.tenant_id = a.tenant_id AND r.subject_id = a.subject_id AND r.purpose = a.purpose AND r.subject_type = a.subject_type)
      AND a.tenant_id = d.tenant_id AND a.subject_id = d.subject_id AND a.purpose = d.purpose AND a.subject_type = c.subject_type`);
  const values = [types];
  const { rowCount: decisions } = await q.query(`INSERT INTO access.consent (tenant_id, subject_type, subject_id, purpose, decision, recorded_at)
    SELECT d.tenant_id, c.subject_type, d.subject_id, d.purpose, CASE WHEN d.decision = 'DENY' THEN 'refused' WHEN d.decision = 'GRANT' AND c.found = 1 THEN 'granted' ELSE 'unplaced' END, d.granted_at
      FROM last_decisions d JOIN could_be c USING (tenant_id, subject_id) WHERE (c.is_this OR c.found = 0) AND c.subject_type = ANY ($1) ON CONFLICT DO NOTHING`, values);
  const { rowCount: optOuts } = await q.query(`INSERT INTO access.opt_outs (tenant_id, subject_type, subject_id, recorded_at)
    SELECT o.tenant_id, c.subject_type, o.subject_id, o.opted_out_at
      FROM access.old_opt_outs o JOIN could_be c USING (tenant_id, subject_id) WHERE (c.is_this OR c.found = 0) AND c.subject_type = ANY ($1) ON CONFLICT DO NOTHING`, values);

  // All of them again: a line of an earlier import may be settled, or have another reason.
  await q.query(`DELETE FROM access.import_report WHERE kind IN ('decision not certain', 'opt-out not certain')`);
  const why = `CASE c.found WHEN 0 THEN 'nobody has this ID' ELSE 'more than one type of person has this ID' END`;
  const unsure = `(SELECT DISTINCT tenant_id, subject_id, found FROM could_be WHERE found <> 1) c`;
  await q.query(`INSERT INTO access.import_report (kind, tenant_id, object_id, relation, reason)
    SELECT 'decision not certain', d.tenant_id, d.subject_id, d.purpose, ${why} || CASE d.decision WHEN 'DENY' THEN '; the refusal counts for each' ELSE '; it counts as no consent' END
      FROM last_decisions d JOIN ${unsure} USING (tenant_id, subject_id)
    UNION ALL SELECT 'opt-out not certain', o.tenant_id, o.subject_id, NULL, ${why} || '; it counts for each'
      FROM access.old_opt_outs o JOIN ${unsure} USING (tenant_id, subject_id)`);
  return { decisions: decisions ?? 0, optOuts: optOuts ?? 0 };
}
