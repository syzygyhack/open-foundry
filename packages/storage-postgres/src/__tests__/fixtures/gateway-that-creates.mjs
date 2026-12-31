// A gateway for two-gateways.integration.test.ts. Says which writes failed.
import { PostgresStorageProvider } from '../../../dist/index.js';

const { CONNECTION, SCHEMA, START, COUNT } = process.env;
const provider = new PostgresStorageProvider({ ...JSON.parse(CONNECTION), maxPoolSize: 10 });
const ctx = { tenantId: 't', actorId: 'a' };
await provider.applySchema(ctx, JSON.parse(SCHEMA));
await new Promise((done) => { setTimeout(done, Number(START) - Date.now()); });

const failed = [];
await Promise.all(Array.from({ length: Number(COUNT) }, async (_, n) => {
  try {
    const { _id } = await provider.createObject(ctx, 'TwoItem', { n });
    await provider.createLink(ctx, 'TwoLink', _id, _id);
  } catch (err) {
    failed.push(err.message);
  }
}));
await provider.close();
process.send([...new Set(failed)], () => { process.exit(0); });
