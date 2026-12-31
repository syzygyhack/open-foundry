/**
 * Days, times, durations and places come back in the form in which the API takes them, wherever
 * the server is. Set PG_TEST_URL or these tests are skipped.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OntologyObject, OntologySchema, RequestContext } from '@openfoundry/spi';
import { PostgresStorageProvider } from '../postgres-storage-provider.js';

const PG_TEST_URL = process.env['PG_TEST_URL'];

describe.skipIf(!PG_TEST_URL)('values in PostgreSQL', () => {
  const ctx: RequestContext = { tenantId: 't', actorId: 'a' };
  const dataSchema = `values_${process.pid}`;
  const zone = process.env['TZ'];
  const properties = [
    { name: 'name', type: 'String' }, { name: 'born', type: 'Date' }, { name: 'seenAt', type: 'DateTime' },
    { name: 'stay', type: 'Duration' }, { name: 'place', type: 'GeoPoint' }, { name: 'more', type: 'JSON' }, { name: 'owes', type: 'Decimal' },
  ];
  const schema: OntologySchema = {
    version: 1, objectTypes: [{ name: 'VPerson', properties, indexes: [{ field: 'name', indexType: 'FULLTEXT' }] }],
    linkTypes: [{ name: 'VKnows', fromType: 'VPerson', toType: 'VPerson', cardinality: 'MANY_TO_MANY', properties: [{ name: 'id', type: 'ID' }, ...properties] }],
  };
  // In July, British clocks are an hour ahead of UTC: midnight there is the day before.
  const values = { name: 'Ada', born: '1990-07-02', seenAt: '2026-07-01T09:30:00.000Z', stay: 'P1DT2H30M', place: { lat: 51.5, lon: -0.1 }, more: { at: '2026-07-01', list: [1, 'a'] }, owes: '1234567890123456789.01' };
  let provider: PostgresStorageProvider;
  let ada: OntologyObject;

  beforeAll(async () => {
    process.env['TZ'] = 'Europe/London';
    expect(new Date(1990, 6, 2).toISOString()).toBe('1990-07-01T23:00:00.000Z');
    const url = new URL(PG_TEST_URL!);
    provider = new PostgresStorageProvider({
      host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1),
      user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), dataSchema, maxPoolSize: 2,
    });
    await provider.pool.query(`CREATE SCHEMA ${dataSchema}`);
    await provider.applySchema(ctx, schema);
    ada = await provider.createObject(ctx, 'VPerson', values);
  });
  afterAll(async () => {
    if (zone === undefined) delete process.env['TZ'];
    else process.env['TZ'] = zone;
    await provider?.pool.query(`DROP SCHEMA IF EXISTS ${dataSchema} CASCADE`);
    await provider?.close();
  });

  it('come back as they were given, however an object is read', async () => {
    const link = await provider.createLink(ctx, 'VKnows', ada._id, ada._id, values);
    const path = { steps: [{ linkType: 'VKnows', direction: 'outbound' as const }] };
    const found = {
      created: ada,
      updated: await provider.updateObject(ctx, 'VPerson', ada._id, { name: 'Ada' }),
      got: await provider.getObject(ctx, 'VPerson', ada._id),
      listed: (await provider.queryObjects(ctx, 'VPerson', { field: 'born', operator: 'eq', value: '1990-07-02' })).items[0],
      searched: (await provider.searchObjects(ctx, 'VPerson', { query: 'Ada' })).hits[0]?.object,
      past: await provider.getObjectAtVersion(ctx, 'VPerson', ada._id, 1),
      then: await provider.getObjectAtTime(ctx, 'VPerson', ada._id, new Date().toISOString()),
      link: await provider.getLink(ctx, 'VKnows', link._id),
      links: (await provider.getLinks(ctx, ada._id, 'VKnows', 'outbound')).items[0],
      node: (await provider.traverse(ctx, ada._id, path)).nodes[0],
      edge: (await provider.traverse(ctx, ada._id, path)).edges[0],
    };
    const tx = await provider.beginTransaction(ctx);
    const inside = await tx.getObject('VPerson', ada._id);
    await tx.commit();
    for (const [how, row] of Object.entries({ ...found, inside })) expect(row, how).toMatchObject(values);
  });

  it('come back when they are written as they were read', async () => {
    const { name, born, seenAt, stay, place, more, owes } = (await provider.getObject(ctx, 'VPerson', ada._id))!;
    const copy = await provider.createObject(ctx, 'VPerson', { name, born, seenAt, stay, place, more, owes });
    expect(copy).toMatchObject(values);
    await provider.deleteObject(ctx, 'VPerson', copy._id, 'hard');
  });

  it('are kept to the microsecond in the history', async () => {
    const exact = await provider.createObject(ctx, 'VPerson', { name: 'Exact', seenAt: '2026-07-01T09:30:00.123456Z' });
    const { rows } = await provider.pool.query(`SELECT o.seen_at = h.seen_at same, extract(microseconds FROM h.seen_at)::int % 1000000 us FROM ${dataSchema}.v_person o JOIN ${dataSchema}.v_person_history h USING (_id) WHERE _id = $1`, [exact._id]);
    expect(rows).toEqual([{ same: true, us: 123456 }]);
    await provider.deleteObject(ctx, 'VPerson', exact._id, 'hard');
  });

  it('are keys of groups in the same form', async () => {
    const { groups } = await provider.aggregateObjects(ctx, 'VPerson', { fields: [{ field: '*', fn: 'count' }], groupBy: ['born', 'seenAt', 'stay'] });
    expect(groups).toEqual([{ keys: { born: values.born, seenAt: values.seenAt, stay: values.stay }, values: { 'count_*': 1 } }]);
  });

  it.each([
    ['PT90M', 'PT1H30M'], ['P2W', 'P14D'], ['PT0S', 'PT0S'], ['PT1.5S', 'PT1.5S'], ['P1Y2M3DT4H5M6S', 'P1Y2M3DT4H5M6S'],
  ])('a duration of %s is %s', async (given, back) => {
    expect((await provider.updateObject(ctx, 'VPerson', ada._id, { stay: given }))['stay']).toBe(back);
  });
});
