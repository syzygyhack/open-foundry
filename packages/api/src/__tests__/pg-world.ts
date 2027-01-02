/**
 * The API on PostgreSQL, with the real checks of who may see what, for tests of what they decide.
 *
 * Every object has its own grant, so that a test can hide one whatever it is linked to. What the rules of packs
 * give is tested in `action-authorization.test.ts` and in the storage package.
 */
import { testCursors } from './fake-access.js';
import {
  EngineEventEmitter, InMemoryEventBus, InMemoryObjectSetStore, LinkManager, ObjectManager, ObjectSetManager,
} from '@openfoundry/engine';
import type { DataSubjects } from '@openfoundry/engine';
import { accessTypeName } from '@openfoundry/odl';
import type { ParsedSchema } from '@openfoundry/odl';
import type { CompiledPacks } from '@openfoundry/packs';
import { FieldPermissions } from '@openfoundry/security';
import type { FieldPermissionConfig } from '@openfoundry/security';
import { PostgresAccess, PostgresStorageProvider } from '@openfoundry/storage-postgres';
import { accessSqlOf } from '../access.js';
import { parsePostgresUrl } from '../config.js';
import { generateResolvers } from '../graphql/resolver-generator.js';
import type { ApiDependencies, ResolverContext } from '../graphql/types.js';
import { generateRestRoutes } from '../rest/route-generator.js';
import { toOntologySchema } from '../storage-schema.js';

export const PG_TEST_URL = process.env['PG_TEST_URL'];
let worlds = 0;

export async function pgWorld(
  schema: ParsedSchema, dataSubjects: DataSubjects, fieldPermissions: readonly FieldPermissionConfig[] = [],
  /** With the permission rules of packs in place of a grant for each object. */
  real?: { packs: CompiledPacks; exemption: boolean },
) {
  const dataSchema = `world_${process.pid}_${worlds += 1}`;
  const storage = new PostgresStorageProvider({ ...parsePostgresUrl(PG_TEST_URL!), dataSchema });
  await storage.pool.query(`CREATE SCHEMA "${dataSchema}"`);
  await storage.applySchema({ tenantId: dataSchema, actorId: 'test' }, toOntologySchema(schema));
  const permissionRules = ['type user', ...schema.objectTypes.map((t) => `type ${accessTypeName(t.name)}\n  relations\n    define viewer: [user]`)].join('\n');
  const access = new PostgresAccess(storage, accessSqlOf(real?.packs ?? { schema, dataSubjects, permissionRules, relations: {} }, { exemption: real?.exemption ?? false, everyoneMay: false, dataSchema }));
  let tenants = 0;
  let made = 0;

  return {
    async close(): Promise<void> {
      await storage.pool.query(`DROP SCHEMA "${dataSchema}" CASCADE`);
      for (const table of ['grants', 'consent', 'opt_outs', 'emergency']) await storage.pool.query(`DELETE FROM access.${table} WHERE tenant_id LIKE $1`, [`${dataSchema}-%`]);
      await storage.close();
    },

    /** A tenant with nothing in it, and a clinician. */
    tenant(more: Partial<ApiDependencies> = {}) {
      const ctx = { tenantId: `${dataSchema}-${tenants += 1}`, actorId: 'u' };
      const user = { id: 'u', name: '', email: '', roles: ['clinician'], groups: [], tenantId: ctx.tenantId };
      const eventEmitter = new EngineEventEmitter(new InMemoryEventBus());
      const deps = {
        schema, storage, dataSubjects, manifestRegistry: new Map(),
        // A copy, so that a test that watches it does not watch it for the others.
        access: Object.assign(Object.create(access) as PostgresAccess, {}),
        cursors: testCursors(),
        fields: new FieldPermissions(fieldPermissions),
        // What is recorded is looked at in `read-audit.integration.test.ts` and in the matrix.
        auditWriter: { write: async () => undefined, writeAll: async () => undefined },
        objectManager: new ObjectManager({ storage, schema, eventEmitter }),
        linkManager: new LinkManager({ storage, schema, eventEmitter }),
        objectSetManager: new ObjectSetManager(new InMemoryObjectSetStore()),
        ...more,
      } as unknown as ApiDependencies;
      const context = (): ResolverContext => ({ requestContext: { ...ctx, traceId: 't' }, user, deps });
      const show = async (type: string, id: string): Promise<void> => {
        await storage.pool.query(`INSERT INTO access.grants (tenant_id, object_type, object_id, relation, user_id) VALUES ($1, $2, $3, 'viewer', 'u') ON CONFLICT DO NOTHING`, [ctx.tenantId, type, id]);
      };
      return {
        ctx, user, deps, context, storage, show, dataSchema,
        grant: async (type: string, id: string, relation: string): Promise<void> => {
          await storage.pool.query(`INSERT INTO access.grants (tenant_id, object_type, object_id, relation, user_id) VALUES ($1, $2, $3, $4, 'u')`, [ctx.tenantId, type, id, relation]);
        },
        hide: async (type: string, id: string): Promise<void> => {
          await storage.pool.query('DELETE FROM access.grants WHERE tenant_id = $1 AND object_type = $2 AND object_id = $3', [ctx.tenantId, type, id]);
        },
        /** An object that the user may see. */
        create: async (type: string, properties: Record<string, unknown>): Promise<string> => {
          const { _id } = await storage.createObject(ctx, type, properties);
          await show(type, _id);
          return _id;
        },
        decide: async (id: string, decision: 'granted' | 'refused', { type = 'Patient', purpose = dataSubjects.get(type)!.purpose } = {}): Promise<void> => {
          await storage.pool.query(`INSERT INTO access.consent (tenant_id, subject_type, subject_id, purpose, decision) VALUES ($1, $2, $3, $4, $5)
            ON CONFLICT (tenant_id, subject_type, subject_id, purpose) DO UPDATE SET decision = excluded.decision`, [ctx.tenantId, type, id, purpose, decision]);
        },
        /** Many objects that the user may see, in order. What is given for a column is SQL, in which `n` counts from 1. */
        createMany: async (type: string, count: number, columns: Record<string, string>, decision?: 'granted' | 'refused'): Promise<string[]> => {
          const names = Object.keys(columns);
          const prefix = `${type}${made += 1}-`;
          await storage.pool.query(`INSERT INTO "${dataSchema}"."${accessTypeName(type)}" ("_tenant_id", "_id", "_type", "_created_at", ${names.map((c) => `"${c}"`).join(', ')})
            SELECT $1, $2 || n, $3, now() + n * interval '1 millisecond', ${names.map((c) => columns[c]).join(', ')} FROM generate_series(1, $4::int) n`, [ctx.tenantId, prefix, type, count]);
          await storage.pool.query(`INSERT INTO access.grants (tenant_id, object_type, object_id, relation, user_id) SELECT $1, $2, $3 || n, 'viewer', 'u' FROM generate_series(1, $4::int) n`, [ctx.tenantId, type, prefix, count]);
          if (decision) await storage.pool.query(`INSERT INTO access.consent (tenant_id, subject_type, subject_id, purpose, decision) SELECT $1, $2, $3 || n, $5, $6 FROM generate_series(1, $4::int) n`, [ctx.tenantId, type, prefix, count, dataSubjects.get(type)!.purpose, decision]);
          return Array.from({ length: count }, (_, n) => `${prefix}${n + 1}`);
        },
        /** A link from each of these objects to one, in order, ended already if `ended`. */
        linkMany: async (link: string, from: readonly string[], to: string, columns: Record<string, string>, ended = false): Promise<void> => {
          const { from: fromType, to: toType } = schema.linkTypes.find((l) => l.name === link)!;
          const names = Object.keys(columns);
          await storage.pool.query(`INSERT INTO "${dataSchema}"."${accessTypeName(link)}" ("_tenant_id", "_id", "id", "_type", "_from_type", "_from_id", "_to_type", "_to_id", "_created_at", "_deleted_at", ${names.map((c) => `"${c}"`).join(', ')})
            SELECT $1, $2 || n, $2 || n, $3, $4, u.id, $5, $6, now() + n * interval '1 millisecond', CASE WHEN $8 THEN now() END, ${names.map((c) => columns[c]).join(', ')} FROM unnest($7::text[]) WITH ORDINALITY AS u(id, n)`,
          [ctx.tenantId, `${link}${made += 1}-`, link, fromType, toType, to, from, ended]);
        },
        rest: async (method: string, pattern: string, params: Record<string, string> = {}, body?: unknown, query = {}) => {
          const route = generateRestRoutes(schema, deps).find((r) => r.method === method && r.pattern === pattern)!;
          const res = await route.handler({ method, path: pattern, params, query, body, user } as never, context());
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          return { status: res.status, ...(res.body as any) };
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        resolvers: generateResolvers(schema, deps).resolvers as any,
      };
    },
  };
}
export type World = Awaited<ReturnType<typeof pgWorld>>;
export type Tenant = ReturnType<World['tenant']>;
