/**
 * The objects that are given to a shipped action have to belong together: permissions are
 * asked for each by itself, so nothing else keeps a report from closing another case.
 * Shipped packs, real rules and engine, in-memory storage.
 */
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ActionExecutor } from '@openfoundry/actions';
import { RuleEvaluator } from '@openfoundry/cel-evaluator';
import { compilePacks, findPacks } from '@openfoundry/packs';
import { MemoryStorageProvider } from '@openfoundry/storage-memory';
import { toOntologySchema } from '../storage-schema.js';

const { schema, manifests, rules: all } = compilePacks(findPacks({ dirs: [resolve(import.meta.dirname, '../../../../domain-packs')] }));
const ctx = { tenantId: 't1', actorId: 'u' };

describe('the objects given to an action', () => {
  let rules: RuleEvaluator;
  let storage: MemoryStorageProvider;
  const create = async (type: string, fields: Record<string, unknown>) => (await storage.createObject(ctx, type, fields))._id;
  /** `done`, or the text of the first error. Nothing is written if it is refused. */
  const run = async (action: string, params: Record<string, unknown>) => {
    const executor = new ActionExecutor({ storage, rules, dataSubjects: new Map(), security: { checkPermission: async () => ({ allowed: true }), subjects: async () => new Map(), allowing: async (_actor, _type, ids) => new Map(ids.map((id) => [id, []])), consentingByLink: async (_actor, _type, ids) => new Map(ids.map((id) => [id, []])) } });
    const { errors } = await executor.execute(manifests.get(action)!, params, { id: 'u', type: 'user', roles: [] }, { requestContext: ctx }, schema);
    return errors[0]?.message ?? 'done';
  };
  const statusOf = async (type: string, id: string) => (await storage.getObject(ctx, type, id))!['status'];

  beforeAll(async () => {
    rules = await RuleEvaluator.start(all, { limits: { threads: 1 } });
    storage = new MemoryStorageProvider();
    await storage.applySchema(ctx, toOntologySchema(schema));
  });
  afterAll(() => rules.close());

  it('AML: a report closes its own case only', async () => {
    const newCase = (caseNumber: string) => create('Case', { caseNumber, status: 'UNDER_REVIEW', priority: 'HIGH', assignedAnalyst: 'a', openDate: '2026-01-01T00:00:00Z' });
    const [own, other] = [await newCase('1'), await newCase('2')];
    const sar = await create('SuspiciousActivityReport', { sarNumber: '1', status: 'DRAFT', filingDate: '2026-01-01T00:00:00Z', narrative: 'n', amount: '1', reportingEntity: 'e', caseRef: own });
    expect(await run('SubmitReport', { sar, investigationCase: other })).toBe('The report belongs to another case');
    expect([await statusOf('Case', other), await statusOf('SuspiciousActivityReport', sar)]).toEqual(['UNDER_REVIEW', 'DRAFT']);
    expect(await run('SubmitReport', { sar, investigationCase: own })).toBe('done');
    expect(await statusOf('Case', own)).toBe('CLOSED_SAR_FILED');
  });

  it('NHS: a bed is in the ward that the patient goes to', async () => {
    const ward = (name: string) => create('Ward', { name, specialty: 's', capacity: 5 });
    const bed = async (number: string, inWard?: string) => {
      const id = await create('Bed', { number, status: 'AVAILABLE', type: 'STANDARD' });
      if (inWard) await storage.createLink(ctx, 'BedInWard', id, inWard, {});
      return id;
    };
    const [a, b] = [await ward('A'), await ward('B')];
    const [a1, a2, b1, b2, nowhere] = [await bed('a1', a), await bed('a2', a), await bed('b1', b), await bed('b2', b), await bed('x')];
    const consultant = await create('Consultant', { name: 'c', gmcNumber: '1', specialty: 's' });
    const patient = await create('Patient', { name: 'p', dateOfBirth: '1950-01-01', status: 'DISCHARGED' });

    for (const wrong of [b1, nowhere]) {
      expect(await run('AdmitPatient', { patient, ward: a, bed: wrong, consultant })).toBe('Selected bed is not in this ward');
      expect(await statusOf('Bed', wrong)).toBe('AVAILABLE');
    }
    expect(await run('AdmitPatient', { patient, ward: a, bed: a1, consultant })).toBe('done');
    for (const wrong of [a2, nowhere]) expect(await run('TransferWard', { patient, toWard: b, toBed: wrong })).toBe('Selected bed is not in this ward');
    expect(await run('TransferWard', { patient, toWard: b, toBed: b2 })).toBe('done');
    // A bed is still optional.
    expect(await run('TransferWard', { patient, toWard: a })).toBe('done');
  });

  it('Supply chain: a shipment arrives for its order, at its destination, with its product', async () => {
    const facility = (name: string) => create('Facility', { name, code: name, type: 'WAREHOUSE', status: 'OPERATIONAL', country: 'GB', capacity: 1 });
    const product = (sku: string) => create('Product', { sku, name: sku, category: 'c', unitOfMeasure: 'EACH', reorderPoint: 0, reorderQuantity: 1 });
    const supplier = await create('Supplier', { name: 's', code: 's', tier: 'PREFERRED', country: 'GB' });
    const [here, there] = [await facility('here'), await facility('there')];
    const [bolts, nuts] = [await product('bolts'), await product('nuts')];
    const newOrder = (orderNumber: string) => create('PurchaseOrder', { orderNumber, status: 'SHIPPED', supplier, product: bolts, quantity: 1, unitCost: '1', currency: 'GBP', requestedDeliveryDate: '2026-01-01T00:00:00Z' });
    const stock = (p: string, f: string) => create('InventoryRecord', { product: p, facility: f, quantity: 0, reservedQuantity: 0, stockLevel: 'LOW' });
    const [order, otherOrder] = [await newOrder('1'), await newOrder('2')];
    const shipment = await create('Shipment', { trackingNumber: '1', status: 'IN_TRANSIT', transportMode: 'ROAD', quantity: 1, departureDate: '2026-01-01T00:00:00Z', estimatedArrival: '2026-01-01T00:00:00Z', order, origin: there, destination: here });
    const right = { shipment, order, destination: here, receivedQuantity: 5, stockLevel: 'ADEQUATE' };

    for (const [wrong, message] of [
      [{ order: otherOrder }, 'The shipment is for another order'],
      [{ destination: there }, 'The shipment goes to another destination'],
      [{ product: nuts }, 'The order is for another product'],
      [{ inventoryRecord: await stock(nuts, here) }, 'The stock record is for another product or place'],
      [{ inventoryRecord: await stock(bolts, there) }, 'The stock record is for another product or place'],
    ] as const) {
      expect(await run('ReceiveShipment', { ...right, ...wrong })).toBe(message);
      expect([await statusOf('Shipment', shipment), await statusOf('PurchaseOrder', otherOrder)]).toEqual(['IN_TRANSIT', 'SHIPPED']);
    }
    const inventoryRecord = await stock(bolts, here);
    expect(await run('ReceiveShipment', { ...right, product: bolts, inventoryRecord })).toBe('done');
    expect((await storage.getObject(ctx, 'InventoryRecord', inventoryRecord))!['quantity']).toBe(5);
  });
});
