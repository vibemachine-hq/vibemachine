import { describe, expect, it } from 'vitest';
import {
  ChatRequestChartSpec,
  ChatRequestTableSpec,
  chatData,
  dataSummary,
  inlineColumns,
} from './chat-request-data.js';

describe('table and chart specs (VM-1003)', () => {
  it('takes rows or a dataset, not both and not neither', () => {
    expect(ChatRequestTableSpec.safeParse({ title: 'x', rows: [{ a: 1 }] }).success).toBe(true);
    expect(ChatRequestTableSpec.safeParse({ title: 'x', dataset: { name: 'account_limits' } }).success).toBe(true);
    expect(ChatRequestTableSpec.safeParse({ title: 'x' }).success).toBe(false);
    expect(
      ChatRequestChartSpec.safeParse({ title: 'x', rows: [{ a: 1 }], dataset: { name: 'account_limits' } }).success,
    ).toBe(false);
    expect(ChatRequestChartSpec.safeParse({ title: 'x', rows: [{ 'a b': 1 }] }).success).toBe(false);
    expect(ChatRequestChartSpec.safeParse({ title: 'x', dataset: { name: 'nope' } }).success).toBe(false);
  });

  it('fills dataset defaults', () => {
    const spec = ChatRequestChartSpec.parse({ title: 'x', dataset: { name: 'run_stats' } });
    expect(spec.dataset).toEqual({ name: 'run_stats', group_by: 'mode', range: '7d' });
    expect(dataSummary(spec)).toBe('shown: Run stats');
  });

  it('guesses columns: first-seen keys, numbers only when every value is one', () => {
    expect(inlineColumns([{ a: 'x', b: 1 }, { b: null, c: 2, a: 'y' }, { c: 'n/a' }])).toEqual([
      { key: 'a', label: 'a', format: 'text' },
      { key: 'b', label: 'b', format: 'number' },
      { key: 'c', label: 'c', format: 'text' },
    ]);
  });

  it('a chart over a time column defaults to a line; given series that are text are left out', () => {
    const spec = ChatRequestChartSpec.parse({
      title: 'x',
      rows: [{ at: '2026-12-07T00:00:00.000Z', cpu: 1, note: 'a' }],
      columns: [{ key: 'at', format: 'time' }, { key: 'cpu', label: 'CPU', format: 'percent' }, { key: 'note' }],
      series: ['note', 'cpu'],
    });
    expect(chatData('chart', spec)).toMatchObject({ x: 'at', series: ['cpu'], type: 'line', generated_at: null });
  });
});
