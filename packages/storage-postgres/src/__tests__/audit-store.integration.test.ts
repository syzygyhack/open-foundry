/**
 * Integration tests for PostgresAuditStore.
 *
 * Requires a running PostgreSQL instance. Set PG_TEST_URL env var or
 * these tests will be skipped.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Pool } from 'pg';
import type { AuditRecord } from '@openfoundry/spi';
import { PostgresAuditStore } from '../audit/postgres-audit-store.js';
import { generateAuditDDL } from '../schema/ddl-audit.js';
import { settleOldAudit } from '../schema/own-tables.js';
import { withTransaction } from '../transactions/index.js';

const PG_TEST_URL = process.env['PG_TEST_URL'];

function parseUrl(url: string) {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: parseInt(u.port || '5432', 10),
    database: u.pathname.replace(/^\//, ''),
    user: u.username,
    password: u.password,
  };
}

const describeWithPg = PG_TEST_URL ? describe : describe.skip;

describeWithPg('PostgresAuditStore (integration)', () => {
  let pool: Pool;
  let store: PostgresAuditStore;
  // Records cannot be deleted, so that each run has names of its own.
  const run = `audit-test-${process.pid}-${Date.now()}`;

  beforeAll(async () => {
    const config = parseUrl(PG_TEST_URL!);
    pool = new Pool(config);
    store = new PostgresAuditStore(pool);

    // Create audit schema and table
    // As a start does: one at a time, and with a table that an older run has left.
    await withTransaction(pool, undefined, async (q) => {
      await q.query('SELECT pg_advisory_xact_lock($1)', [0x4F46]);
      await settleOldAudit(q);
      for (const stmt of generateAuditDDL()) await q.query(stmt);
    });
  });

  afterAll(async () => {
    await pool?.end();
  });

  function makeRecord(overrides: Partial<AuditRecord> = {}): AuditRecord {
    return {
      id: `test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      timestamp: new Date().toISOString(),
      traceId: 'trace-001',
      actor: { type: 'user', id: 'user-alice', roles: ['clinician'] },
      operation: { type: 'create', objectType: 'Patient', objectId: 'p-001' },
      detail: { result: 'success' },
      ...overrides,
    };
  }

  it('appends a record and retrieves it by actorId', async () => {
    const record = makeRecord({ actor: { type: 'user', id: `${run}-1`, roles: ['admin'] } });
    await store.append(record);

    const results = await store.query({ actorId: `${run}-1` });
    expect(results).toHaveLength(1);
    expect(results[0]!.id).toBe(record.id);
    expect(results[0]!.actor.id).toBe(`${run}-1`);
    expect(results[0]!.actor.roles).toEqual(['admin']);
    expect(results[0]!.detail.result).toBe('success');
  });

  it('queries by objectType and objectId', async () => {
    const record = makeRecord({
      operation: { type: 'update', objectType: 'Ward', objectId: `w-${run}` },
      actor: { type: 'system', id: `${run}-2`, roles: [] },
    });
    await store.append(record);

    const results = await store.query({ objectType: 'Ward', objectId: `w-${run}` });
    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results[0]!.operation.objectType).toBe('Ward');
    expect(results[0]!.operation.objectId).toBe(`w-${run}`);
  });

  it('appends many at once, or none, and finds who read anything about a person', async () => {
    const about = (id: string) => ({ objects: [{ type: 'Note', id: 'n', version: 2, about: [{ type: 'Patient', id, purpose: 'CARE', ground: 'consent' as const }] }] });
    const [one, two] = [makeRecord({ id: `${run}-a`, actor: { type: 'user', id: `${run}-many`, roles: [] }, ...about(`${run}-p`) }), makeRecord({ id: `${run}-b`, actor: { type: 'user', id: `${run}-many`, roles: [] }, ...about(`${run}-q`) })];
    await store.appendAll([one, two]);
    expect((await store.query({ actorId: `${run}-many` })).sort((a, b) => a.id.localeCompare(b.id))).toEqual([one, two]);
    await expect(store.appendAll([makeRecord({ id: `${run}-c` }), one])).rejects.toThrow();
    const found = (sql: string) => pool.query<{ id: string }>(`SELECT id FROM audit.audit_records WHERE ${sql}`, [`${run}-c`]);
    expect((await found('id = $1')).rows).toEqual([]);
    expect((await pool.query(`SELECT id FROM audit.audit_records WHERE objects @> $1`, [JSON.stringify([{ about: [{ type: 'Patient', id: `${run}-p` }] }])])).rows).toEqual([{ id: `${run}-a` }]);
    await store.appendAll([]);
  });

  it('queries by traceId', async () => {
    const traceId = `trace-audit-${Date.now()}`;
    const record = makeRecord({ traceId });
    await store.append(record);

    const results = await store.query({ traceId });
    expect(results).toHaveLength(1);
    expect(results[0]!.traceId).toBe(traceId);
  });

  it('queries by time range', async () => {
    const before = new Date(Date.now() - 1000).toISOString();
    const record = makeRecord({ actor: { type: 'user', id: `${run}-time`, roles: [] } });
    await store.append(record);
    const after = new Date(Date.now() + 1000).toISOString();

    const results = await store.query({ actorId: `${run}-time`, from: before, to: after });
    expect(results).toHaveLength(1);
  });

  it('queries by operationType', async () => {
    const record = makeRecord({
      operation: { type: 'action', actionType: 'AdmitPatient', actionId: 'act-001' },
      actor: { type: 'user', id: `${run}-optype`, roles: [] },
    });
    await store.append(record);

    const results = await store.query({ actorId: `${run}-optype`, operationType: 'action' });
    expect(results).toHaveLength(1);
    expect(results[0]!.operation.actionType).toBe('AdmitPatient');
    expect(results[0]!.operation.actionId).toBe('act-001');
  });

  it('returns empty array for unmatched filter', async () => {
    const results = await store.query({ actorId: 'nonexistent-user-xyz' });
    expect(results).toEqual([]);
  });
});
