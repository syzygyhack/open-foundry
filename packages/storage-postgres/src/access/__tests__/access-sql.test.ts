import { AccessRuleError, parseAccessRules, parseOdl } from '@openfoundry/odl';
import { describe, expect, it } from 'vitest';
import { createAccessSql } from '../index.js';
import type { ObjectRelationSource } from '../index.js';

const LONG = 'x'.repeat(63);
const ODL = `
  type Ward @objectType { id: ID! @primary name: String }
  type Bed @objectType {
    id: ID! @primary
    name: String
    ward: Ward
    wards: [Ward!]
    linked: Ward @link(type: "BedInWard", direction: OUTBOUND)
    worked_out: Ward @computed(fn: "x")
    ___tenantId: Ward
    slot: Time
    ${LONG}a: String
    ${LONG}b: Ward
  }
  type Time @objectType { id: ID! @primary name: String }
  type Room @objectType { ward: Ward! @primary name: String }
  type BedInWard @linkType(from: "Bed", to: "Ward", cardinality: MANY_TO_ONE) { id: ID! @primary }`;
const RULES = `type user
type ward
  relations
    define viewer: [user]
type bed
  relations
    define in_ward: [ward]
    define viewer: viewer from in_ward`;

const make = (source?: ObjectRelationSource, rules = RULES, odl = ODL) =>
  createAccessSql({ rules: parseAccessRules(rules), schema: parseOdl(odl), sources: source ? { 'bed.in_ward': source, 'room.in_ward': source } : {} });

describe('SQL for permissions', () => {
  it('accepts a link, from either end, and a reference', () => {
    expect(() => make({ kind: 'link', link: 'BedInWard', objectIs: 'from' })).not.toThrow();
    expect(() => make({ kind: 'reference', field: 'ward' })).not.toThrow();
    const turned = ODL.replace('from: "Bed", to: "Ward"', 'from: "Ward", to: "Bed"');
    expect(() => make({ kind: 'link', link: 'BedInWard', objectIs: 'to' }, RULES, turned)).not.toThrow();
  });

  it.each<[string, ObjectRelationSource | undefined]>([
    ['nothing is named', undefined],
    ['a link that does not exist', { kind: 'link', link: 'Nowhere', objectIs: 'from' }],
    ['a link from the wrong end', { kind: 'link', link: 'BedInWard', objectIs: 'to' }],
    ['a field that does not exist', { kind: 'reference', field: 'nowhere' }],
    ['a field of another type', { kind: 'reference', field: 'name' }],
    ['a list', { kind: 'reference', field: 'wards' }],
    ['a link field', { kind: 'reference', field: 'linked' }],
    ['a computed field', { kind: 'reference', field: 'worked_out' }],
    ['a field stored in a system column', { kind: 'reference', field: '___tenantId' }],
    ['a field that PostgreSQL stores in the same column as another', { kind: 'reference', field: `${LONG}b` }],
  ])('refuses %s, with the line', (_what, source) => {
    let error: unknown;
    try { make(source); } catch (err) { error = err; }
    expect(error).toBeInstanceOf(AccessRuleError);
    expect((error as AccessRuleError).line).toBe(7);
  });

  it('refuses a reference whose column is not text, as with a type named like a scalar', () => {
    const rules = RULES.replace('type ward', 'type time').replace('[ward]', '[time]');
    expect(() => make({ kind: 'reference', field: 'slot' }, rules)).toThrow(/line 7/);
  });

  it('refuses a primary field as a reference', () => {
    expect(() => make({ kind: 'reference', field: 'ward' }, RULES.replace('type bed', 'type room'))).toThrow(/line 7/);
  });

  it('refuses rules for a type that is not in the schema', () => {
    expect(() => make({ kind: 'reference', field: 'ward' }, `${RULES}\ntype ghost\n  relations\n    define viewer: [user]`)).toThrow(/line 9.*"ghost"/);
  });

  it('refuses two types with one name in the rules', () => {
    const both = `${ODL}\n type APIKey @objectType { id: ID! @primary name: String }\n type ApiKey @objectType { id: ID! @primary name: String }`;
    expect(() => make({ kind: 'reference', field: 'ward' }, RULES, both)).toThrow(/APIKey and ApiKey are both "api_key"/);
  });

  it('refuses a permission that is not defined, an object relation, and an unsafe alias', () => {
    const sql = make({ kind: 'reference', field: 'ward' });
    expect(() => sql.check('bed', 'nothing')).toThrow(/no permission/);
    expect(() => sql.list('bed', 'in_ward')).toThrow(/no permission/);
    for (const alias of ['X', '_x', 'a b', 'a"', 'a'.repeat(64)]) expect(() => sql.condition('bed', 'viewer', alias), alias).toThrow(/Not an alias/);
  });
});
