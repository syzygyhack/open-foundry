import { describe, it, expect, vi, beforeEach } from 'vitest';
import { applyConsentRecord, generateConsentRoutes } from '../consent/router.js';
import { checkConsentSettings } from '../consent/settings.js';
import { logger } from '../logger.js';
import { fakeTransactions } from './fake-transactions.js';
import type { ApiDependencies } from '../graphql/types.js';

type Packs = Pick<ApiDependencies, 'dataSubjects' | 'consentPurposes'>;
const NHS = { dataSubjects: new Map([['Patient', { purpose: 'DIRECT_CARE', exemption: 'viewer' }]]), consentPurposes: ['DIRECT_CARE', 'RESEARCH'] };
const BANK = { dataSubjects: new Map([['Customer', { purpose: 'KYC' }]]), consentPurposes: ['KYC', 'AML_MONITORING'] };

function mockDeps(withConsent = true, recorderRoles?: readonly string[], packs: Pick<ApiDependencies, 'dataSubjects' | 'consentPurposes'> = NHS) {
  const recordConsent = vi.fn().mockResolvedValue(undefined);
  const auditWrite = vi.fn().mockResolvedValue(undefined);
  const deps = {
    consentService: withConsent ? { recordConsent } : undefined,
    ...fakeTransactions(auditWrite),
    schema: { objectTypes: ['Patient', 'Customer'].map((name) => ({ name })) },
    objectManager: { query: async (_type: string, { value }: { value: string }) => ({ items: [{ _id: value }] }) },
    ...(recorderRoles ? { consentRecorderRoles: recorderRoles } : {}),
    ...packs,
  } as unknown as ApiDependencies;
  return { deps, recordConsent, auditWrite };
}

const ADMIN = { id: 'u1', roles: ['admin'] };
const CLERK = { id: 'u2', roles: ['receptionist'] };
const NURSE = { id: 'u3', roles: ['nurse_in_charge'] };

describe('applyConsentRecord', () => {
  let d: ReturnType<typeof mockDeps>;
  beforeEach(() => { d = mockDeps(); });

  it('records a GRANT for a recorder role and audits it', async () => {
    const r = await applyConsentRecord(d.deps, { subject: 'p-1', decision: 'GRANT' }, ADMIN, 'default', 't1');
    expect(r.ok).toBe(true);
    expect(r.data).toMatchObject({ subject: 'p-1', purpose: 'DIRECT_CARE', decision: 'GRANT', recorded: true });
    expect(d.recordConsent).toHaveBeenCalledWith({ type: 'Patient', id: 'p-1' }, 'DIRECT_CARE', 'GRANT', undefined, 'default', expect.anything(), 'u1');
    expect(d.auditWrite).toHaveBeenCalledWith(expect.objectContaining({
      // No check of consent, which `consentDecision` is about.
      detail: { result: 'success', subjectType: 'Patient', purpose: 'DIRECT_CARE', decision: 'GRANT' },
    }));
  });

  it('passes through purpose, DENY decision and evidence', async () => {
    const r = await applyConsentRecord(
      d.deps, { subject: 'p-1', purpose: 'RESEARCH', decision: 'deny', evidence: 'verbal' }, ADMIN, 'default', 't1',
    );
    expect(r.ok).toBe(true);
    expect(d.recordConsent).toHaveBeenCalledWith({ type: 'Patient', id: 'p-1' }, 'RESEARCH', 'DENY', 'verbal', 'default', expect.anything(), 'u1');
  });

  it('denies a non-recorder role (403) and audits the denial', async () => {
    const r = await applyConsentRecord(d.deps, { subject: 'p-1', decision: 'GRANT' }, CLERK, 'default', 't1');
    expect(r.ok).toBe(false);
    expect(r.category).toBe('authorization');
    expect(d.recordConsent).not.toHaveBeenCalled();
    expect(d.auditWrite).toHaveBeenCalledWith(expect.objectContaining({
      detail: expect.objectContaining({ result: 'denied' }),
    }));
  });

  it('defaults to admin-only: a clinical role (nurse_in_charge) is denied without config', async () => {
    const r = await applyConsentRecord(d.deps, { subject: 'p-1', decision: 'GRANT' }, NURSE, 'default', 't1');
    expect(r.ok).toBe(false);
    expect(r.category).toBe('authorization');
    expect(d.recordConsent).not.toHaveBeenCalled();
  });

  it('honours configured consentRecorderRoles (deps.consentRecorderRoles)', async () => {
    const nd = mockDeps(true, ['admin', 'nurse_in_charge', 'clinician']);
    const r = await applyConsentRecord(nd.deps, { subject: 'p-1', decision: 'GRANT' }, NURSE, 'default', 't1');
    expect(r.ok).toBe(true);
    expect(nd.recordConsent).toHaveBeenCalledWith({ type: 'Patient', id: 'p-1' }, 'DIRECT_CARE', 'GRANT', undefined, 'default', expect.anything(), 'u3');
  });

  it('audits consent as a pack-agnostic "consent" object, not "patient"', async () => {
    await applyConsentRecord(d.deps, { subject: 'cust-1', decision: 'GRANT' }, ADMIN, 'default', 't1');
    expect(d.auditWrite).toHaveBeenCalledWith(expect.objectContaining({
      operation: expect.objectContaining({ objectType: 'consent', objectId: 'cust-1' }),
    }));
  });

  it('a store failure is CONSENT_WRITE_FAILED with a generic message; the log keeps the cause', async () => {
    const log = vi.spyOn(logger, 'error');
    d.recordConsent.mockRejectedValueOnce(new Error('connect ECONNREFUSED 10.0.0.7:5432'));
    const r = await applyConsentRecord(d.deps, { subject: 'p-1', decision: 'GRANT' }, ADMIN, 'default', 't1');
    expect(r).toMatchObject({ ok: false, code: 'CONSENT_WRITE_FAILED', category: 'system', message: 'Consent write failed' });
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ err: expect.objectContaining({ message: 'connect ECONNREFUSED 10.0.0.7:5432' }) }), expect.any(String));
    expect(d.auditWrite.mock.calls).toMatchObject([[{ code: 'CONSENT_WRITE_FAILED', operation: { objectId: 'p-1' }, detail: { result: 'error', decision: 'GRANT' } }]]);
    expect(JSON.stringify(d.auditWrite.mock.calls)).not.toContain('10.0.0.7');
  });

  it('audits who decided what for whom, without the evidence, and nobody that a refused caller names', async () => {
    const given = { subject: 'p-1', decision: 'DENY', evidence: 'said on the phone' };
    await applyConsentRecord(d.deps, given, ADMIN, 'st-marys', 't1');
    await applyConsentRecord(d.deps, given, { id: 'x', roles: [] }, 'st-marys', 't1');
    const detail = { subjectType: 'Patient', purpose: 'DIRECT_CARE', decision: 'DENY' };
    expect(d.auditWrite.mock.calls).toMatchObject([
      [{ tenantId: 'st-marys', operation: { type: 'update', objectType: 'consent', objectId: 'p-1' }, detail: { ...detail, result: 'success' } }],
      [{ tenantId: 'st-marys', operation: { type: 'update', objectType: 'consent' }, code: 'FORBIDDEN', detail: { ...detail, result: 'denied' } }],
    ]);
    expect(JSON.stringify(d.auditWrite.mock.calls)).not.toContain('phone');
    expect(JSON.stringify(d.auditWrite.mock.calls[1])).not.toContain('p-1');
  });

  it('rejects a missing subject', async () => {
    const r = await applyConsentRecord(d.deps, { decision: 'GRANT' }, ADMIN, 'default', 't1');
    expect(r).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', message: 'Missing required field: subject' });
  });

  it('rejects an unknown purpose', async () => {
    const r = await applyConsentRecord(d.deps, { subject: 'p-1', purpose: 'MARKETING', decision: 'GRANT' }, ADMIN, 'default', 't1');
    expect(r.ok).toBe(false);
    expect(r.code).toBe('INVALID_PURPOSE');
  });

  it('accepts a purpose that a pack names', async () => {
    const nd = mockDeps(true, undefined, BANK);
    const r = await applyConsentRecord(nd.deps, { subject: 'cust-1', purpose: 'KYC', decision: 'GRANT' }, ADMIN, 'default', 't1');
    expect(r.ok).toBe(true);
    expect(nd.recordConsent).toHaveBeenCalledWith({ type: 'Customer', id: 'cust-1' }, 'KYC', 'GRANT', undefined, 'default', expect.anything(), 'u1');
  });

  it('rejects an NHS purpose that no pack names', async () => {
    const nd = mockDeps(true, undefined, BANK);
    const r = await applyConsentRecord(nd.deps, { subject: 'cust-1', purpose: 'DIRECT_CARE', decision: 'GRANT' }, ADMIN, 'default', 't1');
    expect(r.ok).toBe(false);
    expect(r.code).toBe('INVALID_PURPOSE');
    expect(r.message).toContain('KYC');
  });

  it('takes the only type of person, and that type\'s purpose, if none is given', async () => {
    const nd = mockDeps(true, undefined, BANK);
    expect((await applyConsentRecord(nd.deps, { subject: 'c-1', decision: 'GRANT' }, ADMIN, 'default', 't1')).data).toMatchObject({ purpose: 'KYC' });
    expect(nd.recordConsent).toHaveBeenCalledWith({ type: 'Customer', id: 'c-1' }, 'KYC', 'GRANT', undefined, 'default', expect.anything(), 'u1');
  });

  it('asks for the type if there are several', async () => {
    const both = { dataSubjects: new Map([...NHS.dataSubjects, ...BANK.dataSubjects]), consentPurposes: [...NHS.consentPurposes, ...BANK.consentPurposes] };
    const nd = mockDeps(true, undefined, both);
    const record = (body: object) => applyConsentRecord(nd.deps, { subject: 'x-1', decision: 'GRANT', ...body }, ADMIN, 'default', 't1');
    expect(await record({})).toMatchObject({ code: 'INVALID_SUBJECT_TYPE', message: 'Missing required field: subjectType. Valid: Patient, Customer.' });
    for (const subjectType of ['Ward', 'constructor', 7]) expect(await record({ subjectType })).toMatchObject({ ok: false, code: 'INVALID_SUBJECT_TYPE' });
    expect(nd.recordConsent).not.toHaveBeenCalled();
    expect((await record({ subjectType: 'Customer' })).data).toMatchObject({ purpose: 'KYC' });
    expect(nd.recordConsent).toHaveBeenCalledWith({ type: 'Customer', id: 'x-1' }, 'KYC', 'GRANT', undefined, 'default', expect.anything(), 'u1');
    expect(nd.auditWrite).toHaveBeenLastCalledWith(expect.objectContaining({ detail: expect.objectContaining({ subjectType: 'Customer' }) }));
  });

  it('records nothing if no pack names anybody', async () => {
    const nd = mockDeps(true, undefined, { dataSubjects: new Map(), consentPurposes: [] });
    expect(await applyConsentRecord(nd.deps, { subject: 'p-1', decision: 'GRANT' }, ADMIN, 'default', 't1')).toMatchObject({ ok: false, code: 'NO_CONSENT_SUBJECTS' });
    expect(nd.recordConsent).not.toHaveBeenCalled();
  });

  it('takes nothing for a decision that was not stated', async () => {
    for (const decision of [undefined, null, '', ' ', true, ['GRANT']]) {
      const r = await applyConsentRecord(d.deps, { subject: 'p-1', decision }, ADMIN, 'default', 't1');
      expect(r, String(decision)).toMatchObject({ ok: false, category: 'validation', message: 'Missing required field: decision. It is GRANT or DENY.' });
    }
    expect(d.recordConsent).not.toHaveBeenCalled();
  });

  it('rejects an invalid decision', async () => {
    const r = await applyConsentRecord(d.deps, { subject: 'p-1', decision: 'MAYBE' }, ADMIN, 'default', 't1');
    expect(r.ok).toBe(false);
    expect(r.code).toBe('INVALID_DECISION');
  });

  it('fails when consent service is not configured', async () => {
    const nd = mockDeps(false);
    const r = await applyConsentRecord(nd.deps, { subject: 'p-1', decision: 'GRANT' }, ADMIN, 'default', 't1');
    expect(r.ok).toBe(false);
    expect(r.code).toBe('CONSENT_NOT_CONFIGURED');
  });
});

describe('generateConsentRoutes', () => {
  it('maps the core result onto a REST response', async () => {
    const { deps } = mockDeps();
    const routes = generateConsentRoutes(deps);
    const route = routes.find((r) => r.method === 'POST')!;
    const ctx = { user: { id: 'u1', roles: ['admin'] }, requestContext: { tenantId: 'default', traceId: 't1' } } as never;
    const ok = await route.handler({ body: { subject: 'p-1', decision: 'GRANT' } } as never, ctx);
    expect(ok.status).toBe(200);
    const denied = await route.handler(
      { body: { subject: 'p-1', decision: 'GRANT' } } as never,
      { user: { id: 'u2', roles: ['receptionist'] }, requestContext: { tenantId: 'default', traceId: 't1' } } as never,
    );
    expect(denied.status).toBe(403);
  });
});

/** A setting of v0.4 that says something else than the packs would be a check that is gone without a word. */
describe('the settings that the packs replace', () => {
  it.each<[string, Record<string, string>, Packs]>([
    ['none', {}, NHS],
    ['empty ones, as Compose and Helm pass them', { CONSENT_SUBJECT_TYPES: '', CONSENT_PURPOSES: ' ', DEFAULT_CONSENT_PURPOSE: '', CONSENT_EXEMPTION_PURPOSE: '' }, NHS],
    ['the same, in any order', { CONSENT_SUBJECT_TYPES: 'Patient', CONSENT_PURPOSES: 'RESEARCH, DIRECT_CARE', DEFAULT_CONSENT_PURPOSE: ' DIRECT_CARE ', CONSENT_EXEMPTION_PURPOSE: 'DIRECT_CARE' }, NHS],
    ['the same of another pack', { CONSENT_SUBJECT_TYPES: 'Customer', CONSENT_PURPOSES: 'KYC,AML_MONITORING', DEFAULT_CONSENT_PURPOSE: 'KYC' }, BANK],
  ])('may be there: %s', (_name, env, packs) => {
    expect(() => { checkConsentSettings(env, packs); }).not.toThrow();
  });

  it.each<[string, string, Packs, string]>([
    ['CONSENT_SUBJECT_TYPES', 'Customer', NHS, 'Patient'],
    ['CONSENT_SUBJECT_TYPES', 'Patient,Customer', NHS, 'Patient'],
    ['CONSENT_PURPOSES', 'DIRECT_CARE', NHS, 'DIRECT_CARE,RESEARCH'],
    ['DEFAULT_CONSENT_PURPOSE', 'DIRECT_CARE', BANK, 'KYC'],
    ['CONSENT_EXEMPTION_PURPOSE', 'KYC', BANK, ''],
    // v0.4 took these two as one text, the second with its spaces, so that they matched nothing.
    ['CONSENT_EXEMPTION_PURPOSE', ' DIRECT_CARE ', NHS, 'DIRECT_CARE'],
    ['DEFAULT_CONSENT_PURPOSE', 'DIRECT_CARE,KYC', { dataSubjects: new Map([...NHS.dataSubjects, ...BANK.dataSubjects]), consentPurposes: [] }, 'DIRECT_CARE,KYC'],
    ['DEFAULT_CONSENT_PURPOSE', 'KYC', { dataSubjects: new Map([...NHS.dataSubjects, ...BANK.dataSubjects]), consentPurposes: [] }, 'DIRECT_CARE,KYC'],
  ])('stop the gateway if they say something else: %s=%s', (setting, value, packs, said) => {
    expect(() => { checkConsentSettings({ [setting]: value }, packs); }).toThrow(`${setting} is "${value}", and the packs say "${said}"`);
  });

  it('are all reported at once, also where no pack names anybody', () => {
    const env = { CONSENT_SUBJECT_TYPES: 'Customer', DEFAULT_CONSENT_PURPOSE: 'KYC' };
    expect(() => { checkConsentSettings(env, { dataSubjects: new Map(), consentPurposes: [] }); }).toThrow(/CONSENT_SUBJECT_TYPES is "Customer".*\n.*DEFAULT_CONSENT_PURPOSE is "KYC"/);
  });
});
