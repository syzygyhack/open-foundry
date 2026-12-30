import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SideEffectExecutor } from '../side-effect-executor.js';
import type { CloudEvent, HttpRequestOptions } from '../types.js';

const ABOUT = { action: 'AdmitPatient', object: { type: 'Patient', id: 'p1' } };
const WEBHOOK = { url: 'https://example.org/admissions', body: { patient: 'p1' } };

/** Answers with each status in turn, and then with the last. An error is thrown. */
function setup(answers: (number | Error)[] = [200], settings: Record<string, string> = {}) {
  const posts: { url: string; body: unknown; options: HttpRequestOptions | undefined }[] = [];
  const events: CloudEvent[] = [];
  const executor = new SideEffectExecutor({
    settings,
    eventBus: { emit: async (event) => { events.push(event); } },
    httpClient: {
      post: async (url, body, options) => {
        const answer = answers[Math.min(posts.length, answers.length - 1)]!;
        posts.push({ url, body, options });
        if (answer instanceof Error) throw answer;
        return { status: answer };
      },
    },
  });
  const run = async (...args: Parameters<SideEffectExecutor['execute']>) => {
    const result = executor.execute(...args);
    await vi.runAllTimersAsync();
    return result;
  };
  return { posts, events, run };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('a webhook', () => {
  it('sends its body, and nothing else of the action', async () => {
    const { posts, run } = setup();
    expect(await run('tell', 'webhook', WEBHOOK, ABOUT)).toEqual({ success: true });
    expect(posts).toMatchObject([{ url: WEBHOOK.url, body: { patient: 'p1' }, options: { headers: { 'Content-Type': 'application/json' } } }]);
  });

  it.each([
    ['cannot be reached', [new Error('refused'), new Error('refused'), 200]],
    ['answers with an error', [503, 500, 204]],
  ])('is tried again if it %s', async (_name, answers) => {
    const { posts, run } = setup(answers);
    expect(await run('tell', 'webhook', WEBHOOK, ABOUT)).toEqual({ success: true });
    expect(posts).toHaveLength(3);
  });

  it('is given up after three attempts', async () => {
    const { posts, run } = setup([500]);
    expect(await run('tell', 'webhook', WEBHOOK, ABOUT)).toEqual({ success: false, error: 'tell: the webhook answered with HTTP 500' });
    expect(posts).toHaveLength(3);
  });

  it('is given settings that are meant for webhooks', async () => {
    const { posts, run } = setup([200], { EPR_WEBHOOK_URL: 'https://epr.example.org', EPR_WEBHOOK_TOKEN: 't1' });
    await run('tell', 'webhook', { ...WEBHOOK, url: '${EPR_WEBHOOK_URL}/in', headers: { Authorization: 'Bearer ${EPR_WEBHOOK_TOKEN}' } }, ABOUT);
    expect(posts).toMatchObject([{ url: 'https://epr.example.org/in', options: { headers: { Authorization: 'Bearer t1' } } }]);
  });

  it.each([
    [new TypeError('Bearer s3cret is an invalid header value'), 'TypeError'],
    [Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect to s3cret'), { code: 'ECONNREFUSED' }) }), 'ECONNREFUSED'],
  ])('says only what kind of failure it was, as an error can quote a setting: %s', async (failure, kind) => {
    const { run } = setup([failure], { EPR_WEBHOOK_TOKEN: 's3cret' });
    expect(await run('tell', 'webhook', { ...WEBHOOK, headers: { Authorization: 'Bearer ${EPR_WEBHOOK_TOKEN}' } }, ABOUT)).toEqual({
      success: false, error: `tell: the webhook could not be sent (${kind})`,
    });
  });

  it('says no more if the client fails before it sends anything', async () => {
    const executor = new SideEffectExecutor({ settings: { EPR_WEBHOOK_TOKEN: 's3cret' }, httpClient: { post: () => { throw new TypeError('Bearer s3cret is invalid'); } } });
    const result = executor.execute('tell', 'webhook', { ...WEBHOOK, headers: { Authorization: 'Bearer ${EPR_WEBHOOK_TOKEN}' } }, ABOUT);
    await vi.runAllTimersAsync();
    expect(await result).toEqual({ success: false, error: 'tell: the webhook could not be sent (TypeError)' });
  });

  it.each(['file:///etc/passwd', 'https://bad host'])('is not sent to what is no web address: %s', async (address) => {
    const { posts, run } = setup([200], { EPR_WEBHOOK_URL: address });
    expect(await run('tell', 'webhook', { ...WEBHOOK, url: '${EPR_WEBHOOK_URL}' }, ABOUT)).toEqual({ success: false, error: 'tell: the address of the webhook is not one that begins with http:// or https://' });
    expect(posts).toEqual([]);
  });

  it.each([
    ['is no webhook setting', 'DATABASE_URL', /cannot read the setting "DATABASE_URL"/],
    ['is missing', 'OTHER_WEBHOOK_URL', /the setting OTHER_WEBHOOK_URL is missing/],
  ])('is not sent if a setting %s', async (_name, setting, error) => {
    const { posts, run } = setup([200], { DATABASE_URL: 'secret' });
    const result = await run('tell', 'webhook', { ...WEBHOOK, headers: { 'X-Key': `\${${setting}}` } }, ABOUT);
    expect(result).toEqual({ success: false, error: expect.stringMatching(error) });
    expect(result.error).not.toContain('secret');
    expect(posts).toEqual([]);
  });
});

describe('an event', () => {
  it('names the action and the object that it is about', async () => {
    const { events, run } = setup();
    expect(await run('tell', 'event', { type: 'nhs.patient.admitted', data: { ward: 'w1' } }, ABOUT)).toEqual({ success: true });
    expect(events).toMatchObject([{ specversion: '1.0', type: 'nhs.patient.admitted', source: '/actions/AdmitPatient', subject: 'p1', data: { ward: 'w1' } }]);
  });

  it('fails where there is no event bus', async () => {
    const executor = new SideEffectExecutor({ httpClient: { post: async () => ({ status: 200 }) } });
    expect(await executor.execute('tell', 'event', { type: 't' }, ABOUT)).toEqual({ success: false, error: 'tell: there is no event bus' });
  });
});
