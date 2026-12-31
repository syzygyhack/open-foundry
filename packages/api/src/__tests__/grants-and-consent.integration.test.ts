/**
 * Integration tests: a grant, a revocation or a decision about consent, and its audit record, are written
 * together or not at all, and what the permission checks in SQL will read agrees with what was recorded.
 *
 * Requires PostgreSQL; set PG_TEST_URL or they are skipped.
 */

import { resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EngineEventEmitter, ObjectManager } from '@openfoundry/engine';
import { compilePacks, findPacks } from '@openfoundry/packs';
import { AuditWriter, ConsentService } from '@openfoundry/security';
import type { AuthorizationService } from '@openfoundry/security';
import { PostgresAuditStore, PostgresConsentStore, PostgresGrantStore, PostgresStorageProvider } from '@openfoundry/storage-postgres';
import { parsePostgresUrl } from '../config.js';
import { applyConsentRecord } from '../consent/router.js';
import type { ApiDependencies } from '../graphql/types.js';
import { applyRelationshipChange } from '../relationships/router.js';
import { toOntologySchema } from '../storage-schema.js';

const PG_TEST_URL = process.env['PG_TEST_URL'];
const tenantId = `together-${process.pid}`;
const ctx = { tenantId, actorId: 'setup' };
const admin = { id: 'boss', roles: ['admin'], tenantId };
const allowlist = new Map([['patient', new Set(['clinician'])]]);

describe.skipIf(!PG_TEST_URL)('a grant or a decision, and its audit record', () => {
  const dataSchema = `together_${process.pid}`;
  const packs = compilePacks(findPacks({ dirs: [resolve(import.meta.dirname, '../../../../domain-packs')], names: ['nhs-acute'] }));
  let storage: PostgresStorageProvider;
  let auditStore: PostgresAuditStore;
  let deps: ApiDependencies;
  let patient: string;
  let made = 0;
  const openfga = { writeRelationship: vi.fn(), deleteRelationship: vi.fn() };

  beforeAll(async () => {
    storage = new PostgresStorageProvider({ ...parsePostgresUrl(PG_TEST_URL!), dataSchema });
    await storage.pool.query(`CREATE SCHEMA "${dataSchema}"`);
    await storage.applySchema(ctx, toOntologySchema(packs.schema));
    auditStore = new PostgresAuditStore(storage.pool);
    deps = {
      schema: packs.schema, dataSubjects: packs.dataSubjects, consentPurposes: ['DIRECT_CARE', 'RESEARCH'], storage,
      objectManager: new ObjectManager({ storage, schema: packs.schema, eventEmitter: new EngineEventEmitter({ publish: async () => undefined } as never) }),
      authorizationService: openfga as unknown as AuthorizationService,
      auditWriter: new AuditWriter(auditStore),
      consentService: new ConsentService(new PostgresConsentStore(storage.pool), openfga as unknown as AuthorizationService),
      grants: new PostgresGrantStore(storage.pool),
    } as unknown as ApiDependencies;
  });
  afterAll(async () => {
    await storage?.pool.query(`DROP SCHEMA "${dataSchema}" CASCADE`);
    await storage?.close();
  });
  beforeEach(async () => {
    vi.restoreAllMocks();
    for (const call of Object.values(openfga)) call.mockReset().mockResolvedValue(undefined);
    patient = (await storage.createObject(ctx, 'Patient', { nhsNumber: String(made += 1), name: 'A', dateOfBirth: '1950-01-01', status: 'ACTIVE' }))._id;
  });

  const rows = async (table: string, id = patient, column = 'subject_id') => (await storage.pool.query<Record<string, unknown>>(`SELECT * FROM ${table} WHERE tenant_id = $1 AND ${column} = $2 ${table === 'consent.consent_records' ? 'ORDER BY seq' : ''}`, [tenantId, id])).rows;
  const grants = () => rows('access.grants', patient, 'object_id');
  const audited = async () => (await storage.pool.query<{ op_type: string; result: string }>(`SELECT op_type, detail ->> 'result' result FROM audit.audit_records WHERE tenant_id = $1 AND op_object_id = $2 ORDER BY id`, [tenantId, patient])).rows.map((r) => `${r.op_type} ${r.result}`);
  const change = (action: 'grant' | 'revoke', objectId = patient) => applyRelationshipChange(deps, allowlist, action, { user: 'nurse', relation: 'clinician', objectType: 'Patient', objectId }, admin, 'trace');
  const decide = (decision: string, more: object = {}, subject = patient) => applyConsentRecord(deps, { subject, decision, ...more }, admin, tenantId, 'trace');
  /** The audit takes nothing that says "success". */
  const failAudit = () => {
    const append = auditStore.append.bind(auditStore);
    vi.spyOn(auditStore, 'append').mockImplementation(async (record, txn) => {
      if (record.detail.result === 'success') throw new Error('the audit store is down');
      await append(record, txn);
    });
  };

  it('writes a grant and takes it away again', async () => {
    expect(await change('grant')).toMatchObject({ ok: true });
    expect(await grants()).toEqual([expect.objectContaining({ object_type: 'Patient', relation: 'clinician', user_id: 'nurse', granted_by: 'boss' })]);
    expect(await change('grant')).toMatchObject({ ok: true });
    expect(await grants()).toHaveLength(1);
    expect(await change('revoke')).toMatchObject({ ok: true });
    expect(await grants()).toEqual([]);
    expect(await audited()).toEqual(['link success', 'link success', 'unlink success']);
  });

  it('leaves nothing of a grant that is taken away while it is made', async () => {
    const order: string[] = [];
    let told!: () => void;
    const reached = new Promise<void>((done) => { told = done; });
    // The grant is stored and not yet committed when somebody revokes it.
    openfga.writeRelationship.mockImplementation(async () => { told(); await new Promise((done) => { setTimeout(done, 200); }); order.push('given'); });
    openfga.deleteRelationship.mockImplementation(async () => { order.push('taken'); });
    const given = change('grant');
    await reached;
    expect(await change('revoke')).toMatchObject({ ok: true });
    expect(await given).toMatchObject({ ok: true });
    expect([order, await grants()]).toEqual([['given', 'taken'], []]);
  });

  it('gives nothing if the audit fails', async () => {
    failAudit();
    expect(await change('grant')).toMatchObject({ ok: false, code: 'RELATIONSHIP_WRITE_FAILED' });
    expect(await grants()).toEqual([]);
    expect(openfga.writeRelationship).not.toHaveBeenCalled();
    expect(await audited()).toEqual(['link error']);
  });

  it('takes nothing away if the audit fails', async () => {
    await change('grant');
    failAudit();
    expect(await change('revoke')).toMatchObject({ ok: false });
    expect(await grants()).toHaveLength(1);
    expect(openfga.deleteRelationship).not.toHaveBeenCalled();
  });

  it('records no grant that OpenFGA did not take', async () => {
    openfga.writeRelationship.mockRejectedValue(new Error('down'));
    expect(await change('grant')).toMatchObject({ ok: false, code: 'RELATIONSHIP_WRITE_FAILED' });
    expect(await grants()).toEqual([]);
    expect(await audited()).toEqual(['link error']);
  });

  it('answers in its own words if nothing at all can be audited', async () => {
    vi.spyOn(auditStore, 'append').mockRejectedValue(new Error('connect ECONNREFUSED db.internal'));
    expect(await change('grant')).toEqual({ ok: false, code: 'RELATIONSHIP_WRITE_FAILED', category: 'system', message: 'Relationship write failed' });
    expect(await decide('GRANT')).toEqual({ ok: false, code: 'CONSENT_WRITE_FAILED', category: 'system', message: 'Consent write failed' });
    expect([await grants(), await rows('consent.consent_records')]).toEqual([[], []]);
  });

  it('keeps every decision with its type of person, evidence and recorder, and the last one apart', async () => {
    expect(await decide('GRANT', { evidence: 'form 1' })).toMatchObject({ ok: true });
    expect(await decide('DENY', { evidence: 'by phone' })).toMatchObject({ ok: true });
    expect(await decide('GRANT', { purpose: 'RESEARCH' })).toMatchObject({ ok: true });
    const of = (decision: string, purpose: string, evidence: string | null) => expect.objectContaining({ subject_type: 'Patient', decision, purpose, evidence, recorded_by: 'boss' });
    expect(await rows('consent.consent_records')).toEqual([of('GRANT', 'DIRECT_CARE', 'form 1'), of('DENY', 'DIRECT_CARE', 'by phone'), of('GRANT', 'RESEARCH', null)]);
    const now = await rows('access.consent');
    expect(now.map((r) => [r['subject_type'], r['purpose'], r['decision'], r['recorded_by']]).sort()).toEqual([['Patient', 'DIRECT_CARE', 'refused', 'boss'], ['Patient', 'RESEARCH', 'granted', 'boss']]);
    expect(await audited()).toEqual(['update success', 'update success', 'update success']);
  });

  it('records no decision if the audit fails', async () => {
    await decide('DENY');
    failAudit();
    expect(await decide('GRANT')).toMatchObject({ ok: false, code: 'CONSENT_WRITE_FAILED' });
    expect((await rows('consent.consent_records')).map((r) => r['decision'])).toEqual(['DENY']);
    expect((await rows('access.consent')).map((r) => r['decision'])).toEqual(['refused']);
  });

  it('takes no part in a transaction on another database', async () => {
    const other = new PostgresStorageProvider({ ...parsePostgresUrl(PG_TEST_URL!), dataSchema });
    try {
      const txn = await other.beginTransaction(ctx);
      const grant = { tenantId, objectType: 'Patient', objectId: patient, relation: 'clinician', userId: 'nurse' };
      await expect(deps.grants!.add(grant, 'boss', txn)).rejects.toThrow('not on this database');
      await expect(deps.consentService!.recordConsent({ type: 'Patient', id: patient }, 'RESEARCH', 'GRANT', undefined, tenantId, txn)).rejects.toThrow('not on this database');
      await expect(deps.auditWriter.write({ tenantId, actor: { type: 'user', id: 'boss', roles: [] }, operation: { type: 'link', objectId: patient }, detail: {} }, txn)).rejects.toThrow('not on this database');
      await txn.rollback();
    } finally {
      await other.close();
    }
    expect([await grants(), await rows('access.consent'), await audited()]).toEqual([[], [], []]);
  });

  it('audits no success of what was not committed', async () => {
    const begin = storage.beginTransaction.bind(storage);
    vi.spyOn(storage, 'beginTransaction').mockImplementation(async (c) => Object.assign(await begin(c), { commit: async () => { throw new Error('the connection is gone'); } }));
    expect(await decide('GRANT')).toMatchObject({ ok: false, code: 'CONSENT_WRITE_FAILED' });
    expect(await change('grant')).toMatchObject({ ok: false, code: 'RELATIONSHIP_WRITE_FAILED' });
    expect(await audited()).toEqual(['update error', 'link error']);
    expect([await grants(), await rows('access.consent')]).toEqual([[], []]);
  });

  it('agrees on the last of many decisions at the same time', async () => {
    for (let round = 0; round < 10; round++) {
      await Promise.all(['GRANT', 'DENY', 'GRANT', 'DENY', 'DENY', 'GRANT'].map((decision) => decide(decision)));
      const last = (await storage.pool.query<{ decision: string }>('SELECT decision FROM consent.consent_records WHERE tenant_id = $1 AND subject_id = $2 ORDER BY seq DESC LIMIT 1', [tenantId, patient])).rows[0]!;
      expect((await rows('access.consent'))[0]!['decision']).toBe(last.decision === 'GRANT' ? 'granted' : 'refused');
    }
  });

  it('takes no decision for somebody who is not in the tenant, and names nobody in the audit', async () => {
    const other = (await storage.createObject({ ...ctx, tenantId: `${tenantId}-b` }, 'Patient', { nhsNumber: '2', name: 'B', dateOfBirth: '1950-01-01', status: 'ACTIVE' }))._id;
    for (const id of [other, 'nobody']) {
      expect(await decide('DENY', {}, id)).toMatchObject({ ok: false, code: 'OBJECT_NOT_FOUND', category: 'not_found' });
      expect([await rows('consent.consent_records', id), await rows('access.consent', id)]).toEqual([[], []]);
      expect((await storage.pool.query('SELECT 1 FROM audit.audit_records WHERE op_object_id = $1', [id])).rows).toEqual([]);
    }
    // Somebody who was deleted can still refuse.
    await storage.deleteObject(ctx, 'Patient', patient, 'soft');
    expect(await decide('DENY')).toMatchObject({ ok: true });
  });
});
