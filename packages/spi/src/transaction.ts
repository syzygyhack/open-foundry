/**
 * Transaction interface (Section 3.4).
 *
 * The SPI requires ACID transactions for all write operations.
 * A single Action execution maps to a single transaction -- all effects
 * either commit together or roll back.
 */

import type { OntologyObject, OntologyLink, FilterExpression, QueryOptions, ObjectPage, LinkPage } from './ontology.js';

export interface Transaction {
  createObject(type: string, properties: Record<string, unknown>): Promise<OntologyObject>;
  updateObject(type: string, id: string, properties: Record<string, unknown>, expectedVersion?: number): Promise<OntologyObject>;
  deleteObject(type: string, id: string, mode: 'soft' | 'hard'): Promise<void>;
  createLink(type: string, fromId: string, toId: string, properties?: Record<string, unknown>): Promise<OntologyLink>;
  updateLink(type: string, linkId: string, properties: Record<string, unknown>, expectedVersion?: number): Promise<OntologyLink>;
  deleteLink(type: string, linkId: string): Promise<void>;
  /**
   * Reads inside the transaction. They see its own uncommitted writes and use
   * its connection. Code holding a transaction must read through these, not
   * through the StorageProvider: a provider with a connection pool would need a
   * second connection, and enough callers doing that at once hold every
   * connection while each waits for one more.
   */
  getObject(type: string, id: string): Promise<OntologyObject | null>;
  queryObjects(type: string, filter: FilterExpression, options?: QueryOptions): Promise<ObjectPage>;
  getLinks(objectId: string, linkType: string, direction: 'inbound' | 'outbound', options?: QueryOptions): Promise<LinkPage>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}
