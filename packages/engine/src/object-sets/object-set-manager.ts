/**
 * ObjectSetManager — manages saved query definitions.
 *
 * It does not run them: what a set gives depends on what the caller may see.
 */

import type {
  RequestContext,
  ObjectSetDefinition,
  ObjectSetStore,
} from '@openfoundry/spi';

export class ObjectSetManager {
  constructor(private readonly store: ObjectSetStore) {}

  async create(
    def: Omit<ObjectSetDefinition, 'id' | 'createdAt' | 'updatedAt'>,
    ctx: RequestContext,
  ): Promise<ObjectSetDefinition> {
    return this.store.create(ctx, def);
  }

  async get(id: string, ctx: RequestContext): Promise<ObjectSetDefinition | null> {
    return this.store.get(ctx, id);
  }

  async getByName(name: string, ctx: RequestContext): Promise<ObjectSetDefinition | null> {
    return this.store.getByName(ctx, name);
  }

  async list(objectType: string | undefined, ctx: RequestContext): Promise<ObjectSetDefinition[]> {
    return this.store.list(ctx, objectType);
  }

  async update(
    id: string,
    updates: Partial<Pick<ObjectSetDefinition, 'name' | 'description' | 'filter' | 'orderBy' | 'limit' | 'aggregation' | 'isPublic'>>,
    ctx: RequestContext,
  ): Promise<ObjectSetDefinition> {
    return this.store.update(ctx, id, updates);
  }

  async delete(id: string, ctx: RequestContext): Promise<void> {
    return this.store.delete(ctx, id);
  }
}
