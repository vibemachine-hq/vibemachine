/**
 * Inbox screen (task 67, reworked by task VM-929 after design VM-928). Header counts (need you / FYI / urgent) and the
 * stale pill, a toolbar (All / Needs me / FYI, project, sort, status), type chips of the view, then the items grouped
 * by project (global ones under *Platform*), then task (*Not tied to a task*), most urgent first; a task's agent
 * decisions roll into one FYI bundle in the All view. Filters live in the URL. A click on a card (or a deep link
 * `?item=<id>`) expands it in place, its groups open; a filter that hides a linked card is lifted with a note. Phone:
 * urgent items and approvals carry full-width option buttons where one tap answers. Answers invalidate
 * `['inbox', …]` and `['tasks', …]`; live events invalidate `['inbox']` too.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  Account,
  InboxItem,
  MessageAttachment,
  InboxStatus,
  InboxTaskRef,
  InboxType,
  Node,
  Project,
  PipelineRunDetail,
  UiMode,
  Urgency,
} from '@vibem/shared';
import {
  CONTROLLER_REQUEST_CAUSE_LABELS,
  CONTROLLER_REQUEST_CAUSES,
  hideMarkers,
  type ControllerRequestCause,
} from '@vibem/shared/light';
import {
  BellOff,
  BellRing,
  CalendarRange,
  Check,
  CircleArrowUp,
  HeartPulse,
  KeyRound,
  ListChecks,
  MessageSquare,
  Newspaper,
  Send,
  ShieldAlert,
  ChevronUp,
  Filter,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { PHONE_QUERY, useMediaQuery } from '../ui/media.js';
import { ReportBody } from './inbox/ReportBody.js';
import { SHEET_FIELD, SHEET_LABEL, SHEET_ROW, Sheet } from '../ui/Sheet.js';
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { useLiveSearchParams } from '../ui/searchParams.js';
import { glossaryDescription } from '../ui/Glossary.js';
import { api, ApiError, errorMessage, isNotFound } from '../lib/api.js';
import { listInboxAll, type InboxList } from '../lib/inbox.js';
import { TaskKeyText } from '../ui/TaskRef.js';
import { Markdown } from '../transcript/markdown.js';
import { ago, clock, fullTime, messageFullTime, messageTime, sameDay } from '../ui/format.js';
import { DayDivider } from '../ui/DayDivider.js';
import { shortcutKey } from '../ui/shortcutKey.js';
import { Card, Chip, EmptyState, Note, Pill, SCROLL_FADE, StatusPill, toneVar, type Tone } from '../ui/kit.js';
import { ExpertOnly, OnDemand, useKitMode } from '../ui/simple.js';
import { ROW, RowButton, rowProps } from '../ui/rowlink.js';
import { ENTITY_HIT, ENTITY_TRUNCATE, EntityLink, type EntityRef } from '../ui/EntityLink.js';
import { useAllProjects, useProjects } from '../ui/projects.js';
import { useComposerKeys } from '../ui/composerKeys.js';
import { afterSend } from '../ui/drafts.js';
import { HeldItems, useLiveList } from '../ui/liveList.js';
import { CredentialDialog } from './AccountAdd.js';
import { DeviceLoginDialog } from './AccountLogins.js';
import { Button, Segmented } from './controls.js';
import { SkipMasterRelease } from './settings/MasterUpdateCard.js';
import { OwnerCheckAnswer, OwnerChecklist, ownerCheckParts } from './OwnerCheck.js';
import { CommandBlock } from './provisions/AddNodeDialog.js';
import { DesignScreens, DesignVariants, isDesignReview, isVariantsReview, VARIANT_PICK } from './DesignScreens.js';
import { UiShots } from './board/UiShots.js';
import { ProvisionInboxLink } from './provisions/ProvisionPages.js';
import { groupRows, QuestionGroup } from './inbox/QuestionGroup.js';
import { FyiBundle, isLone, OkAll, ProjectGroupView, TaskGroupView } from './inbox/InboxGroups.js';
import {
  cardControls,
  DOUBLE_KEY_MS,
  ignoresKey,
  isNegativeOption,
  needsDoubleKey,
  recommendedOf,
} from './inbox/answers.js';
import { ReasonDialog, type ReasonSend } from './inbox/ReasonDialog.js';
import { BulkBar, GroupSelectBox, SelectBox, useSelection } from './inbox/BulkBar.js';
import { DiscussPanel, SuggestionStrip } from './inbox/DiscussPanel.js';
import { controllerName, type SuggestionView } from './inbox/discuss.js';
import {
  AnsweredRow,
  CardAnswers,
  DefaultMark,
  RecommendedMark,
  UndoToast,
  useCardOutOfView,
} from './inbox/CardAnswers.js';
import { swipeActions, type SwipeAction } from './inbox/swipe.js';
import { SwipeRow } from './inbox/SwipeRow.js';
import { useHeldAnswers, type HeldAnswer, type HeldAnswers } from './inbox/pending.js';
import { useHeldBulk, type BulkOutcome } from './inbox/bulk-pending.js';
import {
  COLLAPSED_STORAGE,
  fyiAck,
  groupInbox,
  INBOX_SORTS,
  inboxCounts,
  isFyi,
  loadCollapsed,
  matchesShow,
  typeMatchesShow,
  parseShow,
  parseSort,
  typesOf,
  TO_ANSWER_HINT,
  type InboxSort,
} from './inbox/grouping.js';

// ── Pure helpers (unit-tested) ────────────────────────────────────────────────────────────────────────────────────

/**
 * The empty state of a view (VM-1246, DESIGN §6 "say what will appear"): what lands in it, or that the filters hide
 * everything.
 */
export function emptyViewText(view: InboxView, filtered: boolean): string {
  const what = { open: 'open items', answered: 'answered items', archive: 'archived items' }[view];
  if (filtered) return `No ${what} with these filters.`;
  if (view === 'answered') return 'Nothing answered yet: items you or a controller answer move here, with the answer.';
  if (view === 'archive') return 'Nothing archived yet: resolved and expired items move here.';
  return 'Nothing open.';
}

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
  'report',
  'notice',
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

/** A deep link can outlive its inbox item; malformed ids are rejected the same way by the API. */
export function isMissingInboxItem(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 400 || error.status === 404);
}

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
    // Updates (task VM-486), the morning digest (task VM-200) and notices (task VM-882) are calm information, never
    // red: failures are `health` items.
    case 'question':
    case 'decision':
    case 'update':
    case 'digest':
    case 'report':
    case 'notice':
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
  // The weekly project report (task VM-1778).
  if (type === 'report') return 'weekly report';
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
 * The words before an item's auto-resolve time (VM-612): "auto-answers at 11:57" today, "auto-answers 4 Dec, 11:57" on
 * another day (the time itself is `untilText`, as on agent decisions: a bare clock read as already past). The closed
 * card's foot line says it the same way (VM-2759); an item without options closes itself.
 */
export function autoResolveLead(
  type: InboxItem['type'],
  iso: string,
  now = Date.now(),
  mode: UiMode = 'expert',
  hasDefault = true,
): string {
  const at = sameDay(iso, new Date(now).toISOString()) ? 'at ' : '';
  if (type === 'assumption') return mode === 'simple' ? `OK'd automatically ${at}` : 'confirms itself ';
  return hasDefault ? `auto-answers ${at}` : `resolves itself ${at}`;
}

/** Self-test checks with one reading per object (`account.<id>`, `tls.<name>`; doctor/checks.ts). */
const PER_OBJECT_CHECKS = new Set(['account', 'tls']);

/**
 * The check family of a health item (task VM-447, "all N like this"): `guard:01M…` → `guard`. Self-test items
 * (`doctor:<check>[@<node>]`) are one family per check (VM-604): `doctor:node.connection@N1` → `doctor:node.connection`,
 * `doctor:account.<id>` → `doctor:account` — a node going offline never shares a family with an account.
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
    // The danger preset `allow_approvals` lets controllers answer too (decision 51, task 327).
    const who = controllersMayApprove
      ? 'Controllers can answer approvals too while the danger switch is on.'
      : 'Only you can answer approvals.';
    // A design's review (VM-218): who answers follows `task_types.design.approval`; the item says so in its context.
    if (item.options && isVariantsReview({ ...item, options: item.options })) {
      return 'Pick makes that variant the design: its implementation starts and its dev runs get this variant to match; the other variants are kept as not chosen. Request changes sends every variant (or the one you name) back to its design run with your text.';
    }
    if (item.gate === 'design') {
      return 'Approve marks the design done and lets its implementation start (its dev runs get this design to match). Request changes sends it back to a design run with your text, starting from this proposal.';
    }
    if (item.gate === 'issue_intake') {
      // A new issue the intake rules want the owner to look at first (VM-1227).
      return `${who} Create makes the issue a task; Merge links it to an existing task (for "Merge into a task…" write its key in a note); Decline keeps it out (a note with it is posted on the issue).`;
    }
    if (item.gate === 'mirror_scan') {
      // A public mirror push blocked by its pre-push scan (VM-869): owner only, whatever the danger switch.
      return 'Only you can answer this. Fix and retry files a task for a dev run; Allow this once pushes with exactly these findings accepted (recorded in Activity); Mark false positive adds them to the project setting mirrors.scan_allow and pushes again; Leave blocked does nothing.';
    }
    if (item.gate === 'mirror_reset') {
      // A mirror branch that diverged from its source (VM-1561): owner only.
      return 'Only you can answer this. Reset mirror to source force-pushes the source branch over the mirror, dropping the listed commits (only while the mirror is still at the head shown; recorded in Activity); Leave diverged does nothing.';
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
    const label = item.options?.find((o) => o.key === item.default_option)?.label;
    return `The agent went on with ${label ? `"${label}"` : 'the default'} for the ${linked}. That answer resolves it; any other creates a "Revisit assumption" task.`;
  }
  if (item.run_id) return 'Your answer goes back to the run that asked.';
  return item.project_id
    ? "Your answer goes to the project's controller and the linked tasks."
    : 'Your answer goes to the Controller.';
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
  // "Take this check" (task VM-460): an owner check to the Controller's danger session.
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
  // "OK all n" on FYI items (task VM-929): agent decisions confirmed, digests read, health acknowledged, the rest
  // resolved; one request per item (health in one), every outcome invalidates the list.
  const okAll = useMutation({
    mutationFn: async (items: InboxItem[]) => {
      const health = items.filter((i) => fyiAck(i)?.kind === 'acknowledge').map((i) => i.id);
      const jobs: Promise<unknown>[] = health.length ? [api.ops.acknowledgeInboxItems({ body: { ids: health } })] : [];
      for (const i of items) {
        const how = fyiAck(i);
        if (how?.kind === 'answer') {
          jobs.push(api.ops.answerInboxItem({ params: { id: i.id }, body: { option: how.option } }));
        } else if (how?.kind === 'resolve') jobs.push(api.ops.resolveInboxItem({ params: { id: i.id } }));
      }
      const results = await Promise.allSettled(jobs);
      const failed = results.filter((r) => r.status === 'rejected').length;
      if (failed) throw new Error(`${failed} of ${items.length} could not be confirmed`);
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['inbox'] });
      void qc.invalidateQueries({ queryKey: ['tasks'] });
    },
  });
  return { answer, message, resolve, discuss, take, mute, ack, clearStale, okAll };
}

/** "Got it" on a health item, and "Got it for all N like this" when its check family has more open items (VM-447). */
function GotIt({
  item,
  similar,
  mutations,
  primary = false,
  children,
}: {
  item: InboxItem;
  similar: InboxItem[];
  mutations: Mutations;
  /** The opened card's main action (VM-2759). */
  primary?: boolean;
  /** More actions in the same row. */
  children?: ReactNode;
}) {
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
          // Secondary in lists, as on the Dashboard (VM-624): orange is for the one primary action, not every health row.
          className={`inline-flex items-center gap-1.5 rounded-md border px-3 text-[13px] font-semibold disabled:opacity-50 max-md:justify-center ${
            primary
              ? 'h-8 border-ac bg-ac text-ac-tx hover:bg-ac2 max-md:h-12 max-md:w-full'
              : 'h-8 border-bd bg-s1 text-tx hover:bg-s2 max-md:h-11 max-md:flex-1'
          }`}
        >
          <Check size={14} aria-hidden /> {pending ? 'Acknowledging…' : 'Got it'}
        </button>
        {children}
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

/**
 * The open updates digest with a newer master release (VM-2125: Skip this version): the digest's line
 * "VibeMachine v0.4.0 → v0.5.0 (channel …)".
 */
export function isMasterUpdateItem(item: Pick<InboxItem, 'type' | 'status' | 'dedup_key' | 'context'>): boolean {
  return (
    item.type === 'update' &&
    item.status === 'open' &&
    item.dedup_key === 'updates' &&
    /^VibeMachine \S+ → .+\(channel /m.test(item.context)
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
          <Link to="/activity/jobs" className="text-[13px] text-blue hover:underline max-md:min-h-11">
            {`Updating on ${count} node${count === 1 ? '' : 's'} — see Jobs`}
          </Link>
        ) : null}
      </div>
      {apply.isError ? <ActionError error={apply.error} /> : null}
    </div>
  );
}

/** Every filter of the page, read from the URL (task VM-929). `?view=answered|archive` of old links is a status. */
export function inboxParams(params: URLSearchParams) {
  const legacy = params.get('view');
  return {
    status: parseView(params.get('status') ?? legacy),
    show: parseShow(legacy),
    type: parseType(params.get('type')),
    project: params.get('project') || null,
    sort: parseSort(params.get('sort')),
    focus: parseFocus(params.get('focus')),
    group: params.get('group') || null,
    cause: parseCause(params.get('cause')),
    item: params.get('item') || null,
  };
}

/** `?cause=` (task VM-888): run requests of one cause. */
export function parseCause(v: string | null): ControllerRequestCause | null {
  return (CONTROLLER_REQUEST_CAUSES as readonly string[]).includes(v ?? '') ? (v as ControllerRequestCause) : null;
}

/** The project filter the list loads (task VM-1027): a project page's scope wins over the URL's `?project=`. */
export function inboxProject(urlProject: string | null, scope?: Pick<Project, 'id'> | null): string | null {
  return scope ? scope.id : urlProject;
}

/** Whether an item belongs in a project page's inbox (task VM-1027): never a global or another project's item. */
export function inScope(item: Pick<InboxItem, 'project_id'>, scope?: Pick<Project, 'id'> | null): boolean {
  return !scope || item.project_id === scope.id;
}

/** Whether an item passes the client-side filters (view, type, focus, question group, request cause). */
export function passes(
  item: InboxItem,
  f: Pick<ReturnType<typeof inboxParams>, 'show' | 'type' | 'focus' | 'group'> &
    Partial<Pick<ReturnType<typeof inboxParams>, 'cause'>>,
): boolean {
  return (
    matchesShow(item, f.show) &&
    (f.type === null || item.type === f.type) &&
    matchesFocus(item, f.focus) &&
    (!f.group || item.group_key === f.group) &&
    (!f.cause || item.cause === f.cause)
  );
}

function useStoredCollapsed() {
  const [collapsed, setCollapsed] = useState<Set<string>>(() =>
    loadCollapsed(typeof window === 'undefined' ? undefined : window.localStorage),
  );
  const toggle = (key: string, close: boolean) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (close) next.add(key);
      else next.delete(key);
      try {
        window.localStorage.setItem(COLLAPSED_STORAGE, JSON.stringify([...next]));
      } catch {
        // Private mode: the choice lasts for this page only.
      }
      return next;
    });
  return { collapsed, toggle };
}

// ── Page ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * `scope` (task VM-1027): the project page's Inbox tab — the same page fixed to the items that project sent (its runs,
 * its controller, its jobs); no project picker, and a deep link never lifts in another project's or a global card.
 */
export function InboxPage({ scope }: { scope?: Pick<Project, 'id' | 'slug' | 'name'> } = {}) {
  // The live URL for updates (VM-1410): a filter set right after another keeps it.
  const [params, setParams] = useLiveSearchParams();
  const f = inboxParams(params);
  const { status: view, show, type, sort, focus, group, cause } = f;
  // The project the list loads: fixed by the scope, else the URL's filter.
  const project = inboxProject(f.project, scope);
  // The project the owner filtered by (the filter line, Clear filters); a scope is no filter.
  const projectFilter = scope ? null : project;
  const selectedId = f.item;
  const [missingLinkedItem, setMissingLinkedItem] = useState(false);

  const set = (key: string, value: string | null) => {
    if (key === 'item' && value) setMissingLinkedItem(false);
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (key === 'status' || key === 'view') {
          // The status and the Needs me / FYI view share nothing but old links' `view`.
          const legacy = next.get('view');
          if (legacy === 'answered' || legacy === 'archive') {
            next.delete('view');
            if (key === 'view' && !next.get('status')) next.set('status', legacy);
          }
        }
        if (value === null || value === '') next.delete(key);
        else next.set(key, value);
        // A type chip of the other view goes with the switch (the chip row shows only the view's types).
        const t = parseType(next.get('type'));
        if (key === 'view' && t && !typeMatchesShow(t, parseShow(value))) next.delete('type');
        if (key !== 'item') next.delete('item');
        return next;
      },
      { replace: key !== 'item' },
    );
  };

  // Load more of Answered / Archive (task VM-690); back to one page when the view or a filter changes. The Open
  // status loads every open item and filters by type here, so the type chips can count.
  const [more, setMore] = useState({ at: '', pages: 1 });
  const apiType = view === 'open' ? null : type;
  const listAt = `${view}|${apiType ?? ''}|${project ?? ''}`;
  const pages = more.at === listAt ? more.pages : 1;
  const list = useQuery({
    queryKey: inboxListKey(view, apiType, project, pages),
    queryFn: () => fetchList(view, apiType, project, pages),
    staleTime: 15_000,
    // Load more keeps the loaded rows on screen while the longer list loads; another view starts empty.
    placeholderData: (prev, prevQuery) =>
      prevQuery &&
      prevQuery.queryKey.slice(0, 5).join('|') === inboxListKey(view, apiType, project).slice(0, 5).join('|')
        ? prev
        : undefined,
  });
  const projects = useProjects();
  // Names of every live project, the master's internal one too (its items are not "deleted").
  const allProjects = useAllProjects();
  const projectMap = new Map((allProjects.data ?? []).map((p) => [p.id, p]));
  // Items of a project in the trash or gone (task VM-677) stay visible and closable: the project shows as "(deleted)".
  const projectName = (id: string | null, ref?: InboxItem['project']) => {
    if (!id) return 'Platform';
    const p = projectMap.get(id);
    if (!p) {
      if (!allProjects.data) return ref?.name ?? 'project';
      return ref ? `${ref.name} (deleted)` : '(deleted)';
    }
    return p.status === 'archived' ? `${p.name} (archived)` : p.name;
  };
  // The project of an item as a link (VM-2160): slug, the internal project (→ /controller), deleted = plain text.
  const projectInfo = (id: string | null, ref?: InboxItem['project']): ProjectInfo | null => {
    if (!id) return null;
    const p = projectMap.get(id);
    const slug = p?.slug ?? ref?.slug;
    if (!slug) return null;
    return { slug, internal: !!p?.internal, exists: !!p || !allProjects.data };
  };
  const mutations = useInboxMutations();
  // One-click answers (task VM-930): held for the undo window, then sent.
  const answers = useHeldAnswers();
  const { focused, armed } = useInboxKeys(answers);
  // Discuss panel (task VM-932): the item under discussion lives in the URL (`?discuss=<id>`).
  const discussId = params.get('discuss');
  const controllerOf = (item: Pick<InboxItem, 'project_id' | 'project'>) =>
    item.project_id ? controllerName(projectName(item.project_id, item.project)) : controllerName(null);
  const applySuggestion = (item: InboxItem, s: SuggestionView) =>
    answers.hold({
      id: item.id,
      option: s.option,
      ...(s.text ? { text: s.text } : {}),
      label: s.answerLabel,
      where: item.tasks?.[0]?.key ?? null,
    });
  const { collapsed, toggle } = useStoredCollapsed();
  // Urgent groups open even when closed before; closing one again holds for this visit.
  const [closedNow, setClosedNow] = useState<Set<string>>(() => new Set());
  // FYI bundles the owner opened (Show).
  const [bundles, setBundles] = useState<Set<string>>(() => new Set());

  const loaded = list.data?.items ?? [];
  const hasMore = list.data?.more ?? false;
  const counts = inboxCounts(loaded);
  // Counts only of a loaded list (VM-2087): while it loads or after a failed read no chip or header shows a number.
  const known = list.data !== undefined;
  // Stale items (task VM-934): nobody needs them any more; one click clears them.
  const stale = view === 'open' ? loaded.filter((i) => i.status === 'open' && i.stale_reason).length : 0;
  // Type chip counts: the loaded items of the view (Needs me / FYI) and the other filters.
  const typeCount = (t: InboxType) =>
    view === 'open' && known ? loaded.filter((i) => i.type === t && passes(i, { ...f, type: null })).length : undefined;
  // A chip shows when it has items or is chosen (VM-2760). Answered and Archive load the chosen type only, or a first
  // page: there the other chips stay.
  const typeShown = (t: InboxType) =>
    t === type ||
    (known &&
      (view === 'open'
        ? (typeCount(t) ?? 0) > 0
        : type !== null || hasMore || loaded.some((i) => i.type === t && passes(i, f))));
  const shownTypes = typesOf(show)
    .map((set_) => set_.filter(typeShown))
    .filter((set_) => set_.length > 0);
  // New items wait while the pointer is over the list and fade in (VM-691).
  const live = useLiveList(
    list.data ? loaded.filter((i) => passes(i, f)) : undefined,
    (i) => i.id,
    `${listAt}|${show}|${type ?? ''}|${focus ?? ''}|${group ?? ''}|${cause ?? ''}`,
  );
  // A deep link (`?item=`, notifications, digests) to a card the filters hide: shown anyway, with a note.
  const linked = useQuery({
    queryKey: inboxItemKey(selectedId ?? ''),
    queryFn: () => api.ops.getInboxItem({ params: { id: selectedId ?? '' } }) as Promise<InboxItem>,
    enabled: !!selectedId && !!list.data && !live.items.some((i) => i.id === selectedId),
    staleTime: 15_000,
  });
  useEffect(() => {
    if (!selectedId || !linked.isError || !isMissingInboxItem(linked.error)) return;
    setMissingLinkedItem(true);
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('item');
        return next;
      },
      { replace: true },
    );
  }, [selectedId, linked.isError, linked.error, setParams]);
  const lifted =
    !!selectedId &&
    !!list.data &&
    !live.items.some((i) => i.id === selectedId) &&
    linked.data?.id === selectedId &&
    inScope(linked.data, scope);
  const items = lifted && linked.data ? [...live.items, linked.data] : live.items;
  const groups = groupInbox(items, sort);
  // A project's own inbox (VM-1260): its one project group goes without a head that repeats the page.
  const single = scope && groups.length === 1 && groups[0]!.projectId === scope.id ? groups[0]! : null;
  // Bulk actions (task VM-933): selection mode over the open cards on screen.
  const selectable = view === 'open' ? items.filter((i) => i.status === 'open') : [];
  const selection = useSelection(selectable.map((i) => i.id));
  // A confirmed bulk action is held for its undo window (VM-1055); its result arrives afterwards.
  const [bulkResult, setBulkResult] = useState<BulkOutcome | null>(null);
  const bulk = useHeldBulk((r) => {
    setBulkResult(r);
    // What failed is selected again for Retry.
    const failed = r.results.filter((x) => x.outcome === 'failed').map((x) => x.id);
    if (failed.length) selection.only(failed);
  });
  const heldOf = (id: string) => answers.held.get(id) ?? bulk.rowOf(id);
  /** Undo / Retry of a card's answered row: its single answer, or its place in the held bulk batch. */
  const answersOf = (id: string): HeldAnswers =>
    answers.held.has(id) ? answers : { ...answers, undo: bulk.undoItem, retry: bulk.retry };
  // The card carries its Undo; the toast is for a card out of view, and for a held bulk batch (VM-2760).
  const answeredOutOfView = useCardOutOfView(answers.latest?.id ?? null);
  const openIds = (list: readonly InboxItem[]) => list.filter((i) => i.status === 'open').map((i) => i.id);
  useSelectKey(selection, view === 'open');
  const filtered =
    type !== null || projectFilter !== null || focus !== null || group !== null || cause !== null || show !== 'all';
  const bundling = show === 'all' && view === 'open';
  // Phones (VM-1631, design VM-1598 §4): one toolbar row (Needs me · FYI · All + Filters); the rest in a sheet.
  const phone = useMediaQuery(PHONE_QUERY);
  // The phone's sheet and simple mode's desktop row open on their own: an open row is no reason for the sheet to pop up
  // when the mode or the width changes (VM-2504).
  const [sheetOpen, setSheetOpen] = useState(false);
  const [filterRow, setFilterRow] = useState(false);
  // Simple mode (VM-2202): no type chips, header counts or Select; sort and status sit behind the Filter button at
  // every width (a sheet on phones, a row under the toolbar on desktops).
  const simple = useKitMode() === 'simple';
  const filterCount = [
    type,
    projectFilter,
    view !== 'open' ? view : null,
    sort !== 'urgent' ? sort : null,
    focus,
    group,
    cause,
  ].filter((x) => x !== null).length;
  /** What the simple desktop Filter button holds (VM-2202): status and sort. */
  const sortStatusCount = [view !== 'open' ? view : null, sort !== 'urgent' ? sort : null].filter(
    (x) => x !== null,
  ).length;
  const clearFilters = () =>
    setParams(
      (prev) => {
        const next = new URLSearchParams();
        const sorted = prev.get('sort');
        if (sorted) next.set('sort', sorted);
        return next;
      },
      { replace: true },
    );

  // The linked card scrolls into view once its group is drawn.
  const scrolled = useRef<string | null>(null);
  useEffect(() => {
    if (!selectedId || scrolled.current === selectedId) return;
    const el = document.getElementById(`inbox-item-${selectedId}`);
    if (!el) return;
    scrolled.current = selectedId;
    el.scrollIntoView?.({ block: 'start' });
  });

  const has = (keys: readonly string[]) => (selectedId ? keys.includes(selectedId) : false);
  const isOpen = (key: string, ids: readonly string[], urgent: boolean) =>
    has(ids) || !collapsed.has(key) || (urgent && !closedNow.has(key));
  const flip = (key: string, open: boolean) => {
    toggle(key, open);
    setClosedNow((prev) => {
      const next = new Set(prev);
      if (open) next.add(key);
      else next.delete(key);
      return next;
    });
  };
  const okAllButton = (fyi: readonly InboxItem[], label: (n: number) => string, className?: string) => {
    const todo = fyi.filter((i) => fyiAck(i) !== null);
    if (!todo.length) return null;
    const ids = todo.map((i) => i.id);
    const pending = mutations.okAll.isPending && mutations.okAll.variables?.some((i) => ids.includes(i.id)) === true;
    return (
      <OkAll
        count={todo.length}
        label={label(todo.length)}
        pending={pending}
        onClick={() => mutations.okAll.mutate(todo)}
        {...(className ? { className } : {})}
      />
    );
  };

  /** `lone`: the only item of its task, the card names the task itself (VM-2760). */
  const card = (item: InboxItem, lone = false) =>
    item.id === selectedId ? (
      <ExpandedCard
        key={item.id}
        item={item}
        projectName={projectName}
        projectInfo={(id) => projectInfo(id, item.project)}
        onClose={() => set('item', null)}
        mutations={mutations}
        similar={(i) => similarOpen(loaded, i)}
        onDiscuss={() => set('discuss', item.id)}
      />
    ) : (
      <InboxCard
        key={item.id}
        item={item}
        selected={false}
        task={lone ? (item.tasks?.[0] ?? null) : null}
        onSelect={() => set('item', item.id)}
        held={heldOf(item.id)}
        focused={focused === item.id}
        armed={armed?.id === item.id ? armed.key : null}
        onAnswer={(option, text, label, attachments) => {
          const task = item.tasks?.[0];
          const files = attachments?.length && task ? attachments : null;
          // The reason names the screenshots that go to the linked task with it (VM-931).
          const said = files
            ? `${text ?? ''}\n\nScreenshots on ${task!.key}: ${files.map((f) => f.name).join(', ')}`
            : text;
          answers.hold({
            id: item.id,
            option,
            ...(said ? { text: said.trim() } : {}),
            label,
            where: task?.key ?? null,
            ...(files ? { attachments: files, taskId: task!.key } : {}),
          });
        }}
        answers={answersOf(item.id)}
        mutations={mutations}
        similar={similarOpen(loaded, item)}
        fresh={live.fresh(item.id)}
        discussing={discussId === item.id}
        controller={controllerOf(item)}
        onDiscuss={() => set('discuss', item.id)}
        onApplySuggestion={(sv) => applySuggestion(item, sv)}
        selecting={selection.selecting}
        {...(view === 'open' ? { onLongPress: () => selection.toggle(item.id) } : {})}
      />
    );
  // In selection mode each open card gets its checkbox (task VM-933).
  const pickable = (item: InboxItem, lone = false) =>
    selection.selecting && item.status === 'open' ? (
      <div key={item.id} className="flex min-w-0 items-start gap-1" data-testid="bulk-row">
        <SelectBox
          state={selection.selected.has(item.id) ? 'all' : 'none'}
          label={`Select ${item.title}`}
          onChange={() => selection.toggle(item.id)}
        />
        <div className="min-w-0 flex-1">{card(item, lone)}</div>
      </div>
    ) : (
      card(item, lone)
    );
  const cards = (list: readonly InboxItem[], lone = false) =>
    groupRows(list).map((row) => {
      if (row.kind === 'item') return pickable(row.item, lone);
      // Related questions of one run (task VM-927): one head, each question its own card.
      const first = row.items[0] as InboxItem;
      return (
        <QuestionGroup
          key={row.key}
          group={row.group}
          project={first.project_id}
          projectName={projectName(first.project_id, first.project)}
          {...questionGroupProject(projectInfo(first.project_id, first.project))}
          items={row.items}
        >
          {row.items.map((i) => pickable(i, lone))}
        </QuestionGroup>
      );
    });

  const showLabels = {
    all: <ShowLabel text="All" count={view === 'open' && known ? counts.all : undefined} />,
    // 'To answer', not 'Needs me' (VM-2080): Needs me (the page) also counts health, node items and agent decisions.
    needs: (
      <ShowLabel text="To answer" count={view === 'open' && known ? counts.needs : undefined} title={TO_ANSWER_HINT} />
    ),
    fyi: <ShowLabel text="FYI" count={view === 'open' && known ? counts.fyi : undefined} />,
  };
  const projectSelect = (
    <select
      aria-label="Project"
      value={project ?? ''}
      onChange={(e) => set('project', e.target.value || null)}
      className="h-8 min-w-0 rounded-md border border-bd bg-s1 px-2 text-[12px] text-tx max-md:h-11 md:w-48"
    >
      <option value="">All projects</option>
      <option value="global">Platform</option>
      {(projects.data ?? []).map((p) => (
        <option key={p.id} value={p.slug}>
          {p.name}
        </option>
      ))}
      {/* An old link by id, or a project not in the list: keep it selectable. */}
      {project && project !== 'global' && !(projects.data ?? []).some((p) => p.slug === project) ? (
        <option value={project}>{projectMap.get(project)?.name ?? project}</option>
      ) : null}
    </select>
  );
  const sortSelect = (
    <select
      aria-label="Sort"
      value={sort}
      onChange={(e) => set('sort', e.target.value === 'urgent' ? null : e.target.value)}
      className="h-8 min-w-0 rounded-md border border-bd bg-s1 px-2 text-[12px] text-tx max-md:h-11"
    >
      {(Object.keys(INBOX_SORTS) as InboxSort[]).map((s) => (
        <option key={s} value={s}>
          {INBOX_SORTS[s]}
        </option>
      ))}
    </select>
  );
  const statusSelect = (
    <select
      aria-label="Status"
      value={view}
      onChange={(e) => set('status', e.target.value === 'open' ? null : e.target.value)}
      className="h-8 min-w-0 rounded-md border border-bd bg-s1 px-2 text-[12px] text-tx max-md:col-span-2 max-md:h-11"
    >
      {(Object.keys(INBOX_VIEWS) as InboxView[]).map((v) => (
        <option key={v} value={v}>
          {INBOX_VIEWS[v].label}
        </option>
      ))}
    </select>
  );
  const typeChips = (
    <>
      {shownTypes.map((set_, i) => (
        <Fragment key={i}>
          {i > 0 ? <span className="mx-1 h-5 w-px shrink-0 bg-bd" aria-hidden /> : null}
          {set_.map((t) => (
            <Chip key={t} active={type === t} onClick={() => set('type', type === t ? null : t)} count={typeCount(t)}>
              {t === 'health' ? <HeartPulse size={13} aria-hidden="true" style={{ color: toneVar('red') }} /> : null}
              {t === 'update' ? (
                <CircleArrowUp size={13} aria-hidden="true" style={{ color: toneVar('blue') }} />
              ) : null}
              {t === 'digest' ? <Newspaper size={13} aria-hidden="true" style={{ color: toneVar('blue') }} /> : null}
              {t === 'report' ? (
                <CalendarRange size={13} aria-hidden="true" style={{ color: toneVar('blue') }} />
              ) : null}
              {/* The chip is one button: the term's explanation is its tooltip, not a hint button inside it (VM-2678). */}
              <span
                className="whitespace-nowrap"
                title={t === 'owner_task' ? glossaryDescription('owner check') : undefined}
              >
                {typeChipLabel(t)}
              </span>
            </Chip>
          ))}
        </Fragment>
      ))}
    </>
  );

  return (
    // `w-full`: inside the project page's flex column (task VM-1027) an auto-margin item would shrink to its content
    // (up to 1240 px, wider than a phone) instead of filling the column.
    <div data-inbox-page className="mx-auto flex w-full max-w-[1240px] min-w-0 flex-col gap-3">
      {/* Phones: the counts live in the toolbar and Select in the Filters sheet; the head stays only for what it alone
          carries (the project inbox's OK all, the count of Answered / Archive); stale items are in the sheet (VM-2760). */}
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 max-md:hidden max-md:has-[[data-keep]]:flex">
        <p
          // Answered and Archive say so on phones too: their status select is in the sheet.
          className={`flex flex-wrap items-baseline gap-x-3 text-[13px] text-tx2 ${view === 'open' ? 'max-md:hidden' : ''}`}
          aria-live="polite"
          {...(view === 'open' ? {} : { 'data-keep': '' })}
        >
          {simple && view === 'open' ? null : !known ? (
            <span data-testid="count-unknown">{list.isError ? 'Could not load the inbox' : 'Loading the inbox…'}</span>
          ) : view === 'open' ? (
            <>
              <span data-testid="count-needs" title={TO_ANSWER_HINT}>
                <span className="font-mono text-[20px] font-semibold" style={{ color: toneVar('ac') }}>
                  {counts.needs}
                </span>
                {' to answer'}
              </span>
              <span data-testid="count-fyi">
                <span className="font-mono text-[20px] font-semibold text-tx">{counts.fyi}</span>
                {' FYI'}
              </span>
              <span data-testid="count-urgent">
                <span
                  className="font-mono text-[20px] font-semibold"
                  style={{ color: counts.urgent ? toneVar('red') : undefined }}
                >
                  {counts.urgent}
                </span>
                {' urgent'}
              </span>
            </>
          ) : (
            <span>
              <span className="font-mono text-[20px] font-semibold text-tx">{`${loaded.length}${hasMore ? '+' : ''}`}</span>
              {` ${INBOX_VIEWS[view].counter}`}
            </span>
          )}
        </p>
        <span className="flex flex-wrap items-center gap-2">
          {stale > 0 && !phone ? <StalePill count={stale} project={project} mutations={mutations} /> : null}
          {selectable.length && !selection.selecting && !simple ? (
            <span className="max-md:hidden">
              <Button onClick={selection.start} title="Select cards for a bulk action (x on a focused card)">
                <ListChecks size={14} aria-hidden /> Select
              </Button>
            </span>
          ) : null}
          {single ? (
            <OkAllKeep>
              {okAllButton(
                single.tasks.flatMap((t) => t.fyi),
                (n) => `OK all ${n} FYI`,
              )}
            </OkAllKeep>
          ) : null}
        </span>
      </header>

      {/* Toolbar (design VM-928 `InboxToolbar`): view, project, sort, status, then the type chips of the view. */}
      {phone ? (
        <div className="flex min-w-0 items-center gap-2" role="group" aria-label="Inbox filters">
          <div className="min-w-0 flex-1">
            <Segmented
              label="Show"
              value={show}
              options={['needs', 'fyi', 'all'] as const}
              onChange={(v) => set('view', v === 'all' ? null : v)}
              fill
              nowrap
              labels={showLabels}
            />
          </div>
          <button
            type="button"
            aria-haspopup="dialog"
            aria-label={filterCount ? `Filter and sort (${filterCount} on)` : 'Filter and sort'}
            onClick={() => setSheetOpen(true)}
            className="relative inline-flex size-11 shrink-0 items-center justify-center rounded-md border border-bd text-tx2 hover:bg-s2"
          >
            <SlidersHorizontal size={16} aria-hidden="true" />
            {filterCount ? (
              <span className="absolute -top-1 -right-1 min-w-4 rounded-full bg-ac px-1 text-center font-mono text-[10px] leading-4 font-semibold text-ac-tx">
                {filterCount}
              </span>
            ) : null}
          </button>
        </div>
      ) : simple ? (
        <>
          <div className="flex min-w-0 flex-wrap items-center gap-2" role="group" aria-label="Inbox filters">
            <div className="min-w-0">
              <Segmented
                label="Show"
                value={show}
                options={['all', 'needs', 'fyi'] as const}
                onChange={(v) => set('view', v === 'all' ? null : v)}
                fill
                nowrap
                labels={showLabels}
              />
            </div>
            <div className="ml-auto flex min-w-0 flex-wrap items-center gap-2">
              {scope ? null : projectSelect}
              <button
                type="button"
                aria-expanded={filterRow}
                aria-controls="inbox-filter-row"
                aria-label={sortStatusCount ? `Filter and sort (${sortStatusCount} on)` : 'Filter and sort'}
                onClick={() => setFilterRow((o) => !o)}
                className={`relative inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border px-2.5 text-[12px] hover:bg-s2 ${
                  filterRow ? 'border-tx3 bg-s2 text-tx' : 'border-bd text-tx2'
                }`}
              >
                <SlidersHorizontal size={14} aria-hidden="true" /> Filter
                {sortStatusCount ? (
                  <span className="min-w-4 rounded-full bg-ac px-1 text-center font-mono text-[10px] leading-4 font-semibold text-ac-tx">
                    {sortStatusCount}
                  </span>
                ) : null}
              </button>
            </div>
          </div>
          {filterRow ? (
            <div
              id="inbox-filter-row"
              className="flex min-w-0 flex-wrap items-center justify-end gap-2"
              role="group"
              aria-label="Filter and sort"
            >
              <span className="text-[12px] text-tx3">Status</span>
              {statusSelect}
              <span className="ml-2 text-[12px] text-tx3">Sort</span>
              {sortSelect}
            </div>
          ) : null}
        </>
      ) : (
        <>
          <div className="flex min-w-0 flex-wrap items-center gap-2" role="group" aria-label="Inbox filters">
            <div className="min-w-0 max-md:w-full">
              <Segmented
                label="Show"
                value={show}
                options={['all', 'needs', 'fyi'] as const}
                onChange={(v) => set('view', v === 'all' ? null : v)}
                fill
                nowrap
                labels={showLabels}
              />
            </div>
            <div className="ml-auto flex min-w-0 flex-wrap items-center gap-2 max-md:ml-0 max-md:grid max-md:w-full max-md:grid-cols-2">
              {scope ? null : projectSelect}
              {sortSelect}
              {statusSelect}
            </div>
          </div>
          {shownTypes.length ? (
            <div
              className={`flex min-w-0 items-center gap-1.5 md:flex-wrap max-md:overflow-x-auto max-md:pb-1 ${SCROLL_FADE}`}
              role="group"
              aria-label="Types"
            >
              {typeChips}
            </div>
          ) : null}
        </>
      )}
      {phone && sheetOpen ? (
        <Sheet
          title="Filter and sort"
          label="Filter and sort"
          aside={
            <button type="button" onClick={clearFilters} className="h-11 px-2 text-[13px] text-blue">
              Reset
            </button>
          }
          onClose={() => setSheetOpen(false)}
        >
          <div className="flex flex-col gap-3 px-4 pb-3">
            {scope ? null : (
              <div className="flex flex-col gap-1">
                <span className={SHEET_FIELD}>Project</span>
                {projectSelect}
              </div>
            )}
            <div className="flex flex-col gap-1">
              <span className={SHEET_FIELD}>Status</span>
              {statusSelect}
            </div>
            {simple || !shownTypes.length ? null : (
              <div className="flex flex-col gap-1">
                <span className={SHEET_FIELD}>Type</span>
                <div className="flex min-w-0 flex-wrap items-center gap-1.5" role="group" aria-label="Types">
                  {typeChips}
                </div>
              </div>
            )}
            <div className="flex flex-col gap-1">
              <span className={SHEET_FIELD}>Sort</span>
              {sortSelect}
            </div>
            {stale > 0 ? (
              <div className="flex flex-col gap-1">
                <span className={SHEET_FIELD}>Nobody needs them any more</span>
                <StalePill count={stale} project={project} mutations={mutations} />
              </div>
            ) : null}
          </div>
          {selectable.length && !selection.selecting && !simple ? (
            <>
              <p className={SHEET_LABEL}>Selection</p>
              <button
                type="button"
                className={SHEET_ROW}
                onClick={() => {
                  setSheetOpen(false);
                  selection.start();
                }}
              >
                <ListChecks size={16} aria-hidden="true" className="shrink-0 text-tx3" />
                Select items…
              </button>
            </>
          ) : null}
        </Sheet>
      ) : null}

      {/* The filter line (design VM-928 artboard 02): what is filtered, each removable, and Clear filters. The status is
          not in it: its select says it (VM-2760). */}
      {filtered ? (
        <div
          className="flex min-w-0 flex-wrap items-center gap-1.5 text-[12px] text-tx3"
          role="group"
          aria-label="Active filters"
        >
          <Filter size={13} aria-hidden className="shrink-0" />
          <span>Showing</span>
          {show !== 'all' ? (
            <FilterTag label="Clear the view filter" onClick={() => set('view', null)}>
              {show === 'fyi' ? 'FYI' : 'To answer'}
            </FilterTag>
          ) : null}
          {type ? (
            <FilterTag label={`Clear the ${typeChipLabel(type)} filter`} onClick={() => set('type', null)}>
              {typeChipLabel(type)}
            </FilterTag>
          ) : null}
          {projectFilter ? (
            <FilterTag label="Clear the project filter" onClick={() => set('project', null)}>
              {projectFilter === 'global'
                ? 'Platform'
                : ((projects.data ?? []).find((p) => p.slug === projectFilter || p.id === projectFilter)?.name ??
                  projectFilter)}
            </FilterTag>
          ) : null}
          {focus ? (
            <FilterTag label={`Clear the ${focus} filter`} onClick={() => set('focus', null)}>
              {focus}
            </FilterTag>
          ) : null}
          {group ? (
            <FilterTag label={`Clear the group filter ${group}`} onClick={() => set('group', null)}>
              {`group ${group}`}
            </FilterTag>
          ) : null}
          {cause ? (
            <FilterTag label={`Clear the cause filter ${cause}`} onClick={() => set('cause', null)}>
              {`cause ${CONTROLLER_REQUEST_CAUSE_LABELS[cause]}`}
            </FilterTag>
          ) : null}
          <button type="button" className="ml-1 text-blue hover:underline max-md:min-h-11" onClick={clearFilters}>
            Clear filters
          </button>
        </div>
      ) : null}

      {lifted ? (
        <div
          className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-bd bg-s2 px-3 py-2 text-[13px] text-tx2"
          data-testid="filter-lifted"
        >
          <span className="min-w-0 break-words">Your filters hide this card; it is shown anyway.</span>
          <button
            type="button"
            className="font-semibold text-ac hover:underline max-md:min-h-11"
            onClick={() =>
              setParams(
                (prev) => {
                  const next = new URLSearchParams();
                  const item = prev.get('item');
                  if (item) next.set('item', item);
                  return next;
                },
                { replace: true },
              )
            }
          >
            Clear filters
          </button>
          <button type="button" className="text-blue hover:underline max-md:min-h-11" onClick={() => set('item', null)}>
            Restore filter
          </button>
        </div>
      ) : null}

      {/* With the discuss panel open (VM-932): the list and a 400 px column beside it; a sheet on phones. */}
      <div
        className={
          discussId
            ? 'flex min-w-0 flex-col gap-3 md:grid md:grid-cols-[minmax(0,1fr)_400px] md:items-start md:gap-4'
            : 'contents'
        }
      >
        <div className={discussId ? 'flex min-w-0 flex-col gap-3' : 'contents'}>
          {missingLinkedItem ? <Note tone="red">This inbox item no longer exists</Note> : null}
          {list.isPending ? (
            <Card>
              <Note>Loading the inbox…</Note>
            </Card>
          ) : list.isError ? (
            <Card>
              <Note tone="red">
                Could not load the inbox: {errorMessage(list.error)}{' '}
                <button
                  type="button"
                  className="font-semibold text-ac hover:underline"
                  onClick={() => void list.refetch()}
                >
                  Retry
                </button>
              </Note>
            </Card>
          ) : items.length === 0 && view === 'open' && !filtered ? (
            <EmptyState
              title={
                scope ? `${scope.name} needs nothing from you right now` : 'Agents need nothing from you right now'
              }
            >
              {scope
                ? 'Questions, approvals and agent decisions of this project’s runs and controller show up here as soon as they need you.'
                : 'Questions, approvals, proposals, agent decisions and limits show up here as soon as an agent needs you.'}
            </EmptyState>
          ) : (
            <section
              aria-label="Inbox items"
              // Phones: room under the last card for the action bar over the tab bar (VM-935).
              className={`relative flex min-w-0 flex-col gap-3 ${selection.selecting ? 'max-md:pb-44' : ''}`}
              {...live.hoverProps}
            >
              {selection.selecting && view === 'open' ? (
                <BulkBar
                  visible={selectable}
                  selection={selection}
                  typeLabel={typeChipLabel}
                  onClose={selection.stop}
                  bulk={bulk}
                  result={bulkResult}
                  setResult={setBulkResult}
                />
              ) : null}
              <HeldItems count={live.held} onShow={live.release} />
              {items.length === 0 ? (
                <Card>
                  <Note>
                    {show === 'needs' && view === 'open' && !type && !projectFilter && !focus && !group
                      ? 'Nothing needs you right now.'
                      : emptyViewText(view, filtered)}
                    {/* The one next action (DESIGN §6, VM-1246): back to what is open. */}
                    {view !== 'open' ? (
                      <>
                        {' '}
                        <button
                          type="button"
                          className="text-blue hover:underline max-md:min-h-11"
                          onClick={() => set('status', null)}
                        >
                          Show open items
                        </button>
                      </>
                    ) : null}
                  </Note>
                </Card>
              ) : (
                groups.map((pg) => {
                  const ids = pg.tasks.flatMap((t) => [...t.needs, ...t.fyi].map((i) => i.id));
                  const name = projectName(pg.projectId, pg.project);
                  const open = isOpen(pg.key, ids, pg.urgent > 0);
                  const slug = pg.projectId ? (projectMap.get(pg.projectId)?.slug ?? pg.project?.slug) : undefined;
                  return (
                    <ProjectGroupView
                      key={pg.key}
                      group={pg}
                      name={name}
                      // Only this project's items (task VM-1027; the project inbox tab is this filter since VM-1440).
                      inboxHref={!scope && slug ? `/inbox?project=${encodeURIComponent(slug)}` : null}
                      bare={pg === single}
                      flat={phone}
                      open={phone || pg === single || open}
                      onToggle={() => flip(pg.key, open)}
                      check={
                        // One box per card, a group's only for a real group (VM-2760).
                        selection.selecting && ids.length > 1 ? (
                          <GroupSelectBox
                            ids={openIds(pg.tasks.flatMap((t) => [...t.needs, ...t.fyi]))}
                            selected={selection.selected}
                            label={`Select all of ${name}`}
                            onSelect={selection.set}
                          />
                        ) : null
                      }
                      okAll={okAllButton(
                        pg.tasks.flatMap((t) => t.fyi),
                        (n) => `OK all ${n} FYI`,
                      )}
                    >
                      {pg.tasks.map((tg) => {
                        const tIds = [...tg.needs, ...tg.fyi].map((i) => i.id);
                        const tUrgent = tg.needs.some((i) => i.status === 'open' && i.urgency === 'urgent');
                        const tOpen = isOpen(tg.key, tIds, tUrgent);
                        const bundled = bundling ? tg.fyi.filter((i) => i.type === 'assumption') : [];
                        const loose = tg.fyi.filter((i) => !bundled.includes(i));
                        // Selection mode opens the bundles: every selected card is on screen.
                        const shown = selection.selecting || bundles.has(tg.key) || has(bundled.map((i) => i.id));
                        return (
                          <TaskGroupView
                            key={tg.key}
                            group={tg}
                            platform={pg.projectId === null}
                            flat={phone}
                            open={tOpen}
                            onToggle={() => flip(tg.key, tOpen)}
                            check={
                              selection.selecting ? (
                                <GroupSelectBox
                                  ids={openIds([...tg.needs, ...tg.fyi])}
                                  selected={selection.selected}
                                  label={`Select all of ${tg.task?.key ?? 'this group'}`}
                                  onSelect={selection.set}
                                />
                              ) : null
                            }
                          >
                            {cards(tg.needs, isLone(tg))}
                            {cards(loose, isLone(tg))}
                            {bundled.length > 1 ? (
                              <>
                                <FyiBundle
                                  items={bundled}
                                  task={tg.task?.key ?? null}
                                  shown={shown}
                                  onToggle={() =>
                                    setBundles((prev) => {
                                      const next = new Set(prev);
                                      if (shown) next.delete(tg.key);
                                      else next.add(tg.key);
                                      return next;
                                    })
                                  }
                                  okAll={okAllButton(bundled, (n) => `OK all ${n}`)}
                                />
                                {shown ? cards(bundled) : null}
                              </>
                            ) : (
                              cards(bundled, isLone(tg))
                            )}
                          </TaskGroupView>
                        );
                      })}
                    </ProjectGroupView>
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
          )}
        </div>
        {discussId ? (
          <DiscussPanel
            key={discussId}
            itemId={discussId}
            fallback={loaded.find((i) => i.id === discussId)}
            nameOf={controllerOf}
            hrefOf={(it) => {
              const slug = it.project_id ? (projectMap.get(it.project_id)?.slug ?? it.project?.slug) : undefined;
              return it.project_id && slug ? `/projects/${slug}/controller` : '/controller';
            }}
            onClose={() => set('discuss', null)}
            onApply={applySuggestion}
          />
        ) : null}
      </div>
      {/* A held bulk batch (VM-1055) takes the toast; single answers come back once it is sent or undone. */}
      <UndoToast
        held={bulk.toast ?? (answeredOutOfView ? answers.latest : null)}
        onUndo={(id) => (id === 'bulk' ? bulk.undo() : answers.undo(id))}
        onRetry={(id) => (id === 'bulk' ? bulk.retry() : answers.retry(id))}
        onDismiss={(id) => (id === 'bulk' ? bulk.dismiss() : answers.dismiss(id))}
      />
    </div>
  );
}

/**
 * Inbox keys on desktop (task VM-930, design VM-928 artboard 13), only while no text field has focus: `j` / `k` move
 * between cards, `1`–`9` pick an option of the focused card, `r` the recommended one, `a` approves / Done / OK, `c`
 * discusses it (VM-932), `u` undoes the newest held answer. Gated approvals and owner checks need their key twice within 2 s.
 */
/**
 * Selection keys (task VM-933, design VM-928 artboard 13): `x` selects the focused card (and starts selection mode),
 * Esc leaves selection mode when no dialog or menu takes it.
 */
function useSelectKey(selection: ReturnType<typeof useSelection>, enabled: boolean) {
  const ref = useRef(selection);
  ref.current = selection;
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || ignoresKey(e)) return;
      if (e.key === 'Escape' && ref.current.selecting && !document.querySelector('[role="dialog"],[role="menu"]')) {
        ref.current.stop();
        return;
      }
      if (shortcutKey(e) !== 'x') return;
      const card = (document.activeElement as HTMLElement | null)?.closest?.<HTMLElement>('[data-inbox-card]');
      const id = card?.getAttribute('data-inbox-card');
      if (!id) return;
      e.preventDefault();
      ref.current.toggle(id);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [enabled]);
}

function useInboxKeys(answers: HeldAnswers) {
  const [focused, setFocused] = useState<string | null>(null);
  const [armed, setArmed] = useState<{ id: string; key: string; at: number } | null>(null);
  const armedRef = useRef(armed);
  armedRef.current = armed;
  const undoRef = useRef(answers);
  undoRef.current = answers;
  useEffect(() => {
    const onFocus = (e: FocusEvent) => {
      const card = (e.target as HTMLElement | null)?.closest?.('[data-inbox-card]');
      setFocused(card?.getAttribute('data-inbox-card') ?? null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || ignoresKey(e)) return;
      const key = shortcutKey(e);
      if (key === 'u') {
        const latest = undoRef.current.latest;
        if (latest) {
          e.preventDefault();
          undoRef.current.undo(latest.id);
        }
        return;
      }
      const cards = [...document.querySelectorAll<HTMLElement>('[data-inbox-card]')];
      const card = (document.activeElement as HTMLElement | null)?.closest?.<HTMLElement>('[data-inbox-card]') ?? null;
      if (key === 'j' || key === 'k') {
        if (!cards.length) return;
        e.preventDefault();
        const at = card ? cards.indexOf(card) : -1;
        const next = cards[Math.min(cards.length - 1, Math.max(0, at < 0 ? 0 : at + (key === 'j' ? 1 : -1)))];
        const target = next?.querySelector<HTMLElement>('[data-row-link]') ?? next;
        target?.focus();
        target?.scrollIntoView?.({ block: 'nearest' });
        return;
      }
      if (!card) return;
      let button: HTMLElement | null = null;
      if (/^[1-9]$/.test(key)) button = card.querySelector(`[data-answer-index="${key}"]`);
      else if (key === 'r') button = card.querySelector('[data-recommended]');
      else if (key === 'a') button = card.querySelector('[data-positive]');
      else if (key === 'c') button = card.querySelector('[data-discuss]');
      if (!button || (button as HTMLButtonElement).disabled) return;
      e.preventDefault();
      const id = card.getAttribute('data-inbox-card') ?? '';
      // No confirm dialog guards gated approvals and owner checks: the key twice (a click needs no second one).
      // Negative options open their reason form, which asks anyway.
      if (
        card.hasAttribute('data-double-key') &&
        button.hasAttribute('data-answer-key') &&
        !button.hasAttribute('data-negative')
      ) {
        const prev = armedRef.current;
        if (!prev || prev.id !== id || prev.key !== key || Date.now() - prev.at > DOUBLE_KEY_MS) {
          setArmed({ id, key, at: Date.now() });
          return;
        }
      }
      setArmed(null);
      button.click();
    };
    document.addEventListener('focusin', onFocus);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('focusin', onFocus);
      document.removeEventListener('keydown', onKey);
    };
  }, []);
  // The "press again" hint ends with its window.
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(null), DOUBLE_KEY_MS);
    return () => clearTimeout(t);
  }, [armed]);
  return { focused, armed };
}

/** A removable filter tag of the filter line. */

/** The project inbox's OK all in the head; marked so the head stays on phones (`data-keep`) only when it shows. */
function OkAllKeep({ children }: { children: ReactNode }) {
  return children ? <span data-keep>{children}</span> : null;
}

function FilterTag({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className="inline-flex h-6 max-w-full min-w-0 items-center gap-1 rounded border border-bd bg-s2 px-1.5 font-mono text-[11px] text-tx2 hover:text-tx max-md:relative max-md:h-9 max-md:min-w-11 max-md:after:absolute max-md:after:inset-x-0 max-md:after:-inset-y-1 max-md:after:content-['']"
    >
      <span className="min-w-0 truncate">{children}</span>
      <X size={11} aria-hidden className="shrink-0" />
    </button>
  );
}

function ShowLabel({ text, count, title }: { text: string; count: number | undefined; title?: string }) {
  return (
    <span className="inline-flex items-center gap-1.5" title={title}>
      {text}
      {count !== undefined ? <span className="font-mono text-tx3">{count}</span> : null}
    </span>
  );
}

/** Type chip labels (design VM-928): plural, sentence case. */
export function typeChipLabel(t: InboxType): string {
  switch (t) {
    case 'owner_task':
      return 'Owner checks';
    case 'assumption':
      return 'Agent decisions';
    case 'health':
      return 'Health';
    case 'blocked':
      return 'Blocked';
    case 'update':
      return 'Updates';
    case 'digest':
      return 'Digest';
    case 'report':
      return 'Reports';
    default:
      return `${t[0]!.toUpperCase()}${t.slice(1)}s`;
  }
}

/** The selected card, expanded in place (design VM-928: no detail pane; deep links open it in its group). */
function ExpandedCard({
  item,
  projectName,
  projectInfo,
  onClose,
  mutations,
  similar,
  onDiscuss,
}: {
  item: InboxItem;
  projectName: (id: string | null, ref?: InboxItem['project']) => string;
  projectInfo: (id: string | null) => ProjectInfo | null;
  onClose: () => void;
  mutations: Mutations;
  similar: (item: InboxItem) => InboxItem[];
  /** Discuss in the panel beside the list (VM-932). */
  onDiscuss?: () => void;
}) {
  return (
    <div
      id={`inbox-item-${item.id}`}
      data-testid="inbox-expanded"
      className="min-w-0 scroll-mt-24 rounded-lg ring-2 ring-[var(--ac)] ring-offset-2 ring-offset-[var(--s1)] max-md:rounded-xl"
    >
      <InboxDetail
        id={item.id}
        fallback={item}
        projectName={(id) => projectName(id, item.project)}
        projectInfo={projectInfo}
        onBack={onClose}
        mutations={mutations}
        similar={similar}
        {...(onDiscuss ? { onDiscuss } : {})}
      />
    </div>
  );
}

// ── List card ─────────────────────────────────────────────────────────────────────────────────────────────────────

export function Pills({
  item,
  project,
  projectLink = null,
  beside = false,
}: {
  item: InboxItem;
  project?: string;
  /** The project's page (VM-2160): the expanded card only; a list card's pills sit inside its open button. */
  projectLink?: ProjectInfo | null;
  /** Beside the task's name on a wide card (VM-2760): one line, as wide as its content. */
  beside?: boolean;
}) {
  const outcome = healthOutcome(item);
  return (
    <div
      className={`flex flex-wrap items-center gap-1.5 text-[12px] text-tx3 ${beside ? '@min-[640px]:flex-nowrap' : ''}`}
    >
      <Pill tone={typeTone(item.type)}>
        {item.type === 'health' ? <HeartPulse size={12} aria-hidden="true" /> : null}
        {item.type === 'update' ? <CircleArrowUp size={12} aria-hidden="true" /> : null}
        {item.type === 'digest' ? <Newspaper size={12} aria-hidden="true" /> : null}
        {item.type === 'report' ? <CalendarRange size={12} aria-hidden="true" /> : null}
        {typeLabel(item.type)}
      </Pill>
      {item.urgency === 'urgent' ? <Pill tone="red">urgent</Pill> : null}
      {item.urgency === 'low' ? (
        <ExpertOnly>
          <Pill tone="gray">low</Pill>
        </ExpertOnly>
      ) : null}
      {item.blocking ? <Pill tone="ac">blocking</Pill> : null}
      {item.status === 'open' && item.stale_reason ? (
        <Pill tone="gray" title={`Stale: ${item.stale_reason}`}>
          stale
        </Pill>
      ) : null}
      {item.status === 'open' && item.handled_by ? (
        <Pill
          tone="tx2"
          title="The Controller is doing this check (inbox.owner_checks: controller first); it comes back to you only if it needs you"
        >
          with the Controller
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
      {(item.tasks?.length ?? 0) > 1 ? (
        <span
          className="rounded border border-bd px-1 font-mono text-[11px] text-tx2"
          title={item
            .tasks!.slice(1)
            .map((t) => `${t.key} ${t.title}`)
            .join('\n')}
        >
          {`+${item.tasks!.length - 1} task${item.tasks!.length > 2 ? 's' : ''}`}
        </span>
      ) : null}
      <span
        className={`flex min-w-0 flex-1 basis-32 items-center gap-1 md:justify-end ${beside ? '@min-[640px]:flex-none' : ''}`}
      >
        {project ? (
          <>
            {projectLink ? (
              // One line (VM-2534): beside the pills on a phone a long name would wrap into a narrow column.
              <span className={ENTITY_TRUNCATE}>
                <EntityLink
                  to={{ kind: 'project', slug: projectLink.slug, internal: projectLink.internal }}
                  exists={projectLink.exists}
                  className={ENTITY_HIT}
                  title={project}
                >
                  {project}
                </EntityLink>
              </span>
            ) : (
              <span className="min-w-0 truncate" title={project}>
                {project}
              </span>
            )}
            <span aria-hidden>·</span>
          </>
        ) : null}
        <time
          dateTime={item.created_at}
          title={fullTime(item.created_at)}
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
  task = null,
  selected,
  onSelect,
  held = null,
  focused = false,
  armed = null,
  onAnswer,
  answers,
  mutations,
  similar = [],
  fresh = false,
  discussing = false,
  controller = 'controller',
  onDiscuss,
  onApplySuggestion,
  onLongPress,
  selecting = false,
}: {
  item: InboxItem;
  /** The card's first line (VM-2760): the task it is about, when no row above names it. */
  task?: InboxTaskRef | null;
  selected: boolean;
  onSelect: () => void;
  /** Phone (VM-935): a long press selects the card for bulk actions. */
  onLongPress?: () => void;
  /** Selection mode: no swipes, a long press toggles the card. */
  selecting?: boolean;
  /** The discuss panel shows this card (VM-932): it keeps the focus ring. */
  discussing?: boolean;
  /** "Shop controller": who a suggestion comes from. */
  controller?: string;
  onDiscuss?: () => void;
  onApplySuggestion?: (s: SuggestionView) => void;
  /** The answer held for its undo window (VM-930): the card shows it in place. */
  held?: HeldAnswer | null;
  focused?: boolean;
  armed?: string | null;
  onAnswer?: (option: string, text: string | undefined, label: string, attachments?: MessageAttachment[]) => void;
  answers?: HeldAnswers;
  mutations: Mutations;
  /** Open health items of the same check family (task VM-447). */
  similar?: InboxItem[];
  /** Arrived live: fades in (VM-691). */
  fresh?: boolean;
}) {
  // Open node/info items carry their options as buttons in the row (task VM-488).
  const infoActions = item.type === 'node' && item.status === 'open';
  // One-click answer controls on the card (task VM-930); the option line stays for items answered expanded.
  const answerable = !!onAnswer && cardControls(item).layout !== 'none';
  // A closed digest or report is its title and Open (VM-2760): the open card shows the items it names and its options.
  const digest = item.type === 'digest' || item.type === 'report';
  // Simple mode (VM-2202): an FYI card's option line ("Read [default]") and the reference chips are left out.
  const simple = useKitMode() === 'simple';
  // Phone gestures (VM-935): swipe right = recommended / OK / Got it, left = the reason sheet of the negative option.
  const swipe = onAnswer ? swipeActions(item) : { right: null, left: null };
  const [reasonKey, setReasonKey] = useState<string | null>(null);
  const onSwipe = (a: SwipeAction) => {
    if (a.kind === 'answer') onAnswer?.(a.option, undefined, a.label);
    else if (a.kind === 'acknowledge') mutations.ack.mutate([item.id]);
    else if (a.kind === 'reason') setReasonKey(a.option);
    else onSelect();
  };
  if (held && answers) {
    return (
      <article
        id={`inbox-item-${item.id}`}
        data-testid="inbox-card-answered"
        className="min-w-0 overflow-hidden rounded-lg border border-bd bg-s1 max-md:rounded-xl"
        style={
          held.state === 'failed'
            ? { borderColor: 'color-mix(in srgb, var(--red) 60%, transparent)' }
            : { background: 'color-mix(in srgb, var(--green) 6%, var(--s1))' }
        }
      >
        <AnsweredRow
          held={held}
          task={task?.key ?? null}
          onUndo={() => answers.undo(item.id)}
          onRetry={() => answers.retry(item.id)}
        />
      </article>
    );
  }
  return (
    <SwipeRow
      actions={swipe}
      onAction={onSwipe}
      onLongPress={item.status === 'open' && onLongPress ? onLongPress : null}
      disabled={selecting}
    >
      <article
        {...rowProps()}
        id={`inbox-item-${item.id}`}
        data-inbox-card={item.id}
        {...(needsDoubleKey(item) ? { 'data-double-key': '' } : {})}
        className={`${ROW} ${fresh ? 'vm-fade-in' : ''} @container min-w-0 overflow-hidden rounded-lg border border-l-[3px] bg-s1 max-md:rounded-xl ${
          selected ? 'border-tx3 bg-s2' : 'border-bd'
        }${item.status === 'open' && item.stale_reason ? ' border-dashed' : ''}${
          focused || discussing ? ' ring-2 ring-[var(--ac)] ring-offset-1 ring-offset-[var(--bg)]' : ''
        } relative`}
        style={{ borderLeftColor: toneVar(edgeTone(item.type, item.urgency)) }}
      >
        {onDiscuss ? (
          // Discuss with the controller beside the list (task VM-932, key `c`).
          <button
            type="button"
            data-discuss=""
            aria-label="Discuss this card"
            title="Discuss with the controller (c)"
            aria-pressed={discussing}
            onClick={onDiscuss}
            className={`absolute top-1.5 right-1.5 z-[1] grid size-8 place-items-center rounded-md hover:bg-s3 hover:text-tx max-md:size-11 ${
              discussing ? 'text-ac' : 'text-tx3'
            }`}
          >
            <MessageSquare size={15} aria-hidden />
          </button>
        ) : null}
        <RowButton
          onClick={onSelect}
          aria-current={selected ? 'true' : undefined}
          className={`flex w-full min-w-0 flex-col gap-1.5 px-3 py-2.5 text-start hover:bg-s2 max-md:min-h-12 ${
            onDiscuss ? 'pr-11 max-md:pr-14' : ''
          }`}
        >
          {task ? (
            <span className="flex w-full min-w-0 flex-col gap-1.5 @min-[640px]:flex-row @min-[640px]:items-center @min-[640px]:gap-3">
              <span
                className="flex min-w-0 items-center gap-2 text-[12px] text-tx2 @min-[640px]:flex-1"
                data-testid="card-task"
              >
                <span className="shrink-0 font-mono">{task.key}</span>
                <span className="min-w-0 truncate" title={task.title}>
                  {task.title}
                </span>
                <span className="shrink-0">
                  <StatusPill status={task.status} />
                </span>
              </span>
              <span className="min-w-0 @min-[640px]:shrink-0">
                <Pills item={item} beside />
              </span>
            </span>
          ) : (
            <Pills item={item} />
          )}
          <span className="text-[13px] leading-[1.45] font-semibold break-words max-md:text-[14px]">{item.title}</span>
          {item.status === 'open' && item.stale_reason ? (
            <span className="text-[12px] break-words text-tx3" data-testid="stale-reason">
              {`Stale: ${item.stale_reason}`}
            </span>
          ) : null}
          {item.refs?.length && !simple && !digest ? <RefChips refs={item.refs} /> : null}
          {/* Urgent rows and approvals too (VM-624): their quick buttons replace the line on phones only. */}
          {item.options.length > 0 && !infoActions && !answerable && !digest && !(simple && isFyi(item.type)) ? (
            <span data-testid="option-line" className="flex min-w-0 flex-wrap gap-x-3 gap-y-0.5 text-[12px] text-tx2">
              {item.options.map((o, i) => (
                <span key={o.key} className="min-w-0 break-words">
                  {/* A lone option needs no letter ("A OK" read like a typo, task 349). */}
                  {item.options.length > 1 ? <span className="font-mono text-tx3">{optionLetter(i)} </span> : null}
                  {o.label}
                  <OptionMark item={item} option={o.key} />
                </span>
              ))}
            </span>
          ) : null}
        </RowButton>
        {digest ? (
          <div className="px-3 pb-2.5">
            <button
              type="button"
              onClick={onSelect}
              className="inline-flex h-8 items-center rounded-md border border-bd bg-s1 px-3 text-[13px] hover:bg-s2 max-md:h-11 max-md:w-full max-md:justify-center"
            >
              Open
            </button>
          </div>
        ) : null}
        {isUpdateDigest(item) ? (
          <div className="px-3 pb-2.5">
            <UpdateAll />
          </div>
        ) : null}
        {isMasterUpdateItem(item) ? (
          <div className="px-3 pb-2.5">
            <SkipMasterRelease />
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
        {onApplySuggestion && onDiscuss ? (
          <SuggestionStrip item={item} name={controller} onApply={onApplySuggestion} onOpen={onDiscuss} />
        ) : null}
        {answerable && onAnswer ? (
          <CardAnswers
            item={item}
            focused={focused}
            armed={armed}
            onAnswer={onAnswer}
            onWords={onSelect}
            reasonRequest={reasonKey}
            onReasonClosed={() => setReasonKey(null)}
          />
        ) : null}
      </article>
    </SwipeRow>
  );
}

/**
 * The inbox items a card's text names, as they are now (task VM-1074): an answered one says what was answered, so
 * nobody answers it twice. Spans, not links: the whole card is one button.
 */
function RefChips({ refs }: { refs: NonNullable<InboxItem['refs']> }) {
  return (
    <span className="flex min-w-0 flex-wrap gap-1.5" data-testid="inbox-refs">
      {refs.map((r) => {
        const open = r.status === 'open';
        const when = r.answered_at ? fullTime(r.answered_at) : '';
        const text = open ? 'still open' : `${r.status}${r.answer ? ` ${r.answer}` : ''}`;
        return (
          <span
            key={r.id}
            data-inbox-ref={r.id}
            title={`${r.id} "${r.title}": ${text}${r.answered_by ? ` by ${r.answered_by}` : ''}${when ? `, ${when}` : ''}`}
            className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px]"
            style={{ borderColor: toneVar(open ? 'yellow' : 'green') }}
          >
            {/* The item by its title (VM-1246): the ids of one digest share their first characters. */}
            <span className="max-w-[28ch] min-w-0 truncate text-tx">{r.title}</span>
            <span className="min-w-0 truncate text-tx2">{text}</span>
            {r.answered_by ? <span className="shrink-0 text-tx3">{`· ${r.answered_by}`}</span> : null}
          </span>
        );
      })}
    </span>
  );
}

/** Header pill of stale items (task VM-934, design VM-928 `StalePill`): the count and a one-click Clear. */
function StalePill({ count, project, mutations }: { count: number; project: string | null; mutations: Mutations }) {
  const clear = mutations.clearStale;
  return (
    <div className="flex flex-wrap items-center gap-2 text-[12px]" data-testid="stale-pill">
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
      {clear.isError ? (
        <span role="alert" className="text-red">
          {errorMessage(clear.error)}
        </span>
      ) : null}
    </div>
  );
}

// ── Option buttons ────────────────────────────────────────────────────────────────────────────────────────────────

/** "Recommended" on the recommended option, "default" on another one that applies when nobody answers (VM-2759). */
function OptionMark({ item, option }: { item: InboxItem; option: string }) {
  const recommended = recommendedOf(item);
  if (option === recommended) {
    return (
      <>
        {' '}
        <RecommendedMark />
      </>
    );
  }
  return option === item.default_option ? (
    <>
      {' '}
      <DefaultMark />
    </>
  ) : null;
}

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
        const recommended = o.key === recommendedOf(item);
        const primary = approval && isPrimaryOption(item, o.key);
        const picked = selected === o.key;
        return (
          <button
            key={o.key}
            type="button"
            disabled={disabled}
            aria-pressed={selected !== undefined ? picked : undefined}
            onClick={() => onPick(o.key)}
            className={`flex min-h-9 w-full min-w-0 items-center gap-2.5 rounded-md border px-3 py-1.5 text-start text-[13px] disabled:opacity-60 max-md:min-h-12 max-md:text-[14px] ${
              primary
                ? 'justify-center border-ac bg-ac font-semibold text-ac-tx hover:bg-ac2'
                : picked
                  ? 'border-tx3 bg-s3'
                  : recommended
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
                {item.options.length > 1 ? (
                  <span className="grid size-6 shrink-0 place-items-center rounded bg-s3 font-mono text-[12px] font-semibold">
                    {optionLetter(i)}
                  </span>
                ) : null}
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="font-medium break-words">{o.label}</span>
                  {o.description ? <span className="text-[12px] break-words text-tx2">{o.description}</span> : null}
                </span>
                <OptionMark item={item} option={o.key} />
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
  projectInfo,
  onBack,
  mutations,
  similar,
  onDiscuss,
}: {
  id: string;
  fallback: InboxItem | undefined;
  projectName: (id: string | null) => string;
  projectInfo: (id: string | null) => ProjectInfo | null;
  onBack: () => void;
  onDiscuss?: () => void;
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
      aria-label="Collapse the card"
      className="absolute top-2 right-2 z-10 inline-flex size-8 items-center justify-center rounded-md text-tx2 hover:bg-s3 max-md:size-11"
    >
      <ChevronUp size={16} aria-hidden />
    </button>
  );
  const item = q.data;
  if (!item) {
    return (
      <div className="relative">
        {back}
        <Card>{q.isError ? <Note tone="red">{errorMessage(q.error)}</Note> : <Note>Loading the item…</Note>}</Card>
      </div>
    );
  }
  return (
    <div className="relative">
      {back}
      <DetailCard
        key={item.id}
        item={item}
        project={projectName(item.project_id)}
        info={projectInfo(item.project_id)}
        mutations={mutations}
        similar={similar(item)}
        {...(onDiscuss ? { onDiscuss } : {})}
      />
    </div>
  );
}

/** An item's project as a link target (VM-2160): slug, the internal project, deleted = `exists: false`. */
type ProjectInfo = { slug: string; internal: boolean; exists: boolean };

/** QuestionGroup's project link props (VM-2160). */
function questionGroupProject(info: ProjectInfo | null) {
  return info ? { slug: info.slug, internal: info.internal, projectExists: info.exists } : {};
}

/** A run of the item's project; the internal project's runs are the Controller's sessions (→ /controller). */
function runRef(info: ProjectInfo | null, id: string): EntityRef | null {
  if (!info) return null;
  return { kind: 'run', project: info.slug, id, ...(info.internal ? { mode: 'controller' } : {}) };
}

/** The pipeline run an approval card waits for (`dedup_key` `pipeline-run:<id>`, VM-2727); null on other items. */
export function pipelineRunOf(item: Pick<InboxItem, 'gate' | 'dedup_key'>): string | null {
  const m = item.gate === 'pipeline' ? /^pipeline-run:([0-9A-HJKMNP-TV-Z]{26})$/.exec(item.dedup_key ?? '') : null;
  return m ? m[1]! : null;
}

/** The pipeline and the run of an approval card as links; a run that is gone is plain text. */
function PipelineOfCard({ runId, item, info }: { runId: string; item: InboxItem; info: ProjectInfo | null }) {
  // The same cache entry as the run's page (`runKey` in pipelines/PipelineRuns.tsx).
  const run = useQuery({
    queryKey: ['pipelines', 'run', runId],
    queryFn: async () => (await api.ops.getPipelineRun({ params: { id: runId } })) as PipelineRunDetail,
  });
  // The master titles the card `Run pipeline <name>?`: the name until (or without) the run.
  const name = run.data?.pipeline_name ?? /^Run pipeline (\S+)\?$/.exec(item.title)?.[1];
  if (!name) return null;
  const exists = item.project_id === null || !!info?.exists;
  const project = item.project_id === null ? null : info?.slug;
  return (
    <span className="min-w-0 break-words" data-testid="pipeline-of-card">
      pipeline{' '}
      <EntityLink
        to={{ kind: 'pipeline', project, name }}
        exists={exists}
        className={`font-mono text-tx2 ${ENTITY_HIT}`}
      >
        {name}
      </EntityLink>
      {' · run '}
      <EntityLink
        to={{ kind: 'pipeline', project, name, run: runId }}
        exists={exists && !isNotFound(run.error)}
        className={`font-mono text-tx2 ${ENTITY_HIT}`}
        title={runId}
      >
        {runId.slice(-8).toLowerCase()}
      </EntityLink>
    </span>
  );
}

/** `created_by` with a run id (`run:<id>`) as a link to that run (VM-2160); anything else as text. */
function CreatedBy({ by, info }: { by: string; info: ProjectInfo | null }) {
  const m = /^run:([0-9A-HJKMNP-TV-Z]{26})$/i.exec(by);
  const ref = m ? runRef(info, m[1]!) : null;
  if (!ref) return <>{by}</>;
  return (
    <>
      run{' '}
      <EntityLink to={ref} exists={info?.exists ?? true} className={`font-mono ${ENTITY_HIT}`} title={m![1]}>
        {m![1]!.slice(0, 10)}
      </EntityLink>
    </>
  );
}

/** A part of the opened card; without a label when its one control says it all (VM-2759). */
function Section({ label, children }: { label?: string | undefined; children: ReactNode }) {
  return (
    <section className="flex min-w-0 flex-col gap-2 border-t border-bd px-4 py-3">
      {label ? <h3 className="text-[11px] font-semibold tracking-[.06em] text-tx3 uppercase">{label}</h3> : null}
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
        {!a ? (
          'Loading the account…'
        ) : kind === 'device' ? (
          <>
            Device login of{' '}
            <EntityLink to={{ kind: 'account', id: a.id }} className={ENTITY_HIT}>
              {a.name}
            </EntityLink>{' '}
            on{' '}
            {node.data ? (
              <EntityLink to={{ kind: 'node', id: node.data.id }} className={ENTITY_HIT}>
                {node.data.name}
              </EntityLink>
            ) : (
              'the node'
            )}
          </>
        ) : (
          <>
            Store a fresh credential for{' '}
            <EntityLink to={{ kind: 'account', id: a.id }} className={ENTITY_HIT}>
              {a.name}
            </EntityLink>
          </>
        )}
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
 * The owner-only value of an item (task VM-437): a join token or bootstrap line the Controller created. Fetched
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
  info,
  mutations,
  similar = [],
  onDiscuss,
}: {
  item: InboxItem;
  project: string;
  /** The project's link (VM-2160); null = a global item. */
  info: ProjectInfo | null;
  mutations: Mutations;
  /** Open health items of the same check family (task VM-447). */
  similar?: InboxItem[];
  /** Discuss opens the panel beside the list (VM-932) instead of the controller tab. */
  onDiscuss?: () => void;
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
  // Simple mode (VM-2202): no gate, actor, run id or keyboard hint; the answering mechanics on demand.
  const simple = useKitMode() === 'simple';
  const reviewing = item.status === 'expired' && item.options.length > 0 && item.type !== 'approval';
  const answerable = open || reviewing;
  const { answer, message, resolve, discuss, take } = mutations;
  // Danger mode (task VM-460): the Controller can take an owner check and run it on the host.
  const dangerMode = danger.data?.active.some((a) => a.switch === 'danger_mode') ?? false;
  const busy = answer.isPending || resolve.isPending;
  const canAnswer = (option !== null || text.trim() !== '') && !(needsText(item, option) && !text.trim());
  // The master's machine markers are not for people (VM-2608).
  const context = hideMarkers(item.context);
  const pipelineRun = pipelineRunOf(item);
  // Owner checks (task VM-139): the steps as a checklist, Done / Failed with a note.
  const ownerCheck = item.type === 'owner_task' ? ownerCheckParts(context) : null;

  const submit = (key: string | null) => {
    const t = text.trim();
    answer.mutate(
      { id: item.id, ...(key ? { option: key } : {}), ...(t ? { text: t } : {}) },
      { onSuccess: () => setText((now) => afterSend(now, t)) },
    );
  };
  // Task 529: Enter answers (with the picked option, if any) by default.
  const keys = useComposerKeys(() => {
    if (canAnswer && !busy) submit(option);
  }, setText);
  // One click (or tap) on an option answers, with the note typed so far (task VM-210; phones always did, DESIGN §5);
  // only an option that needs a text first (Change, Request changes) is picked and sent with Answer.
  // A negative option (Reject, Declined, Discard…) asks for its reason first (VM-931); the text-first ones above keep
  // their own flow.
  const [reasonFor, setReasonFor] = useState<string | null>(null);
  const [reasonError, setReasonError] = useState<string | null>(null);
  const pick = (key: string) => {
    if (isNegativeOption(key) && optionClick(item, key) === 'answer') setReasonFor(key);
    else if (optionClick(item, key) === 'answer') submit(key);
    else setOption((cur) => (cur === key ? null : key));
  };
  const sendReason = async ({ text: why, attachments }: ReasonSend) => {
    const task = item.tasks?.[0];
    let said = why;
    if (attachments.length && task) {
      await api.ops.addTaskAttachments({ params: { id: task.key }, body: { attachments } });
      said = `${why}\n\nScreenshots on ${task.key}: ${attachments.map((f) => f.name).join(', ')}`;
    }
    answer.mutate(
      { id: item.id, option: reasonFor!, text: said },
      {
        onSuccess: () => {
          setText('');
          setReasonFor(null);
        },
        onError: (e) => setReasonError(errorMessage(e)),
      },
    );
  };
  // Approvals are answered by Approve / Reject only: no text-only answer, so Enter in the note is a new line (a design's
  // Request changes, picked, is sent with Answer or Enter like any text-first option).
  const textFirst = option !== null && needsText(item, option);
  const approval = item.type === 'approval' && !textFirst;
  // Answer stays for what an option click cannot send: a free-text answer and an option that needs a text.
  const showAnswer = showsAnswerButton(item, option, text);
  const answerHeading = reviewing
    ? 'Review'
    : item.options.length > 1
      ? 'Options'
      : item.options.length === 1
        ? undefined
        : 'Answer';
  const slug = info?.slug;
  const controllerPath = slug ? `/projects/${slug}/controller` : '/controller';
  // Beside the list (VM-932; VM-1117: the answer form's one still left the inbox); the thread shows once it has a message.
  const discussButton = (
    <button
      type="button"
      disabled={discuss.isPending}
      onClick={() =>
        onDiscuss ? onDiscuss() : discuss.mutate(item.id, { onSuccess: () => void navigate(controllerPath) })
      }
      className="inline-flex h-8 items-center gap-1.5 rounded-md border border-bd bg-s2 px-3 text-[13px] hover:bg-s3 max-md:h-12 max-md:flex-1 max-md:justify-center"
    >
      <MessageSquare size={14} aria-hidden /> Discuss
    </button>
  );
  // Action errors show right under the buttons (on a phone the card bottom is below the fold, task 430).
  const actionError = [answer, resolve, discuss, take].find((m) => m.isError)?.error;
  const error = message.isError ? message.error : open || item.status === 'answered' ? null : actionError;

  return (
    <Card className="max-md:rounded-xl">
      {reasonFor ? (
        <ReasonDialog
          item={item}
          option={reasonFor}
          initialText={text}
          busy={answer.isPending}
          error={reasonError}
          onCancel={() => {
            setReasonFor(null);
            setReasonError(null);
          }}
          onSend={(r) => {
            setReasonError(null);
            void sendReason(r).catch((e: unknown) => setReasonError(errorMessage(e)));
          }}
        />
      ) : null}
      <div
        // Room on the right for the Collapse button of the expanded card (VM-929).
        className="flex flex-col gap-2 border-l-[3px] py-3 pr-12 pl-4 max-md:pr-14"
        style={{ borderLeftColor: toneVar(edgeTone(item.type, item.urgency)) }}
      >
        <Pills item={item} project={project} projectLink={info} />
        <h2 className="text-[16px] leading-snug font-[650] break-words">
          <TaskKeyText text={item.title} />
        </h2>
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-[12px] text-tx3">
          {item.gate && !simple ? (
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
          {item.cause ? (
            <Link
              to={`/inbox?cause=${item.cause}`}
              className="hover:underline"
              title="Why the run needed the controller; the other requests of this cause"
            >
              cause <span className="text-tx2">{CONTROLLER_REQUEST_CAUSE_LABELS[item.cause]}</span>
            </Link>
          ) : null}
          {item.tasks?.length && slug ? (
            <span className="min-w-0 break-words" data-testid="linked-tasks">
              {item.tasks.length === 1 ? 'task' : 'tasks'}{' '}
              {item.tasks.map((t, i) => (
                <Fragment key={t.id}>
                  {i > 0 ? ', ' : null}
                  <EntityLink
                    to={{ kind: 'task', project: slug, key: t.key }}
                    exists={info?.exists ?? true}
                    className={`font-mono text-tx2 ${ENTITY_HIT}`}
                    title={t.title}
                  >
                    {t.key}
                  </EntityLink>
                </Fragment>
              ))}
              {/* The list has no row that names a single item's task (VM-2760). */}
              {item.tasks.length === 1 ? ` ${item.tasks[0]!.title}` : null}
            </span>
          ) : item.task_ids.length ? (
            <span>{item.task_ids.length === 1 ? '1 linked task' : `${item.task_ids.length} linked tasks`}</span>
          ) : null}
          {/* The asking run shows once: in "by run:…" when it made the item (VM-2160). */}
          {/* Simple mode (VM-2202): no actor or run id; the task link says what it is about. */}
          {item.run_id && item.created_by !== `run:${item.run_id}` && !simple ? (
            <span>
              run{' '}
              <EntityLink
                to={runRef(info, item.run_id)}
                exists={info?.exists ?? true}
                className={`font-mono text-tx2 ${ENTITY_HIT}`}
              >
                {item.run_id.slice(0, 10)}
              </EntityLink>
            </span>
          ) : null}
          {pipelineRun ? <PipelineOfCard runId={pipelineRun} item={item} info={info} /> : null}
          {simple || pipelineRun ? null : (
            <span className="min-w-0 break-words" data-testid="created-by">
              by <CreatedBy by={item.created_by} info={info} />
            </span>
          )}
          {open && item.auto_resolve_at ? (
            <span title={fullTime(item.auto_resolve_at)}>
              {autoResolveLead(
                item.type,
                item.auto_resolve_at,
                Date.now(),
                simple ? 'simple' : 'expert',
                item.default_option !== null,
              )}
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
            <Markdown text={context} breaks />
          </div>
        </Section>
      ) : item.type === 'report' ? (
        // The weekly project report (task VM-1778): markdown built by code, the week's UI screenshots as thumbnails.
        <Section label="Report">
          <ReportBody context={context} />
        </Section>
      ) : item.type === 'digest' ? (
        // The morning digest (task VM-200) is markdown built by code: sections, lists and links into the app.
        <Section label="Summary">
          <div className="rounded-md bg-s2 p-3 text-[13px] leading-[1.45] max-md:text-[14px]" data-testid="digest-body">
            <Markdown text={context} breaks />
          </div>
        </Section>
      ) : context ? (
        <Section label="Context">
          {/* Contexts are Markdown (bold, code, links, lists; VM-572); a design review's screenshot links are left
              out, the gallery below shows them. */}
          <div className="max-h-[420px] overflow-y-auto rounded-md bg-s2 p-3 text-[13px] leading-[1.45] break-words max-md:max-h-none max-md:text-[14px]">
            <Markdown text={isDesignReview(item) ? withoutScreenshotLinks(context) : context} breaks />
          </div>
        </Section>
      ) : null}

      {item.refs?.length ? (
        <Section label="Mentioned items">
          <RefChips refs={item.refs} />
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
      ) : item.task_ids[0] ? (
        // A task's review or owner check (VM-1777): its before/after screenshots and preview link, when it has any.
        <UiShots taskId={item.task_ids[0]} section={(title, body) => <Section label={title}>{body}</Section>} />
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
            <time dateTime={item.answer.at} title={fullTime(item.answer.at)}>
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
      {isMasterUpdateItem(item) ? (
        <Section label="VibeMachine release">
          <SkipMasterRelease />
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
                title="Danger mode: the Controller runs the steps on the host and answers with evidence"
                className="inline-flex h-8 items-center gap-1.5 rounded-md border px-3 text-[13px] font-semibold hover:bg-s2 max-md:h-12 max-md:w-full max-md:justify-center"
                style={{ color: 'var(--red)', borderColor: 'color-mix(in srgb, var(--red) 60%, transparent)' }}
              >
                <ShieldAlert size={14} aria-hidden /> Take this check
              </button>
            ) : null}
            {discussButton}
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
      ) : open && item.type === 'health' ? (
        // One decision, one row (VM-2759): no answer box and no Dismiss; fixes the check offers (VM-948) stand above.
        <section
          className="flex min-w-0 flex-col gap-2 border-t border-bd px-4 py-3"
          data-testid="health-actions"
          aria-label="Actions"
        >
          {item.options.length ? <OptionButtons item={item} onPick={pick} disabled={busy} /> : null}
          <GotIt item={item} similar={similar} mutations={mutations} primary>
            {item.dedup_key ? <MuteFor item={item} mutations={mutations} /> : null}
            {discussButton}
          </GotIt>
          {actionError ? <ActionError error={actionError} /> : null}
          <OnDemand always label="What Got it and Mute do" className="text-[12px]">
            <p className="text-[12px] text-tx3">
              Got it resolves the item as acknowledged by you. The check stays quiet until it recovers (at most 24 h);
              then a new item comes only if it fails again.
              {item.dedup_key ? (
                <>
                  {' '}
                  Mute resolves it too: <CheckName item={item} /> raises no new item (and no push) until the mute ends.
                </>
              ) : null}
            </p>
          </OnDemand>
        </section>
      ) : answerable ? (
        <Section label={answerHeading}>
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
                : simple
                  ? null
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
            {discussButton}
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
          {/* The mechanics behind a fold, the same under every question (VM-2202; expert mode too, VM-2759). */}
          <OnDemand always label="How answering works" className="text-[12px]">
            <p className="text-[12px] text-tx3" data-testid="answer-hint">
              {answerDestination(item, controllersMayApprove(danger.data, item.project_id))}{' '}
              {/* Only where option buttons are shown (VM-376); approvals have Approve / Reject, health items none. */}
              {item.options.length && item.type !== 'approval' ? (
                <>
                  <span className="md:hidden">Tap an option to answer right away.</span>
                  <span className="max-md:hidden">Click an option to answer right away.</span>
                </>
              ) : null}
            </p>
          </OnDemand>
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

      {!open && item.type === 'health' && item.dedup_key ? <MuteSection item={item} mutations={mutations} /> : null}

      {/* Discuss starts a thread; an empty one is not shown (VM-2759). */}
      {item.thread.length === 0 ? null : (
        <Section label={`Thread (${item.thread.length})`}>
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
              if (t)
                message.mutate({ id: item.id, text: t }, { onSuccess: () => setReply((now) => afterSend(now, t)) });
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
      )}
    </Card>
  );
}

/** A health item's check by its title; the raw key is a tooltip in expert mode only (VM-2759). */
function CheckName({ item }: { item: InboxItem }) {
  const simple = useKitMode() === 'simple';
  return (
    <span
      className="font-semibold break-words text-tx2"
      data-testid="check-name"
      {...(simple || !item.dedup_key ? {} : { title: item.dedup_key })}
    >
      {item.title}
    </span>
  );
}

/**
 * "Mute for [1 day]" (task VM-145): resolves an open item, and code raises no new item for the same check until the
 * mute ends.
 */
function MuteFor({ item, mutations }: { item: InboxItem; mutations: Mutations }) {
  const [minutes, setMinutes] = useState<number>(MUTE_CHOICES[2].minutes);
  const { mute } = mutations;
  const pending = mute.isPending && mute.variables?.id === item.id;
  return (
    <span className="inline-flex h-8 items-stretch overflow-hidden rounded-md border border-bd bg-s2 text-[13px] max-md:h-12 max-md:grow">
      <button
        type="button"
        disabled={pending}
        onClick={() => mute.mutate({ id: item.id, minutes })}
        className="inline-flex items-center gap-1.5 pr-1.5 pl-3 whitespace-nowrap hover:bg-s3 disabled:opacity-50 max-md:flex-1 max-md:justify-center"
      >
        <BellOff size={14} aria-hidden="true" /> {pending ? 'Muting…' : 'Mute for'}
      </button>
      <select
        aria-label="Mute period"
        value={minutes}
        onChange={(e) => setMinutes(Number(e.target.value))}
        className="shrink-0 border-0 border-l border-bd bg-s1 px-2 text-tx"
      >
        {MUTE_CHOICES.map((c) => (
          <option key={c.minutes} value={c.minutes}>
            {c.label}
          </option>
        ))}
      </select>
    </span>
  );
}

/** Mute on a health item that is closed: how long its check is muted with Unmute, else {@link MuteFor}. */
function MuteSection({ item, mutations }: { item: InboxItem; mutations: Mutations }) {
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
            <CheckName item={item} /> raises no new item (and no push) until the mute ends.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <MuteFor item={item} mutations={mutations} />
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
