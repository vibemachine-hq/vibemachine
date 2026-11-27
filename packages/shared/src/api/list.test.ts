import { describe, expect, it } from 'vitest';
import { filtersOf, listQuery, parseQueryString, queryPairs } from './list.js';
import { routes } from './routes.js';

describe('parseQueryString', () => {
  it('nests bracket keys, repeats plain keys, keeps plain values', () => {
    expect({ ...parseQueryString('a=1&a=2&b=x%20y&filter[status]=ready&filter[done_at][gte]=2026') }).toEqual({
      a: ['1', '2'],
      b: 'x y',
      filter: { status: 'ready', done_at: { gte: '2026' } },
    });
  });

  it('drops prototype keys and over-deep nesting; the result has no prototype', () => {
    const q = parseQueryString('__proto__=x&filter[__proto__][polluted]=1&a[b][c][d]=1&constructor=1');
    expect(Object.keys(q)).toEqual([]);
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(q)).toBeNull();
  });

  it('a nested key after a plain one replaces it (no mixing of strings and objects)', () => {
    expect({ ...parseQueryString('filter=x&filter[a]=1') }).toMatchObject({ filter: { a: '1' } });
  });
});

describe('queryPairs', () => {
  it('serializes nested objects in bracket form and round-trips through parseQueryString', () => {
    const pairs = queryPairs('filter', { status: 'ready', done_at: { gte: '2026-01-01' }, skip: undefined });
    expect(pairs).toEqual([
      ['filter[status]', 'ready'],
      ['filter[done_at][gte]', '2026-01-01'],
    ]);
    const qs = new URLSearchParams(pairs).toString();
    expect(JSON.parse(JSON.stringify(parseQueryString(qs)))).toEqual({
      filter: { status: 'ready', done_at: { gte: '2026-01-01' } },
    });
  });
});

describe('listQuery', () => {
  const Q = listQuery({ status: 'enum', title: 'string', n: 'number' });

  it('accepts known fields and their operators, rejects unknown fields and operators', () => {
    expect(Q.safeParse({ filter: { status: 'a,b', n: { gte: '1', lt: '3' } }, fields: 'a, b' }).data).toMatchObject({
      fields: ['a', 'b'],
    });
    expect(Q.safeParse({ filter: { nope: 'x' } }).success).toBe(false);
    expect(Q.safeParse({ filter: { status: { contains: 'x' } } }).success).toBe(false);
    expect(Q.safeParse({ filter: { title: { gte: 'x' } } }).success).toBe(false);
    expect(Q.safeParse({ limit: '0' }).success).toBe(false);
  });

  it('every list route uses the list conventions', () => {
    const lists = Object.values(routes).filter((r) => r.operationId.startsWith('list'));
    expect(lists.length).toBeGreaterThanOrEqual(13);
    for (const r of lists) expect(filtersOf(r), r.operationId).toBeDefined();
  });
});

describe('enum filters with allowed values (task 446)', () => {
  it('accepts listed values (comma lists, null, operators) and rejects typos with the allowed values', () => {
    const q = listQuery({ status: ['active', 'paused'], name: 'string' });
    expect(q.safeParse({ filter: { status: 'active' } }).success).toBe(true);
    expect(q.safeParse({ filter: { status: 'active,paused' } }).success).toBe(true);
    expect(q.safeParse({ filter: { status: { ne: 'null' } } }).success).toBe(true);
    const bad = q.safeParse({ filter: { status: 'actve' } });
    expect(bad.success).toBe(false);
    expect(JSON.stringify(bad.error?.issues)).toContain('expected one of active, paused');
    expect(q.safeParse({ filter: { status: { ne: 'bogus' } } }).success).toBe(false);
    expect(q.safeParse({ filter: { status: { contains: 'act' } } }).success).toBe(false);
    expect(filtersOf({ query: q })).toEqual({ status: 'enum', name: 'string' });
  });
});
