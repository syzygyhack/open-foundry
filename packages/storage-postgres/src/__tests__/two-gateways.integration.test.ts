/**
 * Two gateways that create objects and links at the same time never choose the same ID. Set PG_TEST_URL or
 * this is skipped.
 */
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OntologySchema } from '@openfoundry/spi';
import { PostgresStorageProvider } from '../postgres-storage-provider.js';

const PG_TEST_URL = process.env['PG_TEST_URL'];

describe.skipIf(!PG_TEST_URL)('two gateways on one database', () => {
  const dataSchema = `two_${process.pid}`;
  const url = new URL(PG_TEST_URL ?? 'postgres://x');
  const connection = {
    host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1),
    user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), dataSchema,
  };
  const schema: OntologySchema = {
    version: 1, objectTypes: [{ name: 'TwoItem', properties: [{ name: 'n', type: 'Int' }] }],
    linkTypes: [{ name: 'TwoLink', fromType: 'TwoItem', toType: 'TwoItem', cardinality: 'MANY_TO_MANY', properties: [{ name: 'id', type: 'ID' }] }],
  };
  let provider: PostgresStorageProvider;

  beforeAll(async () => {
    provider = new PostgresStorageProvider(connection);
    await provider.pool.query(`CREATE SCHEMA ${dataSchema}`);
    await provider.applySchema({ tenantId: 't', actorId: 'a' }, schema);
  });
  afterAll(async () => {
    await provider?.pool.query(`DROP SCHEMA IF EXISTS ${dataSchema} CASCADE`);
    await provider?.close();
  });

  it('creates everything that both are asked for', async () => {
    // Processes of their own, as a counter in one process would never meet itself. They run what is built.
    const start = Date.now() + 1500;
    const script = fileURLToPath(new URL('./fixtures/gateway-that-creates.mjs', import.meta.url));
    const failed = await Promise.all([1, 2].map(() => new Promise<unknown>((resolve, reject) => {
      const child = fork(script, [], { env: { ...process.env, CONNECTION: JSON.stringify(connection), SCHEMA: JSON.stringify(schema), START: String(start), COUNT: '1500' } });
      child.once('message', resolve).once('error', reject);
      child.once('exit', (code) => { reject(new Error(`ended with ${code}`)); });
    })));
    expect(failed).toEqual([[], []]);
    const { rows } = await provider.pool.query(`SELECT (SELECT count(*)::int FROM ${dataSchema}.two_item) items, (SELECT count(*)::int FROM ${dataSchema}.two_link) links`);
    expect(rows).toEqual([{ items: 3000, links: 3000 }]);
  }, 60_000);
});
