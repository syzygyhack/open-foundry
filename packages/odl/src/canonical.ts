/**
 * JSON with the keys of every object in order. PostgreSQL does not keep the order in
 * which they were written, so the same schema reads differently after it was stored.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (
    typeof v === 'object' && v !== null && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v
  ));
}
