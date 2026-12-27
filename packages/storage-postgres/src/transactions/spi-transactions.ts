/**
 * The PgTransaction behind an SPI Transaction this package handed out.
 *
 * Lets a store outside the StorageProvider (consent) write on the connection
 * the caller already holds, given only the opaque SPI Transaction. The pool is
 * kept too: a transaction on another database must not be used.
 */

import type { Pool } from 'pg';
import type { Transaction } from '@openfoundry/spi';
import type { PgTransaction } from './pg-transaction.js';

const transactions = new WeakMap<Transaction, { pool: Pool; tx: PgTransaction }>();

export function registerSpiTransaction(txn: Transaction, pool: Pool, tx: PgTransaction): void {
  transactions.set(txn, { pool, tx });
}

/** The PgTransaction behind `txn`, if it belongs to `pool`. */
export function pgTransactionOf(pool: Pool, txn: Transaction | undefined): PgTransaction | undefined {
  const entry = txn && transactions.get(txn);
  return entry?.pool === pool ? entry.tx : undefined;
}
