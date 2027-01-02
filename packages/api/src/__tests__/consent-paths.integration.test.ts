/**
 * Consent on every way to learn about a data subject, not only reading the
 * object: aggregates, links, fields that follow links, the CDM projection, and
 * actions on more than one subject.
 *
 * Requires PostgreSQL; set PG_TEST_URL or this is skipped.
 */
import { resolve } from 'node:path';
import { PubSub } from 'graphql-subscriptions';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActionExecutor } from '@openfoundry/actions';
import type { ActionManifest } from '@openfoundry/actions';
import { parseOdl } from '@openfoundry/odl';
import { compilePacks, findPacks } from '@openfoundry/packs';
import { FieldPermissions } from '@openfoundry/security';
import { createCdmRouter } from '../cdm/index.js';
import { createFhirRouter } from '../fhir/index.js';
import { createSecurityLayer } from '../config.js';
import { readsFor } from '../reads/index.js';
import { createIdFilteredSubscription, TENANT } from '../subscriptions/subscription-manager.js';
import { PG_TEST_URL, pgWorld } from './pg-world.js';
import type { Tenant, World } from './pg-world.js';

const CARE = new Map([['Patient', { purpose: 'DIRECT_CARE' }]]);

/** What a connection has. */
const nodes = (page: { edges: { node: Record<string, unknown> }[] }): Record<string, unknown>[] => page.edges.map(({ node }) => node);

describe.skipIf(!PG_TEST_URL)('consent on the NHS pack', () => {
  const packs = compilePacks(findPacks({ dirs: [resolve(import.meta.dirname, '../../../../domain-packs')], names: ['core', 'nhs-acute'] }));
  let world: World;
  let env: Tenant;
  let yes: string, no: string, ward: string, recordYes: string, recordNo: string;

  const person = (nhsNumber: string, name = 'x') => env.create('Patient', { nhsNumber, name, dateOfBirth: '1950-01-01', status: 'ACTIVE' });
  const admit = (patient: string, to = ward) => env.storage.createLink(env.ctx, 'AdmittedTo', patient, to, { admissionDate: '2026-01-01T00:00:00Z', reason: `r-${patient}` });
  const PERSON = { nhs_number: "'n' || n", name: "'x'", date_of_birth: "'1950-01-01'", status: "'ACTIVE'" };
  const people = (count: number, more: object = {}): Promise<string[]> => env.createMany('Patient', count, { ...PERSON, ...more }, 'granted');
  const admitAll = (patients: readonly string[], to = ward, ended = false) => env.linkMany('AdmittedTo', patients, to, { admission_date: "'2026-01-01'" }, ended);
  const fill = async (tenant: Tenant): Promise<void> => {
    env = tenant;
    yes = await person('1', 'Consents');
    no = await person('2', 'Refuses');
    ward = await env.create('Ward', { name: 'Ward', specialty: 's', capacity: 5 });
    const record = (p: string) => env.create('DischargeRecord', { patient: p, ward, destination: 'HOME', dischargeDate: '2026-01-01T00:00:00Z' });
    [recordYes, recordNo] = [await record(yes), await record(no)];
    for (const p of [no, yes]) await admit(p);
    await env.decide(yes, 'granted');
    await env.decide(no, 'refused');
  };
  beforeAll(async () => { world = await pgWorld(packs.schema, CARE); });
  afterAll(async () => { await world?.close(); });
  beforeEach(async () => { await fill(world.tenant()); });

  const aggregation = { fields: [{ field: '*', fn: 'COUNT', alias: 'n' }], groupBy: ['name'] };
  const names = (r: { groups: { keys: { name: string } }[] }) => r.groups.map((g) => g.keys.name);

  it('aggregates over consenting subjects only, over REST, GraphQL and saved sets', async () => {
    expect(names((await env.rest('POST', '/api/v1/patients/aggregate', {}, aggregation)).data)).toEqual(['Consents']);
    expect(names(await env.resolvers.Query.patientAggregate(null, aggregation, env.context()))).toEqual(['Consents']);
    const saved = (await env.rest('POST', '/api/v1/object-sets', {}, {
      name: 's', objectType: 'Patient', aggregation: { ...aggregation, fields: [{ field: '*', fn: 'count', alias: 'n' }] },
    })).data;
    expect(names((await env.rest('GET', '/api/v1/object-sets/:id/aggregate', { id: saved.id })).data)).toEqual(['Consents']);
  });

  it('aggregates records by their subject\'s consent, and types without one in full', async () => {
    const count = async (plural: string) =>
      (await env.rest('POST', `/api/v1/${plural}/aggregate`, {}, { fields: aggregation.fields })).data.groups[0].values.n;
    expect(await count('dischargeRecords')).toBe(1);
    expect(await count('wards')).toBe(1);
  });

  it('refuses to count nothing at all, as a mistake of the caller', async () => {
    const refused = { status: 400, error: { code: 'VALIDATION_ERROR', message: 'Aggregate query must specify at least one field', retryable: false } };
    expect(await env.rest('POST', '/api/v1/patients/aggregate', {}, { fields: [] })).toMatchObject(refused);
    expect(await env.rest('POST', '/api/v1/patients/aggregate', {}, {})).toMatchObject(refused);
    for (const fields of [[{}], [null], 'name', [{ field: '*', fn: 'median' }], [{ field: 7, fn: 'count' }]]) {
      expect(await env.rest('POST', '/api/v1/patients/aggregate', {}, { fields })).toMatchObject({ status: 400, error: { code: 'VALIDATION_ERROR', retryable: false } });
    }
    await expect(env.resolvers.Query.patientAggregate(null, { fields: [] }, env.context())).rejects.toMatchObject({ extensions: { openfoundry: { code: 'VALIDATION_ERROR' } } });
  });

  it('names the results of a saved aggregation as it was saved', async () => {
    const saved = (await env.rest('POST', '/api/v1/object-sets', {}, { name: 's', objectType: 'Ward', aggregation: { fields: [{ field: '*', fn: 'COUNT' }], groupBy: ['name'], orderBy: [{ field: 'COUNT_*', direction: 'asc' }] } })).data;
    expect((await env.rest('GET', '/api/v1/object-sets/:id/aggregate', { id: saved.id })).data.groups).toEqual([{ keys: { name: 'Ward' }, values: { 'COUNT_*': 1 } }]);
  });

  it('asks for the consent of those whom a record is about when it is read, whatever was asked before', async () => {
    const reads = readsFor(env.deps, env.context());
    expect((await reads.get('DischargeRecord', recordYes)).is).toBe('shown');
    await env.storage.updateObject(env.ctx, 'DischargeRecord', recordYes, { patient: no, notes: 'of somebody who refuses' });
    expect(await reads.get('DischargeRecord', recordYes)).toMatchObject({ is: 'withheld', id: recordYes });
  });

  it('gives nothing if nobody can say who may see what', async () => {
    const down = async (): Promise<never> => { throw new Error('connect ECONNREFUSED db.internal'); };
    Object.assign(env.deps.access, { standing: down, consenting: down, allowing: down, visible: () => ({ named: down, query: down, search: down, aggregate: down }) });
    for (const [pattern, query] of [['/:id', {}], ['', {}], ['/search', { q: 'Consents' }], ['/:id/history', {}], ['/:id/links/:linkType', {}]] as const) {
      const answer = await env.rest('GET', `/api/v1/patients${pattern}`, { id: yes, linkType: 'AdmittedTo' }, undefined, query);
      expect([answer.status, answer.data], pattern).toEqual([500, undefined]);
      expect(JSON.stringify(answer)).not.toContain('db.internal');
    }
  });

  it('asks for consent again at each event of an open subscription', async () => {
    const pubsub = new PubSub();
    const [ctx, { subscribe, resolve: resolveEvent }] = [env.context(), createIdFilteredSubscription(pubsub, 'patientChanged')];
    const events = subscribe(null, { id: yes }, ctx);
    const wardAfterEvent = async (next: Promise<IteratorResult<unknown>> = events.next(), tenantId = env.ctx.tenantId) => {
      await pubsub.publish('patientChanged', { [TENANT]: tenantId, patientChanged: { changeType: 'UPDATED', object: { id: yes, _type: 'Patient' }, previousValues: null, causedBy: null, timestamp: '' } });
      const { object } = await resolveEvent((await next).value, {}, ctx) as { object: Record<string, unknown> };
      return (await env.resolvers.Patient.currentWard(object, {}, ctx))?.id ?? null;
    };
    expect(await wardAfterEvent()).toBe(ward);
    // Neither an event about somebody who refuses by now arrives, nor one about somebody with the same ID in another tenant.
    const next = events.next();
    let arrived = false;
    void next.then(() => { arrived = true; });
    const publish = (tenantId: string) => pubsub.publish('patientChanged', { [TENANT]: tenantId, patientChanged: { changeType: 'UPDATED', object: { id: yes, _type: 'Patient' }, previousValues: null, causedBy: null, timestamp: '' } });
    await publish('another');
    await env.decide(yes, 'refused');
    await publish(env.ctx.tenantId);
    await new Promise((done) => { setTimeout(done, 200); });
    expect(arrived).toBe(false);
    await env.decide(yes, 'granted');
    expect(await wardAfterEvent(next)).toBe(ward);
  });

  it('counts only if the query asks for it, and says nothing of more than 10,000', async () => {
    const { visible } = env.deps.access;
    const counted: unknown[] = [];
    const spied = (many: boolean) => Object.assign(env.deps.access, { visible: (...caller: Parameters<typeof visible>) => {
      const real = visible.apply(env.deps.access, caller);
      return { ...real, query: async (...args: Parameters<typeof real.query>) => { counted.push(args[2]?.count); const page = await real.query(...args); return many ? { ...page, totalCount: null } : page; } };
    } });
    try {
      spied(false);
      const fields = (name: string, sub: string[] = []) => ({ fieldNodes: [{ kind: 'Field', name: { value: name }, selectionSet: { selections: sub.map((value) => ({ kind: 'Field', name: { value } })) } }], fragments: {}, variableValues: {} });
      expect((await env.resolvers.Query.patients(null, {}, env.context(), fields('patients', ['totalCount']))).totalCount).toBe(1);
      expect((await env.resolvers.Query.patients(null, {}, env.context(), fields('patients', ['edges']))).totalCount).toBe(null);
      expect(counted).toEqual(['bounded', 'none']);
      spied(true);
      const { body } = (await createFhirRouter({ deps: env.deps })({ method: 'GET', path: 'Patient', query: { birthdate: '1950-01-01' }, user: env.user } as never)) as { body: object };
      expect([Object.hasOwn(body, 'total'), Object.hasOwn(body, 'entry')]).toEqual([false, true]);
    } finally { Object.assign(env.deps.access, { visible }); }
  });

  it('makes up no total for a page past the end', async () => {
    const { pageInfo } = await env.resolvers.Query.patients(null, { first: 10 }, env.context());
    const past = await env.resolvers.Query.patients(null, { first: 10, after: pageInfo.endCursor }, env.context());
    expect([past.edges, past.totalCount, past.pageInfo.hasNextPage]).toEqual([[], 1, false]);
  });

  it('hides a patient who refuses, and their admissions, in the FHIR and CDM views', async () => {
    const [fhir, cdm] = [createFhirRouter({ deps: env.deps }), createCdmRouter({ deps: env.deps })];
    const get = async (router: typeof cdm, path: string, query = {}) => (await router({ method: 'GET', path, query, user: env.user } as never)) as { status: number; body: { total?: number } };
    expect((await get(fhir as never, `Patient/${yes}`)).status).toBe(200);
    expect((await get(fhir as never, `Patient/${no}`)).status).toBe(403);
    // Both match the search, which must give neither the one who refuses nor their number.
    const found = await get(fhir as never, 'Patient', { birthdate: '1950-01-01' });
    expect([found.body.total, JSON.stringify(found.body).includes(yes), JSON.stringify(found.body).includes(no)]).toEqual([1, true, false]);
    for (const router of [fhir as never, cdm]) {
      const admissions = async (patient: string) => (await get(router, 'Encounter', { patient })).body.total;
      expect([await admissions(yes), await admissions(no)]).toEqual([1, 0]);
    }
  });

  it('asks for the consent of whoever the ward is about in the Encounter views, as in the list of admissions', async () => {
    const name = packs.schema.objectTypes.find((t) => t.name === 'Patient')!.fields.find((f) => f.name === 'name')!;
    const lead = { ...name, name: 'lead', directives: [], type: { name: 'Consultant', nonNull: false, isList: false } };
    const schema = { ...packs.schema, objectTypes: packs.schema.objectTypes.map((t) => (t.name === 'Ward' ? { ...t, fields: [...t.fields, lead] } : t)) } as typeof packs.schema;
    const other = await pgWorld(schema, new Map([...CARE, ['Consultant', { purpose: 'STAFFING' }]]));
    try {
      await fill(other.tenant());
      const doctor = await env.create('Consultant', { name: 'D', specialty: 's' });
      await env.storage.updateObject(env.ctx, 'Ward', ward, { lead: doctor });
      const admissions = async () => Promise.all([createFhirRouter({ deps: env.deps }) as never, createCdmRouter({ deps: env.deps })].map(async (router: ReturnType<typeof createCdmRouter>) => (
        ((await router({ method: 'GET', path: 'Encounter', query: { patient: yes }, user: env.user } as never)).body as { total: number }).total
      )));
      expect(await admissions()).toEqual([0, 0]);
      await env.decide(doctor, 'granted', { type: 'Consultant' });
      expect(await admissions()).toEqual([1, 1]);
    } finally {
      await other.close();
    }
  });

  it('applies restrictions on admission fields to the Encounter views too', async () => {
    env.deps.fields = new FieldPermissions([{ objectType: 'AdmittedTo', alwaysVisible: ['id'], fieldsByRole: { admin: ['reason', 'admissionDate'] } }]);
    const request = { method: 'GET', path: '/Encounter', query: { patient: `Patient/${yes}` } };
    const seen = async (roles: string[]) => {
      const cdm = await createCdmRouter({ deps: env.deps })({ ...request, user: { ...env.user, roles } });
      const fhir = await createFhirRouter({ deps: env.deps })({ ...request, user: { ...env.user, roles } } as never);
      expect([cdm.status, fhir.status]).toEqual([200, 200]);
      const [a, b] = [JSON.stringify(cdm.body), JSON.stringify(fhir.body)];
      return [a.includes(`r-${yes}`), a.includes('2026-01-01'), b.includes('2026-01-01')];
    };
    expect(await seen(['admin'])).toEqual([true, true, true]);
    expect(await seen(['clinician'])).toEqual([false, false, false]);
  });

  it('pages a search past the first 1,000 matches', async () => {
    await people(1004, { name: "'Findable'" });
    const page = await env.rest('GET', '/api/v1/patients/search', {}, undefined, { q: 'Findable', limit: '10', offset: '1000' });
    expect(page.data).toHaveLength(4);
    expect(page.pagination).toMatchObject({ totalCount: 1004, hasNextPage: false });
  });

  it('says when a CDM export was cut short', async () => {
    const exported = async () => {
      const res = await createCdmRouter({ deps: env.deps })({ method: 'GET', path: '/Ward/export', query: {}, user: env.user });
      return { rows: String(res.body).split('\n').length, truncated: res.headers['X-CDM-Export-Truncated'], limit: res.headers['X-CDM-Export-Limit'] };
    };
    await env.createMany('Ward', 999, { name: "'w' || n", specialty: "'s'", capacity: '1' });
    expect(await exported()).toEqual({ rows: 1000, truncated: 'false', limit: '1000' });
    await env.create('Ward', { name: 'one more', specialty: 's', capacity: 1 });
    expect(await exported()).toEqual({ rows: 1000, truncated: 'true', limit: '1000' });
  });

  it('lists no link of a subject who refuses, from either end, and pages over the rest', async () => {
    const links = (plural: string, id: string, query = {}) =>
      env.rest('GET', `/api/v1/${plural}/:id/links/:linkType`, { id, linkType: 'AdmittedTo' }, undefined, query);
    expect((await links('patients', yes)).data).toHaveLength(1);
    expect(await links('patients', no)).toMatchObject({ data: [], pagination: { totalCount: 0 } });
    const inbound = await links('wards', ward, { direction: 'inbound', limit: '1' });
    expect(inbound.data.map((l: { _fromId: string }) => l._fromId)).toEqual([yes]);
    expect(inbound.pagination).toMatchObject({ totalCount: 1, hasNextPage: false });
  });

  it('gives links only of the types that the type in the path has, and in their direction', async () => {
    const links = (plural: string, linkType: string, direction: string, id = yes) => env.rest('GET', `/api/v1/${plural}/:id/links/:linkType`, { id, linkType }, undefined, { direction });
    expect((await links('patients', 'AdmittedTo', 'outbound')).data).toHaveLength(1);
    expect((await links('wards', 'AdmittedTo', 'inbound', ward)).data).toHaveLength(1);
    // An ID says nothing of its type: these are the links of the patient, asked for as those of a bed.
    for (const [plural, linkType, direction] of [['beds', 'AdmittedTo', 'outbound'], ['patients', 'AdmittedTo', 'inbound'], ['patients', 'Nothing', 'outbound']] as const) {
      const answer = await links(plural, linkType, direction);
      expect(answer).toMatchObject({ status: 404, error: { code: 'TYPE_NOT_FOUND', category: 'not_found' } });
      expect(answer.data).toBeUndefined();
    }
  });

  it('gives a full page of the FHIR and CDM views, and does not tell that somebody is withheld', async () => {
    const views = async () => {
      const fhir = (await createFhirRouter({ deps: env.deps })({ method: 'GET', path: 'Patient', query: { birthdate: '1950-01-01' }, user: env.user } as never)).body as { total: number; entry: unknown[] };
      entries = fhir.entry.length;
      const cdm = (await createCdmRouter({ deps: env.deps })({ method: 'GET', path: '/Patient', query: {}, user: env.user })).body as { total: number; truncated: boolean };
      return [fhir.total, cdm.total, cdm.truncated];
    };
    let entries = 0;
    let made = 0;
    const more = async (decision: 'granted' | 'refused') => { await env.decide(await person(`n${made += 1}`), decision); };
    for (let i = 0; i < 50; i++) { await more('refused'); await more('granted'); }
    for (let i = 0; i < 49; i++) await more('granted');
    expect(await views()).toEqual([100, 100, false]);
    await more('refused');
    expect(await views()).toEqual([100, 100, false]);
    await more('granted');
    // In FHIR the total is of all that match, and in CDM of what is given.
    expect(await views()).toEqual([101, 100, true]);
    expect(entries).toBe(100);
  }, 30_000);

  it('gives only links to what the caller may see, however many there are', async () => {
    const seen = [yes];
    const more = await people(120);
    await admitAll(more);
    for (const [i, id] of more.entries()) {
      if (i % 3 === 0) await env.hide('Patient', id);
      else seen.push(id);
    }
    const standing = vi.spyOn(env.deps.access, 'standing');
    const from = async (limit: string, offset: string) => {
      const { data, pagination } = await env.rest('GET', '/api/v1/wards/:id/links/:linkType', { id: ward, linkType: 'AdmittedTo' }, undefined, { direction: 'inbound', limit, offset });
      return [data.map((l: { _fromId: string }) => l._fromId), pagination.totalCount, pagination.hasNextPage];
    };
    expect(await from('50', '0')).toEqual([seen.slice(0, 50), 81, true]);
    // The ward once, and the patients with their links.
    expect(standing.mock.calls.map(([, , type, ids]) => [type, ids.length])).toEqual([['Ward', 1]]);
    expect(await from('50', '50')).toEqual([seen.slice(50), 81, false]);
  });

  describe('with more than a thousand links', () => {
    const inWard = async (id: string, offset = 0) => {
      const { data, pagination } = await env.rest('GET', '/api/v1/wards/:id/links/:linkType', { id, linkType: 'AdmittedTo' }, undefined, { direction: 'inbound', limit: '100', offset: String(offset) });
      return [data.map((l: { _fromId: string }) => l._fromId), pagination.hasNextPage, pagination.totalCount];
    };

    it('pages to the last of them', async () => {
      const full = await env.create('Ward', { name: 'Full', specialty: 's', capacity: 1 });
      const ids = await people(1101);
      await admitAll(ids, full);
      for (const offset of [0, 900, 1000, 1100, 1200]) expect((await inWard(full, offset)).slice(0, 2), String(offset)).toEqual([ids.slice(offset, offset + 100), offset + 100 < ids.length]);
      expect((await inWard(full, 1100))[2]).toBe(1101);
      // Exact on every page, and only of those whom the caller may see.
      expect((await inWard(full))[2]).toBe(1101);
      await env.hide('Patient', ids[0]!);
      expect((await inWard(full))[2]).toBe(1100);
    });

    it('gives every admission of a patient over FHIR, also if one is taken away meanwhile', async () => {
      const patient = await env.create('Patient', { nhsNumber: 'often', name: 'Often', dateOfBirth: '1950-01-01', status: 'ACTIVE' });
      await env.decide(patient, 'granted');
      await admitAll(Array.from({ length: 1100 }, () => patient), ward, true);
      const now = await admit(patient);
      const { linked } = env.deps.access;
      let asked = 0;
      const spy = vi.spyOn(env.deps.access, 'linked').mockImplementation(async (...args) => {
        asked += 1;
        // Somebody takes the first one away after the first page.
        if (asked === 2) await env.storage.pool.query(`DELETE FROM "${env.dataSchema}"."admitted_to" WHERE "_id" = (SELECT "_id" FROM "${env.dataSchema}"."admitted_to" WHERE "_from_id" = $1 ORDER BY "_created_at", "_id" LIMIT 1)`, [patient]);
        return linked.apply(env.deps.access, args);
      });
      const { body } = (await createFhirRouter({ deps: env.deps })({ method: 'GET', path: 'Encounter', query: { patient }, user: env.user } as never)) as unknown as { body: { total: number; entry: { resource: { id: string; status: string } }[] } };
      spy.mockRestore();
      expect([asked, body.total, new Set(body.entry.map(({ resource }) => resource.id)).size]).toEqual([2, 1101, 1101]);
      expect(body.entry.filter(({ resource }) => resource.status === 'in-progress').map(({ resource }) => resource.id)).toEqual([now._id]);
    });

    it('finds the one that the caller may see behind those that they may not', async () => {
      const full = await env.create('Ward', { name: 'Full', specialty: 's', capacity: 1 });
      const ids = await people(1002);
      await admitAll(ids, full);
      const [last, moved] = [ids.at(-1)!, ids[0]!];
      await env.storage.pool.query(`DELETE FROM access.grants WHERE tenant_id = $1 AND object_type = 'Patient' AND object_id = ANY ($2)`, [env.ctx.tenantId, ids.slice(0, -1)]);
      expect(await inWard(full)).toEqual([[last], false, 1]);

      // The same in the history of one patient, who has been in a hidden ward again and again.
      await env.show('Patient', moved);
      await env.hide('Ward', full);
      await env.storage.deleteLink(env.ctx, 'AdmittedTo', (await env.storage.getLinks(env.ctx, moved, 'AdmittedTo', 'outbound')).items[0]!._id);
      await admitAll(Array.from({ length: 1000 }, () => moved), full, true);
      const now = await admit(moved);
      const parent = await env.resolvers.Query.patient(null, { id: moved }, env.context());
      expect(nodes(await env.resolvers.Patient.admissions(parent, {}, env.context())).map((l) => l['id'])).toEqual([now._id]);
    });
  });

  it('keeps the numbers of the versions of a record, if one of them was about somebody who refuses', async () => {
    const id = await env.create('Transfer', { patient: yes, fromWard: ward, toWard: ward, transferDate: '2026-01-01T00:00:00Z', reason: 'first' });
    for (const [patient, reason] of [[no, 'of somebody else'], [yes, 'corrected']]) await env.storage.updateObject(env.ctx, 'Transfer', id, { patient, reason });
    const { data } = await env.rest('GET', '/api/v1/transfers/:id/history', { id });
    expect(data.map((v: Record<string, unknown>) => [v['_version'], v['reason']])).toEqual([[1, 'first'], [3, 'corrected']]);
    expect(JSON.stringify(data)).not.toContain(no);
  });

  it('gives a field that leads to many in pages, with a cursor for no other object or field', async () => {
    const ids = [no, yes, ...await people(5)];
    await admitAll(ids.slice(2));
    const ctx = env.context();
    const { Query, Ward, Patient } = env.resolvers;
    const parent = await Query.ward(null, { id: ward }, ctx);
    const pages: unknown[][] = [];
    let after: string | undefined;
    for (let more = true; more;) {
      const page = await Ward.patients(parent, { first: 3, after }, ctx);
      // Somebody who is withheld has a place, and counts.
      expect(page.totalCount).toBe(7);
      pages.push(nodes(page).map((one) => one['id']));
      ({ hasNextPage: more, endCursor: after } = page.pageInfo);
    }
    expect(pages).toEqual([ids.slice(0, 3), ids.slice(3, 6), ids.slice(6)]);
    const refused = { extensions: { code: 'VALIDATION_ERROR' } };
    await expect(Ward.beds(parent, { after }, ctx)).rejects.toMatchObject(refused);
    await expect(Patient.admissions({ id: yes }, { after }, ctx)).rejects.toMatchObject(refused);
    await expect(Ward.patients(parent, { first: -1 }, ctx)).rejects.toMatchObject(refused);
    expect(nodes(await Ward.patients(parent, { first: 0 }, ctx))).toEqual([]);
  });

  it('asks once for a field of all objects on a page', async () => {
    const ids = await people(30);
    await admitAll(ids);
    const ctx = env.context();
    const [linked, visible] = [vi.spyOn(env.deps.access, 'linked'), vi.spyOn(env.deps.access, 'standing')];
    const patients = nodes(await env.resolvers.Query.patients(null, { first: 50 }, ctx));
    const wards = await Promise.all(patients.map((one) => env.resolvers.Patient.currentWard(one, {}, ctx) as Promise<{ id: string }>));
    expect([patients.length, new Set(wards.map((w) => w.id)).size]).toEqual([31, 1]);
    expect([linked.mock.calls.length, visible.mock.calls.length]).toEqual([1, 0]);
    linked.mockRejectedValueOnce(new Error('the connection to db.internal is gone'));
    const failed = await Promise.allSettled(patients.map((one) => env.resolvers.Patient.admissions(one, {}, ctx)));
    expect(new Set(failed.map((one) => (one.status === 'rejected' ? String(one.reason.message) : 'given')))).toEqual(new Set(['An internal error occurred']));
    expect(nodes(await env.resolvers.Patient.admissions(patients[0], {}, ctx))).toHaveLength(1);
  });

  it('follows no GraphQL link field from a subject who refuses', async () => {
    const { Query, Patient, Ward } = env.resolvers;
    for (const [id, expected] of [[yes, 1], [no, 0]] as const) {
      const ctx = env.context();
      const parent = await Query.patient(null, { id }, ctx);
      expect(nodes(await Patient.admissions(parent, {}, ctx))).toHaveLength(expected);
      expect((await Patient.currentWard(parent, {}, ctx))?.id ?? null).toBe(expected ? ward : null);
    }
    const ctx = env.context();
    const patients = nodes(await Ward.patients(await Query.ward(null, { id: ward }, ctx), {}, ctx));
    // The pack says that this list tells of those who are withheld. There is nothing of them but the ID.
    expect(patients).toHaveLength(2);
    expect(patients[0]).toEqual({ ...Object.fromEntries(Object.keys(patients[1]!).map((name) => [name, null])), id: no, _consentRestricted: true });
    expect(patients[1]).toMatchObject({ id: yes, name: 'Consents', _consentRestricted: false });
    expect([nodes(await Patient.admissions(patients[0], {}, ctx)), await Patient.currentWard(patients[0], {}, ctx)]).toEqual([[], null]);
    // The links themselves are left out, and so is somebody whom the caller has no permission for.
    expect((await env.rest('GET', '/api/v1/wards/:id/links/:linkType', { id: ward, linkType: 'AdmittedTo' }, undefined, { direction: 'inbound' })).data).toHaveLength(1);
    await env.hide('Patient', no);
    const without = env.context();
    expect(nodes(await Ward.patients(await Query.ward(null, { id: ward }, without), {}, without)).map((p) => p['id'])).toEqual([yes]);
  });

  it('does not say that somebody is withheld who is gone by now', async () => {
    const ctx = env.context();
    const parent = await env.resolvers.Query.ward(null, { id: ward }, ctx);
    const { visible } = env.deps.access;
    // Between the question who may be seen and the read, the one who could be was deleted.
    Object.assign(env.deps.access, { visible: (...caller: Parameters<typeof visible>) => ({ ...visible.apply(env.deps.access, caller), named: async () => [] }) });
    const late = env.context();
    expect(nodes(await env.resolvers.Ward.patients(parent, {}, late)).map((p) => p['id'])).toEqual([no]);
  });

  it('gives nothing by a field of somebody who is withheld, whatever they decide in the same moment', async () => {
    const ctx = env.context();
    const { Query, Ward, Patient } = env.resolvers;
    // The gateway knows from the same request that they consented.
    await env.decide(no, 'granted');
    expect(nodes(await Patient.admissions({ id: no }, {}, ctx))).toHaveLength(1);
    await env.decide(no, 'refused');
    const [withheld] = nodes(await Ward.patients(await Query.ward(null, { id: ward }, ctx), {}, ctx));
    expect(withheld).toMatchObject({ id: no, _consentRestricted: true });
    expect([nodes(await Patient.admissions(withheld, {}, ctx)), await Patient.currentWard(withheld, {}, ctx)]).toEqual([[], null]);
  });

  it('can go on from a page on which everybody is gone by now', async () => {
    const [late] = await people(1);
    await admitAll([late!]);
    const ctx = env.context();
    const parent = await env.resolvers.Query.ward(null, { id: ward }, ctx);
    const { pageInfo: { endCursor } } = await env.resolvers.Ward.patients(parent, { first: 1 }, ctx);
    const { visible } = env.deps.access;
    Object.assign(env.deps.access, { visible: (...caller: Parameters<typeof visible>) => ({ ...visible.apply(env.deps.access, caller), named: async () => [] }) });
    const { edges, pageInfo } = await env.resolvers.Ward.patients(parent, { first: 1, after: endCursor }, env.context());
    Object.assign(env.deps.access, { visible });
    expect([edges, pageInfo.hasNextPage]).toEqual([[], true]);
    expect(nodes(await env.resolvers.Ward.patients(parent, { first: 1, after: pageInfo.endCursor }, env.context()))).toMatchObject([{ id: late }]);
  });

  it('leaves out who is withheld where the pack does not say that they are to be shown', async () => {
    const consultant = await env.create('Consultant', { name: 'C', specialty: 's' });
    for (const p of [no, yes]) await env.storage.createLink(env.ctx, 'UnderCareOf', p, consultant, { assignedDate: '2026-01-01T00:00:00Z', role: 'PRIMARY' });
    const ctx = env.context();
    const { Query, Consultant } = env.resolvers;
    const patients = await Consultant.patients(await Query.consultant(null, { id: consultant }, ctx), {}, ctx);
    expect(nodes(patients).map((p) => p['id'])).toEqual([yes]);
  });

  it('projects no CDM record about a subject who refuses', async () => {
    const cdm = createCdmRouter({ deps: env.deps });
    const get = (path: string) => cdm({ method: 'GET', path, query: {}, user: env.user });
    expect((await get(`/DischargeRecord/${recordYes}`)).status).toBe(200);
    expect((await get(`/DischargeRecord/${recordNo}`)).status).toBe(403);
    expect((await get('/DischargeRecord')).body).toMatchObject({ total: 1 });
    expect((await get(`/Patient/${no}`)).status).toBe(403);
    expect((await get('/Patient')).body).toMatchObject({ total: 1 });
  });
});

describe.skipIf(!PG_TEST_URL)('consent for actions on more than one subject', () => {
  const schema = parseOdl(`
extend schema @namespace(name: "t", version: "0.1.0")
type Patient @objectType { id: ID! @primary  name: String! }
type Note @objectType { id: ID! @primary  patient: Patient!  text: String }
type Room @objectType { id: ID! @primary  name: String! }
type Letter @objectType { id: ID! @primary  name: String! }
type LetterTo @linkType(from: "Letter", to: "Patient", cardinality: MANY_TO_MANY, aboutSubject: OPTIONAL) { id: ID! @primary }
type Merge @actionType { keep: Patient! @param  drop: Patient! @param }
type Call @actionType { patients: [Patient!]! @param }
type Review @actionType { notes: [Note!]! @param }
type Edit @actionType { note: Note! @param  text: String! @param }
type Paint @actionType { room: Room! @param  text: String! @param }
type Write @actionType { letter: Letter! @param  text: String! @param }
`);
  const manifest = (action: string, target: string, field: string, value: string): [string, ActionManifest] => (
    [action, { action, preconditions: [], effects: [{ type: 'updateObject', target, set: { [field]: value } }], sideEffects: [] }]
  );
  const manifests = new Map<string, ActionManifest>([
    manifest('Merge', 'drop', 'name', "'merged'"), manifest('Edit', 'note', 'text', 'params.text'),
    manifest('Paint', 'room', 'name', 'params.text'), manifest('Write', 'letter', 'name', 'params.text'),
    ['Call', { ...manifest('Call', 'x', 'name', 'x')[1], effects: [] }],
    ['Review', { ...manifest('Review', 'x', 'name', 'x')[1], effects: [] }],
  ]);
  let world: World;
  let env: Tenant;
  let a: string, b: string, refuses: string;

  beforeAll(async () => { world = await pgWorld(schema, CARE); });
  afterAll(async () => { await world?.close(); });
  beforeEach(async () => {
    env = world.tenant({ manifestRegistry: manifests });
    const { access } = env.deps;
    env.deps.actionExecutor = new ActionExecutor({
      storage: env.storage, dataSubjects: CARE,
      // The caller may do everything: only consent can stop an action here.
      security: { ...createSecurityLayer(access, new Map()), checkPermission: async () => ({ allowed: true }) },
      rules: { pathsOf: () => [], evaluate: async () => true },
    });
    [a, b, refuses] = [await env.create('Patient', { name: 'a' }), await env.create('Patient', { name: 'b' }), await env.create('Patient', { name: 'c' })];
    for (const p of [a, b]) await env.decide(p, 'granted');
    await env.decide(refuses, 'refused');
  });

  /** The outcome over REST and GraphQL, which must agree. */
  const run = async (action: string, input: Record<string, unknown>) => {
    const outcome = (r: { success: boolean; errors?: { code: string }[] | null }) => (r.success ? 'ok' : r.errors![0]!.code);
    const rest = outcome((await env.rest('POST', `/api/v1/actions/${action}`, {}, input)).data);
    const name = action[0]!.toLowerCase() + action.slice(1);
    expect(outcome(await env.resolvers.Mutation[name](null, { input }, env.context()))).toBe(rest);
    return rest;
  };

  it('needs the consent of every subject, wherever it is in the parameters', async () => {
    expect(await run('Merge', { keep: a, drop: b })).toBe('ok');
    expect(await run('Merge', { keep: refuses, drop: a })).toBe('CONSENT_DENIED');
    expect(await run('Merge', { keep: a, drop: refuses })).toBe('CONSENT_DENIED');
    expect((await env.storage.getObject(env.ctx, 'Patient', refuses))!['name']).toBe('c');
    expect(await run('Call', { patients: [a, b] })).toBe('ok');
    expect(await run('Call', { patients: [a, refuses] })).toBe('CONSENT_DENIED');
  });

  it('asks those to whom only a link makes it a record', async () => {
    const letter = await env.create('Letter', { name: 'x' });
    expect(await run('Write', { letter, text: 'to nobody' })).toBe('ok');
    await env.storage.createLink(env.ctx, 'LetterTo', letter, a, {});
    expect(await run('Write', { letter, text: 'to one who consents' })).toBe('ok');
    await env.storage.createLink(env.ctx, 'LetterTo', letter, refuses, {});
    expect(await run('Write', { letter, text: 'to one who refuses' })).toBe('CONSENT_DENIED');
    expect((await env.storage.getObject(env.ctx, 'Letter', letter))!['name']).toBe('to one who consents');
  });

  it('goes by those whom a record was about when the action read it', async () => {
    const id = await env.create('Note', { patient: refuses, text: 'x' });
    const read = env.storage.getObject.bind(env.storage);
    vi.spyOn(env.storage, 'getObject').mockImplementation(async (ctx, type, one) => {
      const found = await read(ctx, type, one);
      // By the time of the question, the note is about somebody who consents.
      if (type === 'Note') await env.storage.updateObject(env.ctx, 'Note', id, { patient: a });
      return found;
    });
    const { data } = await env.rest('POST', '/api/v1/actions/Edit', {}, { note: id, text: 'y' });
    vi.restoreAllMocks();
    expect(data.errors).toMatchObject([{ code: 'CONSENT_DENIED' }]);
    expect(await env.storage.getObject(env.ctx, 'Note', id)).toMatchObject({ patient: a, text: 'x' });
  });

  it('looks nothing up for a parameter of the wrong form', async () => {
    const id = await env.create('Note', { patient: a, text: 'x' });
    const [query, consenting] = [vi.spyOn(env.storage, 'queryObjects'), vi.spyOn(env.deps.access, 'allowing')];
    for (const input of [{ note: [id], text: 'y' }, { note: id, text: false }, { note: id, text: 'y', extra: 1 }]) {
      expect(await run('Edit', input)).toBe('INVALID_PARAM');
    }
    expect([query, consenting].map((asked) => asked.mock.calls.length)).toEqual([0, 0]);
    query.mockRestore();
  });

  it('needs the consent of the subject a record is about, and refuses if it is unknown', async () => {
    const note = (props: Record<string, unknown>) => env.create('Note', props);
    expect(await run('Edit', { note: await note({ patient: a }), text: 'x' })).toBe('ok');
    expect(await run('Edit', { note: await note({ patient: refuses }), text: 'x' })).toBe('CONSENT_DENIED');
    // As it can be after the field has become required.
    const table = `"${env.ctx.tenantId.split('-')[0]}"."note"`;
    const nobody = await note({ patient: a, text: 'no patient' });
    await env.storage.pool.query(`ALTER TABLE ${table} ALTER COLUMN "patient" DROP NOT NULL`);
    await env.storage.pool.query(`UPDATE ${table} SET "patient" = NULL WHERE "_id" = $1`, [nobody]);
    expect(await run('Edit', { note: nobody, text: 'x' })).toBe('CONSENT_DENIED');
  });

  it('asks everybody whom a list of records is about, also past one page of storage', async () => {
    const notes: string[] = [];
    notes.push(...await env.createMany('Note', 1001, { patient: `'${a}'` }));
    const seen = async () => (await env.deps.access.consenting({ tenantId: env.ctx.tenantId, userId: 'u' }, 'Note', notes)).size;
    expect(await seen()).toBe(1001);
    // An action takes 1,000 at most, and asks about the last of them too.
    expect([await run('Review', { notes }), await run('Review', { notes: notes.slice(1) })]).toEqual(['INVALID_PARAM', 'ok']);
    notes.push(await env.create('Note', { patient: refuses }));
    expect([await seen(), await run('Review', { notes: notes.slice(2) })]).toEqual([1001, 'CONSENT_DENIED']);
  });

  it('asks for no consent when no subject is involved', async () => {
    expect(await run('Paint', { room: await env.create('Room', { name: 'r' }), text: 'x' })).toBe('ok');
  });
});
