import { expect, it } from 'vitest';
import { buildSchema } from 'graphql';
import { accessTypeName, generateGraphQLSchema } from '@openfoundry/odl';
import { compilePacks, findPacks } from '../index.js';
import { PackError } from '../problems.js';
import { onDisk } from './packs-on-disk.js';

/** Names that are close to each other, to those of the platform, and to those that the API makes. */
const TYPES = [
  'Bed', 'Beds', 'BedHistory', 'BedAggregate', 'BedChanged', 'SearchBed', 'Lab', 'LabResult', 'LabInput', 'LabTest', 'Labtest', 'HTTPLog', 'HttpLog',
  'User', 'Aggregate', 'AggregateResult', 'Consent', 'RecordConsent', 'BulkAction', 'Relationship', 'Action', 'ObjectSet', 'Tool', 'AvailableTool',
  'CdmRecord', 'Query', 'String', 'PageInfo', 'Page', 'Node', 'Flag', 'FlagBed', 'Case', 'Set',
];
const FIELDS = ['name', 'bed', 'now', 'actor', 'type', 'from', 'order', 'limit', 'filter', 'note'];
const SCALARS = ['String', 'Int', 'Float', 'Boolean', 'Date', 'DateTime', 'ID', 'JSON', 'URI', 'GeoPoint', 'Duration'];

function random(seed: number) {
  let state = seed;
  const below = (n: number): number => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return Math.floor((state / 2147483648) * n);
  };
  const pick = <T>(from: readonly T[]): T => from[below(from.length)]!;
  const some = <T>(from: readonly T[], most: number): T[] => [...new Set(Array.from({ length: below(most + 1) }, () => pick(from)))];
  return { pick, some };
}

function randomPack(seed: number) {
  const { pick, some } = random(seed);
  const types = [pick(TYPES), ...some(TYPES, 3)].filter((name, i, all) => all.indexOf(name) === i)
    .map((name) => ({ name, kind: pick(['object', 'object', 'action', 'link', 'enum']) }));
  const objects = types.filter((t) => t.kind === 'object').map((t) => t.name);
  const fields = (param = false) => some(FIELDS, 2).map((name) => {
    const type = pick([...SCALARS, ...types.map((t) => t.name)]);
    const directive = !param ? '' : objects.includes(type) ? ' @param(permission: "viewer")' : ' @param';
    return `  ${name}: ${type}${pick(['', '!'])}${directive}\n`;
  }).join('');
  const odl = types.map(({ name, kind }) => {
    if (kind === 'object') return `type ${name} @objectType {\n  id: ID! @primary\n${fields()}}\n`;
    if (kind === 'action') return `type ${name} @actionType(roles: ["r"]) {\n${fields(true) || '  x: Int @param\n'}}\n`;
    if (kind === 'enum') return `enum ${name} { A B }\n`;
    return `type ${name} @linkType(from: "${objects[0] ?? 'Bed'}", to: "${objects.at(-1) ?? 'Bed'}", cardinality: MANY_TO_ONE) {\n  id: ID! @primary\n}\n`;
  }).join('');
  const actions = types.filter((t) => t.kind === 'action').map((t) => t.name);
  return {
    odl,
    files: {
      'pack.yaml': `format: 1\nname: x\nversion: 1.0.0\nnamespace: x\ndataSubjects: {}\nschema: [schema/a.odl]\nactions: [${actions.map((a) => `actions/${a}.yaml`).join(', ')}]\npermissions: [permissions/a.fga]\n`,
      'permissions/a.fga': objects.map((name) => `type ${accessTypeName(name)}\n  relations\n    define viewer: [user]\n`).join(''),
      'schema/a.odl': odl,
      ...Object.fromEntries(actions.map((a) => [`actions/${a}.yaml`, `action: ${a}\nversion: 1\n`])),
    },
  };
}

it('a pack that loads gives an API that can be built, and any other says why', () => {
  const count = { loaded: 0, refused: 0 };
  for (let seed = 1; seed <= 600; seed += 1) {
    const { odl, files } = randomPack(seed * 7919);
    try {
      const { schema } = compilePacks(findPacks({ dirs: [onDisk({ x: files })] }));
      expect(() => buildSchema(generateGraphQLSchema(schema, { cdm: true })), odl).not.toThrow();
      count.loaded += 1;
    } catch (err) {
      if (!(err instanceof PackError)) throw err;
      count.refused += 1;
    }
  }
  expect(count.loaded).toBeGreaterThan(100);
  expect(count.refused).toBeGreaterThan(100);
}, 60_000);
