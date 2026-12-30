/**
 * Checks the syntax of ODL: what may be written, and where.
 *
 * The parser of `@openfoundry/odl` passes over what it does not know. Here all of
 * that is a problem, so that a slip of the pen cannot take a constraint away.
 */

import { GraphQLError, Kind, parse, visit } from 'graphql';
import type { ASTNode, ConstDirectiveNode, DefinitionNode, FieldDefinitionNode, ListValueNode, NameNode, StringValueNode, ValueNode } from 'graphql';
import { checkField } from './fields.js';
import type { Problem } from './problems.js';

export type DefinitionKind = 'object type' | 'link type' | 'action type' | 'enum';

export interface Definition {
  name: string;
  kind: DefinitionKind;
  line: number;
  /** The lines of its fields. */
  fields: ReadonlyMap<string, number>;
  /** The field that is `@primary`. */
  primary?: string;
  /** The indexes on its fields: a field can have a unique one, and one to look or search it up. */
  indexed: { field: string; unique: boolean }[];
  /** Of a link type: where it starts. */
  from?: string;
  /** Of an object type: its plural, if it is given. */
  plural?: string;
}

/** What a file defines, and the types that it names. */
export interface OdlFile {
  definitions: Definition[];
  uses: { name: string; line: number }[];
}

/** What an argument takes: a kind of value, or one of a few words. */
type Takes = 'text' | 'a list of texts' | 'true or false' | 'true, or left out' | 'a group of keys' | 'a value' | readonly string[];

interface Argument {
  takes: Takes;
  required?: true;
}

type Directives = Readonly<Record<string, Readonly<Record<string, Argument>>>>;

const KINDS = { objectType: 'object type', linkType: 'link type', actionType: 'action type' } as const;

const CONSTRAINT: Directives = { constraint: { expr: { takes: 'text', required: true } } };

const ON_TYPE: Directives = {
  ...CONSTRAINT,
  objectType: { plural: { takes: 'text' }, auditReads: { takes: 'true or false' } },
  linkType: {
    from: { takes: 'text', required: true },
    to: { takes: 'text', required: true },
    cardinality: { takes: ['ONE_TO_ONE', 'ONE_TO_MANY', 'MANY_TO_ONE', 'MANY_TO_MANY'], required: true },
    aboutSubject: { takes: ['NONE', 'OPTIONAL', 'REQUIRED'] },
  },
  actionType: { roles: { takes: 'a list of texts' } },
};

/** On what is stored, of an object or a link. */
const ON_STORED: Directives = { ...CONSTRAINT, default: { value: { takes: 'a value', required: true } }, readonly: {}, sensitive: {} };

const ON_FIELD: Directives = {
  primary: {},
  unique: {},
  indexed: {},
  immutable: {},
  ...ON_STORED,
  link: {
    type: { takes: 'text', required: true },
    direction: { takes: ['OUTBOUND', 'INBOUND'], required: true },
    history: { takes: 'true or false' },
    showWithheld: { takes: 'true, or left out' },
  },
  relation: { name: { takes: 'text', required: true } },
  computed: {
    fn: { takes: 'text', required: true },
    args: { takes: 'a group of keys', required: true },
    operational: { takes: 'true, or left out' },
  },
  searchable: {},
};

/** By the kind of type; elsewhere the others would do nothing. */
const ON_FIELD_OF: Readonly<Record<string, Directives>> = {
  'link type': { primary: {}, ...ON_STORED },
  'action type': { param: { permission: { takes: 'text' }, despiteRefusal: { takes: 'true, or left out' } } },
};

/** Every directive, and every argument of one, as `@link(type)`. */
export const WORDS: readonly string[] = [...new Set([ON_TYPE, ON_FIELD, ...Object.values(ON_FIELD_OF)].flatMap((directives) => (
  Object.entries(directives).flatMap(([name, takes]) => [`@${name}`, ...Object.keys(takes).map((key) => `@${name}(${key})`)])
)))];

/** What was written elsewhere up to v0.4. */
const MOVED: Readonly<Record<string, string>> = { 'actionType.permission': ' Now write it on the parameter of each object: @param(permission: "...").' };

const NOTHING: Directives = {};

/** The arguments that name a type. */
const NAMING = new Map([['linkType', ['from', 'to']], ['link', ['type']]]);

/** What the file defines. Anything wrong with its syntax is added to `problems`. */
export function readOdl(file: string, text: string, problems: Problem[]): OdlFile {
  const report = (node: ASTNode, message: string): void => {
    problems.push({ file, line: node.loc!.startToken.line, message });
  };
  let definitions: readonly DefinitionNode[];
  try {
    definitions = isEmpty(text) ? [] : parse(text).definitions;
  } catch (err) {
    if (!(err instanceof GraphQLError)) throw err;
    problems.push({ file, line: err.locations?.[0]?.line, message: err.message });
    return { definitions: [], uses: [] };
  }

  const result: OdlFile = { definitions: [], uses: [] };
  const lineOf = (node: ASTNode): number => node.loc!.startToken.line;
  const found = ({ name, fields, directives }: { name: NameNode; fields?: readonly FieldDefinitionNode[]; directives?: readonly ConstDirectiveNode[] }, kind: DefinitionKind): void => {
    const has = (field: FieldDefinitionNode, ...names: string[]): boolean => field.directives?.some((d) => names.includes(d.name.value)) ?? false;
    const primary = fields?.find((f) => has(f, 'primary'))?.name.value;
    const textOf = (directive: string, argument: string): string | undefined => {
      const value = directives?.find((d) => d.name.value === directive)?.arguments?.find((a) => a.name.value === argument)?.value;
      return value?.kind === Kind.STRING ? value.value : undefined;
    };
    const from = textOf('linkType', 'from');
    const plural = textOf('objectType', 'plural');
    result.definitions.push({
      name: name.value, kind, line: lineOf(name), fields: new Map(fields?.map((f) => [f.name.value, lineOf(f)])), ...(primary === undefined ? {} : { primary }),
      indexed: (fields ?? []).flatMap((f) => [
        ...(has(f, 'unique') ? [{ field: f.name.value, unique: true }] : []),
        ...(has(f, 'searchable') || (has(f, 'indexed') && !has(f, 'unique')) ? [{ field: f.name.value, unique: false }] : []),
      ]),
      ...(from === undefined ? {} : { from }), ...(plural === undefined ? {} : { plural }),
    });
  };
  visit({ kind: Kind.DOCUMENT, definitions }, {
    NamedType: (node) => void result.uses.push({ name: node.name.value, line: lineOf(node) }),
    Directive(node) {
      const names = NAMING.get(node.name.value) ?? [];
      for (const { name, value } of node.arguments ?? []) {
        if (names.includes(name.value) && value.kind === Kind.STRING) result.uses.push({ name: value.value, line: lineOf(value) });
        if (node.name.value !== 'computed' || value.kind !== Kind.OBJECT) continue;
        const counted = value.fields.find((f) => f.name.value === 'type')?.value;
        if (counted?.kind === Kind.STRING) result.uses.push({ name: counted.value, line: lineOf(counted) });
      }
    },
  });

  for (const node of definitions) {
    switch (node.kind) {
      case Kind.OBJECT_TYPE_DEFINITION: {
        const before = problems.length;
        checkDirectives(node.directives, ON_TYPE, report);
        const kinds = (node.directives ?? []).flatMap(({ name }) => (Object.hasOwn(KINDS, name.value) ? [name.value as keyof typeof KINDS] : []));
        const kind = new Set(kinds).size === 1 ? KINDS[kinds[0]!] : undefined;
        if (kind) found(node, kind);
        // A directive that is not known may be one of these, misspelt; said once is enough.
        else if (kinds.length > 0 || problems.length === before) {
          report(node.name, `"${node.name.value}" must be one of: ${Object.keys(KINDS).map((k) => `@${k}`).join(', ')}.`);
        }
        if (node.interfaces?.length) report(node, `"${node.name.value}" cannot have interfaces.`);
        checkFields(node.fields, report, ON_FIELD_OF[kind ?? ''], kind !== 'action type');
        checkPlural(node.directives, report);
        if (kind === 'action type') {
          if (!node.fields?.length) report(node.name, `The action type "${node.name.value}" needs at least one parameter.`);
          if (node.directives!.some((d) => d.name.value === 'constraint')) report(node.name, 'An action type cannot have a constraint; write a precondition in its manifest.');
          for (const field of node.fields ?? []) {
            if (!field.directives?.length) report(field, `The field "${field.name.value}" of an action type needs "@param".`);
          }
        }
        break;
      }
      case Kind.ENUM_TYPE_DEFINITION: {
        found(node, 'enum');
        checkDirectives(node.directives, NOTHING, report);
        for (const value of node.values ?? []) {
          checkDirectives(value.directives, NOTHING, report);
          if (value.name.value.startsWith('__')) report(value, `The value "${value.name.value}" cannot begin with "__", which GraphQL keeps for itself.`);
        }
        if (!node.values?.length) report(node.name, `The enum "${node.name.value}" has no values.`);
        twice(node.values, (value) => `"${node.name.value}" has the value "${value}" twice.`, report);
        break;
      }
      case Kind.SCHEMA_EXTENSION:
        report(node, 'Remove "extend schema": the name and version of the pack are in pack.yaml.');
        break;
      default:
        report(node, `ODL has no "${text.slice(node.loc!.start, node.loc!.end).split(/[\s({]/, 2).join(' ')}".`);
    }
  }
  return result;
}

/** GraphQL refuses a text without a definition; a pack may have one. */
const isEmpty = (text: string): boolean => text.replace(/#.*/g, '').trim() === '';

type Report = (node: ASTNode, message: string) => void;

function checkFields(fields: readonly FieldDefinitionNode[] | undefined, report: Report, allowed = ON_FIELD, stored = true): void {
  for (const field of fields ?? []) {
    if (field.arguments?.length) report(field, `The field "${field.name.value}" cannot take arguments.`);
    checkDirectives(field.directives, allowed, report);
    // What is not allowed on this kind of type has been reported.
    checkField({ ...field, directives: field.directives?.filter((d) => Object.hasOwn(allowed, d.name.value)) }, stored, report);
  }
  twice(fields, (name) => `There is a field "${name}" twice.`, report);
}

function checkPlural(directives: readonly ConstDirectiveNode[] | undefined, report: Report): void {
  const plural = directives?.find((d) => d.name.value === 'objectType')?.arguments?.find((a) => a.name.value === 'plural');
  if (plural?.value.kind === Kind.STRING && plural.value.value.trim() && !/^[A-Z][A-Za-z0-9]*$/.test(plural.value.value)) {
    report(plural, 'A plural must start with a capital letter, and have only letters and digits, such as "Facilities".');
  }
}

function checkDirectives(nodes: readonly ConstDirectiveNode[] | undefined, allowed: Directives, report: Report): void {
  for (const node of nodes ?? []) {
    const name = node.name.value;
    const takes = Object.hasOwn(allowed, name) ? allowed[name]! : undefined;
    if (!takes) {
      const names = Object.keys(allowed).map((k) => `@${k}`).join(', ');
      report(node, `"@${name}" is not known here.${names ? ` Known: ${names}.` : ''}`);
      continue;
    }
    for (const argument of node.arguments ?? []) {
      const key = argument.name.value;
      if (!Object.hasOwn(takes, key)) {
        report(argument, `"@${name}" has no "${key}". Known: ${Object.keys(takes).join(', ') || 'none'}.${MOVED[`${name}.${key}`] ?? ''}`);
        continue;
      }
      const wrong = mismatch(argument.value, takes[key]!.takes);
      if (wrong) report(argument, `"${key}" must be ${wrong}.`);
      else if (takes[key]!.takes === 'a list of texts') {
        const texts = (argument.value as ListValueNode).values.map((v) => (v as StringValueNode).value);
        for (const text of new Set(texts.filter((t, i) => texts.indexOf(t) !== i))) report(argument, `"${key}" has "${text}" twice.`);
      }
    }
    twice(node.arguments, (key) => `"@${name}" is given "${key}" twice.`, report);
    for (const [key, { required }] of Object.entries(takes)) {
      if (required && !node.arguments?.some((a) => a.name.value === key)) report(node, `"@${name}" needs "${key}".`);
    }
  }
  // There may be several constraints; all of them hold.
  twice(nodes?.filter((node) => node.name.value !== 'constraint'), (name) => `"@${name}" is given twice.`, report);
}

/** What the value should have been, or undefined if it is right. */
function mismatch(value: ValueNode, takes: Takes): string | undefined {
  if (typeof takes !== 'string') {
    if (value.kind === Kind.ENUM && takes.includes(value.value)) return undefined;
    const quoted = value.kind === Kind.STRING && takes.includes(value.value);
    return `one of: ${takes.join(', ')}${quoted ? ', without quotes' : ''}`;
  }
  const isText = (node: ValueNode): boolean => node.kind === Kind.STRING && node.value.trim() !== '';
  const right = {
    text: isText(value),
    'a list of texts': value.kind === Kind.LIST && value.values.length > 0 && value.values.every(isText),
    'true or false': value.kind === Kind.BOOLEAN,
    // Its absence says the other already.
    'true, or left out': value.kind === Kind.BOOLEAN && value.value,
    'a group of keys': value.kind === Kind.OBJECT,
    // Its type is checked with that of the field.
    'a value': true,
  }[takes];
  if (right) return undefined;
  if (takes === 'text') return 'text, in quotes, and not empty';
  return takes === 'a list of texts' ? 'a list of texts, each in quotes, and not empty: ["..."]' : takes;
}

function twice<T extends ASTNode & { name: { value: string } }>(nodes: readonly T[] | undefined, message: (name: string) => string, report: Report): void {
  const seen = new Set<string>();
  for (const node of nodes ?? []) {
    if (seen.has(node.name.value)) report(node, message(node.name.value));
    seen.add(node.name.value);
  }
}
