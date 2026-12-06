/**
 * Inbox screen (task 67, DESIGN §4 InboxCard/ApprovalCard, §5 "Inbox desktop" + "Inbox phone"). Desktop: header with
 * counters and view chips (Open / Answered / Archive), type chips and a project filter, then two panes — the list
 * (440 px) and the detail of the selected item (deep link `?item=<id>`). Phone: the list first, urgent items and
 * approvals carry full-width 48 px option buttons where one tap answers; tapping a card opens the detail full-width
 * with a Back button. Answers invalidate `['inbox', …]` and `['tasks', …]`; live events invalidate `['inbox']` too.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Account, InboxItem, InboxStatus, InboxType, Node, Urgency } from '@vibem/shared';
import {
  ArrowLeft,
  BellOff,
  BellRing,
  Check,
  CircleArrowUp,
  HeartPulse,
  KeyRound,
  MessageSquare,
  Newspaper,
  Send,
  ShieldAlert,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { api, errorMessage } from '../lib/api.js';
import { listInboxAll, type InboxList } from '../lib/inbox.js';
import { TaskKeyText } from '../ui/TaskRef.js';
import { Markdown } from '../transcript/markdown.js';
import { ago, clock, fullTime, messageFullTime, messageTime, sameDay } from '../ui/format.js';
import { DayDivider } from '../ui/DayDivider.js';
import { Card, Chip, EmptyState, Note, Pill, SCROLL_FADE, toneVar, type Tone } from '../ui/kit.js';
import { ROW, RowButton, rowProps } from '../ui/rowlink.js';
import { useAllProjects, useProjects } from '../ui/projects.js';
import { useComposerKeys } from '../ui/composer.js';
import { HeldItems, useLiveList } from '../ui/liveList.js';
import { CredentialDialog } from './AccountAdd.js';
import { DeviceLoginDialog } from './AccountLogins.js';
import { Button } from './controls.js';
import { OwnerCheckAnswer, OwnerChecklist, ownerCheckParts } from './OwnerCheck.js';
import { CommandBlock } from './provisions/AddNodeDialog.js';
import { DesignScreens, DesignVariants, isDesignReview, isVariantsReview, VARIANT_PICK } from './DesignScreens.js';
import { ProvisionInboxLink } from './provisions/ProvisionPages.js';
import { groupRows, QuestionGroup } from './inbox/QuestionGroup.js';

// ── Pure helpers (unit-tested) ────────────────────────────────────────────────────────────────────────────────────

/** Inbox views of the header chips and the statuses each one lists. */
export const INBOX_VIEWS = {
  open: { label: 'Open', counter: 'open', statuses: ['open'] },
  answered: { label: 'Answered', counter: 'answered', statuses: ['answered'] },
  archive: { label: 'Archive', counter: 'archived', statuses: ['resolved', 'expired'] },
} as const satisfies Record<string, { label: string; counter: string; statuses: readonly InboxStatus[] }>;
export type InboxView = keyof typeof INBOX_VIEWS;

/** Item types in chip order (SPEC §4.5; kept local so the bundle does not load the zod schemas). */
export const INBOX_TYPE_CHIPS = [
  'question',
  'decision',
  'approval',
  'proposal',
  'assumption',
  'blocked',
  'owner_task',
  'health',
  'limit',
  'node',
  'update',
  'digest',
] as const satisfies readonly InboxType[];

export type ProjectFilter = string | null;

/** Query keys (all under `['inbox', …]` so answers and live events invalidate them). */
export const inboxListKey = (view: InboxView, type: InboxType | null, project: ProjectFilter, pages = 1) =>
  ['inbox', 'list', view, type ?? 'all', project ?? 'all', pages] as const;

/**
 * Items per status and "Load more" step of the Answered and Archive views (task VM-690). The Open view loads every
 * open item: its counts are the real totals and nothing that needs the owner is out of reach.
 */
export const INBOX_HISTORY_PAGE = 200;
export const inboxItemKey = (id: string) => ['inbox', 'item', id] as const;

export function parseView(v: string | null): InboxView {
  return v === 'answered' || v === 'archive' ? v : 'open';
}

/** Quick focus of the phone chip row (task 384): urgent or blocking items of the loaded list. */
export type InboxFocus = 'urgent' | 'blocking';
export function parseFocus(v: string | null): InboxFocus | null {
  return v === 'urgent' || v === 'blocking' ? v : null;
}
export function matchesFocus(item: Pick<InboxItem, 'urgency' | 'blocking'>, focus: InboxFocus | null): boolean {
  return focus === null || (focus === 'urgent' ? item.urgency === 'urgent' : item.blocking);
}

export function parseType(v: string | null): InboxType | null {
  return (INBOX_TYPE_CHIPS as readonly string[]).includes(v ?? '') ? (v as InboxType) : null;
}

/** A, B, C … Z, then 27, 28 … */
export function optionLetter(index: number): string {
  return index >= 0 && index < 26 ? String.fromCharCode(65 + index) : String(index + 1);
}

/** Colour of the type pill: approvals and blocked orange, questions/decisions blue, proposals yellow, limits red. */
export function typeTone(type: InboxType): Tone {
  switch (type) {
    case 'approval':
    case 'blocked':
    case 'owner_task':
      return 'ac';
    // Updates (task VM-486) and the morning digest (task VM-200) are calm information, never red: failures are
    // `health` items.
    case 'question':
    case 'decision':
    case 'update':
    case 'digest':
      return 'blue';
    case 'proposal':
      return 'yellow';
    case 'limit':
    case 'health':
      return 'red';
    default:
      return 'gray';
  }
}

/** Colour of the card's left edge: urgent items red, else the type colour. */
export function edgeTone(type: InboxType, urgency: Urgency): Tone {
  return urgency === 'urgent' ? 'red' : typeTone(type);
}

export function typeLabel(type: InboxType): string {
  // Health items (task VM-125) read as "System health".
  if (type === 'health') return 'system health';
  // `vibem assume` items (task VM-97) read as "agent decision".
  if (type === 'assumption') return 'agent decision';
  // The updates digest and the summary of automatic updates (task VM-486).
  if (type === 'update') return 'updates';
  // The morning digest item (task VM-200).
  if (type === 'digest') return 'morning digest';
  return type.replace(/_/g, ' ');
}

/**
 * How a system health item's episode ended (task VM-145): the "Recovered after <duration>" line the health helper
 * appends when the check passes again, or the owner's mute while it lasts. Null for other items and open episodes.
 */
export type HealthOutcome =
  | { kind: 'recovered'; after: string }
  | { kind: 'muted'; until: string }
  | { kind: 'acknowledged'; by: string }
  | { kind: 'expired' };
export function healthOutcome(
  item: Pick<InboxItem, 'type' | 'status' | 'context' | 'muted_until'> & Partial<Pick<InboxItem, 'answer'>>,
  now = Date.now(),
): HealthOutcome | null {
  if (item.type !== 'health') return null;
  // "Got it" (task VM-447): acknowledged by the owner (its quiet period is not a mute); one-shot items expire.
  if (item.status === 'resolved' && item.answer?.option === 'acknowledged') {
    return { kind: 'acknowledged', by: item.answer.by };
  }
  if (item.status === 'resolved' && item.answer?.option === 'expired') return { kind: 'expired' };
  if (item.muted_until && Date.parse(item.muted_until) > now) return { kind: 'muted', until: item.muted_until };
  if (item.status === 'open') return null;
  const all = [...item.context.matchAll(/(?:^|\n)Recovered after ([^:.\n]+)/g)];
  const after = all.at(-1)?.[1]?.trim();
  return after ? { kind: 'recovered', after } : null;
}

/** When a mute ends: the time today, else `3 Dec, 14:05`. */
export function untilText(iso: string, now = Date.now()): string {
  if (sameDay(iso, new Date(now).toISOString())) return clock(iso);
  return new Date(iso).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
}

/**
 * The words before an item's auto-resolve time (VM-612): "default applies at 11:57" today, "default applies 4 Dec,
 * 11:57" on another day (the time itself is `untilText`, as on agent decisions: a bare clock read as already past).
 */
export function autoResolveLead(type: InboxItem['type'], iso: string, now = Date.now()): string {
  if (type === 'assumption') return 'confirms itself ';
  return sameDay(iso, new Date(now).toISOString()) ? 'default applies at ' : 'default applies ';
}

/** Self-test checks with one reading per object (`environment.<id>`, `account.<id>`, `tls.<name>`; doctor/checks.ts). */
const PER_OBJECT_CHECKS = new Set(['environment', 'account', 'tls']);

/**
 * The check family of a health item (task VM-447, "all N like this"): `guard:01M…` → `guard`. Self-test items
 * (`doctor:<check>[@<node>]`) are one family per check (VM-604): `doctor:node.connection@N1` → `doctor:node.connection`,
 * `doctor:environment.<id>` → `doctor:environment` — a node going offline never shares a family with an environment.
 */
export function checkPrefix(item: Pick<InboxItem, 'dedup_key'>): string | null {
  const key = item.dedup_key;
  if (!key) return null;
  const at = key.indexOf(':');
  if (at <= 0) return key;
  const family = key.slice(0, at);
  if (family !== 'doctor') return family;
  const check = key.slice(at + 1).split('@')[0]!;
  const head = check.split('.')[0]!;
  return `doctor:${PER_OBJECT_CHECKS.has(head) ? head : check}`;
}

/** Open health items of the same check family as `item`, itself included (task VM-447). */
export function similarOpen(items: readonly InboxItem[], item: InboxItem): InboxItem[] {
  const prefix = checkPrefix(item);
  if (item.type !== 'health' || item.status !== 'open' || !prefix) return [];
  return items.filter((i) => i.type === 'health' && i.status === 'open' && checkPrefix(i) === prefix);
}

/** Mute periods offered on a health item (task VM-145), in minutes. */
export const MUTE_CHOICES = [
  { minutes: 60, label: '1 hour' },
  { minutes: 240, label: '4 hours' },
  { minutes: 1440, label: '1 day' },
  { minutes: 10_080, label: '7 days' },
] as const;

/** Whether a phone list card shows its option buttons inline (urgent items and approvals). */
export function showsQuickOptions(item: Pick<InboxItem, 'status' | 'urgency' | 'type' | 'options'>): boolean {
  // Owner checks are answered in the detail: Failed needs a note (task VM-139).
  if (item.type === 'owner_task') return false;
  return item.status === 'open' && item.options.length > 0 && (item.urgency === 'urgent' || item.type === 'approval');
}

/** Primary (orange) option: `approve` on approvals, else the default option. */
export function isPrimaryOption(item: Pick<InboxItem, 'type' | 'default_option'>, key: string): boolean {
  return item.type === 'approval' ? key === 'approve' : key === item.default_option;
}

/** Whether the `allow_approvals` danger switch is on for an item's project (or globally). */
export function controllersMayApprove(
  state: { active: { switch: string; project_id: string | null }[] } | undefined,
  projectId: string | null,
): boolean {
  return (state?.active ?? []).some(
    (a) => a.switch === 'allow_approvals' && (a.project_id === null || a.project_id === projectId),
  );
}

/** The note under the answer form: where the answer goes and what it does (API.md, inbox). */
export function answerDestination(
  item: Pick<InboxItem, 'type' | 'gate' | 'blocking' | 'task_ids' | 'default_option' | 'run_id' | 'project_id'> &
    Partial<Pick<InboxItem, 'options'>>,
  controllersMayApprove = false,
): string {
  const tasks = item.task_ids.length;
  const linked = `${tasks} linked task${tasks === 1 ? '' : 's'}`;
  if (item.type === 'approval') {
    // The danger switch `controllers.allow_approvals` lets controllers answer too (decision 51, task 327).
    const who = controllersMayApprove
      ? 'Controllers can answer approvals too while the danger switch is on.'
      : 'Only you can answer approvals.';
    // A design's review (VM-218): who answers follows `modes.design.approval`; the item says so in its context.
    if (item.options && isVariantsReview({ ...item, options: item.options })) {
      return 'Pick makes that variant the design: its implementation starts and its dev runs get this variant to match; the other variants are kept as not chosen. Request changes sends every variant (or the one you name) back to its design run with your text.';
    }
    if (item.gate === 'design') {
      return 'Approve marks the design done and lets its implementation start (its dev runs get this design to match). Request changes sends it back to a design run with your text, starting from this proposal.';
    }
    if (item.gate === 'mirror_scan') {
      // A public mirror push blocked by its pre-push scan (VM-869): owner only, whatever the danger switch.
      return 'Only you can answer this. Fix and retry files a task for a dev run; Allow this once pushes with exactly these findings accepted (recorded in Activity); Mark false positive adds them to the project setting mirrors.scan_allow and pushes again; Leave blocked does nothing.';
    }
    return item.gate
      ? `${who} Approving runs the "${item.gate}" gate action of this project.`
      : `${who} Approve marks the task done; Reject sends it back to ready with your text as the rejection note.`;
  }
  if (item.type === 'assumption') {
    return 'An agent decided this on its own and went on. OK confirms it (a note with it is kept as a comment); Change (say what instead) creates a "Revisit assumption" task; Discuss talks it over with the controller. Unanswered, it counts as confirmed.';
  }
  if (item.blocking && tasks > 0) return `Your answer unblocks the ${linked}; the next run gets it with the task.`;
  if (item.default_option && tasks > 0) {
    return `The agent assumed the default for the ${linked}. Answering with the default resolves it; any other answer creates a "Revisit assumption" task.`;
  }
  if (item.run_id) return 'Your answer goes back to the run that asked.';
  return item.project_id
    ? "Your answer goes to the project's controller and the linked tasks."
    : 'Your answer goes to the global controller.';
}

// ── Data ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/** List order (task VM-97): low-urgency items (agent decisions, …) after everything else, newest first in each. */
export function inboxOrder(
  a: Pick<InboxItem, 'urgency' | 'created_at'>,
  b: Pick<InboxItem, 'urgency' | 'created_at'>,
): number {
  const low = Number(a.urgency === 'low') - Number(b.urgency === 'low');
  return low || b.created_at.localeCompare(a.created_at);
}

/** Whether an answer needs a text first: Change on an agent decision says what to do instead (task VM-97). */
export function needsText(item: Pick<InboxItem, 'type' | 'gate'>, option: string | null): boolean {
  return (
    (item.type === 'assumption' && option === 'change') ||
    // Request changes on a design (VM-218) says what to change.
    (isDesignReview(item) && (option === 'changes' || !!option?.startsWith('changes:')))
  );
}

/**
 * What a click on an option in the detail does (task VM-210): it answers at once with the note typed so far — desktop
 * and phone, approvals and other option items alike — unless the option needs a text first (then it is picked and sent
 * with Answer).
 */
export function optionClick(item: Pick<InboxItem, 'type' | 'gate'>, key: string): 'answer' | 'pick' {
  return needsText(item, key) ? 'pick' : 'answer';
}

/**
 * Whether the detail shows the Answer button (task VM-210): when there is something only it can send — a picked option
 * that needs a text, or (not on approvals, where Approve / Reject answer) a free-text answer.
 */
export function showsAnswerButton(
  item: Pick<InboxItem, 'type' | 'gate' | 'options'>,
  option: string | null,
  text: string,
): boolean {
  // A design review's Request changes (VM-218) is an approval option that needs its text first.
  if (option !== null && needsText(item, option)) return true;
  if (item.type === 'approval') return false;
  return item.options.length === 0 || option !== null || text.trim() !== '';
}

/** The list of a view (task VM-690): every page of each status (`pages` × 200 per status in Answered / Archive). */
export async function fetchList(
  view: InboxView,
  type: InboxType | null,
  project: ProjectFilter,
  pages = 1,
): Promise<InboxList<InboxItem>> {
  const max = view === 'open' ? undefined : pages * INBOX_HISTORY_PAGE;
  const lists = await Promise.all(
    INBOX_VIEWS[view].statuses.map((status) =>
      listInboxAll<InboxItem>({ status, ...(type ? { type } : {}), ...(project ? { project } : {}) }, max),
    ),
  );
  return { items: lists.flatMap((l) => l.items).sort(inboxOrder), more: lists.some((l) => l.more) };
}

function useInboxMutations() {
  const qc = useQueryClient();
  const done = (item: InboxItem) => {
    qc.setQueryData(inboxItemKey(item.id), item);
    void qc.invalidateQueries({ queryKey: ['inbox'] });
    void qc.invalidateQueries({ queryKey: ['tasks'] });
  };
  const answer = useMutation({
    mutationFn: (v: { id: string; option?: string; text?: string }) =>
      api.ops.answerInboxItem({
        params: { id: v.id },
        body: { ...(v.option ? { option: v.option } : {}), ...(v.text ? { text: v.text } : {}) },
      }) as Promise<InboxItem>,
    onSuccess: done,
  });
  const message = useMutation({
    mutationFn: (v: { id: string; text: string }) =>
      api.ops.addInboxMessage({ params: { id: v.id }, body: { text: v.text } }) as Promise<InboxItem>,
    onSuccess: done,
  });
  const resolve = useMutation({
    mutationFn: (id: string) => api.ops.resolveInboxItem({ params: { id } }) as Promise<InboxItem>,
    onSuccess: done,
  });
  const discuss = useMutation({
    mutationFn: (id: string) => api.ops.discussInboxItem({ params: { id } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['inbox'] });
      // The item went to a controller session (task 79): its chat shows it on arrival.
      void qc.invalidateQueries({ queryKey: ['controller'] });
      void qc.invalidateQueries({ predicate: (q) => q.queryKey[0] === 'projects' && q.queryKey[2] === 'controller' });
    },
  });
  // "Take this check" (task VM-460): an owner check to the global controller's danger session.
  const take = useMutation({
    mutationFn: (id: string) => api.ops.takeInboxItem({ params: { id } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['inbox'] });
      void qc.invalidateQueries({ queryKey: ['controller'] });
    },
  });
  const mute = useMutation({
    mutationFn: (v: { id: string; minutes: number }) =>
      api.ops.muteInboxItem({ params: { id: v.id }, body: { minutes: v.minutes } }) as Promise<InboxItem>,
    onSuccess: done,
  });
  // "Got it" (task VM-447): one or several health items.
  const ack = useMutation({
    mutationFn: async (ids: string[]) => (await api.ops.acknowledgeInboxItems({ body: { ids } })).items as InboxItem[],
    onSuccess: (items) => {
      for (const item of items) qc.setQueryData(inboxItemKey(item.id), item);
      void qc.invalidateQueries({ queryKey: ['inbox'] });
    },
  });
  // "Clear stale" (task VM-934): every stale item of the project filter (or all).
  const clearStale = useMutation({
    mutationFn: async (project: string | null) =>
      (await api.ops.clearStaleInboxItems({ body: project ? { project } : {} })).items as InboxItem[],
    onSuccess: (items) => {
      for (const item of items) qc.setQueryData(inboxItemKey(item.id), item);
      void qc.invalidateQueries({ queryKey: ['inbox'] });
    },
  });
  return { answer, message, resolve, discuss, take, mute, ack, clearStale };
}

/** "Got it" on a health item, and "Got it for all N like this" when its check family has more open items (VM-447). */
function GotIt({ item, similar, mutations }: { item: InboxItem; similar: InboxItem[]; mutations: Mutations }) {
  const { ack } = mutations;
  const pending = ack.isPending && ack.variables?.includes(item.id) === true;
  const others = similar.filter((i) => i.id !== item.id);
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <button
          type="button"
          disabled={pending}
          onClick={() => ack.mutate([item.id])}
          // Secondary, as on the Dashboard (VM-624): orange is for the one primary action, not every health row.
          className="inline-flex h-8 items-center gap-1.5 rounded-md border border-bd bg-s1 px-3 text-[13px] font-semibold text-tx hover:bg-s2 disabled:opacity-50 max-md:h-11 max-md:flex-1 max-md:justify-center"
        >
          <Check size={14} aria-hidden /> {pending ? 'Acknowledging…' : 'Got it'}
        </button>
        {others.length ? (
          <button
            type="button"
            disabled={pending}
            onClick={() => ack.mutate(similar.map((i) => i.id))}
            className="text-[13px] text-blue hover:underline disabled:opacity-50 max-md:min-h-11"
          >
            {`Got it for all ${similar.length} like this`}
          </button>
        ) : null}
      </div>
      {ack.isError && ack.variables?.includes(item.id) ? <ActionError error={ack.error} /> : null}
    </div>
  );
}
/**
 * Node/info items (task VM-488): their options (e.g. "Update all" on the tool updates item) and Resolve, right in the
 * list row — information needs no answer, only closing.
 */
function InfoActions({ item, mutations }: { item: InboxItem; mutations: Mutations }) {
  const { answer, resolve } = mutations;
  const busy =
    (answer.isPending && answer.variables?.id === item.id) || (resolve.isPending && resolve.variables === item.id);
  const failed =
    (answer.isError && answer.variables?.id === item.id ? answer.error : null) ??
    (resolve.isError && resolve.variables === item.id ? resolve.error : null);
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-2">
        {item.options.map((o) => (
          <button
            key={o.key}
            type="button"
            disabled={busy}
            onClick={() => answer.mutate({ id: item.id, option: o.key })}
            className="inline-flex h-8 items-center gap-1.5 rounded-md bg-ac px-3 text-[13px] font-semibold text-ac-tx hover:bg-ac2 disabled:opacity-50 max-md:h-11 max-md:flex-1 max-md:justify-center"
          >
            {o.label}
          </button>
        ))}
        <button
          type="button"
          disabled={busy}
          onClick={() => resolve.mutate(item.id)}
          className="inline-flex h-8 items-center gap-1.5 rounded-md border border-bd bg-s1 px-3 text-[13px] text-tx2 hover:bg-s2 disabled:opacity-50 max-md:h-11 max-md:flex-1 max-md:justify-center"
        >
          <Check size={14} aria-hidden /> Resolve
        </button>
      </div>
      {failed ? <ActionError error={failed} /> : null}
    </div>
  );
}
type Mutations = ReturnType<typeof useInboxMutations>;

/** The open updates digest (task VM-486) with tool offers: "Update all" applies to it. */
/** A design review's context without its `## Screenshots` link list (the Screenshots gallery shows them, VM-572). */
export function withoutScreenshotLinks(context: string): string {
  return context
    .replace(/(^|\n)## Screenshots\n(?:- \[[^\]\n]*\]\(\/api\/v1\/artifacts\/[^)\s]+\)\n?)+/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function isUpdateDigest(item: Pick<InboxItem, 'type' | 'status' | 'dedup_key' | 'context'>): boolean {
  return (
    item.type === 'update' &&
    item.status === 'open' &&
    item.dedup_key === 'updates' &&
    item.context.includes('`vibem tool update ')
  );
}

/** "Update all" (task VM-486): queues the tool update jobs with the offered versions; the digest follows them. */
function UpdateAll() {
  const qc = useQueryClient();
  const apply = useMutation({
    mutationFn: () => api.ops.applyUpdates() as Promise<{ jobs: { id: string }[] }>,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['inbox'] });
      void qc.invalidateQueries({ queryKey: ['jobs'] });
    },
  });
  const count = apply.data?.jobs.length ?? 0;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <button
          type="button"
          disabled={apply.isPending || apply.isSuccess}
          onClick={() => apply.mutate()}
          className="inline-flex h-8 items-center gap-1.5 rounded-md bg-ac px-3 text-[13px] font-semibold text-ac-tx hover:bg-ac2 disabled:opacity-50 max-md:h-11 max-md:flex-1 max-md:justify-center"
        >
          <CircleArrowUp size={14} aria-hidden /> {apply.isPending ? 'Starting…' : 'Update all'}
        </button>
        {apply.isSuccess ? (
          <Link to="/jobs" className="text-[13px] text-blue hover:underline max-md:min-h-11">
            {`Updating on ${count} node${count === 1 ? '' : 's'} — see Jobs`}
          </Link>
        ) : null}
      </div>
      {apply.isError ? <ActionError error={apply.error} /> : null}
    </div>
  );
}

/** Phone quick filter: sets `focus` (urgent/blocking) and keeps the type; "All" clears both. */
function quickFilter(prev: URLSearchParams, focus: InboxFocus | null, type: InboxType | null): URLSearchParams {
  const next = new URLSearchParams(prev);
  if (focus) next.set('focus', focus);
  else next.delete('focus');
  if (type) next.set('type', type);
  else next.delete('type');
  next.delete('item');
  return next;
}

// ── Page ──────────────────────────────────────────────────────────────────────────────────────────────────────────

export function InboxPage() {
  const [params, setParams] = useSearchParams();
  const view = parseView(params.get('view'));
  const type = parseType(params.get('type'));
  const project = params.get('project') || null;
  const focus = parseFocus(params.get('focus'));
  // A question group (task VM-927; the morning digest links `/inbox?group=<id>`).
  const group = params.get('group') || null;
  const selectedId = params.get('item');
  const [filtersOpen, setFiltersOpen] = useState(false);

  const set = (key: string, value: string | null) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value === null || value === '') next.delete(key);
        else next.set(key, value);
        if (key !== 'item') next.delete('item');
        return next;
      },
      { replace: key !== 'item' },
    );

  // Load more of Answered / Archive (task VM-690); back to one page when the view or a filter changes.
  const [more, setMore] = useState({ at: '', pages: 1 });
  const listAt = `${view}|${type ?? ''}|${project ?? ''}`;
  const pages = more.at === listAt ? more.pages : 1;
  const list = useQuery({
    queryKey: inboxListKey(view, type, project, pages),
    queryFn: () => fetchList(view, type, project, pages),
    staleTime: 15_000,
    // Load more keeps the loaded rows on screen while the longer list loads; another view starts empty.
    placeholderData: (prev, prevQuery) =>
      prevQuery && prevQuery.queryKey.slice(0, 5).join('|') === inboxListKey(view, type, project).slice(0, 5).join('|')
        ? prev
        : undefined,
  });
  const projects = useProjects();
  // Names of every live project, the master's internal one too (its items are not "deleted").
  const allProjects = useAllProjects();
  const projectMap = new Map((allProjects.data ?? []).map((p) => [p.id, p]));
  // Items of a project in the trash or gone (task VM-677) stay visible and closable: the project shows as "(deleted)".
  const projectName = (id: string | null) => {
    if (!id) return 'Global';
    const p = projectMap.get(id);
    if (!p) return allProjects.data ? '(deleted)' : 'project';
    return p.status === 'archived' ? `${p.name} (archived)` : p.name;
  };
  const mutations = useInboxMutations();

  const loaded = list.data?.items ?? [];
  const hasMore = list.data?.more ?? false;
  const urgent = loaded.filter((i) => i.urgency === 'urgent').length;
  const blocking = loaded.filter((i) => i.blocking).length;
  // Stale items (task VM-934): nobody needs them any more; one click clears them.
  const stale = view === 'open' ? loaded.filter((i) => i.status === 'open' && i.stale_reason).length : 0;
  // New items wait while the pointer is over the list and fade in (VM-691).
  const live = useLiveList(
    list.data ? loaded.filter((i) => matchesFocus(i, focus) && (!group || i.group_key === group)) : undefined,
    (i) => i.id,
    `${listAt}|${focus ?? ''}|${group ?? ''}`,
  );
  const items = live.items;
  const filtered = type !== null || project !== null || focus !== null || group !== null;
  const advanced =
    view !== 'open' || (type !== null && type !== 'approval' && type !== 'assumption') || project !== null;

  return (
    <div className="mx-auto flex max-w-[1240px] min-w-0 flex-col gap-3">
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <p className="text-[12px] text-tx2" aria-live="polite">
            <span className="font-mono">{`${loaded.length}${hasMore ? '+' : ''}`}</span>
            {` ${INBOX_VIEWS[view].counter}`}
            {view === 'open' ? (
              <>
                {' · '}
                <span className="font-mono" style={{ color: urgent ? toneVar('red') : undefined }}>
                  {urgent}
                </span>
                {' urgent · '}
                <span className="font-mono">{blocking}</span>
                {' blocking'}
              </>
            ) : null}
          </p>
          {stale > 0 ? <StalePill count={stale} project={project} mutations={mutations} /> : null}
        </div>
        <nav aria-label="Inbox view" className={`flex gap-1.5 ${filtersOpen ? '' : 'max-md:hidden'}`}>
          {(Object.keys(INBOX_VIEWS) as InboxView[]).map((v) => (
            <Chip key={v} active={view === v} onClick={() => set('view', v === 'open' ? null : v)}>
              {INBOX_VIEWS[v].label}
            </Chip>
          ))}
        </nav>
      </header>

      {/* Phone (task 384): one scrolling row of quick filters; views, types and project behind "Filters". */}
      <div className="flex min-w-0 items-center gap-2 md:hidden">
        <div
          className={`flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto pb-1 ${SCROLL_FADE}`}
          role="group"
          aria-label="Quick filters"
        >
          <Chip
            active={focus === null && type === null}
            onClick={() => setParams((prev) => quickFilter(prev, null, null), { replace: true })}
            count={loaded.length}
          >
            All
          </Chip>
          <Chip
            active={focus === 'urgent'}
            onClick={() =>
              setParams((prev) => quickFilter(prev, focus === 'urgent' ? null : 'urgent', type), { replace: true })
            }
            count={urgent}
          >
            Urgent
          </Chip>
          <Chip
            active={focus === 'blocking'}
            onClick={() =>
              setParams((prev) => quickFilter(prev, focus === 'blocking' ? null : 'blocking', type), { replace: true })
            }
            count={blocking}
          >
            Blocking
          </Chip>
          <Chip active={type === 'approval'} onClick={() => set('type', type === 'approval' ? null : 'approval')}>
            Approvals
          </Chip>
          <Chip active={type === 'assumption'} onClick={() => set('type', type === 'assumption' ? null : 'assumption')}>
            Agent decisions
          </Chip>
        </div>
        <button
          type="button"
          aria-expanded={filtersOpen}
          aria-label="Filters"
          onClick={() => setFiltersOpen((o) => !o)}
          className={`relative inline-flex size-11 shrink-0 items-center justify-center rounded-md border ${
            filtersOpen ? 'border-[var(--ac)] text-tx' : 'border-bd text-tx2'
          } bg-s1`}
        >
          <SlidersHorizontal size={16} aria-hidden="true" />
          {advanced ? (
            <span className="absolute top-1.5 right-1.5 size-2 rounded-full bg-[var(--ac)]" aria-hidden="true" />
          ) : null}
        </button>
      </div>

      <div
        className={`flex flex-wrap items-center gap-1.5 ${filtersOpen ? '' : 'max-md:hidden'}`}
        role="group"
        aria-label="Filters"
      >
        {/* "All" means no filter at all: inactive while a focus chip (urgent, …) filters too; it clears both (task 401). */}
        <Chip
          active={type === null && !focus}
          onClick={() =>
            setParams(
              (prev) => {
                const next = new URLSearchParams(prev);
                for (const k of ['type', 'focus', 'item']) next.delete(k);
                return next;
              },
              { replace: true },
            )
          }
        >
          All types
        </Chip>
        {focus ? (
          <Chip active label={`Clear the ${focus} filter`} onClick={() => set('focus', null)}>
            {`${focus} ✕`}
          </Chip>
        ) : null}
        {INBOX_TYPE_CHIPS.map((t) => (
          <Chip key={t} active={type === t} onClick={() => set('type', type === t ? null : t)}>
            {t === 'health' ? <HeartPulse size={13} aria-hidden="true" style={{ color: toneVar('red') }} /> : null}
            {t === 'update' ? <CircleArrowUp size={13} aria-hidden="true" style={{ color: toneVar('blue') }} /> : null}
            {t === 'digest' ? <Newspaper size={13} aria-hidden="true" style={{ color: toneVar('blue') }} /> : null}
            {t === 'assumption' ? 'agent decisions' : typeLabel(t)}
          </Chip>
        ))}
        <label className="ml-auto flex h-8 items-center gap-1.5 text-[12px] leading-none text-tx2 max-md:ml-0 max-md:h-11 max-md:w-full">
          <span className="leading-none">Project</span>
          <select
            value={project ?? ''}
            onChange={(e) => set('project', e.target.value || null)}
            className="h-8 min-w-0 rounded-md border border-bd bg-s1 px-2 text-[12px] text-tx max-md:h-11 max-md:flex-1 md:w-52"
          >
            <option value="">All projects</option>
            <option value="global">Global</option>
            {(projects.data ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      </div>

      {/* A question group (VM-927, digest links): shown at every width, so phones can clear it too. */}
      {group ? (
        <div className="flex min-w-0 items-center gap-1.5" role="group" aria-label="Group filter">
          <Chip active label={`Clear the group filter ${group}`} onClick={() => set('group', null)}>
            <span className="min-w-0 truncate">{`group ${group} ✕`}</span>
          </Chip>
        </div>
      ) : null}

      {list.isPending ? (
        <Card>
          <Note>Loading the inbox…</Note>
        </Card>
      ) : list.isError ? (
        <Card>
          <Note tone="red">
            Could not load the inbox: {errorMessage(list.error)}{' '}
            <button type="button" className="font-semibold text-ac hover:underline" onClick={() => void list.refetch()}>
              Retry
            </button>
          </Note>
        </Card>
      ) : items.length === 0 && view === 'open' && !filtered ? (
        <EmptyState title="Agents need nothing from you right now">
          Questions, approvals, proposals, agent decisions and limits show up here as soon as an agent needs you.
        </EmptyState>
      ) : (
        <div className="grid min-w-0 grid-cols-[440px_minmax(0,1fr)] items-start gap-4 max-lg:grid-cols-[360px_minmax(0,1fr)] max-md:grid-cols-1">
          <section
            aria-label="Inbox items"
            className={`relative flex min-w-0 flex-col gap-2 ${selectedId ? 'max-md:hidden' : ''}`}
            {...live.hoverProps}
          >
            <HeldItems count={live.held} onShow={live.release} />
            {items.length === 0 ? (
              <Card>
                <Note>{`Nothing here${filtered ? ' with these filters' : ''}.`}</Note>
              </Card>
            ) : (
              groupRows(items).map((row) => {
                const card = (item: InboxItem) => (
                  <InboxCard
                    key={item.id}
                    item={item}
                    selected={item.id === selectedId}
                    project={projectName(item.project_id)}
                    onSelect={() => set('item', item.id)}
                    mutations={mutations}
                    similar={similarOpen(loaded, item)}
                    fresh={live.fresh(item.id)}
                  />
                );
                if (row.kind === 'item') return card(row.item);
                // Related questions of one run (task VM-927): one head, each question its own card.
                const first = row.items[0] as InboxItem;
                return (
                  <QuestionGroup
                    key={row.key}
                    group={row.group}
                    project={first.project_id}
                    projectName={projectName(first.project_id)}
                    items={row.items}
                  >
                    {row.items.map(card)}
                  </QuestionGroup>
                );
              })
            )}
            {hasMore ? (
              <div className="flex justify-center py-1">
                <Button onClick={() => setMore({ at: listAt, pages: pages + 1 })} disabled={list.isPlaceholderData}>
                  {list.isPlaceholderData ? 'Loading…' : 'Load more'}
                </Button>
              </div>
            ) : null}
          </section>
          <div className={`min-w-0 ${selectedId ? '' : 'max-md:hidden'}`}>
            {selectedId ? (
              <InboxDetail
                id={selectedId}
                fallback={items.find((i) => i.id === selectedId)}
                projectName={projectName}
                projectSlug={(id) => (id ? projectMap.get(id)?.slug : undefined)}
                onBack={() => set('item', null)}
                mutations={mutations}
                similar={(item) => similarOpen(loaded, item)}
              />
            ) : (
              <Card>
                <Note>Select an item to see its context and answer it.</Note>
              </Card>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ── List card ─────────────────────────────────────────────────────────────────────────────────────────────────────

function Pills({ item, project }: { item: InboxItem; project: string }) {
  const outcome = healthOutcome(item);
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-[12px] text-tx3">
      <Pill tone={typeTone(item.type)}>
        {item.type === 'health' ? <HeartPulse size={12} aria-hidden="true" /> : null}
        {item.type === 'update' ? <CircleArrowUp size={12} aria-hidden="true" /> : null}
        {item.type === 'digest' ? <Newspaper size={12} aria-hidden="true" /> : null}
        {typeLabel(item.type)}
      </Pill>
      {item.urgency === 'urgent' ? <Pill tone="red">urgent</Pill> : null}
      {item.urgency === 'low' ? <Pill tone="gray">low</Pill> : null}
      {item.blocking ? <Pill tone="ac">blocking</Pill> : null}
      {item.status === 'open' && item.stale_reason ? (
        <Pill tone="gray" title={`Stale: ${item.stale_reason}`}>
          stale
        </Pill>
      ) : null}
      {outcome?.kind === 'recovered' ? (
        <Pill tone="green" title="The check passed again and the item resolved itself">
          {`recovered after ${outcome.after}`}
        </Pill>
      ) : outcome?.kind === 'acknowledged' ? (
        <Pill tone="tx2" title="You resolved it with Got it; the check stays quiet until it recovers (at most 24 h)">
          <Check size={12} aria-hidden="true" />
          {`acknowledged by ${outcome.by}`}
        </Pill>
      ) : outcome?.kind === 'expired' ? (
        <Pill tone="gray" title="A one-shot report nobody answered: resolved after 7 days">
          expired
        </Pill>
      ) : outcome?.kind === 'muted' ? (
        <Pill tone="gray" title={`Muted until ${fullTime(outcome.until)}`}>
          <BellOff size={12} aria-hidden="true" />
          {`muted until ${untilText(outcome.until)}`}
        </Pill>
      ) : item.status !== 'open' ? (
        <Pill tone="tx2">{item.status}</Pill>
      ) : null}
      <span className="flex min-w-0 flex-1 basis-32 items-center gap-1">
        <span className="min-w-0 truncate" title={project}>
          {project}
        </span>
        <span aria-hidden>·</span>
        <time
          dateTime={item.created_at}
          title={new Date(item.created_at).toLocaleString()}
          className="shrink-0 font-mono whitespace-nowrap"
        >
          {ago(item.created_at)}
        </time>
      </span>
    </div>
  );
}

function InboxCard({
  item,
  selected,
  project,
  onSelect,
  mutations,
  similar = [],
  fresh = false,
}: {
  item: InboxItem;
  selected: boolean;
  project: string;
  onSelect: () => void;
  mutations: Mutations;
  /** Open health items of the same check family (task VM-447). */
  similar?: InboxItem[];
  /** Arrived live: fades in (VM-691). */
  fresh?: boolean;
}) {
  const quick = showsQuickOptions(item);
  const pending = mutations.answer.isPending && mutations.answer.variables?.id === item.id;
  // Open node/info items carry their options as buttons in the row (task VM-488).
  const infoActions = item.type === 'node' && item.status === 'open' && !quick;
  return (
    <article
      {...rowProps()}
      className={`${ROW} ${fresh ? 'vm-fade-in' : ''} min-w-0 overflow-hidden rounded-lg border border-l-[3px] bg-s1 max-md:rounded-xl ${
        selected ? 'border-tx3 bg-s2' : 'border-bd'
      }${item.status === 'open' && item.stale_reason ? ' border-dashed' : ''}`}
      style={{ borderLeftColor: toneVar(edgeTone(item.type, item.urgency)) }}
    >
      <RowButton
        onClick={onSelect}
        aria-current={selected ? 'true' : undefined}
        className="flex w-full min-w-0 flex-col gap-1.5 px-3 py-2.5 text-left hover:bg-s2 max-md:min-h-12"
      >
        <Pills item={item} project={project} />
        <span className="text-[13px] leading-[1.45] font-semibold break-words max-md:text-[14px]">{item.title}</span>
        {item.status === 'open' && item.stale_reason ? (
          <span className="text-[12px] break-words text-tx3" data-testid="stale-reason">
            {`Stale: ${item.stale_reason}`}
          </span>
        ) : null}
        {/* Urgent rows and approvals too (VM-624): their quick buttons replace the line on phones only. */}
        {item.options.length > 0 && !infoActions ? (
          <span
            data-testid="option-line"
            className={`flex min-w-0 flex-wrap gap-x-3 gap-y-0.5 text-[12px] text-tx2 ${quick ? 'max-md:hidden' : ''}`}
          >
            {item.options.map((o, i) => (
              <span key={o.key} className="min-w-0 break-words">
                {/* A lone option needs no letter ("A OK" read like a typo, task 349). */}
                {item.options.length > 1 ? <span className="font-mono text-tx3">{optionLetter(i)} </span> : null}
                {o.label}
                {o.key === item.default_option ? (
                  <span className="ml-1 rounded border border-ac px-1 text-[10px] font-bold text-ac">default</span>
                ) : null}
                {o.key === item.recommended_option ? <RecommendedBadge /> : null}
              </span>
            ))}
          </span>
        ) : null}
      </RowButton>
      {isUpdateDigest(item) ? (
        <div className="px-3 pb-2.5">
          <UpdateAll />
        </div>
      ) : null}
      {item.type === 'health' && item.status === 'open' ? (
        <div className="px-3 pb-2.5" data-testid="got-it">
          <GotIt item={item} similar={similar} mutations={mutations} />
        </div>
      ) : null}
      {infoActions ? (
        <div className="px-3 pb-2.5" data-testid="info-actions">
          <InfoActions item={item} mutations={mutations} />
        </div>
      ) : null}
      {quick ? (
        <div className="hidden px-3 pb-3 max-md:block">
          <OptionButtons
            item={item}
            // An option that needs a text (Request changes on a design, VM-218) opens the detail to write it.
            onPick={(key) =>
              needsText(item, key) ? onSelect() : mutations.answer.mutate({ id: item.id, option: key })
            }
            disabled={pending}
          />
          {item.type !== 'approval' ? (
            // Phone (task 384): answering in words or discussing happens in the detail view.
            <button
              type="button"
              onClick={onSelect}
              className="mt-2 inline-flex h-11 w-full items-center justify-center gap-1.5 rounded-md border border-bd bg-s1 text-[13px] text-tx2"
            >
              <MessageSquare size={14} aria-hidden /> Reply in text or discuss…
            </button>
          ) : null}
          {mutations.answer.isError && mutations.answer.variables?.id === item.id ? (
            <p className="mt-2 text-[13px] text-red">{errorMessage(mutations.answer.error)}</p>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}

/** Header pill of stale items (task VM-934, design VM-928 `StalePill`): the count and a one-click Clear. */
function StalePill({ count, project, mutations }: { count: number; project: string | null; mutations: Mutations }) {
  const clear = mutations.clearStale;
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[12px]" data-testid="stale-pill">
      <span
        className="inline-flex h-7 items-center gap-1.5 rounded-full border border-dashed border-tx3 px-2.5 text-tx2 max-md:h-11 max-md:px-3.5"
        title="Items nobody needs any more: their tasks are done or cancelled, the run that asked ended, or the same question was answered elsewhere"
      >
        <span className="font-mono">{count}</span> stale
        <button
          type="button"
          disabled={clear.isPending}
          onClick={() => clear.mutate(project)}
          className="ml-1 font-semibold text-ac hover:underline disabled:opacity-60"
        >
          {clear.isPending ? 'Clearing…' : 'Clear'}
        </button>
      </span>
      {clear.isError ? <span className="text-red">{errorMessage(clear.error)}</span> : null}
    </div>
  );
}

/** The asker's recommended option (task VM-927; the full card look is VM-930's). */
function RecommendedBadge() {
  return (
    <span
      className="ml-1 shrink-0 rounded bg-ac px-1 text-[10px] font-bold whitespace-nowrap text-ac-tx"
      title="The agent recommends this option"
    >
      ★ recommended
    </span>
  );
}

// ── Option buttons ────────────────────────────────────────────────────────────────────────────────────────────────

function OptionButtons({
  item,
  onPick,
  selected,
  disabled,
}: {
  item: InboxItem;
  onPick: (key: string) => void;
  selected?: string | null;
  disabled?: boolean;
}) {
  const approval = item.type === 'approval';
  return (
    <div className={approval ? 'grid grid-cols-2 gap-2' : 'flex flex-col gap-2'} role="group" aria-label="Options">
      {item.options.map((o, i) => {
        const isDefault = o.key === item.default_option;
        const primary = approval && isPrimaryOption(item, o.key);
        const picked = selected === o.key;
        return (
          <button
            key={o.key}
            type="button"
            disabled={disabled}
            aria-pressed={selected !== undefined ? picked : undefined}
            onClick={() => onPick(o.key)}
            className={`flex min-h-9 w-full min-w-0 items-center gap-2.5 rounded-md border px-3 py-1.5 text-left text-[13px] disabled:opacity-60 max-md:min-h-12 max-md:text-[14px] ${
              primary
                ? 'justify-center border-ac bg-ac font-semibold text-ac-tx hover:bg-ac2'
                : picked
                  ? 'border-tx3 bg-s3'
                  : isDefault
                    ? 'border-ac bg-s2 hover:bg-s3'
                    : 'border-bd bg-s2 hover:bg-s3'
            }${approval && !primary ? ' justify-center' : ''}`}
          >
            {approval ? (
              <>
                {o.key === 'approve' ? (
                  <Check size={16} aria-hidden />
                ) : o.key === 'reject' ? (
                  <X size={16} aria-hidden />
                ) : null}
                <span className="break-words">{o.label}</span>
              </>
            ) : (
              <>
                <span className="grid size-6 shrink-0 place-items-center rounded bg-s3 font-mono text-[12px] font-semibold">
                  {optionLetter(i)}
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="font-medium break-words">{o.label}</span>
                  {o.description ? <span className="text-[12px] break-words text-tx2">{o.description}</span> : null}
                </span>
                {isDefault ? (
                  <span className="shrink-0 rounded border border-ac px-1 text-[10px] font-bold text-ac">default</span>
                ) : null}
                {o.key === item.recommended_option ? <RecommendedBadge /> : null}
              </>
            )}
          </button>
        );
      })}
    </div>
  );
}

// ── Detail ────────────────────────────────────────────────────────────────────────────────────────────────────────

function InboxDetail({
  id,
  fallback,
  projectName,
  projectSlug,
  onBack,
  mutations,
  similar,
}: {
  id: string;
  fallback: InboxItem | undefined;
  projectName: (id: string | null) => string;
  projectSlug: (id: string | null) => string | undefined;
  onBack: () => void;
  mutations: Mutations;
  similar: (item: InboxItem) => InboxItem[];
}) {
  const q = useQuery({
    queryKey: inboxItemKey(id),
    queryFn: () => api.ops.getInboxItem({ params: { id } }) as Promise<InboxItem>,
    ...(fallback ? { placeholderData: fallback } : {}),
    staleTime: 15_000,
  });
  const back = (
    <button
      type="button"
      onClick={onBack}
      className="mb-2 hidden h-11 items-center gap-1.5 rounded-md px-1 text-[14px] text-tx2 max-md:inline-flex"
    >
      <ArrowLeft size={16} aria-hidden /> Back to inbox
    </button>
  );
  const item = q.data;
  if (!item) {
    return (
      <div>
        {back}
        <Card>{q.isError ? <Note tone="red">{errorMessage(q.error)}</Note> : <Note>Loading the item…</Note>}</Card>
      </div>
    );
  }
  return (
    <div>
      {back}
      <DetailCard
        key={item.id}
        item={item}
        project={projectName(item.project_id)}
        slug={projectSlug(item.project_id)}
        mutations={mutations}
        similar={similar(item)}
      />
    </div>
  );
}

function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section className="flex min-w-0 flex-col gap-2 border-t border-bd px-4 py-3">
      <h3 className="text-[11px] font-semibold tracking-[.06em] text-tx3 uppercase">{label}</h3>
      {children}
    </section>
  );
}

/** How a re-login item is answered (task 555): a Codex node login logs in again on its node; anything else stores a fresh credential. */
export function reloginKind(account: Pick<Account, 'provider' | 'secret'>, nodeId: string | null | undefined) {
  return nodeId && account.provider === 'codex' && account.secret === null ? 'device' : 'credential';
}

/** "Re-login account X [on node Y]" items (task 555): the Re-login button opens the matching dialog right here. */
function ReloginAction({ accountId, nodeId }: { accountId: string; nodeId: string | null }) {
  const [open, setOpen] = useState(false);
  const account = useQuery({
    queryKey: ['accounts', accountId],
    queryFn: () => api.ops.getAccount({ params: { id: accountId } }) as Promise<Account>,
  });
  const node = useQuery({
    queryKey: ['nodes', nodeId],
    queryFn: () => api.ops.getNode({ params: { id: nodeId! } }) as Promise<Node>,
    enabled: !!nodeId,
  });
  if (account.isError) {
    return <p className="text-[12px] text-tx3">The account no longer exists.</p>;
  }
  const a = account.data;
  const kind = a ? reloginKind(a, nodeId) : null;
  const ready = !!a && (kind !== 'device' || !!node.data);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button kind="primary" disabled={!ready} onClick={() => setOpen(true)}>
        <KeyRound size={14} aria-hidden="true" />
        Re-login
      </Button>
      <span className="min-w-0 text-[12px] break-words text-tx3">
        {!a
          ? 'Loading the account…'
          : kind === 'device'
            ? `Device login of ${a.name} on ${node.data?.name ?? 'the node'}`
            : `Store a fresh credential for ${a.name}`}
      </span>
      {open && a && kind === 'device' && node.data ? (
        <DeviceLoginDialog account={a} node={node.data} onClose={() => setOpen(false)} />
      ) : null}
      {open && a && kind === 'credential' ? <CredentialDialog account={a} onClose={() => setOpen(false)} /> : null}
    </div>
  );
}

/** A provisioning plan's approval (task VM-205): the session link and the agent message box, when it is one. */
/**
 * The owner-only value of an item (task VM-437): a join token or bootstrap line the global controller created. Fetched
 * only when the owner asks for it, never part of the item; gone once the item is closed.
 */
function SecretSection({ itemId }: { itemId: string }) {
  const [shown, setShown] = useState(false);
  const secret = useQuery({
    queryKey: ['inbox', itemId, 'secret'],
    queryFn: () => api.ops.getInboxSecret({ params: { id: itemId } }),
    enabled: shown,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  });
  return (
    <Section label="Only for you">
      {!shown ? (
        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={() => setShown(true)}>Show the line</Button>
          <span className="text-[12px] text-tx3">A credential: copy it to the machine, then mark this item Done.</span>
        </div>
      ) : secret.isPending ? (
        <p className="text-[13px] text-tx3">Loading…</p>
      ) : secret.isError ? (
        <Note tone="red">{errorMessage(secret.error)}</Note>
      ) : (
        <div className="flex flex-col gap-3">
          {secret.data.entries.map((e) => (
            <div key={e.label} className="flex min-w-0 flex-col gap-1">
              <span className="text-[12px] text-tx2">{e.label}</span>
              <CommandBlock text={e.value} label={e.label} />
            </div>
          ))}
        </div>
      )}
    </Section>
  );
}

function ProvisionSection({ itemId }: { itemId: string }) {
  return (
    <ProvisionInboxLink itemId={itemId}>
      {(body) => <Section label="Provisioning session">{body}</Section>}
    </ProvisionInboxLink>
  );
}

function DetailCard({
  item,
  project,
  slug,
  mutations,
  similar = [],
}: {
  item: InboxItem;
  project: string;
  slug: string | undefined;
  mutations: Mutations;
  /** Open health items of the same check family (task VM-447). */
  similar?: InboxItem[];
}) {
  const navigate = useNavigate();
  const danger = useQuery({
    queryKey: ['config', 'danger'],
    queryFn: () => api.ops.getDangerSwitches(),
    staleTime: 30_000,
  });
  const [option, setOption] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [reply, setReply] = useState('');
  // An auto-resolved (`expired`) item stays reviewable (SPEC §17.24): the owner can still answer it.
  const open = item.status === 'open';
  const reviewing = item.status === 'expired' && item.options.length > 0 && item.type !== 'approval';
  const answerable = open || reviewing;
  const { answer, message, resolve, discuss, take } = mutations;
  // Danger mode (task VM-460): the global controller can take an owner check and run it on the host.
  const dangerMode = danger.data?.active.some((a) => a.switch === 'danger_mode') ?? false;
  const busy = answer.isPending || resolve.isPending;
  const canAnswer = (option !== null || text.trim() !== '') && !(needsText(item, option) && !text.trim());
  // Owner checks (task VM-139): the steps as a checklist, Done / Failed with a note.
  const ownerCheck = item.type === 'owner_task' ? ownerCheckParts(item.context) : null;

  const submit = (key: string | null) => {
    const t = text.trim();
    answer.mutate(
      { id: item.id, ...(key ? { option: key } : {}), ...(t ? { text: t } : {}) },
      { onSuccess: () => setText('') },
    );
  };
  // Task 529: Enter answers (with the picked option, if any) by default.
  const keys = useComposerKeys(() => {
    if (canAnswer && !busy) submit(option);
  }, setText);
  // One click (or tap) on an option answers, with the note typed so far (task VM-210; phones always did, DESIGN §5);
  // only an option that needs a text first (Change, Request changes) is picked and sent with Answer.
  const pick = (key: string) => {
    if (optionClick(item, key) === 'answer') submit(key);
    else setOption((cur) => (cur === key ? null : key));
  };
  // Approvals are answered by Approve / Reject only: no text-only answer, so Enter in the note is a new line (a design's
  // Request changes, picked, is sent with Answer or Enter like any text-first option).
  const textFirst = option !== null && needsText(item, option);
  const approval = item.type === 'approval' && !textFirst;
  // Answer stays for what an option click cannot send: a free-text answer and an option that needs a text.
  const showAnswer = showsAnswerButton(item, option, text);
  const controllerPath = slug ? `/projects/${slug}/controller` : '/controller';
  // Action errors show right under the buttons (on a phone the card bottom is below the fold, task 430).
  const actionError = [answer, resolve, discuss, take].find((m) => m.isError)?.error;
  const error = message.isError ? message.error : open || item.status === 'answered' ? null : actionError;

  return (
    <Card className="max-md:rounded-xl">
      <div
        className="flex flex-col gap-2 border-l-[3px] px-4 py-3"
        style={{ borderLeftColor: toneVar(edgeTone(item.type, item.urgency)) }}
      >
        <Pills item={item} project={project} />
        <h2 className="text-[16px] leading-snug font-[650] break-words">
          <TaskKeyText text={item.title} />
        </h2>
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-[12px] text-tx3">
          {item.gate ? (
            <span>
              gate <span className="font-mono text-tx2">{item.gate}</span>
            </span>
          ) : null}
          {item.group_key ? (
            <Link
              to={`/inbox?group=${encodeURIComponent(item.group_key)}`}
              className="min-w-0 break-all hover:underline"
              title="The other questions of this group"
            >
              group <span className="font-mono text-tx2">{item.group_key}</span>
            </Link>
          ) : null}
          {item.task_ids.length ? (
            <span>{item.task_ids.length === 1 ? '1 linked task' : `${item.task_ids.length} linked tasks`}</span>
          ) : null}
          {item.run_id ? (
            <span>
              run <span className="font-mono text-tx2">{item.run_id.slice(0, 10)}</span>
            </span>
          ) : null}
          <span className="min-w-0 break-words">by {item.created_by}</span>
          {open && item.auto_resolve_at ? (
            <span title={fullTime(item.auto_resolve_at)}>
              {autoResolveLead(item.type, item.auto_resolve_at)}
              <span className="font-mono text-tx2">{untilText(item.auto_resolve_at)}</span>
            </span>
          ) : null}
        </div>
      </div>

      {open && item.account_id ? (
        <Section label="Account">
          <ReloginAction accountId={item.account_id} nodeId={item.node_id ?? null} />
        </Section>
      ) : null}

      {item.gate === 'confirm' && item.project_id === null ? <ProvisionSection itemId={item.id} /> : null}

      {open && item.has_owner_value ? <SecretSection itemId={item.id} /> : null}

      {ownerCheck ? (
        <Section label="Steps">
          <OwnerChecklist item={item} parts={ownerCheck} />
        </Section>
      ) : isVariantsReview(item) ? (
        // A variants review (VM-504): markdown built by the master (a section per variant).
        <Section label="Context">
          <div className="max-h-[420px] overflow-y-auto rounded-md bg-s2 p-3 text-[13px] leading-[1.45] break-words max-md:max-h-none max-md:text-[14px]">
            <Markdown text={item.context} breaks />
          </div>
        </Section>
      ) : item.type === 'digest' ? (
        // The morning digest (task VM-200) is markdown built by code: sections, lists and links into the app.
        <Section label="Summary">
          <div className="rounded-md bg-s2 p-3 text-[13px] leading-[1.45] max-md:text-[14px]" data-testid="digest-body">
            <Markdown text={item.context} breaks />
          </div>
        </Section>
      ) : item.context.trim() ? (
        <Section label="Context">
          {/* Contexts are Markdown (bold, code, links, lists; VM-572); a design review's screenshot links are left
              out, the gallery below shows them. */}
          <div className="max-h-[420px] overflow-y-auto rounded-md bg-s2 p-3 text-[13px] leading-[1.45] break-words max-md:max-h-none max-md:text-[14px]">
            <Markdown text={isDesignReview(item) ? withoutScreenshotLinks(item.context) : item.context} breaks />
          </div>
        </Section>
      ) : null}

      {isVariantsReview(item) ? (
        <Section label="Variants">
          <DesignVariants item={item} onPick={answerable ? pick : undefined} disabled={busy} />
        </Section>
      ) : isDesignReview(item) && item.task_ids[0] ? (
        <Section label="Screenshots">
          <DesignScreens taskId={item.task_ids[0]} />
        </Section>
      ) : null}

      {item.answer ? (
        <Section label="Answer">
          <p className="text-[13px] break-words">
            {item.answer.option ? (
              <span className="font-semibold">
                {item.options.find((o) => o.key === item.answer?.option)?.label ?? item.answer.option}
              </span>
            ) : null}
            {item.answer.option && item.answer.text ? ' — ' : null}
            {item.answer.text ? (
              <span className="whitespace-pre-wrap">
                <TaskKeyText text={item.answer.text} />
              </span>
            ) : null}
          </p>
          <p className="text-[12px] text-tx3">
            by {item.answer.by} ·{' '}
            <time dateTime={item.answer.at} title={new Date(item.answer.at).toLocaleString()}>
              {ago(item.answer.at)}
            </time>
          </p>
        </Section>
      ) : null}

      {isUpdateDigest(item) ? (
        <Section label="Update">
          <UpdateAll />
          <p className="text-[12px] text-tx3">
            Installs the offered tool versions on their nodes (smoke-tested; running sessions keep theirs). OS updates
            and node agents are applied with the commands above.
          </p>
        </Section>
      ) : null}
      {open && item.type === 'health' ? (
        <Section label="Got it">
          <GotIt item={item} similar={similar} mutations={mutations} />
          <p className="text-[12px] text-tx3">
            Resolves it as acknowledged by you. The check stays quiet until it recovers (at most 24 h); then a new item
            comes only if it fails again.
          </p>
        </Section>
      ) : null}
      {open && ownerCheck ? (
        <Section label="Result">
          <OwnerCheckAnswer
            busy={busy}
            onAnswer={(key, note) => answer.mutate({ id: item.id, option: key, ...(note ? { text: note } : {}) })}
          />
          <div className="flex flex-wrap items-center gap-2">
            {dangerMode ? (
              <button
                type="button"
                disabled={take.isPending}
                onClick={() => take.mutate(item.id, { onSuccess: () => void navigate('/controller') })}
                title="Danger mode: the global controller runs the steps on the host and answers with evidence"
                className="inline-flex h-8 items-center gap-1.5 rounded-md border px-3 text-[13px] font-semibold hover:bg-s2 max-md:h-12 max-md:w-full max-md:justify-center"
                style={{ color: 'var(--red)', borderColor: 'color-mix(in srgb, var(--red) 60%, transparent)' }}
              >
                <ShieldAlert size={14} aria-hidden /> Take this check
              </button>
            ) : null}
            <button
              type="button"
              disabled={discuss.isPending}
              onClick={() => discuss.mutate(item.id, { onSuccess: () => void navigate(controllerPath) })}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-bd bg-s2 px-3 text-[13px] hover:bg-s3 max-md:h-12 max-md:flex-1 max-md:justify-center"
            >
              <MessageSquare size={14} aria-hidden /> Discuss
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => resolve.mutate(item.id)}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-bd px-3 text-[13px] text-tx2 hover:bg-s2 max-md:h-12 max-md:flex-1 max-md:justify-center"
            >
              <X size={14} aria-hidden /> Dismiss
            </button>
          </div>
          {actionError ? <ActionError error={actionError} /> : null}
        </Section>
      ) : answerable ? (
        <Section label={reviewing ? 'Review' : item.options.length ? 'Options' : 'Answer'}>
          {reviewing ? (
            <p className="text-[12px] text-tx3">
              {item.type === 'assumption'
                ? 'Nobody answered in time, so it counts as confirmed. You can still change it.'
                : 'The default applied on its own. Answer differently to create a "Revisit assumption" task.'}
            </p>
          ) : null}
          {item.options.length ? (
            <OptionButtons
              // A variants review (VM-504): Pick sits in each variant's column; the buttons here request changes.
              item={
                isVariantsReview(item)
                  ? { ...item, options: item.options.filter((o) => !o.key.startsWith(VARIANT_PICK)) }
                  : item
              }
              onPick={pick}
              selected={option}
              disabled={busy}
            />
          ) : null}
          <label className="flex flex-col gap-1 text-[12px] text-tx2">
            <span>
              {needsText(item, option)
                ? isDesignReview(item)
                  ? 'What should change?'
                  : 'What should be done instead?'
                : item.options.length
                  ? 'Add a note (optional)'
                  : 'Your answer'}
            </span>
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={approval ? undefined : keys.onKeyDown}
              rows={3}
              placeholder={
                needsText(item, option)
                  ? isDesignReview(item)
                    ? 'Describe the changes; the next design run starts from this proposal with your text…'
                    : 'Describe the change; it becomes a "Revisit assumption" task…'
                  : item.options.length
                    ? 'Explain or add constraints…'
                    : 'Type your answer…'
              }
              className="w-full min-w-0 resize-y rounded-md border border-bd bg-s1 px-3 py-2 text-[13px] text-tx max-md:text-[16px]"
            />
            <span className="text-[11px] text-tx3">
              {approval
                ? isVariantsReview(item)
                  ? 'Pick or Request changes sends it with your note.'
                  : isDesignReview(item)
                    ? 'Approve or Request changes sends it with your note.'
                    : 'Approve or Reject sends it with your note.'
                : item.options.length && option === null
                  ? `An option sends it with your note · ${keys.hint}`
                  : keys.hint}
            </span>
          </label>
          <div className="flex flex-wrap items-center gap-2">
            {showAnswer ? (
              <button
                type="button"
                data-testid="answer-button"
                disabled={!canAnswer || busy}
                onClick={() => submit(option)}
                className="inline-flex h-8 items-center gap-1.5 rounded-md bg-ac px-3 text-[13px] font-semibold text-ac-tx hover:bg-ac2 disabled:opacity-50 max-md:h-12 max-md:flex-1 max-md:justify-center"
              >
                <Send size={14} aria-hidden /> {answer.isPending ? 'Answering…' : 'Answer'}
              </button>
            ) : null}
            <button
              type="button"
              disabled={discuss.isPending}
              onClick={() => discuss.mutate(item.id, { onSuccess: () => void navigate(controllerPath) })}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-bd bg-s2 px-3 text-[13px] hover:bg-s3 max-md:h-12 max-md:flex-1 max-md:justify-center"
            >
              <MessageSquare size={14} aria-hidden /> Discuss
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => resolve.mutate(item.id)}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-bd px-3 text-[13px] text-tx2 hover:bg-s2 max-md:h-12 max-md:flex-1 max-md:justify-center"
            >
              <X size={14} aria-hidden /> Dismiss
            </button>
          </div>
          {actionError ? <ActionError error={actionError} /> : null}
          <p className="text-[12px] text-tx3">
            {answerDestination(item, controllersMayApprove(danger.data, item.project_id))}{' '}
            {/* Only where option buttons are shown (VM-376); approvals have Approve / Reject, health items none. */}
            {item.options.length && item.type !== 'approval' ? (
              <>
                <span className="md:hidden">Tap an option to answer right away.</span>
                <span className="max-md:hidden">Click an option to answer right away.</span>
              </>
            ) : null}
          </p>
        </Section>
      ) : item.status === 'answered' ? (
        <Section label="Next">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => resolve.mutate(item.id)}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-bd bg-s2 px-3 text-[13px] hover:bg-s3 max-md:h-12"
            >
              <Check size={14} aria-hidden /> Resolve
            </button>
            <Link to={controllerPath} className="text-[13px] text-blue hover:underline">
              Open the controller
            </Link>
          </div>
          {actionError ? <ActionError error={actionError} /> : null}
        </Section>
      ) : null}

      {error ? (
        <p role="alert" className="px-4 pb-3 text-[13px] text-red">
          {errorMessage(error)}
        </p>
      ) : null}

      {item.type === 'health' && item.dedup_key ? <MuteSection item={item} mutations={mutations} /> : null}

      <Section label={`Thread (${item.thread.length})`}>
        {item.thread.length === 0 ? <p className="text-[12px] text-tx3">No messages yet.</p> : null}
        <ol className="flex flex-col gap-2">
          {item.thread.map((m, i) => (
            <Fragment key={`${m.at}-${i}`}>
              {/* Day separators (task VM-72): before the first message and wherever the day changes. */}
              {i === 0 || !sameDay(item.thread[i - 1]!.at, m.at) ? (
                <li className="list-none">
                  <DayDivider at={m.at} />
                </li>
              ) : null}
              <li className="min-w-0 rounded-md bg-s2 px-3 py-2">
                <div className="flex flex-wrap gap-x-2 text-[12px] text-tx3">
                  <span className="font-semibold text-tx2">{m.by}</span>
                  <time dateTime={m.at} title={messageFullTime(m.at)} className="font-mono">
                    {messageTime(m.at)}
                  </time>
                </div>
                <p className="text-[13px] break-words whitespace-pre-wrap">
                  <TaskKeyText text={m.text} />
                </p>
              </li>
            </Fragment>
          ))}
        </ol>
        <form
          className="flex min-w-0 gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const t = reply.trim();
            if (t) message.mutate({ id: item.id, text: t }, { onSuccess: () => setReply('') });
          }}
        >
          <input
            value={reply}
            onChange={(e) => setReply(e.target.value)}
            placeholder="Reply in the thread…"
            aria-label="Reply in the thread"
            className="h-8 min-w-0 flex-1 rounded-md border border-bd bg-s1 px-3 text-[13px] text-tx max-md:h-11 max-md:text-[16px]"
          />
          <button
            type="submit"
            disabled={!reply.trim() || message.isPending}
            aria-label="Send message"
            className="grid h-8 w-9 shrink-0 place-items-center rounded-md border border-bd bg-s2 hover:bg-s3 disabled:opacity-50 max-md:h-11 max-md:w-11"
          >
            <Send size={14} aria-hidden />
          </button>
        </form>
      </Section>
    </Card>
  );
}

/**
 * Mute the item's check (task VM-145): resolves the item, and code raises no new item for the same check until the
 * mute ends; while muted, Unmute lifts it.
 */
function MuteSection({ item, mutations }: { item: InboxItem; mutations: Mutations }) {
  const [minutes, setMinutes] = useState<number>(MUTE_CHOICES[2].minutes);
  const { mute } = mutations;
  const outcome = healthOutcome(item);
  const muted = outcome?.kind === 'muted' ? outcome.until : null;
  const pending = mute.isPending && mute.variables?.id === item.id;
  const btn =
    'inline-flex h-8 items-center gap-1.5 rounded-md border border-bd bg-s2 px-3 text-[13px] hover:bg-s3 disabled:opacity-50 max-md:h-12 max-md:flex-1 max-md:justify-center';
  return (
    <Section label="Mute this check">
      {muted ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="min-w-0 flex-1 basis-60 text-[13px] break-words text-tx2">
            <BellOff size={14} aria-hidden="true" className="mr-1 inline align-[-2px]" />
            Muted until <time title={fullTime(muted)}>{untilText(muted)}</time>: no new item for this check before then.
          </p>
          <button
            type="button"
            className={btn}
            disabled={pending}
            onClick={() => mute.mutate({ id: item.id, minutes: 0 })}
          >
            <BellRing size={14} aria-hidden="true" /> {pending ? 'Unmuting…' : 'Unmute'}
          </button>
        </div>
      ) : (
        <>
          <p className="text-[12px] text-tx3">
            {item.status === 'open' ? 'Resolves this item; the' : 'The'} check{' '}
            <span className="font-mono break-all text-tx2">{item.dedup_key}</span> raises no new item (and no push)
            until the mute ends.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5 text-[12px] text-tx2 max-md:w-full">
              <span>For</span>
              <select
                value={minutes}
                onChange={(e) => setMinutes(Number(e.target.value))}
                className="h-8 rounded-md border border-bd bg-s1 px-2 text-[13px] text-tx max-md:h-12 max-md:flex-1"
              >
                {MUTE_CHOICES.map((c) => (
                  <option key={c.minutes} value={c.minutes}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className={btn}
              disabled={pending}
              onClick={() => mute.mutate({ id: item.id, minutes })}
            >
              <BellOff size={14} aria-hidden="true" /> {pending ? 'Muting…' : 'Mute'}
            </button>
          </div>
        </>
      )}
      {mute.isError && mute.variables?.id === item.id ? <ActionError error={mute.error} /> : null}
    </Section>
  );
}

/** An action's error next to its buttons, scrolled into view when it appears (task 430). */
function ActionError({ error }: { error: unknown }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    ref.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, [error]);
  return (
    <p ref={ref} role="alert" className="scroll-mb-4 text-[13px] break-words text-red max-md:scroll-mb-24">
      {errorMessage(error)}
    </p>
  );
}
