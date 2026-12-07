import type { Memory } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import {
  ALL_KINDS,
  allKinds,
  DEFAULT_KINDS,
  formOf,
  hiddenKinds,
  listedKinds,
  memoryListQuery,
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
    const f = parseMemoryFilter(new URLSearchParams('kinds=fact&q=%20sqlite%20&superseded=1'));
    expect(f).toEqual({ kinds: ['fact'], chosen: true, q: ' sqlite ', superseded: true });
    expect(memoryListQuery(f, 'c')).toEqual({
      limit: 50,
      filter: { kind: 'fact' },
      q: 'sqlite',
      include_superseded: true,
      cursor: 'c',
    });
    // An older single-kind link still works; unknown kinds are dropped.
    expect(parseMemoryFilter(new URLSearchParams('kind=run_summary')).kinds).toEqual(['run_summary']);
    expect(parseMemoryFilter(new URLSearchParams('kinds=bogus,note')).kinds).toEqual(['note']);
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
