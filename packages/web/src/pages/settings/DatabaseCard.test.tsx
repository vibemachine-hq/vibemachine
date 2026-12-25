// Settings › Diagnostics › Database statistics (task VM-1137): formatting, chart paths and scale, and the card with tiles, tables,
// unbounded tables with their setting link, slow statements, timing off.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { DbStats, DbStatsSample } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { DatabaseCard, dbBytes, dbMs, dbStatsKey, perDayText, scaleTop, valuePaths } from './DatabaseCard.js';

const now = Date.now();
const sample = (minAgo: number, over: Partial<DbStatsSample> = {}): DbStatsSample => ({
  at: new Date(Math.floor((now - minAgo * 60_000) / 60_000) * 60_000).toISOString(),
  samples: 1,
  file_bytes: 50 * 1024 ** 2,
  wal_bytes: 1024 ** 2,
  wal_max_bytes: 2 * 1024 ** 2,
  page_count: 12800,
  freelist_pages: 40,
  write_count: 30,
  write_p50_ms: 0.4,
  write_p95_ms: 2.5,
  write_max_ms: 9,
  read_count: 900,
  read_p95_ms: 0.12,
  lock_failures: 0,
  ...over,
});

export const STATS: DbStats = {
  at: new Date(now).toISOString(),
  file: 'vibemachine.db',
  file_bytes: 52 * 1024 ** 2,
  wal_bytes: 1024 ** 2,
  journal_mode: 'wal',
  page_size: 4096,
  page_count: 13312,
  freelist_pages: 40,
  sizes_from: 'dbstat',
  tables_at: new Date(now - 5 * 60_000).toISOString(),
  table_count: 70,
  tables: [
    { name: 'events', rows: 38000, bytes: 30 * 1024 ** 2, rows_per_day: 1200, bytes_per_day: 900 * 1024 },
    { name: 'tasks', rows: 1060, bytes: 4 * 1024 ** 2, rows_per_day: null, bytes_per_day: null },
  ],
  unbounded: [
    {
      name: 'events',
      rows: 38000,
      bytes: 30 * 1024 ** 2,
      rows_per_day: 1200,
      bytes_per_day: 900 * 1024,
      label: 'activity log',
      setting: null,
      retention: 'none',
      bounded: false,
    },
    {
      name: 'entity_history',
      rows: 9000,
      bytes: 3 * 1024 ** 2,
      rows_per_day: 50,
      bytes_per_day: null,
      label: 'entity versions',
      setting: 'history.retention_days',
      retention: 'task 90 days; project, milestone, config kept',
      bounded: false,
    },
    {
      name: 'master_samples',
      rows: 3000,
      bytes: 512 * 1024,
      rows_per_day: null,
      bytes_per_day: null,
      label: 'master memory history',
      setting: null,
      retention: '1m buckets 24 h, 15m buckets 30 days (gc)',
      bounded: true,
    },
  ],
  file_bytes_per_day: 1.5 * 1024 ** 2,
  cost_ms: { sample: 0.09, tables: 70.5 },
  timing: {
    write_count: 30,
    write_p50_ms: 0.4,
    write_p95_ms: 2.5,
    write_max_ms: 9,
    read_count: 900,
    read_p95_ms: 0.12,
    lock_failures: 1,
  },
  queries: {
    since: new Date(now - 3_600_000).toISOString(),
    statements: 140,
    top: [
      {
        sql: 'select "id", "key" from "tasks" where "project_id" = ? and "status" in (?…)',
        kind: 'read',
        count: 5000,
        total_ms: 1200,
        mean_ms: 0.24,
        p95_ms: 0.6,
        max_ms: 14,
      },
      {
        sql: 'insert into "events" ("id", "ts") values (?, ?)',
        kind: 'write',
        count: 800,
        total_ms: 300,
        mean_ms: 0.38,
        p95_ms: 1.1,
        max_ms: 6,
      },
    ],
  },
  history: {
    range: '24h',
    by: '1m',
    step_s: 60,
    since: new Date(now - 86_400_000).toISOString(),
    samples: [sample(3), sample(2, { write_p95_ms: 4 }), sample(1)],
  },
};

function render(data?: DbStats) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (data) qc.setQueryData(dbStatsKey('24h'), data);
  return renderToString(
    <QueryClientProvider client={qc}>
      <StaticRouter location="/settings/diagnostics">
        <DatabaseCard startOpen />
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('DatabaseCard (VM-1137)', () => {
  it('formats sizes, durations and growth', () => {
    expect(dbBytes(52 * 1024 ** 2)).toBe('52 MB');
    expect(dbBytes(1.5 * 1024 ** 2)).toBe('1.5 MB');
    expect(dbBytes(3 * 1024 ** 3)).toBe('3.0 GB');
    expect(dbBytes(800)).toBe('800 B');
    expect(dbMs(0.123)).toBe('0.12 ms');
    expect(dbMs(42.4)).toBe('42 ms');
    expect(dbMs(1500)).toBe('1.5 s');
    expect(dbMs(null)).toBe('–');
    expect(perDayText(1200, 'rows')).toBe('+1,200 rows/day');
    expect(perDayText(-2048, 'bytes')).toBe('−2 KB/day');
    expect(perDayText(null, 'rows')).toBeNull();
  });

  it('chart paths break at a gap and scale to the highest value', () => {
    expect(scaleTop([null, 2, 10])).toBe(11);
    expect(scaleTop([null, 0])).toBe(1);
    const from = Date.parse('2026-12-07T10:00:00Z');
    const s = (min: number, v: number | null) =>
      ({ ...sample(0), at: new Date(from + min * 60_000).toISOString(), write_p95_ms: v }) as DbStatsSample;
    const paths = valuePaths([s(0, 1), s(1, 2), s(3, 2)], (x) => x.write_p95_ms, 2, from, from + 10 * 60_000, 60_000);
    expect(paths).toHaveLength(2);
    expect(paths[0]).toBe('M30 48 L90 0');
    // A lone bucket is a short dash.
    expect(paths[1]).toBe('M208.5 0 L211.5 0');
  });

  it('shows the tiles, charts, biggest tables, unbounded tables with the setting link and slow statements', () => {
    const html = render(STATS);
    expect(html).toContain('Database');
    expect(html).toMatch(/data-testid="db-size".*52 MB.*\+1\.5 MB\/day/s);
    expect(html).toMatch(/data-testid="db-write".*2\.50 ms.*max 9\.00 ms · 30\/min/s);
    expect(html).toMatch(/data-testid="db-locks".*>1</s);
    for (const label of ['Database size', 'WAL (highest)', 'Write transaction p95', 'Read p95']) {
      expect(html).toContain(`aria-label="${label} history"`);
    }
    expect(html).toContain('Biggest tables');
    expect(html).toContain('70 tables · dbstat');
    expect(html).toContain('+900 KB/day');
    expect(html).toMatch(/activity log.*Unbounded<\/span><\/span>/s);
    expect(html).toContain('Unbounded</span> · task 90 days; project, milestone, config kept');
    expect(html).toContain('href="/settings?setting=history.retention_days"');
    expect(html).toContain('history.retention_days');
    expect(html).toContain('1m buckets 24 h, 15m buckets 30 days (gc)');
    expect(html).toContain('140 distinct statements');
    expect(html).toContain('&quot;status&quot; in (?…)');
    expect(html).toContain('>Reset<');
  });

  it('the scale label stands above the plot, not on its line (VM-2790)', () => {
    const html = render(STATS);
    const chart = html.slice(
      html.indexOf('aria-label="Database size history"'),
      html.indexOf('aria-label="WAL (highest)'),
    );
    expect(chart.indexOf('>55 MB<')).toBeGreaterThan(0);
    expect(chart.indexOf('>55 MB<')).toBeLessThan(chart.indexOf('role="img"'));
  });

  it('table names wrap (never cut); on phones Growth sits under the name, from md in its column (VM-1254)', () => {
    const html = render(STATS);
    const table = html.slice(
      html.indexOf('data-testid="db-tables"'),
      html.indexOf('</table>', html.indexOf('data-testid="db-tables"')),
    );
    expect(table).toMatch(/^data-testid="db-tables"/);
    // No fixed minimum width on phones, only from md.
    expect(html).toMatch(/class="w-full border-collapse text-\[13px\] md:min-w-\[420px\]" data-testid="db-tables"/);
    // The name cell wraps, never cut.
    expect(table).toMatch(/<td class="[^"]*\[overflow-wrap:anywhere\]" title="events">events/);
    expect(table).not.toContain('truncate');
    // Growth: its own column from md, a line under the name on phones.
    expect(table).toMatch(/<th class="[^"]*max-md:hidden[^"]*">Growth<\/th>/);
    expect(table).toContain('<span class="block font-sans text-[11px] text-tx3 md:hidden">growth +900 KB/day</span>');
    expect(table).toContain('growth –');
  });

  it('timing off: no slow statements, no Reset; loading state', () => {
    const html = render({ ...STATS, timing: null, queries: null });
    expect(html).toContain('Query timing is off (VIBEM_DB_TIMING=0).');
    expect(html).not.toContain('>Reset<');
    expect(html).toContain('timing off');
    expect(render()).toContain('Loading…');
  });
});
