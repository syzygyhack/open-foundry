import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { packRules } from '@openfoundry/actions';
import { RuleEvaluator } from '@openfoundry/cel-evaluator';
import { EngineEventEmitter, InMemoryEventBus, LinkManager, ObjectManager } from '@openfoundry/engine';
import { parseOdl } from '@openfoundry/odl';
import { MemoryStorageProvider } from '@openfoundry/storage-memory';
import { toOntologySchema } from '../schema-loader.js';
import { applySeeds } from '../seeds.js';

const ctx = { tenantId: 't', actorId: 'boot' };
const schema = parseOdl(`
type Ward @objectType {
  id: ID! @primary
  name: String!
  capacity: Int! @constraint(expr: "value > 0")
}
type Patient @objectType {
  id: ID! @primary
  name: String!
}
type AdmittedTo @linkType(from: "Patient", to: "Ward", cardinality: MANY_TO_ONE) {
  priority: Int @constraint(expr: "value <= 5")
}
`);
const seed = (links: { from: string; to: string; fields?: Record<string, unknown> }[], capacity = 4) => [{
  packName: 'test',
  objects: [
    { type: 'Ward', ref: 'a', fields: { name: 'A', capacity } },
    { type: 'Ward', ref: 'b', fields: { name: 'B', capacity: 4 } },
    { type: 'Patient', ref: 'p', fields: { name: 'P' } },
  ],
  links: links.map((l) => ({ type: 'AdmittedTo', fields: {}, ...l })),
}];

describe('seeds', () => {
  let rules: RuleEvaluator;
  let storage: MemoryStorageProvider;
  const logger = { info: vi.fn(), warn: vi.fn() };
  beforeAll(async () => { rules = await RuleEvaluator.start(packRules(schema, []), { limits: { threads: 1 } }); });
  afterAll(() => rules.close());
  beforeEach(async () => {
    vi.clearAllMocks();
    storage = new MemoryStorageProvider();
    await storage.applySchema(ctx, toOntologySchema(schema));
  });
  const start = (seeds: ReturnType<typeof seed>) => {
    const config = { storage, schema, rules, eventEmitter: new EngineEventEmitter(new InMemoryEventBus()) };
    return applySeeds(seeds, { storage, objectManager: new ObjectManager(config), linkManager: new LinkManager(config), ctx, logger });
  };
  const idOf = async (type: string, name: string) =>
    (await storage.queryObjects(ctx, type, { field: 'name', operator: 'eq', value: name })).items[0]?._id;

  it('gives the same links at every start, for their permissions', async () => {
    const first = await start(seed([{ from: 'p', to: 'a' }]));
    expect(first).toMatchObject({ objects: 3, links: 1, skippedObjects: 0 });
    expect(first.existing).toEqual([{ type: 'AdmittedTo', fromId: await idOf('Patient', 'P'), toId: await idOf('Ward', 'A') }]);
    const second = await start(seed([{ from: 'p', to: 'a' }]));
    expect(second).toEqual({ objects: 0, links: 0, skippedObjects: 3, existing: first.existing });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('gives no permission for a link that a constraint refuses, and says why', async () => {
    expect(await start(seed([{ from: 'p', to: 'a', fields: { priority: 6 } }]))).toMatchObject({ links: 0, existing: [] });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Constraint violated on field 'priority': value <= 5"));
  });

  it('neither makes a link again that has been removed since, nor gives permission for it', async () => {
    const links = seed([{ from: 'p', to: 'a' }]);
    const { existing: [link] } = await start(links);
    const now = async () => (await storage.getLinks(ctx, link!.fromId, 'AdmittedTo', 'outbound')).items;
    await storage.deleteLink(ctx, 'AdmittedTo', (await now())[0]!._id);
    expect(await start(links)).toMatchObject({ links: 0, existing: [] });
    expect(await now()).toEqual([]);
    const elsewhere = await storage.createLink(ctx, 'AdmittedTo', link!.fromId, (await idOf('Ward', 'B'))!, {});
    expect(await start(links)).toMatchObject({ links: 0, existing: [] });
    // Back by an action: there again, with its permission.
    await storage.deleteLink(ctx, 'AdmittedTo', elsewhere._id);
    await storage.createLink(ctx, 'AdmittedTo', link!.fromId, link!.toId, {});
    expect(await start(links)).toMatchObject({ links: 0, existing: [link] });
  });

  it('refuses an object that breaks a constraint, and with it the links to it', async () => {
    expect(await start(seed([{ from: 'p', to: 'a' }], 0))).toMatchObject({ objects: 2, links: 0, existing: [] });
    expect(await idOf('Ward', 'A')).toBeUndefined();
  });
});
