/**
 * List conventions (SPEC §17.21, API.md "Lists"): every collection endpoint takes `?limit=&cursor=` and returns
 * `{items, next_cursor}` (keyset pagination over a stable sort, so inserts never shift a page), uniform filters
 * `?filter[<field>]=<v>` / `?filter[<field>][<op>]=<v>`, and `?fields=a,b` projection for compact agent output.
 */
import { z } from 'zod';

export const LIST_LIMITS = {
  /** Default page size for the owner. */
  default: 100,
  /** Default page size for agent scopes (run and controller tokens): agents read compact pages. */
  agent: 25,
  max: 500,
} as const;

/**
 * What a filterable field holds, which decides the operators it accepts:
 * `string`/`enum`: eq, ne, contains (case-insensitive substring; `enum` has no contains); `number`/`time`: eq, ne, gt,
 * gte, lt, lte (`time` compares ISO-8601 timestamps); `array`: eq (any element equals), ne (no element equals);
 * `boolean`: eq, ne. `null` matches a null value for eq/ne. A comma-separated eq value matches any of the values.
 */
export type FilterKind = 'string' | 'enum' | 'number' | 'time' | 'array' | 'boolean';
export const FILTER_OPS = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'contains'] as const;
export type FilterOp = (typeof FILTER_OPS)[number];

const OPS_BY_KIND: Record<FilterKind, readonly FilterOp[]> = {
  string: ['eq', 'ne', 'contains'],
  enum: ['eq', 'ne'],
  number: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte'],
  time: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte'],
  array: ['eq', 'ne'],
  boolean: ['eq', 'ne'],
};

export const filterOpsOf = (kind: FilterKind): readonly FilterOp[] => OPS_BY_KIND[kind];

const FilterText = z.string().max(500);

function filterValue(kind: FilterKind) {
  const ops = Object.fromEntries(OPS_BY_KIND[kind].map((op) => [op, FilterText.optional()]));
  return z.union([FilterText, z.strictObject(ops)]);
}

/** Field names in `?fields=` (comma list); unknown names are rejected by the master with 400. */
export const FieldList = z
  .string()
  .max(1000)
  .transform((s) =>
    s
      .split(',')
      .map((f) => f.trim())
      .filter(Boolean),
  )
  .pipe(
    z
      .array(z.string().regex(/^[a-z][a-z0-9_]*$/, 'invalid field name'))
      .min(1)
      .max(50),
  );

/** Opaque page cursor (from `next_cursor`). */
export const Cursor = z.string().min(1).max(512);

/** The list parameters every collection endpoint shares. */
export const ListParams = {
  limit: z.coerce.number().int().min(1).max(LIST_LIMITS.max).optional(),
  cursor: Cursor.optional(),
  fields: FieldList.optional(),
} as const;

/**
 * Query schema of a list endpoint: the shared list parameters, `filter` restricted to `filters` (unknown field or
 * operator → 400), plus endpoint-specific shorthands in `extra`.
 */
export function listQuery<F extends Record<string, FilterKind>, E extends z.ZodRawShape = Record<never, never>>(
  filters: F,
  extra?: E,
) {
  const filterShape = Object.fromEntries(Object.entries(filters).map(([f, k]) => [f, filterValue(k).optional()]));
  const schema = z.object({
    ...(extra ?? ({} as E)),
    ...ListParams,
    filter: z.strictObject(filterShape as { [K in keyof F]: z.ZodOptional<ReturnType<typeof filterValue>> }).optional(),
  });
  listFilters.set(schema, filters);
  return schema;
}

const listFilters = new WeakMap<object, Readonly<Record<string, FilterKind>>>();

/** The filterable fields of a list route (from its `listQuery` schema); undefined for other routes. */
export function filtersOf(route: object): Readonly<Record<string, FilterKind>> | undefined {
  const query = (route as { query?: object }).query;
  return query ? listFilters.get(query) : undefined;
}

/** A parsed filter value: a plain string means `eq`. */
export type FilterInput = string | Partial<Record<FilterOp, string>>;

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const NESTED_KEY = /^([A-Za-z_][A-Za-z0-9_]*)((?:\[[A-Za-z0-9_]+\])+)$/;

type QueryObject = Record<string, unknown>;

/**
 * Parses a query string with bracket nesting: `filter[status]=ready&filter[done_at][gte]=…` →
 * `{filter: {status: 'ready', done_at: {gte: '…'}}}`. Repeated plain keys become arrays (as before); a repeated
 * nested key keeps its last value. Prototype keys are dropped.
 */
export function parseQueryString(qs: string): QueryObject {
  const out: QueryObject = Object.create(null) as QueryObject;
  for (const [key, value] of new URLSearchParams(qs)) {
    const m = NESTED_KEY.exec(key);
    if (!m) {
      if (UNSAFE_KEYS.has(key)) continue;
      const prev = out[key];
      out[key] = prev === undefined ? value : Array.isArray(prev) ? [...(prev as string[]), value] : [prev, value];
      continue;
    }
    const path = [m[1] as string, ...[...(m[2] as string).matchAll(/\[([A-Za-z0-9_]+)\]/g)].map((x) => x[1] as string)];
    if (path.some((p) => UNSAFE_KEYS.has(p)) || path.length > 3) continue;
    let node = out;
    for (const part of path.slice(0, -1)) {
      const next = node[part];
      if (typeof next !== 'object' || next === null || Array.isArray(next)) {
        node[part] = Object.create(null) as QueryObject;
      }
      node = node[part] as QueryObject;
    }
    node[path.at(-1) as string] = value;
  }
  return out;
}

/** Serializes a query value for `parseQueryString` (nested objects as `a[b]=…`, arrays as repeated keys). */
export function queryPairs(key: string, value: unknown): [string, string][] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value.flatMap((v) => queryPairs(key, v));
  if (typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => queryPairs(`${key}[${k}]`, v));
  }
  return [[key, String(value as string | number | boolean)]];
}
