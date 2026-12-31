/**
 * Each version of an object or a link names the action or seed that wrote it, and no reader of the
 * API sees it. Set PG_TEST_URL or these tests are skipped.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OntologySchema, RequestContext } from '@openfoundry/spi';
import { PostgresStorageProvider } from '../postgres-storage-provider.js';

const PG_TEST_URL = process.env['PG_TEST_URL'];

describe.skipIf(!PG_TEST_URL)('who wrote a version', () => {
  const dataSchema = `wb_${process.pid}`;
  const by = (writtenBy?: string): RequestContext => ({ tenantId: 't', actorId: 'a', ...(writtenBy ? { writtenBy } : {}) });
  const schema: OntologySchema = {
    version: 1, objectTypes: [{ name: 'WbItem', properties: [{ name: 'name', type: 'String' }] }],
    linkTypes: [{ name: 'WbLink', fromType: 'WbItem', toType: 'WbItem', cardinality: 'MANY_TO_MANY', properties: [{ name: 'id', type: 'ID' }, { name: 'note', type: 'String' }] }],
  };
  const providers: PostgresStorageProvider[] = [];
  const start = async (): Promise<PostgresStorageProvider> => {
    const url = new URL(PG_TEST_URL!);
    const provider = new PostgresStorageProvider({
      host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1),
      user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), dataSchema, maxPoolSize: 2,
    });
    providers.push(provider);
    return provider;
  };
  let provider: PostgresStorageProvider;
  const writers = async (table: string, id: string): Promise<unknown[]> =>
    (await provider.pool.query(`SELECT "_written_by" w FROM ${dataSchema}.${table} WHERE "_id" = $1 ORDER BY "_version"`, [id])).rows.map(({ w }) => w);

  beforeAll(async () => {
    provider = await start();
    await provider.pool.query(`CREATE SCHEMA ${dataSchema}`);
    await provider.applySchema(by(), schema);
  });
  afterAll(async () => {
    await provider?.pool.query(`DROP SCHEMA IF EXISTS ${dataSchema} CASCADE`);
    await Promise.all(providers.map((p) => p.close()));
  });

  it('is kept with the object and in its history, a soft delete and an unnamed write included', async () => {
    const { _id } = await provider.createObject(by('one'), 'WbItem', { name: 'a' });
    await provider.updateObject(by('two'), 'WbItem', _id, { name: 'b' });
    // Not the one before.
    await provider.updateObject(by(), 'WbItem', _id, { name: 'c' });
    await provider.deleteObject(by('four'), 'WbItem', _id, 'soft');
    expect(await writers('wb_item_history', _id)).toEqual(['one', 'two', null, 'four']);
    expect(await writers('wb_item', _id)).toEqual(['four']);
  });

  it('is that of the transaction, for links too', async () => {
    const tx = await provider.beginTransaction(by('act'));
    const item = await tx.createObject('WbItem', { name: 'a' });
    const link = await tx.createLink('WbLink', item._id, item._id);
    await tx.commit();
    expect([await writers('wb_item', item._id), await writers('wb_link', link._id)]).toEqual([['act'], ['act']]);
    await provider.updateLink(by('later'), 'WbLink', link._id, { note: 'n' });
    expect(await writers('wb_link', link._id)).toEqual(['later']);
    await provider.deleteLink(by('last'), 'WbLink', link._id);
    expect(await writers('wb_link', link._id)).toEqual(['last']);
  });

  it('is given to nobody, and cannot be asked about', async () => {
    const ctx = by('secretwriter');
    const { _id } = await provider.createObject(ctx, 'WbItem', { name: 'seen' });
    const link = await provider.createLink(ctx, 'WbLink', _id, _id);
    const found = [
      await provider.getObject(ctx, 'WbItem', _id), await provider.updateObject(ctx, 'WbItem', _id, { name: 'seen' }), await provider.queryObjects(ctx, 'WbItem', { and: [] }),
      await provider.searchObjects(ctx, 'WbItem', { query: 'seen' }), await provider.getObjectAtVersion(ctx, 'WbItem', _id, 1), await provider.getObjectAtTime(ctx, 'WbItem', _id, new Date().toISOString()),
      link, await provider.getLink(ctx, 'WbLink', link._id), await provider.getLinks(ctx, _id, 'WbLink', 'outbound'), await provider.traverse(ctx, _id, { steps: [{ linkType: 'WbLink', direction: 'outbound' }] }),
    ];
    for (const [n, answer] of found.entries()) expect(JSON.stringify(answer), String(n)).not.toMatch(/secretwriter|written/i);
    expect((await provider.searchObjects(ctx, 'WbItem', { query: 'secretwriter' })).totalCount).toBe(0);
    await expect(provider.queryObjects(ctx, 'WbItem', { field: '_writtenBy', operator: 'eq', value: 'secretwriter' })).rejects.toMatchObject({ code: 'INVALID_FILTER' });
    await expect(provider.searchObjects(ctx, 'WbItem', { query: 'secretwriter', fields: ['_writtenBy'] })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('is empty in what was there before', async () => {
    const { _id } = await provider.createObject(by('x'), 'WbItem', { name: 'old' });
    const { _id: link } = await provider.createLink(by('x'), 'WbLink', _id, _id);
    // Tables of v0.4.5.
    for (const table of ['wb_item', 'wb_item_history', 'wb_link']) await provider.pool.query(`ALTER TABLE ${dataSchema}.${table} DROP COLUMN "_written_by"`);
    provider = await start();
    await provider.applySchema(by(), schema);
    expect([await writers('wb_item', _id), await writers('wb_item_history', _id), await writers('wb_link', link)]).toEqual([[null], [null], [null]]);
    await provider.updateObject(by('new'), 'WbItem', _id, { name: 'new' });
    expect(await writers('wb_item_history', _id)).toEqual([null, 'new']);
  });
});
