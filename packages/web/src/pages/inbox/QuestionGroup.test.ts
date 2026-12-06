import { describe, expect, it } from 'vitest';
import { groupProgress, groupRows } from './QuestionGroup.js';

const item = (id: string, created_at: string, group_key: string | null = null, project_id: string | null = 'P') => ({
  id,
  project_id,
  group_key,
  created_at,
});

describe('groupRows (VM-927)', () => {
  it('gathers a group at its first item, oldest question first; other items keep their place', () => {
    const rows = groupRows([
      item('c', '2026-12-06T10:03:00Z', 'g'),
      item('x', '2026-12-06T10:02:30Z'),
      item('b', '2026-12-06T10:02:00Z', 'g'),
      item('o', '2026-12-06T10:01:00Z', 'g', 'Q'), // same group id, other project: its own group
      item('a', '2026-12-06T10:01:00Z', 'g'),
    ]);
    expect(
      rows.map((r) => (r.kind === 'item' ? r.item.id : `${r.group}:${r.items.map((i) => i.id).join('')}`)),
    ).toEqual(['g:abc', 'x', 'g:o']);
  });

  it('counts answered, auto-resolved and resolved questions as done', () => {
    expect(groupProgress([{ status: 'open' }, { status: 'answered' }, { status: 'expired' }])).toEqual({
      answered: 2,
      total: 3,
    });
  });
});
