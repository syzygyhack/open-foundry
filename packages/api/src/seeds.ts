/**
 * Writes the seed data of the loaded packs when the gateway starts. It goes through the
 * engine, so the schema and its constraints apply, but not through an action: there is no
 * check of permission or consent, and no audit record.
 */
import type { LinkManager, ObjectManager } from '@openfoundry/engine';
import type { RequestContext, StorageProvider } from '@openfoundry/spi';
import type { SeedManifest } from './schema-loader.js';

export interface SeededLink {
  type: string;
  fromId: string;
  toId: string;
}

export interface SeedResult {
  objects: number;
  links: number;
  skippedObjects: number;
  /**
   * The seeded links that exist, new or from an earlier start. Their permissions still
   * have to be written, since only actions do that by themselves. A link that was refused,
   * or that has been removed since, must not give anyone access.
   */
  existing: SeededLink[];
}

interface Log {
  info(message: string): void;
  warn(message: string): void;
}

/** The engine throws plain objects with a message as well as errors. */
const reasonOf = (err: unknown): string => String((err as { message?: unknown } | null)?.message ?? err);

export async function applySeeds(
  seeds: readonly SeedManifest[],
  { storage, objectManager, linkManager, ctx, logger }: {
    storage: StorageProvider; objectManager: ObjectManager; linkManager: LinkManager; ctx: RequestContext; logger: Log;
  },
): Promise<SeedResult> {
  const result: SeedResult = { objects: 0, links: 0, skippedObjects: 0, existing: [] };
  // `ref` to the ID made for it, for all packs, which may refer to each other's objects.
  const ids = new Map<string, string>();

  /** Whether the link is there, or was: one that has been removed since is not made again. */
  const find = async ({ type, fromId, toId }: SeededLink): Promise<'there' | 'removed' | undefined> => {
    let found: 'removed' | undefined;
    let after: string | undefined;
    do {
      const page = await storage.getLinks(ctx, fromId, type, 'outbound', { limit: 1000, includeDeleted: true, ...(after ? { after } : {}) });
      for (const link of page.items) {
        if (link._toId !== toId) continue;
        if (!link._deletedAt) return 'there';
        found = 'removed';
      }
      after = page.hasNextPage && page.items.length > 0 ? page.cursor : undefined;
    } while (after);
    return found;
  };

  for (const seed of seeds) {
    for (const { type, ref, fields } of seed.objects) {
      // An object with the same name is taken for the one of an earlier start. Objects
      // without a name are made again, unless a unique field refuses them.
      const name = fields['name'] ?? fields['title'];
      if (name && typeof name === 'string') {
        try {
          const found = await storage.queryObjects(ctx, type, { field: 'name', operator: 'eq', value: name }, { limit: 1 });
          if (found.items.length > 0) {
            if (ref) ids.set(ref, found.items[0]!._id);
            result.skippedObjects++;
            continue;
          }
        } catch {
          // The type has no such field.
        }
      }
      try {
        const { _id: id } = await objectManager.create(type, fields, ctx);
        if (ref) ids.set(ref, id);
        logger.info(`Seed: created ${type} '${id}' (ref: ${ref ?? 'none'}) from pack '${seed.packName}'`);
        result.objects++;
      } catch (err) {
        logger.warn(`Seed: failed to create ${type} from pack '${seed.packName}': ${reasonOf(err)}`);
      }
    }

    for (const { type, from, to, fields } of seed.links) {
      const link = { type, fromId: ids.get(from) ?? from, toId: ids.get(to) ?? to };
      try {
        const earlier = await find(link);
        if (!earlier) {
          await linkManager.createLink(type, link.fromId, link.toId, fields, ctx);
          result.links++;
        } else {
          logger.info(`Seed: link ${type} ${link.fromId}→${link.toId} ${earlier === 'there' ? 'already exists' : 'has been removed since'}, skipping`);
        }
        if (earlier !== 'removed') result.existing.push(link);
      } catch (err) {
        logger.warn(`Seed: failed to create link ${type} from pack '${seed.packName}': ${reasonOf(err)}`);
      }
    }
  }
  return result;
}
