/**
 * The permission rules have to be in OpenFGA before anybody is served: with those of an
 * earlier version it would allow what the packs no longer do.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFgaClient, readTuples, writeAccessModel } from '../config.js';

const ID = '01JG0000000000000000000000';

const model = { schema_version: '1.1', type_definitions: [{ type: 'user' }] };
const answers = (...list: (number | Error)[]) => {
  const calls: { url: string; body: unknown }[] = [];
  vi.stubGlobal('fetch', async (url: string, init: { body: string }) => {
    calls.push({ url, body: JSON.parse(init.body) });
    const next = list[calls.length - 1] ?? list.at(-1)!;
    if (next instanceof Error) throw next;
    return new Response(next === 201 ? JSON.stringify({ authorization_model_id: ID }) : 'the relation is wrong', { status: next });
  });
  return calls;
};
const write = (attempts?: number) => writeAccessModel('http://fga', 's1', model, { attempts, waitMs: 1 });

describe('writing the permission rules to OpenFGA', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('writes them to the store, and says which they are', async () => {
    const calls = answers(201);
    expect(await write()).toBe(ID);
    expect(calls).toEqual([{ url: 'http://fga/stores/s1/authorization-models', body: model }]);
  });

  it('waits for an OpenFGA that is still starting', async () => {
    const calls = answers(new TypeError('fetch failed'), 503, 429, 201);
    await write();
    expect(calls).toHaveLength(4);
  });

  it.each([['cannot be reached', new TypeError('fetch failed'), 'fetch failed'], ['does not work', 500, '500']])('gives up if it %s for long', async (_name, answer, reason) => {
    const calls = answers(answer);
    await expect(write(4)).rejects.toThrow(new RegExp(`permission rules could not be written to OpenFGA.*${reason}`));
    expect(calls).toHaveLength(4);
  });

  it.each(['the relation is wrong', '', 'null', '{}', `{"authorization_model_id":"${ID}"`, `{"old":{"authorization_model_id":"${ID}"}}`, '{"authorization_model_id":""}'])('does not take an answer without an ID for a success: %s', async (text) => {
    let calls = 0;
    vi.stubGlobal('fetch', async () => { calls += 1; return new Response(text, { status: 200 }); });
    await expect(write(2)).rejects.toThrow(/could not be written to OpenFGA: 200/);
    expect(calls).toBe(2);
  });

  it('asks by these rules from then on, whatever another gateway writes to the store', async () => {
    const asked: Record<string, unknown>[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (part) => { body += part; });
      req.on('end', () => {
        asked.push({ path: req.url!.split('/').at(-1), model: (JSON.parse(body) as { authorization_model_id?: string }).authorization_model_id });
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ allowed: true, objects: [] }));
      });
    });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    try {
      const store = '01JG0000000000000000000001';
      const client = await createFgaClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, store, ID);
      const tuple = { user: 'user:u', relation: 'viewer', object: 'ward:w' };
      await client.check(tuple);
      await client.listObjects({ user: 'user:u', relation: 'viewer', type: 'ward' });
      await client.writeTuples([tuple]);
      await client.deleteTuples([tuple]);
      expect(asked).toEqual(['check', 'list-objects', 'write', 'write'].map((path) => ({ path, model: ID })));
    } finally {
      server.close();
    }
  });

  it('gives up at once if it refuses the rules, and says why', async () => {
    const calls = answers(400);
    await expect(write()).rejects.toThrow(/permission rules could not be written to OpenFGA.*400.*the relation is wrong/);
    expect(calls).toHaveLength(1);
  });
});

describe('reading what OpenFGA holds', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const all = async () => { const pages = []; for await (const page of readTuples('http://fga', 's1')) pages.push(page); return pages; };
  const key = { user: 'user:u', relation: 'viewer', object: 'ward:1' };

  it('takes every page, and notices a condition', async () => {
    const calls: unknown[] = [];
    const pages = [
      { tuples: [{ key, timestamp: '2026-01-01T00:00:00Z' }], continuation_token: 'next' },
      { tuples: [{ key: { ...key, condition: { name: 'by_day' } }, timestamp: '2026-01-02T00:00:00Z' }], continuation_token: '' },
    ];
    vi.stubGlobal('fetch', async (url: string, { body }: { body: string }) => { calls.push([url, JSON.parse(body)]); return Response.json(pages[calls.length - 1]); });
    expect(await all()).toEqual([[{ ...key, at: '2026-01-01T00:00:00Z', conditional: false }], [{ ...key, at: '2026-01-02T00:00:00Z', conditional: true }]]);
    expect(calls).toEqual([['http://fga/stores/s1/read', { page_size: 100 }], ['http://fga/stores/s1/read', { page_size: 100, continuation_token: 'next' }]]);
  });

  it('does not take an error for the end', async () => {
    vi.stubGlobal('fetch', async () => new Response('no such store', { status: 404 }));
    await expect(all()).rejects.toThrow('could not be read from OpenFGA: 404 no such store');
  });
});
