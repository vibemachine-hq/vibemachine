import type { Memory } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { sortRows } from '../../ui/sort.js';
import {
  kindSelectValue,
  kindsOfSelect,
  ALL_KINDS,
  allKinds,
  DEFAULT_KINDS,
  formOf,
  hiddenKinds,
  listedKinds,
  memoryListKey,
  memoryListQuery,
  memorySortColumns,
  memorySortFallback,
  memorySortFields,
  parseMemoryFilter,
  parseTags,
  patchOf,
  toggleKind,
} from './model.js';

const m = {
  id: 'M1',
  version: 2,
  kind: 'decision',
  title: 'Use SQLite',
  body: 'Because.',
  tags: ['db', 'storage'],
  task_ids: [],
  source: 'owner',
  superseded_by: null,
} as unknown as Memory;

describe('memory model (task 69)', () => {
  it('URL filters and the list query', () => {
    const f = parseMemoryFilter(new URLSearchParams('kinds=fact&q=%20sqlite%20&superseded=1&stale=1'));
    expect(f).toEqual({ kinds: ['fact'], chosen: true, q: ' sqlite ', superseded: true, stale: true, review: false });
    expect(memoryListQuery(f, 'c')).toEqual({
      limit: 50,
      filter: { kind: 'fact' },
      q: 'sqlite',
      include_superseded: true,
      include_stale: true,
      cursor: 'c',
    });
    // An older single-kind link still works; unknown kinds are dropped.
    expect(parseMemoryFilter(new URLSearchParams('kind=run_summary')).kinds).toEqual(['run_summary']);
    expect(parseMemoryFilter(new URLSearchParams('kinds=bogus,note')).kinds).toEqual(['note']);
  });

  it('the review filter lists only facts due for review, whatever the other filters say (VM-1764)', () => {
    const f = parseMemoryFilter(new URLSearchParams('review=1&kinds=decision,note&q=x&stale=1'));
    expect(f.review).toBe(true);
    expect(listedKinds(f)).toEqual(['fact']);
    expect(memoryListQuery(f)).toEqual({ limit: 50, review: true });
    expect(memoryListQuery(f, 'c')).toEqual({ limit: 50, review: true, cursor: 'c' });
    expect(memoryListKey('p', f)).not.toEqual(memoryListKey('p', parseMemoryFilter(new URLSearchParams('kinds=fact'))));
  });

  it('opens with the state, decisions and facts; a search covers every kind (VM-1018)', () => {
    const plain = parseMemoryFilter(new URLSearchParams());
    expect(plain).toMatchObject({ kinds: [...DEFAULT_KINDS], chosen: false });
    // The state is the pinned row: the list asks for decisions and facts.
    expect(memoryListQuery(plain)).toEqual({ limit: 50, filter: { kind: 'decision,fact' } });
    expect(hiddenKinds(plain)).toEqual(['run_summary', 'note']);
    const search = parseMemoryFilter(new URLSearchParams('q=vat'));
    expect(search.kinds).toEqual([...ALL_KINDS]);
    expect(memoryListQuery(search)).toEqual({
      limit: 50,
      filter: { kind: 'decision,fact,run_summary,note' },
      q: 'vat',
    });
    // State alone lists its history.
    expect(listedKinds(parseMemoryFilter(new URLSearchParams('kinds=state')))).toEqual(['state']);
  });

  it('chips toggle kinds in the URL; the defaults and empty go back to no parameter', () => {
    const plain = parseMemoryFilter(new URLSearchParams());
    expect(toggleKind(plain, 'run_summary')).toBe('state,decision,fact,run_summary');
    expect(toggleKind(plain, 'fact')).toBe('state,decision');
    const one = parseMemoryFilter(new URLSearchParams('kinds=note'));
    expect(toggleKind(one, 'note')).toBeNull();
    const back = parseMemoryFilter(new URLSearchParams('kinds=state,decision,fact,note'));
    expect(toggleKind(back, 'note')).toBeNull();
    // While searching the defaults are a real choice (no parameter = every kind).
    const searching = parseMemoryFilter(new URLSearchParams('q=x&kinds=state,decision,fact,note'));
    expect(toggleKind(searching, 'note')).toBe('state,decision,fact');
    expect(allKinds(plain)).toBe('state,decision,fact,run_summary,note');
    expect(allKinds(parseMemoryFilter(new URLSearchParams('kinds=' + ALL_KINDS.join(','))))).toBeNull();
  });

  it('tags parse lower-cased and de-duplicated', () => {
    expect(parseTags(' API, auth ,api,, ')).toEqual(['api', 'auth']);
  });

  it('an edit patches only changed fields', () => {
    const f = formOf(m);
    expect(f).toEqual({ kind: 'decision', title: 'Use SQLite', body: 'Because.', tags: 'db, storage' });
    expect(patchOf(m, f)).toEqual({});
    expect(patchOf(m, { ...f, title: ' Use SQLite (WAL) ', tags: 'db' })).toEqual({
      title: 'Use SQLite (WAL)',
      tags: ['db'],
    });
    expect(formOf({ ...m, kind: 'run_summary' } as Memory).kind).toBe('decision');
  });
});

describe('memory sort (VM-1129)', () => {
  const e = (id: string, title: string, kind: string, created_at: string) =>
    ({ ...m, id, title, kind, created_at }) as unknown as Memory;
  const list = [
    e('a', 'beta', 'fact', '2026-12-01T00:00:00Z'),
    e('b', 'Alpha', 'decision', '2026-12-03T00:00:00Z'),
    e('c', 'gamma', 'note', '2026-12-02T00:00:00Z'),
  ];
  it('newest first by default; a search keeps the best match unless a field is picked', () => {
    expect(memorySortFallback('')).toEqual({ key: 'time', dir: 'desc' });
    expect(memorySortFallback(' q ')).toEqual({ key: 'match', dir: 'asc' });
    expect(memorySortFields('').map((f) => f.k)).toEqual(['time', 'title', 'kind']);
    expect(memorySortFields('x')[0]!.k).toBe('match');
    const ids = (s: { key: string; dir: 'asc' | 'desc' }, q = '') =>
      sortRows(list, s, memorySortColumns(list, q)).map((x) => x.id);
    expect(ids({ key: 'time', dir: 'desc' })).toEqual(['b', 'c', 'a']);
    expect(ids({ key: 'title', dir: 'asc' })).toEqual(['b', 'a', 'c']);
    expect(ids({ key: 'kind', dir: 'asc' })).toEqual(['b', 'a', 'c']);
    expect(ids({ key: 'match', dir: 'asc' }, 'x')).toEqual(['a', 'b', 'c']);
    expect(ids({ key: 'match', dir: 'desc' }, 'x')).toEqual(['c', 'b', 'a']);
  });
});

describe('phone kind select (VM-1633)', () => {
  const f = (q: string) => parseMemoryFilter(new URLSearchParams(q));
  it('names the current pick', () => {
    expect(kindSelectValue(f(''))).toBe('default');
    expect(kindSelectValue(f('q=wal'))).toBe('all');
    expect(kindSelectValue(f('kinds=state,decision,fact,run_summary,note'))).toBe('all');
    expect(kindSelectValue(f('kinds=note'))).toBe('note');
    expect(kindSelectValue(f('kind=fact'))).toBe('fact');
    expect(kindSelectValue(f('kinds=decision,note'))).toBe('custom');
  });
  it('turns a pick into the kinds parameter', () => {
    expect(kindsOfSelect('default')).toBeNull();
    expect(kindsOfSelect('all')).toBe('state,decision,fact,run_summary,note');
    expect(kindsOfSelect('run_summary')).toBe('run_summary');
    expect(kindsOfSelect('custom')).toBeNull();
  });
});
