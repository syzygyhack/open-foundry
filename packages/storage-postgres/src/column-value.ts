import type { CustomTypesConfig } from 'pg';
import { types } from 'pg';

/**
 * A value as the driver has to be given it. Lists and objects are for JSONB columns, and
 * the driver would write a list as a PostgreSQL array.
 */
export function columnValue(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || value instanceof Date) return value;
  return JSON.stringify(value);
}

const AS_TEXT = new Map<number, (text: string) => string>([
  // A day. The driver makes midnight of it where the server is, which can be the day before in UTC.
  [1082, (text) => text],
  // An exact number, which the database gives with all the zeros that its column has room for.
  [1700, (text) => (text.includes('.') ? text.replace(/\.?0+$/, '') : text)],
]);
export const columnTypes: CustomTypesConfig = {
  getTypeParser: ((oid: number, format?: 'text' | 'binary') => AS_TEXT.get(oid) ?? types.getTypeParser(oid, format as 'text')) as CustomTypesConfig['getTypeParser'],
};

/** Of the driver, which leaves out what is zero. */
interface Interval { years?: number; months?: number; days?: number; hours?: number; minutes?: number; seconds?: number; milliseconds?: number; toPostgres: unknown }

/** A value of a column in the form in which the API takes it: a time such as `2026-01-31T10:00:00.000Z`, a duration such as `P1DT2H`. */
export function fromColumn(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value;
  if (value instanceof Date) return value.toISOString();
  return typeof (value as Interval).toPostgres === 'function' ? durationText(value as Interval) : value;
}

function durationText({ years, months, days, hours, minutes, seconds = 0, milliseconds = 0 }: Interval): string {
  const part = (n: number | undefined, letter: string): string => (n ? `${n}${letter}` : '');
  const time = part(hours, 'H') + part(minutes, 'M') + part(Number((seconds + milliseconds / 1000).toFixed(6)), 'S');
  const day = part(years, 'Y') + part(months, 'M') + part(days, 'D');
  return day || time ? `P${day}${time && `T${time}`}` : 'PT0S';
}
