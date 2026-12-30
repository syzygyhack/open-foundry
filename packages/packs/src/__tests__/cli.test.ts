import { spawnSync } from 'node:child_process';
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
