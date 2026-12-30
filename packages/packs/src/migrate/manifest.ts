/**
 * Moves action manifests over. A value was a text, unless it began with a name of the
 * action; now it is a name, unless it is in quotes of its own.
 */
import { createdName, namesOfAction } from '@openfoundry/actions';
import type { ActionManifest } from '@openfoundry/actions';
import type { ActionType, FieldDefinition, ParsedSchema } from '@openfoundry/odl';
import { isMap, isScalar } from 'yaml';
import type { Document, Scalar, YAMLMap } from 'yaml';
import { lookAtPath } from '../rule-types.js';
import type { Say } from './index.js';
import { DIVIDES, divides } from './odl.js';
import { insertAfter, mapAt, mapsIn, scalarsOf, setText, takeOut, textAt } from './yaml.js';

type Names = ReturnType<typeof namesOfAction>[number];

const ROLE = String.raw`actor\.hasRole\(\s*(?:'[^'"\\]+'|"[^'"\\]+")\s*\)`;
const ONLY_ROLES = new RegExp(String.raw`^\s*${ROLE}(\s*\|\|\s*${ROLE})*\s*$`);

/** The roles that may run the action, if one precondition says nothing else; it is taken out. */
export function takeRoles(doc: Document): [string, readonly string[]][] {
  if (!isMap(doc.contents)) return [];
  const map = doc.contents as YAMLMap;
  const about = mapsIn(map.get('preconditions')).filter(({ map: rule }) => /hasRole/.test(textAt(rule, 'expr') ?? ''));
  const expr = about.length === 1 ? textAt(about[0]!.map, 'expr')! : '';
  const action = textAt(map, 'action');
  if (action === undefined || !ONLY_ROLES.test(expr)) return [];
  const rules = map.get('preconditions') as { items: unknown[]; delete(at: number): boolean };
  rules.delete(about[0]!.at);
  if (rules.items.length === 0) map.delete('preconditions');
  return [[action, [...new Set([...expr.matchAll(/hasRole\(\s*['"]([^'"]+)['"]/g)].map(([, role]) => role!))]]];
}

export function convertManifest(doc: Document, schema: ParsedSchema, sayOfFile: Say): void {
  if (!isMap(doc.contents)) return;
  const map = doc.contents as YAMLMap;
  const name = textAt(map, 'action');
  const action = schema.actionTypes.find((a) => a.name === name);
  const say: Say = (message) => sayOfFile(`${name}: ${message}`);

  for (const key of ['version', 'reversible', 'undo']) map.delete(key);
  if (textAt(mapAt(map, 'rollback') ?? map, 'onSideEffectFailure') === 'ROLLBACK_ALL') {
    say('ROLLBACK_ALL is gone: an event or webhook that cannot be sent no longer undoes the action. It is logged.');
  }
  map.delete('rollback');
  mapsIn(map.get('preconditions')).forEach(({ map: rule, at }) => { if (divides(textAt(rule, 'expr') ?? '')) say(`preconditions[${at}]: ${DIVIDES}`); });

  // Without a type there are no names to tell from texts; the loader says that it is missing.
  if (action) new Converter(doc, map, action, schema, say).convert();
}

class Converter {
  private readonly names: readonly Names[];
  private readonly parameters: ReadonlyMap<string, FieldDefinition>;
  private readonly created = new Set<string>();

  constructor(private readonly doc: Document, private readonly map: YAMLMap, action: ActionType, private readonly schema: ParsedSchema, private readonly say: Say) {
    this.parameters = new Map(action.fields.map((f) => [f.name, f]));
    // Of the effects only what they create matters for names.
    const effects = mapsIn(map.get('effects')).map(({ map: effect }) => {
      const objectType = textAt(effect, 'objectType');
      return textAt(effect, 'type') === 'createObject' && this.isObject(objectType) ? { type: 'createObject', objectType, properties: {} } : { type: 'other' };
    });
    this.names = namesOfAction({ action: action.name, preconditions: [], effects, sideEffects: [] } as unknown as ActionManifest, schema);
  }

  convert(): void {
    mapsIn(this.map.get('effects')).forEach(({ map, at }, i) => this.effect(map, this.names[i]!, `effects[${at}]`));
    mapsIn(this.map.get('sideEffects')).forEach(({ map, at }) => this.sideEffect(map, this.names.at(-1)!, `sideEffects[${at}]`));
  }

  private isObject(name: string | undefined): boolean {
    return this.schema.objectTypes.some((t) => t.name === name);
  }

  private effect(map: YAMLMap, names: Names, at: string): void {
    const say: Say = (message) => this.say(`${at}: ${message}`);
    const type = textAt(map, 'type');
    takeOut(map, ['permission', 'discloses', ...(type === 'deleteLink' ? ['condition'] : [])], say);
    if (divides(textAt(map, 'condition') ?? '')) say(DIVIDES);

    switch (type) {
      case 'updateObject': {
        const target = textAt(map, 'target') ?? '';
        const typeName = this.lookAt(target, names)?.type;
        if (target.includes('.')) {
          insertAfter(this.doc, map, 'target', 'permission', 'none');
          say(`No permission was asked for on ${target}, which this changes, so it says "permission: none". Name one that the caller needs, if you can.`);
        }
        for (const { key, node } of scalarsOf(mapAt(map, 'set'))) {
          this.value(node, this.typeOf(typeName, key), names, say, key);
          const parameter = this.parameters.get(/^(?:params\.)?(\w+)(?:\.id)?$/.exec(String(node.value))?.[1] ?? '');
          if (parameter && !parameter.type.nonNull) {
            say(`"${key}"${typeName === undefined ? '' : ` of ${typeName}`} was emptied if ${String(node.value)} was left out, and now stays as it is. Only an explicit null empties it.`);
          }
        }
        break;
      }
      case 'createObject': case 'createLink': {
        const typeName = textAt(map, type === 'createObject' ? 'objectType' : 'linkType');
        for (const { key, node } of scalarsOf(mapAt(map, 'properties'))) this.value(node, this.typeOf(typeName, key), names, say, type === 'createObject' ? key : undefined);
        if (type === 'createObject' && typeName !== undefined) this.created.add(createdName(typeName));
        break;
      }
      case 'deleteLink': {
        const filter = mapAt(map, 'filter');
        filter?.delete('active');
        const link = this.schema.linkTypes.find((t) => t.name === textAt(map, 'linkType'));
        if (filter && link && filter.has('from') !== filter.has('to')) {
          insertAfter(this.doc, map, 'linkType', 'permission', 'none');
          say(`No permission was asked for on the ${filter.has('from') ? link.to : link.from} at the other end, so it says "permission: none". Name one that the caller needs, if you can.`);
        }
        break;
      }
      case 'recordConsent': this.consent(map, say);
      // Any other is for the loader to refuse.
    }
  }

  private consent(map: YAMLMap, say: Say): void {
    for (const [key, value] of [['purpose', 'DIRECT_CARE'], ['decision', 'GRANT']] as const) {
      if (map.has(key)) continue;
      insertAfter(this.doc, map, 'subject', key, value);
      say(`"${key}" was left out, which counted as ${value}, so that is written. Check that it is what the person said.`);
    }
    const evidence: unknown = map.get('evidence', true);
    if (evidence === undefined) return;
    if (!isScalar(evidence) || typeof evidence.value !== 'string') {
      map.delete('evidence');
      say('"evidence" was no text, so it was not stored, and is taken out.');
    } else if (isQuoted(evidence.value)) say('The evidence was stored with its quotes, and is stored without them now.');
    else setText(evidence, `'${evidence.value}'`);
  }

  private sideEffect(map: YAMLMap, names: Names, at: string): void {
    const say: Say = (message) => this.say(`${at}: ${message}`);
    takeOut(map, ['object', 'discloses'], say);
    const objects = [
      ...[...this.parameters.values()].filter(({ type }) => type.nonNull && !type.isList && this.isObject(type.name)).map((f) => f.name), ...this.created,
    ];
    if (objects.length === 1) insertAfter(this.doc, map, 'type', 'object', objects[0]);
    else say(`It needs "object", which it is about. ${objects.length === 0 ? 'The action has no object that is always there.' : `It can be: ${objects.join(', ')}.`}`);

    const retries: unknown = map.get('retries');
    if (typeof retries === 'number' && retries !== 3) say(`It was tried ${retries} times. Everything is tried three times now.`);
    map.delete('retries');
    map.delete('retryDelay');

    const config = mapAt(map, 'config');
    if (!config) return;
    if (textAt(map, 'type') === 'event') {
      for (const { node } of scalarsOf(mapAt(config, 'data'))) this.value(node, undefined, names, say);
      return;
    }
    const method = textAt(config, 'method');
    if (method !== undefined && method.toUpperCase() !== 'POST') say(`The method was always POST, and not ${method}.`);
    config.delete('method');
    if (!config.has('body')) {
      say('Without a "body", everything that the action had read was sent. Say what the receiver needs.');
      return;
    }
    for (const { node } of scalarsOf(mapAt(config, 'body'))) this.value(node, undefined, names, say);
    const url = textAt(config, 'url') ?? '';
    const setting = /\$\{\w+\}/.exec(url)?.[0];
    say(`The receiver was sent the text of the manifest, such as "patient.id", and gets the values now.${setting === undefined ? '' : ` ${setting} was not filled in either, so nothing arrived until now.`} Check that it may have them.`);
  }

  /** The type of a field, or "?" if there is no such field: that is for the loader to say. */
  private typeOf(typeName: string | undefined, field: string): string {
    return [...this.schema.objectTypes, ...this.schema.linkTypes].find((t) => t.name === typeName)?.fields.find((f) => f.name === field)?.type.name ?? '?';
  }

  /** What a path leads to: an object of a type, or anything else. Undefined if it leads nowhere. */
  private lookAt(path: string, names: Names): { type?: string; isReference?: boolean } | undefined {
    if (!/^\w+(\.\w+)*$/.test(path) || !Object.hasOwn(names, path.split('.')[0]!)) return undefined;
    let wrong = false;
    const known = lookAtPath(this.schema, names, path, () => { wrong = true; });
    if (wrong) return undefined;
    return known.is === 'object' || known.is === 'reference' ? { type: known.name, isReference: known.is === 'reference' } : {};
  }

  /**
   * Writes a value so that it means what it did. `type` is that of its field; an event can hold
   * anything. `inObject` is the name of the field if it is one of an object.
   */
  private value(node: Scalar, type: string | undefined, names: Names, say: Say, inObject?: string): void {
    const given = node.value;
    if (typeof given !== 'string') {
      if (type === undefined) return;
      if (given === null) say('A null stored the text "null", and empties the field now. Write "\'null\'" if the text was meant.');
      // It was a text before anything looked at it. Elsewhere that was refused, and works now.
      else if (type === 'String' || type === 'ID') setText(node, `'${String(given)}'`);
      else if (inObject !== undefined && ['Int', 'Float', 'Boolean'].includes(type)) {
        say(`"${inObject}" was given the text "${String(given)}", which ${type === 'Int' ? 'an' : 'a'} ${type} refuses, so the action always failed. It works now: check that it is meant.`);
      }
      return;
    }
    if (isQuoted(given)) return;
    const [first = ''] = given.split('.');
    const parameter = this.parameters.get(first);
    if (!Object.hasOwn(names, first) && !parameter) {
      if (/^\w+(\.\w+)+$/.test(given)) say(`"${given}" is no name here, so this text itself was stored or sent. If that was meant, write "'${given}'".`);
      else setText(node, `'${given}'`);
      return;
    }
    if (parameter && first === given && !this.isObject(parameter.type.name)) return setText(node, `params.${given}`);

    const isObject = this.isObject(type);
    const [, whole, id] = /^(.*)\.(_?id)$/.exec(given) ?? [];
    const named = whole === undefined ? undefined : this.lookAt(whole, names);
    if (named?.type !== undefined) {
      // Of a reference there was only a text, and a new object did not have its ID by this name.
      const isNew = id === 'id' && this.created.has(whole!);
      if (named.isReference || isNew) say(`${given} was empty, and is the ID of ${isNew ? 'the new' : 'that'} object now. Check that it is meant, and may be known.`);
      const now = isObject && named.type === type ? whole! : `${whole}.id`;
      if (now !== given) setText(node, now);
    } else if (!isObject && this.lookAt(given, names)?.type !== undefined) setText(node, `${given}.id`);
  }
}

const isQuoted = (text: string): boolean => text.length > 1 && text.startsWith("'") && text.endsWith("'");
