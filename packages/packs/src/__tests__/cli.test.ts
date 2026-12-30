import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BRANCHES, LIBRARY, onDisk } from './packs-on-disk.js';

const odl = (...args: string[]) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [resolve(import.meta.dirname, '../../dist/cli.js'), ...args], { encoding: 'utf-8' });
  return { status, stdout, stderr };
};

describe('odl validate', { timeout: 60_000 }, () => {
  it('says that a pack is right', () => {
    const root = onDisk({ library: LIBRARY, branches: BRANCHES });
    expect(odl('validate', join(root, 'library'), join(root, 'branches'))).toEqual({
      status: 0, stdout: 'library 1.2.0, branches 0.1.0: nothing wrong.\n', stderr: '',
    });
  });

  it('shows what each pack sends and copies, and what of it is restricted', () => {
    const lend = `${LIBRARY['actions/lend.yaml']}    properties: { note: member.email }
    discloses: [member.email]
sideEffects:
  - name: told
    type: event
    object: book
    config: { type: library.lent, data: { book: book.id, member: member.id, kind: "'loan'" } }
  - name: asked
    type: webhook
    object: book
    discloses: [member.email, book.title]
    config: { url: "\${LIB_WEBHOOK_URL}/lent", headers: { A: "Bearer \${LIB_WEBHOOK_TOKEN}" }, body: { to: member.email, title: book.title } }
  - name: nothing
    type: event
    object: member
    config: { type: library.seen }
`;
    const root = onDisk({ library: { ...LIBRARY, 'actions/lend.yaml': lend }, branches: BRANCHES });
    expect(odl('validate', join(root, 'library'), join(root, 'branches')).stdout).toBe(`library 1.2.0, branches 0.1.0: nothing wrong.

library sends or copies, "!" marks what not everybody may see:
  Lend, effect 2 (createLink): !member.email
  Lend, event library.lent about book: book.id, member.id
  Lend, webhook \${LIB_WEBHOOK_URL}/lent with \${LIB_WEBHOOK_TOKEN}: !member.email, book.title
  Lend, event library.seen about member: member.id
`);
  });

  it('says what is wrong, and where', () => {
    const { status, stdout, stderr } = odl('validate', join(onDisk({ branches: BRANCHES }), 'branches'));
    expect([status, stdout]).toEqual([1, '']);
    expect(stderr).toMatch(/branches\/pack\.yaml:6: This pack needs "example\.library", which is not loaded\./);
  });
});

describe('odl migrate', { timeout: 60_000 }, () => {
  const old = { 'pack.yaml': 'name: old\nversion: 1.0.0\nnamespace: a\nschema:\n  - a.odl\n', 'a.odl': 'scalar Date\ntype Book @objectType {\n  id: ID! @primary\n}\n' };

  it('writes the files, and says what is left', () => {
    const root = onDisk({ old });
    const { status, stdout } = odl('migrate', join(root, 'old'));
    expect([status, stdout]).toEqual([1, expect.stringMatching(/^Changed: a\.odl, pack\.yaml\.\n\nOnly you can settle these.*\n\n1\. pack\.yaml: Say under "dataSubjects"/)]);
    expect(readFileSync(join(root, 'old/a.odl'), 'utf-8')).toBe('type Book @objectType {\n  id: ID! @primary\n}\n');
    expect(readFileSync(join(root, 'old/pack.yaml'), 'utf-8')).toMatch(/^format: 1\n[^]*\nunsettled:\n/);
    const again = odl('migrate', join(root, 'old'));
    expect([again.status, again.stderr]).toEqual([1, expect.stringMatching(/has "format" already/)]);
  });

  it('writes nothing if asked to', () => {
    const root = onDisk({ old });
    expect(odl('migrate', '--dry-run', join(root, 'old')).stdout).toMatch(/^Would change: a\.odl, pack\.yaml\./);
    expect(readFileSync(join(root, 'old/pack.yaml'), 'utf-8')).toBe(old['pack.yaml']);
  });
});
