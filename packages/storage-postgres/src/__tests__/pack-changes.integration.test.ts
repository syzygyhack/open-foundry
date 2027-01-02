/**
 * What happens to filled tables when a pack changes its types: everything that loses nothing
 * is done at the next start, and anything else changes nothing and says why.
 * Set PG_TEST_URL or these tests are skipped.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { IndexDefinition, LinkTypeDefinition, OntologySchema, PropertyDefinition, RequestContext } from '@openfoundry/spi';
import { PostgresStorageProvider } from '../postgres-storage-provider.js';
import { PostgresSchemaRegistry } from '../schema-registry/postgres-schema-registry.js';

const PG_TEST_URL = process.env['PG_TEST_URL'];
const ctx: RequestContext = { tenantId: 't', actorId: 'a' };

const text = (name: string, more: Partial<PropertyDefinition> = {}): PropertyDefinition => ({ name, type: 'String', ...more });
const unique = (field: string): IndexDefinition => ({ field, indexType: 'BTREE', unique: true });
const LINK: LinkTypeDefinition = { name: 'PcIn', fromType: 'PcItem', toType: 'PcBox', cardinality: 'MANY_TO_MANY', properties: [{ name: 'id', type: 'ID' }] };
const schemaOf = (properties: PropertyDefinition[], indexes: IndexDefinition[] = [], link: LinkTypeDefinition = LINK): OntologySchema => ({
  version: 1, objectTypes: [{ name: 'PcItem', properties, indexes }, { name: 'PcBox', properties: [text('label')] }], linkTypes: [link],
});
const BEFORE = schemaOf([text('name'), text('note'), { name: 'size', type: 'Int' }]);

describe.skipIf(!PG_TEST_URL)('a changed pack, on filled tables', () => {
  const dataSchema = `pc_${process.pid}`;
  const providers: PostgresStorageProvider[] = [];
  /** A gateway that starts: it knows nothing of the one before. */
  const start = async (schema: OntologySchema): Promise<PostgresStorageProvider> => {
    const url = new URL(PG_TEST_URL!);
    const provider = new PostgresStorageProvider({
      host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1),
      user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), dataSchema, maxPoolSize: 2,
    });
    providers.push(provider);
    await provider.applySchema(ctx, schema);
    return provider;
  };
  let admin: PostgresStorageProvider;
  let ids: string[];

  /** Every table with its columns and rows, to see that a refusal leaves no trace. */
  const everything = async (): Promise<unknown> => {
    const { rows } = await admin.pool.query<{ t: string }>(`SELECT format('%I.%I', table_schema, table_name) t FROM information_schema.tables WHERE table_schema = $1 ORDER BY 1`, [dataSchema]);
    const { rows: columns } = await admin.pool.query('SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = $1 ORDER BY 1, 2', [dataSchema]);
    const { rows: indexes } = await admin.pool.query('SELECT indexdef FROM pg_indexes WHERE schemaname = $1 ORDER BY 1', [dataSchema]);
    return [columns, indexes, ...await Promise.all(rows.map(async ({ t }) => (await admin.pool.query(`SELECT to_jsonb(x) r FROM ${t} x ORDER BY x::text`)).rows))];
  };

  beforeAll(async () => {
    const url = new URL(PG_TEST_URL!);
    admin = new PostgresStorageProvider({
      host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1),
      user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), maxPoolSize: 1,
    });
  });
  beforeEach(async () => {
    await Promise.all(providers.splice(0).map((provider) => provider.close()));
    await admin.pool.query(`DROP SCHEMA IF EXISTS ${dataSchema} CASCADE`);
    await admin.pool.query(`CREATE SCHEMA ${dataSchema}`);
    const old = await start(BEFORE);
    ids = [];
    for (const values of [{ name: 'a', note: 'x', size: 1 }, { name: 'b', note: 'x', size: 2 }, { name: 'c', size: 3 }]) ids.push((await old.createObject(ctx, 'PcItem', values))._id);
  });
  afterAll(async () => {
    await Promise.all(providers.map((provider) => provider.close()));
    await admin?.pool.query(`DROP SCHEMA IF EXISTS ${dataSchema} CASCADE`);
    await admin?.close();
  });

  it('adds types, fields that may be empty, and indexes', async () => {
    const after = schemaOf([...BEFORE.objectTypes[0]!.properties, text('colour')], [{ field: 'colour', indexType: 'BTREE' }, { field: 'name', indexType: 'FULLTEXT' }]);
    after.objectTypes.push({ name: 'PcNew', properties: [text('label', { required: true })] });
    const now = await start(after);
    expect(await now.getObject(ctx, 'PcItem', ids[0]!)).toMatchObject({ name: 'a', note: 'x', size: 1, colour: null });
    expect(await now.updateObject(ctx, 'PcItem', ids[0]!, { colour: 'red' })).toMatchObject({ colour: 'red', _version: 2 });
    await now.createObject(ctx, 'PcNew', { label: 'l' });
  });

  it('is the same pack with its types and fields in another order', async () => {
    const before = await everything();
    await start({ ...BEFORE, objectTypes: BEFORE.objectTypes.map((type) => ({ ...type, properties: [...type.properties].reverse() })).reverse() });
    expect(await everything()).toEqual(before);
  });

  it('keeps the data of a removed field, does not give it out, and has it again when the field is back', async () => {
    const now = await start(schemaOf([text('name'), { name: 'size', type: 'Int' }]));
    expect(await now.getObject(ctx, 'PcItem', ids[0]!)).not.toHaveProperty('note');
    expect((await now.queryObjects(ctx, 'PcItem', { and: [] })).items[0]).not.toHaveProperty('note');
    expect(await now.updateObject(ctx, 'PcItem', ids[0]!, { size: 9 })).not.toHaveProperty('note');
    await now.createObject(ctx, 'PcItem', { name: 'd', size: 4 });
    // Nor can it be found by what it holds.
    expect((await now.searchObjects(ctx, 'PcItem', { query: 'x' })).totalCount).toBe(0);
    await expect(now.searchObjects(ctx, 'PcItem', { query: 'x', fields: ['note'] })).rejects.toThrow(/note/);
    expect(await now.getObjectAtVersion(ctx, 'PcItem', ids[0]!, 1)).not.toHaveProperty('note');
    for (const query of [{ fields: [{ field: '*', fn: 'count' as const }], groupBy: ['note'] }, { fields: [{ field: 'note', fn: 'max' as const }] }]) {
      await expect(now.aggregateObjects(ctx, 'PcItem', query)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    }
    await expect(now.queryObjects(ctx, 'PcItem', { and: [] }, { orderBy: [{ field: 'note', direction: 'asc' }] })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(await (await start(BEFORE)).getObject(ctx, 'PcItem', ids[0]!)).toMatchObject({ note: 'x', size: 9 });
    const { rows } = await admin.pool.query(`SELECT note FROM ${dataSchema}.pc_item_history WHERE _id = $1 ORDER BY _version`, [ids[0]]);
    expect(rows).toEqual([{ note: 'x' }, { note: 'x' }]);
  });

  it('lets objects be made without a required field that was removed or made optional', async () => {
    const required = schemaOf([text('name', { required: true }), text('note'), { name: 'size', type: 'Int' }]);
    await start(required);
    await (await start(BEFORE)).createObject(ctx, 'PcItem', { size: 1 });
    await admin.pool.query(`DELETE FROM ${dataSchema}.pc_item WHERE name IS NULL`);
    await start(required);
    await (await start(schemaOf([text('note'), { name: 'size', type: 'Int' }]))).createObject(ctx, 'PcItem', { size: 1 });
  });

  describe('is stricter', () => {
    const cases: Array<[what: string, after: OntologySchema, inTheWay: number, repair: string, wrong: Record<string, unknown>]> = [
      ['a field made required', schemaOf([text('name'), text('note', { required: true }), { name: 'size', type: 'Int' }]), 1, `UPDATE pc_item SET note = 'y' WHERE note IS NULL`, { name: 'z' }],
      ['a unique field', schemaOf(BEFORE.objectTypes[0]!.properties, [unique('note')]), 2, `UPDATE pc_item SET note = name`, { note: 'a' }],
    ];
    it.each(cases)('%s: refused while objects do not fit, made when they do', async (_what, after, inTheWay, repair, wrong) => {
      const before = await everything();
      const refusal = await start(after).then(() => 'made', (err: Error) => err.message);
      expect(refusal).toMatch(new RegExp(`PcItem\\.note.*\\b${inTheWay}\\b`));
      expect(refusal).not.toContain("'x'");
      expect(ids.filter((id) => refusal.includes(id))).toHaveLength(inTheWay);
      expect(await everything()).toEqual(before);

      await admin.pool.query(`SET search_path = ${dataSchema}; ${repair}; RESET search_path`);
      const now = await start(after);
      await expect(now.createObject(ctx, 'PcItem', wrong)).rejects.toThrow();
    });

    it('a required field without a value in a deleted object is no reason to refuse', async () => {
      await providers.at(-1)!.deleteObject(ctx, 'PcItem', ids[2]!, 'soft');
      await start(cases[0]![1]);
    });

    it('a new required field needs a default, which every object then has', async () => {
      const field = (more: object) => schemaOf([...BEFORE.objectTypes[0]!.properties, text('state', { required: true, ...more })]);
      await expect(start(field({}))).rejects.toThrow(/PcItem\.state/);
      expect(await (await start(field({ defaultValue: 'OPEN' }))).getObject(ctx, 'PcItem', ids[0]!)).toMatchObject({ state: 'OPEN' });
    });

    it('a new unique field with a default, which several objects would share', async () => {
      const before = await everything();
      await expect(start(schemaOf([...BEFORE.objectTypes[0]!.properties, text('code', { defaultValue: 'X' })], [unique('code')]))).rejects.toThrow(/PcItem\.code.*\b3\b/);
      expect(await everything()).toEqual(before);
    });

    it('an enum with fewer values, or in place of a text', async () => {
      const kind = (...values: string[]) => schemaOf([text('name', { type: 'Kind', values }), text('note'), { name: 'size', type: 'Int' }]);
      const before = await everything();
      await expect(start(kind('a', 'b'))).rejects.toThrow(new RegExp(`PcItem\\.name.*1 \\(${ids[2]}\\)`));
      expect(await everything()).toEqual(before);
      await start(kind('a', 'b', 'c', 'd'));
      await start(kind('c', 'b', 'a'));
      await expect(start(kind('a', 'b'))).rejects.toThrow(/PcItem\.name/);
      await providers.at(-2)!.deleteObject(ctx, 'PcItem', ids[2]!, 'soft');
      await start(kind('a', 'b'));
    });

    it('fewer links for an object', async () => {
      const old = providers.at(-1)!;
      const boxes = [await old.createObject(ctx, 'PcBox', { label: '1' }), await old.createObject(ctx, 'PcBox', { label: '2' })];
      const links = [await old.createLink(ctx, 'PcIn', ids[0]!, boxes[0]!._id), await old.createLink(ctx, 'PcIn', ids[0]!, boxes[1]!._id)];
      const after = schemaOf(BEFORE.objectTypes[0]!.properties, [], { ...LINK, cardinality: 'MANY_TO_ONE' });
      const before = await everything();
      await expect(start(after)).rejects.toThrow(/PcIn/);
      expect(await everything()).toEqual(before);
      await old.deleteLink(ctx, 'PcIn', links[1]!._id);
      const now = await start(after);
      await expect(now.createLink(ctx, 'PcIn', ids[0]!, boxes[1]!._id)).rejects.toThrow();
      // And back: the limit is gone.
      await (await start(BEFORE)).createLink(ctx, 'PcIn', ids[0]!, boxes[1]!._id);
    });
  });

  it('refuses other ends of a link that is in use', async () => {
    const old = providers.at(-1)!;
    await old.createLink(ctx, 'PcIn', ids[0]!, (await old.createObject(ctx, 'PcBox', { label: '1' }))._id);
    const before = await everything();
    await expect(start(schemaOf(BEFORE.objectTypes[0]!.properties, [], { ...LINK, toType: 'PcItem' }))).rejects.toThrow(/PcIn/);
    expect(await everything()).toEqual(before);
  });

  it('turns whole numbers into numbers with a fraction, and refuses another type that has values', async () => {
    const as = (type: string) => schemaOf([text('name'), text('note'), { name: 'size', type }]);
    const before = await everything();
    await expect(start(as('Boolean'))).rejects.toThrow(/PcItem\.size/);
    expect(await everything()).toEqual(before);
    const now = await start(as('Float'));
    expect(await now.updateObject(ctx, 'PcItem', ids[0]!, { size: 1.5 })).toMatchObject({ size: 1.5 });
    expect(await now.getObject(ctx, 'PcItem', ids[1]!)).toMatchObject({ size: 2 });
  });

  it('turns numbers into Decimals as they were written, and refuses what does not fit', async () => {
    const as = (type: string, name = 'size') => schemaOf([text('name'), text('note'), { name, type }]);
    const old = await start(as('Float', 'price'));
    const written = [9.99, 0.1, 12345678901234.56, 9e15, -3];
    const made = [];
    for (const price of written) made.push((await old.createObject(ctx, 'PcItem', { price }))._id);
    const before = await everything();
    // Nothing is rounded, also not what a computer makes of 0.1 + 0.2.
    for (const price of [0.00000000012, 0.1 + 0.2, 1e23]) {
      const wrong = (await old.createObject(ctx, 'PcItem', { price }))._id;
      await expect(start(as('Decimal', 'price')), String(price)).rejects.toThrow(new RegExp(`PcItem\\.price.*\\(${wrong}\\)`));
      await old.deleteObject(ctx, 'PcItem', wrong, 'hard');
    }
    expect(await everything()).toEqual(before);

    const now = await start(as('Decimal', 'price'));
    const prices = [];
    for (const id of made) prices.push((await now.getObject(ctx, 'PcItem', id))!['price']);
    expect(prices).toEqual(['9.99', '0.1', '12345678901234.56', '9000000000000000', '-3']);
    expect((await now.getObjectAtVersion(ctx, 'PcItem', made[0]!, 1))!['price']).toBe('9.99');
    await expect(start(as('Float', 'price'))).rejects.toThrow(/PcItem\.price/);

    // Whole numbers.
    expect(await (await start(as('Decimal'))).getObject(ctx, 'PcItem', ids[0]!)).toMatchObject({ size: '1' });
  });

  it('does not lose a value that is written while a type changes', async () => {
    await admin.pool.query(`UPDATE ${dataSchema}.pc_item SET size = NULL; UPDATE ${dataSchema}.pc_item_history SET size = NULL`);
    const writer = await admin.pool.connect();
    let result: Promise<string>;
    try {
      await writer.query('BEGIN');
      await writer.query(`UPDATE ${dataSchema}.pc_item SET size = 7 WHERE _id = $1`, [ids[0]]);
      result = start(schemaOf([text('name'), text('note'), { name: 'size', type: 'Boolean' }])).then(() => 'made', (err: Error) => err.message);
      await new Promise((done) => { setTimeout(done, 700); });
      await writer.query('COMMIT');
    } finally {
      writer.release();
    }
    expect(await result).toMatch(/PcItem\.size/);
    expect((await admin.pool.query(`SELECT size FROM ${dataSchema}.pc_item WHERE _id = $1`, [ids[0]])).rows).toEqual([{ size: 7 }]);
  });

  it('refuses another meaning of a text that has values: another object, or a stricter kind', async () => {
    const as = (type: string) => schemaOf([text('name', { type }), text('note'), { name: 'size', type: 'Int' }]);
    const empty = (more = '') => admin.pool.query(`UPDATE ${dataSchema}.pc_item SET name = NULL; ${more}`);
    await empty();
    // What an object once was is given out as well.
    await expect(start(as('PcBox'))).rejects.toThrow(/PcItem\.name/);
    await empty(`UPDATE ${dataSchema}.pc_item_history SET name = NULL`);
    await (await start(as('PcBox'))).createObject(ctx, 'PcItem', { name: 'box' });
    for (const other of ['PcItem', 'Email']) await expect(start(as(other)), other).rejects.toThrow(/PcItem\.name.*PcBox/);
    await start(as('String'));
    await start(schemaOf([text('name', { type: 'PcBox', values: ['a', 'b', 'c', 'box'] }), text('note'), { name: 'size', type: 'Int' }]));
    // An enum, and then an object of the same name.
    await expect(start(as('PcBox'))).rejects.toThrow(/PcItem\.name/);
  });

  it('remembers what a field referred to, while it was away and from v0.4', async () => {
    const box = (type?: string) => schemaOf([...BEFORE.objectTypes[0]!.properties, ...(type ? [text('box', { type })] : [])]);
    await (await start(box('PcBox'))).createObject(ctx, 'PcItem', { box: 'b' });
    await start(box());
    await expect(start(box('PcItem'))).rejects.toThrow(/PcItem\.box was a PcBox/);

    // v0.4 kept no declaration, but the types of the packs, wherever its search_path led.
    await admin.pool.query(`DROP TABLE ${dataSchema}._declared_types`);
    const v04 = { objectTypes: [{ name: 'PcItem', fields: [{ name: 'box', type: { name: 'PcBox' } }] }], linkTypes: [], enums: [], actionTypes: [] };
    const registry = new PostgresSchemaRegistry(admin.pool);
    await registry.getCurrentVersion();
    const version = 1_000_000 + process.pid;
    await admin.pool.query('INSERT INTO public._schema_registry (version, schema) VALUES ($1, $2)', [version, JSON.stringify(v04)]);
    try {
      await expect(start(box('PcItem'))).rejects.toThrow(/PcItem\.box was a PcBox/);
      // Also when the first start did not have the field.
      await start(box());
      await expect(start(box('PcItem'))).rejects.toThrow(/PcItem\.box was a PcBox/);
      await start(box('PcBox'));
    } finally {
      await admin.pool.query('DELETE FROM public._schema_registry WHERE version = $1', [version]);
    }
  });

  it.each([
    ['field', (type: string) => schemaOf([...BEFORE.objectTypes[0]!.properties, text('box', { type })]), `UPDATE pc_item SET box = 'b'`],
    ['link', (type: string) => schemaOf(BEFORE.objectTypes[0]!.properties, [], { ...LINK, toType: type }), `INSERT INTO pc_in (_tenant_id, _id, _type, _from_type, _from_id, _to_type, _to_id) VALUES ('t', 'l', 'PcIn', 'PcItem', 'i', 'PcBox', 'b')`],
    ['link that was away', (type: string) => schemaOf(BEFORE.objectTypes[0]!.properties, [], { ...LINK, toType: type }), `INSERT INTO pc_in (_tenant_id, _id, _type, _from_type, _from_id, _to_type, _to_id) VALUES ('t', 'l', 'PcIn', 'PcItem', 'i', 'PcBox', 'b')`],
  ])('sees a %s that is written while its meaning changes', async (what, to, write) => {
    await start(to('PcBox'));
    if (what.endsWith('away')) await start({ ...BEFORE, linkTypes: [] });
    const writer = await admin.pool.connect();
    let result: Promise<string>;
    try {
      await writer.query(`BEGIN; SET LOCAL search_path = ${dataSchema}; ${write}`);
      result = start(to('PcItem')).then(() => 'made', (err: Error) => err.message);
      await new Promise((done) => { setTimeout(done, 700); });
      await writer.query('COMMIT');
    } finally {
      writer.release();
    }
    expect(await result).toMatch(/PcItem\.box|PcIn/);
  });

  it('follows a default that changes or goes', async () => {
    const stateOf = async (more: Partial<PropertyDefinition>) => {
      const now = await start(schemaOf([...BEFORE.objectTypes[0]!.properties, text('state', more)]));
      return (await now.createObject(ctx, 'PcItem', { name: 'n' }))['state'];
    };
    expect(await stateOf({ defaultValue: 'A' })).toBe('A');
    expect(await stateOf({ defaultValue: "B'" })).toBe("B'");
    expect(await stateOf({})).toBeNull();
    expect(await stateOf({ defaultValue: 'C' })).toBe('C');
    // Nor is it written while the field is away.
    const away = await (await start(BEFORE)).createObject(ctx, 'PcItem', { name: 'n' });
    expect(await stateOf({})).toBeNull();
    expect(await providers.at(-1)!.getObject(ctx, 'PcItem', away._id)).toMatchObject({ state: null });
  });

  it('fills in the default of a new field of links too', async () => {
    const old = providers.at(-1)!;
    const link = await old.createLink(ctx, 'PcIn', ids[0]!, (await old.createObject(ctx, 'PcBox', { label: '1' }))._id);
    const now = await start(schemaOf(BEFORE.objectTypes[0]!.properties, [], { ...LINK, properties: [...LINK.properties!, text('kind', { defaultValue: 'K' })] }));
    expect(await now.getLink(ctx, 'PcIn', link._id)).toMatchObject({ kind: 'K' });
  });

  it('changes nothing if several changes come together and one of them does not fit', async () => {
    const before = await everything();
    await expect(start(schemaOf([text('name'), text('note', { required: true }), { name: 'size', type: 'Float' }, text('colour')]))).rejects.toThrow(/PcItem\.note/);
    expect(await everything()).toEqual(before);
  });

  describe('an older pack beside a newer one', () => {
    const of = (version: string, schema: OntologySchema): OntologySchema => ({ ...schema, packs: { pc: version } });
    const [name, note, size] = BEFORE.objectTypes[0]!.properties as [PropertyDefinition, PropertyDefinition, PropertyDefinition];
    const wider = schemaOf([name, note, size, text('colour')]);

    it('changes nothing, and works with the tables of the newer', async () => {
      await start(of('1.0.0', BEFORE));
      await start(of('1.1.0', schemaOf([name, { ...note, type: 'String' }, size, text('colour')], [{ field: 'colour', indexType: 'BTREE' }])));
      const before = await everything();
      // A gateway of the old release that starts again in the middle of an update.
      const old = await start(of('1.0.0', BEFORE));
      expect(await everything()).toEqual(before);
      expect(await old.createObject(ctx, 'PcItem', { name: 'd' })).not.toHaveProperty('colour');
    });

    it('is known by a lower version, also if its types were never seen here', async () => {
      await start(of('1.1.0', schemaOf([{ ...name, required: true }, note, size])));
      const before = await everything();
      await start(of('1.0.0', schemaOf([name, size])));
      expect(await everything()).toEqual(before);
    });

    it('does not take back what the newer requires', async () => {
      await start(of('1.0.0', BEFORE));
      await start(of('1.1.0', schemaOf([{ ...name, required: true }, note, size])));
      const old = await start(of('1.0.0', BEFORE));
      await expect(old.createObject(ctx, 'PcItem', { note: 'x' })).rejects.toThrow();
    });

    it('is known by its types if its version was not raised, and a raised one may go back', async () => {
      await start(of('1.0.0', BEFORE));
      await start(of('1.0.0', wider));
      const before = await everything();
      await start(of('1.0.0', BEFORE));
      expect(await everything()).toEqual(before);
      // On purpose: with a new version the field is really gone.
      await start(of('1.0.1', BEFORE));
      await start(of('1.0.1', wider));
      expect(await (await start(of('1.0.2', wider))).createObject(ctx, 'PcItem', { colour: 'red' })).toMatchObject({ colour: 'red' });
    });

    it('is known when the newer has one pack fewer', async () => {
      await start({ ...wider, packs: { pc: '1.0.0', more: '1.0.0' } });
      expect(await providers.at(-1)!.applySchema(ctx, { ...wider, packs: { pc: '1.0.0', more: '1.0.0' } })).not.toHaveProperty('outdated');
      await start(of('1.0.0', schemaOf([name, size])));
      const before = await everything();
      const old = await start({ ...wider, packs: { pc: '1.0.0', more: '1.0.0' } });
      expect(await everything()).toEqual(before);
      // So that the gateway does not record its packs as the current ones.
      expect(await old.applySchema(ctx, { ...wider, packs: { pc: '1.0.0', more: '1.0.0' } })).toMatchObject({ outdated: true });
    });

    it('does not start if objects have a value of an enum that it does not know', async () => {
      const kind = (...values: string[]) => schemaOf([{ ...name, type: 'Kind', values }, note, size]);
      await start(of('1.0.0', kind('a', 'b', 'c')));
      const now = await start(of('1.1.0', kind('a', 'b', 'c', 'd')));
      await start(of('1.0.0', kind('a', 'b', 'c')));
      await now.createObject(ctx, 'PcItem', { name: 'd' });
      await expect(start(of('1.0.0', kind('a', 'b', 'c')))).rejects.toThrow(/older.*PcItem\.name/s);
    });

    it('is known if only the version differs', async () => {
      await start(of('1.1.0', BEFORE));
      expect(await (await start(of('1.0.0', BEFORE))).applySchema(ctx, of('1.0.0', BEFORE))).toMatchObject({ outdated: true });
    });

    it('does not start if a field refers to something else since', async () => {
      const box = (type: string) => schemaOf([name, note, size, text('box', { type })]);
      await start(of('1.0.0', box('PcBox')));
      await start(of('1.1.0', box('PcItem')));
      await expect(start(of('1.0.0', box('PcBox')))).rejects.toThrow(/older.*PcItem\.box/s);
    });

    it('does not start if it could make links between other types', async () => {
      await start(of('1.0.0', BEFORE));
      await start(of('1.1.0', schemaOf([name, note, size], [], { ...LINK, toType: 'PcItem' })));
      await expect(start(of('1.0.0', BEFORE))).rejects.toThrow(/older.*PcIn/s);
    });

    it('does not start if it could write what the newer does not allow, or what the tables cannot hold', async () => {
      const kind = (...values: string[]) => schemaOf([{ ...name, type: 'Kind', values }, note, size]);
      await start(of('1.0.0', kind('a', 'b', 'c', 'd')));
      await start(of('1.1.0', kind('a', 'b', 'c')));
      await expect(start(of('1.0.0', kind('a', 'b', 'c', 'd')))).rejects.toThrow(/older.*PcItem\.name/s);
      await start(of('1.2.0', schemaOf([{ ...name, type: 'Kind', values: ['a', 'b', 'c'] }, note, { ...size, type: 'Float' }])));
      await expect(start(of('1.1.0', kind('a', 'b', 'c')))).rejects.toThrow(/older/);
    });
  });

  it('has an index wherever permissions are looked up: at references, and at both ends of live links', async () => {
    const ONE = { name: 'PcOne', fromType: 'PcItem', toType: 'PcBox', cardinality: 'MANY_TO_ONE' as const };
    const after = schemaOf([...BEFORE.objectTypes[0]!.properties, text('box', { type: 'PcBox' }), text('kind', { type: 'PcKind', values: ['a'] })]);
    after.objectTypes.push({ name: 'PcNew', properties: [text('item', { type: 'PcItem' })] });
    after.linkTypes.push(ONE);
    const lookups = async () => (await admin.pool.query<{ i: string }>(
      `SELECT regexp_replace(indexdef, '^CREATE (UNIQUE )?INDEX \\S+ ON \\S+\\.(\\S+) USING btree ', '\\1\\2 ') i FROM pg_indexes WHERE schemaname = $1 AND (indexdef LIKE '%_deleted_at%' OR indexname LIKE '\\_page\\_%') ORDER BY 1`, [dataSchema])).rows.map(({ i }) => i.replace(' WHERE (_deleted_at IS NULL)', ''));
    const links = ['pc_in (_tenant_id, _from_id, _to_id) INCLUDE (_type, _from_type, _to_type)', 'pc_in (_tenant_id, _to_id, _from_id) INCLUDE (_type, _from_type, _to_type)'];
    const page = (table: string) => `${table} (_tenant_id, _created_at, _id)`;
    expect(await lookups()).toEqual([page('pc_box'), ...links, page('pc_item')]);

    // A database of v0.4 has the tables, and none of these.
    await admin.pool.query((await admin.pool.query<{ q: string }>(`SELECT string_agg(format('DROP INDEX %I.%I', schemaname, indexname), ';') q FROM pg_indexes WHERE schemaname = $1 AND indexdef LIKE '%_deleted_at%'`, [dataSchema])).rows[0]!.q);
    await start(after);
    const all = await lookups();
    expect(all).toEqual([
      page('pc_box'),
      ...links,
      'pc_item (_tenant_id, box)',
      page('pc_item'),
      page('pc_new'),
      'pc_new (_tenant_id, item)',
      // A unique index leads to the one link at that end.
      'pc_one (_tenant_id, _to_id, _from_id) INCLUDE (_type, _from_type, _to_type)',
      'UNIQUE pc_one (_tenant_id, _from_id)',
    ]);
    const before = await everything();
    await start(after);
    expect(await everything()).toEqual(before);

    // Any text can be long, and one that is too long for an index could not be stored.
    const long = [...'x'.repeat(3)].map(() => Array.from({ length: 4000 }, () => Math.random().toString(36).slice(2, 4)).join('')).join('');
    const plain = schemaOf([...BEFORE.objectTypes[0]!.properties, text('box'), text('kind', { type: 'PcKind', values: ['a'] })]);
    const now = await start({ ...plain, objectTypes: [...plain.objectTypes, after.objectTypes[2]!], linkTypes: [...plain.linkTypes, ONE] });
    expect(await now.createObject(ctx, 'PcItem', { box: long })).toMatchObject({ box: long });
    expect(await lookups()).not.toContain('pc_item (_tenant_id, box)');
  });

  it('gives no index the name of a table', async () => {
    const after = schemaOf([...BEFORE.objectTypes[0]!.properties, text('box', { type: 'PcBox' })], [{ field: 'name', indexType: 'BTREE' }]);
    after.objectTypes.push({ name: 'RefPcItemBox', properties: [text('label')] }, { name: 'IdxPcItemName', properties: [text('label')] });
    after.linkTypes.push({ name: 'LivePcInTo', fromType: 'PcItem', toType: 'PcBox', cardinality: 'MANY_TO_MANY', properties: [] });
    const now = await start(after);
    for (const type of ['RefPcItemBox', 'IdxPcItemName']) await now.createObject(ctx, type, { label: 'l' });
    // Nor if the type comes later.
    after.objectTypes.push({ name: 'RefRefPcItemBoxItem', properties: [text('label')] }, { name: 'LivePcInFrom', properties: [text('label')] });
    await (await start(after)).createObject(ctx, 'LivePcInFrom', { label: 'l' });
  });

  it('gives every index a name of its own, also if several long ones are the same', async () => {
    const field = 'careTeamDischargeMedicationReconciliationCoordinator';
    const types: [string, string][] = [['PcPatient', field], ['PcPatientCare', 'teamDischargeMedicationReconciliationCoordinator'], ['PcPatientCareTeam', 'dischargeMedicationReconciliationCoordinator']];
    const after = schemaOf(BEFORE.objectTypes[0]!.properties);
    after.objectTypes.push(...types.map(([name, reference]) => ({ name, properties: [text(reference, { type: 'PcBox' })] })));
    await start(after);
    const { rows } = await admin.pool.query(`SELECT 1 FROM pg_indexes WHERE schemaname = $1 AND indexname LIKE '\\_ref\\_%'`, [dataSchema]);
    expect(rows).toHaveLength(3);
  });

  it('leaves the indexes of the operator alone', async () => {
    await admin.pool.query(`CREATE UNIQUE INDEX _ref_mine ON ${dataSchema}.pc_item (_tenant_id, name) WHERE _deleted_at IS NULL`);
    await admin.pool.query(`CREATE INDEX _ref_mine_too ON ${dataSchema}.pc_item (_tenant_id, name) WHERE note = 'x'`);
    const before = await everything();
    await start(BEFORE);
    expect(await everything()).toEqual(before);
  });

  it('is applied once when several gateways start together', async () => {
    const after = schemaOf([...BEFORE.objectTypes[0]!.properties, text('colour')], [unique('name')]);
    const all = await Promise.all([1, 2, 3, 4].map(() => start(after)));
    for (const [n, gateway] of all.entries()) await gateway.createObject(ctx, 'PcItem', { name: `new ${n}`, colour: 'red' });
  });
});
