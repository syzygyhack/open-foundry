/** One form for every error outside of action results, one list of codes, and the status of a refused action. */
import { readdirSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ERROR_CODES, OpenFoundryError } from '@openfoundry/spi';
import { answerUnknownAddress, answerUnreadable, sendError, sendThrown } from '../rest/errors.js';
import { generateOpenApiSpec } from '../rest/openapi.js';
import { actionStatus } from '../rest/route-generator.js';

const FORM = {
  code: expect.any(String), category: expect.any(String), message: expect.any(String),
  retryable: expect.any(Boolean), details: expect.any(Object), traceId: expect.stringMatching(/^[0-9a-f-]{36}$/), timestamp: expect.stringMatching(/^\d{4}-.*Z$/),
};

describe('an error', () => {
  let url: string;
  let close: () => void;

  beforeAll(async () => {
    const app = express();
    app.use(express.json({ limit: '1kb' }));
    app.post('/echo', (req, res) => { res.json(req.body); });
    app.get('/one/:id', (_req, res) => { res.json({}); });
    app.get('/limited', (_req, res) => { sendError(res, 'RATE_LIMITED', 'Too many requests'); });
    app.get('/login', (_req, res) => { sendThrown(res, Object.assign(new Error('Token expired at 12:00'), { status: 401 }), 'test'); });
    app.get('/broken', (_req, res) => { sendThrown(res, new Error('connect ECONNREFUSED 10.0.0.1'), 'test'); });
    app.get('/known', (_req, res) => { sendThrown(res, new OpenFoundryError({ code: 'VERSION_CONFLICT', category: 'conflict', message: 'Changed meanwhile' }), 'test'); });
    app.get('/away', () => { throw Object.assign(new Error('10.0.0.1 is away'), { status: 503 }); });
    app.get('/thrown', () => { throw new Error('secret'); });
    app.use(answerUnknownAddress);
    app.use(answerUnreadable);
    const server = app.listen(0);
    await new Promise((ready) => server.once('listening', ready));
    url = `http://localhost:${(server.address() as AddressInfo).port}`;
    close = () => server.close();
  });
  afterAll(() => close());

  it.each([
    ['too many requests', 'GET', '/limited', undefined, 429, 'RATE_LIMITED', 'rate_limit', 'Too many requests'],
    ['no login', 'GET', '/login', undefined, 401, 'UNAUTHENTICATED', 'authorization', 'Authentication required'],
    ['a fault of ours', 'GET', '/broken', undefined, 500, 'INTERNAL_ERROR', 'system', 'An internal error occurred'],
    ['a fault of ours that has a status', 'GET', '/away', undefined, 500, 'INTERNAL_ERROR', 'system', 'An internal error occurred'],
    ['one with a code', 'GET', '/known', undefined, 409, 'VERSION_CONFLICT', 'conflict', 'Changed meanwhile'],
    ['one that nobody caught', 'GET', '/thrown', undefined, 500, 'INTERNAL_ERROR', 'system', 'An internal error occurred'],
    ['an address that there is not', 'GET', '/nothing', undefined, 404, 'NOT_FOUND', 'not_found', 'There is no GET /nothing'],
    ['a method that there is not', 'DELETE', '/echo', undefined, 404, 'NOT_FOUND', 'not_found', 'There is no DELETE /echo'],
    ['a body that is no JSON', 'POST', '/echo', '{"a":', 400, 'VALIDATION_ERROR', 'validation', 'The body is not valid JSON'],
    ['a body that is too large', 'POST', '/echo', JSON.stringify('x'.repeat(2000)), 413, 'VALIDATION_ERROR', 'validation', 'The body is too large'],
    ['an address that cannot be read', 'GET', '/one/%zz', undefined, 400, 'VALIDATION_ERROR', 'validation', 'The request cannot be read'],
  ])('for %s has the one form', async (_what, method, path, body, status, code, category, message) => {
    const res = await fetch(url + path, { method, ...(body ? { body, headers: { 'content-type': 'application/json' } } : {}) });
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error: { ...FORM, code, category, message } });
  });
});

it('the documents say which of the two answers it is', () => {
  const { components } = generateOpenApiSpec({ objectTypes: [], actionTypes: [], linkTypes: [], enums: [] } as never) as { components: { schemas: Record<string, { required?: string[] }> } };
  expect([components.schemas['ErrorResponse']!.required, components.schemas['ActionResult']!.required]).toEqual([['error'], ['data']]);
});

describe('the list of codes', () => {
  const root = resolve(import.meta.dirname, '../../../..');
  const sources = ['api', 'engine', 'spi', 'storage-memory', 'storage-postgres', 'actions'].flatMap((name) => {
    const dir = join(root, 'packages', name, 'src');
    return readdirSync(dir, { recursive: true, encoding: 'utf-8' })
      .filter((file) => file.endsWith('.ts') && !/__tests__|\.test\.ts$|^fhir\/mappers|^tools\//.test(file))
      .map((file) => readFileSync(join(dir, file), 'utf-8'));
  }).join('\n');

  it('has every code that a client can get, each with one category', () => {
    const used = [...sources.matchAll(/(?:code: |refuse\()'([A-Z_]+)'(?:,\s*category: '([a-z_]+)')?/g)];
    expect(used.length).toBeGreaterThan(50);
    const wrong = used.filter(([, code, category]) => {
      const known = ERROR_CODES[code as keyof typeof ERROR_CODES];
      return known === undefined || (category !== undefined && category !== known);
    });
    expect([...new Set(wrong.map(([text]) => text))]).toEqual([]);
  });

  it('is the one in the specification', () => {
    const spec = readFileSync(join(root, 'docs/open-foundry-spec-v2.md'), 'utf-8');
    const table = spec.slice(spec.indexOf('Codes of the platform:'), spec.indexOf('Transport mapping:'));
    const listed = [...table.matchAll(/^\| `([a-z_]+)` \| (.*) \|$/gm)].flatMap(([, category, codes]) => [...codes!.matchAll(/`([A-Z_]+)`/g)].map(([, code]) => [code, category]));
    expect(Object.fromEntries(listed)).toEqual(ERROR_CODES);
  });
});

it('a refused action answers by the reason', () => {
  expect(actionStatus({ success: true })).toBe(200);
  expect((['authorization', 'consent', 'conflict', 'validation', 'system', 'timeout'] as const).map((failure) => actionStatus({ success: false, failure }))).toEqual([403, 403, 409, 422, 500, 504]);
});
