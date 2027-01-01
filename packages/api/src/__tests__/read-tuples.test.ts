/** What v0.4 kept in OpenFGA is read from there, once. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readTuples } from '../config.js';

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
