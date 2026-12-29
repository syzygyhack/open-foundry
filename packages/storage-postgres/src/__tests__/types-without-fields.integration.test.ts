/** A type may have nothing but its ID, or an ID and links. Set PG_TEST_URL or this is skipped. */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PostgresStorageProvider } from '../postgres-storage-provider.js';

const PG_TEST_URL = process.env['PG_TEST_URL'];
const ctx = { tenantId: 'tenant-no-fields', actorId: 'test-actor' };

describe.skipIf(!PG_TEST_URL)('types without fields of their own', () => {
  let provider: PostgresStorageProvider;
  const url = new URL(PG_TEST_URL ?? 'postgresql://localhost');
  const dataSchema = `no_fields_${randomUUID().replaceAll('-', '')}`;

  beforeEach(async () => {
    provider = new PostgresStorageProvider({
      host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1),
      user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), maxPoolSize: 2, dataSchema,
    });
    await provider.pool.query(`CREATE SCHEMA "${dataSchema}"`);
  });
  afterEach(async () => {
    await provider.pool.query(`DROP SCHEMA "${dataSchema}" CASCADE`);
    await provider.pool.end();
  });

  it('are stored, and keep their history', async () => {
    await provider.applySchema(ctx, { version: 1, objectTypes: [{ name: 'NothingMore', properties: [] }], linkTypes: [] });
    const { _id: id } = await provider.createObject(ctx, 'NothingMore', {});
    expect(await provider.getObject(ctx, 'NothingMore', id)).toMatchObject({ _id: id, _version: 1 });
    await provider.deleteObject(ctx, 'NothingMore', id, 'soft');
    expect((await provider.pool.query(`SELECT 1 FROM "${dataSchema}"."nothing_more_history"`)).rowCount).toBeGreaterThan(0);
  });
});
