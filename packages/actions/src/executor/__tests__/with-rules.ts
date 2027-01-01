/**
 * An action executor with the real evaluator, holding the rules of the action and the
 * schema that it is asked to run.
 */
import { afterAll } from 'vitest';
import { RuleEvaluator } from '@openfoundry/cel-evaluator';
import type { ParsedSchema } from '@openfoundry/odl';
import type { ConsentSubject } from '@openfoundry/spi';
import type { ActionManifest } from '../../manifest.js';
import { ActionExecutor } from '../action-executor.js';
import { packRules } from '../rules.js';
import type { ActionExecutorConfig, SecurityLayer } from '../types.js';

type Rules = ActionExecutorConfig['rules'];

const started = new Map<string, Promise<RuleEvaluator>>();
afterAll(async () => {
  for (const rules of await Promise.allSettled(started.values())) if (rules.status === 'fulfilled') await rules.value.close();
  started.clear();
});

export function rulesFor(schema: ParsedSchema, manifest: ActionManifest): Promise<RuleEvaluator> {
  const rules = packRules(schema, [manifest]);
  // Tests make the same rules again and again; shapes can refer to each other in a circle.
  const key = JSON.stringify([rules.map((r) => [r.id, r.expression, Object.keys(r.variables)]), schema.objectTypes, schema.linkTypes, schema.actionTypes]);
  if (!started.has(key)) started.set(key, RuleEvaluator.start(rules, { limits: { threads: 1 } }));
  return started.get(key)!;
}

/** Whoever asks may do everything, and everybody consents. */
export const allowAll: SecurityLayer = {
  checkPermission: async () => ({ allowed: true }),
  allowing: async (_actor, type, ids) => new Map(ids.map((id) => [id, [{ type, id, ground: 'consent' }]])),
  consentingByLink: async (_actor, _type, ids) => new Map(ids.map((id) => [id, []])),
  subjects: async () => new Map(),
};

/** Everybody is asked, as one query does. */
export function allowingBy(consents: (person: ConsentSubject) => boolean): SecurityLayer['allowing'] {
  return async (_actor, type, ids) => new Map(ids.map((id) => [id, consents({ type, id })] as const).flatMap(([id, yes]) => (yes ? [[id, [{ type, id, ground: 'consent' as const }]]] : [])));
}

/** Nobody's consent counts unless the test says so. `around` can look at what the rules are asked, or answer instead. */
export function executorWith(config: Omit<ActionExecutorConfig, 'rules' | 'dataSubjects'> & Partial<Pick<ActionExecutorConfig, 'dataSubjects'>>, around: (rules: Rules) => Partial<Rules> = () => ({})): Pick<ActionExecutor, 'execute'> {
  return {
    async execute(manifest, params, actor, ctx, schema) {
      const real = await rulesFor(schema, manifest);
      const rules: Rules = {
        pathsOf: (id) => real.pathsOf(id),
        evaluate: (id, values, question) => real.evaluate(id, values, question),
      };
      return new ActionExecutor({ dataSubjects: new Map(), ...config, rules: { ...rules, ...around(rules) } }).execute(manifest, params, actor, ctx, schema);
    },
  };
}
