/**
 * Permission and consent checks in SQL, written from the paths of the permission
 * rules and from whom each type of record is about.
 *
 * Not used by the gateway yet. A check and a list are built from the same
 * conditions, and each condition is written in one place only: `stored`, `object`,
 * `link`, `reference`, `grant`, `decision` and `optOut` below. Every one names the tenant
 * and the type.
 *
 * Each step of a path is planned on its own (`OFFSET 0`, `MATERIALIZED`), in the
 * order written. As one join of all the tables, four steps took PostgreSQL
 * hundreds of milliseconds to plan, because it tries every order.
 */

import type { AccessHop, AccessPath, AccessRules, ObjectType, ParsedSchema } from '@openfoundry/odl';
import { AccessRuleError, accessTypeName } from '@openfoundry/odl';
import { escapeLiteral } from 'pg';
import { pgIdent, pgType, physicalName, snakeCase } from '../schema/type-mapping.js';

/** What stands behind an object relation such as `admitted_to`. */
export type ObjectRelationSource =
  /** A link type. `objectIs`: the end at which the object with the relation is. */
  | { kind: 'link'; link: string; objectIs: 'from' | 'to' }
  /** A field that holds the ID of the other object. */
  | { kind: 'reference'; field: string };

/** A person whom a record is about. If `required`, a record without one is not shown. */
export type SubjectSource =
  | { kind: 'self' }
  | { kind: 'link'; link: string; objectIs: 'from' | 'to'; required: boolean }
  | { kind: 'reference'; field: string; required: boolean };

export interface ConsentRules {
  /** Whom a record is about, by type. `[]` is nobody; a type that is not listed cannot be asked for. */
  subjects: Readonly<Record<string, readonly SubjectSource[]>>;
  /**
   * For this purpose, someone with this relation to a person needs no recorded
   * decision. A refusal or an opt-out still counts. Relations by type of person.
   */
  exemption?: { purpose: string; relations: Readonly<Record<string, string>> };
}

export interface AccessSqlOptions {
  rules: AccessRules;
  schema: ParsedSchema;
  /** By `type.relation`, for example `patient.admitted_to`. */
  sources: Readonly<Record<string, ObjectRelationSource>>;
  consent?: ConsentRules;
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
  /**
   * The same three, and everyone whom the record is about allows it for the purpose.
   * Parameters: tenant, user, purpose; for the check, then the object ID.
   */
  readonly withConsent: Pick<AccessSql, 'check' | 'list' | 'condition'>;
}

const TENANT = '$1';
const USER = '$2';
const PURPOSE = '$3';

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
    // The current decision only. "unplaced": an older record whose meaning is not certain.
    `CREATE TABLE IF NOT EXISTS ${schema}."consent" (
  "tenant_id" TEXT NOT NULL,
  "subject_type" TEXT NOT NULL,
  "subject_id" TEXT NOT NULL,
  "purpose" TEXT NOT NULL,
  "decision" TEXT NOT NULL CHECK ("decision" IN ('granted', 'refused', 'unplaced')),
  "recorded_by" TEXT,
  "recorded_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("tenant_id", "subject_type", "subject_id", "purpose")
);`,
    `CREATE TABLE IF NOT EXISTS ${schema}."opt_outs" (
  "tenant_id" TEXT NOT NULL,
  "subject_type" TEXT NOT NULL,
  "subject_id" TEXT NOT NULL,
  "recorded_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("tenant_id", "subject_type", "subject_id")
);`,
  ];
}

/** Prepare the SQL for a set of rules. Throws AccessRuleError if a rule has nothing behind it. */
export function createAccessSql(options: AccessSqlOptions): AccessSql {
  const { rules, consent } = options;
  // Own entries only, as `accessLockFor` reads them.
  const sources = new Map(Object.entries(options.sources));
  const dataSchema = pgIdent(options.dataSchema ?? 'public');
  const accessSchema = pgIdent(options.accessSchema ?? 'access');
  const grantsTable = `${accessSchema}."grants"`;
  const objectTypes = new Map<string, ObjectType>();
  for (const type of options.schema.objectTypes) {
    const name = accessTypeName(type.name);
    const other = objectTypes.get(name);
    if (other) throw new Error(`Permission rules: ${other.name} and ${type.name} are both "${name}"; rename one`);
    objectTypes.set(name, type);
  }
  const linkTypes = new Map(options.schema.linkTypes.map((type) => [type.name, type]));
  const subjectsOf = new Map(Object.entries(consent?.subjects ?? {}));
  const exemptions = new Map(Object.entries(consent?.exemption?.relations ?? {}));
  const isPerson = (type: string): boolean => subjectsOf.get(type)?.some(({ kind }) => kind === 'self') ?? false;

  const typeName = (type: string): string => {
    const found = objectTypes.get(type);
    if (!found) throw new Error(`Permission rules: there is no object type for "${type}"`);
    return found.name;
  };
  const table = (name: string): string => `${dataSchema}.${pgIdent(snakeCase(name))}`;

  // ── The only places that write a condition ──

  /** Deleted or not. */
  const stored = (alias: string, type: string): string[] => [
    `${alias}."_tenant_id" = ${TENANT}`,
    `${alias}."_type" = ${literal(typeName(type))}`,
  ];

  const object = (alias: string, type: string): string[] => [
    ...stored(alias, type),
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

  const decision = (alias: string, type: string, id: string): string[] => [
    `${alias}."tenant_id" = ${TENANT}`,
    `${alias}."subject_type" = ${literal(typeName(type))}`,
    `${alias}."subject_id" = ${id}`,
    `${alias}."purpose" = ${PURPOSE}`,
  ];

  const optOut = (alias: string, type: string, id: string): string[] => [
    `${alias}."tenant_id" = ${TENANT}`,
    `${alias}."subject_type" = ${literal(typeName(type))}`,
    `${alias}."subject_id" = ${id}`,
  ];

  // ── Putting them together ──

  /** One hop: what to read, and on what conditions, between two objects. */
  const hop = (type: string, { relation, to }: AccessHop, near: string, far: string, linkAlias: string): { link: string[]; conditions: string[] } => {
    const source = sources.get(`${type}.${relation}`)!;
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

  const permits = (type: string, permission: string, row: string): string => {
    const reachable = pathsOf(type, permission).map((path) => leadsToGrant(type, path, row));
    return `(${object(row, type).join(' AND ')} AND (${reachable.join(' OR ')}))`;
  };

  /** Whether one person allows it. Never NULL, for any ID or purpose. */
  const personAllows = (type: string, id: string): string => {
    const recorded = (more: string): string =>
      `EXISTS (SELECT 1 FROM ${accessSchema}."consent" "_c" WHERE ${decision('"_c"', type, id).join(' AND ')}${more} OFFSET 0)`;
    const granted = recorded(` AND "_c"."decision" = 'granted'`);
    const relation = exemptions.get(type);
    if (relation === undefined) return granted;
    const exempt = [
      `COALESCE(${PURPOSE} = ${escapeLiteral(consent!.exemption!.purpose)}, FALSE)`,
      `NOT EXISTS (SELECT 1 FROM ${accessSchema}."opt_outs" "_x" WHERE ${optOut('"_x"', type, id).join(' AND ')} OFFSET 0)`,
      `EXISTS (SELECT 1 FROM ${table(typeName(type))} "_who" WHERE "_who"."_id" = ${id} AND ${permits(type, relation, '"_who"')} OFFSET 0)`,
    ];
    return `(${granted} OR (NOT ${recorded('')} AND ${exempt.join(' AND ')}))`;
  };

  /**
   * The same for someone whom another record names. They may be deleted, since a
   * decision outlives them, but someone who was never here has decided nothing.
   */
  const namedPersonAllows = (type: string, id: string): string =>
    `(EXISTS (SELECT 1 FROM ${table(typeName(type))} "_who" WHERE "_who"."_id" = ${id} AND ${stored('"_who"', type).join(' AND ')} OFFSET 0) AND ${personAllows(type, id)})`;

  /** Whether everyone whom this row is about allows it. */
  const everyoneAllows = (type: string, row: string): string => {
    typeName(type);
    const subjects = subjectsOf.get(type);
    if (!subjects) throw new Error(`Consent: it is not said whom "${type}" is about`);
    // Also when it is about nobody, so that the parameters are the same for every type.
    const conditions = [`${PURPOSE}::text IS NOT NULL`];
    for (const subject of subjects) {
      if (subject.kind === 'self') {
        conditions.push(personAllows(type, `${row}."_id"`));
      } else if (subject.kind === 'reference') {
        const id = `${row}.${pgIdent(snakeCase(subject.field))}`;
        const allows = namedPersonAllows(personType(type, subject), id);
        conditions.push(subject.required ? `(${id} IS NOT NULL AND ${allows})` : `(${id} IS NULL OR ${allows})`);
      } else {
        const [near, far] = subject.objectIs === 'from' ? ['from', 'to'] : ['to', 'from'];
        const person = personType(type, subject);
        const about = (more: string): string => `EXISTS (SELECT 1 FROM ${table(subject.link)} "_about" WHERE ${[
          `"_about"."_tenant_id" = ${TENANT}`,
          `"_about"."_deleted_at" IS NULL`,
          `"_about"."_${near}_id" = ${row}."_id"`,
        ].join(' AND ')}${more} OFFSET 0)`;
        // A link that does not store the types it should counts as someone who does not allow it.
        const sound = [
          `"_about"."_type" = ${literal(subject.link)}`,
          `"_about"."_${near}_type" = ${literal(typeName(type))}`,
          `"_about"."_${far}_type" = ${literal(typeName(person))}`,
          namedPersonAllows(person, `"_about"."_${far}_id"`),
        ];
        conditions.push(`NOT ${about(` AND NOT (${sound.join(' AND ')})`)}`);
        if (subject.required) conditions.push(about(''));
      }
    }
    return `(${conditions.join(' AND ')})`;
  };

  /** The type, as the rules call it, of the person at the other end. */
  const personType = (type: string, subject: Exclude<SubjectSource, { kind: 'self' }>): string => {
    let name: string | undefined;
    if (subject.kind === 'link') {
      const definition = linkTypes.get(subject.link);
      const [near, far] = subject.objectIs === 'from' ? [definition?.from, definition?.to] : [definition?.to, definition?.from];
      if (near === typeName(type)) name = far;
    } else {
      const field = objectTypes.get(type)!.fields.find((f) => f.name === subject.field);
      if (field && holdsOne(objectTypes.get(type)!, subject.field, field.type.name)) name = field.type.name;
    }
    const person = name === undefined ? undefined : accessTypeName(name);
    // The name must be that of the type itself: an enum PATIENT is not the type Patient.
    if (person === undefined || objectTypes.get(person)?.name !== name || !isPerson(person)) {
      throw new Error(`Consent: "${subject.kind === 'link' ? subject.link : subject.field}" does not lead from "${type}" to a person`);
    }
    return person;
  };

  const rowOf = (alias: string): string => {
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(alias)) throw new Error(`Not an alias: ${alias}`);
    return `"${alias}"`;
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
      const source = sources.get(key);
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

  if (consent?.exemption?.purpose === '') throw new Error('Consent: the exemption names no purpose');
  for (const [type, relation] of exemptions) {
    pathsOf(type, relation);
    if (!isPerson(type)) throw new Error(`Consent: "${type}" is not a person`);
  }
  for (const type of subjectsOf.keys()) everyoneAllows(type, '"_o"');

  const queries = (objectId: string, condition: AccessSql['condition']): Pick<AccessSql, 'check' | 'condition'> => ({
    condition,
    check: (type, permission) =>
      `SELECT EXISTS (SELECT 1 FROM ${table(typeName(type))} o WHERE o."_id" = ${objectId} AND ${condition(type, permission, 'o')}) AS allowed`,
  });
  const list = (type: string, permission: string): string => {
    const paths = pathsOf(type, permission).map((path, n) => reachedFromGrants(type, path, `_p${n}`));
    return `WITH ${paths.flatMap(({ queries: steps }) => steps).join(',\n')}\n${paths.map(({ last }) => `SELECT "_id" FROM ${last}`).join(' UNION ')}`;
  };
  return {
    ...queries('$3', (type, permission, alias) => permits(type, permission, rowOf(alias))),
    list,
    withConsent: {
      ...queries('$4', (type, permission, alias) => `(${permits(type, permission, rowOf(alias))} AND ${everyoneAllows(type, rowOf(alias))})`),
      list: (type, permission) =>
        `SELECT o."_id" FROM ${table(typeName(type))} o WHERE o."_id" IN (${list(type, permission)}) AND ${[...object('o', type), everyoneAllows(type, 'o')].join(' AND ')}`,
    },
  };
}

export { accessLockFor, withAccessLock } from './lock.js';
export type { AccessChange, AccessLockMode, AccessTransactionOptions } from './lock.js';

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
