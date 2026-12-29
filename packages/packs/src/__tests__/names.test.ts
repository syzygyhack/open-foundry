import { describe, it, expect } from 'vitest';
import { buildSchema } from 'graphql';
import { generateGraphQLSchema, parseOdl } from '@openfoundry/odl';
import { checkNames } from '../names.js';
import { readOdl } from '../odl.js';
import type { Problem } from '../problems.js';

function namesIn(odl: string): Problem[] {
  const problems: Problem[] = [];
  const { definitions } = readOdl('a.odl', odl, problems);
  expect(problems).toEqual([]);
  checkNames(definitions.map((d) => ({ ...d, file: 'a.odl' })), problems);
  return problems;
}

const object = (name: string, field = 'name: String') => `type ${name} @objectType {\n  id: ID! @primary\n  ${field}\n}\n`;
const link = (name: string) => `type ${name} @linkType(from: "A", to: "B", cardinality: ONE_TO_ONE) {\n  id: ID! @primary\n}\n`;
const action = (name: string, param = 'a') => `type ${name} @actionType {\n  ${param}: Int @param\n}\n`;

describe('the names of a pack', () => {
  it('may be ordinary words, results among them', () => {
    const odl = ['Patient', 'LabResult', 'HTTPLog', 'Case', 'Event', 'Role', 'Icd10Code', 'Audit', 'Consent', 'Node', 'Pack', 'Search', 'Tenant'].map((n) => object(n)).join('')
      + link('AdmittedTo') + link('Relationship') + link('HasGP') + link('HasGp').replace('from: "A"', 'from: "C"') + action('AdmitPatient') + action('RecordLab') + action('RecordLabResult')
      + 'enum BedStatus { FREE }\nenum AntiMoneyLaunderingCustomerDueDiligenceReviewStatus { DONE }\n';
    expect(namesIn(odl)).toEqual([]);
  });

  it.each([
    ['a type in lower case', object('patient'), 1, /"patient" must start with a capital letter/],
    ['a type with an underscore', object('Lab_Result'), 1, /letters and digits/],
    ['a field that starts with a capital letter', object('Patient', 'Name: String'), 3, /"Name" must start with a small letter/],
    ['a field with an underscore in front', object('Patient', '_version: Int'), 3, /"_version"/],
    ['a parameter that rules already have', action('Admit', 'actor'), 2, /"actor"/],
    ['a name of the platform', object('User'), 1, /"User" is a name of the platform/],
    ['a name that is planned', object('AuditRecord'), 1, /name of the platform/],
    ['a field that every JavaScript object has', object('Patient', 'constructor: String'), 3, /"constructor" is a name that JavaScript gives/],
    ['a type that every JavaScript object has', object('Constructor'), 1, /"constructor".*JavaScript/],
    ['a word of the permission rules', object('Model'), 1, /permission rules/],
    ['a name that ends like a generated one', object('WardFilter'), 1, /ends in "Filter"/],
    ['an enum that ends like one', 'enum SortOrderBy { A }\n', 1, /ends in "OrderBy"/],
    ['a type called what an action returns', action('Lab') + object('LabResult'), 4, /"LabResult".*action type "Lab"/],
    ['a type that is another in the plural', object('Bed') + object('Beds'), 5, /"Beds" and "Bed".*GraphQL/],
    ['a type that is the history of another', object('Bed') + object('BedHistory'), 5, /"BedHistory" and "Bed".*table "bed_history"/],
    ['two types that are one in the permission rules', object('HttpLog') + object('HTTPLog'), 5, /permission rules "http_log"/],
    ['a type whose list has the name of a query', object('AvailableTool'), 1, /"AvailableTool" and the platform.*availableTools/],
    ['an action with the name of a mutation', action('RecordConsent'), 1, /"RecordConsent" and the platform.*recordConsent/],
    ['two types that differ only in capitals', object('LabTest') + object('Labtest'), 5, /REST path "\/labtests"/],
    ['two actions that differ only in capitals', action('CheckIn') + action('Checkin'), 4, /REST path "\/actions\/checkin"/],
    ['an action whose input is one of the platform', action('BulkAction'), 1, /"BulkAction" and the platform.*"BulkActionInput"/],
    ['an action with the name of a planned mutation', action('SubmitBulkAction'), 1, /submitBulkAction/],
    ['a type that would be the user of the permission rules', object('USER'), 1, /permission rules "user"/],
    ['a type that the REST description has', object('Pagination'), 1, /name of the platform/],
    ['a type that actions would make under the name of the caller', object('Actor'), 1, /"actor".*every rule has already/],
    ['an action whose result is one of the platform', action('Aggregate'), 1, /"Aggregate" and the platform.*"AggregateResult"/],
    ['a type whose filter is one of the platform', object('Tool'), 1, /"Tool" and the platform.*"ToolFilter"/],
    ['a type whose plural is itself', object('Staff').replace('@objectType', '@objectType(plural: "Staff")'), 1, /plural of "Staff".*differ/],
    ['a declared plural that is another type', object('Person').replace('@objectType', '@objectType(plural: "People")') + object('People'), 5, /"People" and "Person"/],
    ['a plural by the rules of English that is another type', object('Facility') + object('Facilities'), 5, /"Facilities" and "Facility"/],
    ['two types with one plural', object('Person').replace('@objectType', '@objectType(plural: "People")') + object('Human').replace('@objectType', '@objectType(plural: "People")'), 5, /"Human" and "Person".*"people"/],
    ['a plural that is another query of the same type', object('Case').replace('@objectType', '@objectType(plural: "CaseAggregate")'), 1, /"caseAggregate".*twice/],
    ['a declared plural whose search is another type', object('Person').replace('@objectType', '@objectType(plural: "People")') + object('SearchPeople'), 5, /"SearchPeople" and "Person".*"searchPeople"/],
    ['a declared plural that is a query of the platform', object('Gadget').replace('@objectType', '@objectType(plural: "AvailableTools")'), 1, /availableTools/],
    ['a declared plural that is a path of the platform', object('Deed').replace('@objectType', '@objectType(plural: "Actions")'), 1, /REST path "\/actions"/],
    ['two link types of one type that are one in the permission rules', link('HasGP') + link('HasGp'), 4, /"a\.has_gp"/],
    ['two unique fields with one index, of which the second would not be made', object('Visit', 'doctorCode: String @unique') + object('VisitDoctor', 'code: String @unique'), 5, /index "uq_visit_doctor_code"/],
    ['two unique fields whose index is one when PostgreSQL has cut its name', `type ${'Visit'.repeat(8)} @objectType {\n  id: ID! @primary\n  ${'code'.repeat(6)}A: String @unique\n  ${'code'.repeat(6)}B: String @unique\n}\n`, 1, /too long|index/],
    ['a unique field whose index has the name of a primary key', object('UqVisit') + object('Visit', 'pkey: String @unique'), 5, /index "uq_visit_pkey"/],
    ['a type whose table has the name of a primary key', object('Bed') + object('BedPkey'), 5, /"bed_pkey"/],
    ['a type whose table is the search index of a unique field', object('Visit', 'code: String @unique @searchable') + object('IdxVisitCode'), 5, /"idx_visit_code"/],
    ['a link type so long that its two indexes are one', link('A' + 'b'.repeat(54)), 1, /too long/],
    ['a type whose table is the index of another', object('Bed', 'code: String @indexed') + object('IdxBedCode'), 5, /"idx_bed_code"/],
    ['a link type too long for a table', link('A' + 'b'.repeat(63)), 1, /too long/],
    ['a name too long for a table', object('A' + 'b'.repeat(60)), 1, /too long/],
    ['a primary field of another name', 'type Patient @objectType {\n  code: ID! @primary\n}\n', 1, /primary field.*"id"/],
  ])('may not be %s', (_name, odl, line, message) => {
    const problems = namesIn(odl);
    expect(problems.map((p) => p.message).join('\n')).toMatch(message);
    expect(problems.map((p) => p.line)).toEqual([line]);
  });

  it('may not be anything that the API is made of', () => {
    const odl = `${object('Zed', 'text: String @searchable').replace('  text', '  b: Boolean\n  d: Date\n  t: DateTime\n  f: Float\n  i: Int\n  j: JSON\n  u: URI\n  g: GeoPoint\n  l: Duration\n  text')}${action('Zact')}`;
    const schema = buildSchema(generateGraphQLSchema(parseOdl(odl), { cdm: true }));
    const platform = Object.keys(schema.getTypeMap()).filter((name) => !name.startsWith('__') && !/Zed|Zact/.test(name));
    expect(platform.length).toBeGreaterThan(40);
    for (const name of platform) expect(namesIn(object(name)), name).not.toEqual([]);
    const inputs = platform.filter((name) => name.endsWith('Input'));
    expect(inputs.length).toBeGreaterThan(3);
    for (const name of inputs) expect(namesIn(action(name.slice(0, -'Input'.length))), name).not.toEqual([]);
    const results = platform.filter((name) => name.endsWith('Result'));
    expect(results.length).toBeGreaterThan(2);
    for (const name of results) expect(namesIn(action(name.slice(0, -'Result'.length))), name).not.toEqual([]);

    const fields = (type: 'Query' | 'Mutation') => Object.keys((type === 'Query' ? schema.getQueryType() : schema.getMutationType())!.getFields()).filter((name) => !/zed|zact/i.test(name));
    const upper = (name: string) => name[0]!.toUpperCase() + name.slice(1);
    for (const name of fields('Query')) expect(namesIn(object(upper(name))), name).not.toEqual([]);
    for (const name of fields('Mutation')) expect(namesIn(action(upper(name))), name).not.toEqual([]);
  });
});
