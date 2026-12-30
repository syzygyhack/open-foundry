/** The examples in the reference for packs are right: those that name a file make up a pack. */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { compilePacks, findPacks } from '../index.js';
import { readOdl } from '../odl.js';
import type { Problem } from '../problems.js';
import { onDisk } from './packs-on-disk.js';

const ROOT = resolve(import.meta.dirname, '../../../..');
const guide = readFileSync(join(ROOT, 'docs/external-domain-packs.md'), 'utf-8');
const blocks = [...guide.matchAll(/^```(\w*)\n(.*?)^```$/gms)].map(([, language, text]) => ({ language, text: text! }));
const fileOf = (text: string): string | undefined => /^# ([\w-]+\/[\w-]+\.(?:odl|yaml|fga)|pack\.yaml)$/m.exec(text.split('\n')[0]!)?.[1];

describe('the reference for packs', () => {
  it('shows a pack that loads', () => {
    const files = Object.fromEntries(blocks.flatMap(({ text }) => { const file = fileOf(text); return file ? [[file, text]] : []; }));
    const dir = onDisk({ 'my-pack': files });
    const { packs, access, seeds } = compilePacks(findPacks({ dirs: [join(ROOT, 'domain-packs/core'), join(dir, 'my-pack')] }));
    expect(packs[1]).toMatchObject({ name: 'my-pack', types: { objectTypes: 1, linkTypes: 1, actionTypes: 1, enums: 1 } });
    expect(access.get('ActivateWidget')!.objects).toMatchObject([{ param: 'widget', permission: 'can_activate' }]);
    expect(seeds).toMatchObject([{ objects: [{}, {}], links: [{}] }]);

    // The overview of the folder shows each of them where it is, and nothing else.
    const [, tree] = /A minimal external pack:\n\n```\n(.*?)^```$/ms.exec(guide)!;
    const shown: string[] = [];
    let folder = '';
    for (const [, indent, name] of tree!.matchAll(/^( +)([\w.-]+\/?)/gm)) {
      if (name!.endsWith('/')) folder = name!;
      else shown.push(indent!.length > 2 ? `${folder}${name}` : name!);
    }
    expect(shown.sort()).toEqual(Object.keys(files).sort());
  });

  it('has a tutorial whose reader ends up with a pack that loads', () => {
    const [text] = readFileSync(join(ROOT, 'docs/first-domain-pack.md'), 'utf-8').split('## 6. ');
    const files: Record<string, string> = {};
    let before = 0;
    for (const block of text!.matchAll(/^```\w*\n(.*?)^```$/gms)) {
      // The file is the last one named before its block.
      const path = [...text!.slice(before, block.index).matchAll(/`([\w-]+\/[\w-]+\.(?:odl|yaml|fga))`/g)].at(-1)![1]!;
      files[path.replace('library-pack/', '')] = block[1]!;
      before = block.index + block[0].length;
    }
    const dir = onDisk({ 'library-pack': files });
    const { seeds } = compilePacks(findPacks({ dirs: [join(ROOT, 'domain-packs/core'), join(dir, 'library-pack')] }));
    expect(seeds).toMatchObject([{ objects: [{}, {}], links: [] }]);
  });

  it('shows no ODL that would be refused', () => {
    const odl = blocks.filter(({ language }) => language === 'graphql');
    expect(odl.length).toBeGreaterThan(5);
    for (const { text } of odl) {
      const problems: Problem[] = [];
      readOdl('guide', text, problems);
      expect(problems, text).toEqual([]);
    }
  });
});
