/**
 * An object parameter can only be the ID of a stored object, never an object
 * the caller made up.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { parseOdl } from '@openfoundry/odl';
import type { RequestContext } from '@openfoundry/spi';
import { MemoryStorageProvider } from '@openfoundry/storage-memory';
import { readManifest } from './read-manifest.js';
import { executorWith } from './with-rules.js';

const schema = parseOdl(`
extend schema @namespace(name: "test", version: "0.1.0")

type Case @objectType { id: ID! @primary  status: String! }
type Account @objectType { id: ID! @primary  status: String! }
type CloseCase @actionType { case: Case! @param }
type CloseAll @actionType { cases: [Case!]! @param }
type CloseSome @actionType { cases: [Case!] @param  tags: [String!]! @param }
`);

const manifest = (action: string, effects: string) =>
  readManifest(`action: ${action}\neffects:\n${effects}`);
const CLOSE = manifest('CloseCase', '  - type: updateObject\n    target: "case"\n    set:\n      status: "\'CLOSED\'"\n');

const ctx: RequestContext = { tenantId: 't1', actorId: 'u1' };

describe('object parameters', () => {
  let storage: MemoryStorageProvider;
  const run = (m: typeof CLOSE, params: Record<string, unknown>) =>
    executorWith({
      storage,
      security: { checkPermission: async () => ({ allowed: true }) },
    }).execute(m, params, { id: 'u1', type: 'user', roles: [] }, { requestContext: ctx }, schema);

  beforeEach(async () => {
    storage = new MemoryStorageProvider();
    await storage.applySchema(ctx, {
      version: 1,
      objectTypes: ['Case', 'Account'].map((name) => ({ name, properties: [{ name: 'status', type: 'String' }] })),
      linkTypes: [],
    });
  });

  it('accepts the ID of a stored object', async () => {
    const c = await storage.createObject(ctx, 'Case', { status: 'OPEN' });
    expect((await run(CLOSE, { case: c._id })).errors).toEqual([]);
    expect((await storage.getObject(ctx, 'Case', c._id))!.status).toBe('CLOSED');
  });

  it('refuses a value that is neither in quotes nor a name', async () => {
    const c = await storage.createObject(ctx, 'Case', { status: 'OPEN' });
    const r = await run(manifest('CloseCase', '  - type: updateObject\n    target: case\n    set: { status: CLOSED }\n'), { case: c._id });
    expect(r.errors[0]!.message).toContain('"CLOSED" is not a name here');
    expect((await storage.getObject(ctx, 'Case', c._id))!.status).toBe('OPEN');
  });

  it('refuses an object given in place of an ID, which could redirect the write', async () => {
    const account = await storage.createObject(ctx, 'Account', { status: 'ACTIVE' });
    const r = await run(CLOSE, { case: { _type: 'Account', _id: account._id } });
    expect(r.errors[0]).toMatchObject({ code: 'INVALID_PARAM', path: 'params.case' });
    expect((await storage.getObject(ctx, 'Account', account._id))!.status).toBe('ACTIVE');
  });

  it('refuses a required list with nothing in it, on which nobody would need a permission', async () => {
    const r = await run(manifest('CloseAll', '  []'), { cases: [] });
    expect(r.errors).toEqual([{ code: 'INVALID_PARAM', message: 'Parameter "cases" needs at least one object', path: 'params.cases' }]);
    expect((await run(manifest('CloseSome', '  []'), { cases: [], tags: [] })).errors).toEqual([]);
  });

  it('refuses a list parameter that holds anything but IDs', async () => {
    for (const cases of ['c1', [{ _id: 'c1' }]]) {
      const r = await run(manifest('CloseAll', '  []'), { cases });
      expect(r.errors[0]).toMatchObject({ code: 'INVALID_PARAM', path: 'params.cases' });
    }
  });
});
