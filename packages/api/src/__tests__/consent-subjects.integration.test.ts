/**
 * Consent belongs to a data subject: it applies to the subject's own object and
 * to records that refer to it, and to nothing else.
 *
 * Requires PostgreSQL; set PG_TEST_URL or this is skipped.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parseOdl } from '@openfoundry/odl';
import type { FieldPermissionConfig } from '@openfoundry/security';
import { PG_TEST_URL, pgWorld } from './pg-world.js';
import type { Tenant, World } from './pg-world.js';

const parsed = parseOdl(`
extend schema @namespace(name: "test", version: "0.1.0")

type Patient @objectType { id: ID! @primary  name: String! }
type Ward @objectType { id: ID! @primary  name: String! @searchable }
type DischargeRecord @objectType { id: ID! @primary  patient: Patient!  notes: String @searchable }
type Incident @objectType { id: ID! @primary  patient: Patient  summary: String }
`);
const CARE = new Map([['Patient', { purpose: 'DIRECT_CARE' }]]);

describe.skipIf(!PG_TEST_URL)('which records consent applies to', () => {
  let world: World;
  let t: Tenant;
  let yes: string, no: string, ward: string, d1: string, d2: string, i2: string;
  const others: World[] = [];

  const fill = async (tenant: Tenant): Promise<void> => {
    t = tenant;
    [yes, no] = [await t.create('Patient', { name: 'A' }), await t.create('Patient', { name: 'B' })];
    ward = await t.create('Ward', { name: 'Cardiology' });
    [d1, d2] = [await t.create('DischargeRecord', { patient: yes, notes: 'n1' }), await t.create('DischargeRecord', { patient: no, notes: 'n2' })];
    await t.create('Incident', { patient: no, summary: 's' });
    i2 = await t.create('Incident', { summary: 's' });
    await t.decide(yes, 'granted', { type: 'Patient', purpose: 'DIRECT_CARE' });
  };
  /** The same objects, with other people whose consent counts, or other fields hidden. */
  const withOther = async (subjects: typeof CARE, hidden: FieldPermissionConfig[] = []): Promise<void> => {
    const other = await pgWorld(parsed, subjects, hidden);
    others.push(other);
    await fill(other.tenant());
  };
  beforeAll(async () => { world = await pgWorld(parsed, CARE); });
  afterAll(async () => { await world?.close(); });
  beforeEach(async () => { await fill(world.tenant()); });
  afterEach(async () => { for (const other of others.splice(0)) await other.close(); });

  const query = (name: string, args: Record<string, unknown>) => t.resolvers.Query[name](null, args, t.context());
  const ids = (c: { edges: { node: { id: string } }[] }) => c.edges.map((e) => e.node.id);
  const hitIds = (r: { hits: { node: { id: string } }[] }) => r.hits.map((h) => h.node.id);
  const rest = async (pattern: string, params: Record<string, string> = {}) => {
    const answer = await t.rest('GET', pattern, params);
    expect(answer.status).toBe(200);
    return answer.data;
  };

  it('does not apply to a type with no subject, such as a ward', async () => {
    expect(ids(await query('wards', { first: 10 }))).toEqual([ward]);
    expect(await query('ward', { id: ward })).toMatchObject({ name: 'Cardiology', _consentRestricted: false });
    expect(hitIds(await query('searchWards', { query: 'card' }))).toEqual([ward]);
    expect(await rest('/api/v1/wards')).toHaveLength(1);
    expect(await rest('/api/v1/wards/:id', { id: ward })).toMatchObject({ name: 'Cardiology' });
  });

  it('applies to the subject itself', async () => {
    const patients = await query('patients', { first: 10 });
    expect(ids(patients)).toEqual([yes]);
    expect(patients.totalCount).toBe(1);
    expect(await query('patient', { id: no })).toMatchObject({ id: no, name: null, _consentRestricted: true });
    expect((await rest('/api/v1/patients')).map((p: { id: string }) => p.id)).toEqual([yes]);
  });

  it('applies to a record through the subject it refers to, not its own ID', async () => {
    expect(ids(await query('dischargeRecords', { first: 10 }))).toEqual([d1]);
    expect(hitIds(await query('searchDischargeRecords', { query: 'n' }))).toEqual([d1]);
    expect(await query('dischargeRecord', { id: d1 })).toMatchObject({ notes: 'n1' });
    expect(await query('dischargeRecord', { id: d2 })).toMatchObject({ notes: null, _consentRestricted: true });
  });

  it('still applies when the reference is redacted for the caller', async () => {
    await withOther(CARE, [{ objectType: 'DischargeRecord', alwaysVisible: ['id', 'notes'], fieldsByRole: {} }]);
    expect(ids(await query('dischargeRecords', { first: 10 }))).toEqual([d1]);
    expect(await query('dischargeRecord', { id: d1 })).toMatchObject({ patient: null, _redactedFields: ['patient'] });
    expect(await query('dischargeRecord', { id: d2 })).toMatchObject({ _consentRestricted: true });
  });

  it('withholds a record whose required subject is missing, but not one with none', async () => {
    // As it can be after the field has become required.
    await t.storage.pool.query(`ALTER TABLE "${t.ctx.tenantId.split('-')[0]}"."discharge_record" ALTER COLUMN "patient" DROP NOT NULL`);
    const d3 = await t.create('DischargeRecord', { patient: yes, notes: 'n3' });
    await t.storage.pool.query(`UPDATE "${t.ctx.tenantId.split('-')[0]}"."discharge_record" SET "patient" = NULL WHERE "_id" = $1`, [d3]);
    expect(await query('dischargeRecord', { id: d3 })).toMatchObject({ _consentRestricted: true });
    expect(ids(await query('incidents', { first: 10 }))).toEqual([i2]);
  });

  it('asks for the purpose of each type, and of nobody whom no pack names', async () => {
    await withOther(new Map([['Patient', { purpose: 'RESEARCH' }]]));
    await t.decide(no, 'granted');
    expect(ids(await query('patients', { first: 10 }))).toEqual([no]);
    expect(ids(await query('dischargeRecords', { first: 10 }))).toEqual([d2]);
    await withOther(new Map([['Ward', { purpose: 'DIRECT_CARE' }]]));
    expect(ids(await query('patients', { first: 10 }))).toEqual([yes, no]);
    expect(ids(await query('wards', { first: 10 }))).toEqual([]);
  });

  it('does not take the decision of one type for that of another with the same ID', async () => {
    await withOther(new Map([['Patient', { purpose: 'DIRECT_CARE' }], ['Ward', { purpose: 'DIRECT_CARE' }]]));
    // A ward with the ID of the patient who consents.
    await t.storage.pool.query(`UPDATE "${t.ctx.tenantId.split('-')[0]}"."ward" SET "_id" = $1 WHERE "_id" = $2`, [yes, ward]);
    await t.show('Ward', yes);
    expect(ids(await query('wards', { first: 10 }))).toEqual([]);
    await t.decide(yes, 'granted', { type: 'Ward' });
    expect(ids(await query('wards', { first: 10 }))).toEqual([yes]);
    await t.decide(yes, 'refused');
    expect([ids(await query('wards', { first: 10 })), ids(await query('patients', { first: 10 }))]).toEqual([[yes], []]);
  });
});
