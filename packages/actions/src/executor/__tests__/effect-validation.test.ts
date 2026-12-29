/**
 * Every write an action makes is held to the schema.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseOdl } from '@openfoundry/odl';
import type { OntologySchema, RequestContext } from '@openfoundry/spi';
import { MemoryStorageProvider } from '@openfoundry/storage-memory';
import { parseActionManifest } from '../../parser/index.js';
import { ActionExecutor } from '../action-executor.js';
import type { CelEvalResult } from '../types.js';

const schema = parseOdl(`
extend schema @namespace(name: "test", version: "0.1.0")

enum Priority { LOW HIGH }

type Case @objectType {
  id: ID! @primary
  caseNumber: String! @unique @immutable
  priority: Priority!
  amount: Float @constraint(expr: "value > 0")
  code: String @constraint(expr: "value.matches('^[A-Z]+$')")
}

type Account @objectType {
  id: ID! @primary
  status: String!
}

type Concerns @linkType(from: "Case", to: "Account", cardinality: MANY_TO_MANY) {
  id: ID! @primary
  priority: Priority
}

type OpenCase @actionType {
  caseNumber: String! @param
  priority: String @param
  # Any type, so that a wrong one gets as far as the effect.
  amount: JSON @param
  code: String @param
}

type EditCase @actionType {
  case: Case! @param
  caseNumber: String @param
  priority: String @param
  amount: Float @param
}

type LinkCase @actionType {
  case: Case! @param
  account: Account! @param
  priority: String @param
}
`);

const spi: OntologySchema = {
  version: 1,
  objectTypes: [
    { name: 'Case', properties: ['caseNumber', 'priority', 'amount', 'code'].map((name) => ({ name, type: 'String' })) },
    { name: 'Account', properties: [{ name: 'status', type: 'String' }] },
  ],
  linkTypes: [{ name: 'Concerns', fromType: 'Case', toType: 'Account', cardinality: 'MANY_TO_MANY' }],
};

const manifest = (action: string, effects: string) =>
  parseActionManifest(`action: ${action}\nversion: 1\nreversible: false\neffects:\n${effects}`).manifest!;

const OPEN = manifest('OpenCase', `
  - type: createObject
    objectType: "Case"
    properties:
      caseNumber: "params.caseNumber"
      priority: "params.priority"
      amount: "params.amount"
      code: "params.code"
`);
const edit = (...fields: string[]) => manifest('EditCase', `
  - type: updateObject
    target: "case"
    set:
${fields.map((f) => `      ${f}: "params.${f}"`).join('\n')}
`);
const LINK = manifest('LinkCase', `
  - type: createLink
    linkType: "Concerns"
    from: "case"
    to: "account"
    properties:
      priority: "params.priority"
`);

const ctx: RequestContext = { tenantId: 't1', actorId: 'u1' };
const actor = { id: 'u1', type: 'user' as const, roles: [] };

describe('action effects are validated against the schema', () => {
  let storage: MemoryStorageProvider;
  let evaluate: ReturnType<typeof vi.fn<(expr: string, vars: Record<string, unknown>) => Promise<CelEvalResult>>>;
  const run = (m: typeof OPEN, params: Record<string, unknown>) =>
    new ActionExecutor({
      storage,
      security: { checkPermission: async () => ({ allowed: true }) },
      cel: { evaluate },
    }).execute(m, params, actor, { requestContext: ctx }, schema);
  const cases = async () => (await storage.queryObjects(ctx, 'Case', { and: [] }, { limit: 10, offset: 0 })).items;
  const seed = (props: Record<string, unknown> = {}) =>
    storage.createObject(ctx, 'Case', { caseNumber: 'C1', priority: 'LOW', ...props });

  beforeEach(async () => {
    storage = new MemoryStorageProvider();
    await storage.applySchema(ctx, spi);
    evaluate = vi.fn(async () => ({ value: true }));
  });

  it('creates an object whose values are all valid', async () => {
    const r = await run(OPEN, { caseNumber: 'C1', priority: 'HIGH', amount: 5, code: 'AB' });
    expect(r.errors).toEqual([]);
    expect(await cases()).toHaveLength(1);
  });

  it.each([
    ['an unknown enum value', { priority: 'BANANA' }, 'Case.priority'],
    ['a missing required field', {}, 'Case.priority'],
    ['a value of the wrong type', { priority: 'LOW', amount: 'lots' }, 'Case.amount'],
    ['a value a @constraint forbids', { priority: 'LOW', amount: -5 }, 'Case.amount'],
  ])('refuses to create an object with %s, and writes nothing', async (_name, params, path) => {
    const r = await run(OPEN, { caseNumber: 'C1', ...params });
    expect(r.success).toBe(false);
    expect(r.errors[0]).toMatchObject({ code: 'VALIDATION_ERROR', path });
    expect(await cases()).toHaveLength(0);
  });

  it('refuses a duplicate @unique value', async () => {
    await seed();
    const r = await run(OPEN, { caseNumber: 'C1', priority: 'LOW' });
    expect(r.errors[0]).toMatchObject({ code: 'VALIDATION_ERROR', path: 'Case.caseNumber' });
    expect(await cases()).toHaveLength(1);
  });

  it('evaluates with CEL a constraint the engine cannot evaluate inline', async () => {
    evaluate.mockResolvedValue({ value: false });
    const r = await run(OPEN, { caseNumber: 'C1', priority: 'LOW', code: 'ab' });
    expect(r.errors[0]).toMatchObject({ code: 'VALIDATION_ERROR', path: 'Case.code' });
    expect(evaluate).toHaveBeenCalledWith("value.matches('^[A-Z]+$')", expect.objectContaining({ value: 'ab' }));
    expect(await cases()).toHaveLength(0);
  });

  it('refuses a write when a constraint cannot be evaluated', async () => {
    evaluate.mockResolvedValue({ error: 'unknown function' });
    const r = await run(OPEN, { caseNumber: 'C1', priority: 'LOW', code: 'ab' });
    expect(r.errors[0]).toMatchObject({ code: 'VALIDATION_ERROR', path: 'Case.code' });
    expect(await cases()).toHaveLength(0);
  });

  it('refuses an update to an invalid value or of an @immutable field', async () => {
    const c = await seed();
    const bad = await run(edit('priority'), { case: c._id, priority: 'BANANA' });
    expect(bad.errors[0]).toMatchObject({ code: 'VALIDATION_ERROR', path: 'case.priority' });
    const renamed = await run(edit('caseNumber'), { case: c._id, caseNumber: 'C2' });
    expect(renamed.errors[0]).toMatchObject({ code: 'VALIDATION_ERROR', path: 'case.caseNumber' });
    expect((await cases())[0]).toMatchObject({ caseNumber: 'C1', priority: 'LOW' });
  });

  it('does not block an update on an old invalid value it does not touch', async () => {
    const c = await seed({ priority: 'RETIRED_VALUE' });
    const r = await run(edit('amount'), { case: c._id, amount: 3 });
    expect(r.errors).toEqual([]);
    expect((await cases())[0]).toMatchObject({ amount: 3 });
  });

  it('refuses an invalid link property', async () => {
    const c = await seed();
    const a = await storage.createObject(ctx, 'Account', { status: 'ACTIVE' });
    const r = await run(LINK, { case: c._id, account: a._id, priority: 'BANANA' });
    expect(r.errors[0]).toMatchObject({ code: 'VALIDATION_ERROR', path: 'Concerns.priority' });
  });
});
