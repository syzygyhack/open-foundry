/** The tables of the platform itself that were made without the name of a schema up to v0.4.5. */

import type { Queryable } from '../transactions/index.js';

/**
 * Moves them to "public" from wherever the search_path of this role leads: in the default stack
 * that was the schema of the graph, and whoever dropped the graph would have lost them.
 */
export async function moveOwnTables(q: Queryable): Promise<void> {
  for (const name of ['_object_sets', '_schema_registry', '_domain_packs']) {
    const { rows } = await q.query<{ here: string }>(
      `SELECT format('%I.%I', n.nspname, c.relname) here FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.oid = to_regclass($1) AND n.nspname <> 'public' AND to_regclass('public.' || $1) IS NULL`, [name]);
    if (rows[0]) await q.query(`ALTER TABLE ${rows[0].here} SET SCHEMA public`);
  }
  await q.query('CREATE TABLE IF NOT EXISTS public._domain_packs (name TEXT PRIMARY KEY, version TEXT NOT NULL, namespace TEXT NOT NULL, loaded_at TIMESTAMPTZ DEFAULT now())');
}

/** What packs declared under v0.4, oldest first, as far as it is needed: which field had which type. */
export async function typesUnderV04(q: Queryable): Promise<string[]> {
  const { rows: [found] } = await q.query<{ here: string | null }>(
    `SELECT coalesce(to_regclass('public._schema_registry'), to_regclass('_schema_registry'))::text here`);
  if (!found?.here) return [];
  interface Type { name: string; fields?: Array<{ name: string; type: { name: string } }> }
  const { rows } = await q.query<{ schema: Record<'objectTypes' | 'linkTypes', Type[] | undefined> }>(`SELECT schema FROM ${found.here} ORDER BY version`);
  const of = (types: Type[] = []) => types.map(({ name, fields = [] }) => ({ name, properties: fields.map((f) => ({ name: f.name, type: f.type.name })) }));
  return rows.map(({ schema }) => JSON.stringify({ objectTypes: of(schema.objectTypes), linkTypes: of(schema.linkTypes) }));
}
