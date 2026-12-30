/**
 * Whatever a pack can say either works or is on the list of what does not yet. A word that
 * is new to the language fails here until somebody has said which.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WORDS } from '../odl.js';
import { WAITING } from '../waiting.js';

interface Schema {
  properties?: Record<string, Schema>;
  $defs?: Record<string, Schema>;
  items?: Schema;
  oneOf?: Schema[];
  anyOf?: Schema[];
  additionalProperties?: Schema | boolean;
}

/** Every key that a file can have, those of its parts under their names. */
function keysOf(file: string): string[] {
  const keys = (schema: Schema | boolean | undefined, before: string): string[] => (typeof schema !== 'object' ? [] : [
    ...Object.entries(schema.properties ?? {}).flatMap(([key, of]) => [`${before}${key}`, ...keys(of, `${before}${key}.`)]),
    ...[schema.items, schema.additionalProperties, ...schema.oneOf ?? [], ...schema.anyOf ?? []].flatMap((part) => keys(part, before)),
    ...Object.entries(schema.$defs ?? {}).flatMap(([name, of]) => keys(of, `${name}.`)),
  ]);
  const schema = JSON.parse(readFileSync(resolve(import.meta.dirname, `../../schemas/${file}.schema.json`), 'utf-8')) as Schema;
  return keys(schema, '').map((key) => `${file}: ${key}`);
}

const of = (file: string, keys: string): string[] => keys.trim().split(/\s+/).map((key) => `${file}: ${key}`);

const WORKS = [
  '@objectType',
  '@linkType', '@linkType(from)', '@linkType(to)', '@linkType(cardinality)',
  '@actionType', '@actionType(roles)', '@param', '@param(permission)',
  '@constraint', '@constraint(expr)', '@default', '@default(value)', '@readonly', '@sensitive',
  '@primary', '@unique', '@indexed', '@immutable', '@searchable',
  '@link', '@link(type)', '@link(direction)', '@link(history)',
  '@relation', '@relation(name)',
  // The connectors are checked and kept; the guide calls them a preview.
  ...of('pack', `format name version namespace description dependencies capabilities dataSubjects consentPurposes
    schema actions permissions fieldPermissions seeds connectors dataSubject.purpose dataSubject.exemption`),
  ...of('connector', 'connector'),
  ...of('field-permissions', 'objectType alwaysVisible fieldsByRole hidden'),
  ...of('seeds', 'objects objects.type objects.ref objects.fields links links.type links.from links.to links.fields'),
  ...of('action', `action preconditions preconditions.expr preconditions.error effects sideEffects
    updateObject.type updateObject.target updateObject.permission updateObject.set updateObject.condition updateObject.discloses
    createObject.type createObject.objectType createObject.properties createObject.discloses
    createLink.type createLink.linkType createLink.from createLink.to createLink.properties createLink.condition createLink.discloses
    deleteLink.type deleteLink.linkType deleteLink.filter deleteLink.filter.from deleteLink.filter.to deleteLink.permission deleteLink.expect deleteLink.condition
    recordConsent.type recordConsent.subject recordConsent.purpose recordConsent.decision recordConsent.evidence recordConsent.condition recordConsent.discloses
    event.type event.name event.object event.config event.config.type event.config.data event.discloses
    webhook.type webhook.name webhook.config webhook.config.url webhook.config.headers webhook.config.body webhook.discloses`),
];

/** What waits is not a word, but how it is used. */
const USES = ['@relation, on a field that holds an ID', '@indexed, beside @searchable', 'seeds: an object without a unique value, name or title'];
/** They wait with their directive. */
const PARTS = ['@computed(fn)', '@computed(args)'];

describe('the words of a pack', () => {
  it('work, or are on the list of those that wait', () => {
    const all = [...WORDS, ...['pack', 'connector', 'field-permissions', 'seeds', 'action'].flatMap(keysOf)];
    const waiting = Object.keys(WAITING).filter((word) => !USES.includes(word));
    expect(all.filter((word) => !PARTS.includes(word)).sort()).toEqual([...WORKS, ...waiting].sort());
  });

  it('that wait are these', () => {
    expect(Object.keys(WAITING).sort()).toEqual([
      '@computed', '@computed(operational)', '@indexed, beside @searchable', '@link(showWithheld)', '@linkType(aboutSubject)', '@objectType(auditReads)',
      '@objectType(plural)', '@param(despiteRefusal)', '@relation, on a field that holds an ID', 'action: webhook.object', 'pack: dataSubject.emergencyAccess',
      'seeds: an object without a unique value, name or title',
    ].sort());
  });
});
