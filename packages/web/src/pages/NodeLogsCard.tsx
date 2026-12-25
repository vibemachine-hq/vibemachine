/**
 * The node page's Logs tab (task VM-470): the node agent's own log — the lines the master kept (last 500 / 24 h,
 * redacted), polled while not live; Live follows the connected node over the node channel (NDJSON). A disconnected
 * or cordoned node shows the last lines it sent. Level filter (all / warnings and errors / errors) and a download of
 * the shown lines.
 */
import { useQuery } from '@tanstack/react-query';
import type { Node, NodeLogLine, NodeLogs } from '@vibem/shared';
import { NODE_LOG_KEEP_LINES } from '@vibem/shared/light';
import { useEffect, useState } from 'react';
import { api } from '../lib/api.js';
import { ago } from '../ui/format.js';
import { Note, QueryLoadError, errorWithoutData, QueryRefreshError } from '../ui/kit.js';
import { useCatalogText, useErrorText } from '../ui/simple.js';
import { followLog, LIVE_KEEP, LogCard, type LogFilter } from './LogCard.js';
import { nodeQueryEnabled } from './node-removal.js';

export const nodeLogsKey = (id: string) => ['nodes', 'logs', id] as const;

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
  const errorText = useErrorText();
  const words = useCatalogText();
  const [filter, setFilter] = useState<LogFilter>('all');
  const [live, setLive] = useState(false);
  const [streamed, setStreamed] = useState<NodeLogLine[]>([]);
  const [streamError, setStreamError] = useState<string | null>(null);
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
    void (async () => {
      try {
        await followLog(`/api/v1/nodes/${encodeURIComponent(n.id)}/logs?follow=true&tail=${NODE_LOG_KEEP_LINES}`, {
          signal: ctl.signal,
          onLines: (fresh) => setStreamed((s) => [...s, ...fresh].slice(-LIVE_KEEP)),
        });
        if (!ctl.signal.aborted) setStreamError(words('The live follow ended: the node disconnected.'));
      } catch (err) {
        if (!ctl.signal.aborted) setStreamError(errorText(err));
      }
    })();
    return () => {
      ctl.abort();
      // How a follow ended says nothing about the stored lines (VM-2634).
      setStreamError(null);
    };
  }, [live, n.id]);
  // A node that went away ends Live; the stored lines show again.
  useEffect(() => {
    if (live && stored.data && !stored.data.live) setLive(false);
  }, [live, stored.data]);
  const all = live ? streamed : (stored.data?.lines ?? []);
  const note = nodeLogsNote(n, stored.data);
  return (
    <LogCard
      title={words('Node log')}
      file={`${n.name}-node`}
      lines={all}
      loading={stored.isPending || (live && streamed.length === 0 && !streamError)}
      empty={words('No log lines from this node yet. Nodes send their log from protocol 36 on.')}
      filter={filter}
      onFilter={setFilter}
      live={live}
      onLive={setLive}
      canLive={canLive}
      liveTitle={canLive ? words('Follow the node live') : words(stored.data?.live_reason ?? '') || undefined}
    >
      {note ? <Note tone="yellow">{note}</Note> : null}
      {errorWithoutData(stored) ? <QueryLoadError what={words('the node log')} q={stored} /> : null}
      <QueryRefreshError what={words('the node log')} q={stored} />
      {streamError ? <Note tone="red">{streamError}</Note> : null}
    </LogCard>
  );
}
