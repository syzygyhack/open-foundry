/**
 * Lists for users who see a few, thousands or nearly all of many objects. Each takes
 * another way through `readPage`, and every way must give the same rows.
 *
 * Set PG_TEST_URL.
 */
import { parseAccessRules } from '@openfoundry/odl';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AccessDatabase, AccessSql, Place, VisibleQuestion } from '../index.js';
import { countVisible, createAccessSql, readPage } from '../index.js';
import { Facts, readSchema } from './fixture.js';
import { CARE, accessSql, schema } from './hospital.js';

const PG_TEST_URL = process.env['PG_TEST_URL'];
const ALL = 75_000;
/** Exactly 10,001 follow, one more than a scan looks at. */
const LAST_SCAN = ALL - 10_001;

/** Which patients are on the ward of each user, by number. They arrived in that order. */
const WARDS: Record<string, (n: number) => boolean> = {
  few: (n) => n % 15_000 === 7,
  everyone: () => true,
  // More than a scan finds in time, and all at the end.
  late: (n) => n > ALL - 20_000,
  // Nearly all, with a gap that is longer than a scan.
  gap: (n) => n <= 100 || n > 10_500,
  // Nobody after these.
  early: (n) => n <= 13_000,
};

describe.skipIf(!PG_TEST_URL)('lists of what a user may see', () => {
  let db: pg.Client;
  let facts: Facts;
  let sql: AccessSql;
  let ways: string[] = [];
  /** Notes where each query starts. */
  const watched: AccessDatabase = {
    query: (text, values) => {
      if (text.includes('ORDER BY')) ways.push(text.includes('"_found"') ? 'grants' : values?.at(-1) === null ? 'all objects' : 'objects');
      if (text.includes('AS "found"')) ways.push(text.includes('"_r"') ? 'grants' : 'objects');
      return db.query(text, values) as never;
    },
  };
  const direct: AccessDatabase = { query: (text, values) => db.query(text, values) as never };

  beforeAll(async () => {
    db = new pg.Client(PG_TEST_URL);
    await db.connect();
    await db.query('SET jit = off');
    facts = await Facts.create(db, schema);
    sql = accessSql(facts);
    // The third is deleted. The tenth refused, everyone else agreed.
    await db.query(`INSERT INTO ${facts.table('Patient')} ("_tenant_id", "_id", "_type", "_created_at", "_deleted_at")
      SELECT 't1', 'p' || n, 'Patient', timestamptz '2026-01-01Z' + n * interval '1 second', CASE WHEN n = 3 THEN now() END FROM generate_series(1, ${ALL}) n`);
    await db.query(`INSERT INTO "${facts.accessName}"."consent" ("tenant_id", "subject_type", "subject_id", "purpose", "decision")
      SELECT 't1', 'Patient', 'p' || n, '${CARE}', CASE n WHEN 10 THEN 'refused' ELSE 'granted' END FROM generate_series(1, ${ALL}) n`);
    // Another tenant's, all older: they must not count as looked at.
    await db.query(`INSERT INTO ${facts.table('Patient')} ("_tenant_id", "_id", "_type", "_created_at")
      SELECT 't2', 'p' || n, 'Patient', timestamptz '2025-01-01Z' + n * interval '1 second' FROM generate_series(1, 11000) n`);
    for (const [user, sees] of Object.entries(WARDS)) {
      await facts.object('Ward', user);
      await facts.grant('Ward', user, 'assigned', user);
      await db.query(`INSERT INTO ${facts.table('AdmittedTo')} ("_tenant_id", "_id", "_type", "_from_type", "_from_id", "_to_type", "_to_id")
        SELECT 't1', $1 || n, 'AdmittedTo', 'Patient', 'p' || n, 'Ward', $1 FROM unnest($2::int[]) n`, [user, Array.from({ length: ALL }, (_, i) => i + 1).filter(sees)]);
    }
    await db.query(`CREATE INDEX ON ${facts.table('Patient')} ("_tenant_id", "_created_at", "_id") WHERE "_deleted_at" IS NULL`);
    await db.query('ANALYZE');
  }, 60_000);
  afterAll(async () => {
    await facts?.close();
    await db?.end();
  });

  const question = (user: string, purpose?: string): VisibleQuestion => ({ type: 'patient', permission: 'viewer', tenant: 't1', user, ...(purpose ? { purpose } : { permissionOnly: true }) });
  const position = (n: number) => ({ at: String((Date.UTC(2026, 0, 1) + n * 1000) * 1000), id: `p${n}` });
  /** Worked out from the numbers alone. */
  const expected = (user: string, purpose: string | undefined, after: number, limit: number): string[] => {
    const ids: string[] = [];
    for (let n = after + 1; n <= ALL && ids.length < limit; n++) if (WARDS[user]?.(n) && n !== 3 && !(purpose && n === 10)) ids.push(`p${n}`);
    return ids;
  };

  it.each<[string, number, string[]]>([
    ['few', 0, ['grants']],
    ['few', 20_000, ['grants']],
    ['nobody', 0, ['grants']],
    ['everyone', 0, ['objects']],
    ['everyone', 40_000, ['objects']],
    ['everyone', ALL - 5, ['objects', 'all objects']],
    ['late', 0, ['objects', 'grants']],
    ['late', ALL - 15_000, ['objects']],
    ['gap', 0, ['objects']],
    ['gap', 100, ['objects', 'all objects']],
    ['early', 13_000, ['objects', 'grants']],
  ])('%s, after number %i, by way of %j', async (user, after, way) => {
    for (const purpose of [undefined, CARE]) {
      ways = [];
      const { rows, next } = await readPage<{ _id: string }>(watched, sql, question(user, purpose), 50, after ? position(after) : undefined);
      expect(rows.map((row) => row._id)).toEqual(expected(user, purpose, after, 50));
      expect(next?.id).toBe(expected(user, purpose, after, 51).length > 50 ? rows[49]!._id : undefined);
      expect(ways).toEqual(way);
    }
  });

  it.each<[string, number, number, string?]>([
    ['few', 10_000, 5],
    ['nobody', 10_000, 0],
    ['late', 10_000, 10_001],
    ['late', 19_999, 20_000],
    ['late', 20_000, 20_000],
    ['early', 20_000, 12_999],
    ['early', 20_000, 12_998, CARE],
  ])('counts what %s sees, up to %i: %i', async (user, max, count, purpose) => {
    expect(await countVisible(direct, sql, question(user, purpose), max)).toBe(count);
  });

  it('counts each object once, however many ways lead to it', async () => {
    // One patient on five wards, which come first, and two more on the last.
    for (const [ward, numbers] of [['same0', [21]], ['same1', [21]], ['same2', [21]], ['same3', [21]], ['same4', [21]], ['then', [22, 23]]] as const) {
      await facts.object('Ward', ward);
      await facts.grant('Ward', ward, 'assigned', 'often');
      for (const n of numbers) await facts.link('AdmittedTo', `p${n}`, ward);
    }
    for (const max of [1, 2, 3, 4, 5, 100]) expect(await countVisible(direct, sql, question('often'), max), `up to ${max}`).toBe(Math.min(3, max + 1));
    expect((await readPage<{ _id: string }>(direct, sql, question('often'), 51)).rows.map((row) => row._id)).toEqual(['p21', 'p22', 'p23']);
  });

  it('looks at the objects when nearly everything found is a repeat', async () => {
    for (let ward = 0; ward < 35; ward++) {
      await facts.object('Ward', `again${ward}`);
      await facts.grant('Ward', `again${ward}`, 'assigned', 'again');
      await facts.link('AdmittedTo', 'p31', `again${ward}`);
    }
    ways = [];
    expect(await countVisible(watched, sql, question('again'), 2)).toBe(1);
    expect(ways).toEqual(['grants', 'grants', 'objects']);
    for (const n of [32, 33, 34]) await facts.link('AdmittedTo', `p${n}`, 'again0');
    expect(await countVisible(watched, sql, question('again'), 2)).toBe(3);
    expect(await countVisible(watched, sql, question('again'), 3)).toBe(4);
    expect(await countVisible(watched, sql, question('again'), 4)).toBe(4);
  });

  it('goes on exactly where a page ended, within one millisecond', async () => {
    await facts.object('Ward', 'burst');
    await facts.grant('Ward', 'burst', 'assigned', 'burst');
    const ids = Array.from({ length: 7 }, (_, n) => `burst${n}`);
    await db.query(`INSERT INTO ${facts.table('Patient')} ("_tenant_id", "_id", "_type", "_created_at")
      SELECT 't1', 'burst' || n, 'Patient', timestamptz '2025-06-01 12:00:00.123456Z' + (n / 2) * interval '1 microsecond' FROM generate_series(0, 6) n`);
    for (const id of ids) await facts.link('AdmittedTo', id, 'burst');
    for (const limit of [1, 2, 3, 7]) {
      const seen: string[] = [];
      let next: Place | undefined;
      for (let pages = 0; pages < 10; pages++) {
        const page = await readPage<{ _id: string }>(direct, sql, question('burst'), limit, next);
        seen.push(...page.rows.map((row) => row._id));
        expect(Object.keys(page.rows[0] ?? {})).not.toContain('_place');
        next = page.next;
        // Never an empty page at the end.
        expect(page.rows.length).toBeGreaterThan(0);
        if (!next) break;
      }
      expect(seen, `${limit} at a time`).toEqual(ids);
    }
  });

  it('loses nothing when others delete meanwhile', async () => {
    // Someone with enough to look at the objects first, but only the last one after the
    // place, one further than a scan goes. Then one before it is deleted.
    await facts.object('Ward', 'last');
    await facts.grant('Ward', 'last', 'assigned', 'last');
    await db.query(`INSERT INTO ${facts.table('AdmittedTo')} ("_tenant_id", "_id", "_type", "_from_type", "_from_id", "_to_type", "_to_id")
      SELECT 't1', 'last' || n, 'AdmittedTo', 'Patient', 'p' || n, 'Ward', 'last' FROM generate_series(1, ${ALL}) n WHERE n <= 20000 OR n = ${ALL}`);
    let scans = 0;
    const { rows } = await readPage<{ _id: string }>({
      query: async (text, values) => {
        const result = await db.query(text, values);
        if (text.includes('ORDER BY') && ++scans === 1) await db.query(`UPDATE ${facts.table('Patient')} SET "_deleted_at" = now() WHERE "_tenant_id" = 't1' AND "_id" = 'p${ALL - 5000}'`);
        return result as never;
      },
    }, sql, question('last'), 51, position(LAST_SCAN));
    expect(rows.map((row) => row._id)).toEqual([`p${ALL}`]);
    expect(scans, 'the scan alone did not find it').toBe(2);
  });

  it('does not take a forgotten purpose for a question without one', async () => {
    const { permissionOnly: _, ...forgotten } = question('few');
    for (const asked of [forgotten, { ...forgotten, purpose: undefined }, { ...forgotten, permissionOnly: false }] as unknown as VisibleQuestion[]) {
      await expect(readPage(direct, sql, asked, 10)).rejects.toThrow(/without a purpose/);
      await expect(countVisible(direct, sql, asked, 10)).rejects.toThrow(/without a purpose/);
    }
    expect((await readPage(direct, sql, { ...forgotten, purpose: null } as VisibleQuestion, 10)).rows).toEqual([]);
  });

  it('refuses a number of rows that makes no sense', async () => {
    for (const n of [0, -1, 1.5, NaN]) {
      await expect(readPage(direct, sql, question('few'), n)).rejects.toThrow(RangeError);
      await expect(countVisible(direct, sql, question('few'), n)).rejects.toThrow(RangeError);
    }
  });
});

it.skipIf(!PG_TEST_URL)('stays quick when everything belongs to everything', { timeout: 20_000 }, async () => {
  // Five layers of 100 teams, each part of all in the next: ten billion ways to the 100 at the top.
  const teams = readSchema(`type Team @objectType { id: ID! @primary name: String }
    type PartOf @linkType(from: "Team", to: "Team", cardinality: MANY_TO_MANY) { id: ID! @primary }`);
  const db = new pg.Client(PG_TEST_URL);
  await db.connect();
  const facts = await Facts.create(db, teams);
  try {
    await db.query(`SET statement_timeout = '3s'; SET jit = off`);
    await db.query(`INSERT INTO ${facts.table('Team')} ("_tenant_id", "_id", "_type") SELECT 't1', concat(l, '_', a), 'Team' FROM generate_series(0, 4) l, generate_series(0, 99) a`);
    await db.query(`INSERT INTO ${facts.table('PartOf')} ("_tenant_id", "_id", "_type", "_from_type", "_from_id", "_to_type", "_to_id")
      SELECT 't1', concat(l, '-', a, '-', b), 'PartOf', 'Team', concat(l, '_', a), 'Team', concat(l - 1, '_', b) FROM generate_series(1, 4) l, generate_series(0, 99) a, generate_series(0, 99) b`);
    for (let n = 0; n < 100; n++) await facts.grant('Team', `0_${n}`, 'member', 'ann');
    await db.query('ANALYZE');
    const sql = createAccessSql({
      schema: teams, dataSchema: facts.name, accessSchema: facts.accessName, sources: { 'team.part_of': { kind: 'link', link: 'PartOf', objectIs: 'from' } },
      rules: parseAccessRules(`type user
        type team
          relations
            define part_of: [team]
            define member: [user]
            define above_1: member from part_of
            define above_2: above_1 from part_of
            define above_3: above_2 from part_of
            define above_4: above_3 from part_of`),
    });
    const question: VisibleQuestion = { type: 'team', permission: 'above_4', tenant: 't1', user: 'ann', permissionOnly: true };
    const ask: AccessDatabase = { query: (text, values) => db.query(text, values) as never };
    expect((await readPage<{ _id: string }>(ask, sql, question, 200)).rows).toHaveLength(100);
    expect(await countVisible(ask, sql, question, 200)).toBe(100);
    // And with nothing at the top: the probe finds no object to stop at.
    await db.query(`DELETE FROM ${facts.table('PartOf')} WHERE "_from_id" LIKE '4%'`);
    expect((await readPage(ask, sql, question, 100)).rows).toEqual([]);
  } finally {
    await db.query('SET statement_timeout = 0');
    await facts.close();
    await db.end();
  }
});
