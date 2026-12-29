/**
 * Many people at work at once in one tenant, with the access lock.
 *
 *   node perf/writes.mjs NAME [seconds] [work]
 *
 * `work`: how long an action takes once it has the lock. "5-50" draws evenly from 5 to
 * 50 ms, for rules and the like on top of the queries; "queries" adds nothing.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { accessLockFor, readPage, withAccessLock } from '../dist/access/index.js';
import { access, CARE, connection, schema, sources, TENANT } from './hospital.mjs';

const [name, seconds = '30', work = '5-50'] = process.argv.slice(2);
const SECONDS = +seconds;
const s = `"${name}"`;
const sql = access(name);
const check = sql.withConsent.check('patient', 'viewer');

// Ten connections, of which two are kept for reads, and the time limit of the storage provider.
const settings = { connectionString: connection(name), connectionTimeoutMillis: 5000 };
const writers = new pg.Pool({ ...settings, max: 8 });
const readers = new pg.Pool({ ...settings, max: 2, options: '-c jit=off' });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const at = (list, part) => (list.length === 0 ? 0 : [...list].sort((a, b) => a - b)[Math.max(0, Math.ceil(list.length * part) - 1)]);
const show = (list) => [0.5, 0.95, 1].map((part) => at(list, part).toFixed(0)).join('/');

// Who is on which ward. A few wards have most of the work.
const wards = Array.from({ length: 1001 }, () => []);
for (const { id, ward } of (await writers.query(
  `SELECT l."_from_id" AS id, substr(l."_to_id", 5)::int AS ward FROM ${s}."admitted_to" l
   LEFT JOIN "${name}_access"."consent" c ON c."subject_id" = l."_from_id" WHERE l."_deleted_at" IS NULL AND c."decision" IS DISTINCT FROM 'refused'`)).rows) wards[ward].push(id);
const pick = (list) => list[Math.floor(Math.random() * list.length)];
const someWard = () => {
  for (;;) {
    const ward = 1 + Math.floor(Math.random() * (Math.random() < 0.8 ? 20 : 1000));
    if (wards[ward].length > 0) return ward;
  }
};

const columns = Object.fromEntries((await writers.query(
  `SELECT table_name, string_agg(quote_ident(column_name), ', ') AS list FROM information_schema.columns WHERE table_schema = $1 AND table_name IN ('patient', 'note') GROUP BY 1`, [name],
)).rows.map((row) => [row.table_name, row.list]));
const keepHistory = (client, table, id) => client.query(
  `INSERT INTO ${s}."${table}_history" (${columns[table]}) SELECT ${columns[table]} FROM ${s}."${table}" WHERE "_tenant_id" = $1 AND "_id" = $2`, [TENANT, id]);
const record = async (client, user, action, id) => {
  await client.query(
    `INSERT INTO "audit"."audit_records" ("id", "timestamp", "trace_id", "actor_type", "actor_id", "op_type", "op_object_type", "op_object_id", "op_action_type") VALUES ($1, now(), $2, 'user', $3, 'action', 'Patient', $4, $5)`,
    [randomUUID(), randomUUID(), user, id, action]);
  await client.query(`INSERT INTO "public"."outbox" ("tenant_id", "topic", "payload") VALUES ($1, $2, $3)`, [TENANT, action, { id }]);
};

/** One action, from the moment someone asks for it. Six changed rows, or seven. */
async function act(exclusive, results) {
  const asked = performance.now();
  const ward = someWard();
  const user = `s${ward}_${1 + Math.floor(Math.random() * 50)}`;
  const id = pick(wards[ward]);
  const next = someWard();
  const change = exclusive ? { kind: 'endLink', link: 'AdmittedTo' } : { kind: 'createObject' };
  const times = {};
  const pool = { connect: async () => { const client = await writers.connect(); times.connected = performance.now(); return client; } };
  try {
    const allowed = await withAccessLock(pool, { tenant: TENANT, mode: accessLockFor([change], { schema, sources }) }, async (client) => {
      times.locked = performance.now();
      const until = times.locked + (work === 'queries' ? 0 : 5 + Math.random() * 45);
      await client.query(`SELECT 1 FROM ${s}."patient" WHERE "_tenant_id" = $1 AND "_id" = $2 FOR UPDATE`, [TENANT, id]);
      if (exclusive) await client.query(`SELECT 1 FROM ${s}."ward" WHERE "_tenant_id" = $1 AND "_id" = ANY($2) ORDER BY "_id" FOR SHARE`, [TENANT, [`ward${ward}`, `ward${next}`]]);
      const { allowed: may } = (await client.query(check, [TENANT, user, CARE, id])).rows[0];
      if (may) {
        if (exclusive) {
          await client.query(`UPDATE ${s}."admitted_to" SET "_deleted_at" = now() WHERE "_tenant_id" = $1 AND "_from_id" = $2 AND "_deleted_at" IS NULL`, [TENANT, id]);
          await client.query(`INSERT INTO ${s}."admitted_to" ("_tenant_id", "_id", "_type", "_from_type", "_from_id", "_to_type", "_to_id") VALUES ($1, $2, 'AdmittedTo', 'Patient', $3, 'Ward', $4)`, [TENANT, randomUUID(), id, `ward${next}`]);
        } else {
          const note = randomUUID();
          await client.query(`INSERT INTO ${s}."note" ("_tenant_id", "_id", "_type", "patient", "text") VALUES ($1, $2, 'Note', $3, 'Seen')`, [TENANT, note, id]);
          await keepHistory(client, 'note', note);
        }
        await client.query(`UPDATE ${s}."patient" SET "presenting_complaint" = $3, "_version" = "_version" + 1, "_updated_at" = now() WHERE "_tenant_id" = $1 AND "_id" = $2`, [TENANT, id, `Seen ${Date.now()}`]);
        await keepHistory(client, 'patient', id);
        await record(client, user, exclusive ? 'TransferWard' : 'AddNote', id);
      }
      times.queries = performance.now();
      if (until > times.queries) await sleep(until - times.queries);
      return may;
    });
    const now = performance.now();
    const place = wards[ward].indexOf(id);
    if (allowed && exclusive && place >= 0) { wards[ward].splice(place, 1); wards[next].push(id); }
    results.push({ asked, done: now, exclusive, allowed, total: now - asked, pool: times.connected - asked, lock: times.locked - times.connected, queries: times.queries - times.locked, held: now - times.locked });
  } catch (err) {
    results.push({ failed: err.code ?? err.message });
  }
}

/** Call `once` at random moments, so many times a second, by at most so many people at a time. */
async function arrive(perSecond, people, stop, once) {
  const busy = new Set();
  for (let next = performance.now(); ;) {
    next += (-Math.log(1 - Math.random()) * 1000) / perSecond;
    if (next >= stop) break;
    await sleep(Math.max(0, next - performance.now()));
    while (busy.size >= people) await Promise.race(busy);
    const one = once().finally(() => busy.delete(one));
    busy.add(one);
  }
  await Promise.all(busy);
}

/** Half are checks, the rest the first page of someone on a ward or, one in five, on most. */
async function read(results) {
  const start = performance.now();
  const ward = someWard();
  const user = `s${ward}_1`;
  let failed;
  try {
    const kind = Math.random();
    if (kind < 0.5) await readers.query(check, [TENANT, user, CARE, pick(wards[ward])]);
    else await readPage(readers, sql, { type: 'patient', permission: 'viewer', tenant: TENANT, user: kind < 0.9 ? user : 'most', purpose: CARE }, 51);
  } catch (err) {
    failed = err.code ?? err.message;
  }
  results.push({ total: performance.now() - start, failed });
}

const SCENARIOS = {
  'shared only, as many as it can': { exclusive: 0 },
  'one in five exclusive, 20 a second': { exclusive: 0.2, perSecond: 20, holds: (r) => at(r.totals, 0.95) <= 500 },
  'half exclusive, as many as it can': { exclusive: 0.5, holds: (r) => r.rate >= 50 },
  'one in five, and one that holds the lock for 2 s': {
    exclusive: 0.2, perSecond: 20, long: true, holds: (r) => r.long > 0 && r.recovery <= 5000 && r.slowestRead <= 100,
  },
};

for (const people of [40, 200]) {
  for (const [title, { exclusive, perSecond, long, holds }] of Object.entries(SCENARIOS)) {
    const actions = [];
    const reads = [];
    const held = [];
    const start = performance.now();
    const stop = start + SECONDS * 1000;
    const once = () => act(Math.random() < exclusive, actions);
    const jobs = [arrive(20, 200, stop, () => read(reads))];
    if (perSecond) jobs.push(arrive(perSecond, people, stop, once));
    else for (let n = 0; n < people; n++) jobs.push((async () => { while (performance.now() < stop) await once(); })());
    if (long) {
      jobs.push((async () => {
        for (let t = start + 3000; t + 9000 < stop; t += 9000) {
          await sleep(t - performance.now());
          const asked = performance.now();
          await withAccessLock(writers, { tenant: TENANT, mode: 'exclusive' }, () => sleep(2000));
          held.push({ asked, to: performance.now() });
        }
      })());
    }
    await Promise.all(jobs);
    // An action that was refused, since someone else moved the patient first, has done no work.
    const done = actions.filter((a) => a.allowed);
    const refused = actions.filter((a) => a.allowed === false).length;
    const errors = actions.filter((a) => a.failed);
    const inTime = done.filter((a) => a.done <= stop);
    const r = {
      totals: done.map((a) => a.total), failed: errors.length, rate: inTime.length / SECONDS,
      readsFailed: reads.filter((x) => x.failed).length, slowestRead: at(reads.map((x) => x.total), 1),
      // From when the lock was given back until the last action was done that had to wait
      // long. Each counts for the last hold that was asked for before it had waited long.
      recovery: Math.max(0, ...done.filter((a) => a.total > 500).map((a) => a.done - (held.findLast((hold) => hold.asked <= a.asked + 500)?.to ?? a.done))),
      long: held.length,
    };
    const part = (key, list = done) => show(list.map((a) => a[key]));
    const alone = done.filter((a) => a.exclusive);
    console.log(`${name}, ${people} people, work ${work}: ${title}: ${holds ? (holds(r) && r.failed === 0 && r.readsFailed === 0 ? 'holds' : 'MISSED') : 'recorded'}`);
    console.log(`   ${r.rate.toFixed(1)} a second, ${((100 * inTime.filter((a) => a.exclusive).length) / inTime.length).toFixed(0)}% exclusive, ${part('total')} ms (median/95%/most): for a connection ${part('pool')}, for the lock ${part('lock')}, holding it ${part('held')}, of which queries ${part('queries')}`);
    console.log(`   exclusive ${part('total', alone)}, for the lock ${part('lock', alone)} | refused ${refused}, failed ${r.failed} ${[...new Set(errors.map((a) => a.failed))].join('; ')}${long ? ` | normal again after ${r.recovery.toFixed(0)} ms, ${held.length} times` : ''}`);
    console.log(`   reads ${show(reads.map((x) => x.total))}, failed ${r.readsFailed} of ${reads.length}`);
  }
}

// Nothing was lost or done twice.
const { rows: [sound] } = await writers.query(
  `SELECT (SELECT count(*)::int FROM (SELECT 1 FROM ${s}."admitted_to" WHERE "_deleted_at" IS NULL GROUP BY "_from_id" HAVING count(*) > 1) x) AS twice,
     (SELECT count(*)::int FROM (SELECT "_id", "_version" - 1 AS changes FROM ${s}."patient" WHERE "_version" > 1) p
      LEFT JOIN (SELECT "_id", count(*) AS kept FROM ${s}."patient_history" GROUP BY 1) h USING ("_id") WHERE kept IS DISTINCT FROM changes) AS lost`);
console.log('patients on two wards:', sound.twice, '| changes without history:', sound.lost);
await writers.end();
await readers.end();
