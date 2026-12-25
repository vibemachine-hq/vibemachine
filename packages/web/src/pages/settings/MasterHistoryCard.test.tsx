// Settings › Diagnostics › Master memory (task VM-723): master buckets as node-history samples, the charts shown and their
// wording, rendered with the node page's charts.
import type { MasterHistorySample } from '@vibem/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { agentText, HistoryCharts } from '../NodeHistoryCard.js';
import { asNodeSample, masterMetrics } from './MasterHistoryCard.js';

const T0 = Date.parse('2026-12-05T10:00:00.000Z');
const sample = (at: number, over: Partial<MasterHistorySample> = {}): MasterHistorySample => ({
  at: new Date(at).toISOString(),
  samples: 4,
  rss_mb: 410,
  rss_max_mb: 430,
  heap_used_mb: 180,
  heap_max_mb: 200,
  heap_limit_mb: 2048,
  heap_live_mb: 120,
  used_mb: 450,
  used_max_mb: 470,
  file_mb: 300,
  limit_mb: 1024,
  with_node: false,
  loop_p50_ms: null,
  loop_p99_ms: null,
  loop_p99_max_ms: null,
  handles: null,
  handles_max: null,
  ...over,
});

describe('MasterHistoryCard helpers', () => {
  it('maps a master bucket onto the agent fields; the host values stay unknown', () => {
    const s = asNodeSample(sample(T0));
    expect(s).toMatchObject({
      heartbeats: 4,
      cpu_pct: null,
      memory_used_mb: null,
      agent_rss_mb: 410,
      agent_heap_used_mb: 180,
      agent_heap_limit_mb: 2048,
      agent_heap_live_mb: 120,
      agent_used_mb: 450,
      agent_file_mb: 300,
      agent_limit_mb: 1024,
      agent_with_master: false,
    });
    expect(agentText(s, 'heap')).toBe('9% · 180 MB of 2.0 GB · 120 MB live · RSS 410 MB');
    expect(agentText(s, 'agent')).toBe('44% · 450 MB + 300 MB cache of 1.0 GB');
    // Without cgroup v2 (native install outside a container): no working set, no limit.
    const bare = asNodeSample(sample(T0, { used_mb: null, used_max_mb: null, file_mb: null, limit_mb: null }));
    expect(agentText(bare, 'agent')).toBe('–');
  });

  it('shows heap and memory when the buckets carry them, worded for an in-process node', () => {
    expect(masterMetrics([asNodeSample(sample(T0))])).toEqual([
      { key: 'heap', label: 'Master heap' },
      { key: 'agent', label: 'Master memory' },
    ]);
    expect(masterMetrics([asNodeSample(sample(T0, { with_node: true }))]).map((m) => m.label)).toEqual([
      'Master + node agent heap',
      'Master + node agent memory',
    ]);
    // No cgroup: the heap chart only.
    expect(masterMetrics([asNodeSample(sample(T0, { used_mb: null }))]).map((m) => m.key)).toEqual(['heap']);
    expect(masterMetrics([])).toEqual([]);
  });

  it('renders the charts with their values', () => {
    const samples = [sample(T0), sample(T0 + 60_000, { heap_used_mb: 220 })].map(asNodeSample);
    const html = renderToStaticMarkup(
      <HistoryCharts
        history={{ since: new Date(T0).toISOString(), step_s: 60, by: '1m', samples }}
        range="1h"
        metrics={masterMetrics(samples)}
      />,
    );
    expect(html).toContain('aria-label="Master heap history"');
    expect(html).toContain('aria-label="Master memory history"');
    expect(html).toContain('220 MB of 2.0 GB');
    expect(html).toContain('data-testid="history-heap-live"');
  });
});
