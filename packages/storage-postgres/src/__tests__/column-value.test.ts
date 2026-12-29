import { expect, it } from 'vitest';
import { columnValue } from '../column-value.js';

it('gives the driver text for lists and objects, and leaves what it knows', () => {
  const day = new Date(0);
  const interval = { days: 1, toPostgres: () => '1 day' };
  expect([[], ['a'], { a: 1 }].map(columnValue)).toEqual(['[]', '["a"]', '{"a":1}']);
  for (const value of [day, interval, 'a', 0, false, null, undefined]) expect(columnValue(value)).toBe(value);
});
