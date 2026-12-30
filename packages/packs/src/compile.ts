/**
 * Compiles packs: from their files to one checked whole.
 *
 * In three stages: the files by themselves, what they say about each other, and what
 * it means. A stage reports everything it finds, and the next one starts only when
 * there is nothing to report, so that one mistake is not reported three times.
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { packRules } from '@openfoundry/actions';
import type { ActionManifest } from '@openfoundry/actions';
import { InvalidRulesError, readRules } from '@openfoundry/cel-evaluator';
import type { Tree } from '@openfoundry/cel-evaluator';
import { AccessRuleError, accessTypeName, parseAccessRules, parseOdl, validateSchema } from '@openfoundry/odl';
import type { AccessRules, ParsedSchema } from '@openfoundry/odl';
import { accessOf } from './access.js';
import { sentBy } from './disclosures.js';
import type { PackSource } from './find.js';
import { SCALARS, checkNames } from './names.js';
import { readOdl } from './odl.js';
import type { Definition, OdlFile } from './odl.js';
import { HEADER, readPermissionRules, writeRuleType } from './permissions.js';
import type { RuleType } from './permissions.js';
import { PackError } from './problems.js';
import type { Problem } from './problems.js';
import { readYaml } from './read.js';
import type { Content, Kind } from './read.js';
import { relationsOf } from './relations.js';
import { checkRule } from './rule-types.js';
import { resolveSeeds } from './seeds.js';
import { checkDespiteRefusal, checkLinkType, checkShowWithheld, checkSubjectPermissions } from './subjects.js';
import type { ActionAccess, CompiledPack, CompiledPacks, FieldPermissions, PackYaml, RelationSource, SeedLink, SeedManifest, SeedObject } from './types.js';
import { checkManifest, settingsOf } from './values.js';

interface SourceFile<T> {
  /** As problems name it: the pack, then the path in it. */
  file: string;
  text: string;
  content: T;
}

interface Pack {
  yaml: Content<PackYaml>;
  file: string;
  dir: string;
  odl: SourceFile<OdlFile>[];
  actions: SourceFile<Content<ActionYaml>>[];
  permissions: SourceFile<RuleType[]>[];
  fieldPermissions: SourceFile<Content<FieldPermissionsYaml[]>>[];
  seeds: SourceFile<Content<{ objects?: SeedObject[]; links?: SeedLink[] }>>[];
  connectors: SourceFile<Content<{ connector: string }>>[];
}

type ActionYaml = Partial<ActionManifest> & { action: string };

type FieldPermissionsYaml = Partial<FieldPermissions> & { objectType: string; hidden?: string[] };

/** A definition, and where it is. */
interface Owned extends Definition {
  pack: Pack;
  file: string;
  /** Defined again elsewhere, so that nobody can say whose it is. */
  twice?: true;
}

/** Throws a PackError with everything that is wrong. */
export function compilePacks(sources: readonly PackSource[]): CompiledPacks {
  const packs = stage((problems) => sources.map((source) => readPack(source, problems)));

  const { owners, manifests, schema, seeds, access, relations, permissions, consent } = stage((problems) => {
    checkIdentity(packs, problems);
    const defined = collectDefinitions(packs, problems);
    checkNames([...defined.values()], problems);
    checkUses(packs, defined, problems);
    const merged = mergeSchemas(packs);
    const parsed = readManifests(packs, defined, problems);
    const access = checkAccess(packs, defined, merged, problems);
    checkSubjects(packs, defined, merged, problems);
    checkFieldPermissions(packs, defined, merged, problems);
    const seeds = checkSeeds(packs, defined, merged, problems);
    return { owners: defined, manifests: parsed, schema: merged, seeds, ...access, consent: consentOf(packs) };
  });

  const rules = stage((problems) => {
    for (const { message, typeName, fieldName } of validateSchema(schema).errors) {
      const owner = owners.get(typeName ?? '');
      report(problems, owner?.file ?? 'packs', owner?.fields.get(fieldName ?? '') ?? owner?.line, message);
    }
    if (problems.length > 0) return [];
    for (const pack of packs) {
      const known = { permissions: fieldPermissionsOf(packs), access: permissions, consent: consentOf(packs.filter((other) => canUse(pack, other))) };
      for (const { file, content: { value: { action }, lineOf } } of pack.actions) {
        for (const { at, message } of checkManifest(schema, manifests.get(action)!, known)) report(problems, file, lineOf(at), message);
      }
    }
    checkSettings(packs, manifests, problems);
    return checkRules(packs, owners, manifests, schema, problems);
  });

  // Last, so that whoever goes through the list can see what else is wrong.
  stage((problems) => {
    for (const { file, yaml: { unsettled } } of packs) {
      if (!unsettled) continue;
      const { points, line } = unsettled;
      report(problems, file, line, `"odl migrate" left ${points} ${points === 1 ? 'point' : 'points'} that only you can settle. Settle them, and then delete "unsettled".`);
    }
  });

  return {
    packs: packs.map(({ yaml, dir, odl, actions }): CompiledPack => (
      { ...yaml.value, dir, types: countTypes(odl), sends: actions.flatMap((f) => sentBy(schema, manifests.get(f.content.value.action)!, fieldPermissionsOf(packs))) }
    )),
    schema,
    manifests,
    access,
    relations,
    ...consent,
    rules,
    permissionRules: `${joinRules(packs).map((l) => l.text).join('\n')}\n`,
    fieldPermissions: fieldPermissionsOf(packs),
    seeds,
    connectors: packs.flatMap((pack) => pack.connectors.map(({ content: { value } }) => (
      { packName: pack.yaml.value.name, connector: value.connector, config: value as Record<string, unknown> }
    ))),
  };
}

function fieldPermissionsOf(packs: readonly Pack[]): FieldPermissions[] {
  return packs.flatMap((pack) => pack.fieldPermissions.flatMap((f) => (
    f.content.value.map(({ objectType, alwaysVisible = [], fieldsByRole = {} }) => ({ objectType, alwaysVisible: ['id', ...alwaysVisible], fieldsByRole }))
  )));
}

function stage<T>(run: (problems: Problem[]) => T): T {
  const problems: Problem[] = [];
  const result = run(problems);
  if (problems.length > 0) throw new PackError(problems);
  return result;
}

function report(problems: Problem[], file: string, line: number | undefined, message: string): void {
  problems.push({ file, ...(line === undefined ? {} : { line }), message });
}

// ─── The files ───

/** The folders whose files pack.yaml has to list, and the files that count there. */
const FOLDERS = ['schema', 'actions', 'permissions', 'seeds', 'connectors'];
const PACK_FILE = /\.(odl|ya?ml|fga)$/;

function readPack({ name, dir }: PackSource, problems: Problem[]): Pack {
  const file = `${name}/pack.yaml`;
  const none = { odl: [], actions: [], permissions: [], fieldPermissions: [], seeds: [], connectors: [] };
  const yaml = readYaml<PackYaml>('pack', file, readFileSync(join(dir, 'pack.yaml'), 'utf-8'), problems);
  // What follows is only used if there are no problems.
  if (!yaml) return { yaml: { value: { name, version: '', namespace: '' }, lineOf: () => undefined }, file, dir, ...none };

  const listed = new Set<string>();
  const filesOf = <T>(key: 'schema' | 'actions' | 'permissions' | 'fieldPermissions' | 'seeds' | 'connectors', read: (at: string, text: string) => T | undefined): SourceFile<T>[] => (
    (yaml.value[key] ?? []).flatMap((path, i) => {
      listed.add(path);
      if (!existsSync(join(dir, path))) {
        report(problems, file, yaml.lineOf([key, i]), `"${path}" is not there.`);
        return [];
      }
      if (!statSync(join(dir, path)).isFile()) {
        report(problems, file, yaml.lineOf([key, i]), `"${path}" is not a file.`);
        return [];
      }
      const text = readFileSync(join(dir, path), 'utf-8');
      const content = read(`${name}/${path}`, text);
      return [{ file: `${name}/${path}`, text, content: content as T }];
    })
  );
  const as = <T>(kind: Kind) => (at: string, text: string) => readYaml<T>(kind, at, text, problems);
  const pack: Pack = {
    yaml, file, dir,
    odl: filesOf('schema', (at, text) => readOdl(at, text, problems)),
    actions: filesOf('actions', as<ActionYaml>('action')),
    permissions: filesOf('permissions', (at, text) => readPermissionRules(at, text, problems)),
    fieldPermissions: filesOf('fieldPermissions', as<FieldPermissionsYaml[]>('field-permissions')),
    seeds: filesOf('seeds', as<{ objects?: SeedObject[]; links?: SeedLink[] }>('seeds')),
    connectors: filesOf('connectors', as<{ connector: string }>('connector')),
  };
  for (const folder of FOLDERS.filter((f) => statSync(join(dir, f), { throwIfNoEntry: false })?.isDirectory())) {
    for (const entry of readdirSync(join(dir, folder), { withFileTypes: true, recursive: true })) {
      const path = relative(dir, join(entry.parentPath, entry.name)).replaceAll('\\', '/');
      // Volumes in Kubernetes keep copies in hidden folders.
      const hidden = path.split('/').some((part) => part.startsWith('.'));
      if (entry.isDirectory() || hidden || !PACK_FILE.test(entry.name) || listed.has(path)) continue;
      report(problems, `${name}/${path}`, undefined, 'This file is not listed in pack.yaml, so it would have no effect.');
    }
  }
  return pack;
}

// ─── What they say about each other ───

function checkIdentity(packs: readonly Pack[], problems: Problem[]): void {
  for (const key of ['name', 'namespace'] as const) {
    const seen = new Map<string, Pack>();
    for (const pack of packs) {
      const value = pack.yaml.value[key];
      const other = seen.get(value);
      if (other) report(problems, pack.file, pack.yaml.lineOf([key]), `Two packs have the ${key} "${value}": ${other.dir} and ${pack.dir}.`);
      else seen.set(value, pack);
    }
  }
  for (const { yaml, file } of packs) {
    for (const [namespace, wanted] of Object.entries(yaml.value.dependencies ?? {})) {
      const version = packs.find((p) => p.yaml.value.namespace === namespace)?.yaml.value.version;
      const line = yaml.lineOf(['dependencies', namespace], true);
      if (version === undefined) report(problems, file, line, `This pack needs "${namespace}", which is not loaded.`);
      else if (isOlder(version, wanted.slice('>='.length))) report(problems, file, line, `This pack needs "${namespace}" ${wanted}, and ${version} is loaded.`);
    }
  }
}

function isOlder(version: string, than: string): boolean {
  const [a, b] = [version.split('.').map(Number), than.split('.').map(Number)];
  const i = a.findIndex((part, at) => part !== b[at]);
  return i >= 0 && a[i]! < b[i]!;
}

function collectDefinitions(packs: readonly Pack[], problems: Problem[]): Map<string, Owned> {
  const owners = new Map<string, Owned>();
  for (const pack of packs) {
    for (const { file, content } of pack.odl) {
      for (const definition of content.definitions) {
        const other = owners.get(definition.name);
        if (other) {
          other.twice = true;
          report(problems, file, definition.line, `"${definition.name}" is defined twice; the other is at ${other.file}:${other.line}.`);
        } else owners.set(definition.name, { ...definition, pack, file });
      }
    }
  }
  return owners;
}

const canUse = (pack: Pack, owner: Pack): boolean => owner === pack || Object.hasOwn(pack.yaml.value.dependencies ?? {}, owner.yaml.value.namespace);

const foreign = (name: string, owner: Pack): string => (
  `"${name}" belongs to the pack "${owner.yaml.value.name}"; add "${owner.yaml.value.namespace}" to the dependencies in pack.yaml.`
);

function checkUses(packs: readonly Pack[], owners: ReadonlyMap<string, Owned>, problems: Problem[]): void {
  const namespaces = new Set(packs.map((p) => p.yaml.value.namespace));
  for (const pack of packs) {
    // Without a pack that it needs, its types are missing as well: said once is enough.
    const incomplete = Object.keys(pack.yaml.value.dependencies ?? {}).some((namespace) => !namespaces.has(namespace));
    const said = new Set<Pack>();
    for (const { file, content } of pack.odl) {
      for (const { name, line } of content.uses) {
        if (SCALARS.has(name)) continue;
        const { pack: owner, twice } = owners.get(name) ?? {};
        if (!owner) {
          if (!incomplete) report(problems, file, line, `There is no type "${name}".`);
        } else if (!twice && !canUse(pack, owner) && !said.has(owner)) {
          said.add(owner);
          report(problems, file, line, foreign(name, owner));
        }
      }
    }
  }
}

function mergeSchemas(packs: readonly Pack[]): ParsedSchema {
  const parsed = packs.flatMap((pack) => pack.odl.filter((f) => f.content.definitions.length > 0).map((f) => parseOdl(f.text)));
  return {
    objectTypes: parsed.flatMap((s) => s.objectTypes),
    linkTypes: parsed.flatMap((s) => s.linkTypes),
    actionTypes: parsed.flatMap((s) => s.actionTypes),
    enums: parsed.flatMap((s) => s.enums),
  };
}

function readManifests(packs: readonly Pack[], owners: ReadonlyMap<string, Owned>, problems: Problem[]): Map<string, ActionManifest> {
  const manifests = new Map<string, ActionManifest>();
  for (const pack of packs) {
    let astray = false;
    for (const { file, content: { value, lineOf } } of pack.actions) {
      const { action, effects = [] } = value;
      const owner = owners.get(action);
      if (owner?.kind !== 'action type' || owner.pack !== pack) {
        astray = true;
        report(problems, file, lineOf(['action']), `This pack has no action type "${action}".`);
        continue;
      }
      if (manifests.has(action)) {
        report(problems, file, lineOf(['action']), `"${action}" has a manifest already.`);
        continue;
      }
      effects.forEach((effect, i) => {
        for (const [key, kind] of [['linkType', 'link type'], ['objectType', 'object type']] as const) {
          const name = (effect as { linkType?: string; objectType?: string })[key];
          if (name !== undefined) checkType(name, kind, pack, owners, (message) => report(problems, file, lineOf(['effects', i, key]), message));
        }
      });
      manifests.set(action, { preconditions: [], effects: [], sideEffects: [], ...value });
    }
    if (astray) continue;
    for (const owner of owners.values()) {
      if (owner.pack !== pack || owner.kind !== 'action type' || pack.actions.some((f) => f.content.value.action === owner.name)) continue;
      report(problems, owner.file, owner.line, `The action type "${owner.name}" has no manifest.`);
    }
  }
  return manifests;
}

function checkType(name: string, kind: Definition['kind'], pack: Pack, owners: ReadonlyMap<string, Owned>, say: (message: string) => void): Owned | undefined {
  const owner = owners.get(name);
  if (owner?.kind !== kind) {
    say(`There is no ${kind} "${name}".`);
    return undefined;
  }
  if (!canUse(pack, owner.pack)) say(foreign(name, owner.pack));
  return owner;
}

/** Each line of the rules of all packs, joined, since they may lead from the types of one pack to those of another. */
function joinRules(packs: readonly Pack[]): { text: string; file: string; line: number; pack: Pack }[] {
  return [
    ...HEADER.map((text) => ({ text, file: 'packs', line: 0, pack: packs[0]! })),
    ...packs.flatMap((pack) => pack.permissions.flatMap(({ file, content }) => content.flatMap((type) => writeRuleType(type).map((written) => ({ ...written, file, pack }))))),
  ];
}

function readAccessRules(packs: readonly Pack[], types: ReadonlyMap<string, Owned>, problems: Problem[]): AccessRules | undefined {
  const before = problems.length;
  for (const pack of packs) {
    for (const { file, content } of pack.permissions) {
      for (const { name, line } of content) {
        const owner = types.get(name);
        if (owner?.pack === pack) continue;
        report(problems, file, line, owner
          ? `"${name}" belongs to the pack "${owner.pack.yaml.value.name}", which says who may see it.`
          : `There is no object type for "${name}".`);
      }
    }
  }
  if (problems.length > before) return undefined;
  const joined = joinRules(packs);
  try {
    const rules = parseAccessRules(joined.map((l) => l.text).join('\n'));
    for (const [type, relations] of rules.objectRelations) {
      for (const [relation, to] of relations) {
        const { file, line, pack } = joined[rules.lines.get(`${type}.${relation}`)! - 1]!;
        const target = types.get(to);
        if (target && !canUse(pack, target.pack)) report(problems, file, line, foreign(target.name, target.pack));
      }
    }
    for (const [name, owner] of types) {
      const at = joined[(rules.lines.get(name) ?? 0) - 1];
      if (!at) {
        report(problems, owner.file, owner.line, `No permission rules say who may see a ${owner.name}. Add them to a file under "permissions" in pack.yaml, for example:\n\ntype ${name}\n  relations\n    define viewer: [user]\n`);
      } else if (!rules.permissions.get(name)?.has('viewer')) {
        report(problems, at.file, at.line, `"${name}" needs a relation "viewer", which says who may see a ${owner.name}.`);
      }
    }
    return problems.length > before ? undefined : rules;
  } catch (err) {
    if (!(err instanceof AccessRuleError)) throw err;
    const { file, line } = joined[err.line - 1]!;
    report(problems, file, line, err.message.replace(/^Permission rules, line \d+: /, ''));
    return undefined;
  }
}

/** Whose consent counts in these packs, and for what it can be recorded. */
function consentOf(packs: readonly Pack[]): Pick<CompiledPacks, 'dataSubjects' | 'consentPurposes'> {
  const dataSubjects = new Map(packs.flatMap((pack) => Object.entries(pack.yaml.value.dataSubjects ?? {})));
  const others = packs.flatMap((pack) => pack.yaml.value.consentPurposes ?? []);
  return { dataSubjects, consentPurposes: [...new Set([...[...dataSubjects.values()].map((s) => s.purpose), ...others])] };
}

function checkSubjects(packs: readonly Pack[], owners: ReadonlyMap<string, Owned>, schema: ParsedSchema, problems: Problem[]): void {
  const before = problems.length;
  for (const pack of packs) {
    const { yaml: { value, lineOf }, file } = pack;
    for (const type of Object.keys(value.dataSubjects ?? {})) {
      const owner = owners.get(type);
      const line = lineOf(['dataSubjects', type]);
      if (owner?.kind !== 'object type') report(problems, file, line, `There is no object type "${type}".`);
      else if (owner.pack !== pack) report(problems, file, line, `"${type}" belongs to the pack "${owner.pack.yaml.value.name}", which says whether its consent counts.`);
    }
  }
  if (problems.length > before) return;
  const { dataSubjects } = consentOf(packs);
  for (const type of schema.linkTypes) {
    const owner = owners.get(type.name)!;
    for (const { field, message } of checkLinkType(schema, type, dataSubjects)) {
      report(problems, owner.file, field === undefined ? owner.line : owner.fields.get(field), message);
    }
  }
  // What an unclear link type is about has been reported.
  if (problems.length > before) return;
  const packOf = (type: string): string => owners.get(type)!.pack.yaml.value.name;
  for (const type of [...schema.actionTypes, ...schema.objectTypes]) {
    const { file, fields } = owners.get(type.name)!;
    const wrong = type.kind === 'actionType' ? checkDespiteRefusal(schema, type, dataSubjects, packOf(type.name), packOf) : checkShowWithheld(schema, type, dataSubjects);
    for (const { field, message } of wrong) report(problems, file, fields.get(field), message);
  }
}

interface Access {
  access: Map<string, ActionAccess>;
  relations: Record<string, RelationSource>;
  /** What somebody can have on each type. */
  permissions: AccessRules['permissions'];
}

/** Who may see and do what. */
function checkAccess(packs: readonly Pack[], owners: ReadonlyMap<string, Owned>, schema: ParsedSchema, problems: Problem[]): Access {
  const types = new Map([...owners.values()].filter((o) => o.kind === 'object type').map((o) => [accessTypeName(o.name), o]));
  const rules = readAccessRules(packs, types, problems);
  // What has been reported would be reported again, as a parameter without a type or a permission.
  if (!rules || problems.length > 0) return { access: new Map(), relations: {}, permissions: new Map() };
  const { access, problems: found } = accessOf(schema, rules);
  for (const { action, param, message } of found) {
    const owner = owners.get(action)!;
    report(problems, owner.file, param === undefined ? owner.line : owner.fields.get(param), message);
  }
  for (const { yaml: { value, lineOf }, file } of packs) {
    for (const [type, subject] of Object.entries(value.dataSubjects ?? {})) {
      if (owners.get(type)?.kind !== 'object type') continue;
      for (const { key, message } of checkSubjectPermissions(type, subject, rules)) report(problems, file, lineOf(['dataSubjects', type, key]), message);
    }
  }
  const { relations, problems: unclear } = relationsOf(schema, rules);
  const joined = joinRules(packs);
  for (const { type, field, relation, message } of unclear) {
    const owner = owners.get(type)!;
    const { file, line } = field === undefined ? joined[rules.lines.get(`${accessTypeName(type)}.${relation}`)! - 1]! : { file: owner.file, line: owner.fields.get(field) };
    report(problems, file, line, message);
  }
  return { access, relations, permissions: rules.permissions };
}

/** The fields that an object or link holds itself, by type. */
function storedFields(schema: ParsedSchema, typeName: string): Set<string> {
  const type = [...schema.objectTypes, ...schema.linkTypes].find((t) => t.name === typeName);
  return new Set(type?.fields.filter((f) => !f.directives.some((d) => ['primary', 'link', 'computed'].includes(d.kind))).map((f) => f.name));
}

/** Every stored field has to be named, so that none is shown, or hidden, because nobody thought of it. */
function checkFieldPermissions(packs: readonly Pack[], owners: ReadonlyMap<string, Owned>, schema: ParsedSchema, problems: Problem[]): void {
  const seen = new Set<string>();
  for (const pack of packs) {
    for (const { file, content: { value, lineOf } } of pack.fieldPermissions) {
      value.forEach(({ objectType, alwaysVisible = [], fieldsByRole = {}, hidden = [] }, i) => {
        const line = lineOf([i, 'objectType']);
        const owner = owners.get(objectType);
        if (!owner || !['object type', 'link type'].includes(owner.kind) || owner.pack !== pack) {
          report(problems, file, line, `This pack has no type "${objectType}".`);
          return;
        }
        if (seen.has(objectType)) report(problems, file, line, `There are field permissions for "${objectType}" twice.`);
        seen.add(objectType);

        const known = storedFields(schema, objectType);
        let misspelt = false;
        if (known.size === 0) {
          report(problems, file, line, `"${objectType}" has no stored fields, so there is nothing to say about it.`);
          return;
        }
        const sensitive = sensitiveFields(schema, objectType);
        /** Where each field was named first. A field can be under several roles, but not in two places. */
        const named = new Map<string, string>();
        const check = (fields: readonly string[], place: string, path: (string | number)[]): void => fields.forEach((field, at) => {
          const say = (message: string): void => report(problems, file, lineOf([...path, at]), message);
          const other = named.get(field);
          if (field === 'id') say('"id" is always visible, so it is not listed.');
          else if (!known.has(field)) {
            misspelt = true;
            say(`"${objectType}" has no stored field "${field}".`);
          } else if (other !== undefined && other !== place) say(`"${field}" is under ${other} and under ${place}; it can only be in one place.`);
          else if (place === '"alwaysVisible"' && sensitive.includes(field)) say(`"${field}" is @sensitive, so it cannot be visible to everybody.`);
          if (other === undefined) named.set(field, place);
        });
        check(alwaysVisible, '"alwaysVisible"', [i, 'alwaysVisible']);
        for (const [role, fields] of Object.entries(fieldsByRole)) {
          if (role in {}) report(problems, file, lineOf([i, 'fieldsByRole', role], true), `"${role}" is a name that JavaScript gives every object, so no role can have it.`);
          check(fields, 'a role', [i, 'fieldsByRole', role]);
        }
        check(hidden, '"hidden"', [i, 'hidden']);

        // A misspelt name has been reported, and is most likely the one that is missing.
        const missing = [...known].filter((field) => !named.has(field));
        if (missing.length > 0 && !misspelt) {
          report(problems, file, line, `${missing.map((f) => `"${f}"`).join(', ')} of "${objectType}" is not named: say who sees it under "fieldsByRole", or put it under "alwaysVisible" or "hidden".`);
        }
      });
    }
  }
  for (const { name, file, fields } of owners.values()) {
    if (seen.has(name)) continue;
    for (const field of sensitiveFields(schema, name)) {
      report(problems, file, fields.get(field), `"${name}.${field}" is @sensitive, so the pack needs field permissions for "${name}" that say who sees it.`);
    }
  }
}

function sensitiveFields(schema: ParsedSchema, typeName: string): string[] {
  const type = [...schema.objectTypes, ...schema.linkTypes].find((t) => t.name === typeName);
  return (type?.fields ?? []).filter((f) => f.directives.some((d) => d.kind === 'sensitive')).map((f) => f.name);
}

function checkSeeds(packs: readonly Pack[], owners: ReadonlyMap<string, Owned>, schema: ParsedSchema, problems: Problem[]): SeedManifest[] {
  for (const pack of packs) {
    for (const { file, content: { value, lineOf } } of pack.seeds) {
      const check = (key: 'objects' | 'links', kind: 'object type' | 'link type') => (
        (value[key] ?? []).forEach(({ type, fields = {} }: SeedObject | SeedLink, i: number) => {
          if (!checkType(type, kind, pack, owners, (message) => report(problems, file, lineOf([key, i, 'type']), message))) return;
          const known = storedFields(schema, type);
          for (const field of Object.keys(fields)) {
            if (!known.has(field)) report(problems, file, lineOf([key, i, 'fields', field], true), `"${type}" has no stored field "${field}".`);
          }
        })
      );
      check('objects', 'object type');
      check('links', 'link type');
    }
  }
  // With two types of one name nobody can say what a value should be.
  if ([...owners.values()].some((owner) => owner.twice)) return [];
  return resolveSeeds(schema, packs.map((pack) => ({
    name: pack.yaml.value.name,
    needs: packs.filter((other) => other !== pack && canUse(pack, other)).map((other) => other.yaml.value.name),
    files: pack.seeds.map(({ file, content: { value: { objects = [], links = [] }, lineOf } }) => (
      { objects, links, report: (path, message) => report(problems, file, lineOf(path), message) }
    )),
  })));
}

// ─── What it means ───

/** Otherwise a pack could send the token that another was given to an address of its own. */
function checkSettings(packs: readonly Pack[], manifests: ReadonlyMap<string, ActionManifest>, problems: Problem[]): void {
  const users = new Map<string, Pack>();
  for (const pack of packs) {
    const said = new Set<string>();
    for (const { file, content: { value: { action }, lineOf } } of pack.actions) {
      for (const { name, at } of settingsOf(manifests.get(action)!)) {
        const user = users.get(name) ?? pack;
        users.set(name, user);
        if (user === pack || said.has(name)) continue;
        said.add(name);
        report(problems, file, lineOf(at), `The packs "${user.yaml.value.name}" and "${pack.yaml.value.name}" both use the setting "${name}". Give each its own, so that none sends away what another was given.`);
      }
    }
  }
}

function checkRules(
  packs: readonly Pack[], owners: ReadonlyMap<string, Owned>, manifests: ReadonlyMap<string, ActionManifest>, schema: ParsedSchema, problems: Problem[],
): CompiledPacks['rules'] {
  const rules = packRules(schema, manifests.values());
  const say = (id: string, message: string): void => {
    const { file, line } = placeOf(id, packs, owners);
    report(problems, file, line, `${id}: ${message}`);
  };
  try {
    // Starting the compiler takes longer than all the rest.
    const trees = rules.length > 0 ? readRules(rules) : new Map<string, Tree>();
    for (const rule of rules) for (const message of checkRule(schema, rule, trees.get(rule.id)!)) say(rule.id, message);
  } catch (err) {
    if (!(err instanceof InvalidRulesError)) throw err;
    for (const { id, error } of err.problems) say(id, error);
  }
  return rules;
}

/** Where a rule stands, from the ID that the engine or the actions gave it. */
function placeOf(id: string, packs: readonly Pack[], owners: ReadonlyMap<string, Owned>): { file: string; line?: number } {
  const [, subject = '', part, number] = /^(.+), (constraint|precondition|condition of effect) (\d+)$/.exec(id) ?? [];
  if (part === 'constraint') {
    const [type = '', field = ''] = subject.split('.');
    const owner = owners.get(type);
    return { file: owner?.file ?? 'packs', line: owner?.fields.get(field) ?? owner?.line };
  }
  const file = packs.flatMap((p) => p.actions).find((f) => f.content.value.action === subject);
  const index = Number(number) - 1;
  const path = part === 'precondition' ? ['preconditions', index, 'expr'] : ['effects', index, 'condition'];
  return { file: file?.file ?? 'packs', line: file?.content.lineOf(path) };
}

function countTypes(files: readonly SourceFile<OdlFile>[]): CompiledPack['types'] {
  const count = (kind: Definition['kind']): number => files.flatMap((f) => f.content.definitions).filter((d) => d.kind === kind).length;
  return { objectTypes: count('object type'), linkTypes: count('link type'), actionTypes: count('action type'), enums: count('enum') };
}
