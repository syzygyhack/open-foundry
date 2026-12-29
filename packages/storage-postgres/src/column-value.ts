/**
 * A value as the driver has to be given it. Lists and objects are for JSONB columns, and
 * the driver would write a list as a PostgreSQL array. Dates it knows, and an interval
 * that it has read has a `toPostgres` of its own.
 */
export function columnValue(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || value instanceof Date) return value;
  if (typeof (value as { toPostgres?: unknown }).toPostgres === 'function') return value;
  return JSON.stringify(value);
}
