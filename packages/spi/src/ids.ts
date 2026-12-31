/**
 * New IDs: UUIDv7 (RFC 9562), a time in milliseconds and then random bits. Those of one process
 * come in order; those of several cannot meet, as 62 bits are random.
 */

let last = 0;
/** 12 bits after the time. They count within a millisecond. */
let count = 0;

export function newId(): string {
  const random = crypto.getRandomValues(new Uint32Array(3));
  const time = Date.now();
  if (time > last) {
    last = time;
    count = random[2]! & 0x7ff;
  } else if (++count > 0xfff) {
    // Also if the clock is set back.
    last += 1;
    count = 0;
  }
  const hex = (value: number, length: number): string => value.toString(16).padStart(length, '0');
  const [at, a, b] = [hex(last, 12), hex((random[0]! & 0x3fffffff) + 0x80000000, 8), hex(random[1]!, 8)];
  return `${at.slice(0, 8)}-${at.slice(8)}-7${hex(count, 3)}-${a.slice(0, 4)}-${a.slice(4)}${b}`;
}
