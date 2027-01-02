/**
 * What the gateway asks of the permission checks: who may have what of some objects, and
 * lists, searches and totals of what one caller may see.
 *
 * Set PG_TEST_URL.
 */
import { randomUUID } from 'node:crypto';
import type { FilterExpression } from '@openfoundry/spi';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PostgresStorageProvider } from '../../postgres-storage-provider.js';
import { PostgresGrantStore } from '../grants.js';
import { createAccessSql } from '../index.js';
import { SMALL } from '../lists.js';
import type { Caller, VisibleObject } from '../postgres-access.js';
import { PostgresAccess } from '../postgres-access.js';
import { CARE, consent, rules, schema, sources } from './hospital.js';

const PG_TEST_URL = process.env['PG_TEST_URL'];
/** More than one query of storage gives, of which only the last ones consent. */
const PATIENTS = 1_200;
const CONSENT = PATIENTS - 5;

describe.skipIf(!PG_TEST_URL)('PostgresAccess', () => {
  const dataSchema = `seen_${randomUUID().replaceAll('-', '')}`;
  const accessSchema = `${dataSchema}_access`;
  const tenant = { tenantId: 't1', actorId: 'test' };
  const every: FilterExpression = { and: [] };
  const ann = { tenantId: 't1', userId: 'ann' };
  const all = { tenantId: 't1', userId: 'all' };
  let storage: PostgresStorageProvider;
  let access: PostgresAccess;
  /** The statements that were run, to see where a list begins. */
  const asked: string[] = [];

  const grant = (type: string, id: string, relation: string, user: string, tenantId = 't1') => storage.pool.query(
    `INSERT INTO "${accessSchema}"."grants" ("tenant_id", "object_type", "object_id", "relation", "user_id") VALUES ($1, $2, $3, $4, $5)`, [tenantId, type, id, relation, user],
  );

  beforeAll(async () => {
    const url = new URL(PG_TEST_URL!);
    storage = new PostgresStorageProvider({
      host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1),
      user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), maxPoolSize: 3, dataSchema,
    });
    const { pool } = storage;
    await pool.query(`CREATE SCHEMA "${dataSchema}"`);
    await storage.applySchema(tenant, {
      version: 1,
      objectTypes: schema.objectTypes.map(({ name, fields }) => ({ name, properties: fields.filter((f) => f.name !== 'id').map((f) => ({ name: f.name, type: f.type.name })) })),
      linkTypes: schema.linkTypes.map(({ name, from, to, cardinality }) => ({ name, fromType: from, toType: to, cardinality, properties: [] })),
    });
    const { generateAccessDDL } = await import('../index.js');
    await pool.query(generateAccessDDL(accessSchema).join('\n'));
    access = new PostgresAccess(storage, createAccessSql({ rules, schema, sources, consent, dataSchema, accessSchema }));

    for (const t of ['t1', 't2']) {
      await pool.query(`INSERT INTO "${dataSchema}"."patient" ("_tenant_id", "_id", "_type", "name", "_created_at")
        SELECT $1, 'p' || n, 'Patient', CASE WHEN n % 2 = 0 THEN 'Even' ELSE 'Odd' END || ' ' || $1, timestamptz '2026-01-01Z' + n * interval '1 second' FROM generate_series(${PATIENTS}, 1, -1) n`, [t]);
    }
    await pool.query(`INSERT INTO "${accessSchema}"."consent" ("tenant_id", "subject_type", "subject_id", "purpose", "decision")
      SELECT 't1', 'Patient', 'p' || n, $1, 'granted' FROM generate_series(${CONSENT + 1}, ${PATIENTS}) n`, [CARE]);
    await pool.query(`INSERT INTO "${dataSchema}"."ward" ("_tenant_id", "_id", "_type") VALUES ('t1', 'w', 'Ward')`);
    await pool.query(`INSERT INTO "${dataSchema}"."admitted_to" ("_tenant_id", "_id", "_type", "_from_type", "_from_id", "_to_type", "_to_id")
      SELECT 't1', 'a' || n, 'AdmittedTo', 'Patient', 'p' || n, 'Ward', 'w' FROM generate_series(1, ${PATIENTS}) n`);
    await grant('Ward', 'w', 'assigned', 'all');
    // Ann has three, of whom two consent. In the other tenant she has another one, and p1 is there too.
    for (const id of ['p1', `p${PATIENTS - 1}`, `p${PATIENTS}`]) await grant('Patient', id, 'clinician', 'ann');
    await grant('Patient', 'p7', 'clinician', 'ann', 't2');
    const query = pool.query.bind(pool) as (...args: unknown[]) => unknown;
    pool.query = ((...args: unknown[]) => { asked.push(String(args[0])); return query(...args); }) as typeof pool.query;
  }, 60_000);
  afterAll(async () => {
    await storage?.pool.query(`DROP SCHEMA "${dataSchema}", "${accessSchema}" CASCADE`);
    await storage?.close();
  });

  const consenting = [PATIENTS - 4, PATIENTS - 3, PATIENTS - 2, PATIENTS - 1, PATIENTS].map((n) => `p${n}`);

  it('says of each object whether the caller may have it, or whether somebody withholds it', async () => {
    const answer = await access.standing(ann, 'viewer', 'Patient', ['p1', 'p1', 'p2', `p${PATIENTS}`, 'nobody']);
    expect([...answer].map(([id, { is }]) => [id, is]).sort()).toEqual([['p1', 'withheld'], [`p${PATIENTS}`, 'allowed']]);
    expect(answer.get(`p${PATIENTS}`)!.about).toEqual([{ type: 'Patient', id: `p${PATIENTS}`, purpose: CARE, ground: 'consent' }]);
    expect(answer.get('p1')!.about).toEqual([{ type: 'Patient', id: 'p1', purpose: CARE }]);
    expect((await access.standing(ann, 'viewer', 'Patient', [])).size).toBe(0);
    expect((await access.standing({ ...ann, tenantId: 't2' }, 'viewer', 'Patient', ['p1', 'p7']))).toEqual(new Map([['p7', { is: 'withheld', about: [{ type: 'Patient', id: 'p7', purpose: CARE }] }]]));
  });

  it('says who consents, whether or not the caller has a permission', async () => {
    const ids = ['p1', `p${PATIENTS - 2}`, 'nobody'];
    const one = new Map([[`p${PATIENTS - 2}`, [{ type: 'Patient', id: `p${PATIENTS - 2}`, purpose: CARE, ground: 'consent' }]]]);
    expect(await access.consenting(ann, 'Patient', ids)).toEqual(one);
    expect(await access.allowing(ann, 'Patient', ids)).toEqual(one);
    expect((await access.allowing(ann, 'Patient', [])).size).toBe(0);
  });

  it('lists what the caller may see, with an exact total, beyond the first thousand', async () => {
    const { items, totalCount, hasNextPage } = await access.visible(all).query('Patient', every, { limit: 3, offset: 0 });
    expect(items.map((o) => o._id)).toEqual(consenting.slice(0, 3));
    expect([totalCount, hasNextPage]).toEqual([5, true]);
    // With what let the caller in, from the same query.
    const found = [...items, ...(await access.visible(all).named('Patient', [consenting[0]!])), ...(await access.visible(all).search('Patient', { query: 'p', limit: 1 })).hits.map(({ object }) => object)] as VisibleObject[];
    expect(found.map((o) => o._about)).toEqual(found.map((o) => [{ type: 'Patient', id: o._id, purpose: CARE, ground: 'consent' }]));
    const rest = await access.visible(all).query('Patient', every, { limit: 3, offset: 3 });
    expect([rest.items.map((o) => o._id), rest.totalCount, rest.hasNextPage]).toEqual([consenting.slice(3), 5, false]);
  });

  it('adds the filter and the order of the caller to what they may see', async () => {
    const even: FilterExpression = { field: 'name', operator: 'contains', value: 'Even' };
    const visible = access.visible(all);
    const ids = async (filter: FilterExpression, orderBy: { field: string; direction: 'asc' | 'desc' }[] = []) => (await visible.query('Patient', filter, { orderBy, limit: 10 })).items.map((o) => o._id);
    expect(await ids(even)).toEqual(consenting.filter((_, n) => n % 2 === 0));
    // A filter that matches everything opens nothing.
    expect(await ids({ or: [even, { not: even }, { field: '_id', operator: 'eq', value: 'p1' }] })).toEqual(consenting);
    expect(await ids({ field: '_id', operator: 'eq', value: 'p1' })).toEqual([]);
    expect(await ids(every, [{ field: '_id', direction: 'desc' }])).toEqual([...consenting].reverse());
    // Those that are equal in the order asked for come oldest first, so that a page does not depend on the plan.
    expect(await ids(every, [{ field: 'name', direction: 'desc' }])).toEqual([1, 3, 0, 2, 4].map((n) => consenting[n]));
  });

  it('pages through all that the caller may see, and nothing else, whether that is little or much', async () => {
    const annSees = [`p${PATIENTS - 1}`, `p${PATIENTS}`];
    // Each from what was granted, and from the objects.
    const forms = [access, new PostgresAccess(storage, createAccessSql({ rules, schema, sources, consent, dataSchema, accessSchema }), { few: 0 })];
    for (const [form, caller, expected] of forms.flatMap((one) => [[one, ann, annSees], [one, all, consenting]] as const)) {
      const visible = form.visible(caller);
      for (const orderBy of [[], [{ field: 'name', direction: 'desc' as const }], [{ field: 'name', direction: 'asc' as const }, { field: '_id', direction: 'desc' as const }]]) {
        const whole = (await visible.query('Patient', every, { orderBy, limit: 50 })).items.map((o) => o._id);
        expect([...whole].sort()).toEqual([...expected].sort());
        for (const [edge, backwards] of [['after', false], ['before', true]] as const) {
          const pages: string[][] = [];
          let place: string | undefined;
          for (let more = true; more;) {
            const page = await visible.query('Patient', every, { orderBy, limit: 2, count: 'bounded', ...(backwards && { fromEnd: true }), ...(place !== undefined && { [edge]: place }) });
            expect([page.totalCount, page.items.length > 0]).toEqual([expected.length, true]);
            expect(page.items.map((o) => (o as VisibleObject)._about?.[0]?.ground)).toEqual(page.items.map(() => 'consent'));
            pages.push(page.items.map((o) => o._id));
            place = backwards ? page.places[0] : page.places.at(-1);
            more = page.hasNextPage;
          }
          expect((backwards ? pages.reverse() : pages).flat(), `${caller.userId}, ${edge}`).toEqual(whole);
        }
      }
      // A place that somebody made up begins a page elsewhere, and opens nothing.
      const from = await visible.query('Patient', every, { after: JSON.stringify(['_createdAt asc, _id asc', '2000-01-01 00:00:00+00', '']), limit: 50 });
      expect(from.items.map((o) => o._id).sort()).toEqual([...expected].sort());
    }
  });

  it('counts up to 10,000, and the page is of the same moment', async () => {
    const other = { tenantId: 't3', actorId: 'test' };
    const add = (from: number, to: number) => storage.pool.query(`INSERT INTO "${dataSchema}"."patient" ("_tenant_id", "_id", "_type", "name") SELECT 't3', 'q' || n, 'Patient', 'x' FROM generate_series($1::int, $2::int) n`, [from, to]);
    const total = async (count: 'exact' | 'bounded' | 'none') => (await storage.queryObjects(other, 'Patient', every, { limit: 1, count })).totalCount;
    await add(1, 2);
    // Somebody adds one between the total and the page.
    const mine = await storage.pool.connect();
    const real = mine.query.bind(mine) as (...args: unknown[]) => Promise<unknown>;
    let added = 0;
    mine.query = (async (...args: unknown[]) => {
      const answer = await real(...args);
      if (/count\(/.test(String(args[0]))) { added += 1; await add(3, 3); }
      return answer;
    }) as never;
    const connect = vi.spyOn(storage.pool, 'connect').mockImplementationOnce(async () => mine);
    const page = await storage.queryObjects(other, 'Patient', every, { count: 'bounded' });
    connect.mockRestore();
    mine.query = real as never;
    expect([added, page.totalCount, page.items.length]).toEqual([1, 2, 2]);
    await add(4, 10_000);
    expect([await total('bounded'), await total('exact'), await total('none')]).toEqual([10_000, 10_000, null]);
    await add(10_001, 10_001);
    expect([await total('bounded'), await total('exact')]).toEqual([null, 10_001]);
  });

  it('looks for one object by its ID where that is quick, also before the table has statistics', async () => {
    const { rows } = await storage.pool.query<{ 'QUERY PLAN': string }>(`EXPLAIN SELECT 1 FROM "${dataSchema}"."patient" WHERE "_tenant_id" = 't1' AND "_id" = 'p7' AND "_deleted_at" IS NULL`);
    const plan = rows.map((row) => row['QUERY PLAN']).join('\n');
    expect(plan).toContain('patient_pkey');
    const { rows: indexes } = await storage.pool.query(`SELECT 1 FROM pg_indexes WHERE schemaname = $1 AND indexname = '_page_patient'`, [dataSchema]);
    expect(indexes).toHaveLength(1);
  });

  describe('the links of objects', () => {
    const ask = { linkType: 'AdmittedTo', direction: 'inbound' as const, limit: 1000, count: true };
    /** All patients in the ward, in the order of their links. */
    const order = async (): Promise<string[]> => (await storage.pool.query<{ id: string }>(`SELECT "_from_id" id FROM "${dataSchema}"."admitted_to" WHERE "_tenant_id" = 't1' AND "_to_id" = 'w' AND "_deleted_at" IS NULL ORDER BY "_created_at", "_id"`)).rows.map(({ id }) => id);
    const from = (page: { links: { link: { _fromId: string } }[] } | undefined): string[] => page!.links.map(({ link }) => link._fromId);

    it('are those to what the caller may see, with the ground for each', async () => {
      const page = (await access.linked(all, ask, ['w'])).get('w')!;
      expect(from(page)).toEqual((await order()).filter((id) => consenting.includes(id)));
      expect([page.total, page.more]).toEqual([5, false]);
      for (const { link, far } of page.links) expect([link._type, link._toId, far]).toEqual(['AdmittedTo', 'w', { is: 'allowed', about: [{ type: 'Patient', id: link._fromId, purpose: CARE, ground: 'consent' }] }]);
      // Somebody else is led to others by the same links, and nobody is by those of another tenant.
      expect(from((await access.linked(ann, ask, ['w'])).get('w')).sort()).toEqual([`p${PATIENTS - 1}`, `p${PATIENTS}`].sort());
      expect((await access.linked({ tenantId: 't2', userId: 'all' }, ask, ['w'])).get('w')).toEqual({ links: [], more: false, total: 0 });
    });

    it('tell of those who are withheld only if that is asked for, and never of those without permission', async () => {
      const page = (await access.linked(ann, { ...ask, withheld: true }, ['w'])).get('w')!;
      expect(page.links.map(({ link, far }) => [link._fromId, far.is]).sort()).toEqual([['p1', 'withheld'], [`p${PATIENTS - 1}`, 'allowed'], [`p${PATIENTS}`, 'allowed']]);
      expect(page.total).toBe(3);
    });

    it('come a page at a time, by place and by offset', async () => {
      const whole = (await order()).filter((id) => consenting.includes(id));
      const pages: string[][] = [];
      let after: string | undefined;
      for (let more = true; more;) {
        const page = (await access.linked(all, { ...ask, limit: 2, after }, ['w'])).get('w')!;
        expect(page.total).toBe(5);
        pages.push(from(page));
        after = page.links.at(-1)!.place;
        more = page.more;
      }
      expect(pages).toEqual([whole.slice(0, 2), whole.slice(2, 4), whole.slice(4)]);
      expect(from((await access.linked(all, { ...ask, limit: 2, offset: 3 }, ['w'])).get('w'))).toEqual(whole.slice(3, 5));
      await expect(access.linked(all, { ...ask, after: '["x"]' }, ['w'])).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      await expect(access.linked(all, { ...ask, after: JSON.stringify(['_createdAt asc, _id asc', 'no time', 'x']) }, ['w'])).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    });

    it('have a page of their own for each object, and none is counted if nobody asks', async () => {
      const pages = await access.linked(all, { linkType: 'AdmittedTo', direction: 'outbound', limit: 1, count: false }, [`p${PATIENTS}`, 'p1', 'nobody', `p${PATIENTS}`]);
      expect([...pages].map(([id, { links, more, total }]) => [id, links.map(({ link }) => link._toId), more, total])).toEqual([[`p${PATIENTS}`, ['w'], false, null], ['p1', ['w'], false, null], ['nobody', [], false, null]]);
      expect(await access.linked(all, ask, [])).toEqual(new Map());
    });

    it('are not those that store other types than their own, and these hide no other', async () => {
      const id = `p${PATIENTS}`;
      const whole = from((await access.linked(all, ask, ['w'])).get('w'));
      for (const [n, types] of [['X', 'Patient', 'Ward'], ['AdmittedTo', 'Ward', 'Ward'], ['AdmittedTo', 'Patient', 'Patient']].entries()) {
        await storage.pool.query(`INSERT INTO "${dataSchema}"."admitted_to" ("_tenant_id", "_id", "_type", "_from_type", "_to_type", "_from_id", "_to_id", "_created_at") VALUES ('t1', $1, $2, $3, $4, $5, 'w', '2019-01-01Z')`, [`wrong${n}`, ...types, id]);
      }
      try {
        for (const once of [false, true]) {
          const page = (await access.linked(all, { ...ask, once }, ['w'])).get('w')!;
          expect([from(page), page.total], String(once)).toEqual([whole, 5]);
        }
      } finally { await storage.pool.query(`DELETE FROM "${dataSchema}"."admitted_to" WHERE "_id" LIKE 'wrong%'`); }
    });

    it('do not lead to an object twice on two pages, nor to one that is deleted', async () => {
      const [first, second] = (await order()).filter((id) => consenting.includes(id)) as [string, string];
      const add = (name: string, id: string) => storage.pool.query(`INSERT INTO "${dataSchema}"."admitted_to" ("_tenant_id", "_id", "_type", "_from_type", "_from_id", "_to_type", "_to_id", "_created_at") VALUES ('t1', $1, 'AdmittedTo', 'Patient', $2, 'Ward', 'w', '2099-01-01Z')`, [name, id]);
      await add('again1', first);
      await add('again2', second);
      try {
        const seen: string[] = [];
        let after: string | undefined;
        for (let more = true; more;) {
          const page = (await access.linked(all, { ...ask, once: true, limit: 2, after }, ['w'])).get('w')!;
          expect(page.total).toBe(5);
          seen.push(...from(page));
          ({ more } = page);
          after = page.links.at(-1)!.place;
        }
        expect([...seen].sort()).toEqual([...consenting].sort());
        await storage.pool.query(`UPDATE "${dataSchema}"."patient" SET "_deleted_at" = now() WHERE "_tenant_id" = 't1' AND "_id" = $1`, [first]);
        const page = (await access.linked(all, { ...ask, history: true }, ['w'])).get('w')!;
        expect([from(page).includes(first), page.total]).toEqual([false, 5]);
      } finally {
        await storage.pool.query(`UPDATE "${dataSchema}"."patient" SET "_deleted_at" = NULL WHERE "_tenant_id" = 't1' AND "_id" = $1`, [first]);
        await storage.pool.query(`DELETE FROM "${dataSchema}"."admitted_to" WHERE "_id" LIKE 'again%'`);
      }
    });

    it('are counted up to 10,000, also if no link is asked for', async () => {
      const { pool } = storage;
      const add = async (begin: number, end: number) => {
        await pool.query(`INSERT INTO "${dataSchema}"."patient" ("_tenant_id", "_id", "_type", "name") SELECT 't4', 'z' || n, 'Patient', 'x' FROM generate_series($1::int, $2::int) n`, [begin, end]);
        await pool.query(`INSERT INTO "${accessSchema}"."consent" ("tenant_id", "subject_type", "subject_id", "purpose", "decision") SELECT 't4', 'Patient', 'z' || n, $3, 'granted' FROM generate_series($1::int, $2::int) n`, [begin, end, CARE]);
        await pool.query(`INSERT INTO "${dataSchema}"."admitted_to" ("_tenant_id", "_id", "_type", "_from_type", "_from_id", "_to_type", "_to_id") SELECT 't4', 'z' || n, 'AdmittedTo', 'Patient', 'z' || n, 'Ward', 'big' FROM generate_series($1::int, $2::int) n`, [begin, end]);
      };
      const page = async () => { const { links, more, total } = (await access.linked({ tenantId: 't4', userId: 'all' }, { ...ask, limit: 0 }, ['big'])).get('big')!; return [links.length, more, total]; };
      await pool.query(`INSERT INTO "${dataSchema}"."ward" ("_tenant_id", "_id", "_type") VALUES ('t4', 'big', 'Ward')`);
      await grant('Ward', 'big', 'assigned', 'all', 't4');
      await add(1, 10_000);
      // As the database does by itself a while after so much was written.
      for (const table of ['patient', 'admitted_to']) await pool.query(`ANALYZE "${dataSchema}"."${table}"`);
      expect(await page()).toEqual([0, true, 10_000]);
      await add(10_001, 10_001);
      expect(await page()).toEqual([0, true, null]);
    });

    it('are those of the second attempt if the first one is lost', async () => {
      const connect = storage.pool.connect.bind(storage.pool);
      const mine = await connect();
      const real = mine.query.bind(mine) as (...args: unknown[]) => Promise<unknown>;
      mine.query = (async (...args: unknown[]) => {
        if (args[0] !== 'COMMIT') return real(...args);
        await real('ROLLBACK');
        mine.query = real as never;
        // Meanwhile all of them are over.
        await storage.pool.query(`UPDATE "${dataSchema}"."admitted_to" SET "_deleted_at" = now() WHERE "_id" = ANY ($1)`, [consenting.map((id) => id.replace('p', 'a'))]);
        throw new Error('read ECONNRESET');
      }) as never;
      const spy = vi.spyOn(storage.pool, 'connect').mockImplementationOnce(async () => mine);
      try {
        expect((await access.linked(all, { ...ask, limit: 2 }, ['w'])).get('w')).toEqual({ links: [], more: false, total: 0 });
      } finally {
        spy.mockRestore();
        mine.query = real as never;
        await storage.pool.query(`UPDATE "${dataSchema}"."admitted_to" SET "_deleted_at" = NULL WHERE "_id" = ANY ($1)`, [consenting.map((id) => id.replace('p', 'a'))]);
      }
    });

    it('can have ended, and lead to an object once if that is what is asked for', async () => {
      const id = `p${PATIENTS}`;
      const add = (name: string, deleted: boolean) => storage.pool.query(`INSERT INTO "${dataSchema}"."admitted_to" ("_tenant_id", "_id", "_type", "_from_type", "_from_id", "_to_type", "_to_id", "_created_at", "_deleted_at") VALUES ('t1', $1, 'AdmittedTo', 'Patient', $2, 'Ward', 'w', timestamptz '2020-01-01Z' + length($1) * interval '1 day', CASE WHEN $3 THEN now() END)`, [name, id, deleted]);
      await add('e1', true);
      await add('e22', true);
      const ask = { linkType: 'AdmittedTo', direction: 'outbound' as const, limit: 10, count: true };
      const ids = async (more: object) => { const page = (await access.linked(all, { ...ask, ...more }, [id])).get(id)!; return [page.links.map(({ link }) => link._id), page.total]; };
      const live = `a${PATIENTS}`;
      expect(await ids({})).toEqual([[live], 1]);
      expect(await ids({ history: true })).toEqual([['e1', 'e22', live], 3]);
      // The earliest link is the place of the object, on whatever page it is.
      expect(await ids({ history: true, once: true })).toEqual([['e1'], 1]);
      await storage.pool.query(`DELETE FROM "${dataSchema}"."admitted_to" WHERE "_id" IN ('e1', 'e22')`);
    });
  });

  it('searches what the caller may see', async () => {
    const found = await access.visible(all).search('Patient', { query: 'even', fields: ['name'], limit: 2, offset: 0 });
    expect([found.hits.map((h) => h.object._id), found.totalCount, found.hasNextPage]).toEqual([[consenting[0], consenting[2]], 3, true]);
    const past = await access.visible(all).search('Patient', { query: 'even', fields: ['name'], limit: 2, offset: 50 });
    expect([past.hits, past.totalCount]).toEqual([[], 3]);
    expect((await access.visible(ann).search('Patient', { query: 't1', limit: 10 })).hits.map((h) => h.object._id)).toEqual([`p${PATIENTS - 1}`, `p${PATIENTS}`]);
  });

  it('gives those of some objects that the caller may see, without a look at all the others', async () => {
    asked.length = 0;
    const ids = (await access.visible(ann).named('Patient', ['p1', `p${PATIENTS}`, `p${PATIENTS}`, 'p3', 'nobody'])).map((o) => o._id);
    expect(ids).toEqual([`p${PATIENTS}`]);
    expect(asked.some((sql) => sql.includes('ARRAY('))).toBe(false);
    expect(await access.visible(ann).named('Patient', [])).toEqual([]);
  });

  it('adds up what the caller may see', async () => {
    const { groups } = await access.visible(all).aggregate('Patient', { fields: [{ field: '*', fn: 'count', alias: 'n' }], groupBy: ['name'], orderBy: [{ field: 'n', direction: 'desc' }] });
    expect(groups.map((g) => [g.keys['name'], g.values['n']])).toEqual([['Even t1', 3], ['Odd t1', 2]]);
    // Groups that are equal in the order asked for do not change places between pages.
    const pages = await Promise.all([0, 1, 2, 3, 4].map((offset) => access.visible(all).aggregate('Patient', { fields: [{ field: '*', fn: 'count', alias: 'n' }], groupBy: ['_id'], orderBy: [{ field: 'n', direction: 'desc' }], limit: 1, offset })));
    expect(pages.map((page) => page.groups[0]!.keys['_id'])).toEqual(consenting);
    const mine = await access.visible(ann).aggregate('Patient', { fields: [{ field: '*', fn: 'count', alias: 'n' }] });
    expect(mine.groups[0]!.values['n']).toBe(2);
  });

  it('gives nothing to somebody without a grant, and nothing of another tenant', async () => {
    for (const caller of [{ tenantId: 't1', userId: 'nobody' }, { tenantId: 't2', userId: 'all' }, { tenantId: 't3', userId: 'ann' }]) {
      const visible = access.visible(caller);
      expect((await visible.query('Patient', every)).totalCount).toBe(0);
      expect((await visible.search('Patient', { query: 'even' })).totalCount).toBe(0);
      expect((await visible.aggregate('Patient', { fields: [{ field: '*', fn: 'count', alias: 'n' }] })).groups[0]?.values['n'] ?? 0).toBe(0);
    }
  });

  it.each([{ tenantId: 't1', userId: '' }, { tenantId: 't1', userId: ' ' }, { tenantId: '', userId: 'ann' }, { tenantId: 't1' } as unknown as Caller])('answers nobody who does not say who they are: %j', async (caller) => {
    // Even where everybody may do everything.
    const open = new PostgresAccess(storage, createAccessSql({ rules, schema, sources, consent, dataSchema, accessSchema, everyoneMay: true }));
    for (const one of [access, open]) {
      await expect(one.standing(caller, 'viewer', 'Patient', ['p1'])).rejects.toThrow(/caller/);
      await expect(one.consenting(caller, 'Patient', ['p1'])).rejects.toThrow(/caller/);
      await expect(one.allowing(caller, 'Patient', ['p1'])).rejects.toThrow(/caller/);
      expect(() => one.visible(caller)).toThrow(/caller/);
    }
  });

  it('shows nothing that is deleted, even if it is asked for', async () => {
    const { rows } = await storage.pool.query(`UPDATE "${dataSchema}"."patient" SET "_deleted_at" = now() WHERE "_tenant_id" = 't1' AND "_id" = $1 RETURNING "_id"`, [`p${PATIENTS}`]);
    expect(rows).toHaveLength(1);
    try {
      expect((await access.visible(ann).query('Patient', every, { includeDeleted: true })).items.map((o) => o._id)).toEqual([`p${PATIENTS - 1}`]);
    } finally {
      await storage.pool.query(`UPDATE "${dataSchema}"."patient" SET "_deleted_at" = NULL WHERE "_id" = $1`, [`p${PATIENTS}`]);
    }
  });

  it('starts at the grants for somebody who sees few, and at the objects for somebody who sees many, with the same answer', async () => {
    const startsAt = async (few: number) => {
      const visible = new PostgresAccess(storage, createAccessSql({ rules, schema, sources, consent, dataSchema, accessSchema }), { few }).visible(all);
      asked.length = 0;
      const { items, totalCount } = await visible.query('Patient', every, { limit: 10 });
      const again = await visible.query('Patient', every, { limit: 10, count: 'none' });
      expect(again.items).toEqual(items);
      const listFromGrants = asked.some((sql) => sql.includes('"_found"'));
      asked.length = 0;
      const searched = (await visible.search('Patient', { query: 't1', limit: 10 })).hits.map((h) => h.object._id);
      expect(searched).toEqual(items.map((o) => o._id));
      return { ids: items.map((o) => o._id), totalCount, fromGrants: asked.some((sql) => sql.includes('COUNT(*)') && sql.includes('ARRAY(')), listFromGrants };
    };
    expect(await startsAt(SMALL)).toEqual({ ids: consenting, totalCount: 5, fromGrants: true, listFromGrants: true });
    expect(await startsAt(PATIENTS)).toEqual({ ids: consenting, totalCount: 5, fromGrants: true, listFromGrants: true });
    expect(await startsAt(PATIENTS - 1)).toEqual({ ids: consenting, totalCount: 5, fromGrants: false, listFromGrants: false });
  });

  it('changes who may see what under the access lock, alone if it takes something away', async () => {
    const waiting = async (changes: Parameters<PostgresAccess['change']>[1], held: '' | '_shared'): Promise<boolean> => {
      const other = await storage.pool.connect();
      try {
        await other.query(`BEGIN; SELECT pg_advisory_xact_lock${held}(hashtextextended('openfoundry.access:t1', 0))`);
        let done = false;
        const change = access.change(ann, changes, async () => { done = true; });
        await new Promise((resolve) => { setTimeout(resolve, 100); });
        const waits = !done;
        await other.query('COMMIT');
        await change;
        return waits;
      } finally {
        other.release();
      }
    };
    expect(await waiting([{ kind: 'grant' }], '_shared')).toBe(false);
    expect(await waiting([{ kind: 'grant' }], '')).toBe(true);
    for (const change of [{ kind: 'revoke' }, { kind: 'decision', decision: 'refused' }, { kind: 'optOut', optedOut: true }] as const) expect(await waiting([change], '_shared'), change.kind).toBe(true);
    expect(await waiting([{ kind: 'decision', decision: 'granted' }], '_shared')).toBe(false);
  });

  it('stores all of a change or nothing', async () => {
    const grants = new PostgresGrantStore(storage.pool);
    const store = { tenantId: 't1', objectType: 'Patient', objectId: 'p9', relation: 'clinician', userId: 'eve' };
    const change = (fails: boolean) => access.change(ann, [{ kind: 'grant' }], async (txn) => {
      await grants.add(store, 'ann', txn);
      if (fails) throw new Error('the audit is down');
    });
    const stored = async () => (await storage.pool.query(`SELECT 1 FROM access.grants WHERE tenant_id = 't1' AND user_id = 'eve'`)).rows.length;
    await storage.pool.query(`DELETE FROM access.grants WHERE tenant_id = 't1' AND user_id = 'eve'`);
    await expect(change(true)).rejects.toThrow('the audit is down');
    expect(await stored()).toBe(0);
    await change(false);
    expect(await stored()).toBe(1);
    await storage.pool.query(`DELETE FROM access.grants WHERE tenant_id = 't1' AND user_id = 'eve'`);
    await expect(access.change({ tenantId: 't1', userId: '' }, [{ kind: 'grant' }], async () => undefined)).rejects.toThrow('caller');
  });

  it('does not have PostgreSQL compile the checks, which takes longer than they do', async () => {
    expect((await storage.pool.query<{ jit: string }>('SHOW jit')).rows[0]!.jit).toBe('off');
  });

  it('refuses a field that the type does not have, as storage does', async () => {
    await expect(access.visible(all).query('Patient', { field: 'nothing', operator: 'eq', value: 1 })).rejects.toThrow(/nothing/);
    await expect(access.visible(all).query('Nothing', every)).rejects.toThrow(/Nothing/);
  });
});
