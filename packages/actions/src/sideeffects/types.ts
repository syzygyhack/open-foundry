/**
 * Side-effect executor types (Section 5.3 step 6).
 *
 * Defines interfaces for executing webhooks and CloudEvents after
 * action effects have been committed.
 */

// ---------------------------------------------------------------------------
// Event bus abstraction
// ---------------------------------------------------------------------------

/** Abstraction for emitting CloudEvents to an event bus. */
export interface EventBus {
  emit(event: CloudEvent): Promise<void>;
}

/** CloudEvents v1.0 envelope. */
export interface CloudEvent {
  specversion: '1.0';
  id: string;
  type: string;
  source: string;
  subject?: string;
  time: string;
  data?: unknown;
  datacontenttype?: string;
}

// ---------------------------------------------------------------------------
// HTTP client abstraction (for testability)
// ---------------------------------------------------------------------------

export interface HttpResponse {
  status: number;
  body?: unknown;
}

/** Minimal HTTP client interface used by the side-effect executor. */
export interface HttpClient {
  post(url: string, body: unknown, options?: HttpRequestOptions): Promise<HttpResponse>;
}

export interface HttpRequestOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
}

// ---------------------------------------------------------------------------
// Executor configuration
// ---------------------------------------------------------------------------

export interface SideEffectExecutorConfig {
  /** HTTP client for webhook calls. */
  httpClient: HttpClient;
  /** Event bus for CloudEvent emission. */
  eventBus?: EventBus;
  /** Where `${NAME}` in a webhook is looked up. The environment, unless it is given. */
  settings?: Readonly<Record<string, string | undefined>>;
}
