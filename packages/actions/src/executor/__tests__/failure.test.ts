/** Why an action was refused, which decides the HTTP status. */
import { describe, expect, it, vi } from 'vitest';
import { parseOdl } from '@openfoundry/odl';
import { OpenFoundryError } from '@openfoundry/spi';
import type { ErrorCategory, RequestContext } from '@openfoundry/spi';
import { MemoryStorageProvider } from '@openfoundry/storage-memory';
import { readManifest } from './read-manifest.js';
import { allowAll, executorWith } from './with-rules.js';

const schema = parseOdl(`
extend schema @namespace(name: "test", version: "0.1.0")

type Case @objectType {
  id: ID! @primary
  status: String!
  amount: Float @constraint(expr: "value > 0")
  number: String @unique
}

type Close @actionType {
  case: Case! @param
  amount: Float @param
  number: String @param
}
`);
const ctx: RequestContext = { tenantId: 't', actorId: 'a', traceId: 'x' } as RequestContext;
const CLOSE = readManifest(`
action: Close
preconditions:
  - expr: "case.status == 'OPEN'"
    error: "It is not open"
effects:
  - type: updateObject
    condition: "params.amount != 7.0"
    target: "case"
    set:
      amount: "params.amount"
      number: "params.number"
sideEffects:
  - name: tell
    type: event
    object: "case"
    config:
      eventType: "closed"
`);

type Around = NonNullable<Parameters<typeof executorWith>[1]>;

async function run(change: { allowed?: boolean; status?: string; params?: object; commit?: unknown; around?: Around; tell?: () => Promise<never> } = {}) {
  const storage = new MemoryStorageProvider();
  await storage.applySchema(ctx, { version: 1, linkTypes: [], objectTypes: [{ name: 'Case', properties: ['status', 'amount', 'number'].map((name) => ({ name, type: 'String' })) }] });
  const { _id } = await storage.createObject(ctx, 'Case', { status: change.status ?? 'OPEN' });
  await storage.createObject(ctx, 'Case', { status: 'OPEN', number: 'taken' });
  if (change.commit) {
    const begin = storage.beginTransaction.bind(storage);
    vi.spyOn(storage, 'beginTransaction').mockImplementation(async (c) => Object.assign(await begin(c), { commit: async () => { throw change.commit; } }));
  }
  const security = { ...allowAll, checkPermission: async () => ({ allowed: change.allowed ?? true }) };
  const sideEffectHandler = { execute: change.tell ?? (async () => ({ success: true })) };
  const executor = executorWith({ storage, security, sideEffectHandler } as never, change.around);
  return executor.execute(CLOSE, { case: _id, amount: 1, ...change.params }, { id: 'a', type: 'user', roles: [] }, { requestContext: ctx }, schema);
}

describe('the reason for which an action failed', () => {
  it('is not there if it succeeded', async () => {
    const result = await run();
    expect([result.success, result.failure]).toEqual([true, undefined]);
  });

  it('is not there either if only telling others about it failed', async () => {
    const result = await run({ tell: async () => { throw new Error('no such host'); } });
    expect([result.success, result.failure, result.affectedObjects.length]).toEqual([true, undefined, 1]);
  });

  it('is ours if no rule can be evaluated, whichever rule it is', async () => {
    const unavailable = Object.assign(new Error('Case: rules cannot be evaluated at the moment'), { code: 'PROVIDER_ERROR', category: 'system', retryable: true });
    for (const only of [/precondition/, /condition of/, /constraint/]) {
      const result = await run({ around: (rules) => ({ evaluate: async (id, ...rest) => { if (only.test(id)) throw unavailable; return rules.evaluate(id, ...rest); } }) });
      expect([result.failure, result.errors.map((e) => e.message)], String(only)).toEqual(['system', ['The action could not be applied']]);
    }
  });

  const dbError = (code: string) => Object.assign(new Error('x'), { code });
  it.each<[string, Parameters<typeof run>[0], ErrorCategory]>([
    ['no permission', { allowed: false }, 'authorization'],
    ['the state does not allow it', { status: 'CLOSED' }, 'conflict'],
    ['a parameter that there is not', { params: { nope: 1 } }, 'validation'],
    ['a missing parameter', { params: { case: undefined } }, 'validation'],
    ['an object that there is not', { params: { case: 'nobody' } }, 'validation'],
    ['a value that the schema refuses', { params: { amount: -1 } }, 'validation'],
    ['a value that the database refuses', { commit: dbError('22003') }, 'validation'],
    ['a unique value in use', { params: { number: 'taken' } }, 'conflict'],
    ['a unique value that somebody else took meanwhile', { commit: dbError('23505') }, 'conflict'],
    ['a unique value in use, and a wrong one', { params: { number: 'taken', amount: -1 } }, 'validation'],
    ['somebody was faster', { commit: new OpenFoundryError({ code: 'VERSION_CONFLICT', category: 'conflict', message: 'x' }) }, 'conflict'],
    ['an object that has gone meanwhile', { commit: new OpenFoundryError({ code: 'OBJECT_NOT_FOUND', category: 'not_found', message: 'x' }) }, 'conflict'],
    ['an effect that finds nothing to do it with', { commit: new OpenFoundryError({ code: 'EFFECT_EXECUTION_ERROR', category: 'conflict', message: 'x' }) }, 'conflict'],
    ['a database that is not there', { commit: new Error('ECONNREFUSED') }, 'system'],
    ['a database that takes too long', { commit: new OpenFoundryError({ code: 'OPERATION_TIMEOUT', category: 'timeout', message: 'x' }) }, 'timeout'],
  ])('%s', async (_what, change, failure) => {
    const result = await run(change);
    expect([result.success, result.failure], JSON.stringify(result.errors)).toEqual([false, failure]);
  });
});
