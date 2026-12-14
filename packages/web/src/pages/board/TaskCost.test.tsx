// Task cost on cards and the task page (VM-1748): the mark, the outlier sign and why a task is marked.
import type { TaskCost } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CostMark, outlierText } from './TaskCost.js';

const cost = (over: Partial<TaskCost> = {}): TaskCost => ({
  task_id: 'T1',
  key: 'VM-1',
  size: 'M',
  cost_usd: 4.5,
  runs: 2,
  attempts: 1,
  outlier: false,
  ...over,
});

describe('CostMark', () => {
  it('shows the cost, nothing without one', () => {
    const html = renderToString(<CostMark cost={cost()} prefix="· " />);
    expect(html).toContain('· $4.50');
    expect(html).not.toContain('data-outlier');
    expect(html).toContain('over 2 work runs');
    expect(renderToString(<CostMark cost={undefined} />)).toBe('');
    expect(renderToString(<CostMark cost={cost({ cost_usd: 0 })} />)).toBe('');
  });

  it('marks an outlier in red with a warning sign', () => {
    const html = renderToString(<CostMark cost={cost({ outlier: true })} />);
    expect(html).toContain('data-outlier');
    expect(html).toContain('text-red');
    expect(html).toContain('⚠ $4.50');
  });
});

describe('outlierText', () => {
  it('names the times over the median of its size and the alert factor', () => {
    const costs = { factor: 3, median_usd: { S: null, M: 1, L: null } };
    expect(outlierText(cost({ outlier: true }), costs)).toBe(
      '$4.50 is 4.5× the median of finished size M tasks ($1.00); the alert is at 3×',
    );
    expect(outlierText(cost(), costs)).toBe('');
  });
});
