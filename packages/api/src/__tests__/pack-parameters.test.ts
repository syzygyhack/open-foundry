/**
 * An action refuses parameters that its type does not declare, so a manifest that
 * reads one could never be given it.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseOdl } from '@openfoundry/odl';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const packs = ['domain-packs', 'examples']
  .flatMap((base) => readdirSync(join(root, base)).map((name) => join(base, name)))
  .filter((pack) => existsSync(join(root, pack, 'schema')) && existsSync(join(root, pack, 'actions')));

describe('shipped packs', () => {
  it.each(packs)('%s declares every parameter that its actions read', (pack) => {
    const read = (dir: string, file: string) => readFileSync(join(root, pack, dir, file), 'utf8');
    const { actionTypes } = parseOdl(readdirSync(join(root, pack, 'schema')).filter((f) => f.endsWith('.odl')).map((f) => read('schema', f)).join('\n'));
    const manifests = readdirSync(join(root, pack, 'actions')).filter((f) => f.endsWith('.yaml'));
    expect(manifests.length).toBeGreaterThan(0);
    for (const file of manifests) {
      const text = read('actions', file).replace(/^\s*#.*$/gm, '');
      const action = actionTypes.find((a) => a.name === /^action:\s*"?(\w+)/m.exec(text)?.[1]);
      expect(action, `${file} is for an action of the schema`).toBeDefined();
      const declared = action!.fields.filter((f) => f.directives.some((d) => d.kind === 'param')).map((f) => f.name);
      const undeclared = [...text.matchAll(/\bparams(?:\.|\[['"])(\w+)/g)].map((m) => m[1]!).filter((name) => !declared.includes(name));
      expect(undeclared, file).toEqual([]);
    }
  });
});
