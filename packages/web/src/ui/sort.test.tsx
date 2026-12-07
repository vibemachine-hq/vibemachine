// Sortable tables (task VM-1015): URL format, toggling, status order, empty values last.
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DEFAULT_SORT, formatSort, nextSort, parseSort, SortTh, sortRows, statusRank } from './sort.js';

describe('table sort (VM-1015)', () => {
  it('reads and writes the URL value: default by time newest first, `-` = descending, unknown keys fall back', () => {
    const keys = ['time', 'status', 'cost'];
    expect(parseSort(null, keys)).toEqual(DEFAULT_SORT);
    expect(DEFAULT_SORT).toEqual({ key: 'time', dir: 'desc' });
    expect(parseSort('status', keys)).toEqual({ key: 'status', dir: 'asc' });
    expect(parseSort('-cost', keys)).toEqual({ key: 'cost', dir: 'desc' });
    expect(parseSort('-colour', keys)).toEqual(DEFAULT_SORT);
    expect(formatSort(DEFAULT_SORT)).toBeNull();
    expect(formatSort({ key: 'time', dir: 'asc' })).toBe('time');
    expect(formatSort({ key: 'cost', dir: 'desc' })).toBe('-cost');
  });

  it('a click on the sorted column turns the direction; another column starts at its first direction', () => {
    expect(nextSort({ key: 'status', dir: 'asc' }, 'status', 'asc')).toEqual({ key: 'status', dir: 'desc' });
    expect(nextSort({ key: 'status', dir: 'desc' }, 'status', 'asc')).toEqual({ key: 'status', dir: 'asc' });
    expect(nextSort(DEFAULT_SORT, 'cost', 'desc')).toEqual({ key: 'cost', dir: 'desc' });
  });

  it('status order: running first, then queued, review, failed/stopped, succeeded/done last', () => {
    const statuses = ['succeeded', 'failed', 'queued', 'review', 'running', 'done', 'stopped', 'waiting', 'starting'];
    const sorted = sortRows(statuses, { key: 's', dir: 'asc' }, { s: { value: (x) => statusRank(x) } });
    expect(sorted).toEqual([
      'running',
      'waiting',
      'starting',
      'queued',
      'review',
      'failed',
      'stopped',
      'succeeded',
      'done',
    ]);
    const desc = sortRows(statuses, { key: 's', dir: 'desc' }, { s: { value: (x) => statusRank(x) } });
    expect(desc[0]).toBe('succeeded');
    expect(desc.at(-1)).toBe('starting');
  });

  it('times newest first by default, numbers numerically, empty values last either way, ties keep their order', () => {
    const rows = [
      { id: 'a', at: '2026-12-01T10:00:00Z', n: 2 },
      { id: 'b', at: null, n: 10 },
      { id: 'c', at: '2026-12-03T10:00:00Z', n: null },
      { id: 'd', at: '2026-12-02T10:00:00Z', n: 2 },
    ];
    const cols = {
      time: { value: (r: (typeof rows)[number]) => r.at },
      n: { value: (r: (typeof rows)[number]) => r.n },
    };
    expect(sortRows(rows, DEFAULT_SORT, cols).map((r) => r.id)).toEqual(['c', 'd', 'a', 'b']);
    expect(sortRows(rows, { key: 'time', dir: 'asc' }, cols).map((r) => r.id)).toEqual(['a', 'd', 'c', 'b']);
    expect(sortRows(rows, { key: 'n', dir: 'asc' }, cols).map((r) => r.id)).toEqual(['a', 'd', 'b', 'c']);
    expect(sortRows(rows, { key: 'n', dir: 'desc' }, cols).map((r) => r.id)).toEqual(['b', 'a', 'd', 'c']);
  });

  it('the header cell says how it sorts (aria-sort) and shows an arrow button', () => {
    const html = renderToString(
      <table>
        <thead>
          <tr>
            <SortTh label="Status" k="status" sort={{ key: 'status', dir: 'asc' }} onSort={() => {}} />
            <SortTh label="Cost" k="cost" sort={{ key: 'status', dir: 'asc' }} onSort={() => {}} />
          </tr>
        </thead>
      </table>,
    );
    expect(html).toMatch(/<th[^>]*aria-sort="ascending"[^>]*><button[^>]*>Status/);
    expect(html).toMatch(/<th[^>]*aria-sort="none"[^>]*><button[^>]*>Cost/);
  });
});

describe('runs table columns (VM-1015)', () => {
  it('status puts running first and succeeded last; time is newest first; cost leaves runs without cost last', async () => {
    const { runColumns } = await import('../pages/runs/RunsPage.js');
    const run = (id: string, status: string, started_at: string | null, cost: number) =>
      ({
        id,
        mode: 'dev',
        status,
        model: 'm',
        effort: 'low',
        node_id: null,
        account_id: null,
        created_at: '2026-12-01T00:00:00Z',
        started_at,
        ended_at: null,
        task_ids: [],
        usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, requests: 0, cost_usd: cost },
      }) as never;
    const runs = [
      run('a', 'succeeded', '2026-12-01T10:00:00Z', 1),
      run('b', 'running', '2026-12-01T09:00:00Z', 0),
      run('c', 'failed', '2026-12-01T11:00:00Z', 3),
      run('d', 'queued', null, 0),
    ];
    const cols = runColumns({ node: () => 'n', account: () => 'a' });
    const ids = (s: { key: string; dir: 'asc' | 'desc' }) =>
      sortRows(runs, s, cols).map((r) => (r as { id: string }).id);
    expect(ids({ key: 'status', dir: 'asc' })).toEqual(['b', 'd', 'c', 'a']);
    expect(ids(DEFAULT_SORT)).toEqual(['c', 'a', 'b', 'd']);
    expect(ids({ key: 'cost', dir: 'desc' })).toEqual(['c', 'a', 'b', 'd']);
  });
});
