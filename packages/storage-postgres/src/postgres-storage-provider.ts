/**
 * PostgresStorageProvider — full StorageProvider implementation.
 *
 * Composes the object, link, transaction, temporal, and schema modules
 * into a single class that implements the @openfoundry/spi StorageProvider
 * interface. Uses pg Pool for connection pooling.
 */

import { createHash } from 'node:crypto';
import { Pool } from 'pg';
import type { PoolConfig } from 'pg';
import type {
  StorageProvider,
  Transaction,
  RequestContext,
  OntologySchema,
  OntologyObject,
  OntologyLink,
  FilterExpression,
  QueryOptions,
  TraversalPath,
  TraversalOptions,
  TraversalResult,
  BulkMutationRequest,
  BulkMutationResult,
  ObjectPage,
  LinkPage,
  MigrationResult,
  HealthStatus,
  StorageCapabilities,
  IndexDefinition,
  IndexType,
  DateTime,
  LinkTypeDefinition,
  AggregateQuery,
  AggregateResult,
  SearchQuery,
  SearchResult,
} from '@openfoundry/spi';
import { SchemaGuardError, assertAggregate, assertOrder, decimalFields, assertFields, assertObjectType, assertLinkType, assertFilterFields } from '@openfoundry/spi';

// ─── Module imports ───
import { createLogger } from '@openfoundry/observability';
import { generateAuditDDL, generateConsentDDL } from './schema/index.js';
import { pgIdent, snakeCase, pgIndexMethod, physicalName, assertDistinctPhysicalNames } from './schema/type-mapping.js';
import { generateAccessDDL } from './access/index.js';
import { withAccessLock } from './access/lock.js';
import type { AccessLockMode } from './access/lock.js';
import type { VisibleObjects, VisibleRows } from './access/postgres-access.js';
import { moveOwnTables, ownTablesAreSettled, settleOldAudit, settleSavedSets, typesUnderV04 } from './schema/own-tables.js';
import { columnTypes } from './column-value.js';
import { columnOf, declarationOf, isOlder, noLongerAllowed, planChanges } from './schema/pack-changes.js';
import type { Declared } from './schema/pack-changes.js';
import {
  createObject as pgCreateObject,
  getObject as pgGetObject,
  updateObject as pgUpdateObject,
  softDeleteObject as pgSoftDeleteObject,
  hardDeleteObject as pgHardDeleteObject,
  queryObjects as pgQueryObjects,
  aggregateObjects as pgAggregateObjects,
  searchObjects as pgSearchObjects,
} from './objects/index.js';
import {
  createLink as pgCreateLink,
  getLink as pgGetLink,
  updateLink as pgUpdateLink,
  deleteLink as pgDeleteLink,
  getLinks as pgGetLinks,
  rowToLink,
} from './links/index.js';
import { traverse as pgTraverse } from './links/index.js';
import {
  getObjectAtVersion as pgGetObjectAtVersion,
  getObjectAtTime as pgGetObjectAtTime,
} from './temporal/index.js';
import { PgTransaction, withTransaction } from './transactions/index.js';
import type { Queryable } from './transactions/index.js';
import { registerSpiTransaction } from './transactions/spi-transactions.js';
import { withRetry } from './retry.js';

const logger = createLogger('storage-postgres');
// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface PostgresStorageConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  /** Maximum pool size. Default: 10. */
  maxPoolSize?: number;
  /** Schema name for data tables. Default: 'public'. */
  dataSchema?: string;
  /** SSL/TLS configuration for the connection. */
  ssl?: boolean | { rejectUnauthorized: boolean };
  /** Transaction isolation level. Default: 'READ COMMITTED'. */
  defaultIsolationLevel?: 'READ COMMITTED' | 'REPEATABLE READ' | 'SERIALIZABLE';
}

// ---------------------------------------------------------------------------
// PgSpiTransaction — adapts PgTransaction to SPI Transaction interface
// ---------------------------------------------------------------------------

/**
 * Wraps a PgTransaction and delegates reads and writes to the provider's
 * module functions, using the PgTransaction's client for all of them.
 */
class PgSpiTransaction implements Transaction {
  constructor(
    private _pool: Pool,
    private _ctx: RequestContext,
    private _tx: PgTransaction,
    private _schema: string,
    private _resolveLink: (linkType: string) => LinkTypeDefinition | undefined,
    private _guard: {
      _guardObject(type: string): void;
      _guardLink(type: string): void;
      _guardFilter(kind: 'object' | 'link', type: string, filter: FilterExpression | undefined): void;
      _guardFields(kind: 'object' | 'link', type: string, fields: readonly string[]): void;
      _guardOrder(type: string, orderBy: QueryOptions['orderBy']): void;
      _only<T extends OntologyObject | OntologyLink>(row: T): T;
    },
  ) {
    registerSpiTransaction(this, _pool, _tx);
  }

  async createObject(type: string, properties: Record<string, unknown>): Promise<OntologyObject> {
    this._guard._guardObject(type);
    return this._guard._only(await pgCreateObject(this._pool, this._ctx, type, properties, this._schema, this._tx));
  }

  async updateObject(type: string, id: string, properties: Record<string, unknown>, expectedVersion?: number): Promise<OntologyObject> {
    this._guard._guardObject(type);
    return this._guard._only(await pgUpdateObject(this._pool, this._ctx, type, id, properties, this._schema, this._tx, expectedVersion));
  }

  async deleteObject(type: string, id: string, mode: 'soft' | 'hard'): Promise<void> {
    this._guard._guardObject(type);
    if (mode === 'soft') {
      await pgSoftDeleteObject(this._pool, this._ctx, type, id, this._schema, this._tx);
    } else {
      await pgHardDeleteObject(this._pool, this._ctx, type, id, this._schema, this._tx);
    }
  }

  async createLink(type: string, fromId: string, toId: string, properties?: Record<string, unknown>): Promise<OntologyLink> {
    this._guard._guardLink(type);
    const def = this._resolveLink(type);
    const fromType = def?.fromType ?? 'unknown';
    const toType = def?.toType ?? 'unknown';
    const cardinality = def?.cardinality ?? 'MANY_TO_MANY';
    return this._guard._only(await pgCreateLink(
      this._pool, this._ctx, type,
      fromType, fromId,
      toType, toId,
      properties,
      cardinality,
      this._schema,
      this._tx,
    ));
  }

  async updateLink(type: string, linkId: string, properties: Record<string, unknown>, expectedVersion?: number): Promise<OntologyLink> {
    this._guard._guardLink(type);
    return this._guard._only(await pgUpdateLink(this._pool, this._ctx, type, linkId, properties, this._schema, this._tx, expectedVersion));
  }

  async deleteLink(type: string, linkId: string): Promise<void> {
    this._guard._guardLink(type);
    await pgDeleteLink(this._pool, this._ctx, type, linkId, this._schema, this._tx);
  }

  // No withRetry here: a failed statement aborts the transaction, so only the
  // whole transaction can be rerun.

  async getObject(type: string, id: string): Promise<OntologyObject | null> {
    this._guard._guardObject(type);
    const obj = await pgGetObject(this._pool, this._ctx, type, id, this._schema, this._tx);
    return obj && !obj._deletedAt ? this._guard._only(obj) : null;
  }

  async queryObjects(type: string, filter: FilterExpression, options?: QueryOptions): Promise<ObjectPage> {
    this._guard._guardObject(type);
    this._guard._guardFilter('object', type, filter);
    this._guard._guardOrder(type, options?.orderBy);
    const page = await pgQueryObjects(this._pool, this._ctx, type, filter, options, this._schema, this._tx);
    page.items.forEach((item) => this._guard._only(item));
    return page;
  }

  async getLinks(objectId: string, linkType: string, direction: 'inbound' | 'outbound', options?: QueryOptions): Promise<LinkPage> {
    this._guard._guardLink(linkType);
    const def = this._resolveLink(linkType);
    const endpoints = def ? { fromType: def.fromType, toType: def.toType } : undefined;
    const page = await pgGetLinks(this._pool, this._ctx, objectId, linkType, direction, options, this._schema, this._tx, endpoints);
    page.items.forEach((item) => this._guard._only(item));
    return page;
  }

  async commit(): Promise<void> {
    await this._tx.commit();
  }

  async rollback(): Promise<void> {
    await this._tx.rollback();
  }
}

// ---------------------------------------------------------------------------
// PostgresStorageProvider
// ---------------------------------------------------------------------------

/**
 * Names for an index ensureIndex makes on one field: the name it uses now,
 * then the name earlier releases used, if different. The base name is
 * `uq_<table>_<field>` or `idx_<table>_<field>_<method>`; one over PostgreSQL's
 * 63 bytes is cut short and given a hash of the whole name, where earlier
 * releases let PostgreSQL cut it, so two fields' indexes (or a field's and
 * the history table's lookup index) could get one name, and CREATE INDEX IF
 * NOT EXISTS then made nothing.
 */
export function indexNames(type: string, field: string, kind: 'unique' | string): string[] {
  const base =
    kind === 'unique' ? `uq_${snakeCase(type)}_${snakeCase(field)}` : `idx_${snakeCase(type)}_${snakeCase(field)}_${kind}`;
  if (Buffer.byteLength(base, 'utf8') <= 63) return [base];
  const hash = createHash('sha256').update(base).digest('hex').slice(0, 12);
  const head = Buffer.from(base, 'utf8');
  let end = 50;
  while (end > 0 && (head[end]! & 0xc0) === 0x80) end--;
  return [`${head.subarray(0, end).toString('utf8')}_${hash}`, base];
}

export class PostgresStorageProvider implements StorageProvider {
  private _pool: Pool;
  private _dataSchema: string;
  private _schemas = new Map<number, OntologySchema>();
  private _currentSchemaVersion = 0;
  /** The declared fields of each type, by the names under which they come out of a row, with their types. */
  private _shown = new Map<string, Map<string, string>>();
  private _idempotencyCache = new Map<string, { result: BulkMutationResult; expiresAt: number }>();
  private _idempotencyCacheTimer: ReturnType<typeof setInterval> | null = null;
  /** Idempotency cache TTL in milliseconds. Entries older than this are evicted. */
  private static readonly IDEMPOTENCY_TTL_MS = 5 * 60_000; // 5 minutes

  private _defaultIsolationLevel: string;

  constructor(config: PostgresStorageConfig) {
    this._pool = new Pool({
      host: config.host,
      port: config.port,
      database: config.database,
      user: config.user,
      password: config.password,
      max: config.maxPoolSize ?? 10,
      ssl: config.ssl || undefined,
      // Production-safe timeouts: prevent hung connections and pool exhaustion.
      connectionTimeoutMillis: 5_000,    // fail fast if Postgres unreachable
      idleTimeoutMillis: 30_000,         // release idle connections after 30s
      statement_timeout: 30_000,         // kill queries running longer than 30s
      types: columnTypes,
      // The only forms that the driver reads, whatever the database or the role is set to. Compiling a
      // permission check takes far longer than running it.
      options: '-c datestyle=ISO -c intervalstyle=postgres -c extra_float_digits=1 -c jit=off',
    } satisfies PoolConfig);
    // A restart or a failover of the database cuts every connection. Without somebody who listens, that ends the
    // process. The pool opens new ones, and a transaction that was on one fails with its next query.
    this._pool.on('connect', (client) => { client.on('error', (err) => { logger.warn({ err: err.message }, 'The database has closed a connection'); }); });
    this._pool.on('error', () => undefined);
    this._dataSchema = config.dataSchema ?? 'public';
    this._defaultIsolationLevel = config.defaultIsolationLevel ?? 'READ COMMITTED';

    // Periodically evict expired idempotency cache entries
    this._idempotencyCacheTimer = setInterval(() => {
      const now = Date.now();
      for (const [key, entry] of this._idempotencyCache) {
        if (entry.expiresAt <= now) this._idempotencyCache.delete(key);
      }
    }, 60_000);
    this._idempotencyCacheTimer.unref(); // Don't prevent process exit
  }

  /** Expose pool for testing / direct access. */
  get pool(): Pool {
    return this._pool;
  }

  /** Gracefully shut down the connection pool. */
  async close(): Promise<void> {
    if (this._idempotencyCacheTimer) clearInterval(this._idempotencyCacheTimer);
    await this._pool.end();
  }

  // ─── Schema ───

  async applySchema(_ctx: RequestContext, schema: OntologySchema): Promise<MigrationResult> {
    const fromVersion = this._currentSchemaVersion;
    // Two types in one table would each take the other's fields for removed ones.
    assertDistinctPhysicalNames(schema);
    const now: Declared = { declaration: declarationOf(schema), packs: schema.packs ?? {} };
    const table = `${pgIdent(this._dataSchema)}."_declared_types"`;
    const past = async (q: Queryable): Promise<Declared[]> => {
      if (!(await q.query<{ there: boolean }>('SELECT to_regclass($1) IS NOT NULL there', [table])).rows[0]!.there) return [];
      return (await q.query<Declared>(`SELECT declaration, packs FROM ${table} ORDER BY n`)).rows;
    };
    /** What is to be done, or nothing if these packs are older than the last. Throws if they cannot be used with the data. */
    const plan = async (q: Queryable, lock = false): Promise<{ statements: string[]; record: boolean; outdated?: true }> => {
      const all = await past(q);
      const last = all.at(-1);
      const { statements, problems } = await planChanges(q, schema, this._dataSchema, [...await typesUnderV04(q), ...all.map((d) => d.declaration)], lock);
      const refuse = (why: string, what: string[]): never => {
        throw new SchemaGuardError('VALIDATION_ERROR', `${why} Nothing was changed.\n${what.map((w) => `- ${w}`).join('\n')}`);
      };
      if (last && isOlder(now, all)) {
        const why = [...problems, ...statements].filter(({ holds }) => holds).map(({ text }) => text);
        why.push(...noLongerAllowed(now.declaration, last.declaration));
        if (why.length > 0) refuse('These packs are older than those that this database was used with last, and cannot work with it any more. If you mean to go back, raise their version.', why);
        logger.warn('These packs are older than those that this database was used with last. The tables stay as they are');
        return { statements: [], record: false, outdated: true };
      }
      if (problems.length > 0) refuse('The data does not fit the packs.', problems.map(({ text }) => text));
      const samePacks = last !== undefined && JSON.stringify(Object.entries(last.packs).sort()) === JSON.stringify(Object.entries(now.packs).sort());
      if (samePacks && last.declaration !== now.declaration) {
        logger.warn('The types of the packs have changed, and no version has. Raise it, so that a gateway with the old packs is known as such');
      }
      return { statements: statements.map(({ text }) => text), record: !samePacks || last.declaration !== now.declaration };
    };

    // The usual start: nothing has changed, and no lock is needed.
    const isLast = (await past(this._pool)).at(-1)?.declaration === now.declaration;
    if (isLast && await ownTablesAreSettled(this._pool)) {
      const { statements, record, outdated } = await plan(this._pool);
      if (statements.length === 0 && !record) return this._applied(schema, fromVersion, outdated);
    }

    let old: true | undefined;
    for (let attempt = 1; ; attempt += 1) {
      try {
        // READ COMMITTED whatever the default is: what a gateway that held the lock before has done must be seen.
        await withTransaction(this._pool, undefined, async (q) => {
          // For the gateway that is first, however long it takes: an index on a large table can take minutes.
          await q.query('SET LOCAL statement_timeout = 0; SET LOCAL lock_timeout = 0');
          await q.query('SELECT pg_advisory_xact_lock($1)', [0x4F46]);
          await q.query(`SET LOCAL lock_timeout = '5s'`);
          const { statements, record, outdated } = await plan(q, true);
          old = outdated;
          await moveOwnTables(q);
          // Even a statement that finds nothing to do locks its table, against a request that has written there and goes on to an object.
          if (!(await ownTablesAreSettled(q))) {
            const isNew = (await q.query<{ it: boolean }>(`SELECT to_regclass('consent.consent_records') IS NULL it`)).rows[0]!.it;
            await settleOldAudit(q);
            for (const stmt of [...generateAuditDDL(), ...generateConsentDDL(), ...generateAccessDDL()]) await q.query(stmt);
            // Without this mark, grants of v0.4 may still be in OpenFGA.
            if (isNew) await q.query(`INSERT INTO access.imported (what) VALUES ('grants')`);
          }
          for (const stmt of statements) await q.query(stmt);
          if (!outdated) await settleSavedSets(q, schema);
          if (record) await this._record(q, schema, now);
        });
        break;
      } catch (err) {
        // A long query held a table. Writes that wait behind us must get through in between.
        if ((err as { code?: string }).code !== '55P03' || attempt === 5) throw err;
        logger.warn({ attempt }, 'The tables are in use, so that the changes of the packs have to wait');
        await new Promise((done) => { setTimeout(done, attempt * 500); });
      }
    }
    return this._applied(schema, fromVersion, old);
  }

  private _applied(schema: OntologySchema, fromVersion: number, outdated?: true): MigrationResult {
    this._currentSchemaVersion = schema.version;
    this._schemas.set(schema.version, schema);
    this._shown = new Map([...schema.objectTypes, ...schema.linkTypes].map(({ name, properties = [] }) => (
      [name, new Map(properties.map((p) => [columnOf(p.name).replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()), p.type]))])));
    return { success: true, fromVersion, toVersion: schema.version, appliedAt: new Date().toISOString() as DateTime, ...(outdated ? { outdated } : {}) };
  }

  /** What the packs declare, for the next start; and a checksum that v0.4 does not have, so that it does not start here. */
  private async _record(q: Queryable, schema: OntologySchema, { declaration, packs }: Declared): Promise<void> {
    const own = pgIdent(this._dataSchema);
    await q.query(`CREATE TABLE IF NOT EXISTS ${own}."_declared_types" (n INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, declaration TEXT NOT NULL, packs JSONB NOT NULL, changed_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    await q.query(`INSERT INTO ${own}."_declared_types" (declaration, packs) VALUES ($1, $2)`, [declaration, JSON.stringify(packs)]);
    await q.query(`CREATE TABLE IF NOT EXISTS ${own}."_schema_migrations" (version INT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), checksum TEXT)`);
    await q.query(`INSERT INTO ${own}."_schema_migrations" (version, checksum) VALUES ($1, 'v0.5') ON CONFLICT (version) DO UPDATE SET checksum = EXCLUDED.checksum`, [schema.version]);
  }

  /** @internal Without the fields that no pack declares any more: their columns stay in the tables. */
  _only<T extends OntologyObject | OntologyLink>(row: T): T {
    const shown = this._shown.get(row._type);
    if (!shown) return row;
    const fields = row as Record<string, unknown>;
    for (const [field, value] of Object.entries(row)) {
      if (field.startsWith('_')) continue;
      if (!shown.has(field)) delete fields[field];
      // A place is stored as a text.
      else if (shown.get(field) === 'GeoPoint' && typeof value === 'string') fields[field] = JSON.parse(value);
    }
    return row;
  }

  async getSchema(_ctx: RequestContext, version?: number): Promise<OntologySchema> {
    const v = version ?? this._currentSchemaVersion;
    const schema = this._schemas.get(v);
    if (!schema) {
      throw new Error(`Schema version ${v} not found`);
    }
    return schema;
  }

  // ─── Objects ───

  async createObject(ctx: RequestContext, type: string, properties: Record<string, unknown>): Promise<OntologyObject> {
    this._guardObject(type);
    return this._only(await pgCreateObject(this._pool, ctx, type, properties, this._dataSchema));
  }

  async getObject(ctx: RequestContext, type: string, id: string): Promise<OntologyObject | null> {
    this._guardObject(type);
    const obj = await withRetry(() => pgGetObject(this._pool, ctx, type, id, this._dataSchema));
    if (!obj) return null;
    // Follow SPI convention: return null for soft-deleted (like memory provider)
    if (obj._deletedAt) return null;
    return this._only(obj);
  }

  async updateObject(ctx: RequestContext, type: string, id: string, properties: Record<string, unknown>, expectedVersion?: number): Promise<OntologyObject> {
    this._guardObject(type);
    return this._only(await pgUpdateObject(this._pool, ctx, type, id, properties, this._dataSchema, undefined, expectedVersion));
  }

  async deleteObject(ctx: RequestContext, type: string, id: string, mode: 'soft' | 'hard'): Promise<void> {
    this._guardObject(type);
    if (mode === 'soft') {
      await pgSoftDeleteObject(this._pool, ctx, type, id, this._dataSchema);
    } else {
      await pgHardDeleteObject(this._pool, ctx, type, id, this._dataSchema);
    }
  }

  async queryObjects(ctx: RequestContext, type: string, filter: FilterExpression, options?: QueryOptions): Promise<ObjectPage> {
    return this._queryObjects(ctx, type, filter, options);
  }

  async aggregateObjects(ctx: RequestContext, type: string, query: AggregateQuery): Promise<AggregateResult> {
    return this._aggregateObjects(ctx, type, query);
  }

  async searchObjects(ctx: RequestContext, type: string, query: SearchQuery): Promise<SearchResult> {
    return this._searchObjects(ctx, type, query);
  }

  /** A row of a table of links, which `PostgresAccess` has read, as a link. */
  linkOf(row: Record<string, unknown>): OntologyLink {
    return this._only(rowToLink(row));
  }

  /** The same three, over nothing but the rows that `rowsOf` lets through for a type. `PostgresAccess` says which. */
  visibleObjects(ctx: RequestContext, rowsOf: (type: string) => Promise<VisibleRows>): Omit<VisibleObjects, 'named'> {
    // First whether there is such a type, for which the rules of permission know no answer.
    const rows = (type: string): Promise<VisibleRows> => { this._guardObject(type); return rowsOf(type); };
    return {
      query: async (type, filter, options) => this._queryObjects(ctx, type, filter, options, await rows(type)),
      search: async (type, query) => this._searchObjects(ctx, type, query, await rows(type)),
      aggregate: async (type, query) => this._aggregateObjects(ctx, type, query, await rows(type)),
    };
  }

  private async _queryObjects(ctx: RequestContext, type: string, filter: FilterExpression, options?: QueryOptions, rows?: VisibleRows): Promise<ObjectPage> {
    this._guardObject(type);
    this._guardFilter('object', type, filter);
    this._guardOrder(type, options?.orderBy);
    const page = await withRetry(() => pgQueryObjects(this._pool, ctx, type, filter, options, this._dataSchema, undefined, rows));
    page.items.forEach((item) => this._only(item));
    return page;
  }

  private async _aggregateObjects(ctx: RequestContext, type: string, query: AggregateQuery, rows?: VisibleRows): Promise<AggregateResult> {
    this._guardObject(type);
    this._guardFilter('object', type, query.filter);
    assertAggregate(this._guardSchema(), type, query);
    return withRetry(() => pgAggregateObjects(this._pool, ctx, type, query, this._dataSchema, undefined, decimalFields(this._guardSchema(), 'object', type), rows));
  }

  private async _searchObjects(ctx: RequestContext, type: string, query: SearchQuery, rows?: VisibleRows): Promise<SearchResult> {
    this._guardObject(type);
    this._guardFilter('object', type, query.filter);
    const declared = this._guardSchema()?.objectTypes.find((t) => t.name === type)?.properties.map((p) => p.name);
    const found = await withRetry(() => pgSearchObjects(this._pool, ctx, type, query, this._dataSchema, undefined, declared, rows));
    found.hits.forEach(({ object }) => this._only(object));
    return found;
  }

  async bulkMutate(ctx: RequestContext, request: BulkMutationRequest): Promise<BulkMutationResult> {
    // Idempotency check — scoped by tenant to prevent cross-tenant cache hits
    const cacheKey = `${ctx.tenantId}:${request.idempotencyKey}`;
    const cached = this._idempotencyCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.result;

    let accepted = 0;
    let failed = 0;
    const errors: BulkMutationResult['errors'] = [];

    for (let i = 0; i < request.operations.length; i++) {
      const op = request.operations[i]!;
      try {
        switch (op.type) {
          case 'createObject':
            await pgCreateObject(this._pool, ctx, op.objectType, op.properties, this._dataSchema);
            break;
          case 'updateObject':
            await pgUpdateObject(this._pool, ctx, op.objectType, op.id, op.properties, this._dataSchema);
            break;
          case 'deleteObject':
            if (op.mode === 'soft') {
              await pgSoftDeleteObject(this._pool, ctx, op.objectType, op.id, this._dataSchema);
            } else {
              await pgHardDeleteObject(this._pool, ctx, op.objectType, op.id, this._dataSchema);
            }
            break;
        }
        accepted++;
      } catch (err) {
        failed++;
        errors.push({
          operationIndex: i,
          code: 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const result: BulkMutationResult = { accepted, failed, errors };
    this._idempotencyCache.set(cacheKey, {
      result,
      expiresAt: Date.now() + PostgresStorageProvider.IDEMPOTENCY_TTL_MS,
    });
    return result;
  }

  // ─── Links ───

  async createLink(
    ctx: RequestContext,
    type: string,
    fromId: string,
    toId: string,
    properties?: Record<string, unknown>,
  ): Promise<OntologyLink> {
    this._guardLink(type);
    const def = this._getLinkTypeDef(type);
    const fromType = def?.fromType ?? 'unknown';
    const toType = def?.toType ?? 'unknown';
    const cardinality = def?.cardinality ?? 'MANY_TO_MANY';
    return this._only(await pgCreateLink(
      this._pool, ctx, type,
      fromType, fromId,
      toType, toId,
      properties,
      cardinality,
      this._dataSchema,
    ));
  }

  async getLink(ctx: RequestContext, type: string, linkId: string): Promise<OntologyLink | null> {
    this._guardLink(type);
    const link = await withRetry(() => pgGetLink(this._pool, ctx, type, linkId, this._dataSchema));
    if (!link) return null;
    if (link._deletedAt) return null;
    return this._only(link);
  }

  async updateLink(ctx: RequestContext, type: string, linkId: string, properties: Record<string, unknown>, expectedVersion?: number): Promise<OntologyLink> {
    this._guardLink(type);
    return this._only(await pgUpdateLink(this._pool, ctx, type, linkId, properties, this._dataSchema, undefined, expectedVersion));
  }

  async deleteLink(ctx: RequestContext, type: string, linkId: string): Promise<void> {
    this._guardLink(type);
    await pgDeleteLink(this._pool, ctx, type, linkId, this._dataSchema);
  }

  async getLinks(
    ctx: RequestContext,
    objectId: string,
    linkType: string,
    direction: 'inbound' | 'outbound',
    options?: QueryOptions,
  ): Promise<LinkPage> {
    this._guardLink(linkType);
    const def = this._getLinkTypeDef(linkType);
    const endpoints = def ? { fromType: def.fromType, toType: def.toType } : undefined;
    const page = await withRetry(() =>
      pgGetLinks(this._pool, ctx, objectId, linkType, direction, options, this._dataSchema, undefined, endpoints),
    );
    page.items.forEach((item) => this._only(item));
    return page;
  }

  async traverse(
    ctx: RequestContext,
    startId: string,
    path: TraversalPath,
    options?: TraversalOptions,
  ): Promise<TraversalResult> {
    this._guardPath(path);
    const found = await withRetry(() => pgTraverse(this._pool, ctx, startId, path, options, this._dataSchema));
    for (const row of [...found.nodes, ...found.edges]) this._only(row);
    return found;
  }

  // ─── Schema guards (unknown type / filter field) ───

  private _guardSchema(): OntologySchema | undefined {
    return this._currentSchemaVersion > 0 ? this._schemas.get(this._currentSchemaVersion) : undefined;
  }

  /** @internal Throws TYPE_NOT_FOUND for an undeclared object type. */
  _guardObject(type: string): void {
    assertObjectType(this._guardSchema(), type);
  }

  /** @internal Throws TYPE_NOT_FOUND for an undeclared link type. */
  _guardLink(type: string): void {
    assertLinkType(this._guardSchema(), type);
  }

  /** @internal Throws INVALID_FILTER for a filter naming an undeclared field. */
  _guardFilter(kind: 'object' | 'link', type: string, filter: FilterExpression | undefined): void {
    assertFilterFields(this._guardSchema(), kind, type, filter);
  }

  /** @internal Throws VALIDATION_ERROR for a sort or an aggregate by an undeclared field. */
  _guardFields(kind: 'object' | 'link', type: string, fields: readonly string[]): void {
    assertFields(this._guardSchema(), kind, type, fields);
  }

  /** @internal */ _guardOrder(type: string, orderBy: QueryOptions['orderBy']): void {
    this._guardFields('object', type, (orderBy ?? []).map((o) => o.field));
    assertOrder(this._guardSchema(), type, orderBy);
  }

  /** Each step's link type, and its filter against the step's target type. */
  private _guardPath(path: TraversalPath): void {
    const schema = this._guardSchema();
    for (const step of path.steps) {
      assertLinkType(schema, step.linkType);
      const def = schema?.linkTypes.find((t) => t.name === step.linkType);
      if (def && step.filter) {
        assertFilterFields(schema, 'object', step.direction === 'outbound' ? def.toType : def.fromType, step.filter);
      }
    }
  }

  // ─── Transactions ───

  async beginTransaction(ctx: RequestContext): Promise<Transaction> {
    return this._transactionOn(ctx, await PgTransaction.begin(this._pool, this._defaultIsolationLevel));
  }

  /**
   * Runs `work` in a transaction that holds the access lock of the tenant: see `access/lock.ts`. It is
   * committed when `work` is done. After a deadlock `work` runs again, so it must do nothing outside the database.
   */
  async withAccessLock<T>(ctx: RequestContext, mode: AccessLockMode, work: (txn: Transaction) => Promise<T>): Promise<T> {
    return withAccessLock(this._pool, { tenant: ctx.tenantId, mode }, (_client, tx) => work(this._transactionOn(ctx, tx)));
  }

  private _transactionOn(ctx: RequestContext, tx: PgTransaction): Transaction {
    return new PgSpiTransaction(this._pool, ctx, tx, this._dataSchema, (linkType) => this._getLinkTypeDef(linkType), this);
  }

  // ─── Versioning ───

  async getObjectAtVersion(ctx: RequestContext, type: string, id: string, version: number): Promise<OntologyObject | null> {
    this._guardObject(type);
    const obj = await withRetry(() => pgGetObjectAtVersion(this._pool, ctx, type, id, version, this._dataSchema));
    return obj && this._only(obj);
  }

  async getObjectAtTime(ctx: RequestContext, type: string, id: string, timestamp: DateTime): Promise<OntologyObject | null> {
    this._guardObject(type);
    const obj = await withRetry(() => pgGetObjectAtTime(this._pool, ctx, type, id, timestamp, this._dataSchema));
    return obj && this._only(obj);
  }

  // ─── Indices ───

  async ensureIndex(_ctx: RequestContext, type: string, index: IndexDefinition): Promise<void> {
    const table = `${pgIdent(this._dataSchema)}.${pgIdent(snakeCase(type))}`;
    const column = pgIdent(snakeCase(index.field));
    const method = pgIndexMethod(index.indexType);
    const [name, legacy] = indexNames(type, index.field, index.unique ? 'unique' : method);

    // An index an earlier release made under the name PostgreSQL cut is the
    // same index: keep it rather than add a second under the hashed name.
    if (legacy !== undefined) {
      const existing = await this._indexesOn(type, index.field, [legacy]);
      const unique = Boolean(index.unique);
      // Only a valid, complete (not partial) index on the plain column is the
      // same index; an invalid one (a failed CREATE INDEX CONCURRENTLY) or a
      // partial one does not stand in for it.
      if (existing.some((x) => x.usable && x.unique === unique && (unique || x.method === method))) return;
    }

    if (index.unique) {
      await this._pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS "${name}" ON ${table} (${column})`);
    } else {
      await this._pool.query(`CREATE INDEX IF NOT EXISTS "${name}" ON ${table} USING ${method} (${column})`);
    }
  }

  async dropIndex(_ctx: RequestContext, type: string, field: string): Promise<void> {
    // Every name ensureIndex gives (or gave) an index on this field, but only
    // indexes that really are on this table and column: a name over 63 bytes
    // was cut by PostgreSQL, and the cut name can be another index's.
    const candidates = (['unique', 'btree', 'hash', 'gin', 'gist'] as const).flatMap((m) => indexNames(type, field, m));
    for (const { name } of await this._indexesOn(type, field, candidates)) {
      await this._pool.query(`DROP INDEX IF EXISTS ${pgIdent(this._dataSchema)}."${name.replace(/"/g, '""')}"`);
    }
  }

  /**
   * Single-column, non-primary indexes on the type's table and the field's
   * column whose stored name is one of `names` (cut as PostgreSQL cuts).
   */
  private async _indexesOn(
    type: string,
    field: string,
    names: string[],
  ): Promise<Array<{ name: string; unique: boolean; method: string; usable: boolean }>> {
    const found = await this._pool.query<{ name: string; unique: boolean; method: string; usable: boolean }>(
      `SELECT i.relname AS name, x.indisunique AS unique, am.amname AS method,
              (x.indisvalid AND x.indisready AND x.indislive AND x.indpred IS NULL AND x.indexprs IS NULL) AS usable
         FROM pg_index x
         JOIN pg_class i ON i.oid = x.indexrelid
         JOIN pg_class t ON t.oid = x.indrelid
         JOIN pg_am am ON am.oid = i.relam
        WHERE t.relnamespace = to_regnamespace($1) AND t.relname = $2
          AND NOT x.indisprimary AND x.indnatts = 1
          AND (SELECT a.attname FROM pg_attribute a WHERE a.attrelid = t.oid AND a.attnum = x.indkey[0]) = $3
          AND i.relname = ANY($4)`,
      [pgIdent(this._dataSchema), physicalName(snakeCase(type)), physicalName(snakeCase(field)), names.map(physicalName)],
    );
    return found.rows;
  }

  async listIndexes(_ctx: RequestContext, type: string): Promise<IndexDefinition[]> {
    // Catalog names: as the DDL stored them (see physicalName).
    const result = await this._pool.query(
      `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = $2 AND indexname NOT LIKE '\\_%'`,
      [physicalName(this._dataSchema), physicalName(snakeCase(type))],
    );
    const indexes: IndexDefinition[] = [];
    for (const row of result.rows) {
      const name = row.indexname as string;
      const def = row.indexdef as string;
      // Skip primary key indexes
      if (name.endsWith('_pkey')) continue;
      // Parse field name from index name convention: idx_type_field_method or uq_type_field
      const isUnique = name.startsWith('uq_') || def.toUpperCase().includes('UNIQUE');
      const methodMatch = def.match(/USING\s+(\w+)/i);
      const method = (methodMatch?.[1]?.toUpperCase() ?? 'BTREE') as IndexType;
      // Extract column name from parentheses
      const colMatch = def.match(/\(([^)]+)\)/);
      const col = colMatch?.[1]?.replace(/"/g, '').trim() ?? '';
      const field = col.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
      indexes.push({ field, indexType: method, unique: isUnique || undefined });
    }
    return indexes;
  }

  // ─── Health ───

  async healthCheck(): Promise<HealthStatus> {
    const start = Date.now();
    try {
      // Basic connectivity
      await this._pool.query('SELECT 1');

      const latencyMs = Date.now() - start;
      return {
        healthy: true,
        provider: 'postgres',
        latencyMs,
        details: {
          poolTotal: this._pool.totalCount,
          poolIdle: this._pool.idleCount,
          poolWaiting: this._pool.waitingCount,
        },
      };
    } catch (err) {
      const latencyMs = Date.now() - start;
      return {
        healthy: false,
        provider: 'postgres',
        latencyMs,
        details: {
          error: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  capabilities(): StorageCapabilities {
    return {
      supportsTransactions: true,
      supportsTemporalQueries: true,
      supportsFullTextSearch: true,
      supportsGeoQueries: false,
      supportsGraphTraversal: true,
      supportsBulkMutations: true,
      maxTraversalDepth: 10,
      replicationSupport: 'NONE',
    };
  }

  // ─── Internal helpers ───

  private _getLinkTypeDef(linkType: string): LinkTypeDefinition | undefined {
    const schema = this._schemas.get(this._currentSchemaVersion);
    if (!schema) return undefined;
    return schema.linkTypes.find((lt) => lt.name === linkType);
  }
}
