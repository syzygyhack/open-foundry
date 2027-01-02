/**
 * Objects that nobody gave to an action, but that it reads or changes: at the end of a
 * path, or of a link that it deletes. Each needs what a parameter would.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { parseOdl } from '@openfoundry/odl';
import { subjectsOf } from '@openfoundry/engine';
import type { AuditedPerson, AuditRecord, OntologyLink, OntologyObject } from '@openfoundry/spi';
import { MemoryStorageProvider } from '@openfoundry/storage-memory';
import { readManifest } from './read-manifest.js';
import { allowAll, allowingBy, executorWith } from './with-rules.js';

const schema = parseOdl(`
type Patient @objectType { id: ID! @primary  name: String!  bed: Bed @link(type: "InBed", direction: OUTBOUND) }
type Bed @objectType { id: ID! @primary  name: String!  patient: Patient @link(type: "InBed", direction: INBOUND)  note: Note @link(type: "NoteOn", direction: INBOUND) }
type Note @objectType { id: ID! @primary  name: String!  about: Patient!  bed: Bed @link(type: "NoteOn", direction: OUTBOUND) }
type InBed @linkType(from: "Patient", to: "Bed", cardinality: MANY_TO_MANY) { id: ID! @primary }
type NoteOn @linkType(from: "Note", to: "Bed", cardinality: MANY_TO_MANY) { id: ID! @primary }
type Beside @linkType(from: "Bed", to: "Bed", cardinality: MANY_TO_MANY) { id: ID! @primary  why: String }
type OnBed @actionType { bed: Bed! @param  other: Bed @param }
type OnPatient @actionType { patient: Patient! @param  bed: Bed @param }
type OnMany @actionType { patients: [Patient!]! @param }
type OnBeds @actionType { beds: [Bed!]! @param }
type Despite @actionType { patient: Patient! @param(despiteRefusal: true)  other: Patient @param  note: Note @param  bed: Bed @param }
type DespiteNote @actionType { note: Note! @param(despiteRefusal: true) }
type DespiteMany @actionType { patients: [Patient!]! @param(despiteRefusal: true) }
`);
const T1 = { tenantId: 't1', actorId: 'u1' };
const PEOPLE = new Map([['Patient', { purpose: 'CARE' }]]);
const IGNORED = { preconditions: '', effects: '', sideEffects: '' };

/** The storage, noting every object that it gives to the action before its transaction. */
function watched(storage: MemoryStorageProvider, read: OntologyObject[]): MemoryStorageProvider {
  return new Proxy(storage, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key);
      if (typeof value !== 'function') return value;
      return async (...args: unknown[]) => {
        const result: unknown = await (value as (...given: unknown[]) => unknown).apply(target, args);
        if (key === 'getObject' && result) read.push(result as OntologyObject);
        if (key === 'queryObjects') read.push(...(result as { items: OntologyObject[] }).items);
        return result;
      };
    },
  });
}

describe('an object that an action reaches by itself', () => {
  let storage: MemoryStorageProvider;
  let asked: string[];
  let audited: AuditRecord[];
  let sent: unknown[];
  /** What the caller may not do, and who does not consent, as `asked` has it. */
  let refused: Set<string>;
  /** Whom links make an object a record about, and what let the actor in, as the database says it. */
  let byLink: Map<string, AuditedPerson[]>;
  let bed: string, other: string, patient: string, second: string;

  const create = async (type: string, fields: Record<string, unknown>) => (await storage.createObject(T1, type, fields))._id;
  const nameOf = async (type: string, id: string) => (await storage.getObject(T1, type, id))!['name'];
  const linksOf = async (id: string, type: string, direction: 'inbound' | 'outbound') => (await storage.getLinks(T1, id, type, direction)).items.length;

  const run = async (action: string, params: Record<string, unknown>, manifest: Partial<typeof IGNORED>, excused: readonly string[] = []) => {
    const parts = Object.entries({ ...IGNORED, ...manifest }).map(([key, text]) => `${key}: [${text}]`).join('\n');
    asked = [];
    const read: OntologyObject[] = [];
    const { errors } = await executorWith({
      storage: watched(storage, read),
      security: {
        checkPermission: async () => { asked.push('parameters'); return { allowed: !refused.has('parameters') }; },
        checkObject: async (_actor, permission, type, id) => {
          asked.push(`${permission} ${type} ${id}`);
          return { allowed: !refused.has(`${permission} ${type} ${id}`) };
        },
        consentingByLink: async (_actor, _type, ids) => new Map(ids.map((id) => [id, byLink.get(id) ?? []])),
        subjects: async (_actor, type, ids) => new Map(ids.map((id) => [id, [...(type === 'Patient' ? [{ type, id, purpose: 'CARE', ground: 'emergency' as const, emergencyAccess: 'e' }] : []), ...byLink.get(id) ?? []]])),
        allowing: allowingBy(({ type, id }) => {
          asked.push(`CARE ${type} ${id}`);
          return !refused.has(id);
        }),
      },
      auditWriter: { write: async (record) => { audited.push(record); } },
      sideEffectHandler: { execute: async (...args: unknown[]) => { sent.push(args); return {}; } } as never,
      consentManager: { recordConsent: async () => {} },
      dataSubjects: PEOPLE,
    }).execute(readManifest(`action: ${action}\n${parts}`), params, { id: 'u1', type: 'user', roles: [] }, { requestContext: T1 }, schema);
    if (errors[0]) return `${errors[0].code}: ${errors[0].message}`;
    // Whatever the test is about: everybody whom anything that was read concerns was asked.
    const people = read.flatMap((object) => subjectsOf(schema, PEOPLE, object)!).filter(({ id }) => !excused.includes(id));
    expect(asked).toEqual(expect.arrayContaining(people.map(({ type, id }) => `CARE ${type} ${id}`)));
    // Nothing is read twice, so that nothing can differ from what was asked about.
    expect(new Set(read.map((o) => `${o._type} ${o._id}`)).size).toBe(read.length);
    return 'ok';
  };
  const rename = (target: string, more = '') => `{ type: updateObject, target: ${target}, set: { name: "'new'" }${more} }`;

  beforeEach(async () => {
    byLink = new Map();
    storage = new MemoryStorageProvider();
    [audited, sent, refused] = [[], [], new Set()];
    [bed, other] = [await create('Bed', { name: 'bed' }), await create('Bed', { name: 'other' })];
    [patient, second] = [await create('Patient', { name: 'patient' }), await create('Patient', { name: 'second' })];
    await storage.createLink(T1, 'InBed', patient, bed, {});
  });

  describe('and changes', () => {
    it('needs the permission that the effect names', async () => {
      const effects = rename('patient.bed', ', permission: can_edit');
      expect(await run('OnPatient', { patient }, { effects })).toBe('ok');
      expect(asked).toEqual(['parameters', `CARE Patient ${patient}`, `can_edit Bed ${bed}`]);
      expect(await nameOf('Bed', bed)).toBe('new');
    });

    it('is left alone if the caller lacks it, and that is in the audit', async () => {
      refused.add(`can_edit Bed ${bed}`);
      const result = await run('OnPatient', { patient }, { effects: `${rename('patient')}, ${rename('patient.bed', ', permission: can_edit')}` });
      expect(result).toBe('AUTHORIZATION_DENIED: Actor u1 is not authorized to change the Bed at "patient.bed"');
      expect([await nameOf('Bed', bed), await nameOf('Patient', patient)]).toEqual(['bed', 'patient']);
      // The patient was given, and is asked before anything is said about the bed.
      expect(asked).toEqual(['parameters', `CARE Patient ${patient}`, `can_edit Bed ${bed}`]);
      expect(audited).toEqual([expect.objectContaining({ detail: expect.objectContaining({ result: 'denied' }) as unknown })]);
    });

    it('needs none if the effect says so, and is refused if it says nothing', async () => {
      expect(await run('OnPatient', { patient }, { effects: rename('patient.bed', ', permission: none') })).toBe('ok');
      expect(asked).toEqual(['parameters', `CARE Patient ${patient}`]);
      expect(await run('OnPatient', { patient }, { effects: rename('patient.bed') })).toMatch(/^AUTHORIZATION_DENIED/);
    });

    it('is not looked for if the caller may not use the parameters', async () => {
      refused.add('parameters');
      expect(await run('OnPatient', { patient: 'nobody' }, { effects: rename('patient.bed', ', permission: can_edit') })).toMatch(/^AUTHORIZATION_DENIED/);
      expect(asked).toEqual(['parameters']);
    });

    it('is the one of before the action, whatever the effects do', async () => {
      const effects = (more: string) => `{ type: deleteLink, linkType: InBed, filter: { from: patient }, permission: none }, { type: createLink, linkType: InBed, from: patient, to: bed }, ${rename('patient.bed', `, permission: none${more}`)}`;
      expect(await run('OnPatient', { patient, bed: other }, { effects: effects('') })).toBe('ok');
      expect([await nameOf('Bed', bed), await nameOf('Bed', other)]).toEqual(['new', 'other']);
      // One that had none before has none, though the action gives it one.
      const give = `{ type: createLink, linkType: InBed, from: patient, to: bed }, ${rename('patient.bed', ', permission: none')}`;
      expect(await run('OnPatient', { patient: second, bed: other }, { effects: give })).toMatch(/^EFFECT_EXECUTION_ERROR/);
      expect(await linksOf(second, 'InBed', 'outbound')).toBe(0);
    });
  });

  describe('and is about somebody', () => {
    const everywhere: [string, Partial<typeof IGNORED>][] = [
      ['changes them', { effects: rename('bed.patient', ', permission: none') }],
      ['stores something of them', { effects: `{ type: updateObject, target: bed, set: { name: bed.patient.name } }` }],
      ['asks about them in a rule', { preconditions: `{ expr: "bed.patient.name != ''", error: e }` }],
      ['asks about them in a condition', { effects: rename('bed', `, condition: "bed.patient.name != ''"`) }],
      ['sends something of them', { sideEffects: '{ name: s, type: event, object: bed, config: { type: x.y, data: { name: bed.patient.name } } }' }],
      ['stores something of them in a new object', { effects: '{ type: createObject, objectType: Bed, properties: { name: bed.patient.name } }' }],
      ['refers to them in a new object', { effects: `{ type: createObject, objectType: Note, properties: { name: "'n'", about: bed.patient } }` }],
      ['stores something of them in a link', { effects: '{ type: createLink, linkType: Beside, from: bed, to: bed, properties: { why: bed.patient.name } }' }],
      ['writes something of them down as evidence', { effects: `{ type: createObject, objectType: Patient, properties: { name: "'p'" } }, { type: recordConsent, subject: patient, purpose: CARE, decision: GRANT, evidence: bed.patient.name }` }],
      ['sends something of them to a webhook', { sideEffects: '{ name: s, type: webhook, object: bed, config: { url: "https://example.org", body: { name: bed.patient.name } } }' }],
      ['would change them, if a condition held', { effects: rename('bed.patient', ', permission: none, condition: "bed.name == \'x\'"') }],
      ['goes through them to something else', { preconditions: '{ expr: "bed.patient.bed.name != \'\'", error: e }' }],
    ];
    it.each(everywhere)('needs their consent if it %s', async (_name, manifest) => {
      expect(await run('OnBed', { bed }, manifest)).toBe('ok');
      expect(asked).toEqual(['parameters', `CARE Patient ${patient}`]);
      sent = [];
      refused.add(patient);
      expect(await run('OnBed', { bed }, manifest)).toBe('CONSENT_DENIED: Consent denied for purpose CARE');
      expect([await nameOf('Patient', patient), sent]).toEqual([manifest === everywhere[0]![1] ? 'new' : 'patient', []]);
    });

    it('needs their consent if it reaches them from one of a list', async () => {
      const manifest = { preconditions: '{ expr: "beds[1].patient.name != \'\'", error: e }' };
      expect(await run('OnBeds', { beds: [other, bed] }, manifest)).toBe('ok');
      expect(asked).toEqual(['parameters', `CARE Patient ${patient}`]);
      refused.add(patient);
      expect(await run('OnBeds', { beds: [other, bed] }, manifest)).toMatch(/^CONSENT_DENIED/);
    });

    it('needs the consent of whom a record that it reaches refers to', async () => {
      await storage.createLink(T1, 'NoteOn', await create('Note', { name: 'n', about: second }), bed, {});
      refused.add(second);
      expect(await run('OnBed', { bed }, { preconditions: '{ expr: "bed.note.name != \'\'", error: e }' })).toMatch(/^CONSENT_DENIED/);
      expect(await run('OnBed', { bed: other }, { preconditions: '{ expr: "bed.note == null", error: e }' })).toBe('ok');
    });

    it('asks before the preconditions, which could tell the caller something of them', async () => {
      refused.add(patient);
      expect(await run('OnBed', { bed }, { preconditions: '{ expr: "bed.patient.name == \'x\'", error: "is not x" }' })).toMatch(/^CONSENT_DENIED/);
    });

    it('asks for the consent of its parameters before anything is said about what they lead to', async () => {
    const effects = '{ type: updateObject, target: patient.bed, permission: editor, set: { name: "\'x\'" } }';
    refused.add(`editor Bed ${bed}`);
    expect(await run('OnPatient', { patient }, { effects })).toMatch(/^AUTHORIZATION_DENIED/);
    refused.add(patient);
    expect(await run('OnPatient', { patient }, { effects })).toBe('CONSENT_DENIED: Consent denied for purpose CARE');
  });

  it('says in the audit what it went by, and what let the actor in', async () => {
    const consents = (id: string) => ({ type: 'Patient', id, ground: 'consent' });
    const despite = { type: 'Patient', id: patient, purpose: 'CARE', ground: 'despiteRefusal' };
    const note = await create('Note', { name: 'n', about: second });
    await storage.createLink(T1, 'NoteOn', note, bed, {});
    const preconditions = '{ expr: "patient.bed.note.name != \'\'", error: e }';
    expect(await run('Despite', { patient }, { preconditions, effects: rename('patient') }, [patient])).toBe('ok');
    const objects = [
      { type: 'Patient', id: patient, version: 1, about: [despite] }, { type: 'Bed', id: bed, version: 1 }, { type: 'Note', id: note, version: 1, about: [consents(second)] },
    ];
    expect(audited.at(-1)).toMatchObject({ detail: { result: 'success' }, changes: [{ id: patient }] });
    expect(audited.at(-1)!.objects).toEqual(objects);
    // What is said if a condition does not hold tells something about them.
    expect(await run('Despite', { patient }, { preconditions: `${preconditions}, { expr: "false", error: "Patient is away" }` }, [patient])).toBe('PRECONDITION_FAILED: Patient is away');
    expect(audited.at(-1)).toMatchObject({ code: 'PRECONDITION_FAILED', detail: { result: 'denied' } });
    expect(audited.at(-1)!.objects).toEqual(objects.map((o) => (o.id === patient ? { ...o, version: 2 } : o)));
    expect(JSON.stringify(audited)).not.toMatch(/away|consentDecision/);
    // Nobody else was let in where somebody refuses.
    refused.add(second);
    expect(await run('Despite', { patient }, { preconditions }, [patient])).toMatch(/^CONSENT_DENIED/);
    const gone = objects.slice(0, 1).map((o) => ({ ...o, version: 2 }));
    expect(audited.at(-1)!.objects).toEqual([...gone, { type: 'Patient', id: second, withheld: true, about: [{ type: 'Patient', id: second, purpose: 'CARE' }] }]);
    // As with permission for what it leads to. One that is given twice is there once.
    refused = new Set([`editor Bed ${bed}`]);
    expect(await run('Despite', { patient }, { effects: rename('patient.bed', ', permission: editor') }, [patient])).toMatch(/^AUTHORIZATION_DENIED/);
    expect(audited.at(-1)).toMatchObject({ operation: { objectType: 'Bed', objectId: bed }, objects: gone });
    expect(await run('DespiteMany', { patients: [patient, patient] }, {}, [patient])).toBe('ok');
    expect(audited.at(-1)!.objects).toEqual(gone);
  });

  it('has those in the audit to whom only a link leads', async () => {
    const person = (ground: AuditedPerson['ground']): AuditedPerson => ({ type: 'Patient', id: second, purpose: 'CARE', ground });
    const note = await create('Note', { name: 'n', about: patient });
    byLink.set(note, [person('exemption')]);
    expect(await run('Despite', { patient, note }, {})).toBe('ok');
    expect(audited.at(-1)!.objects!.find((o) => o.id === note)!.about).toEqual([{ type: 'Patient', id: patient, ground: 'consent' }, person('exemption')]);
    expect(await run('DespiteNote', { note }, {}, [patient])).toBe('ok');
    expect(audited.at(-1)!.objects).toEqual([{ type: 'Note', id: note, version: 1, about: [person('despiteRefusal')] }]);
  });

  it('has somebody in the audit twice who was asked in one way and not in the other', async () => {
    expect(await run('Despite', { patient, other: patient }, {})).toBe('ok');
    expect(audited.at(-1)!.objects!.map((o) => o.about![0]!.ground)).toEqual(['despiteRefusal', 'consent']);
  });

  it('names the record in the audit if only the database knows whom a link makes it one about', async () => {
    const records: AuditRecord[] = [];
    const { errors } = await executorWith({
      storage, dataSubjects: PEOPLE, security: { ...allowAll, consentingByLink: async () => new Map() }, auditWriter: { write: async (record) => { records.push(record as AuditRecord); } },
    }).execute(readManifest('action: OnBed\npreconditions: []\neffects: []\nsideEffects: []'), { bed }, { id: 'u1', type: 'user', roles: [] }, { requestContext: T1 }, schema);
    expect(errors).toEqual([{ code: 'CONSENT_DENIED', message: 'Consent denied' }]);
    expect(records).toMatchObject([{ operation: { objectType: 'Bed', objectId: bed }, objects: [{ type: 'Bed', id: bed, withheld: true }] }]);
  });

  it('asks each person once, and says who it is that refuses', async () => {
      expect(await run('OnMany', { patients: [patient, second, patient] }, {})).toBe('ok');
      expect(asked).toEqual(['parameters', `CARE Patient ${patient}`, `CARE Patient ${second}`]);
      refused.add(second);
      expect(await run('OnMany', { patients: [patient, second] }, {})).toBe('CONSENT_DENIED: Consent denied for purpose CARE');
      expect(audited.at(-1)).toMatchObject({ operation: { objectType: 'Patient', objectId: second } });
    });

    it('is refused if it cannot be told who', async () => {
      const note = await storage.createObject(T1, 'Note', { name: 'n' });
      await storage.createLink(T1, 'NoteOn', note._id, bed, {});
      expect(await run('OnBed', { bed }, { preconditions: '{ expr: "bed.note.name != \'\'", error: e }' })).toBe('CONSENT_DENIED: It cannot be told whose consent is needed');
    });

    it('does not ask somebody whom the action has just made', async () => {
      expect(await run('OnBed', { bed: other }, { effects: `{ type: createObject, objectType: Patient, properties: { name: "'p'" } }, { type: createLink, linkType: InBed, from: patient, to: bed }` })).toBe('ok');
      expect(asked).toEqual(['parameters']);
    });
  });

  describe('at the other end of a link that it deletes', () => {
    const clear = (more: string) => `{ type: deleteLink, linkType: InBed, filter: { to: bed }, expect: ALL, ${more} }`;

    it('needs the permission of the effect on each, and the consent of each', async () => {
      await storage.createLink(T1, 'InBed', second, bed, {});
      refused.add(`can_move Patient ${second}`);
      expect(await run('OnBed', { bed }, { effects: clear('permission: can_move') })).toBe('AUTHORIZATION_DENIED: Actor u1 is not authorized to change the Patient at the other end of "InBed"');
      refused = new Set([second]);
      expect(await run('OnBed', { bed }, { effects: clear('permission: none') })).toMatch(/^CONSENT_DENIED/);
      expect(await run('OnBed', { bed }, { effects: `{ type: deleteLink, linkType: InBed, filter: { to: bed }, expect: ALL }` })).toMatch(/^AUTHORIZATION_DENIED/);
      expect(await linksOf(bed, 'InBed', 'inbound')).toBe(2);
      refused = new Set();
      expect(await run('OnBed', { bed }, { effects: clear('permission: can_move') })).toBe('ok');
      expect(asked).toEqual(['parameters', `can_move Patient ${patient}`, `can_move Patient ${second}`, `CARE Patient ${patient}`, `CARE Patient ${second}`]);
      expect(await linksOf(bed, 'InBed', 'inbound')).toBe(0);
    });

    it('needs the consent of whom a record there refers to, also if it is deleted', async () => {
      const note = await create('Note', { name: 'n', about: second });
      await storage.createLink(T1, 'NoteOn', note, bed, {});
      await storage.deleteObject(T1, 'Note', note, 'soft');
      refused.add(second);
      const effects = '{ type: deleteLink, linkType: NoteOn, filter: { to: bed }, expect: ALL, permission: none }';
      expect(await run('OnBed', { bed }, { effects })).toBe('CONSENT_DENIED: Consent denied for purpose CARE');
      refused.clear();
      expect(await run('OnBed', { bed }, { effects })).toBe('ok');
      expect(asked).toEqual(['parameters', `CARE Patient ${second}`]);
    });

    it('is refused if it cannot be told whom a record there is about', async () => {
      await storage.createLink(T1, 'NoteOn', await create('Note', { name: 'n' }), bed, {});
      const effects = '{ type: deleteLink, linkType: NoteOn, filter: { to: bed }, permission: none }';
      expect(await run('OnBed', { bed }, { effects })).toBe('CONSENT_DENIED: It cannot be told whose consent is needed');
    });

    it('is refused if a record there is gone, as nobody can tell whom it was about', async () => {
      await storage.createLink(T1, 'NoteOn', await create('Note', { name: 'n', about: second }), bed, {});
      const query = storage.queryObjects.bind(storage);
      storage.queryObjects = async (ctx, type, ...rest) => (type === 'Note' ? { items: [], totalCount: 0, hasNextPage: false, places: [] } : query(ctx, type, ...rest));
      const effects = '{ type: deleteLink, linkType: NoteOn, filter: { to: bed }, permission: none }';
      expect(await run('OnBed', { bed }, { effects })).toBe('CONSENT_DENIED: It cannot be told whose consent is needed');
    });

    it('can be very many', async () => {
      const many = Array.from({ length: 130_000 }, (_, i) => String(i));
      storage.getLinks = async (_ctx, _id, type, _direction, options) => {
        const start = options?.after === undefined ? 0 : Number(options.after) + 1;
        const items = many.slice(start, start + 1000).map((id) => ({ _id: id, _type: type, _fromId: id, _toId: bed }) as unknown as OntologyLink);
        return { items, hasNextPage: start + 1000 < many.length, cursor: String(start + 999), totalCount: many.length };
      };
      storage.queryObjects = async (_ctx, type, filter) => {
        const items = (filter as { value: string[] }).value.map((id) => ({ _id: id, _type: type, about: second }) as unknown as OntologyObject);
        return { items, hasNextPage: false, totalCount: items.length, places: [] };
      };
      refused.add(second);
      const effects = '{ type: deleteLink, linkType: NoteOn, filter: { to: bed }, expect: ALL, permission: none }';
      expect(await run('OnBed', { bed }, { effects })).toBe('CONSENT_DENIED: Consent denied for purpose CARE');
      refused = new Set();
      expect(await run('OnBed', { bed }, { effects, preconditions: '{ expr: "false", error: "no" }' })).toBe('PRECONDITION_FAILED: no');
      expect(audited.at(-1)!.objects!.length).toBeGreaterThan(130_000);
    }, 30_000);

    it('fails if somebody else makes another such link meanwhile, for whom nobody was asked', async () => {
      const begin = storage.beginTransaction.bind(storage);
      storage.beginTransaction = async (ctx) => { await storage.createLink(T1, 'InBed', second, bed, {}); return begin(ctx); };
      expect(await run('OnBed', { bed }, { effects: clear('permission: can_move') })).toBe('EFFECT_EXECUTION_ERROR: deleteLink InBed: the links changed while the action ran. Try again');
      expect(await linksOf(bed, 'InBed', 'inbound')).toBe(2);
    });

    it('fails the action, as other storage errors do, if the links cannot be read', async () => {
      storage.getLinks = async () => { throw new Error('connection to 10.0.0.1 lost'); };
      const result = await run('OnBed', { bed }, { effects: clear('permission: none') });
      expect(result).toMatch(/^EFFECT_EXECUTION_ERROR/);
      expect(result).not.toContain('10.0.0.1');
    });

    it('is left alone if nobody can be asked for consent', async () => {
      storage.queryObjects = async () => { throw new Error('connection lost'); };
      await expect(run('OnBed', { bed }, { effects: clear('permission: none') })).rejects.toThrow('connection lost');
      expect(await linksOf(bed, 'InBed', 'inbound')).toBe(1);
    });

    it('is asked once, and read once, if a path leads there too', async () => {
      expect(await run('OnBed', { bed }, { preconditions: '{ expr: "bed.patient.name != \'\'", error: e }', effects: clear('permission: none') })).toBe('ok');
      expect(asked).toEqual(['parameters', `CARE Patient ${patient}`]);
    });

    it('is settled already if both ends are named', async () => {
      expect(await run('OnPatient', { patient, bed }, { effects: '{ type: deleteLink, linkType: InBed, filter: { from: patient, to: bed } }' })).toBe('ok');
      expect(asked).toEqual(['parameters', `CARE Patient ${patient}`]);
    });

    it('is nobody for a link that the action has made itself', async () => {
      const effects = `{ type: createLink, linkType: InBed, from: patient, to: bed }, { type: deleteLink, linkType: InBed, filter: { from: patient, to: bed } }`;
      expect(await run('OnPatient', { patient: second, bed: other }, { effects })).toBe('ok');
      expect(await linksOf(second, 'InBed', 'outbound')).toBe(0);
    });
  });

  describe('and is given despite a refusal', () => {
    beforeEach(() => { refused.add(patient); });

    it('is used and changed without asking, and what it leads to as well', async () => {
      const manifest = {
        preconditions: '{ expr: "patient.bed.name != \'\'", error: e }',
        effects: `${rename('patient')}, ${rename('patient.bed', ', permission: none')}, { type: deleteLink, linkType: InBed, filter: { from: patient }, permission: none }`,
      };
      expect(await run('Despite', { patient }, manifest, [patient])).toBe('ok');
      expect(asked).toEqual(['parameters']);
      expect([await nameOf('Patient', patient), await nameOf('Bed', bed), await linksOf(patient, 'InBed', 'outbound')]).toEqual(['new', 'new', 0]);
      const note = await create('Note', { name: 'n', about: patient });
      expect(await run('DespiteNote', { note }, { effects: rename('note') }, [patient])).toBe('ok');
      expect(asked).toEqual(['parameters']);
    });

    it('is so for each of a list, and for a path that begins at one of them', async () => {
      refused.add(second);
      expect(await run('DespiteMany', { patients: [patient, second] }, { preconditions: '{ expr: "patients[1].name != \'\'", error: e }' }, [patient, second])).toBe('ok');
      expect(asked).toEqual(['parameters']);
    });

    it('needs permission all the same', async () => {
      refused.add('parameters');
      expect(await run('Despite', { patient }, {})).toMatch(/^AUTHORIZATION_DENIED/);
    });

    it.each([
      ['by another parameter', () => ({ other: patient }), {}],
      ['as somebody whom a record is about', async () => ({ note: await create('Note', { name: 'n', about: patient }) }), {}],
      ['by a path that comes back to them', () => ({}), { preconditions: '{ expr: "patient.bed.patient.name != \'\'", error: e }' }],
      ['by a record at the end of a path', async () => { await storage.createLink(T1, 'NoteOn', await create('Note', { name: 'n', about: patient }), bed, {}); return {}; }, { preconditions: '{ expr: "patient.bed.note.name != \'\'", error: e }' }],
    ])('is asked if the action gets them %s too', async (_way, more, manifest) => {
      const params = { patient, ...await more() };
      expect(await run('Despite', params, manifest)).toBe('CONSENT_DENIED: Consent denied for purpose CARE');
      refused.clear();
      expect(await run('Despite', params, manifest)).toBe('ok');
      expect(asked).toEqual(['parameters', `CARE Patient ${patient}`]);
    });

    it('is asked at the other end of a link that the action deletes', async () => {
      const effects = '{ type: deleteLink, linkType: InBed, filter: { to: bed }, expect: ALL, permission: none }';
      expect(await run('Despite', { patient, bed }, { effects })).toMatch(/^CONSENT_DENIED/);
      refused.clear();
      expect(await run('Despite', { patient, bed }, { effects })).toBe('ok');
      expect(asked).toEqual(['parameters', `CARE Patient ${patient}`]);
    });

    it('excuses nobody else', async () => {
      refused = new Set([second]);
      expect(await run('Despite', { patient, other: second }, {})).toMatch(/^CONSENT_DENIED/);
    });
  });

  it('is one of at most 1,000 in a list, which is said before anything is asked', async () => {
    const ids = (n: number) => Array.from({ length: n }, () => patient);
    expect(await run('OnMany', { patients: ids(1001) }, {})).toBe('INVALID_PARAM: Parameter "patients" can hold at most 1000 objects');
    expect(asked).toEqual([]);
    expect(await run('OnMany', { patients: ids(1000) }, {})).toBe('ok');
    refused.add(second);
    expect(await run('OnMany', { patients: [...ids(999), second] }, {})).toMatch(/^CONSENT_DENIED/);
  });
});
