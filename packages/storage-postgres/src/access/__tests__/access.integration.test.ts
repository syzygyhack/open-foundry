/**
 * What OpenFGA knows nothing of: tenants, deleted objects and consent. Each case
 * starts from facts that give access and changes one thing. The three ways to ask
 * (check, list, condition) must all give the written answer.
 *
 * Set PG_TEST_URL.
 */
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AuditedPerson } from '@openfoundry/spi';
import type { AccessSql } from '../index.js';
import { Facts, readEveryWay } from './fixture.js';
import { CARE, KYC, accessSql, consent, schema } from './hospital.js';

const PG_TEST_URL = process.env['PG_TEST_URL'];

type Setup = (facts: Facts) => Promise<unknown>;
interface Question { type: string; table: string; id: string; tenant?: string; user?: string; permission?: string }

describe.skipIf(!PG_TEST_URL)('permissions and consent in PostgreSQL', () => {
  let db: pg.Client;
  let facts: Facts;
  beforeAll(async () => {
    db = new pg.Client(PG_TEST_URL);
    await db.connect();
    facts = await Facts.create(db, schema);
  });
  afterAll(async () => {
    await facts?.close();
    await db?.end();
  });
  beforeEach(() => facts.clear());

  async function ask(setup: Setup, question: Question, withConsent: boolean, sqlFor: (facts: Facts) => AccessSql = accessSql): Promise<boolean> {
    const { type, table, id, tenant = 't1', user = 'ann', permission = 'viewer' } = question;
    await facts.clear();
    await setup(facts);
    const sql = withConsent ? sqlFor(facts).withConsent : sqlFor(facts).permissionOnly;
    const values = [tenant, user];
    const check = (await db.query<{ allowed: boolean }>(sql.check(type, permission), [...values, id])).rows[0]!.allowed;
    const list = (await db.query<{ _id: string }>(sql.list(type, permission), values)).rows.map((row) => row._id);
    const rows = (await db.query<{ _id: string; answer: boolean | null }>(
      `SELECT "x"."_id", ${sql.condition(type, permission, 'x')} AS answer FROM ${facts.table(table)} "x"`, values,
    )).rows;
    // WHERE would take a NULL for a no, and NOT would then not turn it into a yes.
    expect(rows.filter((row) => row.answer === null), 'always yes or no').toEqual([]);
    const condition = rows.filter((row) => row.answer).map((row) => row._id);
    expect(list, 'the list, each once').toEqual([...new Set(list)]);
    expect([...condition].sort(), 'the condition and the list').toEqual([...list].sort());
    expect(list.includes(id), 'the list and the check').toBe(check);
    const fromGrants = (await db.query<{ _id: string }>(`SELECT "x"."_id" FROM ${facts.table(table)} "x" WHERE ${sql.condition(type, permission, 'x', 'grants')}`, values)).rows.map((row) => row._id);
    expect(fromGrants.sort(), 'the condition from the grants and the list').toEqual([...list].sort());
    const pages = await readEveryWay(db, sqlFor(facts), { type, permission, tenant, user, ...(!withConsent && { permissionOnly: true }) });
    expect([...pages].sort(), 'the pages and the list').toEqual([...list].sort());
    // Of many at once. An ID that is asked for twice, or that nobody has, changes nothing.
    const many = [id, id, 'nobody', ...rows.map((row) => row._id).filter((other) => other !== id).slice(1)];
    const standing = (await db.query<{ _id: string; consented: boolean; about: AuditedPerson[] }>(sqlFor(facts).standing(type, permission), [...values, many])).rows;
    expect(standing.filter((row) => !withConsent || row.consented).map((row) => row._id).sort(), 'the standing and the list').toEqual(list.filter((one) => many.includes(one)).sort());
    const consenting = (await db.query<{ _id: string }>(sqlFor(facts).consenting(type), [...values, many])).rows.map((row) => row._id);
    expect(standing.map((row) => [row._id, row.consented]), 'the standing and the consent alone').toEqual(standing.map((row) => [row._id, consenting.includes(row._id)]));
    // For the audit. Nobody is let in without a ground for everybody, and nobody is refused although there is one for all who are known.
    const people = (await db.query<{ _id: string; about: AuditedPerson[] }>(`SELECT "x"."_id", ${sqlFor(facts).people(type, permission, 'x')} AS "about" FROM ${facts.table(table)} "x" WHERE $1::text IS NOT NULL AND $2::text IS NOT NULL`, values)).rows;
    for (const { _id, consented, about } of standing) {
      const missing = about.length === 0 && consent.subjects[type as keyof typeof consent.subjects]?.some((s) => s.kind !== 'self' && s.required);
      expect(about.every(({ ground }) => ground !== undefined) && !missing, `the ground for ${_id}: ${JSON.stringify(about)}`).toBe(consented);
      expect(people.find((row) => row._id === _id)?.about, 'the column and the standing').toEqual(about);
    }
    return check;
  }

  // ── Tenants, types and deletions ──

  type Change = Record<string, unknown> | null;
  /** Ann is on ward w; the patient is on it; the pump is at a bed of it. `null` leaves a thing out. */
  const ward = (changes: { ward?: Change; patient?: Change; link?: Change; bed?: Change; pump?: Change; pumpLink?: Change; grant?: { type?: string; id?: string; relation?: string; user?: string; tenant?: string } | null } = {}): Setup =>
    async (f) => {
      if (changes.ward !== null) await f.object('Ward', 'w', changes.ward);
      if (changes.patient !== null) await f.object('Patient', 'p', changes.patient);
      if (changes.link !== null) await f.link('AdmittedTo', 'p', 'w', changes.link);
      if (changes.bed !== null) await f.object('Bed', 'b', { ward: 'w', ...changes.bed });
      if (changes.pump !== null) await f.object('Pump', 'm', changes.pump);
      if (changes.pumpLink !== null) await f.link('PumpAtBed', 'm', 'b', changes.pumpLink);
      if (changes.grant !== null) {
        const { type = 'Ward', id = 'w', relation = 'assigned', user = 'ann', tenant = 't1' } = changes.grant ?? {};
        await f.grant(type, id, relation, user, tenant);
      }
    };
  const t2 = { tenant: 't2' };
  const deleted = { deleted: true };
  const PATIENT = { type: 'patient', table: 'Patient', id: 'p' };
  const BED = { type: 'bed', table: 'Bed', id: 'b' };
  const PUMP = { type: 'pump', table: 'Pump', id: 'm' };
  const WARD = { type: 'ward', table: 'Ward', id: 'w' };

  it.each<[string, boolean, Question, Setup]>([
    ['through the ward', true, PATIENT, ward()],
    ['through a reference', true, BED, ward()],
    ['through a bed, to a ward', true, PUMP, ward()],
    ['on the ward itself', true, WARD, ward()],
    ['in another tenant where everything is the same', true, { ...PATIENT, tenant: 't2' }, ward({ ward: t2, patient: t2, link: t2, bed: null, pump: null, pumpLink: null, grant: t2 })],

    ['directly, on a ward that the user has nothing to do with', true, PATIENT, ward({ grant: { type: 'Patient', id: 'p', relation: 'clinician' } })],

    ['everything is in another tenant', false, PATIENT, ward({ ward: t2, patient: t2, link: t2, bed: t2, pump: t2, pumpLink: t2, grant: t2 })],
    ['the patient is in another tenant', false, PATIENT, ward({ patient: t2 })],
    ['the link is in another tenant', false, PATIENT, ward({ link: t2 })],
    ['the ward is in another tenant', false, PATIENT, ward({ ward: t2 })],
    ['the grant is in another tenant', false, PATIENT, ward({ grant: t2 })],
    ['the bed in the middle is in another tenant', false, PUMP, ward({ bed: t2 })],
    ['the ward of a reference is in another tenant', false, BED, ward({ ward: t2 })],

    ['the patient is deleted', false, PATIENT, ward({ patient: deleted })],
    ['the link has ended', false, PATIENT, ward({ link: deleted })],
    ['the ward is deleted', false, PATIENT, ward({ ward: deleted })],
    ['the bed in the middle is deleted', false, PUMP, ward({ bed: deleted })],
    ['the ward at the end is deleted', false, PUMP, ward({ ward: deleted })],
    ['the patient does not exist', false, PATIENT, ward({ patient: null })],
    ['the ward does not exist', false, PATIENT, ward({ ward: null })],
    ['the bed in the middle does not exist', false, PUMP, ward({ bed: null })],
    ['a deleted patient has a direct grant', false, PATIENT, ward({ patient: deleted, link: null, grant: { type: 'Patient', id: 'p', relation: 'clinician' } })],
    ['a patient who does not exist has a direct grant', false, PATIENT, ward({ patient: null, link: null, grant: { type: 'Patient', id: 'p', relation: 'clinician' } })],

    ['the patient is stored as another type', false, PATIENT, ward({ patient: { storedAs: 'Pump' } })],
    ['the ward is stored as another type', false, PATIENT, ward({ ward: { storedAs: 'Bed' } })],
    ['the link is stored as another type', false, PATIENT, ward({ link: { storedAs: 'PumpAtBed' } })],
    ['the link comes from another type', false, PATIENT, ward({ link: { fromType: 'Pump' } })],
    ['the link leads to another type', false, PATIENT, ward({ link: { toType: 'Bed' } })],
    ['the grant is on another type with the same ID', false, PATIENT, ward({ grant: { type: 'Bed' } })],
    ['the grant is on another ward', false, PATIENT, ward({ grant: { id: 'w2' } })],
    ['the grant is another relation', false, PATIENT, ward({ grant: { relation: 'viewer' } })],
    ['the grant is for someone else', false, PATIENT, ward({ grant: { user: 'bob' } })],
    ['there is no grant', false, WARD, ward({ grant: null })],
    ['the patient is on no ward', false, PATIENT, ward({ link: null })],
    // With another patient or ward beside the one in question.
    ['only another patient is on the ward', false, PATIENT, async (f) => {
      await ward({ link: null })(f);
      await f.object('Patient', 'q');
      await f.link('AdmittedTo', 'q', 'w');
    }],
    ['the patient is on another ward', false, PATIENT, async (f) => {
      await ward({ link: null })(f);
      await f.object('Ward', 'w2');
      await f.link('AdmittedTo', 'p', 'w2');
    }],
    ['the bed is on another ward', false, BED, async (f) => {
      await ward({ bed: { ward: 'w2' } })(f);
      await f.object('Ward', 'w2');
    }],
  ])('%s: %s', async (_what, expected, question, setup) => {
    expect(await ask(setup, question, false)).toBe(expected);
  });

  /** A report about a patient on ann's ward: two links, with the patient between them. */
  const report = (patient: Change): Setup => async (f) => {
    await ward({ patient })(f);
    await f.object('Report', 'r');
    await f.link('ReportAbout', 'r', 'p');
  };
  it.each<[string, boolean, Change]>([
    ['is there', true, {}],
    ['is deleted', false, deleted],
    ['is in another tenant', false, t2],
    ['is stored as another type', false, { storedAs: 'Pump' }],
    ['does not exist', false, null],
  ])('through two links, when the one between %s: %s', async (_what, expected, patient) => {
    expect(await ask(report(patient), { type: 'report', table: 'Report', id: 'r', permission: 'reader' }, false)).toBe(expected);
  });

  it('keeps tenants with the same IDs apart', async () => {
    const both = (here: boolean, there: boolean): Setup => async (f) => {
      const absent = { user: 'bob' };
      await ward({ grant: here ? {} : absent })(f);
      await ward({ ward: t2, patient: t2, link: t2, bed: t2, pump: t2, pumpLink: t2, grant: { ...t2, ...(there ? {} : absent) } })(f);
    };
    for (const question of [WARD, PATIENT, BED, PUMP]) {
      expect(await ask(both(true, false), question, false), question.type).toBe(true);
      expect(await ask(both(false, true), question, false), question.type).toBe(false);
      expect(await ask(both(true, true), question, false), question.type).toBe(true);
    }
  });

  it('gives an object once when several ways lead to it, and as long as one is left', async () => {
    const ways = (first: Change, second: Change, direct: boolean): Setup => async (f) => {
      await f.object('Patient', 'p');
      for (const [id, link] of [['w', first], ['w2', second]] as const) {
        await f.object('Ward', id);
        await f.grant('Ward', id, 'assigned', 'ann');
        await f.link('AdmittedTo', 'p', id, link ?? {});
      }
      if (direct) await f.grant('Patient', 'p', 'clinician', 'ann');
    };
    expect(await ask(ways({}, {}, true), PATIENT, false)).toBe(true);
    expect(await ask(ways(deleted, {}, false), PATIENT, false)).toBe(true);
    expect(await ask(ways(deleted, deleted, true), PATIENT, false)).toBe(true);
    expect(await ask(ways(deleted, deleted, false), PATIENT, false)).toBe(false);
  });

  // ── Consent ──

  /** Ann may see patient p and every record; p has not decided. */
  const person = (...more: Setup[]): Setup => async (f) => {
    await f.object('Patient', 'p');
    await f.grant('Patient', 'p', 'clinician', 'ann');
    for (const step of more) await step(f);
  };
  const decide = (decision: string, { type = 'Patient', id = 'p', purpose = CARE, tenant = 't1' } = {}): Setup => (f) => f.decide(type, id, purpose, decision, tenant);
  const carer = ({ id = 'p', user = 'ann', tenant = 't1', type = 'Patient' } = {}): Setup => (f) => f.grant(type, id, 'carer', user, tenant);
  const optOut = ({ type = 'Patient', id = 'p', tenant = 't1' } = {}): Setup => (f) => f.optOut(type, id, tenant);

  it.each<[string, boolean, Question, Setup]>([
    ['the person granted it', true, PATIENT, person(decide('granted'))],
    ['the person refused', false, PATIENT, person(decide('refused'))],
    ['an older record could not be placed', false, PATIENT, person(decide('unplaced'))],
    ['nothing is recorded', false, PATIENT, person()],
    ['nothing is recorded, for a carer', true, PATIENT, person(carer())],
    ['the person refused, for a carer', false, PATIENT, person(carer(), decide('refused'))],
    ['an older record could not be placed, for a carer', false, PATIENT, person(carer(), decide('unplaced'))],
    ['the person opted out, for a carer', false, PATIENT, person(carer(), optOut())],
    ['the person opted out but granted this purpose', true, PATIENT, person(optOut(), decide('granted'))],
    ['the person refused after granting', false, PATIENT, person(decide('granted'), decide('refused'))],
    ['the person granted after refusing', true, PATIENT, person(decide('refused'), decide('granted'))],

    ['granted for another purpose', false, PATIENT, person(decide('granted', { purpose: 'RESEARCH' }))],
    ['refused for another purpose, for a carer', true, PATIENT, person(carer(), decide('refused', { purpose: 'RESEARCH' }))],
    ['granted in another tenant', false, PATIENT, person(decide('granted', { tenant: 't2' }))],
    ['refused in another tenant, for a carer', true, PATIENT, person(carer(), decide('refused', { tenant: 't2' }))],
    ['granted by someone of another type with the same ID', false, PATIENT, person(decide('granted', { type: 'Staff' }))],
    ['refused by someone of another type with the same ID, for a carer', true, PATIENT, person(carer(), decide('refused', { type: 'Staff' }))],
    ['granted by someone else', false, PATIENT, person(decide('granted', { id: 'q' }))],
    ['refused by someone else, for a carer', true, PATIENT, person(carer(), decide('refused', { id: 'q' }))],
    ['an opt-out in another tenant, for a carer', true, PATIENT, person(carer(), optOut({ tenant: 't2' }))],
    ['an opt-out of another type, for a carer', true, PATIENT, person(carer(), optOut({ type: 'Staff' }))],
    ['an opt-out of someone else, for a carer', true, PATIENT, person(carer(), optOut({ id: 'q' }))],
    ['someone else is the carer', false, PATIENT, person(carer({ user: 'bob' }))],
    ['a carer of someone else', false, PATIENT, person(carer({ id: 'q' }))],
    ['a carer of someone else who exists', false, PATIENT, person((f) => f.object('Patient', 'q'), carer({ id: 'q' }))],
    ['a carer in another tenant', false, PATIENT, person(carer({ tenant: 't2' }))],
    ['granted, but no permission', false, { ...PATIENT, user: 'bob' }, person(decide('granted'))],
    ['a carer without the permission', false, { ...PATIENT, user: 'bob' }, person(carer({ user: 'bob' }))],
    ['a record about nobody', true, WARD, ward()],
    ['a record about nobody, without permission', false, WARD, ward({ grant: null })],
  ])('%s: %s', async (_what, expected, question, setup) => {
    expect(await ask(setup, question, true)).toBe(expected);
  });

  /** A record that ann may see, and the people it is about. */
  const about = (type: string, people: ReadonlyArray<string | null>, options: Record<string, unknown> = {}): Setup => async (f) => {
    const reference = type === 'Transfer' || type === 'Referral';
    await f.object(type, 'r', reference ? { patient: people[0] ?? null } : {});
    await f.grant(type, 'r', 'viewer', 'ann');
    if (type === 'Report') for (const id of people) await f.link('ReportAbout', 'r', id!, options);
    if (type === 'Notice') for (const id of people) await f.link('NamedIn', id!, 'r', options);
  };
  const people = (states: Record<string, string>, options: Record<string, unknown> = {}): Setup => async (f) => {
    for (const [id, state] of Object.entries(states)) {
      await f.object('Patient', id, options);
      if (state === 'carer') await f.grant('Patient', id, 'carer', 'ann');
      else if (state !== 'none') await f.decide('Patient', id, CARE, state);
    }
  };
  const all = (...steps: Setup[]): Setup => async (f) => { for (const step of steps) await step(f); };
  const record = (type: string): Question => ({ type: type.toLowerCase(), table: type, id: 'r' });

  it.each<[string, boolean, Question, Setup]>([
    ...['Transfer', 'Referral', 'Report', 'Notice'].flatMap((type): Array<[string, boolean, Question, Setup]> => [
      [`a ${type} about someone who granted it`, true, record(type), all(people({ p: 'granted' }), about(type, ['p']))],
      [`a ${type} about someone who refused`, false, record(type), all(people({ p: 'refused' }), about(type, ['p']))],
      [`a ${type} about someone who has not decided`, false, record(type), all(people({ p: 'none' }), about(type, ['p']))],
      [`a ${type} about someone the user cares for`, true, record(type), all(people({ p: 'carer' }), about(type, ['p']))],
      [`a ${type} about someone deleted who refused`, false, record(type), all(people({ p: 'refused' }, deleted), about(type, ['p']))],
      [`a ${type} about someone deleted who granted it`, true, record(type), all(people({ p: 'granted' }, deleted), about(type, ['p']))],
      [`a ${type} about someone deleted, for their carer`, false, record(type), all(people({ p: 'carer' }, deleted), about(type, ['p']))],
      [`a ${type} about someone who does not exist`, false, record(type), about(type, ['p'])],
      [`a ${type} about someone who does not exist, with an old decision`, false, record(type), all(decide('granted'), about(type, ['p']))],
      [`a ${type} about someone who does not exist, with an old decision, beside someone who does`, false, record(type), all(people({ q: 'granted' }), decide('granted'), about(type, ['p']))],
      [`a ${type} about someone in another tenant, with a decision in this one`, false, record(type), all(people({ p: 'none' }, t2), decide('granted'), about(type, ['p']))],
      [`a ${type} about someone stored as another type`, false, record(type), all(people({ p: 'granted' }, { storedAs: 'Pump' }), about(type, ['p']))],
    ]),
    ...['Report', 'Notice'].flatMap((type): Array<[string, boolean, Question, Setup]> => [
      [`a ${type} about two people who granted it`, true, record(type), all(people({ p: 'granted', q: 'granted' }), about(type, ['p', 'q']))],
      [`a ${type} about two people, the second refused`, false, record(type), all(people({ p: 'granted', q: 'refused' }), about(type, ['p', 'q']))],
      [`a ${type} about two people, the first refused`, false, record(type), all(people({ p: 'refused', q: 'granted' }), about(type, ['p', 'q']))],
      [`a ${type} whose link is stored as another type`, false, record(type), all(people({ p: 'granted' }), about(type, ['p'], { storedAs: 'AdmittedTo' }))],
      [`a ${type} whose link comes from another type`, false, record(type), all(people({ p: 'granted' }), about(type, ['p'], { fromType: 'Pump' }))],
      [`a ${type} whose link leads to another type`, false, record(type), all(people({ p: 'granted' }), about(type, ['p'], { toType: 'Pump' }))],
      [`a ${type} that was about someone who refused, which has ended`, type === 'Notice', record(type), all(people({ p: 'refused' }), about(type, ['p'], deleted))],
      [`a ${type} linked in another tenant only`, type === 'Notice', record(type), all(people({ p: 'refused' }), about(type, ['p'], t2))],
    ]),
    // Beside another record.
    ['a Notice about nobody, beside one about someone who refused', true, record('Notice'), all(people({ p: 'refused' }), about('Notice', []), async (f) => {
      await f.object('Notice', 'r2');
      await f.link('NamedIn', 'p', 'r2');
    })],
    ['a Report about nobody, beside one about someone who granted it', false, record('Report'), all(people({ p: 'granted' }), about('Report', []), async (f) => {
      await f.object('Report', 'r2');
      await f.link('ReportAbout', 'r2', 'p');
    })],
    ['a Transfer about nobody, which needs someone', false, record('Transfer'), about('Transfer', [null])],
    ['a Referral about nobody, which may be', true, record('Referral'), about('Referral', [null])],
    ['a Report about nobody, which needs someone', false, record('Report'), about('Report', [])],
    ['a Notice about nobody, which may be', true, record('Notice'), about('Notice', [])],
  ])('%s: %s', async (_what, expected, question, setup) => {
    expect(await ask(setup, question, true)).toBe(expected);
  });

  /** The same IDs in both tenants. `ask` also checks that the list has each once. */
  const inTenant2 = (decision: string): Setup => async (f) => {
    await f.object('Patient', 'p', t2);
    await f.decide('Patient', 'p', CARE, decision, 't2');
    for (const type of ['Transfer', 'Notice']) {
      await f.object(type, 'r', type === 'Transfer' ? { ...t2, patient: 'p' } : t2);
      await f.grant(type, 'r', 'viewer', 'ann', 't2');
    }
    await f.link('NamedIn', 'p', 'r', t2);
  };
  it.each(['Transfer', 'Notice'])('keeps tenants with the same IDs apart: %s', async (type) => {
    const here = (decision: string): Setup => all(people({ p: decision }), about(type, ['p']));
    expect(await ask(all(here('granted'), inTenant2('refused')), record(type), true)).toBe(true);
    expect(await ask(all(here('granted'), inTenant2('refused')), { ...record(type), tenant: 't2' }, true)).toBe(false);
    expect(await ask(all(here('refused'), inTenant2('granted')), record(type), true)).toBe(false);
    expect(await ask(all(here('refused'), inTenant2('granted')), { ...record(type), tenant: 't2' }, true)).toBe(true);
  });

  // The permission is itself the relation of the exemption, so it is not asked twice.
  const CARER = { ...PATIENT, permission: 'carer' };
  it.each<[string, boolean, Question, Setup]>([
    ['nothing is recorded', true, CARER, person(carer())],
    ['the person granted it', true, CARER, person(carer(), decide('granted'))],
    ['the person refused', false, CARER, person(carer(), decide('refused'))],
    ['an older record could not be placed', false, CARER, person(carer(), decide('unplaced'))],
    ['the person opted out', false, CARER, person(carer(), optOut())],
    ['the user is no carer', false, CARER, person()],
    ['the person is deleted', false, CARER, async (f) => { await f.object('Patient', 'p', deleted); await f.grant('Patient', 'p', 'carer', 'ann'); }],
  ])('for a carer who asks as one, %s: %s', async (_what, expected, question, setup) => {
    expect(await ask(setup, question, true)).toBe(expected);
  });

  it('looks at the person and not at the record when both have the relation of the exemption', async () => {
    const viewer = (f: Facts): AccessSql => accessSql(f, { consent: { ...consent, exemptions: { patient: 'viewer' } } });
    const undecided = all(people({ p: 'none' }), about('Report', ['p']));
    expect(await ask(undecided, record('Report'), true, viewer)).toBe(false);
    expect(await ask(all(undecided, (f) => f.grant('Patient', 'p', 'clinician', 'ann')), record('Report'), true, viewer)).toBe(true);
  });

  it('has no exemption when it is switched off', async () => {
    const off = (facts: Facts): AccessSql => accessSql(facts, { consent: { subjects: consent.subjects, purposes: consent.purposes } });
    expect(await ask(person(carer()), PATIENT, true, off)).toBe(false);
    expect(await ask(person(carer(), decide('granted')), PATIENT, true, off)).toBe(true);
  });

  it('takes any text as a purpose', async () => {
    const purpose = "carer's \\ direct-care";
    const other = (f: Facts): AccessSql => accessSql(f, { consent: { ...consent, purposes: { ...consent.purposes, patient: purpose } } });
    expect(await ask(person(decide('granted', { purpose })), PATIENT, true, other)).toBe(true);
    expect(await ask(person(decide('granted')), PATIENT, true, other)).toBe(false);
  });

  // ── Two types of person, each asked for a purpose of its own ──

  const ACCOUNT = { type: 'account', table: 'Account', id: 'r' };
  const CUSTOMER = { type: 'customer', table: 'Customer', id: 'c' };
  /** An account of customer c, about patient p too if `patient` says so. Both have the same ID if `same` does. */
  const account = (...more: Setup[]): Setup => async (f) => {
    await f.object('Patient', 'p');
    await f.object('Customer', 'c');
    await f.object('Account', 'r', { patient: 'p', customer: 'c' });
    for (const [type, id] of [['Account', 'r'], ['Customer', 'c']] as const) await f.grant(type, id, 'viewer', 'ann');
    for (const step of more) await step(f);
  };
  const customer = (decision: string, purpose = KYC): Setup => decide(decision, { type: 'Customer', id: 'c', purpose });
  it.each<[string, boolean, Question, Setup]>([
    ['both consent, each for theirs', true, ACCOUNT, account(decide('granted'), customer('granted'))],
    ['only the patient consents', false, ACCOUNT, account(decide('granted'))],
    ['only the customer consents', false, ACCOUNT, account(customer('granted'))],
    ['the customer refuses', false, ACCOUNT, account(decide('granted'), customer('refused'))],
    ['the patient refuses', false, ACCOUNT, account(decide('refused'), customer('granted'))],
    ['the customer consents for the purpose of patients', false, ACCOUNT, account(decide('granted'), customer('granted', CARE))],
    ['the patient consents for the purpose of customers', false, ACCOUNT, account(decide('granted', { purpose: KYC }), customer('granted'))],
    ['a carer of the patient, and the customer consents', true, ACCOUNT, account(carer(), customer('granted'))],
    ['a customer who consents', true, CUSTOMER, account(customer('granted'))],
    ['a customer who consents for the purpose of patients', false, CUSTOMER, account(customer('granted', CARE))],
    ['a carer of a customer, who has no exemption', false, CUSTOMER, account(carer({ type: 'Customer', id: 'c' }))],
  ])('%s: %s', async (_what, expected, question, setup) => {
    expect(await ask(setup, question, true)).toBe(expected);
  });

  // ── Emergency access of ann to patient p ──

  const inEmergency = (f: Facts): AccessSql => accessSql(f, { consent: { ...consent, emergencies: ['patient'] } });
  const open = (options: { type?: string; id?: string; purpose?: string; user?: string; tenant?: string; minutes?: number; ended?: boolean } = {}): Setup => (f) => {
    const { type = 'Patient', id = 'p', purpose = CARE, ...rest } = options;
    return f.emergency(type, id, purpose, rest);
  };
  const refused = person(decide('refused'));
  const twoPeople = (type: string, q: string): Setup => all(people({ p: 'refused', q }), about(type, ['p', 'q']));
  it.each<[string, boolean, Question, Setup]>([
    ['one who refused', true, PATIENT, all(refused, open())],
    ['one who has not decided', true, PATIENT, all(person(), open())],
    ['one who opted out, for a carer', true, PATIENT, all(person(carer(), optOut()), open())],
    ['one whose decision could not be placed', true, PATIENT, all(person(decide('unplaced')), open())],
    ['one who granted it', true, PATIENT, all(person(decide('granted')), open())],
    ['a user without permission', false, { ...PATIENT, user: 'bob' }, all(refused, open({ user: 'bob' }))],
    ['opened by somebody else', false, PATIENT, all(refused, open({ user: 'bob' }))],
    ['to somebody else', false, PATIENT, all(refused, (f) => f.object('Patient', 'q'), open({ id: 'q' }))],
    ['to somebody of another type with the same ID', false, PATIENT, all(refused, open({ type: 'Customer' }))],
    ['in another tenant', false, PATIENT, all(refused, open({ tenant: 't2' }))],
    ['for another purpose', false, PATIENT, all(refused, open({ purpose: KYC }))],
    ['run out', false, PATIENT, all(refused, open({ minutes: -1 }))],
    ['ended', false, PATIENT, all(refused, open({ ended: true }))],
    ['run out, and another to somebody else', false, PATIENT, all(refused, open({ minutes: -1 }), open({ id: 'q' }))],
    ['ended, and another that is open', true, PATIENT, all(refused, open({ ended: true }), open())],
    ...['Transfer', 'Referral', 'Report', 'Notice'].map((type): [string, boolean, Question, Setup] => [`a ${type} about them`, true, record(type), all(people({ p: 'refused' }), about(type, ['p']), open())]),
    ...['Report', 'Notice'].flatMap((type): [string, boolean, Question, Setup][] => [
      [`a ${type} about them and somebody else who refused`, false, record(type), all(twoPeople(type, 'refused'), open())],
      [`a ${type} about them and somebody who consents`, true, record(type), all(twoPeople(type, 'granted'), open())],
      [`a ${type} about two, with access to both`, true, record(type), all(twoPeople(type, 'refused'), open(), open({ id: 'q' }))],
      [`a ${type} linked to them twice`, true, record(type), all(people({ p: 'refused' }), about(type, ['p', 'p']), open())],
    ]),
    ['an account that is about a customer who refuses too', false, ACCOUNT, all(account(decide('refused'), customer('refused')), open())],
    ['a type that has no emergency access', false, CUSTOMER, all(account(customer('refused')), open({ type: 'Customer', id: 'c', purpose: KYC }))],
  ])('emergency access, %s: %s', async (_what, expected, question, setup) => {
    expect(await ask(setup, question, true, inEmergency)).toBe(expected);
    // Without it in the packs, the same facts give nothing more than a decision does.
    if (expected && !_what.includes('granted')) expect(await ask(setup, question, true)).toBe(false);
  });

  it('says for the audit who it is about, and what let the user in', async () => {
    const sql = accessSql(facts, { consent: { ...consent, emergencies: ['patient'] } });
    const about = async (type: string, id: string) => (await db.query<{ about: AuditedPerson[] }>(sql.consenting(type), ['t1', 'ann', [id]])).rows[0]?.about;
    for (const id of ['yes', 'no', 'carer']) await facts.object('Patient', id);
    await facts.decide('Patient', 'yes', CARE, 'granted');
    await facts.decide('Patient', 'no', CARE, 'refused');
    await facts.grant('Patient', 'carer', 'carer', 'ann');
    await facts.emergency('Patient', 'no', CARE);
    await facts.emergency('Patient', 'no', CARE);
    const { rows: [newest] } = await db.query<{ id: string }>(`SELECT id FROM "${facts.accessName}".emergency ORDER BY opened_at DESC, id DESC LIMIT 1`);
    // Consent goes first: nobody needed the emergency access.
    await facts.emergency('Patient', 'yes', CARE);
    const person = (id: string, ground: object) => ({ type: 'Patient', id, purpose: CARE, ...ground });
    expect(await about('patient', 'yes')).toEqual([person('yes', { ground: 'consent' })]);
    expect(await about('patient', 'carer')).toEqual([person('carer', { ground: 'exemption' })]);
    expect(await about('patient', 'no')).toEqual([person('no', { ground: 'emergency', emergencyAccess: newest!.id })]);
    await facts.object('Transfer', 'known', { patient: 'no' });
    await facts.object('Transfer', 'typed', { patient: 'Jo Bloggs' });
    const { rows: subjects } = await db.query<{ _id: string; about: AuditedPerson[] }>(sql.subjects('transfer'), ['t1', 'ann', ['known', 'typed']]);
    // What a field holds is only an ID if somebody has it.
    expect(new Map(subjects.map((row) => [row._id, row.about]))).toEqual(new Map([['known', [person('no', { ground: 'emergency', emergencyAccess: newest!.id })]], ['typed', [{ type: 'Patient' }]]]));
    await facts.object('Report', 'r');
    for (const id of ['yes', 'no', 'carer']) await facts.link(consent.subjects.report!.flatMap((s) => (s.kind === 'link' ? [s.link] : []))[0]!, 'r', id);
    expect((await about('report', 'r'))!.map(({ id, ground }) => `${id} ${ground}`).sort()).toEqual(['carer exemption', 'no emergency', 'yes consent']);
  });

  it('asks a patient and a customer with one ID apart', async () => {
    const same = (patient: string, other: string): Setup => async (f) => {
      await f.object('Patient', 'x');
      await f.object('Customer', 'x');
      for (const type of ['Patient', 'Customer']) await f.grant(type, 'x', type === 'Patient' ? 'clinician' : 'viewer', 'ann');
      await f.decide('Patient', 'x', CARE, patient);
      await f.decide('Customer', 'x', KYC, other);
    };
    expect(await ask(same('refused', 'granted'), { ...PATIENT, id: 'x' }, true)).toBe(false);
    expect(await ask(same('refused', 'granted'), { ...CUSTOMER, id: 'x' }, true)).toBe(true);
    expect(await ask(same('granted', 'refused'), { ...PATIENT, id: 'x' }, true)).toBe(true);
    expect(await ask(same('granted', 'refused'), { ...CUSTOMER, id: 'x' }, true)).toBe(false);
  });

  it('asks the consent of somebody who was deleted, and takes none from somebody who never was', async () => {
    await facts.object('Patient', 'gone', deleted);
    await facts.object('Patient', 'no');
    await facts.decide('Patient', 'gone', CARE, 'granted');
    await facts.decide('Patient', 'no', CARE, 'refused');
    await facts.object('Patient', 'elsewhere', { tenant: 't2' });
    for (const id of ['never', 'elsewhere']) await facts.decide('Patient', id, CARE, 'granted');
    const { rows } = await db.query(accessSql(facts).consenting('patient'), ['t1', 'ann', ['gone', 'no', 'never', 'elsewhere']]);
    expect(rows).toEqual([{ _id: 'gone', about: [{ type: 'Patient', id: 'gone', purpose: CARE, ground: 'consent' }] }]);
  });

  it('gives of many objects those that were asked for, whether or not there is permission for them', async () => {
    for (const id of ['mine', 'other', 'theirs', 'unasked']) {
      await facts.object('Patient', id);
      if (id !== 'theirs') await facts.grant('Patient', id, 'clinician', 'ann');
      if (id !== 'other') await facts.decide('Patient', id, CARE, 'granted');
    }
    const some = ['t1', 'ann', ['mine', 'mine', 'other', 'theirs', 'nobody']];
    const ids = async (sql: string) => (await db.query<{ _id: string; consented?: boolean }>(sql, some)).rows.map(({ _id, consented }) => `${_id} ${consented ?? ''}`.trim()).sort();
    expect(await ids(accessSql(facts).standing('patient', 'viewer'))).toEqual(['mine true', 'other false']);
    expect(await ids(accessSql(facts).consenting('patient'))).toEqual(['mine', 'theirs']);
    expect(await ids(accessSql(facts).allowing('patient'))).toEqual(['mine', 'theirs']);
  });

  it('asks those whom links name, and not those whom the record itself names', async () => {
    // A transfer that names a patient in a field and another by a link.
    const both = { ...consent.subjects, transfer: [{ kind: 'reference' as const, field: 'patient', required: true }, { kind: 'link' as const, link: 'TransferOf', objectIs: 'from' as const, required: false }] };
    const sql = accessSql(facts, { consent: { ...consent, subjects: both } });
    for (const id of ['yes', 'no']) await facts.object('Patient', id);
    await facts.decide('Patient', 'yes', CARE, 'granted');
    await facts.decide('Patient', 'no', CARE, 'refused');
    for (const [id, field, link] of [['a', 'no', 'yes'], ['b', 'yes', 'no'], ['c', 'no', undefined], ['d', 'yes', 'yes']] as const) {
      await facts.object('Transfer', id, { patient: field });
      if (link) await facts.link('TransferOf', id, link);
    }
    const ids = async (text: string) => (await db.query<{ _id: string }>(text, ['t1', 'ann', ['a', 'b', 'c', 'd', 'nobody']])).rows.map((row) => row._id).sort();
    expect(await ids(sql.consenting('transfer'))).toEqual(['d']);
    expect(await ids(sql.consenting('transfer', 'links'))).toEqual(['a', 'c', 'd']);
  });

  it('asks a person alone, and not somebody else whom their record names', async () => {
    // A customer whose record names a patient too.
    const sql = accessSql(facts, { consent: { ...consent, subjects: { ...consent.subjects, customer: [{ kind: 'self' }, { kind: 'link', link: 'CustomerOf', objectIs: 'from', required: false }] } } });
    await facts.object('Customer', 'c');
    await facts.object('Patient', 'p');
    await facts.link('CustomerOf', 'c', 'p');
    await facts.decide('Customer', 'c', KYC, 'granted');
    await facts.decide('Patient', 'p', CARE, 'refused');
    const ids = async (text: string) => (await db.query<{ _id: string }>(text, ['t1', 'ann', ['c']])).rows.map((row) => row._id);
    expect(await ids(sql.consenting('customer'))).toEqual([]);
    expect(await ids(sql.allowing('customer'))).toEqual(['c']);
    expect(() => sql.allowing('ward')).toThrow(/is not a person/);
  });

  // ── Development, where everybody may do everything ──

  describe('if everybody has every permission', () => {
    const open = (f: Facts): AccessSql => accessSql(f, { everyoneMay: true });
    const nobody = { user: 'nobody' };
    it.each<[string, boolean, Question, Setup, boolean]>([
      ['a ward', true, { ...WARD, ...nobody }, ward({ grant: null }), true],
      ['a ward of another tenant', false, { ...WARD, ...nobody, tenant: 't2' }, ward({ grant: null }), true],
      ['a ward that was deleted', false, { ...WARD, ...nobody }, ward({ grant: null, ward: deleted }), true],
      ['a patient who consents', true, { ...PATIENT, ...nobody }, person(decide('granted')), true],
      ['a patient who refuses', false, { ...PATIENT, ...nobody }, person(decide('refused')), true],
      ['a patient who refuses, without asking for consent', true, { ...PATIENT, ...nobody }, person(decide('refused')), false],
      ['a patient who has not decided, by the exemption', true, { ...PATIENT, ...nobody }, person(), true],
      ['a patient who opted out', false, { ...PATIENT, ...nobody }, person(optOut()), true],
      ['a customer who has not decided', false, { ...CUSTOMER, ...nobody }, account(), true],
    ])('%s: %s', async (_what, expected, question, setup, withConsent) => {
      expect(await ask(setup, question, withConsent, open)).toBe(expected);
    });

    it('takes nothing but true for it', async () => {
      const text = (f: Facts): AccessSql => accessSql(f, { everyoneMay: 'false' as unknown as boolean });
      expect(await ask(ward({ grant: null }), { ...WARD, ...nobody }, true, text)).toBe(false);
    });

    it('still knows no permission that the rules do not have', () => {
      expect(() => open(facts).withConsent.check('patient', 'owner')).toThrow(/has no permission/);
    });
  });
});
