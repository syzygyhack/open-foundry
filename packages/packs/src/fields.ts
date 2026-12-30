/**
 * What a field may be: which directives go together, and with which type. A directive
 * that would do nothing where it stands is a problem, as one that is not known.
 */

import { Kind } from 'graphql';
import type { ASTNode, ConstDirectiveNode, FieldDefinitionNode, TypeNode, ValueNode } from 'graphql';

type Report = (node: ASTNode, message: string) => void;

/** The field is not stored, or is the ID, so no other directive would have an effect. */
const ALONE = ['primary', 'link', 'computed'];

/** What no index can be made for that anyone could use. */
const NOT_INDEXED = new Set(['JSON', 'GeoPoint']);

/** `stored`: not a parameter of an action. */
export function checkField(field: FieldDefinitionNode, stored: boolean, report: Report): void {
  const name = field.name.value;
  const type = typeOf(field.type);
  const directives = field.directives ?? [];
  const find = (wanted: string): ConstDirectiveNode | undefined => directives.find((d) => d.name.value === wanted);
  // A relation says something of what the field leads to, by a link or by an ID.
  const names = [...new Set(directives.map((d) => d.name.value))].filter((n) => n !== 'relation');

  if (type.lists > 1) report(field, `The field "${name}" cannot be a list of lists.`);

  const alone = names.find((n) => ALONE.includes(n));
  if (alone && names.length > 1) {
    report(field, `"@${alone}" stands alone; remove ${names.filter((n) => n !== alone).map((n) => `"@${n}"`).join(', ')} from "${name}".`);
    return;
  }

  if (alone === 'primary' && (type.name !== 'ID' || !type.required || type.lists > 0)) report(field, `The primary field "${name}" must be of the type ID!.`);
  if (alone === 'computed') checkCount(field, find('computed')!, type, report);

  if (stored && !alone && type.lists > 0) {
    report(field, `The field "${name}" cannot be a list. For values, use the type JSON; for objects, a link type and "@link".`);
    return;
  }

  for (const index of ['unique', 'indexed']) {
    const directive = find(index);
    if (directive && NOT_INDEXED.has(type.name)) report(directive, `"@${index}" cannot be on a field of the type ${type.name}.`);
  }
  const searchable = find('searchable');
  if (searchable && type.name !== 'String') report(searchable, '"@searchable" needs a field of the type String.');

  const value = find('default')?.arguments?.find((a) => a.name.value === 'value')?.value;
  if (value && find('unique')) report(value, `"@unique" and "@default" cannot both be on "${name}": the second object would have the value of the first.`);
  else if (value) {
    const wrong = wrongDefault(value, type.name);
    if (wrong) report(value, `The ${wrong.startsWith('cannot') ? `field "${name}"` : `default of "${name}"`} ${wrong}.`);
  }
}

function checkCount(field: FieldDefinitionNode, directive: ConstDirectiveNode, type: FieldType, report: Report): void {
  const argument = (name: string): ValueNode | undefined => directive.arguments?.find((a) => a.name.value === name)?.value;
  if (type.name !== 'Int' || type.lists > 0) report(field, `The field "${field.name.value}" is a count, so it must be of the type Int.`);
  const fn = argument('fn');
  if (fn?.kind === Kind.STRING && fn.value !== 'countLinks') report(fn, '"fn" must be "countLinks".');
  const args = argument('args');
  if (args?.kind !== Kind.OBJECT) return;
  const seen = new Set<string>();
  for (const { name: { value: key }, value } of args.fields) {
    if (seen.has(key)) report(value, `"args" is given "${key}" twice.`);
    seen.add(key);
    if (key === 'type') {
      if (value.kind !== Kind.STRING || !value.value.trim()) report(value, '"type" must be the name of a link type, in quotes.');
    } else if (key === 'direction') {
      if (value.kind !== Kind.ENUM || !['OUTBOUND', 'INBOUND'].includes(value.value)) report(value, '"direction" must be one of: OUTBOUND, INBOUND, without quotes.');
    } else report(value, `"args" has no "${key}". Known: type, direction.`);
  }
  if (!seen.has('type')) report(args, '"args" needs "type".');
}

interface FieldType {
  name: string;
  required: boolean;
  lists: number;
}

function typeOf(node: TypeNode): FieldType {
  if (node.kind === Kind.NAMED_TYPE) return { name: node.name.value, required: false, lists: 0 };
  const inner = typeOf(node.type);
  return node.kind === Kind.LIST_TYPE ? { ...inner, required: false, lists: inner.lists + 1 } : { ...inner, required: true };
}

/** What is wrong with a constant for a field of this type. Whether an enum has the value is checked later. */
function wrongDefault(value: ValueNode, type: string): string | undefined {
  // PostgreSQL has no text with the character 0.
  const text = value.kind === Kind.STRING && !value.value.includes('\0') ? value.value : undefined;
  switch (type) {
    case 'String': return text !== undefined ? undefined : 'must be text, in quotes, without the character 0';
    case 'URI': return text !== undefined && URL.canParse(text) ? undefined : 'must be a URI such as "https://example.org"';
    // 32 bits, as PostgreSQL stores it.
    case 'Int': return value.kind === Kind.INT && Math.abs(Number(value.value) + 0.5) < 2 ** 31 ? undefined : 'must be a whole number of at most 32 bits';
    case 'Float': return (value.kind === Kind.INT || value.kind === Kind.FLOAT) && isKept(value.value) ? undefined : 'must be a number that is stored as written';
    case 'Boolean': return value.kind === Kind.BOOLEAN ? undefined : 'must be true or false';
    case 'Date': return text !== undefined && isDay(text) ? undefined : 'must be a day such as "2026-01-31"';
    case 'DateTime': return text !== undefined && isTime(text) ? undefined : 'must be a time such as "2026-01-31T10:00:00Z"';
    case 'ID': case 'Duration': case 'GeoPoint': case 'JSON': return `cannot have a default, as the type ${type}`;
    default: return value.kind === Kind.ENUM ? undefined : `must be a value of ${type}, without quotes`;
  }
}

/** What is wrong with a constant of a manifest that goes into a field of this type, which is no enum. */
export function wrongConstant(value: string | number | boolean, type: string): string | undefined {
  if (type === 'JSON') return typeof value === 'string' ? 'is JSON, and cannot be a text by itself' : undefined;
  if (type === 'GeoPoint') return 'is a GeoPoint, which cannot be written here';
  if (type === 'Duration') return typeof value === 'string' && /^P(?=\d|T\d)(\d+Y)?(\d+M)?(\d+W)?(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+S)?)?$/.test(value) ? undefined : 'must be a duration such as PT2H or P1DT12H';
  if (typeof value === 'string') return wrongDefault({ kind: Kind.STRING, value }, type === 'ID' ? 'String' : type);
  if (typeof value === 'boolean') return wrongDefault({ kind: Kind.BOOLEAN, value }, type === 'ID' ? 'String' : type);
  return wrongDefault({ kind: Number.isInteger(value) ? Kind.INT : Kind.FLOAT, value: String(value) }, type === 'ID' ? 'String' : type);
}

/** Whether a number keeps the digits that were written, once it is one of 64 bits. */
export function isKept(text: string): boolean {
  if (!Number.isFinite(Number(text))) return false;
  const digits = (number: string): string => number.replace(/e.*/i, '').replace(/\D/g, '').replace(/^0+|0+$/g, '');
  return digits(String(Number(text))) === digits(text);
}

export function isDay(text: string): boolean {
  if (!/^\d{4}-\d\d-\d\d$/.test(text) || text.startsWith('0000')) return false;
  const day = new Date(`${text}T00:00:00Z`);
  // JavaScript makes the 2nd of March of the 30th of February.
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(text);
}

function isTime(text: string): boolean {
  const [, day, clock] = /^(\d{4}-\d\d-\d\d)T(\d\d:\d\d(?::\d\d(?:\.\d{1,6})?)?)(?:Z|[+-](?:0\d|1[0-5]):[0-5]\d)$/.exec(text) ?? [];
  return day !== undefined && isDay(day) && !clock!.startsWith('24') && !Number.isNaN(Date.parse(text));
}
