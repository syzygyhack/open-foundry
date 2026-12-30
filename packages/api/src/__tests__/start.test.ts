/** What a gateway needs before it starts, and that nothing is open because a setting was forgotten. */
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import express from 'express';
import type { Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isDevelopment, settleMode } from '../environment.js';
import { missingSettings } from '../config.js';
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
