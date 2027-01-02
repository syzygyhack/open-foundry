/**
 * Permission and consent checks in SQL, written from the paths of the permission
 * rules and from whom each type of record is about.
 *
 * Not used by the gateway yet. A check and a list are built from the same
 * conditions, and each condition is written in one place only: `stored`, `object`,
 * `link`, `reference`, `grant`, `decision` and `optOut` below. Every one names the tenant
 * and the type.
 *
 * Each step of a path is planned on its own (`OFFSET 0`), in the order written. As
 * one join of all the tables, four steps took PostgreSQL hundreds of milliseconds
 * to plan, because it tries every order. It also keeps PostgreSQL from reading a
 * whole table in the order of a page, to compare each row with a few objects.
 */

import type { AccessPath, AccessRules, ObjectType, ParsedSchema } from '@openfoundry/odl';
import { AccessRuleError, accessTypeName } from '@openfoundry/odl';
import { escapeLiteral } from 'pg';
import { pgIdent, pgType, physicalName, snakeCase } from '../schema/type-mapping.js';
import type { AccessChange, AccessLockMode } from './lock.js';
import { accessLockFor } from './lock.js';
import { generateImportDDL } from './import.js';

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
  /** Whom a record is about, for every type in the rules. `[]` is nobody. */
  subjects: Readonly<Record<string, readonly SubjectSource[]>>;
  /** For what the consent of people of each type is asked. */
  purposes: Readonly<Record<string, string>>;
  /**
   * Someone with this relation to a person needs no recorded decision. A refusal
   * or an opt-out still counts. Relations by type of person.
   */
  exemptions?: Readonly<Record<string, string>>;
  /** The types of people to whom a user can have emergency access, for which their decision does not count. */
  emergencies?: readonly string[];
}

export interface AccessSqlOptions {
  rules: AccessRules;
  schema: ParsedSchema;
  /** By `type.relation`, for example `patient.admitted_to`. */
  sources: Readonly<Record<string, ObjectRelationSource>>;
  consent?: ConsentRules;
  /** For development only: everybody has every permission in their tenant. Consent still counts. */
  everyoneMay?: boolean;
  dataSchema?: string;
  accessSchema?: string;
}

/** Where a query starts: at the objects, in order, or at what the user was granted. Both give the same answer. */
export type ReadFrom = 'objects' | 'grants';

export interface AccessQueries {
  /** `SELECT ... AS allowed`. Then: object ID. */
  check(type: string, permission: string): string;
  /** `SELECT "_id"` of every object that the user may reach. */
  list(type: string, permission: string): string;
  /**
   * A condition on a row of the type's own table, under this alias (lower case). From the
   * grants, all that they lead to is found first, which is fast for somebody who sees few.
   */
  condition(type: string, permission: string, alias: string, from?: ReadFrom): string;
  /** The same from the grants in two parts: `among` finds all that was granted, and `allows` asks for consent, which takes longer. */
  granted(type: string, permission: string, alias: string): { among: string; allows: string };
  /**
   * The oldest rows, each with its exact place in the order as "_place": microseconds
   * since 1970, which a Date would cut to milliseconds. Then: how many; if `after`, the
   * place and the ID to go on from; and from the objects, how many of them to look at.
   */
  page(type: string, permission: string, from: ReadFrom, after?: boolean): string;
  /**
   * `SELECT "objects", "found"`. Then: when to stop. `found` counts an object again for
   * each way to reach it; if it is below that number, `objects` is exact.
   */
  count(type: string, permission: string, from: ReadFrom): string;
}

export interface LinkedQuestion {
  linkType: string;
  /** `outbound`: the links that begin at the objects. */
  direction: 'inbound' | 'outbound';
  /** Those that have ended too. */
  history?: boolean;
  /** Also those to somebody who may be seen, but for a consent. */
  withheld?: boolean;
  /** Each object that they lead to once, by the earliest link. */
  once?: boolean;
}

export interface AccessSql {
  /**
   * What the user has the permission for, and everyone whom the record is about allows.
   * Parameters: tenant, user, and what each query adds to them.
   */
  readonly withConsent: AccessQueries;
  /**
   * The same without asking anyone's consent, for the few places that must not: to say
   * that a record is withheld, for example. Parameters: tenant, user, and what each query adds.
   */
  readonly permissionOnly: AccessQueries;
  /**
   * For the audit, a column of the same query: everybody whom the row is about, as `AuditedPerson`s. Who withholds it has no
   * `ground`. `permission` is the one that the query asks for. Parameters: tenant, user.
   */
  people(type: string, permission: string, alias: string): string;
  /** `SELECT "_id", "about"`: whom these objects are about. It allows nothing. Parameters: tenant, user, IDs. */
  subjects(type: string): string;
  /**
   * `SELECT "_id", "consented", "about"`: those of these objects that the user has the permission
   * for, whether everyone whom they are about allows it, and who that is. Parameters: tenant, user, IDs.
   */
  standing(type: string, permission: string): string;
  /**
   * `SELECT "_id", "about"`: those of these objects, deleted or not, for which everyone allows it.
   * It says nothing about permission. `links`: only of those whom links name, for an older
   * version, which names others in its fields. Parameters: tenant, user, IDs.
   */
  consenting(type: string, through?: 'everything' | 'links'): string;
  /**
   * `SELECT "_id", "about"`: those of these people, deleted or not, who allow it themselves, whoever
   * else their own record may be about. Parameters: tenant, user, IDs.
   */
  allowing(type: string): string;
  /**
   * The links of some objects to what the user may view, oldest first, with a page for each of them. It says nothing of whether
   * the user may see the objects themselves.
   * `page`: `SELECT "_parent", ` the columns of the link, and of the object that it leads to `"_consented"` and `"_about"`; `"_place"` is where
   * to go on. Parameters: tenant, user, IDs, how many, offset. `after`: the same from a place on, with its time and its ID.
   * `count`: `SELECT "_parent", "total"`. Parameters: tenant, user, IDs, when to stop.
   */
  linked(question: LinkedQuestion): { page: string; after: string; count: string };
  /**
   * `SELECT "size"`: about how many objects the user can reach, to choose where to
   * start. It may count one twice, and does not look whether things are deleted.
   * Parameters: tenant, user, and when to stop.
   */
  size(type: string, permission: string): string;
  /** Whether everybody has every permission, as in development. */
  readonly everyoneMay: boolean;
  /** Which lock a write needs that makes all of these changes. Throws on a change or name that is not known. */
  lockFor(changes: readonly AccessChange[]): AccessLockMode;
}

const TENANT = '$1';
const USER = '$2';
/** PostgreSQL refuses a parameter that is used nowhere. */
const WITH_USER = `${USER}::text IS NOT NULL`;

/** Makes the key unless there is one. */
export const newCursorKey = (schema: string): string => `INSERT INTO ${schema}."cursor_key" ("key") VALUES (sha256(uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid()))) ON CONFLICT DO NOTHING;`;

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
    // Each stays, as a record, when it has ended or run out.
    `CREATE TABLE IF NOT EXISTS ${schema}."emergency" (
  "id" TEXT PRIMARY KEY,
  "tenant_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "subject_type" TEXT NOT NULL,
  "subject_id" TEXT NOT NULL,
  "purpose" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "opened_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "expires_at" TIMESTAMPTZ NOT NULL,
  "ended_at" TIMESTAMPTZ
);`,
    `CREATE INDEX IF NOT EXISTS "idx_emergency_open" ON ${schema}."emergency" ("tenant_id", "user_id", "subject_type", "expires_at") WHERE "ended_at" IS NULL;`,
    // What the cursors of lists are encrypted with. Made once, and the same for every gateway.
    `CREATE TABLE IF NOT EXISTS ${schema}."cursor_key" ("only" BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK ("only"), "key" BYTEA NOT NULL);`,
    newCursorKey(schema),
    ...generateImportDDL(schema),
  ];
}

/** Prepare the SQL for a set of rules. Throws AccessRuleError if a rule has nothing behind it. */
export function createAccessSql(options: AccessSqlOptions): AccessSql {
  // A copy, so that the queries and the lock keep to the same rules whatever becomes of the original.
  const { rules, schema, consent, sources: given } = structuredClone(options);
  // A setting can come from JavaScript, where "false" counts as true.
  const everyoneMay = options.everyoneMay === true;
  const sources = new Map(Object.entries(given));
  const dataSchema = pgIdent(options.dataSchema ?? 'public');
  const accessSchema = pgIdent(options.accessSchema ?? 'access');
  const grantsTable = `${accessSchema}."grants"`;
  const objectTypes = new Map<string, ObjectType>();
  for (const type of schema.objectTypes) {
    const name = accessTypeName(type.name);
    const other = objectTypes.get(name);
    if (other) throw new Error(`Permission rules: ${other.name} and ${type.name} are both "${name}"; rename one`);
    objectTypes.set(name, type);
  }
  const linkTypes = new Map(schema.linkTypes.map((type) => [type.name, type]));
  const subjectsOf = new Map(Object.entries(consent?.subjects ?? {}));
  const purposes = new Map(Object.entries(consent?.purposes ?? {}));
  const exemptions = new Map(Object.entries(consent?.exemptions ?? {}));
  const emergencies = new Set(consent?.emergencies ?? []);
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

  /** An end without an ID is open: it is what the query looks for. */
  const link = (alias: string, name: string, objectIs: 'from' | 'to', near: End, far: End): string[] => {
    const [from, to] = objectIs === 'from' ? [near, far] : [far, near];
    return [
      `${alias}."_tenant_id" = ${TENANT}`,
      `${alias}."_type" = ${literal(name)}`,
      `${alias}."_deleted_at" IS NULL`,
      `${alias}."_from_type" = ${literal(typeName(from.type))}`,
      `${alias}."_to_type" = ${literal(typeName(to.type))}`,
      ...(from.id === undefined ? [] : [`${alias}."_from_id" = ${from.id}`]),
      ...(to.id === undefined ? [] : [`${alias}."_to_id" = ${to.id}`]),
    ];
  };

  const reference = (alias: string, field: string, far: string): string[] => [
    `${alias}.${pgIdent(snakeCase(field))} = ${far}`,
  ];

  const grant = (alias: string, type: string, relations: readonly string[]): string[] => [
    `${alias}."tenant_id" = ${TENANT}`,
    `${alias}."user_id" = ${USER}`,
    `${alias}."object_type" = ${literal(typeName(type))}`,
    `${alias}."relation" IN (${relations.map(literal).join(', ')})`,
  ];

  const decision = (alias: string, type: string, id: string): string[] => [
    `${alias}."tenant_id" = ${TENANT}`,
    `${alias}."subject_type" = ${literal(typeName(type))}`,
    `${alias}."subject_id" = ${id}`,
    `${alias}."purpose" = ${escapeLiteral(purposes.get(type)!)}`,
  ];

  const optOut = (alias: string, type: string, id: string): string[] => [
    `${alias}."tenant_id" = ${TENANT}`,
    `${alias}."subject_type" = ${literal(typeName(type))}`,
    `${alias}."subject_id" = ${id}`,
  ];

  /** What this user has open now to people of this type, for the purpose that their consent is asked for. */
  const emergency = (alias: string, type: string): string[] => [
    `${alias}."tenant_id" = ${TENANT}`,
    `${alias}."user_id" = ${USER}`,
    `${alias}."subject_type" = ${literal(typeName(type))}`,
    `${alias}."purpose" = ${escapeLiteral(purposes.get(type)!)}`,
    `${alias}."ended_at" IS NULL`,
    `${alias}."expires_at" > now()`,
  ];

  // ── Putting them together ──

  const read = (what: string, from: string, conditions: readonly string[]): string => `SELECT ${what} FROM ${from} WHERE ${conditions.join(' AND ')}`;

  /**
   * From the object outwards: does the path lead to a grant? The aliases made here
   * start with "_", which no outer alias does.
   */
  const leadsToGrant = (type: string, { hops, grants }: AccessPath, near: string, depth = 1): string => {
    const [next, ...rest] = hops;
    if (!next) return `EXISTS (${read('1', `${grantsTable} "_g"`, [...grant('"_g"', type, grants), `"_g"."object_id" = ${near}."_id"`])} OFFSET 0)`;
    const source = sources.get(`${type}.${next.relation}`)!;
    const far = `"_o${depth}"`;
    const step = source.kind === 'link'
      ? link('"_l"', source.link, source.objectIs, { type, id: `${near}."_id"` }, { type: next.to, id: `${far}."_id"` })
      : reference(near, source.field, `${far}."_id"`);
    const tables = [...(source.kind === 'link' ? [`${table(source.link)} "_l"`] : []), `${table(typeName(next.to))} ${far}`];
    const rests = leadsToGrant(next.to, { hops: rest, grants }, far, depth + 1);
    return `EXISTS (${read('1', tables.join(', '), [...step, ...object(far, next.to), rests])} OFFSET 0)`;
  };

  /**
   * From the grants inwards: the IDs that a path leads to, in no order and perhaps more
   * than once. Each step looks up one object at a time, so that a LIMIT ends it early.
   * The objects themselves are still to be checked: they may be deleted. With `rough`,
   * those on the way are not checked either, which is only good for a guess.
   */
  const reachedFromGrants = (type: string, { hops, grants }: AccessPath, rough: boolean): string => {
    const types = [type, ...hops.map(({ to }) => to)];
    // DISTINCT: someone can hold several of the roles on one object.
    const steps = [`(${read('DISTINCT "_g"."object_id" AS "id"', `${grantsTable} "_g"`, grant('"_g"', types.at(-1)!, grants))} OFFSET 0) "_s0"`];
    let checked = rough;
    /** Whether one object can lead to several others, so that many can lead to it again. */
    const several = (source: ObjectRelationSource): boolean => source.kind === 'link'
      && (source.objectIs === 'from' ? ['ONE_TO_MANY', 'MANY_TO_MANY'] : ['MANY_TO_ONE', 'MANY_TO_MANY']).includes(linkTypes.get(source.link)!.cardinality);
    const found = (): string => `"_s${steps.length - 1}"."id"`;
    const then = (query: string): void => { steps.push(`LATERAL (${query} OFFSET 0) "_s${steps.length}"`); };
    for (let n = hops.length - 1; n >= 0; n--) {
      const [near, far] = [types[n]!, types[n + 1]!];
      if (!checked) then(read('"_o"."_id" AS "id"', `${table(typeName(far))} "_o"`, [...object('"_o"', far), `"_o"."_id" = ${found()}`]));
      const source = sources.get(`${near}.${hops[n]!.relation}`)!;
      if (source.kind === 'link') {
        const conditions = link('"_l"', source.link, source.objectIs, { type: near, id: undefined }, { type: far, id: found() });
        then(read(`"_l"."_${source.objectIs}_id" AS "id"`, `${table(source.link)} "_l"`, conditions));
        checked = rough;
        // Repeats would multiply with every such step.
        if (n > 0 && several(source)) steps.splice(0, steps.length, `(SELECT DISTINCT ${found()} AS "id" FROM ${steps.join(', ')} OFFSET 0) "_s0"`);
      } else {
        then(read('"_o"."_id" AS "id"', `${table(typeName(near))} "_o"`, [...object('"_o"', near), ...reference('"_o"', source.field, found())]));
        checked = true;
      }
    }
    return `SELECT ${found()} FROM ${steps.join(', ')}`;
  };

  const pathsOf = (type: string, permission: string): readonly AccessPath[] => {
    const paths = rules.permissions.get(type)?.get(permission);
    if (!paths || paths.length === 0) throw new Error(`Permission rules: "${type}" has no permission "${permission}"`);
    return paths;
  };

  const permits = (type: string, permission: string, row: string): string => {
    const paths = pathsOf(type, permission);
    if (everyoneMay) return `(${[...object(row, type), WITH_USER].join(' AND ')})`;
    const reachable = paths.map((path) => {
      // Asked once for a query and not for each row: most users hold only some of the roles in a rule.
      const holdsAny = `(SELECT EXISTS (${read('1', `${grantsTable} "_g"`, grant('"_g"', path.hops.at(-1)?.to ?? type, path.grants))}))`;
      return `(${holdsAny} AND ${leadsToGrant(type, path, row)})`;
    });
    return `(${object(row, type).join(' AND ')} AND (${reachable.join(' OR ')}))`;
  };

  const reached = (type: string, permission: string, rough = false): string => everyoneMay
    ? read('"_o"."_id"', `${table(typeName(type))} "_o"`, [permits(type, permission, '"_o"')])
    : pathsOf(type, permission).map((path) => `(${reachedFromGrants(type, path, rough)})`).join(' UNION ALL ');

  /** Whether the user may go without a decision of the person in this row, if they made none. */
  const exemptFrom = (type: string, row: string, held?: string): string => {
    const relation = exemptions.get(type)!;
    return [
      `NOT EXISTS (${read('1', `${accessSchema}."opt_outs" "_x"`, optOut('"_x"', type, `${row}."_id"`))} OFFSET 0)`,
      ...(relation === held ? [] : [permits(type, relation, row)]),
    ].join(' AND ');
  };

  /**
   * Whether the person in this row allows it. Never NULL. `held`: a
   * permission that the user is already known to have on them.
   */
  const personAllows = (type: string, row: string, held?: string): string => {
    const decided = `(${read('"_c"."decision"', `${accessSchema}."consent" "_c"`, decision('"_c"', type, `${row}."_id"`))})`;
    const exempt = exemptions.has(type) ? exemptFrom(type, row, held) : 'FALSE';
    const allows = `CASE COALESCE(${decided}, 'none') WHEN 'granted' THEN TRUE WHEN 'none' THEN (${exempt}) ELSE FALSE END`;
    if (!emergencies.has(type)) return allows;
    // First whether the user has any, which is asked once for a query: hardly anybody has.
    const open = (more: string[]): string => `EXISTS (${read('1', `${accessSchema}."emergency" "_e"`, [...emergency('"_e"', type), ...more])}`;
    return `(${allows} OR ((SELECT ${open([])})) AND ${open([`"_e"."subject_id" = ${row}."_id"`])} OFFSET 0)))`;
  };

  /**
   * The same for someone whom another record names. They may be deleted, since a
   * decision outlives them, but someone who was never here has decided nothing.
   */
  const namedPersonAllows = (type: string, id: string): string =>
    `EXISTS (${read('1', `${table(typeName(type))} "_who"`, [`"_who"."_id" = ${id}`, ...stored('"_who"', type), personAllows(type, '"_who"')])} OFFSET 0)`;

  // ── For the audit: whom a row is about, and what lets the user in. It decides nothing. ──

  /** The person in this row, with the ground for which `personAllows` holds, or without one if it does not. */
  const personIn = (type: string, row: string, held?: string): string => {
    const decided = `COALESCE((${read('"_c"."decision"', `${accessSchema}."consent" "_c"`, decision('"_c"', type, `${row}."_id"`))}), 'none')`;
    const granted = `WHEN ${decided} = 'granted' THEN '{"ground": "consent"}'::jsonb`;
    const exemption = exemptions.has(type) ? ` WHEN ${decided} = 'none' AND ${exemptFrom(type, row, held)} THEN '{"ground": "exemption"}'::jsonb` : '';
    // Somebody can have opened it twice.
    const newest = `${read(`jsonb_build_object('ground', 'emergency', 'emergencyAccess', "_e"."id")`, `${accessSchema}."emergency" "_e"`, [...emergency('"_e"', type), `"_e"."subject_id" = ${row}."_id"`])} ORDER BY "_e"."opened_at" DESC, "_e"."id" DESC LIMIT 1`;
    const otherwise = emergencies.has(type) ? `COALESCE((${newest}), '{}'::jsonb)` : `'{}'::jsonb`;
    return `(jsonb_build_object('type', ${literal(typeName(type))}, 'id', ${row}."_id", 'purpose', ${escapeLiteral(purposes.get(type)!)}) || CASE ${granted}${exemption} ELSE ${otherwise} END)`;
  };
  /** Somebody who was never here has no ground. */
  const namedPerson = (type: string, id: string): string => `COALESCE((${read(personIn(type, '"_who"'), `${table(typeName(type))} "_who"`, [`"_who"."_id" = ${id}`, ...stored('"_who"', type)])}), ${unknownPerson(type)})`;
  /** Without the ID, as what a field holds can be any text. */
  const unknownPerson = (type: string): string => `jsonb_build_object('type', ${literal(typeName(type))})`;
  const peopleOf = (type: string, row: string, held?: string, through: 'everything' | 'links' = 'everything'): string => {
    const parts = subjectsOf.get(type)!.filter(({ kind }) => through === 'everything' || kind === 'link').map((subject) => {
      if (subject.kind === 'self') return `jsonb_build_array(${personIn(type, row, held)})`;
      const person = personType(type, subject);
      if (subject.kind === 'reference') {
        const id = `${row}.${pgIdent(snakeCase(subject.field))}`;
        return `CASE WHEN ${id} IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(${namedPerson(person, id)}) END`;
      }
      const [near, far] = subject.objectIs === 'from' ? ['from', 'to'] : ['to', 'from'];
      const id = `"_about"."_${far}_id"`;
      return `COALESCE((${read(`jsonb_agg(CASE WHEN ${soundLink(type, subject, person)} THEN ${namedPerson(person, id)} ELSE ${unknownPerson(person)} END)`, `${table(subject.link)} "_about"`, [
        `"_about"."_tenant_id" = ${TENANT}`, `"_about"."_deleted_at" IS NULL`, `"_about"."_${near}_id" = ${row}."_id"`,
      ])}), '[]'::jsonb)`;
    });
    return parts.length === 0 ? `'[]'::jsonb` : `(${parts.join(' || ')})`;
  };

  /** Whether everyone whom this row is about allows it, given that the user has the permission `held` on it. */
  const everyoneAllows = (type: string, row: string, held?: string, through: 'everything' | 'links' = 'everything'): string => {
    typeName(type);
    const subjects = subjectsOf.get(type);
    if (!subjects) throw new Error(`Consent: it is not said whom "${type}" is about`);
    const conditions: string[] = [];
    for (const subject of subjects) {
      if (through === 'links' && subject.kind !== 'link') continue;
      if (subject.kind === 'self') {
        conditions.push(personAllows(type, row, held));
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
        conditions.push(`NOT ${about(` AND NOT (${soundLink(type, subject, person)} AND ${namedPersonAllows(person, `"_about"."_${far}_id"`)})`)}`);
        if (subject.required) conditions.push(about(''));
      }
    }
    return `(${conditions.join(' AND ') || 'TRUE'})`;
  };

  /** A link that does not store the types it should counts as someone who does not allow it. */
  const soundLink = (type: string, { link: name, objectIs }: Extract<SubjectSource, { kind: 'link' }>, person: string): string => {
    const [near, far] = objectIs === 'from' ? ['from', 'to'] : ['to', 'from'];
    return [
      `"_about"."_type" = ${literal(name)}`,
      `"_about"."_${near}_type" = ${literal(typeName(type))}`,
      `"_about"."_${far}_type" = ${literal(typeName(person))}`,
    ].join(' AND ');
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

  // ── Every rule must have something of the right types behind it ──

  const refuse = (at: string, message: string): never => {
    throw new AccessRuleError(rules.lines.get(at) ?? 0, message);
  };
  for (const type of rules.permissions.keys()) {
    if (!objectTypes.has(type)) refuse(type, `there is no object type for "${type}"`);
  }
  const unused = new Set(sources.keys());
  for (const [type, relations] of rules.objectRelations) {
    for (const [relation, to] of relations) {
      const key = `${type}.${relation}`;
      unused.delete(key);
      const source = sources.get(key);
      if (!source) return refuse(key, `nothing is named for "${key}"`);
      if (!isSource(source)) refuse(key, `"${key}" is not a link or a reference: ${JSON.stringify(source)}`);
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

  if (unused.size > 0) throw new Error(`Permission rules: no object relation is called "${[...unused].join('", "')}"`);

  for (const [type, relation] of exemptions) {
    pathsOf(type, relation);
    if (!isPerson(type)) throw new Error(`Consent: "${type}" is not a person`);
  }
  for (const type of [...purposes.keys(), ...emergencies]) if (!isPerson(type)) throw new Error(`Consent: "${type}" is not a person`);
  for (const [type, subjects] of subjectsOf) {
    if (isPerson(type) && !purposes.get(type)) throw new Error(`Consent: it is not said for what the consent of "${type}" is asked`);
    for (const subject of subjects) {
      if (subject.kind !== 'self' && !(isSource(subject) && typeof subject.required === 'boolean')) {
        throw new Error(`Consent: not a person whom "${type}" is about: ${JSON.stringify(subject)}`);
      }
    }
    everyoneAllows(type, '"_o"');
  }
  if (consent) for (const type of rules.permissions.keys()) everyoneAllows(type, '"_o"');

  /** `allows`: what must hold besides the permission. */
  const queries = (allows: (type: string, permission: string, row: string) => string[]): AccessQueries => {
    /** The first parameter that a query adds. */
    const rest = 3;
    const visible = (type: string, permission: string, row: string): string[] => [permits(type, permission, row), ...allows(type, permission, row)];
    const objects = (type: string): string => `${table(typeName(type))} "o"`;
    /** The objects behind the grants, each once for every way to reach it. */
    const granted = (type: string, permission: string): string => `(${reached(type, permission)}) "_r"("id") JOIN ${objects(type)} ON "o"."_id" = "_r"."id"`;
    const rowOf = (alias: string): string => {
      if (!/^[a-z][a-z0-9_]{0,62}$/.test(alias)) throw new Error(`Not an alias: ${alias}`);
      return `"${alias}"`;
    };
    const granting: AccessQueries['granted'] = (type, permission, alias) => {
      const row = rowOf(alias);
      return {
        among: `(${[`${row}."_id" = ANY (ARRAY(${reached(type, permission)}))`, ...object(row, type)].join(' AND ')})`,
        allows: `(${allows(type, permission, row).join(' AND ') || 'TRUE'})`,
      };
    };
    return {
      condition: (type, permission, alias, from = 'objects') => {
        if (from === 'objects') return `(${visible(type, permission, rowOf(alias)).join(' AND ')})`;
        const { among, allows: consent } = granting(type, permission, alias);
        return `(${among} AND ${consent})`;
      },
      granted: granting,
      check: (type, permission) => `SELECT EXISTS (${read('1', objects(type), [`"o"."_id" = $${rest}`, ...visible(type, permission, '"o"')])}) AS allowed`,
      list: (type, permission) => read('DISTINCT "o"."_id"', granted(type, permission), [...object('"o"', type), ...allows(type, permission, '"o"')]),
      page: (type, permission, from, after = false) => {
        const place = `(extract(epoch FROM "o"."_created_at") * 1000000)::bigint::text AS "_place"`;
        const position = after ? [`("o"."_created_at", "o"."_id") > (timestamptz 'epoch' + $${rest + 1}::bigint * interval '1 microsecond', $${rest + 2})`] : [];
        const order = 'ORDER BY "o"."_created_at", "o"."_id"';
        if (from === 'objects') {
          const next = `${read('"o".*', objects(type), [...object('"o"', type), ...position])} ${order} LIMIT $${rest + (after ? 3 : 1)}`;
          return `${read(`"o".*, ${place}`, `(${next}) "o"`, visible(type, permission, '"o"'))} ${order} LIMIT $${rest}`;
        }
        // Everything is found and sorted first; consent is asked in that order until the page is full.
        const key = read('"o"."_created_at" AS "at", "o"."_id" AS "id"', objects(type), [`"o"."_id" = "_r"."id"`, ...object('"o"', type), ...position]);
        const row = read(`"o".*, ${place}`, objects(type), [`"o"."_id" = "_f"."id"`, ...object('"o"', type), ...allows(type, permission, '"o"')]);
        return `WITH "_found" AS MATERIALIZED (SELECT DISTINCT "_k".* FROM (${reached(type, permission)}) "_r"("id"), LATERAL (${key} OFFSET 0) "_k")
SELECT "_p".* FROM (SELECT * FROM "_found" ORDER BY "at", "id" OFFSET 0) "_f", LATERAL (${row} OFFSET 0) "_p" ORDER BY "_f"."at", "_f"."id" LIMIT $${rest}`;
      },
      count: (type, permission, from) => {
        const found = from === 'objects'
          ? read('"o"."_id"', objects(type), visible(type, permission, '"o"'))
          : read('"o"."_id"', granted(type, permission), [...object('"o"', type), ...allows(type, permission, '"o"')]);
        return `SELECT count(DISTINCT "_id")::int AS "objects", count(*)::int AS "found" FROM (${found} LIMIT $${rest}) "_n"`;
      },
    };
  };

  const withConsent = queries((type, permission, row) => [everyoneAllows(type, row, permission)]);
  const permissionOnly = queries(() => []);

  const linkedSql = (name: string, direction: 'inbound' | 'outbound', { history, withheld, once }: Omit<LinkedQuestion, 'linkType' | 'direction'>): { page: string; after: string; count: string } => {
    const link = schema.linkTypes.find((l) => l.name === name);
    if (!link) throw new Error(`Access: there is no link type "${name}"`);
    const [near, far, type] = direction === 'outbound' ? ['from', 'to', accessTypeName(link.to)] : ['to', 'from', accessTypeName(link.from)];
    const ofParent = (row: string): string[] => [`${row}."_tenant_id" = ${TENANT}`, `${row}."_${near}_id" = "_p"."id"`, `${row}."_type" = ${literal(name)}`, `${row}."_from_type" = ${literal(link.from)}`, `${row}."_to_type" = ${literal(link.to)}`, ...(history ? [] : [`${row}."_deleted_at" IS NULL`])];
    const earlier = read('1', `${table(name)} "_e"`, [...ofParent('"_e"'), `"_e"."_${far}_id" = "l"."_${far}_id"`, '("_e"."_created_at", "_e"."_id") < ("l"."_created_at", "l"."_id")']);
    const from = `${table(name)} "l" JOIN ${table(typeName(type))} "o" ON "o"."_tenant_id" = "l"."_tenant_id" AND "o"."_id" = "l"."_${far}_id"`;
    const where = [...ofParent('"l"'), (withheld ? permissionOnly : withConsent).condition(type, 'viewer', 'o'), ...(once ? [`NOT EXISTS (${earlier})`] : [])];
    const parents = '(SELECT DISTINCT unnest($3::text[])) "_p"("id")';
    const columns = `"l".*, ${everyoneAllows(type, '"o"', 'viewer')} AS "_consented", ${peopleOf(type, '"o"', 'viewer')} AS "_about", to_jsonb(ARRAY["l"."_created_at"::text, "l"."_id"]) AS "_place"`;
    const page = (after: boolean): string => `SELECT "_p"."id" AS "_parent", "_l".* FROM ${parents}, LATERAL (${read(columns, from, [...where, ...(after ? ['("l"."_created_at", "l"."_id") > ($6::timestamptz, $7::text)'] : [])])}
ORDER BY "l"."_created_at", "l"."_id" LIMIT $4 OFFSET $5) "_l" ORDER BY "_p"."id", "_l"."_created_at", "_l"."_id"`;
    return { page: page(false), after: page(true), count: `SELECT "_p"."id" AS "_parent", (SELECT count(*)::int FROM (${read('1', from, where)} LIMIT $4) "_n") AS "total" FROM ${parents}` };
  };

  return {
    withConsent,
    permissionOnly,
    people: (type, permission, alias) => peopleOf(type, `"${alias}"`, permission),
    subjects: (type) => read(`"o"."_id", ${peopleOf(type, '"o"')} AS "about"`, `${table(typeName(type))} "o"`, [`"o"."_id" = ANY ($3::text[])`, WITH_USER, ...stored('"o"', type)]),
    standing: (type, permission) => read(`"o"."_id", ${everyoneAllows(type, '"o"', permission)} AS "consented", ${peopleOf(type, '"o"', permission)} AS "about"`, `${table(typeName(type))} "o"`, [`"o"."_id" = ANY ($3::text[])`, permits(type, permission, '"o"')]),
    allowing: (type) => {
      if (!isPerson(type)) throw new Error(`Consent: "${type}" is not a person`);
      return read(`"o"."_id", jsonb_build_array(${personIn(type, '"o"')}) AS "about"`, `${table(typeName(type))} "o"`, [`"o"."_id" = ANY ($3::text[])`, WITH_USER, ...stored('"o"', type), personAllows(type, '"o"')]);
    },
    consenting: (type, through) => read(`"o"."_id", ${peopleOf(type, '"o"', undefined, through)} AS "about"`, `${table(typeName(type))} "o"`, [`"o"."_id" = ANY ($3::text[])`, WITH_USER, ...stored('"o"', type), everyoneAllows(type, '"o"', undefined, through)]),
    size: (type, permission) => `SELECT count(*)::int AS "size" FROM (SELECT 1 FROM (${reached(type, permission, true)}) "_r" LIMIT $3) "_n"`,
    linked: ({ linkType: name, direction, history, withheld, once }) => linkedSql(name, direction, { history, withheld, once }),
    everyoneMay,
    lockFor: (changes) => accessLockFor(changes, { schema, sources: given, consent }),
  };
}

export { countVisible, readPage } from './lists.js';
export { PostgresAccess } from './postgres-access.js';
export type { Caller, LinksAsked, Standing, VisibleLink, VisibleLinks, VisibleObject } from './postgres-access.js';
export type { AccessDatabase, Place, VisiblePage, VisibleQuestion } from './lists.js';
export { withAccessLock } from './lock.js';
export type { AccessChange, AccessLockMode, AccessTransactionOptions } from './lock.js';

/** Settings from a pack or from JavaScript are not held to the types. A wrong word must not give a weaker lock. */
function isSource(source: ObjectRelationSource): boolean {
  return source.kind === 'link' ? source.objectIs === 'from' || source.objectIs === 'to' : source.kind === 'reference';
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
  type: string;
  /** The expression that gives its ID. */
  id: string | undefined;
}

/** Names from the rules and the schema only. Values are always parameters. */
function literal(name: string): string {
  if (!/^\w+$/.test(name)) throw new Error(`Not a name: ${name}`);
  return `'${name}'`;
}
