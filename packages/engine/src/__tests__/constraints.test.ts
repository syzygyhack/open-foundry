import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { RuleEvaluator } from '@openfoundry/cel-evaluator';
import { parseOdl } from '@openfoundry/odl';
import type { ParsedSchema } from '@openfoundry/odl';
import type { PlatformError, RequestContext, StorageProvider } from '@openfoundry/spi';
import { EngineEventEmitter } from '../events/event-emitter.js';
import { InMemoryEventBus } from '../events/event-bus.js';
import { LinkManager } from '../links/link-manager.js';
import { validateLinkProperties, validateObjectProperties } from '../objects/validation.js';
import { constraintRules, ruleFacts } from '../rules/index.js';

const ctx: RequestContext = { tenantId: 't', actorId: 'a' };
const storage = { queryObjects: async () => ({ items: [], hasNextPage: false, totalCount: 0 }) } as unknown as StorageProvider;

let schema: ParsedSchema;
let rules: RuleEvaluator;

beforeAll(async () => {
  schema = parseOdl(`
type Ward @objectType {
  id: ID! @primary
  capacity: Int! @constraint(expr: "value > 0") @constraint(expr: "value / 2 * 2 == value")
  spare: Int @constraint(expr: "value >= 0") @constraint(expr: "value <= this.capacity")
  cost: Float @constraint(expr: "value > 0")
  code: String @constraint(expr: "value.matches('^[A-Z]+$') && size(value) <= 3")
  lead: String
  patients: [Patient!]! @link(type: "AdmittedTo", direction: INBOUND)
}
type Patient @objectType @constraint(expr: "this.left == null || this.left >= this.came") {
  id: ID! @primary
  came: Int!
  left: Int
  currentWard: Ward @link(type: "AdmittedTo", direction: OUTBOUND)
}
type Office @objectType @constraint(expr: "this.desk == null || size(this.people) > 0") {
  id: ID! @primary
  desk: String
  people: [Patient!]! @link(type: "WorksIn", direction: INBOUND)
}
type Badge @objectType @constraint(expr: "this.id != this.code") {
  id: ID! @primary
  code: String
}
type AdmittedTo @linkType(from: "Patient", to: "Ward", cardinality: MANY_TO_ONE) {
  priority: Int @constraint(expr: "value >= 1 && value <= 5")
  note: String
}
`);
  rules = await RuleEvaluator.start(constraintRules(schema));
});
afterAll(() => rules.close());

const messages = async (type: string, properties: Record<string, unknown>, changed?: string[]): Promise<string[]> => (
  await validateObjectProperties(schema, type, properties, ctx, storage, rules, changed && 'id', changed && new Set(changed))
).failures.map((f) => f.message);

describe('constraints', () => {
  it('evaluates any rule, with whole numbers as whole numbers', async () => {
    expect(await messages('Ward', { capacity: 4, spare: 4, cost: 0.5, code: 'ABC' })).toEqual([]);
    expect(await messages('Ward', { capacity: 5 })).toEqual(["Constraint violated on field 'capacity': value / 2 * 2 == value"]);
    expect(await messages('Ward', { capacity: 4, spare: 5 })).toEqual(["Constraint violated on field 'spare': value <= this.capacity"]);
    expect(await messages('Ward', { capacity: 4, cost: 0, code: 'abc' })).toEqual([
      "Constraint violated on field 'cost': value > 0",
      "Constraint violated on field 'code': value.matches('^[A-Z]+$') && size(value) <= 3",
    ]);
  });

  it('has nothing to say about an empty field, and gives those left out as null', async () => {
    expect(await messages('Ward', { capacity: 4, spare: null })).toEqual([]);
    expect(await messages('Patient', { came: 3 })).toEqual([]);
    expect(await messages('Patient', { came: 3, left: undefined })).toEqual([]);
    expect(await messages('Patient', { came: 3, left: 2 })).toEqual(["Constraint violated on 'Patient': this.left == null || this.left >= this.came"]);
  });

  it('checks on an update the fields that change, and the type with all of them', async () => {
    expect(await messages('Ward', { capacity: 5, spare: 1 }, ['spare'])).toEqual([]);
    expect(await messages('Ward', { capacity: 5, spare: 1 }, ['capacity'])).toHaveLength(1);
    expect(await messages('Patient', { came: 9, left: 2 }, ['came'])).toHaveLength(1);
  });

  it('does not ask about a value of the wrong type', async () => {
    expect(await messages('Ward', { capacity: 'many' })).toEqual(["Field 'capacity' has invalid type. Expected Int, got string"]);
  });

  it('refuses to guess the ID of an object that is still to be made', async () => {
    expect(await messages('Badge', { code: 'x' })).toEqual(["Constraint on 'Badge' cannot be checked: this.id != this.code"]);
    expect(await messages('Badge', { id: 'y', code: 'x' })).toHaveLength(1);
    // On an update it is known, and not for the caller to say.
    expect(await messages('Badge', { id: 'y', code: 'id' }, ['id', 'code'])).toHaveLength(1);
    expect(await messages('Badge', { code: 'x' }, ['code'])).toEqual([]);
    expect(await messages('Badge', { code: 'id' }, ['code'])).toEqual(["Constraint violated on 'Badge': this.id != this.code"]);
  });

  it('refuses what is not known, and everything when there is no evaluator', async () => {
    expect(await messages('Office', { desk: 'D1' })).toEqual([
      "Constraint on 'Office' cannot be checked: this.desk == null || size(this.people) > 0",
    ]);
    // Nor does it take the caller's word for a link.
    expect(await messages('Office', { desk: 'D1', people: ['x'] })).toHaveLength(1);
    const without = (type: string, properties: Record<string, unknown>) => validateObjectProperties(schema, type, properties, ctx, storage, undefined);
    expect((await without('Ward', { capacity: 4 })).failures.map((f) => f.message)).toEqual([
      "Constraint on field 'capacity' cannot be checked: value > 0",
      "Constraint on field 'capacity' cannot be checked: value / 2 * 2 == value",
    ]);
    expect((await validateLinkProperties(schema, 'AdmittedTo', { priority: 1 }, undefined)).valid).toBe(false);
    expect((await validateLinkProperties(schema, 'AdmittedTo', { note: 'x' }, undefined)).valid).toBe(true);
  });

  it('gives each rule its own ID', () => {
    const ids = constraintRules(schema).map((r) => r.id);
    expect(ids).toContain('Ward.capacity, constraint 2');
    expect(ids).toContain('Patient, constraint 1');
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('links written by the engine', () => {
  const setup = () => {
    const stored = { _id: 'l', _type: 'AdmittedTo', _fromId: 'p', _toId: 'w', _version: 1, priority: 2 };
    const store = {
      getObject: async (_: unknown, type: string, id: string) => ({ _type: type, _id: id }),
      getLinks: async () => ({ items: [], hasNextPage: false }),
      getLink: async () => stored,
      createLink: vi.fn(async () => stored),
      updateLink: vi.fn(async () => stored),
    };
    const links = new LinkManager({
      storage: store as unknown as StorageProvider, schema, rules, eventEmitter: new EngineEventEmitter(new InMemoryEventBus()),
    });
    return { store, links };
  };
  const refused = (field: string): Partial<PlatformError> => ({ code: 'VALIDATION_ERROR', message: expect.stringContaining(`'${field}'`) as string });

  it('meet their constraints when they are made', async () => {
    const { store, links } = setup();
    await expect(links.createLink('AdmittedTo', 'p', 'w', { priority: 6 }, ctx)).rejects.toMatchObject(refused('priority'));
    expect(store.createLink).not.toHaveBeenCalled();
    await links.createLink('AdmittedTo', 'p', 'w', { priority: 5 }, ctx);
    await links.createLink('AdmittedTo', 'p', 'w', undefined, ctx);
    expect(store.createLink).toHaveBeenCalledTimes(2);
  });

  it('and when they are changed', async () => {
    const { store, links } = setup();
    await expect(links.updateLink('AdmittedTo', 'l', { priority: 0 }, ctx)).rejects.toMatchObject(refused('priority'));
    expect(store.updateLink).not.toHaveBeenCalled();
    await links.updateLink('AdmittedTo', 'l', { note: 'x' }, ctx);
    expect(store.updateLink).toHaveBeenCalledOnce();
    // Refused if the link has changed since it was validated, or was not the one expected.
    await expect(links.updateLink('AdmittedTo', 'l', { note: 'y' }, ctx, undefined, 2)).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    expect(store.updateLink).toHaveBeenCalledWith(ctx, 'AdmittedTo', 'l', { note: 'x' }, 1);
  });
});

describe('what a rule sees', () => {
  const types = Object.fromEntries(Object.entries({ patient: 'Patient', other: 'Patient', this: 'Patient', value: 'Ward', wards: 'Ward' })
    .map(([variable, name]) => [variable, { name, isList: variable === 'wards' }]));

  it('is not known for a link or computed field without a value, at any depth, unlike one that is null', () => {
    const ward = { capacity: 4 };
    expect(ruleFacts(schema, types, { patient: { currentWard: ward }, other: { currentWard: null } }).unknown).toEqual([['patient', 'currentWard', 'patients']]);
    expect(ruleFacts(schema, types, { this: { came: 1 }, wards: [ward, ward] }).unknown).toEqual([['this', 'currentWard'], ['wards', '0', 'patients'], ['wards', '1', 'patients']]);
  });

  it('is of a reference the ID, and nothing else is known', () => {
    const { values, unknown } = ruleFacts(schema, types, { value: 'w1' });
    expect(values).toEqual({ value: { id: 'w1' } });
    expect(unknown).toEqual(['_type', 'capacity', 'spare', 'cost', 'code', 'lead', 'patients'].map((name) => ['value', name]));
  });

  it('goes by the declared types, and leaves the values themselves alone', () => {
    const [json, patient] = [{ _type: 'Patient', currentWard: 'x' }, { currentWard: 'w1' }];
    expect(ruleFacts(schema, types, { data: json })).toEqual({ values: { data: json }, unknown: [] });
    expect(ruleFacts(schema, types, { patient }).values).toEqual({ patient: { currentWard: { id: 'w1' } } });
    expect(patient).toEqual({ currentWard: 'w1' });
  });

  it('has days, times and durations as text, however the storage gives them', () => {
    const timed = parseOdl('type Stay @objectType { id: ID! @primary  day: Date  from: DateTime  length: Duration }');
    const stay = { day: new Date(1990, 6, 31), from: new Date('2026-07-01T09:00:00Z'), length: { days: 1, hours: 2, toPostgres: () => '' } };
    const given = (type: string, value: unknown) => ruleFacts(timed, { x: { name: type, isList: false } }, { x: value }).values['x'];
    expect(given('Stay', stay)).toEqual({ day: '1990-07-31', from: '2026-07-01T09:00:00.000Z', length: 'P1DT2H' });
    expect(given('Date', new Date(1990, 0, 1))).toBe('1990-01-01');
    const params = { fields: { on: { name: 'Date', isList: false }, all: { name: 'Date', isList: true }, data: { name: 'JSON', isList: false } } };
    const day = new Date(1990, 0, 1);
    expect(ruleFacts(timed, { params }, { params: { on: day, all: [day], data: { day: 'x' } } }).values).toEqual({ params: { on: '1990-01-01', all: ['1990-01-01'], data: { day: 'x' } } });
    expect(given('Stay', { day: '1990-07-31', from: null, length: 'PT2H' })).toEqual({ day: '1990-07-31', from: null, length: 'PT2H' });
  });

  it('ends where objects refer to each other', () => {
    const patient: Record<string, unknown> = {};
    patient['currentWard'] = { patients: patient };
    expect(ruleFacts(schema, types, { patient }).unknown).toEqual([]);
  });
});
