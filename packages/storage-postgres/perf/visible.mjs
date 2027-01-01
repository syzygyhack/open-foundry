/**
 * node perf/visible.mjs NAME RUNS USER...
 * What the gateway asks, on tables as it makes them (`build.mjs ... real`): the first page with
 * its total, a search, and the standing of a page of objects. 95th percentiles in milliseconds.
 */
import pg from 'pg';
import { PostgresAccess } from '../dist/access/index.js';
import { PostgresStorageProvider } from '../dist/index.js';
import { access, connection, expected, TENANT } from './hospital.mjs';

const [name, runs, ...users] = process.argv.slice(2);
const url = new URL(connection(name));
const db = new pg.Client(connection(name));
await db.connect();
const storage = new PostgresStorageProvider({
  host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1),
  user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), maxPoolSize: 2, dataSchema: name,
});
const gateway = new PostgresAccess(storage, access(name));

const time = async (ask) => {
  const took = [];
  let answer;
  for (let i = 0; i < Number(runs); i++) {
    const start = performance.now();
    answer = await ask();
    took.push(performance.now() - start);
  }
  took.sort((a, b) => a - b);
  return [answer, took[Math.ceil(took.length * 0.95) - 1].toFixed(1)];
};

for (const user of users) {
  const caller = { tenantId: TENANT, userId: user };
  const visible = gateway.visible(caller);
  const sees = await expected(db, name, user, true);
  const line = [];
  for (const [type, field, text] of [['Patient', 'name', '12'], ['Note', 'text', 'round']]) {
    const [page, list] = await time(() => visible.query(type, { and: [] }, { limit: 20, offset: 0 }));
    if (page.totalCount !== sees) throw new Error(`${user} sees ${page.totalCount} of ${type}, and should see ${sees}`);
    const [, search] = await time(() => visible.search(type, { query: text, fields: [field], limit: 20 }));
    line.push(`${type}: page ${list}, search ${search}`);
  }
  const ids = (await visible.query('Patient', { and: [] }, { limit: 50 })).items.map((o) => o._id);
  const [, standing] = await time(() => gateway.standing(caller, 'viewer', 'Patient', ids));
  console.log(`${user} (${sees})`.padEnd(20), line.join(' | '), `| standing of ${ids.length}: ${standing}`);
}
await storage.close();
await db.end();
