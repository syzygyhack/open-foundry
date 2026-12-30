import { describe, expect, it } from 'vitest';
import { parseOdl } from '@openfoundry/odl';
import type { ActionManifest } from '@openfoundry/actions';
import { parse } from 'yaml';
import { checkManifest } from '../values.js';

const schema = parseOdl(`
enum Status { ACTIVE GONE }
enum Other { ACTIVE }
type Patient @objectType {
  id: ID! @primary
  name: String!
  number: String! @immutable
  status: Status!
  notes: String
  born: Date
  seen: DateTime
  stay: Duration
  site: URI
  age: Int
  weight: Float
  alone: Boolean @default(value: false)
  origin: String @readonly
  data: JSON
  place: GeoPoint
  doctor: Doctor
  ward: Ward @link(type: "In", direction: OUTBOUND)
  wards: [Ward!] @link(type: "In", direction: OUTBOUND)
  visits: Int @computed(fn: "countLinks", args: { type: "In" })
}
type Ward @objectType { id: ID! @primary  name: String!  lead: Doctor  beds: Int! @default(value: 1) }
type Doctor @objectType { id: ID! @primary  name: String! }
type In @linkType(from: "Patient", to: "Ward", cardinality: MANY_TO_ONE) { id: ID! @primary  since: DateTime!  note: String }
type Act @actionType {
  patient: Patient! @param
  ward: Ward @param
  others: [Patient!] @param
  doctor: Doctor @param
  text: String @param
  ref: ID @param
  status: Status @param
  other: Other @param
  day: Date @param
  time: DateTime @param
  stay: Duration @param
  site: URI @param
  count: Int @param
  amount: Float @param
  yes: Boolean @param
  tags: [String!] @param
  data: JSON @param
  place: GeoPoint @param
}`);

const check = (rest: string): string[] => {
  const manifest = { preconditions: [], effects: [], sideEffects: [], ...parse(`action: Act\n${rest}`) as Pick<ActionManifest, 'action'> };
  return checkManifest(schema, manifest).map(({ at, message }) => `${at.join('.')}: ${message}`);
};
const effect = (...effects: string[]): string[] => check(`effects:\n${effects.map((e) => `  - ${e}\n`).join('')}`);
const set = (field: string, value: string): string[] => effect(`{ type: updateObject, target: patient, set: { ${field}: ${value} } }`);

describe('a value of a field', () => {
  it.each([
    ['notes', `"'ACTIVE'"`], ['notes', 'params.text'], ['notes', 'patient.name'], ['notes', 'actor.id'], ['notes', 'patient.id'], ['notes', 'params.status'], ['notes', 'null'],
    ['notes', 'patient.ward.name'], ['notes', 'patient.ward.lead.id'], ['notes', 'patient.site'], ['notes', 'params.data.a.b'],
    ['status', `"'ACTIVE'"`], ['status', 'params.status'], ['status', 'params.data.status'],
    ['born', 'params.day'], ['born', `"'2026-01-31'"`], ['seen', 'now'], ['seen', 'params.time'], ['seen', `"'2026-01-31T10:00:00Z'"`],
    ['stay', 'params.stay'], ['stay', `"'PT2H'"`], ['stay', `"'P7Y'"`], ['stay', `"'P2W'"`], ['place', 'params.place'], ['data', 'params.place'], ['place', 'params.data'], ['site', 'params.site'], ['site', `"'https://example.org'"`],
    ['age', '3'], ['age', 'params.count'], ['weight', '3'], ['weight', '2.5'], ['weight', 'params.count'], ['weight', 'params.amount'],
    ['alone', 'true'], ['alone', 'params.yes'], ['alone', 'null'],
    ['data', 'params.data'], ['data', 'params.tags'], ['data', '3'], ['data', 'params.yes'],
    ['doctor', 'doctor'], ['doctor', 'patient.ward.lead'], ['doctor', 'patient.doctor'], ['doctor', 'null'],
  ])('%s can be %s', (field, value) => {
    expect(set(field, value)).toEqual([]);
  });

  it.each([
    ['status', 'ACTIVE', /"ACTIVE" is not a name here\. For a text write "'ACTIVE'"/],
    ['notes', '"Seen today"', /"Seen today" is not a name here\. For a text write "'Seen today'"/],
    ['notes', 'text', /write params\.text instead of text/],
    ['notes', 'params.txet', /no parameter "txet"/],
    ['notes', 'patient.nmae', /Patient has no field "nmae"/],
    ['notes', 'patient.wards', /list of links/],
    ['age', 'patient.visits', /is a count/],
    ['notes', 'patient.doctor.name', /only the "id"/],
    ['notes', 'patient', /patient is an object: write patient\.id for its ID/],
    ['notes', 'patient.doctor', /patient\.doctor is an object: write patient\.doctor\.id/],
    ['notes', 'params.patient', /write patient\.id/],
    ['notes', 'actor', /actor is an object/],
    ['notes', 'params.count', /"notes" is a String, and params\.count an Int/],
    ['notes', 'params.tags', /"notes" is a String, and params\.tags a list/],
    ['notes', 'params.time', /"notes" is a String, and params\.time a DateTime/],
    ['notes', '3', /must be text/],
    ['notes', `"'\${SECRET}'"`, /only in the "url" and "headers" of a webhook/],
    ['status', `"'ACTVE'"`, /"ACTVE" is not a value of Status. It has: ACTIVE, GONE/],
    ['status', 'params.text', /"status" is a Status, and params\.text a String/],
    ['status', 'params.other', /"status" is a Status, and params\.other an Other/],
    ['born', `"'2026-02-30'"`, /must be a day/],
    ['born', 'params.text', /a Date, and params\.text a String/],
    ['born', 'now', /a Date, and now a DateTime/],
    ['stay', `"'2h'"`, /must be a duration/],
    ['notes', 'params.place', /"notes" is a String, and params\.place a GeoPoint/],
    ['notes', 'patient.place.lat', /patient\.place has no fields: it is a GeoPoint/],
    ['age', 'patient.place', /an Int, and patient\.place a GeoPoint/],
    ['site', `"'example'"`, /must be a URI/],
    ['age', '2.5', /must be a whole number/],
    ['age', '3000000000', /at most 32 bits/],
    ['age', 'params.amount', /an Int, and params\.amount a Float/],
    ['age', `"'3'"`, /must be a whole number/],
    ['alone', `"'true'"`, /must be true or false/],
    ['data', `"'a'"`, /cannot be a text/],
    ['data', 'params.text', /JSON, and params\.text a String/],
    ['data', 'others', /list of objects/],
    ['doctor', 'patient', /"doctor" is a Doctor, and patient a Patient/],
    ['doctor', 'doctor.id', /"doctor" is a Doctor, and doctor\.id an ID: write doctor/],
    ['doctor', `"'d1'"`, /"doctor" is a Doctor/],
    ['doctor', 'params.data.doctor', /"doctor" is a Doctor/],
    ['name', 'null', /"name" must have a value/],
    ['number', 'params.text', /"number" is @immutable/],
    ['origin', 'params.text', /"origin" is @readonly/],
    ['ward', 'ward', /"ward" is a link: write an effect of the type createLink/],
    ['visits', '3', /"visits" is a count/],
    ['id', 'params.text', /"id" is given by the platform/],
    ['nmae', 'params.text', /Patient has no field "nmae"/],
  ])('%s cannot be %s', (field, value, message) => {
    const problems = set(field, value);
    expect(problems.join('\n')).toMatch(message);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(new RegExp(`^effects\\.0\\.set\\.${field}: `));
  });
});

describe('an effect', () => {
  const LINK = 'type: createLink, linkType: In';
  it.each([
    ['updates an object behind a link', ['{ type: updateObject, target: patient.ward, set: { name: params.text } }']],
    ['links two parameters', [`{ ${LINK}, from: patient, to: ward, properties: { since: now } }`]],
    ['ends links at one end', ['{ type: deleteLink, linkType: In, filter: { to: ward } }']],
    ['ends links if there is a reason to', ['{ type: deleteLink, linkType: In, filter: { from: patient }, condition: "params.yes == true" }']],
    ['ends links between two', ['{ type: deleteLink, linkType: In, filter: { from: patient, to: ward } }']],
  ])('%s', (_name, effects) => {
    expect(effect(...effects)).toEqual([]);
  });

  it.each([
    ['updates what is no object', ['{ type: updateObject, target: params.text, set: { name: params.text } }'], 'effects.0.target', /is a String, and no object/],
    ['updates what is only a reference', ['{ type: updateObject, target: patient.doctor, set: { name: params.text } }'], 'effects.0.target', /Nothing but the ID of patient\.doctor is known/],
    ['updates several at once', ['{ type: updateObject, target: others, set: { name: params.text } }'], 'effects.0.target', /is a list/],
    ['updates a target in quotes', ['{ type: updateObject, target: "\'patient\'", set: { name: params.text } }'], 'effects.0.target', /must be the name of an object/],
    ['leaves out what an object must have', ['{ type: createObject, objectType: Ward, properties: {} }'], 'effects.0', /Ward needs "name"/],
    ['leaves out what a link must have', [`{ ${LINK}, from: patient, to: ward }`], 'effects.0', /In needs "since"/],
    ['links the wrong way round', [`{ ${LINK}, from: ward, to: patient, properties: { since: now } }`], 'effects.0.from', /In is from a Patient, and ward is a Ward/],
    ['links a path', [`{ ${LINK}, from: patient, to: patient.ward, properties: { since: now } }`], 'effects.0.to', /a parameter or an object that the action creates/],
    ['ends links of a wrong object', ['{ type: deleteLink, linkType: In, filter: { from: doctor } }'], 'effects.0.filter.from', /In is from a Patient, and doctor is a Doctor/],
    ['makes an object with the name of a parameter', ['{ type: createObject, objectType: Doctor, properties: { name: params.text } }'], 'effects.0.objectType', /called "doctor", as a parameter is/],
    ['records consent of somebody it was given', ['{ type: recordConsent, subject: patient, purpose: DIRECT_CARE, decision: GRANT }'], 'effects.0.subject', /that an earlier effect creates/],
  ] as [string, string[], string, RegExp][])('is refused if it %s', (_name, effects, at, message) => {
    const problems = effect(...effects);
    expect(problems.filter((p) => message.test(p) && p.startsWith(`${at}`))).toHaveLength(1);
  });
});

describe('what an action creates', () => {
  const own = parseOdl(`
type Person @objectType { id: ID! @primary  name: String!  home: Home }
type Home @objectType { id: ID! @primary  name: String! }
type LivesIn @linkType(from: "Person", to: "Home", cardinality: MANY_TO_ONE) { id: ID! @primary }
type Register @actionType { name: String! @param  consent: Boolean @param }`);
  const HOME = { type: 'createObject', objectType: 'Home', properties: { name: 'params.name' } } as const;
  const PERSON = { type: 'createObject', objectType: 'Person', properties: { name: 'params.name', home: 'home' } } as const;
  const run = (effects: ActionManifest['effects'], sideEffects: ActionManifest['sideEffects'] = []): string[] => (
    checkManifest(own, { action: 'Register', preconditions: [], effects, sideEffects }).map((p) => p.message)
  );

  it('can be used by later effects, and by events', () => {
    expect(run([
      HOME, PERSON, { type: 'createLink', linkType: 'LivesIn', from: 'person', to: 'home' },
      { type: 'recordConsent', subject: 'person', purpose: 'DIRECT_CARE', decision: 'GRANT', evidence: "'Asked'" },
      { type: 'updateObject', target: 'person', set: { name: 'home.name' } },
    ], [{ type: 'event', name: 'tell', object: 'person', config: { type: 't', data: { id: 'person.id' } } }])).toEqual([]);
  });

  it('cannot be used before', () => {
    expect(run([PERSON, HOME])).toEqual([expect.stringMatching(/"home" is not a name here/)]);
  });

  it('has a name of its own', () => {
    expect(run([HOME, HOME])).toEqual([expect.stringMatching(/called "home", as another object that the action creates is/)]);
  });
});

describe('a side effect', () => {
  const side = (rest: string): string[] => check(`sideEffects:\n  - { name: tell, ${rest} }\n`);
  const event = (data: string): string[] => side(`type: event, object: patient, config: { type: t, data: { x: ${data} } }`);
  const webhook = (rest: string): string[] => side(`type: webhook, object: patient, config: { ${rest} }`);

  it.each(['patient.id', 'patient.doctor.id', 'params.tags', 'params.data', 'params.count', 'now', `"'x'"`, '3', 'true', 'null', 'patient.status', 'actor.roles'])('can say %s', (value) => {
    expect(event(value)).toEqual([]);
  });

  it.each([
    ['patient', /write patient\.id/], ['others', /list of objects/], ['patient.doctor', /write patient\.doctor\.id/], ['admitted', /not a name here/],
    [`"'\${EPR_WEBHOOK_TOKEN}'"`, /only in the "url" and "headers"/],
  ])('cannot say %s', (value, message) => {
    expect(event(value)).toEqual([expect.stringMatching(message)]);
  });

  it.each([
    ['ward', /"ward" can be left out/], ['others', /one object/], ['params.text', /one object/], ['patient.ward', /one object/], ['nobody', /one object/],
  ])('cannot be about %s', (object, message) => {
    expect(side(`type: event, object: ${object}, config: { type: t }`)).toEqual([expect.stringMatching(message)]);
  });

  it('goes to an address that is known, with settings that are meant for it', () => {
    expect(webhook('url: "https://example.org/in", body: { x: 1 }')).toEqual([]);
    expect(webhook('url: "${EPR_WEBHOOK_URL}/in", headers: { Authorization: "Bearer ${EPR_WEBHOOK_TOKEN}" }, body: { x: 1 }')).toEqual([]);
    expect(webhook('url: "example.org", body: { x: 1 }')).toEqual([expect.stringMatching(/"example\.org" is no address/)]);
    expect(webhook('url: "file:///etc/passwd", body: { x: 1 }')).toEqual([expect.stringMatching(/is no address/)]);
    for (const url of ['file:///etc/passwd?${EPR_WEBHOOK_TOKEN}', 'https://example.org/${EPR_WEBHOOK_URL', 'x/${EPR_WEBHOOK_URL}']) {
      expect(webhook(`url: "${url}", body: { x: 1 }`)).toEqual([expect.stringMatching(/is no address/)]);
    }
    expect(webhook('url: "https://${EPR_WEBHOOK_HOST}/in/${EPR_WEBHOOK_ID}", body: { x: 1 }')).toEqual([]);
    expect(webhook('url: "${DATABASE_URL}", body: { x: 1 }')).toEqual([expect.stringMatching(/setting "DATABASE_URL"; its name must contain WEBHOOK/)]);
    expect(webhook('url: "https://example.org", headers: { X-Key: "${POSTGRES_PASSWORD}" }, body: { x: 1 }')).toEqual([expect.stringMatching(/"POSTGRES_PASSWORD"/)]);
  });
});
