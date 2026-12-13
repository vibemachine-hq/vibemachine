/**
 * List conventions on the master (SPEC §17.21): uniform filters, keyset pagination with opaque cursors and default
 * page sizes per caller. Lists are small enough per project to be filtered and paged in memory over a stable sort;
 * the activity log pages in the database (`cursor` = event seq).
 */
import { filterOpsOf, LIST_LIMITS, suggestNames, type FilterInput, type FilterKind } from '@vibem/shared';
import type { Principal } from '../auth/routes.js';
import { HttpError } from '../errors.js';

export type SortValue = string | number;

export interface ListSpec<T> {
  /** Filterable fields and their kind (must match the route's query schema). */
  filters?: Readonly<Record<string, FilterKind>>;
  /** Sort key of an item; must be unique per item (end with the id) so the order is total and stable. */
  sort: (item: T) => SortValue[];
  /** Default `asc`. */
  order?: 'asc' | 'desc';
}

export interface ListQueryInput {
  limit?: number | undefined;
  cursor?: string | undefined;
  filter?: Readonly<Record<string, FilterInput | undefined>> | undefined;
}

export interface Page<T> {
  items: T[];
  next_cursor: string | null;
}

/** Page size when `?limit=` is absent: smaller for agent scopes (run and controller tokens). */
export function defaultLimit(principal: Principal | null): number {
  const kind = principal?.grant.kind;
  return kind === 'run' || kind === 'controller' ? LIST_LIMITS.agent : LIST_LIMITS.default;
}

export function encodeCursor(key: SortValue[]): string {
  return Buffer.from(JSON.stringify(key)).toString('base64url');
}

export function decodeCursor(cursor: string, arity?: number): SortValue[] {
  try {
    const key: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      Array.isArray(key) &&
      key.length > 0 &&
      (arity === undefined || key.length === arity) &&
      key.every((v) => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)))
    ) {
      return key as SortValue[];
    }
  } catch {
    // fall through
  }
  throw new HttpError(400, 'validation_failed', 'invalid cursor', [
    { path: 'query.cursor', message: 'not a cursor of this list' },
  ]);
}

function compareKeys(a: SortValue[], b: SortValue[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (typeof x === 'number' && typeof y === 'number') return x - y;
    return String(x) < String(y) ? -1 : 1;
  }
  return 0;
}

function bad(field: string, op: string, message: string): HttpError {
  return new HttpError(400, 'validation_failed', `invalid filter on ${field}`, [
    { path: `query.filter.${field}.${op}`, message },
  ]);
}

function parseNumber(field: string, op: string, raw: string): number {
  const n = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(n)) throw bad(field, op, 'expected a number');
  return n;
}

function parseTime(field: string, op: string, raw: string): number {
  const t = Date.parse(raw);
  if (Number.isNaN(t)) throw bad(field, op, 'expected an ISO-8601 timestamp');
  return t;
}

function parseBool(field: string, op: string, raw: string): boolean {
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw bad(field, op, 'expected true or false');
}

/** Builds a predicate for one filter field; values are validated up front (400 on garbage). */
function predicate(field: string, kind: FilterKind, input: FilterInput): (item: Record<string, unknown>) => boolean {
  const conds = Object.entries(typeof input === 'string' ? { eq: input } : input).filter(
    (e): e is [string, string] => e[1] !== undefined,
  );
  const allowed = filterOpsOf(kind);
  const tests = conds.map(([op, raw]): ((v: unknown) => boolean) => {
    if (!(allowed as readonly string[]).includes(op)) throw bad(field, op, `operator not supported for ${kind}`);
    if (op === 'contains') {
      const needle = raw.toLowerCase();
      return (v) => typeof v === 'string' && v.toLowerCase().includes(needle);
    }
    if (op === 'eq' || op === 'ne') {
      const values = raw.split(',');
      const wantsNull = values.includes('null');
      const norm = (v: string): unknown =>
        kind === 'number'
          ? parseNumber(field, op, v)
          : kind === 'time'
            ? parseTime(field, op, v)
            : kind === 'boolean'
              ? parseBool(field, op, v)
              : v;
      const wanted = values.filter((v) => v !== 'null' || kind === 'string' || kind === 'array').map(norm);
      const one = (v: unknown): boolean => {
        if (v === null || v === undefined) return wantsNull;
        const x = kind === 'time' && typeof v === 'string' ? Date.parse(v) : v;
        return wanted.includes(x);
      };
      const hit = (v: unknown) => (kind === 'array' ? Array.isArray(v) && v.some(one) : one(v));
      return op === 'eq' ? hit : (v) => !hit(v);
    }
    const bound = kind === 'time' ? parseTime(field, op, raw) : parseNumber(field, op, raw);
    return (v) => {
      if (v === null || v === undefined) return false;
      const x = kind === 'time' ? Date.parse(String(v)) : Number(v);
      if (Number.isNaN(x)) return false;
      return op === 'gt' ? x > bound : op === 'gte' ? x >= bound : op === 'lt' ? x < bound : x <= bound;
    };
  });
  return (item) => tests.every((t) => t(item[field]));
}

/** Applies `filter[…]` to items (fields not in `spec.filters` were already rejected by the query schema). */
export function filterItems<T>(items: T[], filters: ListSpec<T>['filters'], query: ListQueryInput): T[] {
  const entries = Object.entries(query.filter ?? {}).filter((e): e is [string, FilterInput] => e[1] !== undefined);
  if (entries.length === 0) return items;
  const preds = entries.map(([field, input]) => {
    const kind = filters?.[field];
    if (!kind) throw bad(field, 'eq', 'field is not filterable');
    return predicate(field, kind, input);
  });
  return items.filter((item) => preds.every((p) => p(item as Record<string, unknown>)));
}

/** Filters, sorts and pages a complete in-memory list. */
export function pageList<T>(
  items: T[],
  query: ListQueryInput,
  principal: Principal | null,
  spec: ListSpec<T>,
): Page<T> {
  const dir = spec.order === 'desc' ? -1 : 1;
  const keyed = filterItems(items, spec.filters, query)
    .map((item) => ({ item, key: spec.sort(item) }))
    .sort((a, b) => dir * compareKeys(a.key, b.key));
  const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor, keyed[0]?.key.length);
  const rest = after ? keyed.filter((k) => dir * compareKeys(k.key, after) > 0) : keyed;
  const limit = query.limit ?? defaultLimit(principal);
  const page = rest.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map((k) => k.item),
    next_cursor: rest.length > limit && last ? encodeCursor(last.key) : null,
  };
}

/**
 * Keeps only `fields` of each item (`?fields=`); a field the item schema does not have → 400 naming the closest
 * fields and every valid one (VM-1768: agents guessed `task_key`, `duration`, `lane`).
 */
export function projectFields(items: unknown[], fields: string[], known: ReadonlySet<string> | undefined): unknown[] {
  const unknown = known ? fields.filter((f) => !known.has(f)) : [];
  if (unknown.length > 0 && known) {
    const valid = [...known].sort();
    const named = unknown.map((f) => {
      const near = suggestNames(f, valid);
      return near.length > 0 ? `${f} (did you mean ${near.join(', ')}?)` : f;
    });
    throw new HttpError(400, 'validation_failed', `unknown field in fields: ${named.join(', ')}`, [
      { path: 'query.fields', message: `unknown field(s): ${named.join(', ')}; valid fields: ${valid.join(', ')}` },
    ]);
  }
  return items.map((item) =>
    Object.fromEntries(
      fields
        .filter((f) => item !== null && typeof item === 'object' && f in item)
        .map((f) => [f, (item as Record<string, unknown>)[f]]),
    ),
  );
}
