/**
 * Emergency access: for an hour a refusal does not count for one user and one person. By the rules of the NHS pack,
 * in which whoever is assigned to the ward may open it.
 *
 * Requires PostgreSQL; set PG_TEST_URL or this is skipped.
 */
import { resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActionExecutor } from '@openfoundry/actions';
import { compilePacks, findPacks } from '@openfoundry/packs';
import { AuditWriter } from '@openfoundry/security';
import { PostgresAuditStore, PostgresEmergencyStore } from '@openfoundry/storage-postgres';
import { createSecurityLayer } from '../config.js';
import { generateEmergencyRoutes } from '../emergency/router.js';
import { createFhirRouter } from '../fhir/index.js';
import { readsFor } from '../reads/index.js';
import { PG_TEST_URL, pgWorld } from './pg-world.js';
import type { Tenant, World } from './pg-world.js';

const packs = compilePacks(findPacks({ dirs: [resolve(import.meta.dirname, '../../../../domain-packs')], names: ['core', 'nhs-acute'] }));

describe.skipIf(!PG_TEST_URL)('emergency access', () => {
  let world: World;
  let t: Tenant;
  let audit: PostgresAuditStore;
  let ward: string, patient: string, other: string, record: string;

  beforeAll(async () => { world = await pgWorld(packs.schema, packs.dataSubjects, [], { packs, exemption: true }); });
  afterAll(async () => { await world?.close(); });
  beforeEach(async () => {
    vi.restoreAllMocks();
    t = world.tenant();
    audit = new PostgresAuditStore(t.storage.pool);
    Object.assign(t.deps, { emergencies: new PostgresEmergencyStore(t.storage.pool), auditWriter: new AuditWriter(audit) });
    ward = await t.create('Ward', { name: 'W', specialty: 's', capacity: 5 });
    await t.grant('Ward', ward, 'assigned');
    const admitted = async (nhsNumber: string) => {
      const id = await t.create('Patient', { nhsNumber, name: `P${nhsNumber}`, dateOfBirth: '1950-01-01', status: 'ACTIVE' });
      await t.storage.createLink(t.ctx, 'AdmittedTo', id, ward, { admissionDate: '2026-01-01T00:00:00Z', reason: 'r' });
      await t.decide(id, 'refused');
      return id;
    };
    [patient, other] = [await admitted('1'), await admitted('2')];
    record = await t.create('DischargeRecord', { patient, ward, destination: 'HOME', dischargeDate: '2026-01-01T00:00:00Z' });
    await t.grant('DischargeRecord', record, 'clinician');
  });

  const as = (user: string) => ({ ...t.context(), user: { ...t.user, id: user } });
  const call = async (method: 'POST' | 'DELETE', given: unknown, user = 'u') => {
    const route = generateEmergencyRoutes(t.deps).find((r) => r.method === method)!;
    const { status, body } = await route.handler({ method, path: '', query: {}, params: method === 'DELETE' ? { id: given } : {}, body: method === 'POST' ? given : undefined } as never, as(user));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status, ...(body as any) };
  };
  const open = async (subject = patient, user = 'u'): Promise<string> => {
    const { status, data } = await call('POST', { subject, reason: 'Unconscious' }, user);
    expect(status).toBe(200);
    return data.id;
  };
  const seen = async (type: string, id: string, user = 'u') => (await readsFor(t.deps, as(user)).get(type, id)).is;
  const all = async (user = 'u') => (await readsFor(t.deps, as(user)).list('Patient', { offset: 0, limit: 10 }));
  const rows = async (sql: string) => (await t.storage.pool.query<Record<string, unknown>>(sql, [t.ctx.tenantId])).rows;
  const audited = () => rows(`SELECT op_type, op_object_type, op_object_id, code, detail FROM audit.audit_records WHERE tenant_id = $1 AND op_object_type = 'emergency_access' ORDER BY timestamp, id`);
  const expire = () => rows(`UPDATE access.emergency SET expires_at = now() - interval '1 second' WHERE tenant_id = $1`);

  it('lifts the refusal of one person for one user, wherever it counts', async () => {
    await t.storage.pool.query(`INSERT INTO access.grants (tenant_id, object_type, object_id, relation, user_id) VALUES ($1, 'Ward', $2, 'assigned', 'v')`, [t.ctx.tenantId, ward]);
    expect([await seen('Patient', patient), await seen('DischargeRecord', record), (await all()).total]).toEqual(['withheld', 'withheld', 0]);
    const answer = await call('POST', { subjectType: 'Patient', subject: patient, reason: ' Unconscious ' });
    expect(answer).toEqual({ status: 200, data: { id: expect.any(String), subjectType: 'Patient', subject: patient, purpose: 'DIRECT_CARE', expiresAt: expect.any(String) } });
    const left = Date.parse(answer.data.expiresAt) - Date.now();
    expect([left > 59 * 60_000, left < 61 * 60_000]).toEqual([true, true]);

    expect([await seen('Patient', patient), await seen('DischargeRecord', record)]).toEqual(['shown', 'shown']);
    const list = await all();
    expect([list.items.map((o) => o.object._id), list.total]).toEqual([[patient], 1]);
    expect((await readsFor(t.deps, t.context()).versions('Patient', patient))).toMatchObject({ is: 'shown', versions: [{}] });
    expect((await readsFor(t.deps, t.context()).links('Patient', patient, 'AdmittedTo', 'outbound', { offset: 0, limit: 5 }))).toMatchObject({ total: 1 });
    const security = createSecurityLayer(t.deps.access, packs.access);
    expect([...(await security.allowing({ id: 'u', type: 'user', roles: [] }, 'Patient', [patient, other], t.ctx)).keys()]).toEqual([patient]);
    expect((await createFhirRouter({ deps: t.deps })({ method: 'GET', path: `Patient/${patient}`, query: {}, user: t.user } as never) as { status: number }).status).toBe(200);
    // Nobody else, and no one else.
    expect([await seen('Patient', other), await seen('Patient', patient, 'v'), (await all('v')).total]).toEqual(['withheld', 'withheld', 0]);
  });

  it('gives no permission, and needs the one that the pack names', async () => {
    await open();
    await t.storage.pool.query(`DELETE FROM access.grants WHERE tenant_id = $1 AND relation = 'assigned'`, [t.ctx.tenantId]);
    expect(await seen('Patient', patient)).toBe('denied');
    // What they still have permission for stays open for the hour.
    expect(await seen('DischargeRecord', record)).toBe('shown');
    const [refused, missing] = [await call('POST', { subject: other, reason: 'x' }), await call('POST', { subject: 'Jo Bloggs', reason: 'x' })];
    expect([refused.status, refused.error.code, refused.error.message]).toEqual([403, 'FORBIDDEN', `Access denied to Patient ${other}`]);
    expect([missing.status, missing.error.code, missing.error.message]).toEqual([403, 'FORBIDDEN', 'Access denied to Patient Jo Bloggs']);
    expect((await rows('SELECT 1 FROM access.emergency WHERE tenant_id = $1')).length).toBe(1);
    // What somebody typed can be anything, so that the audit does not have it.
    expect((await audited()).slice(1)).toEqual([0, 1].map(() => (
      { op_type: 'create', op_object_type: 'emergency_access', op_object_id: null, code: 'FORBIDDEN', detail: { result: 'denied', subjectType: 'Patient', purpose: 'DIRECT_CARE' } })));
    expect(JSON.stringify(await audited())).not.toContain('Bloggs');
  });

  it('needs the named permission, and not only that to view', async () => {
    const reader = { ...packs, dataSubjects: new Map([['Patient', { ...packs.dataSubjects.get('Patient')!, emergencyAccess: 'can_discharge' }]]) };
    const strict = await pgWorld(packs.schema, reader.dataSubjects, [], { packs: reader, exemption: true });
    try {
      const s = strict.tenant();
      Object.assign(s.deps, { emergencies: new PostgresEmergencyStore(s.storage.pool), auditWriter: new AuditWriter(new PostgresAuditStore(s.storage.pool)) });
      const [w, p] = [await s.create('Ward', { name: 'W', specialty: 's', capacity: 5 }), await s.create('Patient', { nhsNumber: '9', name: 'P', dateOfBirth: '1950-01-01', status: 'ACTIVE' })];
      await s.storage.createLink(s.ctx, 'AdmittedTo', p, w, { admissionDate: '2026-01-01T00:00:00Z', reason: 'r' });
      await s.grant('Ward', w, 'assigned');
      const [route] = generateEmergencyRoutes(s.deps);
      const ask = async () => (await route!.handler({ method: 'POST', path: '', params: {}, query: {}, body: { subject: p, reason: 'x' } } as never, s.context())).status;
      expect(await ask()).toBe(403);
      await s.grant('Patient', p, 'clinician');
      expect(await ask()).toBe(200);
    } finally {
      await strict.close();
    }
  });

  it('ends after an hour, or when the one who opened it ends it', async () => {
    const id = await open();
    expect((await call('DELETE', id, 'v')).status).toBe(404);
    expect(await seen('Patient', patient)).toBe('shown');
    expect((await call('DELETE', id)).status).toBe(204);
    expect(await seen('Patient', patient)).toBe('withheld');
    await open();
    expect(await seen('Patient', patient)).toBe('shown');
    await expire();
    expect([await seen('Patient', patient), (await all()).total]).toEqual(['withheld', 0]);
    // A late repeat for one that has run out does not end a new one.
    const [{ id: old }] = await rows('SELECT id FROM access.emergency WHERE tenant_id = $1 AND ended_at IS NULL') as [{ id: string }];
    await open();
    expect((await call('DELETE', old)).status).toBe(204);
    expect(await seen('Patient', patient)).toBe('shown');
    expect((await call('DELETE', 'nothing')).status).toBe(404);
  });

  it('ends every one that the user has open to the person, and a late repeat ends none', async () => {
    const [first, second, elsewhere] = [await open(), await open(), await open(other)];
    // As before the pack named another purpose.
    await t.storage.pool.query(`UPDATE access.emergency SET purpose = 'OLD' WHERE id = $1`, [second]);
    expect((await call('DELETE', first)).status).toBe(204);
    expect([await seen('Patient', patient), await seen('Patient', other)]).toEqual(['withheld', 'shown']);
    const third = await open();
    for (const old of [first, second]) expect((await call('DELETE', old)).status).toBe(204);
    expect(await seen('Patient', patient)).toBe('shown');
    const ended = (await audited()).filter((r) => r['op_type'] === 'update').map((r) => { const { emergencyAccess, purpose } = r['detail'] as Record<string, string>; return [r['op_object_id'], emergencyAccess, purpose]; });
    expect(ended.sort()).toEqual([[patient, first, 'DIRECT_CARE'], [patient, second, 'OLD']].sort());
    expect([third, elsewhere].every((id) => typeof id === 'string')).toBe(true);
  });

  it('is for the purpose that the consent of the person is asked for', async () => {
    await open();
    await rows(`UPDATE access.emergency SET purpose = 'RESEARCH' WHERE tenant_id = $1`);
    expect(await seen('Patient', patient)).toBe('withheld');
  });

  it('is in the audit with the person, and without the reason', async () => {
    const id = await open();
    expect(await audited()).toEqual([{
      op_type: 'create', op_object_type: 'emergency_access', op_object_id: patient, code: null,
      detail: { result: 'success', subjectType: 'Patient', purpose: 'DIRECT_CARE', emergencyAccess: id },
    }]);
    expect(await rows('SELECT id, user_id, subject_id, reason FROM access.emergency WHERE tenant_id = $1')).toEqual([{ id, user_id: 'u', subject_id: patient, reason: 'Unconscious' }]);
  });

  it('is not opened or ended if that cannot be audited', async () => {
    const id = await open();
    vi.spyOn(audit, 'append').mockRejectedValue(new Error('the audit store is down at db.internal'));
    const [opened, ended] = [await call('POST', { subject: other, reason: 'x' }), await call('DELETE', id)];
    for (const { status, error } of [opened, ended]) {
      expect([status, error.code]).toEqual([500, 'EMERGENCY_ACCESS_WRITE_FAILED']);
      expect(JSON.stringify(error)).not.toContain('db.internal');
    }
    expect([await seen('Patient', other), await seen('Patient', patient)]).toEqual(['withheld', 'shown']);
  });

  it('has an action go on that the refusal stops', async () => {
    const consultant = await t.create('Consultant', { name: 'C', specialty: 's' });
    await t.grant('Patient', patient, 'clinician');
    const elsewhere = await t.create('Ward', { name: 'X', specialty: 's', capacity: 5 });
    await t.grant('Ward', elsewhere, 'assigned');
    const bed = await t.create('Bed', { number: '1', type: 'STANDARD', status: 'AVAILABLE' });
    await t.storage.createLink(t.ctx, 'BedInWard', bed, elsewhere, {});
    // What the rules say is tested with the pack. Permissions, consent and effects are those of the gateway.
    const executor = new ActionExecutor({
      storage: t.storage, dataSubjects: packs.dataSubjects, rules: { pathsOf: () => [], evaluate: async () => true }, security: createSecurityLayer(t.deps.access, packs.access),
      auditWriter: { write: async (record) => { await t.deps.auditWriter.write(record); } },
    });
    const admit = async () => {
      const { success, errors } = await executor.execute(packs.manifests.get('AdmitPatient')!, { patient, ward: elsewhere, bed, consultant }, { id: 'u', type: 'user', roles: ['clinician'] }, { requestContext: t.ctx }, packs.schema);
      return success ? 'ok' : errors[0]!.code;
    };
    const stays = async () => (await t.storage.getLinks(t.ctx, elsewhere, 'AdmittedTo', 'inbound')).items.map((l) => l._fromId);
    // No longer on the first ward, as a patient has one at a time.
    for (const { _id } of (await t.storage.getLinks(t.ctx, patient, 'AdmittedTo', 'outbound')).items) await t.storage.deleteLink(t.ctx, 'AdmittedTo', _id);
    expect([await admit(), await stays()]).toEqual(['CONSENT_DENIED', []]);
    await t.storage.createLink(t.ctx, 'AdmittedTo', patient, ward, { admissionDate: '2026-01-01T00:00:00Z', reason: 'r' });
    const opened = await open();
    for (const { _id } of (await t.storage.getLinks(t.ctx, patient, 'AdmittedTo', 'outbound')).items) await t.storage.deleteLink(t.ctx, 'AdmittedTo', _id);
    expect([await admit(), await stays()]).toEqual(['ok', [patient]]);
    const [{ objects }] = await rows(`SELECT objects FROM audit.audit_records WHERE tenant_id = $1 AND op_type = 'action' AND detail ->> 'result' = 'success'`) as [{ objects: { id: string; about?: unknown[] }[] }];
    expect(objects.find((o) => o.id === patient)!.about).toEqual([{ type: 'Patient', id: patient, purpose: 'DIRECT_CARE', ground: 'emergency', emergencyAccess: opened }]);
  });

  it('opens and ends at once, and each has its record', async () => {
    const first = await open();
    const results = await Promise.all([open(), call('DELETE', first), open(), call('DELETE', first)]);
    expect([results[1], results[3]].map((r) => (r as { status: number }).status)).toEqual([204, 204]);
    const ended = (await rows('SELECT id FROM access.emergency WHERE tenant_id = $1 AND ended_at IS NOT NULL')).map((r) => r['id']);
    expect(ended).toContain(first);
    const records = (type: string) => audited().then((all) => all.filter((r) => r['op_type'] === type).map((r) => (r['detail'] as { emergencyAccess: string }).emergencyAccess).sort());
    expect([await records('create'), await records('update')]).toEqual([[first, results[0], results[2]].sort(), ended.sort()]);
    expect(await seen('Patient', patient)).toBe(ended.length === 3 ? 'withheld' : 'shown');
  });

  it('leaves no record of success if the transaction fails after all', async () => {
    const id = await open();
    const { access } = t.deps;
    const change = access.change.bind(access);
    // Everything was written, and it cannot be committed.
    Object.assign(access, { change: (...[caller, changes, work]: Parameters<typeof change>) => change(caller, changes, async (txn) => { await work(txn); throw new Error('the connection is gone'); }) });
    expect([(await call('POST', { subject: other, reason: 'x' })).status, (await call('DELETE', id)).status]).toEqual([500, 500]);
    expect((await audited()).slice(1).map((r) => [r['op_type'], r['code'], (r['detail'] as { result: string }).result])).toEqual([
      ['create', 'EMERGENCY_ACCESS_WRITE_FAILED', 'error'], ['update', 'EMERGENCY_ACCESS_WRITE_FAILED', 'error'],
    ]);
    expect([await seen('Patient', other), await seen('Patient', patient)]).toEqual(['withheld', 'shown']);
  });

  it('asks and writes on the one connection that holds the lock', async () => {
    const beside = vi.spyOn(t.storage.pool, 'query');
    const id = await open();
    expect((await call('DELETE', id)).status).toBe(204);
    // Otherwise a permission that is being taken away could still count, and many at once could wait for each other.
    expect(beside).not.toHaveBeenCalled();
  });

  it.each([
    [{ reason: 'x' }, 'VALIDATION_ERROR'], [{ subject: ' ', reason: 'x' }, 'VALIDATION_ERROR'], [{ subject: 7, reason: 'x' }, 'VALIDATION_ERROR'],
    [{ subject: 'p' }, 'VALIDATION_ERROR'], [{ subject: 'p', reason: ' \n' }, 'VALIDATION_ERROR'], [{ subject: 'p', reason: ['x'] }, 'VALIDATION_ERROR'], [{ subject: 'p', reason: 'x'.repeat(1001) }, 'VALIDATION_ERROR'],
    [{ subject: 'p', reason: 'x', subjectType: 'Ward' }, 'INVALID_SUBJECT_TYPE'], [{ subject: 'p', reason: 'x', subjectType: ['Patient'] }, 'INVALID_SUBJECT_TYPE'], [null, 'VALIDATION_ERROR'],
  ])('refuses %j', async (body, code) => {
    const { status, error } = await call('POST', body);
    expect([status, error.code]).toEqual([400, code]);
  });

  it('takes a reason of 1,000 characters, and says so if no pack names a permission for it', async () => {
    for (const reason of ['x'.repeat(1000), '😀'.repeat(1000)]) expect((await call('POST', { subject: patient, reason })).status).toBe(200);
    Object.assign(t.deps, { dataSubjects: new Map([['Patient', { purpose: 'DIRECT_CARE' }]]) });
    expect((await call('POST', { subject: patient, reason: 'x' }))).toMatchObject({ status: 400, error: { code: 'INVALID_SUBJECT_TYPE' } });
  });

  it('is opened and ended over GraphQL alike', async () => {
    const { openEmergencyAccess, endEmergencyAccess } = t.resolvers.Mutation;
    const opened = await openEmergencyAccess(null, { input: { subject: patient, reason: 'x' } }, t.context());
    expect(opened).toEqual({ id: expect.any(String), subjectType: 'Patient', subject: patient, purpose: 'DIRECT_CARE', expiresAt: expect.any(String) });
    expect(await seen('Patient', patient)).toBe('shown');
    expect(await endEmergencyAccess(null, { id: opened.id }, t.context())).toBe(true);
    expect(await seen('Patient', patient)).toBe('withheld');
    await expect(endEmergencyAccess(null, { id: 'nothing' }, t.context())).rejects.toMatchObject({ extensions: { openfoundry: { code: 'OBJECT_NOT_FOUND' } } });
    await expect(openEmergencyAccess(null, { input: { subject: 'nobody', reason: 'x' } }, t.context())).rejects.toMatchObject({ extensions: { openfoundry: { code: 'FORBIDDEN' } } });
  });
});
