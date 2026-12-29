import { describe, expect, it } from 'vitest';
import { FactsError, writeFacts } from '../facts.js';
import type { Shape } from '../facts.js';

const written = (value: unknown, shape: Shape = 'Any') => {
  const text = new TextDecoder().decode(writeFacts({ v: value }, { v: shape }, []));
  return /^\{"values":\{"v":(.*)\},"unknown":\[\]\}$/s.exec(text)![1];
};

describe('the values of a rule', () => {
  it.each<[unknown, Shape, string]>([
    [1, 'Int', '1'], [-0, 'Int', '0'], [2 ** 53 - 1, 'Int', '9007199254740991'], [2n ** 63n - 1n, 'Int', '9223372036854775807'], [-(2n ** 63n), 'Int', '-9223372036854775808'],
    [1, 'Any', '1.0'], [-0, 'Any', '-0.0'], [0.1, 'Any', '0.1'], [1e21, 'Any', '1e+21'], [1e-7, 'Any', '1e-7'], [2 ** 53, 'Any', '9007199254740992.0'],
    [[1, 2.5], 'Any', '[1.0,2.5]'], [[1, null], { list: 'Int' }, '[1,null]'], [new Array(2), 'Any', '[null,null]'],
    [{ a: 1, b: 1, c: undefined }, { fields: { a: 'Int' } }, '{"a":1,"b":1.0}'],
    [{ in: [{ n: 1 }] }, { fields: { in: { list: { fields: { n: 'Int' } } } } }, '{"in":[{"n":1}]}'],
    [null, 'Int', 'null'], [undefined, 'Any', 'null'], [new Date(0), 'Any', '"1970-01-01T00:00:00.000Z"'],
    ['"\\\u0000\n\u2028é👩‍⚕️', 'Any', JSON.stringify('"\\\u0000\n\u2028é👩‍⚕️')],
    [JSON.parse('{"__proto__": 1, "toString": 2}'), { fields: {} }, '{"__proto__":1.0,"toString":2.0}'],
  ])('writes case %#', (value, shape, text) => {
    expect(written(value, shape)).toBe(text);
  });

  const circle: Record<string, unknown> = {};
  circle['self'] = circle;
  it.each<[string, unknown, Shape]>([
    ['a part of a whole number', 1.5, 'Int'], ['a whole number that may have lost digits', 2 ** 53, 'Int'], ['the same below zero', -(2 ** 53), 'Int'],
    ['more than 64 bits', 2n ** 63n, 'Int'], ['a bigint for a Float', 1n, 'Any'],
    ['NaN', NaN, 'Any'], ['NaN as a whole number', NaN, 'Int'], ['infinity', -Infinity, 'Any'], ['a date that is none', new Date('x'), 'Any'],
    ['half a character', '\ud83d', 'Any'], ['half a character in a name', { '\ud83d': 1 }, 'Any'], ['a function', () => 1, 'Any'], ['a circle', circle, 'Any'],
    ['a Map', new Map([['status', 'x']]), 'Any'], ['a Set', new Set(['x']), 'Any'], ['a boxed value', new Boolean(false), 'Any'], ['bytes', new Uint8Array(2), 'Any'],
  ])('refuses %s', (_name, value, shape) => {
    expect(() => written(value, shape)).toThrow(FactsError);
    const inside: Shape = { list: { fields: { x: shape } } };
    expect(() => written([{ x: value }], inside)).toThrow(FactsError);
  });

  it('reads an object of a class, as the PostgreSQL driver gives for an interval', () => {
    class Interval { hours = 2; }
    expect(written(new Interval())).toBe('{"hours":2.0}');
    expect(() => writeFacts({}, {}, [['v', '\ud83d']])).toThrow('not valid Unicode');
  });

  it('needs a value for every variable, and passes on no other', () => {
    expect(() => writeFacts({}, { v: 'Any' }, [])).toThrow('there is no value for v');
    expect(() => writeFacts({}, { constructor: 'Any' } as never, [])).toThrow('there is no value for constructor');
    expect(new TextDecoder().decode(writeFacts({ v: true, w: 1n }, { v: 'Any' }, [['v', 'x']]))).toBe('{"values":{"v":true},"unknown":[["v","x"]]}');
  });

  it('stops before it writes more than it may', () => {
    const size = (value: unknown, limit: number) => writeFacts({ v: value }, { v: 'Int' }, [], limit).length;
    expect(size([1, 2, 3], 43)).toBe(43);
    expect(() => size([1, 2, 3], 42)).toThrow('the values are too large');
    const started = performance.now();
    const shared = 'x'.repeat(1000);
    for (const large of [Array(1_000_000).fill(shared), new Array(2 ** 32 - 1), { [shared.repeat(5000)]: 1 }, shared.repeat(5000)]) {
      expect(() => size(large, 1 << 20)).toThrow('the values are too large');
    }
    for (const path of [[shared], [], Array(1000).fill('')]) {
      expect(() => writeFacts({}, {}, Array(1_000_000).fill(path), 1 << 20)).toThrow('the values are too large');
    }
    expect(size('', 32)).toBe(32);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
