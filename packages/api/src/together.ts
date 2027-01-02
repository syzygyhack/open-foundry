/** What changes to who may see what have in common: each is written together with its audit record. */

import type { ObjectType } from '@openfoundry/odl';
import type { RequestContext } from '@openfoundry/spi';
import type { ApiDependencies } from './graphql/types.js';
import { logger } from './logger.js';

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
  const { items } = await objectManager.query(name, { field: '_id', operator: 'eq', value: id }, { limit: 1, includeDeleted: true, count: 'none' }, ctx);
  return items.length > 0;
}
