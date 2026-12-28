/**
 * Builds a filled v0.4.5 deployment from the released images and saves it in
 * ./v0.4.5. Run once; the saved files are what the upgrade check restores.
 *
 *   node tests/upgrade/capture.mjs
 *
 * Everything normal goes through the API as a signed-in user. The last part adds
 * what builds up in a real deployment and no single API call produces, each
 * marked with how it comes about.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { HERE, OPENFGA, USERS, call, compose, down, observe, rowCounts, sql, startGateway, until, up, useImages } from './stack.mjs';

const VERSION = '0.4.5';
const REGISTRY = 'ghcr.io/syzygyhack/open-foundry';
const released = (path) => execFileSync('git', ['show', `v${VERSION}:${path}`], { cwd: HERE }).toString();
useImages(`${REGISTRY}/api-gateway:${VERSION}`, `${REGISTRY}/cel-evaluator:${VERSION}`);

const fga = async (path, body, method = 'POST') => {
  const response = await fetch(`${OPENFGA}${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  assert.ok(response.ok, `${path}: ${response.status} ${await response.clone().text()}`);
  return response.json();
};
const { adminA, adminB, clinicianA, nurseB, officerA, buyerA, sharedA, sharedB } = USERS;

async function act(user, action, params, expected = true) {
  const { status, body } = await call(user, 'POST', `/actions/${action}`, params);
  assert.equal(body?.data?.success ?? false, expected, `${action} as ${user.sub}: ${status} ${JSON.stringify(body)}`);
  return (type) => body.data.affectedObjects.find((o) => o.typeName === type).id;
}
async function grant(admin, user, relation, objectType, objectId) {
  const { status, body } = await call(admin, 'POST', '/relationships', { user: user.sub, relation, objectType, objectId });
  assert.equal(status, 200, `grant ${relation} ${objectType}: ${JSON.stringify(body)}`);
}
async function consent(admin, subject, decision) {
  assert.equal((await call(admin, 'POST', '/consent', { subject, decision, purpose: 'DIRECT_CARE' })).status, 200);
}
const idOf = (table, column, value, tenant = 'trust-a') =>
  sql(`SELECT _id FROM public."${table}" WHERE "${column}" = '${value}' AND _tenant_id = '${tenant}'`);

down();
try {
  // ── Install, in the order the deployment guide gives ──
  up(['openfga']);
  await until('OpenFGA', async () => (await fetch(`${OPENFGA}/healthz`)).ok);
  // The setup script's own SQL and permission model, as released.
  for (const [, block] of released('deploy/init-services.sh').matchAll(/<<'SQL'\n([\s\S]*?)\nSQL\n/g)) sql(block);
  const { id: store } = await fga('/stores', { name: 'openfoundry' });
  const { authorization_model_id: setupModel } = await fga(`/stores/${store}/authorization-models`, JSON.parse(released('deploy/openfga-model.json')));
  up(['issuer', 'cel-evaluator']);
  for (const tenant of ['trust-b', 'trust-a']) {
    await startGateway({ OPENFGA_STORE_ID: store, SEED_TENANT: tenant, SEED_PACK: '/seed-pack' });
  }

  // ── Normal use: a hospital ──
  const [wardA, wardB, wardOther] = [idOf('ward', 'name', 'Ward A'), idOf('ward', 'name', 'Ward B'), idOf('ward', 'name', 'Ward A', 'trust-b')];
  const [bedA1, bedA2, bedB1] = ['A1', 'A2', 'B1'].map((n) => idOf('bed', 'number', n));
  const consultant = idOf('consultant', 'gmc_number', 'GMC1');
  await grant(adminA, clinicianA, 'assigned', 'ward', wardA);
  await grant(adminA, nurseB, 'assigned', 'ward', wardB);
  await grant(adminA, sharedA, 'assigned', 'ward', wardB);
  await grant(adminB, sharedB, 'assigned', 'ward', wardOther);
  await grant(adminA, clinicianA, 'viewer', 'consultant', consultant);

  let n = 0;
  const register = async (name, params = {}, user = clinicianA, admin = adminA) => {
    const patient = (await act(user, 'RegisterPatient', { name, dateOfBirth: `19${50 + n}-07-01`, nhsNumber: `90000000${10 + n++}`, ...params }))('Patient');
    await grant(admin, user, 'clinician', 'patient', patient);
    return patient;
  };
  const admit = (patient, ward, bed) => act(clinicianA, 'AdmitPatient', { patient, ward, consultant, ...(bed ? { bed } : {}), reason: 'Observation' });
  const p = { stays: await register('Stays Admitted', { triageCategory: 'P2_URGENT', presentingComplaint: 'Chest pain' }) };
  await grant(adminA, clinicianA, 'assigned', 'ward', wardB);
  await admit(p.stays, wardA, bedA1);
  p.moves = await register('Moves Ward');
  await admit(p.moves, wardA, bedA2);
  await act(clinicianA, 'TransferWard', { patient: p.moves, toWard: wardB, toBed: bedB1, reason: 'Cardiology' });
  p.leaves = await register('Goes Home');
  await admit(p.leaves, wardA);
  await act(clinicianA, 'DischargePatient', { patient: p.leaves, destination: 'HOME', notes: 'Well' });
  p.refuses = await register('Refuses After Admission');
  await admit(p.refuses, wardA);
  await consent(adminA, p.refuses, 'DENY');
  p.optsOutAtDesk = await register('Declined At Registration', { consent: false });
  await act(clinicianA, 'AdmitPatient', { patient: p.optsOutAtDesk, ward: wardA, consultant }, false);
  p.waits = await register('Not Admitted');
  p.other = await register('Other Hospital', {}, sharedB, adminB);
  const revoked = await call(adminA, 'DELETE', '/relationships', { user: clinicianA.sub, relation: 'assigned', objectType: 'ward', objectId: wardB });
  assert.equal(revoked.status, 200);

  // ── Normal use: financial crime and supply chain ──
  const [customer, account, transaction] = [idOf('customer', 'external_id', 'CUST1'), idOf('account', 'account_number', 'ACC1'), idOf('transaction', 'reference_id', 'TX1')];
  const officer = (type, id) => grant(adminA, officerA, 'compliance_officer', type, id);
  for (const [type, id] of [['customer', customer], ['account', account], ['transaction', transaction]]) await officer(type, id);
  const investigationCase = (await act(officerA, 'OpenCase', { caseNumber: 'CASE1', priority: 'HIGH', assignedAnalyst: 'officer-a' }))('Case');
  await officer('case', investigationCase);
  await act(officerA, 'FileReport', { investigationCase, sarNumber: 'SAR1', narrative: 'n', amount: 1234.56, reportingEntity: 'Bank' }, false); // not under review yet
  const alert = (await act(officerA, 'FlagTransaction', { transaction, customer, alertNumber: 'AL1', severity: 'HIGH', ruleName: 'R1', score: 0.75 }))('Alert');
  await officer('alert', alert);
  await act(officerA, 'AssignAlertToCase', { alert, investigationCase });
  const report = (await act(officerA, 'FileReport', { investigationCase, sarNumber: 'SAR1', narrative: 'n', amount: 1234.56, reportingEntity: 'Bank' }))('SuspiciousActivityReport');
  await officer('suspicious_activity_report', report);

  const [supplier, product, factory, warehouse] = [idOf('supplier', 'code', 'SUP1'), idOf('product', 'sku', 'SKU1'), idOf('facility', 'code', 'F1'), idOf('facility', 'code', 'F2')];
  await grant(adminA, buyerA, 'editor', 'supplier', supplier);
  await grant(adminA, buyerA, 'viewer', 'supplier', supplier);
  await grant(adminA, buyerA, 'viewer', 'product', product);
  for (const f of [factory, warehouse]) await grant(adminA, buyerA, 'assigned', 'facility', f);
  const order = (await act(buyerA, 'CreateOrder', { supplier, product, orderNumber: 'PO1', quantity: 3, unitCost: 9.99, currency: 'GBP', requestedDeliveryDate: '2026-02-01T00:00:00Z' }))('PurchaseOrder');
  await grant(adminA, buyerA, 'viewer', 'purchase_order', order);

  const saved = await call(clinicianA, 'POST', '/object-sets', { name: 'Urgent', objectType: 'Patient', filter: { field: 'triageCategory', operator: 'eq', value: 'P2_URGENT' } });
  assert.ok(saved.status < 300, JSON.stringify(saved.body));

  // ── What builds up over time ──
  const tuple = (user, relation, object) => ({ tuple_keys: [{ user, relation, object }] });
  const write = (body) => fga(`/stores/${store}/write`, body);
  // A lost removal: the gateway could not reach OpenFGA when a patient went home.
  await write({ writes: tuple(`ward:${wardA}`, 'admitted_to', `patient:${p.leaves}`) });
  // A lost addition: it could not reach OpenFGA when a patient moved.
  await write({ deletes: tuple(`ward:${wardB}`, 'admitted_to', `patient:${p.moves}`) });
  // A grant on an object that never existed. Allowed before v0.4.5.
  await write({ writes: tuple('user:clin-a', 'clinician', 'patient:does-not-exist') });
  // A relation that only the setup script's model has; the packs' model drops it.
  await write({ writes: tuple('user:clin-a', 'owner', `consultant:${consultant}`), authorization_model_id: setupModel });
  // Two tenants with one ID: IDs are made from a clock and a counter.
  sql(`INSERT INTO public.ward SELECT (jsonb_populate_record(w, '{"_tenant_id": "trust-b", "name": "Same ID, Other Trust"}')).* FROM public.ward w WHERE _id = '${wardB}' AND _tenant_id = 'trust-a'`);
  // A national opt-out, loaded by an operator: there is no API for it.
  sql(`INSERT INTO consent.opt_outs (tenant_id, subject_id) VALUES ('trust-a', '${p.stays}')`);
  // A record deleted by an operator.
  sql(`UPDATE public.patient SET _deleted_at = now(), _version = _version + 1 WHERE _id = '${p.waits}'`);

  // ── Save ──
  await startGateway({ OPENFGA_STORE_ID: store });
  const tuples = [];
  for (let token = ''; ;) {
    const page = await fga(`/stores/${store}/read`, { page_size: 100, continuation_token: token });
    tuples.push(...page.tuples.map(({ key, timestamp }) => ({ user: key.user, relation: key.relation, object: key.object, timestamp })));
    if (!(token = page.continuation_token)) break;
  }
  const [model] = (await fga(`/stores/${store}/authorization-models?page_size=1`, null, 'GET')).authorization_models;
  const seen = await observe();
  compose(['stop', 'api-gateway'], { GATEWAY_IMAGE: 'x', CEL_IMAGE: 'x' });
  const out = `${HERE}/v${VERSION}`;
  mkdirSync(out, { recursive: true });
  const save = (name, value) => writeFileSync(`${out}/${name}.json`, `${JSON.stringify(value, null, 1)}\n`);
  save('about', { version: VERSION, openfgaStore: store, objects: { wardA, wardB, wardOther, patients: p } });
  save('openfga', { model, tuples });
  save('seen', seen);
  save('rows', rowCounts());
  writeFileSync(`${out}/database.sql.gz`, gzipSync(compose(['exec', '-T', 'postgresql', 'pg_dump', '-U', 'openfoundry', '-d', 'openfoundry'], { GATEWAY_IMAGE: 'x', CEL_IMAGE: 'x' }), { level: 9 }));
  console.log(`Saved ${tuples.length} permissions and ${Object.keys(p).length} patients in ${out}`);
} finally {
  if (!process.env.KEEP) down();
}
