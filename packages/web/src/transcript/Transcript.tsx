/**
 * Transcript renderer (task 65, DESIGN §4 `TranscriptMessage`, `ToolCallRow`, `DiffBlock`, `SteerEvent`): the
 * normalised transcript of a run as messages (markdown), collapsible tool calls with their results, diffs, todo
 * lists, images, usage, limits and errors, owner events. Long transcripts are windowed (`VirtualList`); live runs
 * stream new entries from the events socket. `RunTranscript` loads by run id; `TranscriptView` renders blocks.
 */
import {
  AlarmClock,
  AlertTriangle,
  ArrowDown,
  Check,
  ChevronRight,
  Circle,
  CircleCheck,
  CircleDot,
  Diamond,
  Layers,
  Loader2,
  Lock,
  MessageSquareMore,
  Paperclip,
  Pencil,
  Square,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import {
  CHAT_REQUEST_KIND_RULES,
  chatRequestAnswerLines,
  type ChatRequest,
  type ChatRequestMessageVerb,
} from '@vibem/shared';
import { createPortal } from 'react-dom';
import { api, errorMessage } from '../lib/api.js';
import { notLiveMark, useEventListener, useLiveState, useResync } from '../lib/events.js';
import { useFitHeight } from '../ui/fitHeight.js';
import { formatSize } from '../ui/attachmentsModel.js';
import { DayDivider } from '../ui/DayDivider.js';
import { ago, clock, fullTime, messageFullTime, messageTime, plural, tokens, usd } from '../ui/format.js';
import { Chip, Pill, SCROLL_FADE } from '../ui/kit.js';
import { looksLikeDiff, parseUnified, type DiffFile } from './diff.js';
import { CodeLine, langOf } from './highlight.js';
import { TranscriptLoader, type FetchPage, type TranscriptSnapshot } from './loader.js';
import { CodeBlock, Markdown } from './markdown.js';
import { ChatRequestCard } from './ChatRequestCard.js';
import { ConfirmationBatch } from './ConfirmationBatch.js';
import { ConfirmationCard } from './ConfirmationCard.js';
import { WorkerEvents, workerEventsHeight } from './WorkerEventCard.js';
import { quietCards } from './workerEvents.js';
import { Pictures, RASTER_IMAGE } from '../ui/Pictures.js';
import { TaskKeyText } from '../ui/TaskRef.js';
import { mergeByTime, ownerBlocks, useOwnerInputs, useRunDelivery } from './owner.js';
import {
  buildBlocks,
  estimateHeight,
  resultSummary,
  statsOf,
  type Block,
  type OwnerAnswer,
  type OwnerAttachment,
  type Todo,
  type ToolImage,
  type ToolResult,
  type TranscriptStats,
  groupSummary,
  groupTools,
  plainItems,
  withCompactionState,
  withDays,
  withSuperseded,
  type ToolGroup,
  type ViewItem,
} from './model.js';
import { revealRow, VirtualList } from './VirtualList.js';
import { useOwnerEdit } from './ownerEdit.js';
import { rovingTabIndex } from '../ui/ariaKeys.js';

// ── data ──────────────────────────────────────────────────────────────────

function apiFetch(runId: string): FetchPage {
  return async (query) =>
    (await api.ops.getRunTranscript({ params: { id: runId }, query: query as never })) as Awaited<
      ReturnType<FetchPage>
    >;
}

/** The transcript of a run, loaded page by page and kept live from `run.event` while `live`. */
export function useRunTranscript(runId: string, live: boolean, fetchPage?: FetchPage): TranscriptSnapshot {
  // One loader per run (task VM-453): a view whose session is replaced (a controller session the platform started
  // after the provider lost the old one) must not keep reading — and feeding live entries into — the old run's loader.
  const make = () => {
    const listeners = new Set<() => void>();
    const loader = new TranscriptLoader(fetchPage ?? apiFetch(runId), () => listeners.forEach((l) => l()));
    return { runId, loader, listeners };
  };
  const [state, setStore] = useState(make);
  let store = state;
  if (store.runId !== runId) {
    store = make();
    setStore(store);
  }
  const subscribe = useCallback(
    (fn: () => void) => {
      store.listeners.add(fn);
      return () => store.listeners.delete(fn);
    },
    [store],
  );
  const snap = useSyncExternalStore(
    subscribe,
    () => store.loader.snapshot(),
    () => store.loader.snapshot(),
  );
  useEffect(() => {
    void store.loader.start();
    return () => store.loader.stop();
  }, [store]);
  // When a live run ends, read what arrived after the last batch (final result, usage).
  useEffect(() => {
    if (!live) {
      void store.loader.load('normalized');
      void store.loader.load('raw');
    }
  }, [live, store]);
  // A dropped or refused events socket misses entries (they are not replayed): read them from the store (VM-2177).
  useResync(() => {
    void store.loader.load('normalized');
    void store.loader.load('raw');
  });
  useEventListener((e) => {
    if (e.type !== 'run.event') return;
    const data = e.data as { run_id?: string; entries?: unknown } | undefined;
    if (data?.run_id !== runId || !Array.isArray(data.entries)) return;
    store.loader.live(data.entries as Parameters<TranscriptLoader['live']>[0]);
  });
  return snap;
}

/** A run's transcript, loaded and live (task 66 embeds it in the run page). */
export function RunTranscript({
  runId,
  live,
  ended = false,
  boxed = false,
  fit = false,
  empty,
  offline = false,
  lean = false,
}: {
  runId: string;
  live: boolean;
  /** The run is over (not asleep): messages it never got are marked (VM-2631). */
  ended?: boolean;
  /** Simple mode's run page (VM-2201): see {@link TranscriptView}'s `lean`. */
  lean?: boolean;
  /**
   * The run's node stopped reporting (VM-1233): the transcript stays subscribed (it catches up once the node is back),
   * but the toolbar drops the pulsing "live" dot; the run page's header says that the node is offline (VM-2743).
   */
  offline?: boolean;
  boxed?: boolean;
  /** With `boxed`: the box ends above what follows it in its `[data-fit-column]` (VM-937). */
  fit?: boolean;
  /** What an ended run without a transcript says instead of "This run has no transcript." (VM-371). */
  empty?: ReactNode;
}) {
  const snap = useRunTranscript(runId, live);
  // The owner's messages (takeover, task 552) between the provider's blocks.
  const inputs = useOwnerInputs(runId);
  const delivery = useRunDelivery(runId, live);
  // `facts` is mutated in place; the snapshot object changes with every update (`factsVersion`).
  const blocks = useMemo(
    () =>
      withCompactionState(
        mergeByTime(buildBlocks(snap.items, snap.facts), ownerBlocks(inputs.data ?? [], delivery.data?.items, ended)),
        live,
      ),
    [snap, inputs.data, delivery.data, live, ended],
  );
  return (
    <TranscriptView
      blocks={blocks}
      live={live}
      offline={offline}
      boxed={boxed}
      fit={fit}
      loading={snap.loading}
      error={snap.error ? errorMessage(snap.error) : null}
      onRetry={() => void snap.retry()}
      empty={empty}
      lean={lean}
    />
  );
}

// ── view ──────────────────────────────────────────────────────────────────

export type TranscriptFilter = 'all' | 'mine' | 'messages' | 'tools' | 'problems';

/** Blocks of the kind, or cards of requests from runs with work of the kind in them (VM-3159). */
const orInCards = (match: (b: Block) => boolean) => (b: Block) =>
  b.type === 'worker_events' ? b.cards.some((c) => c.steps.some(match)) : match(b);

const FILTERS: { id: TranscriptFilter; label: string; match: (b: Block) => boolean }[] = [
  { id: 'all', label: 'All', match: () => true },
  // Without the requests from runs that need nothing of the owner (VM-3159); offered in chats that have such cards.
  { id: 'mine', label: 'My conversation', match: (b) => !quietCards(b) },
  {
    id: 'messages',
    label: 'Messages',
    match: (b) =>
      b.type === 'message' ||
      b.type === 'owner' ||
      b.type === 'result' ||
      b.type === 'compaction' ||
      b.type === 'compacting' ||
      b.type === 'wakeup' ||
      b.type === 'chat_request' ||
      b.type === 'chat_asked' ||
      b.type === 'confirmation' ||
      b.type === 'worker_events' ||
      b.type === 'stopped' ||
      b.type === 'superseded',
  },
  {
    id: 'tools',
    label: 'Tools',
    match: orInCards(
      (b) =>
        b.type === 'tool' ||
        b.type === 'todos' ||
        b.type === 'background' ||
        (b.type === 'superseded' && b.blocks.some((x) => x.type === 'tool')),
    ),
  },
  {
    id: 'problems',
    label: 'Problems',
    match: orInCards(
      (b) =>
        (b.type === 'error' && !b.resumeLost) ||
        b.type === 'limit' ||
        (b.type === 'compacting' && b.failed) ||
        (b.type === 'result' && !b.ok) ||
        (b.type === 'background' && b.status === 'failed') ||
        (b.type === 'tool' && b.result !== undefined && !b.result.ok),
    ),
  },
];

interface ToolbarProps {
  /** The filters offered. */
  filters: typeof FILTERS;
  filter: TranscriptFilter;
  setFilter: (f: TranscriptFilter) => void;
  counts: Record<TranscriptFilter, number>;
  expandAll: boolean;
  setExpandAll: (on: boolean) => void;
  live: boolean;
  /** Live, but the node does not report (VM-1233): no pulsing dot. */
  offline?: boolean;
  stats: ReturnType<typeof statsOf>;
  /** The chat status bar's form (task VM-76): a segmented control (a select on phones), stats popover; Expand all is in the chat's ⋯ menu. */
  compact?: boolean;
  /** Simple mode's chat (VM-2203): no filter, Expand all or stats (the chat's ⋯ menu has them); the not-live dot stays. */
  plain?: boolean;
  /** Simple mode's run page (VM-2201): All · Messages · Problems, no Tools chip, Expand all or stats; the live dot stays. */
  lean?: boolean;
}

function TranscriptToolbar({
  filters,
  filter,
  setFilter,
  counts,
  expandAll,
  setExpandAll,
  live,
  offline = false,
  stats,
  compact,
  plain = false,
  lean = false,
}: ToolbarProps) {
  // The events socket is down or refused (VM-2177): the transcript is not live, say so instead of pulsing "live". A
  // chat (compact) says it while its session sleeps too: a reply would not show until the socket is back or polled.
  const socket = useLiveState();
  const mark = live || compact ? notLiveMark(socket) : null;
  const socketDown = mark !== null;
  const markTitle =
    mark === 'polling'
      ? 'Not live: live updates are unavailable, new messages show within 15 s'
      : 'Not live: reconnecting to the master, new messages show once it is back';
  const liveDot = mark ? (
    <span
      className="inline-flex items-center gap-1 text-yellow"
      data-testid="transcript-reconnecting"
      title={markTitle}
    >
      <span className="size-1.5 rounded-full bg-yellow" aria-hidden="true" /> {mark}
    </span>
  ) : !live || offline ? null : (
    <span className="inline-flex items-center gap-1 text-green">
      <span className="size-1.5 animate-pulse rounded-full bg-green" aria-hidden="true" /> live
    </span>
  );
  // Same counts as the filter chips, so "Messages 2" never sits beside "1 msg" (task 342).
  const counted = `${counts.messages} msg · ${plural(counts.tools, 'tool')}`;
  const usage = `${tokens(stats.input)} in · ${tokens(stats.output)} out · ${tokens(stats.cache)} cache`;
  // Simple mode (VM-2203), in the chat's bar and inline (earlier sessions): only the not-live dot.
  if (plain) {
    return socketDown ? (
      <span
        role="img"
        aria-label={markTitle}
        title={markTitle}
        data-testid="transcript-reconnecting"
        className="inline-flex size-4 shrink-0 items-center justify-center"
      >
        <span className="size-2 rounded-full bg-yellow" aria-hidden="true" />
      </span>
    ) : null;
  }
  if (compact) {
    return (
      <div className="flex min-w-0 items-center gap-1.5">
        {/* The chat bar is full: a labelled dot; the shell's banner or status strip says it in words. */}
        {socketDown ? (
          <span
            role="img"
            aria-label={markTitle}
            title={markTitle}
            data-testid="transcript-reconnecting"
            className="inline-flex size-4 shrink-0 items-center justify-center"
          >
            <span className="size-2 rounded-full bg-yellow" aria-hidden="true" />
          </span>
        ) : null}
        <StatsPopover live={live && !offline} summary={stats.cost !== null ? usd(stats.cost) : counted}>
          <p>{counted}</p>
          <p title="input / output tokens (cache read + write)">{usage}</p>
          {stats.cost !== null ? <p>{`cost ${usd(stats.cost)}`}</p> : null}
        </StatsPopover>
        <div
          role="radiogroup"
          aria-label="Show"
          className="hidden shrink-0 rounded-md border border-bd bg-s2 p-0.5 @4xl:inline-flex"
        >
          {filters.map((f, i) => (
            <button
              key={f.id}
              type="button"
              role="radio"
              aria-checked={filter === f.id}
              tabIndex={rovingTabIndex(filters, i, (x) => x.id === filter)}
              onClick={() => setFilter(f.id)}
              className={`inline-flex h-6 items-center gap-1 rounded px-2 text-[12px] ${
                filter === f.id ? 'bg-s3 font-semibold text-tx' : 'text-tx2 hover:text-tx'
              }`}
            >
              {f.label}
              <span className="font-mono text-[11px] text-tx3">{counts[f.id]}</span>
            </button>
          ))}
        </div>
        <select
          aria-label="Show"
          value={filter}
          onChange={(e) => setFilter(e.target.value as TranscriptFilter)}
          className="h-8 min-w-28 shrink-0 rounded-md border border-bd bg-s2 px-2 text-[12px] text-tx [field-sizing:content] max-md:h-11 @4xl:hidden"
        >
          {filters.map((f) => (
            <option key={f.id} value={f.id}>{`${f.label} ${counts[f.id]}`}</option>
          ))}
        </select>
      </div>
    );
  }
  if (lean) {
    return (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className={`flex min-w-0 gap-1.5 overflow-x-auto max-md:-mx-3 max-md:px-3 ${SCROLL_FADE}`}>
          {filters
            .filter((f) => f.id !== 'tools')
            .map((f) => (
              <Chip key={f.id} active={filter === f.id} onClick={() => setFilter(f.id)} count={counts[f.id]}>
                {f.label}
              </Chip>
            ))}
        </div>
        {liveDot ? <p className="flex items-center font-mono text-[12px] text-tx3">{liveDot}</p> : null}
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <div className={`flex min-w-0 gap-1.5 overflow-x-auto max-md:-mx-3 max-md:px-3 ${SCROLL_FADE}`}>
        {filters.map((f) => (
          <Chip key={f.id} active={filter === f.id} onClick={() => setFilter(f.id)} count={counts[f.id]}>
            {f.label}
          </Chip>
        ))}
        <Chip active={expandAll} onClick={() => setExpandAll(!expandAll)}>
          Expand all tool calls
        </Chip>
      </div>
      {/* No message or token counts (VM-2743): the chips count, usage stands under each turn. */}
      {liveDot ? <p className="flex items-center font-mono text-[12px] text-tx3">{liveDot}</p> : null}
    </div>
  );
}

/** The session's stats in the chat status bar (task VM-76): live dot and cost; the full numbers in a popover. */
function StatsPopover({ live, summary, children }: { live: boolean; summary: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (e.type === 'keydown' && (e as globalThis.KeyboardEvent).key !== 'Escape') return;
      if (e.type === 'pointerdown' && root.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', close);
    };
  }, [open]);
  return (
    <div ref={root} className="relative hidden shrink-0 @xl:block">
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Session stats: ${summary}`}
        title="Session stats"
        onClick={() => setOpen(!open)}
        className="inline-flex h-7 items-center gap-1.5 rounded-md px-1.5 font-mono text-[12px] text-tx3 hover:bg-s2"
      >
        {live ? <span className="size-1.5 animate-pulse rounded-full bg-green" aria-hidden="true" /> : null}
        {summary}
      </button>
      {open ? (
        <div
          role="dialog"
          aria-label="Session stats"
          className="absolute right-0 z-30 mt-1 flex w-max flex-col gap-1 rounded-lg border border-bd bg-s1 p-3 font-mono text-[12px] text-tx2 shadow-xl"
        >
          {live ? <p className="text-green">live</p> : null}
          {children}
        </div>
      ) : null}
    </div>
  );
}

/** Expand all tool calls, controlled from outside the transcript. */
export interface ExpandAllControl {
  on: boolean;
  set: (on: boolean) => void;
}

/** "My conversation" of a chat with requests from runs, switched from outside the transcript (VM-3159). */
export type OnlyMineControl = ExpandAllControl;

export function TranscriptView({
  blocks: allBlocks,
  live = false,
  offline = false,
  loading = false,
  error = null,
  onRetry,
  defaultExpanded = [],
  boxed = false,
  fit = false,
  toolbarIn,
  empty,
  plain = false,
  lean = false,
  onStats,
  onExpandAll,
  onOnlyMine,
}: {
  blocks: readonly Block[];
  /**
   * Simple mode's run page (VM-2201): no session line or per-turn usage rows, tool calls collapsed (Expand all does
   * not apply), and the toolbar without the Tools chip and Expand all.
   */
  lean?: boolean;
  /**
   * Simple mode's chat (VM-2203): the conversation, not the session — no session, usage or "turn finished" rows, tool
   * calls folded into "n steps" rows (failed ones never), no filter, Expand all or stats in the toolbar.
   */
  plain?: boolean;
  /** The session's stats whenever they change (the chat's ⋯ menu shows them in simple mode). */
  onStats?: (stats: TranscriptStats) => void;
  /** Whether all tool calls are expanded and its switch, for the chat's ⋯ menu (VM-2766); null once unmounted. */
  onExpandAll?: (control: ExpandAllControl | null) => void;
  /** The filter "My conversation" for the chat's ⋯ menu (simple mode has no filter bar); null = nothing to leave out. */
  onOnlyMine?: (control: OnlyMineControl | null) => void;
  live?: boolean;
  /** Live, but the run's node does not report (VM-1233): the toolbar shows no "live" dot. */
  offline?: boolean;
  /** The empty text of an ended run without a transcript (default "This run has no transcript."). */
  empty?: ReactNode;
  /**
   * Chats (task VM-76): the filters and stats render compactly into this element (the chat's sticky status bar)
   * instead of above the transcript; `null` while that element is not mounted yet. Unset: inline, as on run pages.
   */
  toolbarIn?: HTMLElement | null;
  /**
   * Scroll inside an own bounded box instead of with the page (Run › Live, task 354): following the end then never
   * scrolls the page, so the monitor above the transcript stays in view on a phone.
   */
  boxed?: boolean;
  /**
   * With `boxed` (run page, VM-937): the box is as tall as the space above what follows it in its `[data-fit-column]`
   * (the composer), so its newest rows are never under the composer and the page needs no scrolling.
   */
  fit?: boolean;
  loading?: boolean;
  error?: string | null;
  /** Reads the transcript again; a Retry beside the error (VM-2091). */
  onRetry?: () => void;
  /** Keys of tool rows expanded initially (tests, deep links). */
  defaultExpanded?: readonly string[];
}) {
  const [filter, setFilter] = useState<TranscriptFilter>('all');
  // The running turn's live usage (task VM-938) counts in the stats but is no row.
  // The answer to a message the owner edited is one collapsed row (task VM-1415).
  const blocks = useMemo(() => withSuperseded(allBlocks.filter((b) => !(b.type === 'usage' && b.live))), [allBlocks]);
  const [expanded, setExpanded] = useState(() => new Set(defaultExpanded));
  // Tool call groups (VM-51): collapsed unless a call failed or "Expand all tool calls" is on (remembered); the
  // owner's own toggles win.
  const [expandAllState, setExpandAllState] = useState(readExpandAll);
  // Simple mode has no Expand all control: its remembered expert choice does not apply (VM-2203).
  const expandAll = expandAllState && !plain && !lean;
  const [groupOpen, setGroupOpen] = useState(() => new Map<string, boolean>());
  const setExpandAll = useCallback((on: boolean) => {
    setExpandAllState(on);
    setGroupOpen(new Map());
    writeExpandAll(on);
  }, []);
  useEffect(() => {
    onExpandAll?.({ on: expandAll, set: setExpandAll });
    return () => onExpandAll?.(null);
  }, [onExpandAll, expandAll, setExpandAll]);
  const toggleGroup = useCallback((key: string, open: boolean) => setGroupOpen((m) => new Map(m).set(key, open)), []);
  const toggle = useCallback(
    (key: string) =>
      setExpanded((s) => {
        const n = new Set(s);
        if (n.has(key)) n.delete(key);
        else n.add(key);
        return n;
      }),
    [],
  );
  const hasCards = useMemo(() => blocks.some((b) => b.type === 'worker_events'), [blocks]);
  const filters = useMemo(() => (hasCards ? FILTERS : FILTERS.filter((f) => f.id !== 'mine')), [hasCards]);
  useEffect(() => {
    onOnlyMine?.(hasCards ? { on: filter === 'mine', set: (on) => setFilter(on ? 'mine' : 'all') } : null);
    return () => onOnlyMine?.(null);
  }, [onOnlyMine, hasCards, filter]);
  const counts = useMemo(() => {
    const c: Record<TranscriptFilter, number> = { all: blocks.length, mine: 0, messages: 0, tools: 0, problems: 0 };
    for (const b of blocks) for (const f of FILTERS) if (f.id !== 'all' && f.match(b)) c[f.id]++;
    return c;
  }, [blocks]);
  const shown = useMemo(() => {
    const f = FILTERS.find((x) => x.id === filter)!;
    return filter === 'all' ? blocks : blocks.filter(f.match);
  }, [blocks, filter]);
  const stats = useMemo(() => statsOf(allBlocks), [allBlocks]);
  useEffect(() => onStats?.(stats), [stats, onStats]);
  // Running tool: the last tool call of a live run while it has no result.
  const lastTool = useMemo(() => {
    if (!live) return undefined;
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i]!;
      const tool = b.type === 'worker_events' ? b.cards.at(-1)!.steps.findLast((x) => x.type === 'tool') : b;
      if (tool?.type === 'tool') return tool.result ? undefined : tool.key;
    }
    return undefined;
  }, [blocks, live]);

  const toolbar = { filters, filter, setFilter, counts, expandAll, setExpandAll, live, offline, stats, plain, lean };
  // The read failed before anything arrived: nothing is known, so no empty-state sentence and no zero counts.
  const unknown = !!error && blocks.length === 0;

  const items = useMemo(
    () =>
      withDays(
        plain
          ? plainItems(shown)
          : groupTools(lean ? shown.filter((b) => b.type !== 'session' && b.type !== 'usage') : shown),
      ),
    [shown, plain, lean],
  );
  const isOpen = useCallback(
    (g: ToolGroup) =>
      groupOpen.get(g.key) ?? (expandAll || g.tools.some((t) => (t.result && !t.result.ok) || expanded.has(t.key))),
    [groupOpen, expandAll, expanded],
  );
  const keyOf = useCallback((i: number) => items[i]!.key, [items]);
  const estimate = useCallback(
    (i: number) => {
      const b = items[i]!;
      if (b.type === 'day') return 36;
      if (b.type === 'group') {
        if (!isOpen(b)) return 48;
        return 52 + b.tools.reduce((n, t) => n + estimateHeight(t) + (expanded.has(t.key) ? 160 : 0) + 4, 0);
      }
      if (b.type === 'worker_events') return workerEventsHeight(b.cards, (k) => groupOpen.get(k));
      if (b.type === 'superseded' && expanded.has(b.key)) {
        return 52 + b.blocks.reduce((n, x) => n + estimateHeight(x) + 12, 0);
      }
      return expanded.has(b.key) ? estimateHeight(b) + 160 : estimateHeight(b);
    },
    [items, expanded, isOpen, groupOpen],
  );
  const render = useCallback(
    (i: number) => {
      const b: ViewItem = items[i]!;
      if (b.type === 'day') return <DayDivider at={b.at} />;
      if (b.type === 'worker_events') {
        return (
          <WorkerEvents
            cards={b.cards}
            openOf={(k) => groupOpen.get(k)}
            onToggle={toggleGroup}
            renderSteps={(steps) => <InnerBlocks blocks={steps} running={lastTool} plain={plain} />}
          />
        );
      }
      return b.type === 'group' ? (
        <ToolGroupRow
          group={b}
          open={isOpen(b)}
          onToggleGroup={toggleGroup}
          expanded={expanded}
          onToggle={toggle}
          running={lastTool}
          plain={plain}
        />
      ) : (
        <BlockRow block={b} open={expanded.has(b.key)} onToggle={toggle} running={b.key === lastTool} plain={plain} />
      );
    },
    [items, expanded, toggle, lastTool, isOpen, toggleGroup, plain, groupOpen],
  );

  return (
    <section aria-label="Transcript" className="flex min-w-0 flex-col gap-3">
      {/* No events at all on an ended run (VM-393): only the empty state, no filters and no zero stats. A failed read
          with nothing read (VM-2091): only the error — the transcript is unknown, not empty. */}
      {blocks.length === 0 && ((!live && !loading) || unknown) ? null : toolbarIn === undefined ? (
        <TranscriptToolbar {...toolbar} />
      ) : toolbarIn ? (
        createPortal(<TranscriptToolbar {...toolbar} compact />, toolbarIn)
      ) : null}
      {error ? (
        <p
          role="alert"
          className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-red/40 px-3 py-2 text-[13px] text-red"
        >
          <span className="min-w-0 break-words">{`Transcript could not be loaded: ${error}`}</span>
          {onRetry ? (
            <button type="button" className="text-blue hover:underline max-md:min-h-11" onClick={onRetry}>
              Retry
            </button>
          ) : null}
        </p>
      ) : null}
      {unknown ? null : shown.length === 0 ? (
        <p className="rounded-lg border border-dashed border-bd bg-s1 px-4 py-6 text-center text-[13px] text-tx2">
          {loading
            ? 'Loading the transcript…'
            : filter !== 'all'
              ? 'Nothing of this kind in the transcript.'
              : live
                ? 'The agent has not said anything yet. Its messages and tool calls appear here as they happen.'
                : (empty ?? 'This run has no transcript.')}
        </p>
      ) : (
        <TranscriptBox boxed={boxed} fit={fit}>
          <VirtualList
            count={items.length}
            keyOf={keyOf}
            estimate={estimate}
            render={render}
            follow={live}
            jumpLabel={live ? 'Jump to latest' : 'Jump to end'}
          />
        </TranscriptBox>
      )}
      {loading && shown.length > 0 ? <p className="text-[12px] text-tx3">Loading more…</p> : null}
    </section>
  );
}

const EXPAND_KEY = 'vm-expand-tool-calls';

function readExpandAll(): boolean {
  try {
    return globalThis.localStorage?.getItem(EXPAND_KEY) === '1';
  } catch {
    return false;
  }
}

function writeExpandAll(on: boolean): void {
  try {
    globalThis.localStorage?.setItem(EXPAND_KEY, on ? '1' : '0');
  } catch {
    // storage disabled: the choice lasts for this view only
  }
}

/** `12 s`, `1 min 5 s`, `2 min` (group headers). */
export function shortDuration(ms: number): string {
  if (ms < 1000) return '';
  // Rounded before the split: 119.7 s is `2 min`, never `1 min 60 s` (VM-2692).
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  return `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}`;
}

/**
 * Consecutive tool calls as one row (VM-51): `7 tool calls · Bash ×4, Read ×2, Edit · 12 s`, a spinner while one
 * runs (with that call's summary), a red mark when one failed. Open, it lists the calls as usual. Collapsed, the calls'
 * names and arguments stay in the page as `hidden="until-found"`, so the browser's find opens the group on a match.
 */
function ToolGroupRow({
  group,
  open,
  onToggleGroup,
  expanded,
  onToggle,
  running,
  plain = false,
}: {
  group: ToolGroup;
  open: boolean;
  onToggleGroup: (key: string, open: boolean) => void;
  expanded: ReadonlySet<string>;
  onToggle: (key: string) => void;
  running: string | undefined;
  /** Simple mode (VM-2203): "n steps", without the tool names and the duration. */
  plain?: boolean;
}) {
  const s = groupSummary(group.tools);
  const live = running ? group.tools.find((t) => t.key === running) : undefined;
  const done = group.tools.every((t) => t.result);
  const hiddenRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = hiddenRef.current;
    if (!el) return;
    el.setAttribute('hidden', 'until-found');
    const onMatch = () => onToggleGroup(group.key, true);
    el.addEventListener('beforematch', onMatch);
    return () => el.removeEventListener('beforematch', onMatch);
  }, [open, group.key, onToggleGroup]);
  const icon = live ? (
    <Loader2 size={14} className="animate-spin text-blue" aria-label="running" />
  ) : s.failed ? (
    <X size={14} className="text-red" aria-label={`${s.failed} failed`} />
  ) : done ? (
    <Check size={14} className="text-green" aria-label="all succeeded" />
  ) : (
    <Circle size={12} className="text-tx3" aria-hidden="true" />
  );
  const panel = `group-${group.key}`;
  const latest = live ?? group.tools.at(-1)!;
  return (
    <div className="min-w-0 rounded-md border border-bd bg-s1" data-tool-group={s.count}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? panel : undefined}
        onClick={() => onToggleGroup(group.key, !open)}
        title={fullTime(group.at)}
        className="flex min-h-9 w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 px-2.5 py-1.5 text-start hover:bg-s2 max-md:min-h-11"
      >
        <ChevronRight
          size={14}
          aria-hidden="true"
          className={`shrink-0 text-tx3 transition-transform ${open ? 'rotate-90' : ''}`}
        />
        <span className="flex w-4 shrink-0 justify-center">{icon}</span>
        {plain ? (
          <span className="min-w-0 flex-1 text-[12px] font-semibold text-tx2">
            {s.count === 1 ? '1 step' : `${s.count} steps`}
          </span>
        ) : (
          <>
            <span className="shrink-0 text-[12px] font-semibold">{`${s.count} tool calls`}</span>
            <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-tx2">{s.names}</span>
          </>
        )}
        {s.failed ? <span className="shrink-0 font-mono text-[11px] text-red">{`${s.failed} failed`}</span> : null}
        {!plain && shortDuration(s.durationMs) ? (
          <span className="shrink-0 font-mono text-[11px] text-tx3">{shortDuration(s.durationMs)}</span>
        ) : null}
        {live && !open ? (
          <span className="basis-full truncate pl-[44px] font-mono text-[11px] text-tx2">
            {`${latest.label} ${latest.args}`}
          </span>
        ) : null}
      </button>
      {open ? (
        <div id={panel} className="flex min-w-0 flex-col gap-1 border-t border-bd p-1.5">
          {group.tools.map((t) => (
            <ToolRow key={t.key} block={t} open={expanded.has(t.key)} onToggle={onToggle} running={t.key === running} />
          ))}
        </div>
      ) : (
        <div ref={hiddenRef} hidden className="px-2.5 pb-1.5 font-mono text-[12px] text-tx2">
          {group.tools.map((t) => (
            <p key={t.key} className="truncate">{`${t.label} ${t.args}`}</p>
          ))}
        </div>
      )}
    </div>
  );
}

type TurnUsage = Extract<Block, { type: 'usage' }>['usage'];

/**
 * The number groups of a per-turn usage line (VM-385): "4 in", "73 out", "37k cache", optional reasoning and cost —
 * rendered with "·" between them, the same separators as the status bar's session stats.
 */
export function usageParts(usage: TurnUsage): string[] {
  const parts = [
    `${tokens(usage.input)} in`,
    `${tokens(usage.output)} out`,
    `${tokens(usage.cache_read + usage.cache_write)} cache`,
  ];
  if (usage.reasoning) parts.push(`${tokens(usage.reasoning)} reasoning`);
  if (usage.cost_usd !== undefined) parts.push(usd(usage.cost_usd));
  return parts;
}

type OwnerBlock = Extract<Block, { type: 'owner' }>;

/**
 * How an owner block renders (VM-368, DESIGN §4): an ordinary `message` from a person is the right-aligned s3 bubble of
 * `TranscriptMessage`; a steer, takeover, kill or other action — and anything the system says — is a `SteerEvent`.
 */
export function ownerBlockStyle(block: Pick<OwnerBlock, 'action' | 'by'>): 'bubble' | 'steer' {
  return block.action === 'message' && block.by !== 'system' ? 'bubble' : 'steer';
}

function OwnerBubble({ block }: { block: OwnerBlock }) {
  // Edit of the owner's last sent message (task VM-1415).
  const edit = useOwnerEdit();
  const editable = Boolean(edit && block.inputId && edit.inputId === block.inputId && !block.parts?.length);
  const editing = Boolean(edit && block.inputId && edit.editing === block.inputId);
  return (
    <div className="flex justify-end px-1">
      <article
        data-owner-message
        {...(block.supersededBy ? { 'data-superseded': '' } : {})}
        {...(editing ? { 'data-editing': '' } : {})}
        className={`max-w-[min(85%,72ch)] min-w-0 rounded-lg bg-s3 px-3 py-2 ${block.dropped || block.supersededBy ? 'opacity-60' : ''} ${editing ? 'ring-1 ring-ac' : ''}`}
      >
        <p className="flex flex-wrap items-center justify-end gap-x-1.5 gap-y-0.5 text-right font-mono text-[11px] text-tx3">
          <span>
            {block.by && block.by !== 'owner' ? `${block.by} · ` : 'owner · '}
            <time dateTime={block.at} title={messageFullTime(block.at)}>
              {messageTime(block.at)}
            </time>
          </span>
          {block.edited ? (
            <span className="rounded-sm bg-s2 px-1 font-sans text-[11px] text-tx2" title="You edited this message">
              edited
            </span>
          ) : null}
          {block.supersededBy ? (
            <span
              className="rounded-sm bg-s2 px-1 font-sans text-[11px] text-tx2"
              title="You edited this message; the edited version below replaced it"
            >
              replaced by an edit
            </span>
          ) : null}
          {editable && !editing ? (
            <button
              type="button"
              onClick={() => edit!.start(block.inputId!, block.text)}
              title="Edit this message: the reply is stopped and answered again from the edited text"
              aria-label="Edit message"
              className="inline-flex items-center gap-1 rounded-sm px-1 font-sans text-[11px] text-tx2 hover:bg-s2 hover:text-tx max-md:min-h-9 max-md:px-2"
            >
              <Pencil size={11} aria-hidden="true" />
              Edit
            </button>
          ) : null}
          {editing ? <span className="font-sans text-[11px] text-ac">editing…</span> : null}
          {/* A message the agent never got (task VM-173). */}
          {block.dropped ? (
            <span className="ml-1.5 rounded-sm bg-s2 px-1 font-sans text-[11px] text-tx2">
              not delivered · {block.dropped}
            </span>
          ) : null}
        </p>
        {block.parts?.length ? (
          // Queued messages the agent got together as one input (task VM-1416): one bubble, a rule between them.
          <ol data-owner-parts={block.parts.length} className="mt-0.5 flex flex-col divide-y divide-bd">
            {block.parts.map((p) => (
              <li key={p.key} data-owner-part className="min-w-0 py-1.5 first:pt-0 last:pb-0">
                {p.by !== block.by ? <p className="font-mono text-[11px] text-tx3">{p.by ?? 'owner'}</p> : null}
                {p.text ? (
                  <p className="text-[13px] break-words whitespace-pre-wrap max-md:text-[14px]">
                    <TaskKeyText text={p.text} />
                  </p>
                ) : null}
                {p.attachments?.length ? <OwnerAttachments items={p.attachments} /> : null}
              </li>
            ))}
          </ol>
        ) : (
          <>
            {block.text ? (
              <p className="mt-0.5 text-[13px] break-words whitespace-pre-wrap max-md:text-[14px]">
                <TaskKeyText text={block.text} />
              </p>
            ) : null}
            {block.attachments?.length ? <OwnerAttachments items={block.attachments} /> : null}
          </>
        )}
      </article>
    </div>
  );
}

const ANSWER_VERB: Record<ChatRequestMessageVerb, string> = {
  answered: 'answered',
  finished: 'finished',
  dismissed: 'dismissed',
  fired: 'follow-up fired',
  'cannot happen': 'follow-up cannot happen',
  expired: 'follow-up expired',
};

/**
 * A chat request's answer as the session got it (VM-1150): a compact row — who, what happened, when, the request's
 * title and one readable line per question, field or item — instead of the delivery text with its JSON block, which
 * stays one tap away ("Message sent to the agent").
 */
export function ChatAnswerRow({ block, answer }: { block: OwnerBlock; answer: OwnerAnswer }) {
  const lines = chatRequestAnswerLines(answer.kind, answer.answer, answer.request?.spec, answer.summary);
  const who = block.by && block.by !== 'owner' ? block.by : 'owner';
  const bad = answer.verb === 'dismissed' || answer.verb === 'expired' || answer.verb === 'cannot happen';
  return (
    <div className="flex justify-end px-1">
      <article
        data-chat-answer={answer.requestId}
        className={`max-w-[min(85%,72ch)] min-w-0 rounded-lg border border-bd bg-s2 px-3 py-2 ${block.dropped ? 'opacity-60' : ''}`}
      >
        <p className="flex min-w-0 items-center justify-end gap-1.5 font-mono text-[11px] text-tx3">
          {bad ? (
            <X size={12} className="shrink-0" aria-hidden="true" />
          ) : (
            <CircleCheck size={12} className="shrink-0 text-green" aria-hidden="true" />
          )}
          <span className="min-w-0 truncate">
            {`${who} · ${ANSWER_VERB[answer.verb]} · `}
            <time dateTime={block.at} title={messageFullTime(block.at)}>
              {messageTime(block.at)}
            </time>
          </span>
          {block.dropped ? (
            <span className="shrink-0 rounded-sm bg-s3 px-1 font-sans text-[11px] text-tx2">
              not delivered · {block.dropped}
            </span>
          ) : null}
        </p>
        {answer.title ? (
          <p className="mt-0.5 truncate text-[12px] text-tx2" title={answer.title}>
            {answer.title}
          </p>
        ) : null}
        {lines.length ? (
          <ul className="mt-1 flex flex-col gap-0.5 text-[13px] leading-[1.45] max-md:text-[14px]">
            {lines.map((l, i) => (
              <li key={i} className="min-w-0 break-words">
                {l.label ? <span className="text-tx2">{l.label} → </span> : null}
                <span className="font-medium">
                  <TaskKeyText text={l.value} />
                </span>
              </li>
            ))}
          </ul>
        ) : null}
        <details className="mt-1">
          <summary className="cursor-pointer text-[11px] text-tx3 select-none max-md:min-h-11 max-md:content-center">
            Message sent to the agent
          </summary>
          <pre className="mt-1 max-h-64 overflow-auto rounded bg-s1 p-2 font-mono text-[11px] break-words whitespace-pre-wrap">
            {block.text}
          </pre>
        </details>
      </article>
    </div>
  );
}

/**
 * The bounded box of a boxed transcript. Its top edge fades what scrolls under it, and a padding keeps the first row
 * clear of the fade, so a half-cut line never sits under the filter bar (VM-937). `fit`: as tall as the space above
 * what follows it in its column (the run page's composer), so the newest rows never sit under that composer.
 */
function TranscriptBox({ boxed, fit, children }: { boxed: boolean; fit: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const height = useFitHeight(ref, boxed && fit);
  if (!boxed) return <>{children}</>;
  return (
    <div className="min-w-0 border-t border-bd">
      <div
        ref={ref}
        data-testid="transcript-box"
        style={height === null ? undefined : height.phone ? { height: height.px } : { maxHeight: height.px }}
        className={`min-w-0 overflow-y-auto overscroll-contain pt-3 pr-1 [mask-image:linear-gradient(to_bottom,transparent,black_12px)] ${
          height !== null ? '' : 'max-h-[min(70vh,760px)] max-md:max-h-[60vh]'
        }`}
      >
        {children}
      </div>
    </div>
  );
}

function BlockRow({
  block,
  open,
  onToggle,
  running,
  plain = false,
}: {
  block: Block;
  open: boolean;
  onToggle: (key: string) => void;
  running: boolean;
  /** Simple mode (VM-2203): a finished turn shows only its summary ("turn failed" stays). */
  plain?: boolean;
}) {
  switch (block.type) {
    case 'message':
      return (
        <article className="px-1 text-[13px] leading-[1.45] max-md:text-[14px]">
          <MessageTime at={block.at} />
          <Markdown text={block.text} className="max-w-[72ch]" breaks />
        </article>
      );
    case 'tool':
      return <ToolRow block={block} open={open} onToggle={onToggle} running={running} />;
    case 'todos':
      return <TodoList todos={block.todos} at={block.at} />;
    case 'usage':
      return (
        <p
          data-testid="usage-line"
          className="flex flex-wrap gap-x-2 px-1 font-mono text-[11px] text-tx3"
          title={`cache read ${block.usage.cache_read}, cache write ${block.usage.cache_write}`}
        >
          <span>usage</span>
          <span className="break-all">{block.model}</span>
          {/* One "·" between the number groups, like the status bar's session stats (VM-385). Each part carries its
              "·" in a 2ch lead that the group shifts out of its clipped box, so a wrapped line never starts with a
              separator (VM-719). */}
          <span className="min-w-0 overflow-hidden">
            <span data-testid="usage-parts" className="-ml-[2ch] flex flex-wrap">
              {usageParts(block.usage).map((part, i) => (
                <span key={i} className="relative pl-[2ch] before:absolute before:left-[0.5ch] before:content-['·']">
                  {part}
                </span>
              ))}
            </span>
          </span>
        </p>
      );
    case 'result':
      if (plain && block.ok) {
        return block.summary ? <Markdown text={block.summary} className="max-w-[72ch] px-1 text-[13px]" /> : null;
      }
      return (
        <div className="flex flex-col gap-1.5 border-t border-bd pt-2">
          <p className="flex items-center gap-2 text-[12px] text-tx2">
            <Pill tone={block.ok ? 'green' : 'red'}>{block.ok ? 'turn finished' : 'turn failed'}</Pill>
            {/* HH:mm:ss like the message lines (DESIGN §4 TranscriptMessage, VM-708). */}
            <span className="font-mono text-tx3" title={fullTime(block.at)}>
              {messageTime(block.at)}
            </span>
          </p>
          {block.summary ? <Markdown text={block.summary} className="max-w-[72ch] px-1 text-[13px]" /> : null}
        </div>
      );
    case 'limit':
      return (
        <Notice
          tone="yellow"
          icon={<AlertTriangle size={14} />}
          title={block.reason === 'credits' ? 'Credits exhausted' : 'Usage limit reached'}
        >
          <span className="break-words">{block.message}</span>
          {block.resetAt ? (
            <span className="font-mono text-tx3" title={fullTime(block.resetAt)}>
              {` · resets ${clock(block.resetAt)}`}
            </span>
          ) : null}
        </Notice>
      );
    case 'error':
      if (block.resumeLost) {
        return (
          <CentredDivider label={RESUME_LOST_NOTE} at={block.at}>
            <span className="text-tx2">{RESUME_LOST_NOTE}</span>
          </CentredDivider>
        );
      }
      return (
        <Notice
          tone="red"
          icon={block.auth ? <Lock size={14} /> : <X size={14} />}
          title={block.auth ? 'Login failed — re-login the account' : 'Error'}
        >
          <span className="font-mono text-[12px] break-words whitespace-pre-wrap">{block.message}</span>
        </Notice>
      );
    case 'owner': {
      // The opening message of a session that continues a lost one (task VM-1771): marked above the message.
      if (!block.resumedFrom) return <OwnerRow block={block} />;
      return (
        <div className="flex flex-col gap-2">
          <CentredDivider label={RESUMED_NOTE} at={block.at}>
            <span className="text-tx2">{RESUMED_NOTE}</span>
          </CentredDivider>
          <OwnerRow block={block} />
        </div>
      );
    }
    case 'session':
      return (
        <p className="px-1 font-mono text-[11px] text-tx3" title={`${block.sessionId} · ${fullTime(block.at)}`}>
          {`session ${block.sessionId.slice(0, 13)} · started ${ago(block.at)}`}
        </p>
      );
    case 'compaction':
      return (
        <CentredDivider label={compactionLabel(block)} at={block.at}>
          <span className="font-semibold text-tx2">{`Context compacted (${block.trigger})`}</span>
          {block.preTokens !== null ? (
            <span className="font-mono text-tx3">
              {`${tokens(block.preTokens)}${block.postTokens !== null ? ` → ~${tokens(block.postTokens)}` : ''}`}
            </span>
          ) : null}
        </CentredDivider>
      );
    case 'background':
      return <BackgroundDone block={block} />;
    case 'chat_request':
      return <ChatRequestCard request={block.request} />;
    case 'chat_asked':
      return <AskedMarker request={block.request} />;
    case 'confirmation':
      return block.calls.length > 1 ? (
        <div className="max-w-[72ch] min-w-0">
          <ConfirmationBatch group={block.calls[0].group ?? block.calls[0].id} calls={block.calls} />
        </div>
      ) : (
        <ConfirmationCard card={block.calls[0]} />
      );
    case 'wakeup':
      return (
        <p className="flex min-w-0 items-start gap-1.5 px-1 text-[12px] text-tx2" title={fullTime(block.at)}>
          <AlarmClock size={13} className="mt-px shrink-0 text-yellow" aria-hidden="true" />
          <span className="min-w-0 break-words">
            {block.delaySeconds === null ? (
              <span className="font-semibold text-tx">Wake-up cancelled</span>
            ) : (
              <>
                <span className="font-semibold text-tx">Wake-up scheduled</span>
                {` · ${wakeDelay(block.delaySeconds)} (${clock(new Date(Date.parse(block.at) + block.delaySeconds * 1000).toISOString())})`}
              </>
            )}
            {block.reason ? <span className="text-tx3">{` — ${block.reason}`}</span> : null}
          </span>
        </p>
      );
    case 'stopped':
      return (
        <CentredDivider label="Reply stopped" at={block.at}>
          <Square size={11} className="shrink-0 text-tx2" aria-hidden="true" />
          <span className="font-semibold text-tx2">{`Reply stopped${block.by && block.by !== 'owner' ? ` by ${block.by}` : ''}`}</span>
        </CentredDivider>
      );
    case 'superseded':
      return <SupersededAnswer block={block} open={open} onToggle={onToggle} />;
    case 'worker_events':
      return null; // Its row is the list's own (its cards keep their state there).
    case 'compacting':
      return block.failed ? (
        <CentredDivider label="Compaction failed" at={block.at} tone="red">
          <span className="font-semibold text-red">Compaction failed</span>
        </CentredDivider>
      ) : (
        <PendingDivider label="Compacting context…" since={block.at} />
      );
  }
}

/** Blocks inside a row (a superseded answer, the work on a request): like any other row, without virtualisation. */
function InnerBlocks({
  blocks,
  running,
  plain = false,
}: {
  blocks: readonly Block[];
  running?: string | undefined;
  plain?: boolean;
}) {
  const [inner, setInner] = useState(() => new Set<string>());
  const set = (key: string, on: boolean) =>
    setInner((s) => {
      const n = new Set(s);
      if (on) n.add(key);
      else n.delete(key);
      return n;
    });
  const toggle = (key: string) => set(key, !inner.has(key));
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {(plain ? plainItems(blocks) : groupTools(blocks)).map((b) =>
        b.type === 'group' ? (
          <ToolGroupRow
            key={b.key}
            group={b}
            open={inner.has(b.key)}
            onToggleGroup={set}
            expanded={inner}
            onToggle={toggle}
            running={running}
            plain={plain}
          />
        ) : (
          <BlockRow
            key={b.key}
            block={b as Block}
            open={inner.has(b.key)}
            onToggle={toggle}
            running={b.key === running}
            plain={plain}
          />
        ),
      )}
    </div>
  );
}

/**
 * The answer to a message the owner edited (task VM-1415): collapsed to one row, the blocks inside on demand (an answer
 * is short next to a whole session).
 */
function SupersededAnswer({
  block,
  open,
  onToggle,
}: {
  block: Extract<Block, { type: 'superseded' }>;
  open: boolean;
  onToggle: (key: string) => void;
}) {
  const messages = block.blocks.filter((b) => b.type === 'message').length;
  const tools = block.blocks.filter((b) => b.type === 'tool').length;
  const what = [messages ? plural(messages, 'message') : null, tools ? plural(tools, 'tool call') : null].filter(
    Boolean,
  );
  return (
    <div data-superseded-answer className="rounded-md border border-dashed border-bd">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => onToggle(block.key)}
        className="flex w-full min-w-0 items-center gap-2 px-3 py-2 text-start text-[12px] text-tx2 hover:bg-s2 max-md:min-h-11"
      >
        <ChevronRight
          size={13}
          className={`shrink-0 transition-transform ${open ? 'rotate-90' : ''}`}
          aria-hidden="true"
        />
        <span className="min-w-0 flex-1">
          <span className="font-semibold text-tx2">Earlier answer</span>
          <span className="text-tx3">
            {` · superseded by your edit${block.stopped ? ' · stopped' : ''}${what.length ? ` · ${what.join(', ')}` : ''}`}
          </span>
        </span>
        <span className="shrink-0 font-mono text-[11px] text-tx3" title={fullTime(block.at)}>
          {messageTime(block.at)}
        </span>
      </button>
      {open ? (
        <div className="border-t border-dashed border-bd px-2 py-2 opacity-75">
          <InnerBlocks blocks={block.blocks} />
        </div>
      ) : null}
    </div>
  );
}

/** Where a request was asked that was answered further down (task VM-3158): a tap goes to its card. */
function AskedMarker({ request }: { request: ChatRequest }) {
  const title = CHAT_REQUEST_KIND_RULES[request.kind].title(request.spec);
  return (
    <button
      type="button"
      data-chat-asked={request.id}
      onClick={() => revealRow(`chat-request-${request.id}`)}
      title="Go to the answer"
      className="flex max-w-full min-w-0 items-center gap-1.5 px-1 text-start text-[12px] text-tx3 hover:text-tx2 max-md:min-h-11"
    >
      <MessageSquareMore size={13} className="shrink-0" aria-hidden="true" />
      <span className="min-w-0 truncate">{`Asked: ${title}`}</span>
      <span className="shrink-0">· {request.state === 'cancelled' ? 'dismissed' : 'answered'} below</span>
      <ArrowDown size={12} className="shrink-0" aria-hidden="true" />
    </button>
  );
}

/** An owner block: a bubble, a chat request's answer row or a steer note. */
function OwnerRow({ block }: { block: OwnerBlock }) {
  // An ordinary chat message is the owner's bubble; steer notes and other actions keep the SteerEvent look (VM-368).
  // An answer to a chat request is a compact answer row, never its raw delivery text (VM-1150).
  if (block.answer) return <ChatAnswerRow block={block} answer={block.answer} />;
  if (ownerBlockStyle(block) === 'bubble') return <OwnerBubble block={block} />;
  return (
    <div
      className={`rounded-md border border-l-[3px] border-ac px-3 py-2 ${block.dropped ? 'opacity-60' : ''}`}
      style={{ background: 'color-mix(in srgb, var(--ac) 8%, transparent)' }}
    >
      <p className="font-mono text-[11px] text-ac">
        {block.by === 'system'
          ? `system · ${block.action.replace(/_/g, ' ')} · `
          : `owner · ${block.action}${block.by && block.by !== 'owner' ? ` · ${block.by}` : ''} · `}
        <time dateTime={block.at} title={messageFullTime(block.at)}>
          {messageTime(block.at)}
        </time>
        {/* A message the agent never got (task VM-173). */}
        {block.dropped ? (
          <span className="ml-1.5 rounded-sm bg-s3 px-1 font-sans text-[11px] text-tx2">
            not delivered · {block.dropped}
          </span>
        ) : null}
      </p>
      {block.text ? (
        <p className="mt-0.5 text-[13px] break-words whitespace-pre-wrap">
          <TaskKeyText text={block.text} />
        </p>
      ) : null}
      {block.attachments?.length ? <OwnerAttachments items={block.attachments} /> : null}
    </div>
  );
}

/** A resume that found no conversation (task VM-252): what happened to the message instead of an error. */
export const RESUME_LOST_NOTE =
  'The previous session could not be resumed (the provider no longer has it) — the message continued in a new session';

/** The opening message of a session that continues a lost one (task VM-1771). */
export const RESUMED_NOTE = 'Resumed after a lost session — this session started from a summary of the previous one';

/** `in 20 min`, `in 1h05`, `in 45s` from the scheduled delay. */
export function wakeDelay(seconds: number): string {
  if (seconds < 60) return `in ${Math.max(0, Math.round(seconds))}s`;
  const m = Math.round(seconds / 60);
  return m < 60 ? `in ${m} min` : `in ${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`;
}

/** A background task ended (task VM-242): status, what it was, its command and the completion summary. */
function BackgroundDone({ block }: { block: Extract<Block, { type: 'background' }> }) {
  const tone = block.status === 'completed' ? 'green' : block.status === 'failed' ? 'red' : 'gray';
  const what = block.description || block.command || 'background task';
  return (
    <div data-testid="background-done" className="flex min-w-0 flex-col gap-0.5 px-1 text-[12px]">
      <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-tx2">
        <Layers size={13} className="shrink-0 text-tx3" aria-hidden="true" />
        <Pill tone={tone}>
          {`background ${block.status}${block.status === 'failed' && block.exitCode !== null ? ` · exit ${block.exitCode}` : ''}`}
        </Pill>
        <span className="min-w-0 break-words text-tx">{what}</span>
        <span className="font-mono text-[11px] text-tx3" title={fullTime(block.at)}>
          {clock(block.at)}
        </span>
      </p>
      {block.description && block.command ? (
        <code className="block min-w-0 truncate pl-5 font-mono text-[11px] text-tx3" title={block.command}>
          {block.command}
        </code>
      ) : null}
      {block.summary ? <p className="min-w-0 pl-5 break-words text-tx3">{block.summary}</p> : null}
    </div>
  );
}

/** `Context compacted (auto) · 149k → ~12k` (task VM-77). */
export function compactionLabel(b: Extract<Block, { type: 'compaction' }>): string {
  const sizes =
    b.preTokens !== null
      ? ` · ${tokens(b.preTokens)}${b.postTokens !== null ? ` → ~${tokens(b.postTokens)}` : ''}`
      : '';
  return `Context compacted (${b.trigger})${sizes}`;
}

/** A centred divider in the message list (compaction, fresh context; task VM-77) with its time. */
export function CentredDivider({
  label,
  at,
  tone,
  children,
}: {
  label: string;
  at?: string;
  tone?: 'red';
  children: ReactNode;
}) {
  return (
    <div role="separator" aria-label={label} className="flex items-center gap-3 px-1 py-2">
      <span className={`h-px flex-1 ${tone === 'red' ? 'bg-red/50' : 'bg-bd'}`} aria-hidden="true" />
      <span className="flex max-w-[80%] min-w-0 flex-wrap items-center justify-center gap-x-2 gap-y-0.5 text-center text-[12px]">
        {children}
        {at ? (
          <span className="font-mono text-[11px] text-tx3" title={fullTime(at)}>
            {messageTime(at)}
          </span>
        ) : null}
      </span>
      <span className={`h-px flex-1 ${tone === 'red' ? 'bg-red/50' : 'bg-bd'}`} aria-hidden="true" />
    </div>
  );
}

/** Seconds since `since`, ticking every second: `0:07`, `1:12` (task VM-77). */
export function useElapsed(since: string | null): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!since) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [since]);
  if (!since) return '';
  const s = Math.max(0, Math.floor((now - Date.parse(since)) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** A running step as a divider with a spinner and the elapsed time: compacting, writing a summary (task VM-77). */
export function PendingDivider({ label, since }: { label: string; since: string }) {
  const elapsed = useElapsed(since);
  return (
    <div role="status" aria-label={label} className="flex items-center gap-3 px-1 py-2">
      <span className="h-px flex-1 bg-bd" aria-hidden="true" />
      <span className="inline-flex items-center gap-2 text-[12px] font-semibold text-tx2">
        <Loader2 size={13} className="animate-spin" aria-hidden="true" />
        {label}
        <span className="font-mono text-[11px] font-normal text-tx3">{elapsed}</span>
      </span>
      <span className="h-px flex-1 bg-bd" aria-hidden="true" />
    </div>
  );
}

/** Send time of a message (task VM-72): `22:43:16`, small and muted; the full date and time on hover. */
function MessageTime({ at }: { at: string }) {
  return (
    <p className="mb-0.5 font-mono text-[11px] text-tx3">
      <time dateTime={at} title={messageFullTime(at)}>
        {messageTime(at)}
      </time>
    </p>
  );
}

function Notice({
  tone,
  icon,
  title,
  children,
}: {
  tone: 'yellow' | 'red';
  icon: ReactNode;
  title: string;
  children: ReactNode;
}) {
  const c = `var(--${tone})`;
  return (
    <div
      className="rounded-md border px-3 py-2 text-[13px]"
      style={{
        borderColor: `color-mix(in srgb, ${c} 45%, transparent)`,
        background: `color-mix(in srgb, ${c} 8%, transparent)`,
      }}
    >
      <p className="flex items-center gap-1.5 font-semibold" style={{ color: c }}>
        {icon}
        {title}
      </p>
      <p className="mt-0.5 text-tx2">{children}</p>
    </div>
  );
}

function ToolRow({
  block,
  open,
  onToggle,
  running,
}: {
  block: Extract<Block, { type: 'tool' }>;
  open: boolean;
  onToggle: (key: string) => void;
  running: boolean;
}) {
  const r = block.result;
  const add = block.diff?.reduce((n, f) => n + f.add, 0) ?? 0;
  const del = block.diff?.reduce((n, f) => n + f.del, 0) ?? 0;
  const icon = block.vibem ? (
    <Diamond size={13} className="text-ac" fill="currentColor" aria-label="VibeMachine tool" />
  ) : r ? (
    r.ok ? (
      <Check size={14} className="text-green" aria-label="succeeded" />
    ) : (
      <X size={14} className="text-red" aria-label="failed" />
    )
  ) : running ? (
    <Loader2 size={14} className="animate-spin text-blue" aria-label="running" />
  ) : (
    <Circle size={12} className="text-tx3" aria-hidden="true" />
  );
  const panel = `tool-${block.key}`;
  return (
    <div className="min-w-0 rounded-md border border-bd bg-s2">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? panel : undefined}
        onClick={() => onToggle(block.key)}
        title={fullTime(block.at)}
        className="flex min-h-9 w-full min-w-0 items-center gap-2 px-2.5 py-1.5 text-start hover:bg-s3 max-md:min-h-11"
      >
        <span className="flex w-4 shrink-0 justify-center">{icon}</span>
        <span className="shrink-0 font-mono text-[12px] font-semibold">{block.label}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-tx2">{block.args}</span>
        {block.diff ? (
          <span className="shrink-0 font-mono text-[11px]">
            <span className="text-green">{`+${add}`}</span> <span className="text-red">{`−${del}`}</span>
          </span>
        ) : null}
        {r ? (
          <span className={`shrink-0 font-mono text-[11px] max-md:hidden ${r.ok ? 'text-green' : 'text-red'}`}>
            {resultSummary(r)}
          </span>
        ) : null}
        <ChevronRight
          size={14}
          aria-hidden="true"
          className={`shrink-0 text-tx3 transition-transform ${open ? 'rotate-90' : ''}`}
        />
      </button>
      {open ? (
        <div id={panel} className="flex min-w-0 flex-col gap-2 border-t border-bd p-2.5">
          {block.diff ? <DiffBlocks files={block.diff} /> : <ToolInput name={block.name} input={block.input} />}
          {r ? <ResultView result={r} /> : running ? <p className="text-[12px] text-tx3">Running…</p> : null}
        </div>
      ) : null}
    </div>
  );
}

function ToolInput({ name, input }: { name: string; input: unknown }) {
  const command =
    (name === 'Bash' || name === 'shell') && input && typeof input === 'object'
      ? (input as { command?: unknown }).command
      : undefined;
  if (typeof command === 'string') return <CodeBlock lang="sh" text={command} />;
  if (Array.isArray(command)) return <CodeBlock lang="sh" text={command.map(String).join(' ')} />;
  if (input === undefined) return null;
  return <CodeBlock lang="json" text={JSON.stringify(input, null, 2) ?? ''} />;
}

/** Result text shown before "Show all". */
const RESULT_PREVIEW = 4000;

function ResultView({ result }: { result: ToolResult }) {
  const [all, setAll] = useState(false);
  const diff = useMemo(() => (looksLikeDiff(result.text) ? parseUnified(result.text) : null), [result.text]);
  const long = result.text.length > RESULT_PREVIEW;
  const shown = useMemo(() => result.images.flatMap((img) => imageSrc(img) ?? []), [result.images]);
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <p
        className={`font-mono text-[11px] ${result.ok ? 'text-tx3' : 'text-red'}`}
      >{`result · ${resultSummary(result)}`}</p>
      {diff && diff.length ? (
        <DiffBlocks files={diff} />
      ) : result.text ? (
        <>
          <pre
            className={`max-h-[420px] overflow-auto rounded-md px-2.5 py-2 font-mono text-[12px] leading-[18px] whitespace-pre-wrap break-words ${
              result.ok ? '' : 'border border-red/40'
            }`}
            style={{ background: '#0B0D10', color: '#D7DBE0' }}
          >
            {all || !long ? result.text : `${result.text.slice(0, RESULT_PREVIEW)}…`}
          </pre>
          {long ? (
            <button
              type="button"
              onClick={() => setAll((a) => !a)}
              className="self-start text-[12px] text-blue hover:underline"
            >
              {all ? 'Show less' : `Show all (${tokens(result.text.length)} chars)`}
            </button>
          ) : null}
        </>
      ) : null}
      <Pictures images={shown.map((src, k) => ({ src, name: `tool-result-${k + 1}.${srcType(src)}` }))} />
      {result.images.map((img, k) =>
        imageSrc(img) ? null : (
          <span key={k} className="font-mono text-[11px] text-tx3">{`[${img.mediaType} not shown]`}</span>
        ),
      )}
    </div>
  );
}

/** The artifact holding an attachment (`GET /artifacts/:id/content`, same origin, the owner's session). */
const artifactUrl = (id: string) => `/api/v1/artifacts/${encodeURIComponent(id)}/content`;

/**
 * Images and files the owner sent with a message (task 537): images inline, several as a carousel (`Pictures`), files as
 * chips that open/download the artifact.
 */
export function OwnerAttachments({ items }: { items: readonly OwnerAttachment[] }) {
  const images = items.filter((a) => a.kind === 'image' && a.artifactId && RASTER_IMAGE.test(a.mime));
  const files = items.filter((a) => !images.includes(a));
  return (
    <div className="mt-1.5 flex flex-col gap-1.5">
      <Pictures
        testId="owner-image"
        images={images.map((a) => ({ src: artifactUrl(a.artifactId!), name: a.name, size: a.size }))}
      />
      {files.length ? (
        <ul className="flex flex-wrap gap-1.5">
          {files.map((a) => {
            const label = (
              <>
                <Paperclip size={12} aria-hidden="true" className="shrink-0" />
                <span className="truncate">{a.name}</span>
                <span className="shrink-0 text-tx3">{formatSize(a.size)}</span>
              </>
            );
            const cls =
              'inline-flex max-w-[320px] items-center gap-1 rounded border border-bd bg-s1 px-1.5 py-0.5 font-mono text-[11px] text-tx2';
            return (
              <li key={a.path || a.name} title={a.path}>
                {a.artifactId ? (
                  <a href={artifactUrl(a.artifactId)} target="_blank" rel="noreferrer" className={`${cls} hover:bg-s2`}>
                    {label}
                  </a>
                ) : (
                  <span className={cls}>{label}</span>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

/** Raster images only; the payload must be base64 (no markup can get in through a data URL). */
export function imageSrc(img: ToolImage): string | null {
  if (!/^image\/(png|jpeg|jpg|gif|webp)$/.test(img.mediaType)) return null;
  if (!img.data || /[^A-Za-z0-9+/=\s]/.test(img.data)) return null;
  return `data:${img.mediaType};base64,${img.data.replace(/\s/g, '')}`;
}

/** The file extension of an image `data:` URL. */
const srcType = (src: string) => /^data:image\/([a-z]+)/.exec(src)?.[1] ?? 'png';

/** Lines of one file shown before "Show all". */
const DIFF_PREVIEW = 300;

/**
 * `wrap`: long lines wrap instead of scrolling sideways (prose such as skills, task 451). `binary`: the body of a binary
 * change (e.g. the before/after images of Workbench · Files, VM-693); null or absent → "Binary file changed."
 * For a whole branch's diff (VM-2810): `foldLong` closes files over 300 lines behind "Show 30,000 lines", `anchor` gives
 * each file an element id to jump to, `onOpen` adds an Open button (not on deleted files), `empty` says why a file has
 * no lines.
 */
export function DiffBlocks({
  files,
  wrap = false,
  ...rest
}: {
  files: readonly DiffFile[];
  wrap?: boolean;
} & DiffFileOptions) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {files.map((f, k) => (
        <DiffFileView key={`${f.path}-${k}`} file={f} wrap={wrap} {...rest} />
      ))}
    </div>
  );
}

const STATUS_TONE = { A: 'green', M: 'teal', D: 'red' } as const;

interface DiffFileOptions {
  binary?: (file: DiffFile) => ReactNode;
  foldLong?: boolean;
  anchor?: (path: string) => string;
  /** The file jumped to: its block has a stronger frame. */
  current?: string | null;
  onOpen?: (path: string) => void;
  empty?: (file: DiffFile) => string | null;
}

function DiffFileView({
  file,
  wrap,
  binary,
  foldLong = false,
  anchor,
  current,
  onOpen,
  empty,
}: { file: DiffFile; wrap: boolean } & DiffFileOptions) {
  const count = file.lines.filter((l) => l.k !== 'hunk').length;
  const long = foldLong && count > DIFF_PREVIEW;
  const [open, setOpen] = useState(!long);
  const [all, setAll] = useState(false);
  const lang = langOf(file.path);
  const lines = all ? file.lines : file.lines.slice(0, DIFF_PREVIEW);
  return (
    <div
      id={anchor?.(file.path)}
      className={`min-w-0 scroll-mt-3 overflow-hidden rounded-md border bg-s1 ${current && current === file.path ? 'border-tx2' : 'border-bd'}`}
    >
      <div className="flex min-w-0 items-stretch border-b border-bd">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
          className="flex min-h-8 min-w-0 flex-1 items-center gap-2 px-2 py-1 text-start hover:bg-s2 max-md:min-h-10"
        >
          <ChevronRight
            size={13}
            aria-hidden="true"
            className={`shrink-0 text-tx3 transition-transform ${open ? 'rotate-90' : ''}`}
          />
          <Pill tone={STATUS_TONE[file.status]} mono>
            {file.status}
          </Pill>
          <span className="min-w-0 flex-1 truncate font-mono text-[12px]" title={file.path}>
            {file.path || '(unnamed)'}
          </span>
          {file.binary ? (
            <span className="shrink-0 text-[11px] text-tx3">binary</span>
          ) : (
            <span className="shrink-0 font-mono text-[11px]">
              <span className="text-green">{`+${file.add}`}</span> <span className="text-red">{`−${file.del}`}</span>
            </span>
          )}
        </button>
        {onOpen && file.status !== 'D' ? (
          <button
            type="button"
            aria-label={`Open ${file.path}`}
            onClick={() => onOpen(file.path)}
            className="shrink-0 px-2.5 text-[12px] text-blue hover:bg-s2 hover:underline"
          >
            Open
          </button>
        ) : null}
      </div>
      {open ? (
        file.binary ? (
          (binary?.(file) ?? <p className="px-2.5 py-1.5 text-[12px] text-tx3">Binary file changed.</p>)
        ) : file.lines.length === 0 ? (
          <p className="px-2.5 py-1.5 text-[12px] text-tx3">{empty?.(file) ?? 'No line changes recorded.'}</p>
        ) : (
          <div className="max-h-[520px] overflow-auto">
            <pre
              className={`py-1 font-mono text-[12px] leading-[18px] ${wrap ? 'whitespace-pre-wrap [overflow-wrap:anywhere]' : 'min-w-max'}`}
            >
              {lines.map((l, k) => (
                <div
                  key={k}
                  className={`px-2.5 ${l.k === 'hunk' ? 'text-tx3' : ''}`}
                  style={
                    l.k === 'add'
                      ? { background: 'color-mix(in srgb, var(--green) 12%, transparent)' }
                      : l.k === 'del'
                        ? { background: 'color-mix(in srgb, var(--red) 12%, transparent)' }
                        : undefined
                  }
                >
                  <span
                    aria-hidden={l.k === 'ctx' || l.k === 'hunk'}
                    className={`inline-block w-4 select-none ${l.k === 'add' ? 'text-green' : l.k === 'del' ? 'text-red' : 'text-tx3'}`}
                  >
                    {l.k === 'add' ? '+' : l.k === 'del' ? '-' : ' '}
                  </span>
                  {l.k === 'hunk' ? l.s : <CodeLine line={l.s} lang={lang} />}
                </div>
              ))}
            </pre>
            {file.lines.length > DIFF_PREVIEW ? (
              <button
                type="button"
                onClick={() => setAll((a) => !a)}
                className="m-2 text-[12px] text-blue hover:underline"
              >
                {all ? 'Show less' : `Show all ${file.lines.length} lines`}
              </button>
            ) : null}
          </div>
        )
      ) : long ? (
        <button
          type="button"
          onClick={() => {
            setAll(true);
            setOpen(true);
          }}
          className="px-2.5 py-1.5 text-[12px] text-blue hover:underline max-md:min-h-11"
        >
          {`Show ${count.toLocaleString('en-US')} lines`}
        </button>
      ) : null}
    </div>
  );
}

function TodoList({ todos, at }: { todos: readonly Todo[]; at: string }) {
  const done = todos.filter((t) => t.status === 'completed').length;
  return (
    <div className="rounded-md border border-bd bg-s1 px-3 py-2">
      <p className="mb-1 flex items-center gap-2 text-[11px] font-semibold tracking-[.06em] text-tx3 uppercase">
        Todos <span className="font-mono tracking-normal normal-case">{`${done}/${todos.length} done`}</span>
        <span className="ml-auto font-mono font-normal tracking-normal normal-case" title={fullTime(at)}>
          {clock(at)}
        </span>
      </p>
      <ul className="flex flex-col gap-0.5">
        {todos.map((t, k) => (
          <li key={k} className="flex items-start gap-2 text-[13px]">
            <span className="mt-0.5 shrink-0">
              {t.status === 'completed' ? (
                <CircleCheck size={14} className="text-green" aria-label="done" />
              ) : t.status === 'in_progress' ? (
                <CircleDot size={14} className="text-blue" aria-label="in progress" />
              ) : (
                <Circle size={14} className="text-tx3" aria-label="open" />
              )}
            </span>
            <span
              className={
                t.status === 'completed' ? 'text-tx3 line-through' : t.status === 'in_progress' ? 'font-semibold' : ''
              }
            >
              {t.text}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
