/** Changes to who may see what, which are written together with their audit record. */

import type { ObjectType } from '@openfoundry/odl';
import type { RequestContext, Transaction } from '@openfoundry/spi';
import type { ApiDependencies } from './graphql/types.js';
import { logger } from './logger.js';

/** Either all of `work` is stored, or nothing. */
export async function together<T>({ storage }: Pick<ApiDependencies, 'storage'>, ctx: RequestContext, work: (txn: Transaction) => Promise<T>): Promise<T> {
  const txn = await storage.beginTransaction(ctx);
  try {
    const result = await work(txn);
    await txn.commit();
    return result;
  } catch (err) {
    // The first error is the one that says what is wrong.
    await txn.rollback().catch(() => undefined);
    throw err;
  }
}

/** Records that a change failed. If that fails too, the log has both, and the caller gets the answer for the first. */
export async function auditFailure(write: () => Promise<unknown>): Promise<void> {
  try {
    await write();
  } catch (err) {
    logger.error({ err }, 'The failure of a change could not be audited');
  }
}

/** Whether the tenant has this object, deleted or not: access to it can still be revoked, and a refusal outlives a person. */
export async function isStored({ objectManager }: Pick<ApiDependencies, 'objectManager'>, { name }: ObjectType, id: string, ctx: RequestContext): Promise<boolean> {
  const { items } = await objectManager.query(name, { field: '_id', operator: 'eq', value: id }, { limit: 1, offset: 0, includeDeleted: true }, ctx);
  return items.length > 0;
}
