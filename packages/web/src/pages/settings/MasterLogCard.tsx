/**
 * Settings › Diagnostics › Master log (task VM-2821): the master's own recent lines (`GET /system/logs`, redacted by the
 * master), polled, or followed with Live. When the master stops answering the lines stay, a note says when the log
 * stopped, and the card goes on by itself once the master answers again.
 */
import { useQuery } from '@tanstack/react-query';
import type { MasterLogs, NodeLogLine } from '@vibem/shared';
import { useEffect, useState } from 'react';
import { api, ApiError, errorMessage } from '../../lib/api.js';
import { Note } from '../../ui/kit.js';
import { followLog, LIVE_KEEP, LogCard, logTime, type LogFilter } from '../LogCard.js';

export const MASTER_LOG_ID = 'master-log';
export const MASTER_LOG_TAIL = 200;
const POLL_MS = 5000;
const RECONNECT_MS = 3000;

export const masterLogKey = (filter: LogFilter) => ['system', 'logs', filter] as const;

const logQuery = (filter: LogFilter) => ({ tail: MASTER_LOG_TAIL, ...(filter === 'all' ? {} : { level: filter }) });

/** The caller may not read the log: trying again does not help. */
const isRefused = (err: unknown) => err instanceof ApiError && (err.status === 401 || err.status === 403);

/** Adds followed lines; a reconnect sends the last lines again, those already shown are not repeated. */
export function mergeLines(shown: readonly NodeLogLine[], fresh: readonly NodeLogLine[]): NodeLogLine[] {
  const seen = new Set(shown.map((l) => `${l.at}-${l.seq}`));
  return [...shown, ...fresh.filter((l) => !seen.has(`${l.at}-${l.seq}`))].slice(-LIVE_KEEP);
}

/**
 * Follows the master's log until `signal` aborts: a stream that ends or fails (a restart) is reported with `onStop` and
 * opened again after a pause; a refusal ends it.
 */
export async function followMaster(opts: {
  follow: (on: { onOpen: () => void; onLines: (lines: NodeLogLine[]) => void }) => Promise<void>;
  signal: AbortSignal;
  onOpen: () => void;
  onLines: (lines: NodeLogLine[]) => void;
  onStop: () => void;
  onRefused: (err: unknown) => void;
  pause?: () => Promise<void>;
}): Promise<void> {
  const pause = opts.pause ?? (() => new Promise<void>((done) => setTimeout(done, RECONNECT_MS)));
  while (!opts.signal.aborted) {
    try {
      await opts.follow({ onOpen: opts.onOpen, onLines: opts.onLines });
    } catch (err) {
      if (!opts.signal.aborted && isRefused(err)) return opts.onRefused(err);
    }
    if (opts.signal.aborted) return;
    opts.onStop();
    await pause();
  }
}

export function MasterLogCard() {
  const [filter, setFilter] = useState<LogFilter>('all');
  const [live, setLive] = useState(false);
  const [streamed, setStreamed] = useState<NodeLogLine[]>([]);
  /** When the live follow broke off; null while it runs. */
  const [brokenAt, setBrokenAt] = useState<number | null>(null);
  const [refused, setRefused] = useState<unknown>(null);
  // Also polled while live: a connection that hangs (a laptop that slept) shows only by an answer that fails.
  const stored = useQuery({
    queryKey: masterLogKey(filter),
    queryFn: () => api.ops.getSystemLogs({ query: logQuery(filter) as never }) as Promise<MasterLogs>,
    refetchInterval: (q) => (isRefused(q.state.error) ? false : POLL_MS),
    // The next poll is the retry; asked offline too, so the note shows instead of a silent pause.
    retry: false,
    networkMode: 'always',
  });
  const denied = refused ?? (isRefused(stored.error) ? stored.error : null);
  // Without any answer so far each poll clears the error while it runs: the count keeps the note from flickering.
  const unread = !stored.data && stored.errorUpdateCount > 0;
  const down = unread || !!stored.error;
  useEffect(() => {
    setStreamed([]);
    setBrokenAt(null);
  }, [live, filter]);
  useEffect(() => {
    if (!live || down) return;
    const ctl = new AbortController();
    const query = new URLSearchParams({ follow: 'true' });
    for (const [k, v] of Object.entries(logQuery(filter))) query.set(k, String(v));
    void followMaster({
      follow: (on) => followLog(`/api/v1/system/logs?${query}`, { signal: ctl.signal, ...on }),
      signal: ctl.signal,
      onOpen: () => setBrokenAt(null),
      onLines: (fresh) => setStreamed((s) => mergeLines(s, fresh)),
      onStop: () => setBrokenAt((at) => at ?? Date.now()),
      onRefused: setRefused,
    });
    return () => ctl.abort();
  }, [live, filter, down]);
  // Until the follow sends its first lines the polled ones stay.
  const lines = live && streamed.length ? streamed : (stored.data?.lines ?? []);
  const stoppedAt = (live ? brokenAt : null) ?? (down && stored.dataUpdatedAt ? stored.dataUpdatedAt : null);
  return (
    <LogCard
      id={MASTER_LOG_ID}
      title="Master log"
      file="master"
      lines={denied ? [] : lines}
      loading={stored.isPending && !unread}
      empty={
        denied
          ? 'The log is not shown.'
          : down
            ? 'No lines to show until the master answers.'
            : 'No log lines since the master started.'
      }
      filter={filter}
      onFilter={setFilter}
      live={live}
      onLive={setLive}
      canLive={!!stored.data && !down}
      liveTitle={down ? 'The master does not answer' : 'Follow the master live'}
      disabled={!!denied}
    >
      {denied ? (
        <Note tone="yellow">{`You may not read the master's log: ${errorMessage(denied)}`}</Note>
      ) : stoppedAt ? (
        <Note tone="yellow">
          {`The master stopped answering: the log stops at ${logTime(new Date(stoppedAt).toISOString())}. It goes on by itself when the master is back.`}
        </Note>
      ) : down ? (
        <Note tone="red">{`The master's log could not be read. Trying again every ${POLL_MS / 1000} seconds.`}</Note>
      ) : null}
    </LogCard>
  );
}
