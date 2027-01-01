/**
 * What v0.4 kept in OpenFGA and in its tables for consent becomes what the permission checks in SQL read.
 * What is not certain gives nobody access, and is in the report. Set PG_TEST_URL or this is skipped.
 */
import { resolve } from 'node:path';
import { compilePacks, findPacks } from '@openfoundry/packs';
import { accessTypeName } from '@openfoundry/odl';
import type { OntologySchema } from '@openfoundry/spi';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PostgresStorageProvider } from '../../postgres-storage-provider.js';
import { importAccess, notImported } from '../import.js';
import type { RelationTuple } from '../import.js';

const PG_TEST_URL = process.env['PG_TEST_URL'];
const packs = compilePacks(findPacks({ dirs: [resolve(import.meta.dirname, '../../../../../domain-packs')], names: ['nhs-acute', 'supply-chain'] }));

describe.skipIf(!PG_TEST_URL)('the import of access from v0.4', () => {
  const name = `of_import_${process.pid}`;
  let admin: Client;
  let made = false;
  let provider: PostgresStorageProvider;
  let marksOfNew: unknown[];
  let connection: { host: string; port: number; user: string; password: string };
  const people = ['Patient', 'Consultant'];
  const sql = async (text: string, values?: unknown[]) => (await provider.pool.query<Record<string, unknown>>(text, values)).rows;

  beforeAll(async () => {
    admin = new Client({ connectionString: PG_TEST_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name} TEMPLATE template0`);
    made = true;
    const url = new URL(PG_TEST_URL!);
    connection = { host: url.hostname, port: Number(url.port || 5432), user: decodeURIComponent(url.username), password: decodeURIComponent(url.password) };
    provider = new PostgresStorageProvider({ ...connection, database: name });
    const schema: OntologySchema = {
      version: 1,
      objectTypes: packs.schema.objectTypes.map((t) => ({
        name: t.name,
        properties: t.fields.filter((f) => !f.directives.some((d) => ['primary', 'computed', 'link'].includes(d.kind))).map((f) => ({ name: f.name, type: f.type.name })),
      })),
      linkTypes: packs.schema.linkTypes.map((t) => ({ name: t.name, fromType: t.from, toType: t.to, cardinality: t.cardinality, properties: [] })),
    };
    await provider.applySchema({ tenantId: 't', actorId: 'a' }, schema);
    marksOfNew = (await sql('SELECT what FROM access.imported')).map((r) => r['what']);
  }, 200_000);
  afterAll(async () => {
    await provider?.close();
    if (made) await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  }, 200_000);
  beforeEach(async () => {
    await sql(`TRUNCATE access.grants, access.consent, access.opt_outs, access.imported, access.import_report, consent.consent_records, access.old_opt_outs,
      public.patient, public.ward, public.consultant, public.purchase_order, public.supplier, public.admitted_to`);
    // As v0.4 has it.
    await sql(`CREATE TABLE IF NOT EXISTS consent.opt_outs (tenant_id text NOT NULL DEFAULT 'default', subject_id text NOT NULL, opted_out_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (tenant_id, subject_id))`);
    await sql('TRUNCATE consent.opt_outs');
  });

  const object = (type: string, id: string, { tenant = 'a', deleted = false } = {}) => (
    sql(`INSERT INTO public.${accessTypeName(type)} (_tenant_id, _id, _type, _deleted_at) VALUES ($1, $2, $3, $4)`, [tenant, id, type, deleted ? new Date() : null]));
  const admit = (patient: string, ward: string, deleted = false) => (
    sql(`INSERT INTO public.admitted_to (_tenant_id, _id, _type, _from_type, _from_id, _to_type, _to_id, _deleted_at) VALUES ('a', gen_random_uuid()::text, 'AdmittedTo', 'Patient', $1, 'Ward', $2, $3)`, [patient, ward, deleted ? new Date() : null]));
  /** As v0.4 wrote it, without the type of the person. */
  const decided = (id: string, decision: string, purpose = 'DIRECT_CARE', tenant = 'a') => (
    sql(`INSERT INTO consent.consent_records (tenant_id, subject_id, purpose, decision, granted_at) VALUES ($1, $2, $3, $4, '2026-01-02T03:04:05Z')`, [tenant, id, purpose, decision]));
  async function* pages(tuples: RelationTuple[]): AsyncGenerator<RelationTuple[]> { for (let i = 0; i < tuples.length; i += 2) yield tuples.slice(i, i + 2); }
  const tuple = (text: string, more: Partial<RelationTuple> = {}): RelationTuple => {
    const [user, relation, of] = text.split(' ') as [string, string, string];
    return { user, relation, object: of, at: '2025-06-07T08:09:10Z', ...more };
  };
  const run = (tuples: RelationTuple[] | undefined, types = people) => importAccess(provider.pool, {
    schema: packs.schema, sources: packs.relations, grantable: new Map([['patient', new Set(['clinician'])], ['ward', new Set(['assigned'])], ['gone', new Set(['viewer'])]]), people: types, ...(tuples && { tuples: pages(tuples) }),
  });
  const grants = async () => (await sql(`SELECT concat_ws(' ', tenant_id, object_type, object_id, relation, user_id) g FROM access.grants`)).map((r) => r['g']).sort();
  const report = async () => (await sql(`SELECT concat_ws(' | ', kind, tenant_id, object_type, object_id, relation, other, reason) r FROM access.import_report`)).map((r) => r['r']).sort();
  const consent = async () => (await sql(`SELECT concat_ws(' ', tenant_id, subject_type, subject_id, purpose, decision) c FROM access.consent`)).map((r) => r['c']).sort();

  it('has no grants to bring over into a new database', () => {
    expect(marksOfNew).toEqual(['grants']);
  });

  it('places a grant in the tenant that has the object, deleted or not', async () => {
    await object('Patient', 'p1');
    await object('Patient', 'p2', { tenant: 'b', deleted: true });
    await object('Ward', 'p1', { tenant: 'b' });
    expect(await run(['user:u clinician patient:p1', 'user:u clinician patient:p2', 'user:x:y assigned ward:p1'].map((t) => tuple(t)))).toMatchObject({ grants: 3, report: 0 });
    expect(await grants()).toEqual(['a Patient p1 clinician u', 'b Patient p2 clinician u', 'b Ward p1 assigned x:y']);
    expect(await sql('SELECT DISTINCT granted_by, granted_at FROM access.grants')).toEqual([{ granted_by: null, granted_at: new Date('2025-06-07T08:09:10Z') }]);
  });

  it('sets a grant aside that it cannot place, and says why', async () => {
    for (const tenant of ['a', 'b']) await object('Ward', 'twice', { tenant });
    await object('Patient', 'p1');
    await run([
      tuple('user:u assigned ward:twice'), tuple('user:u clinician patient:nobody'), tuple('user:u owner patient:p1'), tuple('user:u viewer gone:1'),
      tuple('user:* clinician patient:p1'), tuple('user: clinician patient:p1'), { user: 'user:  ', relation: 'clinician', object: 'patient:p1' }, tuple('ward:w#assigned clinician patient:p1'), tuple('ward:w clinician patient:p1'), tuple('user:u clinician patient:p1', { conditional: true }),
      tuple('user1 clinician patient:p1'), { user: 'user: u', relation: 'clinician', object: 'patient:p1' }, tuple('user:u clinician patient1'),
    ]);
    expect(await grants()).toEqual([]);
    expect(await report()).toEqual([
      'grant set aside |  | patient1 | clinician | user:u | there is no such object type',
      'grant set aside | gone | 1 | viewer | user:u | there is no such object type',
      'grant set aside | patient | nobody | clinician | user:u | there is no such object',
      'grant set aside | patient | p1 | clinician | :user1 | it is not for one user',
      'grant set aside | patient | p1 | clinician | user:   | it is not for one user',
      'grant set aside | patient | p1 | clinician | user: u | it is not for one user',
      'grant set aside | patient | p1 | clinician | user: | it is not for one user',
      'grant set aside | patient | p1 | clinician | user:* | it is not for one user',
      'grant set aside | patient | p1 | clinician | user:u | it has a condition',
      'grant set aside | patient | p1 | clinician | ward:w | it is not for one user',
      'grant set aside | patient | p1 | clinician | ward:w#assigned | it is not for one user',
      'grant set aside | patient | p1 | owner | user:u | the permission rules have no such grant',
      'grant set aside | ward | twice | assigned | user:u | more than one tenant has an object with this ID',
    ]);
  });

  it('takes relations between objects from the links, and reports where OpenFGA said otherwise', async () => {
    for (const id of ['stays', 'left', 'moved']) await object('Patient', id);
    for (const id of ['w1', 'w2']) await object('Ward', id);
    await object('Supplier', 's');
    await sql(`INSERT INTO public.purchase_order (_tenant_id, _id, _type, supplier) VALUES ('a', 'o1', 'PurchaseOrder', 's'), ('a', 'o2', 'PurchaseOrder', 's')`);
    await admit('stays', 'w1');
    await admit('left', 'w1', true);
    await admit('moved', 'w2');
    await run([
      'ward:w1 admitted_to patient:stays', 'ward:w1 admitted_to patient:left', 'ward:w1 admitted_to patient:moved',
      // The gateway of v0.4 never wrote these, so that somebody did by hand.
      'supplier:s ordered_from purchase_order:o1', 'supplier:other ordered_from purchase_order:o2',
    ].map((t) => tuple(t)));
    expect(await grants()).toEqual([]);
    expect(await report()).toEqual([
      'relation from now on | purchase_order | ordered_from | 1 more objects refer to another one in a field, which v0.4 did not count',
      'relation only in OpenFGA | patient | left | admitted_to | ward:w1 | no link says so, so the access that it gave ends',
      'relation only in OpenFGA | patient | moved | admitted_to | ward:w1 | no link says so, so the access that it gave ends',
      'relation only in OpenFGA | purchase_order | o2 | ordered_from | supplier:other | no field says so, so the access that it gave ends',
      'relation only in the database | a | patient | moved | admitted_to | ward:w2 | a link says so, so the access that it gives begins',
    ]);
  });

  it('takes the last decision of each person for each purpose, with the type of the person', async () => {
    await object('Patient', 'p1');
    await object('Consultant', 'c1', { deleted: true });
    await decided('p1', 'GRANT');
    await decided('p1', 'DENY');
    await decided('p1', 'DENY', 'RESEARCH');
    await decided('p1', 'GRANT', 'RESEARCH');
    await decided('c1', 'GRANT');
    expect(await run([])).toMatchObject({ decisions: 3, report: 0 });
    expect(await consent()).toEqual(['a Consultant c1 DIRECT_CARE granted', 'a Patient p1 DIRECT_CARE refused', 'a Patient p1 RESEARCH granted']);
    expect(await sql('SELECT DISTINCT recorded_by, recorded_at FROM access.consent')).toEqual([{ recorded_by: null, recorded_at: new Date('2026-01-02T03:04:05Z') }]);
  });

  it('keeps a refusal whose person is not certain for every type, and counts a consent for none', async () => {
    for (const type of people) await object(type, 'both');
    await object('Patient', 'elsewhere', { tenant: 'b' });
    for (const [id, decision] of [['both', 'DENY'], ['elsewhere', 'DENY']] as const) await decided(id, decision);
    await decided('both', 'GRANT', 'RESEARCH');
    await decided('nobody', 'GRANT');
    await run([]);
    expect(await consent()).toEqual(people.flatMap((type) => [
      `a ${type} both DIRECT_CARE refused`, `a ${type} both RESEARCH unplaced`, `a ${type} elsewhere DIRECT_CARE refused`, `a ${type} nobody DIRECT_CARE unplaced`,
    ]).sort());
    expect(await report()).toEqual([
      'decision not certain | a | both | DIRECT_CARE | more than one type of person has this ID; the refusal counts for each',
      'decision not certain | a | both | RESEARCH | more than one type of person has this ID; it counts as no consent',
      'decision not certain | a | elsewhere | DIRECT_CARE | nobody has this ID; the refusal counts for each',
      'decision not certain | a | nobody | DIRECT_CARE | nobody has this ID; it counts as no consent',
    ]);
  });

  it('keeps opt-outs, for every type if the person is not certain', async () => {
    await object('Patient', 'p1');
    await sql(`INSERT INTO consent.opt_outs (tenant_id, subject_id) VALUES ('a', 'p1'), ('a', 'nobody')`);
    expect(await run([])).toMatchObject({ optOuts: 3, report: 1 });
    expect((await sql(`SELECT concat_ws(' ', tenant_id, subject_type, subject_id) o FROM access.opt_outs`)).map((r) => r['o']).sort()).toEqual(['a Consultant nobody', 'a Patient nobody', 'a Patient p1']);
    expect(await report()).toEqual(['opt-out not certain | a | nobody | nobody has this ID; it counts for each']);
  });

  it('moves opt-outs, so that one that somebody still writes to the old table fails', async () => {
    await sql(`INSERT INTO consent.opt_outs (tenant_id, subject_id) VALUES ('a', 'p1')`);
    await run([]);
    await expect(sql(`INSERT INTO consent.opt_outs (tenant_id, subject_id) VALUES ('a', 'p2')`)).rejects.toThrow('does not exist');
    expect(await sql('SELECT tenant_id, subject_id FROM access.old_opt_outs')).toEqual([{ tenant_id: 'a', subject_id: 'p1' }]);
    // Also where no pack names anybody, and there is nothing else to import.
    await sql(`CREATE TABLE consent.opt_outs (tenant_id text, subject_id text, opted_out_at timestamptz)`);
    await run(undefined, []);
    await expect(sql('SELECT 1 FROM consent.opt_outs')).rejects.toThrow('does not exist');
    // They still count for a type of person that comes later.
    await sql(`DELETE FROM access.imported WHERE what = 'consent of Consultant'; DELETE FROM access.opt_outs`);
    await run([]);
    expect(await sql('SELECT subject_type, subject_id FROM access.opt_outs')).toEqual([{ subject_type: 'Consultant', subject_id: 'p1' }]);
  });

  it('leaves what was decided since', async () => {
    await object('Patient', 'p1');
    await decided('p1', 'GRANT');
    await sql(`INSERT INTO access.consent (tenant_id, subject_type, subject_id, purpose, decision, recorded_by) VALUES ('a', 'Patient', 'p1', 'DIRECT_CARE', 'refused', 'boss')`);
    await sql(`INSERT INTO consent.consent_records (tenant_id, subject_id, purpose, decision, granted_at, subject_type) VALUES ('a', 'p1', 'DIRECT_CARE', 'DENY', now(), 'Patient')`);
    await run([]);
    expect(await sql('SELECT decision, recorded_by FROM access.consent')).toEqual([{ decision: 'refused', recorded_by: 'boss' }]);
  });

  it('runs once, and leaves what has been given since', async () => {
    await object('Patient', 'p1');
    await sql(`INSERT INTO access.grants (tenant_id, object_type, object_id, relation, user_id, granted_by) VALUES ('a', 'Patient', 'p1', 'clinician', 'new', 'boss')`);
    for (const tenant of ['a', 'b']) await object('Ward', 'twice', { tenant });
    await run([tuple('user:u clinician patient:p1'), tuple('user:u assigned ward:twice')]);
    expect(await grants()).toEqual(['a Patient p1 clinician new', 'a Patient p1 clinician u']);
    expect(await run([tuple('user:late clinician patient:p1')])).toBeUndefined();
    expect(await grants()).toEqual(['a Patient p1 clinician new', 'a Patient p1 clinician u']);
  });

  it('gives refusals to a type of person that a pack brings later', async () => {
    await object('Patient', 'p1');
    await decided('p1', 'DENY');
    await run([], ['Consultant']);
    expect(await consent()).toEqual(['a Consultant p1 DIRECT_CARE refused']);
    // Since v0.5 a decision says of what type the person is, so this one is about no patient.
    await sql(`INSERT INTO consent.consent_records (tenant_id, subject_id, purpose, decision, granted_at, subject_type) VALUES ('a', 'c1', 'DIRECT_CARE', 'DENY', now(), 'Consultant')`);
    await run([], people);
    expect(await consent()).toEqual(['a Consultant p1 DIRECT_CARE refused', 'a Patient p1 DIRECT_CARE refused']);
  });

  it('takes a consent back that is not certain any more with a later type of person', async () => {
    for (const type of people) await object(type, 'both');
    await decided('both', 'GRANT');
    await decided('both', 'GRANT', 'RESEARCH');
    await run([], ['Patient']);
    await sql(`INSERT INTO consent.consent_records (tenant_id, subject_id, purpose, decision, granted_at, subject_type) VALUES ('a', 'both', 'RESEARCH', 'GRANT', now(), 'Patient')`);
    expect(await consent()).toEqual(['a Patient both DIRECT_CARE granted', 'a Patient both RESEARCH granted']);
    await run([], people);
    // What was decided since stays.
    expect(await consent()).toEqual(['a Consultant both DIRECT_CARE unplaced', 'a Consultant both RESEARCH unplaced', 'a Patient both DIRECT_CARE unplaced', 'a Patient both RESEARCH granted']);
    await run([], [...people, 'Staff']);
    expect(await report()).toHaveLength(2);
  });

  it('remembers a type of person whose pack is gone for a while', async () => {
    for (const type of people) await object(type, 'both');
    await decided('both', 'GRANT');
    await run([], ['Patient']);
    await run([], ['Consultant']);
    expect(await consent()).toEqual(['a Consultant both DIRECT_CARE unplaced', 'a Patient both DIRECT_CARE unplaced']);
  });

  it('takes a line out of the report when it is settled', async () => {
    await object('Consultant', 'c1');
    await decided('c1', 'GRANT');
    expect(await run([], ['Patient'])).toMatchObject({ report: 1 });
    expect(await run([], people)).toMatchObject({ report: 0 });
    expect([await report(), await consent()]).toEqual([[], ['a Consultant c1 DIRECT_CARE granted', 'a Patient c1 DIRECT_CARE unplaced']]);
  });

  it('touches no table of somebody else that has the name of one of its own', async () => {
    await sql('CREATE TABLE public.pairs (tenant_id text, object_id text, other_id text)');
    await sql(`ALTER DATABASE ${name} SET search_path = public, pg_temp`);
    const { host, port, user, password } = connection;
    const other = new PostgresStorageProvider({ host, port, user, password, database: name });
    try {
      await importAccess(other.pool, { schema: packs.schema, sources: packs.relations, grantable: new Map(), people, tuples: pages([]) });
      expect(await sql(`SELECT to_regclass('public.pairs') IS NOT NULL there`)).toEqual([{ there: true }]);
    } finally {
      await other.close();
      await sql(`ALTER DATABASE ${name} RESET search_path`);
      await sql('DROP TABLE IF EXISTS public.pairs');
    }
  });

  it('says what is not imported: grants where there is no OpenFGA to read, and the consent of a type that no pack had', async () => {
    await object('Patient', 'p1');
    await run(undefined, ['Patient']);
    expect(await notImported(provider.pool, people)).toEqual(['grants', 'consent of Consultant']);
    expect(await run([tuple('user:u clinician patient:p1')])).toMatchObject({ grants: 1 });
    expect(await notImported(provider.pool, people)).toEqual([]);
  });

  it('leaves nothing if it is cut short, and then begins again', async () => {
    await object('Patient', 'p1');
    await decided('p1', 'DENY');
    async function* broken(): AsyncGenerator<RelationTuple[]> { yield [tuple('user:u clinician patient:p1')]; throw new Error('OpenFGA is gone'); }
    const options = { schema: packs.schema, sources: packs.relations, grantable: new Map([['patient', new Set(['clinician'])]]), people };
    await expect(importAccess(provider.pool, { ...options, tuples: broken() })).rejects.toThrow('OpenFGA is gone');
    expect([await grants(), await consent(), await sql('SELECT * FROM access.imported')]).toEqual([[], [], []]);
    expect(await run([tuple('user:u clinician patient:p1')])).toMatchObject({ grants: 1, decisions: 1 });
  });

  it('is done by one of two gateways that start together', async () => {
    await object('Patient', 'p1');
    const results = await Promise.all([1, 2].map(() => run([tuple('user:u clinician patient:p1')])));
    expect(results.filter(Boolean)).toHaveLength(1);
  });
});
