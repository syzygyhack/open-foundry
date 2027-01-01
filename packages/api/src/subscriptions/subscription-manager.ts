/**
 * WebSocket subscription manager (Section 8.1.4).
 *
 * Bridges CloudEvents from the engine EventBus into GraphQL PubSub,
 * handles ID and filter-based subscription routing, and enforces
 * authentication on WebSocket connections.
 */

import type { GraphQLResolveInfo } from 'graphql';
import type { PubSub } from 'graphql-subscriptions';
import { everybody } from '@openfoundry/spi';
import type { CloudEvent } from '@openfoundry/spi';
import type { ObjectEventData, LinkEventData } from '@openfoundry/engine';
import type { EventBus } from '@openfoundry/engine';
import { subjectsOf } from '../access.js';
import { selected } from '../graphql/selection.js';
import { forgetReads } from '../reads/index.js';
import type { Given } from '../reads/index.js';
import { isAudited, recorderFor } from '../reads/record.js';
import { wrapError } from '../graphql/errors.js';
import type { AuthenticatedUserInfo, ResolverContext } from '../graphql/types.js';
import { lowerFirst } from '../utils.js';
import { logger } from '../logger.js';

// ─── Types ───

/** A change event delivered to GraphQL subscribers. */
export interface ChangeEvent {
  changeType: 'CREATED' | 'UPDATED' | 'DELETED';
  object: { id: string; _type: string };
  previousValues: Record<string, { old: unknown; new: unknown }> | null;
  causedBy: { actionType: string | null; actionId: string | null } | null;
  timestamp: string;
}

/** Filter criteria for foosChanged subscriptions. */
export interface SubscriptionFilter {
  [field: string]: unknown;
}

/** Result of authenticating a WebSocket connection. */
export type ConnectionAuthResult =
  | { authenticated: true; user: AuthenticatedUserInfo }
  | { authenticated: false; error: string };

/** Function that authenticates a WebSocket connection from connection params. */
export type ConnectionAuthenticator = (
  connectionParams: Record<string, unknown>,
) => Promise<ConnectionAuthResult>;

// ─── CloudEvent to ChangeEvent mapping ───

const OBJECT_EVENT_CHANGE_MAP = new Map<string, ChangeEvent['changeType']>([
  ['openfoundry.object.created', 'CREATED'],
  ['openfoundry.object.updated', 'UPDATED'],
  ['openfoundry.object.deleted', 'DELETED'],
]);

const LINK_EVENT_TYPES: Set<string> = new Set([
  'openfoundry.link.created',
  'openfoundry.link.updated',
  'openfoundry.link.deleted',
]);

/**
 * Convert a CloudEvent with ObjectEventData into a ChangeEvent
 * and the topic it should be published to.
 */
export function mapObjectEvent(
  event: CloudEvent<ObjectEventData>,
): { topic: string; changeEvent: ChangeEvent } | null {
  const changeType = OBJECT_EVENT_CHANGE_MAP.get(event.type);
  if (!changeType || !event.data) return null;

  const data = event.data;
  const topic = `${lowerFirst(data.objectType)}Changed`;

  const changeEvent: ChangeEvent = {
    changeType,
    object: { id: data.objectId, _type: data.objectType },
    previousValues: data.changes ?? null,
    causedBy: data.causedBy
      ? {
          actionType: data.causedBy.actionType ?? null,
          actionId: data.causedBy.actionId ?? null,
        }
      : null,
    timestamp: event.time,
  };

  return { topic, changeEvent };
}

/**
 * Convert a CloudEvent with LinkEventData into ChangeEvents
 * for the related object types.  Link events trigger change
 * notifications on both endpoints.
 */
export function mapLinkEvent(
  event: CloudEvent<LinkEventData>,
): { topic: string; objectId: string }[] | null {
  if (!LINK_EVENT_TYPES.has(event.type) || !event.data) return null;

  const data = event.data;
  // A link event affects both endpoints.  The subject field is "LinkType/linkId"
  // and the data carries fromId and toId.  We produce generic notifications
  // for each end.  The consuming subscription resolvers will refetch the
  // objects to build the full ChangeEvent payloads.
  //
  // TODO: Topics are keyed by object ID (e.g. "patient-123") rather than
  // type-level topics (e.g. "Patient"). Clients subscribing to "all Patient
  // changes" won't receive link events unless they subscribe to every patient
  // ID individually. Consider adding type-level topic publishing alongside
  // the per-ID topics.
  return [
    { topic: data.fromId, objectId: data.fromId },
    { topic: data.toId, objectId: data.toId },
  ];
}

// ─── Subscribable EventBus adapter ───

/**
 * Extends EventBus with a subscribe method so the subscription manager
 * can receive CloudEvents.
 */
export interface SubscribableEventBus extends EventBus {
  subscribe(handler: (event: CloudEvent) => void): () => void;
}

/**
 * In-memory subscribable event bus for testing and single-instance deploys.
 */
export class InMemorySubscribableEventBus implements SubscribableEventBus {
  public readonly events: CloudEvent[] = [];
  private handlers: Array<(event: CloudEvent) => void> = [];

  async publish(event: CloudEvent): Promise<void> {
    this.events.push(event);
    for (const handler of this.handlers) {
      handler(event);
    }
  }

  subscribe(handler: (event: CloudEvent) => void): () => void {
    this.handlers.push(handler);
    return () => {
      this.handlers = this.handlers.filter(h => h !== handler);
    };
  }

  clear(): void {
    this.events.length = 0;
  }
}

// ─── Subscription Manager ───

export interface SubscriptionManagerConfig {
  pubsub: PubSub;
  eventBus: SubscribableEventBus;
  authenticate: ConnectionAuthenticator;
}

/**
 * Manages the bridge between CloudEvents and GraphQL subscriptions.
 *
 * - Subscribes to the event bus for CloudEvents
 * - Maps them to ChangeEvent payloads
 * - Publishes to PubSub topics for GraphQL delivery
 * - Authenticates WebSocket connections
 */
export class SubscriptionManager {
  private readonly pubsub: PubSub;
  private readonly eventBus: SubscribableEventBus;
  private readonly authenticate: ConnectionAuthenticator;
  private unsubscribe: (() => void) | null = null;

  constructor(config: SubscriptionManagerConfig) {
    this.pubsub = config.pubsub;
    this.eventBus = config.eventBus;
    this.authenticate = config.authenticate;
  }

  /**
   * Start listening for CloudEvents and bridging them to PubSub.
   */
  start(): void {
    if (this.unsubscribe) return; // Already started

    this.unsubscribe = this.eventBus.subscribe((event: CloudEvent) => {
      this.handleCloudEvent(event);
    });
  }

  /**
   * Stop listening for CloudEvents.
   */
  stop(): void {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
  }

  /**
   * Authenticate a WebSocket connection.
   * Called during the graphql-ws connection_init phase.
   */
  async authenticateConnection(
    connectionParams: Record<string, unknown>,
  ): Promise<ConnectionAuthResult> {
    return this.authenticate(connectionParams);
  }

  /**
   * Get the PubSub instance for use by subscription resolvers.
   */
  getPubSub(): PubSub {
    return this.pubsub;
  }

  // ─── Internal ───

  private handleCloudEvent(event: CloudEvent): void {
    // Handle object lifecycle events
    if (OBJECT_EVENT_CHANGE_MAP.has(event.type)) {
      const mapped = mapObjectEvent(event as CloudEvent<ObjectEventData>);
      if (mapped) {
        // CQ-19: Log errors from pubsub publish instead of silently swallowing
        this.pubsub.publish(mapped.topic, {
          [mapped.topic]: mapped.changeEvent,
          [TENANT]: event.tenantid,
          [EVENT]: event.id,
        }).catch((err: unknown) => {
          logger.warn({ topic: mapped.topic, err: err instanceof Error ? err.message : String(err) }, 'PubSub publish failed');
        });
      }
      return;
    }

    // Handle link lifecycle events — emit change events for related objects
    if (LINK_EVENT_TYPES.has(event.type)) {
      const mappedLinks = mapLinkEvent(event as CloudEvent<LinkEventData>);
      if (mappedLinks) {
        for (const link of mappedLinks) {
          // Publish a minimal change notification; the subscription resolver
          // will refetch the full object if needed.
          const changeEvent: ChangeEvent = {
            changeType: 'UPDATED',
            object: { id: link.objectId, _type: 'unknown' },
            previousValues: null,
            causedBy: null,
            timestamp: event.time,
          };
          // Use a generic topic based on the objectId
          this.pubsub.publish(link.topic, { [link.topic]: changeEvent, [TENANT]: event.tenantid, [EVENT]: event.id }).catch((err: unknown) => {
            logger.warn({ topic: link.topic, err: err instanceof Error ? err.message : String(err) }, 'PubSub link event publish failed');
          });
        }
      }
    }
  }
}

// ─── Subscription resolver helpers ───

/** Beside the event, and so in no answer: the tenant whose object it is about. */
export const TENANT = 'openfoundry.tenant';
/** And the ID of the event, for the audit. */
export const EVENT = 'openfoundry.event';

/**
 * Whether this subscriber may hear of the event: it is of their own tenant, as another can have an object with the
 * same ID, they may see the object, and everybody whom it is about consents. Asked anew for each event.
 * If reads of the type are audited, the record is stored before the event is given.
 */
async function mayHear(payload: unknown, topic: string, event: ChangeEvent, given: Given, ctx: ResolverContext | undefined): Promise<boolean> {
  // Without somebody to ask about, nobody hears anything.
  if (!ctx?.deps?.access || !ctx.user?.id || !ctx.requestContext?.tenantId) return false;
  // What was asked for the event before is no answer for this one.
  forgetReads(ctx);
  const { tenantId } = ctx.requestContext;
  if ((payload as Record<string, unknown>)[TENANT] !== tenantId) return false;
  const { id, _type: type } = event.object;
  const { deps } = ctx;
  const stands = (await deps.access.standing({ tenantId, userId: ctx.user.id }, 'viewer', type, [id])).get(id);
  if (stands?.is !== 'allowed') return false;
  const definition = deps.schema.objectTypes.find((t) => t.name === type);
  if (definition && isAudited(deps, definition)) {
    const fields = given === 'all' || given.includes('previousValues') ? Object.keys(eventFor(payload, topic, ctx)?.previousValues ?? {}) : [];
    await recorderFor(deps, ctx)({ kind: 'event', type, id, event: String((payload as Record<string, unknown>)[EVENT]), fields, objects: [{ type, id, ...everybody(stands.about) }] });
  }
  return true;
}

/** The event as a subscriber who may hear of it sees it: without the changes of fields that are hidden from them. */
function eventFor(payload: unknown, topic: string, ctx: ResolverContext | undefined): ChangeEvent | undefined {
  const event = (payload as Record<string, ChangeEvent | undefined> | undefined)?.[topic];
  if (!event?.previousValues) return event;
  const { object: { _type: type }, previousValues } = event;
  const withheld = { ...event, previousValues: null };
  if (!ctx?.deps?.fields || !ctx.user) return withheld;
  const { deps, user } = ctx;
  // The event does not say whom a record was about when it changed, and by now it may be about somebody else.
  const definition = deps.schema.objectTypes.find((t) => t.name === type);
  if (!definition || subjectsOf(deps.schema, definition, deps.dataSubjects).some(({ kind }) => kind !== 'self')) return withheld;
  const { _redactedFields: hidden } = deps.fields.redact(user.roles, type, previousValues);
  const shown = Object.entries(previousValues).filter(([field]) => !hidden.includes(field));
  return shown.length > 0 ? { ...event, previousValues: Object.fromEntries(shown) } : withheld;
}

interface Subscription<Args> {
  subscribe: (_parent: unknown, args: Args, ctx: ResolverContext, info?: GraphQLResolveInfo) => AsyncIterator<unknown>;
  resolve: (payload: unknown, args?: unknown, ctx?: ResolverContext) => unknown;
}

/** The events of a topic that the arguments ask for, and that the subscriber may hear of. */
function subscription<Args>(pubsub: PubSub, topic: string, wanted: (event: ChangeEvent, args: Args) => boolean): Subscription<Args> {
  return {
    // The payload has the name of the topic, and the field of the subscription can have another (`patientsChanged`).
    resolve: (payload, _args, ctx) => eventFor(payload, topic, ctx),
    subscribe: (_parent, args, ctx, info) => filterAsyncIteratorAsync(pubsub.asyncIterableIterator(topic), async (payload: unknown) => {
      const event = (payload as Record<string, unknown>)[topic] as ChangeEvent | undefined;
      return event !== undefined && wanted(event, args) && await mayHear(payload, topic, event, selected(info), ctx);
    }),
  };
}

/** `fooChanged(id: ID!)`: the changes of one object. */
export function createIdFilteredSubscription(pubsub: PubSub, topic: string): Subscription<{ id: string }> {
  return subscription(pubsub, topic, (event, args) => event.object.id === args.id);
}

/** `foosChanged(filter: FooFilter)`: the changes of all objects of a type, or of those that match. */
export function createFilteredSubscription(pubsub: PubSub, topic: string): Subscription<{ filter?: SubscriptionFilter }> {
  return subscription(pubsub, topic, (event, args) => !args.filter || matchesFilter(event, args.filter));
}

/**
 * Check if a ChangeEvent matches a subscription filter.
 * Matches on changeType if provided.
 */
function matchesFilter(event: ChangeEvent, filter: SubscriptionFilter): boolean {
  for (const [key, value] of Object.entries(filter)) {
    if (value == null) continue;

    if (key === 'changeType') {
      if (event.changeType !== value) return false;
      continue;
    }

    // Match on object fields when available
    const objField = (event.object as Record<string, unknown>)[key];
    if (objField !== undefined && objField !== value) return false;
  }
  return true;
}

/**
 * Wrap an AsyncIterator with an async predicate filter.
 * Supports both sync and async predicates (e.g. permission checks).
 */
function filterAsyncIteratorAsync<T>(
  iterator: AsyncIterator<T>,
  predicate: (value: T) => Promise<boolean>,
): AsyncIterableIterator<T> {
  const wrapped: AsyncIterableIterator<T> = {
    // graphql-js `subscribe()` requires an AsyncIterable (it checks for
    // Symbol.asyncIterator). Returning a bare AsyncIterator (next/return/throw
    // only) makes every subscription fail with "Subscription field must return
    // Async Iterable" (graphql-ws close code 4500). Make this self-iterable.
    [Symbol.asyncIterator](): AsyncIterableIterator<T> {
      return wrapped;
    },
    next(): Promise<IteratorResult<T>> {
      return new Promise((resolve, reject) => {
        const getNext = (): void => {
          iterator.next().then(
            (result) => {
              if (result.done) {
                resolve(result);
                return;
              }
              predicate(result.value).then(
                (matches) => {
                  if (matches) {
                    resolve(result);
                  } else {
                    getNext();
                  }
                },
                // Fail closed, without the cause: it can name internal hosts.
                (err) => {
                  logger.error({ err: err instanceof Error ? err.message : String(err) }, 'Subscription event could not be given');
                  // It is over for the subscriber. Nobody would take the events that still come in.
                  void iterator.return?.();
                  reject(wrapError(err));
                },
              );
            },
            (err) => reject(err),
          );
        };
        getNext();
      });
    },
    return: iterator.return
      ? (value?: unknown) => iterator.return!(value)
      : undefined,
    throw: iterator.throw
      ? (err?: unknown) => iterator.throw!(err)
      : undefined,
  } as AsyncIterableIterator<T>;
  return wrapped;
}
