/** Finds packs on disk and picks those that are asked for. */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { isMap, parseDocument } from 'yaml';
import { PackError } from './problems.js';

export interface PackSource {
  /** What pack.yaml calls it, or its folder if that cannot be told. */
  name: string;
  dir: string;
}

export interface FindOptions {
  /** Each is a pack, or a folder of packs. */
  dirs: readonly string[];
  /** The packs to use; all of them if this is left out or empty. */
  names?: readonly string[];
}

/** The pack that every deployment has, where it is there. */
const CORE = 'core';

/** The packs to load, the core pack first. */
export function findPacks({ dirs, names = [] }: FindOptions): PackSource[] {
  const found = dirs.flatMap(packsIn);
  const wanted = names.length > 0 ? [...new Set(names)] : [...new Set(found.map((p) => p.name))];
  const missing = wanted.filter((name) => !found.some((p) => p.name === name));
  if (missing.length > 0) {
    const there = found.map((p) => p.name).join(', ') || 'none';
    throw new PackError(missing.map((name) => ({ file: dirs.join(', '), message: `There is no pack "${name}". Found: ${there}.` })));
  }
  const order = [CORE, ...wanted.filter((name) => name !== CORE)];
  // Two packs with one name are both given, for the compiler to refuse.
  return order.flatMap((name) => found.filter((p) => p.name === name));
}

function packsIn(dir: string): PackSource[] {
  if (!existsSync(dir)) throw new PackError([{ file: dir, message: 'This folder of packs is not there.' }]);
  if (!statSync(dir).isDirectory()) throw new PackError([{ file: dir, message: 'This is not a folder. Name the folder of the pack.' }]);
  if (isPack(dir)) return [sourceOf(dir)];
  // Volumes in Kubernetes keep copies in hidden folders, such as `..data`.
  const packs = readdirSync(dir).filter((name) => !name.startsWith('.')).sort().map((name) => join(dir, name)).filter(isPack);
  if (packs.length === 0) throw new PackError([{ file: dir, message: 'There are no packs in this folder.' }]);
  return packs.map(sourceOf);
}

const isPack = (dir: string): boolean => statSync(join(dir, 'pack.yaml'), { throwIfNoEntry: false })?.isFile() ?? false;

function sourceOf(dir: string): PackSource {
  const doc = parseDocument(readFileSync(join(dir, 'pack.yaml'), 'utf-8'));
  const name: unknown = isMap(doc.contents) ? doc.contents.get('name') : undefined;
  return { name: typeof name === 'string' && name ? name : basename(resolve(dir)), dir };
}
