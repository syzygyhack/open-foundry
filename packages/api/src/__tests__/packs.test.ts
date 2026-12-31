import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { isExternal, loadPacks } from '../packs.js';

const root = resolve(import.meta.dirname, '../../../..');
const fixture = resolve(import.meta.dirname, 'fixtures/external-pack');
const SETTINGS = ['DOMAIN_PACKS', 'DOMAIN_PACKS_DIR', 'DOMAIN_PACKS_EXTRA_DIRS'];

describe('the packs of the gateway', () => {
  let before: Record<string, string | undefined>;
  beforeEach(() => {
    before = Object.fromEntries(SETTINGS.map((name) => [name, process.env[name]]));
    for (const name of SETTINGS) delete process.env[name];
  });
  afterEach(() => {
    for (const name of SETTINGS) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  });

  it('are those of the installation, the core pack first', () => {
    const { packs, schema } = loadPacks();
    expect(packs.map((p) => p.name)).toEqual(['core', 'aml', 'nhs-acute', 'supply-chain']);
    expect(schema.objectTypes.map((t) => t.name)).toEqual(expect.arrayContaining(['Customer', 'Patient', 'Product']));
    expect(packs.some(isExternal)).toBe(false);
    expect(packs.find((p) => p.name === 'nhs-acute')!.capabilities).toEqual(['fhir', 'cdm']);
  });

  it('are only those that are named', () => {
    expect(loadPacks(['nhs-acute', 'core']).packs.map((p) => p.name)).toEqual(['core', 'nhs-acute']);
    // The gateway and the commands that write the API documents all leave it to the setting.
    process.env['DOMAIN_PACKS'] = 'nhs-acute';
    expect(loadPacks().packs.map((p) => p.name)).toEqual(['core', 'nhs-acute']);
  });

  it('are written into YAML without aliases, of which a reader may take many for an attack', { timeout: 60_000 }, () => {
    const file = join(mkdtempSync(join(tmpdir(), 'spec-')), 'openapi.yaml');
    execFileSync(process.execPath, [resolve(import.meta.dirname, '../../dist/spec/dump-openapi.js'), file], { env: { ...process.env, DOMAIN_PACKS: 'nhs-acute' } });
    expect(readFileSync(file, 'utf-8')).not.toMatch(/(: |- )[&*]a\d+$/m);
  });

  it('decide what the written GraphQL schema has, as in the gateway', { timeout: 60_000 }, () => {
    const file = join(mkdtempSync(join(tmpdir(), 'spec-')), 'schema.graphql');
    const written = (packs: string): string => {
      execFileSync(process.execPath, [resolve(import.meta.dirname, '../../dist/spec/dump-schema.js'), file], { env: { ...process.env, DOMAIN_PACKS: packs } });
      return readFileSync(file, 'utf-8');
    };
    expect(written('nhs-acute')).toContain('cdmRecord(');
    // It does not declare the capability.
    expect(written('aml')).not.toContain('cdmRecord(');
  });

  it('can come from further folders, with all that they hold', () => {
    // An empty setting is how compose and Helm pass one that nobody set.
    process.env['DOMAIN_PACKS_DIR'] = '';
    process.env['DOMAIN_PACKS_EXTRA_DIRS'] = [fixture, resolve(root, 'examples')].join(delimiter);
    const loaded = loadPacks(['test-external', 'library']);
    expect(loaded.packs.map((p) => [p.name, isExternal(p)])).toEqual([['core', false], ['test-external', true], ['library', true]]);
    expect(loaded.manifests.get('ActivateWidget')).toBeDefined();
    expect(loaded.permissionRules).toContain('type widget');
    expect(loaded.connectors).toEqual([expect.objectContaining({ packName: 'test-external', connector: 'rest' })]);
    expect(loaded.seeds.map((s) => s.packName)).toEqual(['test-external', 'library']);
  });

  it('do not load if one is named that is not there', () => {
    expect(() => loadPacks(['nhs-acute', 'nhs-acut'])).toThrow(/no pack "nhs-acut"/);
  });

  it('do not load from a folder that is not there', () => {
    process.env['DOMAIN_PACKS_EXTRA_DIRS'] = '/nowhere/at/all';
    expect(() => loadPacks()).toThrow(/\/nowhere\/at\/all.*not there/);
    process.env['DOMAIN_PACKS_DIR'] = '/nowhere/either';
    expect(() => loadPacks()).toThrow(/DOMAIN_PACKS_DIR/);
  });
});
