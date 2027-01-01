import type { ApiDependencies } from '../graphql/types.js';

/** Changes of access and an audit without a database: `write` gets a record when what it belongs to has been committed. */
export function fakeTransactions(write: (record: unknown) => Promise<unknown>): { access: Pick<ApiDependencies['access'], 'change'>; auditWriter: ApiDependencies['auditWriter'] } {
  const pending = new Map<unknown, unknown[]>();
  return {
    access: {
      change: async (_caller, _changes, work) => {
        const txn = {} as Parameters<typeof work>[0];
        pending.set(txn, []);
        const result = await work(txn);
        for (const record of pending.get(txn)!) await write(record);
        return result;
      },
    },
    auditWriter: { writeAll: async (records: unknown[]) => { for (const record of records) await write(record); }, write: async (record: unknown, txn?: unknown) => (txn ? pending.get(txn)!.push(record) : write(record)) } as unknown as ApiDependencies['auditWriter'],
  };
}
