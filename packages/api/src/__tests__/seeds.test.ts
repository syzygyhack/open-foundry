import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { packRules } from '@openfoundry/actions';
import { RuleEvaluator } from '@openfoundry/cel-evaluator';
import { EngineEventEmitter, InMemoryEventBus } from '@openfoundry/engine';
import { parseOdl } from '@openfoundry/odl';
import { MemoryStorageProvider } from '@openfoundry/storage-memory';
import { toOntologySchema } from '../storage-schema.js';
import type { SeedManifest } from '@openfoundry/packs';
import { applySeeds, findLink, MemoryAppliedSeeds } from '../seeds.js';
import type { AppliedSeeds } from '../seeds.js';
import { PostgresAppliedSeeds, PostgresStorageProvider } from '@openfoundry/storage-postgres';
import type { StorageProvider } from '@openfoundry/spi';
import { newId } from '@openfoundry/spi';

const PG_TEST_URL = process.env['PG_TEST_URL'];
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
  tax: String @unique
}
type Book @objectType {
  id: ID! @primary
  title: String!
  owner: Patient
  source: String @readonly
  copies: Int! @default(value: 1)
}
type Bed @objectType {
  id: ID! @primary
  number: String
  ward: Ward
}
type AdmittedTo @linkType(from: "Patient", to: "Ward", cardinality: MANY_TO_ONE) {
  id: ID! @primary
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

describe.each(PG_TEST_URL ? ['memory', 'PostgreSQL'] : ['memory'])('seeds, %s', (kind) => {
  let rules: RuleEvaluator;
  let storage: StorageProvider;
  let applied: AppliedSeeds;
  let gateway: () => Promise<{ storage: StorageProvider; applied: AppliedSeeds }>;
  const providers: PostgresStorageProvider[] = [];
  const logger = { info: vi.fn(), warn: vi.fn() };
  beforeAll(async () => { rules = await RuleEvaluator.start(packRules(schema, []), { limits: { threads: 1 } }); });
  afterAll(async () => {
    await rules.close();
    await providers[0]?.pool.query(`DROP SCHEMA IF EXISTS seeds_${process.pid} CASCADE`);
    await Promise.all(providers.map((p) => p.close()));
  });
  beforeEach(async () => {
    vi.clearAllMocks();
    // Nobody else has this tenant, so that each test begins with nothing.
    ctx.tenantId = newId();
    const memory = { storage: new MemoryStorageProvider(), applied: new MemoryAppliedSeeds() };
    gateway = async () => {
      if (kind === 'memory') return memory;
      const url = new URL(PG_TEST_URL!);
      const provider = new PostgresStorageProvider({
        host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1), user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
        dataSchema: `seeds_${process.pid}`, maxPoolSize: 2,
      });
      providers.push(provider);
      if (providers.length === 1) await provider.pool.query(`CREATE SCHEMA seeds_${process.pid}`);
      return { storage: provider, applied: new PostgresAppliedSeeds(provider.pool) };
    };
    ({ storage, applied } = await gateway());
    await storage.applySchema(ctx, toOntologySchema(schema));
  });
  const start = (seeds: SeedManifest[], on = { storage, applied }) =>
    applySeeds(seeds, { ...on, schema, rules, eventEmitter: new EngineEventEmitter(new InMemoryEventBus()), ctx, logger });
  const all = async (type: string, options = {}) => (await storage.queryObjects(ctx, type, { and: [] }, { limit: 100, ...options })).items;
  /** The link from P to A, and whether it is there now or was. */
  const admission = async () => {
    const link = { type: 'AdmittedTo', fromId: (await idOf('Patient', 'P'))!, toId: (await idOf('Ward', 'A'))! };
    return { ...link, state: () => findLink(storage, ctx, link) };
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
    const begun = vi.spyOn(storage, 'beginTransaction');
    await start(seed([{ from: 'p', to: 'a' }]));
    expect(begun.mock.calls.map(([by]) => by.writtenBy)).toEqual(['seed:a', 'seed:b', 'seed:p', 'seed:test:AdmittedTo:p->a']);
  });

  it('are made once, whatever becomes of them, with a unique value or without', async () => {
    const seeds: SeedManifest[] = [{
      packName: 'test',
      objects: [
        { type: 'Ward', ref: 'a', fields: { name: 'A', capacity: 4 } }, { type: 'Bed', ref: 'b1', fields: { number: '1', ward: 'a' } }, { type: 'Bed', ref: 'b2', fields: { number: '1' } },
        { type: 'Patient', ref: 'p', fields: { name: 'P', number: '1' } },
      ],
      links: [{ type: 'AdmittedTo', from: 'p', to: 'a', fields: {} }],
    }];
    await start(seeds);
    const link = await admission();
    expect(await start(seeds)).toEqual({ objects: 0, links: 0, skippedObjects: 4 });
    expect(await all('Bed')).toHaveLength(2);

    // Renamed, deleted, and deleted for good.
    await storage.updateObject(ctx, 'Ward', link.toId, { name: 'Z' });
    const [one, two] = await all('Bed');
    await storage.deleteObject(ctx, 'Bed', one!._id, 'soft');
    await storage.deleteObject(ctx, 'Bed', two!._id, 'hard');
    await storage.deleteLink(ctx, 'AdmittedTo', (await storage.getLinks(ctx, link.fromId, 'AdmittedTo', 'outbound')).items[0]!._id);
    await storage.deleteObject(ctx, 'Patient', link.fromId, 'hard');
    expect(await start(seeds)).toMatchObject({ objects: 0, links: 0, skippedObjects: 4 });
    expect([await all('Bed'), await all('Patient', { includeDeleted: true })]).toEqual([[], []]);
    expect(await all('Ward')).toMatchObject([{ name: 'Z' }]);
    expect(logger.warn).not.toHaveBeenCalled();
    // For another tenant they are new.
    ctx.tenantId = newId();
    expect(await start(seeds)).toMatchObject({ objects: 4, links: 1 });
  });

  it('that a later version of the pack brings do not refer to what was deleted', async () => {
    const objects = [{ type: 'Ward', ref: 'a', fields: { name: 'A', capacity: 4 } }];
    await start([{ packName: 'test', objects, links: [] }]);
    await storage.deleteObject(ctx, 'Ward', (await idOf('Ward', 'A'))!, 'soft');
    expect(await start([{ packName: 'test', objects: [...objects, { type: 'Bed', ref: 'b', fields: { ward: 'a' } }], links: [] }])).toMatchObject({ objects: 0 });
    expect(logger.warn).toHaveBeenLastCalledWith('Seed: failed to create Bed (b): "a", which it refers to, has been deleted');
  });

  it('that v0.4 made are found by a unique value, name or title, each for one seed, and remembered', async () => {
    const ward = await storage.createObject(ctx, 'Ward', { name: 'A', capacity: 9 });
    const patient = await storage.createObject(ctx, 'Patient', { name: 'P', number: '1' });
    await storage.createLink(ctx, 'AdmittedTo', patient._id, ward._id, { source: 'seed' });
    const seeds: SeedManifest[] = [{
      packName: 'test',
      // v0.4 took the second ward for the first.
      objects: [...['a', 'other'].map((ref) => ({ type: 'Ward', ref, fields: { name: 'A', capacity: 4 } })), { type: 'Patient', ref: 'p', fields: { name: 'P', number: '1' } }],
      links: [{ type: 'AdmittedTo', from: 'p', to: 'a', fields: {} }],
    }];
    expect(await start(seeds)).toMatchObject({ objects: 1, links: 0, skippedObjects: 2 });
    expect((await all('Ward')).map((w) => w['capacity']).sort()).toEqual([4, 9]);
    await storage.updateObject(ctx, 'Patient', patient._id, { number: '2' });
    expect(await start(seeds)).toMatchObject({ objects: 0, links: 0, skippedObjects: 3 });
  });

  it('are not taken for somebody else of the same name', async () => {
    const smith = await storage.createObject(ctx, 'Patient', { name: 'Smith', number: '1' });
    const people = (...all: [string, object][]) => [{ packName: 'test', objects: all.map(([ref, fields]) => ({ type: 'Patient', ref, fields: { name: 'Smith', ...fields } })), links: [] }];
    // Nothing says that the one without a number is the one with the number.
    expect(await start(people(['any', {}], ['one', { number: '1' }]))).toMatchObject({ objects: 1, skippedObjects: 1 });
    const known = await applied.of(ctx.tenantId);
    expect(known.get('seed:one')).toBe(smith._id);
    expect(known.get('seed:any')).not.toBe(smith._id);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('are not taken for an object with which they share one unique value and not another', async () => {
    const other = await storage.createObject(ctx, 'Patient', { name: 'A', number: '1', tax: 'T' });
    const seeds = [{ packName: 'test', objects: [{ type: 'Patient', ref: 'b', fields: { name: 'B', number: '2', tax: 'T' } }, { type: 'Patient', ref: 'a', fields: { name: 'A', number: '1', tax: 'T' } }], links: [] }];
    expect(await start(seeds)).toMatchObject({ objects: 0, skippedObjects: 1 });
    expect([...await applied.of(ctx.tenantId)]).toEqual([['seed:a', other._id]]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Seed: failed to create Patient (b)'));
  });

  it('do not make a removed link again though neither it nor its objects can be remembered', async () => {
    const [ward, patient] = [await storage.createObject(ctx, 'Ward', { name: 'A', capacity: 4 }), await storage.createObject(ctx, 'Patient', { name: 'P' })];
    await storage.deleteLink(ctx, 'AdmittedTo', (await storage.createLink(ctx, 'AdmittedTo', patient._id, ward._id, { source: 'seed' }))._id);
    vi.spyOn(applied, 'remember').mockRejectedValue(new Error('the connection is gone'));
    const seeds = seed([{ from: 'p', to: 'a' }]);
    seeds[0]!.objects.splice(1, 1);
    expect(await start(seeds)).toEqual({ objects: 0, links: 0, skippedObjects: 2 });
    expect(await (await admission()).state()).toBe('removed');
  });

  it.skipIf(kind === 'memory')('each have an object of their own, also when another gateway is faster', async () => {
    const wards = (...refs: string[]) => [{ packName: 'test', objects: refs.map((ref) => ({ type: 'Ward', ref, fields: { name: 'A', capacity: 4 } })), links: [] }];
    // The other one makes its ward after this one has read what is known, and before it looks for its own.
    const other = await gateway();
    await other.storage.applySchema(ctx, toOntologySchema(schema));
    const of = applied.of.bind(applied);
    vi.spyOn(applied, 'of').mockImplementationOnce(async (tenant) => {
      const known = await of(tenant);
      await start(wards('old'), other);
      return known;
    });
    expect(await start(wards('new'))).toMatchObject({ objects: 1, skippedObjects: 0 });
    const known = await of(ctx.tenantId);
    expect([known.size, new Set(known.values()).size, (await all('Ward')).length]).toEqual([2, 2, 2]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('are neither made nor remembered if one of the two fails', async () => {
    vi.spyOn(applied, 'remember').mockRejectedValueOnce(new Error('the connection is gone'));
    const seeds = [{ packName: 'test', objects: [{ type: 'Bed', ref: 'b', fields: { number: '1' } }], links: [] }];
    expect(await start(seeds)).toMatchObject({ objects: 0 });
    expect(await all('Bed', { includeDeleted: true })).toEqual([]);
    expect(await start(seeds)).toMatchObject({ objects: 1 });
    expect(await all('Bed')).toHaveLength(1);
  });

  it.skipIf(kind === 'memory')('are not remembered if they could not be committed', async () => {
    const begin = storage.beginTransaction.bind(storage);
    vi.spyOn(storage, 'beginTransaction').mockImplementationOnce(async (by) => {
      const txn = await begin(by);
      vi.spyOn(txn, 'commit').mockRejectedValueOnce(new Error('the connection is gone'));
      return txn;
    });
    const seeds = [{ packName: 'test', objects: [{ type: 'Bed', ref: 'b', fields: { number: '1' } }], links: [] }];
    expect(await start(seeds)).toMatchObject({ objects: 0, skippedObjects: 0 });
    expect([await all('Bed'), [...await applied.of(ctx.tenantId)]]).toEqual([[], []]);
    expect(await start(seeds)).toMatchObject({ objects: 1 });
  });

  it.skipIf(kind === 'memory')('do not bring back a link of which nothing is left', async () => {
    await start(seed([{ from: 'p', to: 'a' }]));
    await providers[0]!.pool.query(`DELETE FROM seeds_${process.pid}.admitted_to WHERE _tenant_id = $1`, [ctx.tenantId]);
    expect(await start(seed([{ from: 'p', to: 'a' }]))).toMatchObject({ links: 0 });
    expect(await (await admission()).state()).toBeUndefined();
  });

  it.skipIf(kind === 'memory')('are made once by gateways that start at the same time', async () => {
    const beds = Array.from({ length: 30 }, (_, n) => ({ type: 'Bed', ref: `b${n}`, fields: { number: 'same' } }));
    const seeds: SeedManifest[] = [{ packName: 'test', objects: [{ type: 'Ward', ref: 'a', fields: { name: 'A', capacity: 4 } }, { type: 'Patient', ref: 'p', fields: { name: 'P', number: '1' } }, ...beds], links: [{ type: 'AdmittedTo', from: 'p', to: 'a', fields: {} }] }];
    const gateways = await Promise.all([gateway(), gateway(), gateway()]);
    for (const g of gateways) await g.storage.applySchema(ctx, toOntologySchema(schema));
    const results = await Promise.all(gateways.map((g) => start(seeds, g)));
    expect(results.reduce((n, r) => n + r.objects, 0)).toBe(32);
    expect([(await all('Bed')).length, (await all('Ward')).length, (await all('Patient')).length]).toEqual([30, 1, 1]);
    expect(results.reduce((n, r) => n + r.links, 0)).toBe(1);
    expect((await storage.getLinks(ctx, (await admission()).fromId, 'AdmittedTo', 'outbound')).items).toHaveLength(1);
  });

  it('makes nothing at the next start', async () => {
    expect(await start(seed([{ from: 'p', to: 'a' }]))).toEqual({ objects: 3, links: 1, skippedObjects: 0 });
    expect(await start(seed([{ from: 'p', to: 'a' }]))).toEqual({ objects: 0, links: 0, skippedObjects: 3 });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('makes no link that a constraint refuses, and says why', async () => {
    expect(await start(seed([{ from: 'p', to: 'a', fields: { priority: 6 } }]))).toMatchObject({ links: 0 });
    expect(await (await admission()).state()).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Constraint violated on field 'priority': value <= 5"));
  });

  it('does not make a link again that has been removed since', async () => {
    const links = seed([{ from: 'p', to: 'a' }]);
    await start(links);
    const { fromId } = await admission();
    const now = async () => (await storage.getLinks(ctx, fromId, 'AdmittedTo', 'outbound')).items;
    await storage.deleteLink(ctx, 'AdmittedTo', (await now())[0]!._id);
    expect(await start(links)).toMatchObject({ links: 0 });
    expect(await now()).toEqual([]);
  });

  it('takes a link to a ward that has been deleted as gone, though the link was not', async () => {
    await start(seed([{ from: 'p', to: 'a' }]));
    const link = await admission();
    await storage.deleteObject(ctx, 'Ward', link.toId, 'soft');
    expect(await link.state()).toBe('removed');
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
    for (const { _id } of await all('Patient')) expect((await storage.getLinks(ctx, _id, 'AdmittedTo', 'outbound')).items).toHaveLength(1);
    expect(await start(seeds)).toEqual({ objects: 0, links: 0, skippedObjects: 4 });
  });

  it('does not take a link that is made while it looks for one that was removed', async () => {
    await start(seed([{ from: 'p', to: 'a' }]));
    const link = await admission();
    const [made] = (await storage.getLinks(ctx, link.fromId, 'AdmittedTo', 'outbound')).items;
    await storage.deleteLink(ctx, 'AdmittedTo', made!._id);
    const getLinks = storage.getLinks.bind(storage);
    vi.spyOn(storage, 'getLinks').mockImplementationOnce(async (...args) => {
      const page = await getLinks(...args);
      await storage.createLink(ctx, 'AdmittedTo', link.fromId, link.toId, {});
      return page;
    });
    expect(await link.state()).toBe('there');
  });

  it('refuses an object that breaks a constraint, and with it the links to it', async () => {
    expect(await start(seed([{ from: 'p', to: 'a' }], 0))).toMatchObject({ objects: 2, links: 0 });
    expect(await idOf('Ward', 'A')).toBeUndefined();
    expect(logger.warn).toHaveBeenLastCalledWith('Seed: no link AdmittedTo from p to a, since a was not created');
  });
});
