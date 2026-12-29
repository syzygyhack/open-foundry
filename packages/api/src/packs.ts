/**
 * The packs of this gateway, from its settings:
 *
 *   DOMAIN_PACKS_DIR         the folder of packs; the one of the installation if left out
 *   DOMAIN_PACKS             the packs to load; all of them if left out
 *   DOMAIN_PACKS_EXTRA_DIRS  more packs, or folders of packs, separated as in PATH
 */

import { existsSync } from 'node:fs';
import { delimiter, relative, resolve } from 'node:path';
import { compilePacks, findPacks } from '@openfoundry/packs';
import type { CompiledPack, CompiledPacks } from '@openfoundry/packs';

/** Throws a PackError with everything that is wrong with them. */
export function loadPacks(names?: readonly string[]): CompiledPacks {
  return compilePacks(findPacks({ dirs: [mainDir(), ...extraDirs()], names }));
}

/** Whether a pack is one of DOMAIN_PACKS_EXTRA_DIRS. */
export function isExternal(pack: CompiledPack): boolean {
  return relative(mainDir(), pack.dir).startsWith('..');
}

function mainDir(): string {
  const dir = process.env['DOMAIN_PACKS_DIR'] || resolve(import.meta.dirname, '../../../domain-packs');
  if (!existsSync(dir)) throw new Error(`There is no folder of packs at ${dir}. Set DOMAIN_PACKS_DIR.`);
  return dir;
}

function extraDirs(): string[] {
  return (process.env['DOMAIN_PACKS_EXTRA_DIRS'] ?? '').split(delimiter).map((dir) => dir.trim()).filter(Boolean);
}
