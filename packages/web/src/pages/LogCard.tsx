/**
 * The log panel of the node page (task VM-470) and of Settings › Diagnostics (the master's log, VM-2821): level filter
 * (all / warnings and errors / errors), Live, a download of the shown lines and the lines, newest at the end. New lines
 * keep the end in view only while the reader is there; after scrolling up the page stays where it is.
 */
import type { NodeLogLine } from '@vibem/shared';
import { ApiError, formatNodeLogLine, logLevelAtLeast } from '@vibem/shared/light';
import { Download } from 'lucide-react';
import { useEffect, useMemo, useRef } from 'react';
import { messageFullTime, messageTime, sameDay } from '../ui/format.js';
import { Card, CardHeader } from '../ui/kit.js';
import { Button, Segmented, Toggle } from './controls.js';

/** Lines kept on the page while following (older ones scroll away). */
export const LIVE_KEEP = 2000;

export const LOG_FILTERS = ['all', 'warn', 'error'] as const;
export type LogFilter = (typeof LOG_FILTERS)[number];
const FILTER_LABELS: Record<LogFilter, string> = { all: 'All', warn: 'Warnings', error: 'Errors' };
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

/** The shown lines as a `.log` file (the CLI's line format). */
export function logText(lines: readonly NodeLogLine[]): string {
  return lines.map((l) => `${formatNodeLogLine(l)}\n`).join('');
}

/** Whether a scrolled box shows its end (a few pixels of tolerance for fractional sizes). */
export function atEnd(box: Pick<HTMLElement, 'scrollHeight' | 'scrollTop' | 'clientHeight'>): boolean {
  return box.scrollHeight - box.scrollTop - box.clientHeight < 24;
}

/**
 * Whether the end stays in view after a scroll event: at the end yes, after scrolling up no. Away from the end without
 * having moved up = the lines grew under the box (more of them, wrapped anew once the font loaded): as before.
 */
export function followsEnd(
  before: { follow: boolean; top: number },
  box: Pick<HTMLElement, 'scrollHeight' | 'scrollTop' | 'clientHeight'>,
): boolean {
  if (atEnd(box)) return true;
  return before.follow && box.scrollTop >= before.top;
}

/** Follows an NDJSON log until it ends or `signal` aborts; throws an {@link ApiError} when the master refuses it. */
export async function followLog(
  url: string,
  opts: { signal: AbortSignal; onOpen?: () => void; onLines: (lines: NodeLogLine[]) => void },
): Promise<void> {
  const res = await fetch(url, { credentials: 'same-origin', signal: opts.signal });
  if (!res.ok || !res.body) {
    const body = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
    throw new ApiError(res.status, body?.error?.code ?? 'internal', body?.error?.message ?? `HTTP ${res.status}`);
  }
  opts.onOpen?.();
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let rest = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    const parts = (rest + dec.decode(value, { stream: true })).split('\n');
    rest = parts.pop() ?? '';
    const fresh = parts.flatMap((p) => {
      try {
        return p.trim() ? [JSON.parse(p) as NodeLogLine] : [];
      } catch {
        return [];
      }
    });
    if (fresh.length) opts.onLines(fresh);
  }
}

export function LogCard({
  id,
  title,
  file,
  lines: all,
  loading,
  empty,
  filter,
  onFilter,
  live,
  onLive,
  canLive,
  liveTitle,
  disabled = false,
  children,
}: {
  id?: string;
  title: string;
  /** Start of the download's file name; the time is added. */
  file: string;
  lines: readonly NodeLogLine[];
  loading: boolean;
  /** Said when there is no line at all. */
  empty: string;
  filter: LogFilter;
  onFilter: (f: LogFilter) => void;
  live: boolean;
  onLive: (on: boolean) => void;
  canLive: boolean;
  liveTitle?: string | undefined;
  /** The caller may not read the log: no controls, `empty` says why. */
  disabled?: boolean;
  /** Notes above the lines. */
  children?: React.ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const follow = useRef(true);
  const top = useRef(0);
  const lines = useMemo(
    () => all.filter((l) => logLevelAtLeast(l.level, filter === 'all' ? undefined : filter)),
    [all, filter],
  );
  // The browser's scroll anchoring keeps the place of a reader who scrolled up while older lines fall away; at the end
  // it would move the box off the end instead.
  const setFollow = (on: boolean) => {
    follow.current = on;
    if (box.current) box.current.style.overflowAnchor = on ? 'none' : 'auto';
  };
  // Another filter or source starts at its end again.
  useEffect(() => setFollow(true), [filter, live]);
  const toEnd = () => {
    if (!box.current || !follow.current) return;
    box.current.scrollTop = box.current.scrollHeight;
    top.current = box.current.scrollTop;
  };
  useEffect(toEnd, [lines]);
  // The same lines get taller when they wrap anew (the font loaded, a narrower window).
  const filled = lines.length > 0;
  useEffect(() => {
    if (!list.current || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(toEnd);
    ro.observe(list.current);
    return () => ro.disconnect();
  }, [filled]);
  const download = () => {
    const url = URL.createObjectURL(new Blob([logText(lines)], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `${file}-${new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}.log`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <Card {...(id ? { id, className: 'scroll-mt-20' } : {})}>
      <CardHeader
        title={title}
        right={
          disabled ? null : (
            <span className="text-tx3">
              {lines.length} {lines.length === 1 ? 'line' : 'lines'}
            </span>
          )
        }
      />
      {disabled ? null : (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-bd px-4 py-2">
          <Segmented value={filter} options={LOG_FILTERS} labels={FILTER_LABELS} onChange={onFilter} label="Level" />
          <span className="flex items-center gap-2 text-[12px] text-tx2" title={liveTitle}>
            <Toggle on={live} label="Live" onChange={onLive} disabled={!canLive && !live} />
            Live
          </span>
          <span className="ml-auto">
            <Button onClick={download} disabled={lines.length === 0} label="Download the shown lines">
              <Download size={14} aria-hidden="true" /> Download
            </Button>
          </span>
        </div>
      )}
      {children}
      <div
        ref={box}
        role="log"
        aria-label={title}
        onScroll={(e) => {
          setFollow(followsEnd({ follow: follow.current, top: top.current }, e.currentTarget));
          top.current = e.currentTarget.scrollTop;
        }}
        // The terminal surface in both themes (DESIGN.md §2, §4 LogViewer; VM-706).
        className="max-h-[65vh] min-h-[160px] overflow-y-auto rounded-b-lg bg-[#0B0D10] px-4 py-2 font-mono text-[11.5px] leading-[1.5] text-[#D7DBE0]"
        data-surface="terminal"
      >
        {lines.length === 0 ? (
          <p className="py-6 text-center font-sans text-[13px] text-[#8B94A1]">
            {loading
              ? 'Loading…'
              : all.length > 0 || (filter !== 'all' && !disabled)
                ? 'No lines of this level.'
                : empty}
          </p>
        ) : (
          <ol ref={list}>
            {lines.map((l, i) => (
              <li
                // Stable while older lines fall away at the top, so the browser keeps the place of a reader who scrolled up.
                key={`${l.at}-${l.seq}`}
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
