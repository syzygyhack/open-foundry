/**
 * Reads the YAML files of a pack, strictly.
 *
 * What a file may contain is said by the published JSON Schemas in `schemas/`, and
 * nowhere else, so that an editor and the gateway agree. Every problem is reported,
 * with its line.
 */

import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ErrorObject, ValidateFunction } from 'ajv/dist/2020.js';
import { LineCounter, isMap, isNode, isScalar, isSeq, parseDocument, visit } from 'yaml';
import type { Document, Node } from 'yaml';
import { isKept } from './fields.js';
import type { Problem } from './problems.js';

/** The files that have a schema of their own. */
export type Kind = 'pack' | 'action' | 'field-permissions' | 'seeds' | 'connector';

/** The version of the pack language that this platform reads. */
export const FORMAT = 1;

const ajv = new Ajv2020({ allErrors: true, verbose: true, strict: true, allowUnionTypes: true, discriminator: true });
const validators = new Map<Kind, ValidateFunction>();

function validatorOf(kind: Kind): ValidateFunction {
  let validate = validators.get(kind);
  if (!validate) {
    validate = ajv.compile(JSON.parse(readFileSync(new URL(`../schemas/${kind}.schema.json`, import.meta.url), 'utf-8')) as object);
    validators.set(kind, validate);
  }
  return validate;
}

type Path = (string | number)[];

export interface Content<T> {
  value: T;
  /** The line of what stands at a path, or of its key. */
  lineOf(path: Path, ofKey?: boolean): number | undefined;
  /** In pack.yaml: how much `odl migrate` left to the author, who has not deleted the list. */
  unsettled?: { points: number; line: number | undefined };
}

/** The content of a file, or undefined if anything in it is wrong. */
export function readYaml<T = unknown>(kind: Kind, file: string, text: string, problems: Problem[]): Content<T> | undefined {
  const before = problems.length;
  const lines = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lines, prettyErrors: false });
  const lineAt = (offset: number | undefined) => (offset === undefined ? undefined : lines.linePos(offset).line);
  const report = (offset: number | undefined, message: string): void => {
    const line = lineAt(offset);
    problems.push({ file, ...(line === undefined ? {} : { line }), message });
  };

  for (const issue of [...doc.errors, ...doc.warnings]) {
    report(issue.pos[0], issue.code === 'MULTIPLE_DOCS' ? 'A file holds one document; remove the "---".' : issue.message);
  }

  /** A tag makes something else of a value, such as a date, and none is needed for what a pack can hold. */
  const checkTag = ({ tag, range }: Node): void => {
    if (tag) report(range?.[0], `The tag "${tag.replace('tag:yaml.org,2002:', '!!')}" is not allowed. Write the value without it, a text in quotes.`);
  };
  visit(doc, {
    Collection: (_key, node) => checkTag(node),
    Alias: (_key, node) => report(node.range?.[0], `The alias "*${node.source}" is not allowed; write the value out.`),
    Scalar: (_key, node) => {
      checkTag(node);
      const { value, source, range } = node;
      if (typeof value === 'number' && !isKept(source ?? '')) report(range?.[0], `The number ${source} cannot be kept exactly. Write it as a decimal number with fewer digits, or as a text in quotes.`);
    },
    // It would become another text: the role 01 would be "1".
    Pair: (_key, { key }) => {
      const offset = isNode(key) ? key.range?.[0] : undefined;
      if (!isScalar(key)) report(offset, 'A key must be a text, not a list or a group of keys.');
      else if (typeof key.value !== 'string') report(offset, `The key ${key.source || 'that is empty'} is not a text to YAML; write it in quotes.`);
    },
  });
  if (problems.length > before) return undefined;

  if (kind === 'pack' && isMap(doc.contents)) {
    const format = doc.get('format');
    if (format === undefined) {
      report(undefined, `"format: ${FORMAT}" is missing: this is a pack for v0.4. Move it over with "odl migrate"; see docs/migrating-packs.md.`);
      return undefined;
    }
    if (typeof format === 'number' && format !== FORMAT) {
      report(offsetOf(doc, ['format']), `This pack is written in format ${format}, and this version of Open Foundry reads format ${FORMAT}.`);
      return undefined;
    }
  }

  let unsettled: Content<T>['unsettled'];
  if (kind === 'pack' && doc.has('unsettled')) {
    const list: unknown = doc.get('unsettled');
    unsettled = { points: isSeq(list) ? list.items.length : 1, line: lineAt(offsetOf(doc, ['unsettled'], true)) };
    doc.delete('unsettled');
  }

  const value: unknown = doc.toJS();
  const validate = validatorOf(kind);
  if (validate(value)) return { value: value as T, lineOf: (path, ofKey) => lineAt(offsetOf(doc, path, ofKey)), ...(unsettled ? { unsettled } : {}) };
  const found = validate.errors!
    .filter((error) => !SUMMARIES.has(error.keyword))
    .map((error) => ({ offset: offsetOf(doc, pathOf(error, value), isAboutKey(error)), message: messageOf(error, value) }))
    .sort((a, b) => (a.offset ?? 0) - (b.offset ?? 0));
  for (const { offset, message } of found) report(offset, message);
  return undefined;
}

/** Keywords that only repeat what another error of the same place says. */
const SUMMARIES = new Set(['propertyNames']);

/** Whether the problem is the name of a key, not what it holds. */
const isAboutKey = (error: ErrorObject): boolean => error.keyword === 'additionalProperties' || error.propertyName !== undefined;

/** Where the error is, as keys and indexes. */
function pathOf(error: ErrorObject, root: unknown): Path {
  const path: Path = [];
  let at = root;
  for (const part of error.instancePath.split('/').slice(1)) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    const step = Array.isArray(at) ? Number(key) : key;
    path.push(step);
    at = (at as Record<string | number, unknown>)[step];
  }
  if (error.keyword === 'additionalProperties') path.push((error.params as { additionalProperty: string }).additionalProperty);
  else if (error.propertyName !== undefined) path.push(error.propertyName);
  else if (error.keyword === 'discriminator' && Object.hasOwn(at as object, 'type')) path.push('type');
  return path;
}

/** Where a value starts in the text, or its key. */
function offsetOf(doc: Document, path: Path, ofKey = false): number | undefined {
  if (path.length === 0) return isNode(doc.contents) ? doc.contents.range?.[0] : undefined;
  if (ofKey) {
    const parent = doc.getIn(path.slice(0, -1), true) ?? doc.contents;
    const pair = isMap(parent) ? parent.items.find(({ key }) => String(isScalar(key) ? key.value : key) === path.at(-1)) : undefined;
    return (pair?.key as Node | undefined)?.range?.[0];
  }
  const node = doc.getIn(path, true);
  return isNode(node) ? node.range?.[0] : undefined;
}

const TYPES: Record<string, string> = {
  string: 'text', object: 'a group of keys', array: 'a list', boolean: 'true or false', integer: 'a whole number', number: 'a number', null: 'nothing',
};

function typesOf(types: string | string[]): string {
  const names = [types].flat().map((type) => TYPES[type]!);
  return names.length === 1 ? names[0]! : `${names.slice(0, -1).join(', ')} or ${names.at(-1)}`;
}

function messageOf(error: ErrorObject, root: unknown): string {
  const path = pathOf(error, root);
  const name = path.length === 0 ? 'The file' : `"${path.map((part, i) => (typeof part === 'number' ? `[${part}]` : i ? `.${part}` : part)).join('')}"`;
  const schema = error.parentSchema as { description?: string } | undefined;
  switch (error.keyword) {
    case 'additionalProperties': return `${name} is not known here.${known(schema)}`;
    case 'required': return `${name} needs "${(error.params as { missingProperty: string }).missingProperty}".`;
    case 'dependentRequired': {
      const { missingProperty } = error.params as { missingProperty: string };
      const { properties } = error.parentSchema as { properties?: Record<string, { description?: string }> };
      return `${name} needs "${missingProperty}", ${properties?.[missingProperty]?.description}.`;
    }
    case 'type': return `${name} must be ${typesOf((error.params as { type: string | string[] }).type)}.`;
    case 'minLength': return `${name} must not be empty.`;
    case 'discriminator': {
      const choices = (error.parentSchema as { oneOf: { $ref: string }[] }).oneOf.map(({ $ref }) => $ref.split('/').at(-1));
      return path.at(-1) === 'type' ? `${name} must be one of: ${choices.join(', ')}.` : `${name} needs "type", one of: ${choices.join(', ')}.`;
    }
    case 'enum': return `${name} must be one of: ${(error.params as { allowedValues: unknown[] }).allowedValues.join(', ')}.`;
    case 'const': return `${name} must be ${JSON.stringify((error.params as { allowedValue: unknown }).allowedValue)}.`;
    case 'pattern': return `${name} ${schema?.description ?? error.message}.`;
    case 'minItems': case 'minProperties': return `${name} must not be empty; leave it out.`;
    case 'uniqueItems': return `${name} names the same thing twice.`;
    default: return `${name} ${error.message}.`;
  }
}

function known(schema: object | undefined): string {
  const names = Object.keys((schema as { properties?: object } | undefined)?.properties ?? {});
  return names.length ? ` Known: ${names.join(', ')}.` : '';
}
