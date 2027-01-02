import { describe, expect, it } from 'vitest';
import { limitedTo } from '../object-sets.js';

describe('the total of a saved set', () => {
  it.each([
    [undefined, 5, 5], [undefined, null, null], [3, 5, 3], [30, 5, 5],
    // There are more than 10,000, so that a set with a smaller limit has just that many.
    [3, null, 3], [10_000, null, 10_000], [10_001, null, null],
  ])('with a limit of %s, of %s, is %s', (limit, total, expected) => {
    expect(limitedTo(limit, 0, 20).cut(total, true).totalCount).toBe(expected);
  });
});
