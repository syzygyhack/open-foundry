/**
 * Compiles the rules of the loaded packs and evaluates them on worker threads.
 *
 * Whatever goes wrong, the answer is an error, which refuses the action. Nothing here
 * ever says yes because a rule could not be evaluated.
 */
import { MessageChannel, receiveMessageOnPort, Worker } from 'node:worker_threads';
import type { MessagePort } from 'node:worker_threads';
import { FactsError, writeFacts } from './facts.js';
import type { Shape } from './facts.js';
import { readModule, RulesModule } from './module.js';
import type { CompiledRule, Tree } from './module.js';
import type { FromThread, ThreadData, ToThread } from './worker.js';

export interface Rule {
  /** Says where the rule stands, for messages and to ask for it. */
  id: string;
  expression: string;
  /** The names that exist there. */
  variables: Readonly<Record<string, Shape>>;
}

export interface Question {
  /** Paths whose value is not known. A rule that names or reads one gets an error. */
  unknown?: readonly (readonly string[])[];
  /** When the answer is no longer wanted, in the time of `performance.now()`. No later one is given. */
  deadline?: number;
}

export interface Limits {
  threads: number;
  /** How long one rule may hold a thread. CEL's own step limit should come first. */
  ruleMs: number;
  /** How long a question may take in all, unless it has an earlier deadline. */
  waitMs: number;
  questions: number;
  questionBytes: number;
  /** Of all questions that wait. */
  waitingBytes: number;
  /** An idle thread above this is replaced, since WebAssembly never gives memory back. */
  threadBytes: number;
  startMs: number;
  /** The first pause after a thread did not start; it doubles up to `maxPauseMs`. */
  pauseMs: number;
  maxPauseMs: number;
}

const DEFAULT_LIMITS: Limits = {
  threads: 2,
  ruleMs: 250,
  waitMs: 5000,
  questions: 1000,
  questionBytes: 1 << 20,
  waitingBytes: 32 << 20,
  threadBytes: 96 << 20,
  startMs: 30_000,
  pauseMs: 100,
  maxPauseMs: 10_000,
};

const TOO_LATE = 'waited too long to be evaluated';
const TOO_SLOW = 'the rule took too long';

/** A rule that has no answer. */
export class RuleError extends Error {
  override name = 'RuleError';
}

/**
 * No answer, through no fault of the values: there is no thread, or no time. It has the
 * form of a platform error, so that a caller is not told that its request was wrong.
 */
export class RulesUnavailableError extends RuleError {
  readonly code: string;
  readonly retryable = true;
  constructor(message: string, readonly category: 'system' | 'timeout' = 'system') {
    super(message);
    this.code = category === 'timeout' ? 'OPERATION_TIMEOUT' : 'PROVIDER_ERROR';
  }
}

/** Rules that cannot be used, all of them. */
export class InvalidRulesError extends Error {
  override name = 'InvalidRulesError';
  constructor(readonly problems: readonly { id: string; expression: string; error: string }[]) {
    super(`These rules cannot be used:\n${problems.map((p) => `${p.id}: ${p.expression}\n  ${p.error.replaceAll('\n', '\n  ')}`).join('\n')}`);
  }
}

type Paths = ReadonlyMap<string, readonly (readonly string[])[]>;

/** Compiles rules without keeping them, and gives the paths that each names. */
export function compileRules(rules: readonly Rule[]): Paths {
  return pathsOf(rules, new RulesModule(readModule()).compile(sources(rules)));
}

/** Compiles rules as well, and gives each as a tree, for the caller to check against types that CEL does not know. */
export function readRules(rules: readonly Rule[]): ReadonlyMap<string, Tree> {
  const compiled = new RulesModule(readModule()).compile(sources(rules).map((source) => ({ ...source, tree: true })));
  pathsOf(rules, compiled);
  return new Map(rules.map(({ id }, i) => [id, compiled[i]!.tree!]));
}

function sources(rules: readonly Rule[]): ThreadData['rules'] {
  return rules.map(({ expression, variables }) => ({ expression, variables: Object.keys(variables) }));
}

function pathsOf(rules: readonly Rule[], compiled: readonly CompiledRule[]): Paths {
  const paths = new Map<string, readonly (readonly string[])[]>();
  const problems: { id: string; expression: string; error: string }[] = [];
  rules.forEach(({ id, expression }, i) => {
    const error = paths.has(id) ? 'another rule has the same ID'
      // Half a character became another one on the way to the compiler.
      : !expression.isWellFormed() ? 'the text is not valid Unicode'
      : compiled[i]!.error;
    if (error) problems.push({ id, expression, error });
    paths.set(id, compiled[i]!.paths ?? []);
  });
  if (problems.length > 0) throw new InvalidRulesError(problems);
  return paths;
}

interface Waiting {
  message: ToThread;
  id: string;
  deadline: number;
  resolve(value: boolean): void;
  reject(reason: RuleError): void;
}

interface Thread {
  worker: Worker;
  port: MessagePort;
  ready: boolean;
  /** Stopped or crashed; whatever still arrives from it is ignored. */
  gone: boolean;
  current?: Waiting;
  timer?: NodeJS.Timeout;
}

export class RuleEvaluator {
  private readonly module = readModule();
  private readonly index: ReadonlyMap<string, number>;
  private readonly limits: Limits;
  private readonly threads = new Set<Thread>();
  private readonly stopping = new Set<Promise<unknown>>();
  private readonly waiting: Waiting[] = [];
  private waitingBytes = 0;
  private questions = 0;
  private pause: number;
  private restarts = new Set<NodeJS.Timeout>();
  private expiry: NodeJS.Timeout | undefined;
  private closed = false;
  /** No thread is left, and the last one did not start. */
  private failing = false;
  private paths: Paths = new Map();

  /** Refuses with an InvalidRulesError if any rule cannot be used. */
  static async start(
    rules: readonly Rule[],
    options: { limits?: Partial<Limits>; log?: (message: string) => void } = {},
  ): Promise<RuleEvaluator> {
    const evaluator = new RuleEvaluator(rules, { ...DEFAULT_LIMITS, ...options.limits }, options.log ?? (() => {}));
    try {
      const [compiled] = await Promise.all(Array.from({ length: evaluator.limits.threads }, () => evaluator.startThread()));
      evaluator.paths = pathsOf(evaluator.rules, compiled!);
      return evaluator;
    } catch (err) {
      await evaluator.close();
      throw err;
    }
  }

  private readonly rules: readonly Rule[];

  private constructor(rules: readonly Rule[], limits: Limits, private readonly log: (message: string) => void) {
    // A copy: a thread that starts later must get the rules that `index` is about.
    this.rules = structuredClone(rules);
    this.limits = limits;
    this.pause = limits.pauseMs;
    this.index = new Map(this.rules.map((rule, i) => [rule.id, i]));
  }

  /** Whether any thread can answer. */
  get ready(): boolean {
    return !this.closed && [...this.threads].some((t) => t.ready);
  }

  /** The paths that a rule names, so that the caller can fetch what they lead to. */
  pathsOf(id: string): readonly (readonly string[])[] {
    const paths = this.paths.get(id);
    if (!paths) throw new RuleError(`There is no rule "${id}"`);
    return paths;
  }

  /** Yes or no, or a RuleError. */
  async evaluate(id: string, values: Readonly<Record<string, unknown>>, question: Question = {}): Promise<boolean> {
    const rule = this.index.get(id);
    if (rule === undefined) throw new RuleError(`There is no rule "${id}"`);
    // While a thread is replaced, which takes a moment, questions wait.
    if (this.closed || this.failing) throw new RulesUnavailableError(`${id}: rules cannot be evaluated at the moment`);
    if (this.waiting.length >= this.limits.questions) this.next();
    if (this.waiting.length >= this.limits.questions) throw new RulesUnavailableError(`${id}: too many rules are waiting`);
    let facts: Uint8Array;
    try {
      facts = writeFacts(values, this.rules[rule]!.variables, question.unknown ?? [], this.limits.questionBytes);
    } catch (err) {
      if (err instanceof FactsError) throw new RuleError(`${id}: ${err.message}`);
      throw err;
    }
    if (this.waitingBytes + facts.length > this.limits.waitingBytes) this.next();
    if (this.waitingBytes + facts.length > this.limits.waitingBytes) {
      throw new RulesUnavailableError(`${id}: too many rules are waiting`);
    }
    const now = performance.now();
    const deadline = Math.min(question.deadline ?? Infinity, now + this.limits.waitMs);
    if (deadline <= now) throw new RulesUnavailableError(`${id}: there is no time left`, 'timeout');
    return new Promise<boolean>((resolve, reject) => {
      this.waiting.push({ message: { question: this.questions++, rule, facts }, id, deadline, resolve, reject });
      this.waitingBytes += facts.length;
      this.next();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.expiry);
    for (const timer of this.restarts) clearTimeout(timer);
    this.refuseWaiting('the evaluator was closed');
    for (const thread of [...this.threads]) this.stop(thread, 'the evaluator was closed');
    await Promise.all(this.stopping);
  }

  private refuseWaiting(reason: string): void {
    for (const question of this.waiting.splice(0)) question.reject(new RulesUnavailableError(`${question.id}: ${reason}`));
    this.waitingBytes = 0;
  }

  /** Gives waiting questions to idle threads. */
  private next(): void {
    this.expire();
    for (const thread of this.threads) {
      if (!thread.ready || thread.current) continue;
      const question = this.waiting.shift();
      if (!question) break;
      this.waitingBytes -= question.message.facts.length;
      thread.current = question;
      thread.timer = setTimeout(() => this.late(thread), this.limits.ruleMs);
      thread.port.postMessage(question.message);
    }
  }

  /** Refuses the questions that waited too long, and looks again when the next one will have. */
  private expire(): void {
    clearTimeout(this.expiry);
    const now = performance.now();
    let first = Infinity;
    for (let i = this.waiting.length - 1; i >= 0; i--) {
      const question = this.waiting[i]!;
      if (question.deadline > now) {
        first = Math.min(first, question.deadline);
        continue;
      }
      this.waiting.splice(i, 1);
      this.waitingBytes -= question.message.facts.length;
      question.reject(new RulesUnavailableError(`${question.id}: ${TOO_LATE}`, 'timeout'));
    }
    // One that is being evaluated keeps its thread, but its answer no longer counts.
    for (const { current } of this.threads) {
      if (current && current.deadline <= now) current.reject(new RulesUnavailableError(`${current.id}: ${TOO_LATE}`, 'timeout'));
      else if (current) first = Math.min(first, current.deadline);
    }
    if (first < Infinity) this.expiry = setTimeout(() => this.next(), Math.max(1, first - now));
  }

  private late(thread: Thread): void {
    // If it was the gateway that was busy, the answer is already here.
    const received = receiveMessageOnPort(thread.port) as { message: FromThread } | undefined;
    if (received) {
      this.receive(thread, received.message);
      return;
    }
    this.log(`A rule took longer than ${this.limits.ruleMs} ms and was stopped: ${thread.current?.id}`);
    this.stop(thread, TOO_SLOW);
    this.replace(0);
  }

  private receive(thread: Thread, message: FromThread): void {
    if (thread.gone) return;
    if (message.kind === 'crash') {
      this.lost(thread, message.reason);
      return;
    }
    const question = thread.current;
    if (message.kind !== 'answer' || !question || message.question !== question.message.question) return;
    clearTimeout(thread.timer);
    thread.current = undefined;
    const { value, error } = message.answer;
    if (error !== undefined) question.reject(new RuleError(`${question.id}: ${error}`));
    else if (question.deadline <= performance.now()) question.reject(new RulesUnavailableError(`${question.id}: ${TOO_LATE}`, 'timeout'));
    else if (typeof value === 'boolean') question.resolve(value);
    else question.reject(new RulesUnavailableError(`${question.id}: there was no answer`));
    if (message.memoryBytes > this.limits.threadBytes) {
      this.stop(thread, 'the thread was replaced');
      this.replace(0);
    }
    this.next();
  }

  /** The thread ended by itself. What it was working on may be the cause, so that is not tried again. */
  private lost(thread: Thread, reason: string): void {
    if (thread.gone) return;
    this.log(`A thread that evaluates rules stopped${thread.current ? ` at ${thread.current.id}` : ''}: ${reason}`);
    this.stop(thread, 'the evaluator stopped while it worked on the rule');
    this.replace(0);
  }

  private stop(thread: Thread, reason: string): void {
    thread.gone = true;
    thread.ready = false;
    this.threads.delete(thread);
    clearTimeout(thread.timer);
    thread.current?.reject(new RulesUnavailableError(`${thread.current.id}: ${reason}`, reason === TOO_SLOW ? 'timeout' : 'system'));
    thread.current = undefined;
    thread.port.close();
    const stopped = thread.worker.terminate()
      .catch((err: unknown) => this.log(`A thread that evaluates rules could not be stopped: ${String(err)}`))
      .finally(() => this.stopping.delete(stopped));
    this.stopping.add(stopped);
  }

  private replace(pause: number): void {
    if (this.closed) return;
    const timer = setTimeout(() => {
      this.restarts.delete(timer);
      this.startThread().then(() => {
        this.failing = false;
        this.pause = this.limits.pauseMs;
        this.next();
      }, (err: unknown) => {
        if (this.closed) return;
        this.log(`A thread that evaluates rules did not start: ${String(err)}`);
        if (!this.ready) {
          this.failing = true;
          this.refuseWaiting('rules cannot be evaluated at the moment');
        }
        this.replace(this.pause);
        this.pause = Math.min(this.pause * 2, this.limits.maxPauseMs);
      });
    }, pause);
    this.restarts.add(timer);
  }

  private startThread(): Promise<CompiledRule[]> {
    return new Promise((resolve, reject) => {
      const { port1: port, port2 } = new MessageChannel();
      const data: ThreadData = { module: this.module, rules: sources(this.rules), port: port2 };
      const worker = new Worker(new URL('../dist/worker.js', import.meta.url), {
        workerData: data, transferList: [port2], env: {}, resourceLimits: { maxOldGenerationSizeMb: 64 },
      });
      const thread: Thread = { worker, port, ready: false, gone: false };
      this.threads.add(thread);
      const failed = (reason: string) => {
        if (thread.ready) this.lost(thread, reason);
        else if (!thread.gone) this.stop(thread, reason);
        reject(new Error(reason));
      };
      thread.timer = setTimeout(() => failed(`it was not ready after ${this.limits.startMs} ms`), this.limits.startMs);
      port.on('message', (message: FromThread) => {
        if (message.kind === 'crash') failed(message.reason);
        else if (message.kind === 'answer') this.receive(thread, message);
        else if (!thread.gone) {
          clearTimeout(thread.timer);
          thread.ready = true;
          resolve(message.rules);
        }
      });
      worker.on('error', (err) => failed(String(err)));
      worker.on('exit', (code) => failed(`it ended with code ${code}`));
    });
  }
}
