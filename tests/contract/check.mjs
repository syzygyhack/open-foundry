/**
 * Fails on a breaking change since the last release that is not listed in
 * accepted.txt. Compares the GraphQL schema, OpenAPI and AsyncAPI specs, the
 * settings of the gateway and the Helm chart, and loads the last release's packs.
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
      if (!(key in after)) found.push(`${path}.${key} removed`);
      else narrowed(value, after[key], `${path}.${key}`, found);
    }
    for (const key of ['required', 'enum', 'pattern', 'maxLength', 'maximum', 'maxItems']) {
      if (key in after && !(key in before) && after[key] !== false) found.push(`${path}: ${key} added: ${JSON.stringify(after[key])}`);
    }
  } else if (before !== after) found.push(`${path}: ${JSON.stringify(before)} is now ${JSON.stringify(after)}`);
  return found;
}

/** Settings read by the services: the names in the code. */
const settings = (source) => new Set([...source.matchAll(/process\.env(?:\['([A-Z][A-Z0-9_]*)'\]|\.([A-Z][A-Z0-9_]*))/g)].map((m) => m[1] ?? m[2]));
const SOURCES = ['packages/*/src/*.ts', ':!*.test.ts', ':!*/__tests__/*'];
const read = (text) => text.split('\n').filter((line) => line.includes('process.env')).join('\n');
const grep = (...at) => { try { return read(git('grep', '-hE', 'process\\.env', ...at, '--', ...SOURCES)); } catch { return ''; } };

const breaks = [];
const SPECS = 'packages/api/spec';
for (const change of findBreakingChanges(buildSchema(then(`${SPECS}/schema.graphql`)), buildSchema(now(`${SPECS}/schema.graphql`)))) {
  breaks.push(`graphql: ${change.description}`);
}
for (const name of ['openapi', 'asyncapi']) {
  breaks.push(...narrowed(YAML.parse(then(`${SPECS}/${name}.yaml`)), YAML.parse(now(`${SPECS}/${name}.yaml`)), name));
}
const [current, previous] = [settings(grep()), settings(grep(release))];
if (!previous.has('POSTGRES_URL')) throw new Error('The settings of the last release were not found');
for (const name of previous) if (!current.has(name)) breaks.push(`setting: ${name} removed`);
const VALUES = 'deploy/helm/openfoundry/values.yaml';
const withoutTag = (text) => { const values = YAML.parse(text); delete values.image?.tag; return values; };
breaks.push(...narrowed(withoutTag(then(VALUES)), withoutTag(now(VALUES)), 'chart'));

// The last release's packs must still load, and mean the same.
const scratch = mkdtempSync(join(tmpdir(), 'of-contract-'));
try {
  for (const path of git('ls-tree', '-r', '--name-only', release, 'domain-packs').split('\n').filter(Boolean)) {
    if (!/\.(odl|ya?ml|fga)$/.test(path)) continue;
    mkdirSync(dirname(join(scratch, path)), { recursive: true });
    writeFileSync(join(scratch, path), then(path));
  }
  const { loadDomainPacks } = await import(`${ROOT}/packages/api/dist/schema-loader.js`);
  const { generateGraphQLSchema } = await import(`${ROOT}/packages/odl/dist/index.js`);
  const packs = readdirSync(join(scratch, 'domain-packs'));
  if (packs.length < 2) throw new Error('packs not found');
  for (const pack of packs) {
    await loadDomainPacks(join(scratch, 'domain-packs'), [pack], []).catch((err) => breaks.push(`pack ${pack} of the last release no longer loads: ${err.message}`));
  }
  const { parsed } = await loadDomainPacks(join(scratch, 'domain-packs'), undefined, []);
  for (const change of findBreakingChanges(buildSchema(then(`${SPECS}/schema.graphql`)), buildSchema(generateGraphQLSchema(parsed)))) {
    breaks.push(`packs of the last release: ${change.description}`);
  }
} catch (err) {
  breaks.push(`packs of the last release no longer load together: ${err.message}`);
} finally {
  rmSync(scratch, { recursive: true });
}

const found = new Set(breaks);
const accepted = new Set(now('tests/contract/accepted.txt').split('\n').filter((line) => line && !line.startsWith('#')));
const unexpected = [...found].filter((line) => !accepted.has(line));
const stale = [...accepted].filter((line) => !found.has(line));
for (const line of unexpected) console.error(`BREAKING  ${line}`);
for (const line of stale) console.error(`NOT FOUND ${line}`);
if (unexpected.length + stale.length > 0) {
  console.error(`\nCompared with ${release}. If a change is intended, describe it in CHANGELOG.md under "Breaking changes" and list it in tests/contract/accepted.txt.`);
  process.exit(1);
}
console.log(`No breaking change since ${release} beyond the ${accepted.size} listed.`);
