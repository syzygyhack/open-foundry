/**
 * Custom scalar type aliases used across the platform.
 */

/** ISO 8601 date-time string (e.g., "2026-02-06T14:30:00Z"). */
export type DateTime = string;

/** ISO 8601 duration string (e.g., "P30D", "PT1H30M"). */
export type Duration = string;

/** A day that there is, such as `2026-01-31`. */
export function isDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value) || value.startsWith('0000')) return false;
  const day = new Date(`${value}T00:00:00Z`);
  // JavaScript makes the 2nd of March of the 30th of February.
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(value);
}

/** A time with its zone, such as `2026-01-31T10:00:00Z` or `2026-01-31T10:00:00+01:00`. Without one it would depend on the server. */
export function isTime(value: unknown): value is DateTime {
  if (typeof value !== 'string') return false;
  const [, day, clock] = /^(\d{4}-\d\d-\d\d)T(\d\d:\d\d(?::\d\d(?:\.\d{1,9})?)?)(?:Z|[+-](?:0\d|1[0-5]):[0-5]\d)$/.exec(value) ?? [];
  return day !== undefined && isDay(day) && !clock!.startsWith('24') && !Number.isNaN(Date.parse(value));
}

/** A duration, such as `P1DT2H`. */
export function isDuration(value: unknown): value is Duration {
  return typeof value === 'string'
    && /^P(?=\d|T\d)(\d{1,4}Y)?(\d{1,6}M)?(\d{1,6}W)?(\d{1,6}D)?(T(?=\d)(\d{1,8}H)?(\d{1,8}M)?(\d{1,9}(\.\d{1,6})?S)?)?$/.test(value);
}

/** A place, as `{ lat: 51.5, lon: -0.13 }` in degrees. */
export function isPlace(value: unknown): value is { lat: number; lon: number } {
  if (typeof value !== 'object' || value === null || Object.keys(value).sort().join() !== 'lat,lon') return false;
  const { lat, lon } = value as Record<string, unknown>;
  return typeof lat === 'number' && Math.abs(lat) <= 90 && typeof lon === 'number' && Math.abs(lon) <= 180;
}

/** A URI with its scheme, such as `https://example.org`. */
export function isUri(value: unknown): value is string {
  return typeof value === 'string' && URL.canParse(value);
}

/** An exact number, for money, as text: `10.50`. At most 29 digits, and 9 after the point. It never goes through a number of JavaScript. */
export function isDecimal(value: unknown): value is string {
  return typeof value === 'string' && /^-?(0|[1-9]\d{0,28})(\.\d{1,9})?$/.test(value);
}

/** A Decimal as a whole number of billionths, to compare it and to calculate with it. */
export function billionths(decimal: string): bigint {
  const [whole = '', part = ''] = decimal.replace('-', '').split('.');
  const size = BigInt(whole + part.padEnd(9, '0'));
  return decimal.startsWith('-') ? -size : size;
}

/** The shortest way to write it, in which storage gives every Decimal back: `10.5` for `10.50`. */
export function decimalFrom(size: bigint): string {
  const digits = String(size < 0n ? -size : size).padStart(10, '0');
  const part = digits.slice(-9).replace(/0+$/, '');
  return `${size < 0n ? '-' : ''}${digits.slice(0, -9)}${part && `.${part}`}`;
}
