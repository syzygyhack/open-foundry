/**
 * Writes the seed data of the loaded packs when the gateway starts. It goes through the
 * engine, so the schema and its constraints apply, but not through an action: there is no
 * check of permission or consent, and no audit record.
 */
import type { LinkManager, ObjectManager } from '@openfoundry/engine';
import type { ParsedSchema } from '@openfoundry/odl';
import type { RequestContext, StorageProvider } from '@openfoundry/spi';
import type { SeedManifest } from '@openfoundry/packs';

export interface SeededLink {
  type: string;
  fromId: string;
  toId: string;
}

export interface SeedResult {
  objects: number;
  links: number;
  skippedObjects: number;
  /** The seeded links that exist. Their permissions still have to be written: only actions do that by themselves. */
  existing: SeededLink[];
  /**
   * Those that were refused, or removed since. They must not give anyone access, and
   * gateways up to 0.4.5 wrote their permissions all the same.
   */
  gone: SeededLink[];
}

interface Log {
  info(message: string): void;
  warn(message: string): void;
}

/** The engine throws plain objects with a message as well as errors. */
const reasonOf = (err: unknown): string => String((err as { message?: unknown } | null)?.message ?? err);

/**
 * Whether the link is there, or was. A link to an object that was deleted is not there.
 * What was is looked up first, so that a link made meanwhile is not taken for a removed one.
 */
export async function findLink(storage: StorageProvider, ctx: RequestContext, { type, fromId, toId }: SeededLink): Promise<'there' | 'removed' | undefined> {
  const exists = async (includeDeleted: boolean): Promise<boolean> => {
    let after: string | undefined;
    do {
      const page = await storage.getLinks(ctx, fromId, type, 'outbound', { limit: 1000, includeDeleted, ...(after ? { after } : {}) });
      if (page.items.some((link) => link._toId === toId)) return true;
      after = page.hasNextPage && page.items.length > 0 ? page.cursor : undefined;
    } while (after);
    return false;
  };
  if (!await exists(true)) return undefined;
  return await exists(false) ? 'there' : 'removed';
}

export async function applySeeds(
  seeds: readonly SeedManifest[],
  { schema, storage, objectManager, linkManager, ctx, logger }: {
    schema: ParsedSchema; storage: StorageProvider; objectManager: ObjectManager; linkManager: LinkManager; ctx: RequestContext; logger: Log;
  },
): Promise<SeedResult> {
  const result: SeedResult = { objects: 0, links: 0, skippedObjects: 0, existing: [], gone: [] };
  // `ref` to the ID made for it. The compiler has put the name of the pack in front.
  const ids = new Map<string, string>();

  /**
   * The object that an earlier start made: the one with the same unique value, or where
   * the type has none, with the same name or title. Two people can have one name.
   * Without any of these there is no telling, and the object is made again.
   */
  const findObject = async (type: string, fields: Record<string, unknown>): Promise<string | undefined> => {
    const declared = schema.objectTypes.find((o) => o.name === type)?.fields.filter((f) => fields[f.name] !== undefined && fields[f.name] !== null) ?? [];
    const unique = declared.filter((f) => f.directives.some((d) => d.kind === 'unique'));
    const keys = unique.length > 0 ? unique : declared.filter((f) => f.name === 'name' || f.name === 'title').slice(0, 1);
    for (const { name } of keys) {
      const { items } = await storage.queryObjects(ctx, type, { field: name, operator: 'eq', value: fields[name] }, { limit: 1 });
      if (items.length > 0) return items[0]!._id;
    }
    return undefined;
  };

  /** The fields with IDs in place of refs. An object that is needed and was not made is an error. */
  const withIds = (type: string, fields: Record<string, unknown>): Record<string, unknown> => {
    const result = { ...fields };
    for (const field of schema.objectTypes.find((o) => o.name === type)?.fields ?? []) {
      const ref = fields[field.name];
      if (typeof ref !== 'string' || !schema.objectTypes.some((o) => o.name === field.type.name)) continue;
      const id = ids.get(ref);
      if (id === undefined) throw new Error(`"${ref}", which it refers to, was not created`);
      result[field.name] = id;
    }
    return result;
  };

  for (const seed of seeds) {
    for (const { type, ref, fields: given } of seed.objects) {
      let fields = given;
      const skip = async (): Promise<boolean> => {
        const earlier = await findObject(type, fields);
        if (!earlier) return false;
        ids.set(ref, earlier);
        result.skippedObjects++;
        return true;
      };
      try {
        fields = withIds(type, given);
        if (await skip()) continue;
        const { _id: id } = await objectManager.create(type, fields, { ...ctx, writtenBy: `seed:${ref}` });
        ids.set(ref, id);
        logger.info(`Seed: created ${type} '${id}' (${ref})`);
        result.objects++;
      } catch (err) {
        // Another gateway that starts at the same time may have made it.
        if (await skip().catch(() => false)) continue;
        logger.warn(`Seed: failed to create ${type} (${ref}): ${reasonOf(err)}`);
      }
    }

    for (const { type, from, to, fields } of seed.links) {
      const [fromId, toId] = [ids.get(from), ids.get(to)];
      if (fromId === undefined || toId === undefined) {
        logger.warn(`Seed: no link ${type} from ${from} to ${to}, since ${fromId === undefined ? from : to} was not created`);
        continue;
      }
      const link = { type, fromId, toId };
      try {
        let state = await findLink(storage, ctx, link);
        if (state) {
          logger.info(`Seed: link ${type} ${link.fromId}→${link.toId} ${state === 'there' ? 'already exists' : 'has been removed since'}, skipping`);
        } else {
          try {
            await linkManager.createLink(type, link.fromId, link.toId, fields, { ...ctx, writtenBy: `seed:${seed.packName}:${type}:${from}->${to}` });
            result.links++;
            state = 'there';
          } catch (err) {
            logger.warn(`Seed: failed to create link ${type} from pack '${seed.packName}': ${reasonOf(err)}`);
            // Another gateway that starts at the same time may have made it.
            state = await findLink(storage, ctx, link);
          }
        }
        (state === 'there' ? result.existing : result.gone).push(link);
      } catch (err) {
        logger.warn(`Seed: cannot look for link ${type} from pack '${seed.packName}': ${reasonOf(err)}`);
      }
    }
  }
  return result;
}
