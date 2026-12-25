/**
 * Settings › Diagnostics: the master's own memory history (task VM-723; closed until opened and only in expert mode,
 * VM-2790) from `GET /system/history` — the master process's
 * V8 heap of its limit (with the live heap after the last major GC and RSS) and its cgroup working set of the
 * container limit (with the file cache), over 1 h / 24 h / 7 d / 30 d. Also without an in-process node (native
 * install, nodes joined separately); with one, its node agent shares the process and is included. Charts as the node
 * page's (`HistoryCharts`).
 */
import { useQuery } from '@tanstack/react-query';
import type { MasterHistory, MasterHistorySample, NodeHistorySample } from '@vibem/shared';
import { useState } from 'react';
import { api } from '../../lib/api.js';
import { FoldCard } from '../../ui/FoldCard.js';
import { Note, QueryLoadError } from '../../ui/kit.js';
import {
  HistoryCharts,
  HistoryRangeSwitch,
  hasAgentValue,
  historyQuery,
  type HistoryMetric,
  type HistoryRange,
} from '../NodeHistoryCard.js';

export const masterHistoryKey = (range: HistoryRange) => ['system', 'history', range] as const;

/** A master bucket in the node history's shape (the agent's fields; the host's CPU, memory and disk unknown). */
export function asNodeSample(s: MasterHistorySample): NodeHistorySample {
  return {
    at: s.at,
    heartbeats: s.samples,
    cpu_pct: null,
    cpu_max_pct: null,
    load1: null,
    memory_used_mb: null,
    memory_max_mb: null,
    memory_total_mb: null,
    disk_used_mb: null,
    disk_total_mb: null,
    temperature_max: null,
    agent_rss_mb: s.rss_mb,
    agent_rss_max_mb: s.rss_max_mb,
    agent_heap_used_mb: s.heap_used_mb,
    agent_heap_max_mb: s.heap_max_mb,
    agent_heap_limit_mb: s.heap_limit_mb,
    agent_heap_live_mb: s.heap_live_mb,
    agent_used_mb: s.used_mb,
    agent_used_max_mb: s.used_max_mb,
    agent_file_mb: s.file_mb,
    agent_limit_mb: s.limit_mb,
    agent_with_master: s.with_node,
  };
}

/** The charts shown: heap and container memory once a bucket carries them; worded with the in-process node. */
export function masterMetrics(samples: readonly NodeHistorySample[]): { key: HistoryMetric; label: string }[] {
  const last = [...samples].reverse().find((s) => s.agent_rss_mb != null);
  const who = last?.agent_with_master ? 'Master + node agent' : 'Master';
  const out: { key: HistoryMetric; label: string }[] = [];
  if (samples.some((s) => hasAgentValue(s, 'heap'))) out.push({ key: 'heap', label: `${who} heap` });
  if (samples.some((s) => hasAgentValue(s, 'agent'))) out.push({ key: 'agent', label: `${who} memory` });
  return out;
}

export function MasterHistoryCard() {
  const [open, setOpen] = useState(false);
  const [range, setRange] = useState<HistoryRange>('24h');
  const q = useQuery({
    queryKey: masterHistoryKey(range),
    queryFn: () => api.ops.getMasterHistory({ query: historyQuery(range) as never }) as Promise<MasterHistory>,
    refetchInterval: range === '1h' || range === '24h' ? 60_000 : 300_000,
    enabled: open,
  });
  const h = q.data;
  const samples = h ? h.samples.map(asNodeSample) : [];
  const metrics = masterMetrics(samples);
  return (
    <FoldCard
      title="Master memory"
      hint="Heap and memory over the last hours and days"
      open={open}
      onToggle={setOpen}
      right={<HistoryRangeSwitch range={range} onChange={setRange} label="Master memory history range" />}
    >
      {q.error ? (
        <QueryLoadError what="the memory history" q={q} />
      ) : !h ? (
        <Note>Loading…</Note>
      ) : metrics.length === 0 ? (
        <Note>No samples in this range yet: the master records its memory every 15 seconds while it runs.</Note>
      ) : (
        <HistoryCharts key={range} history={{ ...h, samples }} range={range} metrics={metrics} />
      )}
    </FoldCard>
  );
}
