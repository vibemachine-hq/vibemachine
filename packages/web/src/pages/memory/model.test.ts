import type { Memory } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { formOf, memoryListQuery, parseMemoryFilter, parseTags, patchOf } from './model.js';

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
    const f = parseMemoryFilter(new URLSearchParams('kind=fact&q=%20sqlite%20&superseded=1'));
    expect(f).toEqual({ kind: 'fact', q: ' sqlite ', superseded: true });
    expect(memoryListQuery(f, 'c')).toEqual({
      limit: 50,
      kind: 'fact',
      q: 'sqlite',
      include_superseded: true,
      cursor: 'c',
    });
    expect(parseMemoryFilter(new URLSearchParams('kind=bogus')).kind).toBeNull();
    expect(memoryListQuery(parseMemoryFilter(new URLSearchParams()))).toEqual({ limit: 50 });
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
