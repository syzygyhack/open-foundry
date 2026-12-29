/** A field that refers to an object is that object, of which only the ID is known: in rules and in values. */
import { beforeEach, describe, expect, it } from 'vitest';
import { parseOdl } from '@openfoundry/odl';
import { MemoryStorageProvider } from '@openfoundry/storage-memory';
import { parseActionManifest } from '../../parser/index.js';
import { executorWith } from './with-rules.js';

const schema = parseOdl(`
type Order @objectType {
  id: ID! @primary
  number: String
}
type Depot @objectType { id: ID! @primary }
type Shipment @objectType @constraint(expr: "this.replaces == null || this.replaces.id != this.order.id") {
  id: ID! @primary
  order: Order @constraint(expr: "value.id != 'forbidden'")
  replaces: Order
  depot: Depot
  data: JSON
  note: String
  sent: Order @link(type: "SentFor", direction: OUTBOUND)
  all: [Order!] @link(type: "SentFor", direction: OUTBOUND)
}
type SentFor @linkType(from: "Shipment", to: "Order", cardinality: MANY_TO_MANY) { id: ID! @primary }
type Send @actionType {
  shipment: Shipment! @param
  order: Order @param
  shipments: [Shipment!] @param
  data: JSON @param
}`);
const ctx = { tenantId: 't1', actorId: 'u1' };

describe('a reference', () => {
  let storage: MemoryStorageProvider;
  let order: string;
  let shipment: string;
  let sent: unknown[];
  beforeEach(async () => {
    storage = new MemoryStorageProvider();
    sent = [];
    await storage.applySchema(ctx, {
      version: 1,
      objectTypes: schema.objectTypes.map(({ name, fields }) => ({
        name,
        properties: fields.filter((f) => f.name !== 'id' && !f.directives.some((d) => d.kind === 'link')).map((f) => ({ name: f.name, type: f.type.name })),
      })),
      linkTypes: schema.linkTypes.map(({ name, from, to, cardinality }) => ({ name, fromType: from, toType: to, cardinality })),
    });
    order = (await storage.createObject(ctx, 'Order', { number: 'N1' }))._id;
    const depot = (await storage.createObject(ctx, 'Depot', {}))._id;
    shipment = (await storage.createObject(ctx, 'Shipment', { order, replaces: null, depot, data: { order: 'mine' }, note: 'x' }))._id;
  });
  const run = async (rest: string, params: Record<string, unknown> = {}) => {
    const { manifest, errors } = parseActionManifest(`action: Send\nversion: 1\n${rest}`);
    expect(errors).toEqual([]);
    return executorWith({
      storage, security: { checkPermission: async () => ({ allowed: true }) },
      sideEffectHandler: { execute: async (_name, _type, config) => { sent.push(config['data']); return { success: true }; } },
    }).execute(manifest!, { shipment, order, shipments: [shipment], ...params }, { id: 'u1', type: 'user', roles: [] }, { requestContext: ctx }, schema);
  };
  const rules = (...exprs: string[]) => `preconditions:\n${exprs.map((e) => `  - { expr: ${JSON.stringify(e)}, error: ${JSON.stringify(e)} }\n`).join('')}effects: []\n`;

  it('has an ID in rules, is null if there is none, and leaves JSON alone', async () => {
    expect((await run(rules(
      'shipment.order.id == order.id', 'shipment.order != null', 'has(shipment.order)', 'shipment.replaces == null', '!has(shipment.replaces)',
      'shipments.all(s, s.order.id == order.id)', '!has(shipments[0].sent)', "shipment.data.order == 'mine'", "data._type == 'Shipment' && data.order == 'text'",
    ), { data: { _type: 'Shipment', order: 'text' } })).errors).toEqual([]);
  });

  it.each([
    'shipment.order.number == null', '!has(shipment.order.number)', 'shipment.order != order', 'shipment.depot != shipment.order', '!(order in [shipment.order])',
    'size(shipments[0].all) >= 0', '!has(shipments[0].all)', 'shipments.exists(s, !has(s.sent))', 'shipments.exists(s, !has(s.order.number))',
  ])('says nothing else in a rule: %s', async (expr) => {
    const { success, errors } = await run(rules(expr));
    expect(success).toBe(false);
    expect(errors[0]!.code).toBe('PRECONDITION_EVAL_ERROR');
  });

  it('is its ID as a value, by itself and as `id`', async () => {
    const data = "config: { type: t, data: { whole: shipment.order, id: shipment.order.id, none: shipment.replaces.id, json: shipment.data.order, posing: data.order.id } }";
    const effect = "  - { type: updateObject, target: shipment, set: { note: shipment.order.id, order: shipment.order } }\n";
    expect((await run(`effects:\n${effect}sideEffects:\n  - { name: tell, type: event, ${data} }\n`, { data: { _type: 'Shipment', order: 'text' } })).errors).toEqual([]);
    expect(sent).toEqual([{ whole: order, id: order, none: null, json: 'mine', posing: null }]);
    expect(await storage.getObject(ctx, 'Shipment', shipment)).toMatchObject({ note: order, order });
  });

  it('has an ID in constraints, on the field and on the type', async () => {
    const set = (field: string) => `effects:\n  - { type: updateObject, target: shipment, set: { ${field}: order } }\n`;
    expect(await run(set('replaces'))).toMatchObject({ success: false, errors: [{ code: 'VALIDATION_ERROR', message: expect.stringMatching(/violated/) }] });
    const other = (await storage.createObject(ctx, 'Order', {}))._id;
    expect((await run(set('replaces'), { order: other })).errors).toEqual([]);
    expect((await run(set('order'), { order: (await storage.createObject(ctx, 'Order', {}))._id })).errors).toEqual([]);
  });
});
