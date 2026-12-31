/** What a rule may ask, given what its names are. */
import { describe, expect, it } from 'vitest';
import { packRules } from '@openfoundry/actions';
import type { ActionManifest } from '@openfoundry/actions';
import { InvalidRulesError, RuleEvaluator, readRules } from '@openfoundry/cel-evaluator';
import { constraintRules, ruleFacts } from '@openfoundry/engine';
import { parseOdl } from '@openfoundry/odl';
import { checkRule } from '../rule-types.js';

const ODL = `
enum Status { ACTIVE GONE }
enum Kind { ACTIVE OTHER }
type Patient @objectType {
  id: ID! @primary
  name: String!
  status: Status!
  born: Date
  seen: DateTime
  stay: Duration
  site: URI
  age: Int
  weight: Float
  owes: Decimal
  alone: Boolean
  data: JSON
  kin: Patient
  doctor: Doctor
  ward: Ward @link(type: "In", direction: OUTBOUND)
  wards: [Ward!] @link(type: "In", direction: OUTBOUND)
  visits: Int @computed(fn: "countLinks", args: { type: "In", direction: OUTBOUND })
}
type Ward @objectType { id: ID! @primary  name: String  lead: Doctor  parent: Ward @link(type: "Within", direction: OUTBOUND) }
type Doctor @objectType { id: ID! @primary  name: String }
type In @linkType(from: "Patient", to: "Ward", cardinality: MANY_TO_MANY) { id: ID! @primary }
type Within @linkType(from: "Ward", to: "Ward", cardinality: MANY_TO_ONE) { id: ID! @primary }
type Act @actionType {
  patient: Patient! @param
  ward: Ward @param
  others: [Patient!] @param
  text: String @param
  kind: Kind @param
  status: Status @param
  tags: [String!] @param
  day: Date @param
  time: DateTime @param
  days: [Date!] @param
  place: GeoPoint @param
  times: [DateTime!] @param
  yes: Boolean @param
  count: Int @param
  limit: Decimal @param
  data: JSON @param
}`;

const check = (expression: string, odl = ODL): string[] => {
  const schema = parseOdl(odl);
  const manifest = {
    action: 'Act', preconditions: [{ expr: expression, error: 'x' }], effects: [], sideEffects: [],
  } as unknown as ActionManifest;
  const [rule] = packRules(schema, [manifest]).slice(-1);
  try {
    return checkRule(schema, rule!, readRules([rule!]).get(rule!.id)!);
  } catch (err) {
    if (err instanceof InvalidRulesError) return err.problems.map((p) => p.error);
    throw err;
  }
};

const ALLOWED = [
  'patient.owes > 0', 'patient.owes <= params.limit', "patient.owes == decimal('10.50')", 'patient.owes >= patient.age', 'patient.owes < 10.5', 'patient.owes in [10, 10.5, params.limit]', 'patient.owes != null', 'has(patient.owes) && patient.owes > 0',
  "(has(patient.owes) ? patient.owes : decimal('0')) < 30", 'patient.owes > decimal(params.text)', 'others.exists(p, p.owes > params.limit)',
  "patient.status == 'ACTIVE'", "'GONE' != patient.status", "patient.status in ['ACTIVE', 'GONE']", 'patient.status == params.status',
  'patient.ward.id == ward.id', 'patient.ward != null && patient.ward.parent.name != null', 'patient["ward"]["id"] == ward.id', 'patient.ward == null',
  'patient.kin.id != patient.id', 'patient.doctor == null', 'patient.ward.lead.id == patient.doctor.id', "patient.id == params.text",
  "patient.born == '1990-01-31'", 'patient.born < params.day', 'timestamp(patient.seen) == timestamp(params.time)', "timestamp(patient.seen) != timestamp('2026-01-31T10:00:00Z')", "duration(patient.stay) < duration('P1DT2H')", 'patient.seen != null',
  "timestamp(patient.born + 'T00:00:00Z') < timestamp(now)", "timestamp(now) + duration('PT2H') > timestamp(patient.seen)", 'timestamp(patient.seen).getFullYear() == 2026',
  "patient.stay != null && duration(patient.stay).getHours() >= 0", "patient.born in [params.day, '1990-01-31']",
  'timestamp(params.time) > timestamp(now)', "timestamp(now) - timestamp(patient.seen) > duration('PT2H')",
  "patient.site != 'https://example.org'", 'patient.age > 3', 'patient.age * 2 + 1 <= params.count', 'patient.weight >= 1.5', 'patient.age == patient.weight', 'double(patient.age) / 2.0 > 1.0', 'patient.weight * double(patient.age) > 10.5', 'patient.weight * 2.0 > 10.0', 'patient.age % 2 == 1', '-patient.age < 0',
  "(has(patient.age) ? patient.age : 0) != 30", "(has(patient.weight) ? patient.weight : 0) < 30", "(has(patient.name) ? patient.name : '') != 'x'", "(has(patient.status) ? patient.status : 'GONE') == 'ACTIVE'",
  '(has(patient.kin) ? patient.kin : patient).id != actor.id', "string(patient.status) != params.text", 'params.tags + [params.text] != []', "others[size(others) - 1].name != ''", "timestamp(patient.seen) != timestamp(params.data.seen)", 'params.data.n + 1.0 > 0', 'int(params.data.n) + 1 > 0', 'params.data.n > 3', "params.data.seen + 'x' != ''",
  "timestamp(now).getHours('Europe/London') >= 0", "timestamp(now).getHours('+01:00') >= 0", "timestamp(now) > timestamp(params.data.seen)", "int('3') == patient.age", "(params.yes ? params.data.s : '') != 'x'", '(params.yes ? params.data.n : 0) > 3', '(params.yes ? params.data.n : 0.0) + 1.0 > 0.0', '-(params.yes ? params.data.n : patient.weight) < 0', '(params.yes ? patient.alone : params.data.no)', 'params.days == [params.day]', 'timestamp(params.times[0]) == timestamp(params.time)', 'params.place != null', 'has(params.place)',
  "timestamp('2026-01-31T10:00:00.123456Z') == timestamp('2026-01-31T10:00:00.123Z')", "timestamp('2026-01-31T10:00:00.123456Z') == timestamp(params.data.exact)",
  'params.yes', '!params.yes || params.yes == true', 'params.yes != false', 'params.yes ? patient.alone : false',
  "actor.hasRole('admin')", "'admin' in actor.roles", "actor.type == 'user'", 'actor.id != params.text', "actor.roles.exists(r, r.startsWith('a'))",
  "patient.data.a.b[params.text] == 1", 'params.data == null', "params.data.list.all(x, x.y == 'z')", "'a' in patient.data", 'params.data == params.text',
  "others.all(p, p.status == 'ACTIVE' && p.kin.id != patient.id)", 'others.exists(p, p.id == patient.id)', 'size(others) > 0', 'others[0].ward == null',
  "others.filter(p, p.age > 3).all(p, p.name != '')", "others.map(p, p.id).exists(i, i == patient.id)", 'patient.id in others.map(p, p.id)', "'x' in params.tags", 'params.tags == []',
  "size(patient.name + 'x') < 9", 'has(patient.kin) && has(patient.ward.name)', "string(patient.age) == '3'", "['ACTIVE', 'GONE'].exists(s, s == patient.status)",
  "(params.yes ? patient : others[0]).name != ''", 'patient.name.size() > 2', "patient.name.matches('^A')", 'patient.age in [1, 2, params.count]', 'patient.born.size() == 10',
];

describe('a rule', () => {
  it.each(ALLOWED)('may say %s', (expression) => {
    expect(check(expression)).toEqual([]);
  });

  it.each([
    ['patient.nmae == null', /Patient has no field "nmae"/],
    ['0 < patient.owes', /write the Decimal first/],
    ['10.5 == patient.owes', /write the Decimal first/],
    ['patient.age in [patient.owes]', /write the Decimal first/],
    ["patient.owes == '10.50'", /decimal\('10\.50'\)/],
    ['patient.owes > params.text', /decimal\(params\.text\)/],
    ['patient.owes == params.data.n', /decimal\(params\.data\.n\)/],
    ['params.data.n < patient.owes', /decimal\(params\.data\.n\)/],
    ['patient.owes == patient.alone', /a Decimal, .* a Boolean/],
    ['patient.owes + params.limit > 0', /rules cannot calculate with a Decimal/],
    ['patient.owes * 2.0 > 0', /rules cannot calculate with a Decimal/],
    ['-patient.owes < 0', /no negative/],
    ['double(patient.owes) > 0.5', /double cannot take patient\.owes/],
    ['(has(patient.owes) ? patient.owes : 0) < 30', /different types/],
    ["decimal('1e5') < patient.owes", /not a Decimal/],
    ['patient["nmae"] == null', /Patient has no field "nmae"/],
    ['patient.ward.nmae == null', /Ward has no field "nmae"/],
    ["others.exists(p, p.nmae == 'x')", /Patient has no field "nmae"/],
    ["others.filter(p, true)[0].nmae == 'x'", /Patient has no field "nmae"/],
    ['patient._version > 1', /Patient has no field "_version"/],
    ['patient.wards == null', /patient\.wards is a list of links/],
    ['size(patient.wards) > 0', /patient\.wards is a list of links/],
    ['patient.visits > 0', /patient\.visits is a count/],
    ['others.exists(p, p.ward == null)', /p\.ward is a link/],
    ["patient.kin.name == 'x'", /only the "id" of patient\.kin is known/],
    ["patient.name.first == 'x'", /patient\.name has no fields/],
    ['params.nothing == null', /no parameter "nothing"/],
    ['params.patient == null', /"patient" is an object/],
    ['text == null', /write params\.text/],
    ["actor.name == 'x'", /actor has no field "name"/],
    ["patient.status == 'ACTVE'", /"ACTVE" is not a value of Status/],
    ["patient.status in ['ACTIVE', 'GNOE']", /"GNOE" is not a value of Status/],
    ["['ACTIVE', 'GNOE'].exists(s, s == patient.status)", /"GNOE" is not a value of Status/],
    ['patient.status == params.kind', /patient\.status, a Status, .* params\.kind, a Kind/],
    ['patient.status == params.text', /a Status, .* a String/],
    ['patient.status == null || patient.age == params.text', /an Int, .* a String/],
    ["patient.age == '3'", /an Int, .* a text/],
    ['patient.alone == 1', /a Boolean, .* an Int/],
    ["patient.born == 'yesterday'", /"yesterday" is not a Date/],
    ['patient.born == params.time', /timestamp\(patient\.born \+ 'T00:00:00Z'\)/],
    ['patient.name in params.data.x || patient.age in params.tags', /an Int, .* a String/],
    ['patient == others[0]', /compare their "id"/],
    ['patient.ward == ward', /compare their "id"/],
    ['patient.doctor == params.text', /compare its "id"/],
    ['patient in others', /compare their "id"/],
    ['[patient] == others', /compare their "id"/],
    ["'ward' in patient", /has\(\)/],
    ["patient.exists(f, f == 'ward')", /only go through a list, and patient is an object/],
    ['size(patient) > 3', /size cannot take patient, which is an object/],
    ['patient[params.text] == null', /depends on a value/],
    ['others[params.count].ward == null', /links are only followed from a parameter/],
    ['timestamp(patient.seen) != params.data.seen', /write timestamp\(\) around it/],
    ["params.data.stay == duration('PT1H')", /write duration\(\) around it/],
    ["{'a': patient}.a.name == ''", /no maps/],
    ["(params.yes ? patient : ward).name == ''", /cannot tell what/],
    ['patient.seen > now', /timestamp\(\)/],
    ['patient.stay > params.text', /duration\(\)/],
    ["patient.status > 'ACTIVE'", /have no order/],
    ['patient.name > 3', /a String, .* an Int/],
    ['timestamp(now) == params.time', /write timestamp\(\) around both/],
    ['patient.seen == params.time', /write timestamp\(\) around both/],
    ["patient.seen != '2026-01-31T10:00:00Z'", /write timestamp\(\) around both/],
    ["patient.stay == 'PT60M'", /write duration\(\) around both/],
    ["timestamp(now) + duration('PT2H') != patient.seen", /write timestamp\(\) around both/],
    ["(has(patient.status) ? patient.status : 'ACTIVE') != 'ACTVE'", /"ACTVE" is not a value of Status/],
    ["(has(patient.status) ? patient.status : 'ACTVE') == 'ACTIVE'", /"ACTVE" is not a value of Status/],
    ["(has(patient.age) ? patient.age : 0) != '30'", /an Int, .* a text/],
    ["[patient.age, 0].all(n, n != '30')", /an Int, .* a text/],
    ["patient.status != b'ACTIVE'", /no maps, bytes/],
    ["!(patient.status in {'ACTVE': 1})", /no maps/],
    ['patient.status != string', /"string" is no value/],
    ['patient.status != (params.yes ? params.text : params.status)', /different types, a String and a Status/],
    ["patient.status != patient.status + 'X'", /they do not go together/],
    ['patient == (params.yes ? patient : others[0])', /compare their "id"/],
    ['(params.yes ? patient : others[0]).ward != null', /links are only followed from a parameter/],
    ['[patient][0].ward != null', /links are only followed from a parameter/],
    ['dyn(patient).ward != null', /links are only followed from a parameter/],
    ['[[patient]].all(g, g[0].ward != null)', /links are only followed from a parameter/],
    ['patient.weight * 2 > 100', /write double\(\).* or 2\.0/],
    ['patient.weight * patient.age > 1.0', /write double\(\)/],
    ['patient.weight % patient.weight == 0.0', /only whole numbers have a remainder/],
    ['patient.name + patient.age == null', /they do not go together/],
    ["patient.born < 'yesterday'", /"yesterday" is not a Date/],
    ["patient.born > '2026/01/01'", /"2026\/01\/01" is not a Date/],
    ['timestamp(patient.born) < timestamp(now)', /timestamp\(patient\.born \+ 'T00:00:00Z'\)/],
    ["duration('P2H') > duration('PT1H')", /not a duration: "P2H"/],
    ["timestamp(now) + duration('1us') > timestamp(now)", /not a duration: "1us"/],
    ["duration('P200000D') > duration('PT0S')", /not a duration: "P200000D"/],
    ["timestamp(now).getHours('BST') >= 9", /unknown time zone BST/],
    ["timestamp(now).getHours('europe/london') >= 9", /unknown time zone/],
    ["int('abc') == 1", /'?string'? to '?int'?/],
    ["double('abc') == 1.0", /'?string'? to '?double'?/],
    ['params.data.t < timestamp(now)', /write timestamp\(\) around it/],
    ['[timestamp(now)] != params.data.list', /write timestamp\(\) around it/],
    ['(params.yes ? timestamp(now) : params.data.t) == null', /different types, a timestamp and JSON/],
    ["(params.yes ? params.data.seen : patient.seen) < '2026-07-01T09:30:00+01:00'", /write timestamp\(\) around both/],
    ["(params.yes ? params.data.stay : patient.stay) == 'PT26H'", /write duration\(\) around both/],
    ['(params.yes ? params.data.n : 0) + 1.0 > 0', /do not go together/],
    ["(params.yes ? params.data.s : patient.status) != 'ACTVE'", /"ACTVE" is not a value of Status/],
    ['params.place.lat > 0.0', /has no fields: it is a GeoPoint/],
    ["params.place['lat'] > 0.0", /is a GeoPoint/],
    ["([params.place] + params.data)[0]['lat'] > 0.0", /is a GeoPoint/],
    ["(params.data + [patient])[0].ward != null", /are of different types, an object and JSON|are of different types, JSON and an object/],
    ["([patient.status] + params.data)[0] != 'ACTVE'", /"ACTVE" is not a value of Status/],
    ['params.place == params.place', /can only be compared with null/],
    ['params.data != params.place', /can only be compared with null/],
    ['params.place in [params.data]', /can only be compared with null/],
    ["'lat' in params.place", /is not a list: it is a GeoPoint/],
    ['size(params.place) > 0', /size cannot take params\.place, which is a GeoPoint/],
    ['params.place < params.place', /cannot be more or less/],
    ["params.place.exists(k, k == 'lat')", /only go through a list/],
    ['timestamp(now) in params.data.list', /write timestamp\(\) around it/],
    ['patient.seen != params.data.seen', /write timestamp\(\) around both/],
    ['params.data.n + 1 > 0', /numbers in JSON are Floats/],
    ['params.data.n % 2 == 0', /numbers in JSON are Floats/],
    ['params.data.t.getFullYear() == 2026', /getFullYear cannot take/],
    ['now.getFullYear() == 2026', /getFullYear cannot take now, which is a DateTime/],
    ["patient.age.startsWith('3')", /startsWith cannot take patient\.age/],
    ['patient.name.startsWith(patient.age)', /startsWith cannot take patient\.age/],
    ['actor.hasRole(patient.age)', /takes the name of a role/],
    ["others[-1].name == 'x'", /depends on a value/],
    ["others[1.0].name == 'x'", /depends on a value/],
    ["patient.name[0] == 'A'", /has no parts/],
    ['dyn(type(patient.age)) != null', /cannot use the function type/],
    ['params.yes > false', /cannot be more or less/],
    ["patient.hasRole('x')", /only the actor/],
    ['patient.name', /yes or no, and patient\.name is a String/],
    ['!patient.age', /yes or no, and patient\.age is an Int/],
    ['patient.name && true', /yes or no, and patient\.name is a String/],
    ['patient', /yes or no, and patient is an object/],
    ['patient.name ? true : false', /yes or no, and patient\.name is a String/],
  ])('may not say %s', (expression, message) => {
    const problems = check(expression);
    expect(problems.join('\n')).toMatch(message);
    expect(problems).toHaveLength(1);
  });

  it('has an answer when it runs, if it is allowed', async () => {
    const schema = parseOdl(ODL);
    const manifest = { action: 'Act', preconditions: ALLOWED.map((expr) => ({ expr, error: 'x' })), effects: [], sideEffects: [] } as unknown as ActionManifest;
    const rules = packRules(schema, [manifest]);
    const evaluator = await RuleEvaluator.start(rules, { limits: { threads: 1 } });
    const patient = {
      id: 'p1', name: 'Ada', status: 'ACTIVE', born: '1990-01-31', seen: '2026-01-31T10:00:00.000Z', stay: 'P1DT2H',
      site: 'https://example.org', age: 41, weight: 60, owes: '10.500000000', alone: true, data: { a: { b: { 11: 1 } } }, kin: 'p2', doctor: 'd1',
    };
    const ward = { id: 'w1', name: 'A', lead: 'd1', parent: { id: 'w2', name: 'B', lead: null } };
    const params = { text: '11', kind: 'OTHER', status: 'GONE', tags: ['x'], place: { lat: 51.5, lon: -0.1 }, day: '2026-01-31', days: ['2026-01-31'], time: '2026-01-31T11:00:00+01:00', times: ['2026-01-31T10:00:00Z'], yes: true, count: 3, limit: '10.50', data: { list: [{ y: 'z' }], seen: '2026-01-31T10:00:00Z', exact: '2026-01-31T10:00:00.123999Z', n: 4, s: 'y', no: false } };
    const values = {
      ...params, patient: { ...patient, ward }, ward, others: [{ ...patient, ward: null }], params,
      actor: { id: 'u', type: 'user', roles: ['admin'] }, now: '2026-02-01T00:00:00.000Z',
    };
    try {
      const answers = new Map<string, boolean>();
      for (const rule of rules) {
        const facts = ruleFacts(schema, rule.types, values);
        answers.set(rule.expression, await evaluator.evaluate(rule.id, facts.values, { unknown: facts.unknown }).catch((err: unknown) => { throw new Error(`${rule.expression}: ${String(err)}`); }));
      }
      for (const yes of ["patient.owes == decimal('10.50')", 'patient.owes <= params.limit', 'patient.owes in [10, 10.5, params.limit]', "patient.born == '1990-01-31'", 'timestamp(patient.seen) == timestamp(params.time)', 'timestamp(patient.seen).getFullYear() == 2026', 'params.days == [params.day]', 'timestamp(params.times[0]) == timestamp(params.time)',
        ...ALLOWED.filter((rule) => rule.includes('.123456Z'))]) expect(answers.get(yes), yes).toBe(true);
      expect(answers.get('patient.owes < 10.5')).toBe(false);
      expect(answers.get("duration(patient.stay) < duration('P1DT2H')")).toBe(false);
    } finally {
      await evaluator.close();
    }
  });

  it('is told of every mistake, each once', () => {
    expect(check("others.all(p, p.nmae == 'x' && p.nmae != 'y') && patient.age == 'x'")).toHaveLength(2);
  });
});

describe('a constraint', () => {
  const constraint = (field: string, expr: string) => {
    const schema = parseOdl(ODL.replace(new RegExp(`(type Patient[^]*?\\n  ${field}: \\S+)`), `$1 @constraint(expr: ${JSON.stringify(expr)})`));
    const [rule] = constraintRules(schema);
    return checkRule(schema, rule!, readRules([rule!]).get(rule!.id)!);
  };
  it('knows the field and the object, with no links', () => {
    expect(constraint('age', "value > 0 && this.status == 'ACTIVE' && this.age < 200")).toEqual([]);
    expect(constraint('kin', 'value.id != this.doctor.id')).toEqual([]);
    expect(constraint('age', "value == 'x'")).toEqual([expect.stringMatching(/an Int, .* a text/)]);
    expect(constraint('age', 'this.ward != null')).toEqual([expect.stringMatching(/this\.ward is a link/)]);
    expect(constraint('kin', "value.name == 'x'")).toEqual([expect.stringMatching(/only the "id" of value is known/)]);
  });
});
