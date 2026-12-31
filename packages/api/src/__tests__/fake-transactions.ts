import type { ApiDependencies } from '../graphql/types.js';

/** A storage and an audit of which only the transactions are real: `write` gets a record when what it belongs to has been committed. */
export function fakeTransactions(write: (record: unknown) => Promise<unknown>): Pick<ApiDependencies, 'storage' | 'auditWriter'> {
  const pending = new Map<unknown, unknown[]>();
  return {
    storage: {
      beginTransaction: async () => {
        const txn = {
          commit: async () => { for (const record of pending.get(txn)!) await write(record); },
          rollback: async () => { pending.delete(txn); },
        };
        pending.set(txn, []);
        return txn;
      },
    },
    auditWriter: { write: async (record: unknown, txn?: unknown) => (txn ? pending.get(txn)!.push(record) : write(record)) },
  } as unknown as Pick<ApiDependencies, 'storage' | 'auditWriter'>;
}
