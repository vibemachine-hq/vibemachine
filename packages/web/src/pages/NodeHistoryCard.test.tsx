// Node resource history chart (task VM-310): range queries, % per metric, line paths with gaps, hover lookup.
import type { NodeHistorySample } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { historyPaths, historyQuery, historyTime, metricPct, metricText, nearestSample } from './NodeHistoryCard.js';

const T0 = Date.parse('2026-12-02T10:00:00.000Z');
const MIN = 60_000;
const sample = (at: number, over: Partial<NodeHistorySample> = {}): NodeHistorySample => ({
  at: new Date(at).toISOString(),
  heartbeats: 6,
  cpu_pct: 50,
  cpu_max_pct: 80,
  load1: 1,
  memory_used_mb: 2048,
  memory_max_mb: 3000,
  memory_total_mb: 8192,
  disk_used_mb: 60_000,
  disk_total_mb: 100_000,
  temperature_max: 45,
  ...over,
});

describe('NodeHistoryCard helpers', () => {
  it('range → since (rounded to the minute) and bucket size', () => {
    expect(historyQuery('1h', T0 + 30_500)).toEqual({ since: '2026-12-02T09:00:00.000Z', by: '1m' });
    expect(historyQuery('24h', T0)).toEqual({ since: '2026-12-01T10:00:00.000Z', by: '1m' });
    expect(historyQuery('7d', T0).by).toBe('15m');
    expect(historyQuery('30d', T0)).toEqual({ since: '2026-11-02T10:00:00.000Z', by: '15m' });
  });

  it('values in % of the node and as text', () => {
    const s = sample(T0);
    expect(metricPct(s, 'cpu')).toBe(50);
    expect(metricPct(s, 'memory')).toBe(25);
    expect(metricPct(s, 'disk')).toBe(60);
    expect(metricPct(sample(T0, { memory_total_mb: null }), 'memory')).toBeNull();
    expect(metricPct(sample(T0, { cpu_pct: 130 }), 'cpu')).toBe(100);
    expect(metricText(s, 'cpu')).toBe('50% · peak 80%');
    expect(metricText(s, 'memory')).toBe('25% · 2.0 GB of 8.0 GB');
    expect(metricText(s, 'disk')).toBe('60% · 59 GB of 98 GB');
    expect(metricText(sample(T0, { disk_used_mb: null }), 'disk')).toBe('–');
  });

  it('paths break at missing buckets; a lone bucket is a short dash', () => {
    const samples = [
      sample(T0, { cpu_pct: 0 }),
      sample(T0 + MIN, { cpu_pct: 100 }),
      // 10:02 missing
      sample(T0 + 3 * MIN, { cpu_pct: 50 }),
      sample(T0 + 4 * MIN, { cpu_pct: null }),
      sample(T0 + 5 * MIN, { cpu_pct: 25 }),
    ];
    const paths = historyPaths(samples, 'cpu', T0, T0 + 10 * MIN, MIN, 100, 50);
    expect(paths).toEqual(['M5 50 L15 0', 'M33.5 25 L36.5 25', 'M53.5 37.5 L56.5 37.5']);
  });

  it('hover finds the nearest bucket within one bucket', () => {
    const samples = [sample(T0), sample(T0 + MIN), sample(T0 + 5 * MIN)];
    expect(nearestSample(samples, T0 + 20_000, MIN)?.at).toBe(samples[0]!.at);
    expect(nearestSample(samples, T0 + 85_000, MIN)?.at).toBe(samples[1]!.at);
    expect(nearestSample(samples, T0 + 3 * MIN + 30_000, MIN)).toBeNull();
    expect(nearestSample([], T0, MIN)).toBeNull();
  });
});

describe('historyTime (VM-705)', () => {
  it('names the day of a short-range time that is not today', () => {
    const now = new Date(2026, 11, 3, 12, 30).getTime();
    const at = (d: number, h: number) => new Date(2026, 11, d, h, 0).toISOString();
    expect(historyTime(at(3, 9), '24h', now)).toMatch(/^09:00$/);
    expect(historyTime(at(2, 12), '24h', now)).toMatch(/^yesterday 12:00$/);
    expect(historyTime(at(2, 12), '1h', now)).toMatch(/^yesterday 12:00$/);
    expect(historyTime(at(1, 12), '24h', now)).toMatch(/1.*12:00$/);
    expect(historyTime(at(1, 12), '7d', now)).toMatch(/1.*12:00$/);
  });
});
