/** Moves ODL over by cutting and inserting at the places that the syntax tree gives, so that the rest stays as it is. */
import { accessTypeName } from '@openfoundry/odl';
import { GraphQLError, Kind, parse, print } from 'graphql';
import type { ConstDirectiveNode, DefinitionNode, FieldDefinitionNode, ObjectTypeDefinitionNode, TypeNode } from 'graphql';
import type { RuleType } from '../permissions.js';
import type { Problem } from '../problems.js';
import type { Say } from './index.js';

interface Link {
  name: string;
  from: string;
  to: string;
}

/** What the types of some packs say that matters elsewhere. */
export interface OldTypes {
  objects: ReadonlySet<string>;
  links: readonly Link[];
  /** From `extend schema @namespace(...)`. */
  namespace?: { name?: string; version?: string };
}

export interface Known {
  types: OldTypes;
  otherTypes: OldTypes;
  rules: readonly RuleType[];
  /** The roles that a precondition asked for, by action. */
  roles: ReadonlyMap<string, readonly string[]>;
}

/** Nothing read these. */
const NO_EFFECT = ['deprecated', 'terminology', 'function'];
const NO_EFFECT_IN: Readonly<Record<string, readonly string[]>> = { searchable: ['weight', 'analyzer'], computed: ['cache', 'ttl'] };

const definitionsIn = (text: string): readonly DefinitionNode[] => (text.replace(/#.*/g, '').trim() === '' ? [] : parse(text).definitions);
const directive = (node: { directives?: readonly ConstDirectiveNode[] }, name: string): ConstDirectiveNode | undefined => node.directives?.find((d) => d.name.value === name);
const nameOf = (type: TypeNode): string => (type.kind === Kind.NAMED_TYPE ? type.name.value : nameOf(type.type));
const isList = (type: TypeNode): boolean => type.kind === Kind.LIST_TYPE || (type.kind === Kind.NON_NULL_TYPE && isList(type.type));

/** An argument as it can be compared: a text, or a word without quotes. */
function argument(node: ConstDirectiveNode | undefined, name: string): string | undefined {
  const value = node?.arguments?.find((a) => a.name.value === name)?.value;
  return value?.kind === Kind.STRING || value?.kind === Kind.ENUM ? value.value : undefined;
}

export function readTypes(files: readonly { file: string; text: string }[], problems: Problem[]): OldTypes {
  const objects = new Set<string>();
  const links: Link[] = [];
  let namespace: OldTypes['namespace'];
  for (const { file, text } of files) {
    try {
      for (const node of definitionsIn(text)) {
        if (node.kind === Kind.SCHEMA_EXTENSION) namespace ??= { name: argument(directive(node, 'namespace'), 'name'), version: argument(directive(node, 'namespace'), 'version') };
        if (node.kind !== Kind.OBJECT_TYPE_DEFINITION) continue;
        if (directive(node, 'objectType')) objects.add(node.name.value);
        const link = directive(node, 'linkType');
        if (link) links.push({ name: node.name.value, from: argument(link, 'from') ?? '', to: argument(link, 'to') ?? '' });
      }
    } catch (err) {
      if (!(err instanceof GraphQLError)) throw err;
      problems.push({ file, line: err.locations?.[0]?.line, message: err.message });
    }
  }
  return { objects, links, ...(namespace ? { namespace } : {}) };
}

export function convertOdl(text: string, known: Known, say: Say): string {
  const edits: { start: number; end: number; text: string }[] = [];
  const replace = (start: number, end: number, by = ''): void => { edits.push({ start, end, text: by }); };
  /** Puts something else in the place of a part of a type, whose comments stay behind it. */
  const swap = (start: number, end: number, by = ''): void => {
    const comments = text.slice(start, end).replace(/"(?:[^"\\\n]|\\.)*"/g, '').match(/#[^\r\n]*/g) ?? [];
    replace(start, end, `${by}${comments.map((comment) => ` ${comment}\n`).join('')}`);
  };
  /** Takes something out with the space before it. */
  const remove = ({ loc }: { loc?: { start: number; end: number } }): void => swap(loc!.start - /[ \t]*$/.exec(text.slice(0, loc!.start))![0].length, loc!.end);
  const dropDirectives = (node: { directives?: readonly ConstDirectiveNode[] }): void => { for (const d of node.directives ?? []) if (NO_EFFECT.includes(d.name.value)) remove(d); };
  const rewrite = (node: ConstDirectiveNode, { without = [], add = [] }: { without?: readonly string[]; add?: string[] }): void => {
    const kept = (node.arguments ?? []).filter((a) => !without.includes(a.name.value)).map(print);
    const all = [...kept, ...add];
    swap(node.loc!.start, node.loc!.end, `@${node.name.value}${all.length > 0 ? `(${all.join(', ')})` : ''}`);
  };

  const field = (node: FieldDefinitionNode, owner: ObjectTypeDefinitionNode): void => {
    dropDirectives(node);
    for (const d of node.directives ?? []) {
      const gone = NO_EFFECT_IN[d.name.value] ?? [];
      if (d.arguments?.some((a) => gone.includes(a.name.value))) rewrite(d, { without: gone });
    }
    // The API gave null for a link that is not there, whatever this said.
    if (directive(node, 'link') && node.type.kind === Kind.NON_NULL_TYPE && !isList(node.type)) replace(node.type.loc!.end - 1, node.type.loc!.end);
    if (directive(node, 'default') && !directive(owner, 'actionType')) {
      say(`${owner.name.value}.${node.name.value}: @default did not fill in the value, and does now. Before, a required field that was left out was refused by PostgreSQL.`);
    }
    if (!directive(owner, 'actionType')) dividing(directive(node, 'constraint'), `${owner.name.value}.${node.name.value}`);
  };
  const dividing = (constraint: ConstDirectiveNode | undefined, where: string): void => { if (divides(argument(constraint, 'expr') ?? '')) say(`${where}: ${DIVIDES}`); };

  for (const node of definitionsIn(text)) {
    switch (node.kind) {
      case Kind.SCHEMA_EXTENSION: case Kind.SCALAR_TYPE_DEFINITION: case Kind.INTERFACE_TYPE_DEFINITION: case Kind.DIRECTIVE_DEFINITION: {
        const { start, end } = node.loc!;
        replace(start, end + /^[ \t]*(\r?\n){0,2}/.exec(text.slice(end))![0].length);
        break;
      }
      case Kind.ENUM_TYPE_DEFINITION:
        node.values?.forEach(dropDirectives);
        break;
      case Kind.OBJECT_TYPE_DEFINITION: {
        if (node.interfaces?.length) swap(node.name.loc!.end, node.interfaces.at(-1)!.loc!.end);
        node.fields?.forEach((f) => field(f, node));
        dividing(directive(node, 'constraint'), node.name.value);
        const link = directive(node, 'linkType');
        if (link && !link.arguments?.some((a) => a.name.value === 'cardinality')) rewrite(link, { add: ['cardinality: MANY_TO_MANY'] });
        if (directive(node, 'actionType')) action(node);
        if (directive(node, 'objectType')) object(node);
        break;
      }
      default:
    }
  }
  return edits.sort((a, b) => b.start - a.start).reduce((result, { start, end, text: by }) => `${result.slice(0, start)}${by}${result.slice(end)}`, text);

  /** Who may run it: what v0.4 asked for, or made up. */
  function action(node: ObjectTypeDefinitionNode): void {
    const { name: { value: name }, fields = [] } = node;
    const isObject = (type: string): boolean => known.types.objects.has(type) || known.otherTypes.objects.has(type);
    const params = fields.filter((f) => directive(f, 'param') && isObject(nameOf(f.type)));
    for (const f of params) {
      if (f.type.kind !== Kind.NAMED_TYPE) nonNullElements(f.type);
      if (directive(f, 'param')!.arguments?.length) say(`${name}.${f.name.value}: v0.4 passed over ${directive(f, 'param')!.arguments!.map((a) => `"${a.name.value}"`).join(', ')}, so it is taken out. Write it again if it is meant.`);
    }

    const said = directive(node, 'actionType')!;
    const roles = known.roles.get(name);
    if (roles || said.arguments?.length) rewrite(said, { without: ['permission', 'roles'], add: roles ? [`roles: [${roles.map((r) => JSON.stringify(r)).join(', ')}]`] : [] });

    const permissions = new Map(params.slice(1).map((f) => [f, 'viewer']));
    const first = params[0];
    if (first) {
      const permission = argument(said, 'permission') ?? madeUp(name, new Set([...known.types.objects, ...known.otherTypes.objects]));
      const relations = rulesOf(nameOf(first.type));
      const asked = `${name}: v0.4 asked for "${permission}" on ${first.name.value}`;
      if (relations && !relations.has(permission)) say(`${asked}, which its rules do not have, so nobody could run it. Say what the caller needs.`);
      else if (isList(first.type)) say(`${asked}, for the whole list as if it were one object, so that only a list of one could pass. Each is asked for now. Say what the caller needs.`);
      else if (first.type.kind !== Kind.NON_NULL_TYPE) say(`${asked}, and refused if it was left out. Say what the caller needs, and make it required if nobody should run this without it.`);
      else permissions.set(first, permission);
      const like = argument(said, 'permission') === undefined ? othersLike(name, permission, relations) : [];
      if (like.length > 0) say(`${name}: the name "${permission}" was made up from the types of all packs that were loaded, and "${accessTypeName(nameOf(first.type))}" also has ${like.join(', ')}. Name all those packs to "odl migrate", or check which was meant.`);
    }
    for (const f of params) {
      const permission = permissions.get(f);
      const d = directive(f, 'param')!;
      if (permission !== undefined || d.arguments?.length) rewrite(d, { without: d.arguments?.map((a) => a.name.value), add: permission === undefined ? [] : [`permission: ${JSON.stringify(permission)}`] });
    }
    if (params.length > 1) say(`${name}: "viewer" was asked for on ${params.slice(1).map((f) => f.name.value).join(', ')}. Is it enough for what the action does with ${params.length === 2 ? 'it' : 'them'}?`);
    if (!roles && !params.some((f) => f.type.kind === Kind.NON_NULL_TYPE)) {
      say(`${name}: ${first ? 'It can be run without an object now' : 'Anybody who was logged in could run it, unless a precondition refused them'}. Say who may, with @actionType(roles: [...]).`);
    }
  }

  function nonNullElements(type: TypeNode): void {
    if (type.kind === Kind.NON_NULL_TYPE) nonNullElements(type.type);
    else if (type.kind === Kind.LIST_TYPE && type.type.kind !== Kind.NON_NULL_TYPE) replace(type.type.loc!.end, type.type.loc!.end, '!');
  }

  function rulesOf(type: string): ReadonlySet<string> | undefined {
    const rules = known.rules.filter((r) => r.name === accessTypeName(type));
    return rules.length === 0 ? undefined : new Set(rules.flatMap((r) => r.relations.map((relation) => relation.name)));
  }

  /** What stood behind each relation to another object: the link type of the same name. */
  function object(node: ObjectTypeDefinitionNode): void {
    const type = node.name.value;
    const access = accessTypeName(type);
    const rules = known.rules.filter((r) => r.name === access);
    if (rules.length === 0) say(`${type}: v0.4 made up its permission rules, and now they have to be written. "odl generate openfga" of v0.4.5 prints what they were.`);
    for (const { name: relation, expression } of rules.flatMap((r) => r.relations)) {
      const to = /^\[(\w+)\]$/.exec(expression)?.[1];
      if (to === undefined || to === 'user') continue;
      const link = [...known.types.links, ...known.otherTypes.links].find((l) => l.from === type && accessTypeName(l.name) === relation && accessTypeName(l.to) === to);
      if (!link) {
        const expected = relation.replace(/(?:^|_)(\w)/g, (_, letter: string) => letter.toUpperCase());
        say(`${access}: No link type is called ${expected}, so "${relation}" gave nobody anything. Take it out of the rules, or write @relation(name: "${relation}") on the field that leads there, which gives access.`);
        continue;
      }
      const fields = (node.fields ?? []).filter((f) => {
        const d = directive(f, 'link');
        const history = d?.arguments?.find((a) => a.name.value === 'history')?.value;
        return argument(d, 'type') === link.name && argument(d, 'direction') === 'OUTBOUND' && !(history?.kind === Kind.BOOLEAN && history.value);
      });
      if (fields.length === 1) replace(fields[0]!.loc!.end, fields[0]!.loc!.end, ` @relation(name: ${JSON.stringify(relation)})`);
      else say(`${access}: "${relation}" stands for links of the type ${link.name}, and ${fields.length === 0 ? 'no field' : 'more than one field'} of ${type} leads along them. Write @relation(name: "${relation}") on one that does.`);
    }
  }
}

const wordsOf = (action: string): string[] => action.replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').replace(/([a-z\d])([A-Z])/g, '$1_$2').split('_');
const permissionOf = (words: readonly string[]): string => `can_${words.join('_').toLowerCase()}`;

/** The permission that v0.4 made up: the name of the action without the words that are object types. */
function madeUp(action: string, objects: ReadonlySet<string>): string {
  const types = new Set([...objects].map((name) => name.toLowerCase()));
  const verb = wordsOf(action).filter((word) => !types.has(word.toLowerCase()));
  return permissionOf(verb.length > 0 ? verb : wordsOf(action));
}

/** What it would have been with other types, where the rules have that too. */
function othersLike(action: string, permission: string, relations: ReadonlySet<string> | undefined): string[] {
  const parts = wordsOf(action).reduce<string[][]>((all, word) => all.flatMap((words) => [words, [...words, word]]), [[]]).filter((words) => words.length > 0);
  return [...new Set(parts.map(permissionOf))].filter((name) => name !== permission && relations?.has(name));
}

/** A rule that divides, texts aside. */
export const divides = (rule: string): boolean => /[/%]/.test(rule.replace(/'[^']*'|"[^"]*"/g, ''));
export const DIVIDES = 'Whole numbers are divided as such now: 5 / 2 is 2, and not 2.5. Write double(...) around a field of the type Int if you want the old result.';
