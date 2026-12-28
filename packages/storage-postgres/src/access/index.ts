/**
 * Permission checks in SQL, written from the paths of the permission rules.
 *
 * Not used by the gateway yet. A check and a list are built from the same
 * conditions, and each condition is written in one place only: `object`, `link`,
 * `reference` and `grant` below. Every one names the tenant and the type.
 *
 * Each step of a path is planned on its own (`OFFSET 0`, `MATERIALIZED`), in the
 * order written. As one join of all the tables, four steps took PostgreSQL
 * hundreds of milliseconds to plan, because it tries every order.
 */

import type { AccessHop, AccessPath, AccessRules, ObjectType, ParsedSchema } from '@openfoundry/odl';
import { AccessRuleError, accessTypeName } from '@openfoundry/odl';
import { pgIdent, pgType, physicalName, snakeCase } from '../schema/type-mapping.js';

/** What stands behind an object relation such as `admitted_to`. */
export type ObjectRelationSource =
  /** A link type. `objectIs`: the end at which the object with the relation is. */
  | { kind: 'link'; link: string; objectIs: 'from' | 'to' }
  /** A field that holds the ID of the other object. */
  | { kind: 'reference'; field: string };

export interface AccessSqlOptions {
  rules: AccessRules;
  schema: ParsedSchema;
  /** By `type.relation`, for example `patient.admitted_to`. */
  sources: Readonly<Record<string, ObjectRelationSource>>;
  dataSchema?: string;
  accessSchema?: string;
}

export interface AccessSql {
  /** `SELECT ... AS allowed`. Parameters: tenant, user, object ID. */
  check(type: string, permission: string): string;
  /** `SELECT "_id"` of every object that the user may reach. Parameters: tenant, user. */
  list(type: string, permission: string): string;
  /** A condition on a row of the type's own table, under this alias (lower case). Parameters: tenant, user. */
  condition(type: string, permission: string, alias: string): string;
}

const TENANT = '$1';
const USER = '$2';
const OBJECT_ID = '$3';

export function generateAccessDDL(accessSchema = 'access'): string[] {
  const schema = pgIdent(accessSchema);
  return [
    `CREATE SCHEMA IF NOT EXISTS ${schema};`,
    `CREATE TABLE IF NOT EXISTS ${schema}."grants" (
  "tenant_id" TEXT NOT NULL,
  "object_type" TEXT NOT NULL,
  "object_id" TEXT NOT NULL,
  "relation" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "granted_by" TEXT,
  "granted_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("tenant_id", "object_type", "object_id", "relation", "user_id")
);`,
    `CREATE INDEX IF NOT EXISTS "idx_grants_user" ON ${schema}."grants" ("tenant_id", "user_id", "object_type", "relation", "object_id");`,
  ];
}

/** Prepare the SQL for a set of rules. Throws AccessRuleError if a rule has nothing behind it. */
export function createAccessSql(options: AccessSqlOptions): AccessSql {
  const { rules, sources } = options;
  const dataSchema = pgIdent(options.dataSchema ?? 'public');
  const grantsTable = `${pgIdent(options.accessSchema ?? 'access')}."grants"`;
  const objectTypes = new Map<string, ObjectType>();
  for (const type of options.schema.objectTypes) {
    const name = accessTypeName(type.name);
    const other = objectTypes.get(name);
    if (other) throw new Error(`Permission rules: ${other.name} and ${type.name} are both "${name}"; rename one`);
    objectTypes.set(name, type);
  }
  const linkTypes = new Map(options.schema.linkTypes.map((type) => [type.name, type]));

  const typeName = (type: string): string => {
    const found = objectTypes.get(type);
    if (!found) throw new Error(`Permission rules: there is no object type for "${type}"`);
    return found.name;
  };
  const table = (name: string): string => `${dataSchema}.${pgIdent(snakeCase(name))}`;

  // ── The only places that write a condition ──

  const object = (alias: string, type: string): string[] => [
    `${alias}."_tenant_id" = ${TENANT}`,
    `${alias}."_type" = ${literal(typeName(type))}`,
    `${alias}."_deleted_at" IS NULL`,
  ];

  const link = (alias: string, name: string, objectIs: 'from' | 'to', near: End, far: End): string[] => {
    const [from, to] = objectIs === 'from' ? [near, far] : [far, near];
    return [
      `${alias}."_tenant_id" = ${TENANT}`,
      `${alias}."_type" = ${literal(name)}`,
      `${alias}."_deleted_at" IS NULL`,
      `${alias}."_from_type" = ${literal(typeName(from.type))}`,
      `${alias}."_from_id" = ${from.alias}."_id"`,
      `${alias}."_to_type" = ${literal(typeName(to.type))}`,
      `${alias}."_to_id" = ${to.alias}."_id"`,
    ];
  };

  const reference = (field: string, near: End, far: End): string[] => [
    `${near.alias}.${pgIdent(snakeCase(field))} = ${far.alias}."_id"`,
  ];

  const grant = (alias: string, on: End, relations: readonly string[]): string[] => [
    `${alias}."tenant_id" = ${TENANT}`,
    `${alias}."user_id" = ${USER}`,
    `${alias}."object_type" = ${literal(typeName(on.type))}`,
    `${alias}."object_id" = ${on.alias}."_id"`,
    `${alias}."relation" IN (${relations.map(literal).join(', ')})`,
  ];

  // ── Putting them together ──

  /** One hop: what to read, and on what conditions, between two objects. */
  const hop = (type: string, { relation, to }: AccessHop, near: string, far: string, linkAlias: string): { link: string[]; conditions: string[] } => {
    const source = sources[`${type}.${relation}`]!;
    const [from, target]: [End, End] = [{ alias: near, type }, { alias: far, type: to }];
    return source.kind === 'link'
      ? { link: [`${table(source.link)} ${linkAlias}`], conditions: link(linkAlias, source.link, source.objectIs, from, target) }
      : { link: [], conditions: reference(source.field, from, target) };
  };

  /**
   * From the object outwards: does the path lead to a grant? The aliases made here
   * start with "_", which no outer alias does.
   */
  const leadsToGrant = (type: string, { hops, grants }: AccessPath, near: string, depth = 1): string => {
    const [next, ...rest] = hops;
    if (!next) {
      return `EXISTS (SELECT 1 FROM ${grantsTable} "_g" WHERE ${grant('"_g"', { alias: near, type }, grants).join(' AND ')} OFFSET 0)`;
    }
    const far = `"_o${depth}"`;
    const step = hop(type, next, near, far, `"_l${depth}"`);
    const conditions = [...step.conditions, ...object(far, next.to), leadsToGrant(next.to, { hops: rest, grants }, far, depth + 1)];
    return `EXISTS (SELECT 1 FROM ${[...step.link, `${table(typeName(next.to))} ${far}`].join(', ')} WHERE ${conditions.join(' AND ')} OFFSET 0)`;
  };

  /** From the grants inwards: named queries, of which the last gives the objects of the first type. */
  const reachedFromGrants = (type: string, { hops, grants }: AccessPath, name: string): { queries: string[]; last: string } => {
    const types = [type, ...hops.map(({ to }) => to)];
    const queries: string[] = [];
    for (let n = hops.length; n >= 0; n--) {
      const near: End = { alias: '"_o"', type: types[n]! };
      const step = n === hops.length
        ? { link: [`${grantsTable} "_g"`], conditions: grant('"_g"', near, grants) }
        : hop(near.type, hops[n]!, near.alias, '"_far"', '"_l"');
      const tables = [...(n === hops.length ? [] : [`"${name}_${n + 1}" "_far"`]), ...step.link, `${table(typeName(near.type))} "_o"`];
      const conditions = [...step.conditions, ...object(near.alias, near.type)];
      queries.push(`"${name}_${n}" AS MATERIALIZED (SELECT DISTINCT "_o"."_id" FROM ${tables.join(', ')} WHERE ${conditions.join(' AND ')})`);
    }
    return { queries, last: `"${name}_0"` };
  };

  const pathsOf = (type: string, permission: string): readonly AccessPath[] => {
    const paths = rules.permissions.get(type)?.get(permission);
    if (!paths || paths.length === 0) throw new Error(`Permission rules: "${type}" has no permission "${permission}"`);
    return paths;
  };

  const condition = (type: string, permission: string, alias: string): string => {
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(alias)) throw new Error(`Not an alias: ${alias}`);
    const row = `"${alias}"`;
    const reachable = pathsOf(type, permission).map((path) => leadsToGrant(type, path, row));
    return `(${object(row, type).join(' AND ')} AND (${reachable.join(' OR ')}))`;
  };

  // ── Every rule must have something of the right types behind it ──

  const refuse = (at: string, message: string): never => {
    throw new AccessRuleError(rules.lines.get(at) ?? 0, message);
  };
  for (const type of rules.permissions.keys()) {
    if (!objectTypes.has(type)) refuse(type, `there is no object type for "${type}"`);
  }
  for (const [type, relations] of rules.objectRelations) {
    for (const [relation, to] of relations) {
      const key = `${type}.${relation}`;
      const source = sources[key];
      if (!source) return refuse(key, `nothing is named for "${key}"`);
      const [near, far] = [typeName(type), typeName(to)];
      if (source.kind === 'link') {
        const definition = linkTypes.get(source.link);
        const [from, target] = source.objectIs === 'from' ? [near, far] : [far, near];
        if (definition?.from !== from || definition.to !== target) {
          refuse(key, `"${key}" needs a link from ${from} to ${target}, which "${source.link}" is not`);
        }
      } else if (!holdsOne(objectTypes.get(type)!, source.field, far)) {
        refuse(key, `"${key}" needs a field that holds one ${far}, which "${source.field}" is not`);
      }
    }
  }

  return {
    condition,
    check: (type, permission) =>
      `SELECT EXISTS (SELECT 1 FROM ${table(typeName(type))} o WHERE o."_id" = ${OBJECT_ID} AND ${condition(type, permission, 'o')}) AS allowed`,
    list: (type, permission) => {
      const paths = pathsOf(type, permission).map((path, n) => reachedFromGrants(type, path, `_p${n}`));
      return `WITH ${paths.flatMap(({ queries }) => queries).join(',\n')}\n${paths.map(({ last }) => `SELECT "_id" FROM ${last}`).join(' UNION ')}`;
    },
  };
}

/** Whether a field is a column of its own that holds the ID of one object of this type. */
function holdsOne(type: ObjectType, name: string, target: string): boolean {
  const stored = type.fields.filter((f) => !f.directives.some((d) => d.kind === 'primary' || d.kind === 'link' || d.kind === 'computed'));
  const field = stored.find((f) => f.name === name);
  if (!field || field.type.isList || field.type.name !== target) return false;
  // PostgreSQL cuts names to 63 bytes, so two long ones can be the same column.
  const column = (f: { name: string }): string => physicalName(snakeCase(f.name));
  // System columns start with "_", and a type named like a scalar (`Time`) is not stored as text.
  if (column(field).startsWith('_') || pgType(target) !== 'TEXT') return false;
  return stored.filter((f) => column(f) === column(field)).length === 1;
}

interface End {
  alias: string;
  type: string;
}

/** Names from the rules and the schema only. Values are always parameters. */
function literal(name: string): string {
  if (!/^\w+$/.test(name)) throw new Error(`Not a name: ${name}`);
  return `'${name}'`;
}
