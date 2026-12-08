import type { ChatData, ChatRequest } from '@vibem/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ChatRequestCard } from './ChatRequestCard.js';
import {
  axisLabels,
  dataKey,
  formatValue,
  linePath,
  seriesColor,
  sortRows,
  timeLabel,
  xPositions,
  yRange,
} from './DataRequestCard.js';

const req = (over: Partial<ChatRequest>): ChatRequest => ({
  id: '01M96Z0000000000000000000A',
  project_id: '01M96Z0000000000000000000P',
  run_id: '01M96Z0000000000000000000R',
  kind: 'table',
  spec: {
    title: 'Run costs',
    rows: [
      { run: 'dev', cost: 1.5, tokens: 12_000 },
      { run: 'test', cost: 0.25, tokens: null },
    ],
    columns: [
      { key: 'run', label: 'Run' },
      { key: 'cost', label: 'Cost', format: 'usd' },
      { key: 'tokens', format: 'tokens' },
    ],
  },
  state: 'answered',
  answer: { shown: true },
  summary: 'shown: 2 rows',
  resolved_by: 'system',
  delivered_to: null,
  created_by: 'controller:01M96Z0000000000000000000P',
  created_at: '2026-12-07T01:00:00.000Z',
  resolved_at: '2026-12-07T01:00:00.000Z',
  expires_at: '2026-12-14T01:00:00.000Z',
  ...over,
});

function render(r: ChatRequest, data?: ChatData) {
  const qc = new QueryClient();
  if (data) qc.setQueryData(dataKey(r), data);
  return renderToString(
    <MemoryRouter>
      <QueryClientProvider client={qc}>
        <ChatRequestCard request={r} />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

const usage: ChatData = {
  columns: [
    { key: 'at', label: 'Day', format: 'time' },
    { key: 'acc_a', label: 'main', format: 'usd', account_color: 2 },
    { key: 'acc_none', label: 'no account', format: 'usd' },
  ],
  rows: [
    { at: '2026-12-06T00:00:00.000Z', acc_a: 2, acc_none: 1 },
    { at: '2026-12-07T00:00:00.000Z', acc_a: 0, acc_none: 0.5 },
  ],
  x: 'at',
  series: ['acc_a', 'acc_none'],
  type: 'stacked',
  generated_at: '2026-12-07T02:00:00.000Z',
  note: 'Cost per day, last 7d',
};

describe('tables and charts in chats (VM-1003)', () => {
  it('a table: shown by the session, headers sort, values in their formats', () => {
    const html = render(req({}));
    expect(html).toContain('data-kind="table"');
    expect(html).toContain('Shown by');
    expect(html).toContain('Run costs');
    expect(html).toContain('aria-sort="none"');
    expect(html).toContain('Sort by Cost');
    expect(html).toContain('$1.50');
    expect(html).toContain('12k');
    expect(html).toContain('–');
  });

  it('a chart of a dataset: note, the chart, a legend in account colours and a table switch', () => {
    const r = req({
      kind: 'chart',
      spec: { title: 'Usage', dataset: { name: 'account_usage', range: '7d', metric: 'cost' } },
    });
    expect(render(r)).toContain('Loading…');
    const html = render(r, usage);
    expect(html).toContain('Cost per day, last 7d');
    expect(html).toContain('data-type="stacked"');
    expect(html).toContain('data-testid="chart-legend"');
    expect(html).toContain('no account');
    expect(html).toContain('aria-label="Show as"');
    expect(html).toContain('max $3.00');
    expect(html).toContain('<rect');
  });

  it('an empty dataset says so', () => {
    const r = req({ kind: 'chart', spec: { title: 'Limits', dataset: { name: 'account_limits' } } });
    expect(render(r, { ...usage, rows: [], note: 'No limit windows reported yet' })).toContain('No rows.');
  });

  it('formats', () => {
    expect(formatValue(42.123, 'percent')).toBe('42.1%');
    expect(formatValue(2048, 'mb')).toBe('2.0 GB');
    expect(formatValue(300, 'mb')).toBe('300 MB');
    expect(formatValue(125_000, 'duration_ms')).toBe('2m 5s');
    expect(formatValue(1234.5678, 'number')).toBe('1,234.57');
    expect(formatValue(null, 'usd')).toBe('–');
    expect(formatValue(true, 'text')).toBe('yes');
    expect(formatValue('2026-12-06T00:00:00.000Z', 'time')).toMatch(/Dec/);
  });

  it('sorts numbers by value and text naturally, empty values last both ways', () => {
    const rows = [
      { v: 2, n: 'b10' },
      { v: null, n: 'b2' },
      { v: 10, n: 'a' },
    ];
    expect(sortRows(rows, 'v', 'desc').map((r) => r.v)).toEqual([10, 2, null]);
    expect(sortRows(rows, 'v', 'asc').map((r) => r.v)).toEqual([2, 10, null]);
    expect(sortRows(rows, 'n', 'asc').map((r) => r.n)).toEqual(['a', 'b2', 'b10']);
  });

  it('chart geometry: slots for bars, time for lines, stacked sums, gaps break lines', () => {
    expect(xPositions({ ...usage, type: 'bar' })).toEqual([0.25, 0.75]);
    const line = {
      ...usage,
      type: 'line' as const,
      rows: [...usage.rows, { at: '2026-12-09T00:00:00.000Z', acc_a: 1 }],
    };
    expect(xPositions(line)).toEqual([0, 1 / 3, 1]);
    expect(yRange(usage)).toEqual([0, 3]);
    expect(yRange({ ...usage, type: 'bar' })).toEqual([0, 2]);
    expect(linePath([1, null, 2, 3], [0, 0.25, 0.5, 1], (v) => 10 - v)).toBe('M-1.5 9 L1.5 9 M300 8 L600 7');
    expect(seriesColor(usage.columns[1], 0)).not.toBe('var(--blue)');
    expect(seriesColor(usage.columns[2], 1)).toBe('var(--teal)');
  });
});

describe('chat widgets round 3 (VM-1261)', () => {
  it('text cells keep at least 12ch and break only long words; numbers stay on one line', () => {
    const html = render(req({}));
    expect(html).toMatch(/<td class="px-2 py-1 align-top max-w-\[40ch\] min-w-\[12ch\] break-words">dev<\/td>/);
    expect(html).not.toContain('overflow-wrap:anywhere]">dev');
    expect(html).toMatch(/<td class="[^"]*text-right font-mono whitespace-nowrap[^"]*">\$1.50<\/td>/);
  });

  it('an axis of times that is not all today carries the date on every label', () => {
    const now = Date.parse('2026-12-08T12:00:00');
    const at = (s: string) => new Date(s).toISOString();
    expect(axisLabels([at('2026-12-07T02:03'), at('2026-12-07T13:45'), at('2026-12-08T01:47')], 'time', now)).toEqual([
      '7 Dec 02:03',
      '7 Dec 13:45',
      '8 Dec 01:47',
    ]);
    // All today: clock times only.
    expect(axisLabels([at('2026-12-08T01:00'), at('2026-12-08T09:30')], 'time', now)).toEqual(['01:00', '09:30']);
    expect(axisLabels([1, 2], 'number', now)).toEqual(['1', '2']);
  });

  it('a date-only text value reads as a day, like every other date', () => {
    expect(formatValue('2026-12-01', 'text')).toBe('1 Dec');
    expect(timeLabel('2026-12-07')).toBe('7 Dec');
    expect(formatValue('dev', 'text')).toBe('dev');
    expect(formatValue('2026-12-01 note', 'text')).toBe('2026-12-01 note');
  });

  it('the Chart/Table toggle sits at the right, with or without a note', () => {
    const r = req({
      kind: 'chart',
      spec: { title: 'Usage', dataset: { name: 'account_usage', range: '7d', metric: 'cost' } },
    });
    for (const note of ['Cost per day, last 7d', undefined]) {
      const html = render(r, { ...usage, ...(note ? { note } : { note: undefined }) } as ChatData);
      expect(html).toMatch(
        /data-testid="data-note">[^<]*<\/p><div class="ml-auto shrink-0" data-testid="data-view-toggle">/,
      );
    }
  });
});
