/**
 * Makes the tables what the packs say, if nothing gets lost by it.
 *
 * What the tables are is read from the catalog, so it does not matter how they came to be so. A
 * column that no pack declares any more stays, with its data, and may be empty from then on.
 * Where data is in the way of a change, the plan has a problem in place of a statement, and
 * nothing of the plan may be run.
 */

import { createHash } from 'node:crypto';
import type { IndexDefinition, LinkTypeDefinition, ObjectTypeDefinition, OntologySchema, PropertyDefinition } from '@openfoundry/spi';
import type { Queryable } from '../transactions/index.js';
import { generateLinkTableDDL } from './ddl-links.js';
import { generateObjectTableDDL, pgLiteral } from './ddl-objects.js';
import { pgIdent, pgStoredName, pgType, physicalName, snakeCase } from './type-mapping.js';

/** `holds`: without it the tables cannot hold what the packs declare, and not only allow more than they do. */
interface Step { text: string; holds: boolean }
export interface Plan {
  statements: Step[];
  /** Why it cannot be done. No values are named, as they may be personal. */
  problems: Step[];
}

interface Column { type: string; notNull: boolean; hasDefault: boolean }
interface Index { name: string; unique: boolean; method: string; columns: string[]; expression: string; live: boolean; partial: boolean }
interface Table { columns: Map<string, Column>; indexes: Index[]; checks: Set<string> }

/** As the catalog writes the types that pgType gives. */
const STORED_AS: Readonly<Record<string, string>> = { TIMESTAMPTZ: 'timestamp with time zone', TIME: 'time without time zone' };
const storedType = (type: string): string => STORED_AS[pgType(type)] ?? pgType(type).toLowerCase();
/** Conversions in which no value changes. */
const WIDER = new Set(['integer > double precision', 'integer > numeric(38,9)']);
const FLOAT_TO_DECIMAL = 'double precision > numeric(38,9)';
/** From here on a Float does not have every whole number, and there are two ways to write some. */
const EXACT_FLOAT = 2 ** 53;

const quoted = (name: string): string => `"${name.replace(/"/g, '""')}"`;
export const columnOf = (field: string): string => physicalName(snakeCase(field));

/** The same for the same types, in whatever order the packs name them and their fields. */
export function declarationOf({ objectTypes, linkTypes }: OntologySchema): string {
  const inOrder = <T extends { name: string }>(all: readonly T[]): T[] => [...all].sort((a, b) => (a.name < b.name ? -1 : 1));
  const fields = (all: readonly PropertyDefinition[] = []) => inOrder(all).map(({ name, type, required, defaultValue, values }) => (
    { name, type, required: required === true, defaultValue, values: values && [...values].sort() }));
  return JSON.stringify({
    objectTypes: inOrder(objectTypes).map(({ name, properties, indexes }) => (
      { name, properties: fields(properties), indexes: (indexes ?? []).map((i) => `${i.field} ${i.indexType} ${i.unique === true}`).sort() })),
    linkTypes: inOrder(linkTypes).map(({ name, fromType, toType, cardinality, properties }) => ({ name, fromType, toType, cardinality, properties: fields(properties) })),
  });
}

async function readTables(q: Queryable, dataSchema: string): Promise<Map<string, Table>> {
  const tables = new Map<string, Table>();
  const inSchema = 'c.relnamespace = to_regnamespace($1)';
  const columns = await q.query<{ t: string; c: string; type: string; not_null: boolean; has_default: boolean }>(
    `SELECT c.relname t, a.attname c, format_type(a.atttypid, a.atttypmod) type, a.attnotnull not_null, a.atthasdef has_default
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
      WHERE ${inSchema} AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped`, [pgIdent(dataSchema)]);
  for (const { t, c, type, not_null: notNull, has_default: hasDefault } of columns.rows) {
    if (!tables.has(t)) tables.set(t, { columns: new Map(), indexes: [], checks: new Set() });
    tables.get(t)!.columns.set(c, { type, notNull, hasDefault });
  }
  const indexes = await q.query<Index & { t: string }>(
    `SELECT c.relname t, i.relname name, x.indisunique "unique", am.amname method,
            ARRAY(SELECT coalesce(a.attname::text, '') FROM unnest(x.indkey) WITH ORDINALITY k(n, o)
                    LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.n AND k.n > 0 ORDER BY k.o) columns,
            pg_get_indexdef(x.indexrelid, 1, true) expression,
            coalesce(replace(pg_get_expr(x.indpred, x.indrelid), '"', '') = '(_deleted_at IS NULL)', false) live, x.indpred IS NOT NULL partial
       FROM pg_index x JOIN pg_class c ON c.oid = x.indrelid JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_am am ON am.oid = i.relam
      WHERE ${inSchema} AND x.indisvalid AND NOT x.indisprimary`, [pgIdent(dataSchema)]);
  for (const { t, ...index } of indexes.rows) tables.get(t)?.indexes.push(index);
  const checks = await q.query<{ t: string; name: string }>(
    `SELECT c.relname t, k.conname name FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid WHERE ${inSchema} AND k.contype = 'c'`, [pgIdent(dataSchema)]);
  for (const { t, name } of checks.rows) tables.get(t)?.checks.add(name);
  return tables;
}

interface DeclaredField { name: string; type: string; defaultValue?: unknown; values?: string[] }
interface DeclaredType { name: string; fromType?: string; toType?: string; properties: DeclaredField[] }
type DeclaredTypes = Record<'objectTypes' | 'linkTypes', DeclaredType[]>;
const fieldOf = (types: readonly DeclaredType[] | undefined, type: string, field: string): DeclaredField | undefined =>
  types?.find((t) => t.name === type)?.properties.find((f) => f.name === field);
/** Any text can be one of these. All others that are stored as a text mean something of their own. */
const ANY_TEXT = new Set(['String', 'ID', 'Markdown']);

/**
 * What has to be done. `past` is what the packs declared at earlier starts, oldest first, for what
 * the tables do not say: which object a text refers to, the values of an enum. `lock` is for a
 * transaction that carries the plan out: no value may be written between the look and the change.
 */
export async function planChanges(q: Queryable, ontology: OntologySchema, dataSchema: string, past: readonly string[] = [], lock = false): Promise<Plan> {
  const sameTypes = past.at(-1) === declarationOf(ontology);
  const former = past.map((text) => JSON.parse(text) as DeclaredTypes).reverse();
  const noWrites = async (...names: string[]): Promise<void> => {
    if (lock) await q.query(`LOCK TABLE ${names.map(at).join(', ')} IN SHARE ROW EXCLUSIVE MODE`);
  };
  const tables = await readTables(q, dataSchema);
  // Tables and indexes have their names from one pot.
  const taken = new Set([
    ...tables.keys(), ...[...tables.values()].flatMap(({ indexes }) => indexes.map(({ name }) => name)),
    ...[...ontology.objectTypes, ...ontology.linkTypes].map(({ name }) => physicalName(snakeCase(name))),
  ]);
  const plan: Plan = { statements: [], problems: [] };
  const todo = (...all: string[]): void => { plan.statements.push(...all.map((text) => ({ text, holds: false }))); };
  const toHold = (...all: string[]): void => { plan.statements.push(...all.map((text) => ({ text, holds: true }))); };
  const at = (table: string): string => `${pgIdent(dataSchema)}.${quoted(table)}`;

  /** Says what is in the way, with up to ten IDs. True if something is. */
  const inTheWay = async (table: string, where: string, problem: string, more: unknown[] = [], holds = false): Promise<boolean> => {
    const { rows } = await q.query<{ id: string; n: string }>(`SELECT "_id" id, count(*) OVER () n FROM ${at(table)} t WHERE ${where} ORDER BY "_id" LIMIT 10`, more);
    if (rows.length === 0) return false;
    const n = Number(rows[0]!.n);
    plan.problems.push({ holds, text: `${problem}: ${n} (${rows.map(({ id }) => id).join(', ')}${n > rows.length ? ', ...' : ''})` });
    return true;
  };
  const hasValues = async (table: string, column: string): Promise<boolean> =>
    (await q.query(`SELECT 1 FROM ${at(table)} WHERE ${quoted(column)} IS NOT NULL LIMIT 1`)).rows.length > 0;
  /** A name for an index or constraint that is not taken, also after PostgreSQL has cut it to its length. */
  const nameFor = (base: string): string => {
    let name = pgStoredName(base) === base && !taken.has(base) ? base : `${pgStoredName(base).slice(0, 48)}_${createHash('sha256').update(base).digest('hex').slice(0, 12)}`;
    for (let n = 2, first = name; taken.has(name); n += 1) name = `${first}_${n}`;
    taken.add(name);
    return name;
  };
  const requiredCheck = (table: string, column: string): string => {
    const name = `req_${table}_${column}`;
    return pgStoredName(name) === name ? name : `req_${createHash('sha256').update(name).digest('hex').slice(0, 24)}`;
  };

  const fields = async (owner: string, table: string, history: string | undefined, properties: readonly PropertyDefinition[]): Promise<void> => {
    const { columns, checks } = tables.get(table)!;
    const both = history !== undefined && tables.has(history) ? [table, history] : [table];
    const noDefault = (column: string): void => todo(`ALTER TABLE ${at(table)} ALTER COLUMN ${quoted(column)} DROP DEFAULT`);
    const mayBeEmpty = (column: string): void => {
      for (const t of both) if (tables.get(t)!.columns.get(column)?.notNull) todo(`ALTER TABLE ${at(t)} ALTER COLUMN ${quoted(column)} DROP NOT NULL`);
      const check = requiredCheck(table, column);
      if (checks.has(check)) todo(`ALTER TABLE ${at(table)} DROP CONSTRAINT ${quoted(check)}`);
    };

    for (const { name, type, required, defaultValue, values } of properties) {
      const column = columnOf(name);
      const what = `${owner}.${name}`;
      const has = columns.get(column);
      const fill = defaultValue !== undefined && defaultValue !== null;
      const kind = history === undefined ? 'linkTypes' : 'objectTypes';
      const before = former.map((types) => fieldOf(types[kind], owner, name)).find((f) => f !== undefined);
      const converted = has !== undefined && has.type !== storedType(type);
      const otherMeaning = has !== undefined && !converted && before !== undefined && (before.type !== type || before.values !== undefined) && !ANY_TEXT.has(type) && !values;
      if (converted || otherMeaning) await noWrites(...both);
      if (otherMeaning && (await Promise.all(both.map((t) => hasValues(t, column)))).includes(true)) {
        plan.problems.push({ holds: true, text: `${what} was a ${before.type}, has values, and cannot become ${type}. Add a new field instead` });
        continue;
      }
      for (const t of both) {
        const there = tables.get(t)!.columns.get(column);
        if (!there) {
          toHold(`ALTER TABLE ${at(t)} ADD COLUMN ${quoted(column)} ${pgType(type)}${fill && t === table ? ` DEFAULT ${pgLiteral(defaultValue)}` : ''}`);
        } else if (there.type !== storedType(type)) {
          const change = `${there.type} > ${storedType(type)}`;
          const wider = WIDER.has(change);
          // Through text, as a cast would keep 15 digits.
          const exact = `${quoted(column)}::text::numeric`;
          if (change === FLOAT_TO_DECIMAL) {
            if (await inTheWay(t, `NOT (abs(${exact}) < ${EXACT_FLOAT} AND ${exact} = round(${exact}, 9))`, `${what} has a number that a Decimal cannot hold without rounding it, in${t === table ? '' : ' the history of'}`, [], true)) break;
          } else if (!wider && await hasValues(t, column)) {
            plan.problems.push({ holds: true, text: `${what} was stored as ${there.type}, has values, and cannot become ${type}. Add a new field instead` });
            break;
          }
          toHold(
            `ALTER TABLE ${at(t)} ALTER COLUMN ${quoted(column)} DROP DEFAULT`,
            `ALTER TABLE ${at(t)} ALTER COLUMN ${quoted(column)} TYPE ${pgType(type)} USING ${change === FLOAT_TO_DECIMAL ? exact : wider ? `${quoted(column)}::${pgType(type)}` : 'NULL'}`,
          );
        }
      }
      // The gateway fills in defaults itself. In the table they are for one with older packs, which does not know the field.
      if (has && fill && (converted || !has.hasDefault || (before && JSON.stringify(before.defaultValue) !== JSON.stringify(defaultValue)))) {
        todo(`ALTER TABLE ${at(table)} ALTER COLUMN ${quoted(column)} SET DEFAULT ${pgLiteral(defaultValue)}`);
      } else if (has?.hasDefault && !fill && !converted) {
        noDefault(column);
      }
      if (!required) {
        mayBeEmpty(column);
      } else if (!has?.notNull && !checks.has(requiredCheck(table, column))) {
        const empty = has ? `"_deleted_at" IS NULL AND ${quoted(column)} IS NULL` : '"_deleted_at" IS NULL';
        if ((has || !fill) && await inTheWay(table, empty, `${what} is required${has ? '' : ' and has no default'}, but has no value in`)) continue;
        // Not NOT NULL: a deleted object need not have it.
        todo(`ALTER TABLE ${at(table)} ADD CONSTRAINT ${quoted(requiredCheck(table, column))} CHECK ("_deleted_at" IS NOT NULL OR ${quoted(column)} IS NOT NULL)`);
      }
      if (values && has && has.type === 'text' && !sameTypes) {
        await inTheWay(table, `"_deleted_at" IS NULL AND ${quoted(column)} <> ALL ($1::text[])`, `${what} has a value that ${type} does not have, in`, [values], true);
      }
    }
    const declared = new Set(properties.map(({ name }) => columnOf(name)));
    for (const [column, { hasDefault }] of columns) {
      if (column.startsWith('_') || declared.has(column)) continue;
      mayBeEmpty(column);
      if (hasDefault) noDefault(column);
    }
  };

  /** `columns` belong to it after the tenant. */
  const uniqueIndex = async (table: string, column: string, wanted: boolean, live: boolean, name: string, problem: string, filled = false): Promise<void> => {
    const { columns, indexes } = tables.get(table)!;
    const found = indexes.filter((i) => i.unique && i.columns.join() === `_tenant_id,${column}` && i.live === live && i.partial === live);
    if (!wanted) {
      for (const i of found) todo(`DROP INDEX ${pgIdent(dataSchema)}.${quoted(i.name)}`);
      return;
    }
    if (found.length > 0) return;
    const rows = live ? ' AND "_deleted_at" IS NULL' : '';
    // A new column has the same value everywhere: its default, or none.
    const shared = filled ? `EXISTS (SELECT 1 FROM ${at(table)} o WHERE o."_tenant_id" = t."_tenant_id" AND o."_id" <> t."_id")` : 'false';
    const twice = columns.has(column)
      ? `${quoted(column)} IS NOT NULL${rows} AND EXISTS (SELECT 1 FROM ${at(table)} o WHERE o."_tenant_id" = t."_tenant_id" AND o.${quoted(column)} = t.${quoted(column)} AND o."_id" <> t."_id"${rows.replace('"_del', 'o."_del')})`
      : shared;
    if (await inTheWay(table, twice, problem)) return;
    todo(`CREATE UNIQUE INDEX ${quoted(nameFor(name))} ON ${at(table)} ("_tenant_id", ${quoted(column)})${live ? ' WHERE "_deleted_at" IS NULL' : ''}`);
  };

  const indexesOf = async ({ name, indexes = [], properties }: ObjectTypeDefinition, table: string): Promise<void> => {
    for (const { field, indexType } of indexes.filter((i) => !i.unique)) {
      const column = columnOf(field);
      const search = indexType === 'FULLTEXT';
      const there = tables.get(table)!.indexes.some((i) => !i.unique && !i.partial && (search
        ? i.expression.replaceAll('"', '') === `to_tsvector('english'::regconfig, ${column})`
        : i.columns.join() === column && i.method === indexType.toLowerCase()));
      if (there) continue;
      const how = search ? `gin (to_tsvector('english', ${quoted(column)}))` : `${indexType.toLowerCase()} (${quoted(column)})`;
      todo(`CREATE INDEX ${quoted(nameFor(`${search ? 'fts' : 'idx'}_${table}_${column}`))} ON ${at(table)} USING ${how}`);
    }
    const unique = new Set(indexes.filter((i: IndexDefinition) => i.unique).map((i) => columnOf(i.field)));
    for (const p of properties) {
      const column = columnOf(p.name);
      await uniqueIndex(table, column, unique.has(column), false, `uq_${table}_${column}`, `${name}.${p.name} is unique, but its value is not in`, p.defaultValue !== undefined && p.defaultValue !== null);
    }
  };

  /**
   * An index that finds live rows by what permissions are looked up by. Without it, each step of a check can read a whole table.
   * Its name starts with "_", as that of no table does, so that it is in the way of no type that a pack adds later.
   */
  const lookup = (table: string, name: string, columns: string[], included: string[] = []): void => {
    const has = tables.get(table)!.indexes.some((i) => i.live && !i.unique && i.columns.join() === ['_tenant_id', ...columns, ...included].join());
    const list = (names: string[]): string => names.map(quoted).join(', ');
    if (!has) todo(`CREATE INDEX ${quoted(nameFor(name))} ON ${at(table)} (${list(['_tenant_id', ...columns])})${included.length > 0 ? ` INCLUDE (${list(included)})` : ''} WHERE "_deleted_at" IS NULL`);
  };
  const objectTypes = new Set(ontology.objectTypes.map(({ name }) => name));
  const references = (table: string, properties: readonly PropertyDefinition[]): void => {
    for (const { name, type } of properties) {
      const column = columnOf(name);
      if (objectTypes.has(type) && pgType(type) === 'TEXT') lookup(table, `_ref_${table}_${column}`, [column]);
      // Other texts can be too long for an index, and could then not be stored.
      else for (const i of tables.get(table)!.indexes) if (i.name.startsWith('_ref_') && i.live && !i.unique && i.columns.join() === `_tenant_id,${column}`) todo(`DROP INDEX ${pgIdent(dataSchema)}.${quoted(i.name)}`);
    }
  };
  /**
   * For lists, which are read in this order: without it, a page of somebody who sees many needs all of them sorted. Deleted ones
   * are in it too. Of an index of some rows PostgreSQL knows nothing until the table has statistics, takes it for tiny, and looks
   * for a single ID there, for which it reads all of the tenant.
   */
  const pages = (table: string): void => {
    const columns = ['_tenant_id', '_created_at', '_id'];
    if (tables.get(table)!.indexes.some((i) => !i.partial && !i.unique && i.columns.join() === columns.join())) return;
    todo(`CREATE INDEX ${quoted(nameFor(`_page_${table}`))} ON ${at(table)} (${columns.map(quoted).join(', ')})`);
  };
  const liveEnds = (table: string, cardinality: LinkTypeDefinition['cardinality']): void => {
    const types = ['_type', '_from_type', '_to_type'];
    // Where an object can have one such link only, the unique index leads to it.
    if (cardinality === 'ONE_TO_MANY' || cardinality === 'MANY_TO_MANY') lookup(table, `_live_${table}_from`, ['_from_id', '_to_id'], types);
    if (cardinality === 'MANY_TO_ONE' || cardinality === 'MANY_TO_MANY') lookup(table, `_live_${table}_to`, ['_to_id', '_from_id'], types);
  };

  const ends = async ({ name, fromType, toType, cardinality }: LinkTypeDefinition, table: string): Promise<void> => {
    const before = former.map((types) => types.linkTypes.find((t) => t.name === name && t.fromType !== undefined)).find((t) => t !== undefined);
    if (before && (before.fromType !== fromType || before.toType !== toType)) await noWrites(table);
    if (!sameTypes && await inTheWay(table, '"_from_type" <> $1 OR "_to_type" <> $2', `${name} leads from ${fromType} to ${toType}, but there are links between other types`, [fromType, toType], true)) return;
    const one = { from: cardinality === 'ONE_TO_ONE' || cardinality === 'MANY_TO_ONE', to: cardinality === 'ONE_TO_ONE' || cardinality === 'ONE_TO_MANY' };
    for (const end of ['from', 'to'] as const) {
      await uniqueIndex(table, `_${end}_id`, one[end], true, `uq_${table}_${end}`, `${name} is ${cardinality}, but there is more than one link ${end} the same object in`);
    }
  };

  /** Tables of v0.4 do not have it, and what they hold stays without: nobody can tell any more. */
  const writer = (...names: string[]): void => {
    for (const t of names) if (tables.get(t)!.columns.size > 0 && !tables.get(t)!.columns.has('_written_by')) toHold(`ALTER TABLE ${at(t)} ADD COLUMN "_written_by" TEXT`);
  };

  /** The tables themselves, without the indexes that depend on what is declared. */
  const missing = (table: string, statements: string[]): void => {
    if (tables.has(table)) return;
    toHold(...statements);
    tables.set(table, { columns: new Map(), indexes: [], checks: new Set() });
  };
  for (const type of ontology.objectTypes) {
    const table = physicalName(snakeCase(type.name));
    const history = physicalName(`${snakeCase(type.name)}_history`);
    const isNew = !tables.has(table);
    const [main, past, lookup] = generateObjectTableDDL({ ...type, indexes: [] }, dataSchema);
    missing(table, [main!]);
    missing(history, [past!, lookup!]);
    writer(table, history);
    if (!isNew) await fields(type.name, table, history, type.properties);
    if (isNew) await newIndexes(type, table);
    else await indexesOf(type, table);
    references(table, type.properties);
    pages(table);
  }
  for (const type of ontology.linkTypes) {
    const table = physicalName(snakeCase(type.name));
    if (!tables.has(table)) {
      missing(table, generateLinkTableDDL(type, dataSchema));
      liveEnds(table, type.cardinality);
      continue;
    }
    writer(table);
    await fields(type.name, table, undefined, type.properties ?? []);
    await ends(type, table);
    liveEnds(table, type.cardinality);
  }
  return plan;

  /** Of a table that the plan makes, so that there is nothing to look at yet. */
  async function newIndexes({ indexes = [] }: ObjectTypeDefinition, table: string): Promise<void> {
    for (const { field, indexType, unique } of indexes) {
      const column = columnOf(field);
      const search = indexType === 'FULLTEXT';
      const how = unique ? `("_tenant_id", ${quoted(column)})` : search ? `USING gin (to_tsvector('english', ${quoted(column)}))` : `USING ${indexType.toLowerCase()} (${quoted(column)})`;
      todo(`CREATE ${unique ? 'UNIQUE ' : ''}INDEX ${quoted(nameFor(`${unique ? 'uq' : search ? 'fts' : 'idx'}_${table}_${column}`))} ON ${at(table)} ${how}`);
    }
  }
}

/** What packs declared at a start, and their versions. */
export interface Declared { declaration: string; packs: Record<string, string> }

const compareVersions = (a: string, b: string): number => {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  return x!.map((n, i) => n - (y![i] ?? 0)).find((d) => d !== 0) ?? 0;
};

/**
 * Whether these packs are from before the last ones: one of them has a lower version, or they
 * declare what was declared earlier and none has a higher. That is a gateway of the old release
 * which starts again in the middle of an update, or a way back.
 */
export function isOlder({ declaration, packs }: Declared, past: readonly Declared[]): boolean {
  const last = past.at(-1);
  // Without versions there is nothing to tell it by. The gateway always gives them.
  if (!last || Object.keys(packs).length === 0) return false;
  const steps = Object.entries(packs).map(([name, version]) => {
    // Of a pack that the last ones do not have, the last version that there was.
    const known = [...past].reverse().find((p) => p.packs[name] !== undefined)?.packs[name];
    return known === undefined ? 1 : compareVersions(version, known);
  });
  if (steps.some((step) => step < 0)) return true;
  return declaration !== last.declaration && !steps.some((step) => step > 0) && past.some((p) => p.declaration === declaration);
}

/** What gateways with these older packs could write, and the last ones do not allow. */
export function noLongerAllowed(older: string, last: string): string[] {
  const [now, then] = [JSON.parse(last) as DeclaredTypes, JSON.parse(older) as DeclaredTypes];
  const links = then.linkTypes.filter(({ name, fromType, toType }) => now.linkTypes.some((t) => t.name === name && (t.fromType !== fromType || t.toType !== toType)));
  return [
    ...links.map(({ name, fromType, toType }) => `${name} does not lead from ${fromType} to ${toType} any more`),
    ...(['objectTypes', 'linkTypes'] as const).flatMap((kind) => then[kind].flatMap(({ name, properties }) => properties.flatMap((field) => {
      const current = fieldOf(now[kind], name, field.name);
      if (!current) return [];
      const fits = current.values ? (field.values ?? ['']).every((v) => current.values!.includes(v)) : current.type === field.type || ANY_TEXT.has(current.type);
      return fits ? [] : [`${name}.${field.name} can have a value that ${current.type} does not have`];
    }))),
  ];
}
