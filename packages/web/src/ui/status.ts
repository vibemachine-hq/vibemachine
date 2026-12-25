/**
 * The phone status strip's items (design VM-1598 §1, task VM-1626): what is unusual right now, each as a dot, a few
 * words for the 28 px strip and the full text with its action for the Status sheet. Pure, so the mapping is tested
 * without a browser; the shell and the pages turn the actions and details into buttons and components.
 */
import type { Node, SchedulerStatus, UiMode } from '@vibem/shared';
import type { LiveState } from '../lib/events.js';
import type { UpdateState } from '../lib/update.js';
import { nodeDownText } from './nodeDown.js';
import { cannotStartText, plainRefusal, reasonWords } from './runRefusal.js';
import { plainTerm } from './simple.js';

export type StatusTone = 'red' | 'yellow' | 'blue' | 'green' | 'gray';

/** What a Status sheet item offers: turn the scheduler on, reload, open a page, or a page's own button. */
export type StatusAction =
  | { kind: 'turn-on'; label: string }
  | { kind: 'reload'; label: string }
  | { kind: 'link'; label: string; to: string }
  | { kind: 'button'; label: string; onClick: () => void };

/** A page component that shows the item in full in the sheet, with its own controls (Cancel, the lane lines…). */
export type StatusDetail = 'scheduler' | 'draining' | 'blocker' | 'secrets' | 'pause-points' | 'limits';

export interface StatusItem {
  key: string;
  tone: StatusTone;
  /** The strip's words: short, one line ("Scheduler off", "pi5-master offline", "3 running"). */
  short: string;
  /** The sheet's full text. */
  text: string;
  /** Lower first in the strip and the sheet. */
  order: number;
  action?: StatusAction;
  detail?: StatusDetail;
}

/** The order of the kinds: connection first, then what stops work, then what runs. */
export const STATUS_ORDER = {
  reconnecting: 0,
  update: 1,
  scheduler: 2,
  node: 3,
  blocked: 4,
  secrets: 5,
  readOnly: 6,
  context: 7,
  draining: 8,
  waiting: 9,
  running: 10,
  pause: 11,
  limits: 12,
  /** Dev paused by the review-queue limit (VM-2126): before the phase line it explains. */
  reviewQueue: 13,
  /** Review tasks no test run takes (VM-2175): after the review-queue limit, before the phase line. */
  reviewSkipped: 14,
  /** Information only (VM-1787): after what may need the owner. */
  phase: 15,
} as const;

export function schedulerIsOff(s: Pick<SchedulerStatus, 'setting' | 'locked_by'> | undefined): boolean {
  return !!s && (s.setting === 'off' || s.locked_by !== null);
}

/** The browser reports no network (`navigator.onLine`); false when it cannot tell. */
export function browserOffline(): boolean {
  return globalThis.navigator?.onLine === false;
}

/** The socket is refused while the master answers (VM-2094): say so, and that lists refresh on their own. */
export const DEGRADED_DETAIL =
  "The master is reachable but the events connection is refused — check the proxy's WebSocket support. Lists refresh " +
  'every 15 s meanwhile.';
export const DEGRADED_TEXT = `Live updates are unavailable: ${DEGRADED_DETAIL.replace(/^The/, 'the')}`;

export const OFFLINE_TEXT =
  'You are offline. Live updates pause, and changes are not sent: try them again when the connection is back.';

/** The shell's items: the event socket, a newer build and the global scheduler switch. */
export function globalStatusItems(input: {
  live: LiveState;
  update: UpdateState;
  scheduler: Pick<SchedulerStatus, 'setting' | 'locked_by'> | undefined;
  /** The scheduler item belongs to the Dashboard and product pages only (workshops are not scheduled, task 530). */
  showScheduler: boolean;
}): StatusItem[] {
  const out: StatusItem[] = [];
  if (input.live === 'reconnecting') {
    // The browser itself has no network (VM-2090): say offline, and that actions are not sent.
    const offline = browserOffline();
    out.push({
      key: 'reconnecting',
      tone: offline ? 'red' : 'blue',
      short: offline ? 'Offline' : 'Reconnecting…',
      text: offline ? OFFLINE_TEXT : 'Reconnecting to the master… Live updates pause meanwhile; nothing is lost.',
      order: STATUS_ORDER.reconnecting,
    });
  }
  if (input.live === 'degraded') {
    out.push({
      key: 'reconnecting',
      tone: 'yellow',
      short: 'No live updates',
      text: DEGRADED_TEXT,
      order: STATUS_ORDER.reconnecting,
    });
  }
  if (input.update !== 'current') {
    out.push({
      key: 'update',
      tone: 'blue',
      short: 'Update',
      text:
        input.update === 'held'
          ? 'VibeMachine was updated — the page reloads by itself when you finish this edit.'
          : 'VibeMachine was updated — reload to use the new version.',
      order: STATUS_ORDER.update,
      action: { kind: 'reload', label: 'Reload' },
    });
  }
  if (input.showScheduler && schedulerIsOff(input.scheduler)) {
    const locked = input.scheduler!.locked_by;
    out.push({
      key: 'scheduler',
      tone: 'yellow',
      short: 'Scheduler off',
      text: locked
        ? `Scheduler is off — locked by the environment (${locked}); runs start only manually.`
        : 'Scheduler is off — runs start only manually (Run now).',
      order: STATUS_ORDER.scheduler,
      ...(locked ? {} : { action: { kind: 'turn-on', label: 'Turn on' } as const }),
    });
  }
  return out;
}

type Entry = SchedulerStatus['projects'][number];

/** A project's items: nodes of its runs that stopped reporting, what blocks it, draining, waiting and running. */
export function projectStatusItems(input: {
  slug: string;
  /** The project's scheduler entry (absent for workshops and while loading). */
  entry: Entry | undefined;
  /** Whether the global scheduler is off (a "waiting" that only says so is the scheduler item already). */
  schedulerOff: boolean;
  /** Global scheduler reason, compared with the project's to drop the duplicate. */
  schedulerReason: string | null;
  /** Live runs of the project whose node stopped reporting, with their node. */
  down: readonly { node: Pick<Node, 'id' | 'name' | 'last_heartbeat'> }[];
  /** Live runs of the project (null while loading). */
  liveRuns: number | null;
  draining: boolean;
  /** Why nothing can start (VM-416: no ready task, no node, no account), else null. */
  blocker: string | null;
  /** Missing secrets hold every run (VM-1517), else null. */
  held: string | null;
  /** Pending pause points (not the draining one). */
  pausePoints: number;
  /** The work cycle phase of `workflow.mode` direct (VM-1787; `phaseText`), null in parallel mode or while loading. */
  phase?: { phase: 'dev' | 'merge' | 'test' | 'idle'; head: string; reason: string } | null;
  /** "Dev paused: 15 in review, limit 15" (VM-2126, `reviewQueueText`) while the review queue is full; else null. */
  reviewQueue?: string | null;
  /** "VM-2168 waits for VM-2173 (blocked)" (VM-2175, `reviewSkippedText`) while review tasks are not tested; else null. */
  reviewSkipped?: string | null;
  /** The words of the interface mode (default expert). */
  mode?: UiMode;
  now?: number;
}): StatusItem[] {
  const base = `/projects/${encodeURIComponent(input.slug)}`;
  const mode = input.mode ?? 'expert';
  const out: StatusItem[] = [];
  const nodes = new Map<string, { node: Pick<Node, 'id' | 'name' | 'last_heartbeat'>; runs: number }>();
  for (const d of input.down) {
    const n = nodes.get(d.node.id) ?? { node: d.node, runs: 0 };
    n.runs += 1;
    nodes.set(d.node.id, n);
  }
  for (const { node, runs } of nodes.values()) {
    out.push({
      key: `node-${node.id}`,
      tone: 'red',
      short: `${node.name} offline`,
      text: `${nodeDownText(node, input.mode, input.now)} · ${runs} run${runs === 1 ? '' : 's'} wait${runs === 1 ? 's' : ''} for it`,
      order: STATUS_ORDER.node,
      action: {
        kind: 'link',
        label: `Open ${plainTerm('node', mode)}`,
        to: `/nodes/${encodeURIComponent(node.id)}`,
      },
    });
  }
  const cannot = input.entry?.cannot_start;
  if (input.blocker) {
    out.push({
      key: 'blocked',
      tone: 'red',
      short: 'Nothing can start',
      text: `Nothing can start: ${input.blocker}`,
      order: STATUS_ORDER.blocked,
      detail: 'blocker',
    });
  } else if (cannot) {
    // Simple mode says it as the desktop's banner does, with the page that fixes it (VM-3031).
    const plain = mode === 'simple' ? plainRefusal(cannot.reason, mode) : null;
    out.push({
      key: 'blocked',
      tone: 'red',
      short: 'Runs cannot start',
      text: `Runs cannot start: ${plain?.text ?? cannotStartText(cannot.reason, mode)}`,
      order: STATUS_ORDER.blocked,
      action: {
        kind: 'link',
        label: plain?.fix?.label ?? 'Settings',
        to: plain?.fix?.href ?? `${base}/settings`,
      },
    });
  }
  if (input.held) {
    out.push({
      key: 'secrets',
      tone: 'red',
      short: 'Needs secrets',
      text: input.held,
      order: STATUS_ORDER.secrets,
      detail: 'secrets',
    });
  }
  if (input.draining) {
    out.push({
      key: 'draining',
      tone: 'yellow',
      short: 'Draining',
      text: 'Pause after cycle: no new tasks; the project pauses when the work in flight is merged and tested.',
      order: STATUS_ORDER.draining,
      detail: 'draining',
    });
  }
  const entry = input.entry;
  const running = input.liveRuns ?? 0;
  if (running > 0 || entry?.state === 'running') {
    const n = Math.max(running, 1);
    out.push({
      key: 'running',
      tone: 'blue',
      short: `${n} running`,
      text:
        entry?.state === 'running'
          ? `Running: ${reasonWords(entry.reason, mode)}`
          : `${n} run${n === 1 ? '' : 's'} running`,
      order: STATUS_ORDER.running,
      action: { kind: 'link', label: 'Runs', to: `${base}/runs` },
      detail: 'scheduler',
    });
  } else if (
    entry?.state === 'waiting' &&
    !input.blocker &&
    !cannot &&
    !(input.schedulerOff && entry.reason === input.schedulerReason)
  ) {
    out.push({
      key: 'waiting',
      tone: 'yellow',
      short: 'Waiting',
      text: `Waiting: ${reasonWords(entry.reason, mode)}`,
      order: STATUS_ORDER.waiting,
      detail: 'scheduler',
    });
  }
  if (input.reviewQueue) {
    out.push({
      key: 'review-queue',
      tone: 'yellow',
      short: 'Dev paused',
      text: `${input.reviewQueue}: test runs verify first`,
      order: STATUS_ORDER.reviewQueue,
    });
  }
  if (input.reviewSkipped) {
    out.push({
      key: 'review-skipped',
      tone: 'yellow',
      short: 'Not tested',
      text: `Not tested now: ${input.reviewSkipped}`,
      order: STATUS_ORDER.reviewSkipped,
    });
  }
  // Idle says nothing the waiting item does not; a running phase is the work cycle's place (dev → merge → test).
  if (input.phase && input.phase.phase !== 'idle') {
    out.push({
      key: 'phase',
      tone: 'gray',
      short: `${input.phase.phase} phase`,
      text: `${input.phase.head}: ${input.phase.reason}`,
      order: STATUS_ORDER.phase,
    });
  }
  if (input.pausePoints > 0) {
    out.push({
      key: 'pause',
      tone: 'gray',
      short: `${input.pausePoints} pause point${input.pausePoints === 1 ? '' : 's'}`,
      text: `${input.pausePoints} pending pause point${input.pausePoints === 1 ? '' : 's'}`,
      order: STATUS_ORDER.pause,
      detail: 'pause-points',
    });
  }
  return out;
}

/**
 * The strip's and the sheet's order (stable within one order). Items that say the same (the project's and its chat's
 * "pi5-master offline") show once: the one with an action wins.
 */
export function sortStatus(items: readonly StatusItem[]): StatusItem[] {
  const same = new Map<string, StatusItem>();
  for (const it of items) {
    const k = `${it.tone}|${it.short}`;
    const had = same.get(k);
    if (!had || (!had.action && it.action)) same.set(k, it);
  }
  const keep = new Set(same.values());
  return items
    .filter((it) => keep.has(it))
    .map((it, i) => [it, i] as const)
    .sort((a, b) => a[0].order - b[0].order || a[1] - b[1])
    .map(([it]) => it);
}

/** The strip's words in one line (also its accessible name). */
export function stripText(items: readonly StatusItem[]): string {
  return sortStatus(items)
    .map((i) => i.short)
    .join(' · ');
}
