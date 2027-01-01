/** node perf/build.mjs NAME PATIENTS PART_ADMITTED [ended] [wave] [real] */
import pg from 'pg';
import { build, connection, expected, USERS } from './hospital.mjs';
const [name, patients, admitted, ...more] = process.argv.slice(2);
const db = new pg.Client(connection(name));
await db.connect();
await db.query("SET jit = off; SET work_mem = '512MB'");
const start = Date.now();
await build(db, name, { patients: +patients, admitted: +admitted, ended: more.includes('ended'), wave: more.includes('wave'), real: more.includes('real') });
console.log(name, 'built in', Math.round((Date.now() - start) / 1000), 's');
for (const user of Object.keys(USERS)) if (user !== 'anyStaff') console.log(user, await expected(db, name, user, false), await expected(db, name, user, true));
console.log((await db.query(`SELECT pg_size_pretty(pg_database_size(current_database())) AS size`)).rows[0].size);
await db.end();
