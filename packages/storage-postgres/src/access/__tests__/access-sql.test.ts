import { AccessRuleError, parseAccessRules, parseOdl } from '@openfoundry/odl';
import { describe, expect, it } from 'vitest';
import { createAccessSql } from '../index.js';
import type { AccessSql, ConsentRules, ObjectRelationSource, SubjectSource } from '../index.js';
import { consent, rules, schema, sources } from './hospital.js';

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
  createAccessSql({ rules: parseAccessRules(rules), schema: parseOdl(odl), sources: source ? { [rules.includes('type room') ? 'room.in_ward' : 'bed.in_ward']: source } : {} });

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

  it('refuses a source for something that is no object relation', () => {
    const rules = parseAccessRules(RULES);
    const [schema, inWard] = [parseOdl(ODL), { kind: 'reference', field: 'ward' } as const];
    // Among them a relation that users are given: the link would look as if it gave access.
    for (const extra of ['ward.viewer', 'bed.viewer', 'Bed.in_ward', 'bed.in_ward.x', 'ghost.in_ward']) {
      expect(() => createAccessSql({ rules, schema, sources: { 'bed.in_ward': inWard, [extra]: inWard } }), extra).toThrow(/no object relation is called/);
    }
  });

  it.each<[string, unknown]>([
    ['a kind that does not exist', { kind: 'ref', field: 'ward' }],
    ['no end', { kind: 'link', link: 'BedInWard' }],
    ['a wrong end', { kind: 'link', link: 'BedInWard', objectIs: 'FROM' }],
  ])('refuses a source with %s', (_what, source) => {
    expect(() => make(source as ObjectRelationSource)).toThrow(/line 7.*is not a link or a reference/);
  });

  it('refuses two types with one name in the rules', () => {
    const both = `${ODL}\n type APIKey @objectType { id: ID! @primary name: String }\n type ApiKey @objectType { id: ID! @primary name: String }`;
    expect(() => make({ kind: 'reference', field: 'ward' }, RULES, both)).toThrow(/APIKey and ApiKey are both "api_key"/);
  });

  it('refuses a permission that is not defined, an object relation, and an unsafe alias', () => {
    const { permissionOnly: sql } = make({ kind: 'reference', field: 'ward' });
    expect(() => sql.check('bed', 'nothing')).toThrow(/no permission/);
    expect(() => sql.list('bed', 'in_ward')).toThrow(/no permission/);
    for (const alias of ['X', '_x', 'a b', 'a"', 'a'.repeat(64)]) expect(() => sql.condition('bed', 'viewer', alias), alias).toThrow(/Not an alias/);
  });
});

describe('consent settings', () => {
  const make = (changes: Partial<ConsentRules>, only?: ConsentRules): AccessSql => createAccessSql({ rules, schema, sources, consent: only ?? { ...consent, ...changes } });
  const withSubject = (type: string, ...subjects: SubjectSource[]) => () => make({ subjects: { ...consent.subjects, [type]: subjects } });

  it('accepts those of the hospital', () => {
    expect(() => make({})).not.toThrow();
  });

  it('refuses rules with a type of which it is not said whom it is about', () => {
    expect(() => make({}, { subjects: { patient: [{ kind: 'self' }] }, purposes: { patient: 'CARE' } })).toThrow(/not said whom "\w+" is about/);
    const { transfer: _, ...others } = consent.subjects;
    expect(() => make({ subjects: others })).toThrow(/not said whom "transfer" is about/);
  });

  it('does not answer questions of consent without settings for it', () => {
    const { withConsent } = createAccessSql({ rules, schema, sources });
    for (const ask of [withConsent.check, withConsent.list]) expect(() => ask('patient', 'viewer')).toThrow(/not said whom/);
    expect(() => withConsent.condition('patient', 'viewer', 'x')).toThrow(/not said whom/);
  });

  it('does not take an enum for the type of a person', () => {
    const other = parseOdl('enum PATIENT { YES } type Patient @objectType { id: ID! @primary name: String } type Note @objectType { id: ID! @primary answer: PATIENT }');
    const own = parseAccessRules('type user\ntype patient\n  relations\n    define viewer: [user]\ntype note\n  relations\n    define viewer: [user]');
    expect(() => createAccessSql({
      rules: own, schema: other, sources: {}, consent: { subjects: { patient: [{ kind: 'self' }], note: [{ kind: 'reference', field: 'answer', required: true }] }, purposes: { patient: 'CARE' } },
    })).toThrow(/does not lead from "note" to a person/);
  });

  it('refuses settings that the lock would not see', () => {
    const inherited = Object.create(sources) as typeof sources;
    expect(() => createAccessSql({ rules, schema, sources: inherited })).toThrow(/nothing is named for "patient.admitted_to"/);
  });

  it('does not find an exemption that nobody wrote', () => {
    const other = parseOdl('type Constructor @objectType { id: ID! @primary name: String }');
    const own = parseAccessRules('type user\ntype constructor\n  relations\n    define viewer: [user]');
    const settings = { subjects: { constructor: [{ kind: 'self' as const }] }, purposes: { constructor: 'CARE' }, exemptions: {} };
    expect(createAccessSql({ rules: own, schema: other, sources: {}, consent: settings }).withConsent.check('constructor', 'viewer')).not.toContain('opt_outs');
  });

  it.each<[string, () => unknown]>([
    ['a field that does not exist', withSubject('transfer', { kind: 'reference', field: 'nobody', required: true })],
    ['a field that holds no object', withSubject('patient', { kind: 'self' }, { kind: 'reference', field: 'name', required: false })],
    ['a field that leads to no person', withSubject('bed', { kind: 'reference', field: 'ward', required: false })],
    ['a link that does not exist', withSubject('report', { kind: 'link', link: 'Nowhere', objectIs: 'from', required: true })],
    ['a link from the wrong end', withSubject('report', { kind: 'link', link: 'ReportAbout', objectIs: 'to', required: true })],
    ['a link of another type', withSubject('notice', { kind: 'link', link: 'ReportAbout', objectIs: 'from', required: true })],
    ['a link that leads to no person', withSubject('pump', { kind: 'link', link: 'PumpAtBed', objectIs: 'from', required: false })],
    ['a type that does not exist', withSubject('ghost', { kind: 'self' })],
    ['a link without an end', withSubject('notice', { kind: 'link', link: 'NamedIn', required: false } as unknown as SubjectSource)],
    ['a person who may or may not be required', withSubject('transfer', { kind: 'reference', field: 'patient' } as unknown as SubjectSource)],
    ['a kind of person that does not exist', withSubject('transfer', { kind: 'ref', field: 'patient', required: true } as unknown as SubjectSource)],
    ['an exemption with an unknown relation', () => make({ exemptions: { patient: 'friend' } })],
    ['an exemption for something that is no person', () => make({ exemptions: { ward: 'viewer' } })],
    ['a person without a purpose', () => make({ purposes: { customer: 'KYC' } })],
    ['an empty purpose', () => make({ purposes: { ...consent.purposes, patient: '' } })],
    ['a purpose of something that is no person', () => make({ purposes: { ...consent.purposes, ward: 'CARE' } })],
    ['a type that does not exist, about nobody', withSubject('ghost')],
    ['a field that does not exist, of a type that does not exist', withSubject('ghost', { kind: 'reference', field: 'patient', required: true })],
  ])('refuses %s', (_what, build) => {
    expect(build).toThrow();
  });
});
