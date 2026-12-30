/**
 * Whether what an action does can work: that every path leads to something, that a value
 * goes into the field that it is for, and that new objects and links have what they
 * need. Whether an optional value is there is only known when the action runs.
 */
import { WEBHOOK_SETTING, createdName, namesOfAction } from '@openfoundry/actions';
import type { ActionEffect, ActionManifest, DeleteLinkEffect, SideEffect, Value } from '@openfoundry/actions';
import type { RuleType } from '@openfoundry/engine';
import { accessTypeName } from '@openfoundry/odl';
import type { FieldDefinition, ParsedSchema } from '@openfoundry/odl';
import { checkDisclosures } from './disclosures.js';
import { wrongConstant } from './fields.js';
import { describe, lookAtPath } from './rule-types.js';
import type { Known } from './rule-types.js';
import type { CompiledPacks, FieldPermissions } from './types.js';

export interface ManifestProblem {
  /** Where it is in the manifest. */
  at: (string | number)[];
  message: string;
}

/** What else the packs say that a manifest depends on. */
export interface PacksSay {
  permissions: readonly FieldPermissions[];
  /** The permissions that somebody can have on each type, as the permission rules name both. */
  access: ReadonlyMap<string, { has(name: string): boolean; keys(): Iterable<string> }>;
  consent: Pick<CompiledPacks, 'dataSubjects' | 'consentPurposes'>;
}

type Names = Readonly<Record<string, RuleType>>;
type At = ManifestProblem['at'];

/** The effects must name types that exist. */
export function checkManifest(schema: ParsedSchema, manifest: ActionManifest, { permissions, access, consent }: PacksSay): ManifestProblem[] {
  const checker = new ManifestChecker(schema, manifest, access, consent);
  manifest.effects.forEach((effect, i) => checker.effect(effect, i));
  manifest.sideEffects.forEach((effect, i) => checker.sideEffect(effect, ['sideEffects', i]));
  return [...checker.problems, ...checkDisclosures(schema, manifest, permissions, namesOfAction(manifest, schema))];
}

class ManifestChecker {
  readonly problems: ManifestProblem[] = [];
  private readonly parameters: readonly FieldDefinition[];
  /** What can be named before each effect, and after the last. */
  private readonly names: readonly Names[];
  /** The objects that effects have made so far. */
  private readonly created = new Set<string>();

  constructor(private readonly schema: ParsedSchema, manifest: ActionManifest, private readonly access: PacksSay['access'], private readonly consent: PacksSay['consent']) {
    this.parameters = schema.actionTypes.find((a) => a.name === manifest.action)!.fields;
    this.names = namesOfAction(manifest, schema);
  }

  effect(effect: ActionEffect, i: number): void {
    const names = this.names[i]!;
    const at: At = ['effects', i];
    switch (effect.type) {
      case 'updateObject': {
        const target = this.target(effect.target, names, [...at, 'target']);
        if (!target) break;
        this.fields(target, effect.set, names, [...at, 'set'], true);
        if (effect.target.includes('.')) {
          this.permission(target, effect.permission, at, 'target', `Nobody gives ${effect.target} to the action, so say what the caller needs on the ${target} to change it`);
        } else if (effect.permission !== undefined) {
          this.report([...at, 'permission'], `"permission" is for a target that a path leads to. What the caller needs on ${effect.target} is said where it comes from.`);
        }
        break;
      }
      case 'createObject':
        this.fields(effect.objectType, effect.properties, names, [...at, 'properties'], false);
        this.needs(effect.objectType, effect.properties, at);
        this.create(effect.objectType, [...at, 'objectType']);
        break;
      case 'createLink':
        this.ends(effect.linkType, effect, names, at);
        this.fields(effect.linkType, effect.properties ?? {}, names, [...at, 'properties'], false);
        this.needs(effect.linkType, effect.properties ?? {}, at);
        break;
      case 'deleteLink':
        this.ends(effect.linkType, effect.filter, names, [...at, 'filter']);
        this.otherEnd(effect, at);
        break;
      case 'recordConsent':
        this.subject(effect.subject, names, [...at, 'subject']);
        if (!this.consent.consentPurposes.includes(effect.purpose)) {
          this.report([...at, 'purpose'], `The packs name no purpose "${effect.purpose}". They name: ${this.consent.consentPurposes.join(', ') || 'none'}.`);
        }
        if (effect.evidence !== undefined) this.value(effect.evidence, 'evidence', 'String', names, [...at, 'evidence']);
    }
  }

  sideEffect(effect: SideEffect, at: At): void {
    const names = this.names.at(-1)!;
    const { object } = effect;
    const parameter = this.parameters.find((p) => p.name === object);
    if (!this.created.has(object) && !(parameter && !parameter.type.isList && this.isObject(parameter.type.name))) {
      this.report([...at, 'object'], `"${object}" must be one object: a parameter of the action, or an object that it creates.`);
    } else if (parameter && !parameter.type.nonNull && !this.created.has(object)) {
      this.report([...at, 'object'], `The parameter "${object}" can be left out, so nobody would know what this is about. Name one that is required.`);
    }

    // The gateway tells subscribers of these.
    if (effect.type === 'event' && /^openfoundry\./i.test(effect.config.type)) {
      this.report([...at, 'config', 'type'], 'Events whose type begin with "openfoundry." are those of the platform. Use a name of your own.');
    }

    const said = effect.type === 'event' ? ['data', effect.config.data ?? {}] as const : ['body', effect.config.body] as const;
    for (const [key, value] of Object.entries(said[1])) this.said(value, names, [...at, 'config', said[0], key]);
    if (effect.type === 'event') return;
    const { url, headers = {} } = effect.config;
    this.settings(url, [...at, 'config', 'url']);
    // A setting at the beginning is the whole address of a server.
    const filled = url.replace(/^\$\{[^}]*\}/, 'https://example.org').replace(/\$\{[^}]*\}/g, 'x');
    if (filled.includes('${') || !/^https?:\/\//.test(filled) || !URL.canParse(filled)) {
      this.report([...at, 'config', 'url'], `"${url}" is no address, such as https://example.org/in or \${EPR_WEBHOOK_URL}.`);
    }
    for (const [name, text] of Object.entries(headers)) this.settings(text, [...at, 'config', 'headers', name]);
  }

  private report(at: At, message: string): void {
    this.problems.push({ at, message });
  }

  private isObject(name: string): boolean {
    return this.schema.objectTypes.some((t) => t.name === name);
  }

  private fieldsOf(typeName: string): readonly FieldDefinition[] {
    return [...this.schema.objectTypes, ...this.schema.linkTypes].find((t) => t.name === typeName)!.fields;
  }

  /** What a path leads to, or undefined if that has been reported. */
  private look(path: string, names: Names, at: At): Known | undefined {
    const before = this.problems.length;
    const [first = ''] = path.split('.');
    if (!/^\w+(\.\w+)*$/.test(path) || !Object.hasOwn(names, first)) {
      this.report(at, `"${path}" is not a name here. For a text write "'${path}'".`);
      return undefined;
    }
    const known = lookAtPath(this.schema, names, path, (message) => this.report(at, message));
    return this.problems.length > before ? undefined : known;
  }

  /** The type of the object that is updated. */
  private target(path: string, names: Names, at: At): string | undefined {
    const [first = ''] = path.split('.');
    if (!/^\w+(\.\w+)*$/.test(path) || !Object.hasOwn(names, first)) {
      this.report(at, `"${path}" must be the name of an object of this action, or a path along its links.`);
      return undefined;
    }
    const known = this.look(path, names, at);
    if (known?.is === 'object') return known.name;
    if (known) this.report(at, known.is === 'reference' ? `Nothing but the ID of ${path} is known, so it cannot be updated. Make it a parameter, or a link.` : `${path} is ${describe(known)}, and no object.`);
    return undefined;
  }

  /** What the caller needs on an object that nobody gave to the action. */
  private permission(typeName: string, given: string | undefined, at: At, about: string | undefined, why: string): void {
    const type = accessTypeName(typeName);
    const known = this.access.get(type);
    const has = [...known?.keys() ?? []].join(', ');
    if (given === undefined) this.report(about === undefined ? at : [...at, about], `${why}: permission: "...", or none. Its rules have: ${has}.`);
    else if (given !== 'none' && !known?.has(given)) this.report([...at, 'permission'], `The rules of "${type}" have no permission "${given}". They have: ${has}.`);
  }

  /** The objects at the end of links that an effect deletes, if it does not name that end. */
  private otherEnd({ linkType, filter, permission }: DeleteLinkEffect, at: At): void {
    if (filter.from !== undefined && filter.to !== undefined) {
      if (permission !== undefined) this.report([...at, 'permission'], '"permission" is for the objects at an end that is not named, and here both ends are named.');
      return;
    }
    const type = this.schema.linkTypes.find((t) => t.name === linkType)!;
    const other = filter.from === undefined ? type.from : type.to;
    this.permission(other, permission, at, undefined, `This changes every ${other} at the other end, so say what the caller needs on each`);
  }

  /** Whose consent is recorded. */
  private subject(name: string, names: Names, at: At): void {
    if (!this.created.has(name)) {
      this.report(at, 'An action can only record the consent of somebody that an earlier effect creates. For everybody else, use the consent API.');
      return;
    }
    const known = names[name]!;
    if ('name' in known && !this.consent.dataSubjects.has(known.name)) {
      this.report(at, `${name} is ${a(known.name)}, and nobody asks for the consent of one. Name the type under "dataSubjects" in pack.yaml.`);
    }
  }

  private ends(linkType: string, ends: { from?: string; to?: string }, names: Names, at: At): void {
    const type = this.schema.linkTypes.find((t) => t.name === linkType)!;
    for (const end of ['from', 'to'] as const) {
      const name = ends[end];
      if (name === undefined) continue;
      const known = /^\w+$/.test(name) && Object.hasOwn(names, name) ? lookAtPath(this.schema, names, name, () => {}) : undefined;
      if (known?.is !== 'object') this.report([...at, end], `"${name}" must be a parameter or an object that the action creates.`);
      else if (known.name !== type[end]) this.report([...at, end], `${linkType} is ${end} a ${type[end]}, and ${name} is a ${known.name}.`);
    }
  }

  private create(objectType: string, at: At): void {
    const name = createdName(objectType);
    const other = this.created.has(name) ? 'another object that the action creates is' : Object.hasOwn(this.names[0]!, name) ? 'a parameter is' : undefined;
    if (other) this.report(at, `The new ${objectType} would be called "${name}", as ${other}.`);
    this.created.add(name);
  }

  private needs(typeName: string, given: Record<string, Value>, at: At): void {
    const missing = this.fieldsOf(typeName).filter(({ name, type, directives }) => (
      type.nonNull && !Object.hasOwn(given, name) && !directives.some((d) => ['primary', 'link', 'computed', 'default'].includes(d.kind))
    ));
    if (missing.length > 0) this.report(at, `A new ${typeName} needs ${missing.map((f) => `"${f.name}"`).join(', ')}.`);
  }

  private fields(typeName: string, values: Record<string, Value>, names: Names, at: At, update: boolean): void {
    for (const [name, value] of Object.entries(values)) {
      const field = this.fieldsOf(typeName).find((f) => f.name === name);
      const wrong = field ? cannotBeSet(field, update) : `The type ${typeName} has no field "${name}".`;
      if (wrong) this.report([...at, name], wrong);
      else if (value === null && field!.type.nonNull) this.report([...at, name], `"${name}" must have a value.`);
      else this.value(value, name, field!.type.name, names, [...at, name]);
    }
  }

  /** `name` is what the value is for, and `type` its type. */
  private value(value: Value, name: string, type: string, names: Names, at: At): void {
    if (value === null) return;
    const text = textOf(value);
    if (typeof value !== 'string' || text !== undefined) {
      const wrong = this.wrongText(text) ?? this.wrongConstant(text ?? value, name, type);
      if (wrong) this.report(at, wrong);
      return;
    }
    const known = this.look(value, names, at);
    if (!known) return;
    const isObject = this.isObject(type);
    if (['object', 'reference'].includes(known.is) && 'name' in known && isObject && known.name === type) return;
    if (!isObject && this.wrongAnywhere(known, value, at)) return;
    if (!isObject && goesInto(known, type)) return;
    const [whole] = value.split(/\.id$/);
    const hint = isObject && value.endsWith('.id') ? `: write ${whole}` : '';
    this.report(at, `"${name}" is ${a(type)}, and ${value} ${known.is === 'object' || known.is === 'reference' ? a(known.name) : describe(known)}${hint}.`);
  }

  private wrongConstant(value: string | number | boolean, name: string, type: string): string | undefined {
    const values = this.schema.enums.find((e) => e.name === type)?.values.map((v) => v.name);
    if (values) return values.includes(String(value)) ? undefined : `"${value}" is not a value of ${type}. It has: ${values.join(', ')}.`;
    if (this.isObject(type)) return `"${name}" is ${a(type)}: name an object of the action.`;
    const wrong = wrongConstant(value, type);
    return wrong && `"${name}" ${wrong}.`;
  }

  /** In an event or the body of a webhook, which can hold whatever JSON can. */
  private said(value: Value, names: Names, at: At): void {
    if (typeof value !== 'string') return;
    const text = textOf(value);
    if (text !== undefined) {
      const wrong = this.wrongText(text);
      if (wrong) this.report(at, wrong);
      return;
    }
    const known = this.look(value, names, at);
    if (known) this.wrongAnywhere(known, value, at);
  }

  private wrongText(text: string | undefined): string | undefined {
    return text?.includes('${') ? 'Settings are filled in only in the "url" and "headers" of a webhook.' : undefined;
  }

  /** Whole objects are for fields that refer to one. Reports it. */
  private wrongAnywhere(known: Known, path: string, at: At): boolean {
    if (known.is === 'object' || known.is === 'reference') this.report(at, `${path} is an object: write ${path}.id for its ID.`);
    else if (known.is === 'group') this.report(at, `${path} is an object: name one of its fields.`);
    else if (known.is === 'list' && known.of.some((k) => k.is === 'object' || k.is === 'reference')) this.report(at, `${path} is a list of objects, which cannot be a value.`);
    else return false;
    return true;
  }

  private settings(text: string, at: At): void {
    for (const name of settingsIn(text)) {
      if (!WEBHOOK_SETTING.test(name)) this.report(at, `A pack cannot read the setting "${name}"; its name must contain WEBHOOK, and only capital letters, digits and _.`);
    }
  }
}

const settingsIn = (text: string): string[] => [...text.matchAll(/\$\{([^}]*)\}/g)].map(([, name = '']) => name);

/** The settings of the gateway that the webhooks of a manifest name, and where. */
export function settingsOf({ sideEffects }: ActionManifest): { name: string; at: At }[] {
  return sideEffects.flatMap(({ type, config }, i) => (type !== 'webhook' ? [] : [
    ...settingsIn(config.url).map((name) => ({ name, at: ['sideEffects', i, 'config', 'url'] })),
    ...Object.entries(config.headers ?? {}).flatMap(([key, text]) => settingsIn(text).map((name) => ({ name, at: ['sideEffects', i, 'config', 'headers', key] }))),
  ]));
}

const a = (type: string): string => `${/^[AEIO]/.test(type) ? 'an' : 'a'} ${type}`;

/** A text in quotes, without them. */
const textOf = (value: Value): string | undefined => (typeof value === 'string' && /^'.*'$/s.test(value) && value.length > 1 ? value.slice(1, -1) : undefined);

function cannotBeSet({ name, directives }: FieldDefinition, update: boolean): string | undefined {
  const has = (kind: string): boolean => directives.some((d) => d.kind === kind);
  if (has('primary')) return `"${name}" is given by the platform.`;
  if (has('link')) return `"${name}" is a link: write an effect of the type createLink.`;
  if (has('computed')) return `"${name}" is a count, and not stored.`;
  if (has('readonly')) return `"${name}" is @readonly, so only seeds and imports can set it.`;
  return update && has('immutable') ? `"${name}" is @immutable, so it cannot change.` : undefined;
}

/** What else than its own type a field can hold. Text goes in no field that has a form. */
const ALSO: Readonly<Record<string, readonly string[]>> = {
  String: ['ID', 'URI'], ID: ['String'], Float: ['Int'], JSON: ['Int', 'Float', 'Boolean'],
};

/** What JSON holds is only known when the action runs, and is checked then. */
function goesInto(known: Known, type: string): boolean {
  if (known.is === 'JSON' || known.is === 'anything') return true;
  if (known.is === 'point') return type === 'GeoPoint' || type === 'JSON';
  if (known.is === 'list') return type === 'JSON';
  if (known.is === 'enum') return known.name === type || type === 'String';
  return known.is === 'scalar' && (known.name === type || (ALSO[type]?.includes(known.name) ?? false));
}
