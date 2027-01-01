/**
 * Inbox (SPEC §4.5, API.md "Inbox, activity"): questions, proposals, approvals and runtime items that need the
 * owner. Blocking items block their linked tasks until answered; a non-blocking question with a default records the
 * default as an assumption on its tasks, and the answer later confirms it (auto-resolve) or creates a follow-up task.
 * Answering an owner-review approval completes or rejects its verified task.
 */
import {
  HEALTH_ACK_OPTION,
  HEALTH_ACK_QUIET_MINUTES,
  HEALTH_EXPIRED_OPTION,
  HEALTH_ONE_SHOT_DAYS,
  ANSWERED_ASSUMPTION_PREFIX,
  ASSUMPTION_RISK_LABELS,
  type AssumptionRisk,
  addActiveMinutes,
  AUTO_RESOLVE_MAX_MINUTES,
  DEFAULT_CONFIG,
  ownerTimeZone,
  resolveConfig,
  dangerActive,
  isNegativeOption,
  bulkStep,
  INBOX_BULK_LABELS,
  multipleQuestions,
  multipleQuestionsMessage,
  SINGLE_QUESTION_TYPES,
  type Config,
  type InboxAnswer,
  type InboxAnswerRequest,
  type ControllerRequestCause,
  type InboxBulkItemResult,
  type InboxBulkRequest,
  type InboxBulkResult,
  type InboxCreate,
  type InboxItem,
  type InboxListQuery,
  type InboxSecret,
  type InboxSuggestRequest,
  type InboxSecretEntry,
  type InboxType,
  type JsonObject,
  NOTICE_TTL_DAYS,
  type NoticeCreate,
  type Run,
  type Task,
} from '@vibem/shared';
import { projectRestriction } from '../auth/authorize.js';
import type { Grant } from '../auth/tokens.js';
import type { MasterDatabase, Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import { inboxRefLookup } from './context.js';
import { refuseAnsweredAsk } from './refs.js';
import type { EventBus } from '../events/index.js';
import { MERGE_SCAN_GATE } from '../git/merge-scan.js';
import { MERGE_HOLD_GATE } from '../runs/merge.js';
import { MIRROR_RESET_GATE, MIRROR_SCAN_GATE } from '../git/mirrors.js';
import type { TaskActor, TaskService } from '../tasks/index.js';
import { DUPLICATE_NOTICE_KEEP, DUPLICATE_NOTICE_REOPEN, isDuplicateNotice } from '../tasks/duplicate-notice.js';
import {
  DESIGN_APPROVE,
  isDesignReview,
  isVariantsReview,
  reviewedVariants,
  VARIANT_CHANGES,
  VARIANT_PICK,
} from '../tasks/design-review.js';
import { ISSUE_INTAKE_GATE } from '../integrations/issue-intake.js';
import { durationText } from './health.js';
import { NOTICE_LANE_PREFIX, NOTICE_OK } from './notice.js';
import { controllerCheckMessage, HAND_BACK_AFTER_MS, NEEDS_OWNER_PREFIX } from './owner-check-router.js';

/** The global controller's actor. */
const GLOBAL_ACTOR = 'controller:global';
import { staleReason, twinTitle } from './stale.js';
import { hookOf } from '../gates/service.js';
import { PermissionService } from '../auth/permissions.js';
import { runSeesItem, seesProjectInbox } from '../events/read-rights.js';

export interface InboxServiceOptions {
  db: Pick<MasterDatabase, 'transaction'> & {
    repos: Pick<Repositories, 'inbox' | 'tasks' | 'projects' | 'config' | 'runs'> &
      Partial<Pick<Repositories, 'lanes'>>;
  };
  tasks: TaskService;
  events?: EventBus;
  now?: () => number;
  /** Interval of the auto-resolve sweep started by `start()` (default 60 s). */
  sweepMs?: number;
  onError?: (err: unknown) => void;
  /**
   * "Discuss" by the owner (task 79): sends the item to the controller — the project's, or the global controller for
   * global items — and resolves with the session's run id. Without it discussing only notes the request.
   */
  /** `run_id` null: the controller is at its usage limit and the message waits for the reset (task VM-645). */
  discussWith?: (item: InboxItem, message: string, actor: string) => Promise<{ run_id: string | null }>;
  /**
   * "Take this check" (task VM-460): sends an owner check to the global controller's danger session and resolves with
   * its run id. Without it owner checks cannot be taken (503).
   */
  takeWith?: (item: InboxItem, message: string, actor: string) => Promise<{ run_id: string }>;
  /**
   * Why a controller may not answer this approval right now, or null (task VM-842: the global controller answers no
   * approval during a turn a Telegram message started, whatever the `allow_approvals` preset says).
   */
  approvalHold?: (item: InboxItem, who: TaskActor) => string | null;
}

/** Thread note of a taken owner check (task VM-460); the controller's answer must carry evidence. */
export const TAKEN_NOTE = 'Taken by the Controller (danger mode): it runs the steps and answers with evidence.';

/** Shortest evidence a controller's answer to an owner check carries (task VM-460): a sentence, not "ok". */
export const OWNER_CHECK_EVIDENCE_MIN = 40;

/** Gate of the master's confirmations of destructive controller calls (task 147): answered by the owner only. */
export const CONFIRM_GATE = 'confirm';

/** Gate of a pipeline run's approval card (SPEC §17.45.4, task VM-989): only the owner answers it. */
export const PIPELINE_GATE = 'pipeline';

/** Gates whose approvals only VibeMachine creates (task 53): approving them has side effects (package install). */
/** Start of the thread note of an item its run withdrew (VM-3161). */
export const WITHDRAWN_NOTE = 'Withdrawn by the run that asked: ';
const INTERNAL_GATES = new Set([
  'package_install',
  CONFIRM_GATE,
  MIRROR_SCAN_GATE,
  MIRROR_RESET_GATE,
  MERGE_SCAN_GATE,
  PIPELINE_GATE,
  ISSUE_INTAKE_GATE,
  MERGE_HOLD_GATE,
]);
/**
 * Gates only the owner answers, whatever danger switch is on: confirmations, blocked mirror pushes (VM-869) and
 * pipeline runs (VM-989), merges held for untrusted input (VM-856), resets of diverged mirrors (VM-1561).
 */
const OWNER_ONLY_GATES = new Set([
  CONFIRM_GATE,
  MIRROR_SCAN_GATE,
  MIRROR_RESET_GATE,
  MERGE_SCAN_GATE,
  PIPELINE_GATE,
  MERGE_HOLD_GATE,
]);

/** Actor of answers applied by auto-resolve (SPEC §17.24). */
export const AUTO_ACTOR = 'auto';
/** The only option of an owner-only value's item (task VM-437). */
export const SECRET_DONE = 'done';
const AUTO_RESOLVE_TYPES = ['question', 'decision', 'proposal', 'blocked'] as const;
type AutoResolveType = (typeof AUTO_RESOLVE_TYPES)[number];

/**
 * Options of an agent decision item (task VM-97): OK confirms it (the default; a text with it is a comment, task
 * VM-254), Change asks for a revisit.
 */
export const ASSUMPTION_OK = 'ok';
export const ASSUMPTION_CHANGE = 'change';
const ASSUMPTION_OPTIONS = [
  { key: ASSUMPTION_OK, label: 'OK', description: 'The assumption is fine (a note with it is kept as a comment).' },
  {
    key: ASSUMPTION_CHANGE,
    label: 'Change',
    description: 'Say what to do instead; a "Revisit assumption" task follows.',
  },
];
/** `(inbox <id>; …)`: the marker linking a task assumption to its inbox item. */
const assumptionMarker = (itemId: string) => `(inbox ${itemId};`;

/** Item types each caller may create; `limit`/`node` items come from the runtime only. */
const CREATABLE: Record<'owner' | 'controller' | 'run', readonly InboxType[]> = {
  owner: ['question', 'decision', 'approval', 'blocked', 'owner_task', 'proposal'],
  controller: ['question', 'decision', 'approval', 'blocked', 'owner_task', 'proposal'],
  run: ['question', 'decision', 'approval', 'proposal', 'blocked'],
};

const TEXT_MAX = 65_536;
/** Runs that may still read an answer (VM-1425): a question answered while its run is one of them needs no revisit. */
const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set(['queued', 'starting', 'running', 'idle']);
/** Task states whose work is finished: an answer arriving after them changes work done on the default. */
const FINISHED_WORK: ReadonlySet<string> = new Set(['review', 'verified', 'done']);
/** Thread line naming an item's revisit task (VM-1425: at most one per item). */
const REVISIT_NOTE = 'Revisit task: ';

export class InboxService {
  private readonly now: () => number;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly opts: InboxServiceOptions) {
    this.now = opts.now ?? Date.now;
    this.permissions = new PermissionService(opts.db.repos, this.now);
  }

  /** `permissions.<role>` (task VM-898). */
  private readonly permissions: PermissionService;

  /**
   * Whether a grant sees every item of its project (`inbox.read_project`): a config layer's explicit value, else the
   * shipped default: controllers and the owner all; chat runs too (VM-883; research and design runs until VM-1890); dev, test and merge
   * runs their own items and task-linked ones.
   */
  seesProject(grant: Grant | null, projectId: string | null): boolean {
    return seesProjectInbox(this.permissions, grant, projectId);
  }

  /** Starts the periodic auto-resolve sweep (SPEC §17.24). */
  start(): void {
    if (this.timer) return;
    // Items of projects archived or deleted before VM-677 (or while the master was down) leave the open inbox.
    try {
      this.sweepGoneProjects();
    } catch (err) {
      this.opts.onError?.(err);
    }
    this.timer = setInterval(() => {
      try {
        this.expireDue();
      } catch (err) {
        this.opts.onError?.(err);
      }
      try {
        this.sweepStale();
      } catch (err) {
        this.opts.onError?.(err);
      }
      try {
        this.handBackOverdue();
      } catch (err) {
        this.opts.onError?.(err);
      }
    }, this.opts.sweepMs ?? 60_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Stale items (task VM-934): marks open items nobody needs any more (`stale.ts`), clears the mark when the reason is
   * gone, and with `inbox.stale: auto` resolves those marked at least `inbox.stale_resolve_minutes` ago, with a note.
   * Returns the number marked and resolved.
   */
  sweepStale(): { marked: number; resolved: number } {
    const open = this.repos.inbox.list({ status: 'open' });
    // Answered twins (VM-934): one pass over the answered items of each project, keyed by type and title.
    const answered = new Map<string, string>();
    for (const status of ['answered', 'expired', 'resolved'] as const) {
      for (const i of this.repos.inbox.list({ status })) {
        if ((i.type !== 'question' && i.type !== 'decision') || !i.answer) continue;
        const key = `${i.project_id ?? ''}|${i.type}|${twinTitle(i.title)}`;
        if (!answered.has(key)) answered.set(key, i.id);
      }
    }
    const look = {
      task: (id: string) => this.repos.tasks.get(id),
      run: (id: string) => this.repos.runs.get(id) as { status: Run['status'] } | undefined,
      answeredTwin: (item: InboxItem) => {
        const id = answered.get(`${item.project_id ?? ''}|${item.type}|${twinTitle(item.title)}`);
        return id && id !== item.id ? { id } : undefined;
      },
      gateHook: (item: InboxItem) =>
        !!item.project_id && !!item.gate && !!hookOf(this.repos, item.project_id, item.gate),
    };
    let marked = 0;
    let resolved = 0;
    const now = this.now();
    for (const item of open) {
      const reason = staleReason(item, look);
      if (reason !== (item.stale_reason ?? null)) {
        const updated = this.atomic(() => {
          const current = this.repos.inbox.get(item.id);
          if (!current || current.status !== 'open') return undefined;
          return this.repos.inbox.update(item.id, {
            stale_reason: reason,
            // A changed reason keeps the first mark's time: the item has been unneeded since then.
            stale_at: reason ? (current.stale_at ?? this.iso()) : null,
          });
        });
        if (!updated) continue;
        this.publish(
          'inbox.updated',
          updated,
          'system',
          `${item.title} (${reason ? `stale: ${reason}` : 'not stale'})`,
        );
        if (reason) marked++;
        item.stale_reason = updated.stale_reason ?? null;
        item.stale_at = updated.stale_at ?? null;
      }
      if (!item.stale_reason || !item.stale_at) continue;
      const cfg = this.config(item.project_id).inbox;
      if (cfg.stale !== 'auto') continue;
      if (Date.parse(item.stale_at) + cfg.stale_resolve_minutes * 60_000 > now) continue;
      this.closeWithNote(item, AUTO_ACTOR, `Resolved as stale: ${item.stale_reason}.`, `stale: ${item.stale_reason}`);
      resolved++;
    }
    return { marked, resolved };
  }

  /**
   * "Clear stale" (task VM-934): resolves every open stale item the caller may see — of one project, or all — with
   * the note, now, whatever `inbox.stale` says. Returns the resolved items.
   */
  clearStale(projectId: string | null | undefined, grant: Grant | null, actor: string): InboxItem[] {
    this.sweepStale();
    const own = grant ? projectRestriction(grant) : null;
    const scope = own ?? projectId;
    const out: InboxItem[] = [];
    for (const item of this.repos.inbox.list({
      status: 'open',
      ...(scope !== undefined ? { project_id: scope } : {}),
    })) {
      if (!item.stale_reason) continue;
      this.closeWithNote(
        item,
        actor,
        `Resolved as stale by ${actor}: ${item.stale_reason}.`,
        `stale: ${item.stale_reason}`,
      );
      const done = this.repos.inbox.get(item.id);
      if (done) out.push(done);
    }
    return out;
  }

  /** Effective config for a project (or the global layer); an invalid stored layer falls back to the defaults. */
  /**
   * An approval names a gate of the effective config `gates` (task 53). Gates VibeMachine raises itself
   * (`package_install`, through `vibem pkg install`) cannot be requested here: approving one has side effects.
   */
  private checkGate(gate: string, projectId: string | null): void {
    if (INTERNAL_GATES.has(gate)) {
      throw new HttpError(
        400,
        'validation_failed',
        `gate ${gate} is raised by VibeMachine itself (use vibem pkg install)`,
        [{ path: 'body.gate', message: 'internal gate' }],
      );
    }
    const gates = this.config(projectId).gates;
    if (!gates.includes(gate)) {
      throw new HttpError(
        400,
        'validation_failed',
        `unknown gate ${gate.slice(0, 64)}; configured gates: ${gates.join(', ') || 'none'}`,
        [{ path: 'body.gate', message: 'not in config gates' }],
      );
    }
  }

  private config(projectId: string | null): Config {
    try {
      const global = this.repos.config.get()?.data;
      const project = projectId ? this.repos.projects.get(projectId)?.config_overrides : undefined;
      return resolveConfig({
        ...(global ? { global } : {}),
        ...(project ? { project: project as JsonObject } : {}),
      }).config;
    } catch {
      return DEFAULT_CONFIG;
    }
  }

  /**
   * Auto-resolve period and deadline of a new item: the explicit `auto_resolve_after`, else the config default for
   * its type and urgency; only items with a default option, never approvals. Quiet hours (owner timezone) pause the
   * countdown when `inbox.pause_in_quiet_hours` is set.
   */
  private autoResolve(
    input: InboxCreate,
    projectId: string | null,
    urgency: 'low' | 'normal' | 'urgent',
  ): { auto_resolve_after: number | null; auto_resolve_at: string | null } {
    const none = { auto_resolve_after: null, auto_resolve_at: null };
    if (!input.default || input.type === 'approval' || input.auto_resolve_after === null) return none;
    const config = this.config(projectId);
    const minutes =
      input.auto_resolve_after ??
      (input.type === 'assumption'
        ? config.inbox.auto_resolve_minutes.assumption
        : (AUTO_RESOLVE_TYPES as readonly string[]).includes(input.type)
          ? config.inbox.auto_resolve_minutes[input.type as AutoResolveType][urgency]
          : null);
    if (!minutes) return none;
    const quiet = config.inbox.pause_in_quiet_hours ? config.schedule.quiet_hours : null;
    const at = addActiveMinutes(this.now(), minutes, quiet, ownerTimeZone(config.schedule.timezone));
    return { auto_resolve_after: minutes, auto_resolve_at: new Date(at).toISOString() };
  }

  private get repos() {
    return this.opts.db.repos;
  }

  private atomic<T>(fn: () => T): T {
    return this.opts.events
      ? this.opts.events.atomic(() => this.opts.db.transaction(fn))
      : this.opts.db.transaction(fn);
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  private publish(type: string, item: InboxItem, actor: string, summary: string, data?: object): void {
    this.opts.events?.publish({
      type,
      project_id: item.project_id,
      actor,
      summary,
      ...(item.run_id ? { run_id: item.run_id } : {}),
      data: (data ?? item) as never,
    });
  }

  /**
   * A notice (task VM-882, SPEC §4.5): a heads-up or information from a run, a controller or the owner that nobody has
   * to answer. Type `notice`, low urgency, one option `ok` (the default), not blocking; it resolves itself after
   * {@link NOTICE_TTL_DAYS} days. It is never sent into a controller session and pushes nothing. With `lane` (an open
   * lane of the project) it is shown in the run context of the lane's dev runs until the lane's next merge
   * (`dedup_key` `notice-lane:<lane id>`); with `tasks` it is linked to them and added to each as a task note.
   */
  notice(projectId: string, input: NoticeCreate, who: TaskActor, opts: { taskNotes?: boolean } = {}): InboxItem {
    const text = input.text.trim();
    const lane = input.lane ? this.noticeLane(projectId, input.lane) : null;
    const tasks = (input.tasks ?? []).map((ref) => {
      const t = this.repos.tasks.resolve(ref);
      if (!t || t.project_id !== projectId) {
        throw new HttpError(400, 'validation_failed', `task ${ref} is not a task of this project`, { field: 'tasks' });
      }
      return t;
    });
    const ids = [...new Set(tasks.map((t) => t.id))];
    const firstLine = text
      .split('\n')
      .find((l) => l.trim())!
      .trim();
    return this.atomic(() => {
      const item = this.repos.inbox.create({
        project_id: projectId,
        type: 'notice',
        title: (firstLine.length > 200 ? `${firstLine.slice(0, 199)}…` : firstLine) || 'Notice',
        context: text,
        options: [{ key: NOTICE_OK, label: 'OK' }],
        default_option: NOTICE_OK,
        urgency: 'low',
        blocking: false,
        task_ids: ids,
        ...(who.kind === 'run' ? { run_id: who.runId } : {}),
        dedup_key: lane ? `${NOTICE_LANE_PREFIX}${lane.id}` : null,
        auto_resolve_at: new Date(this.now() + NOTICE_TTL_DAYS * 86_400_000).toISOString(),
        created_by: who.actor,
      });
      // Its own event (the audit) and the inbox's, so open inboxes refresh; neither pushes nor reaches a controller.
      this.publish('notice.created', item, who.actor, `notice: ${item.title}`);
      this.publish('inbox.created', item, who.actor, item.title);
      const by = who.kind === 'run' ? `${who.mode} run ${who.runId}` : who.actor;
      for (const t of opts.taskNotes === false ? [] : tasks.filter((x, i) => ids.indexOf(x.id) === i)) {
        this.opts.tasks.addNote(t, `Heads-up from ${by}${lane ? ` (lane ${lane.key})` : ''}: ${text}`, who);
      }
      return item;
    });
  }

  private noticeLane(projectId: string, ref: string): { id: string; key: string } {
    const lanes = this.repos.lanes;
    if (!lanes) throw new HttpError(503, 'unavailable', 'lanes are not available');
    const lane =
      lanes.getByKey(projectId, ref.toUpperCase()) ?? [lanes.get(ref)].find((l) => l?.project_id === projectId);
    if (!lane)
      throw new HttpError(400, 'validation_failed', `lane ${ref} is not a lane of this project`, { field: 'lane' });
    if (lane.status !== 'open') {
      throw new HttpError(400, 'validation_failed', `lane ${lane.key} is ${lane.status}`, { field: 'lane' });
    }
    return { id: lane.id, key: lane.key };
  }

  /** Loads an item the caller may see (runs: only their own items). */
  load(id: string, grant: Grant | null): InboxItem {
    const item = this.repos.inbox.get(id);
    if (!item) throw HttpError.notFound('inbox item not found');
    const mine = grant?.kind === 'run' ? item.run_id === grant.run : true;
    if (!mine && !this.seesProject(grant, item.project_id)) throw HttpError.notFound('inbox item not found');
    return item;
  }

  /** A project filter (`global`, slug or ULID) as a project id (null = global items), undefined = all. */
  projectRef(ref: string | undefined): string | null | undefined {
    if (!ref) return undefined;
    if (ref === 'global') return null;
    const p = this.repos.projects.resolve(ref);
    if (!p) throw HttpError.notFound('project not found');
    return p.id;
  }

  list(
    query: Pick<InboxListQuery, 'project' | 'status' | 'type' | 'urgency' | 'group' | 'cause'> & {
      mine?: boolean | undefined;
    },
    grant: Grant | null,
    actor: string,
  ): InboxItem[] {
    let projectId: string | null | undefined;
    if (query.project === 'global') projectId = null;
    else if (query.project) {
      const p = this.repos.projects.resolve(query.project);
      if (!p) throw HttpError.notFound('project not found');
      projectId = p.id;
    }
    const own = grant ? projectRestriction(grant) : null;
    if (own !== null) projectId = own;
    let items = this.repos.inbox.list({
      ...(projectId !== undefined ? { project_id: projectId } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.type ? { type: query.type } : {}),
      ...(query.urgency ? { urgency: query.urgency } : {}),
      ...(query.group ? { group_key: query.group } : {}),
      ...(query.cause ? { cause: query.cause } : {}),
    });
    // Runs see their own items, and (task VM-140) items linked to tasks of their project — the owner's answers on the
    // backlog (`vibem task show`); answering stays limited to their own items (`load`).
    // A config layer may widen this to the whole project (`inbox.read_project`, VM-898).
    if (grant?.kind === 'run' && !this.seesProject(grant, own)) {
      items = items.filter((i) => runSeesItem(grant.run, i));
    }
    if (query.mine) items = items.filter((i) => i.created_by === actor);
    return items;
  }

  /**
   * One question per card (task VM-927): a `question`/`decision` an agent or the owner files through the API must hold
   * a single question; several (`Q1 … Q2`, numbered questions, options keyed per question) are refused with a message
   * to file one item per question in a shared group. Items the master raises itself do not pass through here.
   */
  checkOneQuestion(input: InboxCreate): void {
    if (!(SINGLE_QUESTION_TYPES as readonly string[]).includes(input.type)) return;
    const found = multipleQuestions(input);
    if (found.length > 1) {
      throw new HttpError(400, 'validation_failed', multipleQuestionsMessage(found), { questions: found });
    }
  }

  /**
   * `stored`: fields only the master sets, never `POST /inbox` (task VM-888: the cause of a run request; VM-3159: the
   * controller that handles it, and a key). `asIs`: the master itself asks, so the text is not checked for questions
   * answered before.
   */
  create(
    input: InboxCreate,
    grant: Grant | null,
    who: TaskActor,
    stored: {
      cause?: ControllerRequestCause;
      handled_by?: string;
      dedup_key?: string;
      asIs?: boolean;
      ownerTask?: boolean;
    } = {},
  ): InboxItem {
    const kind = who.kind;
    // VM-3161: a run's owner task passes `NarrowRights.ownerTask`, never `POST /inbox`.
    if (!CREATABLE[kind].includes(input.type) && !(stored.ownerTask && input.type === 'owner_task')) {
      throw new HttpError(403, 'forbidden', `${kind} tokens cannot create ${input.type} items`, { type: input.type });
    }
    const own = grant ? projectRestriction(grant) : null;
    const projectId = own ?? input.project_id ?? null;
    if (input.project_id && own !== null && input.project_id !== own) {
      throw new HttpError(403, 'forbidden', 'this token is confined to another project');
    }
    if (projectId && !this.repos.projects.get(projectId)) throw HttpError.notFound('project not found');
    const tasks = (input.task_ids ?? []).map((ref) => {
      const t = this.repos.tasks.resolve(ref);
      if (!t || t.project_id !== projectId) {
        throw new HttpError(400, 'validation_failed', `task ${ref.slice(0, 64)} is not a task of this item's project`);
      }
      return t;
    });
    if (input.type === 'approval' && input.gate !== undefined) this.checkGate(input.gate, projectId);
    // Never ask the owner to answer what is answered already (VM-1074): runs and controllers get the answer instead.
    if (kind !== 'owner' && !stored.asIs) {
      refuseAnsweredAsk(
        `${input.title}\n${input.context ?? ''}`,
        projectId,
        inboxRefLookup(this.repos),
        own !== null || kind === 'run',
      );
    }
    const options = input.options ?? [];
    if (new Set(options.map((o) => o.key)).size !== options.length) {
      throw new HttpError(400, 'validation_failed', 'option keys must be unique');
    }
    const blocking = input.blocking ?? input.type === 'blocked';
    // A run blocks only tasks no other active run holds (VM-2009): the holder check alone (409 taken_by_run), not the
    // run's role table, so a test session still blocks its own review task.
    if (blocking) for (const t of tasks) this.opts.tasks.checkClaim(t, who, 'block');
    const urgency = input.urgency ?? 'normal';
    const auto = this.autoResolve(input, projectId, urgency);

    return this.atomic(() => {
      const item = this.repos.inbox.create({
        project_id: projectId,
        type: input.type,
        title: input.title,
        context: input.context ?? '',
        options,
        default_option: input.default ?? null,
        urgency,
        blocking,
        task_ids: [...new Set(tasks.map((t) => t.id))],
        run_id: who.kind === 'run' ? who.runId : null,
        gate: input.gate ?? null,
        group_key: input.group ?? null,
        recommended_option: input.recommended ?? null,
        ...(stored.cause ? { cause: stored.cause } : {}),
        ...(stored.handled_by ? { handled_by: stored.handled_by, handled_at: this.iso() } : {}),
        ...(stored.dedup_key ? { dedup_key: stored.dedup_key } : {}),
        ...auto,
        created_by: who.actor,
      });
      this.publish('inbox.created', item, who.actor, item.title);
      // Blocking items block their tasks (with this item as the reason, no second `blocked` item).
      const system: TaskActor = { kind: 'controller', actor: who.actor };
      for (const t of tasks) {
        const current = this.repos.tasks.get(t.id) ?? t;
        if (blocking && current.status !== 'blocked' && this.opts.tasks.canAct(current, 'block', system)) {
          this.opts.tasks.act(current, 'block', system, `blocked by inbox item: ${item.title}`, {
            blockedBy: item,
            // The run asking keeps its task: it waits for the answer, it is not told to stop (VM-2047).
            ...(who.kind === 'run' && who.runId ? { byRun: who.runId } : {}),
          });
        } else if (!blocking && item.type === 'question' && item.default_option) {
          const label = options.find((o) => o.key === item.default_option)?.label ?? item.default_option;
          this.opts.tasks.addAssumption(
            current,
            `Assumed "${label}" for: ${item.title} (inbox ${item.id}; open until answered)`.slice(0, TEXT_MAX),
            system,
          );
        }
      }
      return this.repos.inbox.get(item.id) ?? item;
    });
  }

  /**
   * `vibem assume` (task VM-97): records the assumption on the task and raises a low-urgency `assumption` item for it
   * (options OK / Change, default OK, linked to the task and the run), in one transaction. The task's assumption
   * carries the item's marker (`(inbox <id>; open until answered)`), so answers update it like question defaults.
   *
   * Cards (task VM-1621, `inbox.assumption_cards`): `risky_only` (default) opens the item only for one with a `risk`
   * (what a wrong guess would cost, task VM-3122; the card names it) or the older bare `risky`, `all`
   * for each, `off` for none. Without a card the item is recorded already confirmed — `expired` with OK by `auto`, as
   * auto-resolve leaves it — so it sits in the Archive (Change still works), on the task and in the daily digest, and
   * nobody is notified.
   */
  recordAssumption(
    task: Task,
    text: string,
    who: TaskActor,
    opts: { risky?: boolean; risk?: AssumptionRisk } = {},
  ): { task: Task; item: InboxItem } {
    const mode = this.config(task.project_id).inbox.assumption_cards;
    const card = mode === 'all' || (mode === 'risky_only' && (opts.risky === true || !!opts.risk));
    if (!card) return this.recordQuietAssumption(task, text, who);
    const clean = text.trim();
    if (!clean) throw new HttpError(400, 'validation_failed', 'text is required');
    const firstLine = clean.split('\n')[0]!.replace(/\s+/g, ' ').trim();
    const title = firstLine.length > 160 ? `${firstLine.slice(0, 159)}…` : firstLine;
    const input: InboxCreate = {
      type: 'assumption',
      title,
      options: ASSUMPTION_OPTIONS,
      default: ASSUMPTION_OK,
    };
    const cost = opts.risk ? `**At stake if wrong:** ${ASSUMPTION_RISK_LABELS[opts.risk]}\n\n` : '';
    const auto = this.autoResolve(input, task.project_id, 'low');
    return this.atomic(() => {
      const item = this.repos.inbox.create({
        project_id: task.project_id,
        type: 'assumption',
        title,
        context: `${clean}\n\n${cost}Task ${task.key}: ${task.title}`.slice(0, TEXT_MAX),
        options: ASSUMPTION_OPTIONS,
        default_option: ASSUMPTION_OK,
        urgency: 'low',
        blocking: false,
        task_ids: [task.id],
        run_id: who.kind === 'run' ? who.runId : null,
        gate: null,
        ...auto,
        created_by: who.actor,
      });
      this.publish('inbox.created', item, who.actor, item.title);
      const current = this.repos.tasks.get(task.id) ?? task;
      const updated = this.opts.tasks.addAssumption(
        current,
        `${clean.slice(0, TEXT_MAX - 80)} ${assumptionMarker(item.id)} open until answered)`,
        who,
      );
      return { task: updated, item: this.repos.inbox.get(item.id) ?? item };
    });
  }

  /** An assumption without a card (task VM-1621): see {@link recordAssumption}. */
  private recordQuietAssumption(task: Task, text: string, who: TaskActor): { task: Task; item: InboxItem } {
    const clean = text.trim();
    if (!clean) throw new HttpError(400, 'validation_failed', 'text is required');
    const firstLine = clean.split('\n')[0]!.replace(/\s+/g, ' ').trim();
    const title = firstLine.length > 160 ? `${firstLine.slice(0, 159)}…` : firstLine;
    const at = this.iso();
    return this.atomic(() => {
      const created = this.repos.inbox.create({
        project_id: task.project_id,
        type: 'assumption',
        title,
        context: `${clean}\n\nTask ${task.key}: ${task.title}`.slice(0, TEXT_MAX),
        options: ASSUMPTION_OPTIONS,
        default_option: ASSUMPTION_OK,
        urgency: 'low',
        blocking: false,
        task_ids: [task.id],
        run_id: who.kind === 'run' ? who.runId : null,
        gate: null,
        created_by: who.actor,
      });
      const item =
        this.repos.inbox.update(created.id, {
          status: 'expired',
          answer: { option: ASSUMPTION_OK, text: null, by: AUTO_ACTOR, at },
          thread: [
            {
              by: AUTO_ACTOR,
              text:
                'Recorded without an inbox card (inbox.assumption_cards): listed in the daily digest. Change it here ' +
                'if it is wrong.',
              at,
            },
          ],
        }) ?? created;
      const current = this.repos.tasks.get(task.id) ?? task;
      const updated = this.opts.tasks.addAssumption(
        current,
        `${ANSWERED_ASSUMPTION_PREFIX}${clean.slice(0, TEXT_MAX - 120)} ${assumptionMarker(item.id)} recorded without a card)`,
        who,
      );
      return { task: updated, item };
    });
  }

  /**
   * The approval item of a destructive controller call (task 147; gate `confirm`, options approve/reject, owner only).
   * Created by the master itself, so it skips the configured-gates check; `extra` runs in the same transaction.
   */
  raiseConfirmation(
    input: { projectId: string | null; title: string; context: string; actor: string; group?: string },
    extra?: (item: InboxItem) => void,
  ): InboxItem {
    return this.raiseInternalApproval(
      {
        ...input,
        gate: CONFIRM_GATE,
        options: [
          { key: 'approve', label: 'Approve' },
          { key: 'reject', label: 'Reject' },
        ],
      },
      extra,
    );
  }

  /**
   * An approval of a gate only the master raises (`INTERNAL_GATES`: confirmations, blocked mirror pushes of task
   * VM-869): skips the configured-gates check; `extra` runs in the same transaction.
   */
  raiseInternalApproval(
    input: {
      projectId: string | null;
      title: string;
      context: string;
      actor: string;
      gate: string;
      options: InboxItem['options'];
      urgency?: InboxItem['urgency'];
      /** Tasks the item is about (a held merge's hold task and the run's tasks, VM-856). */
      taskIds?: string[];
      /** Confirmations shown as one card (VM-3125). */
      group?: string;
    },
    extra?: (item: InboxItem) => void,
  ): InboxItem {
    return this.atomic(() => {
      const item = this.repos.inbox.create({
        project_id: input.projectId,
        group_key: input.group ?? null,
        type: 'approval',
        title: input.title.slice(0, 200),
        context: input.context.slice(0, TEXT_MAX),
        options: input.options,
        default_option: null,
        urgency: input.urgency ?? 'normal',
        blocking: false,
        task_ids: input.taskIds ?? [],
        run_id: null,
        gate: input.gate,
        auto_resolve_after: null,
        auto_resolve_at: null,
        created_by: input.actor,
      });
      extra?.(item);
      this.publish('inbox.created', item, input.actor, item.title);
      return item;
    });
  }

  /**
   * An owner-only value for the owner (task VM-437): a global inbox item (type `node`, option Done) whose
   * `entries` — e.g. a join token and its line — only `secret()` returns to the owner. The item, its event and its
   * notifications carry only `has_owner_value`; the value is dropped when the item closes, at the latest when it
   * auto-resolves at `expiresAt` (the token is useless then).
   */
  raiseSecret(input: {
    title: string;
    context: string;
    entries: InboxSecretEntry[];
    actor: string;
    expiresAt: string | null;
  }): InboxItem {
    const minutes =
      input.expiresAt === null
        ? null
        : Math.min(
            AUTO_RESOLVE_MAX_MINUTES,
            Math.max(1, Math.ceil((Date.parse(input.expiresAt) - this.now()) / 60_000)),
          );
    return this.atomic(() => {
      const item = this.repos.inbox.create({
        project_id: null,
        type: 'node',
        title: input.title.slice(0, 200),
        context: input.context.slice(0, TEXT_MAX),
        options: [{ key: SECRET_DONE, label: 'Done' }],
        default_option: SECRET_DONE,
        urgency: 'normal',
        blocking: false,
        task_ids: [],
        run_id: null,
        gate: null,
        auto_resolve_after: minutes,
        auto_resolve_at:
          minutes === null
            ? null
            : minutes < AUTO_RESOLVE_MAX_MINUTES && input.expiresAt
              ? input.expiresAt
              : new Date(this.now() + minutes * 60_000).toISOString(),
        secret: input.entries,
        created_by: input.actor,
      });
      this.publish('inbox.created', item, input.actor, item.title);
      return item;
    });
  }

  /** The owner-only value of an open item (task VM-437); 404 when it has none (any more). Owner check: the route. */
  secret(id: string): InboxSecret {
    const entries = this.repos.inbox.get(id) ? this.repos.inbox.secret(id) : undefined;
    if (!entries) throw HttpError.notFound('this inbox item holds no value (none, or it was closed)');
    return { item_id: id, entries };
  }

  /** Resolves a used confirmation (task 147) without further side effects. */
  closeConfirmation(item: InboxItem, actor: string): void {
    if (item.status !== 'resolved') this.atomic(() => this.resolveSilently(item, actor, 'confirmed call done'));
  }

  /**
   * The outcome of a confirmation the master executed on approval (task VM-1035): the card's context gets the Result
   * section, the thread a line, and `inbox.updated` tells the UI. Nobody is notified or woken.
   */
  confirmationOutcome(item: InboxItem, context: string, note: string): InboxItem {
    return this.atomic(() => {
      const msg = { by: 'system', text: note.slice(0, TEXT_MAX), at: this.iso() };
      const updated =
        this.repos.inbox.update(item.id, { context: context.slice(0, TEXT_MAX), thread: [...item.thread, msg] }) ??
        item;
      this.publish('inbox.updated', updated, 'system', `${item.title}: ${note.slice(0, 200)}`);
      return updated;
    });
  }

  /** `via` names the channel of an owner answer from outside the UI (`ntfy`, `telegram`; task 464) in the activity. */
  answer(item: InboxItem, input: InboxAnswerRequest, who: TaskActor, via?: string): InboxItem {
    if (item.status !== 'open' && item.status !== 'expired') {
      throw new HttpError(409, 'invalid_transition', `cannot answer an item that is ${item.status}`, {
        from: item.status,
      });
    }
    if (input.option !== undefined && !item.options.some((o) => o.key === input.option)) {
      throw new HttpError(400, 'validation_failed', `unknown option ${input.option.slice(0, 64)}`, {
        options: item.options.map((o) => o.key),
      });
    }
    const text = input.text?.trim() ? input.text : null;
    // Approvals of gated actions (package_install, deploy, …) are the owner's (SPEC §5 gates, task 306): a controller
    // may discuss them (`inbox say`) but its answer would grant what the gate reserves for the owner.
    // The owner's danger preset `allow_approvals` (decision 51, VM-1928: an explicit `inbox.approve` until it reverts)
    // lets controllers answer them too.
    // A confirmation of a destructive controller call (task 147) is never answered by a controller, danger switch or not.
    // A design review (VM-218) is the controller's too with `task_types.design.approval: controller`.
    // `inbox.approve` (VM-898): a config layer's explicit value decides for the other gates; confirmations never open.
    if (
      item.type === 'approval' &&
      who.kind !== 'owner' &&
      (OWNER_ONLY_GATES.has(item.gate ?? '') ||
        !this.permissions.check(
          who.actor,
          'inbox.approve',
          item.project_id,
          () =>
            who.kind === 'controller' &&
            isDesignReview(item) &&
            this.config(item.project_id).task_types.design.approval === 'controller',
        ))
    ) {
      throw new HttpError(403, 'forbidden', `only the owner can answer an approval (gate ${item.gate ?? 'none'})`);
    }
    const hold = item.type === 'approval' && who.kind !== 'owner' ? this.opts.approvalHold?.(item, who) : null;
    if (hold) throw new HttpError(403, 'forbidden', hold);
    // Owner checks answered by a controller (task VM-460): only with the evidence — what was run and what it showed.
    // The controller never answers an owner check it did not actually run; the skill `owner-checks` says how.
    if (
      item.type === 'owner_task' &&
      who.kind === 'controller' &&
      (text ?? '').trim().length < OWNER_CHECK_EVIDENCE_MIN
    ) {
      throw new HttpError(
        400,
        'validation_failed',
        'a controller answers an owner check only with its evidence: the commands it ran, their key output and what ' +
          'was not checked (text)',
      );
    }
    const answer = { option: input.option ?? null, text, by: who.actor, at: this.iso() };
    // The project is gone (task VM-677): the answer is recorded and the item resolved; its tasks are frozen with it.
    const gone = this.goneProject(item);
    if (gone) return this.atomic(() => this.closeAnswered(item, answer, who.actor, gone, via));
    if (item.status === 'expired') return this.atomic(() => this.review(item, answer, who, via));
    return this.atomic(() => this.apply(item, answer, who, false, via));
  }

  /**
   * Applies the default of every open item whose auto-resolve time has come (SPEC §17.24): the answer is the default
   * option by `auto`, linked tasks continue, and the item stays visible as `expired` until the owner reviews it.
   * Returns the number of items resolved.
   */
  expireDue(): number {
    let count = 0;
    for (const due of this.repos.inbox.listDue(this.iso())) {
      this.atomic(() => {
        const item = this.repos.inbox.get(due.id);
        // One-shot health items (task VM-447): no recovery condition, so they expire after a week as resolved.
        if (item && item.status === 'open' && item.type === 'health' && !item.default_option) {
          const at = this.iso();
          const updated =
            this.repos.inbox.update(item.id, {
              status: 'resolved',
              answer: { option: HEALTH_EXPIRED_OPTION, text: null, by: AUTO_ACTOR, at },
              thread: [
                ...item.thread,
                { by: AUTO_ACTOR, text: `Expired after ${HEALTH_ONE_SHOT_DAYS} days without an answer.`, at },
              ],
            }) ?? item;
          this.publish(
            'inbox.resolved',
            updated,
            AUTO_ACTOR,
            `${item.title} (expired after ${HEALTH_ONE_SHOT_DAYS} days)`,
          );
          count++;
          return;
        }
        // The morning digest (task VM-200) is information: after 24 h it is read, not an expired answer to review.
        if (item && item.status === 'open' && item.type === 'digest') {
          const at = this.iso();
          const updated =
            this.repos.inbox.update(item.id, {
              status: 'resolved',
              answer: { option: item.default_option, text: null, by: AUTO_ACTOR, at },
              thread: [...item.thread, { by: AUTO_ACTOR, text: 'Resolved by itself after 24 hours.', at }],
            }) ?? item;
          this.publish('inbox.resolved', updated, AUTO_ACTOR, `${item.title} (resolved after 24 hours)`);
          count++;
          return;
        }
        // A weekly project report (task VM-1778) is information too: after 7 days it is read.
        if (item && item.status === 'open' && item.type === 'report') {
          const at = this.iso();
          const updated =
            this.repos.inbox.update(item.id, {
              status: 'resolved',
              answer: { option: item.default_option, text: null, by: AUTO_ACTOR, at },
              thread: [...item.thread, { by: AUTO_ACTOR, text: 'Resolved by itself after 7 days.', at }],
            }) ?? item;
          this.publish('inbox.resolved', updated, AUTO_ACTOR, `${item.title} (resolved after 7 days)`);
          count++;
          return;
        }
        // A notice (task VM-882) is information: after its days it is read, nothing to review.
        if (item && item.status === 'open' && item.type === 'notice') {
          const at = this.iso();
          const updated =
            this.repos.inbox.update(item.id, {
              status: 'resolved',
              answer: { option: NOTICE_OK, text: null, by: AUTO_ACTOR, at },
              thread: [
                ...item.thread,
                { by: AUTO_ACTOR, text: `Resolved by itself after ${NOTICE_TTL_DAYS} days.`, at },
              ],
            }) ?? item;
          this.publish('inbox.resolved', updated, AUTO_ACTOR, `${item.title} (resolved after ${NOTICE_TTL_DAYS} days)`);
          count++;
          return;
        }
        // A duplicate notice (task VM-885) is information: after a week it stays cancelled, nothing to review.
        if (item && item.status === 'open' && isDuplicateNotice(item)) {
          const at = this.iso();
          const updated =
            this.repos.inbox.update(item.id, {
              status: 'resolved',
              answer: { option: DUPLICATE_NOTICE_KEEP, text: null, by: AUTO_ACTOR, at },
              thread: [...item.thread, { by: AUTO_ACTOR, text: 'Resolved by itself: the task stays cancelled.', at }],
            }) ?? item;
          this.publish('inbox.resolved', updated, AUTO_ACTOR, `${item.title} (stays cancelled)`);
          count++;
          return;
        }
        // Re-checked inside the transaction: answered in the meantime → nothing to do.
        if (!item || item.status !== 'open' || !item.default_option || item.type === 'approval') return;
        const answer = { option: item.default_option, text: null, by: AUTO_ACTOR, at: this.iso() };
        this.apply(item, answer, { kind: 'controller', actor: AUTO_ACTOR }, true);
        count++;
      });
    }
    return count;
  }

  /** Records an answer and lets linked tasks continue; `auto` = applied by auto-resolve (status `expired`). */
  private apply(item: InboxItem, answer: InboxAnswer, who: TaskActor, auto: boolean, via?: string): InboxItem {
    const text = answer.text;
    const shown = answerSummary(item, answer);
    // A negative answer's reason (task VM-931): into the item's thread, so whoever opens the item reads why.
    const reason = !auto && text && isNegativeOption(answer.option) ? shown : null;
    let updated =
      this.repos.inbox.update(item.id, {
        status: auto ? 'expired' : 'answered',
        answer,
        // An answer settles a controller's suggestion too (task VM-932).
        ...(item.suggestion ? { suggestion: null } : {}),
        ...(reason ? { thread: [...item.thread, { by: who.actor, text: reason, at: answer.at }] } : {}),
      }) ?? item;
    this.publish(
      'inbox.answered',
      updated,
      who.actor,
      `${item.title} → ${shown.slice(0, 200)}${auto ? ' (auto-resolved default)' : ''}${via ? ` (via ${via})` : ''}`,
    );
    const system: TaskActor = { kind: 'controller', actor: who.actor };
    const linked = item.task_ids.map((id) => this.repos.tasks.get(id)).filter((t) => t !== undefined);
    const statusBefore = new Map(linked.map((t) => [t.id, t.status]));

    if (isDesignReview(item)) {
      // A design's review (VM-218): Approve → done (dependants may start); Request changes, or a text without an
      // option → back to a design run with the feedback. Only the design itself (the first linked task) moves.
      const approve = answer.option === DESIGN_APPROVE;
      const design = linked.find((t) => t.id === item.task_ids[0]);
      const option = answer.option ?? '';
      if (isVariantsReview(item)) {
        // Variants (VM-504): Pick <name> → that variant is the design; Request changes → every variant shown goes
        // back (a text without an option too); Request changes to <name> → only that one, the others wait in review.
        const variants = reviewedVariants(item)
          .map((id) => this.repos.tasks.get(id))
          .filter((t): t is Task => t !== undefined);
        if (design && option.startsWith(VARIANT_PICK)) {
          this.opts.tasks.variantPicked(design, option.slice(VARIANT_PICK.length), text, system);
        } else {
          const one = option.startsWith(VARIANT_CHANGES) ? option.slice(VARIANT_CHANGES.length) : null;
          for (const v of variants) {
            if (one === null || v.labels.includes(`design-variant:${one}`)) {
              this.opts.tasks.designReviewed(v, false, text, system);
            }
          }
        }
      } else if (design) this.opts.tasks.designReviewed(design, approve, text, system);
      // Leaving review already resolved the item (the task service); otherwise (the design moved on) resolve it here.
      const current = this.repos.inbox.get(item.id) ?? updated;
      updated =
        current.status === 'resolved'
          ? current
          : this.resolveSilently(
              current,
              who.actor,
              option.startsWith(VARIANT_PICK)
                ? `design variant ${option.slice(VARIANT_PICK.length)} picked`
                : approve
                  ? 'design approved'
                  : 'design changes requested',
            );
    } else if (item.type === 'approval' && item.gate === null) {
      // Owner review of a verified task (task verify flow): approve → done, anything else → back to ready;
      // a text without an option too: the card's default only marks its button (VM-2496).
      const approve = answer.option === 'approve';
      for (const t of linked.filter((x) => x.status === 'verified')) {
        this.opts.tasks.act(t, approve ? 'done' : 'reject', system, text ?? undefined);
      }
      updated = this.resolveSilently(updated, who.actor, 'approval decided');
    } else if (item.type === 'notice') {
      // A notice (task VM-882): any answer means "read".
      updated = this.resolveSilently(updated, who.actor, 'notice read');
    } else if (item.type === 'proposal' && isDuplicateNotice(item)) {
      // A run cancelled a duplicate (task VM-885): Reopen puts the task back, anything else keeps it cancelled.
      const reopen = answer.option === DUPLICATE_NOTICE_REOPEN;
      if (reopen) this.opts.tasks.reopenCancelledDuplicate(item, system);
      updated = this.resolveSilently(updated, who.actor, reopen ? 'duplicate reopened' : 'duplicate stays cancelled');
    } else if (item.type === 'owner_task') {
      // An owner check of a task (task VM-113): Done → done, Failed (or anything else) → back to ready with the note.
      const ok = answer.option === 'done';
      for (const t of linked) this.opts.tasks.ownerChecked(t, item.id, ok, text, system);
      updated = this.resolveSilently(updated, who.actor, ok ? 'owner check passed' : 'owner check failed');
      // Task VM-1761: a check a controller did reaches the owner as a notice with its evidence.
      if (!auto && who.actor.startsWith('controller:') && item.project_id) {
        this.controllerCheckedNotice(item, linked, ok, text, who);
      }
    } else if (item.blocking || item.type === 'blocked') {
      const why = auto ? `auto-resolved with the default: ${shown}` : `answered: ${shown}`;
      for (const t of linked.filter((x) => x.status === 'blocked')) {
        if (!this.otherBlockers(t.id, item.id)) this.opts.tasks.act(t, 'reopen', system, why);
      }
    } else if (item.type === 'assumption') {
      updated = this.settleAssumption(updated, answer, linked, who.actor, auto);
    } else if (item.type === 'question' && item.default_option && !auto) {
      if (answer.option === item.default_option && !text) {
        // The answer confirms the assumption the agent made: nothing left to do.
        this.answerAssumptions(item, answer, linked, system, true, null);
        updated = this.resolveSilently(updated, who.actor, 'answer confirms the default');
      } else {
        // VM-1425: only a default somebody already worked with needs a revisit; an answer that arrives first is
        // simply the answer (the asking run reads it, linked tasks carry it on their assumptions).
        const used = this.defaultUsed(item, linked);
        const followUp = used
          ? this.followUp(item, linked, who.actor, () => this.revisit(item, answer, linked, system))
          : null;
        this.answerAssumptions(item, answer, linked, system, false, followUp, used);
      }
    }
    // …and a note on each linked task the answer did not move (a move already carries the text as its note).
    if (reason) {
      for (const t of linked) {
        const now = this.repos.tasks.get(t.id);
        if (now && now.status === statusBefore.get(t.id)) this.opts.tasks.answerNoted(now, item, reason, system);
      }
    }
    return this.repos.inbox.get(item.id) ?? updated;
  }

  /**
   * The owner's answer to an auto-resolved (`expired`) item: confirming the default resolves it, anything else is
   * recorded and creates a "Revisit assumption" task (the linked tasks already continued with the default).
   */
  private review(item: InboxItem, answer: InboxAnswer, who: TaskActor, via?: string): InboxItem {
    const system: TaskActor = { kind: 'controller', actor: who.actor };
    const confirms = answer.option === item.default_option && !answer.text;
    let updated = this.repos.inbox.update(item.id, { status: 'answered', answer }) ?? item;
    const shown = answerSummary(item, answer);
    this.publish(
      'inbox.answered',
      updated,
      who.actor,
      `${item.title} → ${shown.slice(0, 200)} (review${via ? `, via ${via}` : ''})`,
    );
    const linked = item.task_ids.map((id) => this.repos.tasks.get(id)).filter((t) => t !== undefined);
    if (item.type === 'assumption') {
      this.settleAssumption(updated, answer, linked, who.actor, false);
    } else if (confirms) {
      this.answerAssumptions(item, answer, linked, system, true, null);
      updated = this.resolveSilently(updated, who.actor, 'review confirms the auto-resolved default');
    } else {
      // Auto-resolved: the work continued with the default, so a different answer needs a revisit (VM-1425: unless
      // the linked work is cancelled or a revisit exists already).
      const followUp = this.followUp(item, linked, who.actor, () => this.revisit(item, answer, linked, system));
      this.answerAssumptions(item, answer, linked, system, false, followUp);
    }
    return this.repos.inbox.get(item.id) ?? updated;
  }

  /**
   * An answer to an agent decision (task VM-97): OK confirms it and resolves the item — a text with OK is a comment,
   * kept on the task's answered assumption and in the item thread (task VM-254: 'OK + note' used to file a revisit
   * chore); auto-resolve confirms it too (the item stays `expired`, reviewable). Change — or a text with no option at
   * all — creates a "Revisit assumption" task. The task's assumption is marked answered with the outcome.
   */
  private settleAssumption(
    item: InboxItem,
    answer: InboxAnswer,
    linked: readonly Task[],
    actor: string,
    auto: boolean,
  ): InboxItem {
    const system: TaskActor = { kind: 'controller', actor };
    const comment = answer.text?.trim() || null;
    const confirms = auto || (answer.option ? answer.option !== ASSUMPTION_CHANGE : !comment);
    // An agent decision was acted on as soon as it was recorded (`vibem assume`): Change always asks for a revisit,
    // unless the linked work is cancelled or a revisit exists already (VM-1425).
    const followUp = confirms
      ? null
      : this.followUp(item, linked, actor, () => this.revisitAssumption(item, answer, linked, system));
    const outcome = auto
      ? 'auto-confirmed'
      : confirms
        ? `OK by the owner${comment ? `: ${comment.replace(/\s+/g, ' ').slice(0, 500)}` : ''}`
        : `changed by the owner${answer.text ? `: ${answer.text.replace(/\s+/g, ' ').slice(0, 500)}` : ''}${
            followUp ? `; revisit in ${followUp.key}` : ''
          }`;
    const marker = assumptionMarker(item.id);
    for (const t of linked) {
      const current = this.repos.tasks.get(t.id) ?? t;
      const original = current.assumptions.find((a) => a.includes(marker));
      if (original === undefined) continue;
      const stripped = original.startsWith(ANSWERED_ASSUMPTION_PREFIX)
        ? original.slice(ANSWERED_ASSUMPTION_PREFIX.length)
        : original;
      const said = stripped.slice(0, stripped.lastIndexOf(marker)).trimEnd();
      const text = `${ANSWERED_ASSUMPTION_PREFIX}${said} ${marker} ${outcome})`;
      this.opts.tasks.answerAssumption(current, item.id, text.slice(0, TEXT_MAX), system);
    }
    if (confirms && !auto) {
      let current = this.repos.inbox.get(item.id) ?? item;
      // The comment stays readable on the item too.
      if (comment) {
        const msg = { by: actor, text: comment.slice(0, TEXT_MAX), at: this.iso() };
        current = this.repos.inbox.update(item.id, { thread: [...current.thread, msg] }) ?? current;
      }
      return this.resolveSilently(
        current,
        actor,
        comment ? 'assumption confirmed with a comment' : 'assumption confirmed',
      );
    }
    return this.repos.inbox.get(item.id) ?? item;
  }

  /** Follow-up of an agent decision the owner wants changed (task VM-97). */
  private revisitAssumption(
    item: InboxItem,
    answer: InboxAnswer,
    linked: readonly Task[],
    system: TaskActor,
  ): Task | null {
    if (!item.project_id) return null;
    return this.opts.tasks.create(
      item.project_id,
      {
        title: `Revisit assumption: ${item.title}`.slice(0, 200),
        description: [
          `The owner wants an agent's assumption changed (inbox item ${item.id}).`,
          '',
          `Assumption: ${item.context.split('\n\nTask ')[0]}`,
          '',
          `Owner: ${answer.text?.trim() || 'Change (no details given; ask the owner in the item thread or the inbox)'}`,
          linked.length ? `\nAffected tasks: ${linked.map((t) => t.key).join(', ')}` : '',
        ]
          .filter((l) => l !== '')
          .join('\n')
          .slice(0, TEXT_MAX),
        type: 'chore',
        priority: 1,
        labels: ['assumption'],
      },
      system,
    );
  }

  /**
   * Whether anybody worked with an open question's default before the owner answered (VM-1425): the asking run ended
   * without the answer (a non-blocking question does not stop it), or a linked task already left the work (review,
   * verified, done). An item that auto-resolved (`expired`) used its default by definition (see {@link review}).
   */
  private defaultUsed(item: InboxItem, linked: readonly Task[]): boolean {
    if (item.status === 'expired') return true;
    if (item.run_id) {
      const run = this.repos.runs.get(item.run_id);
      if (run && !ACTIVE_RUN_STATUSES.has(run.status)) return true;
    }
    return linked.some((t) => FINISHED_WORK.has((this.repos.tasks.get(t.id) ?? t).status));
  }

  /**
   * The revisit task of a different answer (VM-1425), at most one per item: an existing revisit of the item is reused,
   * and when every linked task is cancelled there is nothing to revisit (a note on the item says so instead).
   */
  private followUp(item: InboxItem, linked: readonly Task[], actor: string, create: () => Task | null): Task | null {
    const existing = this.existingRevisit(item);
    if (existing) return existing;
    const current = linked.map((t) => this.repos.tasks.get(t.id) ?? t);
    if (current.length > 0 && current.every((t) => t.status === 'cancelled')) {
      const keys = current.map((t) => t.key).join(', ');
      const note = `No revisit task: the linked work is cancelled (${keys}).`;
      const now = this.repos.inbox.get(item.id) ?? item;
      this.repos.inbox.update(item.id, { thread: [...now.thread, { by: actor, text: note, at: this.iso() }] });
      return null;
    }
    const task = create();
    if (task) {
      const now = this.repos.inbox.get(item.id) ?? item;
      const note = `${REVISIT_NOTE}${task.key}.`;
      this.repos.inbox.update(item.id, { thread: [...now.thread, { by: actor, text: note, at: this.iso() }] });
    }
    return task;
  }

  /** The revisit task already filed for the item: named in its thread, else found by its description (older ones). */
  private existingRevisit(item: InboxItem): Task | null {
    const now = this.repos.inbox.get(item.id) ?? item;
    for (const m of now.thread) {
      if (!m.text.startsWith(REVISIT_NOTE)) continue;
      const key = m.text.slice(REVISIT_NOTE.length).replace(/\.$/, '');
      const t = this.repos.tasks.getByKey(key);
      if (t) return t;
    }
    if (!item.project_id) return null;
    const ref = `inbox item ${item.id}`;
    return (
      this.repos.tasks
        .list(item.project_id)
        .find(
          (t) =>
            t.labels.includes('assumption') && t.title.startsWith('Revisit assumption') && t.description.includes(ref),
        ) ?? null
    );
  }

  /** Follow-up task when the owner's answer differs from the default the work continued with. */
  private revisit(item: InboxItem, answer: InboxAnswer, linked: readonly Task[], system: TaskActor): Task | null {
    if (!item.project_id) return null;
    const label = item.options.find((o) => o.key === answer.option)?.label ?? answer.option ?? '';
    return this.opts.tasks.create(
      item.project_id,
      {
        title: `Revisit assumption: ${item.title}`.slice(0, 200),
        description: [
          `The owner answered inbox item ${item.id} differently from the assumed default "${item.default_option}".`,
          '',
          `Answer: ${[label, answer.text].filter(Boolean).join(' — ')}`,
          linked.length ? `Affected tasks: ${linked.map((t) => t.key).join(', ')}` : '',
        ]
          .filter((l) => l !== '')
          .join('\n')
          .slice(0, TEXT_MAX),
        type: 'chore',
        priority: 1,
        labels: ['assumption'],
      },
      system,
    );
  }
  /**
   * Marks the assumption a non-blocking question recorded on its tasks as answered (task 313), so neither
   * `vibem task show` nor the run context lists it as open next to the owner's answer.
   */
  private answerAssumptions(
    item: InboxItem,
    answer: InboxAnswer,
    linked: readonly Task[],
    system: TaskActor,
    confirms: boolean,
    followUp: Task | null,
    used = true,
  ): void {
    const label = (key: string | null) => item.options.find((o) => o.key === key)?.label ?? key ?? '';
    const said = [answer.option ? label(answer.option) : '', answer.text ?? ''].filter(Boolean).join(' — ');
    const note = confirms
      ? 'confirms the assumption'
      : used
        ? `assumed "${label(item.default_option)}"${followUp ? `; revisit in ${followUp.key}` : ''}`
        : `answered before the default "${label(item.default_option)}" was used`;
    const text = `${ANSWERED_ASSUMPTION_PREFIX}"${said || label(item.default_option)}" for: ${item.title} (inbox ${item.id}; ${note})`;
    for (const t of linked) {
      const current = this.repos.tasks.get(t.id) ?? t;
      this.opts.tasks.answerAssumption(current, item.id, text.slice(0, TEXT_MAX), system);
    }
  }

  /** Resolves an item without (further) answer; tasks it alone blocked go back to `ready`. */
  resolve(item: InboxItem, who: TaskActor): InboxItem {
    // An `expired` (auto-resolved) item can still be resolved: the owner reviewed it and dismisses it.
    if (item.status === 'resolved') {
      throw new HttpError(409, 'invalid_transition', `cannot resolve an item that is ${item.status}`, {
        from: item.status,
      });
    }
    return this.atomic(() => {
      const updated = this.resolveSilently(item, who.actor, 'resolved');
      if ((item.blocking || item.type === 'blocked') && !this.goneProject(item)) {
        const system: TaskActor = { kind: 'controller', actor: who.actor };
        for (const id of item.task_ids) {
          const t = this.repos.tasks.get(id);
          if (t?.status === 'blocked' && !this.otherBlockers(t.id, item.id)) {
            this.opts.tasks.act(t, 'reopen', system, `inbox item resolved: ${item.title}`);
          }
        }
      }
      return this.repos.inbox.get(item.id) ?? updated;
    });
  }

  /**
   * A run takes back an open item it created (task VM-3161; `NarrowRights.withdraw` checked that it did): the item is
   * resolved with the reason in its thread and without an answer, so nothing it asked for happens. Tasks it alone
   * blocked go back to ready like on {@link resolve}, if the run holds them. Refused where the platform or the owner
   * acts on the item: a task's approval or owner check, a design review, a duplicate notice, the platform's own gates.
   */
  withdraw(item: InboxItem, reason: string, who: Extract<TaskActor, { kind: 'run' }>): InboxItem {
    const refuse = (why: string) =>
      HttpError.conflict(`this item cannot be withdrawn: ${why}`, { reason: 'not_withdrawable' });
    if (item.status !== 'open') throw refuse(`it is ${item.status}`);
    const linked = item.task_ids.map((id) => this.repos.tasks.get(id)).filter((t) => t !== undefined);
    if (item.type === 'approval') {
      const gate = item.gate;
      const requested =
        !!gate &&
        !INTERNAL_GATES.has(gate) &&
        !isDesignReview(item) &&
        this.config(item.project_id).gates.includes(gate);
      if (!requested && gate !== CONFIRM_GATE) throw refuse('the platform waits for its answer');
    }
    if (isDuplicateNotice(item)) throw refuse('it tells the owner about a cancelled task');
    if (
      linked.some((t) => t.waiting_on === item.id) ||
      (item.type === 'owner_task' && linked.some((t) => t.status === 'waiting'))
    ) {
      throw refuse('a task waits for its answer');
    }
    const blocks = item.blocking || item.type === 'blocked' ? linked.filter((t) => t.status === 'blocked') : [];
    const held = new Set(this.repos.runs.get(who.runId)?.task_ids ?? []);
    // Reopening makes a task ready: never one the run does not hold, nor untrusted content nobody approved.
    if (blocks.some((t) => !held.has(t.id) || (t.untrusted && !t.trust_approved_by))) {
      throw refuse('it blocks a task this run does not hold');
    }
    return this.atomic(() => {
      const note = { by: who.actor, text: `${WITHDRAWN_NOTE}${reason}`, at: this.iso() };
      const updated = this.repos.inbox.update(item.id, { status: 'resolved', thread: [...item.thread, note] }) ?? item;
      this.publish('inbox.resolved', updated, who.actor, `${item.title} (withdrawn by the run)`);
      const system: TaskActor = { kind: 'controller', actor: 'system' };
      for (const t of linked) {
        const text = t.assumptions.find((a) => a.includes(assumptionMarker(item.id)));
        if (text) {
          const was = text.slice(0, text.indexOf(assumptionMarker(item.id)));
          this.opts.tasks.answerAssumption(t, item.id, `${was}${assumptionMarker(item.id)} withdrawn by the run)`, who);
        }
      }
      for (const t of blocks) {
        const current = this.repos.tasks.get(t.id) ?? t;
        if (current.status === 'blocked' && !this.otherBlockers(t.id, item.id)) {
          this.opts.tasks.act(current, 'reopen', system, `inbox item withdrawn: ${item.title}`);
        }
      }
      return this.repos.inbox.get(item.id) ?? updated;
    });
  }

  /**
   * Mutes a health item's check (task VM-145): the item is resolved (when not already) and code raises no new item
   * for its `dedup_key` before `muted_until`; `minutes: 0` lifts the mute (of every item of the key).
   */
  mute(item: InboxItem, minutes: number, actor: string): InboxItem {
    if (item.type !== 'health' || !item.dedup_key) {
      throw new HttpError(400, 'validation_failed', 'only system health items with a check can be muted');
    }
    const key = item.dedup_key;
    return this.atomic(() => {
      const at = this.iso();
      if (minutes === 0) {
        for (const other of this.repos.inbox.list({ type: 'health' })) {
          if (other.id !== item.id && other.dedup_key === key && other.muted_until) {
            this.repos.inbox.update(other.id, { muted_until: null });
          }
        }
        const text = 'Unmuted: the check raises items again.';
        const updated =
          this.repos.inbox.update(item.id, {
            muted_until: null,
            thread: [...item.thread, { by: actor, text, at }],
          }) ?? item;
        this.publish('inbox.message', updated, actor, messageSummary(item.title, text), { id: item.id });
        return updated;
      }
      const until = new Date(this.now() + minutes * 60_000).toISOString();
      const text = `Muted for ${durationText(minutes * 60_000)} (until ${until}): no new item for this check before then.`;
      const wasOpen = item.status !== 'resolved';
      const updated =
        this.repos.inbox.update(item.id, {
          muted_until: until,
          ...(wasOpen ? { status: 'resolved' as const } : {}),
          thread: [...item.thread, { by: actor, text, at }],
        }) ?? item;
      if (wasOpen)
        this.publish('inbox.resolved', updated, actor, `${item.title} (muted for ${durationText(minutes * 60_000)})`);
      else this.publish('inbox.message', updated, actor, messageSummary(item.title, text), { id: item.id });
      return updated;
    });
  }

  /**
   * "Got it" (task VM-447): resolves a health item as acknowledged (`answer.option` `acknowledged`). Its check stays
   * quiet until the condition clears (`HealthItems.resolve` lifts it) and at most `HEALTH_ACK_QUIET_MINUTES`, so a
   * still-failing check does not raise a new item at once. An already resolved item is returned unchanged.
   */
  acknowledge(item: InboxItem, actor: string): InboxItem {
    if (item.type !== 'health') {
      throw new HttpError(400, 'validation_failed', 'only system health items are acknowledged ("Got it")');
    }
    if (item.status === 'resolved') return item;
    return this.atomic(() => {
      const at = this.iso();
      const quiet = new Date(this.now() + HEALTH_ACK_QUIET_MINUTES * 60_000).toISOString();
      // A longer mute the owner set stays.
      const muted_until = item.dedup_key
        ? item.muted_until && item.muted_until > quiet
          ? item.muted_until
          : quiet
        : null;
      const who = actor === 'owner' ? 'owner' : actor;
      const text = `Acknowledged by ${who}${item.dedup_key ? ': no new item for this check until it recovers (at most 24 h)' : ''}.`;
      const updated =
        this.repos.inbox.update(item.id, {
          status: 'resolved',
          answer: { option: HEALTH_ACK_OPTION, text: null, by: actor, at },
          ...(item.dedup_key ? { muted_until } : {}),
          thread: [...item.thread, { by: actor, text, at }],
        }) ?? item;
      this.publish('inbox.resolved', updated, actor, `${item.title} (acknowledged by ${who})`);
      return updated;
    });
  }

  /** "Got it" for several health items (task VM-447): all or nothing — any id that is not a health item → 400. */
  acknowledgeMany(items: InboxItem[], actor: string): InboxItem[] {
    const bad = items.filter((i) => i.type !== 'health');
    if (bad.length) {
      throw new HttpError(
        400,
        'validation_failed',
        `only system health items are acknowledged: ${bad.map((i) => i.id).join(', ')}`,
      );
    }
    return this.atomic(() => items.map((i) => this.acknowledge(i, actor)));
  }

  /**
   * The bulk route asks for `inbox.answer` only; "Got it" on a health item has capabilities of its own (VM-2350). A
   * config layer's explicit deny (or `ask`) of either refuses the item; the shipped default leaves the bulk call as is.
   */
  private checkBulkAcknowledge(grant: Grant | null, item: InboxItem): void {
    const subject = this.permissions.subjectOf(grant);
    for (const capability of ['inbox.acknowledge', 'inbox.acknowledge_many']) {
      this.permissions.overrideFor(subject, capability, item.project_id);
    }
  }

  /**
   * Bulk actions (task VM-933, `POST /inbox/bulk`): one action on many items, each applied on its own (one failure
   * does not undo the others) through the same path as the single-item call, so each item gets its own activity event;
   * one `inbox.bulk` event records the whole call with per-item outcomes. What applies to which item is `bulkStep`:
   * gated approvals and owner checks are never approved here, only resolved with a reason.
   */
  async bulk(input: InboxBulkRequest, grant: Grant | null, who: TaskActor): Promise<InboxBulkResult> {
    const reason = input.reason?.trim() ? input.reason.trim() : null;
    const dry = input.dry_run === true;
    const results: InboxBulkItemResult[] = [];
    const discuss: InboxItem[] = [];
    const projects = new Set<string | null>();
    const fail = (id: string, item: InboxItem | null, err: unknown): InboxBulkItemResult => ({
      id,
      type: item?.type ?? null,
      title: item?.title ?? null,
      outcome: 'failed',
      option: null,
      message: (err instanceof Error ? err.message : String(err)).slice(0, 500),
      code: err instanceof HttpError ? err.code : 'internal_error',
    });
    for (const id of [...new Set(input.ids)]) {
      let item: InboxItem;
      try {
        item = this.load(id, grant);
        // Body ids pass no route-level project check: a project's controller reaches only its project's items.
        const own = grant ? projectRestriction(grant) : null;
        if (own && item.project_id !== own) throw HttpError.notFound('inbox item not found');
      } catch (err) {
        results.push(fail(id, null, err));
        continue;
      }
      projects.add(item.project_id);
      const base = { id, type: item.type, title: item.title };
      const step = bulkStep(item, input.action, reason);
      if (step.outcome === 'skip') {
        results.push({ ...base, outcome: 'skipped', option: null, message: step.why, code: null });
        continue;
      }
      if (step.how === 'acknowledge') {
        try {
          this.checkBulkAcknowledge(grant, item);
        } catch (err) {
          results.push(fail(id, item, err));
          continue;
        }
      }
      if (dry) {
        results.push({ ...base, outcome: 'applied', option: step.option, message: null, code: null });
        continue;
      }
      if (step.how === 'discuss') {
        discuss.push(item);
        continue;
      }
      try {
        let done: InboxItem;
        if (step.how === 'acknowledge') done = this.acknowledge(item, who.actor);
        else if (step.how === 'answer') {
          done = this.answer(item, { option: step.option!, ...(reason ? { text: reason } : {}) }, who, 'bulk');
        } else {
          done = this.atomic(() => {
            const current = reason
              ? this.message(item, `Resolved in bulk by ${who.actor}: ${reason.slice(0, TEXT_MAX)}`, who.actor)
              : item;
            return this.resolve(current, who);
          });
        }
        results.push({ ...base, outcome: 'applied', option: step.option, message: null, code: null, item: done });
      } catch (err) {
        results.push(fail(id, item, err));
      }
    }
    const run_ids: string[] = [];
    if (discuss.length) {
      // One message per controller: the project's, or the global controller for global items (task VM-933).
      const byProject = new Map<string | null, InboxItem[]>();
      for (const i of discuss) byProject.set(i.project_id, [...(byProject.get(i.project_id) ?? []), i]);
      for (const items of byProject.values()) {
        try {
          const run_id = await this.discussMany(items, who.actor);
          if (run_id) run_ids.push(run_id);
          for (const i of items) {
            const done = this.repos.inbox.get(i.id) ?? i;
            results.push({
              id: i.id,
              type: i.type,
              title: i.title,
              outcome: 'applied',
              option: null,
              message: null,
              code: null,
              item: done,
            });
          }
        } catch (err) {
          for (const i of items) results.push(fail(i.id, i, err));
        }
      }
    }
    const order = new Map(input.ids.map((id, n) => [id, n]));
    results.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    const count = (o: InboxBulkItemResult['outcome']) => results.filter((r) => r.outcome === o).length;
    const out: InboxBulkResult = {
      action: input.action,
      dry_run: dry,
      applied: count('applied'),
      skipped: count('skipped'),
      failed: count('failed'),
      results,
      ...(input.action === 'discuss' ? { run_ids } : {}),
    };
    if (!dry && results.length) {
      this.opts.events?.publish({
        type: 'inbox.bulk',
        project_id: projects.size === 1 ? ([...projects][0] ?? null) : null,
        actor: who.actor,
        summary:
          `${INBOX_BULK_LABELS[input.action]}: ${out.applied} applied, ${out.skipped} skipped, ${out.failed} failed` +
          (reason ? ` — ${reason.slice(0, 200)}` : ''),
        data: {
          action: input.action,
          reason,
          applied: out.applied,
          skipped: out.skipped,
          failed: out.failed,
          items: results.map((r) => ({
            id: r.id,
            type: r.type,
            outcome: r.outcome,
            option: r.option,
            message: r.message,
          })),
        } as never,
      });
    }
    return out;
  }

  /**
   * "Discuss together" (task VM-933): the items of one project go to its controller in one message; each item's
   * thread records the request. Without a wired controller (or for a non-owner) the request is only noted.
   */
  private async discussMany(items: InboxItem[], actor: string): Promise<string | null> {
    const first = items[0]!;
    if (items.length === 1) return (await this.discuss(first, actor)).run_id;
    const target = first.project_id ? 'the project controller' : 'the Controller';
    const record = (text: string, announce: boolean) =>
      this.atomic(() => {
        for (const item of items) {
          const current = this.repos.inbox.get(item.id) ?? item;
          const msg = { by: actor, text, at: this.iso() };
          const updated = this.repos.inbox.update(item.id, { thread: [...current.thread, msg] }) ?? current;
          if (announce) this.publish('inbox.discuss', updated, actor, `discuss: ${item.title}`, { id: item.id });
          else
            this.publish('inbox.message', updated, actor, messageSummary(item.title, text), {
              id: item.id,
              message: msg,
            });
        }
      });
    let run_id: string | null = null;
    if (actor === 'owner' && this.opts.discussWith) {
      try {
        ({ run_id } = await this.opts.discussWith(first, discussManyMessage(items), actor));
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        record(`Discussion request failed: ${why.slice(0, 300)}`, false);
        throw err;
      }
    }
    const more = items.length - 1;
    record(`Discussion requested with ${target} (together with ${more} more item${more === 1 ? '' : 's'}).`, true);
    return run_id;
  }

  /** Appends a message to the item's thread. */
  message(item: InboxItem, text: string, actor: string): InboxItem {
    if (!text.trim()) throw new HttpError(400, 'validation_failed', 'text is required');
    return this.atomic(() => {
      const msg = { by: actor, text, at: this.iso() };
      const updated = this.repos.inbox.update(item.id, { thread: [...item.thread, msg] }) ?? item;
      this.publish('inbox.message', updated, actor, messageSummary(item.title, text), {
        id: item.id,
        message: msg,
      });
      return updated;
    });
  }

  /**
   * A message from the inbox's discuss panel (task VM-932): recorded like `message`; from the owner, on an item that is
   * being discussed (its thread holds the discussion request), it also goes to the controller, which replies with
   * `vibem inbox say`. A message the controller could not get is noted in the thread; the owner's text stays.
   */
  async say(item: InboxItem, text: string, actor: string): Promise<InboxItem> {
    const updated = this.message(item, text, actor);
    // Task VM-1761: the controller doing an owner check says it needs the owner: the check goes back to the owner.
    if (
      item.type === 'owner_task' &&
      item.handled_by &&
      actor.startsWith('controller:') &&
      NEEDS_OWNER_PREFIX.test(text)
    ) {
      return this.handBack(
        updated,
        actor,
        text
          .trim()
          .replace(NEEDS_OWNER_PREFIX, '')
          .replace(/^[\s:—-]+/, '') || 'it needs the owner',
      );
    }
    if (actor !== 'owner' || !this.opts.discussWith || !isDiscussed(item)) return updated;
    try {
      await this.opts.discussWith(updated, sayMessage(updated, text), actor);
      return this.repos.inbox.get(item.id) ?? updated;
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      return this.message(
        this.repos.inbox.get(item.id) ?? updated,
        `Not delivered to the controller: ${why.slice(0, 300)}`,
        'system',
      );
    }
  }

  /**
   * A controller's proposed answer (task VM-932): an option of the item and/or a note, shown on the card with Apply
   * (the owner answers with it) and Ignore. Replaces an earlier suggestion; noted in the thread.
   */
  suggest(item: InboxItem, input: InboxSuggestRequest, actor: string): InboxItem {
    if (item.status !== 'open') {
      throw new HttpError(409, 'invalid_transition', `cannot suggest an answer for an item that is ${item.status}`, {
        from: item.status,
      });
    }
    if (input.option !== undefined && !item.options.some((o) => o.key === input.option)) {
      throw new HttpError(400, 'validation_failed', `unknown option ${input.option.slice(0, 64)}`, {
        options: item.options.map((o) => o.key),
      });
    }
    const at = this.iso();
    const suggestion = { option: input.option ?? null, text: input.text?.trim() || null, by: actor, at };
    return this.atomic(() => {
      const msg = { by: actor, text: `Suggested answer: ${answerSummary(item, suggestion)}`, at };
      const updated = this.repos.inbox.update(item.id, { suggestion, thread: [...item.thread, msg] }) ?? item;
      this.publish('inbox.message', updated, actor, messageSummary(item.title, msg.text), {
        id: item.id,
        message: msg,
      });
      return updated;
    });
  }

  /** Ignore (task VM-932): clears the suggestion, noted in the thread. */
  dismissSuggestion(item: InboxItem, actor: string): InboxItem {
    if (!item.suggestion) return item;
    return this.atomic(() => {
      const msg = { by: actor, text: 'Suggested answer ignored.', at: this.iso() };
      const updated = this.repos.inbox.update(item.id, { suggestion: null, thread: [...item.thread, msg] }) ?? item;
      this.publish('inbox.message', updated, actor, messageSummary(item.title, msg.text), {
        id: item.id,
        message: msg,
      });
      return updated;
    });
  }

  /**
   * "Discuss" (task 79): records the request in the thread, announces `inbox.discuss` and — when the owner asks and a
   * controller is wired — sends the item to the project controller (global items: the global controller), which
   * answers it only on the owner's instruction. Returns the controller session's run id when one got the item.
   */
  async discuss(item: InboxItem, actor: string): Promise<{ run_id: string | null }> {
    const target = item.project_id ? 'the project controller' : 'the Controller';
    const record = (text: string, announce: boolean) =>
      this.atomic(() => {
        const msg = { by: actor, text, at: this.iso() };
        // Re-read: the controller queue may have added a note meanwhile (task VM-645).
        const thread = (this.repos.inbox.get(item.id) ?? item).thread;
        const updated = this.repos.inbox.update(item.id, { thread: [...thread, msg] }) ?? item;
        if (announce) this.publish('inbox.discuss', updated, actor, `discuss: ${item.title}`, { id: item.id });
        else
          this.publish('inbox.message', updated, actor, messageSummary(item.title, text), {
            id: item.id,
            message: msg,
          });
      });
    if (actor !== 'owner' || !this.opts.discussWith) {
      record(`Discussion requested with ${target}.`, true);
      return { run_id: null };
    }
    // Recorded only once the controller got it; a refusal is recorded as such (task 430).
    let run_id: string | null;
    try {
      ({ run_id } = await this.opts.discussWith(item, discussMessage(item), actor));
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      record(`Discussion request failed: ${why.slice(0, 300)}`, false);
      throw err;
    }
    record(`Discussion requested with ${target}.`, true);
    return { run_id };
  }

  /**
   * "Take this check" (task VM-460): while danger mode is on, the owner (or the danger session itself) hands an open
   * owner check to the global controller, which runs its steps on the host and answers Done/Failed with evidence.
   * Recorded in the thread once the session got it; a refusal is recorded as such.
   */
  async take(item: InboxItem, actor: string): Promise<{ run_id: string }> {
    if (item.type !== 'owner_task') {
      throw new HttpError(400, 'validation_failed', `only owner checks can be taken (this item is ${item.type})`);
    }
    if (item.status !== 'open') {
      throw new HttpError(409, 'invalid_transition', `cannot take an item that is ${item.status}`, {
        from: item.status,
      });
    }
    // `inbox.owner_checks: owner` (task VM-1761): every owner check of the project is the owner's.
    if (item.project_id && this.config(item.project_id).inbox.owner_checks === 'owner') {
      throw new HttpError(
        409,
        'conflict',
        "this project's owner checks are the owner's (inbox.owner_checks: owner): the Controller takes none",
      );
    }
    if (!dangerActive(this.config(null), 'danger_mode', this.now())) {
      throw new HttpError(
        409,
        'conflict',
        'the Controller takes owner checks only in danger mode (turn it on: vibem danger on --for 2h)',
      );
    }
    if (!this.opts.takeWith) throw new HttpError(503, 'unavailable', 'the Controller is not available');
    const note = (text: string) =>
      this.atomic(() => {
        const current = this.repos.inbox.get(item.id) ?? item;
        const msg = { by: actor, text, at: this.iso() };
        const updated = this.repos.inbox.update(item.id, { thread: [...current.thread, msg] }) ?? current;
        this.publish('inbox.message', updated, actor, messageSummary(item.title, text), { id: item.id, message: msg });
      });
    let run_id: string;
    try {
      ({ run_id } = await this.opts.takeWith(item, takeMessage(item, this.takeFacts(item)), actor));
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      note(`Take request failed: ${why.slice(0, 300)}`);
      throw err;
    }
    note(TAKEN_NOTE);
    return { run_id };
  }

  /**
   * Task VM-1761: sends an owner check marked `handled_by` a controller (classified when it was created) to that
   * controller — the project's, or the global controller for a project in the trash (`discussWith`). When no session
   * can take it, it goes back to the owner. Held for the controller's usage limit, it waits (the queue notes it); the
   * deadline sweep hands it back if nobody answers.
   */
  async sendToController(item: InboxItem): Promise<void> {
    const current = this.repos.inbox.get(item.id) ?? item;
    if (current.type !== 'owner_task' || current.status !== 'open' || !current.handled_by) return;
    if (!this.opts.discussWith) {
      this.handBack(current, 'system', 'no Controller is available on this master');
      return;
    }
    try {
      await this.opts.discussWith(current, controllerCheckMessage(current, this.takeFacts(current)), 'system');
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      this.handBack(
        this.repos.inbox.get(item.id) ?? current,
        'system',
        `the Controller could not take it (${why.slice(0, 300)})`,
      );
    }
  }

  /**
   * Task VM-1761: an owner check (or, VM-3159, a run's request) the controller was doing goes back to the owner — `handled_by` cleared, the reason in
   * its thread, announced again (`inbox.created`) so it pushes and shows in "Needs you" like any owner check.
   */
  handBack(item: InboxItem, actor: string, why: string): InboxItem {
    return this.atomic(() => {
      const current = this.repos.inbox.get(item.id) ?? item;
      if (current.status !== 'open' || !current.handled_by) return current;
      const msg = { by: actor, text: `Handed back to you by the Controller: ${why.slice(0, 500)}`, at: this.iso() };
      const updated =
        this.repos.inbox.update(item.id, { handled_by: null, handled_at: null, thread: [...current.thread, msg] }) ??
        current;
      this.publish('inbox.updated', updated, actor, `${item.title} (handed back to the owner)`);
      this.publish('inbox.created', updated, actor, updated.title);
      return updated;
    });
  }

  /** Task VM-1761: owner checks and run requests the controller left unanswered for {@link HAND_BACK_AFTER_MS} go back to the owner. */
  handBackOverdue(): number {
    const limit = this.now() - HAND_BACK_AFTER_MS;
    let count = 0;
    for (const item of this.repos.inbox.list({ status: 'open' })) {
      if (!item.handled_by || !item.handled_at || Date.parse(item.handled_at) > limit) continue;
      this.handBack(item, 'system', `no answer within ${HAND_BACK_AFTER_MS / 3_600_000} h`);
      count++;
    }
    return count;
  }

  /** The owner's notice of an owner check a controller answered (task VM-1761): the verdict and the evidence. */
  private controllerCheckedNotice(
    item: InboxItem,
    linked: readonly Task[],
    ok: boolean,
    evidence: string | null,
    who: TaskActor,
  ): void {
    const name = linked[0] ? `${linked[0].key} ${linked[0].title}` : item.title.replace(/^Owner check needed:\s*/, '');
    const verdict = ok ? 'Done' : 'Failed';
    const text = [
      `Controller did the owner check: ${name} — ${verdict}`.slice(0, 200),
      '',
      `${who.actor === GLOBAL_ACTOR ? 'The global Controller' : 'The Controller'} ran the check (inbox item ${item.id}) and answered ${verdict}${ok ? '' : ': the task went back to ready'}.`,
      '',
      '## Evidence',
      (evidence ?? '').trim() || '(none given)',
    ].join('\n');
    this.notice(
      item.project_id!,
      { text, tasks: linked.map((t) => t.id) },
      { kind: 'controller', actor: who.actor },
      {
        // The task's history has the answer already (`ownerChecked`).
        taskNotes: false,
      },
    );
  }

  /** The linked tasks and the asking run's branches of an owner check, for {@link takeMessage}. */
  private takeFacts(item: InboxItem): TakeFacts {
    const tasks = item.task_ids
      .map((id) => this.repos.tasks.get(id))
      .filter((t) => t !== undefined)
      .map((t) => ({ key: t.key, title: t.title, status: t.status }));
    const run = item.run_id ? this.repos.runs.get(item.run_id) : undefined;
    const project = item.project_id ? this.repos.projects.get(item.project_id) : undefined;
    return {
      project: project?.slug ?? null,
      tasks,
      run: run ? { id: run.id, branches: run.branches ?? {} } : null,
    };
  }

  /**
   * Closes the open (and expired) items of a project that was archived or moved to the trash (task VM-677): its own
   * items, and global health/node items it caused (a run of the project, or a check keyed by its id). Each gets a
   * system note and is resolved, so it leaves the owner's open inbox for the Archive. Linked tasks are not touched (the
   * project is frozen). Returns the number of items closed.
   */
  closeForProject(project: { id: string; name: string }, why: 'archived' | 'deleted', actor = 'system'): number {
    const note = `Closed: project ${project.name} was ${why}.`;
    let count = 0;
    for (const item of this.openItems()) {
      if (!this.causedBy(item, project.id)) continue;
      this.closeWithNote(item, actor, note, `project ${why}`);
      count++;
    }
    return count;
  }

  /**
   * Closes the open items of projects that are already gone (task VM-677): archived, in the trash, or whose row no
   * longer exists. Runs once at start, so items left open before the fix (or by a crash between the project change and
   * its event) leave the inbox. Returns the number of items closed.
   */
  sweepGoneProjects(): number {
    let count = 0;
    const seen = new Map<string, { name: string; why: 'archived' | 'deleted' } | null>();
    for (const item of this.openItems()) {
      if (!item.project_id) continue;
      let gone = seen.get(item.project_id);
      if (gone === undefined) {
        const p = this.repos.projects.get(item.project_id);
        gone = !p
          ? { name: item.project_id, why: 'deleted' }
          : p.status === 'deleted' || p.status === 'archived'
            ? { name: p.name, why: p.status }
            : null;
        seen.set(item.project_id, gone);
      }
      if (!gone) continue;
      this.closeWithNote(item, 'system', `Closed: project ${gone.name} was ${gone.why}.`, `project ${gone.why}`);
      count++;
    }
    return count;
  }

  /**
   * `archived`/`deleted` when the item's project is archived, in the trash or no longer exists (task VM-677); null for
   * global items and live projects. Answers on such items change no task and file no follow-up.
   */
  private goneProject(item: InboxItem): 'deleted' | 'archived' | null {
    if (!item.project_id) return null;
    const p = this.repos.projects.get(item.project_id);
    if (!p || p.status === 'deleted') return 'deleted';
    return p.status === 'archived' ? 'archived' : null;
  }

  private closeAnswered(
    item: InboxItem,
    answer: InboxAnswer,
    actor: string,
    gone: 'deleted' | 'archived',
    via?: string,
  ): InboxItem {
    const updated = this.repos.inbox.update(item.id, { status: 'answered', answer }) ?? item;
    this.publish(
      'inbox.answered',
      updated,
      actor,
      `${item.title} → ${answerSummary(item, answer).slice(0, 200)}${via ? ` (via ${via})` : ''}`,
    );
    return this.resolveSilently(updated, actor, `project ${gone}`);
  }

  private openItems(): InboxItem[] {
    return [...this.repos.inbox.list({ status: 'open' }), ...this.repos.inbox.list({ status: 'expired' })];
  }

  /** Whether the item belongs to the project or a global item was raised for it (its run, or a key naming it). */
  private causedBy(item: InboxItem, projectId: string): boolean {
    if (item.project_id === projectId) return true;
    if (item.project_id !== null) return false;
    if (item.dedup_key?.includes(projectId)) return true;
    return item.run_id ? this.repos.runs.get(item.run_id)?.project_id === projectId : false;
  }

  private closeWithNote(item: InboxItem, actor: string, note: string, why: string): void {
    this.atomic(() => {
      const current = this.repos.inbox.get(item.id);
      if (!current || (current.status !== 'open' && current.status !== 'expired')) return;
      const updated =
        this.repos.inbox.update(item.id, {
          status: 'resolved',
          thread: [...current.thread, { by: actor, text: note, at: this.iso() }],
        }) ?? current;
      this.publish('inbox.resolved', updated, actor, `${item.title} (${why})`);
    });
  }

  private resolveSilently(item: InboxItem, actor: string, why: string): InboxItem {
    const updated = this.repos.inbox.update(item.id, { status: 'resolved' }) ?? item;
    this.publish('inbox.resolved', updated, actor, `${item.title} (${why})`);
    return updated;
  }

  /** Whether another open blocking item (or `blocked` item) still holds the task. */
  private otherBlockers(taskId: string, exceptId: string): boolean {
    return this.repos.inbox
      .list({ status: 'open' })
      .some((i) => i.id !== exceptId && i.task_ids.includes(taskId) && (i.blocking || i.type === 'blocked'));
  }
}

/**
 * `Title: message` for activity summaries; a title that already ends in punctuation is not followed by another colon
 * ("…every month. Discussion request failed", task 461).
 */
export function messageSummary(title: string, text: string): string {
  const t = title.trimEnd();
  return `${t}${/[.!?:…]$/.test(t) ? '' : ':'} ${text.slice(0, 200)}`;
}

/** `Label: text` of an answer for activity summaries: the option's label (its key only when unknown) (task 327). */
export function answerSummary(item: Pick<InboxItem, 'options'>, answer: InboxAnswer): string {
  const label = answer.option ? (item.options.find((o) => o.key === answer.option)?.label ?? answer.option) : null;
  return [label, answer.text].filter(Boolean).join(': ');
}

/** Whether the owner asked a controller to discuss the item (its thread holds the request, task 79). */
export function isDiscussed(item: Pick<InboxItem, 'thread'>): boolean {
  return item.thread.some((m) => m.text.startsWith('Discussion requested with'));
}

/** What the controller gets when the owner writes in the discuss panel (task VM-932). */
export function sayMessage(item: Pick<InboxItem, 'id' | 'title'>, text: string): string {
  return [
    `The owner wrote on inbox item ${item.id} "${item.title}" (you are discussing it):`,
    text,
    '',
    `Reply in its thread with \`vibem inbox say ${item.id} "…"\` — the owner reads the thread in the inbox. Propose an ` +
      `answer with \`vibem inbox suggest ${item.id} <option> -m "note"\`; answer it only when the owner tells you to.`,
  ].join('\n');
}

/** The message a controller gets when the owner discusses an inbox item (task 79). */
export function discussMessage(item: InboxItem): string {
  const lines = [
    `The owner wants to discuss inbox item ${item.id} (${item.type}${item.urgency === 'urgent' ? ', urgent' : ''}${
      item.blocking ? ', blocking' : ''
    }): "${item.title}".`,
  ];
  if (item.type === 'assumption') {
    lines.push(
      '',
      'It is an agent decision (`vibem assume`): the agent made it on its own and went on. OK confirms it (a note ' +
        'with OK is kept as a comment); Change (with a text saying what instead) creates a "Revisit assumption" task.',
    );
  }
  if (item.context.trim()) lines.push('', 'Context:', item.context.trim());
  if (item.options.length) {
    lines.push('', 'Options:');
    for (const o of item.options)
      lines.push(`- ${o.key}: ${o.label}${o.key === item.default_option ? ' (default)' : ''}`);
  }
  const thread = item.thread.filter(
    (m) => !m.text.startsWith('Discussion requested with') && !m.text.startsWith('Discussion request failed'),
  );
  if (thread.length) {
    lines.push('', 'Thread so far:');
    for (const m of thread.slice(-10)) lines.push(`- ${m.by}: ${m.text.replace(/\s+/g, ' ').slice(0, 500)}`);
  }
  lines.push(
    '',
    `Help the owner decide: explain the trade-offs from the project's rules, decisions and memory. The owner reads ` +
      `this in the inbox's discuss panel: reply in the item's thread with \`vibem inbox say ${item.id} "…"\`, and ` +
      `propose an answer with \`vibem inbox suggest ${item.id} <option> -m "note"\` (the owner applies it with one ` +
      `click). Answer the item yourself only when the owner tells you to (\`vibem inbox answer ${item.id} <option>\`).`,
  );
  return lines.join('\n');
}

/** The message a controller gets when the owner discusses several items together (task VM-933). */
export function discussManyMessage(items: readonly InboxItem[]): string {
  const lines = [`The owner wants to discuss ${items.length} inbox items together:`, ''];
  for (const item of items) {
    const rec = item.recommended_option ?? item.default_option;
    const opts = item.options.map((o) => `${o.key}${o.key === rec ? '*' : ''}`).join(', ');
    lines.push(
      `- ${item.id} (${item.type}${item.urgency === 'urgent' ? ', urgent' : ''}${item.blocking ? ', blocking' : ''}): ` +
        `"${item.title}"${opts ? ` — options ${opts}` : ''}`,
    );
    const context = item.context.trim().replace(/\s+/g, ' ');
    if (context) lines.push(`  ${context.slice(0, 300)}${context.length > 300 ? '…' : ''}`);
  }
  lines.push(
    '',
    '(* = recommended or default.) Read each with `vibem inbox show <id>`. Help the owner decide them together: what ' +
      "they have in common, which can take the recommended answer and which need a closer look, from the project's " +
      'rules, decisions and memory. Reply in the threads with `vibem inbox say <id> "…"` and propose answers with ' +
      '`vibem inbox suggest <id> <option> -m "note"`; answer only when the owner tells you to.',
  );
  return lines.join('\n');
}

/** What the take message names besides the item (task VM-460). */
export interface TakeFacts {
  project: string | null;
  tasks: { key: string; title: string; status: string }[];
  run: { id: string; branches: Record<string, string> } | null;
}

/**
 * The message the global controller's danger session gets for "Take this check" (task VM-460): the owner check with
 * its steps and build, the run and its branches, and how to answer — through the skill \`owner-checks\`.
 */
export function takeMessage(item: InboxItem, facts: TakeFacts): string {
  const lines = [
    `Take this check: the owner handed you owner check ${item.id} — "${item.title}". Danger mode is on: run it ` +
      'yourself on the host and answer it with evidence. Open the skill `owner-checks` first and follow it.',
    '',
  ];
  if (facts.project) lines.push(`Project: ${facts.project}`);
  for (const t of facts.tasks) lines.push(`Task: ${t.key} ${t.title} (${t.status})`);
  if (facts.run) {
    lines.push(`Run: ${facts.run.id}`);
    const branches = Object.entries(facts.run.branches);
    if (branches.length) lines.push(`Run branches: ${branches.map(([repo, b]) => `${repo} → ${b}`).join(', ')}`);
  }
  if (item.context.trim())
    lines.push('', 'The check (steps, what the run verified, how to get this build):', item.context.trim());
  const thread = item.thread.filter((m) => m.text !== TAKEN_NOTE && !m.text.startsWith('Take request failed'));
  if (thread.length) {
    lines.push('', 'Thread so far:');
    for (const m of thread.slice(-10)) lines.push(`- ${m.by}: ${m.text.replace(/\s+/g, ' ').slice(0, 500)}`);
  }
  lines.push(
    '',
    'Then answer it — only for what you actually ran:',
    `- passed: \`vibem inbox answer ${item.id} done -m "<evidence>"\``,
    `- failed: \`vibem inbox answer ${item.id} failed -m "<evidence, the bug task you filed>"\``,
    '- evidence = the commands you ran, the key output lines, and what you did not check and why.',
    `- a step needs hardware or access only the owner has: answer nothing; \`vibem inbox say ${item.id} "needs the owner: <what and why>"\` ` +
      'and tell the owner here.',
    'Clean up afterwards (worktrees, containers, volumes, tokens, test nodes, dev back to main) and log system changes.',
  );
  return lines.join('\n');
}
