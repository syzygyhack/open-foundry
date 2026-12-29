/**
 * The thread that evaluates rules, one at a time. The gateway stops it when a rule
 * takes too long, and starts another.
 */
import { parentPort, workerData } from 'node:worker_threads';
import type { MessagePort } from 'node:worker_threads';
import { RulesModule } from './module.js';
import type { Answer, CompiledRule } from './module.js';

export interface ThreadData {
  module: WebAssembly.Module;
  rules: { expression: string; variables: string[] }[];
  port: MessagePort;
}

export type FromThread =
  | { kind: 'ready'; rules: CompiledRule[] }
  | { kind: 'answer'; question: number; answer: Answer; memoryBytes: number }
  | { kind: 'crash'; reason: string };

export interface ToThread {
  question: number;
  rule: number;
  facts: Uint8Array;
}

const { module, rules, port } = workerData as ThreadData;
let written = '';
const send = (message: FromThread) => port.postMessage(message);

/** After an error in WebAssembly nothing in its memory can be relied on. */
function attempt<T>(work: () => T): T {
  try {
    return work();
  } catch (err) {
    send({ kind: 'crash', reason: `${written.slice(0, 2000) || String(err)}` });
    process.exit(1);
  }
}

const evaluator = attempt(() => new RulesModule(module, (text) => { written += text; }));
send({ kind: 'ready', rules: attempt(() => evaluator.compile(rules)) });
port.on('message', ({ question, rule, facts }: ToThread) => {
  const answer = attempt(() => evaluator.evaluate(rule, facts));
  send({ kind: 'answer', question, answer, memoryBytes: evaluator.memoryBytes });
});
// The thread lives as long as the gateway keeps its side open.
parentPort?.unref();
