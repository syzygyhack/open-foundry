/**
 * Values of the wrong type, and names that the action does not have, are refused
 * before any rule sees them. REST passes on whatever JSON the client sent.
 */
import { describe, expect, it } from 'vitest';
import { parseOdl } from '@openfoundry/odl';
import { MemoryStorageProvider } from '@openfoundry/storage-memory';
import { parseActionManifest } from '../../parser/index.js';
import { ActionExecutor } from '../action-executor.js';

const schema = parseOdl(`
enum Colour { RED GREEN }
type Try @actionType {
  text: String @param
  flag: Boolean @param
  count: Int @param
  ratio: Float @param
  day: Date @param
  colour: Colour @param
  data: JSON @param
  texts: [String!] @param
  counts: [Int!] @param
  colours: [Colour!] @param
  needed: Boolean! @param
}`);
const { manifest } = parseActionManifest('action: Try\nversion: 1\nreversible: false\neffects: []');

async function run(params: Record<string, unknown>) {
  let rules = 0;
  const { success, errors } = await new ActionExecutor({
    storage: new MemoryStorageProvider(),
    security: { checkPermission: async () => { rules++; return { allowed: true }; } },
    cel: { evaluate: async () => { rules++; return { value: true }; } },
  }).execute(manifest!, params, { id: 'u1', type: 'user', roles: [] }, { requestContext: { tenantId: 't1', actorId: 'u1' } }, schema);
  return { success, errors, rules };
}

describe('the types of action parameters', () => {
  it.each<[string, unknown]>([
    ['text', 'false'], ['text', ''], ['flag', false], ['count', 0], ['count', -3], ['ratio', 1], ['ratio', 0.5], ['day', '2026-06-01'], ['colour', 'RED'],
    ['data', 'x'], ['data', { a: [1] }], ['data', false], ['texts', []], ['texts', ['a']], ['counts', [1, 2]], ['colours', ['RED', 'GREEN']],
    ['flag', null], ['text', undefined], ['texts', null],
  ])('accepts %s: %j', async (name, value) => {
    expect(await run({ needed: true, [name]: value })).toMatchObject({ success: true, errors: [] });
  });

  it.each<[string, unknown]>([
    ['flag', 'false'], ['flag', 0], ['flag', []], ['text', 5], ['text', false], ['text', { a: 1 }], ['count', '5'], ['count', 1.5], ['count', true], ['ratio', '0.5'],
    ['day', 20260601], ['colour', 'red'], ['colour', 0], ['texts', 'a'], ['texts', [1]], ['texts', ['a', null]], ['counts', ['1']], ['colours', 'RED'], ['colours', ['BLUE']],
  ])('refuses %s: %j', async (name, value) => {
    const { success, errors, rules } = await run({ needed: true, [name]: value });
    expect(success).toBe(false);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: 'INVALID_PARAM', path: `params.${name}` });
    expect(errors[0]!.message).toMatch(/parameter/i);
    expect(rules).toBe(0);
  });

  it('refuses a name that the action does not have', async () => {
    for (const name of ['Flag', 'falg', 'constructor', '__proto__']) {
      const params = JSON.parse(`{"needed": true, "${name}": false}`) as Record<string, unknown>;
      expect((await run(params)).errors, name).toEqual([{ code: 'INVALID_PARAM', message: `Try has no parameter "${name}"`, path: `params.${name}` }]);
    }
  });

  it('reports a missing parameter once', async () => {
    for (const params of [{}, { needed: null }]) expect((await run(params)).errors).toMatchObject([{ code: 'MISSING_REQUIRED_PARAM' }]);
  });
});
