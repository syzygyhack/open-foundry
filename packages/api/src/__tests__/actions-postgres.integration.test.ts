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
 * Every shipped action runs that way, against the real audit and consent stores;
 * a new action without a case here fails the run.
 *
 * Requires PostgreSQL; set PG_TEST_URL or they are skipped.
 */

import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ActionExecutor, packRules } from '@openfoundry/actions';
import type { ActionManifest } from '@openfoundry/actions';
import { RuleEvaluator } from '@openfoundry/cel-evaluator';
import { AuditWriter } from '@openfoundry/security';
import { PostgresAccess, PostgresAuditStore, PostgresConsentStore, PostgresStorageProvider } from '@openfoundry/storage-postgres';
import { accessSqlOf } from '../access.js';
import { createSecurityLayer, parsePostgresUrl } from '../config.js';
import { ruleFacts } from '@openfoundry/engine';
import { parseOdl } from '@openfoundry/odl';
import { compilePacks, findPacks } from '@openfoundry/packs';
import { toOntologySchema } from '../storage-schema.js';

const PG_TEST_URL = process.env['PG_TEST_URL'];
const PACKS = resolve(import.meta.dirname, '../../../../domain-packs');
const EXAMPLES = resolve(import.meta.dirname, '../../../../examples');
const ctx = { tenantId: 'actions-pg', actorId: 'tester' };
const actor = { id: 'tester', type: 'user' as const, roles: ['admin'] };

type Packs = ReturnType<typeof compilePacks>;

async function environment(packNames: string[], maxPoolSize: number) {
  const packs: Packs = compilePacks(findPacks({ dirs: [PACKS, EXAMPLES], names: packNames }));
  const dataSchema = `actions_pg_${process.pid}_${packNames.at(-1)!.replace(/\W/g, '_')}_${maxPoolSize}`;
  const storage = new PostgresStorageProvider({ ...parsePostgresUrl(PG_TEST_URL!), maxPoolSize, dataSchema });
  await storage.pool.query(`CREATE SCHEMA "${dataSchema}"`);
  await storage.applySchema(ctx, toOntologySchema(packs.schema));
  const consent = new PostgresConsentStore(storage.pool);
  // Who may do what is tested elsewhere. Whoever an action is about has to consent here too.
  const access = new PostgresAccess(storage, accessSqlOf(packs, { exemption: false, everyoneMay: false, dataSchema }));
  const security = { ...createSecurityLayer(access, packs.access), checkPermission: async () => ({ allowed: true }) };
  const audit = new AuditWriter(new PostgresAuditStore(storage.pool));
  const ran = new Set<string>();
  let failConsentAfterWrite = false;
  // Every precondition holds. Conditions are evaluated, since they decide what is written.
  const evaluator = await RuleEvaluator.start(
    packRules(packs.schema, packs.schema.actionTypes.map((a) => packs.manifests.get(a.name)!)), { limits: { threads: 1 } },
  );
  const executor = new ActionExecutor({
    storage,
    security,
    rules: {
      pathsOf: (id) => evaluator.pathsOf(id),
      evaluate: async (id, values, question) => !id.includes('condition of effect') || evaluator.evaluate(id, values, question),
    },
    auditWriter: { write: async (r) => { await audit.write(r); } },
    dataSubjects: packs.dataSubjects,
    consentManager: {
      recordConsent: async (...args) => {
        await consent.recordConsent(...args);
        if (failConsentAfterWrite) throw new Error('later failure');
      },
    },
  });
  return {
    storage,
    failConsentAfterWrite(on: boolean) { failConsentAfterWrite = on; },
    /** Actions of the pack that no test has run successfully yet. */
    notRun: () => packs.schema.actionTypes.map((a) => a.name).filter((name) => !ran.has(name)),
    async create(type: string, properties: Record<string, unknown>) {
      const { _id: id } = await storage.createObject(ctx, type, properties);
      const purpose = packs.dataSubjects.get(type)?.purpose;
      if (purpose) {
        const txn = await storage.beginTransaction(ctx);
        await consent.recordConsent({ type, id }, purpose, 'GRANT', undefined, ctx.tenantId, txn, actor.id);
        await txn.commit();
      }
      return id;
    },
    manifest: (name: string) => packs.manifests.get(name)!,
    /** Runs a manifest of the test's own, whose preconditions are evaluated. */
    async check(manifest: ActionManifest, params: Record<string, unknown>) {
      const rules = await RuleEvaluator.start(packRules(packs.schema, [manifest]), { limits: { threads: 1 } });
      try {
        return await new ActionExecutor({ storage, dataSubjects: packs.dataSubjects, security, rules })
          .execute(manifest, params, actor, { requestContext: ctx }, packs.schema);
      } finally {
        await rules.close();
      }
    },
    async run(name: string, params: Record<string, unknown>) {
      const result = await executor.execute(packs.manifests.get(name)!, params, actor, { requestContext: ctx }, packs.schema);
      if (result.success) ran.add(name);
      // Whatever an action writes, objects and links, names it.
      const written = new Map<string, number>();
      for (const { type, id } of result.affectedObjects) {
        const table = `"${dataSchema}"."${type.replace(/(?<!^)([A-Z])/g, '_$1').toLowerCase()}"`;
        const { rows: [row] } = await storage.pool.query<{ w: string; v: number }>(`SELECT "_written_by" w, "_version" v FROM ${table} WHERE "_id" = $1`, [id]);
        expect(row!.w, `${name}: ${type}`).toBe(result.actionId);
        written.set(`${type}:${id}`, row!.v);
      }
      // And the audit has the version that is in the table, once for each, and no value.
      if (result.success) {
        const { rows: [record] } = await storage.pool.query<Record<string, unknown>>('SELECT * FROM audit.audit_records WHERE op_action_id = $1', [result.actionId]);
        const changes = record!['changes'] as { type: string; id: string; change: string; before: number | null; after: number; fields: string[] }[];
        expect(Object.fromEntries(changes.map((c) => [`${c.type}:${c.id}`, c.after])), name).toEqual(Object.fromEntries(written));
        for (const c of changes) expect(c.before, `${name}: ${c.type}`).toEqual(c.change === 'created' ? null : expect.any(Number));
        const { name: pack, version } = packs.manifests.get(name)!.pack!;
        expect(record).toMatchObject({ tenant_id: ctx.tenantId, pack, pack_version: version, code: null });
        expect(Object.keys(record!['detail'] as object).filter((key) => !['result', 'consent'].includes(key)), name).toEqual([]);
      }
      return result;
    },
    async close() {
      await evaluator.close();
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
    let supply: Env;
    let library: Env;
    beforeAll(async () => {
      nhs = await environment(['core', 'nhs-acute'], 1);
      aml = await environment(['aml'], 1);
      supply = await environment(['supply-chain'], 1);
      library = await environment(['library'], 1);
    }, 60_000);
    afterAll(async () => { for (const env of [nhs, aml, supply, library]) await env?.close(); });

    const runAll = async (env: Env, steps: [string, Record<string, unknown>][]) => {
      for (const [name, params] of steps) {
        const result = await env.run(name, params);
        expect(result.errors, name).toEqual([]);
        expect(result.success, name).toBe(true);
      }
    };

    const registered = async (nhsNumber: string, consent: boolean | null = true) => {
      const result = await nhs.run('RegisterPatient', { name: 'P', dateOfBirth: '1950-01-01', nhsNumber, consent });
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

      await runAll(nhs, [
        ['AdmitPatient', { patient, ward: a, bed: bedA, consultant }],
        ['TransferWard', { patient, toWard: b, toBed: bedB }],
        ['DischargePatient', { patient, destination: 'HOME' }],
        ['CleanBed', { bed: bedB }],
      ]);
      expect((await nhs.storage.getLinks(ctx, patient, 'AdmittedTo', 'outbound')).items).toHaveLength(0);
      expect(nhs.notRun()).toEqual([]);
    }, 60_000);

    it('transfers and discharges a patient who refused, and does not admit one', async () => {
      const [a, b] = await Promise.all(['R1', 'R2'].map(async (name) => (await nhs.storage.createObject(ctx, 'Ward', { name, specialty: 's', capacity: 9 }))._id));
      const consultant = (await nhs.storage.createObject(ctx, 'Consultant', { name: 'Dr', gmcNumber: 'G-R', specialty: 's' }))._id;
      const patient = await registered('1000000008');
      await runAll(nhs, [['AdmitPatient', { patient, ward: a!, consultant }]]);
      await nhs.storage.pool.query(`UPDATE access.consent SET decision = 'refused' WHERE tenant_id = $1 AND subject_id = $2`, [ctx.tenantId, patient]);
      await runAll(nhs, [['TransferWard', { patient, toWard: b! }], ['DischargePatient', { patient, destination: 'HOME' }]]);
      expect((await nhs.storage.getLinks(ctx, patient, 'AdmittedTo', 'outbound')).items).toEqual([]);
      expect((await nhs.run('AdmitPatient', { patient, ward: a!, consultant })).errors).toMatchObject([{ code: 'CONSENT_DENIED' }]);
      // The audit tells these apart.
      const { rows } = await nhs.storage.pool.query<{ action: string; person: unknown }>(
        `SELECT op_action_type AS action, o AS person FROM audit.audit_records, jsonb_array_elements(objects) o WHERE tenant_id = $1 AND o @> $2 ORDER BY timestamp`, [ctx.tenantId, JSON.stringify({ type: 'Patient', id: patient })]);
      const about = (ground?: string) => [{ type: 'Patient', id: patient, purpose: 'DIRECT_CARE', ...(ground && { ground }) }];
      expect(rows).toMatchObject([
        { action: 'AdmitPatient', person: { about: about('consent') } }, { action: 'TransferWard', person: { about: about('despiteRefusal') } },
        { action: 'DischargePatient', person: { about: about('despiteRefusal') } }, { action: 'AdmitPatient', person: { withheld: true, about: about() } },
      ]);
    }, 60_000);

    it('runs every anti-money-laundering action', async () => {
      const at = '2026-01-01T00:00:00Z';
      const customer = await aml.create('Customer', { externalId: 'X1', name: 'n', type: 'INDIVIDUAL', riskLevel: 'LOW', kycStatus: 'VERIFIED', country: 'GB' });
      const account = await aml.create('Account', { accountNumber: 'A1', type: 'CHECKING', status: 'ACTIVE', currency: 'GBP', customer, openDate: '2026-01-01' });
      const transaction = await aml.create('Transaction', { referenceId: 'T1', type: 'WIRE', status: 'CLEARED', amount: '5.00', currency: 'GBP', sourceAccount: account, transactionDate: at });
      const made = async (name: string, params: Record<string, unknown>, type: string) => {
        const result = await aml.run(name, params);
        expect(result.errors, name).toEqual([]);
        return result.affectedObjects.find((o) => o.type === type)!.id;
      };
      const investigationCase = await made('OpenCase', { caseNumber: 'C-all', priority: 'HIGH', assignedAnalyst: 'x' }, 'Case');
      const alert = await made('FlagTransaction', { transaction, customer, alertNumber: 'AL1', severity: 'HIGH', ruleName: 'r' }, 'Alert');
      await runAll(aml, [['AssignAlertToCase', { alert, investigationCase }], ['FreezeAccount', { account, reason: 'r' }]]);
      const sar = await made('FileReport', { investigationCase, sarNumber: 'S1', narrative: 'n', amount: '5.00', reportingEntity: 'e' }, 'SuspiciousActivityReport');
      await runAll(aml, [['SubmitReport', { sar, investigationCase }]]);
      expect(aml.notRun()).toEqual([]);
    }, 60_000);

    it('runs every supply-chain action', async () => {
      const at = '2026-01-01T00:00:00Z';
      const facility = (code: string) => supply.create('Facility', { name: code, code, type: 'WAREHOUSE', status: 'OPERATIONAL', country: 'GB', capacity: 9 });
      const [origin, destination] = [await facility('F1'), await facility('F2')];
      const supplier = await supply.create('Supplier', { name: 's', code: 'S1', tier: 'APPROVED', country: 'GB' });
      const product = await supply.create('Product', { sku: 'P1', name: 'p', category: 'c', unitOfMeasure: 'each', reorderPoint: 1, reorderQuantity: 1 });
      const inventoryRecord = await supply.create('InventoryRecord', { quantity: 1, reservedQuantity: 0, stockLevel: 'LOW', product, facility: destination });
      const order = async (orderNumber: string) => {
        const result = await supply.run('CreateOrder', { supplier, product, orderNumber, quantity: 2, unitCost: '1.50', currency: 'GBP', requestedDeliveryDate: at });
        expect(result.errors).toEqual([]);
        return result.affectedObjects[0]!.id;
      };
      const [shipped, cancelled] = [await order('O1'), await order('O2')];
      const ship = await supply.run('ShipOrder', { order: shipped, origin, destination, trackingNumber: 'K1', transportMode: 'ROAD', estimatedArrival: at });
      expect(ship.errors).toEqual([]);
      const shipment = ship.affectedObjects.find((o) => o.type === 'Shipment')!.id;
      await runAll(supply, [
        ['ReceiveShipment', { shipment, order: shipped, destination, product, inventoryRecord, receivedQuantity: 2, stockLevel: 'ADEQUATE' }],
        ['CancelOrder', { order: cancelled, reason: 'r' }],
      ]);
      expect(supply.notRun()).toEqual([]);
    }, 60_000);

    it('runs every action of the example pack', async () => {
      const book = await library.create('Book', { title: 't', author: 'a', status: 'AVAILABLE' });
      const member = await library.create('Member', { name: 'm' });
      await runAll(library, [['BorrowBook', { book, member }], ['ReturnBook', { book }]]);
      expect(library.notRun()).toEqual([]);
    }, 60_000);

    it('writes the audit record of each action', async () => {
      const { rows } = await nhs.storage.pool.query(
        `SELECT DISTINCT "op_action_type" AS name FROM "audit"."audit_records" WHERE "actor_id" = $1`, [actor.id]);
      expect(rows.map((r) => r.name)).toEqual(expect.arrayContaining(['AdmitPatient', 'SubmitReport', 'ReceiveShipment', 'ReturnBook']));
    }, 60_000);

    it('checks @unique inside the transaction', async () => {
      const open = () => aml.run('OpenCase', { caseNumber: 'C-1', priority: 'HIGH', assignedAnalyst: 'x' });
      expect((await open()).errors).toEqual([]);
      expect((await open()).errors).toMatchObject([{ code: 'VALIDATION_ERROR' }]);
    }, 60_000);

    it('gives rules a day, a reference and an ID as the specification says', async () => {
      const patient = await registered('1000000006');
      const manifest = {
        ...nhs.manifest('DischargePatient'), effects: [],
        preconditions: ["patient.dateOfBirth == '1950-01-01'", "patient.dateOfBirth < '1950-01-02'", 'patient.currentWard == null'].map((expr) => ({ expr, error: expr })),
      };
      expect((await nhs.check(manifest, { patient, destination: 'HOME' })).errors).toEqual([]);
      const order = await supply.create('PurchaseOrder', { orderNumber: 'R1', status: 'DRAFT', supplier: 'S1', product: 'P1', quantity: 1, unitCost: '1', currency: 'GBP', requestedDeliveryDate: '2026-05-01T01:00:00+01:00' });
      const rules = { ...supply.manifest('CancelOrder'), effects: [], preconditions: ["order.supplier.id == 'S1'", 'order.product != null', "timestamp(order.requestedDeliveryDate) == timestamp('2026-05-01T00:00:00Z')"].map((expr) => ({ expr, error: expr })) };
      expect((await supply.check(rules, { order, reason: 'r' })).errors).toEqual([]);
    }, 60_000);

    it('commits a consent record with the action, and rolls it back with it', async () => {
      const recorded = async (id: string) => (await nhs.storage.pool.query('SELECT subject_type, decision, evidence, recorded_by FROM consent.consent_records WHERE tenant_id = $1 AND subject_id = $2 ORDER BY seq', [ctx.tenantId, id])).rows;
      const kept = await registered('1000000002');
      expect(await recorded(kept)).toEqual([{ decision: 'GRANT', evidence: 'Recorded at registration', subject_type: 'Patient', recorded_by: actor.id }]);
      expect((await nhs.storage.pool.query('SELECT subject_type, decision, recorded_by FROM access.consent WHERE subject_id = $1', [kept])).rows).toEqual([{ subject_type: 'Patient', decision: 'granted', recorded_by: actor.id }]);

      // What nobody asked is not recorded, and a refusal is one.
      expect(await recorded(await registered('1000000004', null))).toEqual([]);
      expect(await recorded(await registered('1000000005', false))).toMatchObject([{ decision: 'DENY' }]);

      const count = async () => Number((await nhs.storage.pool.query(
        `SELECT count(*) AS n FROM "consent"."consent_records" WHERE "tenant_id" = $1`, [ctx.tenantId],
      )).rows[0].n);
      const before = await count();
      nhs.failConsentAfterWrite(true);
      try {
        const result = await nhs.run('RegisterPatient', { name: 'P', dateOfBirth: '1950-01-01', nhsNumber: '1000000003', consent: true });
        expect(result.success).toBe(false);
      } finally {
        nhs.failConsentAfterWrite(false);
      }
      expect(await count()).toBe(before);
    }, 60_000);
  });

  it('gives rules the text of what PostgreSQL stores as an interval, a day or a time', async () => {
    const schema = parseOdl('type Stay @objectType { id: ID! @primary  day: Date  from: DateTime  length: Duration }');
    const dataSchema = `actions_pg_${process.pid}_times`;
    const storage = new PostgresStorageProvider({ ...parsePostgresUrl(PG_TEST_URL!), maxPoolSize: 1, dataSchema });
    try {
      await storage.pool.query(`CREATE SCHEMA "${dataSchema}"`);
      await storage.applySchema(ctx, toOntologySchema(schema));
      const seen = async (length: string) => {
        const { _id } = await storage.createObject(ctx, 'Stay', { day: '1990-07-31', from: '2026-07-01T10:00:00.123456+01:00', length });
        const { stay } = ruleFacts(schema, { stay: { name: 'Stay', isList: false } }, { stay: await storage.getObject(ctx, 'Stay', _id) }).values;
        return stay as Record<string, unknown>;
      };
      expect(await seen('P1DT2H')).toMatchObject({ day: '1990-07-31', from: '2026-07-01T09:00:00.123Z', length: 'P1DT2H' });
      for (const [length, text] of [['PT60M', 'PT1H'], ['PT0S', 'PT0S'], ['P400D', 'P400D'], ['PT100H', 'PT100H'], ['PT1M30S', 'PT1M30S']] as const) expect((await seen(length))['length']).toBe(text);
    } finally {
      await storage.pool.query(`DROP SCHEMA IF EXISTS "${dataSchema}" CASCADE`);
      await storage.close();
    }
  }, 60_000);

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
