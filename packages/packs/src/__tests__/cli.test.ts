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

  it('says what is wrong, and where', () => {
    const { status, stdout, stderr } = odl('validate', join(onDisk({ branches: BRANCHES }), 'branches'));
    expect([status, stdout]).toEqual([1, '']);
    expect(stderr).toMatch(/branches\/pack\.yaml:6: This pack needs "example\.library", which is not loaded\./);
  });
});
