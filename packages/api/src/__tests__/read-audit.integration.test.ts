/**
 * Who read what, as the audit table has it. That no way to read is missed is tested in `access-matrix.integration.test.ts`.
 *
 * Requires PostgreSQL; set PG_TEST_URL or this is skipped.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildSchema, graphql, isObjectType } from 'graphql';
import type { GraphQLFieldResolver } from 'graphql';
import { PubSub } from 'graphql-subscriptions';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateGraphQLSchema } from '@openfoundry/odl';
import { compilePacks, findPacks } from '@openfoundry/packs';
import { AuditWriter } from '@openfoundry/security';
import { PostgresAuditStore, PostgresEmergencyStore } from '@openfoundry/storage-postgres';
import { createCdmRouter } from '../cdm/router.js';
import { openEmergencyAccess } from '../emergency/router.js';
import { createFhirRouter } from '../fhir/index.js';
import { generateResolvers } from '../graphql/resolver-generator.js';
import { readsFor } from '../reads/index.js';
import { recorderFor } from '../reads/record.js';
import { createIdFilteredSubscription, EVENT, TENANT } from '../subscriptions/subscription-manager.js';
import { PG_TEST_URL, pgWorld } from './pg-world.js';
import type { Tenant, World } from './pg-world.js';

const DIRS = [resolve(import.meta.dirname, '../../../../domain-packs')];
const packs = compilePacks(findPacks({ dirs: DIRS, names: ['core', 'nhs-acute'] }));
const aml = compilePacks(findPacks({ dirs: DIRS, names: ['core', 'aml'] }));
const sdl = generateGraphQLSchema(packs.schema);
type Row = Record<string, unknown>;

describe.skipIf(!PG_TEST_URL)('the audit of reads', () => {
  let world: World;
  let t: Tenant;
  let audit: PostgresAuditStore;
  let ward: string, yes: string, no: string;

  beforeAll(async () => { world = await pgWorld(packs.schema, packs.dataSubjects, packs.fieldPermissions, { packs, exemption: true }); });
  afterAll(async () => { await world?.close(); });
  const withAudit = (tenant: Tenant): PostgresAuditStore => {
    const store = new PostgresAuditStore(tenant.storage.pool);
    Object.assign(tenant.deps, { emergencies: new PostgresEmergencyStore(tenant.storage.pool), auditWriter: new AuditWriter(store) });
    return store;
  };
  const admitted = async (nhsNumber: string, decision?: 'granted' | 'refused') => {
    const id = await t.create('Patient', { nhsNumber, name: `Name${nhsNumber}`, dateOfBirth: '1950-01-01', status: 'ACTIVE' });
    await t.storage.createLink(t.ctx, 'AdmittedTo', id, ward, { admissionDate: '2026-01-01T00:00:00Z', reason: 'r' });
    if (decision) await t.decide(id, decision);
    return id;
  };
  beforeEach(async () => {
    vi.restoreAllMocks();
    t = world.tenant();
    audit = withAudit(t);
    ward = await t.create('Ward', { name: 'W', specialty: 's', capacity: 5 });
    await t.grant('Ward', ward, 'assigned');
    [yes, no] = [await admitted('1', 'granted'), await admitted('2', 'refused')];
  });

  const rows = async (of = t): Promise<Row[]> => (await of.storage.pool.query<Row>(
    `SELECT op_type, op_object_type AS type, op_object_id AS id, code, detail, objects FROM audit.audit_records WHERE tenant_id = $1 AND op_type IN ('read', 'query') ORDER BY timestamp, id`, [of.ctx.tenantId])).rows;
  const reads = () => readsFor(t.deps, t.context());
  /** The query of the guide, as it stands there. */
  const whoSaw = async (of: Tenant, id: string, type = 'Patient'): Promise<Row[]> => {
    const guide = readFileSync(resolve(import.meta.dirname, '../../../../deploy/README.md'), 'utf8');
    const sql = guide.slice(guide.indexOf('### Who Saw What')).match(/```sql\n([^`]*)```/)![1]!;
    return (await of.storage.pool.query<Row>(sql.replaceAll('<id>', id).replaceAll('Patient', type).replaceAll("'default'", `'${of.ctx.tenantId}'`))).rows;
  };
  const person = (id: string, ground?: string) => ({ type: 'Patient', id, purpose: 'DIRECT_CARE', ...(ground && { ground }) });
  const query = async (source: string, context = t.context()) => {
    const graph = buildSchema(sdl);
    for (const [name, fields] of Object.entries(generateResolvers(packs.schema, t.deps).resolvers as Record<string, Record<string, unknown>>)) {
      const type = graph.getType(name);
      if (isObjectType(type)) for (const [field, resolver] of Object.entries(fields)) if (typeof resolver === 'function' && type.getFields()[field]) type.getFields()[field]!.resolve = resolver as GraphQLFieldResolver<unknown, unknown>;
    }
    return graphql({ schema: graph, source, contextValue: context });
  };

  it('names the object, its version, whom it is about and the ground', async () => {
    await reads().get('Patient', yes, ['name', 'id']);
    expect(await rows()).toEqual([{
      op_type: 'read', type: 'Patient', id: yes, code: null, detail: { kind: 'object', result: 'success', fields: ['id', 'name'] },
      objects: [{ type: 'Patient', id: yes, version: 1, about: [person(yes, 'consent')] }],
    }]);
  });

  it('has the emergency access by its ID, and the exemption', async () => {
    const opened = await openEmergencyAccess(t.deps, { subject: no, reason: 'Unconscious' }, t.context());
    const undecided = await admitted('3');
    await t.grant('Patient', undecided, 'care_team');
    for (const id of [no, undecided]) expect((await reads().get('Patient', id)).is).toBe('shown');
    const about = (await rows()).map((r) => (r['objects'] as { about: unknown[] }[])[0]!.about[0]);
    expect(about).toEqual([{ ...person(no, 'emergency'), emergencyAccess: (opened as { data: { id: string } }).data.id }, person(undecided, 'exemption')]);
  });

  it('does not take for a person what a field holds', async () => {
    const record = await t.create('DischargeRecord', { patient: 'Jo Bloggs of no. 5', ward, destination: 'HOME', dischargeDate: '2026-01-01T00:00:00Z' });
    await t.grant('DischargeRecord', record, 'clinician');
    expect((await reads().get('DischargeRecord', record)).is).toBe('withheld');
    expect(await rows()).toMatchObject([{ id: record, code: 'CONSENT_DENIED', objects: [{ id: record, withheld: true, about: [{ type: 'Patient' }] }] }]);
    expect(JSON.stringify(await rows())).not.toContain('Bloggs');
  });

  it('says who was refused, by consent with the person, and without permission not even which ID', async () => {
    expect((await reads().get('Patient', no)).is).toBe('withheld');
    expect((await reads().get('Patient', 'Jo Bloggs')).is).toBe('denied');
    expect((await reads().versions('Patient', no)).is).toBe('shown');
    expect((await reads().links('Patient', no, 'AdmittedTo', 'outbound', { offset: 0, limit: 5 })).is).toBe('shown');
    const denied = { op_type: 'read', type: 'Patient', id: no, code: 'CONSENT_DENIED', objects: [{ type: 'Patient', id: no, withheld: true, about: [person(no)] }] };
    expect(await rows()).toEqual([
      { ...denied, detail: { kind: 'object', result: 'denied' } },
      { op_type: 'read', type: 'Patient', id: null, code: 'FORBIDDEN', detail: { kind: 'object', result: 'denied' }, objects: null },
      { ...denied, detail: { kind: 'history', result: 'denied' } },
      { ...denied, detail: { kind: 'links', result: 'denied' } },
    ]);
  });

  it('records a list, a search and an aggregate once each, also if nothing is found', async () => {
    await reads().list('Patient', { offset: 0, limit: 10 });
    await reads().list('Patient', { offset: 50, limit: 10, isExport: true });
    await reads().search('Patient', { query: 'Nobody', offset: 0, limit: 5 });
    await reads().aggregate('Patient', { fields: [{ field: '*', fn: 'count', alias: 'n' }], groupBy: ['status'] });
    const record = await t.create('DischargeRecord', { patient: yes, ward, destination: 'HOME', dischargeDate: '2026-01-01T00:00:00Z' });
    await t.grant('DischargeRecord', record, 'clinician');
    await reads().aggregate('DischargeRecord', { fields: [{ field: '*', fn: 'count', alias: 'n' }], groupBy: ['patient', 'ward'] });
    const found = await rows();
    expect(found.map((r) => [r['op_type'], (r['detail'] as Row)['kind'], (r['objects'] as { id: string }[]).map((o) => o.id)])).toEqual([
      ['query', 'list', [yes]], ['query', 'export', []], ['query', 'search', []], ['query', 'aggregate', []],
      // Grouped by who it is, it names them. A ward is about nobody.
      ['query', 'aggregate', [yes]],
    ]);
    expect(found.slice(3).map((r) => (r['detail'] as Row)['fields'])).toEqual([['status'], ['patient', 'ward']]);
    expect(JSON.stringify(found)).not.toMatch(/Nobody|Name1|ACTIVE/);
  });

  it('records somebody who asks about a field that they may not see', async () => {
    const nobody = { ...t.context(), user: { ...t.user, roles: ['nobody'] } };
    await expect(readsFor(t.deps, nobody).list('Patient', { filter: { field: 'name', operator: 'eq', value: 'Secret' }, offset: 0, limit: 5 })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await rows()).toEqual([{ op_type: 'query', type: 'Patient', id: null, code: 'FORBIDDEN', detail: { kind: 'list', result: 'denied' }, objects: null }]);
  });

  it('has the fields that a query selected, and none that the user may not see', async () => {
    const source = `query { patient(id: "${yes}") { __typename ...A born: dateOfBirth name @skip(if: true) status @include(if: false) ... on Patient { dateOfBirth @include(if: true) } admissions { edges { node { reason } } } } } fragment A on Patient { nhsNumber }`;
    expect((await query(source)).errors).toBeUndefined();
    await query(`{ patients { totalCount edges { node { __typename } } } }`);
    await query(`{ patients { edges { node { id name } } } }`, { ...t.context(), user: { ...t.user, roles: ['nobody'] } });
    const found = await rows();
    const seen = (await readsFor(t.deps, { ...t.context(), user: { ...t.user, roles: ['nobody'] } }).list('Patient', { offset: 0, limit: 1 })).items[0]!;
    expect(seen.hidden).toContain('name');
    expect(found.map((r) => [(r['detail'] as Row)['kind'], (r['detail'] as { fields: string[] }).fields, (r['objects'] as Row[]).length])).toEqual([
      ['object', ['nhsNumber', 'dateOfBirth'], 1], ['field', ['reason'], 1], ['list', [], 0], ['list', ['id', 'name'].filter((f) => !seen.hidden.includes(f)), 1],
    ]);
  });

  it('has who is on a ward, with those who are shown as withheld, and a ward that a patient leads to', async () => {
    await query(`{ ward(id: "${ward}") { patients { edges { node { id name } } } } }`);
    await query(`{ patient(id: "${yes}") { currentWard { name } } }`);
    const [patients, , current] = await rows();
    // A ward is about nobody, so that reading it alone is not recorded.
    expect(patients).toMatchObject({ op_type: 'read', type: 'Ward', id: null, detail: { kind: 'field', field: 'patients', fields: ['id', 'name'] } });
    const objects = patients!['objects'] as Row[];
    expect(objects.filter((o) => o['type'] === 'Patient')).toEqual([
      { type: 'Patient', id: yes, version: 1, about: [person(yes, 'consent')] }, { type: 'Patient', id: no, withheld: true, about: [person(no)] },
    ]);
    expect(objects.filter((o) => o['type'] === 'AdmittedTo')).toMatchObject([{ from: { type: 'Patient', id: yes }, to: { type: 'Ward', id: ward }, about: [person(yes, 'consent')] }]);
    expect(current).toMatchObject({ type: 'Patient', detail: { kind: 'field', field: 'currentWard', fields: ['name'] }, objects: [{ type: 'AdmittedTo', to: { type: 'Ward', id: ward }, about: [person(yes, 'consent')] }] });
  });

  it('has whom a field that leads to many was asked about, if it gives only a number or nothing', async () => {
    await query(`{ patient(id: "${yes}") { admissions { totalCount } } }`);
    await query(`{ patient(id: "${yes}") { admissions(first: 0) { edges { node { reason } } } } }`);
    const fields = (await rows()).filter((r) => (r['detail'] as Row)['kind'] === 'field');
    expect(fields.map((r) => [(r['detail'] as Row)['fields'], (r['objects'] as Row[]).map((o) => [o['type'], o['id'], 'from' in o])])).toEqual([[[], [['Patient', yes, false]]], [['reason'], [['Patient', yes, false]]]]);
  });

  it('has a record for each of those that one query names, and whom a number is grouped by only if the answer says it', async () => {
    const other = await admitted('5', 'granted');
    await query(`{ a: patient(id: "${yes}") { name } b: patient(id: "${other}") { name } }`);
    expect((await rows()).map((r) => [r['id'], (r['objects'] as { id: string }[]).map((o) => o.id)]).sort()).toEqual([[yes, [yes]], [other, [other]]].sort());
    const record = await t.create('DischargeRecord', { patient: yes, ward, destination: 'HOME', dischargeDate: '2026-01-01T00:00:00Z' });
    await t.grant('DischargeRecord', record, 'clinician');
    for (const wanted of ['totalGroups', 'groups { values }', 'groups { keys values }']) {
      expect((await query(`{ dischargeRecordAggregate(fields: [{ field: "*", fn: COUNT, alias: "n" }], groupBy: ["patient"]) { ${wanted} } }`)).errors).toBeUndefined();
    }
    expect((await rows()).slice(2).map((r) => r['objects'])).toEqual([[], [], [{ type: 'Patient', id: yes, about: [person(yes, 'consent')] }]]);
  });

  it('records whom an aggregate names that is grouped by ID', async () => {
    const { groups } = await reads().aggregate('Patient', { fields: [{ field: '*', fn: 'count', alias: 'n' }], groupBy: ['_id'] });
    expect(groups.map(({ keys }) => keys['_id'])).toEqual([yes]);
    expect(await rows()).toMatchObject([{ detail: { kind: 'aggregate', fields: ['id'] }, objects: [{ type: 'Patient', id: yes, about: [person(yes, 'consent')] }] }]);
  });

  it('says that somebody was asked about of whom there is nothing', async () => {
    await reads().links('Patient', yes, 'UnderCareOf', 'outbound', { offset: 0, limit: 5 });
    await query(`{ patient(id: "${yes}") { consultant { name } currentBed { number } } }`);
    const nothing = [{ type: 'Patient', id: yes, about: [person(yes, 'consent')] }];
    expect((await rows()).filter((r) => (r['detail'] as Row)['kind'] !== 'object').map((r) => r['objects'])).toEqual([nothing, nothing, nothing]);
  });

  it('does not say that somebody consented to what they withheld a moment before', async () => {
    const { visible } = t.deps.access;
    // They consent between the read and the question why there was nothing.
    Object.assign(t.deps.access, { visible: (...caller: Parameters<typeof visible>) => ({ ...visible.apply(t.deps.access, caller), named: async () => [] }) });
    expect((await reads().get('Patient', yes)).is).toBe('withheld');
    expect(await rows()).toMatchObject([{ code: 'CONSENT_DENIED', objects: [{ id: yes, withheld: true, about: [person(yes)] }] }]);
    expect(JSON.stringify(await rows())).not.toContain('ground');
  });

  it('has each version of a history with the person whom it named', async () => {
    const record = await t.create('DischargeRecord', { patient: no, ward, destination: 'HOME', dischargeDate: '2026-01-01T00:00:00Z' });
    await t.grant('DischargeRecord', record, 'clinician');
    await t.storage.updateObject(t.ctx, 'DischargeRecord', record, { patient: yes });
    // The first version names somebody who refuses, and is not given.
    expect(await reads().versions('DischargeRecord', record)).toMatchObject({ is: 'shown', versions: [{}] });
    expect((await rows()).at(-1)).toMatchObject({ detail: { kind: 'history' }, objects: [{ id: record, version: 2, about: [person(yes, 'consent')] }] });
    expect((await rows()).at(-1)!['objects']).toHaveLength(1);
  });

  it('finds everybody who saw anything about a person, with the query of the guide', async () => {
    const record = await t.create('DischargeRecord', { patient: yes, ward, destination: 'HOME', dischargeDate: '2026-01-01T00:00:00Z' });
    await t.grant('DischargeRecord', record, 'clinician');
    await reads().get('DischargeRecord', record);
    await createFhirRouter({ deps: t.deps })({ method: 'GET', path: `Patient/${yes}`, query: {}, user: t.user } as never);
    await createCdmRouter({ deps: t.deps })({ method: 'GET', path: 'Patient/export', query: {}, user: t.user } as never);
    await reads().get('Patient', no);
    await reads().aggregate('DischargeRecord', { fields: [{ field: '*', fn: 'count', alias: 'n' }], groupBy: ['patient'] });
    const ask = (id: string) => whoSaw(t, id);
    const about = await ask(yes);
    expect(about.map((r) => [r['type'], r['kind'], r['ground'], r['withheld'], r['code']])).toEqual([
      ['DischargeRecord', 'object', 'consent', false, null], ['Patient', 'object', 'consent', false, null], ['Patient', 'export', 'consent', false, null], ['Patient', 'aggregate', 'consent', false, null],
    ]);
    expect((await ask(no)).map((r) => [r['type'], r['kind'], r['ground'], r['withheld'], r['code']])).toEqual([['Patient', 'object', null, true, 'CONSENT_DENIED']]);
    // What the mapping uses, and no more.
    expect(about[1]!['fields']).toEqual(['id', 'nhsNumber', 'name', 'family', 'given', 'dateOfBirth']);
    expect([about[2]!['fields'], about[0]!['fields']].map((f) => (f as string[]).some((n) => ['presentingComplaint', 'destination'].includes(n)))).toEqual([false, true]);
  });

  it('gives no answer if the record cannot be stored, and the next one again', async () => {
    const append = vi.spyOn(audit, 'appendAll').mockRejectedValue(new Error('the audit store is down at db.internal'));
    const context = t.context();
    const answer = await query(`{ patient(id: "${yes}") { name } patients { totalCount edges { node { name } } } }`, context);
    expect(JSON.stringify(answer)).not.toMatch(/Name1|db\.internal|"totalCount"/);
    expect(answer.errors!.map((e) => (e.extensions as { openfoundry: { category: string } }).openfoundry.category)).toEqual(['system', 'system']);
    const { status, ...body } = await t.rest('GET', '/api/v1/patients/:id', { id: yes });
    expect([status, JSON.stringify(body).includes('Name1')]).toEqual([500, false]);
    for (const ask of [() => reads().versions('Patient', yes), () => reads().links('Patient', yes, 'AdmittedTo', 'outbound', { offset: 0, limit: 5 }), () => reads().search('Patient', { query: 'Name1', offset: 0, limit: 5 }), () => reads().aggregate('Patient', { fields: [{ field: '*', fn: 'count' }] }), () => reads().get('Patient', no)]) {
      await expect(ask()).rejects.toThrow('the audit store is down');
    }
    append.mockRestore();
    // The same request goes on as well.
    expect((await readsFor(t.deps, context).get('Patient', yes)).is).toBe('shown');
  });

  it('fails only those whose records were in the write that failed', async () => {
    const append = vi.spyOn(audit, 'appendAll').mockImplementationOnce(async () => { await new Promise((done) => { setTimeout(done, 50); }); throw new Error('down'); });
    const record = recorderFor(t.deps, t.context());
    const say = (id: string) => record({ kind: 'object', type: 'Patient', id, objects: [] }).then(() => 'stored', () => 'failed');
    const first = say('1');
    await vi.waitFor(() => { expect(append).toHaveBeenCalledTimes(1); });
    expect(await Promise.all([first, say('2'), say('3')])).toEqual(['failed', 'stored', 'stored']);
    expect([append.mock.calls.length, (await rows()).map((r) => r['id'])]).toEqual([2, ['2', '3']]);
  });

  it('writes what a query followed from many objects in few statements', async () => {
    for (let n = 10; n < 40; n += 1) await admitted(String(n), 'granted');
    const [append, asked] = [vi.spyOn(audit, 'appendAll'), vi.spyOn(t.deps.access, 'standing')];
    const answer = await query('{ patients(first: 50) { edges { node { id admissions { edges { node { reason } } } currentWard { name } } } } }');
    expect(answer.errors).toBeUndefined();
    expect(append.mock.calls.length).toBeLessThanOrEqual(6);
    // What the list said of each patient is not asked again.
    expect(asked.mock.calls.filter(([, , type]) => type === 'Patient')).toEqual([]);
    const fields = (await rows()).filter((r) => (r['detail'] as Row)['kind'] === 'field');
    for (const name of ['admissions', 'currentWard']) {
      const links = fields.filter((r) => (r['detail'] as Row)['field'] === name).flatMap((r) => r['objects'] as { from: { id: string } }[]);
      expect(new Set(links.map((l) => l.from.id)).size).toBe(31);
    }
  });

  it('records an event before a subscriber is given it, and gives none if that fails', async () => {
    const pubsub = new PubSub();
    const ctx = t.context();
    const { subscribe, resolve: shown } = createIdFilteredSubscription(pubsub, 'patientChanged');
    const publish = (event: string) => pubsub.publish('patientChanged', { [TENANT]: t.ctx.tenantId, [EVENT]: event, patientChanged: { changeType: 'UPDATED', object: { id: yes, _type: 'Patient' }, previousValues: { name: 'Before' }, causedBy: null, timestamp: '' } });
    const events = subscribe(null, { id: yes }, ctx);
    const first = events.next();
    await publish('e1');
    expect(shown((await first).value, {}, ctx)).toMatchObject({ previousValues: { name: 'Before' } });
    expect(await rows()).toEqual([{
      op_type: 'read', type: 'Patient', id: yes, code: null, detail: { kind: 'event', event: 'e1', fields: ['name'], result: 'success' }, objects: [{ type: 'Patient', id: yes, about: [person(yes, 'consent')] }],
    }]);
    vi.spyOn(audit, 'appendAll').mockRejectedValue(new Error('down at db.internal'));
    const second = events.next().then(() => 'given', (err: Error) => err.message);
    await publish('e2');
    expect(await second).toBe('An internal error occurred');
    // Nobody takes what still comes in, so that it must not be kept.
    expect((pubsub as unknown as { ee: { listenerCount(topic: string): number } }).ee.listenerCount('patientChanged')).toBe(0);
  });

  it('is kept of customers too, who are not asked for consent', async () => {
    const bank = await pgWorld(aml.schema, aml.dataSubjects, aml.fieldPermissions, { packs: aml, exemption: false });
    try {
      const b = bank.tenant();
      withAudit(b);
      const customer = await b.create('Customer', { externalId: 'e', name: 'Name', type: 'INDIVIDUAL', riskLevel: 'LOW', kycStatus: 'VERIFIED', country: 'GB' });
      await b.grant('Customer', customer, 'compliance_analyst');
      expect((await readsFor(b.deps, b.context()).get('Customer', customer)).is).toBe('shown');
      expect(await rows(b)).toMatchObject([{ type: 'Customer', id: customer, objects: [{ type: 'Customer', id: customer, version: 1 }] }]);
      const account = await b.create('Account', { accountNumber: 'a', customer, type: 'CURRENT', status: 'ACTIVE', currency: 'GBP', openDate: '2026-01-01' });
      await b.grant('Account', account, 'compliance_analyst');
      await b.storage.createLink(b.ctx, 'CustomerAccount', customer, account, {});
      await readsFor(b.deps, b.context()).links('Account', account, 'CustomerAccount', 'inbound', { offset: 0, limit: 5 });
      expect((await whoSaw(b, customer, 'Customer')).map((r) => [r['type'], r['kind'], r['ground']])).toEqual([['Customer', 'object', null], ['CustomerAccount', 'links', null]]);
    } finally {
      await bank.close();
    }
  });
});
