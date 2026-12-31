/** What a parameter means that the caller left out, and one that leads to no object. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseOdl } from '@openfoundry/odl';
import type { AuditRecord } from '@openfoundry/spi';
import { MemoryStorageProvider } from '@openfoundry/storage-memory';
import { readManifest } from './read-manifest.js';
import { executorWith } from './with-rules.js';

const schema = parseOdl(`
type Case @objectType {
  id: ID! @primary
  title: String!
  notes: String
  count: Int
  urgent: Boolean
}
type Log @objectType {
  id: ID! @primary
  caseRef: String
}
type Entry @objectType {
  id: ID! @primary
  caseRef: String
}
type Change @actionType {
  case: Case! @param
  other: Case @param
  log: Log @param
  others: [Case] @param
  title: String @param
  notes: String @param
  count: Int @param
  urgent: Boolean @param
}`);
const ctx = { tenantId: 't1', actorId: 'u1' };

describe('a parameter that the caller left out', () => {
  let storage: MemoryStorageProvider;
  let id: string;
  let audit: AuditRecord[];
  let changes: string[];
  let sent: Record<string, unknown>[];

  beforeEach(async () => {
    storage = new MemoryStorageProvider();
    [audit, changes, sent] = [[], [], []];
    await storage.applySchema(ctx, {
      version: 1,
      objectTypes: schema.objectTypes.map(({ name, fields }) => ({
        name, properties: fields.filter((f) => f.name !== 'id').map((f) => ({ name: f.name, type: f.type.name })),
      })),
      linkTypes: [],
    });
    id = (await storage.createObject(ctx, 'Case', { title: 'A', notes: 'allergic', count: 3, urgent: true }))._id;
  });

  const run = async (rest: string, params: Record<string, unknown> = {}) => {
    const manifest = readManifest(`action: Change\n${rest}`);
    return executorWith({
      storage,
      security: { checkPermission: async () => ({ allowed: true }) },
      auditWriter: { write: async (record) => { audit.push(record); } },
      eventPublisher: {
        publishObjectChange: async (change, type) => { changes.push(`${change} ${type}`); },
        publishLinkChange: async () => {},
      },
      sideEffectHandler: { execute: async (_name, _type, config) => { sent.push(config['data'] as Record<string, unknown>); return { success: true }; } },
    }).execute(manifest, { case: id, ...params }, { id: 'u1', type: 'user', roles: [] }, { requestContext: ctx }, schema);
  };
  const stored = async () => (await storage.getObject(ctx, 'Case', id))!;
  const SET = 'effects:\n  - type: updateObject\n    target: case\n    set: { notes: params.notes, count: params.count, urgent: params.urgent }\n';

  it('leaves its field as it is', async () => {
    expect(await run(SET, { count: 4 })).toMatchObject({ success: true });
    expect(await stored()).toMatchObject({ notes: 'allergic', count: 4, urgent: true });
  });

  it('leaves its field as it is by its own name too, as an object has to be written', async () => {
    const holder = (await storage.createObject(ctx, 'Log', { caseRef: 'before' }))._id;
    const effects = 'effects:\n  - type: updateObject\n    target: log\n    set: { caseRef: other }\n';
    expect(await run(effects, { log: holder })).toMatchObject({ success: true, affectedObjects: [] });
    expect(await storage.getObject(ctx, 'Log', holder)).toMatchObject({ caseRef: 'before' });
    expect(await run(effects, { log: holder, other: id })).toMatchObject({ success: true });
    expect(await storage.getObject(ctx, 'Log', holder)).toMatchObject({ caseRef: id });
  });

  it('is audited as one change with its first and last version, however often it is written', async () => {
    const steps = (...sets: string[]) => `effects:\n${sets.map((set) => `  - type: updateObject\n    target: case\n    set: { ${set} }\n`).join('')}`;
    await run(steps('notes: params.notes', 'count: params.count', 'urgent: params.urgent'), { notes: 'secret', count: 9, urgent: false });
    expect(audit[0]!.changes).toEqual([{ type: 'Case', id, change: 'updated', before: 1, after: 4, fields: ['notes', 'count', 'urgent'] }]);
    expect(JSON.stringify(audit)).not.toContain('secret');
    await run('effects:\n  - type: createObject\n    objectType: Entry\n    properties: { caseRef: case }\n  - type: updateObject\n    target: entry\n    set: { caseRef: other }\n', { other: id });
    expect(audit[1]!.changes).toEqual([{ type: 'Entry', id: expect.any(String), change: 'created', before: null, after: 2, fields: ['caseRef'] }]);
  });

  it('is audited as what this action wrote, whatever another one wrote since it read the object', async () => {
    const begin = storage.beginTransaction.bind(storage);
    vi.spyOn(storage, 'beginTransaction').mockImplementationOnce(async (by) => {
      await storage.updateObject(ctx, 'Case', id, { notes: 'of the other', count: 7 });
      return begin(by);
    });
    // The count is what it was when this one read it, so that it takes back what the other wrote.
    expect(await run('effects:\n  - type: updateObject\n    target: case\n    set: { count: params.count }\n', { count: 3 })).toMatchObject({ success: true });
    expect(await stored()).toMatchObject({ notes: 'of the other', count: 3 });
    expect(audit[0]!.changes).toEqual([{ type: 'Case', id, change: 'updated', before: 2, after: 3, fields: ['count'] }]);
  });

  it('is not one that is null, which empties the field', async () => {
    expect(await run(SET, { notes: null })).toMatchObject({ success: true });
    expect(await stored()).toMatchObject({ notes: null, count: 3, urgent: true });
  });

  it('is not one that is empty, zero or false', async () => {
    expect(await run(SET, { notes: '', count: 0, urgent: false })).toMatchObject({ success: true });
    expect(await stored()).toMatchObject({ notes: '', count: 0, urgent: false });
  });

  it('cannot be null for a field that must have a value', async () => {
    const TITLE = 'effects:\n  - type: updateObject\n    target: case\n    set: { title: params.title }\n';
    expect(await run(TITLE, { title: null })).toMatchObject({ success: false, errors: [{ code: 'VALIDATION_ERROR' }] });
    expect(await run(TITLE)).toMatchObject({ success: true });
    expect(await stored()).toMatchObject({ title: 'A' });
  });

  it('writes nothing if nothing remains, and the action is audited and its events are sent', async () => {
    const { _version: before } = await stored();
    const sideEffect = 'sideEffects:\n  - name: tell\n    type: event\n    object: case\n    config: { type: t, data: { notes: params.notes, id: case.id } }\n';
    expect(await run(SET + sideEffect)).toMatchObject({ success: true, affectedObjects: [] });
    expect((await stored())._version).toBe(before);
    expect(changes).toEqual([]);
    expect(audit).toMatchObject([{ changes: [], detail: { result: 'success' } }]);
    expect(sent).toEqual([{ notes: null, id }]);
  });

  it('still needs the object that would have been changed', async () => {
    const other = 'effects:\n  - type: updateObject\n    target: other\n    set: { notes: params.notes }\n';
    expect(await run(other)).toMatchObject({ success: false });
  });

  it('is null to rules, by its own name and in params', async () => {
    // In one manifest, since every other one starts an evaluator. The error says which rule failed.
    const rules = ['notes == null', 'params.notes == null', '!has(params.notes)', 'params.urgent != true', 'params.other == null'];
    const manifest = `preconditions:\n${rules.map((expr) => `  - { expr: "${expr}", error: "${expr}" }\n`).join('')}effects: []\n`;
    expect((await run(manifest)).errors).toEqual([]);
    expect((await run(manifest, { notes: null, urgent: null, other: null })).errors).toEqual([]);
    expect((await run(manifest, { notes: 'x' })).errors).toMatchObject([{ message: 'notes == null' }]);
  });
});

describe('an object of an action', () => {
  let storage: MemoryStorageProvider;
  let id: string;
  beforeEach(async () => {
    storage = new MemoryStorageProvider();
    await storage.applySchema(ctx, {
      version: 1,
      objectTypes: schema.objectTypes.map(({ name, fields }) => ({
        name, properties: fields.filter((f) => f.name !== 'id').map((f) => ({ name: f.name, type: f.type.name })),
      })),
      linkTypes: [],
    });
    id = (await storage.createObject(ctx, 'Case', { title: 'A' }))._id;
  });
  const run = async (rest: string, params: Record<string, unknown>, sent: unknown[] = []) => {
    const manifest = readManifest(`action: Change\n${rest}`);
    return executorWith({
      storage, security: { checkPermission: async () => ({ allowed: true }) },
      sideEffectHandler: { execute: async (_name, _type, config) => { sent.push(config['data']); return { success: true }; } },
    }).execute(manifest, { case: id, ...params }, { id: 'u1', type: 'user', roles: [] }, { requestContext: ctx }, schema);
  };

  it('has to exist, also one that may be left out', async () => {
    const effects = "effects:\n  - type: createObject\n    objectType: Log\n    properties: { caseRef: other }\n";
    expect(await run(effects, {})).toMatchObject({ success: true });
    for (const params of [{ other: 'nobody' }, { others: [id, 'nobody'] }, { case: 'nobody' }]) {
      const { success, errors } = await run(effects, params);
      expect(success, JSON.stringify(params)).toBe(false);
      expect(errors[0]).toMatchObject({ code: 'INVALID_PARAM', path: `params.${Object.keys(params)[0]}` });
      expect(JSON.stringify(errors)).not.toContain('nobody');
    }
    expect((await storage.queryObjects(ctx, 'Log', { field: '_id', operator: 'neq', value: '' }, { limit: 10 })).items).toHaveLength(1);
  });

  it('cannot be null in a list', async () => {
    const read = vi.spyOn(storage, 'getObject');
    const { errors } = await run('effects: []\n', { others: [id, null] });
    expect(errors).toEqual([{ code: 'INVALID_PARAM', message: expect.stringMatching(/others.*null/), path: 'params.others' }]);
    expect(read).not.toHaveBeenCalled();
  });

  it('is not looked for by an action that the schema does not have, which is refused', async () => {
    const manifest = readManifest('action: Unknown\neffects:\n  - type: updateObject\n    target: case\n    set: { notes: params.notes }\n');
    const checkPermission = vi.fn(async () => ({ allowed: true }));
    const { success, errors } = await executorWith({ storage, security: { checkPermission } })
      .execute(manifest, { case: id }, { id: 'u1', type: 'user', roles: [] }, { requestContext: ctx }, schema);
    expect(success).toBe(false);
    expect(errors).toMatchObject([{ code: 'UNKNOWN_ACTION' }]);
    expect(checkPermission).not.toHaveBeenCalled();
  });

  it('stands for its ID in an event, also in a list', async () => {
    const sent: unknown[] = [];
    const rest = 'effects: []\nsideEffects:\n  - name: tell\n    type: event\n    object: case\n    config: { type: t, data: { case: case, others: others } }\n';
    expect(await run(rest, { others: [id] }, sent)).toMatchObject({ success: true });
    expect(sent).toEqual([{ case: id, others: [id] }]);
  });

  it('has its ID as `id`, also one that the action has just created', async () => {
    const sent: unknown[] = [];
    const rest = "effects:\n  - type: createObject\n    objectType: Entry\n    properties: { caseRef: case.id }\nsideEffects:\n  - name: tell\n    type: event\n    object: entry\n    config: { type: t, data: { entry: entry.id } }\n";
    const { affectedObjects } = await run(rest, {}, sent);
    expect(sent).toEqual([{ entry: affectedObjects[0]!.id }]);
  });
});
