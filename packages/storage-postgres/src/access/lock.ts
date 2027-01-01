/**
 * The access lock: no write may rely on access whose removal is already confirmed.
 *
 * One lock per tenant. Every writer takes it before it checks anything: a change
 * that can take access away takes it alone, every other write shares it. The check
 * then runs in a later statement, which sees everything that was committed before
 * the lock was given. That needs READ COMMITTED: under REPEATABLE READ the check
 * would still see the data as it was before the wait.
 */

import { accessTypeName } from '@openfoundry/odl';
import type { Pool, PoolClient } from 'pg';
import { PgTransaction } from '../transactions/index.js';
import type { AccessSqlOptions } from './index.js';

export type AccessLockMode = 'shared' | 'exclusive';

/**
 * A change that a write makes. Types, links and fields are named as in the schema.
 * What identifies a row never changes in place: to move a link, a grant or a decision
 * is to end it and to make another, which are two changes. A purge is a deletion.
 */
export type AccessChange =
  | { kind: 'grant' }
  | { kind: 'revoke' }
  | { kind: 'createObject' }
  | { kind: 'deleteObject' }
  /** `newEnd`: the object at this end is made in the same transaction. */
  | { kind: 'createLink'; link: string; newEnd?: 'from' | 'to' | 'both' }
  | { kind: 'endLink'; link: string }
  | { kind: 'setField'; type: string; field: string }
  | { kind: 'decision'; decision: 'granted' | 'refused' | 'unplaced' | 'withdrawn' }
  | { kind: 'optOut'; optedOut: boolean }
  | { kind: 'emergency'; change: 'opened' | 'ended' };

type LockRules = Pick<AccessSqlOptions, 'schema' | 'sources' | 'consent'>;

/** Behind `lockFor` of `createAccessSql`, which has checked these rules and wrote its queries from them. */
export function accessLockFor(changes: readonly AccessChange[], rules: LockRules): AccessLockMode {
  // Every change is looked at, so that a wrong name never passes.
  return changes.map((change) => takesAccessAway(change, rules)).includes(true) ? 'exclusive' : 'shared';
}

function takesAccessAway(change: AccessChange, { schema, sources, consent }: LockRules): boolean {
  const subjects = Object.entries(consent?.subjects ?? {}).flatMap(([type, list]) => list.map((subject) => ({ type, subject })));
  const known = <T extends { name: string }>(list: readonly T[], name: string): T => {
    const found = list.find((item) => item.name === name);
    if (!found) throw new Error(`Access lock: "${name}" is not in the schema`);
    return found;
  };

  switch (change.kind) {
    case 'grant':
    case 'createObject':
      return false;
    case 'revoke':
    case 'deleteObject':
      return true;
    case 'createLink':
      known(schema.linkTypes, change.link);
      // An existing record is now about one more person, who may not allow it.
      return subjects.some(({ subject }) => (
        subject.kind === 'link' && subject.link === change.link && change.newEnd !== 'both' && change.newEnd !== subject.objectIs
      ));
    case 'endLink':
      known(schema.linkTypes, change.link);
      return [...Object.values(sources), ...subjects.map(({ subject }) => subject)].some((source) => source.kind === 'link' && source.link === change.link);
    case 'setField': {
      known(known(schema.objectTypes, change.type).fields, change.field);
      const type = accessTypeName(change.type);
      const holds = (source: { kind: string; field?: string }): boolean => source.kind === 'reference' && source.field === change.field;
      return Object.entries(sources).some(([relation, source]) => relation.startsWith(`${type}.`) && holds(source))
        || subjects.some((entry) => entry.type === type && holds(entry.subject));
    }
    case 'decision':
      return change.decision !== 'granted';
    case 'optOut':
      return change.optedOut !== false;
    case 'emergency':
      return change.change !== 'opened';
    default:
      throw new Error(`Access lock: not a known change: ${JSON.stringify(change satisfies never)}`);
  }
}

export interface AccessTransactionOptions {
  tenant: string;
  mode: AccessLockMode;
  /** How long to wait for this lock, and for any row, before giving up. */
  lockTimeoutMs?: number;
}

/** Deadlock: PostgreSQL undid everything, so it can simply run again. */
const DEADLOCK = '40P01';
const MAX_ATTEMPTS = 3;

/**
 * Run `work` in a transaction that holds the access lock of the tenant. Check
 * permission and consent inside it, never before. Commits when `work` resolves; on
 * a deadlock all of it runs again, so `work` must do nothing outside the database.
 */
export async function withAccessLock<T>(pool: Pool, options: AccessTransactionOptions, work: (client: PoolClient, transaction: PgTransaction) => Promise<T>): Promise<T> {
  const timeout = options.lockTimeoutMs ?? 5000;
  // To PostgreSQL, 0 means no limit.
  if (!Number.isInteger(timeout) || timeout <= 0) throw new RangeError('lockTimeoutMs must be a positive whole number');
  for (let attempt = 1; ; attempt++) {
    const transaction = await PgTransaction.begin(pool, 'READ COMMITTED');
    try {
      await transaction.client.query(
        `SELECT set_config('jit', 'off', true), set_config('lock_timeout', $1, true)`, [`${timeout}ms`],
      );
      // A statement of its own, before any other lock.
      await transaction.client.query(
        `SELECT pg_advisory_xact_lock${options.mode === 'shared' ? '_shared' : ''}(${ACCESS_LOCK_KEY})`, [options.tenant],
      );
      const result = await work(transaction.client, transaction);
      await transaction.commit();
      return result;
    } catch (err) {
      // If the connection is gone, the error that matters is the first one.
      if (transaction.isOpen) await transaction.rollback().catch(() => undefined);
      if ((err as { code?: unknown } | null)?.code !== DEADLOCK || attempt === MAX_ATTEMPTS) throw err;
    }
  }
}

/** The number of the lock, from the tenant as $1. */
export const ACCESS_LOCK_KEY = `hashtextextended('openfoundry.access:' || $1::text, 0)`;
