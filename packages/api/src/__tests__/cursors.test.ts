import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Cursors } from '../graphql/cursors.js';

describe('the cursors of a list', () => {
  const key = randomBytes(32);
  const list = ['t1', 'Patient', { name: { eq: 'x' }, status: { eq: 'y' } }, { name: 'ASC' }];
  const { seal, open } = new Cursors(key).of(...list);
  const place = '["Jo Bloggs","2026-01-31 10:00:00.123456+00","p-1"]';
  const refused = expect.objectContaining({ code: 'VALIDATION_ERROR', message: 'This cursor is not one of this list with this filter and order' });

  it('give back the place, at any gateway with the key', () => {
    expect(open(seal(place))).toBe(place);
    expect(new Cursors(Uint8Array.from(key)).of(...list).open(seal(place))).toBe(place);
    // However its filter is written.
    expect(new Cursors(key).of('t1', 'Patient', { status: { eq: 'y' }, name: { eq: 'x' } }, { name: 'ASC' }).open(seal(place))).toBe(place);
  });

  it('can be of a long value', () => {
    const long = JSON.stringify(['x'.repeat(100_000)]);
    expect(open(seal(long))).toBe(long);
  });

  it('tell nothing, not even how long a name is', () => {
    const cursor = seal(place);
    expect(Buffer.from(cursor, 'base64url').toString('latin1')).not.toMatch(/Bloggs|2026|p-1/);
    expect(seal(place)).not.toBe(cursor);
    expect(seal(place.replace('Jo Bloggs', 'Jo'))).toHaveLength(cursor.length);
  });

  it.each([
    ['tenant', ['t2', ...list.slice(1)]], ['type', ['t1', 'Ward', ...list.slice(2)]], ['filter', ['t1', 'Patient', { name: { eq: 'z' } }, list[3]]],
    ['order', [...list.slice(0, 3), { name: 'DESC' }]], ['order of the same fields', [...list.slice(0, 3), [{ field: 'b' }, { field: 'a' }]]], ['list without an order', [...list.slice(0, 3), null]],
  ])('are refused for another %s', (_what, other) => {
    expect(() => new Cursors(key).of(...other).open(seal(place))).toThrow(refused);
  });

  it('are refused if somebody made them up or changed them', () => {
    const cursor = seal(place);
    const changed = [...cursor].map((c, n) => (n === 50 ? (c === 'A' ? 'B' : 'A') : c)).join('');
    for (const wrong of ['', 'x', 'Y3Vyc29yOjE=', changed, cursor.slice(0, 30), 'A'.repeat(1_000_000), new Cursors(randomBytes(32)).of(...list).seal(place)]) expect(() => open(wrong), wrong.slice(0, 20)).toThrow(refused);
  });
});
