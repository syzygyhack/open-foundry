import { describe, it, expect } from 'vitest';
import { globSync, readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  generateOpenFGASchema,
  mergeOpenFGAOverrides,
  actionPermissionRelation,
} from '@openfoundry/odl';
import { fgaDslToJson } from '../server.js';
import type { FgaTypeDef } from '../server.js';
import { compilePacks, findPacks } from '@openfoundry/packs';
import { toSnakeCase } from '../utils.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..');
const DOMAIN_PACKS_DIR = resolve(REPO_ROOT, 'domain-packs');
const EXAMPLE_PACK_DIR = resolve(REPO_ROOT, 'examples', 'library-pack');

/**
 * The library pack is the worked example in docs/first-domain-pack.md. A
 * tutorial whose example has quietly stopped working is worse than no tutorial,
 * so this exercises the same loading and authorization-model code the gateway
 * runs at boot.
 */
describe('examples/library-pack (tutorial worked example)', () => {
  const loadExample = () => compilePacks(findPacks({ dirs: [DOMAIN_PACKS_DIR, EXAMPLE_PACK_DIR], names: ['library'] }));

  it('loads, and declares what the tutorial says it declares', async () => {
    const { schema: parsed, packs, seeds: seedManifests } = loadExample();

    expect(packs.map(p => p.name)).toContain('library');
    expect(parsed.objectTypes.map(o => o.name)).toEqual(
      expect.arrayContaining(['Book', 'Member']),
    );
    expect(parsed.linkTypes.map(l => l.name)).toContain('BorrowedBy');
    expect(parsed.actionTypes.map(a => a.name)).toEqual(
      expect.arrayContaining(['BorrowBook', 'ReturnBook']),
    );
    // Three seeded objects: two books and a member.
    expect(seedManifests.flatMap(s => s.objects)).toHaveLength(3);
  });

  it('ships the field-permissions file the tutorial relies on', async () => {
    const { fieldPermissions } = loadExample();
    const member = fieldPermissions.find(c => c.objectType === 'Member');
    expect(member).toBeDefined();
    // Redaction only engages for types listed here, and once a type is listed
    // every stored field is hidden unless allowed. Virtual link fields are
    // authorized when their resolvers traverse to target objects.
    expect(member!.alwaysVisible).toEqual(
      expect.arrayContaining(['id', 'memberNumber', 'name']),
    );
    expect(member!.alwaysVisible).not.toContain('books');
    expect(member!.fieldsByRelation['librarian']).toContain('email');
    expect(member!.alwaysVisible).not.toContain('email');
  });

  it('satisfies the authorization-model contract the tutorial teaches', async () => {
    const { schema: parsed, permissionRules: permissionOverrides } = loadExample();
    const dsl = permissionOverrides.length > 0
      ? mergeOpenFGAOverrides(generateOpenFGASchema(parsed), permissionOverrides)
      : generateOpenFGASchema(parsed);
    const types = fgaDslToJson(dsl).type_definitions as FgaTypeDef[];
    const relations = new Map(
      types.map(t => [t.type, new Set(Object.keys(t.relations ?? {}))]),
    );

    // Every ObjectType needs `viewer`, or reads fail and production refuses to boot.
    for (const name of ['Book', 'Member']) {
      expect(relations.get(toSnakeCase(name))?.has('viewer')).toBe(true);
    }

    // Each action's permission relation must exist on its target type. The pack
    // declares these explicitly via @actionType(permission: "..."), which the
    // tutorial recommends over relying on the derivation.
    const objectTypeNames = new Set(parsed.objectTypes.map(o => o.name));
    const resolved = parsed.actionTypes
      .filter(a => ['BorrowBook', 'ReturnBook'].includes(a.name))
      .map(a => {
        const target = a.fields
          .filter(f => f.directives.some(d => d.kind === 'param'))
          .find(f => objectTypeNames.has(f.type.name))!;
        return {
          action: a.name,
          type: toSnakeCase(target.type.name),
          relation: actionPermissionRelation(a, objectTypeNames),
        };
      });

    expect(resolved).toEqual([
      { action: 'BorrowBook', type: 'book', relation: 'can_borrow' },
      { action: 'ReturnBook', type: 'book', relation: 'can_return' },
    ]);
    for (const r of resolved) {
      expect(relations.get(r.type)?.has(r.relation)).toBe(true);
    }
  });

  it('is what the tutorial shows, block by block', () => {
    const lines = (text: string) => text.split('\n').map((line) => line.replace(/(^|\s)#.*$/, '').trim()).filter(Boolean);
    const files = globSync('**/*.{yaml,odl,fga}', { cwd: EXAMPLE_PACK_DIR })
      .map((file) => lines(readFileSync(resolve(EXAMPLE_PACK_DIR, file), 'utf-8')));
    const tutorial = readFileSync(resolve(REPO_ROOT, 'docs/first-domain-pack.md'), 'utf-8').split('## 6. ')[0]!;
    const blocks = [...tutorial.matchAll(/^```(\w*)\n(.*?)^```$/gms)];
    expect(blocks.length).toBeGreaterThan(8);
    for (const [, , block] of blocks) {
      // A block may leave lines out, but not have others, or have them in another order.
      const shown = lines(block!);
      const longest = Math.max(...files.map((file) => {
        let at = 0;
        for (const line of file) if (line === shown[at]) at += 1;
        return at;
      }));
      expect(shown.slice(longest), block).toEqual([]);
    }
  });
});
