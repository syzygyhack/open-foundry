/**
 * Saved sets, the history of the types and the list of packs are in "public". Up to v0.4.5 they were
 * wherever the search_path led, in the default stack into the schema of the graph, and went with it
 * when somebody dropped the graph. Set PG_TEST_URL or this is skipped.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import type { FilterExpression, OntologySchema, RequestContext } from '@openfoundry/spi';
import { PostgresObjectSetStore } from '../object-sets/postgres-object-set-store.js';
import { PostgresStorageProvider } from '../postgres-storage-provider.js';
import { PostgresSchemaRegistry } from '../schema-registry/postgres-schema-registry.js';

const PG_TEST_URL = process.env['PG_TEST_URL'];

describe.skipIf(!PG_TEST_URL)('the tables of the platform itself', () => {
  const name = `of_own_${process.pid}`;
  const ctx: RequestContext = { tenantId: 't', actorId: 'a' };
  let admin: Client;
  let made = false;
  let provider: PostgresStorageProvider;

  beforeAll(async () => {
    admin = new Client({ connectionString: PG_TEST_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name} TEMPLATE template0`);
    made = true;
    const url = new URL(PG_TEST_URL!);
    provider = new PostgresStorageProvider({ host: url.hostname, port: Number(url.port || 5432), database: name, user: decodeURIComponent(url.username), password: decodeURIComponent(url.password) });
  }, 200_000);
  afterAll(async () => {
    await provider?.close();
    if (made) await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  }, 200_000);

  it('compare money and days in saved sets as they are written now', async () => {
    const schema: OntologySchema = {
      version: 1, linkTypes: [],
      objectTypes: [{ name: 'Payment', properties: [{ name: 'amount', type: 'Decimal' }, { name: 'day', type: 'Date' }, { name: 'rate', type: 'Float' }, { name: 'paidAt', type: 'DateTime' }] }],
    };
    await provider.applySchema(ctx, { ...schema, objectTypes: [] });
    // Saved by v0.4.5.
    const old = {
      and: [
        { field: 'amount', operator: 'gt', value: 10000.5 }, { or: [{ not: { field: 'amount', operator: 'in', value: [0.1, 7, 0.00000001, -0.00000012, null] } }] }, { field: 'amount', operator: 'eq', value: 1e-12 },
        { field: 'day', operator: 'gte', value: '2026-01-31T00:00:00.000Z' }, { field: 'day', operator: 'lt', value: '2026-02-28' },
        { field: 'rate', operator: 'gt', value: 10.5 }, { field: 'paidAt', operator: 'gt', value: '2026-01-31T00:00:00.000Z' },
      ],
    };
    const sets = new PostgresObjectSetStore(provider.pool);
    const { id } = await sets.create(ctx, { name: 'large', objectType: 'Payment', isPublic: false, createdBy: 'a', tenantId: 't', filter: old as FilterExpression, aggregation: { fields: [{ field: 'amount', fn: 'sum' }], filter: { field: 'amount', operator: 'lt', value: 5 } } });
    await sets.create(ctx, { name: 'other', objectType: 'Gone', isPublic: false, createdBy: 'a', tenantId: 't', filter: old as FilterExpression });
    // v0.4.5 took anything for a filter. It must not become one that matches everything.
    const broken = [{ amount: { gt: 21000 } }, { and: { field: 'amount', operator: 'gt', value: 5 } }, { or: ['x'] }, 'amount > 5', { field: 'amount', value: 5 }];
    for (const [n, filter] of broken.entries()) await sets.create(ctx, { name: `broken ${n}`, objectType: 'Payment', isPublic: false, createdBy: 'a', tenantId: 't', filter: filter as never });
    await provider.applySchema(ctx, schema);
    for (const [n, filter] of broken.entries()) expect((await sets.getByName(ctx, `broken ${n}`))!.filter).toEqual(filter);

    const now = await sets.get(ctx, id);
    expect(now!.filter).toEqual({
      and: [
        { field: 'amount', operator: 'gt', value: '10000.5' }, { or: [{ not: { field: 'amount', operator: 'in', value: ['0.1', '7', '0.00000001', '-0.00000012', null] } }] },
        // No Decimal: it is refused when the set is run.
        { field: 'amount', operator: 'eq', value: 1e-12 },
        { field: 'day', operator: 'gte', value: '2026-01-31' }, { field: 'day', operator: 'lt', value: '2026-02-28' },
        { field: 'rate', operator: 'gt', value: 10.5 }, { field: 'paidAt', operator: 'gt', value: '2026-01-31T00:00:00.000Z' },
      ],
    });
    expect(now!.aggregation).toEqual({ fields: [{ field: 'amount', fn: 'sum' }], filter: { field: 'amount', operator: 'lt', value: '5' } });
    expect((await sets.getByName(ctx, 'other'))!.filter).toEqual(old);
    await provider.pool.query('DROP TABLE public._object_sets, public._declared_types, public._domain_packs');
  });

  it('are left alone by a start that has nothing to change in them, so that it stops no request', async () => {
    const schema: OntologySchema = { version: 1, linkTypes: [], objectTypes: [{ name: 'Ward', properties: [{ name: 'name', type: 'String' }] }] };
    await provider.applySchema(ctx, schema);
    const audit = `INSERT INTO audit.audit_records (id, "timestamp", trace_id, actor_type, actor_id, op_type) VALUES (gen_random_uuid(), now(), 't', 'user', 'a', 'link')`;
    const writes = [
      `INSERT INTO access.grants (tenant_id, object_type, object_id, relation, user_id) VALUES ('t', 'Ward', '1', 'r', 'u')`,
      `INSERT INTO access.consent (tenant_id, subject_type, subject_id, purpose, decision) VALUES ('t', 'P', '1', 'X', 'granted')`,
      `INSERT INTO consent.consent_records (subject_id, purpose, decision, granted_at) VALUES ('1', 'X', 'GRANT', now())`,
      `INSERT INTO public.ward (_tenant_id, _id, _type) VALUES ('t', '1', 'Ward')`,
    ];
    for (const [n, write] of writes.entries()) {
      const request = await provider.pool.connect();
      try {
        // Whom PostgreSQL stops when two wait for each other is luck, so that the request may not wait at all.
        await request.query(`BEGIN; SET LOCAL lock_timeout = '300ms'`);
        await request.query(write);
        // Another gateway starts, with something to change.
        schema.objectTypes[0]!.properties.push({ name: `more${n}`, type: 'String' });
        const start = provider.applySchema(ctx, { ...schema }).then(() => 'started', (e: Error) => e.message);
        const waits = `SELECT 1 FROM pg_stat_activity WHERE datname = '${name}' AND wait_event_type = 'Lock'`;
        for (let tries = 0; tries < 200 && (await admin.query(waits)).rows.length === 0; tries++) await new Promise((done) => { setTimeout(done, 5); });
        await request.query(`INSERT INTO public.ward (_tenant_id, _id, _type) VALUES ('t', 'later${n}', 'Ward')`);
        await request.query(audit);
        await request.query('COMMIT');
        expect(await start, write).toBe('started');
      } finally {
        await request.query('ROLLBACK');
        request.release();
      }
    }
    // One that a later release adds is made, though the types of the packs are the same.
    await provider.pool.query('DROP TABLE access.emergency');
    await provider.applySchema(ctx, schema);
    expect((await provider.pool.query('SELECT 1 FROM access.emergency')).rows).toEqual([]);
    // Nor does a key for cursors that is gone stop a gateway.
    const { PostgresAccess } = await import('../access/index.js');
    const gateways = [1, 2].map(() => new PostgresAccess(provider, {} as never));
    const key = await gateways[0]!.cursorKey();
    expect([key.length, await gateways[1]!.cursorKey()]).toEqual([32, key]);
    await provider.pool.query('DELETE FROM access.cursor_key');
    const [one, two] = await Promise.all(gateways.map((g) => g.cursorKey()));
    expect([one!.equals(two!), one!.equals(key)]).toEqual([true, false]);
    // And so is a column with its index, in a table that refuses to change records.
    await provider.pool.query('ALTER TABLE audit.audit_records DROP COLUMN objects');
    await provider.applySchema(ctx, schema);
    expect((await provider.pool.query(`SELECT 1 FROM pg_indexes WHERE indexname = 'idx_audit_records_objects'`)).rows).toHaveLength(1);
    await provider.pool.query('DROP TABLE public._declared_types, public._domain_packs, public.ward, public.ward_history');
  }, 30_000);

  it('move out of the schema of the role, with what is in them', async () => {
    // As v0.4.5 left them.
    await provider.pool.query(`
      CREATE SCHEMA AUTHORIZATION CURRENT_USER;
      CREATE TABLE _object_sets (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT, object_type TEXT NOT NULL, filter JSONB, order_by JSONB,
        "limit" INT, aggregation JSONB, created_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), is_public BOOLEAN NOT NULL DEFAULT false);
      INSERT INTO _object_sets (id, tenant_id, name, object_type, created_by) VALUES ('s', 't', 'mine', 'X', 'a');
      CREATE TABLE _domain_packs (name TEXT PRIMARY KEY, version TEXT NOT NULL, namespace TEXT NOT NULL, loaded_at TIMESTAMPTZ DEFAULT now());
      CREATE TABLE _object_types (pack_name TEXT REFERENCES _domain_packs(name), type_name TEXT);
      CREATE TABLE _schema_registry (version INT PRIMARY KEY, schema JSONB NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT now(), diff JSONB, classification TEXT);
      INSERT INTO _domain_packs VALUES ('core', '1.0.0', 'core'); INSERT INTO _object_types VALUES ('core', 'X'); INSERT INTO _schema_registry (version, schema) VALUES (1, '{}')`);
    const where = async () => (await provider.pool.query(
      "SELECT schemaname || '.' || tablename t FROM pg_tables WHERE tablename IN ('_object_sets', '_domain_packs', '_schema_registry') ORDER BY 1")).rows.map(({ t }) => t);
    expect((await where()).some((table) => table.startsWith('public.'))).toBe(false);

    const schema = { version: 1, objectTypes: [], linkTypes: [] };
    await provider.applySchema(ctx, schema);
    expect(await where()).toEqual(['public._domain_packs', 'public._object_sets', 'public._schema_registry']);
    expect((await provider.pool.query('SELECT name FROM public._domain_packs')).rows).toEqual([{ name: 'core' }]);
    await provider.applySchema(ctx, schema);

    // Whatever else is in that schema can go.
    const { rows: [{ role }] } = await provider.pool.query('SELECT quote_ident(current_user) role');
    await provider.pool.query(`DROP SCHEMA ${role} CASCADE`);
    expect(await new PostgresObjectSetStore(provider.pool).list(ctx)).toMatchObject([{ id: 's', name: 'mine' }]);
    expect(await new PostgresSchemaRegistry(provider.pool).getCurrentVersion()).toBe(1);
  });
});
