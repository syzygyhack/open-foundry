/**
 * Writes the seed data of the loaded packs when the gateway starts. It goes through the
 * engine, so the schema and its constraints apply, but not through an action: there is no
 * check of permission or consent, and no audit record.
 */
import { LinkManager, ObjectManager } from '@openfoundry/engine';
import type { ObjectManagerConfig } from '@openfoundry/engine';
import type { RequestContext, StorageProvider, Transaction } from '@openfoundry/spi';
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

/** Which seeds a tenant has had, whatever became of what they made. A seed is what `_written_by` says. */
export interface AppliedSeeds {
  /** Each with the ID of its object, or null for a link. */
  of(tenantId: string): Promise<ReadonlyMap<string, string | null>>;
  /** Fails if the seed is known. With `txn`, as a part of that transaction. */
  remember(tenantId: string, seed: string, objectId: string | null, txn?: Transaction): Promise<void>;
}

/** For the storage in memory, which begins with nothing at every start. */
export class MemoryAppliedSeeds implements AppliedSeeds {
  private readonly tenants = new Map<string, Map<string, string | null>>();

  async of(tenantId: string): Promise<ReadonlyMap<string, string | null>> {
    return new Map(this.tenants.get(tenantId));
  }

  async remember(tenantId: string, seed: string, objectId: string | null): Promise<void> {
    if (!this.tenants.has(tenantId)) this.tenants.set(tenantId, new Map());
    this.tenants.get(tenantId)!.set(seed, objectId);
  }
}

/**
 * The storage, but that whatever it makes is remembered in the same transaction: a gateway that
 * stops in between has made nothing, and of two that start at once only one makes it.
 */
function remembering(storage: StorageProvider, applied: AppliedSeeds): StorageProvider {
  const once = async <T extends { _id: string }>(ctx: RequestContext, isLink: boolean, make: (txn: Transaction) => Promise<T>): Promise<T> => {
    const txn = await storage.beginTransaction(ctx);
    try {
      const made = await make(txn);
      await applied.remember(ctx.tenantId, ctx.writtenBy!, isLink ? null : made._id, txn);
      await txn.commit();
      return made;
    } catch (err) {
      await txn.rollback();
      throw err;
    }
  };
  const own: Partial<StorageProvider> = {
    createObject: (ctx, type, properties) => once(ctx, false, (txn) => txn.createObject(type, properties)),
    createLink: (ctx, type, fromId, toId, properties) => once(ctx, true, (txn) => txn.createLink(type, fromId, toId, properties)),
  };
  return new Proxy(storage, {
    get(target, key) {
      const value: unknown = own[key as keyof StorageProvider] ?? Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) as unknown : value;
    },
  });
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
  { schema, storage, applied, rules, eventEmitter, ctx, logger }: Pick<ObjectManagerConfig, 'schema' | 'storage' | 'rules' | 'eventEmitter'> & {
    applied: AppliedSeeds; ctx: RequestContext; logger: Log;
  },
): Promise<SeedResult> {
  const result: SeedResult = { objects: 0, links: 0, skippedObjects: 0, existing: [], gone: [] };
  const managers = { schema, rules, eventEmitter, storage: remembering(storage, applied) };
  const [objectManager, linkManager] = [new ObjectManager(managers), new LinkManager(managers)];
  let known = await applied.of(ctx.tenantId);
  // `ref` to the ID made for it. The compiler has put the name of the pack in front.
  const ids = new Map<string, string>();

  /** Another gateway that starts at the same time may have been faster. */
  const isKnownNow = async (seed: string): Promise<boolean> => {
    known = await applied.of(ctx.tenantId);
    return known.has(seed);
  };
  /**
   * Remembers what was there already. False if another gateway was faster: with this seed, or with this
   * object for another one. If it cannot be remembered for another reason, it is there all the same.
   */
  const claim = async (seed: string, id: string): Promise<boolean> => {
    try {
      await applied.remember(ctx.tenantId, seed, id);
      return true;
    } catch (err) {
      if (await isKnownNow(seed) || [...known.values()].includes(id)) return false;
      logger.warn(`Seed: ${id} is not remembered yet for ${seed}: ${reasonOf(err)}`);
      return true;
    }
  };

  /**
   * The object that v0.4 made for a seed, or that somebody made before the pack had it: the one with
   * the same unique value, or where the seed has none, with the same name or title. Two people can
   * have one name, so that each is taken for one seed only, and not if one of its unique values says that it is another.
   */
  const findObject = async (type: string, fields: Record<string, unknown>): Promise<string | undefined> => {
    const isGiven = ({ name }: { name: string }, of: Record<string, unknown>): boolean => of[name] !== undefined && of[name] !== null;
    const declared = schema.objectTypes.find((o) => o.name === type)?.fields ?? [];
    const unique = declared.filter((f) => f.directives.some((d) => d.kind === 'unique'));
    const byUnique = unique.filter((f) => isGiven(f, fields));
    const keys = byUnique.length > 0 ? byUnique : declared.filter((f) => (f.name === 'name' || f.name === 'title') && isGiven(f, fields)).slice(0, 1);
    const taken = new Set([...known.values(), ...ids.values()]);
    for (const { name } of keys) {
      const { items } = await storage.queryObjects(ctx, type, { field: name, operator: 'eq', value: fields[name] }, { limit: 1000 });
      const isAnother = (item: Record<string, unknown>): boolean => unique.some((f) => (
        f.name !== name && isGiven(f, item) && (isGiven(f, fields) ? item[f.name] !== fields[f.name] : byUnique.length === 0)));
      const free = items.find((item) => !taken.has(item._id) && !isAnother(item));
      if (free) return free._id;
    }
    return undefined;
  };

  /** The fields with IDs in place of refs. An object that is needed and is not there is an error. */
  const withIds = async (type: string, fields: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const result = { ...fields };
    for (const field of schema.objectTypes.find((o) => o.name === type)?.fields ?? []) {
      const ref = fields[field.name];
      if (typeof ref !== 'string' || !schema.objectTypes.some((o) => o.name === field.type.name)) continue;
      const id = ids.get(ref);
      if (id === undefined) throw new Error(`"${ref}", which it refers to, was not created`);
      if (!await storage.getObject(ctx, field.type.name, id)) throw new Error(`"${ref}", which it refers to, has been deleted`);
      result[field.name] = id;
    }
    return result;
  };

  for (const seed of seeds) {
    for (const { type, ref, fields: given } of seed.objects) {
      const writtenBy = `seed:${ref}`;
      try {
        if (!known.has(writtenBy)) {
          const fields = await withIds(type, given);
          let earlier = await findObject(type, fields);
          while (earlier && !await claim(writtenBy, earlier) && !known.has(writtenBy)) earlier = await findObject(type, fields);
          if (earlier) {
            ids.set(ref, known.get(writtenBy) ?? earlier);
          } else {
            const { _id: id } = await objectManager.create(type, fields, { ...ctx, writtenBy });
            ids.set(ref, id);
            logger.info(`Seed: created ${type} '${id}' (${ref})`);
            result.objects++;
            continue;
          }
        }
      } catch (err) {
        if (!await isKnownNow(writtenBy)) {
          logger.warn(`Seed: failed to create ${type} (${ref}): ${reasonOf(err)}`);
          continue;
        }
      }
      if (known.has(writtenBy)) ids.set(ref, known.get(writtenBy)!);
      result.skippedObjects++;
    }

    for (const { type, from, to, fields } of seed.links) {
      const [fromId, toId] = [ids.get(from), ids.get(to)];
      if (fromId === undefined || toId === undefined) {
        logger.warn(`Seed: no link ${type} from ${from} to ${to}, since ${fromId === undefined ? from : to} was not created`);
        continue;
      }
      const link = { type, fromId, toId };
      const writtenBy = `seed:${seed.packName}:${type}:${from}->${to}`;
      try {
        let state = await findLink(storage, ctx, link);
        if (state || known.has(writtenBy)) {
          logger.info(`Seed: link ${type} ${link.fromId}→${link.toId} ${state === 'there' ? 'already exists' : 'has been removed since'}, skipping`);
          // Its permissions depend on the state, whether or not it can be remembered.
          if (!known.has(writtenBy)) await applied.remember(ctx.tenantId, writtenBy, null).catch((err: unknown) => logger.info(`Seed: link ${type} from ${from} to ${to} is not remembered yet: ${reasonOf(err)}`));
        } else {
          try {
            await linkManager.createLink(type, link.fromId, link.toId, fields, { ...ctx, writtenBy });
            result.links++;
            state = 'there';
          } catch (err) {
            if (!await isKnownNow(writtenBy)) logger.warn(`Seed: failed to create link ${type} from pack '${seed.packName}': ${reasonOf(err)}`);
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
