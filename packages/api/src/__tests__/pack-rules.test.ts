/**
 * The rules of the shipped packs, as the gateway compiles them, with the real evaluator.
 */
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { packRules } from '@openfoundry/actions';
import { compileRules, RuleEvaluator } from '@openfoundry/cel-evaluator';
import type { Rule } from '@openfoundry/engine';
import { compilePacks, findPacks } from '@openfoundry/packs';

const root = resolve(import.meta.dirname, '../../../..');
const rulesOf = async (dir: string, packs: string[]): Promise<Rule[]> => {
  const { schema: parsed, manifests: manifestRegistry } = compilePacks(findPacks({ dirs: [resolve(root, dir)], names: packs }));
  return packRules(parsed, parsed.actionTypes.map((a) => manifestRegistry.get(a.name)!));
};

describe('the rules of the shipped packs', () => {
  it('can all be used', async () => {
    const all = await rulesOf('domain-packs', ['core', 'nhs-acute', 'aml', 'supply-chain']);
    expect(all.length).toBeGreaterThan(40);
    const paths = compileRules(all);
    expect(paths.get('TransferWard, precondition 3')).toContainEqual(['patient', 'currentWard', 'id']);
    // It compiles all of them twice, which takes seconds while the other suites run.
  }, 60_000);

  describe('on registering a patient', () => {
    let rules: RuleEvaluator;
    beforeAll(async () => { rules = await RuleEvaluator.start(await rulesOf('domain-packs', ['core', 'nhs-acute']), { limits: { threads: 1 } }); });
    afterAll(() => rules.close());

    it.each([[null, []], [true, ['GRANT']], [false, ['DENY']]])('with consent: %j, records %j', async (consent, decisions) => {
      const { manifests: manifestRegistry } = compilePacks(findPacks({ dirs: [resolve(root, 'domain-packs')], names: ['core', 'nhs-acute'] }));
      const all = await rulesOf('domain-packs', ['core', 'nhs-acute']);
      const recorded: unknown[] = [];
      for (const [i, effect] of manifestRegistry.get('RegisterPatient')!.effects.entries()) {
        if (effect.type !== 'recordConsent') continue;
        const id = `RegisterPatient, condition of effect ${i + 1}`;
        const rule = all.find((r) => r.id === id)!;
        const values = { ...Object.fromEntries(Object.keys(rule.variables).map((name) => [name, null])), params: { consent } };
        if (await rules.evaluate(id, values)) recorded.push(effect.decision);
      }
      expect(recorded).toEqual(decisions);
    });
  });
});
