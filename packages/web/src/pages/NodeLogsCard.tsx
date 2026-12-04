/**
 * The node page's Logs tab (task VM-470): the node agent's own log — the lines the master kept (last 500 / 24 h,
 * redacted), polled while not live; Live follows the connected node over the node channel (NDJSON). A disconnected
 * or cordoned node shows the last lines it sent. Level filter (all / warnings and errors / errors) and a download of
 * the shown lines.
 */
import { useQuery } from '@tanstack/react-query';
import type { Node, NodeLogLine, NodeLogs } from '@vibem/shared';
import { formatNodeLogLine, logLevelAtLeast, NODE_LOG_KEEP_LINES, type NodeLogLevel } from '@vibem/shared/light';
import { Download } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, errorMessage } from '../lib/api.js';
import { ago, messageFullTime, messageTime, sameDay } from '../ui/format.js';
import { Card, CardHeader, Note } from '../ui/kit.js';
import { Button, Segmented, Toggle } from './controls.js';
import { nodeQueryEnabled } from './node-removal.js';

/** Lines kept on the page while following (older ones scroll away). */
const LIVE_KEEP = 2000;

const FILTERS = ['all', 'warn', 'error'] as const;
type Filter = (typeof FILTERS)[number];
const FILTER_LABELS: Record<Filter, string> = { all: 'All', warn: 'Warnings', error: 'Errors' };
/** Level colours on the terminal surface: the dark theme's red / yellow / tx3 in both themes (VM-706). */
const LEVEL_COLOR = { error: '#FF7B72', warn: '#E9C46A', info: '#8B94A1' } as const;

/**
 * A log line's time in the browser's zone (VM-706; it was sliced from the UTC ISO string as `12-03 11:47:31`, read as
 * 12 March): `11:47:31` today, `3 Dec 11:47:31` on another day.
 */
export function logTime(iso: string, now: number = Date.now()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const t = messageTime(iso);
  return sameDay(iso, new Date(now).toISOString())
    ? t
    : `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${t}`;
}

export const nodeLogsKey = (id: string) => ['nodes', 'logs', id] as const;

/** The shown lines as a `.log` file (the CLI's line format). */
export function nodeLogText(lines: readonly NodeLogLine[]): string {
  return lines.map((l) => `${formatNodeLogLine(l)}\n`).join('');
}

/** Why the shown lines are not live, in words for the note above them; null when nothing needs saying. */
export function nodeLogsNote(n: Pick<Node, 'name' | 'status'>, logs: NodeLogs | undefined): string | null {
  if (!logs) return null;
  const when = logs.received_at ? ` (received ${ago(logs.received_at)})` : '';
  if (!logs.connected) {
    return `${n.name} is not connected${n.status === 'cordoned' ? ' and cordoned' : ''}: these are the last lines it sent${when}.`;
  }
  if (!logs.live && logs.live_reason) return `Live follow is not available: ${logs.live_reason}.`;
  return null;
}

export function NodeLogsCard({ node: n }: { node: Node }) {
  const [filter, setFilter] = useState<Filter>('all');
  const [live, setLive] = useState(false);
  const [streamed, setStreamed] = useState<NodeLogLine[]>([]);
  const [streamError, setStreamError] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const stored = useQuery({
    queryKey: nodeLogsKey(n.id),
    queryFn: () =>
      api.ops.getNodeLogs({ params: { id: n.id }, query: { tail: NODE_LOG_KEEP_LINES } as never }) as Promise<NodeLogs>,
    // New lines arrive with the node's heartbeats (10 s).
    refetchInterval: live ? false : 10_000,
    enabled: nodeQueryEnabled(n.id),
  });
  const canLive = stored.data?.live === true;
  useEffect(() => {
    if (!live) return;
    const ctl = new AbortController();
    setStreamed([]);
    setStreamError(null);
    void (async () => {
      try {
        const res = await fetch(
          `/api/v1/nodes/${encodeURIComponent(n.id)}/logs?follow=true&tail=${NODE_LOG_KEEP_LINES}`,
          { credentials: 'same-origin', signal: ctl.signal },
        );
        if (!res.ok || !res.body) {
          const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
          throw new Error(body?.error?.message ?? `HTTP ${res.status}`);
        }
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let rest = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const parts = (rest + dec.decode(value, { stream: true })).split('\n');
          rest = parts.pop() ?? '';
          const fresh = parts.flatMap((p) => {
            try {
              return p.trim() ? [JSON.parse(p) as NodeLogLine] : [];
            } catch {
              return [];
            }
          });
          if (fresh.length) setStreamed((s) => [...s, ...fresh].slice(-LIVE_KEEP));
        }
        if (!ctl.signal.aborted) setStreamError('The live follow ended: the node disconnected.');
      } catch (err) {
        if (!ctl.signal.aborted) setStreamError(errorMessage(err));
      }
    })();
    return () => ctl.abort();
  }, [live, n.id]);
  // A node that went away ends Live; the stored lines show again.
  useEffect(() => {
    if (live && stored.data && !stored.data.live) setLive(false);
  }, [live, stored.data]);
  const all = live ? streamed : (stored.data?.lines ?? []);
  const min: NodeLogLevel | undefined = filter === 'all' ? undefined : filter;
  const lines = useMemo(() => all.filter((l) => logLevelAtLeast(l.level, min)), [all, min]);
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [lines.length]);
  const download = () => {
    const url = URL.createObjectURL(new Blob([nodeLogText(lines)], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `${n.name}-node-${new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}.log`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const note = nodeLogsNote(n, stored.data);
  return (
    <Card>
      <CardHeader
        title="Node log"
        right={
          <span className="text-tx3">
            {lines.length} {lines.length === 1 ? 'line' : 'lines'}
          </span>
        }
      />
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-bd px-4 py-2">
        <Segmented value={filter} options={FILTERS} labels={FILTER_LABELS} onChange={setFilter} label="Level" />
        <span
          className="flex items-center gap-2 text-[12px] text-tx2"
          title={canLive ? 'Follow the node live' : (stored.data?.live_reason ?? undefined)}
        >
          <Toggle on={live} label="Live" onChange={setLive} disabled={!canLive && !live} />
          Live
        </span>
        <span className="ml-auto">
          <Button onClick={download} disabled={lines.length === 0} label="Download the shown lines">
            <Download size={14} aria-hidden="true" /> Download
          </Button>
        </span>
      </div>
      {note ? <Note tone="yellow">{note}</Note> : null}
      {stored.error ? <Note tone="red">{errorMessage(stored.error)}</Note> : null}
      {streamError ? <Note tone="red">{streamError}</Note> : null}
      <div
        ref={box}
        role="log"
        aria-label="Node log"
        // The terminal surface in both themes (DESIGN.md §2, §4 LogViewer; VM-706).
        className="max-h-[65vh] min-h-[160px] overflow-y-auto rounded-b-lg bg-[#0B0D10] px-4 py-2 font-mono text-[11.5px] leading-[1.5] text-[#D7DBE0]"
        data-surface="terminal"
      >
        {lines.length === 0 ? (
          <p className="py-6 text-center font-sans text-[13px] text-[#8B94A1]">
            {stored.isPending || (live && streamed.length === 0 && !streamError)
              ? 'Loading…'
              : all.length > 0
                ? 'No lines of this level.'
                : 'No log lines from this node yet. Nodes send their log from protocol 36 on.'}
          </p>
        ) : (
          <ol>
            {lines.map((l, i) => (
              <li
                key={`${l.seq}-${l.at}-${i}`}
                className="flex flex-wrap gap-x-2 border-b border-[#2A303A]/60 py-0.5 last:border-b-0 md:flex-nowrap"
              >
                <time dateTime={l.at} title={messageFullTime(l.at)} className="shrink-0 text-[#8B94A1]">
                  {logTime(l.at)}
                </time>
                <span className="w-11 shrink-0 font-semibold uppercase" style={{ color: LEVEL_COLOR[l.level] }}>
                  {l.level}
                </span>
                <span className="min-w-0 basis-full [overflow-wrap:anywhere] whitespace-pre-wrap md:basis-auto">
                  {l.text}
                  {/* The latest line carries the orange cursor (DESIGN.md §4 LogViewer). */}
                  {i === lines.length - 1 ? (
                    <span
                      aria-hidden="true"
                      data-log-cursor=""
                      className="ml-1 inline-block h-[1.1em] w-[0.55em] animate-pulse bg-[#FF8C42] align-[-0.15em]"
                    />
                  ) : null}
                </span>
              </li>
            ))}
          </ol>
        )}
      </div>
    </Card>
  );
}
