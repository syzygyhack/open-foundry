/**
 * The same facts and rules, asked of PostgreSQL and of a real OpenFGA server:
 * every check and every list must match.
 *
 * What we ask comes from compiled packs: the rules, and the fields that stand behind them.
 * The model and tuples for OpenFGA are made here from the random rules, by hand, or by
 * OpenFGA's own reader, and never from our reader or its paths, so that a mistake there shows.
 *
 * Set PG_TEST_URL and OPENFGA_TEST_URL. ACCESS_SEEDS=5,6,7 tries other rules.
 */
import { globSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { transformer } from '@openfga/syntax-transformer';
import { MAX_ACCESS_HOPS, parseAccessRules } from '@openfoundry/odl';
import type { ParsedSchema } from '@openfoundry/odl';
import { compilePacks, findPacks } from '@openfoundry/packs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAccessSql } from '../index.js';
import type { ObjectRelationSource } from '../index.js';
import { Facts, OpenFga, compilePack, readEveryWay, readSchema } from './fixture.js';
import type { Tuple } from './fixture.js';

const PG_TEST_URL = process.env['PG_TEST_URL'];
const OPENFGA_TEST_URL = process.env['OPENFGA_TEST_URL'];
const SEEDS = process.env['ACCESS_SEEDS']?.split(',').map(Number) ?? Array.from({ length: 40 }, (_, i) => i + 1);

const USERS = ['ann', 'bob', 'cat'];
const IDS = ['a', 'b', 'c'];

/** mulberry32 */
function randomFrom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ─── Random rules ───

type Term = { grant: true } | { same: string } | { relation: string; through: string };
interface Type {
  name: string;
  /** relation: the type it leads to, and what holds it. */
  objects: Record<string, { to: string; source: ObjectRelationSource }>;
  users: Record<string, Term[]>;
}

function randomTypes(random: () => number): Type[] {
  const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!;
  const types: Type[] = [];
  /** How many hops each relation needs, to stay within the limit. */
  const hops = new Map<string, number>();
  for (const [i, name] of ['Alpha', 'BetaTwo', 'APIKey', 'DeltaFour'].entries()) {
    const objects: Type['objects'] = {};
    for (let k = 0; i > 0 && k < 1 + Math.floor(random() * 2); k++) {
      const where = random();
      const to = where < 0.2 ? name : where < 0.7 ? types[i - 1]!.name : pick(types).name;
      const relation = `to_${k}`;
      objects[relation] = {
        to,
        source: random() < 0.3
          ? { kind: 'reference', field: `ref${k}` }
          : { kind: 'link', link: `${name}Link${k}`, objectIs: pick(['from', 'to'] as const) },
      };
    }
    const users: Type['users'] = { held: [{ grant: true }] };
    for (const relation of ['viewer', 'writer', 'can_act']) {
      const term = (): Term => {
        const x = random();
        const through = pick(Object.keys(objects));
        if (through && x < 0.6) {
          // On the type itself, only what is already defined, so that there is no loop.
          const target = types.find((t) => t.name === objects[through]!.to)?.users ?? users;
          const relation = pick(Object.keys(target));
          if ((hops.get(`${objects[through]!.to}.${relation}`) ?? 0) < MAX_ACCESS_HOPS) return { relation, through };
        }
        return x < 0.75 ? { grant: true } : { same: pick(Object.keys(users)) };
      };
      const terms = Array.from({ length: 1 + Math.floor(random() * 3) }, term);
      // [user] can only come first, and once.
      const others = terms.filter((t) => !('grant' in t));
      users[relation] = others.length < terms.length ? [{ grant: true }, ...others] : others;
      hops.set(`${name}.${relation}`, Math.max(0, ...others.map((t) => (
        'same' in t ? hops.get(`${name}.${t.same}`) ?? 0 : 'through' in t ? 1 + (hops.get(`${objects[t.through]!.to}.${t.relation}`) ?? 0) : 0
      ))));
    }
    types.push({ name, objects, users });
  }
  return types;
}

/** The name in the rules. `APIKey` is stored as `a_p_i_key`, so the two must not be confused. */
const snake = (name: string): string => (name === 'APIKey' ? 'api_key' : name.replace(/(?!^)([A-Z])/g, '_$1').toLowerCase());

/** With a field for each relation, as a pack has it. */
function toOdl(types: Type[]): string {
  return types.map(({ name, objects }) => {
    const relations = Object.entries(objects);
    const fields = relations.map(([relation, { to, source }], k) => (source.kind === 'reference'
      ? `  ${source.field}: ${to} @relation(name: "${relation}")`
      : `  via${k}: [${to}!] @link(type: "${source.link}", direction: ${source.objectIs === 'from' ? 'OUTBOUND' : 'INBOUND'}) @relation(name: "${relation}")`));
    const links = relations.flatMap(([, { to, source }]) => {
      if (source.kind !== 'link') return [];
      const [from, target] = source.objectIs === 'from' ? [name, to] : [to, name];
      return [`type ${source.link} @linkType(from: "${from}", to: "${target}", cardinality: MANY_TO_MANY) {\n  id: ID! @primary\n}`];
    });
    return [`type ${name} @objectType {\n  id: ID! @primary\n  label: String\n${fields.join('\n')}\n}`, ...links].join('\n');
  }).join('\n');
}

function toRules(types: Type[]): string {
  const term = (t: Term): string => ('grant' in t ? '[user]' : 'same' in t ? t.same : `${t.relation} from ${t.through}`);
  return `model\n  schema 1.1\ntype user\n${types.map(({ name, objects, users }) => [
    `type ${snake(name)}`, '  relations',
    ...Object.entries(objects).map(([relation, { to }]) => `    define ${relation}: [${snake(to)}]`),
    ...Object.entries(users).map(([relation, terms]) => `    define ${relation}: ${terms.map(term).join(' or ')}`),
  ].join('\n')).join('\n')}\n`;
}

const direct = (type: string) => ({ directly_related_user_types: [{ type }] });

function toModel(types: Type[]): unknown[] {
  const term = (t: Term): unknown => ('grant' in t ? { this: {} } : 'same' in t ? { computedUserset: { relation: t.same } }
    : { tupleToUserset: { tupleset: { relation: t.through }, computedUserset: { relation: t.relation } } });
  return [{ type: 'user' }, ...types.map(({ name, objects, users }) => ({
    type: snake(name),
    relations: Object.fromEntries([
      ...Object.keys(objects).map((relation) => [relation, { this: {} }]),
      ...Object.entries(users).map(([relation, terms]) => [relation, terms.length === 1 ? term(terms[0]!) : { union: { child: terms.map(term) } }]),
    ]),
    metadata: { relations: Object.fromEntries([
      ...Object.entries(objects).map(([relation, { to }]) => [relation, direct(snake(to))]),
      ...Object.entries(users).filter(([, terms]) => terms.some((t) => 'grant' in t)).map(([relation]) => [relation, direct('user')]),
    ]) },
  }))];
}

// ─── The packs ───

const ROOT = resolve(import.meta.dirname, '../../../../..');
const packs = (...dirs: string[]) => findPacks({ dirs: dirs.map((dir) => join(ROOT, dir)) });

const asCase = ({ schema, permissionRules: rules, relations: sources }: ReturnType<typeof compilePacks>) => ({ schema, rules, sources });

interface FgaType {
  type: string;
  relations?: Record<string, unknown>;
  metadata?: { relations?: Record<string, { directly_related_user_types?: { type: string }[] }> } | null;
}

/** The permission rules of packs as OpenFGA reads them, file by file. */
function officialModel(sources: ReturnType<typeof packs>): FgaType[] {
  // A pack with a file here that it does not list does not load.
  const files = sources.flatMap(({ dir }) => globSync('permissions/*.fga', { cwd: dir }).map((file) => join(dir, file)));
  const types = files.flatMap((file) => {
    const text = readFileSync(file, 'utf8');
    // The header may be left out in a pack.
    const whole = /^model$/m.test(text) ? text : `model\n  schema 1.1\n${text}`;
    return (transformer.transformDSLToJSONObject(whole) as { type_definitions: FgaType[] }).type_definitions;
  });
  // Every file has its own `type user`.
  return [{ type: 'user' }, ...types.filter(({ type }) => type !== 'user')];
}

// ─── Comparison ───

interface Case {
  schema: ParsedSchema;
  rules: string;
  sources: Readonly<Record<string, ObjectRelationSource>>;
  model: unknown[];
  /** Object type to its user relations. */
  permissions: Record<string, string[]>;
  facts: (facts: Facts) => Promise<Tuple[]>;
}

it.runIf(process.env['CI'] && PG_TEST_URL)('has an OpenFGA to compare with in CI', () => {
  expect(OPENFGA_TEST_URL).toBeTruthy();
});

describe.skipIf(!PG_TEST_URL || !OPENFGA_TEST_URL)('permissions in PostgreSQL and in OpenFGA', () => {
  let db: pg.Client;
  beforeAll(async () => {
    db = new pg.Client(PG_TEST_URL);
    await db.connect();
    await db.query('SET jit = off');
  });
  afterAll(() => db?.end());

  /** Every answer, as `type.permission user id`, after comparing the four ways to ask. */
  async function compare(test: Case, ids: Record<string, string[]>): Promise<{ yes: Set<string>; total: number }> {
    const { schema } = test;
    const facts = await Facts.create(db, schema);
    let fga: OpenFga | undefined;
    try {
      fga = await OpenFga.create(OPENFGA_TEST_URL!, test.model, await test.facts(facts));
      const sql = createAccessSql({
        rules: parseAccessRules(test.rules), schema, sources: test.sources, dataSchema: facts.name, accessSchema: facts.accessName,
      });
      const yes = new Set<string>();
      let total = 0;
      for (const [name, permissions] of Object.entries(test.permissions)) {
        const type = snake(name);
        for (const permission of permissions) {
          for (const user of USERS) {
            const where = `${type}.${permission} for ${user}`;
            const theirs = await fga.check(ids[name]!.map((id) => ({ user: `user:${user}`, relation: permission, object: `${type}:${id}` })));
            const allowed = ids[name]!.filter((_, n) => theirs[n]);
            const listed = (await db.query<{ _id: string }>(sql.permissionOnly.list(type, permission), ['t1', user])).rows.map((row) => row._id);
            expect(listed.sort(), `our list, ${where}`).toEqual(allowed);
            expect(await fga.list(`user:${user}`, permission, type), `their list, ${where}`).toEqual(allowed);
            for (const id of ids[name]!) {
              const ours = (await db.query<{ allowed: boolean }>(sql.permissionOnly.check(type, permission), ['t1', user, id])).rows[0]!.allowed;
              expect(ours, `our check, ${where} on ${id}`).toBe(allowed.includes(id));
            }
            // A keyword, and the longest name there can be.
            const alias = user === 'ann' ? 'select' : 'a'.repeat(63);
            const filtered = await db.query<{ _id: string }>(
              `SELECT "${alias}"."_id" FROM ${facts.table(name)} "${alias}" WHERE ${sql.permissionOnly.condition(type, permission, alias)} ORDER BY 1`, ['t1', user],
            );
            expect(filtered.rows.map((row) => row._id), `our condition, ${where}`).toEqual(allowed);
            expect((await readEveryWay(db, sql, { type, permission, tenant: 't1', user, permissionOnly: true })).sort(), `our pages, ${where}`).toEqual(allowed);
            for (const id of allowed) yes.add(`${type}.${permission} ${user} ${id}`);
            total += ids[name]!.length;
          }
        }
      }
      return { yes, total };
    } finally {
      await fga?.close();
      await facts.close();
    }
  }

  const seen = { yes: 0, total: 0 };

  it.each(SEEDS)('agree on random rules and facts, seed %i', async (seed) => {
    const random = randomFrom(seed);
    const types = randomTypes(random);
    const { yes, total } = await compare({
      ...asCase(compilePack(toOdl(types), toRules(types))),
      model: toModel(types),
      permissions: Object.fromEntries(types.map(({ name, users }) => [name, Object.keys(users)])),
      facts: async (facts) => {
        const tuples: Tuple[] = [];
        for (const { name, objects, users } of types) {
          for (const id of IDS) {
            const object = `${snake(name)}:${id}`;
            const fields: Record<string, string> = {};
            for (const [relation, { to, source }] of Object.entries(objects)) {
              for (const target of IDS) {
                if (random() >= 0.35 || (source.kind === 'reference' && fields[source.field])) continue;
                if (source.kind === 'reference') fields[source.field] = target;
                else await facts.link(source.link, ...(source.objectIs === 'from' ? [id, target] as const : [target, id] as const));
                tuples.push({ user: `${snake(to)}:${target}`, relation, object });
              }
            }
            await facts.object(name, id, fields);
            for (const [relation, terms] of Object.entries(users)) {
              if (!terms.some((t) => 'grant' in t)) continue;
              for (const user of USERS) {
                if (random() >= 0.2) continue;
                await facts.grant(name, id, relation, user);
                tuples.push({ user: `user:${user}`, relation, object });
              }
            }
          }
        }
        return tuples;
      },
    }, Object.fromEntries(types.map(({ name }) => [name, IDS])));
    seen.yes += yes.size;
    seen.total += total;
  });

  it.skipIf(process.env['ACCESS_SEEDS'])('saw enough of both answers', () => {
    // 4 types, 4 relations, 3 users and 3 objects.
    expect(seen.total).toBe(SEEDS.length * 144);
    expect(seen.yes / seen.total).toBeGreaterThan(0.2);
    expect(seen.yes / seen.total).toBeLessThan(0.8);
  });

  // ── Each way to have access, alone ──

  const grantTo = (...relations: string[]) => Object.fromEntries(relations.map((relation) => [relation, direct('user')]));
  const ONE_WAY: Case = {
    schema: readSchema(`
      type Top @objectType { id: ID! @primary label: String }
      type Upper @objectType { id: ID! @primary label: String }
      type Middle @objectType { id: ID! @primary top: Top }
      type Low @objectType { id: ID! @primary label: String }
      type Leaf @objectType { id: ID! @primary label: String }
      type UpperInTop @linkType(from: "Upper", to: "Top", cardinality: MANY_TO_ONE) { id: ID! @primary }
      type UpperHasMiddle @linkType(from: "Upper", to: "Middle", cardinality: ONE_TO_MANY) { id: ID! @primary }
      type LowInMiddle @linkType(from: "Low", to: "Middle", cardinality: MANY_TO_ONE) { id: ID! @primary }
      type LeafInLow @linkType(from: "Leaf", to: "Low", cardinality: MANY_TO_ONE) { id: ID! @primary }`),
    rules: `
      type user
      type top
        relations
          define boss: [user]
          define aide: [user]
          define viewer: boss or aide
      type upper
        relations
          define in_top: [top]
          define viewer: viewer from in_top
      type middle
        relations
          define in_upper: [upper]
          define top_ref: [top]
          define viewer: [user] or viewer from in_upper
          define auditor: boss from top_ref
      type low
        relations
          define in_middle: [middle]
          define viewer: viewer from in_middle
      type leaf
        relations
          define in_low: [low]
          define viewer: viewer from in_low`,
    sources: {
      'upper.in_top': { kind: 'link', link: 'UpperInTop', objectIs: 'from' },
      'middle.in_upper': { kind: 'link', link: 'UpperHasMiddle', objectIs: 'to' },
      'middle.top_ref': { kind: 'reference', field: 'top' },
      'low.in_middle': { kind: 'link', link: 'LowInMiddle', objectIs: 'from' },
      'leaf.in_low': { kind: 'link', link: 'LeafInLow', objectIs: 'from' },
    },
    model: (() => {
      const from = (relation: string, through: string) => ({ tupleToUserset: { tupleset: { relation: through }, computedUserset: { relation } } });
      return [
        { type: 'user' },
        { type: 'top', relations: { boss: { this: {} }, aide: { this: {} }, viewer: { union: { child: [{ computedUserset: { relation: 'boss' } }, { computedUserset: { relation: 'aide' } }] } } }, metadata: { relations: grantTo('boss', 'aide') } },
        { type: 'upper', relations: { in_top: { this: {} }, viewer: from('viewer', 'in_top') }, metadata: { relations: { in_top: direct('top') } } },
        { type: 'middle', relations: { in_upper: { this: {} }, top_ref: { this: {} }, viewer: { union: { child: [{ this: {} }, from('viewer', 'in_upper')] } }, auditor: from('boss', 'top_ref') }, metadata: { relations: { in_upper: direct('upper'), top_ref: direct('top'), viewer: direct('user') } } },
        { type: 'low', relations: { in_middle: { this: {} }, viewer: from('viewer', 'in_middle') }, metadata: { relations: { in_middle: direct('middle') } } },
        { type: 'leaf', relations: { in_low: { this: {} }, viewer: from('viewer', 'in_low') }, metadata: { relations: { in_low: direct('low') } } },
      ];
    })(),
    permissions: { Top: ['boss', 'aide', 'viewer'], Upper: ['viewer'], Middle: ['viewer', 'auditor'], Low: ['viewer'], Leaf: ['viewer'] },
    facts: async (facts) => {
      // Two separate chains with the same shape; only the first has grants.
      const tuples: Tuple[] = [];
      for (const id of ['a', 'b']) {
        const [top, upper, middle, low, leaf] = ['top', 'upper', 'middle', 'low', 'leaf'].map((level) => `${level}_${id}`) as [string, string, string, string, string];
        for (const [type, object] of [['Top', top], ['Upper', upper], ['Low', low], ['Leaf', leaf]] as const) await facts.object(type, object);
        await facts.object('Middle', middle, { top });
        await facts.link('UpperInTop', upper, top);
        await facts.link('UpperHasMiddle', upper, middle);
        await facts.link('LowInMiddle', low, middle);
        await facts.link('LeafInLow', leaf, low);
        tuples.push(
          { user: `top:${top}`, relation: 'in_top', object: `upper:${upper}` }, { user: `upper:${upper}`, relation: 'in_upper', object: `middle:${middle}` },
          { user: `top:${top}`, relation: 'top_ref', object: `middle:${middle}` }, { user: `middle:${middle}`, relation: 'in_middle', object: `low:${low}` },
          { user: `low:${low}`, relation: 'in_low', object: `leaf:${leaf}` },
        );
      }
      for (const [type, relation, user] of [['Top', 'boss', 'ann'], ['Top', 'aide', 'bob'], ['Middle', 'viewer', 'cat']] as const) {
        const id = `${snake(type)}_a`;
        await facts.grant(type, id, relation, user);
        tuples.push({ user: `user:${user}`, relation, object: `${snake(type)}:${id}` });
      }
      return tuples;
    },
  };

  it('agree when one way alone gives access', async () => {
    const two = (level: string): string[] => [`${level}_a`, `${level}_b`];
    const { yes } = await compare(ONE_WAY, { Top: two('top'), Upper: two('upper'), Middle: two('middle'), Low: two('low'), Leaf: two('leaf') });
    expect([...yes].sort()).toEqual([
      // The reference: only the boss.
      'middle.auditor ann middle_a',
      // Each side of "or", then 1 to 4 objects away; and a grant half way, beside the inherited one.
      'top.boss ann top_a', 'top.viewer ann top_a', 'upper.viewer ann upper_a', 'middle.viewer ann middle_a', 'low.viewer ann low_a', 'leaf.viewer ann leaf_a',
      'top.aide bob top_a', 'top.viewer bob top_a', 'upper.viewer bob upper_a', 'middle.viewer bob middle_a', 'low.viewer bob low_a', 'leaf.viewer bob leaf_a',
      'middle.viewer cat middle_a', 'low.viewer cat low_a', 'leaf.viewer cat leaf_a',
    ].sort());
  });

  it('are planned quickly, however long the path', async () => {
    const { schema } = ONE_WAY;
    const facts = await Facts.create(db, schema);
    try {
      const sql = createAccessSql({ rules: parseAccessRules(ONE_WAY.rules), schema, sources: ONE_WAY.sources, dataSchema: facts.name, accessSchema: facts.accessName });
      // A millisecond or two. As one join it took a hundred times as long.
      for (const [query, values] of [[sql.permissionOnly.check('leaf', 'viewer'), ['t1', 'ann', 'x']], [sql.permissionOnly.list('leaf', 'viewer'), ['t1', 'ann']],
        [sql.permissionOnly.page('leaf', 'viewer', 'objects'), ['t1', 'ann', 50, 1000]], [sql.permissionOnly.page('leaf', 'viewer', 'grants'), ['t1', 'ann', 50]],
        [sql.permissionOnly.count('leaf', 'viewer', 'grants'), ['t1', 'ann', 1000]], [sql.size('leaf', 'viewer'), ['t1', 'ann', 1000]]] as const) {
        const times: number[] = [];
        for (let n = 0; n < 5; n++) {
          const { rows } = await db.query<{ 'QUERY PLAN': [{ 'Planning Time': number }] }>(`EXPLAIN (SUMMARY, FORMAT JSON) ${query}`, [...values]);
          times.push(rows[0]!['QUERY PLAN'][0]['Planning Time']);
        }
        expect(Math.min(...times)).toBeLessThan(20);
      }
    } finally {
      await facts.close();
    }
  });

  // ── The NHS pack ──

  it('agree on the rules of the NHS pack', async () => {
    const from = (relation: string, through: string) => ({ tupleToUserset: { tupleset: { relation: through }, computedUserset: { relation } } });
    const same = (...relations: string[]) => (relations.length === 1 ? { computedUserset: { relation: relations[0] } } : { union: { child: relations.map((relation) => ({ computedUserset: { relation } })) } });
    const self = { this: {} };
    const wards = ['w1', 'w2'];
    const { yes } = await compare({
      ...asCase(compilePacks(packs('domain-packs/core', 'domain-packs/nhs-acute'))),
      // Written by hand from nhs-roles.fga.
      model: [
        { type: 'user' },
        { type: 'ward', relations: { assigned: self, porter: self, viewer: same('assigned'), editor: same('assigned') }, metadata: { relations: grantTo('assigned', 'porter') } },
        { type: 'patient', relations: {
          admitted_to: self, viewer: from('viewer', 'admitted_to'), editor: from('editor', 'admitted_to'), clinician: self, nurse_in_charge: self, admin: self,
          can_admit: same('clinician', 'nurse_in_charge', 'admin'), can_discharge: same('clinician', 'nurse_in_charge'), can_transfer: same('clinician', 'nurse_in_charge'),
        }, metadata: { relations: { admitted_to: direct('ward'), ...grantTo('clinician', 'nurse_in_charge', 'admin') } } },
        { type: 'bed', relations: {
          bed_in_ward: self, viewer: from('viewer', 'bed_in_ward'), editor: from('editor', 'bed_in_ward'),
          can_clean: { union: { child: [{ computedUserset: { relation: 'editor' } }, from('porter', 'bed_in_ward')] } },
        }, metadata: { relations: { bed_in_ward: direct('ward') } } },
        ...['consultant', 'staff'].map((type) => ({ type, relations: { viewer: self }, metadata: { relations: grantTo('viewer') } })),
        ...['discharge_record', 'transfer'].map((type) => ({ type, relations: { clinician: self, nurse_in_charge: self, viewer: same('clinician', 'nurse_in_charge') }, metadata: { relations: grantTo('clinician', 'nurse_in_charge') } })),
      ],
      permissions: {
        Ward: ['assigned', 'porter', 'viewer', 'editor'],
        Patient: ['viewer', 'editor', 'clinician', 'nurse_in_charge', 'admin', 'can_admit', 'can_discharge', 'can_transfer'],
        Bed: ['viewer', 'editor', 'can_clean'], Consultant: ['viewer'], Staff: ['viewer'],
        DischargeRecord: ['clinician', 'nurse_in_charge', 'viewer'], Transfer: ['clinician', 'nurse_in_charge', 'viewer'],
      },
      facts: async (facts) => {
        const tuples: Tuple[] = [];
        const grant = async (type: string, id: string, relation: string, user: string): Promise<void> => {
          await facts.grant(type, id, relation, user);
          tuples.push({ user: `user:${user}`, relation, object: `${snake(type)}:${id}` });
        };
        for (const id of wards) await facts.object('Ward', id);
        for (const [n, ward] of [...wards, undefined].entries()) {
          await facts.object('Patient', `p${n + 1}`);
          await facts.object('Bed', `b${n + 1}`);
          if (!ward) continue;
          await facts.link('AdmittedTo', `p${n + 1}`, ward);
          await facts.link('BedInWard', `b${n + 1}`, ward);
          tuples.push({ user: `ward:${ward}`, relation: 'admitted_to', object: `patient:p${n + 1}` }, { user: `ward:${ward}`, relation: 'bed_in_ward', object: `bed:b${n + 1}` });
        }
        for (const type of ['Consultant', 'Staff', 'DischargeRecord', 'Transfer']) for (const id of ['x', 'y']) await facts.object(type, id);
        await grant('Ward', 'w1', 'assigned', 'ann');
        await grant('Ward', 'w1', 'porter', 'bob');
        await grant('Patient', 'p3', 'clinician', 'ann');
        await grant('Patient', 'p1', 'admin', 'cat');
        await grant('Patient', 'p2', 'nurse_in_charge', 'cat');
        await grant('Consultant', 'x', 'viewer', 'ann');
        await grant('Staff', 'y', 'viewer', 'bob');
        await grant('DischargeRecord', 'x', 'clinician', 'ann');
        await grant('Transfer', 'y', 'nurse_in_charge', 'cat');
        return tuples;
      },
    }, { Ward: wards, Patient: ['p1', 'p2', 'p3'], Bed: ['b1', 'b2', 'b3'], Consultant: ['x', 'y'], Staff: ['x', 'y'], DischargeRecord: ['x', 'y'], Transfer: ['x', 'y'] });
    expect([...yes].sort()).toEqual([
      'ward.assigned ann w1', 'ward.viewer ann w1', 'ward.editor ann w1', 'ward.porter bob w1',
      'patient.viewer ann p1', 'patient.editor ann p1', 'bed.viewer ann b1', 'bed.editor ann b1', 'bed.can_clean ann b1', 'bed.can_clean bob b1',
      'patient.clinician ann p3', 'patient.admin cat p1', 'patient.nurse_in_charge cat p2',
      'discharge_record.clinician ann x', 'transfer.nurse_in_charge cat y',
      'patient.can_admit ann p3', 'patient.can_discharge ann p3', 'patient.can_transfer ann p3',
      'patient.can_admit cat p1', 'patient.can_admit cat p2', 'patient.can_discharge cat p2', 'patient.can_transfer cat p2',
      'consultant.viewer ann x', 'staff.viewer bob y', 'discharge_record.viewer ann x', 'transfer.viewer cat y',
    ].sort());
  });

  // ── Every pack ──

  /** What stands behind each relation between objects, by hand: the link, from which end, or the field. */
  const BEHIND: Record<string, { on: string; to: string; link: string; objectIs: 'from' | 'to' } | { on: string; to: string; field: string }> = {
    'patient.admitted_to': { on: 'Patient', to: 'Ward', link: 'AdmittedTo', objectIs: 'from' },
    'bed.bed_in_ward': { on: 'Bed', to: 'Ward', link: 'BedInWard', objectIs: 'from' },
    'purchase_order.ordered_from': { on: 'PurchaseOrder', to: 'Supplier', field: 'supplier' },
    'shipment.ships_to': { on: 'Shipment', to: 'Facility', field: 'destination' },
    'inventory_record.at_facility': { on: 'InventoryRecord', to: 'Facility', field: 'facility' },
  };

  /** All packs, with what OpenFGA's reader says of their rules. */
  function everyPack() {
    const sources = packs('domain-packs', 'examples', 'packages/api/src/__tests__/fixtures/external-pack', 'tests/integration/fixtures/bank-pack');
    const compiled = compilePacks(sources);
    const model = officialModel(sources);
    const names = compiled.schema.objectTypes.map(({ name }) => name);
    const typeOf = (name: string): FgaType => model.find(({ type }) => type === snake(name))!;
    const heldBy = (name: string, relation: string) => typeOf(name).metadata?.relations?.[relation]?.directly_related_user_types?.[0]?.type;
    /** What users can have on each type, and what of that can be granted. */
    const permissions = Object.fromEntries(names.map((name) => [
      name, Object.keys(typeOf(name).relations ?? {}).filter((relation) => [undefined, 'user'].includes(heldBy(name, relation))),
    ]));
    const granted = Object.fromEntries(names.map((name) => [name, permissions[name]!.filter((relation) => heldBy(name, relation) === 'user')]));
    return { compiled, model, names, permissions, granted };
  }

  it('know the same types and relations of every pack', () => {
    const { compiled, model, names, permissions } = everyPack();
    expect(Object.keys(compiled.relations).sort()).toEqual(Object.keys(BEHIND).sort());
    expect(model.map(({ type }) => type).sort()).toEqual(['user', ...names.map(snake)].sort());
    const ours = parseAccessRules(compiled.permissionRules).permissions;
    for (const name of names) expect([...ours.get(snake(name))!.keys()].sort(), name).toEqual([...permissions[name]!].sort());
  });

  /** Each object has one way in, so that a way that is lost cannot hide behind another. */
  it('agree on every pack when one way alone gives access', { timeout: 120_000 }, async () => {
    const { compiled, model, names, permissions, granted } = everyPack();
    const ids: Record<string, string[]> = {};
    const { yes } = await compare({
      ...asCase(compiled), model, permissions,
      facts: async (facts) => {
        const tuples: Tuple[] = [];
        // An object on which ann was granted one relation, for each; and none.
        for (const name of names) {
          ids[name] = ['nothing', ...granted[name]!];
          await facts.object(name, 'nothing');
          for (const relation of granted[name]!) {
            await facts.object(name, relation);
            await facts.grant(name, relation, relation, 'ann');
            tuples.push({ user: 'user:ann', relation, object: `${snake(name)}:${relation}` });
          }
        }
        // And one that leads to each of those, on which nobody was granted anything.
        for (const [key, behind] of Object.entries(BEHIND)) {
          const relation = key.split('.')[1]!;
          for (const target of [...ids[behind.to]!]) {
            const id = `by_${relation}_to_${target}`;
            await facts.object(behind.on, id, 'field' in behind ? { [behind.field]: target } : {});
            if ('link' in behind) await facts.link(behind.link, ...(behind.objectIs === 'from' ? [id, target] as const : [target, id] as const));
            tuples.push({ user: `${snake(behind.to)}:${target}`, relation, object: `${snake(behind.on)}:${id}` });
            ids[behind.on]!.push(id);
          }
        }
        for (const list of Object.values(ids)) list.sort();
        return tuples;
      },
    }, ids);
    // By hand: what each relation between objects gives, and every grant gives itself.
    expect([...yes].filter((answer) => answer.includes(' by_')).sort()).toEqual([
      'patient.viewer ann by_admitted_to_to_assigned', 'patient.editor ann by_admitted_to_to_assigned',
      'bed.viewer ann by_bed_in_ward_to_assigned', 'bed.editor ann by_bed_in_ward_to_assigned', 'bed.can_clean ann by_bed_in_ward_to_assigned', 'bed.can_clean ann by_bed_in_ward_to_porter',
      'purchase_order.viewer ann by_ordered_from_to_viewer', 'shipment.viewer ann by_ships_to_to_assigned',
      'inventory_record.viewer ann by_at_facility_to_assigned', 'inventory_record.editor ann by_at_facility_to_assigned', 'inventory_record.can_adjust ann by_at_facility_to_assigned',
    ].sort());
    for (const name of names) for (const relation of granted[name]!) expect(yes.has(`${snake(name)}.${relation} ann ${relation}`), `${name}.${relation}`).toBe(true);
  });

  it.each([1, 2, 3])('agree on the rules of every pack, with random facts, seed %i', { timeout: 120_000 }, async (seed) => {
    const random = randomFrom(seed);
    const { compiled, model, names, permissions, granted } = everyPack();
    const { yes, total } = await compare({
      ...asCase(compiled), model, permissions,
      facts: async (facts) => {
        const tuples: Tuple[] = [];
        for (const name of names) {
          for (const id of IDS) {
            const object = `${snake(name)}:${id}`;
            const fields: Record<string, string> = {};
            for (const [key, behind] of Object.entries(BEHIND)) {
              if (behind.on !== name || random() < 0.2) continue;
              const target = IDS[Math.floor(random() * IDS.length)]!;
              if ('field' in behind) fields[behind.field] = target;
              else await facts.link(behind.link, ...(behind.objectIs === 'from' ? [id, target] as const : [target, id] as const));
              tuples.push({ user: `${snake(behind.to)}:${target}`, relation: key.split('.')[1]!, object });
            }
            await facts.object(name, id, fields);
            for (const relation of granted[name]!) {
              for (const user of USERS) {
                if (random() >= 0.2) continue;
                await facts.grant(name, id, relation, user);
                tuples.push({ user: `user:${user}`, relation, object });
              }
            }
          }
        }
        return tuples;
      },
    }, Object.fromEntries(names.map((name) => [name, IDS])));
    expect(yes.size / total).toBeGreaterThan(0.2);
    expect(yes.size / total).toBeLessThan(0.8);
  });
});
