/**
 * Sends the events and webhooks of an action, once its effects are stored
 * (Section 5.3 step 6). A webhook is tried three times. What cannot be sent does not
 * undo the action.
 */
import { randomUUID } from 'node:crypto';
import type { SideEffect } from '../manifest.js';
import type { SideEffectHandler, SideEffectResult, SideEffectSubject } from '../executor/types.js';
import type { SideEffectExecutorConfig } from './types.js';

const ATTEMPTS = 3;
const FIRST_PAUSE_MS = 200;
const TIMEOUT_MS = 10_000;

/** The settings of the gateway that packs can use. They could otherwise send away its passwords. */
export const WEBHOOK_SETTING = /^[A-Z0-9_]*WEBHOOK[A-Z0-9_]*$/;

/** Trying again would not help. */
class Misconfigured extends Error {}

export class SideEffectExecutor implements SideEffectHandler {
  constructor(private readonly config: SideEffectExecutorConfig) {}

  async execute(name: string, type: SideEffect['type'], config: Record<string, unknown>, about: SideEffectSubject): Promise<SideEffectResult> {
    let error = '';
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => { setTimeout(resolve, FIRST_PAUSE_MS * 2 ** (attempt - 1)); });
      try {
        if (type === 'webhook') await this.send(config as { url: string; headers?: Record<string, string>; body: unknown });
        else await this.emit(config as { type: string; data?: unknown }, about);
        return { success: true };
      } catch (err) {
        error = `${name}: ${err instanceof Error ? err.message : String(err)}`;
        if (err instanceof Misconfigured) break;
      }
    }
    return { success: false, error };
  }

  private async send({ url, headers = {}, body }: { url: string; headers?: Record<string, string>; body: unknown }): Promise<void> {
    const filled = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key, this.fill(value)]));
    const address = this.fill(url);
    if (!/^https?:\/\//.test(address) || !URL.canParse(address)) throw new Misconfigured('the address of the webhook is not one that begins with http:// or https://');
    let status: number;
    try {
      ({ status } = await this.config.httpClient.post(address, body, { headers: { 'Content-Type': 'application/json', ...filled }, timeoutMs: TIMEOUT_MS }));
    } catch (err) {
      throw new Error(`the webhook could not be sent (${kindOf(err)})`);
    }
    if (status >= 400) throw new Error(`the webhook answered with HTTP ${status}`);
  }

  /** Fills in `${NAME}` from the settings of the gateway. */
  private fill(text: string): string {
    return text.replace(/\$\{([^}]*)\}/g, (_all, name: string) => {
      if (!WEBHOOK_SETTING.test(name)) throw new Misconfigured(`a pack cannot read the setting "${name}"; its name must contain WEBHOOK, and only capital letters, digits and _`);
      const value = (this.config.settings ?? process.env)[name];
      if (!value) throw new Misconfigured(`the setting ${name} is missing`);
      return value;
    });
  }

  private async emit({ type, data }: { type: string; data?: unknown }, { action, object }: SideEffectSubject): Promise<void> {
    if (!this.config.eventBus) throw new Misconfigured('there is no event bus');
    await this.config.eventBus.emit({
      specversion: '1.0', id: `evt_${randomUUID()}`, type, source: `/actions/${action}`, subject: object.id, time: new Date().toISOString(),
      ...(data === undefined ? {} : { data, datacontenttype: 'application/json' }),
    });
  }
}

/** For the log. The text of an error can quote the address or a header, and with it a password. */
function kindOf(err: unknown): string {
  const { code } = ((err as { cause?: unknown } | null)?.cause ?? {}) as { code?: unknown };
  if (typeof code === 'string' && /^[A-Z_]+$/.test(code)) return code;
  return err instanceof Error ? err.name : 'unknown';
}
