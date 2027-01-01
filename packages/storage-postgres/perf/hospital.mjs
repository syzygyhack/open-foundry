/**
 * A hospital in PostgreSQL, large enough to measure permissions on.
 *
 * Tables come from our schema code. Without `real` they have what is planned for lists
 * on top: an index in the order of a page, and IDs compared as bytes.
 */
import { parseAccessRules, parseOdl } from '@openfoundry/odl';
import { createAccessSql, generateAccessDDL } from '../dist/access/index.js';
import { generateAuditDDL } from '../dist/schema/ddl-audit.js';
import { generateLinkTableDDL } from '../dist/schema/ddl-links.js';
import { generateObjectTableDDL } from '../dist/schema/ddl-objects.js';
import { planChanges } from '../dist/schema/pack-changes.js';

/** A connection to a database that is only for this, and a name that nothing else has: all of these scripts write. */
export function connection(name) {
  if (!process.env.PERF_URL) throw new Error('Set PERF_URL to a database that is only for this');
  if (!/^perf_[a-z0-9]+$/.test(name ?? '')) throw new Error('The name must start with "perf_"');
  return process.env.PERF_URL;
}

export const TENANT = 't1';
export const CARE = 'DIRECT_CARE';
export const WARDS = 1000;

export const schema = parseOdl(`
  type Trust @objectType { id: ID! @primary name: String }
  type Site @objectType { id: ID! @primary name: String }
  type Unit @objectType { id: ID! @primary name: String }
  type Ward @objectType { id: ID! @primary name: String }
  type Patient @objectType { id: ID! @primary nhsNumber: String name: String family: String given: String dateOfBirth: Date status: String presentingComplaint: String }
  type Note @objectType { id: ID! @primary patient: Patient text: String }
  type AdmittedTo @linkType(from: "Patient", to: "Ward", cardinality: MANY_TO_ONE) { id: ID! @primary }
  type WardInUnit @linkType(from: "Ward", to: "Unit", cardinality: MANY_TO_ONE) { id: ID! @primary }
  type UnitInSite @linkType(from: "Unit", to: "Site", cardinality: MANY_TO_ONE) { id: ID! @primary }
  type SiteInTrust @linkType(from: "Site", to: "Trust", cardinality: MANY_TO_ONE) { id: ID! @primary }`);

const rules = parseAccessRules(`
  type user
  type trust
    relations
      define manager: [user]
  type site
    relations
      define in_trust: [trust]
      define trust_manager: manager from in_trust
  type unit
    relations
      define in_site: [site]
      define matron: [user]
      define trust_manager: trust_manager from in_site
  type ward
    relations
      define in_unit: [unit]
      define assigned: [user]
      define matron: matron from in_unit
      define trust_manager: trust_manager from in_unit
  type patient
    relations
      define admitted_to: [ward]
      define clinician: [user]
      define viewer: clinician or assigned from admitted_to
      define care_team: assigned from admitted_to
      define viewer_2: matron from admitted_to
      define viewer_4: trust_manager from admitted_to
  type note
    relations
      define about: [patient]
      define viewer: viewer from about`);

const link = (name) => ({ kind: 'link', link: name, objectIs: 'from' });

export const sources = {
  'patient.admitted_to': link('AdmittedTo'), 'ward.in_unit': link('WardInUnit'), 'unit.in_site': link('UnitInSite'), 'site.in_trust': link('SiteInTrust'),
  'note.about': { kind: 'reference', field: 'patient' },
};

export const access = (dataSchema) => createAccessSql({
  rules, schema, dataSchema, accessSchema: `${dataSchema}_access`,
  sources,
  consent: {
    subjects: { ward: [], unit: [], site: [], trust: [], patient: [{ kind: 'self' }], note: [{ kind: 'reference', field: 'patient', required: true }] },
    // Not the permission that is asked for, so it has to be looked up as well.
    purposes: { patient: CARE },
    exemptions: { patient: 'care_team' },
    emergencies: ['patient'],
  },
});

/** Whom each user should see is worked out again in `expected`, in plain SQL. */
export const USERS = {
  // Someone else each time, on one ward.
  anyStaff: { permission: 'viewer', pick: (n) => `s${1 + ((n * 7919) % WARDS)}_${1 + (n % 50)}` },
  none: { permission: 'viewer' },
  thirty: { permission: 'viewer' },
  ward: { permission: 'viewer' },
  onePercent: { permission: 'viewer' },
  recent: { permission: 'viewer' },
  most: { permission: 'viewer' },
  matron: { permission: 'viewer_2' },
  manyUnits: { permission: 'viewer_2' },
  smallTrust: { permission: 'viewer_4' },
  bigTrust: { permission: 'viewer_4' },
  // Sees 5%. With `wave`, they all arrived in the last days.
  newcomers: { permission: 'viewer' },
  // Holds the role of the exemption on one ward, so it has to be looked up for everyone.
  trustAndWard: { permission: 'viewer_4' },
};

/**
 * `admitted`: which part of the patients is on a ward now. Everyone has three ended
 * admissions if `ended`. Wards 981 to 990 hold those who arrived in the last days, and
 * with `wave` wards 931 to 980 too: a stretch of 6% that most people see nothing of.
 */
export async function build(db, name, { patients, admitted, ended, wave, real }) {
  connection(name);
  const s = `"${name}"`;
  const a = `"${name}_access"`;
  await db.query(`DROP SCHEMA IF EXISTS ${s}, ${a} CASCADE; CREATE SCHEMA ${s}`);
  const ddl = [];
  for (const type of schema.objectTypes) {
    ddl.push(...generateObjectTableDDL({
      name: type.name, properties: type.fields.filter((f) => f.name !== 'id').map((f) => ({ name: f.name, type: f.type.name })),
    }, name));
  }
  const indexes = [];
  for (const type of schema.linkTypes) {
    ddl.push(...generateLinkTableDDL({ name: type.name, fromType: type.from, toType: type.to, cardinality: type.cardinality }, name));
  }
  ddl.push(...generateAccessDDL(`${name}_access`));
  // Planned for v0.5: paging, and finding a live object or link without reading its row.
  for (const table of ['patient', 'note', 'ward', 'unit', 'site', 'trust']) {
    indexes.push(`CREATE INDEX ON ${s}."${table}" ("_tenant_id", "_created_at", "_id") WHERE "_deleted_at" IS NULL`);
    indexes.push(`CREATE INDEX ON ${s}."${table}" ("_tenant_id", "_id") INCLUDE ("_type", "_created_at") WHERE "_deleted_at" IS NULL`);
  }
  for (const table of ['admitted_to', 'ward_in_unit', 'unit_in_site', 'site_in_trust']) {
    for (const [one, other] of [['_from_id', '_to_id'], ['_to_id', '_from_id']]) {
      indexes.push(`CREATE INDEX ON ${s}."${table}" ("_tenant_id", "${one}", "${other}") INCLUDE ("_type", "_from_type", "_to_type") WHERE "_deleted_at" IS NULL`);
    }
  }
  indexes.push(`CREATE INDEX ON ${s}."note" ("_tenant_id", "patient") INCLUDE ("_id", "_type") WHERE "_deleted_at" IS NULL`);
  for (const sql of ddl) await db.query(sql);
  // IDs compared as bytes: the language of the database costs half as much again.
  const ids = await db.query(`SELECT format('%I.%I', table_schema, table_name) AS t, string_agg(format('ALTER COLUMN %I TYPE text COLLATE "C"', column_name), ', ') AS c
    FROM information_schema.columns WHERE data_type = 'text' AND (table_schema = $2 OR (table_schema = $1 AND (column_name LIKE '\\_%' OR (table_name = 'note' AND column_name = 'patient')))) GROUP BY 1`, [name, `${name}_access`]);
  if (!real) for (const { t, c } of ids.rows) await db.query(`ALTER TABLE ${t} ${c}`);

  // How things are nested: 1,000 wards, 100 units, 20 sites, 5 trusts. The last ward is
  // alone in a unit, a site and a trust of its own.
  const place = async (table, type, count) => db.query(
    `INSERT INTO ${s}."${table}" ("_tenant_id", "_id", "_type", "name") SELECT '${TENANT}', '${table}' || g, '${type}', '${type} ' || g FROM generate_series(1, ${count}) g`);
  await place('ward', 'Ward', WARDS); await place('unit', 'Unit', 101); await place('site', 'Site', 21); await place('trust', 'Trust', 6);
  const inside = async (table, type, from, to, count, parent) => db.query(
    `INSERT INTO ${s}."${table}" ("_tenant_id", "_id", "_type", "_from_type", "_from_id", "_to_type", "_to_id")
     SELECT '${TENANT}', 'l' || g, '${type}', '${from}', '${from.toLowerCase()}' || g, '${to}', '${to.toLowerCase()}' || (${parent}) FROM generate_series(1, ${count}) g`);
  await inside('ward_in_unit', 'WardInUnit', 'Ward', 'Unit', WARDS, `CASE g WHEN 1000 THEN 101 ELSE 1 + g / 10 END`);
  await inside('unit_in_site', 'UnitInSite', 'Unit', 'Site', 101, `CASE g WHEN 101 THEN 21 ELSE 1 + (g - 1) / 5 END`);
  await inside('site_in_trust', 'SiteInTrust', 'Site', 'Trust', 21, `CASE g WHEN 21 THEN 6 ELSE 1 + (g - 1) / 4 END`);

  await db.query(`SELECT setseed(0.42)`);
  await db.query(`CREATE TEMP TABLE people AS
    SELECT g, 'p' || g AS id, on_ward, CASE WHEN on_ward THEN 1 + floor(random() * ${WARDS})::int END AS ward
    FROM (SELECT g, random() < ${admitted} AS on_ward FROM generate_series(1, ${patients}) g) x`);
  await db.query(`INSERT INTO ${s}."patient" ("_tenant_id", "_id", "_type", "_created_at", "nhs_number", "name", "family", "given", "date_of_birth", "status", "presenting_complaint")
    SELECT '${TENANT}', id, 'Patient', CASE WHEN ward BETWEEN ${wave ? 931 : 981} AND 990 THEN now() - random() * interval '3 days' ELSE now() - interval '3 days' - random() * interval '900 days' END,
      lpad(g::text, 10, '0'), 'Patient Number ' || g, 'Number' || g, 'Patient', date '1930-01-01' + (random() * 33000)::int, CASE WHEN on_ward THEN 'ADMITTED' ELSE 'DISCHARGED' END, 'Chest pain, started this morning'
    FROM people`);
  await db.query(`INSERT INTO ${s}."admitted_to" ("_tenant_id", "_id", "_type", "_from_type", "_from_id", "_to_type", "_to_id")
    SELECT '${TENANT}', 'a' || g, 'AdmittedTo', 'Patient', id, 'Ward', 'ward' || ward FROM people WHERE on_ward`);
  if (ended) {
    await db.query(`INSERT INTO ${s}."admitted_to" ("_tenant_id", "_id", "_type", "_from_type", "_from_id", "_to_type", "_to_id", "_created_at", "_deleted_at")
      SELECT '${TENANT}', 'e' || n || '_' || g, 'AdmittedTo', 'Patient', id, 'Ward', 'ward' || (1 + floor(random() * ${WARDS})::int), now() - interval '500 days', now() - interval '490 days'
      FROM people, generate_series(1, 3) n`);
  }
  await db.query(`INSERT INTO ${s}."note" ("_tenant_id", "_id", "_type", "_created_at", "patient", "text")
    SELECT '${TENANT}', 'n' || g, 'Note', now() - random() * interval '900 days', id, 'Seen on the round, no change' FROM people`);
  // 1% refused, half have not decided, the rest agreed. 2% opted out.
  await db.query(`INSERT INTO ${a}."consent" ("tenant_id", "subject_type", "subject_id", "purpose", "decision")
    SELECT '${TENANT}', 'Patient', id, '${CARE}', CASE WHEN x < 0.01 THEN 'refused' ELSE 'granted' END FROM (SELECT id, random() AS x FROM people) y WHERE x < 0.5`);
  await db.query(`INSERT INTO ${a}."opt_outs" ("tenant_id", "subject_type", "subject_id") SELECT '${TENANT}', 'Patient', id FROM people WHERE random() < 0.02`);
  const grant = (user, type, relation, ids) => db.query(
    `INSERT INTO ${a}."grants" ("tenant_id", "object_type", "object_id", "relation", "user_id") SELECT '${TENANT}', '${type}', id, '${relation}', ${user} FROM (${ids}) q(id, g)`);
  const wards = (from, to) => `SELECT 'ward' || g, g FROM generate_series(${from}, ${to}) g`;
  // 50 staff on each ward.
  await db.query(`INSERT INTO ${a}."grants" ("tenant_id", "object_type", "object_id", "relation", "user_id")
    SELECT '${TENANT}', 'Ward', 'ward' || w, 'assigned', 's' || w || '_' || n FROM generate_series(1, ${WARDS}) w, generate_series(1, 50) n`);
  await grant(`'thirty'`, 'Patient', 'clinician', `SELECT id, g FROM people WHERE g % ${Math.floor(patients / 30)} = 7 LIMIT 30`);
  await grant(`'ward'`, 'Ward', 'assigned', wards(7, 7));
  await grant(`'onePercent'`, 'Ward', 'assigned', wards(101, 110));
  await grant(`'recent'`, 'Ward', 'assigned', wards(981, 990));
  await grant(`'newcomers'`, 'Ward', 'assigned', wards(931, 980));
  await grant(`'most'`, 'Ward', 'assigned', wards(1, 800));
  await grant(`'matron'`, 'Unit', 'matron', `VALUES ('unit3', 1)`);
  await grant(`'manyUnits'`, 'Unit', 'matron', `SELECT 'unit' || g, g FROM generate_series(1, 80) g`);
  await grant(`'smallTrust'`, 'Trust', 'manager', `VALUES ('trust6', 1)`);
  await grant(`'bigTrust'`, 'Trust', 'manager', `SELECT 'trust' || g, g FROM generate_series(1, 4) g`);
  await grant(`'trustAndWard'`, 'Trust', 'manager', `SELECT 'trust' || g, g FROM generate_series(1, 4) g`);
  await grant(`'trustAndWard'`, 'Ward', 'assigned', wards(7, 7));
  await db.query(`DROP TABLE people`);
  if (real) {
    // What a gateway adds to tables of v0.4 when it starts.
    const properties = ({ fields }) => fields.filter((f) => f.name !== 'id').map((f) => ({ name: f.name, type: f.type.name }));
    const { statements, problems } = await planChanges(db, {
      version: 1,
      objectTypes: schema.objectTypes.map((type) => ({ name: type.name, properties: properties(type) })),
      linkTypes: schema.linkTypes.map((type) => ({ name: type.name, fromType: type.from, toType: type.to, cardinality: type.cardinality, properties: [] })),
    }, name);
    if (problems.length > 0) throw new Error(problems.map(({ text }) => text).join('\n'));
    const start = Date.now();
    for (const { text } of statements) await db.query(text);
    console.log(`${statements.length} changes at the start of the gateway took ${Date.now() - start} ms`);
  } else {
    for (const sql of indexes) await db.query(sql);
  }
  await db.query(`CREATE SCHEMA IF NOT EXISTS "audit"`);
  for (const sql of generateAuditDDL()) await db.query(sql);
  await db.query(`CREATE TABLE IF NOT EXISTS "public"."outbox" ("id" BIGSERIAL PRIMARY KEY, "tenant_id" TEXT NOT NULL, "topic" TEXT NOT NULL, "payload" JSONB NOT NULL, "sent_at" TIMESTAMPTZ)`);
  await db.query('VACUUM ANALYZE');
}

/** Whom a user should see, joined up by hand and not by the code that is measured. */
export async function expected(db, name, user, withConsent) {
  const s = `"${name}"`;
  const a = `"${name}_access"`;
  const { rows } = await db.query(`
    WITH mine AS (SELECT object_type, object_id FROM ${a}.grants WHERE user_id = $1),
    wards AS (
      SELECT object_id AS id FROM mine WHERE object_type = 'Ward'
      UNION SELECT w._from_id FROM ${s}.ward_in_unit w JOIN mine ON object_type = 'Unit' AND object_id = w._to_id
      UNION SELECT w._from_id FROM ${s}.ward_in_unit w JOIN ${s}.unit_in_site u ON u._from_id = w._to_id JOIN ${s}.site_in_trust t ON t._from_id = u._to_id JOIN mine ON object_type = 'Trust' AND object_id = t._to_id
    ),
    direct AS (SELECT object_id AS id FROM mine WHERE object_type = 'Patient'),
    onward AS (SELECT l._from_id AS id FROM ${s}.admitted_to l JOIN wards ON wards.id = l._to_id WHERE l._deleted_at IS NULL),
    -- Without a decision, only those on a ward that the user is assigned to.
    team AS (SELECT l._from_id AS id FROM ${s}.admitted_to l JOIN mine ON object_type = 'Ward' AND object_id = l._to_id WHERE l._deleted_at IS NULL)
    SELECT count(*)::int AS n FROM (SELECT id FROM direct UNION SELECT id FROM onward) p
    LEFT JOIN ${a}.consent c ON c.subject_id = p.id
    WHERE NOT $2 OR c.decision = 'granted' OR (c.decision IS NULL AND p.id IN (SELECT id FROM team) AND p.id NOT IN (SELECT subject_id FROM ${a}.opt_outs))`, [user, withConsent]);
  return rows[0].n;
}
