/**
 * A pack that is not about healthcare says whose consent counts, and for what.
 *
 * This boots a gateway with the pack `fixtures/bank-pack` alone, whose clients consent to
 * KYC, and asserts end-to-end that:
 *   - consent is recorded for a purpose that the pack names, and for no other,
 *   - without a purpose, that of the client is taken,
 *   - a client can be read only once their consent to KYC is recorded, and not by
 *     virtue of consent to something else.
 *
 * DESTRUCTIVE + ISOLATED: it owns the Docker stack lifecycle (boots a gateway
 * with another set of packs on the same ports), so it is gated behind
 * CONSENT_VOCAB_E2E=1 and must be run on its OWN — never alongside the standard
 * integration suite. After it completes the stack is DOWN; bring the normal dev
 * stack back up before running the rest of the suite. Run with, e.g.:
 *
 *   CONSENT_VOCAB_E2E=1 pnpm --filter @openfoundry/integration-tests exec \
 *     vitest run open-consent-vocab
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dockerAvailable } from './setup.js';
import { waitForEndpoint } from './docker.js';
import { CONFIG } from './config.js';

const ENABLED = process.env['CONSENT_VOCAB_E2E'] === '1';
const describeMaybe = dockerAvailable && ENABLED ? describe : describe.skip;

// Base compose only (no -p → project "deploy", matching the standard harness so
// `down -v` cleans whatever stack is up and `up` claims the same host ports).
const COMPOSE_FILE = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../deploy/docker-compose.yaml',
);

const PACK = resolve(dirname(fileURLToPath(import.meta.url)), '../fixtures/bank-pack');

function compose(cmd: string, env?: Record<string, string>): void {
  execSync(`docker compose -f "${COMPOSE_FILE}" ${cmd}`, {
    stdio: 'inherit',
    env: { ...process.env, ...env },
  });
}

const HEALTH_URL = `${CONFIG.apiBaseUrl}/.well-known/apollo/server-health`;
const CONSENT_URL = `${CONFIG.restBaseUrl}/consent`;

interface ConsentResponse {
  data?: { subject: string; purpose: string; decision: string; recorded: boolean };
  error?: { code: string; category: string; message: string };
}

async function postConsent(body: Record<string, unknown>): Promise<{ status: number; json: ConsentResponse }> {
  const res = await fetch(CONSENT_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as ConsentResponse };
}

async function openFile(name: string): Promise<string> {
  const opened = await fetch(`${CONFIG.restBaseUrl}/actions/OpenFile`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }),
  });
  const { data } = (await opened.json()) as { data: { success: boolean; affectedObjects: { id: string }[] } };
  expect(data.success).toBe(true);
  return data.affectedObjects[0]!.id;
}

describeMaybe('a pack with its own data subjects', () => {
  beforeAll(() => {
    compose('down -v --remove-orphans');
    compose('up -d --wait', {
      DOMAIN_PACKS: 'core,bank',
      DOMAIN_PACKS_HOST_DIR: PACK,
      DOMAIN_PACKS_EXTRA_DIRS: '/external-packs',
    });
  }, 600_000);

  afterAll(() => {
    compose('down -v --remove-orphans');
  });

  it('boots and serves health', async () => {
    await waitForEndpoint(HEALTH_URL, 60, 3_000);
    const res = await fetch(HEALTH_URL);
    expect(res.status).toBe(200);
  });

  it('records a consent decision for the purpose of the pack', async () => {
    const subject = await openFile('Grace');
    const { status, json } = await postConsent({ subject, purpose: 'KYC', decision: 'GRANT' });
    expect(status).toBe(200);
    expect(json.data).toMatchObject({
      subject,
      purpose: 'KYC',
      decision: 'GRANT',
      recorded: true,
    });
  });

  it('records the other purpose of the pack with a DENY decision', async () => {
    const { status, json } = await postConsent({ subject: await openFile('Edsger'), purpose: 'AML_MONITORING', decision: 'DENY' });
    expect(status).toBe(200);
    expect(json.data).toMatchObject({ purpose: 'AML_MONITORING', decision: 'DENY', recorded: true });
  });

  it('takes no decision for a client who does not exist', async () => {
    const { status, json } = await postConsent({ subject: 'customer-1', decision: 'DENY' });
    expect([status, json.error?.code]).toEqual([404, 'OBJECT_NOT_FOUND']);
  });

  it('rejects a purpose that no loaded pack names (the NHS DIRECT_CARE)', async () => {
    const { status, json } = await postConsent({
      subject: 'customer-1',
      purpose: 'DIRECT_CARE',
      decision: 'GRANT',
    });
    expect(status).toBe(400);
    expect(json.error?.code).toBe('INVALID_PURPOSE');
    expect(json.error?.message).toContain('KYC');
    expect(json.error?.message).toContain('AML_MONITORING');
  });

  it('lets a client be read once they consent to what reads are for', async () => {
    const id = await openFile('Ada');
    const read = async () => ((await (await fetch(`${CONFIG.restBaseUrl}/clients/${id}`)).json()) as { data: { name: string | null; _consentRestricted: boolean } }).data;

    expect(await read()).toMatchObject({ name: null, _consentRestricted: true });
    await postConsent({ subject: id, purpose: 'AML_MONITORING', decision: 'GRANT' });
    expect(await read()).toMatchObject({ _consentRestricted: true });
    // Without a purpose it is that of the client.
    expect((await postConsent({ subject: id, decision: 'GRANT' })).json.data?.purpose).toBe('KYC');
    expect(await read()).toMatchObject({ name: 'Ada', _consentRestricted: false });
  });
});
