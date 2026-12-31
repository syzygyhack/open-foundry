import { afterEach, describe, expect, it, vi } from 'vitest';
import { newId } from '../ids.js';

const timeOf = (id: string): number => parseInt(id.replace('-', '').slice(0, 12), 16);

describe('newId', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('is a UUIDv7 of now', () => {
    const before = Date.now();
    const id = newId();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(timeOf(id)).toBeGreaterThanOrEqual(before);
    expect(timeOf(id)).toBeLessThanOrEqual(Date.now() + 1);
  });

  it('comes in order, also within a millisecond and when the clock is set back', () => {
    vi.useFakeTimers({ now: Date.now() + 1000 });
    const ids = Array.from({ length: 10_000 }, newId);
    vi.setSystemTime(Date.now() - 60_000);
    ids.push(newId());
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('is random where two processes would have the same time and count', () => {
    const tails = Array.from({ length: 10_000 }, () => newId().slice(19));
    expect(new Set(tails).size).toBe(tails.length);
    // Every bit but the two of the variant is sometimes 0 and sometimes 1.
    const bits = tails.map((tail) => BigInt(`0x${tail.replaceAll('-', '')}`));
    for (let bit = 0n; bit < 62n; bit += 1n) expect(new Set(bits.map((b) => (b >> bit) & 1n)).size, `bit ${bit}`).toBe(2);
  });
});
