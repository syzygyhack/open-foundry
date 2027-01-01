import { afterEach, describe, expect, it, vi } from 'vitest';
import { compileRules, InvalidRulesError, RuleError, RuleEvaluator } from '../index.js';
import type { Limits, Rule, Shape } from '../index.js';
import { readModule, RulesModule } from '../module.js';

const rule = (id: string, expression: string, variables: Record<string, Shape> = { v: 'Any' }): Rule => ({ id, expression, variables });

/** Few steps for CEL, but each pattern takes a thread a fraction of a millisecond. */
const SLOW = rule('slow', "v.all(pattern, !'b'.matches(pattern))");
const SLOW_VALUES = { v: Array(3000).fill('(a{10}){100}') };
const YES = rule('yes', 'v == true');
const EQUAL = rule('equal', 'v.a == v.b');

let open: RuleEvaluator[] = [];
const log = vi.fn<(message: string) => void>();
async function start(rules: Rule[], limits: Partial<Limits> = {}) {
  const evaluator = await RuleEvaluator.start(rules, { limits, log });
  open.push(evaluator);
  return evaluator;
}
// Threads start slowly on a busy machine.
vi.setConfig({ testTimeout: 60_000 });
const eventually = (check: () => void | Promise<void>) => vi.waitFor(check, 30_000);

afterEach(async () => {
  await Promise.all(open.map((e) => e.close()));
  open = [];
  log.mockReset();
});

const outcome = (answer: Promise<boolean>) => answer.catch((err: unknown) => {
  if (!(err instanceof RuleError)) throw err;
  return err.message;
});
/** The threads that can answer, which the evaluator does not tell. */
const threadsOf = (evaluator: RuleEvaluator) => [...(evaluator as unknown as { threads: Set<{ ready: boolean }> }).threads].filter((t) => t.ready);
const busy = (ms: number) => { for (const end = performance.now() + ms; performance.now() < end;); };

describe('compiling', () => {
  it('names every rule that cannot be used', async () => {
    const rules = [YES, rule('Admit, precondition 1', 'patient.ward'), rule('Ward.beds, constraint 1', "'text'"), rule('yes', 'v == false'), rule('half', "v == '\ud83d'")];
    for (const attempt of [async () => compileRules(rules), () => start(rules)]) {
      const err = await attempt().then(() => undefined, (e: unknown) => e);
      expect(err).toBeInstanceOf(InvalidRulesError);
      expect((err as InvalidRulesError).problems.map((p) => p.id)).toEqual(['Admit, precondition 1', 'Ward.beds, constraint 1', 'yes', 'half']);
      expect((err as Error).message).toContain("undeclared reference to 'patient'");
    }
  });

  it('gives the paths that a rule names', async () => {
    const paths = rule('p', 'v["ward"].id == v.id');
    const expected = [['v', 'ward', 'id'], ['v', 'id']];
    expect(compileRules([paths]).get('p')).toEqual(expected);
    expect((await start([paths])).pathsOf('p')).toEqual(expected);
  });

  it('judges the rules it was given, not what the caller makes of them meanwhile', async () => {
    const rules = [rule('same', 'v == true'), rule('same', 'v == v')];
    const started = RuleEvaluator.start(rules);
    rules.pop();
    await expect(started).rejects.toThrow('another rule has the same ID');
  });

  it('takes no rules at all', async () => {
    expect((await start([])).ready).toBe(true);
  });
});

describe('evaluating', () => {
  it('answers each question with its own answer', async () => {
    const evaluator = await start([EQUAL]);
    const answers = await Promise.all(Array.from({ length: 500 }, (_, i) => evaluator.evaluate('equal', { v: { a: i % 3, b: i % 2 } })));
    expect(answers).toEqual(Array.from({ length: 500 }, (_, i) => i % 3 === i % 2));
  });

  it('counts only what is waiting', async () => {
    const evaluator = await start([YES], { waitingBytes: 1000 });
    for (let i = 0; i < 100; i++) expect(await evaluator.evaluate('yes', { v: true })).toBe(true);
  });

  it('says why there is no answer', async () => {
    const evaluator = await start([YES, EQUAL], { questionBytes: 1000 });
    expect(await outcome(evaluator.evaluate('no', { v: 1 }))).toBe('There is no rule "no"');
    expect(await outcome(evaluator.evaluate('constructor', { v: 1 }))).toBe('There is no rule "constructor"');
    expect(await outcome(evaluator.evaluate('yes', {}))).toBe('yes: there is no value for v');
    expect(await outcome(evaluator.evaluate('yes', { v: NaN }))).toBe('yes: v is not a finite number');
    expect(await outcome(evaluator.evaluate('equal', { v: { a: 1 } }))).toBe('equal: no such key: b');
    expect(await outcome(evaluator.evaluate('equal', { v: { a: 1 } }, { unknown: [['v', 'b']] }))).toBe('equal: the value of v.b is not known');
    expect(await outcome(evaluator.evaluate('equal', { v: { a: 1, b: 1 } }, { unknown: [['v', 'c', 'd']] }))).toMatch('there is no object');
    expect(await outcome(evaluator.evaluate('yes', { v: 'x'.repeat(1000) }))).toBe('yes: the values are too large');
    expect(await evaluator.evaluate('yes', { v: true })).toBe(true);
  });
});

describe('when something goes wrong', () => {
  it('stops a rule that takes too long, and only that one', async () => {
    // Enough for the quick rule on a busy machine.
    const evaluator = await start([SLOW, YES], { ruleMs: 1000 });
    const stopped = outcome(evaluator.evaluate('slow', SLOW_VALUES));
    const others = Promise.all(Array.from({ length: 50 }, () => evaluator.evaluate('yes', { v: true })));
    expect(await stopped).toBe('slow: the rule took too long');
    expect(await others).toEqual(Array(50).fill(true));
    await eventually(async () => expect(await Promise.all([1, 2].map(() => evaluator.evaluate('yes', { v: true })))).toEqual([true, true]));
    await eventually(() => expect(threadsOf(evaluator)).toHaveLength(2));
  });

  it('goes on when every thread is stopped', async () => {
    const evaluator = await start([SLOW, YES], { ruleMs: 1000 });
    const stopped = [1, 2, 3].map(() => outcome(evaluator.evaluate('slow', SLOW_VALUES)));
    const other = evaluator.evaluate('yes', { v: true });
    expect(await Promise.all(stopped)).toEqual(Array(3).fill('slow: the rule took too long'));
    expect(await other).toBe(true);
  });

  it('takes an answer that came while the gateway was busy', async () => {
    const evaluator = await start([YES], { ruleMs: 20, threads: 1 });
    const answer = evaluator.evaluate('yes', { v: true });
    // After `setImmediate`, Node looks at its timers before it looks at messages.
    setImmediate(() => busy(200));
    expect(await answer).toBe(true);
    expect(log).not.toHaveBeenCalled();
  });

  it('survives a thread that ends by itself', async () => {
    const evaluator = await start([YES], { ruleMs: 60_000, waitMs: 60_000, questionBytes: 16 << 20 });
    // Millions of objects need more memory than there is. The usual limit is far below that.
    const lost = outcome(evaluator.evaluate('yes', { v: Array(4_000_000).fill({}) }));
    const others = Promise.all(Array.from({ length: 20 }, () => evaluator.evaluate('yes', { v: true })));
    expect(await lost).toBe('yes: the evaluator stopped while it worked on the rule');
    expect(log.mock.calls.join()).toMatch('stopped at yes: ');
    expect(await others).toEqual(Array(20).fill(true));
    await eventually(() => expect(threadsOf(evaluator)).toHaveLength(2));
  });

  it('replaces a thread that has grown, without losing a question', async () => {
    const evaluator = await start([YES], { threadBytes: 1, threads: 2 });
    for (let round = 0; round < 3; round++) {
      const before = threadsOf(evaluator);
      expect(await Promise.all(Array.from({ length: 2 }, () => outcome(evaluator.evaluate('yes', { v: true }))))).toEqual([true, true]);
      await eventually(() => expect(threadsOf(evaluator)).toHaveLength(2));
      expect(threadsOf(evaluator).some((t) => before.includes(t))).toBe(false);
    }
  });

  it('refuses at once while no thread starts, and goes on when one does', async () => {
    const evaluator = await start([SLOW, YES], { threads: 1, ruleMs: 100, pauseMs: 1000 });
    const { limits } = evaluator as unknown as { limits: Limits };
    limits.startMs = 1;
    const slow = evaluator.evaluate('slow', SLOW_VALUES);
    const stopped = outcome(slow);
    const waiting = outcome(evaluator.evaluate('yes', { v: true }));
    expect(await stopped).toBe('slow: the rule took too long');
    await expect(slow).rejects.toMatchObject({ category: 'timeout' });
    expect(await waiting).toBe('yes: rules cannot be evaluated at the moment');
    expect(evaluator.ready).toBe(false);
    const asked = performance.now();
    expect(await outcome(evaluator.evaluate('yes', { v: true }))).toBe('yes: rules cannot be evaluated at the moment');
    expect(performance.now() - asked).toBeLessThan(500);
    // Not the fault of who asks; a value that is missing is.
    await expect(evaluator.evaluate('yes', { v: true })).rejects.toMatchObject({ category: 'system', retryable: true });
    await expect(evaluator.evaluate('no such rule', {})).rejects.not.toHaveProperty('category');
    limits.startMs = 30_000;
    await eventually(() => expect(evaluator.ready).toBe(true));
    expect(await evaluator.evaluate('yes', { v: true })).toBe(true);
  });

  it('refuses what is too much', async () => {
    const evaluator = await start([SLOW, YES], { threads: 1, questions: 2, waitingBytes: 50_000, ruleMs: 60_000, waitMs: 60_000 });
    const answers = [evaluator.evaluate('slow', SLOW_VALUES), evaluator.evaluate('yes', { v: true })];
    expect(await outcome(evaluator.evaluate('yes', { v: 'x'.repeat(50_000) }))).toBe('yes: too many rules are waiting');
    answers.push(evaluator.evaluate('yes', { v: true }));
    expect(await outcome(evaluator.evaluate('yes', { v: true }))).toBe('yes: too many rules are waiting');
    expect(await Promise.all(answers)).toEqual([true, true, true]);
  });

  it('gives no answer after the deadline, to a question that waits or one that has begun', async () => {
    const evaluator = await start([SLOW, YES], { threads: 1, ruleMs: 10_000, waitMs: 200 });
    expect(await outcome(evaluator.evaluate('yes', { v: true }, { deadline: performance.now() - 1 }))).toBe('yes: there is no time left');
    await expect(evaluator.evaluate('yes', { v: true }, { deadline: performance.now() - 1 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT', category: 'timeout' });
    const order: string[] = [];
    const ask = async (name: string, id: string, values: Record<string, unknown>, ms?: number) => {
      const answer = await outcome(evaluator.evaluate(id, values, ms === undefined ? {} : { deadline: performance.now() + ms }));
      order.push(name);
      return answer;
    };
    expect(await Promise.all([ask('begun', 'slow', SLOW_VALUES, 50), ask('usual', 'yes', { v: true }), ask('own', 'yes', { v: true }, 100), ask('later', 'yes', { v: true }, 1e6)]))
      .toEqual(['slow', 'yes', 'yes', 'yes'].map((id) => `${id}: waited too long to be evaluated`));
    expect(order.slice(0, 2)).toEqual(['begun', 'own']);
    // The thread was not stopped, and goes on when it has finished.
    expect(log).not.toHaveBeenCalled();
    await eventually(async () => expect(await outcome(evaluator.evaluate('yes', { v: true }))).toBe(true));
  });

  it('keeps the rules it was started with', async () => {
    const rules = [rule('allow', 'v == v'), rule('deny', 'v != v')];
    const evaluator = await start(rules, { threads: 1, threadBytes: 1 });
    rules.reverse();
    rules[0]!.expression = 'v == v';
    for (let i = 0; i < 4; i++) {
      expect([await evaluator.evaluate('allow', { v: 1 }), await evaluator.evaluate('deny', { v: 1 })]).toEqual([true, false]);
    }
  });

  it('answers everyone when it is closed, and nobody after that', async () => {
    const evaluator = await start([SLOW, YES]);
    const answers = [outcome(evaluator.evaluate('slow', SLOW_VALUES)), ...Array.from({ length: 5 }, () => outcome(evaluator.evaluate('slow', SLOW_VALUES)))];
    await evaluator.close();
    expect(await Promise.all(answers)).toEqual(Array(6).fill('slow: the evaluator was closed'));
    expect(evaluator.ready).toBe(false);
    expect(await outcome(evaluator.evaluate('yes', { v: true }))).toBe('yes: rules cannot be evaluated at the moment');
  });
});

describe('the module', () => {
  const module = readModule();

  it('asks for nothing but what the host has', () => {
    const names = [...new Set(WebAssembly.Module.imports(module).map((i) => `${i.module}.${i.name}`))].sort();
    expect(names).toEqual([
      'args_get', 'args_sizes_get', 'clock_time_get', 'environ_get', 'environ_sizes_get', 'fd_close', 'fd_fdstat_get', 'fd_fdstat_set_flags',
      'fd_prestat_dir_name', 'fd_prestat_get', 'fd_read', 'fd_seek', 'fd_write', 'path_open', 'poll_oneoff', 'proc_exit', 'random_get', 'sched_yield',
    ].map((name) => `wasi_snapshot_preview1.${name}`));
  });

  it('cannot have more than 128 MiB', () => {
    const { memory } = new WebAssembly.Instance(module, {
      wasi_snapshot_preview1: Object.fromEntries(WebAssembly.Module.imports(module).map((i) => [i.name, () => 0])),
    }).exports as { memory: WebAssembly.Memory };
    const pages = memory.buffer.byteLength / 65536;
    expect(() => memory.grow(2049 - pages)).toThrow(RangeError);
    expect(memory.grow(2048 - pages)).toBe(pages);
  });

  it('keeps its memory within bounds over many rules, with and without errors', () => {
    const evaluator = new RulesModule(module);
    evaluator.compile([{ expression: 'v.a == 1.0', variables: ['v'] }]);
    const facts = [`{"values":{"v":{"a":1.0,"text":"${'x'.repeat(5000)}"}}}`, '{"values":{"v":{}}}', '{'].map((t) => new TextEncoder().encode(t));
    const run = () => { for (let i = 0; i < 6000; i++) evaluator.evaluate(0, facts[i % 3]!); return evaluator.memoryBytes; };
    const before = run();
    expect(run()).toBeLessThanOrEqual(before * 1.5);
    expect(evaluator.evaluate(0, facts[0]!)).toEqual({ value: true });
    expect(evaluator.evaluate(1, facts[0]!).error).toBe('there is no such rule');
    expect(evaluator.evaluate(-1, facts[0]!).error).toBe('there is no such rule');
  });
});
