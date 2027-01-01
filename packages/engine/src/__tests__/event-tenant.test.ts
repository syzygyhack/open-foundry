import type { CloudEvent } from '@openfoundry/spi';
import { expect, it } from 'vitest';
import { EngineEventEmitter } from '../events/index.js';

it('an event of an object or a link says whose tenant it is of, as IDs are not unique beyond one', async () => {
  const sent: CloudEvent[] = [];
  const emitter = new EngineEventEmitter({ publish: async (event: CloudEvent) => { sent.push(event); }, subscribe: () => () => undefined } as never);
  const ctx = { tenantId: 't7', actorId: 'u' };
  await emitter.emitObjectCreated(ctx, 'Ward', 'w', 1);
  await emitter.emitObjectUpdated(ctx, 'Ward', 'w', 2, {});
  await emitter.emitObjectDeleted(ctx, 'Ward', 'w', 3);
  await emitter.emitLinkCreated(ctx, 'In', 'l', 'a', 'b', 1);
  await emitter.emitLinkDeleted(ctx, 'In', 'l', 'a', 'b', 1);
  expect(sent.map((event) => event.tenantid)).toEqual(['t7', 't7', 't7', 't7', 't7']);
});
