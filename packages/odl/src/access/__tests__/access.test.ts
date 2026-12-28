import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AccessRuleError, MAX_ACCESS_HOPS, MAX_ACCESS_PATHS, parseAccessRules } from '../index.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');
const HEAD = 'model\n  schema 1.1\ntype user\n';
const paths = (source: string, type: string, name: string) => parseAccessRules(HEAD + source).permissions.get(type)?.get(name);

describe('permission rules as paths', () => {
  it('writes each permission as a list of paths', () => {
    const rules = parseAccessRules(readFileSync(join(ROOT, 'domain-packs/nhs-acute/permissions/nhs-roles.fga'), 'utf8'));
    const of = (type: string, name: string) => rules.permissions.get(type)!.get(name);
    expect(of('patient', 'viewer')).toEqual([{ hops: [{ relation: 'admitted_to', to: 'ward' }], grants: ['assigned'] }]);
    expect(of('patient', 'can_admit')).toEqual([{ hops: [], grants: ['admin', 'clinician', 'nurse_in_charge'] }]);
    expect(of('bed', 'can_clean')).toEqual([{ hops: [{ relation: 'bed_in_ward', to: 'ward' }], grants: ['assigned', 'porter'] }]);
    expect(rules.objectRelations.get('patient')).toEqual(new Map([['admitted_to', 'ward']]));
    expect(of('patient', 'admitted_to')).toBeUndefined();
  });

  it('keeps a direct grant beside an inherited one', () => {
    expect(paths(`
type a
  relations
    define viewer: [user]
type b
  relations
    define in_a: [a]
    define viewer: [user] or viewer from in_a or other # both
    define other: [user]
`, 'b', 'viewer')).toEqual([
      { hops: [], grants: ['other', 'viewer'] },
      { hops: [{ relation: 'in_a', to: 'a' }], grants: ['viewer'] },
    ]);
  });

  it('reads every shipped rule file', () => {
    const files = ['domain-packs', 'examples'].flatMap((dir) => readdirSync(join(ROOT, dir), { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.fga') && !file.includes('node_modules')).map((file) => join(ROOT, dir, file)));
    expect(files.length).toBeGreaterThanOrEqual(4);
    for (const file of files) expect(parseAccessRules(readFileSync(file, 'utf8')).permissions.size, file).toBeGreaterThan(0);
  });

  const type = (body: string) => `type a\n  relations\n    define owner: [user]\ntype b\n  relations\n    define in_a: [a]\n    define reader: [user]\n${body}`;
  it.each([
    ['and', 'define x: reader and reader'],
    ['but not', 'define x: reader but not reader'],
    ['a condition', 'define x: [user with recent]'],
    ['everyone', 'define x: [user:*]'],
    ['a group', 'define x: [a#owner]'],
    ['two types', 'define x: [a, b]'],
    ['a user and a type', 'define x: [user, a]'],
    ['an object in an or', 'define x: [a] or reader'],
    ['[user] after another term', 'define x: reader or [user]'],
    ['brackets', 'define x: (reader or reader)'],
    ['an object relation as a permission', 'define x: in_a'],
    ['an object relation reached through another', 'define x: in_a from in_a'],
    ['a user relation after from', 'define x: owner from reader'],
    ['another name for an object relation', 'define alias: in_a\n    define x: owner from alias'],
    ['an unknown relation', 'define x: nobody'],
    ['an unknown relation after from', 'define x: owner from nowhere'],
    ['a relation the other type lacks', 'define x: reader from in_a'],
    ['an unknown type', 'define x: [c]'],
    ['a reserved name', 'define self: [user]'],
    ['a relation defined twice', 'define reader: [user]'],
    ['a relation that is its own source', 'define x: x'],
    ['a loop', 'define x: y\n    define y: x'],
    ['an unfinished or', 'define x: reader or'],
    ['anything else', 'grant x: reader'],
  ])('refuses %s, with the line', (_what, body) => {
    const lines = (HEAD + type('')).split('\n').length;
    let error: unknown;
    try { parseAccessRules(HEAD + type(`    ${body}\n`)); } catch (err) { error = err; }
    expect(error).toBeInstanceOf(AccessRuleError);
    expect([lines, lines + 1]).toContain((error as AccessRuleError).line);
  });

  it('refuses a loop over several types', () => {
    expect(() => paths('type a\n  relations\n    define in_b: [b]\n    define x: x from in_b\ntype b\n  relations\n    define in_a: [a]\n    define x: x from in_a\n', 'a', 'x')).toThrow(/a loop: a\.x -> b\.x -> a\.x/);
    expect(() => paths('type a\n  relations\n    define parent: [a]\n    define x: [user] or x from parent\n', 'a', 'x')).toThrow(/a loop/);
  });

  it('refuses relations on users, a type declared twice, and rules without users', () => {
    expect(() => parseAccessRules('type user\n  relations\n    define x: [user]\n')).toThrow(/line 3/);
    expect(() => parseAccessRules('type user\ntype a\ntype a\n')).toThrow(/line 3/);
    expect(() => parseAccessRules('type a\n')).toThrow(/"user" is not declared/);
  });

  it('allows as many hops and paths as the limits, and no more', () => {
    const chain = (n: number) => `type t0\n  relations\n    define v: [user]\n${Array.from({ length: n }, (_, i) => `type t${i + 1}\n  relations\n    define up: [t${i}]\n    define v: v from up\n`).join('')}`;
    expect(paths(chain(MAX_ACCESS_HOPS), `t${MAX_ACCESS_HOPS}`, 'v')![0]!.hops).toHaveLength(MAX_ACCESS_HOPS);
    expect(() => paths(chain(MAX_ACCESS_HOPS + 1), 't1', 'v')).toThrow(/more than 4 objects/);

    const wide = (n: number) => `type a\n  relations\n    define v: [user]\ntype b\n  relations\n${Array.from({ length: n }, (_, i) => `    define l${i}: [a]\n`).join('')}    define v: ${Array.from({ length: n }, (_, i) => `v from l${i}`).join(' or ')}\n`;
    expect(paths(wide(MAX_ACCESS_PATHS), 'b', 'v')).toHaveLength(MAX_ACCESS_PATHS);
    expect(() => paths(wide(MAX_ACCESS_PATHS + 1), 'b', 'v')).toThrow(/more than 16 paths/);
  });
});
