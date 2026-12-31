/** What a gateway needs before it starts, and that nothing is open because a setting was forgotten. */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import express from 'express';
import type { Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isDevelopment, settleMode } from '../environment.js';
import { missingSettings, wholeNumber } from '../config.js';
import { packNames, packsRoute } from '../packs.js';
import type { AuthenticatedUserInfo } from '../graphql/types.js';

const PRODUCTION = {
  OIDC_ISSUER: 'https://login.example.org', OIDC_CLIENT_ID: 'x', OPENFGA_URL: 'http://openfga:8080', OPENFGA_STORE_ID: 'x',
  POSTGRES_URL: 'postgresql://db/x', DOMAIN_PACKS: 'core,aml',
};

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

  it('counts for the limits of a gateway, which does not start with a wrong one', { timeout: 60_000 }, async () => {
    const entry = [resolve(import.meta.dirname, '../../dist/server.js')];
    const env = { PATH: process.env['PATH'], NODE_ENV: 'development', DOMAIN_PACKS: 'core,aml', OTEL_SDK_DISABLED: 'true' };
    const { status, stdout, stderr } = spawnSync(process.execPath, entry, { env: { ...env, RATE_LIMIT_TENANT: 'many' }, encoding: 'utf-8', timeout: 20_000 });
    expect([status, stdout + stderr]).toEqual([1, expect.stringMatching(/RATE_LIMIT_TENANT must be a whole number above 0/)]);

    /** How many requests get through before one is refused, and by which limit. "localhost" can be two addresses, each with its own count. */
    const through = async (setting: object): Promise<unknown[]> => {
      const free = createServer().listen(0);
      await once(free, 'listening');
      const { port } = free.address() as AddressInfo;
      await new Promise((done) => { free.close(done); });
      const gateway = spawn(process.execPath, entry, { env: { ...env, ...setting, PORT: String(port) }, stdio: 'ignore' });
      try {
        await vi.waitFor(async () => { await fetch(`http://127.0.0.1:${port}/healthz`); }, { timeout: 20_000, interval: 200 });
        for (let n = 0; n < 40; n += 1) {
          const res = await fetch(`http://127.0.0.1:${port}/api/v1/customers`);
          if (res.status !== 429) continue;
          // Kubernetes would take a gateway that refuses its probes for a broken one.
          const probe = (headers = {}) => fetch(`http://127.0.0.1:${port}/healthz`, { headers }).then(({ status }) => status);
          return [n, ((await res.json()) as { error: { message: string } }).error.message, await probe(), await probe({ 'x-forwarded-for': '10.0.0.9' })];
        }
        return ['all'];
      } finally {
        gateway.kill('SIGKILL');
      }
    };
    expect(await through({ RATE_LIMIT_USER: '3' })).toEqual([3, 'Rate limit exceeded (by principal)', 200, 200]);
    expect(await through({ RATE_LIMIT_TENANT: '4' })).toEqual([4, 'Rate limit exceeded (by tenant)', 200, 200]);
    expect(await through({ RATE_LIMIT_ADDRESS: '6' })).toEqual([6, 'Too many requests', 200, 429]);
    expect(await through({ RATE_LIMIT_USER: '' })).toEqual(['all']);
  });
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
