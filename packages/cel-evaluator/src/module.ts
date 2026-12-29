/**
 * One instance of the compiled Go module, in the thread that calls this.
 */
import { randomFillSync } from 'node:crypto';
import { readFileSync } from 'node:fs';

/** A part of a rule. `kind` says which of the fields there are; see ../rules/tree.go. */
export interface Tree {
  kind: 'name' | 'field' | 'has' | 'call' | 'list' | 'loop' | 'text' | 'whole' | 'float' | 'boolean' | 'null' | 'other';
  /** Of a name, a field or a function; the text itself; a whole number. */
  name?: string;
  /** What a field is of, and what a member function is called on. */
  of?: Tree;
  /** The arguments or the elements. */
  parts?: Tree[];
  /** What a macro such as `all` becomes: a value that is `kept`, and made anew by each step. */
  loop?: { over: Tree; names: string[]; kept: string; start: Tree; while: Tree; step: Tree; gives: Tree };
}

export interface CompiledRule {
  /** Paths that the rule names, such as ['patient', 'ward', 'id']. */
  paths?: string[][];
  tree?: Tree;
  error?: string;
}

export interface Answer {
  value: boolean;
  error?: string;
}

interface Exports {
  memory: WebAssembly.Memory;
  _initialize(): void;
  input(length: number): number;
  compile(): bigint;
  evaluate(rule: number): bigint;
}

export function readModule(): WebAssembly.Module {
  // The same place from `src` and from `dist`.
  return new WebAssembly.Module(readFileSync(new URL('../dist/rules.wasm', import.meta.url)));
}

export class RulesModule {
  private readonly exports: Exports;

  /** `onError` gets what Go writes when it stops, such as a stack. */
  constructor(module: WebAssembly.Module, onError: (text: string) => void = () => {}) {
    const imports = host(() => this.exports.memory, onError);
    this.exports = new WebAssembly.Instance(module, { wasi_snapshot_preview1: imports }).exports as unknown as Exports;
    this.exports._initialize();
  }

  compile(rules: readonly { expression: string; variables: readonly string[]; tree?: boolean }[]): CompiledRule[] {
    const reply = this.call(new TextEncoder().encode(JSON.stringify(rules)), () => this.exports.compile());
    if (!Array.isArray(reply)) throw new Error((reply as Answer).error);
    return reply as CompiledRule[];
  }

  evaluate(rule: number, facts: Uint8Array): Answer {
    return this.call(facts, () => this.exports.evaluate(rule)) as Answer;
  }

  get memoryBytes(): number {
    return this.exports.memory.buffer.byteLength;
  }

  private call(message: Uint8Array, run: () => bigint): unknown {
    const at = this.exports.input(message.length) >>> 0;
    new Uint8Array(this.exports.memory.buffer, at, message.length).set(message);
    const reply = BigInt.asUintN(64, run());
    const text = new Uint8Array(this.exports.memory.buffer, Number(reply >> 32n), Number(reply & 0xffffffffn));
    return JSON.parse(new TextDecoder().decode(text));
  }
}

const SUCCESS = 0;
const BAD_FILE = 8;
const NOT_SUPPORTED = 52;

/**
 * What the module may ask of the outside: the time, random numbers, a place for error
 * text, to wait and to stop. There are no arguments, settings, files or network.
 */
function host(memory: () => WebAssembly.Memory, onError: (text: string) => void): Record<string, (...args: never[]) => number> {
  const view = () => new DataView(memory().buffer);
  const none = (count: number, size: number) => {
    view().setUint32(count, 0, true);
    view().setUint32(size, 0, true);
    return SUCCESS;
  };
  const nanoseconds = (clock: number) => (
    clock === 0 ? BigInt(Date.now()) * 1_000_000n : process.hrtime.bigint()
  );
  return {
    args_sizes_get: none,
    args_get: () => SUCCESS,
    environ_sizes_get: none,
    environ_get: () => SUCCESS,
    clock_time_get(clock: number, _precision: bigint, result: number) {
      view().setBigUint64(result, nanoseconds(clock), true);
      return SUCCESS;
    },
    random_get(at: number, length: number) {
      randomFillSync(new Uint8Array(memory().buffer, at, length));
      return SUCCESS;
    },
    sched_yield: () => SUCCESS,
    proc_exit(code: number) {
      throw new Error(`the rule evaluator stopped with code ${code}`);
    },
    fd_write(file: number, parts: number, count: number, written: number) {
      if (file !== 1 && file !== 2) return BAD_FILE;
      let length = 0;
      for (let i = 0; i < count; i++) {
        const size = view().getUint32(parts + 8 * i + 4, true);
        onError(new TextDecoder().decode(new Uint8Array(memory().buffer, view().getUint32(parts + 8 * i, true), size)));
        length += size;
      }
      view().setUint32(written, length, true);
      return SUCCESS;
    },
    /** Waits for the first of the given times. Go asks for nothing else. */
    poll_oneoff(subscriptions: number, events: number, count: number, happened: number) {
      let first: { wait: number; user: bigint } | undefined;
      for (let i = 0; i < count; i++) {
        const at = subscriptions + 48 * i;
        if (view().getUint8(at + 8) !== 0) continue; // not a clock
        const timeout = view().getBigUint64(at + 24, true);
        const isTime = (view().getUint16(at + 40, true) & 1) === 1;
        const wait = Number(isTime ? timeout - nanoseconds(view().getUint32(at + 16, true)) : timeout) / 1e6;
        if (!first || wait < first.wait) first = { wait, user: view().getBigUint64(at, true) };
      }
      if (!first) return NOT_SUPPORTED;
      if (first.wait > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, first.wait);
      new Uint8Array(memory().buffer, events, 32).fill(0);
      view().setBigUint64(events, first.user, true);
      view().setUint32(happened, 1, true);
      return SUCCESS;
    },
    fd_prestat_get: () => BAD_FILE,
    fd_prestat_dir_name: () => BAD_FILE,
    fd_fdstat_get: () => BAD_FILE,
    fd_fdstat_set_flags: () => BAD_FILE,
    fd_close: () => BAD_FILE,
    fd_read: () => BAD_FILE,
    fd_seek: () => BAD_FILE,
    path_open: () => NOT_SUPPORTED,
  };
}
