// Zod-free query serialisation (task 227: the CLI's light client must not load zod).
/** Serializes a query value for `parseQueryString` (nested objects as `a[b]=…`, arrays as repeated keys). */
export function queryPairs(key: string, value: unknown): [string, string][] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value.flatMap((v) => queryPairs(key, v));
  if (typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => queryPairs(`${key}[${k}]`, v));
  }
  return [[key, String(value as string | number | boolean)]];
}
