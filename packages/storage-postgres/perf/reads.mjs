/**
 * How long reads take, as the gateway will do them: values known to the planner, JIT
 * off, the form of the query picked by a probe.
 *
 *   node perf/reads.mjs NAME [work_mem] [runs] [user]
 */
import pg from 'pg';
import { countVisible, readPage } from '../dist/access/index.js';
import { access, CARE, connection, expected, TENANT, USERS } from './hospital.mjs';

const [name, workMem = '4MB', runs = '200', only] = process.argv.slice(2);
const RUNS = +runs;
const COUNT = 10_001;
const LIMITS = { check: 5, first: 50, deep: 50, count: 250 };
/** Stop a slow case after this long. It has failed by then. */
const PATIENCE_MS = +(process.env.PATIENCE_MS ?? 60_000);

const db = new pg.Client(connection(name));
await db.connect();
await db.query(`SET jit = off; SET work_mem = '${workMem}'; SET statement_timeout = '30s'`);
/** For the plain SQL that the answers are checked against. */
const aside = new pg.Client(connection(name));
await aside.connect();
await aside.query(`SET jit = off; SET work_mem = '512MB'`);
const sql = access(name);

const p95 = (times) => [...times].sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1];
const median = (times) => [...times].sort((a, b) => a - b)[Math.floor(times.length / 2)];
async function measure(once) {
  const times = [];
  const start = performance.now();
  for (let n = 0; n < RUNS && performance.now() - start < PATIENCE_MS; n++) {
    const t = performance.now();
    await once(n);
    times.push(performance.now() - t);
  }
  return times;
}

/** Beyond the cases that the limits were set for: records about a patient, and these users. */
const beyond = (type, user) => type === 'note' || user === 'newcomers' || user === 'trustAndWard';
const missed = { agreed: 0, beyond: 0 };
const cases = [
  ...Object.entries(USERS).map(([user, { permission, pick }]) => ({ user, type: 'patient', permission, pick })),
  ...['none', 'thirty', 'ward', 'onePercent', 'recent', 'most', 'newcomers'].map((user) => ({ user, type: 'note', permission: 'viewer' })),
];
const total = +(await db.query(`SELECT count(*) FROM "${name}"."patient"`)).rows[0].count;
console.log(`${name}: ${total} patients, work_mem ${workMem}. Median / 95th percentile in ms, over ${RUNS} runs.`);
for (const { user: called, type, permission, pick = () => called } of cases.filter(({ user }) => !only || user === only)) {
  const table = `"${name}"."${type}"`;
  const values = (n) => [TENANT, pick(n), CARE];
  const question = (n) => ({ type, permission, tenant: TENANT, user: pick(n), purpose: CARE });

  // How many the user really sees, against plain SQL. For someone else each time, before anything is timed.
  const look = async (n) => (await db.query(
    `SELECT x."_id" AS id, (extract(epoch FROM x."_created_at") * 1000000)::bigint::text AS at FROM ${table} x
     WHERE x."_tenant_id" = $1 AND x."_id" IN (${sql.withConsent.list(type, permission)}) ORDER BY x."_created_at", x."_id"`, values(n))).rows;
  const visible = [await look(0)];
  if (pick(1) !== pick(0)) for (let n = 1; n < RUNS; n++) visible.push(await look(n));
  const seen = (n) => visible[n % visible.length];
  const should = await expected(aside, name, pick(0), true);
  if (seen(0).length !== should) throw new Error(`${called} sees ${seen(0).length} of ${type}, and should see ${should}`);

  // Objects to check: half that the user may see, half anyone. Deep pages: anywhere in
  // what the user sees, as long as a full page follows.
  const anywhere = (await db.query(`SELECT "_id" AS id FROM ${table} ORDER BY md5("_id") LIMIT ${RUNS}`)).rows;
  const checked = Array.from({ length: RUNS }, (_, n) => ((n % 2 && seen(n).length ? seen(n)[(n * 7919) % seen(n).length] : anywhere[n]).id));
  const places = Array.from({ length: RUNS }, (_, n) => seen(n)[(n * 7919) % Math.max(1, seen(n).length - 52)]);
  const checkSql = sql.withConsent.check(type, permission);
  const results = {
    check: await measure((n) => db.query(checkSql, [...values(n), checked[n]])),
    first: await measure((n) => readPage(db, sql, question(n), 51)),
    ...(visible.every((rows) => rows.length > 52) ? { deep: await measure((n) => readPage(db, sql, question(n), 51, places[n])) } : {}),
    count: await measure((n) => countVisible(db, sql, question(n), COUNT - 1)),
  };
  const user = called;
  const { size } = (await db.query(sql.size(type, permission), [TENANT, pick(0), 1_000_000])).rows[0];
  const cells = Object.entries(results).map(([what, times]) => {
    const over = p95(times) > LIMITS[what];
    if (over) missed[beyond(type, user) ? 'beyond' : 'agreed']++;
    return `${what} ${median(times).toFixed(1)}/${p95(times).toFixed(1)}${over ? ' MISSED' : ''}${times.length < RUNS ? ` (${times.length} runs)` : ''}`;
  });
  console.log(`${beyond(type, user) ? '+ ' : ''}${type}.${permission} ${user}: sees ${should} of ${size} | ${cells.join(' | ')}`);
}
console.log(`Limits missed: ${missed.agreed} in the agreed cases, ${missed.beyond} beyond them.`);
await db.end();
await aside.end();
