/** What a gateway needs before it starts, and that nothing is open because a setting was forgotten. */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import express from 'express';
import type { Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isDevelopment, settleMode } from '../environment.js';
import { PostgresStorageProvider } from '@openfoundry/storage-postgres';
import { missingSettings, parsePostgresUrl, wholeNumber } from '../config.js';
import { packNames, packsRoute } from '../packs.js';
import type { AuthenticatedUserInfo } from '../graphql/types.js';

const PG_TEST_URL = process.env['PG_TEST_URL'];
const PRODUCTION = {
  OIDC_ISSUER: 'https://login.example.org', OIDC_CLIENT_ID: 'x',
  POSTGRES_URL: 'postgresql://db/x', DOMAIN_PACKS: 'core,aml',
};

const ENTRY = [resolve(import.meta.dirname, '../../dist/server.js')];
const BASE = { PATH: process.env['PATH'], DOMAIN_PACKS: 'core,aml', OTEL_SDK_DISABLED: 'true' };

/** A database of its own, as the gateway makes the tables of its packs. */
async function database(name: string): Promise<{ POSTGRES_URL: string; sql: (text: string) => Promise<Record<string, unknown>[]>; drop: () => Promise<void> }> {
  const admin = new PostgresStorageProvider(parsePostgresUrl(PG_TEST_URL!));
  await admin.pool.query(`CREATE DATABASE "${name}"`);
  const POSTGRES_URL = Object.assign(new URL(PG_TEST_URL!), { pathname: `/${name}` }).href;
  const own = new PostgresStorageProvider(parsePostgresUrl(POSTGRES_URL));
  return {
    POSTGRES_URL,
    sql: async (text) => (await own.pool.query<Record<string, unknown>>(text)).rows,
    drop: async () => {
      await own.close();
      await admin.pool.query(`DROP DATABASE "${name}" WITH (FORCE)`);
      await admin.close();
    },
  };
}

/** What `use` finds out from a gateway with these settings, once it answers. */
async function withGateway<T>(env: NodeJS.ProcessEnv, use: (url: string) => Promise<T>): Promise<T> {
  const free = createServer().listen(0);
  await once(free, 'listening');
  const { port } = free.address() as AddressInfo;
  await new Promise((done) => { free.close(done); });
  const gateway = spawn(process.execPath, ENTRY, { env: { ...env, PORT: String(port) }, stdio: 'ignore' });
  try {
    await vi.waitFor(async () => { await fetch(`http://127.0.0.1:${port}/healthz`); }, { timeout: 20_000, interval: 200 });
    return await use(`http://127.0.0.1:${port}`);
  } finally {
    gateway.kill('SIGKILL');
  }
}

/** PostgreSQL writes out everything before it drops a database, which takes long while other tests write much. */
const DROP_TIMEOUT = 60_000;

describe('development mode', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('has to be asked for by name', () => {
    expect(isDevelopment('development')).toBe(true);
    for (const mode of ['', 'production', 'Development', 'dev', 'staging', 'test']) expect(isDevelopment(mode), mode).toBe(false);
  });

  it('is the same for the libraries, of which Express, Apollo and graphql-ws read the setting too', () => {
    for (const mode of [undefined, '', 'staging', 'production']) {
      vi.stubEnv('NODE_ENV', mode);
      expect([settleMode(), express().get('env')], mode).toEqual([false, 'production']);
    }
    vi.stubEnv('NODE_ENV', 'development');
    expect([settleMode(), express().get('env')]).toEqual([true, 'development']);
  });

  it('needs a database as well, which decides who may see what', { timeout: 30_000 }, () => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [resolve(import.meta.dirname, '../../dist/server.js')], {
      env: { PATH: process.env['PATH'], NODE_ENV: 'development', DOMAIN_PACKS: 'core,aml', OTEL_SDK_DISABLED: 'true' }, encoding: 'utf-8', timeout: 25_000,
    });
    expect([status, stdout + stderr]).toEqual([1, expect.stringMatching(/POSTGRES_URL is needed in development too/)]);
  });

  it('is not what an image falls back to that knows only its database', { timeout: 30_000 }, () => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [resolve(import.meta.dirname, '../../dist/server.js')], {
      env: { PATH: process.env['PATH'], POSTGRES_URL: 'postgresql://localhost:1/none', OTEL_SDK_DISABLED: 'true' }, encoding: 'utf-8', timeout: 25_000,
    });
    expect([status, stdout + stderr]).toEqual([1, expect.stringMatching(/DOMAIN_PACKS.*NODE_ENV=development/s)]);
  });
});

describe('the settings that production needs', () => {
  it('are all named at once', () => {
    expect(missingSettings(PRODUCTION)).toEqual([]);
    expect(missingSettings({})).toEqual(Object.keys(PRODUCTION));
    expect(missingSettings({ ...PRODUCTION, OIDC_ISSUER: '' })).toEqual(['OIDC_ISSUER']);
  });

  it('include the packs, since no name used to mean every pack in the image', () => {
    for (const DOMAIN_PACKS of ['', ' ', ',', '[]', '[{}]']) expect(missingSettings({ ...PRODUCTION, DOMAIN_PACKS }), DOMAIN_PACKS).toEqual(['DOMAIN_PACKS']);
  });
});

describe('a setting that is a number', () => {
  it('is a whole number above 0, or left out', () => {
    expect(['25', ' 25 ', '', ' ', undefined].map((text) => wholeNumber('X', text))).toEqual([25, 25, undefined, undefined, undefined]);
    for (const text of ['0', '-1', '1.5', '1e3', '0x10', 'many', 'Infinity', '99999999999999999999']) expect(() => wholeNumber('RATE_LIMIT_USER', text), text).toThrow(/^RATE_LIMIT_USER must be a whole number above 0, not /);
  });

  it.skipIf(!PG_TEST_URL)('counts for the limits of a gateway, which does not start with a wrong one', { timeout: 60_000 }, async ({ onTestFinished }) => {
    const { POSTGRES_URL, drop } = await database(`start_${process.pid}`);
    onTestFinished(drop, DROP_TIMEOUT);
    const env = { ...BASE, NODE_ENV: 'development', POSTGRES_URL };
    const { status, stdout, stderr } = spawnSync(process.execPath, ENTRY, { env: { ...env, RATE_LIMIT_TENANT: 'many' }, encoding: 'utf-8', timeout: 20_000 });
    expect([status, stdout + stderr]).toEqual([1, expect.stringMatching(/RATE_LIMIT_TENANT must be a whole number above 0/)]);

    /** How many requests get through before one is refused, and by which limit. "localhost" can be two addresses, each with its own count. */
    const through = (setting: object): Promise<unknown[]> => withGateway({ ...env, ...setting }, async (url) => {
      for (let n = 0; n < 40; n += 1) {
        const res = await fetch(`${url}/api/v1/customers`);
        if (res.status !== 429) continue;
        // Kubernetes would take a gateway that refuses its probes for a broken one.
        const probe = (headers = {}) => fetch(`${url}/healthz`, { headers }).then(({ status }) => status);
        return [n, ((await res.json()) as { error: { message: string } }).error.message, await probe(), await probe({ 'x-forwarded-for': '10.0.0.9' })];
      }
      return ['all'];
    });
    expect(await through({ RATE_LIMIT_USER: '3' })).toEqual([3, 'Rate limit exceeded (by principal)', 200, 200]);
    expect(await through({ RATE_LIMIT_TENANT: '4' })).toEqual([4, 'Rate limit exceeded (by tenant)', 200, 200]);
    expect(await through({ RATE_LIMIT_ADDRESS: '6' })).toEqual([6, 'Too many requests', 200, 429]);
    expect(await through({ RATE_LIMIT_USER: '' })).toEqual(['all']);
  });
});

it.skipIf(!PG_TEST_URL)('a gateway stays when the database cuts its idle connections, as in a restart or a failover', { timeout: 60_000 }, async ({ onTestFinished }) => {
  const { POSTGRES_URL, sql, drop } = await database(`start_cut_${process.pid}`);
  onTestFinished(drop, DROP_TIMEOUT);
  await withGateway({ ...BASE, NODE_ENV: 'development', POSTGRES_URL }, async (url) => {
    const status = async () => (await fetch(`${url}/api/v1/customers`)).status;
    expect(await status()).toBe(200);
    const cut = await sql('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()');
    expect(cut.length).toBeGreaterThan(0);
    await new Promise((done) => { setTimeout(done, 500); });
    expect(await status()).toBe(200);
  });
});

it.skipIf(!PG_TEST_URL)('a gateway on a database of v0.4 brings over who was given what, and needs OpenFGA no more after that', { timeout: 120_000 }, async ({ onTestFinished }) => {
  const { POSTGRES_URL, sql, drop } = await database(`start_import_${process.pid}`);
  onTestFinished(drop, DROP_TIMEOUT);
  const env = { ...BASE, ...PRODUCTION, DOMAIN_PACKS: 'core,nhs-acute', POSTGRES_URL };
  const grants = () => sql('SELECT tenant_id, object_type, object_id, relation, user_id FROM access.grants');

  // A new database has nothing to bring over.
  await withGateway(env, async () => undefined);
  await sql('DELETE FROM access.imported');
  await sql(`INSERT INTO public.ward (_tenant_id, _id, _type, name, specialty, capacity) VALUES ('trust', 'w1', 'Ward', 'A', 's', 5)`);
  await sql('CREATE TABLE consent.opt_outs (tenant_id text, subject_id text, opted_out_at timestamptz)');
  await sql(`INSERT INTO consent.opt_outs VALUES ('trust', 'p1', now())`);

  // Without what OpenFGA has, those who were given access would be refused.
  const { status, stdout, stderr } = spawnSync(process.execPath, ENTRY, { env, encoding: 'utf-8', timeout: 20_000 });
  expect([status, stdout + stderr]).toEqual([1, expect.stringMatching(/still in its OpenFGA. Set OPENFGA_URL and OPENFGA_STORE_ID/)]);
  expect(await grants()).toEqual([]);
  // Nothing of it was moved either.
  expect([await sql('SELECT what FROM access.imported'), await sql('SELECT subject_id FROM consent.opt_outs')]).toEqual([[], [{ subject_id: 'p1' }]]);

  const asked: string[] = [];
  const openfga = createHttpServer((req, res) => {
    asked.push(req.url!);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ tuples: [{ key: { user: 'user:eve', relation: 'assigned', object: 'ward:w1' }, timestamp: '2026-01-01T00:00:00Z' }], continuation_token: '' }));
  }).listen(0, '127.0.0.1');
  await once(openfga, 'listening');
  onTestFinished(() => { openfga.close(); });
  const old = { OPENFGA_URL: `http://127.0.0.1:${(openfga.address() as AddressInfo).port}`, OPENFGA_STORE_ID: 's1' };
  const eve = { tenant_id: 'trust', object_type: 'Ward', object_id: 'w1', relation: 'assigned', user_id: 'eve' };
  await withGateway({ ...env, ...old }, async () => undefined);
  expect([await grants(), asked]).toEqual([[eve], ['/stores/s1/read']]);
  expect(await sql('SELECT subject_type, subject_id FROM access.opt_outs')).toEqual([{ subject_type: 'Patient', subject_id: 'p1' }]);

  // What is revoked later does not come back, whether or not OpenFGA is still named.
  await sql('DELETE FROM access.grants');
  await withGateway({ ...env, ...old }, async () => undefined);
  await withGateway(env, async () => undefined);
  expect([await grants(), asked]).toEqual([[], ['/stores/s1/read']]);

  // A gateway with older packs imports nothing, and serves only if what it goes by is there: a refusal of v0.4 would not count.
  await sql(`UPDATE public._declared_types SET packs = (SELECT jsonb_object_agg(key, '99.0.0') FROM jsonb_each(packs))`);
  await withGateway(env, async () => undefined);
  await sql(`DELETE FROM access.imported WHERE what = 'consent of Patient'`);
  for (const NODE_ENV of ['production', 'development']) {
    const older = spawnSync(process.execPath, ENTRY, { env: { ...env, NODE_ENV }, encoding: 'utf-8', timeout: 20_000 });
    expect([older.status, older.stdout + older.stderr], NODE_ENV).toEqual([1, expect.stringMatching(/newer packs than these, .*not imported yet: consent of Patient/)]);
  }
});

it('the names of packs are a list with commas, or JSON as the chart writes it', () => {
  expect(packNames(' core, aml ,')).toEqual(['core', 'aml']);
  expect(packNames('[{"name":"core"},"aml",{"version":"1"}]')).toEqual(['core', 'aml']);
  expect(packNames(undefined)).toEqual([]);
});

describe('GET /admin/packs', () => {
  const ask = async (user: Partial<AuthenticatedUserInfo> | Error): Promise<unknown[]> => {
    const sent: unknown[] = [200];
    const res = { status(code: number) { sent[0] = code; return res; }, json(body: unknown) { sent[1] = body; return res; } } as unknown as Response;
    await packsRoute({ packs: 'all of them' }, async () => { if (user instanceof Error) throw user; return user as AuthenticatedUserInfo; })({} as Request, res);
    return sent;
  };

  it('is for admins only', async () => {
    expect(await ask({ roles: ['clinician', 'admin'] })).toEqual([200, { packs: 'all of them' }]);
    expect(await ask({ roles: ['clinician'] })).toEqual([403, { error: expect.objectContaining({ code: 'FORBIDDEN' }) }]);
    expect(await ask(Object.assign(new Error('Token expired at 12:00'), { status: 401 }))).toEqual([401, { error: expect.objectContaining({ code: 'UNAUTHENTICATED', message: 'Authentication required' }) }]);
    expect(await ask(new Error('connect ECONNREFUSED 10.0.0.1'))).toEqual([500, { error: expect.objectContaining({ code: 'INTERNAL_ERROR', message: 'An internal error occurred' }) }]);
  });
});
