/**
 * Fails on a breaking change since the last release that is not listed in
 * accepted.txt. Compares the GraphQL schema, OpenAPI and AsyncAPI specs, the
 * settings of each service and of the Helm chart, and the capabilities and events
 * of the shipped packs, and loads the last release's packs. It lists how
 * their meaning differs from that of ours. If they are for v0.4, `odl migrate` and
 * answers.mjs move them over first.
 *
 *   node tests/contract/check.mjs     after `pnpm run build`; needs the release tags
 *
 * It finds what is removed or narrowed, not a change of behaviour.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ANSWERS, settle } from './answers.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
const require = createRequire(`${ROOT}/packages/api/package.json`);
const { buildSchema, findBreakingChanges } = require('graphql');
const YAML = require('yaml');

const git = (...args) => execFileSync('git', args, { cwd: ROOT, maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
const now = (path) => readFileSync(join(ROOT, path), 'utf8');
const release = process.argv[2] ?? git('tag', '-l', 'v*', '--sort=-v:refname').split('\n').find((tag) => /^v\d+\.\d+\.\d+$/.test(tag));
if (!release) throw new Error('No release tag found: git fetch --tags');
const then = (path) => git('show', `${release}:${path}`);

const isObject = (value) => typeof value === 'object' && value !== null;
/** Limits, and whether a new value is stricter than the old one. */
const LIMITS = {
  maximum: (a, b) => b < a, maxLength: (a, b) => b < a, maxItems: (a, b) => b < a,
  minimum: (a, b) => b > a, minLength: (a, b) => b > a, minItems: (a, b) => b > a,
};
const TEXT = new Set(['description', 'summary', 'example', 'examples', 'info', 'title']);

/** What a spec no longer has, or has changed. New entries are fine unless they are required. */
function narrowed(before, after, path, found = []) {
  if (Array.isArray(before) && Array.isArray(after)) {
    const [had, has] = [before, after].map((list) => new Map(list.map((v) => [isObject(v) ? v.name ?? v.$ref ?? JSON.stringify(v) : String(v), v])));
    for (const [key, value] of had) {
      if (!has.has(key)) found.push(`${path}: ${key} removed`);
      else narrowed(value, has.get(key), `${path}[${key}]`, found);
    }
    for (const [key, value] of has) {
      if (!had.has(key) && (path.endsWith('.required') || value?.required === true)) found.push(`${path}: ${key} is now required`);
    }
  } else if (isObject(before) && isObject(after)) {
    for (const [key, value] of Object.entries(before)) {
      if (TEXT.has(key) && !isObject(value)) continue;
      if (key === 'info') continue;
      if (key in LIMITS) {
        if (key in after && LIMITS[key](value, after[key])) found.push(`${path}.${key}: ${value} is now ${after[key]}`);
      } else if (!(key in after)) found.push(`${path}.${key} removed`);
      else narrowed(value, after[key], `${path}.${key}`, found);
    }
    // An answer that promises more takes nothing away. A request that asks for more does.
    if (/\.responses\.\w+\.content\b/.test(path)) return found;
    for (const key of ['required', 'enum', 'pattern', ...Object.keys(LIMITS)]) {
      if (key in after && !(key in before) && after[key] !== false) found.push(`${path}: ${key} added: ${JSON.stringify(after[key])}`);
    }
  } else if (before !== after) found.push(`${path}: ${JSON.stringify(before)} is now ${JSON.stringify(after)}`);
  return found;
}

/** Settings that each service reads, as `package: NAME`. */
function settings(...at) {
  const lines = git('grep', '-E', 'process\\.env', ...at, '--', 'packages/*/src/*.ts', ':!*.test.ts', ':!*/__tests__/*').split('\n');
  const names = new Set();
  for (const line of lines) {
    const service = /packages\/([^/]+)\//.exec(line)?.[1];
    for (const m of line.matchAll(/process\.env(?:\[['"]([A-Z][A-Z0-9_]*)['"]\]|\.([A-Z][A-Z0-9_]*))/g)) names.add(`${service}: ${m[1] ?? m[2]}`);
  }
  if (!names.has('api: POSTGRES_URL')) throw new Error('The settings of the gateway were not found');
  return names;
}

/** What the shipped packs switch on, and the events that their actions send. */
function packSurface(read, list) {
  const surface = {};
  for (const path of list) {
    const [, pack, file] = /^domain-packs\/([^/]+)\/(pack\.yaml|actions\/.+\.ya?ml)$/.exec(path) ?? [];
    if (!pack) continue;
    const content = YAML.parse(read(path));
    const entry = (surface[pack] ??= { capabilities: [], events: {} });
    if (file === 'pack.yaml') entry.capabilities = content.capabilities ?? [];
    for (const effect of content.sideEffects ?? []) {
      if (effect.type === 'event') entry.events[effect.config?.type] = Object.fromEntries(Object.keys(effect.config?.data ?? {}).map((key) => [key, true]));
    }
  }
  if (Object.keys(surface).length < 2) throw new Error('The shipped packs were not found');
  return surface;
}

/** What packs mean, by names instead of places, without what is only text for people. */
function meaning({ schema, manifests, access, relations, dataSubjects, consentPurposes, permissionRules, fieldPermissions, seeds }) {
  const byName = (list, of) => Object.fromEntries(list.map((v) => [v.name, of(v)]));
  const type = ({ type: { name, nonNull, isList, listElementNonNull } }) => `${isList ? `[${name}${listElementNonNull ? '!' : ''}]` : name}${nonNull ? '!' : ''}`;
  const directives = (list) => Object.fromEntries(list.map(({ kind, ...rest }, i) => [list.findIndex((d) => d.kind === kind) === i ? kind : `${kind} ${i}`, rest]));
  // The permission of a parameter is said with the action.
  const field = (f) => ({ type: type(f), ...directives(f.directives.map(({ permission, ...rest }) => rest)) });
  const types = (list) => byName(list, (t) => ({ ...directives(t.directives), fields: byName(t.fields, field) }));
  let of = '';
  return {
    enums: byName(schema.enums, (e) => byName(e.values, () => true)),
    types: types([...schema.objectTypes, ...schema.linkTypes, ...schema.actionTypes]),
    actions: Object.fromEntries([...manifests].map(([name, { preconditions, effects, sideEffects }]) => [name, {
      access: { roles: access.get(name).roles ?? 'nobody asked', ...Object.fromEntries(access.get(name).objects.map((o) => [o.param, o.permission])) },
      preconditions: Object.fromEntries(preconditions.map((p) => [p.expr, true])), effects, sideEffects,
    }])),
    relations, dataSubjects: Object.fromEntries(dataSubjects), consentPurposes,
    rules: Object.fromEntries(permissionRules.split('\n').flatMap((line) => {
      of = /^type (\w+)/.exec(line)?.[1] ?? of;
      const [, name, rule] = /define (\w+): (.*)/.exec(line) ?? [];
      return name ? [[`${of}.${name}`, rule]] : [];
    })),
    fieldPermissions: Object.fromEntries(fieldPermissions.map(({ objectType, ...rest }) => [objectType, rest])),
    seeds,
  };
}

/** A new type, field, enum value, action, rule, purpose or seed takes nothing away. What is new within one may. */
const ADDED = /^meaning\.(enums\.\w+(\.\w+)?|types\.\w+(\.fields\.\w+)?|actions\.\w+|relations\..+|rules\..+|consentPurposes\.\d+|seeds\.\d+): nothing, /;

function differences(theirs, ours, path) {
  if (isObject(theirs) && isObject(ours) && !Array.isArray(theirs) === !Array.isArray(ours)) {
    return [...new Set([...Object.keys(theirs), ...Object.keys(ours)])].flatMap((key) => differences(theirs[key], ours[key], `${path}.${key}`));
  }
  const text = (value) => (value === undefined ? 'nothing' : JSON.stringify(value));
  return text(theirs) === text(ours) ? [] : [`${path}: ${text(theirs)}, and ours ${text(ours)}`];
}

const breaks = [];
const SPECS = 'packages/api/spec';
for (const change of findBreakingChanges(buildSchema(then(`${SPECS}/schema.graphql`)), buildSchema(now(`${SPECS}/schema.graphql`)))) {
  breaks.push(`graphql: ${change.description}`);
}
for (const name of ['openapi', 'asyncapi']) {
  breaks.push(...narrowed(YAML.parse(then(`${SPECS}/${name}.yaml`)), YAML.parse(now(`${SPECS}/${name}.yaml`)), name));
}
const current = settings();
for (const name of settings(release)) if (!current.has(name)) breaks.push(`setting of ${name} removed`);
const VALUES = 'deploy/helm/openfoundry/values.yaml';
const withoutTag = (text) => { const values = YAML.parse(text); if (values.image?.tag) values.image.tag = 'any'; return values; };
breaks.push(...narrowed(withoutTag(then(VALUES)), withoutTag(now(VALUES)), 'chart'));

const files = (...args) => git(...args).split('\n');
breaks.push(...narrowed(
  packSurface(then, files('ls-tree', '-r', '--name-only', release, 'domain-packs')), packSurface(now, files('ls-files', 'domain-packs')), 'pack',
));

// The last release's packs must still load, and mean the same.
const scratch = mkdtempSync(join(tmpdir(), 'of-contract-'));
try {
  for (const path of git('ls-tree', '-r', '--name-only', release, 'domain-packs').split('\n').filter(Boolean)) {
    if (!/\.(odl|ya?ml|fga)$/.test(path)) continue;
    mkdirSync(dirname(join(scratch, path)), { recursive: true });
    writeFileSync(join(scratch, path), then(path));
  }
  const { compilePacks, findPacks, migratePack, PackError } = await import(`${ROOT}/packages/packs/dist/index.js`);
  const { generateGraphQLSchema } = await import(`${ROOT}/packages/odl/dist/index.js`);
  const dirs = [join(scratch, 'domain-packs')];
  const names = readdirSync(dirs[0]);
  if (names.length < 2) throw new Error('packs not found');
  const old = names.filter((name) => !('format' in YAML.parse(readFileSync(join(dirs[0], name, 'pack.yaml'), 'utf8'))));
  // All are read before any is changed.
  const migrated = old.map((name) => [name, migratePack(join(dirs[0], name), dirs).files]);
  for (const [name, changed] of migrated) {
    for (const file of new Set([...changed.keys(), ...Object.keys(ANSWERS[name] ?? {})])) {
      const path = join(dirs[0], name, file);
      writeFileSync(path, settle(name, file, changed.get(file) ?? readFileSync(path, 'utf8')));
    }
  }
  const refused = names.filter((name) => {
    try {
      compilePacks(findPacks({ dirs, names: [name] }));
      return false;
    } catch (err) {
      if (!(err instanceof PackError)) throw err;
      breaks.push(`pack ${name} of the last release no longer loads: ${err.problems[0].message}`);
      return true;
    }
  });
  if (refused.length === 0) {
    const { schema } = compilePacks(findPacks({ dirs }));
    for (const change of findBreakingChanges(buildSchema(then(`${SPECS}/schema.graphql`)), buildSchema(generateGraphQLSchema(schema)))) {
      breaks.push(`packs of the last release: ${change.description}`);
    }
    const ours = compilePacks(findPacks({ dirs: [join(ROOT, 'domain-packs')] }));
    breaks.push(...differences(meaning(compilePacks(findPacks({ dirs }))), meaning(ours), 'meaning').filter((line) => !ADDED.test(line)));
  }
} catch (err) {
  breaks.push(`packs of the last release no longer load together: ${err.message}`);
} finally {
  rmSync(scratch, { recursive: true });
}

const found = new Set(breaks);
const accepted = new Set(now('tests/contract/accepted.txt').split('\n').filter((line) => line && !line.startsWith('#')));
// `*` stands for one name, and `**` for anything, for what changed in the same way for every action or type.
const matches = (entry, line) => entry === line || (entry.includes('*') && new RegExp(`^${entry.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('\\w+').replaceAll('\\w+\\w+', '.*')}$`).test(line));
const unexpected = [...found].filter((line) => !accepted.has(line) && ![...accepted].some((entry) => matches(entry, line)));
const stale = [...accepted].filter((entry) => ![...found].some((line) => matches(entry, line)));
for (const line of unexpected) console.error(`BREAKING  ${line}`);
for (const line of stale) console.error(`NOT FOUND ${line}`);
if (unexpected.length + stale.length > 0) {
  console.error(`\nCompared with ${release}. If a change is intended, describe it in CHANGELOG.md under "Breaking changes" and list it in tests/contract/accepted.txt.`);
  process.exit(1);
}
console.log(`No breaking change since ${release} beyond the ${accepted.size} listed.`);
