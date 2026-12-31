/**
 * The audit table: what comes with it from v0.4, and that nobody changes a record. It has a database of
 * its own, as the table is the same for every data schema. Set PG_TEST_URL or this is skipped.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import type { AuditRecord, OntologySchema, RequestContext } from '@openfoundry/spi';
import { PostgresAuditStore } from '../audit/postgres-audit-store.js';
import { PostgresStorageProvider } from '../postgres-storage-provider.js';

const PG_TEST_URL = process.env['PG_TEST_URL'];

describe.skipIf(!PG_TEST_URL)('the audit table', () => {
  const name = `of_audit_${process.pid}`;
  const at = (tenantId: string): RequestContext => ({ tenantId, actorId: 'a' });
  const schema: OntologySchema = { version: 1, objectTypes: [{ name: 'CareTeam', properties: [{ name: 'name', type: 'String' }] }], linkTypes: [] };
  const providers: PostgresStorageProvider[] = [];
  let admin: Client;
  let made = false;
  const start = async (): Promise<PostgresStorageProvider> => {
    const url = new URL(PG_TEST_URL!);
    const provider = new PostgresStorageProvider({ host: url.hostname, port: Number(url.port || 5432), database: name, user: decodeURIComponent(url.username), password: decodeURIComponent(url.password) });
    providers.push(provider);
    await provider.applySchema(at('t1'), schema);
    return provider;
  };
  const rows = async (columns = '*'): Promise<Record<string, unknown>[]> =>
    (await providers.at(-1)!.pool.query<Record<string, unknown>>(`SELECT ${columns} FROM audit.audit_records ORDER BY id`)).rows;

  beforeAll(async () => {
    admin = new Client({ connectionString: PG_TEST_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name} TEMPLATE template0`);
    made = true;
  }, 200_000);
  afterAll(async () => {
    await Promise.all(providers.map((p) => p.close()));
    // Without FORCE, which would cut off connections that are still closing: the server waits for them.
    if (made) await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  }, 200_000);

  it('gives an old record its tenant only where that is certain', async () => {
    const { pool } = await start();
    const one = await providers[0]!.createObject(at('t1'), 'CareTeam', { name: 'a' });
    // As v0.4.5 has it.
    await pool.query('DROP TABLE audit.audit_records');
    await pool.query(`CREATE TABLE audit.audit_records (id TEXT NOT NULL PRIMARY KEY, "timestamp" TIMESTAMPTZ NOT NULL, trace_id TEXT NOT NULL, actor_type TEXT NOT NULL, actor_id TEXT NOT NULL,
      actor_roles TEXT[] NOT NULL DEFAULT '{}', actor_ip TEXT, op_type TEXT NOT NULL, op_object_type TEXT, op_object_id TEXT, op_action_type TEXT, op_action_id TEXT, detail JSONB NOT NULL DEFAULT '{}')`);
    const state = (tenant: string, more: object = {}): object => ({ _tenantId: tenant, name: 'x', ...more });
    const grant = { result: 'success', after: { subject: 'user:u', relation: 'member' } };
    const old: [string, string, string | null, string | null, object, string | null][] = [
      ['action', 'action', null, null, { result: 'success', before: { 'CareTeam:1': state('t1') }, after: { 'CareTeam:1': state('t1'), 'link:L:2': state('t1') } }, 't1'],
      ['created', 'action', null, null, { result: 'success', before: {}, after: { 'CareTeam:1': state('t2') } }, 't2'],
      ['a value named like it', 'action', null, null, { result: 'success', before: {}, after: { 'CareTeam:1': state('t2', { note: { _tenantId: 't1' } }) } }, 't2'],
      ['two', 'action', null, null, { result: 'success', before: { 'CareTeam:1': state('t1') }, after: { 'CareTeam:1': state('t2') } }, null],
      ['nothing changed', 'action', null, null, { result: 'success', before: {}, after: {} }, null],
      ['refused', 'action', 'CareTeam', one._id, { result: 'denied', denialReason: 'no' }, null],
      // Before v0.4.4 a granter could name an object of another tenant.
      ['grant', 'link', 'care_team', one._id, grant, null],
      ['consent', 'update', 'consent', one._id, { result: 'success', after: { decision: 'GRANT', evidence: 'said so' } }, null],
    ];
    for (const [id, type, objectType, objectId, detail] of old) {
      await pool.query(`INSERT INTO audit.audit_records (id, "timestamp", trace_id, actor_type, actor_id, op_type, op_object_type, op_object_id, detail) VALUES ($1, now(), 't', 'user', 'u', $2, $3, $4, $5)`,
        [id, type, objectType, objectId, JSON.stringify(detail)]);
    }
    // The first start on it, with packs that have not changed, and one more, which has nothing left to do.
    await start();
    await start();
    const found = new Map((await rows()).map((row) => [row['id'], row]));
    for (const [id, , , , detail, tenant] of old) {
      expect(found.get(id), id).toMatchObject({ tenant_id: tenant, detail });
      expect(found.get(id), id).toMatchObject({ changes: null, pack: null, pack_version: null, code: null });
    }
  }, 60_000);

  it('keeps all that a record says', async () => {
    const store = new PostgresAuditStore(providers.at(-1)!.pool);
    const record: AuditRecord = {
      id: 'new', timestamp: '2026-12-31T10:00:00.000Z', traceId: 'tr', tenantId: 't1', actor: { type: 'user', id: 'new-actor', roles: ['r'] },
      operation: { type: 'action', actionType: 'Move', actionId: 'act' }, pack: { name: 'p', version: '1.2.3' },
      changes: [
        { type: 'CareTeam', id: 'c', change: 'updated', before: 3, after: 4, fields: ['name'] },
        { type: 'In', id: 'l', change: 'deleted', before: 1, after: 2, fields: [], from: { type: 'CareTeam', id: 'c' }, to: { type: 'Ward', id: 'w' } },
      ],
      detail: { result: 'success' },
    };
    await store.append(record);
    expect(await store.query({ actorId: 'new-actor' })).toEqual([record]);
    const refusal: AuditRecord = { ...record, id: 'refusal', actor: { ...record.actor, id: 'other' }, code: 'CONSENT_DENIED', detail: { result: 'denied', consentDecision: 'denied' } };
    delete refusal.changes;
    await store.append(refusal);
    expect(await store.query({ actorId: 'other' })).toEqual([refusal]);
  });

  it('refuses every change of a record, but that an erasure takes old values out', async () => {
    const { pool } = providers.at(-1)!;
    const before = await rows();
    for (const change of [
      'DELETE FROM audit.audit_records', "DELETE FROM audit.audit_records WHERE id = 'new'", 'TRUNCATE audit.audit_records', "UPDATE audit.audit_records SET actor_id = 'somebody else'",
      "UPDATE audit.audit_records SET tenant_id = 't1' WHERE tenant_id IS NULL", "UPDATE audit.audit_records SET detail = '{}'", "UPDATE audit.audit_records SET detail = detail - 'before' WHERE id = 'action'",
      "UPDATE audit.audit_records SET detail = detail - 'before' - 'after' - 'denialReason', code = 'x'",
      "INSERT INTO audit.audit_records SELECT * FROM audit.audit_records WHERE id = 'new' ON CONFLICT (id) DO UPDATE SET trace_id = 'x'",
    ]) await expect(pool.query(change), change).rejects.toThrow('Audit records cannot be changed or deleted');
    expect(await rows()).toEqual(before);

    await pool.query("UPDATE audit.audit_records SET detail = detail - 'before' - 'after' - 'denialReason' WHERE id IN ('action', 'refused', 'consent')");
    const taken = (await rows()).map((row, i) => [before[i]!, row] as const).filter(([a, b]) => JSON.stringify(a) !== JSON.stringify(b));
    expect(taken.map(([, row]) => [row['id'], row['detail']])).toEqual([['action', { result: 'success' }], ['consent', { result: 'success' }], ['refused', { result: 'denied' }]]);
  });
});
