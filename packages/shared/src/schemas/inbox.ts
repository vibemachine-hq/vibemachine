import { z } from 'zod';
import {
  BodyText,
  LabelText,
  NonEmptyString,
  TitleText,
  QueryFlag,
  TaskRef,
  Timestamp,
  Ulid,
  Version,
} from './common.js';
import { listQuery } from '../api/list.js';
import { AUTO_RESOLVE_MAX_MINUTES } from '../config/schema.js';
import { named } from './registry.js';
import { CONTROLLER_REQUEST_ACTIONS, CONTROLLER_REQUEST_CAUSES } from '../constants.js';
import { INBOX_BULK_ACTIONS, INBOX_BULK_MAX } from '../inbox-bulk.js';

/** SPEC §4.5 */
export const INBOX_TYPES = [
  'question',
  'decision',
  'approval',
  'blocked',
  'owner_task',
  /** System health (task VM-125): raised by code when something becomes unavailable, resolved on recovery. */
  'health',
  'proposal',
  /**
   * An agent's own decision (task VM-97): every `vibem assume` raises one, low urgency, options OK/Change with OK as
   * the default; it auto-resolves as confirmed after `inbox.auto_resolve_minutes.assumption` (48 h by default).
   */
  'assumption',
  'limit',
  'node',
  /**
   * Updates (task VM-486): calm, informational — the one open digest of available tool/node updates (`dedup_key`
   * `updates`, resolves itself) and the day's resolved summary of automatic updates (`updates-applied:<day>`). Not a
   * problem: failures stay `health`.
   */
  'update',
  /**
   * The morning digest (task VM-200): built by code once a day at `notifications.digest` (or when the quiet hours end)
   * from what happened since the previous one; low urgency, one option `read` (the default), resolves itself after 24 h
   * or when the next digest arrives.
   */
  'digest',
  /**
   * The weekly report of a project (task VM-1778): built by code once a week at `notifications.weekly_report` from the
   * project's tasks, milestones, usage and memory; low urgency, one option `read` (the default), resolves itself after
   * 7 days or when the project's next report arrives.
   */
  'report',
  /**
   * A non-blocking notice (task VM-882): a heads-up or information from a run or controller that nobody has to answer
   * (`vibem notice`). Low urgency, one option `ok`; never sent into a controller session, no push, not a "Needs you"
   * item; resolves itself after `NOTICE_TTL_DAYS`.
   */
  'notice',
] as const;
export const InboxType = named('InboxType', z.enum(INBOX_TYPES));
export type InboxType = z.infer<typeof InboxType>;

export const URGENCIES = ['low', 'normal', 'urgent'] as const;
export const Urgency = named('Urgency', z.enum(URGENCIES));
export type Urgency = z.infer<typeof Urgency>;

export const INBOX_STATUSES = ['open', 'answered', 'resolved', 'expired'] as const;
export const InboxStatus = named('InboxStatus', z.enum(INBOX_STATUSES));
export type InboxStatus = z.infer<typeof InboxStatus>;

export const InboxOption = named(
  'InboxOption',
  z.object({
    key: NonEmptyString,
    label: NonEmptyString,
    description: z.string().optional(),
  }),
);
export type InboxOption = z.infer<typeof InboxOption>;

/**
 * An option as sent to `POST /inbox` (task 190): options are printed by `vibem inbox ls/show` and the UI and are
 * written by agents, so key and label are one-line text without control characters, the description a body.
 */
export const InboxOptionInput = named(
  'InboxOptionInput',
  z.object({
    key: LabelText,
    label: TitleText,
    description: BodyText.optional(),
  }),
);

export const InboxAnswer = named(
  'InboxAnswer',
  z.object({
    option: z.string().nullable(),
    text: z.string().nullable(),
    /** Who answered: `owner`, `controller:<project>`, … */
    by: z.string(),
    at: Timestamp,
  }),
);
export type InboxAnswer = z.infer<typeof InboxAnswer>;

export const InboxMessage = named(
  'InboxMessage',
  z.object({
    by: z.string(),
    text: z.string(),
    at: Timestamp,
  }),
);
export type InboxMessage = z.infer<typeof InboxMessage>;

/**
 * A controller's proposed answer (task VM-932): what it suggests the owner pick after discussing the item, shown on
 * the card and in the discuss panel with Apply (the owner's answer) and Ignore (clears it).
 */
export const InboxSuggestion = named(
  'InboxSuggestion',
  z.object({
    /** An option key of the item; null = a text-only answer. */
    option: z.string().nullable(),
    /** The note to answer with (or the whole answer when `option` is null). */
    text: z.string().nullable(),
    by: z.string(),
    at: Timestamp,
  }),
);
export type InboxSuggestion = z.infer<typeof InboxSuggestion>;

/** `POST /inbox/:id/suggestion` (task VM-932): an option, a text, or both. */
export const InboxSuggestRequest = named(
  'InboxSuggestRequest',
  z
    .object({ option: z.string().min(1).max(100).optional(), text: z.string().max(4000).optional() })
    .refine((v) => v.option !== undefined || !!v.text?.trim(), { message: 'option or text is required' }),
);
export type InboxSuggestRequest = z.infer<typeof InboxSuggestRequest>;

/** The project of an inbox item (task VM-929). */
export const InboxProjectRef = z.object({ id: Ulid, slug: z.string(), name: z.string() });
export type InboxProjectRef = z.infer<typeof InboxProjectRef>;
/** A task linked to an inbox item (task VM-929). */
export const InboxTaskRef = z.object({ id: Ulid, key: z.string(), title: z.string(), status: z.string() });
export type InboxTaskRef = z.infer<typeof InboxTaskRef>;

/**
 * Another inbox item an item's title or context names by id (task VM-1074), with its live status: `answer` = the
 * option key and its label/text (`b (One shared secret)`), null while open.
 */
export const InboxItemRef = z.object({
  id: Ulid,
  title: z.string(),
  type: InboxType,
  status: InboxStatus,
  answer: z.string().nullable(),
  answered_by: z.string().nullable(),
  answered_at: Timestamp.nullable(),
});
export type InboxItemRef = z.infer<typeof InboxItemRef>;

/** An owner check's place and effort (task VM-3124). */
export interface InboxOwnerCheck {
  place: string | null;
  session: string | null;
  minutes: number | null;
  cannot: string | null;
}
export const InboxOwnerCheck: z.ZodType<InboxOwnerCheck> = named(
  'InboxOwnerCheck',
  z.object({
    /** The device, site or place; null = none named. */
    place: z.string().nullable(),
    /** The same for every check of one registered device, or of one place of a project. */
    session: z.string().nullable(),
    minutes: z.int().min(1).nullable(),
    cannot: z.string().nullable(),
  }),
);

export const InboxItem = named(
  'InboxItem',
  z.object({
    id: Ulid,
    version: Version,
    /** null = global item. */
    project_id: Ulid.nullable(),
    type: InboxType,
    title: NonEmptyString,
    /** Markdown. */
    context: z.string(),
    options: z.array(InboxOption),
    default_option: z.string().nullable(),
    urgency: Urgency,
    blocking: z.boolean(),
    task_ids: z.array(Ulid),
    run_id: Ulid.nullable(),
    /** Gated action for `approval` items (e.g. `deploy`, `publish`), null otherwise. */
    gate: z.string().nullable(),
    /**
     * Re-login items (task 555): the account whose credential or login must be renewed; with `node_id` a node login on
     * that node. The inbox offers a Re-login action. Absent/null on other items.
     */
    account_id: Ulid.nullable().optional(),
    node_id: Ulid.nullable().optional(),
    /**
     * Health items (type `health`, task VM-125): what the item is about, e.g. `doctor:node.runtime@<node id>` or
     * `placement:<project id>`; one open item per key (the episode), raised and resolved by code.
     */
    dedup_key: z.string().nullable().optional(),
    /**
     * Health items (task VM-145): the owner muted this check until then — code raises no new item for the same
     * `dedup_key` (and nothing pushes) before it. Absent/null = not muted.
     */
    muted_until: Timestamp.nullable().optional(),
    /**
     * The item holds an owner-only value (task VM-437: a node join token or bootstrap line the global controller
     * created): only the owner reads it, with `GET /inbox/:id/secret`, while the item is open. Absent/false = none.
     */
    has_owner_value: z.boolean().optional(),
    /**
     * Question groups (task VM-927): related one-question items share this id (e.g. `VM-823-ai-setup`); the inbox
     * shows them together, each is answered, defaulted and auto-resolved on its own. Absent/null = no group.
     */
    group_key: z.string().nullable().optional(),
    /** The option the asker recommends (task VM-927); absent/null = none (the default stands for it). */
    recommended_option: z.string().nullable().optional(),
    /**
     * Run requests (task VM-888): why the run needed the controller — `missing_right`, `platform`, `decision`, `config`
     * or `other`. Absent/null = not a run request.
     */
    cause: z.enum(CONTROLLER_REQUEST_CAUSES).nullable().optional(),
    /**
     * Stale (task VM-934): why nobody needs this open item any more (its tasks are done or cancelled, the run that asked
     * ended, the same question was answered elsewhere) and since when; absent/null = not stale. With `inbox.stale:
     * auto` it resolves itself `inbox.stale_resolve_minutes` after `stale_at`.
     */
    stale_reason: z.string().nullable().optional(),
    stale_at: Timestamp.nullable().optional(),
    /** The controller's proposed answer (task VM-932); absent/null = none. Cleared by Ignore and by any answer. */
    suggestion: InboxSuggestion.nullable().optional(),
    /**
     * Owner checks the controller does (task VM-1761, `inbox.owner_checks: controller_first`): the controller working on
     * this `owner_task` (`controller` = the project's, `controller:global`) and since when. While set the item pushes
     * nothing and is not in "Needs you"; it is cleared when the controller hands it back to the owner. Absent/null = the
     * owner's.
     */
    handled_by: z.string().nullable().optional(),
    handled_at: Timestamp.nullable().optional(),
    /**
     * Split owner checks (task VM-3124): where the check happens, about how long its steps take, and why a run could not
     * do it (null = its steps need a person). Open checks with one `session` are done in one go. Absent/null = other items.
     */
    owner_check: InboxOwnerCheck.nullable().optional(),
    /**
     * Grouping context (task VM-929), filled by `GET /inbox` and `GET /inbox/:id`: the item's project (null = a global
     * item or a project that is gone) and its linked tasks in `task_ids` order (tasks that are gone are left out). The
     * inbox groups by project, then by the first task.
     */
    project: InboxProjectRef.nullable().optional(),
    tasks: z.array(InboxTaskRef).optional(),
    /**
     * Task VM-1074, filled by `GET /inbox` and `GET /inbox/:id`: the other inbox items the title or context names by id
     * (a full id, or a ≥ 10-character prefix cut with `…` naming one item of the project), with their current status
     * and answer. Absent when it names none.
     */
    refs: z.array(InboxItemRef).optional(),
    status: InboxStatus,
    /**
     * Minutes after which the default option applies on its own (SPEC §17.24); null = never. Quiet hours pause the
     * countdown when `inbox.pause_in_quiet_hours` is set.
     */
    auto_resolve_after: z.int().positive().nullable(),
    /** When the default applies (`status` becomes `expired`, `answer.by` = `auto`); null = never. */
    auto_resolve_at: Timestamp.nullable(),
    answer: InboxAnswer.nullable(),
    thread: z.array(InboxMessage),
    created_by: z.string(),
    created_at: Timestamp,
  }),
  'Something that needs the owner (SPEC §4.5)',
);
export type InboxItem = z.infer<typeof InboxItem>;

/** A question group id (task VM-927): `VM-823-ai-setup`. */
export const InboxGroupKey = named(
  'InboxGroupKey',
  z
    .string()
    .min(1)
    .max(80)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/, 'letters, digits, ".", "_", "-" and ":" only'),
);

/** `POST /inbox` (`vibem ask`, `vibem propose`, `vibem approve-request`). */
/** A notice resolves itself after this many days (task VM-882). */
export const NOTICE_TTL_DAYS = 7;

/** `POST /projects/:id/notices` (task VM-882): a heads-up or information; nobody answers it. */
export const NoticeCreate = named(
  'NoticeCreate',
  z.object({
    /** The notice (markdown); its first line is the title. */
    text: z.string().trim().min(1).max(4000),
    /** An open lane (key or ULID): the notice is shown in the run context of the lane's dev runs until its next merge. */
    lane: z.string().min(1).max(64).optional(),
    /** Tasks (keys or ids) of the project: linked, and the notice is added to each as a task note. */
    tasks: z.array(z.string().min(1).max(64)).max(20).optional(),
  }),
);
export type NoticeCreate = z.input<typeof NoticeCreate>;

export const InboxCreate = named(
  'InboxCreate',
  z
    .object({
      type: InboxType,
      /** Defaults to the caller's project for run/controller tokens; omit for global items. */
      project_id: Ulid.nullable().optional(),
      title: TitleText,
      context: BodyText.optional(),
      options: z.array(InboxOptionInput).max(50).optional(),
      /** Key of the default option (stored as `default_option`). */
      default: LabelText.optional(),
      /** Key of the option the asker recommends (stored as `recommended_option`, task VM-927). */
      recommended: LabelText.optional(),
      /**
       * Question group (task VM-927, stored as `group_key`): related questions of one run share it, e.g. the task key
       * plus a short topic (`VM-823-ai-setup`). Letters, digits, `.`, `_`, `-`, `:`; at most 80 characters.
       */
      group: InboxGroupKey.optional(),
      urgency: Urgency.optional(),
      blocking: z.boolean().optional(),
      task_ids: z.array(TaskRef).optional(),
      /** Required for `approval` items. */
      gate: LabelText.optional(),
      /**
       * Minutes until the default applies (SPEC §17.24); omitted = the config default for the type and urgency,
       * null = never. Needs a `default`; never allowed for approvals of gated actions.
       */
      auto_resolve_after: z.int().positive().max(AUTO_RESOLVE_MAX_MINUTES).nullable().optional(),
    })
    .refine((v) => v.default === undefined || (v.options ?? []).some((o) => o.key === v.default), {
      message: 'default must be the key of one of the options',
      path: ['default'],
    })
    .refine((v) => v.recommended === undefined || (v.options ?? []).some((o) => o.key === v.recommended), {
      message: 'recommended must be the key of one of the options',
      path: ['recommended'],
    })
    .refine((v) => v.type !== 'approval' || v.gate !== undefined, {
      message: 'approval items need a gate',
      path: ['gate'],
    })
    .refine((v) => v.auto_resolve_after == null || v.default !== undefined, {
      message: 'auto_resolve_after needs a default option',
      path: ['auto_resolve_after'],
    })
    .refine((v) => v.auto_resolve_after == null || v.gate === undefined, {
      message: 'approvals of gated actions never auto-resolve',
      path: ['auto_resolve_after'],
    }),
);
export type InboxCreate = z.input<typeof InboxCreate>;

/** `POST /inbox/:id/answer` — an option, a text, or both. */
export const InboxAnswerRequest = named(
  'InboxAnswerRequest',
  z
    .object({
      option: LabelText.optional(),
      text: BodyText.optional(),
    })
    .refine((v) => v.option !== undefined || (v.text !== undefined && v.text.trim() !== ''), {
      message: 'option or text is required',
    }),
);
export type InboxAnswerRequest = z.input<typeof InboxAnswerRequest>;

/** `GET /inbox` */
export const InboxListQuery = listQuery(
  {
    project_id: 'string',
    title: 'string',
    type: 'enum',
    urgency: 'enum',
    blocking: 'boolean',
    status: 'enum',
    task_ids: 'array',
    run_id: 'string',
    created_by: 'string',
    created_at: 'time',
    group_key: 'string',
    cause: 'enum',
  },
  {
    status: InboxStatus.optional(),
    project: z.string().optional(),
    type: InboxType.optional(),
    urgency: Urgency.optional(),
    /** Only items created by the calling token (`vibem inbox mine`). */
    mine: QueryFlag.optional(),
    /** Only the items of this question group (task VM-927). */
    group: z.string().max(80).optional(),
    /** Only run requests of this cause (task VM-888, `vibem inbox ls --cause`). */
    cause: z.enum(CONTROLLER_REQUEST_CAUSES).optional(),
  },
);
export type InboxListQuery = z.input<typeof InboxListQuery>;

/** `POST /inbox/:id/messages` — a message in the item's thread. */
export const InboxMessageCreate = named('InboxMessageCreate', z.object({ text: BodyText }));
export type InboxMessageCreate = z.input<typeof InboxMessageCreate>;

/** `POST /inbox/:id/discuss` (task 79): the controller session that got the item (null: only noted in the thread). */
export const InboxDiscussResult = named(
  'InboxDiscussResult',
  z.object({ ok: z.literal(true), run_id: Ulid.nullable() }),
);
export type InboxDiscussResult = z.infer<typeof InboxDiscussResult>;

/**
 * `POST /inbox/:id/take` (task VM-460): an owner check handed to the global controller in danger mode, which runs its
 * steps on the host and answers it with evidence; `run_id` is the global controller's session.
 */
export const InboxTakeResult = named('InboxTakeResult', z.object({ ok: z.literal(true), run_id: Ulid }));
export type InboxTakeResult = z.infer<typeof InboxTakeResult>;

/**
 * "Got it" on a health item (task VM-447): the owner acknowledged it. The item is resolved with the answer option
 * `acknowledged`, and its check stays quiet until the condition clears (code resolves the key) — at most this long;
 * then a still-failing check raises a new item.
 */
export const HEALTH_ACK_OPTION = 'acknowledged';
export const HEALTH_ACK_QUIET_MINUTES = 24 * 60;
/** One-shot health items (no recovery condition, e.g. a run a guard stopped) resolve as expired after 7 days. */
export const HEALTH_ONE_SHOT_DAYS = 7;
export const HEALTH_EXPIRED_OPTION = 'expired';

/**
 * A health item's episode bookkeeping (VM-1619, VM-1760: one live status per cause), kept as a hidden marker in its
 * context: how often the cause came back in this item, when the current occurrence started, when it last recovered
 * (null while open) and when its check last saw it (null in markers before VM-1760).
 */
export interface HealthEpisode {
  count: number;
  since: string;
  resolved: string | null;
  last_seen: string | null;
}

/** The marker (`hideMarkers` hides it like every `<!-- vibem-… -->`). */
export const HEALTH_EPISODE_MARKER = /\n*<!-- vibem-episode (\d+) ([0-9TZ:.-]+) ([0-9TZ:.-]+|-)(?: ([0-9TZ:.-]+))? -->/;

/** The episode of a health item; an item without a marker is its first occurrence, seen when it was created. */
export function healthEpisode(item: Pick<InboxItem, 'context' | 'created_at'>): HealthEpisode {
  const m = HEALTH_EPISODE_MARKER.exec(item.context);
  if (!m) return { count: 1, since: item.created_at, resolved: null, last_seen: null };
  return { count: Number(m[1]), since: m[2]!, resolved: m[3] === '-' ? null : m[3]!, last_seen: m[4] ?? null };
}

/** The context with the episode's marker set (replacing an older one), cut to the context limit. */
export function withHealthEpisode(context: string, e: HealthEpisode): string {
  const marker = `<!-- vibem-episode ${e.count} ${e.since} ${e.resolved ?? '-'}${e.last_seen ? ` ${e.last_seen}` : ''} -->`;
  return `${context.replace(HEALTH_EPISODE_MARKER, '').slice(0, 65_536 - marker.length - 2)}\n\n${marker}`;
}

/** `POST /inbox/acknowledge` (task VM-447): "Got it" for several health items at once. */
export const InboxAcknowledgeRequest = named(
  'InboxAcknowledgeRequest',
  z.object({ ids: z.array(Ulid).min(1).max(200) }),
);
export type InboxAcknowledgeRequest = z.infer<typeof InboxAcknowledgeRequest>;
export const InboxAcknowledged = named('InboxAcknowledged', z.object({ items: z.array(InboxItem) }));
export type InboxAcknowledged = z.infer<typeof InboxAcknowledged>;

/**
 * `POST /inbox/bulk` (task VM-933): one action on many items. `acknowledge` (assumptions, health, digests, updates),
 * `accept_recommended` (questions, decisions, assumptions: the recommended option, else the default), `resolve`
 * (gated approvals and owner checks only with `reason`), `discuss` (one message per controller). Gated approvals and
 * owner checks are never approved in bulk. `dry_run` only reports what would happen.
 */
export const InboxBulkRequest = named(
  'InboxBulkRequest',
  z.object({
    action: z.enum(INBOX_BULK_ACTIONS),
    ids: z.array(Ulid).min(1).max(INBOX_BULK_MAX),
    /** One reason for the whole selection: noted in each item's thread; needed to resolve protected items. */
    reason: z.string().max(4000).optional(),
    dry_run: z.boolean().optional(),
  }),
);
export type InboxBulkRequest = z.input<typeof InboxBulkRequest>;

/** One item's result of a bulk action: applied, skipped (with why) or failed (with the error). */
export const InboxBulkItemResult = named(
  'InboxBulkItemResult',
  z.object({
    id: Ulid,
    /** null when the item was not found (or not visible to the caller). */
    type: InboxType.nullable(),
    title: z.string().nullable(),
    outcome: z.enum(['applied', 'skipped', 'failed']),
    /** The option answered with (accept_recommended, acknowledge of assumptions/digests). */
    option: z.string().nullable(),
    /** Why it was skipped or failed. */
    message: z.string().nullable(),
    /** Error code of a failure (`not_found`, `invalid_transition`, `forbidden`, …). */
    code: z.string().nullable(),
    /** The item after the action (applied ones; absent in a dry run). */
    item: InboxItem.optional(),
  }),
);
export type InboxBulkItemResult = z.infer<typeof InboxBulkItemResult>;

export const InboxBulkResult = named(
  'InboxBulkResult',
  z.object({
    action: z.enum(INBOX_BULK_ACTIONS),
    dry_run: z.boolean(),
    applied: z.int(),
    skipped: z.int(),
    failed: z.int(),
    results: z.array(InboxBulkItemResult),
    /** `discuss`: the controller sessions that got the items. */
    run_ids: z.array(Ulid).optional(),
  }),
);
export type InboxBulkResult = z.infer<typeof InboxBulkResult>;

/** `POST /inbox/stale/clear` (task VM-934): one project (slug, ULID or `global`) or, omitted, every project. */
export const InboxClearStaleRequest = named(
  'InboxClearStaleRequest',
  z.object({ project: z.string().max(200).optional() }),
);
export type InboxClearStaleRequest = z.input<typeof InboxClearStaleRequest>;

/** Longest mute of a health check (task VM-145): 30 days. */
export const HEALTH_MUTE_MAX_MINUTES = 43_200;

/**
 * `POST /inbox/:id/mute` (task VM-145): mute a health item's check for `minutes` — the item is resolved and code
 * raises no new item for its key until then; `0` lifts the mute.
 */
export const InboxMuteRequest = named(
  'InboxMuteRequest',
  z.object({ minutes: z.int().min(0).max(HEALTH_MUTE_MAX_MINUTES) }),
);
export type InboxMuteRequest = z.input<typeof InboxMuteRequest>;

/**
 * `POST /runs/:id/controller-request` (task VM-244): an action the run cannot do itself — cancel, merge or
 * reprioritise others' tasks, change settings — asked of the project controller.
 */
export const ControllerRequestCreate = named(
  'ControllerRequestCreate',
  z.object({
    /** What to do, one line (`Cancel VM-152: VM-78 covers it`). */
    summary: TitleText,
    /** Why, and anything the controller or the owner needs to decide. */
    details: BodyText.optional(),
    action: z.enum(CONTROLLER_REQUEST_ACTIONS).optional(),
    /**
     * Why the run needs the controller (task VM-888): `missing_right` (it should be able to do it itself), `platform`
     * (a VibeMachine bug or gap), `decision` (a real decision), `config` (configuration); omitted = `other`.
     */
    cause: z
      .enum(CONTROLLER_REQUEST_CAUSES)
      .optional()
      .describe('Why: missing_right (run should do it itself), platform (bug/gap), decision, config; default other'),
    /** The tasks it is about (keys or ids of the run's project). */
    task_ids: z.array(TaskRef).max(20).optional(),
    /** Blocking or security: the controller takes it before its other waiting requests (task VM-3159). */
    urgent: z.boolean().optional(),
  }),
);
export type ControllerRequestCreate = z.input<typeof ControllerRequestCreate>;

export const ControllerRequestResult = named(
  'ControllerRequestResult',
  z.object({
    /** The request as an inbox item of the project (a question with Done / Declined), linked to the run and tasks. */
    item: InboxItem,
    /**
     * `controller`: sent to the project controller's session; `controller_queued`: the controller is at its usage limit,
     * the request waits for the reset (task VM-645); `owner`: the controller could not take it.
     */
    routed_to: z.enum(['controller', 'controller_queued', 'owner']),
    /** The controller session the request went to (or waits for), else null. */
    controller_run_id: Ulid.nullable(),
    /** Why it stayed with the owner or waits, else null. */
    reason: z.string().nullable(),
    /** `controller_queued`: when the controller's limit resets, if known (task VM-645). */
    queued_until: Timestamp.nullable().optional(),
  }),
);
export type ControllerRequestResult = z.infer<typeof ControllerRequestResult>;

/** One copyable value of an owner-only inbox secret (task VM-437), e.g. the token or the line to run. */
export const InboxSecretEntry = named(
  'InboxSecretEntry',
  z.object({
    label: z.string(),
    value: z.string(),
  }),
);
export type InboxSecretEntry = z.infer<typeof InboxSecretEntry>;

/**
 * `GET /inbox/:id/secret` (owner only, task VM-437): the value a global controller had the master create for the owner
 * — never in the controller's response, the item, events or notifications. Gone once the item is closed.
 */
export const InboxSecret = named(
  'InboxSecret',
  z.object({
    item_id: Ulid,
    entries: z.array(InboxSecretEntry),
  }),
);
export type InboxSecret = z.infer<typeof InboxSecret>;
