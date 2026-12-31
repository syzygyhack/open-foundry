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

  /**
   * Run fn with a legacy ledger, holding `rows`, where the old unqualified
   * name resolved: the "$user" schema. That is the compose/Helm case (there
   * "$user" names the AGE graph's schema). Only what this helper created is
   * dropped; an existing ledger there belongs to someone else, so the test
   * refuses to run rather than write into it.
   */
  async function withLegacyLedger(
    p: PostgresStorageProvider,
    rows: Array<{ version: number; checksum: string }>,
    fn: () => Promise<void>,
  ): Promise<void> {
    const { rows: who } = await p.pool.query<{ u: string }>('SELECT current_user AS u');
    const userSchema = who[0]!.u;
    let createdSchema = false;
    let createdLedger = false;
    try {
      try {
        await p.pool.query(`CREATE SCHEMA "${userSchema}"`);
        createdSchema = true;
      } catch (err) {
        if ((err as { code?: string }).code !== '42P06') throw err; // duplicate_schema
      }
      // No IF NOT EXISTS: if another session owns a ledger here, fail.
      await p.pool.query(`CREATE TABLE "${userSchema}"."_schema_migrations" (
        version INT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), checksum TEXT)`);
      createdLedger = true;
      for (const r of rows) {
        await p.pool.query(
          `INSERT INTO "${userSchema}"."_schema_migrations" (version, checksum) VALUES ($1, $2)`,
          [r.version, r.checksum],
        );
      }
      await fn();
    } finally {
      if (createdLedger) await p.pool.query(`DROP TABLE IF EXISTS "${userSchema}"."_schema_migrations"`);
      // RESTRICT: anything another session put in the schema meanwhile stays,
      // and so does the schema.
      if (createdSchema) await p.pool.query(`DROP SCHEMA IF EXISTS "${userSchema}" RESTRICT`).catch(() => undefined);
    }
  }

  it('adopts the history of the ledger the unqualified name resolved to', async () => {
    const { provider: p, schema } = await provider();
    await withLegacyLedger(p, [{ version: 1, checksum: 'legacy-checksum' }], async () => {
      // A data schema the old code migrated. Its table is named for none of
      // the current types (a later version may rename them all); the
      // provider's system columns are the evidence.
      await p.pool.query(
        `CREATE TABLE "${schema}"."sp_leg_renamed_ward" ("_tenant_id" TEXT, "_id" TEXT, "_version" INTEGER)`,
      );
      // The old code would have read version 1 from that ledger and rejected
      // a different DDL for it; so must the new one.
      await expect(p.applySchema(ctx, schemaWith('SpLeg'))).rejects.toThrow(/checksum differs/);
      const ledger = await p.pool.query(`SELECT version, checksum FROM "${schema}"."_schema_migrations"`);
      expect(ledger.rows).toEqual([{ version: 1, checksum: 'legacy-checksum' }]);
    });
  });

  it('a fresh data schema does not inherit an old ledger it never used', async () => {
    const { provider: p, schema } = await provider();
    await withLegacyLedger(p, [{ version: 1, checksum: 'other-schema' }], async () => {
      // Another component's table is no evidence of a migration here.
      await p.pool.query(`CREATE TABLE "${schema}"."sp_unrelated" (tenant_id TEXT, id TEXT)`);
      // That ledger describes some other data schema, not this one.
      await expect(p.applySchema(ctx, schemaWith('SpFresh'))).resolves.toMatchObject({ success: true });
      const ledger = await p.pool.query(`SELECT checksum FROM "${schema}"."_schema_migrations"`);
      expect(ledger.rows).toHaveLength(1);
      expect(ledger.rows[0].checksum).not.toBe('other-schema');
    });
  });

  it('re-applying a version against a changed DDL is still rejected', async () => {
    const { provider: p, schema } = await provider();
    await p.applySchema(ctx, schemaWith('SpC'));
    // A second provider on the same data schema sees the ledger the first wrote.
    const again = new PostgresStorageProvider(configFor(schema));
    try {
      await expect(again.applySchema(ctx, schemaWith('SpD'))).rejects.toThrow(/checksum differs/);
    } finally {
      await again.close();
    }
  });
});
