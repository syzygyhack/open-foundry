/**
 * Values of the wrong type, and names that the action does not have, are refused
 * before any rule sees them. REST passes on whatever JSON the client sent.
 */
import { describe, expect, it, vi } from 'vitest';
import { parseOdl } from '@openfoundry/odl';
import type { AuditRecord } from '@openfoundry/spi';
import { MemoryStorageProvider } from '@openfoundry/storage-memory';
import { readManifest } from './read-manifest.js';
import { executorWith } from './with-rules.js';

const schema = parseOdl(`
scalar Money
enum Colour { RED GREEN }
type Try @actionType {
  text: String @param
  flag: Boolean @param
  count: Int @param
  ratio: Float @param
  day: Date @param
  colour: Colour @param
  data: JSON @param
  texts: [String!] @param
  counts: [Int!] @param
  colours: [Colour!] @param
  place: GeoPoint @param
  wait: Duration @param
  things: [JSON!] @param
  loose: [String] @param
  looseColours: [Colour] @param
  money: Money @param
  monies: [Money!] @param
  marked: Boolean @param @primary
  constructor: String @param
  needed: Boolean! @param
}`);
const manifest = readManifest('action: Try\npreconditions:\n  - expr: "true"\n    error: "no"\neffects: []');

async function run(params: Record<string, unknown>) {
  let rules = 0;
  const { success, errors } = await executorWith({
    storage: new MemoryStorageProvider(),
    security: { checkPermission: async () => { rules++; return { allowed: true }; } },
  }, (real) => ({ evaluate: (...question) => { rules++; return real.evaluate(...question); } })).execute(manifest, params, { id: 'u1', type: 'user', roles: [] }, { requestContext: { tenantId: 't1', actorId: 'u1' } }, schema);
  return { success, errors, rules };
}

describe('the types of action parameters', () => {
  it.each<[string, unknown]>([
    ['text', 'false'], ['text', ''], ['flag', false], ['count', 0], ['count', -3], ['count', 2 ** 31 - 1], ['count', -(2 ** 31)], ['ratio', 1], ['ratio', 0.5], ['day', '2026-06-01'], ['colour', 'RED'],
    ['data', 'x'], ['data', { a: [1] }], ['data', false], ['texts', []], ['texts', ['a']], ['counts', [1, 2]], ['colours', ['RED', 'GREEN']],
    ['flag', null], ['text', undefined], ['texts', null],
    ['place', { lat: 1, lon: 2 }], ['wait', 'PT1H'], ['things', [1, 'a', {}]], ['loose', ['a', null]], ['looseColours', [null, 'RED']], ['money', 1], ['monies', ['1', 2]],
  ])('accepts %s: %j', async (name, value) => {
    expect(await run({ needed: true, [name]: value })).toMatchObject({ success: true, errors: [], rules: 2 });
  });

  it.each<[string, unknown]>([
    ['flag', 'false'], ['flag', 0], ['flag', []], ['text', 5], ['text', false], ['text', { a: 1 }], ['count', '5'], ['count', 1.5], ['count', true], ['ratio', '0.5'],
    ['day', 20260601], ['colour', 'red'], ['colour', 0], ['texts', 'a'], ['texts', [1]], ['texts', ['a', null]], ['counts', ['1']], ['colours', 'RED'], ['colours', ['BLUE']],
    ['place', [1, 2]], ['place', 'here'], ['wait', { hours: 1 }], ['things', [null]], ['loose', [1]], ['looseColours', ['BLUE']], ['monies', 42], ['monies', [null]],
    ['marked', 'false'], ['colour', { toString: false }], ['colours', [{ toString: false }]], ['count', 2 ** 31], ['count', -(2 ** 31) - 1], ['texts', new Array(1)], ['ratio', NaN], ['ratio', Infinity],
  ])('refuses %s: %j', async (name, value) => {
    const { success, errors, rules } = await run({ needed: true, [name]: value });
    expect(success).toBe(false);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: 'INVALID_PARAM', path: `params.${name}` });
    expect(errors[0]!.message).toMatch(/parameter/i);
    expect(rules).toBe(0);
  });

  it('refuses a name that the action does not have', async () => {
    for (const name of ['Flag', 'falg', 'toString', '__proto__']) {
      const params = JSON.parse(`{"needed": true, "${name}": false}`) as Record<string, unknown>;
      expect(await run(params), name).toMatchObject({
        success: false, rules: 0, errors: [{ code: 'INVALID_PARAM', message: `Try has no parameter "${name}"`, path: `params.${name}` }],
      });
    }
  });

  it('reports a missing parameter once', async () => {
    for (const params of [{}, { needed: null }]) expect((await run(params)).errors).toMatchObject([{ code: 'MISSING_REQUIRED_PARAM' }]);
  });

  it('refuses parameters that are not an object', async () => {
    for (const params of [[], [{ needed: true }], null, 'needed', 1]) {
      expect(await run(params as never), JSON.stringify(params)).toMatchObject({ success: false, rules: 0, errors: [{ code: 'INVALID_PARAM', path: 'params' }] });
    }
  });

  it('gives the rules what was checked, whatever the caller changes meanwhile', async () => {
    const params: Record<string, unknown> = { needed: true, flag: false, texts: ['a'] };
    let seen: unknown;
    await executorWith({
      storage: new MemoryStorageProvider(),
      security: { checkPermission: async () => { params['flag'] = 'false'; (params['texts'] as unknown[]).push(1); return { allowed: true }; } },
    }, () => ({ evaluate: async (_id, values) => { seen = structuredClone(values); return true; } })).execute(manifest, params, { id: 'u1', type: 'user', roles: [] }, { requestContext: { tenantId: 't1', actorId: 'u1' } }, schema);
    expect(seen).toMatchObject({ flag: false, texts: ['a'], params: { flag: false, texts: ['a'] } });
  });

  it('looks for the people concerned only when the parameters and the permission are right', async () => {
    const consentSubjects = vi.fn(async () => [{ type: 'Patient', id: 'p1' }]);
    const attempt = async (params: Record<string, unknown>, allowed: boolean) => (await executorWith({
      storage: new MemoryStorageProvider(),
      security: { checkPermission: async () => ({ allowed }) },
      consentManager: { checkConsent: async () => ({ allowed: false }) } as never,
      dataSubjects: new Map([['Patient', { purpose: 'DIRECT_CARE' }]]),
    }).execute(manifest, params, { id: 'u1', type: 'user', roles: [] }, {
      requestContext: { tenantId: 't1', actorId: 'u1' }, consentSubjects,
    }, schema)).errors[0]?.code;
    expect(await attempt({ needed: 'true' }, true)).toBe('INVALID_PARAM');
    expect(await attempt({ needed: true }, false)).toBe('AUTHORIZATION_DENIED');
    expect(consentSubjects).not.toHaveBeenCalled();
    expect(await attempt({ needed: true }, true)).toBe('CONSENT_DENIED');
    expect(consentSubjects).toHaveBeenCalledWith({ needed: true });
  });

  it('asks each person once, for the purpose of their type, and stops at the first refusal', async () => {
    const audited: AuditRecord[] = [];
    const attempt = async (people: { type: string; id: string }[] | undefined) => {
      const asked: unknown[] = [];
      const { errors } = await executorWith({
        storage: new MemoryStorageProvider(),
        security: { checkPermission: async () => ({ allowed: true }) },
        auditWriter: { write: async (record) => { audited.push(record); } },
        consentManager: { checkConsent: async (person: { id: string }, purpose: string) => { asked.push([person, purpose]); return { allowed: person.id !== 'no' }; } } as never,
        dataSubjects: new Map([['Patient', { purpose: 'DIRECT_CARE' }], ['Client', { purpose: 'KYC' }]]),
      }).execute(manifest, { needed: true }, { id: 'u1', type: 'user', roles: [] }, {
        requestContext: { tenantId: 't1', actorId: 'u1' }, consentSubjects: async () => people,
      }, schema);
      return { error: errors[0], asked };
    };
    const [patient, client] = [{ type: 'Patient', id: '1' }, { type: 'Client', id: '1' }];
    expect((await attempt([patient, client, { ...patient }])).asked).toEqual([[patient, 'DIRECT_CARE'], [client, 'KYC']]);
    expect((await attempt([])).error).toBeUndefined();

    audited.length = 0;
    const refusing = { type: 'Client', id: 'no' };
    expect(await attempt([refusing, patient])).toEqual({ error: { code: 'CONSENT_DENIED', message: 'Consent denied for purpose KYC' }, asked: [[refusing, 'KYC']] });
    expect(audited).toEqual([expect.objectContaining({ operation: expect.objectContaining({ objectType: 'Client', objectId: 'no' }) as unknown })]);

    for (const unclear of [undefined, [{ type: 'Ward', id: '1' }]]) {
      expect(await attempt(unclear)).toMatchObject({ error: { code: 'CONSENT_DENIED' }, asked: [] });
    }
  });
});
