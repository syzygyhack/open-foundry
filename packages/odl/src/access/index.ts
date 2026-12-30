/**
 * Permission rules as lists of paths.
 *
 * Reads the part of the OpenFGA language that packs use: `[user]`, `[type]`,
 * another relation, `or`, and `x from y`. Without "and" and "not" every permission
 * is a union, so it can be written flat:
 *
 *   patient.viewer = admitted_to -> ward { assigned }
 *
 * Whoever holds one of the grants on the last object has the permission on the first.
 * Everything else in the language is refused, with the line, and so is a rule that
 * could never be answered.
 */

/** From an object, follow this object relation to an object of type `to`. */
export interface AccessHop {
  relation: string;
  to: string;
}

/** Follow the hops, then look for a user who was granted one of the relations. */
export interface AccessPath {
  hops: readonly AccessHop[];
  grants: readonly string[];
}

export interface AccessRules {
  /** The paths of each user relation, by type. Object relations are not listed. */
  readonly permissions: ReadonlyMap<string, ReadonlyMap<string, readonly AccessPath[]>>;
  /** The relations from object to object, by type: relation to target type. */
  readonly objectRelations: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** Where each `type` and `type.relation` is defined. */
  readonly lines: ReadonlyMap<string, number>;
}

export class AccessRuleError extends Error {
  constructor(readonly line: number, message: string) {
    super(`Permission rules, line ${line}: ${message}`);
    this.name = 'AccessRuleError';
  }
}

/** The name of an object type in the permission rules: PascalCase to snake_case. */
export function accessTypeName(s: string): string {
  return s
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z\d])([A-Z])/g, '$1_$2')
    .toLowerCase();
}

/** What PostgreSQL can plan within a few milliseconds. */
export const MAX_ACCESS_PATHS = 16;
export const MAX_ACCESS_HOPS = 4;

type Term =
  | { kind: 'grant' }
  | { kind: 'relation'; name: string }
  | { kind: 'from'; name: string; through: string };

type Relation =
  | { kind: 'object'; line: number; to: string }
  | { kind: 'user'; line: number; terms: Term[] };

type Types = Map<string, { line: number; relations: Map<string, Relation> }>;

const NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
/**
 * Words of the language, two names that OpenFGA refuses for a relation, and `none`, with
 * which a pack says that no permission is needed.
 */
const RESERVED = new Set(['self', 'this', 'from', 'or', 'and', 'but', 'not', 'with', 'define', 'type', 'model', 'relations', 'schema', 'none']);

/** Read rules and work out the paths of every permission. Throws AccessRuleError. */
export function parseAccessRules(source: string): AccessRules {
  const types = readTypes(source);
  const permissions = new Map<string, Map<string, AccessPath[]>>();
  const objectRelations = new Map<string, Map<string, string>>();
  const lines = new Map<string, number>();
  const expand = expander(types);
  for (const [type, { line, relations }] of types) {
    if (type === 'user') continue;
    lines.set(type, line);
    permissions.set(type, new Map());
    objectRelations.set(type, new Map());
    for (const [name, relation] of relations) {
      lines.set(`${type}.${name}`, relation.line);
      if (relation.kind === 'object') {
        if (!types.has(relation.to)) throw new AccessRuleError(relation.line, `type "${relation.to}" is not declared`);
        objectRelations.get(type)!.set(name, relation.to);
      } else permissions.get(type)!.set(name, expand(type, name, relation.line));
    }
  }
  return { permissions, objectRelations, lines };
}

// ─── Reading ───

function readTypes(source: string): Types {
  const types: Types = new Map();
  let current: Map<string, Relation> | undefined;
  let currentType = '';
  let inRelations = false;

  for (const [index, raw] of source.split(/\r?\n/).entries()) {
    const line = index + 1;
    const text = raw.replace(/(^|\s)#.*$/, '').trim();
    if (text === '' || text === 'model' || text === 'schema 1.1') continue;

    const type = /^type\s+(\S+)$/.exec(text)?.[1];
    if (type !== undefined) {
      checkName(type, line);
      if (types.has(type)) throw new AccessRuleError(line, `type "${type}" is declared twice`);
      current = new Map();
      currentType = type;
      inRelations = false;
      types.set(type, { line, relations: current });
      continue;
    }
    if (text === 'relations' && current) {
      inRelations = true;
      continue;
    }
    const definition = /^define\s+([^:\s]+)\s*:\s*(.+)$/.exec(text);
    if (!definition || !current || !inRelations) throw new AccessRuleError(line, `cannot read "${text}"`);
    const [, name, expression] = definition as unknown as [string, string, string];
    checkName(name, line);
    if (currentType === 'user') throw new AccessRuleError(line, 'type "user" cannot have relations');
    if (current.has(name)) throw new AccessRuleError(line, `relation "${name}" is defined twice`);
    current.set(name, readExpression(expression.trim(), line));
  }
  if (!types.has('user')) throw new AccessRuleError(1, 'type "user" is not declared');
  return types;
}

function checkName(name: string, line: number): void {
  if (!NAME.test(name) || RESERVED.has(name)) throw new AccessRuleError(line, `"${name}" cannot be used as a name`);
}

function readExpression(expression: string, line: number): Relation {
  const only = /^\[\s*([^\]]*?)\s*\]$/.exec(expression)?.[1];
  if (only !== undefined && only !== 'user') {
    if (!NAME.test(only) || RESERVED.has(only)) throw new AccessRuleError(line, `[${only}] is not supported: name one type, or user`);
    return { kind: 'object', line, to: only };
  }
  const terms = expression.split(/\s+or\s+/).map((term) => readTerm(term, line));
  // As in OpenFGA's grammar.
  if (terms.slice(1).some((term) => term.kind === 'grant')) throw new AccessRuleError(line, '[user] must come first');
  return { kind: 'user', line, terms };
}

function readTerm(term: string, line: number): Term {
  if (/^\[\s*user\s*\]$/.test(term)) return { kind: 'grant' };
  if (term.startsWith('[')) throw new AccessRuleError(line, `${term} is not supported here: in an "or", only [user]`);
  const [name, from, through, ...rest] = term.split(/\s+/);
  if (name !== undefined && from === undefined) {
    checkName(name, line);
    return { kind: 'relation', name };
  }
  if (name === undefined || from !== 'from' || through === undefined || rest.length > 0) {
    throw new AccessRuleError(line, `"${term}" is not supported: use a relation, "x from y", [user] and "or"`);
  }
  checkName(name, line);
  checkName(through, line);
  return { kind: 'from', name, through };
}

// ─── Paths ───

function expander(types: Types): (type: string, name: string, line: number) => AccessPath[] {
  const done = new Map<string, AccessPath[]>();
  const open: string[] = [];

  return function expand(type, name, line) {
    const key = `${type}.${name}`;
    const known = done.get(key);
    if (known) return known;
    if (open.includes(key)) throw new AccessRuleError(line, `a loop: ${[...open.slice(open.indexOf(key)), key].join(' -> ')}`);

    const relation = types.get(type)!.relations.get(name);
    if (!relation) throw new AccessRuleError(line, `type "${type}" has no relation "${name}"`);
    if (relation.kind === 'object') {
      throw new AccessRuleError(line, `"${name}" leads to an object, so it can only be used after "from"`);
    }

    open.push(key);
    const found: AccessPath[] = [];
    for (const term of relation.terms) {
      if (term.kind === 'grant') found.push({ hops: [], grants: [name] });
      else if (term.kind === 'relation') found.push(...expand(type, term.name, relation.line));
      else {
        const through = types.get(type)!.relations.get(term.through);
        if (!through) throw new AccessRuleError(relation.line, `type "${type}" has no relation "${term.through}"`);
        if (through.kind !== 'object') throw new AccessRuleError(relation.line, `"${term.through}" does not lead to an object`);
        if (!types.has(through.to)) throw new AccessRuleError(through.line, `type "${through.to}" is not declared`);
        const hop = { relation: term.through, to: through.to };
        found.push(...expand(through.to, term.name, relation.line).map((path) => ({ ...path, hops: [hop, ...path.hops] })));
      }
    }
    open.pop();

    const paths = merge(found);
    if (paths.length > MAX_ACCESS_PATHS) throw new AccessRuleError(relation.line, `"${name}" needs more than ${MAX_ACCESS_PATHS} paths`);
    if (paths.some((path) => path.hops.length > MAX_ACCESS_HOPS)) {
      throw new AccessRuleError(relation.line, `"${name}" goes through more than ${MAX_ACCESS_HOPS} objects`);
    }
    done.set(key, paths);
    return paths;
  };
}

/** One path for each way to go, with all of its grants. */
function merge(paths: readonly AccessPath[]): AccessPath[] {
  const byHops = new Map<string, { hops: readonly AccessHop[]; grants: Set<string> }>();
  for (const { hops, grants } of paths) {
    // The hops start at one type, so the relation names alone identify them.
    const key = hops.map((hop) => hop.relation).join(' ');
    const same = byHops.get(key) ?? { hops, grants: new Set<string>() };
    for (const grant of grants) same.grants.add(grant);
    byHops.set(key, same);
  }
  return [...byHops.values()].map(({ hops, grants }) => ({ hops, grants: [...grants].sort() }));
}
