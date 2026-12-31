/**
 * Checks what a rule asks for against the types of the schema.
 *
 * CEL knows nothing of them, and would find out when the rule runs, or never: a text
 * that no object can have makes `!=` true for every one of them. Whatever cannot be
 * told is refused, and can be allowed once it can.
 */

import type { Tree } from '@openfoundry/cel-evaluator';
import type { Rule, RuleType } from '@openfoundry/engine';
import type { FieldDefinition, ParsedSchema } from '@openfoundry/odl';
import { isDay } from '@openfoundry/engine';

/** What is known of a value. */
export type Known =
  /** Something that has been reported already, or an element of an empty list. */
  | { is: 'anything' }
  /** Whatever JSON can hold: texts, Floats, yes or no, lists and groups, but no whole numbers, times or durations. */
  | { is: 'JSON' }
  /** PostgreSQL gives a stored one as text, so that nothing can be said about it but whether it is there. */
  | { is: 'point' }
  | { is: 'null' }
  /** Written in the rule: one of these. */
  | { is: 'text'; values: readonly string[] }
  /** Of ODL, or `timestamp` and `duration`, which the functions of that name give, or `number`: whole or not. */
  | { is: 'scalar'; name: string }
  | { is: 'enum'; name: string }
  | { is: 'object'; name: string; linked: boolean }
  /** An object of which only the ID is known. */
  | { is: 'reference'; name: string }
  | { is: 'group'; name: string; fields: Readonly<Record<string, RuleType>> }
  /** Of a list written in the rule, all that its elements can be. */
  | { is: 'list'; of: readonly Known[] };

const ANYTHING: Known = { is: 'anything' };
const JSON_VALUE: Known = { is: 'JSON' };
const scalar = (name: string): Known => ({ is: 'scalar', name });
const BOOLEAN = scalar('Boolean');

const PLAIN = ['String', 'ID', 'URI'];
/** What is text to CEL; a text written in the rule is, too. */
const TEXT = [...PLAIN, 'Date', 'DateTime', 'Duration', 'text'];
const NUMBERS = ['Int', 'Float', 'number'];
const CLOCK = ['getHours', 'getMinutes', 'getSeconds', 'getMilliseconds'];

interface Function { on?: readonly string[]; takes: readonly (readonly string[])[]; optional?: true; gives: string }

const onText: Function = { on: TEXT, takes: [TEXT], gives: 'Boolean' };
const calendar = (name: string): [string, Function] => (
  [name, { on: CLOCK.includes(name) ? ['timestamp', 'duration'] : ['timestamp'], takes: [TEXT], optional: true, gives: 'Int' }]
);

/** The functions that a rule can use, with what they take. One that is missing here can be added at any time. */
const FUNCTIONS = new Map<string, Function>([
  ['size', { takes: [[...TEXT, 'list']], gives: 'Int' }],
  ['contains', onText], ['startsWith', onText], ['endsWith', onText], ['matches', onText],
  ['int', { takes: [[...NUMBERS, ...PLAIN, 'text', 'timestamp']], gives: 'Int' }],
  ['decimal', { takes: [['String', 'text']], gives: 'Decimal' }],
  ['double', { takes: [[...NUMBERS, ...PLAIN, 'text']], gives: 'Float' }],
  ['string', { takes: [[...NUMBERS, ...TEXT, 'Boolean', 'enum', 'timestamp', 'duration']], gives: 'String' }],
  ['timestamp', { takes: [['DateTime', 'String', 'text', 'timestamp']], gives: 'timestamp' }],
  ['duration', { takes: [['Duration', 'String', 'text']], gives: 'duration' }],
  ['@not_strictly_false', { takes: [['Boolean']], gives: 'Boolean' }],
  ...['getFullYear', 'getMonth', 'getDate', 'getDayOfMonth', 'getDayOfWeek', 'getDayOfYear', ...CLOCK].map(calendar),
]);

const LOGIC = new Set(['_&&_', '_||_', '!_']);
const ORDER = new Set(['_<_', '_<=_', '_>_', '_>=_']);
/** What the arithmetic of CEL can do. A whole number and a Float do not go together. */
const SUMS: Readonly<Record<string, readonly (readonly [string, string, string])[]>> = {
  '_+_': [['timestamp', 'duration', 'timestamp'], ['duration', 'timestamp', 'timestamp'], ['duration', 'duration', 'duration'], ['Int', 'Int', 'Int'], ['Float', 'Float', 'Float']],
  '_-_': [['timestamp', 'duration', 'timestamp'], ['timestamp', 'timestamp', 'duration'], ['duration', 'duration', 'duration'], ['Int', 'Int', 'Int'], ['Float', 'Float', 'Float']],
  '_*_': [['Int', 'Int', 'Int'], ['Float', 'Float', 'Float']],
  '_/_': [['Int', 'Int', 'Int'], ['Float', 'Float', 'Float']],
  '_%_': [['Int', 'Int', 'Int']],
};

/** What is wrong with the rule, each thing once. */
export function checkRule(schema: ParsedSchema, rule: Rule, tree: Tree): string[] {
  const problems = new Set<string>();
  const checker = new Checker(schema, rule.types, (message) => { problems.add(message); });
  checker.mustBeBoolean(tree, checker.look(tree, new Map()));
  return [...problems];
}

/** What a path such as `patient.ward.name` leads to, which must begin with one of the names. */
export function lookAtPath(schema: ParsedSchema, names: Readonly<Record<string, RuleType>>, path: string, report: (message: string) => void): Known {
  const [first, ...rest] = path.split('.');
  const tree = rest.reduce<Tree>((of, name) => ({ kind: 'field', name, of }), { kind: 'name', name: first! });
  return new Checker(schema, names, report).look(tree, new Map());
}

/** The variables of the macros around an expression, which hide those of the rule. */
type Bound = ReadonlyMap<string, Known>;

class Checker {
  constructor(private readonly schema: ParsedSchema, private readonly names: Readonly<Record<string, RuleType>>, private readonly report: (message: string) => void) {}

  /** What an expression gives. Reports what is wrong in it. */
  look(node: Tree, bound: Bound): Known {
    switch (node.kind) {
      case 'name': return bound.get(node.name!) ?? this.variable(node.name!);
      case 'field': return this.field(this.look(node.of!, bound), node.name!, node.of!);
      case 'has':
        this.field(this.look(node.of!, bound), node.name!, node.of!);
        return BOOLEAN;
      // Only a path from a variable on is followed, so of what comes out of an expression no link is known.
      case 'call': return node.name === '_[_]' ? this.index(node.parts![0]!, node.parts![1]!, bound) : unlinked(this.call(node, bound));
      case 'list': return { is: 'list', of: (node.parts ?? []).map((part) => unlinked(this.look(part, bound))) };
      case 'loop': return unlinked(this.loop(node.loop!, bound));
      case 'text': return { is: 'text', values: [node.name ?? ''] };
      case 'whole': return scalar('Int');
      case 'float': return scalar('Float');
      case 'boolean': return BOOLEAN;
      case 'null': return { is: 'null' };
      default: return this.refuse('A rule can only have texts, numbers, true, false, null and lists written in it; no maps, bytes or unsigned numbers.');
    }
  }

  mustBeBoolean(node: Tree, known: Known): void {
    if (['anything', 'JSON'].includes(known.is) || isScalar(known, 'Boolean')) return;
    this.report(`This must be yes or no, and ${write(node)} is ${describe(known)}.`);
  }

  private refuse(message: string): Known {
    this.report(message);
    return ANYTHING;
  }

  private variable(name: string): Known {
    const type = Object.hasOwn(this.names, name) ? this.names[name]! : undefined;
    if (!type) return this.refuse(`"${name}" is no value.`);
    if ('fields' in type) return { is: 'group', name, fields: type.fields };
    const { params } = this.names;
    if (params && 'fields' in params && Object.hasOwn(params.fields, name) && !this.isObject(type.name)) {
      return this.refuse(`A parameter that is no object has one name: write params.${name} instead of ${name}.`);
    }
    if (type.reference && this.isObject(type.name)) return { is: 'reference', name: type.name };
    return this.ofType(type.name, type.isList, type.linked === true);
  }

  private isObject(name: string): boolean {
    return this.schema.objectTypes.some((t) => t.name === name);
  }

  private ofType(name: string, isList: boolean, linked: boolean): Known {
    if (isList) return { is: 'list', of: [this.ofType(name, false, linked)] };
    // Nothing says yet what a GeoPoint looks like.
    if (name === 'JSON') return JSON_VALUE;
    if (name === 'GeoPoint') return { is: 'point' };
    if (this.schema.enums.some((e) => e.name === name)) return { is: 'enum', name };
    if ([...this.schema.objectTypes, ...this.schema.linkTypes].some((t) => t.name === name)) return { is: 'object', name, linked };
    return scalar(name);
  }

  /** `node` is what the field is of. */
  private field(of: Known, name: string, node: Tree): Known {
    const path = write(node);
    switch (of.is) {
      case 'anything': return of;
      case 'JSON': return JSON_VALUE;
      case 'reference':
        return name === 'id' ? scalar('ID') : this.refuse(`${path} is a reference to a ${of.name}, and only the "id" of ${path} is known.`);
      case 'group': {
        const type = Object.hasOwn(of.fields, name) ? of.fields[name]! : undefined;
        if (!type || !('name' in type)) return this.refuse(of.name === 'params' ? `The action has no parameter "${name}".` : `The ${of.name} has no field "${name}".`);
        if (of.name === 'params' && this.isObject(type.name)) return this.refuse(`"${name}" is an object: write ${name}.id for its ID.`);
        return this.ofType(type.name, type.isList, false);
      }
      case 'object': {
        const field = [...this.schema.objectTypes, ...this.schema.linkTypes].find((t) => t.name === of.name)!.fields.find((f) => f.name === name);
        return field ? this.fieldOfObject(of, field, path) : this.refuse(`The type ${of.name} has no field "${name}".`);
      }
      default: return this.refuse(`${path} has no fields: it is ${describe(of)}.`);
    }
  }

  private fieldOfObject(of: Known & { is: 'object' }, field: FieldDefinition, path: string): Known {
    const { name, type } = field;
    const has = (kind: string): boolean => field.directives.some((d) => d.kind === kind);
    if (has('computed')) return this.refuse(`${path}.${name} is a count, which rules cannot read yet.`);
    if (has('link')) {
      if (type.isList) return this.refuse(`${path}.${name} is a list of links, which rules cannot read yet.`);
      if (!of.linked) return this.refuse(`${path}.${name} is a link, and links are only followed from a parameter of the action, written as a path such as patient.ward.`);
      return { is: 'object', name: type.name, linked: true };
    }
    if (this.isObject(type.name)) return { is: 'reference', name: type.name };
    return this.ofType(type.name, type.isList, false);
  }

  private call({ name = '', of, parts = [] }: Tree, bound: Bound): Known {
    const target = of && this.look(of, bound);
    const given = parts.map((part) => this.look(part, bound));
    const [a, b] = given as [Known, Known];
    const [left, right] = parts as [Tree, Tree];

    if (name === 'dyn') return a;
    if (LOGIC.has(name)) {
      parts.forEach((part, i) => this.mustBeBoolean(part, given[i]!));
      return BOOLEAN;
    }
    if (name === '_?_:_') {
      this.mustBeBoolean(parts[0]!, a);
      return this.either(b, given[2]!, `${write(parts[1]!)} and ${write(parts[2]!)}`);
    }
    if (name === '_==_' || name === '_!=_') {
      this.compare(a, b, left, right);
      return BOOLEAN;
    }
    if (name === '@in') {
      if (['object', 'reference', 'group'].includes(b.is)) return this.refuse(`${write(right)} is not a list. To ask whether it has a value for a field, write has(), such as has(patient.ward).`);
      if (b.is === 'list') for (const element of b.of) this.compare(a, element, left, right);
      else if (b.is === 'JSON' || b.is === 'anything') this.compare(a, b, left, right);
      else return this.refuse(`${write(right)} is not a list: it is ${describe(b)}.`);
      return BOOLEAN;
    }
    if (ORDER.has(name)) {
      this.order(a, b, left, right);
      return BOOLEAN;
    }
    if (Object.hasOwn(SUMS, name)) return this.sum(name, a, b, left, right);
    if (name === '-_') return isScalar(a, 'Int', 'Float') || ['anything', 'JSON'].includes(a.is) ? a : this.refuse(`${write(left)} is ${describe(a)}, which has no negative.`);
    if (name === 'hasRole') {
      if (!(target?.is === 'group' && target.name === 'actor')) return this.refuse('hasRole asks about roles, and only the actor has them: write actor.hasRole(...).');
      if (!fits(a, TEXT)) return this.refuse(`hasRole takes the name of a role, and ${write(left)} is ${describe(a)}.`);
      return BOOLEAN;
    }
    return this.apply(name, target, given, of, parts);
  }

  private apply(name: string, target: Known | undefined, given: readonly Known[], of: Tree | undefined, parts: readonly Tree[]): Known {
    const known = FUNCTIONS.get(name);
    if (!known) return this.refuse(`Rules cannot use ${/^\w+$/.test(name) ? `the function ${name}` : 'this operator'}.`);
    // `size(x)` and `x.size()` are the same.
    const [on, args, nodes] = known.on ? [target, given, parts] : [undefined, target ? [target, ...given] : given, of ? [of, ...parts] : parts];
    const wrong = (value: Known, node: Tree): Known => {
      const hint = name === 'timestamp' && isScalar(value, 'Date') ? ` Write timestamp(${write(node)} + 'T00:00:00Z').` : '';
      return this.refuse(`${name} cannot take ${write(node)}, which is ${describe(value)}.${hint}`);
    };
    if (known.on && !(on && fits(on, known.on))) return on ? wrong(on, of!) : this.refuse(`${name} is written after a value, such as params.text.${name}(...).`);
    for (const [i, value] of args.entries()) if (!fits(value, known.takes[i] ?? [])) return wrong(value, nodes[i]!);
    return scalar(known.gives);
  }

  private sum(name: string, a: Known, b: Known, left: Tree, right: Tree): Known {
    if (name === '_+_' && a.is === 'list' && b.is === 'list') return { is: 'list', of: [...a.of, ...b.of] };
    if (a.is === 'anything' || b.is === 'anything') return ANYTHING;
    if (a.is === 'JSON' || b.is === 'JSON') {
      const other = a.is === 'JSON' ? b : a;
      if (name === '_+_' && other.is === 'JSON') return JSON_VALUE;
      if (name === '_+_' && other.is === 'list') return { is: 'list', of: [...other.of, JSON_VALUE] };
      if (name === '_+_' && fits(other, TEXT)) return scalar('String');
      if (name !== '_%_' && (other.is === 'JSON' || isScalar(other, 'Float'))) return scalar('Float');
      return this.refuse(`${write(left)}, ${describe(a)}, and ${write(right)}, ${describe(b)}: numbers in JSON are Floats, so write 1.0 instead of 1, or int(), timestamp() or duration() around what is in JSON.`);
    }
    if (name === '_+_' && fits(a, TEXT) && fits(b, TEXT)) return scalar('String');
    const found = SUMS[name]!.find(([x, y]) => isScalar(a, x) && isScalar(b, y));
    if (found) return scalar(found[2]);
    if (isScalar(a, 'Decimal') || isScalar(b, 'Decimal')) return this.refuse(`${write(left)} and ${write(right)}: rules cannot calculate with a Decimal, only compare it.`);
    const numbers = isScalar(a, ...NUMBERS) && isScalar(b, ...NUMBERS);
    const times = [a, b].some((k) => isScalar(k, 'DateTime', 'Duration'));
    const hint = numbers && name === '_%_' ? 'only whole numbers have a remainder'
      : numbers ? 'whole numbers and Floats do not go together: write double() around the whole one, or 2.0 instead of 2'
      : times ? 'write timestamp() around a time and duration() around a duration' : 'they do not go together';
    return this.refuse(`${write(left)}, ${describe(a)}, and ${write(right)}, ${describe(b)}: ${hint}.`);
  }

  private index(of: Tree, at: Tree, bound: Bound): Known {
    const known = this.look(of, bound);
    const place = this.look(at, bound);
    if (known.is === 'anything' || known.is === 'JSON') return known;
    if (at.kind === 'text' && known.is !== 'list') return this.field(known, at.name ?? '', of);
    if (isScalar(place, 'Int') && known.is === 'list' && !at.name?.startsWith('-')) {
      const element = known.of.length > 0 ? known.of.reduce((a, b) => this.either(a, b, `The elements of ${write(of)}`)) : ANYTHING;
      // Links are looked up for paths, and a place that is worked out is not part of one.
      return at.kind === 'whole' ? element : unlinked(element);
    }
    if (known.is !== 'list' && !isObject(known)) return this.refuse(`${write(of)} is ${describe(known)}, and has no parts.`);
    return this.refuse(`What ${write(of)}[${write(at)}] is depends on a value, so it cannot be checked. Use a fixed name or number, or a macro such as exists().`);
  }

  private loop(loop: NonNullable<Tree['loop']>, bound: Bound): Known {
    const over = this.look(loop.over, bound);
    let element: Known = ANYTHING;
    if (over.is === 'list') element = over.of.length > 0 ? over.of.map(unlinked).reduce((a, b) => this.either(a, b, `The elements of ${write(loop.over)}`)) : ANYTHING;
    else if (over.is === 'JSON') element = JSON_VALUE;
    else if (over.is !== 'anything') this.report(`A rule can only go through a list, and ${write(loop.over)} is ${describe(over)}.`);
    const inside = new Map([...bound, ...loop.names.map((name) => [name, element] as const)]);
    const start = this.look(loop.start, bound);
    // What is kept is known once a step has been looked at. Problems count once.
    const step = this.look(loop.step, new Map([...inside, [loop.kept, start]]));
    const kept = start.is === 'list' && step.is === 'list' ? step : start;
    this.look(loop.while, new Map([...inside, [loop.kept, kept]]));
    return this.look(loop.gives, new Map([...bound, [loop.kept, kept]]));
  }

  /** What is known of a value that is one of two. `which` names them. */
  private either(a: Known, b: Known, which: string): Known {
    if (a.is === 'null') return b;
    if (b.is === 'null') return a;
    if (a.is === 'text' && b.is === 'text') return { is: 'text', values: [...a.values, ...b.values] };
    if (a.is === 'list' && b.is === 'list') return { is: 'list', of: [...a.of, ...b.of] };
    if (isObject(a) || isObject(b)) {
      if (a.is !== 'group' && b.is !== 'group' && 'name' in a && 'name' in b && a.name === b.name) return a.is === 'reference' ? a : unlinked(b);
    } else {
      if (a.is === 'anything' || b.is === 'anything') return ANYTHING;
      // With JSON, the type that is known holds: it allows less.
      const typed = a.is === 'JSON' ? b : b.is === 'JSON' ? a : undefined;
      if (typed?.is === 'list') return { is: 'list', of: [...typed.of, JSON_VALUE] };
      if (typed && isScalar(typed, 'Int', 'number')) return scalar('number');
      if (typed && !isScalar(typed, 'timestamp', 'duration', 'Decimal')) return typed.is === 'text' ? JSON_VALUE : typed;
      for (const [text, other] of [[a, b], [b, a]] as const) {
        if (text.is !== 'text') continue;
        const wrong = text.values.find((value) => !this.takes(other, value));
        if (wrong === undefined) return other;
        if (other.is === 'enum') return this.refuse(this.notOf(other.name, wrong, 'the other'));
      }
      if ('name' in a && 'name' in b) {
        if (a.is === b.is && a.name === b.name) return a;
        if (isScalar(a, ...NUMBERS) && isScalar(b, ...NUMBERS)) return scalar('number');
        if (isScalar(a, ...PLAIN) && isScalar(b, ...PLAIN)) return scalar('String');
      }
    }
    return this.refuse(`${which} are of different types, ${describe(a)} and ${describe(b)}, so the gateway cannot tell what comes out.`);
  }

  /** Whether two values can be equal at all. If they cannot, the answer never changes, and hides a mistake. */
  private compare(a: Known, b: Known, left: Tree, right: Tree): void {
    if (a.is === 'null' || b.is === 'null') return;
    for (const [known, node] of [[a, left], [b, right]] as const) {
      if (known.is === 'point') return this.report(`${write(node)} is a GeoPoint, which can only be compared with null.`);
    }
    if (isObject(a) || isObject(b)) {
      this.report(`${write(left)} and ${write(right)}: objects cannot be compared. For whether two are the same, compare ${isObject(a) && isObject(b) ? 'their' : 'its'} "id".`);
      return;
    }
    if (a.is === 'list' && ['list', 'JSON'].includes(b.is)) {
      for (const one of a.of) for (const other of b.is === 'list' ? b.of : [b]) this.compare(one, other, left, right);
      return;
    }
    if (a.is === 'JSON' && b.is === 'list') return this.compare(b, a, right, left);
    if (a.is === 'anything' || b.is === 'anything' || this.isTime(a, b, left, right) || this.isDecimal(a, b, left, right) || a.is === 'JSON' || b.is === 'JSON') return;
    for (const [text, other, at] of [[a, b, right], [b, a, left]] as const) {
      if (text.is !== 'text') continue;
      const wrong = text.values.find((value) => !this.takes(other, value));
      if (wrong === undefined) return;
      if (other.is === 'enum') this.report(this.notOf(other.name, wrong, write(at)));
      else if (isScalar(other, 'Date')) this.report(`"${wrong}" is not a Date, the type of ${write(at)}: write it as 2026-01-31.`);
      else break;
      return;
    }
    if (!sameKind(a, b)) this.report(`${write(left)}, ${describe(a)}, can never equal ${write(right)}, ${describe(b)}.`);
  }

  private order(a: Known, b: Known, left: Tree, right: Tree): void {
    if ([a, b].some((k) => k.is === 'enum')) this.report(`The values of an enum have no order, so ${write(left)} and ${write(right)} can only be compared with ==, != and in.`);
    else if (isObject(a) || isObject(b) || [a, b].some((k) => ['list', 'null', 'point'].includes(k.is) || isScalar(k, 'Boolean'))) this.notOrdered(a, b, left, right);
    else if (a.is !== 'anything' && b.is !== 'anything' && !this.isTime(a, b, left, right) && !this.isDecimal(a, b, left, right)) {
      const wrong = isScalar(a, 'Date') || isScalar(b, 'Date') ? [a, b].flatMap((k) => (k.is === 'text' ? k.values : [])).find((value) => !isDay(value)) : undefined;
      if (wrong !== undefined) this.report(`"${wrong}" is not a Date: write it as 2026-01-31.`);
      else if (a.is !== 'JSON' && b.is !== 'JSON' && !sameKind(a, b)) this.notOrdered(a, b, left, right);
    }
  }

  private notOrdered(a: Known, b: Known, left: Tree, right: Tree): void {
    this.report(`${write(left)}, ${describe(a)}, cannot be more or less than ${write(right)}, ${describe(b)}.`);
  }

  /** As texts, 10:00+01:00 comes after 09:30Z, and PT60M is not PT1H. Reports it. */
  private isTime(a: Known, b: Known, left: Tree, right: Tree): boolean {
    for (const [time, other, at] of [[a, b, right], [b, a, left]] as const) {
      if (time.is !== 'scalar' || !isScalar(time, 'timestamp', 'duration') || other.is !== 'JSON') continue;
      this.report(`JSON has no ${time.name}: write ${time.name}() around it, at ${write(at)}.`);
      return true;
    }
    for (const [type, name, word] of [['DateTime', 'timestamp', 'time'], ['Duration', 'duration', 'duration']] as const) {
      if (!isScalar(a, type) && !isScalar(b, type)) continue;
      const day = [[a, left], [b, right]] as const;
      const from = day.find(([k]) => isScalar(k, 'Date'));
      const how = from ? `A ${word} and a day cannot be compared as they are: write timestamp(${write(from[1])} + 'T00:00:00Z') and timestamp() around the other`
        : `The same ${word} can be written in several ways: write ${name}() around both`;
      this.report(`${write(left)} and ${write(right)}: ${how}.`);
      return true;
    }
    return false;
  }

  /** CEL asks the value on the left, and a number of its own knows no Decimal. Reports it, if it is in the way. */
  private isDecimal(a: Known, b: Known, left: Tree, right: Tree): boolean {
    const [first, second] = [isScalar(a, 'Decimal'), isScalar(b, 'Decimal')];
    if (!first && !second) return false;
    const [other, at] = first ? [b, right] : [a, left];
    if (isScalar(other, ...NUMBERS)) {
      if (second) this.report(`${write(left)} and ${write(right)}: write the Decimal first, such as amount > 10.`);
      return true;
    }
    if (other.is !== 'JSON' && !fits(other, ['Decimal', 'String', 'text'])) return false;
    if (!isScalar(other, 'Decimal')) this.report(`${write(left)} and ${write(right)}: a Decimal is compared with a number or another Decimal. Write decimal(${write(at)}).`);
    return true;
  }

  private notOf(name: string, wrong: string, at: string): string {
    return `"${wrong}" is not a value of ${name}, the type of ${at}. It has: ${this.valuesOf(name).join(', ')}.`;
  }

  private valuesOf(name: string): string[] {
    return this.schema.enums.find((e) => e.name === name)!.values.map((v) => v.name);
  }

  private takes(known: Known, value: string): boolean {
    if (known.is === 'text') return true;
    if (known.is === 'enum') return this.valuesOf(known.name).includes(value);
    return isScalar(known, ...PLAIN) || (isScalar(known, 'Date') && isDay(value));
  }
}

const isObject = (known: Known): boolean => ['object', 'reference', 'group'].includes(known.is);

function isScalar(known: Known, ...names: string[]): boolean {
  return known.is === 'scalar' && names.includes(known.name);
}

/** Whether a value is one of these: scalars by their name, all others by their kind. */
const fits = (known: Known, kinds: readonly string[]): boolean => known.is === 'anything'
  || (known.is === 'JSON' && kinds.some((kind) => !['timestamp', 'duration'].includes(kind)))
  || kinds.includes(known.is === 'scalar' ? known.name : known.is);

/** Whether two values, of which neither is null, can be equal. */
function sameKind(a: Known, b: Known): boolean {
  const family = (k: Known): string => {
    if (isScalar(k, ...NUMBERS)) return 'number';
    if (k.is === 'text' || isScalar(k, ...PLAIN)) return 'text';
    return k.is === 'scalar' || k.is === 'enum' ? `${k.is} ${k.name}` : k.is;
  };
  const [x, y] = [family(a), family(b)];
  // A day that is a text, such as a parameter, may be written as one.
  const day = (one: Known, other: string): boolean => isScalar(one, 'Date') && other === 'text';
  return x === y || day(a, y) || day(b, x);
}

function unlinked(known: Known): Known {
  if (known.is === 'list') return { is: 'list', of: known.of.map(unlinked) };
  return known.is === 'object' ? { ...known, linked: false } : known;
}

export function describe(known: Known): string {
  switch (known.is) {
    case 'text': case 'list': return `a ${known.is}`;
    case 'JSON': return 'JSON';
    case 'point': return 'a GeoPoint';
    case 'object': case 'reference': case 'group': return 'an object';
    case 'scalar': case 'enum': return `${/^[AEIO]/.test(known.name) ? 'an' : 'a'} ${known.name}`;
    default: return known.is;
  }
}

/** Close enough to what the author wrote to find it. */
function write(node: Tree): string {
  const list = (nodes: readonly Tree[] = []): string => nodes.map(write).join(', ');
  switch (node.kind) {
    case 'name': return node.name!;
    case 'field': return `${write(node.of!)}.${node.name!}`;
    case 'text': return `'${node.name ?? ''}'`;
    case 'whole': return node.name!;
    case 'null': return 'null';
    case 'list': return `[${list(node.parts)}]`;
    case 'loop': return `the result of a macro over ${write(node.loop!.over)}`;
    case 'call': {
      if (node.name === 'dyn') return write(node.parts![0]!);
      if (node.name === '_[_]') return `${write(node.parts![0]!)}[${write(node.parts![1]!)}]`;
      if (/^\w+$/.test(node.name!)) return `${node.of ? `${write(node.of)}.` : ''}${node.name!}(${list(node.parts)})`;
      return 'the expression';
    }
    default: return 'the expression';
  }
}
