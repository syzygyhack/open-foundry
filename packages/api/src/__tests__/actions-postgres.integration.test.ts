/**
 * Integration tests: actions on PostgreSQL, on one connection each.
 *
 * An action used to hold its transaction's connection while it read links or
 * checked `@unique` through the pool. Ten such actions at once (the default
 * pool size) each held one connection and waited for a second, so the whole
 * gateway stalled until the 5 s connection timeout and most of them failed.
 *
 * With a pool of ONE, any query that bypasses the open transaction cannot get a
 * connection at all, so these tests catch that without depending on timing.
 *
 * Requires PostgreSQL with Apache AGE; set PG_TEST_URL or they are skipped.
 */

import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ActionExecutor } from '@openfoundry/actions';
import { ConsentService, MemoryAuditStore, AuditWriter } from '@openfoundry/security';
import type { AuthorizationService } from '@openfoundry/security';
import { PostgresConsentStore, PostgresStorageProvider } from '@openfoundry/storage-postgres';
import { parsePostgresUrl } from '../config.js';
import { loadDomainPacks } from '../schema-loader.js';

const PG_TEST_URL = process.env['PG_TEST_URL'];
const PACKS = resolve(import.meta.dirname, '../../../../domain-packs');
const ctx = { tenantId: 'actions-pg', actorId: 'tester' };
const actor = { id: 'tester', type: 'user' as const, roles: ['admin'] };

type Packs = Awaited<ReturnType<typeof loadDomainPacks>>;

async function environment(packNames: string[], maxPoolSize: number) {
  const packs: Packs = await loadDomainPacks(PACKS, packNames);
  const dataSchema = `actions_pg_${process.pid}_${packNames.at(-1)!.replace(/\W/g, '_')}_${maxPoolSize}`;
  const storage = new PostgresStorageProvider({ ...parsePostgresUrl(PG_TEST_URL!), maxPoolSize, dataSchema });
  await storage.pool.query(`CREATE SCHEMA "${dataSchema}"`);
  await storage.applySchema(ctx, packs.spiSchema);
  const consent = new ConsentService(new PostgresConsentStore(storage.pool), {} as AuthorizationService, {
    directCareExemptionEnabled: false,
  });
  let failConsentAfterWrite = false;
  const executor = new ActionExecutor({
    storage,
    security: { checkPermission: async () => ({ allowed: true }) },
    cel: { evaluate: async () => ({ value: true }) },
    auditWriter: { write: async (r) => { await new AuditWriter(new MemoryAuditStore()).write(r); } },
    consentManager: new Proxy(consent, {
      get(target, key) {
        if (key !== 'recordConsent') return Reflect.get(target, key).bind?.(target) ?? Reflect.get(target, key);
        return async (...args: Parameters<ConsentService['recordConsent']>) => {
          await target.recordConsent(...args);
          if (failConsentAfterWrite) throw new Error('later failure');
        };
      },
    }),
  });
  return {
    storage,
    consent,
    failConsentAfterWrite(on: boolean) { failConsentAfterWrite = on; },
    run: (name: string, params: Record<string, unknown>) =>
      executor.execute(packs.manifestRegistry.get(name)!, params, actor, { requestContext: ctx }, packs.parsed),
    async close() {
      try {
        await storage.pool.query(`DROP SCHEMA "${dataSchema}" CASCADE`);
        await storage.pool.query(`DELETE FROM "consent"."consent_records" WHERE "tenant_id" = $1`, [ctx.tenantId]);
      } finally {
        await storage.close();
      }
    },
  };
}

type Env = Awaited<ReturnType<typeof environment>>;

describe.skipIf(!PG_TEST_URL)('actions on PostgreSQL use one connection each', () => {
  describe('with a pool of one', () => {
    let nhs: Env;
    let aml: Env;
    beforeAll(async () => {
      nhs = await environment(['core', 'nhs-acute'], 1);
      aml = await environment(['aml'], 1);
    }, 60_000);
    afterAll(async () => { await nhs?.close(); await aml?.close(); });

    const registered = async (nhsNumber: string) => {
      const result = await nhs.run('RegisterPatient', { name: 'P', dateOfBirth: '1950-01-01', nhsNumber });
      expect(result.errors).toEqual([]);
      return result.affectedObjects[0]!.id;
    };

    it('runs register, admit, transfer, discharge and clean', async () => {
      const ward = async (name: string) =>
        (await nhs.storage.createObject(ctx, 'Ward', { name, specialty: 's', capacity: 9 }))._id;
      const bed = async (number: string, wardId: string) => {
        const id = (await nhs.storage.createObject(ctx, 'Bed', { number, type: 'STANDARD', status: 'AVAILABLE' }))._id;
        await nhs.storage.createLink(ctx, 'BedInWard', id, wardId);
        return id;
      };
      const [a, b] = [await ward('A'), await ward('B')];
      const [bedA, bedB] = [await bed('A1', a), await bed('B1', b)];
      const consultant = (await nhs.storage.createObject(ctx, 'Consultant', { name: 'Dr', gmcNumber: 'G1', specialty: 's' }))._id;
      const patient = await registered('1000000001');

      for (const [name, params] of [
        ['AdmitPatient', { patient, ward: a, bed: bedA, consultant }],
        ['TransferWard', { patient, toWard: b, toBed: bedB }],
        ['DischargePatient', { patient, destination: 'HOME' }],
        ['CleanBed', { bed: bedB }],
      ] as const) {
        const result = await nhs.run(name, params);
        expect(result.errors, name).toEqual([]);
        expect(result.success, name).toBe(true);
      }
      expect((await nhs.storage.getLinks(ctx, patient, 'AdmittedTo', 'outbound')).items).toHaveLength(0);
    }, 60_000);

    it('checks @unique inside the transaction', async () => {
      const open = () => aml.run('OpenCase', { caseNumber: 'C-1', priority: 'HIGH', assignedAnalyst: 'x' });
      expect((await open()).errors).toEqual([]);
      expect((await open()).errors).toMatchObject([{ code: 'VALIDATION_ERROR' }]);
    }, 60_000);

    it('commits a consent record with the action, and rolls it back with it', async () => {
      const kept = await registered('1000000002');
      expect(await nhs.consent.getConsentRecord(kept, ctx.tenantId)).toMatchObject([{ decision: 'GRANT' }]);

      const count = async () => Number((await nhs.storage.pool.query(
        `SELECT count(*) AS n FROM "consent"."consent_records" WHERE "tenant_id" = $1`, [ctx.tenantId],
      )).rows[0].n);
      const before = await count();
      nhs.failConsentAfterWrite(true);
      try {
        const result = await nhs.run('RegisterPatient', { name: 'P', dateOfBirth: '1950-01-01', nhsNumber: '1000000003' });
        expect(result.success).toBe(false);
      } finally {
        nhs.failConsentAfterWrite(false);
      }
      expect(await count()).toBe(before);
    }, 60_000);
  });

  it('completes four times as many actions at once as there are connections', async () => {
    const aml = await environment(['aml'], 10);
    try {
      const started = Date.now();
      const results = await Promise.all(Array.from({ length: 40 }, (_, i) =>
        aml.run('OpenCase', { caseNumber: `N-${i}`, priority: 'HIGH', assignedAnalyst: 'x' })));
      expect(results.flatMap((r) => r.errors)).toEqual([]);
      // A stall lasts at least the 5 s connection timeout.
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      await aml.close();
    }
  }, 60_000);
});
