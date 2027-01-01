/**
 * Restores the saved v0.4.5 deployment into a fresh stack, starts a gateway on
 * it, and checks that nothing is lost and every user sees what they saw.
 *
 *   node tests/upgrade/check.mjs             the images built from this checkout
 *   node tests/upgrade/check.mjs --released  the v0.4.5 images: tests that a
 *                                            backup can be restored
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  HERE, OPENFGA, USERS, call, compose, contents, contentsOfV04, deployScript, down, gatewayReady, observe, permissions, rowCounts, sql, startGateway, until, up, useImages, writers,
} from './stack.mjs';

const FIXTURE = `${HERE}/v0.4.5`;
const read = (name) => JSON.parse(readFileSync(`${FIXTURE}/${name}.json`, 'utf8'));
const { openfgaStore, objects } = read('about');

const released = process.argv.includes('--released');
if (released) {
  const image = (name) => `ghcr.io/syzygyhack/open-foundry/${name}:0.4.5`;
  useImages(image('api-gateway'), image('cel-evaluator'));
} else {
  useImages(process.env.GATEWAY_IMAGE ?? 'deploy-api-gateway:latest');
}

/**
 * Tables a start must not change: all but OpenFGA's own, which are compared through
 * its API, and those that a start writes to: the schema registry, the list of loaded packs, and
 * what the packs declared last. The graph that v0.4.5 kept stays as it was.
 */
function ours(tables) {
  const theirs = /^public\.(assertion|authorization_model|changelog|goose_db_version|store|tuple)$|^(openfoundry|public)\._(schema_registry|domain_packs|schema_migrations|declared_types)$/;
  // Saved sets have moved out of the schema of the graph.
  const now = (table) => table.replace(/^openfoundry\._object_sets$/, 'public._object_sets');
  return Object.fromEntries(Object.entries(tables).filter(([table]) => !theirs.test(table)).map(([table, digest]) => [now(table), digest]));
}
/** OpenFGA keeps what it had: the gateway only reads it. That of v0.4.5 writes its rules at every start. */
async function samePermissions() {
  const { model, tuples } = await permissions(openfgaStore);
  const saved = read('openfga');
  assert.deepEqual(tuples, saved.tuples, 'every permission is kept');
  // In any order: OpenFGA finds a type by its name.
  const rules = ({ type_definitions: types, ...rest }) => ({ ...rest, ...(released && { id: '' }), types: Object.fromEntries(types.map((type) => [type.type, type])) });
  assert.deepEqual(rules(model), rules(saved.model), 'the permission rules are the same');
}

/**
 * What v0.4.5 showed, with what v0.5 shows otherwise on purpose: clinicians and nurses in
 * charge see the presenting complaint, and fields that follow links are not in the answers
 * of REST, where they were always null and called redacted. A `Date` is a day, not a time,
 * and money is an exact text. The rest is said below for each user.
 */
function expected() {
  const seen = read('seen');
  if (released) return seen;
  const complaints = Object.fromEntries(sql(`SELECT _id, coalesce(presenting_complaint, '') FROM public.patient`).split('\n').map((line) => line.split('|')));
  const links = ['currentWard', 'currentBed', 'admissions', 'consultant'];
  for (const [name, { patients }] of Object.entries(seen)) {
    const treats = USERS[name].roles.some((role) => ['clinician', 'nurse_in_charge'].includes(role));
    for (const patient of [...patients.items, ...Object.values(patients.reads).map((r) => r.data)]) {
      if (!patient?._redactedFields) continue;
      const withheld = patient._redactedFields.filter((field) => !links.includes(field) && !(treats && field === 'presentingComplaint'));
      patient._redactedFields = withheld.length > 0 ? withheld : null;
      for (const field of links) delete patient[field];
      if (treats) patient.presentingComplaint = complaints[patient.id] || null;
    }
  }
  const { wardB, wardOther, patients: { leaves, refuses } } = objects;
  const admissionOfRefuses = 'lk_my7gjq7n_b';
  const forbidden = (read) => { read.status = 403; delete read.data; read.links = 403; };
  const without = (list, id) => {
    const at = list.items.findIndex((item) => item.id === id);
    assert.notEqual(at, -1);
    list.items.splice(at, 1);
    list.total -= 1;
  };
  const { clinicianA, nurseB, sharedA, sharedB } = seen;

  // Only a relation left behind in OpenFGA still gave access to somebody who has gone home.
  without(clinicianA.patients, leaves);
  forbidden(clinicianA.patients.reads[leaves]);
  // Who refuses is withheld, from those who treat them too. Who asks by the ID is told so, and nothing else.
  without(clinicianA.patients, refuses);
  const refused = clinicianA.patients.reads[refuses];
  for (const field of Object.keys(refused.data)) if (!['id', '_redactedFields'].includes(field)) refused.data[field] = null;
  Object.assign(refused.data, { _consentRestricted: true });
  refused.links = [];
  const ward = clinicianA.wards.reads[objects.wardA];
  assert.ok(ward.links.includes(admissionOfRefuses));
  ward.links = ward.links.filter((id) => id !== admissionOfRefuses);
  // Two tenants have a Ward B with one ID, so that nobody can tell which of them a grant was for.
  for (const user of [nurseB, sharedA, sharedB]) {
    without(user.wards, wardB);
    forbidden(user.wards.reads[wardB]);
  }
  for (const user of [nurseB, sharedA]) without(user.beds, user.beds.items[0].id);
  // An object that the tenant does not have looks like one that the caller may not see.
  assert.equal(sharedA.wards.reads[wardOther].status, 404);
  forbidden(sharedA.wards.reads[wardOther]);

  const DAYS = ['dateOfBirth', 'openDate', 'kycExpiryDate'];
  const MONEY = ['amount', 'unitCost'];
  return JSON.parse(JSON.stringify(seen), (key, value) => {
    if (DAYS.includes(key) && typeof value === 'string') return value.replace(/T00:00:00\.000Z$/, '');
    return MONEY.includes(key) && typeof value === 'number' ? String(value) : value;
  });
}

const scratch = mkdtempSync(join(tmpdir(), 'of-upgrade-'));
down();
try {
  writeFileSync(join(scratch, 'fixture.sql'), gunzipSync(readFileSync(`${FIXTURE}/database.sql.gz`)));
  deployScript('restore.sh', join(scratch, 'fixture.sql'));
  assert.deepEqual(rowCounts(), read('rows'), 'the restored database has every row');
  const restored = contentsOfV04();

  up(['openfga', 'issuer', ...(released ? ['cel-evaluator'] : [])]);
  await until('OpenFGA', async () => (await fetch(`${OPENFGA}/healthz`)).ok);
  await startGateway({ OPENFGA_STORE_ID: openfgaStore });
  // Opt-outs have moved there. That they all came over is looked at below.
  const isNew = ([table]) => table.startsWith('access.') || (!released && table === 'consent.opt_outs');
  assert.deepEqual(Object.fromEntries(Object.entries(ours(contentsOfV04())).filter((entry) => !isNew(entry))), Object.fromEntries(Object.entries(ours(restored)).filter((entry) => !isNew(entry))), 'starting the gateway changes no record');
  const named = () => Object.entries(writers()).filter(([, writer]) => writer !== '');
  assert.deepEqual(named(), [], 'nobody is named for what v0.4 wrote');
  const has = (column) => sql(`SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = '${column}' ORDER BY 1`);
  if (!released) assert.equal(has('_written_by'), has('_deleted_at'), 'every table of objects, history and links can name a writer');
  if (!released) {
    const tenants = (where) => sql(`SELECT coalesce(tenant_id, 'not certain'), count(*) FROM audit.audit_records WHERE ${where} GROUP BY 1 ORDER BY 1`);
    assert.equal(tenants("op_type = 'action' AND detail ->> 'result' = 'success'"), 'trust-a|17\ntrust-b|1', 'the audit names the tenant of what was done');
    assert.equal(tenants("op_type <> 'action' OR detail ->> 'result' <> 'success'"), 'not certain|28', 'and not of a grant, a consent or a refusal');
    // Fails if the records can be deleted.
    sql("DO $$ BEGIN DELETE FROM audit.audit_records; RAISE 'deleted'; EXCEPTION WHEN insufficient_privilege THEN NULL; END $$");
  }
  if (!released) {
    const imported = (columns, table) => sql(`SELECT concat_ws(' ', ${columns}) FROM access.${table} ORDER BY 1`).split('\n');
    const { wardA, wardB, patients: p } = objects;
    const consultant = 'pg_my7gjoln_6';
    // Each is one that capture.mjs made on purpose.
    assert.deepEqual(imported("kind, '|', tenant_id, object_type, object_id, relation, other, '|', reason", 'import_report'), [
      `grant set aside | consultant ${consultant} owner user:clin-a | the permission rules have no such grant`,
      'grant set aside | patient does-not-exist clinician user:clin-a | there is no such object',
      `grant set aside | ward ${wardB} assigned user:nurse-b | more than one tenant has an object with this ID`,
      `grant set aside | ward ${wardB} assigned user:shared | more than one tenant has an object with this ID`,
      'relation from now on | purchase_order ordered_from | 1 more objects refer to another one in a field, which v0.4 did not count',
      `relation only in OpenFGA | patient ${p.leaves} admitted_to ward:${wardA} | no link says so, so the access that it gave ends`,
      `relation only in the database | trust-a patient ${p.moves} admitted_to ward:${wardB} | a link says so, so the access that it gives begins`,
    ]);
    // Every other grant is there, in the tenant of its object.
    const given = read('openfga').tuples.filter(({ user }) => user.startsWith('user:')).map(({ user, relation, object }) => `${object.split(':')[1]} ${relation} ${user.slice(5)}`);
    const aside = [`${consultant} owner clin-a`, 'does-not-exist clinician clin-a', `${wardB} assigned nurse-b`, `${wardB} assigned shared`];
    assert.deepEqual(imported('object_id, relation, user_id', 'grants').sort(), given.filter((grant) => !aside.includes(grant)).sort(), 'every grant that is certain came over');
    assert.deepEqual(imported("tenant_id, object_id", "grants WHERE tenant_id <> 'trust-a'"), [`trust-b ${objects.wardOther}`, `trust-b ${p.other}`]);
    const decided = (id, decision, tenant = 'trust-a') => `${tenant} Patient ${id} DIRECT_CARE ${decision}`;
    assert.deepEqual(imported('tenant_id, subject_type, subject_id, purpose, decision', 'consent').sort(),
      [...['stays', 'moves', 'leaves', 'waits'].map((name) => decided(p[name], 'granted')), decided(p.refuses, 'refused'), decided(p.other, 'granted', 'trust-b')].sort(), 'the last decision of everybody came over');
    assert.deepEqual(imported('tenant_id, subject_type, subject_id', 'opt_outs'), [`trust-a Patient ${p.stays}`]);
    assert.deepEqual([imported('tenant_id, subject_id', 'old_opt_outs'), sql(`SELECT to_regclass('consent.opt_outs') IS NULL`)], [[`trust-a ${p.stays}`], 't']);
  }
  await samePermissions();
  const seen = await observe();
  assert.deepEqual(seen, expected(), 'every user sees what they saw, but for the intended changes');
  if (!released) {
    compose(['stop', 'openfga']);
    await startGateway({});
    assert.deepEqual(await observe(), seen, 'nor does anybody need OpenFGA after that');
  }

  // It is a working system, not only a readable one.
  const { clinicianA } = USERS;
  const patient = objects.patients.stays;
  const { status, body } = await call(clinicianA, 'POST', '/actions/DischargePatient', { patient, destination: 'HOME' });
  assert.equal(body?.data?.success, true, `a discharge works: ${status} ${JSON.stringify(body)}`);
  assert.equal((await call(clinicianA, 'GET', `/patients/${patient}`)).status, 403, 'and ends the ward\'s access');
  assert.equal(sql(`SELECT count(*) FROM audit.audit_records WHERE op_action_type = 'DischargePatient'`), '2', 'and is audited');

  if (!released) assert.deepEqual(new Set(named().map(([, writer]) => writer)), new Set([body.data.actionId]), 'the discharge is named in what it wrote');

  if (!released) {
    assert.match(sql(`SELECT concat_ws(' ', op_action_type, pack, pack_version, tenant_id) FROM audit.audit_records WHERE changes @> '[{"type": "Patient", "id": "${patient}"}]' AND changes @> '[{"from": {"type": "Patient", "id": "${patient}"}}]'`),
      /^DischargePatient nhs-acute \d+\.\d+\.\d+ trust-a$/, 'and found in the audit by the patient');
  }

  if (!released) {
    // Grants and decisions name who made them.
    const { adminA } = USERS;
    assert.equal((await call(adminA, 'POST', '/relationships', { user: 'new-nurse', relation: 'clinician', objectType: 'Patient', objectId: patient })).status, 200);
    assert.equal((await call(adminA, 'POST', '/consent', { subject: patient, decision: 'DENY', evidence: 'letter' })).status, 200);
    assert.equal((await call(adminA, 'POST', '/consent', { subject: 'nobody', decision: 'DENY' })).status, 404);
    assert.equal(sql(`SELECT concat_ws(' ', tenant_id, object_type, relation, user_id, granted_by) FROM access.grants WHERE granted_by IS NOT NULL`), 'trust-a Patient clinician new-nurse admin-a');
    assert.equal(sql(`SELECT concat_ws(' ', tenant_id, subject_type, purpose, decision, recorded_by) FROM access.consent WHERE recorded_by IS NOT NULL`), 'trust-a Patient DIRECT_CARE refused admin-a');
    assert.equal(sql(`SELECT count(*), count(subject_type), count(recorded_by) FROM consent.consent_records`), '8|1|1', 'and older decisions stay as they are');
  }

  // Its own backup restores to the same state, and the services come back.
  const before = contents();
  deployScript('backup.sh', join(scratch, 'backup.sql'));
  await gatewayReady();
  await call(clinicianA, 'POST', '/actions/RegisterPatient', { name: 'After The Backup', dateOfBirth: '1990-01-01', nhsNumber: '9111111111' });
  assert.notDeepEqual(ours(contents()), ours(before));
  deployScript('restore.sh', join(scratch, 'backup.sql'));
  await gatewayReady();
  assert.deepEqual(ours(contents()), ours(before), 'a backup restores every record');
  console.log('Restored, unchanged for every user but for the intended changes, and working.');
} finally {
  if (!process.env.KEEP) down();
  rmSync(scratch, { recursive: true });
}
