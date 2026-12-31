/**
 * Each data schema keeps its own migration ledger, and adopts the one that an older release
 * kept elsewhere. Set PG_TEST_URL or these tests are skipped.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { PgTransaction } from '../transactions/index.js';
import type { OntologySchema, RequestContext } from '@openfoundry/spi';
import { PostgresStorageProvider } from '../postgres-storage-provider.js';

const PG_TEST_URL = process.env['PG_TEST_URL'];
const describeWithPg = PG_TEST_URL ? describe : describe.skip;

function configFor(dataSchema: string) {
  const u = new URL(PG_TEST_URL!);
  return {
    host: u.hostname,
    port: parseInt(u.port || '5432', 10),
    database: u.pathname.replace(/^\//, ''),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    maxPoolSize: 1,
    dataSchema,
  };
}

const ctx: RequestContext = { tenantId: 'tenant-ledger', actorId: 'test-actor' };

function schemaWith(objectType: string): OntologySchema {
  return {
    version: 1,
    objectTypes: [
      { name: `${objectType}Ward`, properties: [{ name: 'name', type: 'String' }] },
      { name: `${objectType}Bed`, properties: [{ name: 'label', type: 'String' }] },
    ],
    linkTypes: [
      {
        name: `${objectType}BedInWard`,
        fromType: `${objectType}Bed`,
        toType: `${objectType}Ward`,
        cardinality: 'MANY_TO_ONE',
        properties: [{ name: 'id', type: 'ID' }],
      },
    ],
  } as OntologySchema;
}

describeWithPg('the migration ledger of a data schema (PostgreSQL integration)', () => {
  const open: Array<{ provider: PostgresStorageProvider; schema: string }> = [];
  let seq = 0;

  async function provider(): Promise<{ provider: PostgresStorageProvider; schema: string }> {
    const schema = `sp_iso_${process.pid}_${++seq}`;
    const p = new PostgresStorageProvider(configFor(schema));
    try {
      // No IF NOT EXISTS: a name collision must fail here, before afterEach
      // would drop a schema this test did not create.
      await p.pool.query(`CREATE SCHEMA "${schema}"`);
    } catch (err) {
      await p.close();
      throw err;
    }
    const entry = { provider: p, schema };
    open.push(entry);
    return entry;
  }

  afterEach(async () => {
    // Close every pool even if a drop fails; report the first failure.
    let first: unknown;
    for (const { provider: p, schema } of open.splice(0)) {
      try {
        await p.pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } catch (err) {
        first ??= err;
      } finally {
        await p.close().catch((err: unknown) => { first ??= err; });
      }
    }
    if (first !== undefined) throw first;
  });

  it('providers on different data schemas keep separate ledgers', async () => {
    const a = await provider();
    const b = await provider();
    // Same version number, different DDL: with one shared ledger the second
    // apply failed with "already applied but DDL checksum differs".
    await a.provider.applySchema(ctx, schemaWith('SpA'));
    await expect(b.provider.applySchema(ctx, schemaWith('SpB'))).resolves.toMatchObject({ success: true });

    for (const { provider: p, schema } of [a, b]) {
      const { rows } = await p.pool.query(`SELECT version FROM "${schema}"."_schema_migrations"`);
      expect(rows.map((r: { version: number }) => r.version)).toEqual([1]);
    }
  });

  it('commit of an aborted transaction throws instead of reporting success', async () => {
    const { provider: p } = await provider();
    const tx = await PgTransaction.begin(p.pool);
    await tx.client.query('SELECT 1/0').catch(() => undefined);
    await expect(tx.commit()).rejects.toThrow(/aborted/);
    expect(tx.isOpen).toBe(false);
  });

  it('keeps v0.4.5 from starting on a database that this release has used', async () => {
    const { provider: p, schema } = await provider();
    // What v0.4.5 had written: a checksum of its statements.
    await p.pool.query(`CREATE TABLE "${schema}"."_schema_migrations" (version INT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), checksum TEXT)`);
    await p.pool.query(`INSERT INTO "${schema}"."_schema_migrations" (version, checksum) VALUES (1, '099ddb53a7c877c3')`);
    await p.applySchema(ctx, schemaWith('SpC'));
    const { rows } = await p.pool.query(`SELECT version, checksum FROM "${schema}"."_schema_migrations"`);
    // It compares this with sixteen hexadecimal digits, and stops.
    expect(rows).toEqual([{ version: 1, checksum: 'v0.5' }]);
  });
});
