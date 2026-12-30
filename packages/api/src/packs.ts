/**
 * The packs of this gateway, from its settings:
 *
 *   DOMAIN_PACKS_DIR         the folder of packs; the one of the installation if left out
 *   DOMAIN_PACKS             the packs to load; needed in production, all of them if left out
 *   DOMAIN_PACKS_EXTRA_DIRS  more packs, or folders of packs, separated as in PATH
 */

import { existsSync } from 'node:fs';
import { delimiter, relative, resolve } from 'node:path';
import { compilePacks, findPacks } from '@openfoundry/packs';
import type { CompiledPack, CompiledPacks } from '@openfoundry/packs';
import type { Request, Response } from 'express';
import type { AuthenticatedUserInfo } from './graphql/types.js';
import { logger } from './logger.js';

/** Throws a PackError with everything that is wrong with them. */
export function loadPacks(names: readonly string[] = packNames(process.env['DOMAIN_PACKS'])): CompiledPacks {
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

/** The names in DOMAIN_PACKS: with commas between them, or the JSON list that the chart writes. */
export function packNames(setting: string | undefined): string[] {
  const text = (setting ?? '').trim();
  if (text.startsWith('[')) {
    try {
      const list = JSON.parse(text) as unknown[];
      return list.map((item) => (typeof item === 'string' ? item : (item as { name?: unknown } | null)?.name)).filter((name): name is string => typeof name === 'string' && name !== '');
    } catch {
      // Taken for names, of which the loader says that there are no such packs.
    }
  }
  return text.split(',').map((name) => name.trim()).filter(Boolean);
}

/** GET /admin/packs: what is loaded, for admins. */
export function packsRoute(loaded: object, authenticate: (req: Request) => Promise<AuthenticatedUserInfo>) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      const { roles } = await authenticate(req);
      if (roles.includes('admin')) res.json(loaded);
      else res.status(403).json({ error: { code: 'FORBIDDEN', message: 'This needs the role "admin"' } });
    } catch (err) {
      if ((err as { status?: unknown } | null)?.status === 401) {
        res.status(401).json({ error: { code: 'UNAUTHENTICATED', message: 'Authentication required' } });
        return;
      }
      logger.error({ err: err instanceof Error ? err.message : 'unknown' }, 'GET /admin/packs failed');
      res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
    }
  };
}
