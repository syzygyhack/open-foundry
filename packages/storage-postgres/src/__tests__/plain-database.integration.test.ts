/**
 * An ordinary PostgreSQL is enough: no extension, and a role that owns its database and is
 * no superuser. Set PG_TEST_URL, whose own role must be able to make both, or it is skipped.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import type { OntologySchema, RequestContext } from '@openfoundry/spi';
import { PostgresStorageProvider } from '../postgres-storage-provider.js';

const PG_TEST_URL = process.env['PG_TEST_URL'];

describe.skipIf(!PG_TEST_URL)('a database without extensions, for a role that is no superuser', () => {
  const name = `of_plain_${process.pid}`;
  const password = randomBytes(12).toString('hex');
  // A quote in the name of a tenant is nothing special.
  const ctx: RequestContext = { tenantId: "st-mary's", actorId: 'a' };
  const schema: OntologySchema = {
    version: 1,
    objectTypes: [{ name: 'Ward', properties: [{ name: 'name', type: 'String', required: true }] }, { name: 'Bed', properties: [{ name: 'label', type: 'String' }, { name: 'since', type: 'Date' }, { name: 'madeAt', type: 'DateTime' }, { name: 'lasts', type: 'Duration' }] }],
    linkTypes: [{ name: 'BedInWard', fromType: 'Bed', toType: 'Ward', cardinality: 'MANY_TO_ONE', properties: [{ name: 'id', type: 'ID' }] }],
  };
  const made: string[] = [];
  let admin: Client;
  let provider: PostgresStorageProvider;

  beforeAll(async () => {
    admin = new Client({ connectionString: PG_TEST_URL });
    await admin.connect();
    await admin.query(`CREATE ROLE ${name} LOGIN NOSUPERUSER PASSWORD '${password}'`);
    made.unshift(`ROLE ${name}`);
    // Whatever form somebody has chosen for psql: the driver reads only the usual one.
    await admin.query(`ALTER ROLE ${name} SET intervalstyle = 'iso_8601'`);
    await admin.query(`ALTER ROLE ${name} SET datestyle = 'German'`);
    await admin.query(`CREATE DATABASE ${name} OWNER ${name} TEMPLATE template0`);
    made.unshift(`DATABASE ${name} WITH (FORCE)`);
    const url = new URL(PG_TEST_URL!);
    provider = new PostgresStorageProvider({ host: url.hostname, port: Number(url.port || 5432), database: name, user: name, password });
    // To make or drop a database, the server first writes out all that earlier tests left behind.
  }, 200_000);

  afterAll(async () => {
    await provider?.close();
    // Only what this test has made.
    for (const what of made) await admin.query(`DROP ${what}`);
    await admin.end();
  }, 200_000);

  it('is set up, holds objects and links, and is healthy', async () => {
    await expect(provider.applySchema(ctx, schema)).resolves.toMatchObject({ success: true });
    const { rows } = await provider.pool.query("SELECT extname FROM pg_extension WHERE extname <> 'plpgsql'");
    expect(rows).toEqual([]);

    const ward = await provider.createObject(ctx, 'Ward', { name: 'North' });
    const times = { since: '2026-02-03', madeAt: '2026-02-03T10:00:00.000Z', lasts: 'P1DT1H30M' };
    const bed = await provider.createObject(ctx, 'Bed', { label: 'N1', ...times });
    expect(bed).toMatchObject(times);
    const link = await provider.createLink(ctx, 'BedInWard', bed._id, ward._id);
    expect(await provider.updateObject(ctx, 'Ward', ward._id, { name: 'South' })).toMatchObject({ name: 'South', _version: 2 });
    expect((await provider.traverse(ctx, bed._id, { steps: [{ linkType: 'BedInWard', direction: 'outbound' }] })).nodes.map((n) => n._id)).toContain(ward._id);
    await provider.deleteLink(ctx, 'BedInWard', link._id);
    await provider.deleteObject(ctx, 'Bed', bed._id, 'hard');
    expect(await provider.healthCheck()).toMatchObject({ healthy: true });
  });
});
