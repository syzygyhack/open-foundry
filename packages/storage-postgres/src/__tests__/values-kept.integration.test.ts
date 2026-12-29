/** What is written is what comes back, for objects and links. Set PG_TEST_URL or this is skipped. */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgresStorageProvider } from '../postgres-storage-provider.js';

const PG_TEST_URL = process.env['PG_TEST_URL'];
const ctx = { tenantId: 'tenant-values', actorId: 'test-actor' };
const properties = [{ name: 'data', type: 'JSON' }, { name: 'span', type: 'Duration' }];

describe.skipIf(!PG_TEST_URL)('values kept by PostgreSQL', () => {
  let provider: PostgresStorageProvider;
  let thing: string;
  const dataSchema = `values_kept_${randomUUID().replaceAll('-', '')}`;

  beforeAll(async () => {
    const url = new URL(PG_TEST_URL!);
    provider = new PostgresStorageProvider({
      host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1),
      user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), maxPoolSize: 2, dataSchema,
    });
    await provider.pool.query(`CREATE SCHEMA "${dataSchema}"`);
    await provider.applySchema(ctx, {
      version: 1,
      objectTypes: [{ name: 'Thing', properties }],
      linkTypes: [{ name: 'NextTo', fromType: 'Thing', toType: 'Thing', cardinality: 'MANY_TO_MANY', properties: [{ name: 'id', type: 'ID' }, ...properties] }],
    });
    thing = (await provider.createObject(ctx, 'Thing', {}))._id;
  });
  afterAll(async () => {
    await provider.pool.query(`DROP SCHEMA "${dataSchema}" CASCADE`);
    await provider.pool.end();
  });

  it.each([[[]], [['x', 'b,c']], [[1, [2]]], [{ a: [1], b: null }], [5], [false], [null]])('%j as JSON', async (data) => {
    const { _id: id } = await provider.createObject(ctx, 'Thing', { data });
    expect((await provider.getObject(ctx, 'Thing', id))!['data']).toEqual(data);
    await provider.updateObject(ctx, 'Thing', id, { data: { other: 1 } });
    await provider.updateObject(ctx, 'Thing', id, { data });
    expect((await provider.getObject(ctx, 'Thing', id))!['data']).toEqual(data);

    const { _id: link } = await provider.createLink(ctx, 'NextTo', thing, id, { data });
    expect((await provider.getLink(ctx, 'NextTo', link))!['data']).toEqual(data);
    await provider.updateLink(ctx, 'NextTo', link, { data: { other: 1 } });
    await provider.updateLink(ctx, 'NextTo', link, { data });
    expect((await provider.getLink(ctx, 'NextTo', link))!['data']).toEqual(data);
  });

  it('a duration, also when it is copied', async () => {
    const { _id: id } = await provider.createObject(ctx, 'Thing', { span: 'P1DT2H' });
    const span = (await provider.getObject(ctx, 'Thing', id))!['span'];
    await provider.updateObject(ctx, 'Thing', id, { data: 1 });
    await provider.updateObject(ctx, 'Thing', id, { span });
    expect((await provider.getObject(ctx, 'Thing', id))!['span']).toEqual(span);
    const { _id: link } = await provider.createLink(ctx, 'NextTo', thing, id, { span });
    await provider.updateLink(ctx, 'NextTo', link, { span });
    expect((await provider.getLink(ctx, 'NextTo', link))!['span']).toEqual(span);
  });
});
