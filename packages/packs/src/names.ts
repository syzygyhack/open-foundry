/**
 * The names that a pack may use.
 *
 * Every type makes further names: in GraphQL, REST, the database and the permission
 * rules. Each of them is claimed, and none can be claimed twice, so that a clash is
 * found here and not when a schema is built or a table is made.
 */

import { accessTypeName, pluralOf } from '@openfoundry/odl';
import type { Definition } from './odl.js';
import type { Problem } from './problems.js';

type Named = Definition & { file: string };

/** Types that the platform has, or may get. A pack that used one could not be kept working. */
const PLATFORM_TYPES = new Set([
  'Query', 'Mutation', 'Subscription',
  'ID', 'String', 'Int', 'Float', 'Boolean', 'Date', 'DateTime', 'Duration', 'GeoPoint', 'JSON', 'URI', 'Decimal', 'Long',
  'PageInfo', 'Pagination', 'ErrorResponse', 'SortDirection', 'ChangeType', 'AffectedObject', 'ToolKind', 'ToolDescriptor',
  'ActionError', 'ActionReference', 'AggregateFunction', 'AggregateGroup', 'AggregateResult',
  'AuditRecord', 'BulkActionJob', 'BulkItemError', 'BulkJob', 'BulkJobStatus', 'BulkProgress', 'BulkSummary',
  'ConsentRecord', 'ConsentResult', 'ObjectSet', 'RelationshipResult', 'SearchHit', 'SearchResult', 'User',
]);

/** Further names of the platform, by where they are. */
const PLATFORM_CLAIMS = {
  // No pack can use these endings itself, but its types and actions make such names.
  type: ['AggregateFieldInput', 'BulkActionInput', 'ConsentInput', 'CreateObjectSetInput', 'RelationshipInput', 'ToolFilter', 'UpdateObjectSetInput'],
  query: ['availableTools', 'objectSet', 'objectSets', 'cdmMetadata', 'cdmRecord', 'cdmRecords', 'cdmEncounters', 'searchAll', 'bulkActionJob', 'bulkActionJobs'],
  mutation: ['createObjectSet', 'updateObjectSet', 'deleteObjectSet', 'grantRelationship', 'revokeRelationship', 'recordConsent', 'revokeConsent', 'submitBulkAction', 'cancelBulkAction'],
  path: ['actions', 'admin', 'audit', 'bulk', 'cdm', 'consent', 'object-sets', 'objectSets', 'openapi.json', 'relationships', 'search'],
  access: ['user'],
};

/** Scalars, which the platform defines. */
export const SCALARS = new Set(['ID', 'String', 'Int', 'Float', 'Boolean', 'Date', 'DateTime', 'Duration', 'GeoPoint', 'JSON', 'URI']);

/** What generated types end in. The platform may add any such name. */
const ENDINGS = ['Connection', 'Edge', 'Filter', 'OrderBy', 'ChangeEvent', 'Input'];

/** Words of the permission rules, which cannot be the name of a type there. */
const ACCESS_WORDS = new Set(['self', 'this', 'from', 'or', 'and', 'but', 'not', 'with', 'define', 'type', 'model', 'relations', 'schema']);

/** Names that every rule has already. */
const RULE_NAMES = new Set(['actor', 'now', 'params']);

/** What PostgreSQL keeps of a name. */
const MAX_NAME = 63;

const lowerFirst = (name: string): string => name.charAt(0).toLowerCase() + name.slice(1);

/** `inventory-records` for `InventoryRecords`. */
const kebab = (name: string): string => accessTypeName(name).replaceAll('_', '-');

/** As the storage names its tables and columns. */
const column = (name: string): string => name.replace(/([A-Z])/g, '_$1').toLowerCase().replace(/^_/, '');

export function checkNames(definitions: readonly Named[], problems: Problem[]): void {
  const claims = new Map<string, { by: string; type?: string; kind?: string; use?: Claim['use'] }>();
  const platform = { by: 'the platform' };
  for (const [place, names] of Object.entries(PLATFORM_CLAIMS)) {
    for (const name of names) claims.set(keyOf(claimed[place as keyof typeof PLATFORM_CLAIMS](name)), platform);
  }
  for (const name of PLATFORM_TYPES) claims.set(keyOf(claimed.type(name)), platform);

  for (const definition of definitions) {
    const { name, kind, file, line } = definition;
    const wrong = problemOf(name, kind)
      ?? (kind === 'object type' && (definition.plural ?? pluralOf(name)) === name
        ? `The plural of "${name}" must differ from it; the API has both. Declare another: @objectType(plural: "${name}Members").` : undefined);
    if (wrong) problems.push({ file, line, message: wrong });
    checkFieldNames(definition, problems);
    if (wrong) continue;
    // Said once for each type, however many names it shares.
    let said = false;
    for (const claim of claimsOf(definition)) {
      const by = claim.by ?? name;
      const other = claims.get(keyOf(claim));
      if (!other) claims.set(keyOf(claim), { by, type: name, kind, use: claim.use });
      else if (other.by === by && other.use !== claim.use && !said) {
        said = true;
        problems.push({ file, line, message: `"${name}" would make the ${claim.what} twice; declare another plural.` });
      } else if (other.by !== by && !said) {
        said = true;
        const them = other.kind ? `"${other.by}"` : other.by;
        problems.push({ file, line, message: `"${by}" and ${them} cannot both be there${other.kind ? ` (${other.kind} "${other.type}")` : ''}: both make the ${claim.what}.` });
      }
    }
  }
}

function problemOf(name: string, kind: Definition['kind']): string | undefined {
  if (!/^[A-Z]/.test(name)) return `"${name}" must start with a capital letter.`;
  if (!/^[A-Za-z0-9]+$/.test(name)) return `"${name}" may only have letters and digits.`;
  if (PLATFORM_TYPES.has(name)) return `"${name}" is a name of the platform.`;
  const ending = ENDINGS.find((e) => name.endsWith(e));
  if (ending) return `"${name}" ends in "${ending}", as the generated types of the API do.`;
  if (kind === 'object type' && ACCESS_WORDS.has(accessTypeName(name))) return `"${name}" is a word of the permission rules, so no rules could be written for it.`;
  if (lowerFirst(name) in {}) return `An object of the type "${name}" would be "${lowerFirst(name)}", a name that JavaScript gives every object.`;
  if (kind === 'object type' && RULE_NAMES.has(lowerFirst(name))) return `An object of the type "${name}" would be "${lowerFirst(name)}" to a rule, a name that every rule has already.`;
  // The longest name made from it that must not be cut.
  const table = { 'object type': `${column(name)}_history`, 'link type': `idx_${column(name)}_from` }[kind as string] ?? '';
  if (table.length > MAX_NAME) return `"${name}" is too long for the name of a table.`;
  return undefined;
}

function checkFieldNames({ name: type, kind, fields, file, line, primary }: Named, problems: Problem[]): void {
  if (kind === 'object type' && primary !== undefined && primary !== 'id') {
    problems.push({ file, line, message: `The primary field of "${type}" must be called "id", as the API calls it.` });
  }
  for (const [name, at] of fields) {
    const wrong = !/^[a-z]/.test(name) ? 'must start with a small letter'
      : !/^[A-Za-z0-9]+$/.test(name) ? 'may only have letters and digits'
      : column(name).length > MAX_NAME ? 'is too long for the name of a column'
      // It would seem to have a value where it has none.
      : name in {} ? 'is a name that JavaScript gives every object'
      : kind === 'action type' && RULE_NAMES.has(name) ? 'is a name that every rule has already'
      : undefined;
    if (wrong) problems.push({ file, line: at, message: `"${name}" ${wrong}.` });
  }
}

/** A name that may be there once in its place. */
interface Claim {
  place: string;
  name: string;
  /** For the message. */
  what: string;
  /** Who makes it, if not the type itself. */
  by?: string;
  /** What a query is for. One type may claim a name again for the same use only. */
  use?: 'one' | 'list' | 'aggregate' | 'search';
}

const keyOf = ({ place, name }: Claim): string => `${place} ${name}`;

const claim = (place: string, what: string, name: string): Claim => ({ place, name, what: `${what} "${name}"` });

const claimed = {
  type: (name: string) => claim('type', 'GraphQL type', name),
  query: (name: string, use?: Claim['use']) => ({ ...claim('query', 'GraphQL query', name), use }),
  mutation: (name: string) => claim('mutation', 'GraphQL mutation', name),
  subscription: (name: string) => claim('subscription', 'GraphQL subscription', name),
  /** Express takes no notice of capitals. */
  path: (name: string) => claim('path', 'REST path', `/${name.toLowerCase()}`),
  // PostgreSQL has one set of names for tables and indexes, and cuts long ones. An index
  // whose name is taken is not made, and with it goes a `@unique`. So every index has an
  // owner of its own, and those that PostgreSQL makes for primary keys count as well.
  table: (name: string) => claim('table', 'table', name.slice(0, MAX_NAME)),
  index: (name: string, by: string) => ({ ...claim('table', 'index', name.slice(0, MAX_NAME)), by }),
  primaryKey: (table: string) => ({ ...claim('table', 'index', `${table.slice(0, MAX_NAME - '_pkey'.length)}_pkey`), by: `the key of ${table}` }),
  access: (name: string) => claim('access', 'type of the permission rules', name),
  relation: (name: string) => claim('relation', 'relation of the permission rules', name),
};

function claimsOf({ name, kind, indexed, from = '', plural = pluralOf(name) }: Definition): Claim[] {
  const one = lowerFirst(name);
  const many = `${one}s`;
  const table = column(name);
  switch (kind) {
    case 'object type': return [
      claimed.type(name), claimed.type(`${name}Filter`), claimed.access(accessTypeName(name)),
      claimed.query(one, 'one'), claimed.query(many, 'list'), claimed.query(`${one}Aggregate`, 'aggregate'), claimed.query(`search${name}s`, 'search'),
      claimed.subscription(`${one}Changed`), claimed.subscription(`${many}Changed`), claimed.path(many),
      // The names that the API is going to use for lists, in place of those with an "s".
      claimed.query(lowerFirst(plural), 'list'), claimed.query(`search${plural}`, 'search'), claimed.path(kebab(plural)),
      claimed.table(table), claimed.primaryKey(table), claimed.table(`${table}_history`), claimed.primaryKey(`${table}_history`),
      claimed.index(`idx_${table}_history_lookup`, `the history of ${name}`),
      ...indexed.map(({ field, unique }) => claimed.index(`${unique ? 'uq' : 'idx'}_${table}_${column(field)}`, `${name}.${field}`)),
    ];
    case 'link type': return [
      claimed.type(name), claimed.relation(`${accessTypeName(from)}.${accessTypeName(name)}`), claimed.table(table), claimed.primaryKey(table),
      ...['idx', 'uq'].flatMap((prefix) => ['from', 'to'].map((end) => claimed.index(`${prefix}_${table}_${end}`, `${end} of ${name}`))),
    ];
    case 'action type': return [claimed.type(`${name}Input`), claimed.type(`${name}Result`), claimed.mutation(one), claimed.path(`actions/${name}`)];
    case 'enum': return [claimed.type(name), claimed.type(`${name}Filter`)];
    default: return [claimed.type(name)];
  }
}
