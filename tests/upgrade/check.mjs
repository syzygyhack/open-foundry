/**
 * Restores the saved v0.4.5 deployment into a fresh stack, starts a gateway on
 * it, and checks that nothing is lost and every user sees what they saw.
 *
 *   node tests/upgrade/check.mjs             the images built from this checkout
 *   node tests/upgrade/check.mjs --released  the v0.4.5 images: tests that a
 *                                            backup can be restored
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { HERE, OPENFGA, USERS, call, down, logs, observe, restore, rowCounts, sql, startGateway, until, up, useImages } from './stack.mjs';

const FIXTURE = `${HERE}/v0.4.5`;
const read = (name) => JSON.parse(readFileSync(`${FIXTURE}/${name}.json`, 'utf8'));
const { openfgaStore, objects } = read('about');

if (process.argv.includes('--released')) {
  const image = (name) => `ghcr.io/syzygyhack/open-foundry/${name}:0.4.5`;
  useImages(image('api-gateway'), image('cel-evaluator'));
} else {
  useImages(process.env.GATEWAY_IMAGE ?? 'deploy-api-gateway:latest', process.env.CEL_IMAGE ?? 'deploy-cel-evaluator:latest');
}

/**
 * Rows a start must not change: all but OpenFGA's own tables, the graph copy, and
 * the schema registry, to which each start of v0.4.5 adds a row.
 */
function ours(counts) {
  const theirs = /^public\.(assertion|authorization_model|changelog|goose_db_version|store|tuple)$|^openfoundry\.(?!_(object_sets|domain_packs)$)/;
  return Object.fromEntries(Object.entries(counts).filter(([table]) => !theirs.test(table)));
}

down();
try {
  up(['--wait', 'postgresql']);
  restore(gunzipSync(readFileSync(`${FIXTURE}/database.sql.gz`)));
  assert.deepEqual(rowCounts(), read('rows'), 'the restored database has every row');

  up(['openfga', 'issuer', 'cel-evaluator']);
  await until('OpenFGA', async () => (await fetch(`${OPENFGA}/healthz`)).ok);
  await startGateway({ OPENFGA_STORE_ID: openfgaStore });
  assert.deepEqual(ours(rowCounts()), ours(read('rows')), 'starting the gateway changes no row');
  assert.deepEqual(await observe(), read('seen'), 'every user sees what they saw');

  // It is a working system, not only a readable one.
  const { clinicianA } = USERS;
  const { status, body } = await call(clinicianA, 'POST', '/actions/DischargePatient', { patient: objects.patients.stays, destination: 'HOME' });
  assert.equal(body?.data?.success, true, `a discharge works: ${status} ${JSON.stringify(body)}`);
  assert.equal((await call(clinicianA, 'GET', `/patients/${objects.patients.stays}`)).status, 403, 'and ends the ward\'s access');
  assert.equal(sql(`SELECT count(*) FROM audit.audit_records WHERE op_action_type = 'DischargePatient'`), '2', 'and is audited');
  // Only a warning in the log says so when the graph copy can no longer be written.
  assert.ok(!logs('api-gateway').includes('AGE graph operation failed'), 'the graph copy is still written');
  console.log('Restored, unchanged for every user, and working.');
} finally {
  if (!process.env.KEEP) down();
}
