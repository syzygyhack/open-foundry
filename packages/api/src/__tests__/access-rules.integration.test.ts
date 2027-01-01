/**
 * What the packs that we ship say about access, as the gateway enforces it.
 *
 * Requires PostgreSQL; set PG_TEST_URL or this is skipped.
 */
import { resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ActionExecutor } from '@openfoundry/actions';
import { compilePacks, findPacks } from '@openfoundry/packs';
import { createSecurityLayer } from '../config.js';
import { readsFor } from '../reads/index.js';
import { PG_TEST_URL, pgWorld } from './pg-world.js';
import type { Tenant, World } from './pg-world.js';

const packs = compilePacks(findPacks({ dirs: [resolve(import.meta.dirname, '../../../../domain-packs')], names: ['core', 'nhs-acute'] }));

describe.skipIf(!PG_TEST_URL).each([[true, 'shown'], [false, 'withheld']] as const)('the NHS pack, with the exemption for direct care: %s', (exemption, undecided) => {
  let world: World;
  let t: Tenant;
  let ward: string, patient: string;

  beforeAll(async () => { world = await pgWorld(packs.schema, packs.dataSubjects, [], { packs, exemption }); });
  afterAll(async () => { await world?.close(); });
  /** A nurse of a ward, and a patient on it who has decided nothing. */
  beforeEach(async () => {
    t = world.tenant();
    ward = await t.create('Ward', { name: 'W', specialty: 's', capacity: 5 });
    patient = await t.create('Patient', { nhsNumber: '1', name: 'P', dateOfBirth: '1950-01-01', status: 'ACTIVE' });
    await t.storage.createLink(t.ctx, 'AdmittedTo', patient, ward, { admissionDate: '2026-01-01T00:00:00Z', reason: 'r' });
    await t.grant('Ward', ward, 'assigned');
  });

  const seen = async (type: string, id: string): Promise<string> => {
    const reads = readsFor(t.deps, t.context());
    const { is } = await reads.get(type, id);
    // A list says the same.
    expect((await reads.list(type, { offset: 0, limit: 10 })).items.some((o) => o.object._id === id)).toBe(is === 'shown');
    return is;
  };
  /** Whether an action on it goes on, as far as consent is concerned. */
  const consents = async (type: 'Patient' | 'DischargeRecord', id: string): Promise<boolean> => {
    const discharge = packs.schema.actionTypes.find((a) => a.name === 'DischargePatient')!;
    const patientField = discharge.fields.find((f) => f.name === 'patient')!;
    const look = { ...discharge, name: 'Look', fields: [{ ...patientField, name: 'it', type: { ...patientField.type, name: type } }] };
    const { success, errors } = await new ActionExecutor({
      storage: t.storage, dataSubjects: packs.dataSubjects, rules: { pathsOf: () => [], evaluate: async () => true },
      security: { ...createSecurityLayer(t.deps.access, packs.access), checkPermission: async () => ({ allowed: true }) },
    }).execute({ action: 'Look', preconditions: [], effects: [], sideEffects: [] } as never, { it: id }, { id: 'u', type: 'user', roles: [] }, { requestContext: t.ctx }, { ...packs.schema, actionTypes: [look] });
    if (!success) expect(errors).toMatchObject([{ code: 'CONSENT_DENIED' }]);
    return success;
  };

  it('lets in who has the care relationship without a decision, if it is on, and nobody who has none', async () => {
    expect([await seen('Patient', patient), await consents('Patient', patient)]).toEqual([undecided, exemption]);
    await t.storage.pool.query('DELETE FROM access.grants WHERE tenant_id = $1 AND relation = $2', [t.ctx.tenantId, 'assigned']);
    expect([await seen('Patient', patient), await consents('Patient', patient)]).toEqual(['denied', false]);
  });

  it('has a refusal and an opt-out go before it', async () => {
    await t.storage.pool.query(`INSERT INTO access.opt_outs (tenant_id, subject_type, subject_id) VALUES ($1, 'Patient', $2)`, [t.ctx.tenantId, patient]);
    expect([await seen('Patient', patient), await consents('Patient', patient)]).toEqual(['withheld', false]);
    await t.storage.pool.query('DELETE FROM access.opt_outs WHERE tenant_id = $1', [t.ctx.tenantId]);
    await t.decide(patient, 'refused');
    expect([await seen('Patient', patient), await consents('Patient', patient)]).toEqual(['withheld', false]);
    await t.decide(patient, 'granted');
    expect([await seen('Patient', patient), await consents('Patient', patient)]).toEqual(['shown', true]);
  });

  it('asks for it by the care relationship with the patient, and not with their record', async () => {
    const record = await t.create('DischargeRecord', { patient, ward, destination: 'HOME', dischargeDate: '2026-01-01T00:00:00Z' });
    await t.grant('DischargeRecord', record, 'clinician');
    expect([await seen('DischargeRecord', record), await consents('DischargeRecord', record)]).toEqual([undecided, exemption]);
    await t.storage.pool.query('DELETE FROM access.grants WHERE tenant_id = $1 AND relation = $2', [t.ctx.tenantId, 'assigned']);
    expect([await seen('DischargeRecord', record), await consents('DischargeRecord', record)]).toEqual(['withheld', false]);
  });

  it('follows the patient to another ward', async () => {
    await t.decide(patient, 'granted');
    const other = await t.create('Ward', { name: 'X', specialty: 's', capacity: 5 });
    const { items: [stay] } = await t.storage.getLinks(t.ctx, patient, 'AdmittedTo', 'outbound');
    expect(await seen('Patient', patient)).toBe('shown');
    await t.storage.deleteLink(t.ctx, 'AdmittedTo', stay!._id);
    expect(await seen('Patient', patient)).toBe('denied');
    await t.storage.createLink(t.ctx, 'AdmittedTo', patient, other, { admissionDate: '2026-01-02T00:00:00Z', reason: 'r' });
    expect(await seen('Patient', patient)).toBe('denied');
    await t.grant('Ward', other, 'assigned');
    expect(await seen('Patient', patient)).toBe('shown');
  });

  it('does not take a decision for another purpose', async () => {
    await t.decide(patient, 'granted', { purpose: 'RESEARCH' });
    expect(await seen('Patient', patient)).toBe(undecided);
    await t.decide(patient, 'refused', { purpose: 'RESEARCH' });
    expect(await seen('Patient', patient)).toBe(undecided);
  });
});
