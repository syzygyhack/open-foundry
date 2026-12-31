import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { packRules } from '@openfoundry/actions';
import { RuleEvaluator } from '@openfoundry/cel-evaluator';
import { EngineEventEmitter, InMemoryEventBus, LinkManager, ObjectManager } from '@openfoundry/engine';
import { parseOdl } from '@openfoundry/odl';
import { MemoryStorageProvider } from '@openfoundry/storage-memory';
import { toOntologySchema } from '../storage-schema.js';
import type { SeedManifest } from '@openfoundry/packs';
import { applySeeds, findLink } from '../seeds.js';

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
  number: String @unique
}
type Book @objectType {
  id: ID! @primary
  title: String!
  owner: Patient
  source: String @readonly
  copies: Int! @default(value: 1)
}
type AdmittedTo @linkType(from: "Patient", to: "Ward", cardinality: MANY_TO_ONE) {
  priority: Int @constraint(expr: "value <= 5")
  source: String! @default(value: "seed")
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
  const start = (seeds: SeedManifest[]) => {
    const config = { storage, schema, rules, eventEmitter: new EngineEventEmitter(new InMemoryEventBus()) };
    return applySeeds(seeds, { schema, storage, objectManager: new ObjectManager(config), linkManager: new LinkManager(config), ctx, logger });
  };
  const idOf = async (type: string, name: string) =>
    (await storage.queryObjects(ctx, type, { field: 'name', operator: 'eq', value: name })).items[0]?._id;

  it('fill in defaults, and may write what no action may', async () => {
    const book = { packName: 'test', objects: [{ type: 'Book', ref: 'dune', fields: { title: 'Dune', source: 'import' } }], links: [] };
    expect(await start([book])).toMatchObject({ objects: 1 });
    expect((await storage.queryObjects(ctx, 'Book', { field: 'title', operator: 'eq', value: 'Dune' })).items).toMatchObject([{ title: 'Dune', source: 'import', copies: 1 }]);
    expect(await start([book])).toMatchObject({ objects: 0, skippedObjects: 1 });
  });

  it('fill in the defaults of links', async () => {
    await start(seed([{ from: 'p', to: 'a' }]));
    const links = await storage.getLinks(ctx, (await idOf('Patient', 'P'))!, 'AdmittedTo', 'outbound');
    expect(links.items).toMatchObject([{ source: 'seed' }]);
  });

  it('are named as what wrote each object and link', async () => {
    const [objects, links] = [vi.spyOn(storage, 'createObject'), vi.spyOn(storage, 'createLink')];
    await start(seed([{ from: 'p', to: 'a' }]));
    expect(objects.mock.calls.map(([by]) => by.writtenBy)).toEqual(['seed:a', 'seed:b', 'seed:p']);
    expect(links.mock.calls.map(([by]) => by.writtenBy)).toEqual(['seed:test:AdmittedTo:p->a']);
  });

  it('gives the same links at every start, for their permissions', async () => {
    const first = await start(seed([{ from: 'p', to: 'a' }]));
    expect(first).toMatchObject({ objects: 3, links: 1, skippedObjects: 0 });
    expect(first.existing).toEqual([{ type: 'AdmittedTo', fromId: await idOf('Patient', 'P'), toId: await idOf('Ward', 'A') }]);
    const second = await start(seed([{ from: 'p', to: 'a' }]));
    expect(second).toEqual({ objects: 0, links: 0, skippedObjects: 3, existing: first.existing, gone: [] });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('gives no permission for a link that a constraint refuses, and says why', async () => {
    expect(await start(seed([{ from: 'p', to: 'a', fields: { priority: 6 } }]))).toMatchObject({ links: 0, existing: [], gone: [{ type: 'AdmittedTo' }] });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Constraint violated on field 'priority': value <= 5"));
  });

  it('neither makes a link again that has been removed since, nor gives permission for it', async () => {
    const links = seed([{ from: 'p', to: 'a' }]);
    const { existing: [link] } = await start(links);
    const now = async () => (await storage.getLinks(ctx, link!.fromId, 'AdmittedTo', 'outbound')).items;
    await storage.deleteLink(ctx, 'AdmittedTo', (await now())[0]!._id);
    expect(await start(links)).toMatchObject({ links: 0, existing: [], gone: [link] });
    expect(await now()).toEqual([]);
    const elsewhere = await storage.createLink(ctx, 'AdmittedTo', link!.fromId, (await idOf('Ward', 'B'))!, {});
    expect(await start(links)).toMatchObject({ links: 0, existing: [] });
    // Back by an action: there again, with its permission.
    await storage.deleteLink(ctx, 'AdmittedTo', elsewhere._id);
    await storage.createLink(ctx, 'AdmittedTo', link!.fromId, link!.toId, {});
    expect(await start(links)).toMatchObject({ links: 0, existing: [link] });
  });

  it('takes a link to a ward that has been deleted as gone, though the link was not', async () => {
    const { existing: [link] } = await start(seed([{ from: 'p', to: 'a' }]));
    await storage.deleteObject(ctx, 'Ward', link!.toId, 'soft');
    expect(await findLink(storage, ctx, link!)).toBe('removed');
  });

  it('puts the ID of an object where a field refers to it, at every start', async () => {
    const people = [{ type: 'Patient', ref: 'x:p', fields: { name: 'P', number: '1' } }];
    const book = [{ type: 'Book', ref: 'y:b', fields: { title: 'Dune', owner: 'x:p' } }];
    const seeds = [{ packName: 'x', objects: people, links: [] }, { packName: 'y', objects: book, links: [] }];
    expect(await start(seeds)).toMatchObject({ objects: 2 });
    const { items } = await storage.queryObjects(ctx, 'Book', { field: 'title', operator: 'eq', value: 'Dune' });
    expect(items).toMatchObject([{ owner: await idOf('Patient', 'P') }]);
    expect(await start(seeds)).toMatchObject({ objects: 0, skippedObjects: 2 });
  });

  it('makes nothing that refers to an object that could not be made', async () => {
    const objects = [{ type: 'Patient', ref: 'p', fields: { name: null } }, { type: 'Book', ref: 'b', fields: { title: 'Dune', owner: 'p' } }];
    expect(await start([{ packName: 'x', objects, links: [] }])).toMatchObject({ objects: 0 });
    expect(logger.warn).toHaveBeenLastCalledWith('Seed: failed to create Book (b): "p", which it refers to, was not created');
  });

  it('tells apart two people with one name, and finds each again by what is unique', async () => {
    const seeds = [{
      packName: 'test',
      objects: [
        { type: 'Ward', ref: 'a', fields: { name: 'A', capacity: 4 } },
        ...['1', '2'].map((number) => ({ type: 'Patient', ref: `p${number}`, fields: { name: 'John Smith', number } })),
        { type: 'Book', ref: 'b', fields: { title: 'T' } },
      ],
      links: ['p1', 'p2'].map((from) => ({ type: 'AdmittedTo', from, to: 'a', fields: {} })),
    }];
    const first = await start(seeds);
    expect(first).toMatchObject({ objects: 4, links: 2 });
    expect(new Set(first.existing.map((l) => l.fromId)).size).toBe(2);
    expect(await start(seeds)).toMatchObject({ objects: 0, links: 0, skippedObjects: 4, existing: first.existing });
  });

  it('gives several gateways that start at once the same links, and none as gone', async () => {
    const seeds = seed([{ from: 'p', to: 'a' }]);
    seeds[0]!.objects[2]!.fields = { name: 'P', number: '1' } as never;
    seeds[0]!.objects.splice(1, 1);
    const ward = await storage.createObject(ctx, 'Ward', { name: 'A', capacity: 4 });
    // The other gateway is always a step ahead: whatever this one makes is there already.
    let other: { fromId: string } | undefined;
    const createObject = storage.createObject.bind(storage);
    vi.spyOn(storage, 'createObject').mockImplementationOnce(async (...args) => {
      const made = await createObject(...args);
      await storage.createLink(ctx, 'AdmittedTo', made._id, ward._id, {});
      other = { fromId: made._id };
      throw new Error('a value that must be unique is already in use');
    });
    expect(await start(seeds)).toMatchObject({ objects: 0, links: 0, skippedObjects: 2, existing: [other], gone: [] });
  });

  it('does not take a link that is made while it looks for one that was removed', async () => {
    const { existing: [link] } = await start(seed([{ from: 'p', to: 'a' }]));
    const [made] = (await storage.getLinks(ctx, link!.fromId, 'AdmittedTo', 'outbound')).items;
    await storage.deleteLink(ctx, 'AdmittedTo', made!._id);
    const getLinks = storage.getLinks.bind(storage);
    vi.spyOn(storage, 'getLinks').mockImplementationOnce(async (...args) => {
      const page = await getLinks(...args);
      await storage.createLink(ctx, 'AdmittedTo', link!.fromId, link!.toId, {});
      return page;
    });
    expect(await findLink(storage, ctx, link!)).toBe('there');
  });

  it('refuses an object that breaks a constraint, and with it the links to it', async () => {
    expect(await start(seed([{ from: 'p', to: 'a' }], 0))).toMatchObject({ objects: 2, links: 0, existing: [] });
    expect(await idOf('Ward', 'A')).toBeUndefined();
    expect(logger.warn).toHaveBeenLastCalledWith('Seed: no link AdmittedTo from p to a, since a was not created');
  });
});
