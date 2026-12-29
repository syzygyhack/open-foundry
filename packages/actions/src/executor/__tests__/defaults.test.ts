/** `@default` and `@readonly`, as actions write them. */
import { beforeEach, describe, expect, it } from 'vitest';
import { parseOdl } from '@openfoundry/odl';
import { MemoryStorageProvider } from '@openfoundry/storage-memory';
import { parseActionManifest } from '../../parser/index.js';
import { executorWith } from './with-rules.js';

const schema = parseOdl(`
enum Status { OPEN CLOSED }
type Case @objectType {
  id: ID! @primary
  title: String!
  status: Status! @default(value: OPEN)
  days: Int! @default(value: 14) @constraint(expr: "value > 0 && this.status != 'CLOSED'")
  urgent: Boolean! @default(value: false)
  score: Int @default(value: 0)
  notify: Boolean! @default(value: true)
  rank: Int! @default(value: 5)
  source: String @readonly
  origin: String! @readonly @default(value: "manual")
  data: JSON
  parent: Case @link(type: "ChildOf", direction: OUTBOUND)
}
type ChildOf @linkType(from: "Case", to: "Case", cardinality: MANY_TO_ONE) {
  id: ID! @primary
}
type RelatedTo @linkType(from: "Case", to: "Case", cardinality: MANY_TO_MANY) {
  id: ID! @primary
  weight: Int! @default(value: 1)
  by: String @readonly
}
type Note @objectType {
  id: ID! @primary
  text: String
}
type NoteOn @linkType(from: "Note", to: "Case", cardinality: MANY_TO_MANY) {
  id: ID! @primary
}
type FollowsFrom @linkType(from: "Case", to: "Case", cardinality: MANY_TO_MANY) {
  id: ID! @primary
  reason: String!
}
type Do @actionType {
  title: String @param
  days: Int @param
  urgent: Boolean @param
  rank: Int @param
  case: Case @param
  other: Case @param
  data: JSON @param
}`);
const ctx = { tenantId: 't1', actorId: 'u1' };

describe('fields with @default and @readonly', () => {
  let storage: MemoryStorageProvider;
  beforeEach(async () => {
    storage = new MemoryStorageProvider();
    // The storage has to know which types a link joins, to say what it leads to.
    await storage.applySchema(ctx, {
      version: 1,
      objectTypes: schema.objectTypes.map(({ name, fields }) => ({
        name,
        properties: fields.filter((f) => !f.directives.some((d) => d.kind === 'primary' || d.kind === 'link')).map((f) => ({ name: f.name, type: f.type.name })),
      })),
      linkTypes: schema.linkTypes.map(({ name, from, to, cardinality }) => ({ name, fromType: from, toType: to, cardinality })),
    });
  });

  const run = async (effects: string, params: Record<string, unknown> = {}) => {
    const { manifest, errors } = parseActionManifest(`action: Do\nversion: 1\neffects:\n${effects}`);
    expect(errors).toEqual([]);
    return executorWith({ storage, security: { checkPermission: async () => ({ allowed: true }) } })
      .execute(manifest!, params, { id: 'u1', type: 'user', roles: [] }, { requestContext: ctx }, schema);
  };
  const cases = async () => (await storage.queryObjects(ctx, 'Case', { field: 'title', operator: 'neq', value: '' }, { limit: 10 })).items;
  const create = (properties: string) => `  - type: createObject\n    objectType: Case\n    properties: { ${properties} }\n`;

  it('keeps a value that was said to be unknown, and refuses it where there must be one', async () => {
    expect(await run(create('title: params.title, score: params.days'), { title: 'A', days: null })).toMatchObject({ success: true });
    expect((await cases())[0]!['score']).toBeNull();
    const { success, errors } = await run(create('title: params.title, days: params.days'), { title: 'B', days: null });
    expect(success).toBe(false);
    expect(JSON.stringify(errors)).toMatch(/days.*missing/);
  });

  describe('JSON that looks like an object of the platform', () => {
    const data = { _id: '123', _type: 'Case', note: 'important' };

    it.each(['params.data', 'data'])('is kept whole from the parameter, as %s', async (path) => {
      expect(await run(create(`title: params.title, data: ${path}`), { title: 'A', data })).toMatchObject({ success: true });
      expect((await cases())[0]!['data']).toEqual(data);
    });

    it('is kept whole when it is copied from an object', async () => {
      const { _id: id } = await storage.createObject(ctx, 'Case', { title: 'B', status: 'OPEN', days: 1, urgent: false, origin: 'x', data });
      expect(await run(create('title: params.title, data: case.data'), { title: 'A', case: id })).toMatchObject({ success: true });
      expect((await cases()).map((c) => c['data'])).toEqual([data, data]);
    });

    it.each(['data.parent', 'case.data.parent'])('leads to no other object, as %s', async (target) => {
      const make = (title: string, more = {}) => storage.createObject(ctx, 'Case', { title, status: 'OPEN', days: 1, urgent: false, origin: 'x', ...more });
      const [child, parent] = [await make('child'), await make('parent')];
      await storage.createLink(ctx, 'ChildOf', child._id, parent._id, {});
      const posing = { _id: child._id, _type: 'Case' };
      const holder = await make('holder', { data: posing });
      const effect = `  - type: updateObject\n    target: ${target}\n    set: { title: params.title }\n`;
      expect((await run(effect, { title: 'changed', data: posing, case: holder._id })).success).toBe(false);
      expect((await cases()).map((c) => c['title'])).not.toContain('changed');
      const real = '  - type: updateObject\n    target: case.parent\n    set: { title: params.title }\n';
      expect((await run(real, { title: 'changed', case: child._id })).success).toBe(true);
      expect((await storage.getObject(ctx, 'Case', parent._id))!['title']).toBe('changed');
    });

    it('is not taken for the object to change', async () => {
      const { _id: id } = await storage.createObject(ctx, 'Case', { title: 'B', status: 'OPEN', days: 1, urgent: false, origin: 'x' });
      const effect = '  - type: updateObject\n    target: data\n    set: { title: params.title }\n';
      expect((await run(effect, { title: 'changed', data: { ...data, _id: id } })).success).toBe(false);
      expect((await cases())[0]).toMatchObject({ title: 'B' });
    });
  });

  it('refuses a text as JSON, which PostgreSQL would read', async () => {
    const { success, errors } = await run(create('title: params.title, data: params.title'), { title: '5' });
    expect(success).toBe(false);
    expect(JSON.stringify(errors)).toMatch(/data/);
  });

  it('fills in what was left out, also by the caller', async () => {
    expect(await run(create('title: params.title, days: params.days'), { title: 'A' })).toMatchObject({ success: true });
    expect(await cases()).toMatchObject([{ title: 'A', status: 'OPEN', days: 14, urgent: false, score: 0, origin: 'manual' }]);
  });

  it('leaves what was given, however small', async () => {
    expect(await run(create('title: params.title, days: params.days, notify: params.urgent, rank: params.rank, status: OPEN'), { title: 'A', days: 1, urgent: false, rank: 0 })).toMatchObject({ success: true });
    expect(await cases()).toMatchObject([{ days: 1, notify: false, rank: 0 }]);
  });

  it('checks constraints with the defaults in place', async () => {
    const { success, errors } = await run(create('title: params.title, status: CLOSED'), { title: 'A' });
    expect(success).toBe(false);
    expect(JSON.stringify(errors)).toContain('days');
    expect(await cases()).toEqual([]);
  });

  it('fills in the fields of a link', async () => {
    const effects = `${create('title: params.title')}  - type: createLink\n    linkType: RelatedTo\n    from: case\n    to: case\n`;
    const { _id: id } = await storage.createObject(ctx, 'Case', { title: 'B', status: 'OPEN', days: 1, urgent: false, origin: 'x' });
    expect(await run(effects, { title: 'A', case: id })).toMatchObject({ success: true });
    expect((await storage.getLinks(ctx, id, 'RelatedTo', 'outbound')).items).toMatchObject([{ weight: 1 }]);
  });

  it('does not fill in anything on an update, and refuses to empty a required field', async () => {
    const { _id: id } = await storage.createObject(ctx, 'Case', { title: 'B', status: 'OPEN', days: 1, urgent: false, origin: 'x' });
    const update = (set: string) => `  - type: updateObject\n    target: case\n    set: { ${set} }\n`;
    expect(await run(update('title: params.title'), { title: 'C', case: id })).toMatchObject({ success: true });
    expect((await cases())[0]).toMatchObject({ title: 'C', days: 1 });
    expect((await cases())[0]!['score'] ?? null).toBeNull();
    expect(await run(update('days: params.days'), { case: id })).toMatchObject({ success: true });
    expect((await cases())[0]).toMatchObject({ days: 1 });
    const { success, errors } = await run(update('days: params.days'), { case: id, days: null });
    expect(success).toBe(false);
    expect(JSON.stringify(errors)).toMatch(/days.*missing/);
  });

  it('refuses a name that is no field, such as that of the column', async () => {
    const { _id: id } = await storage.createObject(ctx, 'Case', { title: 'B', status: 'OPEN', days: 1, urgent: false, origin: 'x' });
    for (const effect of [
      create('title: params.title, case_source: params.title'),
      create('title: params.title, id: params.title'),
      '  - type: updateObject\n    target: case\n    set: { TITLE: params.title }\n',
      '  - type: createLink\n    linkType: RelatedTo\n    from: case\n    to: case\n    properties: { bY: params.title }\n',
    ]) {
      const { success, errors } = await run(effect, { title: 'A', case: id });
      expect(success, effect).toBe(false);
      expect(JSON.stringify(errors), effect).toMatch(/no field '(case_source|id|TITLE|bY)'/);
    }
    expect(await cases()).toHaveLength(1);
  });

  it('deletes no link if an end of the filter leads nowhere', async () => {
    const make = (title: string) => storage.createObject(ctx, 'Case', { title, status: 'OPEN', days: 1, urgent: false, origin: 'x' });
    const [a, b, parent] = [await make('a'), await make('b'), await make('parent')];
    for (const child of [a, b]) await storage.createLink(ctx, 'ChildOf', child._id, parent._id, {});
    const remove = (from: string, to = 'other') => `  - type: deleteLink\n    linkType: ChildOf\n    filter: { from: ${from}, to: ${to} }\n    expect: ALL\n`;
    const left = async () => (await storage.getLinks(ctx, parent._id, 'ChildOf', 'inbound')).items.length;
    for (const [from, params] of [['case', {}], ['data', { data: { _id: a._id, _type: 'Case' } }]] as const) {
      const { success, errors } = await run(remove(from), { other: parent._id, ...params });
      expect(success).toBe(false);
      expect(JSON.stringify(errors)).toMatch(/leads nowhere/);
      expect(await left()).toBe(2);
    }
    expect((await run(remove('case', 'other'), { case: a._id })).success).toBe(false);
    expect(await left()).toBe(2);
    expect((await run(remove('case'), { other: parent._id, case: a._id })).success).toBe(true);
    expect(await left()).toBe(1);
  });

  it('links an object that the same action made, and stores its ID', async () => {
    const { _id: parent } = await storage.createObject(ctx, 'Case', { title: 'parent', status: 'OPEN', days: 1, urgent: false, origin: 'x' });
    const effects = `  - type: createObject\n    objectType: Note\n    properties: { text: params.title }\n  - type: createLink\n    linkType: NoteOn\n    from: note\n    to: other\n${create('title: note')}`;
    const { success, errors } = await run(effects, { title: 'A', other: parent });
    expect({ success, errors }).toMatchObject({ success: true });
    const link = (await storage.getLinks(ctx, parent, 'NoteOn', 'inbound')).items[0]!;
    expect((await cases()).map((c) => c['title'])).toContain(link._fromId);
  });

  it('refuses a link without a field that it must have', async () => {
    const { _id: id } = await storage.createObject(ctx, 'Case', { title: 'B', status: 'OPEN', days: 1, urgent: false, origin: 'x' });
    const { success, errors } = await run('  - type: createLink\n    linkType: FollowsFrom\n    from: case\n    to: case\n', { case: id });
    expect(success).toBe(false);
    expect(JSON.stringify(errors)).toMatch(/reason.*missing/);
    expect((await storage.getLinks(ctx, id, 'FollowsFrom', 'outbound')).items).toEqual([]);
  });

  it('lets no action write a @readonly field, whatever the value', async () => {
    const { _id: id } = await storage.createObject(ctx, 'Case', { title: 'B', status: 'OPEN', days: 1, urgent: false, origin: 'x' });
    for (const effect of [
      create('title: params.title, source: params.title'),
      create('title: params.title, source: params.missing'),
      '  - type: updateObject\n    target: case\n    set: { origin: params.title }\n',
      '  - type: createLink\n    linkType: RelatedTo\n    from: case\n    to: case\n    properties: { by: params.title }\n',
    ]) {
      const { success, errors } = await run(effect, { title: 'A', case: id });
      expect(success, effect).toBe(false);
      expect(JSON.stringify(errors), effect).toMatch(/@readonly/);
    }
    expect(await cases()).toHaveLength(1);
    expect((await cases())[0]).toMatchObject({ origin: 'x' });
  });
});
