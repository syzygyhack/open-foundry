/**
 * No write may rely on access whose removal is already confirmed.
 *
 * For each way to lose access and each order: one transaction is held open, the test
 * waits until PostgreSQL itself shows the other waiting for this lock, and goes on.
 * The action writes a row that no removal touches, so nothing but the lock can put
 * the two in order.
 *
 * Set PG_TEST_URL.
 */
import { parseAccessRules } from '@openfoundry/odl';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AccessChange, AccessLockMode } from '../lock.js';
import { createAccessSql } from '../index.js';
import { ACCESS_LOCK_KEY, withAccessLock } from '../lock.js';
import { Facts, readSchema } from './fixture.js';
import { CARE, accessSql, consent, rules, schema, sources } from './hospital.js';

const PG_TEST_URL = process.env['PG_TEST_URL'];

const hospital = createAccessSql({ rules, schema, sources, consent });
const lockFor = (...changes: AccessChange[]): AccessLockMode => hospital.lockFor(changes);

describe('which lock a change needs', () => {
  it.each<[AccessLockMode, AccessChange]>([
    ['shared', { kind: 'grant' }],
    ['exclusive', { kind: 'revoke' }],
    ['shared', { kind: 'createObject' }],
    ['exclusive', { kind: 'deleteObject' }],
    ['shared', { kind: 'emergency', change: 'opened' }],
    ['exclusive', { kind: 'emergency', change: 'ended' }],
    ['shared', { kind: 'createLink', link: 'AdmittedTo' }],
    ['exclusive', { kind: 'createLink', link: 'ReportAbout' }],
    // A new report about someone known; then someone new, named in a report that exists.
    ['shared', { kind: 'createLink', link: 'ReportAbout', newEnd: 'from' }],
    ['shared', { kind: 'createLink', link: 'ReportAbout', newEnd: 'both' }],
    ['exclusive', { kind: 'createLink', link: 'ReportAbout', newEnd: 'to' }],
    ['shared', { kind: 'createLink', link: 'NamedIn', newEnd: 'to' }],
    ['exclusive', { kind: 'createLink', link: 'NamedIn', newEnd: 'from' }],
    ['exclusive', { kind: 'endLink', link: 'AdmittedTo' }],
    ['exclusive', { kind: 'endLink', link: 'ReportAbout' }],
    ['exclusive', { kind: 'endLink', link: 'PumpAtBed' }],
    ['exclusive', { kind: 'endLink', link: 'LetterTo' }],
    ['exclusive', { kind: 'setField', type: 'Bed', field: 'ward' }],
    ['exclusive', { kind: 'setField', type: 'Transfer', field: 'patient' }],
    ['shared', { kind: 'setField', type: 'Patient', field: 'name' }],
    ['shared', { kind: 'decision', decision: 'granted' }],
    ['exclusive', { kind: 'decision', decision: 'refused' }],
    ['exclusive', { kind: 'decision', decision: 'unplaced' }],
    ['exclusive', { kind: 'decision', decision: 'withdrawn' }],
    ['exclusive', { kind: 'optOut', optedOut: true }],
    ['shared', { kind: 'optOut', optedOut: false }],
  ])('%s: %o', (mode, change) => {
    expect(lockFor(change)).toBe(mode);
  });

  it('is exclusive when a link says for both of its ends whom they are about', () => {
    const relatives = readSchema('type Patient @objectType { id: ID! @primary name: String } type RelatedTo @linkType(from: "Patient", to: "Patient", cardinality: MANY_TO_MANY) { id: ID! @primary }');
    const both = { subjects: { patient: [{ kind: 'self' as const }, ...(['from', 'to'] as const).map((objectIs) => ({ kind: 'link' as const, link: 'RelatedTo', objectIs, required: false }))] }, purposes: { patient: CARE } };
    const sql = createAccessSql({ schema: relatives, sources: {}, consent: both, rules: parseAccessRules('type user\ntype patient\n  relations\n    define viewer: [user]') });
    const mode = (newEnd?: 'from' | 'to' | 'both') => sql.lockFor([{ kind: 'createLink', link: 'RelatedTo', ...(newEnd ? { newEnd } : {}) }]);
    expect([mode(), mode('from'), mode('to'), mode('both')]).toEqual(['exclusive', 'exclusive', 'exclusive', 'shared']);
  });

  it.each<AccessChange>([
    { kind: 'setField', type: 'bed', field: 'ward' }, { kind: 'setField', type: 'Bed', field: 'wards' },
    { kind: 'endLink', link: 'admitted_to' }, { kind: 'createLink', link: 'Nowhere' },
  ])('refuses a name that is not in the schema: %o', (change) => {
    expect(() => lockFor(change)).toThrow(/is not in the schema/);
    expect(() => lockFor({ kind: 'revoke' }, change)).toThrow(/is not in the schema/);
  });

  it('refuses a change that it does not know', () => {
    for (const change of [{ kind: 'moveLink', link: 'AdmittedTo' }, { kind: 'Revoke' }, {}] as unknown as AccessChange[]) {
      expect(() => lockFor(change)).toThrow(/not a known change/);
      expect(() => lockFor({ kind: 'revoke' }, change)).toThrow(/not a known change/);
    }
    expect(lockFor({ kind: 'optOut' } as unknown as AccessChange)).toBe('exclusive');
  });

  it('keeps to the rules that the queries were written from', () => {
    const own = structuredClone({ sources, consent });
    const sql = createAccessSql({ rules, schema, ...own });
    delete (own.sources as Record<string, unknown>)['bed.in_ward'];
    (own.consent.subjects as Record<string, unknown>)['transfer'] = [];
    expect(sql.lockFor([{ kind: 'setField', type: 'Bed', field: 'ward' }])).toBe('exclusive');
    expect(sql.lockFor([{ kind: 'setField', type: 'Transfer', field: 'patient' }])).toBe('exclusive');
  });

  it('is exclusive if one of several changes needs it', () => {
    expect(lockFor({ kind: 'grant' }, { kind: 'revoke' }, { kind: 'createObject' })).toBe('exclusive');
    expect(lockFor()).toBe('shared');
  });
});

/** A promise that the test settles, or its end, so that a failed test holds no lock. */
const signals: Array<() => void> = [];
function signal(): { done: Promise<void>; send: () => void } {
  let send!: () => void;
  const done = new Promise<void>((resolve) => { send = resolve; });
  signals.push(send);
  return { done, send };
}

describe.skipIf(!PG_TEST_URL)('the access lock', () => {
  let pool: pg.Pool;
  let facts: Facts;
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: PG_TEST_URL, max: 16 });
    facts = await Facts.create(pool, schema);
    await pool.query(`CREATE TABLE "${facts.name}"."written" ("n" BIGSERIAL PRIMARY KEY, "who" TEXT NOT NULL, "about" TEXT)`);
  });
  afterAll(async () => {
    await facts?.close();
    await pool?.end();
  });
  beforeEach(() => facts.clear());
  /** Every transaction that a test started, so that none outlives it. */
  const running: Array<Promise<unknown>> = [];
  const start = <T>(transaction: Promise<T>): Promise<T> => {
    running.push(transaction);
    return transaction;
  };
  afterEach(async () => {
    for (const send of signals.splice(0)) send();
    await Promise.allSettled(running.splice(0));
  });

  // ── Ways to lose access ──

  interface Removal {
    /** What the action asks before it writes. */
    type: string;
    id: string;
    setup: (f: Facts) => Promise<unknown>;
    change: AccessChange;
    /** Takes the access away. $names are tables. */
    sql: string;
  }
  const patient = async (f: Facts): Promise<void> => {
    await f.object('Patient', 'p');
    await f.object('Ward', 'w');
    await f.link('AdmittedTo', 'p', 'w');
    await f.grant('Ward', 'w', 'assigned', 'ann');
  };
  const granted = async (f: Facts): Promise<void> => { await patient(f); await f.decide('Patient', 'p', CARE, 'granted'); };
  const cared = async (f: Facts): Promise<void> => { await patient(f); await f.grant('Patient', 'p', 'carer', 'ann'); };
  const bed = async (f: Facts): Promise<void> => { await patient(f); await f.object('Ward', 'w2'); await f.object('Bed', 'b', { ward: 'w' }); };
  const record = (type: string) => async (f: Facts): Promise<void> => {
    await granted(f);
    await f.object('Patient', 'q');
    await f.decide('Patient', 'q', CARE, 'refused');
    await f.object(type, 'r', type === 'Transfer' ? { patient: 'p' } : {});
    await f.grant(type, 'r', 'viewer', 'ann');
    if (type === 'Report') await f.link('ReportAbout', 'r', 'p');
    if (type === 'Letter') await f.link('LetterTo', 'r', 'p');
  };
  const about = `INSERT INTO $report_about ("_tenant_id", "_id", "_type", "_from_type", "_from_id", "_to_type", "_to_id") VALUES ('t1', 'new', 'ReportAbout', 'Report', 'r', 'Patient', 'q')`;

  const REMOVALS: Record<string, Removal> = {
    'a grant on the object': {
      type: 'patient', id: 'p', change: { kind: 'revoke' }, sql: `DELETE FROM $grants WHERE "relation" = 'clinician'`,
      setup: async (f) => { await f.object('Patient', 'p'); await f.decide('Patient', 'p', CARE, 'granted'); await f.grant('Patient', 'p', 'clinician', 'ann'); },
    },
    'a grant on the ward': { type: 'patient', id: 'p', setup: granted, change: { kind: 'revoke' }, sql: `DELETE FROM $grants WHERE "object_type" = 'Ward'` },
    'the link to the ward': { type: 'patient', id: 'p', setup: granted, change: { kind: 'endLink', link: 'AdmittedTo' }, sql: `UPDATE $admitted_to SET "_deleted_at" = now()` },
    'the ward': { type: 'patient', id: 'p', setup: granted, change: { kind: 'deleteObject' }, sql: `UPDATE $ward SET "_deleted_at" = now() WHERE "_id" = 'w'` },
    'the object': { type: 'patient', id: 'p', setup: granted, change: { kind: 'deleteObject' }, sql: `UPDATE $patient SET "_deleted_at" = now() WHERE "_id" = 'p'` },
    'a reference to the ward': { type: 'bed', id: 'b', setup: bed, change: { kind: 'setField', type: 'Bed', field: 'ward' }, sql: `UPDATE $bed SET "ward" = 'w2'` },
    'by refusing': { type: 'patient', id: 'p', setup: granted, change: { kind: 'decision', decision: 'refused' }, sql: `UPDATE $consent SET "decision" = 'refused' WHERE "subject_id" = 'p'` },
    'by refusing, for a carer': {
      type: 'patient', id: 'p', setup: cared, change: { kind: 'decision', decision: 'refused' },
      sql: `INSERT INTO $consent ("tenant_id", "subject_type", "subject_id", "purpose", "decision") VALUES ('t1', 'Patient', 'p', '${CARE}', 'refused')`,
    },
    'by withdrawing a decision': { type: 'patient', id: 'p', setup: granted, change: { kind: 'decision', decision: 'withdrawn' }, sql: `DELETE FROM $consent WHERE "subject_id" = 'p'` },
    'by opting out': {
      type: 'patient', id: 'p', setup: cared, change: { kind: 'optOut', optedOut: true },
      sql: `INSERT INTO $opt_outs ("tenant_id", "subject_type", "subject_id") VALUES ('t1', 'Patient', 'p')`,
    },
    'the relation of the exemption': { type: 'patient', id: 'p', setup: cared, change: { kind: 'revoke' }, sql: `DELETE FROM $grants WHERE "relation" = 'carer'` },
    'by naming one more person': { type: 'report', id: 'r', setup: record('Report'), change: { kind: 'createLink', link: 'ReportAbout' }, sql: about },
    'by no longer naming a person': { type: 'report', id: 'r', setup: record('Report'), change: { kind: 'endLink', link: 'ReportAbout' }, sql: `UPDATE $report_about SET "_deleted_at" = now()` },
    'by no longer naming a person, with a link that gives no permission': { type: 'letter', id: 'r', setup: record('Letter'), change: { kind: 'endLink', link: 'LetterTo' }, sql: `UPDATE $letter_to SET "_deleted_at" = now()` },
    'by naming another person': { type: 'transfer', id: 'r', setup: record('Transfer'), change: { kind: 'setField', type: 'Transfer', field: 'patient' }, sql: `UPDATE $transfer SET "patient" = 'q'` },
  };

  const named = (sql: string): string => sql.replace(/\$([a-z_]+)/g, (_, name: string) => (
    `"${['grants', 'consent', 'opt_outs'].includes(name) ? facts.accessName : facts.name}"."${name}"`));

  interface Steps { started?: () => void; before?: Promise<void> }

  /** Check, then write, in one transaction. Says whether it was allowed. */
  const act = (who: string, { type, id }: Pick<Removal, 'type' | 'id'>, { started, before }: Steps = {}, mode: AccessLockMode = lockFor({ kind: 'createObject' })): Promise<boolean> =>
    start(withAccessLock(pool, { tenant: 't1', mode }, async (client) => {
      const { rows } = await client.query<{ allowed: boolean }>(accessSql(facts).withConsent.check(type, 'viewer'), ['t1', 'ann', id]);
      if (rows[0]!.allowed) await client.query(`INSERT INTO "${facts.name}"."written" ("who", "about") VALUES ($1, $2)`, [who, id]);
      started?.();
      await before;
      return rows[0]!.allowed;
    }));

  const remove = ({ change, sql }: Removal, { started, before }: Steps = {}, fail = false): Promise<void> =>
    start(withAccessLock(pool, { tenant: 't1', mode: lockFor(change) }, async (client) => {
      const { rowCount } = await client.query(named(sql));
      expect(rowCount, 'the removal does something').toBeGreaterThan(0);
      started?.();
      await before;
      if (fail) throw new Error('undone');
    }));

  /** Wait until PostgreSQL shows a transaction waiting for the lock of the tenant, in this mode. */
  async function waiting(mode: AccessLockMode, count = 1): Promise<void> {
    const deadline = Date.now() + 4000;
    for (;;) {
      const { rows } = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_locks
         WHERE locktype = 'advisory' AND NOT granted AND mode = $2 AND objsubid = 1
           AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
           AND (classid::bigint << 32 | objid::bigint) = ${ACCESS_LOCK_KEY}`,
        ['t1', mode === 'shared' ? 'ShareLock' : 'ExclusiveLock'],
      );
      if (rows[0]!.n === count) return;
      if (Date.now() > deadline) throw new Error(`No transaction waits for the ${mode} lock`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  const written = async (): Promise<string[]> =>
    (await pool.query<{ who: string }>(`SELECT "who" FROM "${facts.name}"."written" ORDER BY "n"`)).rows.map((row) => row.who);

  describe.each(Object.entries(REMOVALS))('losing access: %s', (_what, removal) => {
    beforeEach(() => removal.setup(facts));

    it('the action first: it succeeds, then the removal, then nothing more', async () => {
      const [started, go] = [signal(), signal()];
      const action = act('first', removal, { started: started.send, before: go.done });
      await started.done;
      const removed = remove(removal);
      await waiting('exclusive');
      go.send();
      expect(await action).toBe(true);
      await removed;
      expect(await act('late', removal)).toBe(false);
      expect(await written()).toEqual(['first']);
    });

    it('the removal first: the waiting action is refused, and writes nothing', async () => {
      const [started, go] = [signal(), signal()];
      const removed = remove(removal, { started: started.send, before: go.done });
      await started.done;
      const action = act('waited', removal);
      await waiting('shared');
      go.send();
      await removed;
      expect(await action).toBe(false);
      expect(await written()).toEqual([]);
    });

    it('a removal that is undone: the waiting action succeeds', async () => {
      const [started, go] = [signal(), signal()];
      const removed = remove(removal, { started: started.send, before: go.done }, true);
      await started.done;
      const action = act('waited', removal);
      await waiting('shared');
      go.send();
      await expect(removed).rejects.toThrow('undone');
      expect(await action).toBe(true);
    });

    it('a waiting removal goes before a later action', async () => {
      const [started, go] = [signal(), signal()];
      const first = act('first', removal, { started: started.send, before: go.done });
      await started.done;
      const removed = remove(removal);
      await waiting('exclusive');
      const second = act('second', removal);
      await waiting('shared');
      go.send();
      expect(await first).toBe(true);
      await removed;
      expect(await second).toBe(false);
      expect(await written()).toEqual(['first']);
    });
  });

  it('lets ordinary writes run at the same time, and other tenants go on', async () => {
    const removal = REMOVALS['a grant on the ward']!;
    await removal.setup(facts);
    const [one, two, go] = [signal(), signal(), signal()];
    const both = [act('one', removal, { started: one.send, before: go.done }), act('two', removal, { started: two.send, before: go.done })];
    // Both are inside at once, or this would never end.
    await Promise.all([one.done, two.done]);
    await withAccessLock(pool, { tenant: 't2', mode: 'exclusive', lockTimeoutMs: 200 }, async () => undefined);
    go.send();
    expect(await Promise.all(both)).toEqual([true, true]);
  });

  it('gives up after the time it was given, and gives the connection back as it was', async () => {
    // One connection, so that a lost or changed one shows.
    const one = new pg.Pool({ connectionString: PG_TEST_URL, max: 1, connectionTimeoutMillis: 1000 });
    const settings = async () => (await one.query('SELECT pg_backend_pid() AS pid, current_setting($1) AS timeout, current_setting($2) AS jit', ['lock_timeout', 'jit'])).rows[0] as unknown;
    try {
      const before = await settings();
      const [started, go] = [signal(), signal()];
      const holder = start(withAccessLock(pool, { tenant: 't1', mode: 'exclusive' }, async () => { started.send(); await go.done; }));
      await started.done;
      await expect(withAccessLock(one, { tenant: 't1', mode: 'shared', lockTimeoutMs: 100 }, async () => undefined)).rejects.toMatchObject({ code: '55P03' });
      expect(await settings()).toEqual(before);
      go.send();
      await holder;
      await withAccessLock(one, { tenant: 't1', mode: 'exclusive', lockTimeoutMs: 200 }, async () => undefined);
      await expect(withAccessLock(one, { tenant: 't1', mode: 'exclusive' }, async () => { throw new Error('no'); })).rejects.toThrow('no');
      expect(await settings()).toEqual(before);
    } finally {
      await one.end();
    }
  });

  it('always has a time limit', async () => {
    for (const lockTimeoutMs of [0, -1, 1.5, NaN]) {
      await expect(withAccessLock(pool, { tenant: 't1', mode: 'shared', lockTimeoutMs }, async () => undefined)).rejects.toThrow(RangeError);
    }
  });

  it('reports the first error when the connection is lost', async () => {
    const one = new pg.Pool({ connectionString: PG_TEST_URL, max: 1 });
    one.on('error', () => undefined);
    try {
      await expect(withAccessLock(one, { tenant: 't1', mode: 'shared' }, async (client) => {
        client.on('error', () => undefined);
        await client.query('SELECT pg_terminate_backend(pg_backend_pid())');
      })).rejects.toMatchObject({ code: '57P01' });
      await withAccessLock(one, { tenant: 't1', mode: 'exclusive', lockTimeoutMs: 1000 }, async () => undefined);
    } finally {
      await one.end();
    }
  });

  it('runs again after a deadlock over rows', async () => {
    for (const id of ['a', 'b']) await facts.object('Ward', id);
    const met = [signal(), signal()];
    let runs = 0;
    const lockBoth = (mine: number, ids: [string, string]): Promise<void> =>
      withAccessLock(pool, { tenant: 't1', mode: 'shared' }, async (client) => {
        runs++;
        const lock = (id: string) => client.query(`SELECT 1 FROM ${facts.table('Ward')} WHERE "_id" = $1 FOR UPDATE`, [id]);
        await lock(ids[0]);
        met[mine]!.send();
        await met[1 - mine]!.done;
        await lock(ids[1]);
        await client.query(`INSERT INTO "${facts.name}"."written" ("who") VALUES ($1)`, [ids[0]]);
      });
    await Promise.all([start(lockBoth(0, ['a', 'b'])), start(lockBoth(1, ['b', 'a']))]);
    expect(runs).toBe(3);
    expect((await written()).sort()).toEqual(['a', 'b']);
  });

  it('holds under load: a removal has seen every action that relied on what it removes', { timeout: 30_000 }, async () => {
    const PATIENTS = Array.from({ length: 24 }, (_, n) => `p${n}`);
    await facts.object('Ward', 'w');
    for (const id of PATIENTS) {
      await facts.object('Patient', id);
      await facts.decide('Patient', id, CARE, 'granted');
      await facts.grant('Patient', id, 'clinician', 'ann');
    }
    const sql = accessSql(facts).withConsent.check('patient', 'viewer');
    const written = `"${facts.name}"."written"`;
    let stop = false;
    let allowed = 0;
    let refused = 0;
    const actor = async (who: number): Promise<void> => {
      for (let n = who; !stop; n += 7) {
        const id = PATIENTS[n % PATIENTS.length]!;
        const ok = await withAccessLock(pool, { tenant: 't1', mode: lockFor({ kind: 'createObject' }) }, async (client) => {
          const { rows } = await client.query<{ allowed: boolean }>(sql, ['t1', 'ann', id]);
          await client.query('SELECT pg_sleep(random() * 0.004)');
          if (rows[0]!.allowed) await client.query(`INSERT INTO ${written} ("who", "about") VALUES ($1, $2)`, [who, id]);
          return rows[0]!.allowed;
        });
        if (ok) allowed++; else refused++;
      }
    };
    // What each removal saw, just before it committed. Reading afterwards would also
    // count an action that slipped in between the commit and the reading.
    const seen = new Map<string, number>();
    const actors = Array.from({ length: 8 }, (_, who) => start(actor(who)));
    /** Go on when the actors have done this much more, however fast the machine is. */
    const progress = async (more: number): Promise<void> => {
      const target = allowed + refused + more;
      while (allowed + refused < target) await Promise.race([...actors, new Promise((resolve) => setTimeout(resolve, 2))]);
    };
    try {
      for (const id of PATIENTS) {
        await progress(12);
        await withAccessLock(pool, { tenant: 't1', mode: lockFor({ kind: 'revoke' }) }, async (client) => {
          await client.query(`DELETE FROM "${facts.accessName}"."grants" WHERE "object_id" = $1`, [id]);
          const { rows } = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${written} WHERE "about" = $1`, [id]);
          seen.set(id, rows[0]!.n);
        });
      }
      await progress(12);
    } finally {
      stop = true;
      await Promise.all(actors);
    }
    const { rows } = await pool.query<{ about: string; n: number }>(`SELECT "about", count(*)::int AS n FROM ${written} GROUP BY 1`);
    expect(allowed).toBeGreaterThan(PATIENTS.length);
    expect(refused).toBeGreaterThan(PATIENTS.length);
    const late = rows.filter(({ about: id, n }) => n !== seen.get(id));
    expect(late, 'written after the removal').toEqual([]);
  });
});
