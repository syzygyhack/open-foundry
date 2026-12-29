/**
 * Checks the syntax of ODL: what may be written, and where.
 *
 * The parser of `@openfoundry/odl` passes over what it does not know. Here all of
 * that is a problem, so that a slip of the pen cannot take a constraint away.
 */

import { GraphQLError, Kind, parse, visit } from 'graphql';
import type { ASTNode, ConstDirectiveNode, DefinitionNode, FieldDefinitionNode, NameNode, TypeNode, ValueNode } from 'graphql';
import type { Problem } from './problems.js';

export type DefinitionKind = 'object type' | 'link type' | 'action type' | 'enum' | 'interface' | 'scalar';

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
}

/** What a file defines, and the types that it names. */
export interface OdlFile {
  definitions: Definition[];
  uses: { name: string; line: number }[];
}

/** What an argument takes: a kind of value, or one of a few words. */
type Takes = 'text' | 'number' | 'true or false' | 'a group of keys' | readonly string[];

interface Argument {
  takes: Takes;
  required?: true;
}

type Directives = Readonly<Record<string, Readonly<Record<string, Argument>>>>;

const KINDS = { objectType: 'object type', linkType: 'link type', actionType: 'action type' } as const;

const CONSTRAINT: Directives = { constraint: { expr: { takes: 'text', required: true } } };

const ON_TYPE: Directives = {
  ...CONSTRAINT,
  objectType: {},
  linkType: {
    from: { takes: 'text', required: true },
    to: { takes: 'text', required: true },
    cardinality: { takes: ['ONE_TO_ONE', 'ONE_TO_MANY', 'MANY_TO_ONE', 'MANY_TO_MANY'], required: true },
  },
  actionType: { permission: { takes: 'text' } },
};

const ON_FIELD: Directives = {
  primary: {},
  unique: {},
  indexed: {},
  immutable: {},
  readonly: {},
  sensitive: {},
  ...CONSTRAINT,
  link: {
    type: { takes: 'text', required: true },
    direction: { takes: ['OUTBOUND', 'INBOUND'], required: true },
    history: { takes: 'true or false' },
  },
  computed: {
    fn: { takes: 'text', required: true },
    args: { takes: 'a group of keys' },
    cache: { takes: ['NONE', 'LAZY', 'EAGER'] },
    ttl: { takes: 'text' },
  },
  searchable: { weight: { takes: 'number' }, analyzer: { takes: 'text' } },
};

/** By the kind of type; elsewhere the others would do nothing. */
const ON_FIELD_OF: Readonly<Record<string, Directives>> = {
  'link type': { primary: {}, ...CONSTRAINT },
  'action type': { param: {} },
};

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
    const from = directives?.find((d) => d.name.value === 'linkType')?.arguments?.find((a) => a.name.value === 'from')?.value;
    result.definitions.push({
      name: name.value, kind, line: lineOf(name), fields: new Map(fields?.map((f) => [f.name.value, lineOf(f)])), ...(primary === undefined ? {} : { primary }),
      indexed: (fields ?? []).flatMap((f) => [
        ...(has(f, 'unique') ? [{ field: f.name.value, unique: true }] : []),
        ...(has(f, 'searchable') || (has(f, 'indexed') && !has(f, 'unique')) ? [{ field: f.name.value, unique: false }] : []),
      ]),
      ...(from?.kind === Kind.STRING ? { from: from.value } : {}),
    });
  };
  visit({ kind: Kind.DOCUMENT, definitions }, {
    NamedType: (node) => void result.uses.push({ name: node.name.value, line: lineOf(node) }),
    Directive(node) {
      const names = NAMING.get(node.name.value) ?? [];
      for (const { name, value } of node.arguments ?? []) {
        if (names.includes(name.value) && value.kind === Kind.STRING) result.uses.push({ name: value.value, line: lineOf(value) });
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
        checkFields(node.fields, report, ON_FIELD_OF[kind ?? '']);
        if (kind === 'action type') {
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
        for (const value of node.values ?? []) checkDirectives(value.directives, NOTHING, report);
        twice(node.values, (value) => `"${node.name.value}" has the value "${value}" twice.`, report);
        break;
      }
      case Kind.INTERFACE_TYPE_DEFINITION: {
        found(node, 'interface');
        checkDirectives(node.directives, NOTHING, report);
        checkFields(node.fields, report);
        break;
      }
      case Kind.SCALAR_TYPE_DEFINITION: {
        found(node, 'scalar');
        checkDirectives(node.directives, NOTHING, report);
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

function checkFields(fields: readonly FieldDefinitionNode[] | undefined, report: Report, allowed = ON_FIELD): void {
  for (const field of fields ?? []) {
    if (field.arguments?.length) report(field, `The field "${field.name.value}" cannot take arguments.`);
    if (listsIn(field.type) > 1) report(field, `The field "${field.name.value}" cannot be a list of lists.`);
    checkDirectives(field.directives, allowed, report);
    if (field.directives?.some((d) => d.name.value === 'primary') && !isRequiredId(field.type)) {
      report(field, `The primary field "${field.name.value}" must be of the type ID!.`);
    }
  }
  twice(fields, (name) => `There is a field "${name}" twice.`, report);
}

const isRequiredId = (type: TypeNode): boolean => type.kind === Kind.NON_NULL_TYPE && type.type.kind === Kind.NAMED_TYPE && type.type.name.value === 'ID';

const listsIn = (type: TypeNode): number => (type.kind === Kind.NAMED_TYPE ? 0 : listsIn(type.type) + (type.kind === Kind.LIST_TYPE ? 1 : 0));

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
        report(argument, `"@${name}" has no "${key}". Known: ${Object.keys(takes).join(', ') || 'none'}.`);
        continue;
      }
      const wrong = mismatch(argument.value, takes[key]!.takes);
      if (wrong) report(argument, `"${key}" must be ${wrong}.`);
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
  const right = {
    text: value.kind === Kind.STRING && value.value.trim() !== '',
    number: value.kind === Kind.INT || value.kind === Kind.FLOAT,
    'true or false': value.kind === Kind.BOOLEAN,
    'a group of keys': value.kind === Kind.OBJECT,
  }[takes];
  return right ? undefined : takes === 'text' ? 'text, in quotes, and not empty' : takes === 'number' ? 'a number' : takes;
}

function twice<T extends ASTNode & { name: { value: string } }>(nodes: readonly T[] | undefined, message: (name: string) => string, report: Report): void {
  const seen = new Set<string>();
  for (const node of nodes ?? []) {
    if (seen.has(node.name.value)) report(node, message(node.name.value));
    seen.add(node.name.value);
  }
}
