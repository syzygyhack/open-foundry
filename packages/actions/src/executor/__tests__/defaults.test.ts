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
}
type RelatedTo @linkType(from: "Case", to: "Case", cardinality: MANY_TO_MANY) {
  id: ID! @primary
  weight: Int! @default(value: 1)
  by: String @readonly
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
}`);
const ctx = { tenantId: 't1', actorId: 'u1' };

describe('fields with @default and @readonly', () => {
  let storage: MemoryStorageProvider;
  beforeEach(() => { storage = new MemoryStorageProvider(); });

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
    const { success, errors } = await run(update('days: params.days'), { case: id });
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
