import { describe, it, expect } from 'vitest';
import { globSync, readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compilePacks, findPacks } from '@openfoundry/packs';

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
    // Not `books`: what a link leads to is checked when it is followed.
    expect(member!.alwaysVisible).toEqual(['id', 'memberNumber', 'name']);
    expect(member!.fieldsByRole['librarian']).toContain('email');
    expect(member!.alwaysVisible).not.toContain('email');
  });

  it('says who may lend and take back books', () => {
    const roles = ['librarian', 'admin'];
    const book = (permission: string) => ({ param: 'book', type: 'book', permission, required: true });
    expect(Object.fromEntries(loadExample().access)).toEqual({
      BorrowBook: { roles, objects: [book('can_borrow'), { param: 'member', type: 'member', permission: 'viewer', required: true }] },
      ReturnBook: { roles, objects: [book('can_return')] },
    });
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
