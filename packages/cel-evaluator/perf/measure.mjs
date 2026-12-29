/**
 * Measures the rule evaluator against its limits. Run after `pnpm build`:
 *
 *   node perf/measure.mjs
 *
 * 500 rules like those of the NHS pack, and objects of about 1 KB. Times are in
 * milliseconds; 95th percentile unless it says otherwise.
 */
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { RuleEvaluator } from '../dist/index.js';
import { readModule, RulesModule } from '../dist/module.js';

const patient = { fields: { _version: 'Int', age: 'Int', currentWard: { fields: { capacity: 'Int' } } } };
const variables = { patient, ward: { fields: { capacity: 'Int' } }, params: 'Any', actor: 'Any', now: 'Any' };
const EXPRESSIONS = [
  "patient.status == 'ACTIVE'",
  "actor.hasRole('receptionist') || actor.hasRole('clinician') || actor.hasRole('nurse_in_charge')",
  '!has(patient.currentWard) || patient.currentWard.id != ward.id',
  '!(has(params.consent) && params.consent == false)',
  "ward.capacity > 0 && patient.age >= 0 && ward.status in ['OPEN', 'BUSY']",
];
const text = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(12);
const values = {
  patient: { _id: 'p', _version: 3, age: 41, status: 'ACTIVE', name: 'Ada', notes: text, currentWard: { id: 'w1', capacity: 20, status: 'OPEN' } },
  ward: { id: 'w2', capacity: 12, status: 'OPEN' },
  params: { reason: 'Observation', consent: true },
  actor: { id: 'u', type: 'user', roles: ['clinician', 'nurse'] },
  now: '2026-06-01T12:00:00.000Z',
};
const rules = Array.from({ length: 500 }, (_, i) => ({ id: `r${i}`, expression: `${EXPRESSIONS[i % 5]} && ${i} >= 0`, variables }));
const LOOP = { id: 'loop', expression: 'l.all(a, l.all(b, l.all(c, l.all(d, a + b + c + d > 0.0))))', variables: { l: 'Any' } };
// Few steps for CEL, and a long time for a thread: only the host can stop it.
const HANG = { id: 'hang', expression: "l.all(pattern, !'b'.matches(pattern))", variables: { l: 'Any' } };
const PATTERNS = { l: Array(5000).fill('(a{10}){100}') };
const ones = { l: Array(200).fill(1) };

const percentile = (list, p) => list.toSorted((a, b) => a - b)[Math.ceil(list.length * p) - 1];
const time = async (work) => { const start = performance.now(); await work(); return performance.now() - start; };
let missed = 0;
function report(what, value, limit, unit = 'ms') {
  const over = limit !== undefined && value > limit;
  if (over) missed++;
  console.log(`${over ? 'MISSED' : limit === undefined ? '      ' : 'ok    '} ${what}: ${value.toFixed(2)} ${unit}${limit === undefined ? '' : ` (limit ${limit})`}`);
}

let evaluator;
report('start with 500 rules', await time(async () => { evaluator = await RuleEvaluator.start(rules); }), 2000);
const ask = async (i, v = values) => { if (await evaluator.evaluate(`r${i % 500}`, v) !== true) throw new Error(`r${i % 500} is not true`); };
for (let i = 0; i < 2000; i++) await ask(i);

const alone = [];
for (let i = 0; i < 5000; i++) alone.push(await time(() => ask(i)));
report('one rule, nothing else going on', percentile(alone, 0.95), 1);

const large = { ...values, patient: { ...values.patient, notes: 'x'.repeat(100_000) } };
const slow = [];
for (let i = 0; i < 500; i++) slow.push(await time(() => ask(i, large)));
report('one rule, 100 KB', percentile(slow, 0.95));

// 200 actions a second, at random moments, each with 5 rules one after the other.
const loop = monitorEventLoopDelay({ resolution: 1 });
const loaded = [];
const actions = [];
loop.enable();
for (const end = performance.now() + 20_000; performance.now() < end;) {
  actions.push((async () => { for (let k = 0; k < 5; k++) loaded.push(await time(() => ask(loaded.length))); })());
  await sleep(-Math.log(1 - Math.random()) * 5);
}
await Promise.all(actions);
loop.disable();
report(`one rule at ${(actions.length / 20).toFixed(0)} actions a second`, percentile(loaded, 0.95), 5);
report('  delay of the gateway, 99th percentile', loop.percentile(99) / 1e6, 20);
await evaluator.close();

const many = await RuleEvaluator.start([LOOP]);
const steps = [];
for (let i = 0; i < 20; i++) steps.push(await time(() => many.evaluate('loop', ones).then(() => { throw new Error('not stopped'); }, (err) => { if (!/steps/.test(err.message)) throw err; })));
report('a rule stopped by its steps', percentile(steps, 0.95), 100);
await many.close();

for (const [threads, limit] of [[1, 100], [2, 2000]]) {
  const worst = [];
  for (let i = 0; i < 10; i++) {
    const hanging = await RuleEvaluator.start([...rules, HANG]);
    const stopped = Array.from({ length: threads }, () => hanging.evaluate('hang', PATTERNS).then(() => 'answered', (err) => err.message));
    const waited = await Promise.all(Array.from({ length: 20 }, (_, k) => time(() => hanging.evaluate(`r${k}`, values))));
    worst.push(Math.max(...waited));
    if ((await Promise.all(stopped)).some((m) => !/too long/.test(m))) throw new Error('not stopped');
    await hanging.close();
  }
  report(`${threads} of 2 threads hang: the others are answered after`, Math.max(...worst), limit);
}

const module = new RulesModule(readModule());
module.compile(rules.map((r) => ({ expression: r.expression, variables: Object.keys(variables) })));
const encoder = new TextEncoder();
const good = encoder.encode(JSON.stringify({ values }));
const bad = encoder.encode(JSON.stringify({ values: { ...values, patient: {}, ward: {}, actor: {}, params: null } }));
const run = (count) => { for (let i = 0; i < count; i++) module.evaluate(i % 500, i % 10 ? good : bad); return module.memoryBytes / 2 ** 20; };
const half = run(500_000);
const whole = run(500_000);
report('memory after a million rules', whole, 128, 'MB');
report('  growth in the second half', whole - half, 0, 'MB');

console.log(missed === 0 ? 'All limits hold.' : `${missed} missed.`);
process.exitCode = missed === 0 ? 0 : 1;
