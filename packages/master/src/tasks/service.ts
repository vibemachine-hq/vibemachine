import { activeHolders, claimIds, holds, superseded, withdraw } from './claims.js';
import {
  DUPLICATES_WINDOW_MINUTES,
  DEFAULT_MAX_ATTEMPTS,
  footprintOverlap,
  hotFiles,
  learnedGlobs,
  isSideMode,
  type SideMode,
  normTaskPaths,
  taskFootprint,
  type Footprint,
  type CrossProjectRequest,
  type CrossProjectRequestResult,
  type Device,
  type GpuRequest,
  type InboxItem,
  type JsonObject,
  type Project,
  type Run,
  type RunMode,
  type RunProfile,
  runProfileSet,
  type ScheduledMode,
  type Task,
  type WaitOwnerBody,
  type TaskNote,
  type TaskAction,
  type TaskBulkOp,
  type TaskBulkResult,
  type TaskCreate,
  type TaskListQuery,
  type TaskPatch,
  type TaskPreview,
  type TaskStatus,
  type TaskType,
  STATUS_REASON_MIN,
  TASK_KEY_PATTERN,
  TASK_LOOKUP_MAX,
  TEXT_LIMITS,
  workCycle,
  effectiveRunProfile,
  runProfileKey,
  attachedDevice,
  attachedElsewhere,
  pickTestDevices,
  aboutMinutes,
  gitOrBuildIn,
  placeKey,
  runWorkIn,
  type TaskOwnerCheck,
} from '@vibem/shared';
import { cycleMoved } from './cycles.js';
import { NO_BROWSER_PREFIX } from './browser-gate.js';
import { DOCUMENTS_ONLY_PREFIX as NO_TEST_RUN_PREFIX } from './document-review.js';
import {
  DUPLICATE_NOTICE_KEEP,
  DUPLICATE_NOTICE_PREFIX,
  DUPLICATE_NOTICE_REOPEN,
  isDuplicateNotice,
} from './duplicate-notice.js';
import {
  DEFAULT_DUPLICATE_SETTINGS,
  findDuplicates,
  findRedTestDuplicates,
  RECENT_DONE_HOURS,
  RED_TEST_TYPES,
  redTestLines,
  repeatedCreate,
  type DuplicateSettings,
} from './duplicates.js';
import { projectRestriction } from '../auth/authorize.js';
import type { Grant } from '../auth/tokens.js';
import type { MasterDatabase, Repositories } from '../db/index.js';
import { OPEN_TASK_STATUSES } from '../db/repositories/tasks.js';
import { checkVersion, HttpError } from '../errors.js';
import { checkRunProfile, strictPinMet } from './run-profile.js';
import {
  describeWants,
  deviceWants,
  gpuRequestCovers,
  pickDevices,
  pickGpus,
  wantsDevices,
  type DeviceWants,
} from '../nodes/devices.js';
import { drainingProject, pauseFocus } from '../projects/pause-points.js';
import { annotate } from '../observability/context.js';
import { kindOfType, projectConfigOf, runKind, sideRoutes, sideRulesOf, type SideRoute } from '../runs/side-modes.js';
import {
  claimedByOtherTests,
  runsNamedByMerge,
  supersededMerge,
  reviewedAfterCheckout,
  testRunScope,
  unmergedDependency,
  unmergedReview,
  mergeTaskRepo,
} from './test-scope.js';
import {
  awaitingDesignReview,
  changesHandoff,
  DESIGN_APPROVE,
  DESIGN_CHANGES,
  DESIGN_GATE,
  dependencySatisfied,
  TEST_DEPENDENCY_MET,
  designFolder,
  isVariantsReview,
  reviewedVariants,
  VARIANT_CHANGES,
  VARIANT_PICK,
} from './design-review.js';
import {
  designVariants,
  isVariant,
  NOT_CHOSEN_LABEL,
  variantDescription,
  variantFolder,
  variantName,
  variantProfile,
  type DesignVariant,
} from './design-variants.js';
import { subtaskSettled } from './review-gate.js';
import type { EventBus } from '../events/bus.js';
import { PermissionService } from '../auth/permissions.js';
import { inboxRefLookup } from '../inbox/context.js';
import { refuseAnsweredAsk } from '../inbox/refs.js';
import { projectController, routedNote, routeOwnerCheck } from '../inbox/owner-check-router.js';

const ACTIVE_RUN = ['queued', 'starting', 'running', 'idle'] as const;

/** Which run profile `next` gives out (VM-1912): a key, `null` = plain tasks, or any profiled key but these. */
export type ProfileWanted = string | null | { except: ReadonlySet<string> };

/**
 * Tasks a work run started for them holds while it has not begun (queued or starting; VM-1772): `next` offers them to
 * no other run. Test, chat and controller runs and `self` are left out.
 */
function dispatchedFor(repos: Pick<Repositories, 'runs'>, projectId: string, self: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const status of ['queued', 'starting'] as const) {
    for (const r of repos.runs.list({ project_id: projectId, status })) {
      if (r.id === self || r.mode === 'test' || r.mode === 'chat' || r.mode === 'controller') continue;
      for (const id of claimIds(r)) out.add(id);
    }
  }
  return out;
}

type Repos = Pick<Repositories, 'projects' | 'tasks' | 'milestones' | 'runs' | 'inbox'> &
  Partial<
    Pick<
      Repositories,
      | 'history'
      | 'pausePoints'
      | 'config'
      | 'devices'
      | 'testDevices'
      | 'nodes'
      | 'artifacts'
      | 'taskNotes'
      | 'events'
      | 'lanes'
      | 'accounts'
    >
  >;

export interface TaskServiceOptions {
  db: Pick<MasterDatabase, 'transaction' | 'clock'> & { repos: Repos };
  events?: EventBus;
  /**
   * Placement hook for next-task selection (SPEC §4.3): whether a task's requirements can be met where the run is
   * (the run's node). Default: every task is satisfiable (placement arrives in M2/M7).
   */
  requirementsSatisfiable?: (task: Task, context: { runId?: string }) => boolean;
  /** Called after a task of a milestone changed (status, membership, delete): recompute its derived status. */
  milestoneTouched?: (milestoneId: string, actor: string) => void;
  /**
   * Parallel lanes (SPEC §17.35, task 475): dev candidates of a lane (`only`) or of the main stream (`except` = tasks
   * of the open lanes); undefined = the project has no open lanes.
   */
  laneScope?: (
    projectId: string,
    lane: string | null,
  ) =>
    | {
        only?: ReadonlySet<string>;
        except?: ReadonlySet<string>;
        /** An ordered lane (VM-863): its tasks in order; the run takes the first unfinished one. */
        ordered?: { ids: readonly string[]; policy: 'stop' | 'skip'; wait_for_merge: boolean };
      }
    | undefined;
  /**
   * The open lanes paused on merge tasks, e.g. "lane B paused on VM-628 (review; stuck: its run was lost …)" (VM-632);
   * null when none. A merge run that finds no ready merge task gets it in the reason of its `next`.
   */
  pausedLanes?: (projectId: string) => string | null;
  /**
   * Limit pacing (VM-1809): why the project's dev runs are paced (every account they may use is forecast to run out
   * before its window resets, `limits.pacing` on), else null. Dev runs then take no L task until the reset.
   */
  pacingHold?: (projectId: string) => string | null;
  /** Called after a task's status changed or it was deleted (lanes close when their task set is finished, task 474). */
  taskSettled?: (projectId: string, actor: string) => void;
  /**
   * The project's effective `require_test_verification` (SPEC §4.3, task 51; default true). Off: `review` applies the
   * verification at once — `done`, or `verified` + approval inbox item with `owner_review`.
   */
  requireTestVerification?: (projectId: string) => boolean;
  /**
   * The project's effective `review.complete_parent_on` (task VM-108; default `done`): the status every subtask must
   * reach before its parent counts as settled — and is completed automatically.
   */
  completeParentOn?: (projectId: string) => 'done' | 'review';
  /**
   * The project's enabled side modes and their task types (VM-112). Default: from the effective config when the repos
   * have it, else none (every task is dev/test work, as before side modes).
   */
  sideModes?: (projectId: string) => SideRoute[];
  /**
   * Tells an active run holding a task that the owner or a controller set the task's status (task VM-344): the steer
   * path, so the run leaves the task properly instead of being orphaned. Called after the change, fire and forget.
   */
  steerRun?: (runId: string, text: string) => void;
  /** Clock for the duplicate window (task VM-1021); default the database's clock, else `Date.now`. */
  now?: () => number;
}

/** Modes for next-task selection: the work modes and the side modes (VM-112). */
export type NextMode = ScheduledMode;

/** Who acts on a task: the owner, a controller, or a run (with its mode, SPEC §4.3 role rules). */
export type TaskActor =
  | { kind: 'owner'; actor: string }
  | { kind: 'controller'; actor: string }
  | { kind: 'run'; actor: string; runId: string; mode: RunMode };

/** Actions a run may take, by run mode (API.md footnote 1). Owner/controller: all. */
const RUN_ACTIONS: Record<'dev' | 'test', readonly TaskAction[]> = {
  dev: ['start', 'review', 'block', 'release'],
  test: ['verify', 'done', 'reject', 'release'],
};

/** The capability (`permissions.<role>`, task VM-898) behind each action. */
const ACTION_CAPABILITY: Record<TaskAction, string> = {
  start: 'tasks.start',
  review: 'tasks.review',
  block: 'tasks.review',
  verify: 'tasks.verify',
  done: 'tasks.verify',
  reject: 'tasks.verify',
  reopen: 'tasks.set_status',
  unready: 'tasks.set_status',
  cancel: 'tasks.cancel',
  release: 'tasks.release',
};

/** Task fields with a capability of their own (VM-898); the other run-locked fields stay owner/controller-only. */
const FIELD_CAPABILITY = {
  status: 'tasks.set_status',
  allow_tasks: 'tasks.allow_tasks',
  priority: 'tasks.priority',
  depends_on: 'tasks.depends_on',
} as const;

/** Source statuses each action accepts (SPEC §4.3 status machine). */
const FROM: Record<TaskAction, readonly TaskStatus[]> = {
  start: ['ready'],
  review: ['in_progress'],
  verify: ['review'],
  done: ['review', 'verified'],
  reject: ['review', 'verified'],
  block: ['backlog', 'ready', 'in_progress', 'review', 'verified', 'waiting'],
  reopen: ['backlog', 'in_progress', 'review', 'verified', 'done', 'blocked', 'waiting', 'cancelled'],
  unready: ['ready'],
  cancel: ['backlog', 'ready', 'in_progress', 'review', 'verified', 'blocked', 'waiting'],
  release: ['in_progress'],
};

/** Statuses in which a repeated review/verify by the run holding the task is answered as is (VM-1772). */
const REPEATED: Record<'review' | 'verify', readonly TaskStatus[]> = {
  review: ['review', 'verified', 'done'],
  verify: ['verified', 'done'],
};

/** What a run may cancel as a duplicate (task VM-885): work nobody has started. */
const DUPLICATE_CANCEL_FROM: readonly TaskStatus[] = ['backlog', 'ready'];

/** The notice resolves itself as "keep cancelled" after a week. */
const DUPLICATE_NOTICE_TTL_MS = 7 * 86_400_000;

const TEXT_MAX = 65_536;

/**
 * `append_description` / `append_acceptance` (VM-1769) as the whole new field, from the task as stored now: the
 * description gets the text after a blank line, the acceptance the criteria at its end. Each refuses the field it
 * appends to in the same patch, and a description that would grow past the body limit.
 */
export function withAppends(task: Pick<Task, 'description' | 'acceptance'>, patch: TaskPatch): TaskPatch {
  if (patch.append_description === undefined && patch.append_acceptance === undefined) return patch;
  const { append_description: text, append_acceptance: criteria, ...rest } = patch;
  const out: TaskPatch = { ...rest };
  if (text !== undefined) {
    if (patch.description !== undefined) {
      throw HttpError.badRequest('give description or append_description, not both', { field: 'append_description' });
    }
    const before = (task.description ?? '').replace(/\s+$/, '');
    const description = before ? `${before}\n\n${text.trim()}` : text.trim();
    if (description.length > TEXT_LIMITS.body) {
      throw HttpError.badRequest(
        `the description would grow to ${description.length} characters (at most ${TEXT_LIMITS.body})`,
        { field: 'append_description' },
      );
    }
    out.description = description;
  }
  if (criteria !== undefined) {
    if (patch.acceptance !== undefined) {
      throw HttpError.badRequest('give acceptance or append_acceptance, not both', { field: 'append_acceptance' });
    }
    out.acceptance = [...(task.acceptance ?? []), ...criteria.map((c) => c.trim())];
  }
  return out;
}

/** Side routes per config layers (VM-319), keyed by the global and project overrides as JSON. */
const SIDE_ROUTES = new Map<string, SideRoute[]>();

/** Ranked next-task candidates read per query (VM-319). */
const CANDIDATE_PAGE = 64;

/** Statuses a task may leave to wait for an owner check (task VM-113). */
const OWNER_WAIT_FROM: readonly TaskStatus[] = ['in_progress', 'review'];

/** Statuses a calling task may leave to wait on a cross-project request. */
const REQUEST_WAIT_FROM: readonly TaskStatus[] = ['backlog', 'ready', 'in_progress'];

/** A project in the trash is frozen; the route guard sees only the project of the path (VM-2360). */
function refuseTrashed(project: Pick<Project, 'slug' | 'status'> | undefined): void {
  if (project?.status !== 'deleted') return;
  throw HttpError.conflict(`project ${project.slug} is in the trash; restore it first`, { reason: 'project_deleted' });
}

/** Owners and controllers may also close a task from any open status. */
const OWNER_DONE_FROM: readonly TaskStatus[] = [
  'backlog',
  'ready',
  'in_progress',
  'review',
  'verified',
  'blocked',
  'waiting',
];

type ParsedCreate = TaskCreate & { title: string };

/** Actions refused while a task has open subtasks (task VM-108): a parent is a container, not work of its own. */
const CONTAINER_REFUSED: readonly TaskAction[] = ['review', 'verify', 'done'];

/** Who completes a parent whose subtasks are all settled (task VM-108). */
const SYSTEM: TaskActor = { kind: 'controller', actor: 'system' };

/** Controller actors that act on their own, not for the owner (the system, inbox auto-answers): they approve nothing. */
const MACHINE_ACTORS: ReadonlySet<string> = new Set(['system', 'auto']);

/** Who may approve an untrusted task for work (VM-844): the owner or a controller, never a run or the system. */
export function canApproveUntrusted(who: TaskActor): boolean {
  return who.kind === 'owner' || (who.kind === 'controller' && !MACHINE_ACTORS.has(who.actor));
}

/** Whether a restored version may set the `untrusted` mark to `value`: anyone puts it on, who may approve takes it off. */
export function mayRestoreMark(value: unknown, who: TaskActor): boolean {
  return value === true || canApproveUntrusted(who);
}

/** Statuses an untrusted task reaches only with an approval (VM-844): from there a run works on it. */
const TRUST_GATED: readonly TaskStatus[] = ['ready', 'in_progress', 'review', 'verified'];

/**
 * Fields only the owner or a controller may change on an existing task (task 126): they gate the owner review, the
 * attempt budget, which kind of run picks the task and what it costs. A run changing them gets 403.
 */
const RUN_LOCKED_FIELDS = [
  'owner_review',
  'max_attempts',
  'mode',
  'model_override',
  // Which account and model run a task (VM-1910) costs the owner's limits: never a run's choice.
  'run_profile',
  'requirements',
  // A run files a task with it (VM-225) but never widens an existing task's permissions.
  'allow_tasks',
  // Owner/controller only (task VM-344): a run moves status through its actions and never re-labels a task's origin.
  // `reason` is open (task VM-854): without `status` it is only a note on a field edit.
  'status',
  'source',
  // Untrusted external content (VM-844): only the owner or a controller marks or clears it.
  'untrusted',
  'attempts',
] as const;

/**
 * Tasks (SPEC §4.3): CRUD with dependency/parent/milestone validation, the status machine with role rules,
 * attempts → blocked, handoff, assumptions, bulk operations. Every change is a `task.*` event.
 */
/** Fields of an older version to write back; the status moves through the actions instead. */
export type TaskRestore = Omit<Parameters<Repositories['tasks']['update']>[1], 'status'>;

/** Statuses in which a task waits for nothing any more. */
const CLOSED: ReadonlySet<TaskStatus> = new Set(['done', 'cancelled']);

/** Links tasks are about to get, by task id. */
export type PlannedLinks = ReadonlyMap<string, Pick<Task, 'depends_on' | 'parent_id'>>;

export class TaskService {
  constructor(private readonly opts: TaskServiceOptions) {}

  private permissionService: PermissionService | undefined;

  /** `permissions.<role>` (task VM-898); undefined without a config repository (unit fixtures). */
  private get permissions(): PermissionService | undefined {
    const { config } = this.repos;
    if (!config) return undefined;
    return (this.permissionService ??= new PermissionService({ ...this.repos, config }, () => this.now()));
  }

  /**
   * Whether the actor may use `capability` on a task of `projectId`: a config layer's explicit allow → true, its deny →
   * 403, else `legacy` (the rule before VM-898, equal to the shipped default).
   */
  private permitted(who: TaskActor, capability: string, projectId: string, legacy: boolean): boolean {
    return this.permissions?.check(who.actor, capability, projectId, () => legacy) ?? legacy;
  }

  /** Whether a config layer explicitly allows `capability` to the actor (never throws). */
  private granted(who: TaskActor, capability: string, projectId: string): boolean {
    const p = this.permissions;
    return p?.override(p.subjectOfActor(who.actor), capability, projectId)?.allowed === true;
  }

  private get repos(): Repos {
    return this.opts.db.repos;
  }

  /** A state change and its events in one transaction; events reach listeners after the commit (SPEC §17.3). */
  private atomic<T>(fn: () => T): T {
    return this.opts.events
      ? this.opts.events.atomic(() => this.opts.db.transaction(fn))
      : this.opts.db.transaction(fn);
  }

  /**
   * Several reads and state changes as one transaction (VM-1895: the atomic take chooses and starts a task in one
   * step); events reach listeners after the commit.
   */
  claimAtomically<T>(fn: () => T): T {
    return this.atomic(fn);
  }

  /** Maps a request grant to a task actor (run tokens carry their run's mode). */
  actorFor(grant: Grant | null, actor: string): TaskActor {
    if (grant?.kind === 'run') {
      const run = this.repos.runs.get(grant.run);
      if (!run) throw new HttpError(403, 'forbidden', 'run not found');
      return { kind: 'run', actor, runId: run.id, mode: run.mode };
    }
    if (grant?.kind === 'controller') return { kind: 'controller', actor };
    return { kind: 'owner', actor };
  }

  list(
    projectId: string,
    query: Pick<TaskListQuery, 'status' | 'source' | 'mode' | 'milestone' | 'label' | 'q'>,
  ): Task[] {
    let milestoneId: string | undefined;
    if (query.milestone) {
      const m = this.repos.milestones
        .list(projectId)
        .find((x) => x.id === query.milestone || x.key === query.milestone);
      if (!m) return [];
      milestoneId = m.id;
    }
    let items = this.repos.tasks.list(projectId, {
      ...(query.status ? { status: query.status } : {}),
      ...(query.mode ? { mode: query.mode } : {}),
      ...(milestoneId ? { milestone_id: milestoneId } : {}),
      ...(query.source ? { source: query.source } : {}),
    });
    if (query.label) items = items.filter((t) => t.labels.includes(query.label as string));
    if (query.q) {
      const q = query.q.toLowerCase();
      items = items.filter(
        (t) =>
          t.key.toLowerCase() === q || t.title.toLowerCase().includes(q) || t.description.toLowerCase().includes(q),
      );
    }
    return items;
  }

  /**
   * One page of {@link list} without the in-memory filters (`label`, `q`, generic `filter[…]`): key order, the
   * tasks after key number `afterSeq` (task 295). `limit + 1` rows tell whether there is a next page.
   */
  page(
    projectId: string,
    query: Pick<TaskListQuery, 'status' | 'source' | 'mode' | 'milestone'>,
    afterSeq: number | undefined,
    limit: number,
  ): Task[] {
    let milestoneId: string | undefined;
    if (query.milestone) {
      const m = this.repos.milestones
        .list(projectId)
        .find((x) => x.id === query.milestone || x.key === query.milestone);
      if (!m) return [];
      milestoneId = m.id;
    }
    return this.repos.tasks.page(
      projectId,
      {
        ...(query.status ? { status: query.status } : {}),
        ...(query.mode ? { mode: query.mode } : {}),
        ...(milestoneId ? { milestone_id: milestoneId } : {}),
        ...(query.source ? { source: query.source } : {}),
      },
      afterSeq,
      limit,
    );
  }

  /**
   * Next-task selection (SPEC §4.3): candidates are actionable for the mode — dev: `ready` tasks of any mode (VM-495);
   * test: `review` tasks to verify only (any mode and type, merge tasks too; never `ready` work, VM-467); merge:
   * `ready` merge tasks — with every dependency `done` (dev/test: `done` or `review` with its work merged, task 532 and
   * VM-923; missing dependencies block) and requirements satisfiable.
   * Ready merge tasks only go to merge runs; a merge task in review is verified by a test run like any other. Order: priority, milestone order (tasks without a milestone last), `source=owner` first, age, key.
   * `answers` are the answered (not yet resolved) inbox items linked to the task.
   */
  next(
    projectId: string,
    mode: NextMode,
    context: {
      runId?: string;
      /** Dev selection for a lane (ULID) or the main stream (null); default: the run's lane, else unscoped. */
      lane?: string | null;
      /** Without a task, say why (`reason`, VM-505): `tasks/next`, the lane view. Costs a pass over the project's tasks. */
      explain?: boolean;
      /** false: leave `answers` empty, the caller only asks for the task (mode choice, VM-3081). */
      answers?: boolean;
      /**
       * Only tasks that require devices or GPUs (VM-502): the scheduler starts a run with such a task, since a run gets
       * hardware only for the tasks it was started for.
       */
      hardware?: boolean;
      /**
       * Dev work of one run profile (VM-1912, `runProfileKey`): `null` = plain tasks only; `{except}` = tasks with a
       * profile whose key is not in the set (the scheduler's dedicated runs). Default: a dev run's own
       * `stamps.run_profile`; a stream asked for without a run (`lane` given), that stream's (the lane's profile, the
       * main stream plain); else every task.
       */
      profile?: ProfileWanted;
    } = {},
  ): { task: Task | null; answers: InboxItem[]; reason?: string; skipped?: { key: string; reason: string }[] } {
    // A test run takes its task atomically (task VM-333): the choice and the claim are one transaction, so two
    // parallel test sessions asking at once never get the same review task.
    if (mode === 'test' && context.runId) return this.opts.db.transaction(() => this.select(projectId, mode, context));
    return this.select(projectId, mode, context);
  }

  /**
   * How many tasks `next` could still give a test run (task VM-511): its own unfinished ones plus the review tasks it
   * may take — counted, not claimed. The end-of-run guard asks it before a test run's summary.
   */
  testBacklog(projectId: string, runId: string): number {
    return this.select(projectId, 'test', { runId, count: true }).count ?? 0;
  }

  /**
   * How many review tasks a new test run could take now (VM-1540): counted like {@link next} without a run, so tasks
   * behind a held merge, an unmerged branch or a pending dependency do not count.
   */
  testableCount(projectId: string): number {
    return this.select(projectId, 'test', { count: true }).count ?? 0;
  }

  /** Whether a ready node has every wanted device usable and free for the project's runs (VM-2). */
  private devicesAvailable(projectId: string, wants: DeviceWants): boolean {
    const { devices, nodes } = this.repos;
    // Devices on the network alone need no certain node.
    const net = this.testDevices(projectId, wants, []);
    if (!net.short && !net.rest.length && net.picked.every((d) => attachedDevice(d) === null)) return true;
    if (!devices || !nodes) return false;
    return nodes.list().some((n) => {
      if (n.status !== 'ready') return false;
      const own = devices.list(n.id);
      const { short, picked, rest } = this.testDevices(projectId, wants, own);
      return (
        !short &&
        !attachedElsewhere(picked, own) &&
        'picked' in pickDevices(own, rest, projectId, null, (id) => this.runActive(id))
      );
    });
  }

  private runActive(runId: string): boolean {
    const run = this.repos.runs.get(runId);
    return !!run && (ACTIVE_RUN as readonly string[]).includes(run.status);
  }

  /** The wanted test devices (VM-3120), on a node with `nodeDevices`, and why the first is not to be had now. */
  private testDevices(projectId: string, { labels, match }: DeviceWants, nodeDevices?: readonly Device[]) {
    const all = this.repos.testDevices?.list() ?? [];
    return pickTestDevices(all, labels, projectId, null, (id) => this.runActive(id), this.now(), {
      match,
      ...(nodeDevices ? { nodeDevices } : {}),
    });
  }

  /** Whether a ready node has the GPUs of `req` usable and free for the project's runs (task VM-435). */
  private gpusAvailable(projectId: string, req: GpuRequest): boolean {
    const { devices, nodes } = this.repos;
    if (!devices || !nodes) return false;
    const active = (runId: string) => {
      const run = this.repos.runs.get(runId);
      return !!run && (ACTIVE_RUN as readonly string[]).includes(run.status);
    };
    return nodes
      .list()
      .some((n) => n.status === 'ready' && 'picked' in pickGpus(devices.list(n.id), req, projectId, null, active));
  }

  private select(
    projectId: string,
    mode: NextMode,
    context: {
      runId?: string;
      lane?: string | null;
      explain?: boolean;
      answers?: boolean;
      count?: boolean;
      hardware?: boolean;
      profile?: ProfileWanted;
    },
  ): {
    task: Task | null;
    answers: InboxItem[];
    reason?: string;
    count?: number;
    /** With `explain`: every skipped candidate and its first blocker (VM-2175: run mode lists the review tasks). */
    skipped?: { key: string; reason: string }[];
  } {
    const repos = this.repos;
    // A dependency in `review` already unblocks dev and test work (task 532) once its work is on the merge branch
    // (VM-923: not while its run is still active, nor while its conflicting branch waits for a merge task), so the next
    // task builds on it and one test run verifies both. Merge tasks still wait for `done`.
    // A cancelled dependency no longer holds a review task's test (VM-2175: VM-2168 waited 22 h for a cancelled one).
    const satisfied: ReadonlySet<string> =
      mode === 'merge' ? new Set(['done']) : mode === 'test' ? TEST_DEPENDENCY_MET : new Set(['done', 'review']);
    // Review tasks whose work is not merged yet (VM-529), computed once and only when needed. This run's own tasks are
    // not among them: its branch already has their work.
    let unmergedMap: Map<string, string> | null = null;
    const unmergedNow = () => (unmergedMap ??= unmergedReview(repos, projectId, Date.now(), context.runId));
    // Why a dependency is not met (null = met). A design dependency counts only once approved (VM-218); a cancelled
    // merge task another merge of the same branch replaced counts as merged (VM-661).
    const depBlocker = (dep: Task | undefined): string | null => {
      if (supersededMerge(repos, dep)) return null;
      if (!dependencySatisfied(dep, satisfied)) return dep ? dep.status : 'missing';
      if (mode === 'merge' || !dep) return null;
      const why = unmergedDependency(repos, dep, unmergedNow());
      return why ? `review, waiting for its merge: ${why}` : null;
    };
    const depOk = (dep: Task | undefined) => depBlocker(dep) === null;
    const depsDone = (t: Task) => t.depends_on.every((id) => depOk(repos.tasks.get(id)));
    const placeable = this.opts.requirementsSatisfiable ?? (() => true);
    // Device tasks (VM-2) wait for their device: a run gets devices only for the tasks it was started for (dispatch
    // passes them into its container), so a run never picks one up later; anyone else (mode choice, the scheduler, the
    // owner's `vibem next`) sees one only while a ready node can give it every device it requires.
    const devicesReady = (t: Task) => {
      const wants = deviceWants(t);
      return !wantsDevices(wants) || (!context.runId && this.devicesAvailable(t.project_id, wants));
    };
    // GPU tasks (VM-435) likewise: a run has only the GPUs it was started with (`run.resources.gpu`), so it takes a
    // GPU task only when those cover the task's request; anyone else sees one only while a ready node can give it.
    const gpusReady = (t: Task) => {
      const req = t.requirements?.gpu;
      if (!req) return true;
      if (!context.runId) return this.gpusAvailable(t.project_id, req);
      return gpuRequestCovers(repos.runs.get(context.runId)?.resources?.gpu, req);
    };
    let found: Task | null = null;
    // `count` (VM-511): every actionable task is counted instead of returning the first; nothing is claimed.
    let count = 0;
    const seen = new Set<string>();
    // A run's own unfinished task comes first (task 301): a `--task` run, or the task it already started.
    const run = context.runId ? repos.runs.get(context.runId) : undefined;
    // A test run's own task is one still in `review` (VM-655): one it rejected is `ready` dev work again, never its own
    // (VM-467: test runs take no ready work), or every `next` after a reject would hand it back.
    const ownStatuses: readonly string[] = mode === 'test' ? ['review'] : ['ready', 'in_progress'];
    // Research and design tasks are dev work of their own kind (VM-1839): a dev run takes only its kind's tasks (its
    // first task's; any while it holds none), a research/design run recorded before VM-1839 only its mode's types.
    const routes = this.sideModesOf(projectId);
    const side = routes.find((r) => r.mode === mode);
    const kind = mode === 'dev' && run?.mode === 'dev' ? runKind(routes, run, (id) => repos.tasks.get(id)?.type) : null;
    const kindTypes = kind && kind !== 'dev' ? (routes.find((r) => r.mode === kind)?.types ?? [kind]) : null;
    const routed = (t: Task) =>
      side
        ? (side.types as readonly string[]).includes(t.type)
        : ((mode === 'merge') === (t.type === 'merge') &&
            (kind === null || (kindOfType(routes, t.type) ?? 'dev') === kind)) ||
          (mode === 'test' && t.status === 'review');
    // Review tasks whose work is not on the merge branch yet (VM-529) are no test run's — not even its own ones.
    const unmerged = mode === 'test' ? unmergedNow() : null;
    // A design waiting for its review item (VM-218) is the reviewer's, not a test run's.
    const designReview = mode === 'test' ? awaitingDesignReview(repos, projectId) : null;
    // A task the run was given is its own whatever its kind (VM-1773): a research run holding a chore takes it. Only
    // merge work stays apart: merge tasks go to merge runs, never dev work to them.
    const ownRouted = (t: Task) => mode === 'test' || (mode === 'merge') === (t.type === 'merge');
    // Even its own tasks must be in a parallel test session's checkout (VM-2021).
    const testScope = mode === 'test' ? testRunScope(repos, run) : null;
    for (const id of run ? claimIds(run) : []) {
      const t = repos.tasks.get(id);
      if (
        t &&
        t.project_id === projectId &&
        ownStatuses.includes(t.status) &&
        ownRouted(t) &&
        holds(repos, run, t) &&
        (!testScope || testScope(t)) &&
        !unmerged?.has(t.id) &&
        !designReview?.has(t.id) &&
        depsDone(t) &&
        this.openSubtasks(t).length === 0
      ) {
        if (context.count) {
          count++;
          seen.add(t.id);
          continue;
        }
        found = t;
        break;
      }
    }
    // Lanes split dev work (task 475): a lane run picks from its lane, a main-stream dev run skips the lanes' tasks.
    const lane = context.lane !== undefined ? context.lane : run && run.mode === 'dev' ? run.lane_id : undefined;
    const scope = mode === 'dev' && lane !== undefined ? this.opts.laneScope?.(projectId, lane) : undefined;
    // A focused pause point (task VM-95) gives out only its tasks (and its allowlist) while it is pending; a draining
    // project (pause after cycle, VM-945) gives dev and side-mode runs nothing new.
    const focus = pauseFocus(repos, projectId, mode);
    const inScope = (id: string) =>
      (!focus || focus.has(id)) && (!scope || (scope.only ? scope.only.has(id) : !scope.except?.has(id)));

    // Design variants (VM-504): a variant subtask goes only to the run started for it (its own task, above); a design
    // that still has to be split into variants waits for the scheduler to split it.
    // Dev runs take design tasks too (VM-1839); the config is resolved only once a design task is looked at.
    let variantsCfg: ReturnType<TaskService['variantConfig']> | undefined;
    const variantsOf = () => (variantsCfg === undefined ? (variantsCfg = this.variantConfig(projectId)) : variantsCfg);
    const variantHeld = (t: Task) => {
      if (isVariant(t)) return true;
      if (mode !== 'design' && !(mode === 'dev' && kindOfType(routes, t.type) === 'design')) return false;
      const cfg = variantsOf();
      return cfg !== null && this.repos.tasks.children(t.id).length === 0 && designVariants(cfg, t).length > 0;
    };
    // A merge run reads only the branches that existed at its setup (VM-237): a merge task filed after it was queued is
    // the next merge run's, which the scheduler starts once this one ends (VM-787).
    const mergeCutoff = mode === 'merge' && run?.mode === 'merge' ? run.created_at : null;
    const filedLater = (t: Task) => mergeCutoff !== null && t.created_at > mergeCutoff;
    // Exclusive claims (VM-333, VM-1772): a review task another active test session holds is not offered to a test run
    // (whatever workflow.max_merge_test_runs says: a test run beside a gate run or a run started by hand counts too),
    // nor a ready task to another run while a run started for it has not begun.
    const testClaims = mode === 'test' && run?.mode === 'test';
    const claimed = testClaims
      ? claimedByOtherTests(repos, projectId, run.id)
      : mode !== 'test'
        ? dispatchedFor(repos, projectId, run?.id)
        : null;
    // Candidates come ranked from the database (task 295); only those looked at are loaded, a page at a time
    // (VM-319: ranking thousands of ready tasks for the first one cost most of a `tasks/next`). A count reads them all.
    const routing = side
      ? { types: side.types }
      : kindTypes
        ? { types: kindTypes }
        : kind === 'dev'
          ? { exclude: routes.flatMap((r) => r.types as readonly string[]) }
          : {};
    function* candidates(): Generator<string> {
      if (context.count) {
        yield* repos.tasks.nextCandidateIds(projectId, mode, routing);
        return;
      }
      for (let offset = 0; ; offset += CANDIDATE_PAGE) {
        const page = repos.tasks.nextCandidateIds(projectId, mode, routing, { limit: CANDIDATE_PAGE, offset });
        yield* page;
        if (page.length < CANDIDATE_PAGE) return;
      }
    }
    // Automatic parallelism (VM-1644, proposal VM-1592 §4.2): with `workflow.max_dev_runs` > 1 a main-stream dev run (and
    // the scheduler asking for the main stream) skips tasks linked to or overlapping a task in progress in another run.
    const parallel =
      mode === 'dev' &&
      (run ? run.mode === 'dev' && run.lane_id === null : context.lane === null) &&
      this.devRuns(projectId) > 1
        ? this.parallelGuard(projectId, run?.id ?? null)
        : null;
    // Run profiles (VM-1912): a dev run takes only tasks of its own profile, so one run never mixes them.
    const profileLane = mode === 'dev' && lane ? (repos.lanes?.get(lane) ?? null) : null;
    const wantProfile: ProfileWanted | undefined =
      mode !== 'dev'
        ? undefined
        : context.profile !== undefined
          ? context.profile
          : run?.mode === 'dev'
            ? (run.stamps?.run_profile ?? null)
            : !run && context.lane !== undefined
              ? runProfileKey(profileLane?.run_profile)
              : undefined;
    const profileOf = (t: Task) => runProfileKey(effectiveRunProfile(t, profileLane));
    // A strict pin (no allow_fallback) needs the run's actual account and model too (VM-1960).
    const pinRun = run?.mode === 'dev' && context.profile === undefined ? run : null;
    const profileOk = (t: Task) => {
      if (wantProfile === undefined) return true;
      const key = profileOf(t);
      const same =
        wantProfile !== null && typeof wantProfile === 'object'
          ? key !== null && !wantProfile.except.has(key)
          : key === wantProfile;
      return same && (!pinRun || strictPinMet(effectiveRunProfile(t, profileLane), pinRun, repos.accounts));
    };
    // Limit pacing (VM-1809): near an account window's limit an L task waits for the reset (asked once per select).
    let pacedBy: string | null | undefined;
    const pacing = () => (pacedBy === undefined ? (pacedBy = this.opts.pacingHold?.(projectId) ?? null) : pacedBy);
    const pacedOut = (t: Task) => mode === 'dev' && t.size === 'L' && pacing() !== null;
    // A parent with open subtasks is a container (task VM-108): its subtasks are the work, it completes with them.
    const actionable = (t: Task) =>
      !run?.stamps.withdrawn_task_ids?.includes(t.id) &&
      !pacedOut(t) &&
      profileOk(t) &&
      (!testScope || testScope(t)) &&
      !filedLater(t) &&
      !variantHeld(t) &&
      !claimed?.has(t.id) &&
      !unmerged?.has(t.id) &&
      !designReview?.has(t.id) &&
      depsDone(t) &&
      this.openSubtasks(t).length === 0 &&
      (!context.hardware || wantsDevices(deviceWants(t)) || !!t.requirements?.gpu) &&
      devicesReady(t) &&
      gpusReady(t) &&
      placeable(t, context) &&
      (!parallel || parallel(t) === null);
    // Why a candidate is not actionable (VM-505): its first blocker.
    const blockedBy = (t: Task): string | null => {
      if (run?.stamps.withdrawn_task_ids?.includes(t.id)) return `${t.key} was handed back by this run`;
      if (pacedOut(t)) return `${t.key} (size L) waits for the window's reset: ${pacing()}`;
      if (!profileOk(t)) {
        const key = profileOf(t);
        if (pinRun && key !== null && key === wantProfile) {
          return `${t.key} runs only on its pinned account (no allow_fallback): this run fell back to another one`;
        }
        return key === null
          ? `${t.key} has no run profile: a plain run takes it`
          : `${t.key} has its own run profile (${key}): only a run started with it takes it — the scheduler starts one`;
      }
      if (testScope && !testScope(t))
        return `${t.key} waits for the next test pass (it reached review or was merged after this session started, or its run had not ended then)`;
      if (filedLater(t)) return `${t.key} was filed after this merge run started: the next merge run takes it`;
      if (variantHeld(t)) {
        return isVariant(t)
          ? `${t.key} is a design variant: only the run started for it takes it`
          : `${t.key} is drawn in variants: the scheduler splits it into one subtask per variant`;
      }
      if (claimed?.has(t.id)) {
        return testClaims ? `${t.key} is held by another test session` : `${t.key} is held by a run started for it`;
      }
      if (designReview?.has(t.id)) return `${t.key} is a design waiting for its review item`;
      const why = unmerged?.get(t.id);
      if (why) return `${t.key} is not merged yet: ${why}`;
      const deps = t.depends_on
        .map((id) => repos.tasks.get(id))
        .map((d) => ({ d, why: depBlocker(d) }))
        .filter((x) => x.why !== null);
      if (deps.length) {
        return `${t.key} waits for ${deps.map((x) => (x.d ? `${x.d.key} (${x.why})` : 'a missing task')).join(', ')}`;
      }
      const subs = this.openSubtasks(t);
      if (subs.length) {
        return `${t.key} has open subtasks ${subs.map((c) => `${c.key} (${c.status}${outside(c)})`).join(', ')}`;
      }
      if (!devicesReady(t)) {
        const wants = deviceWants(t);
        const { short } = this.testDevices(t.project_id, wants);
        if (short) return `${t.key} waits for device ${short.label}: ${short.why}`;
        return `${t.key} needs devices ${describeWants(wants)} (none free on a ready node)`;
      }
      if (!gpusReady(t)) return `${t.key} needs GPUs no ready node can give now`;
      if (!placeable(t, context)) return `${t.key}: no node meets its requirements`;
      return parallel?.(t) ?? null;
    };
    const outside = (c: Task) => (scope && !inScope(c.id) ? (scope.only ? ', outside the lane' : ', in a lane') : '');
    // An ordered lane (VM-863) walks its list instead of the ranked candidates: the first task not finished (nor in
    // review, unless `wait_for_merge` holds the lane until its branch is merged) is the one to take; one that cannot be
    // taken stops the lane (`stop`) or is passed over (`skip`).
    const ordered = scope?.ordered;
    let orderedReason: string | null = null;
    if (ordered && !found) {
      const candidateIds = new Set(repos.tasks.nextCandidateIds(projectId, mode, routing));
      const merging = ordered.wait_for_merge ? unmergedReview(repos, projectId, Date.now()) : null;
      const held: string[] = [];
      for (const id of ordered.ids) {
        if (!inScope(id)) continue;
        const t = repos.tasks.get(id);
        // Merge tasks are merge runs', never the lane's dev work.
        if (!t || ['done', 'cancelled', 'verified'].includes(t.status) || t.type === 'merge') continue;
        if (this.openSubtasks(t).length > 0) continue; // a container: its subtasks follow it in the order
        if (t.status === 'review') {
          const why = merging?.get(t.id);
          if (!why) continue;
          // The lane waits for the merge whatever the policy: the next task builds on this one's branch.
          held.push(`${t.key} is in review and not merged yet (wait_for_merge): ${why}`);
          break;
        }
        if (candidateIds.has(t.id) && actionable(t)) {
          if (context.count) {
            if (!seen.has(t.id)) count++;
            if (ordered.policy === 'stop') break;
            continue;
          }
          found = t;
          break;
        }
        // A task of another kind than the run's (VM-1839) keeps its place in the order: the lane's next run takes it.
        const otherKind = t.status === 'ready' && !routed(t);
        held.push(
          otherKind
            ? `${t.key} is ${kindOfType(routes, t.type) ?? 'dev'} work and this run does ${kind} work: another run of the lane takes it`
            : candidateIds.has(t.id)
              ? (blockedBy(t) ?? `${t.key} cannot be taken now`)
              : `${t.key} is ${t.status}`,
        );
        if (ordered.policy === 'stop') break;
      }
      if (!found && context.explain) {
        const policy = ordered.policy === 'stop' ? 'policy stop: the lane waits for it' : 'policy skip';
        orderedReason =
          held.length > 0
            ? `no actionable dev task in this ordered lane (${policy}): ${held.slice(0, 5).join('; ')}${held.length > 5 ? `; ${held.length - 5} more` : ''}`
            : 'no ready dev task in this ordered lane: every task of its list is finished or in review';
      }
    }
    for (const id of found || ordered ? [] : candidates()) {
      if (!inScope(id)) continue;
      const t = repos.tasks.get(id);
      if (t && actionable(t)) {
        if (context.count) {
          if (!seen.has(t.id)) count++;
          continue;
        }
        found = t;
        break;
      }
    }
    if (context.count) return { task: null, answers: [], count };
    const task = found;
    if (!task && context.explain) {
      // Why nothing is actionable (VM-505): each skipped candidate's first blocker, else what is open in scope.
      if (orderedReason) return { task: null, answers: [], reason: orderedReason };
      const ids = repos.tasks.nextCandidateIds(projectId, mode, routing);
      // Every P0–P1 task's reason is listed, then up to five others (VM-1899: the urgent ones were hidden in "N more").
      const skipped = ids
        .filter(inScope)
        .map((id) => repos.tasks.get(id))
        .flatMap((t) => {
          const why = t ? blockedBy(t) : null;
          return t && why ? [{ key: t.key, urgent: t.priority <= 1, why }] : [];
        });
      const blockers = [...skipped.filter((b) => b.urgent), ...skipped.filter((b) => !b.urgent)].map((b) => b.why);
      const shown = skipped.filter((b) => b.urgent).length + 5;
      const where = scope?.only ? ' in this lane' : scope?.except ? ' in the main stream' : '';
      // A draining project (VM-945) holds every new task of this mode: that is the whole answer.
      if (focus && mode !== 'test' && mode !== 'merge' && drainingProject(repos, projectId) && blockers.length === 0) {
        return {
          task: null,
          answers: [],
          reason:
            `no new ${mode} task: the project drains for a pause after cycle — active runs finish, their work is ` +
            'merged and tested, then the project pauses (cancel: vibem project resume)',
        };
      }
      const focused = focus ? ' (a focused pause point gives out only its tasks)' : '';
      let reason: string;
      if (blockers.length > 0) {
        const more = blockers.length > shown ? `; ${blockers.length - shown} more` : '';
        reason = `no actionable ${mode} task${where}${focused}: ${blockers.slice(0, shown).join('; ')}${more}`;
      } else {
        const all = repos.tasks.list(projectId, { status: OPEN_TASK_STATUSES }).filter((t) => inScope(t.id));
        const own = all.filter((t) => routed(t));
        const counts = new Map<string, number>();
        for (const t of own) counts.set(t.status, (counts.get(t.status) ?? 0) + 1);
        const open = [...counts].map(([st, n]) => `${n} ${st}`).join(', ');
        const want = mode === 'test' ? 'no task in review' : `no ready ${mode} task`;
        reason = `${want}${where}${focused}${open ? ` (open: ${open})` : ' (nothing open)'}`;
        // A dev run keeps one kind of work (VM-1839): ready tasks of the other kinds are other dev runs'.
        if (kind !== null) {
          const other = all.filter((t) => t.status === 'ready' && t.type !== 'merge' && !routed(t));
          if (other.length) {
            reason += `; this run works on ${kind} tasks: ${other.length} ready ${[...new Set(other.map((t) => t.type))].join('/')} task(s) are for another dev run`;
          }
        }
      }
      // No merge work while lanes wait on a merge task (VM-632): say so — "no merge requests" hid a stuck lane.
      const paused = mode === 'merge' ? this.opts.pausedLanes?.(projectId) : null;
      if (paused) {
        reason +=
          `; ${paused}. A paused lane resumes only when its merge task's branch is merged or the task is finished: ` +
          'report this in the run summary (and to the controller when a lane is stuck)';
      }
      return { task: null, answers: [], reason, skipped: skipped.map((b) => ({ key: b.key, reason: b.why })) };
    }
    // The session holds what it was given until it ends (verified, rejected or left in review for the next session).
    if (task && testClaims && run) this.claimForRun(run.id, task.id);
    const answers =
      task && context.answers !== false
        ? repos.inbox.list({ project_id: projectId, status: 'answered', task_id: task.id })
        : [];
    return { task, answers };
  }

  /** The project's effective config for design variants (VM-504); null without a config repository. */
  private variantConfig(projectId: string) {
    const config = this.repos.config;
    return config ? projectConfigOf({ config, projects: this.repos.projects }, projectId) : null;
  }

  /**
   * Design variants to start (VM-504, the scheduler's design side pass): first every ready design task drawn in
   * variants whose dependencies are met and that has no subtasks yet gets one design subtask per variant (label
   * `design-variant:<name>`, the task's dependencies, priority and milestone); then the ready variant subtasks no active
   * run was started for, best first, each with its variant profile (null = the variant left the config: the design
   * mode's own profile). `preview` (the scheduler's status, read-only): nothing is split; a design that would be
   * split counts as pending work itself.
   */
  variantWork(projectId: string, preview = false): { task: Task; variant: DesignVariant | null }[] {
    const config = this.variantConfig(projectId);
    if (!config) return [];
    const repos = this.repos;
    const depOk = (t: Task) =>
      t.depends_on.every((id) => dependencySatisfied(repos.tasks.get(id), new Set(['done', 'review'])));
    const ready = repos.tasks.list(projectId, { status: 'ready' });
    const pending: { task: Task; variant: DesignVariant | null }[] = [];
    for (const parent of ready) {
      const variants = designVariants(config, parent);
      if (!variants.length || !depOk(parent) || repos.tasks.children(parent.id).length) continue;
      if (preview) pending.push({ task: parent, variant: null });
      else this.splitVariants(parent, variants);
    }
    if (pending.length) return pending;
    const held = new Set(
      ACTIVE_RUN.flatMap((status) => repos.runs.list({ project_id: projectId, status })).flatMap(claimIds),
    );
    const focus = pauseFocus(repos, projectId, 'design');
    return repos.tasks
      .nextCandidateIds(projectId, 'design', { types: ['design'] })
      .map((id) => repos.tasks.get(id))
      .filter((t): t is Task => !!t && isVariant(t) && !held.has(t.id) && depOk(t) && (!focus || focus.has(t.id)))
      .map((task) => {
        const parent = repos.tasks.get(task.parent_id!);
        return { task, variant: parent ? variantProfile(config, parent, task) : null };
      });
  }

  /** One design subtask per variant of `parent` (VM-504), in one transaction. */
  private splitVariants(parent: Task, variants: readonly DesignVariant[]): Task[] {
    const names = variants.map((v) => v.name);
    const children = this.atomic(() =>
      variants.map((v) =>
        this.doCreate(
          parent.project_id,
          {
            title: `${parent.title} — variant ${v.name}`.slice(0, 200),
            description: variantDescription(parent, v, names),
            acceptance: parent.acceptance,
            type: 'design',
            priority: parent.priority,
            milestone_id: parent.milestone_id,
            parent_id: parent.id,
            depends_on: parent.depends_on,
            labels: [`design-variant:${v.name}`],
            mode: parent.mode,
            requirements: parent.requirements,
          },
          SYSTEM,
        ),
      ),
    );
    return children;
  }

  /** `workflow.max_dev_runs` of the project (VM-1642, VM-1723); 1 without a config repository. */
  private devRuns(projectId: string): number {
    const config = this.repos.config;
    return config ? workCycle(projectConfigOf({ config, projects: this.repos.projects }, projectId)).devRuns : 1;
  }

  /**
   * The auto stream's filter (VM-1644, proposal VM-1592 §4.2): why a dev candidate may not run beside the tasks in
   * progress in the project's other active runs, or null. Blocked: linked to one of them by `depends_on` (transitively,
   * either way) or as parent/child, or a footprint ({@link taskFootprint}: its lane's owned paths, its `paths`, the
   * paths in its text, the directories related merged tasks changed — VM-1610) overlapping one of theirs, hot files
   * ({@link hotFiles}) left out. A task without a footprint overlaps nothing.
   *
   * A task a run was started for counts from that start on, not only once the run began it, so the runs of one scheduler
   * pass see each other (VM-2478). For the scheduler (no `runId`) also the task a main-stream run without one takes next.
   */
  private parallelGuard(projectId: string, runId: string | null): (t: Task) => string | null {
    const repos = this.repos;
    const held = new Set<string>();
    for (const r of repos.runs.list({ project_id: projectId, status: ACTIVE_RUN })) {
      if (r.id === runId || r.ended_at) continue;
      for (const id of claimIds(r)) held.add(id);
    }
    const dispatched = dispatchedFor(repos, projectId, runId ?? undefined);
    if (runId === null) {
      for (const r of repos.runs.list({ project_id: projectId, mode: 'dev', status: ['queued', 'starting'] })) {
        if (r.lane_id !== null || claimIds(r).length > 0) continue;
        const id = this.next(projectId, 'dev', { runId: r.id, answers: false }).task?.id;
        if (id) dispatched.add(id);
      }
    }
    const others = [...new Set([...held, ...dispatched])]
      .map((id) => repos.tasks.get(id))
      .filter((t): t is Task => !!t)
      // Not a parent back in `ready` for a new subtask (VM-247): no run can take it, its former one may still be active.
      .filter(
        (t) =>
          t.status === 'in_progress' ||
          (t.status === 'ready' && dispatched.has(t.id) && this.openSubtasks(t).length === 0),
      );
    if (others.length === 0) return () => null;
    // The lane globs of a task in an open lane (lanes own their paths).
    const lanes = repos.lanes?.list(projectId, { status: 'open' }) ?? [];
    const laneGlobs = (t: Task) =>
      lanes.find((l) => this.opts.laneScope?.(projectId, l.id)?.only?.has(t.id))?.owned_paths ?? null;
    // Merge records of the project's merged tasks: hot files and learned footprints (VM-1610).
    const merged = repos.tasks.mergedTasks(projectId);
    const hot = hotFiles(merged);
    const prints = new Map<string, Footprint>();
    const footprint = (t: Task) => {
      let f = prints.get(t.id);
      if (!f) {
        const learned = () => learnedGlobs(t, merged, { hot });
        prints.set(t.id, (f = taskFootprint(t, { laneGlobs: laneGlobs(t), hot, learned })));
      }
      return f;
    };
    // depends_on closure of a task (its prerequisites, transitively).
    const upstream = (t: Task) => {
      const seen = new Set<string>();
      const todo = [...t.depends_on];
      while (todo.length && seen.size < 500) {
        const id = todo.pop()!;
        if (seen.has(id)) continue;
        seen.add(id);
        todo.push(...(repos.tasks.get(id)?.depends_on ?? []));
      }
      return seen;
    };
    const ups = new Map(others.map((o) => [o.id, upstream(o)]));
    return (t) => {
      const mine = upstream(t);
      for (const o of others) {
        if (o.id === t.id) continue;
        if (mine.has(o.id) || ups.get(o.id)!.has(t.id)) {
          return `${t.key} is linked to ${o.key} in progress in another run (depends_on)`;
        }
        if (t.parent_id === o.id || o.parent_id === t.id) {
          return `${t.key} is linked to ${o.key} in progress in another run (parent/subtask)`;
        }
        const [ft, fo] = [footprint(t), footprint(o)];
        const pair = footprintOverlap(ft, fo)[0];
        if (pair) {
          const where = pair[0] === pair[1] ? pair[0] : `${pair[0]} / ${pair[1]}`;
          const learned = ft.source === 'learned' || fo.source === 'learned' ? ', learned from merged tasks' : '';
          return `${t.key} overlaps ${o.key} in progress (${where}${learned})`;
        }
      }
      return null;
    };
  }

  /** The project's enabled side modes (VM-112). */
  sideModesOf(projectId: string): SideRoute[] {
    if (this.opts.sideModes) return this.opts.sideModes(projectId);
    const config = this.repos.config;
    if (!config) return [];
    // Resolving the config costs ~1 ms (VM-319): the routes are kept per config layers.
    const key = JSON.stringify([
      config.get()?.data ?? null,
      this.repos.projects.get(projectId)?.config_overrides ?? null,
    ]);
    let routes = SIDE_ROUTES.get(key);
    if (!routes) {
      routes = sideRoutes(projectConfigOf({ config, projects: this.repos.projects }, projectId));
      if (SIDE_ROUTES.size >= 64) SIDE_ROUTES.clear();
      SIDE_ROUTES.set(key, routes);
    }
    return routes.map((r) => ({ ...r }));
  }

  /**
   * Previews of tasks by key for task-key links in rendered text (task VM-159): comma-separated keys,
   * case-insensitive, de-duplicated; unknown or malformed keys are left out. Keys are unique across projects.
   */
  previews(rawKeys: string): TaskPreview[] {
    const keys = [...new Set(rawKeys.split(',').map((k) => k.trim().toUpperCase()))].filter((k) =>
      TASK_KEY_PATTERN.test(k),
    );
    if (keys.length > TASK_LOOKUP_MAX) {
      throw new HttpError(400, 'validation_failed', `at most ${TASK_LOOKUP_MAX} keys`);
    }
    const found = keys.map((k) => this.repos.tasks.getByKey(k)).filter((t): t is Task => t !== undefined);
    if (found.length === 0) return [];
    const ids = new Set(found.map((t) => t.id));
    const runOf = new Map<string, string>();
    for (const run of this.repos.runs.list({ status: 'running' })) {
      for (const id of run.task_ids) if (ids.has(id) && !runOf.has(id)) runOf.set(id, run.id);
    }
    return found.map((t) => {
      const milestone = t.milestone_id ? this.repos.milestones.get(t.milestone_id) : undefined;
      return {
        id: t.id,
        key: t.key,
        project_id: t.project_id,
        project_slug: this.repos.projects.get(t.project_id)?.slug ?? '',
        title: t.title,
        status: t.status,
        priority: t.priority,
        type: t.type,
        milestone: milestone ? { id: milestone.id, key: milestone.key, title: milestone.title } : null,
        run_id: t.status === 'in_progress' ? (runOf.get(t.id) ?? null) : null,
        updated_at: t.updated_at,
        excerpt: descriptionExcerpt(t.description),
      };
    });
  }

  /** Path lookup by ULID or key; 404 when missing. */
  load(ref: string): Task {
    const task = this.repos.tasks.resolve(ref);
    if (!task) throw HttpError.notFound('task not found');
    annotate({ task_id: task.id, project_id: task.project_id });
    return task;
  }

  /**
   * `checkDuplicates` (task VM-1021): creates through the API (single and bulk) are compared with the project's open
   * tasks first — see {@link duplicateGate}. Internal creates (merge, retrospective, automations, webhooks) skip it.
   */
  create(
    projectId: string,
    input: ParsedCreate,
    who: TaskActor,
    aliases?: Map<string, string>,
    /** `followup` (VM-887): a deferred follow-up — always backlog, so a side run may file any type (no type gate). */
    opts: {
      checkDuplicates?: boolean;
      followup?: boolean;
      /** Internal callers (VM-844): the owner or controller who approved an untrusted task already (an intake card). */
      trustApprovedBy?: string;
    } = {},
  ): Task {
    return this.atomic(
      () =>
        (opts.checkDuplicates ? this.duplicateGate(projectId, input, who) : undefined) ??
        this.doCreate(projectId, input, who, aliases, opts.followup === true, opts.trustApprovedBy),
    );
  }

  /** The project's effective `duplicates.*` (task VM-1021); the defaults without a config repository. */
  private duplicateSettings(projectId: string): DuplicateSettings {
    const config = this.repos.config;
    if (!config) return DEFAULT_DUPLICATE_SETTINGS;
    const d = projectConfigOf({ config, projects: this.repos.projects }, projectId).duplicates;
    return { enabled: d.enabled, threshold: d.threshold, window_seconds: DUPLICATES_WINDOW_MINUTES * 60 };
  }

  /**
   * Duplicate control on create (task VM-1021), no LLM: a run repeating a create of the same title within the window
   * gets its first task back (returned here); a run creating a task like an open one is refused with `duplicate_task`
   * naming it; the owner and controllers get `possible_duplicate` with the candidates unless `allow_duplicate`.
   * Earlier creates of a bulk request are open tasks by now, so bulk creates are checked against each other too.
   */
  private duplicateGate(projectId: string, input: ParsedCreate, who: TaskActor): Task | undefined {
    const settings = this.duplicateSettings(projectId);
    if (!settings.enabled) return undefined;
    // Before the list: reading the project's tasks is most of a create's cost (VM-2940).
    if (who.kind !== 'run' && input.allow_duplicate) return undefined;
    if (who.kind === 'run' && settings.window_seconds > 0) {
      const now = this.now();
      const since = new Date(now - settings.window_seconds * 1000).toISOString();
      const mine = this.repos.tasks.createdSince(projectId, who.actor, since);
      const prior = repeatedCreate(mine, who.actor, input.title, settings.window_seconds, now);
      if (prior) return prior;
    }
    // Only the open ones: every closed task of the project with its texts took over 100 ms (VM-3081).
    const tasks = this.repos.tasks.list(projectId, { status: OPEN_TASK_STATUSES });
    const candidates = findDuplicates(tasks, input.title, input.description, settings.threshold);
    const first = candidates[0];
    if (!first) {
      this.redTestGate(projectId, tasks, input, who);
      return undefined;
    }
    const how = first.exact ? 'the same title' : `similarity ${first.score}`;
    if (who.kind === 'run') {
      throw new HttpError(409, 'duplicate_task', `duplicate of ${first.key} (${how}): ${first.title}`, {
        duplicate_of: first.key,
        task_id: first.id,
        candidates,
      });
    }
    throw new HttpError(
      409,
      'possible_duplicate',
      `possible duplicate of ${candidates.map((c) => c.key).join(', ')} (${how} as ${first.key}: ${first.title}); ` +
        'repeat with allow_duplicate (--allow-duplicate) to create it anyway',
      { candidates },
    );
  }

  /**
   * A red test filed twice (task VM-1898): a bug or test task from a run or controller that names the same test as an
   * open, in-review or recently done task (or reads much like another bug/test task) is refused with `similar_tasks`
   * listing them, unless the caller says `not_duplicate` (controllers: `allow_duplicate` too). The owner is not asked.
   */
  private redTestGate(projectId: string, open: readonly Task[], input: ParsedCreate, who: TaskActor): void {
    if (who.kind === 'owner' || input.not_duplicate) return;
    if (who.kind === 'controller' && input.allow_duplicate) return;
    if (!RED_TEST_TYPES.has(input.type ?? 'feature')) return;
    const now = this.now();
    const done = this.repos.tasks.doneSince(projectId, new Date(now - RECENT_DONE_HOURS * 3_600_000).toISOString());
    const candidates = findRedTestDuplicates([...open, ...done], input.title, input.description, now);
    if (candidates.length === 0) return;
    throw new HttpError(
      409,
      'similar_tasks',
      [
        `similar to ${candidates.map((c) => c.key).join(', ')} — a red test whose fix is in review or done is not a new bug:`,
        ...redTestLines(candidates).map((l) => `  ${l}`),
        `Add what you saw to the existing task (vibem task note ${candidates[0]!.key} "<what failed, where>"), or repeat ` +
          'with --not-duplicate (not_duplicate) if it is a different failure.',
      ].join('\n'),
      { candidates },
    );
  }

  private now(): number {
    return this.opts.now?.() ?? this.opts.db.clock?.() ?? Date.now();
  }

  /** A run profile to store (VM-1910): normalized, null when empty; 400 on an unknown account or a provider mismatch. */
  private checkRunProfile(input: TaskCreate['run_profile']): RunProfile | null {
    const accounts = this.repos.accounts;
    return checkRunProfile(input, { getByName: (name) => accounts?.getByName(name) });
  }

  private doCreate(
    projectId: string,
    input: ParsedCreate,
    who: TaskActor,
    aliases?: Map<string, string>,
    followup = false,
    approvedBy?: string,
  ): Task {
    // Run-created tasks always carry the run's source (API.md); the body cannot spoof it (task 126).
    const source = who.kind === 'run' ? defaultSource(who) : (input.source ?? defaultSource(who));
    // Controllers relay owner requests with `source: owner` (task VM-344); runs never claim the owner's voice.
    if (who.kind === 'run' && (source === 'owner' || input.source === 'owner')) {
      throw new HttpError(
        400,
        'validation_failed',
        'only the owner or a controller can create tasks with source "owner"',
      );
    }
    if (who.kind === 'run') {
      // A run may tighten the gates of a task it files, never loosen them or choose its model.
      if (input.max_attempts !== undefined && input.max_attempts > DEFAULT_MAX_ATTEMPTS) {
        throw new HttpError(403, 'forbidden', `a run cannot set max_attempts above ${DEFAULT_MAX_ATTEMPTS}`, {
          field: 'max_attempts',
        });
      }
      if (input.model_override !== undefined && Object.keys(input.model_override).length > 0) {
        throw new HttpError(403, 'forbidden', 'a run cannot set model_override', { field: 'model_override' });
      }
      if (runProfileSet(input.run_profile)) {
        throw new HttpError(403, 'forbidden', 'a run cannot set run_profile', { field: 'run_profile' });
      }
    }
    const run_profile = this.checkRunProfile(input.run_profile);
    let status = followup ? 'backlog' : (this.sideRunGate(projectId, input, who) ?? input.status);
    // Untrusted external content (VM-844): a run may mark a task untrusted, never clear the mark. Created ready by the
    // owner or a controller, it is approved by them; anyone else's lands in the backlog until someone approves it.
    const untrusted = input.untrusted === true;
    let trust_approved_by: string | null = null;
    if (untrusted && (status ?? 'ready') === 'ready') {
      if (approvedBy && !MACHINE_ACTORS.has(approvedBy)) trust_approved_by = approvedBy;
      else if (canApproveUntrusted(who)) trust_approved_by = who.actor;
      else status = 'backlog';
    }
    const task = this.opts.db.transaction(() => {
      const depends_on = this.resolveDeps(projectId, input.depends_on ?? [], undefined, aliases);
      const parent_id = this.resolveParent(projectId, input.parent_id ?? null, undefined, aliases);
      const for_task_id = this.resolveFor(projectId, input.for_task_id ?? null, undefined, aliases);
      // No milestone given (VM-340): the parent's, else the milestone of the task the creating run works on. An explicit
      // `milestone_id: null` keeps none.
      const milestone_id =
        input.milestone_id !== undefined
          ? this.checkMilestone(projectId, input.milestone_id)
          : this.inheritedMilestone(projectId, [parent_id, for_task_id], who);
      this.checkWaits({ depends_on, parent_id, for_task_id, type: input.type ?? 'feature' });
      return this.repos.tasks.create({
        project_id: projectId,
        title: input.title,
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.acceptance ? { acceptance: input.acceptance } : {}),
        ...(input.type ? { type: input.type } : {}),
        ...(status ? { status } : {}),
        source,
        ...(untrusted ? { untrusted, trust_approved_by, external_url: input.external_url ?? null } : {}),
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        ...(input.size ? { size: input.size } : {}),
        milestone_id,
        parent_id,
        for_task_id,
        ...(input.allow_tasks !== undefined ? { allow_tasks: input.allow_tasks } : {}),
        depends_on,
        ...(input.labels ? { labels: normLabels(input.labels) } : {}),
        ...(input.mode ? { mode: input.mode } : {}),
        ...(input.requirements ? { requirements: input.requirements } : {}),
        ...(input.model_override ? { model_override: input.model_override } : {}),
        ...(run_profile ? { run_profile } : {}),
        ...(input.owner_review !== undefined ? { owner_review: input.owner_review } : {}),
        ...(input.max_attempts !== undefined ? { max_attempts: input.max_attempts } : {}),
        ...(input.paths?.length ? { paths: normTaskPaths(input.paths) } : {}),
        ...(input.verification?.trim() ? { verification: input.verification.trim() } : {}),
        ...(input.test_verification !== undefined ? { test_verification: input.test_verification } : {}),
        created_by: who.actor,
      });
    });
    // VM-1770: an owner request a controller relayed says who relayed it (the actor stays the controller).
    const relayed =
      task.source === 'owner' && who.kind === 'controller' ? ` (owner request relayed by ${who.actor})` : '';
    this.publish('task.created', task, who, `${task.key} created${relayed}: ${task.title}`);
    // A subtask of a parent in review takes the parent out of review (task VM-247).
    if (task.parent_id) this.reopenParent(task.parent_id, task);
    // A design filed for a task (VM-523): the asking task waits for it, so its implementation follows the design.
    if (task.type === 'design' && task.for_task_id) this.waitForDesign(task, who);
    // A merge task for a run's branch (VM-654): the run's tasks in review wait for it, as after a salvage (VM-528).
    if (task.type === 'merge') this.waitForMerge(task, who);
    return task;
  }

  /**
   * After any move of a task, by an action or a status edit (VM-2241): a settled request releases its waiters, a
   * cancelled merge task the tasks that wait for it.
   */
  private releaseHeld(task: Task, from: TaskStatus, note: string | undefined, who: TaskActor): void {
    if (from === task.status) return;
    if (task.type === 'request' && (task.status === 'done' || task.status === 'cancelled')) {
      this.releaseWaiters(task, task.status, note, who);
    }
    if (task.type === 'merge' && task.status === 'cancelled') this.releaseCancelledMerge(task, who);
  }

  /**
   * A cancelled merge task (VM-661) leaves the tasks {@link waitForMerge} linked it to: the tasks of the runs whose
   * branch it names drop it from `depends_on`. Whether their work is merged is then up to the other merge tasks of
   * the branch (a dependency or {@link unmergedReview}), not a cancelled task that never gets done.
   */
  private releaseCancelledMerge(merge: Task, who: TaskActor): void {
    for (const runId of runsNamedByMerge(merge)) {
      const run = this.repos.runs.get(runId);
      if (!run || run.project_id !== merge.project_id) continue;
      for (const id of run.task_ids) {
        const t = this.repos.tasks.get(id);
        if (!t || !t.depends_on.includes(merge.id)) continue;
        const updated = this.repos.tasks.update(t.id, { depends_on: t.depends_on.filter((d) => d !== merge.id) }) ?? t;
        this.publish('task.updated', updated, who, `${t.key} no longer waits for cancelled merge task ${merge.key}`, {
          fields: ['depends_on'],
          action: 'merge_cancelled',
          from_task: merge.key,
        });
      }
    }
  }

  /**
   * The review tasks of the runs whose branch a new merge task names (`vibem/run-<id>`, VM-654) get a dependency on
   * it, once — so a test run verifies them only after the merge, whoever filed it (salvage, a run, the controller).
   */
  private waitForMerge(merge: Task, who: TaskActor): void {
    const repo = mergeTaskRepo(merge.title);
    for (const runId of runsNamedByMerge(merge)) {
      const run = this.repos.runs.get(runId);
      if (!run || run.project_id !== merge.project_id) continue;
      for (const id of claimIds(run)) {
        const t = this.repos.tasks.get(id);
        if (!t || superseded(run, t) || t.id === merge.id || t.status !== 'review' || t.depends_on.includes(merge.id))
          continue;
        // Its work in that repo was merged on review by this run (VM-1603): nothing to wait for. A task without a repo
        // (a held run-end merge) holds only the commits after the per-task merges (VM-2000).
        const merged = Object.entries(t.merged ?? {}).filter(([, m]) => m?.run_id === run.id);
        if (repo ? merged.some(([r]) => r === repo) : merged.length > 0) continue;
        const updated = this.repos.tasks.update(t.id, { depends_on: [...t.depends_on, merge.id] }) ?? t;
        this.publish('task.updated', updated, who, `${t.key} waits for merge task ${merge.key}`, {
          fields: ['depends_on'],
          action: 'waits_for_merge',
          from_task: merge.key,
        });
      }
    }
  }

  /**
   * The milestone a task created without one inherits (VM-340): its parent's, else the asking task's (`--for`); else,
   * for a task a run files, the one of the task the run is on (its newest `in_progress` task, else its first task) —
   * same project only. Null when none.
   */
  private inheritedMilestone(projectId: string, related: (string | null)[], who: TaskActor): string | null {
    for (const id of related) {
      const t = id ? this.repos.tasks.get(id) : undefined;
      if (t?.milestone_id && t.project_id === projectId) return t.milestone_id;
    }
    if (who.kind !== 'run') return null;
    const run = this.repos.runs.get(who.runId);
    const held = (run ? claimIds(run) : [])
      .map((id) => this.repos.tasks.get(id))
      .filter((t): t is Task => !!t && t.project_id === projectId);
    const current = held.filter((t) => t.status === 'in_progress').at(-1) ?? held[0];
    return current?.milestone_id ?? null;
  }

  /** The asking task of a design task gets a dependency on it (VM-523), once. */
  private waitForDesign(design: Task, who: TaskActor): void {
    const asking = design.for_task_id ? this.repos.tasks.get(design.for_task_id) : undefined;
    if (!asking || asking.depends_on.includes(design.id) || ['done', 'cancelled'].includes(asking.status)) return;
    const updated = this.repos.tasks.update(asking.id, { depends_on: [...asking.depends_on, design.id] }) ?? asking;
    this.publish('task.updated', updated, who, `${asking.key} waits for its design ${design.key}`, {
      fields: ['depends_on'],
      action: 'waits_for_design',
      from_task: design.key,
    });
  }

  /** `task_types.design.approval` of the project (VM-218); `owner` without a config repository. */
  private designApproval(projectId: string): 'owner' | 'controller' | 'none' {
    const config = this.repos.config;
    return config
      ? projectConfigOf({ config, projects: this.repos.projects }, projectId).task_types.design.approval
      : 'owner';
  }

  /**
   * The review item of a design (VM-523): a design run sent its design task to review — screenshots, the proposal
   * folder and the run's handoff. The answer (VM-218) approves it ({@link designReviewed}) or sends it back. With
   * `approval: none` the item is created resolved: the inbox still reports every finished design.
   */
  private designReviewItem(
    task: Task,
    who: TaskActor,
    note: string | undefined,
    approval: 'owner' | 'controller' | 'none',
  ): InboxItem {
    const shots = (this.repos.artifacts?.list({ project_id: task.project_id }) ?? [])
      .filter((a) => a.kind === 'screenshot' && a.task_ids.includes(task.id))
      .slice(0, 20);
    const runId = this.designRunOf(task, who);
    const context = [
      who.kind === 'run'
        ? `A ${who.mode} run finished the design **${task.key} ${task.title}** and sent it to review.`
        : `${who.actor} sent the design **${task.key} ${task.title}** to review` +
          (runId ? ` for its design run ${runId}.` : '.'),
      `Proposal: \`${designFolder(task)}\` on the run's branch (merged into the merge branch after the run).`,
      approval === 'none'
        ? 'Design approval is off for this project (`task_types.design.approval: none`): the design is done and the tasks ' +
          'waiting for it go on.'
        : '**Approve** to let the implementation start (its dev runs get this design to match); **Request changes** ' +
          'with what to change: the design task goes back to a design run with your text, starting from this proposal.' +
          (approval === 'controller'
            ? ' The project controller reviews it against DESIGN.md (`task_types.design.approval: controller`) and may leave ' +
              'it to you.'
            : ''),
      shots.length
        ? `## Screenshots\n${shots.map((a) => `- [${a.name}](/api/v1/artifacts/${a.id}/content)`).join('\n')}`
        : 'No screenshots were attached to the task.',
      task.handoff?.trim() ? `## Summary (the run's handoff)\n${task.handoff.trim()}` : '',
      note?.trim() ? `## Note\n${note.trim()}` : '',
    ]
      .filter(Boolean)
      .join('\n\n')
      .slice(0, TEXT_MAX);
    const item = this.repos.inbox.create({
      project_id: task.project_id,
      type: 'approval',
      gate: DESIGN_GATE,
      title: `Review the design ${task.key}: ${task.title}`.slice(0, 200),
      context,
      options: [
        { key: DESIGN_APPROVE, label: 'Approve', description: 'The design is done; its implementation may start.' },
        {
          key: DESIGN_CHANGES,
          label: 'Request changes',
          description: 'Say what to change: the design goes back to a design run with your text.',
        },
      ],
      task_ids: [task.id, ...(task.for_task_id ? [task.for_task_id] : [])],
      ...(runId ? { run_id: runId } : {}),
      ...(approval === 'controller' ? this.handledByController(task.project_id) : {}),
      created_by: who.actor,
    });
    return approval === 'none' ? (this.repos.inbox.update(item.id, { status: 'resolved' }) ?? item) : item;
  }

  /**
   * The review item of a design drawn in variants (VM-504), once every live variant is in review: one section per
   * variant (provider/model/effort and cost of its runs, screenshots, handoff) and the options Pick <name> per variant,
   * Request changes (all) and Request changes to <name>. Linked: the design, its variants in option order, the asking
   * task. Null while a variant is still drawn or an item is open already. Whatever `task_types.design.approval` says, a
   * pick needs the reviewer: with `none` it is the owner's.
   */
  /** The run a design review item names (VM-939): the reviewing run, else the newest run that drew the task. */
  private designRunOf(task: Task, who: TaskActor): string | null {
    if (who.kind === 'run') return who.runId;
    const runs = this.repos.runs
      .list({ project_id: task.project_id })
      .filter((r) => (r.mode === 'design' || r.mode === 'dev') && r.task_ids.includes(task.id))
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
    return runs[0]?.id ?? null;
  }

  private variantsReviewItem(child: Task, who: TaskActor): InboxItem | null {
    const parent = child.parent_id ? this.repos.tasks.get(child.parent_id) : undefined;
    if (!parent) return null;
    const variants = this.repos.tasks
      .children(parent.id)
      .filter((c) => c.status !== 'cancelled' && variantName(c) !== null);
    if (variants.some((v) => (v.id === child.id ? child : v).status !== 'review')) return null;
    const open = this.repos.inbox
      .list({ project_id: parent.project_id, status: 'open', type: 'approval' })
      .some((i) => isVariantsReview(i) && i.task_ids[0] === parent.id);
    if (open) return null;
    const approval = this.designApproval(parent.project_id);
    const runs = this.repos.runs.list({ project_id: parent.project_id });
    const artifacts = this.repos.artifacts?.list({ project_id: parent.project_id }) ?? [];
    const sections = variants.map((v) => {
      const name = variantName(v)!;
      const own = runs.filter((r) => r.task_ids.includes(v.id));
      const run = own[0];
      const cost = own.reduce((sum, r) => sum + (r.usage?.cost_usd ?? 0), 0);
      const shots = artifacts.filter((a) => a.kind === 'screenshot' && a.task_ids.includes(v.id)).slice(0, 12);
      const handoff = v.handoff?.trim() ?? '';
      return [
        `## Variant ${name} — ${v.key}`,
        [
          run ? `${run.provider} ${run.model} (${run.effort})` : 'no run recorded',
          `cost $${cost.toFixed(2)}`,
          `folder \`${variantFolder(parent, name)}\``,
        ].join(' · '),
        shots.length
          ? shots.map((a) => `- [${a.name}](/api/v1/artifacts/${a.id}/content)`).join('\n')
          : 'No screenshots were attached to this variant.',
        handoff ? `### Summary\n${handoff.length > 3_000 ? `${handoff.slice(0, 3_000).trimEnd()}…` : handoff}` : '',
      ]
        .filter(Boolean)
        .join('\n\n');
    });
    const names = variants.map((v) => variantName(v)!);
    const context = [
      `${variants.length} variants of the design **${parent.key} ${parent.title}** are ready: pick the one to build.`,
      '**Pick** one: it becomes the design (its folder and screenshots go to the implementation runs), the others are ' +
        'kept as not chosen (their subtasks cancelled, files and screenshots stay). **Request changes** with what to ' +
        'change: to all variants, or to one — it goes back to its design run with your text.' +
        (approval === 'controller'
          ? ' The project controller reviews them against DESIGN.md (`task_types.design.approval: controller`) and may leave ' +
            'the pick to you.'
          : approval === 'none'
            ? ' Design approval is off for this project, but a pick between variants is still yours.'
            : ''),
      ...sections,
    ]
      .join('\n\n')
      .slice(0, TEXT_MAX);
    return this.repos.inbox.create({
      project_id: parent.project_id,
      type: 'approval',
      gate: DESIGN_GATE,
      title: `Pick a design for ${parent.key}: ${parent.title}`.slice(0, 200),
      context,
      options: [
        ...names.map((n) => ({
          key: `${VARIANT_PICK}${n}`,
          label: `Pick ${n}`,
          description: `Variant ${n} becomes the design; the others are kept as not chosen.`,
        })),
        {
          key: DESIGN_CHANGES,
          label: 'Request changes',
          description: 'Say what to change: every variant goes back to its design run with your text.',
        },
        ...names.map((n) => ({
          key: `${VARIANT_CHANGES}${n}`,
          label: `Request changes to ${n}`,
          description: `Only variant ${n} goes back to its design run with your text; the others wait.`,
        })),
      ],
      task_ids: [parent.id, ...variants.map((v) => v.id), ...(parent.for_task_id ? [parent.for_task_id] : [])],
      ...(who.kind === 'run' ? { run_id: who.runId } : {}),
      ...(approval === 'controller' ? this.handledByController(parent.project_id) : {}),
      created_by: who.actor,
    });
  }

  /** The item pushes nothing and is not in "Needs you" until the controller hands it back (VM-3159). */
  private handledByController(projectId: string) {
    return { handled_by: projectController(projectId), handled_at: new Date(this.now()).toISOString() };
  }

  /**
   * The reviewer picked variant `name` of design `parent` (VM-504): the other live variants are cancelled with the
   * label `not-chosen` (their files and screenshots stay), the picked one is done (approved) and the design itself is
   * done with a handoff naming the variant — its dependants may start, their dev runs get the variant's folder.
   */
  variantPicked(parent: Task, name: string, feedback: string | null, who: TaskActor): Task {
    const variants = this.repos.tasks
      .children(parent.id)
      .filter((c) => c.status !== 'cancelled' && variantName(c) !== null);
    const chosen = variants.find((v) => variantName(v) === name);
    if (!chosen) throw HttpError.conflict(`${parent.key} has no live variant ${name}`);
    for (const other of variants.filter((v) => v.id !== chosen.id)) {
      const current = this.repos.tasks.get(other.id) ?? other;
      const cancelled = this.act(
        current,
        'cancel',
        who,
        `Not chosen: the reviewer picked variant ${name} (${chosen.key}).`,
      );
      this.repos.tasks.update(cancelled.id, { labels: normLabels([...cancelled.labels, NOT_CHOSEN_LABEL]) });
    }
    const current = this.repos.tasks.get(chosen.id) ?? chosen;
    const note = `Variant ${name} picked${feedback?.trim() ? `: ${feedback.trim()}` : ''}`;
    if (current.status === 'review') this.designReviewed(current, true, note, who);
    else if (current.status !== 'done') this.act(current, 'done', who, note);
    // The design settles with its subtasks; one with acceptance of its own would wait in review for a test run.
    let design = this.repos.tasks.get(parent.id) ?? parent;
    const handoff = `Design: variant ${name} (${chosen.key}), \`${variantFolder(design, name)}\`.${
      design.handoff?.trim() ? `\n\n${design.handoff.trim()}` : ''
    }`.slice(0, TEXT_MAX);
    design = this.repos.tasks.update(design.id, { handoff }) ?? design;
    if (design.status !== 'done' && design.status !== 'cancelled') design = this.act(design, 'done', who, note);
    return design;
  }

  /**
   * The answer to a design's review item (VM-218): approve → the design is done and the tasks depending on it may
   * start; request changes → it goes back to ready for the next design run, the feedback (and how to continue from
   * the previous proposal) heading its handoff. The owner's rounds count as attempts but never block the design.
   * No-op unless the task is a design in review.
   */
  designReviewed(task: Task, approve: boolean, feedback: string | null, who: TaskActor): Task {
    if (task.type !== 'design' || task.status !== 'review') return task;
    if (approve) {
      return this.act(task, 'done', who, feedback?.trim() ? `Design approved: ${feedback.trim()}` : 'Design approved');
    }
    const updated = this.atomic(() => {
      const round = task.attempts + 1;
      const parent = isVariant(task) && task.parent_id ? this.repos.tasks.get(task.parent_id) : undefined;
      const folder = parent ? variantFolder(parent, variantName(task)!) : undefined;
      const handoff = changesHandoff(task, feedback, who.actor, round, folder).slice(0, TEXT_MAX);
      return this.repos.tasks.update(task.id, { status: 'ready', attempts: round, handoff }) ?? task;
    });
    this.publish('task.updated', updated, who, `${task.key}: review → ready (design changes requested)`, {
      action: 'request_changes',
      from: 'review',
      to: 'ready',
      ...(feedback?.trim() ? { note: feedback.trim().slice(0, 2_000) } : {}),
    });
    if (updated.parent_id) this.settleParent(updated.parent_id, updated);
    return updated;
  }

  update(task: Task, patch: TaskPatch, who: TaskActor, aliases?: Map<string, string>): Task {
    return this.atomic(() =>
      this.doUpdate(task, withAppends(this.repos.tasks.get(task.id) ?? task, patch), who, aliases),
    );
  }

  /**
   * Cross-project request (SPEC §4.3): a `request` task in the target project (`source: project:<from>`); the calling
   * task (`ref_task`, a task of the calling project) waits on it until the request is done (delivery note attached,
   * back to `ready`) or cancelled/deleted (back to `ready` with a note).
   */
  request(fromProjectId: string, input: CrossProjectRequest, who: TaskActor): CrossProjectRequestResult {
    const from = this.repos.projects.get(fromProjectId);
    if (!from) throw HttpError.notFound('project not found');
    const target = this.repos.projects.resolve(input.to_project);
    if (!target) throw HttpError.notFound('target project not found');
    if (target.id === from.id) {
      throw new HttpError(400, 'validation_failed', 'a request goes to another project; create a task instead', {
        field: 'to_project',
      });
    }
    refuseTrashed(target);
    if (target.status === 'archived' || target.status === 'done') {
      throw new HttpError(409, 'invalid_transition', `project ${target.slug} is ${target.status}`, {
        status: target.status,
      });
    }
    let caller: Task | undefined;
    if (input.ref_task !== undefined) {
      caller = this.repos.tasks.resolve(input.ref_task);
      if (!caller || caller.project_id !== from.id) {
        throw new HttpError(400, 'validation_failed', 'ref_task must be a task of the calling project', {
          field: 'ref_task',
        });
      }
      if (!REQUEST_WAIT_FROM.includes(caller.status)) {
        throw new HttpError(409, 'invalid_transition', `cannot wait: ${caller.key} is ${caller.status}`, {
          from: caller.status,
        });
      }
      this.checkClaim(caller, who, 'wait');
    }
    const intro = `Requested by project ${from.name} (${from.slug})${caller ? `, task ${caller.key}: ${caller.title}` : ''}.`;
    return this.atomic(() => {
      // Created as a controller acting for the calling project: the target project's run rules do not apply, and
      // the source records where the request came from.
      const request = this.doCreate(
        target.id,
        {
          title: input.title,
          description: [intro, input.description ?? ''].filter(Boolean).join('\n\n').slice(0, TEXT_MAX),
          ...(input.acceptance ? { acceptance: input.acceptance } : {}),
          ...(input.priority !== undefined ? { priority: input.priority } : {}),
          type: 'request',
          source: `project:${from.id}`,
        },
        { kind: 'controller', actor: who.actor },
      );
      let waiting: Task | null = null;
      if (caller) {
        const current = this.repos.tasks.get(caller.id) ?? caller;
        const held = who.kind === 'run' ? [] : this.activeHolders(current).map((r) => r.id);
        waiting = this.repos.tasks.update(current.id, { status: 'waiting', waiting_on: request.id }) ?? current;
        this.publish('task.updated', waiting, who, `${current.key}: ${current.status} → waiting (on ${request.key})`, {
          action: 'wait',
          from: current.status,
          to: 'waiting',
          waiting_on: request.id,
        });
        // The owner or a controller may park a task a run works on: the run is told, as at a block (VM-2023).
        if (held.length) {
          const why = `it waits for the request ${request.key} to project ${target.name}`;
          const by = who.kind === 'owner' ? 'owner' : 'controller';
          this.steerHolders(waiting, current.status, 'waiting', why, by, held);
        }
      }
      return { request, waiting };
    });
  }

  /**
   * Before the purge of a project removes its tasks from the database (VM-2360): what tasks of other projects lose with
   * them is settled as at a delete. Tasks waiting on one of its requests go back to `ready` with a note, dependencies on
   * its tasks are dropped.
   */
  projectPurged(project: Pick<Project, 'id' | 'name'>): void {
    const who: TaskActor = { kind: 'controller', actor: 'system' };
    this.atomic(() => {
      for (const gone of this.repos.tasks.list(project.id)) {
        this.releaseWaiters(gone, 'deleted', `project ${project.name} was deleted`, who);
        for (const t of this.repos.tasks.dependents(gone.id)) {
          if (t.project_id === project.id) continue;
          const depends_on = t.depends_on.filter((d) => d !== gone.id);
          const updated = this.repos.tasks.update(t.id, { depends_on }) ?? t;
          this.publish('task.updated', updated, who, `${t.key}: no longer depends on ${gone.key} (project deleted)`, {
            fields: ['depends_on'],
          });
        }
      }
    });
  }

  /**
   * Tasks waiting on a request go back to `ready` when it is done (with the delivery note prepended to their
   * handoff) or cancelled/deleted (with a note why).
   */
  private releaseWaiters(
    request: Task,
    outcome: 'done' | 'cancelled' | 'deleted',
    note: string | undefined,
    who: TaskActor,
  ): void {
    for (const t of this.repos.tasks.waitingOn(request.id)) {
      const delivery =
        outcome === 'done'
          ? `Request ${request.key} delivered: ${note ?? request.handoff ?? '(no delivery note)'}`
          : `Request ${request.key} was ${outcome}${note ? `: ${note}` : ''}; decide how to continue without it.`;
      const handoff = [delivery, t.handoff ?? ''].filter(Boolean).join('\n\n').slice(0, TEXT_MAX);
      const updated = this.repos.tasks.update(t.id, { status: 'ready', waiting_on: null, handoff }) ?? t;
      this.publish('task.updated', updated, who, `${t.key}: waiting → ready (request ${request.key} ${outcome})`, {
        action: 'request_' + outcome,
        from: 'waiting',
        to: 'ready',
      });
    }
  }

  /** Whether a run filed the task (`created_by` = `run:<id>`). */
  private filedBy(task: Task, runId: string): boolean {
    return task.created_by.toUpperCase() === `RUN:${runId.toUpperCase()}`;
  }

  /**
   * Tasks related to a run (task VM-886, SPEC §12.1 "related"): the tasks it holds or filed, plus their parent, their
   * subtasks and the task they answer (`for_task_id`, the asking task).
   */
  isRelated(task: Task, runId: string): boolean {
    const held = new Set(this.repos.runs.get(runId)?.task_ids ?? []);
    const own = (t: Task | undefined) => !!t && (held.has(t.id) || this.filedBy(t, runId));
    if (own(task)) return true;
    // A subtask of one of its tasks.
    if (task.parent_id && own(this.repos.tasks.get(task.parent_id))) return true;
    // The parent or the asking task of one of its tasks.
    return [...this.repos.tasks.children(task.id), ...this.repos.tasks.filedFor(task.id)].some(own);
  }

  /**
   * Narrowed run edits (task VM-886, SPEC §12.1): title, description, acceptance, type and labels (`tasks.edit`) and
   * `depends_on` (`tasks.depends_on`) only on related tasks, the priority (`tasks.priority`) only on tasks the run
   * filed. Anything else gets 403 with a hint to `vibem task note`. A config layer's explicit allow of the capability
   * (`permissions.<role>`, VM-898) widens it back to the whole project.
   */
  private checkRunScope(task: Task, patch: TaskPatch, who: Extract<TaskActor, { kind: 'run' }>): void {
    const editFields = (['title', 'description', 'acceptance', 'type', 'labels'] as const).filter(
      (k) => patch[k] !== undefined,
    );
    const hint = `write a note instead: vibem task note ${task.key} "<text>"`;
    const refuse = (fields: string[], scope: string, capability: string): never => {
      throw new HttpError(
        403,
        'forbidden',
        `a run can change ${fields.join(', ')} only on ${scope}; ${task.key} is not one — ${hint}`,
        { fields, capability, hint: `vibem task note ${task.key}` },
      );
    };
    const outside: string[] = [];
    let related: boolean | undefined;
    const isRelated = () => (related ??= this.isRelated(task, who.runId));
    if (editFields.length && !this.granted(who, 'tasks.edit', task.project_id) && !isRelated()) {
      outside.push(...editFields);
    }
    if (patch.depends_on !== undefined && !this.granted(who, 'tasks.depends_on', task.project_id) && !isRelated()) {
      outside.push('depends_on');
    }
    if (outside.length) {
      refuse(
        outside,
        'tasks it holds or filed, their parent, subtasks and asking task',
        outside.includes('depends_on') && outside.length === 1 ? 'tasks.depends_on' : 'tasks.edit',
      );
    }
    if (
      patch.priority !== undefined &&
      patch.priority !== task.priority &&
      !this.filedBy(task, who.runId) &&
      !this.granted(who, 'tasks.priority', task.project_id)
    ) {
      refuse(['priority'], 'tasks it filed', 'tasks.priority');
    }
  }

  private doUpdate(task: Task, patch: TaskPatch, who: TaskActor, aliases?: Map<string, string>): Task {
    // Fields with a capability (VM-898): an explicit deny refuses them to anyone governed, an explicit allow opens the
    // run-locked ones to a run.
    const opened = new Set<string>();
    for (const [field, cap] of Object.entries(FIELD_CAPABILITY)) {
      if (patch[field as keyof TaskPatch] === undefined) continue;
      const legacy = who.kind !== 'run' || !(RUN_LOCKED_FIELDS as readonly string[]).includes(field);
      if (this.permitted(who, cap, task.project_id, legacy)) opened.add(field);
    }
    if (who.kind === 'run') {
      const locked = RUN_LOCKED_FIELDS.filter((k) => patch[k] !== undefined && !opened.has(k));
      if (locked.length > 0) {
        throw new HttpError(403, 'forbidden', `a run cannot change ${locked.join(', ')}`, { fields: locked });
      }
      this.checkRunScope(task, patch, who);
    }
    const statusSet = patch.status !== undefined && patch.status !== task.status;
    if (patch.status !== undefined && (patch.reason?.trim().length ?? 0) < STATUS_REASON_MIN) {
      throw new HttpError(
        400,
        'validation_failed',
        `setting a status needs a reason of at least ${STATUS_REASON_MIN} characters`,
        { field: 'reason' },
      );
    }
    const changed = Object.keys(patch).filter(
      (k) => k !== 'status' && k !== 'reason' && patch[k as keyof TaskPatch] !== undefined,
    );
    // A note with any edit (task VM-854): why the fields changed, recorded with the change in the task history.
    const note = patch.reason?.trim() || undefined;
    if (patch.reason !== undefined && patch.status === undefined && changed.length === 0) {
      throw new HttpError(400, 'validation_failed', 'reason goes with a change (status or fields)', {
        field: 'reason',
      });
    }
    // Refused before any field changes (VM-844): an untrusted task moves on only with the owner's or a controller's say.
    if (statusSet && TRUST_GATED.includes(patch.status!) && patch.untrusted !== false) {
      this.trustApproval(task, who, `move to ${patch.status}`);
    }
    const updated = this.opts.db.transaction(() => {
      const values: Parameters<Repos['tasks']['update']>[1] = {};
      for (const k of [
        'title',
        'description',
        'acceptance',
        'type',
        'priority',
        'size',
        'mode',
        'requirements',
      ] as const) {
        if (patch[k] !== undefined) (values as Record<string, unknown>)[k] = patch[k];
      }
      if (patch.model_override !== undefined) values.model_override = patch.model_override;
      if (patch.run_profile !== undefined) {
        values.run_profile = this.checkRunProfile(patch.run_profile);
        // A changed profile no longer holds the task (VM-1911): the next start decides again.
        values.run_wait = null;
      }
      if (patch.owner_review !== undefined) values.owner_review = patch.owner_review;
      if (patch.max_attempts !== undefined) values.max_attempts = patch.max_attempts;
      if (patch.source !== undefined) values.source = patch.source;
      if (patch.attempts !== undefined) values.attempts = patch.attempts;
      if (patch.labels !== undefined) values.labels = normLabels(patch.labels);
      if (patch.paths !== undefined) values.paths = normTaskPaths(patch.paths);
      if (patch.verification !== undefined) values.verification = patch.verification?.trim() || null;
      if (patch.test_verification !== undefined) values.test_verification = patch.test_verification;
      if (patch.depends_on !== undefined) {
        values.depends_on = this.resolveDeps(task.project_id, patch.depends_on, task.id, aliases);
      }
      if (patch.parent_id !== undefined) {
        values.parent_id = this.resolveParent(task.project_id, patch.parent_id, task.id, aliases);
      }
      if (patch.for_task_id !== undefined) {
        values.for_task_id = this.resolveFor(task.project_id, patch.for_task_id, task.id, aliases);
      }
      this.checkWaits(
        {
          depends_on: values.depends_on ?? task.depends_on,
          parent_id: values.parent_id === undefined ? task.parent_id : values.parent_id,
          for_task_id: values.for_task_id === undefined ? task.for_task_id : values.for_task_id,
          type: patch.type ?? task.type,
        },
        task,
      );
      if (patch.allow_tasks !== undefined) values.allow_tasks = patch.allow_tasks;
      // A changed mark starts over: a newly untrusted task waits for an approval again (VM-844).
      if (patch.untrusted !== undefined && patch.untrusted !== task.untrusted) {
        values.untrusted = patch.untrusted;
        values.trust_approved_by = null;
      }
      if (patch.milestone_id !== undefined)
        values.milestone_id = this.checkMilestone(task.project_id, patch.milestone_id);
      return this.repos.tasks.update(task.id, values) ?? task;
    });
    const fields = changed;
    if (fields.length > 0) {
      this.publish(
        'task.updated',
        updated,
        who,
        `${task.key} updated (${fields.join(', ')})${note ? `: ${note}` : ''}`,
        note ? { fields, note } : { fields },
      );
    }
    this.afterMove(task, updated, who);
    // A design filed for a task later (or a task turned into a design for one) makes the asking task wait, as on
    // create (VM-544).
    if (
      updated.type === 'design' &&
      updated.for_task_id &&
      (updated.for_task_id !== task.for_task_id || task.type !== 'design')
    ) {
      this.waitForDesign(updated, who);
    }
    if (statusSet) return this.setStatus(updated, patch.status!, patch.reason!.trim(), who);
    return updated.type !== task.type ? this.handBackOnTypeChange(updated, task.type, who) : updated;
  }

  /** What the milestone and the parents a task left or joined need after a write of its links (edit or restore). */
  private afterMove(before: Task, task: Task, who: TaskActor): void {
    if (before.milestone_id && before.milestone_id !== task.milestone_id) {
      this.opts.milestoneTouched?.(before.milestone_id, who.actor);
    }
    if (before.parent_id === task.parent_id) return;
    // Moved under a parent in review: the parent leaves review (task VM-247).
    if (task.parent_id) this.reopenParent(task.parent_id, task);
    // Detached or moved away (VM-1312): the old parent completes when that was its last open subtask.
    if (before.parent_id) this.settleParent(before.parent_id, task, 'moved');
  }

  /**
   * Writes the fields of an older version back (history revert and undo, SPEC §17.18) by the rules of an edit
   * (VM-2247). A link that no longer fits is left out and named in the summary: one to a deleted task or milestone, and
   * one the tasks' present links do not allow (the task then keeps its present parent). `planned`: links of the tasks
   * the same undo restores after this one, which count instead of their present ones.
   */
  restore(task: Task, values: TaskRestore, who: TaskActor, why: string, planned?: PlannedLinks): Task {
    return this.atomic(() => {
      const { depends_on, parent_id, milestone_id, ...fields } = values;
      const links: Partial<Pick<Task, 'depends_on' | 'parent_id' | 'milestone_id'>> = {};
      const left: string[] = [];
      // The parent first: it waits for this task, so the dependencies are judged with it (VM-2305).
      const kept = depends_on === undefined ? task.depends_on : [];
      const linked = (parent: string | null, deps: string[]): PlannedLinks =>
        new Map([...(planned ?? []), [task.id, { depends_on: deps, parent_id: parent }]]);
      if (parent_id !== undefined) {
        const parent = parent_id ? this.repos.tasks.get(parent_id) : undefined;
        const fits = (id: string | null) =>
          !id ||
          (!this.isBelow(id, task.id, planned) &&
            (id === task.parent_id || !this.reaches([task.id], id, linked(id, kept))));
        links.parent_id = parent?.id ?? null;
        if (parent && !fits(parent.id)) {
          left.push(`parent ${parent.key}`);
          links.parent_id = fits(task.parent_id) ? task.parent_id : null;
        }
      }
      if (depends_on !== undefined) {
        const parent = links.parent_id === undefined ? task.parent_id : links.parent_id;
        links.depends_on = depends_on.filter((id) => {
          const dep = this.repos.tasks.get(id);
          if (dep && !this.reaches([id], task.id, linked(parent, []))) return true;
          if (dep) left.push(`dependency ${dep.key}`);
          return false;
        });
      }
      if (milestone_id !== undefined) {
        links.milestone_id = milestone_id && this.repos.milestones.get(milestone_id) ? milestone_id : null;
      }
      // The task it answers may be deleted since (VM-2826).
      if (fields.for_task_id && !this.repos.tasks.get(fields.for_task_id)) fields.for_task_id = null;
      // The mark goes with the text by the rules of an edit (VM-844): a change drops the approval.
      if (fields.untrusted !== undefined && !mayRestoreMark(fields.untrusted, who)) delete fields.untrusted;
      if (fields.untrusted !== undefined && fields.untrusted !== task.untrusted) fields.trust_approved_by = null;
      const updated = this.repos.tasks.update(task.id, { ...fields, ...links }) ?? task;
      const note = left.length ? ` (left out, it would form a cycle: ${left.join(', ')})` : '';
      this.publish('task.updated', updated, who, `${task.key} ${why}${note}`, {
        fields: Object.keys(values),
        reverted: true,
      });
      this.afterMove(task, updated, who);
      return this.repos.tasks.get(task.id) ?? updated;
    });
  }

  /**
   * The kind of work a task type is in a project (VM-1596, VM-1839): an enabled research/design entry's, merge, else
   * dev. Dev runs take dev, research and design work, one kind per run.
   */
  private kindOf(projectId: string, type: TaskType): SideMode | 'merge' | 'dev' {
    return kindOfType(this.sideModesOf(projectId), type) ?? (type === 'merge' ? 'merge' : 'dev');
  }

  /**
   * A type change while a run holds the task (VM-1596/VM-1617, VM-1839): a work run that no longer takes the new type
   * hands it back — a research/design run (recorded before VM-1839) for a type its mode does not list, a dev run when
   * the kind of work changes (dev, research, design; test, merge and chat runs keep it). A running holder is steered to
   * write its handoff and release the task; one not running yet (queued, starting, idle) drops it, and a task in
   * progress that no other run holds goes back to ready, so a run of its new kind picks it up.
   */
  private handBackOnTypeChange(task: Task, fromType: TaskType, who: TaskActor): Task {
    const toKind = this.kindOf(task.project_id, task.type);
    const fromKind = this.kindOf(task.project_id, fromType);
    const to = toKind === 'dev' || toKind === 'merge' ? toKind : `dev (${toKind} task)`;
    const self = who.kind === 'run' ? who.runId : null;
    const out = (mode: RunMode) => (isSideMode(mode) ? mode !== toKind : mode === 'dev' && fromKind !== toKind);
    const holders = this.activeHolders(task).filter((r) => r.id !== self && out(r.mode));
    if (holders.length === 0) return task;
    const by = who.kind === 'run' ? `${who.mode} run ${who.runId}` : who.kind;
    const reason = `type changed from ${fromType} to ${task.type}: a ${to} run takes it now`;
    let steered = 0;
    for (const run of holders) {
      if (run.status === 'running') {
        this.opts.steerRun?.(
          run.id,
          `[VibeMachine] The ${by} changed ${task.key}'s type from ${fromType} to ${task.type}: a ${to} run takes ` +
            `it now, not this ${run.mode} run. Hand it back: commit what you have, write its handoff with your notes ` +
            `so far (\`vibem handoff ${task.key} "…"\`), release it (\`vibem task release ${task.key} -m "${reason}"\`) ` +
            'and take your next task with `vibem next`.',
        );
        steered++;
      } else {
        this.repos.runs.update(run.id, { task_ids: run.task_ids.filter((id) => id !== task.id) });
      }
    }
    const handedBack = new Set(holders.map((r) => r.id));
    const kept = this.activeHolders(task).some((r) => !handedBack.has(r.id) && r.id !== self);
    if (steered > 0 || kept || task.status !== 'in_progress') return task;
    // Nobody works on it any more: released for the mode that takes it now (the system's release, any actor).
    return this.doAct(task, 'release', who, reason, { force: true });
  }

  /**
   * The approval an untrusted task needs before it becomes work (VM-844): none when it is trusted or approved already;
   * the owner or a controller moving it on approves it (`trust_approved_by`); anyone else gets 403
   * `untrusted_needs_approval`.
   */
  private trustApproval(task: Task, who: TaskActor, what: string): { trust_approved_by?: string } {
    if (!task.untrusted || task.trust_approved_by) return {};
    if (canApproveUntrusted(who)) return { trust_approved_by: who.actor };
    throw new HttpError(
      403,
      'untrusted_needs_approval',
      `${task.key} holds untrusted external content${task.external_url ? ` (${task.external_url})` : ''}: only the ` +
        `owner or a controller can ${what} it, which approves it for work`,
      { task_id: task.id, external_url: task.external_url },
    );
  }

  /**
   * The owner or a controller sets a task's status directly (task VM-344): any transition, with a reason. The
   * bookkeeping follows the target (started/done timestamps, `waiting_on`; `blocked` and `verified` open their inbox
   * items like `block`/`verify`, items of the old status are resolved), requests release their waiters, parents
   * settle, and active runs holding the task are steered off it. Recorded as "<who> set status X → Y: reason".
   */
  private setStatus(task: Task, to: TaskStatus, reason: string, who: TaskActor): Task {
    const approval = TRUST_GATED.includes(to) ? this.trustApproval(task, who, `move to ${to}`) : {};
    const from = task.status;
    const now = new Date().toISOString();
    const created: InboxItem[] = [];
    const updated =
      this.opts.db.transaction(() => {
        const repos = this.repos;
        const base = {
          ...approval,
          status: to,
          done_at: to === 'done' ? (task.done_at ?? now) : null,
          ...(to === 'waiting' ? {} : { waiting_on: null }),
          ...(to === 'in_progress' && !task.started_at ? { started_at: now } : {}),
        };
        if (to === 'blocked') created.push(this.blockedItem(task, who, reason));
        if (to === 'verified') {
          created.push(
            repos.inbox.create({
              project_id: task.project_id,
              type: 'approval',
              title: `Approve ${task.key}: ${task.title}`.slice(0, 200),
              context: reason,
              options: [
                { key: 'approve', label: 'Approve (done)' },
                { key: 'reject', label: 'Reject (back to ready)' },
              ],
              default_option: 'approve',
              task_ids: [task.id],
              created_by: who.actor,
            }),
          );
        }
        const next = repos.tasks.update(task.id, base);
        if (next) this.checkReopened(from, next);
        // A move out of the filling work cycle leaves it, like an action's (VM-1607, VM-2241).
        return next ? cycleMoved(repos, next, from, false) : next;
      }) ?? task;
    const resolved = this.resolveStaleItems(task, updated.status, created, false);
    const by = who.kind === 'owner' ? 'owner' : 'controller';
    this.publish('task.updated', updated, who, `${task.key}: ${by} set status ${from} → ${to}: ${reason}`, {
      action: 'set_status',
      from,
      to,
      note: reason,
    });
    this.releaseHeld(updated, from, reason, who);
    this.announceItems(task, updated, who, created, resolved);
    if (updated.parent_id) this.settleParent(updated.parent_id, updated);
    this.steerHolders(updated, from, to, reason, by);
    return updated;
  }

  /**
   * A run moves a backlog task that blocks its own to ready (task VM-3161; `NarrowRights.unblock` checked that it may):
   * `current` then depends on it. Nobody claims the task: another run takes it.
   */
  unblock(task: Task, current: Task, reason: string, who: TaskActor): Task {
    this.trustApproval(task, who, 'move to ready');
    return this.atomic(() => {
      if (!current.depends_on.includes(task.id)) {
        const depends_on = [...current.depends_on, task.id];
        this.checkWaits({ ...current, depends_on }, current);
        const waiting = this.repos.tasks.update(current.id, { depends_on }) ?? current;
        this.publish('task.updated', waiting, who, `${current.key} waits for ${task.key}: ${reason}`, {
          fields: ['depends_on'],
          note: reason,
        });
      }
      const from = task.status;
      const moved = this.repos.tasks.update(task.id, { status: 'ready' }) ?? task;
      const updated = cycleMoved(this.repos, moved, from, false);
      this.publish('task.updated', updated, who, `${task.key}: ${from} → ready, it blocks ${current.key}: ${reason}`, {
        action: 'unblock',
        from,
        to: 'ready',
        note: reason,
      });
      if (updated.parent_id) this.settleParent(updated.parent_id, updated);
      return updated;
    });
  }

  /** A run raises a task that keeps the integration branch red (task VM-3161; `NarrowRights.raise` checked it). */
  raise(task: Task, priority: number, reason: string, who: TaskActor): Task {
    return this.atomic(() => {
      const updated = this.repos.tasks.update(task.id, { priority }) ?? task;
      this.publish('task.updated', updated, who, `${task.key} priority ${task.priority} → ${priority}: ${reason}`, {
        fields: ['priority'],
        note: reason,
      });
      return updated;
    });
  }

  /**
   * Active work runs that hold the task in their `task_ids` (task VM-344). A running one is steered off it (or told to
   * check it, when the task stays in its hands); one not running yet (queued, starting, idle) cannot hear a steer, so
   * the task is taken out of its `task_ids` unless it was set back to in_progress — it then picks work with `vibem
   * next` like any run. A deleted task is taken away the same way (VM-2306).
   */
  private steerHolders(
    task: Task,
    from: TaskStatus,
    to: TaskStatus | 'deleted',
    reason: string,
    by: string,
    holderIds?: string[],
  ): void {
    const runs = holderIds ? holderIds.flatMap((id) => this.repos.runs.get(id) ?? []) : this.activeHolders(task);
    const holders = runs.filter((r) => r.mode !== 'chat');
    const keep = to === 'in_progress' || (to === 'review' && from === 'in_progress');
    const next = keep
      ? 'Check whether it still needs your work before you go on.'
      : to === 'deleted'
        ? 'Stop working on it: commit what you have, name in your run summary what of it is in your branch (the task takes ' +
          'no handoff or review any more) and take your next task with `vibem next`.'
        : 'Stop working on it: commit what you have, write its handoff and take your next task with `vibem next`.';
    const what = to === 'deleted' ? `deleted ${task.key}` : `set ${task.key} from ${from} to ${to}`;
    // A test run may be in the middle of a check on a device (VM-3175): it puts everything back before it goes on.
    const leaveTest =
      'It needs no test run any more: start no further check and do not verify or reject it. First clean up what you ' +
      'started for it: stop the app or game and the processes, undo mounts and settings, remove test copies, ' +
      'containers and test machines. Then give back each test device you took (`vibem test-device release <name>`) and ' +
      'take your next task with `vibem next`; without one, write your run summary and end.';
    for (const run of holders) {
      const tells = run.mode === 'test' && !keep && to !== 'deleted' ? leaveTest : next;
      const text = `[VibeMachine] The ${by} ${what}: ${reason}\n${tells}`;
      if (run.status === 'running') {
        const withdrawn = !claimIds(run).includes(task.id); // a reopen withdrew it already
        if (!keep && !withdrawn && !(to === 'review' && run.mode === 'test')) withdraw(this.repos, run, task.id);
        this.opts.steerRun?.(run.id, text);
      } else if (to !== 'in_progress') {
        this.repos.runs.update(run.id, { task_ids: run.task_ids.filter((id) => id !== task.id) });
      }
    }
  }

  delete(task: Task, who: TaskActor): void {
    this.atomic(() => this.doDelete(task, who));
  }

  private doDelete(task: Task, who: TaskActor): void {
    // Read before the delete: deleting an already settled subtask changes nothing for the parent.
    const parent = task.parent_id ? this.repos.tasks.get(task.parent_id) : undefined;
    const wasOpen = parent && !subtaskSettled(task.status, this.completeParentOn(parent.project_id));
    // The runs working on it are told, as at a cancel (VM-2306); listers of a review may be stale (VM-2023).
    const held =
      task.status === 'in_progress' || task.status === 'ready'
        ? this.activeHolders(task).flatMap((r) => (who.kind === 'run' && r.id === who.runId ? [] : [r.id]))
        : [];
    this.opts.db.transaction(() => {
      // Drop the task from other tasks' dependencies (they may live in other projects).
      for (const t of this.repos.tasks.dependents(task.id)) {
        this.repos.tasks.update(t.id, { depends_on: t.depends_on.filter((d) => d !== task.id) });
      }
      for (const child of this.repos.tasks.children(task.id)) this.repos.tasks.update(child.id, { parent_id: null });
      for (const t of this.repos.tasks.filedFor(task.id)) this.repos.tasks.update(t.id, { for_task_id: null });
      for (const t of this.repos.tasks.duplicatesOf(task.id)) this.repos.tasks.update(t.id, { duplicate_of: null });
      this.repos.tasks.delete(task.id);
    });
    if (task.type === 'request') this.releaseWaiters(task, 'deleted', undefined, who);
    const deleted = this.opts.events?.publish({
      type: 'task.deleted',
      project_id: task.project_id,
      actor: who.actor,
      summary: `${task.key} deleted: ${task.title}`,
      task_id: task.id,
      data: { id: task.id, key: task.key },
    });
    if (deleted) this.repos.history?.linkEvent('task', task.id, deleted.seq);
    if (held.length) {
      this.steerHolders(task, task.status, 'deleted', task.title, who.kind === 'owner' ? 'owner' : 'controller', held);
    }
    // The third way an open subtask leaves its parent, next to detaching and moving (VM-2242).
    if (parent && wasOpen) this.settleParent(parent.id, task, 'deleted');
    if (task.milestone_id) this.opts.milestoneTouched?.(task.milestone_id, who.actor);
    this.opts.taskSettled?.(task.project_id, who.actor);
  }

  /** Whether `act` would accept the move from the task's current status (role and transition rules). */
  canAct(task: Task, action: TaskAction, who: TaskActor): boolean {
    try {
      this.checkAction(task, action, who);
      return true;
    } catch (err) {
      if (err instanceof HttpError) return false;
      throw err;
    }
  }

  /** Status action (SPEC §4.3). Throws 403 for actions the caller's role may not take, 409 for illegal moves. */
  /**
   * `opts.blockedBy`: the task is blocked by an existing (blocking) inbox item, so `block` creates no `blocked` item
   * of its own (task 23).
   */
  act(
    task: Task,
    action: TaskAction,
    who: TaskActor,
    note?: string,
    /**
     * `duplicateOf`: the task a cancelled one duplicates (tasks VM-243, VM-2826). `atDispatch`: the master starting a run's task when it
     * dispatches the run (VM-195, VM-1606) — recorded as `at_dispatch` so it is not the run's progress (VM-1883).
     */
    opts: {
      blockedBy?: InboxItem;
      duplicateOf?: string;
      atDispatch?: boolean;
      /** The run whose own blocking inbox item parks the task (VM-2047): it keeps the task and is not steered. */
      byRun?: string;
      /** A reopen that only passes `ready` (a restore on its way to the backlog): approves no untrusted task. */
      passing?: boolean;
      planned?: PlannedLinks;
    } = {},
  ): Task {
    // A run starting a task the master already started for it at dispatch (a merge run's, VM-195; a dev run's first,
    // VM-1606) gets it as it is: `start` is idempotent for the run that holds it.
    if (action === 'start' && who.kind === 'run' && who.runId && task.status === 'in_progress') {
      const fresh = this.repos.tasks.get(task.id);
      if (fresh?.status === 'in_progress' && holds(this.repos, this.repos.runs.get(who.runId), fresh)) return fresh;
    }
    const repeated = this.repeatedAction(task, action, who);
    if (repeated) return repeated;
    return this.atomic(() => this.doAct(task, action, who, note, opts));
  }

  /**
   * Review and verify repeated by the run that holds the task (VM-1772: a retry after a lost answer, a second
   * `vibem task review`): the task as it is now, or null when the action is not a repeat. Callers answer it instead of
   * a transition error.
   */
  repeatedAction(task: Pick<Task, 'id'>, action: TaskAction, who: TaskActor): Task | null {
    if (who.kind !== 'run' || (action !== 'review' && action !== 'verify')) return null;
    const fresh = this.repos.tasks.get(task.id);
    // A verify that filed the owner's part of a split check (VM-3124) left the task waiting on this run's card.
    const filed =
      action === 'verify' && fresh?.status === 'waiting' && fresh.waiting_on
        ? this.repos.inbox.get(fresh.waiting_on)?.run_id === who.runId
        : false;
    if (!fresh || !(filed || REPEATED[action].includes(fresh.status))) return null;
    return holds(this.repos, this.repos.runs.get(who.runId), fresh) ? fresh : null;
  }

  /**
   * Exclusive claims (tasks VM-333, VM-1772): a run may not work on a task another active run holds — start, review,
   * release or a handoff of a ready/in-progress task held by another work run (dev, merge, research, design), verify or
   * reject of a task in review another test run holds. The current holder is exempt. A task the
   * run filed itself is not (VM-1940): while nobody else holds it the run may start, hand off and review it (VM-881),
   * but once another live run holds it the filer gets the same 409 as any other run. A run that lost a race (the task already moved on in another run's hands) hears who took it
   * instead of a bare transition error. 409 `taken_by_run` with the holder.
   */
  checkClaim(task: Task, who: TaskActor, action: TaskAction | 'handoff' | 'wait_owner' | 'wait'): void {
    if (who.kind !== 'run' || who.mode === 'chat' || who.mode === 'controller') return;
    const run = this.repos.runs.get(who.runId);
    if (!run) return;
    // A test run's `done` closes a review like verify does, so it passes verify's checks (VM-2009).
    const testAction = action === 'verify' || action === 'reject' || (action === 'done' && run.mode === 'test');
    if (testAction && run.mode === 'test') this.checkTestScope(task, run);
    if (holds(this.repos, run, task)) return;
    const workAction = action === 'start' || action === 'review' || action === 'release' || action === 'handoff';
    // Parking a task (block, an owner check, a wait for another project's request, VM-2360) takes it out of its holder's
    // hands: only the holder does it (VM-2009).
    const parkAction = action === 'block' || action === 'wait_owner' || action === 'wait';
    if (!testAction && !workAction && !parkAction) return;
    const others = this.activeHolders(task).filter((r) => r.id !== run.id && r.mode !== 'chat');
    let holder: Run | undefined;
    if (testAction || (parkAction && task.status === 'review')) {
      holder = others.find((r) => r.mode === 'test');
    } else if (parkAction && task.status !== 'in_progress' && task.status !== 'ready') {
      holder = undefined;
    } else if (task.status === 'in_progress') {
      holder = others.find((r) => r.mode !== 'test');
    } else if (task.status === 'ready') {
      // A ready task is held only by a run started for it that has not begun (VM-1772): a running run still listing
      // it was steered off it (a rejection, a release) and may not come back to it.
      holder = others.find((r) => r.mode !== 'test' && (r.status === 'queued' || r.status === 'starting'));
    } else if (action !== 'handoff') {
      // A start or review of a task that already moved on (review, done …): the run that holds it took it.
      holder = others.find((r) => r.mode !== 'test') ?? others[0];
    }
    if (!holder) {
      if (action !== 'handoff' && run.stamps.withdrawn_task_ids?.includes(task.id))
        throw HttpError.conflict(`${task.key} was handed back by this run; take another task with \`vibem next\``);
      return;
    }
    const verbs: Partial<Record<typeof action, string>> = {
      handoff: 'write the handoff of',
      wait_owner: 'send to an owner check',
      wait: 'let wait for a request',
    };
    const verb = verbs[action] ?? action;
    throw new HttpError(
      409,
      'taken_by_run',
      `${task.key} is taken by ${holder.mode} run ${holder.id} (${task.status}); a run does not ${verb} a task another ` +
        `run holds — leave it and take your next task with \`vibem next\` (a finding for it: vibem task note ${task.key})`,
      { reason: 'taken_by_run', key: task.key, run_id: holder.id, mode: holder.mode, action, status: task.status },
    );
  }

  /**
   * A parallel test session verifies only what its checkout holds (VM-1962): a task that reached review or
   * was merged after the session started ({@link reviewedAfterCheckout}, as `tasks/next` filters it) waits for the next
   * pass. 409 `conflict` (`details.reason: not_in_checkout`). A later session, whose checkout has the work, verifies it.
   */
  private checkTestScope(task: Task, run: Run): void {
    if (!reviewedAfterCheckout(this.repos, run, task)) return;
    throw new HttpError(
      409,
      'conflict',
      `${task.key} reached review or was merged after this test session started: its work is not ` +
        `in this session's checkout, so it waits for the next test pass — leave it and take your next task with ` +
        '`vibem next`',
      { reason: 'not_in_checkout', key: task.key, run_id: run.id },
    );
  }

  private claimForRun(runId: string, taskId: string): void {
    const run = this.repos.runs.get(runId);
    if (run && !run.task_ids.includes(taskId)) this.repos.runs.update(runId, { task_ids: [...run.task_ids, taskId] });
  }

  private unclaimForRun(runId: string, taskId: string): void {
    const run = this.repos.runs.get(runId);
    if (run?.task_ids.includes(taskId)) {
      this.repos.runs.update(runId, { task_ids: run.task_ids.filter((id) => id !== taskId) });
    }
  }

  /**
   * A run's `cancel` (tasks VM-243, VM-885, SPEC §12.1 `tasks.cancel_duplicate`): a `backlog` or `ready` task, whoever
   * filed it, that no other active run holds, with a reason and the task it duplicates (another task of the project
   * that is open or done). Returns that task.
   */
  private checkRunCancel(
    task: Task,
    who: Extract<TaskActor, { kind: 'run' }>,
    note: string | undefined,
    duplicateOf: string | undefined,
  ): Task {
    if (!FROM.cancel.includes(task.status)) {
      throw new HttpError(409, 'invalid_transition', `cannot cancel a task that is ${task.status}`, {
        from: task.status,
        action: 'cancel',
      });
    }
    if (!DUPLICATE_CANCEL_FROM.includes(task.status)) {
      throw new HttpError(
        403,
        'forbidden',
        `a run cancels only backlog or ready duplicates; ${task.key} is ${task.status} — write a note ` +
          `(vibem task note ${task.key}) or ask the project controller`,
        { action: 'cancel', mode: who.mode, from: task.status },
      );
    }
    const holder = this.activeHolders(task).find((r) => r.id !== who.runId);
    if (holder) {
      throw new HttpError(
        403,
        'forbidden',
        `${task.key} is held by ${holder.mode} run ${holder.id}; a run cancels only duplicates no other run holds — ` +
          `write a note (vibem task note ${task.key}) or ask the project controller`,
        { action: 'cancel', mode: who.mode, run_id: holder.id },
      );
    }
    if (!note?.trim()) throw HttpError.badRequest('cancelling a duplicate needs a reason (-m/--message)');
    if (!duplicateOf) throw HttpError.badRequest('cancelling a duplicate needs duplicate_of (--duplicate-of <KEY>)');
    return this.duplicateTarget(task, duplicateOf);
  }

  /** The task a cancelled one duplicates: another task of the project that is not cancelled itself (400 otherwise). */
  private duplicateTarget(task: Task, duplicateOf: string): Task {
    const original = this.repos.tasks.resolve(duplicateOf);
    if (!original || original.project_id !== task.project_id || original.id === task.id) {
      throw new HttpError(400, 'validation_failed', `duplicate_of ${duplicateOf} is not another task of this project`, {
        field: 'duplicate_of',
      });
    }
    if (original.status === 'cancelled') {
      throw new HttpError(
        400,
        'validation_failed',
        `duplicate_of ${original.key} is cancelled; name the open or done task this one duplicates`,
        { field: 'duplicate_of' },
      );
    }
    return original;
  }

  /** Active runs (any mode but controller) that hold the task in their `task_ids`. */
  private activeHolders(task: Pick<Task, 'id' | 'project_id'>): Run[] {
    return activeHolders(this.repos, task);
  }

  /**
   * A merge, research or design run starts only what the scheduler would give its mode (task VM-885, SPEC §12.1
   * `tasks.start`): merge runs merge tasks, research/design runs (recorded before VM-1839) their mode's task types, a
   * dev run that holds tasks only tasks of its kind (VM-1839: dev, research or design work); a task already in the
   * run's `task_ids` (a run started for it) always. Chat runs are not limited; an explicit `tasks.start: allow` lifts it.
   */
  private checkModeStart(task: Task, who: Extract<TaskActor, { kind: 'run' }>): void {
    const mode = who.mode;
    if (mode !== 'merge' && mode !== 'dev' && !isSideMode(mode)) return;
    const run = this.repos.runs.get(who.runId);
    if (holds(this.repos, run, task)) return;
    const routes = this.sideModesOf(task.project_id);
    const taskKind = kindOfType(routes, task.type) ?? 'dev';
    // A dev run's kind (VM-1839): any while it holds no task.
    const kind = mode === 'dev' ? (run ? runKind(routes, run, (id) => this.repos.tasks.get(id)?.type) : null) : mode;
    if (mode === 'dev' && run?.mode === 'dev') this.checkProfileStart(task, run);
    if (kind === null || (mode === 'dev' && taskKind === kind)) return;
    const types: readonly string[] =
      kind === 'merge' ? ['merge'] : kind === 'dev' ? [] : (routes.find((r) => r.mode === kind)?.types ?? [kind]);
    if (types.includes(task.type)) return;
    if (this.granted(who, 'tasks.start', task.project_id)) return;
    // The rule of the research/design harnesses (VM-1596): code such a task asks for is filed as dev tasks, not done here.
    const rule =
      kind === 'research' || kind === 'design'
        ? `; if your ${kind} task needs this work, finish your analysis, file the implementation as dev tasks ` +
          '(`vibem task add … --type feature|bug|chore --milestone … --acc …`) and hand over with "implementation ' +
          'filed as <KEYS>"'
        : '';
    const what =
      kind === 'dev'
        ? `a dev run that works on dev tasks starts no ${taskKind} task (its own rules: a run without other work takes it)`
        : `a ${mode === 'dev' ? `dev run of ${kind} work` : `${mode} run`} starts only ${types.join('/')} tasks`;
    throw new HttpError(
      403,
      'forbidden',
      `${what}; ${task.key} is a ${task.type} task — take your work with \`vibem next\`${rule}`,
      { action: 'start', mode, types: [...types], ...(rule ? { hint: rule.slice(2) } : {}) },
    );
  }

  /**
   * A dev run starts only tasks of its own run profile (VM-1912): `stamps.run_profile` against the task's effective
   * profile (its own, else its open lane's) — a plain run no profiled task, a profiled run only its profile's.
   */
  private checkProfileStart(task: Task, run: Run): void {
    const lanes = this.repos.lanes?.list(task.project_id, { status: 'open' }) ?? [];
    const lane = lanes.find((l) => this.opts.laneScope?.(task.project_id, l.id)?.only?.has(task.id)) ?? null;
    const profile = effectiveRunProfile(task, lane);
    const key = runProfileKey(profile);
    const own = run.stamps?.run_profile ?? null;
    if (key === own && !strictPinMet(profile, run, this.repos.accounts)) {
      // Same profile key, but this run fell back from the pinned account and the task allows no fallback (VM-1960).
      throw new HttpError(
        409,
        'conflict',
        `${task.key} runs only on its pinned ${profile?.account ?? profile?.model} (its run profile allows no ` +
          `fallback), but this run fell back to another account or model: take your work with \`vibem next\` ` +
          '(the scheduler starts a run for it once the pin can take it)',
        { reason: 'run_profile_mismatch', task: task.key, task_profile: key, run_profile: own, pin: 'strict' },
      );
    }
    if (key === own) return;
    throw new HttpError(
      409,
      'conflict',
      `${task.key} ${key === null ? 'has no run profile' : `runs with its run profile (${key})`} but this run was ` +
        `started ${own === null ? 'without one' : `for ${own}`}: a run never mixes run profiles — take your work with ` +
        '`vibem next` (the scheduler starts a run for it)',
      { reason: 'run_profile_mismatch', task: task.key, task_profile: key, run_profile: own },
    );
  }

  /** A run releases only a task it holds (task VM-885, SPEC §12.1 `tasks.release`). */
  private checkRunRelease(task: Task, who: Extract<TaskActor, { kind: 'run' }>): void {
    if (holds(this.repos, this.repos.runs.get(who.runId), task)) return;
    const holder = this.activeHolders(task)[0];
    throw new HttpError(
      403,
      'forbidden',
      `a run releases only a task it holds; ${task.key} is ${holder ? `held by ${holder.mode} run ${holder.id}` : 'not yours'}` +
        ` — write a note (vibem task note ${task.key}) or ask the project controller`,
      { action: 'release', mode: who.mode, ...(holder ? { run_id: holder.id } : {}) },
    );
  }

  private checkAction(task: Task, action: TaskAction, who: TaskActor): void {
    // permissions.<role> (VM-898): an explicit layer value decides, else the run's mode list (= the shipped default).
    const legacy = who.kind !== 'run' || RUN_ACTIONS[who.mode === 'test' ? 'test' : 'dev'].includes(action);
    if (!this.permitted(who, ACTION_CAPABILITY[action], task.project_id, legacy)) {
      if (who.kind !== 'run') throw new HttpError(403, 'forbidden', `you cannot ${action} a task`, { action });
      throw new HttpError(403, 'forbidden', `a ${who.mode} run cannot ${action} a task`, { action, mode: who.mode });
    }
    const from = task.status;
    const privileged = who.kind !== 'run';
    const legal = action === 'done' && privileged ? OWNER_DONE_FROM : FROM[action];
    if (!legal.includes(from)) {
      throw new HttpError(409, 'invalid_transition', `cannot ${action} a task that is ${from}`, { from, action });
    }
    if (who.kind === 'run' && action === 'start') this.checkModeStart(task, who);
    if (who.kind === 'run' && action === 'release') this.checkRunRelease(task, who);
    if (action === 'done' && !privileged && (from === 'verified' || task.owner_review)) {
      throw new HttpError(409, 'invalid_transition', `${task.key} needs owner review: use verify`, { from, action });
    }
    // A container (task VM-108): runs do not start it, nobody reviews or completes it while subtasks are open.
    if (CONTAINER_REFUSED.includes(action) || (action === 'start' && !privileged)) {
      const open = this.openSubtasks(task);
      if (open.length) {
        throw new HttpError(
          409,
          'open_subtasks',
          `${task.key} has open subtasks (${open.map((t) => `${t.key} ${t.status}`).join(', ')}); it completes on its own when they are ${this.completeParentOn(task.project_id)}`,
          { action, subtasks: open.map((t) => ({ id: t.id, key: t.key, status: t.status })) },
        );
      }
    }
  }

  /** The status every subtask must reach before its parent counts as settled (task VM-108). */
  private completeParentOn(projectId: string): 'done' | 'review' {
    return this.opts.completeParentOn?.(projectId) ?? 'done';
  }

  /**
   * Subtasks that keep `task` open (task VM-108): not cancelled and not yet at `review.complete_parent_on` (`done`;
   * with `review`, a subtask in review or verified counts as settled too).
   */
  /**
   * Ready dev tasks of a stream (a lane's ULID, null = the main stream, undefined = the whole project) held back only
   * by open subtasks, with the subtasks that are `ready` and the mode each would run in (its side mode when its type
   * routes to one, else dev; task VM-770: the scheduler says when no node can run that mode instead of "no work").
   */
  blockedParents(
    projectId: string,
    lane?: string | null,
  ): { parent: Task; subtasks: { task: Task; mode: string }[] }[] {
    const scope = lane !== undefined ? this.opts.laneScope?.(projectId, lane) : undefined;
    const inScope = (id: string) => !scope || (scope.only ? scope.only.has(id) : !scope.except?.has(id));
    // Research and design tasks are dev work since VM-1839.
    const modeOf = (t: Task) => (t.type === 'merge' ? 'merge' : 'dev');
    const out: { parent: Task; subtasks: { task: Task; mode: string }[] }[] = [];
    for (const t of this.repos.tasks.list(projectId, { status: 'ready' })) {
      if (t.type === 'merge' || !inScope(t.id)) continue;
      const open = this.openSubtasks(t);
      if (!open.length) continue;
      const ready = open.filter((c) => c.status === 'ready');
      if (ready.length) out.push({ parent: t, subtasks: ready.map((c) => ({ task: c, mode: modeOf(c) })) });
    }
    return out;
  }

  openSubtasks(task: Pick<Task, 'id' | 'project_id'>): Task[] {
    const children = this.repos.tasks.children(task.id);
    // Most tasks have none: resolving the config for each candidate of tasks/next cost ~14 % of the call (VM-1213).
    if (!children.length) return children;
    const completeOn = this.completeParentOn(task.project_id);
    return children.filter((c) => !subtaskSettled(c.status, completeOn));
  }

  /**
   * Completes a parent whose subtasks are all settled (task VM-108), inside the subtask's transaction: `done`, or
   * `review` when the parent has acceptance criteria of its own or parents complete on `review` (a test run then
   * verifies it). A parent without live subtasks (all cancelled) or already closed is left alone. Grandparents follow
   * through the same path. `left`: `child` was detached or moved under another parent (VM-1312), or deleted
   * (VM-2242), not settled.
   */
  private settleParent(parentId: string, child: Task, left?: 'moved' | 'deleted'): void {
    const parent = this.repos.tasks.get(parentId);
    if (parent && (parent.status === 'review' || parent.status === 'verified')) {
      this.reopenParent(parent.id, child);
      return;
    }
    if (!parent || ['done', 'cancelled'].includes(parent.status)) return;
    const live = this.repos.tasks.children(parent.id).filter((c) => c.status !== 'cancelled');
    if (!live.length || this.openSubtasks(parent).length) return;
    const ownWork = parent.acceptance.length > 0 || this.completeParentOn(parent.project_id) === 'review';
    const how =
      left === 'deleted'
        ? 'was deleted'
        : child.parent_id
          ? `moved under ${this.repos.tasks.get(child.parent_id)?.key ?? 'another task'}`
          : 'was detached';
    const last = left ? `the last open one, ${child.key}, ${how}` : `last: ${child.key}`;
    const note = `All subtasks are ${ownWork ? 'settled' : 'done'} (${last}).`;
    this.doAct(parent, ownWork ? 'review' : 'done', SYSTEM, note, { force: true });
  }

  /**
   * A parent in review (or verified) that has an open subtask again — one was added or moved under it, or one was
   * reopened — goes back to `ready` (task VM-247): a container no test run can verify (409 `open_subtasks`) and no
   * review-stuck alarm should count. No attempt is spent; it is offered to no run while the subtask is open and returns
   * to review (or done) through {@link settleParent} when its subtasks settle. An open approval item is resolved.
   */
  private reopenParent(parentId: string, child: Task): void {
    const parent = this.repos.tasks.get(parentId);
    if (!parent || (parent.status !== 'review' && parent.status !== 'verified')) return;
    if (!this.openSubtasks(parent).length) return;
    const from = parent.status;
    const why = `Back to ready from ${from}: subtask ${child.key} is open; it completes on its own when its subtasks are ${this.completeParentOn(parent.project_id)}.`;
    const resolved: InboxItem[] = [];
    const updated =
      this.opts.db.transaction(() => {
        resolved.push(...this.resolveStaleItems(parent, 'ready', [], false));
        return this.repos.tasks.update(parent.id, { status: 'ready' });
      }) ?? parent;
    this.publish('task.updated', updated, SYSTEM, `${parent.key}: ${from} → ready (subtask ${child.key} is open)`, {
      action: 'reopen_parent',
      from,
      to: 'ready',
      note: why,
    });
    this.announceItems(parent, updated, SYSTEM, [], resolved);
    // A grandparent in review follows.
    if (updated.parent_id) this.reopenParent(updated.parent_id, updated);
  }

  private doAct(
    task: Task,
    action: TaskAction,
    who: TaskActor,
    note?: string,
    /** `force`: the system completing a parent (task VM-108) — no role or source-status check. */
    opts: {
      blockedBy?: InboxItem;
      force?: boolean;
      duplicateOf?: string;
      atDispatch?: boolean;
      byRun?: string;
      passing?: boolean;
      /** Links of tasks the same undo restores after this one (as in {@link restore}). */
      planned?: PlannedLinks;
    } = {},
  ): Task {
    // A run cancels only a backlog/ready duplicate no other run holds (tasks VM-243, VM-885); the note records what it
    // duplicates and the owner gets a notice with Reopen.
    let duplicate: Task | undefined;
    let byRunRule = false;
    if (
      !opts.force &&
      who.kind === 'run' &&
      action === 'cancel' &&
      !this.granted(who, 'tasks.cancel', task.project_id)
    ) {
      if (!this.permitted(who, 'tasks.cancel_duplicate', task.project_id, true)) {
        throw new HttpError(403, 'forbidden', `a ${who.mode} run cannot cancel a task`, {
          action,
          mode: who.mode,
          capability: 'tasks.cancel_duplicate',
        });
      }
      duplicate = this.checkRunCancel(task, who, note, opts.duplicateOf);
      byRunRule = true;
      note = `Duplicate of ${duplicate.key}: ${note!.trim()}`;
    } else if (!opts.force) {
      // Role refusals come first; a transition error of a run that lost a race names who took the task (VM-1772).
      try {
        this.checkAction(task, action, who);
      } catch (err) {
        if (err instanceof HttpError && err.code === 'invalid_transition') this.checkClaim(task, who, action);
        throw err;
      }
      this.checkClaim(task, who, action);
      // Whoever may cancel any task may name the one it duplicates (VM-2826); a reason is not required then.
      if (action === 'cancel' && opts.duplicateOf) {
        duplicate = this.duplicateTarget(task, opts.duplicateOf);
        note = `Duplicate of ${duplicate.key}${note?.trim() ? `: ${note.trim()}` : ''}`;
      }
    }
    // Giving a task back says why (task VM-885): the next run reads it.
    if (action === 'release' && !note?.trim()) {
      throw HttpError.badRequest(`releasing ${task.key} needs a reason (-m/--message)`);
    }
    // Starting or reopening an untrusted task nobody approved needs the owner or a controller (VM-844); doing it
    // approves it.
    const approval =
      !opts.force && !opts.passing && (action === 'start' || action === 'reopen')
        ? this.trustApproval(task, who, action)
        : {};
    const from = task.status;

    const now = new Date().toISOString();
    const created: InboxItem[] = [];
    const resolved: InboxItem[] = [];
    // The owner's or a controller's move of a task off in_progress or ready (cancel, block, reopen, …) steers the
    // runs holding it, like a status edit (VM-344, VM-2023). Taken before the move: a reopen withdraws them. Moves
    // off review are left out: its listers may be stale (a rejected task's builder must not be told to stop).
    const steered =
      who.kind !== 'run' && action !== 'release' && (from === 'in_progress' || from === 'ready')
        ? this.activeHolders(task)
            .map((r) => r.id)
            .filter((id) => id !== opts.byRun)
        : [];
    const updated =
      this.opts.db.transaction(() => {
        if (approval.trust_approved_by) task = this.repos.tasks.update(task.id, approval) ?? task;
        const next = this.applyAction(task, action, who, now, created, note, opts.blockedBy, duplicate?.id);
        if (next) this.checkReopened(from, next, opts.planned);
        // A task a run acts on is the run's task (task 301): summaries, memory links, handoff enforcement and
        // `vibem next` of that run follow `run.task_ids`. A released task leaves them (task VM-885).
        if (who.kind === 'run' && action === 'release') this.unclaimForRun(who.runId, task.id);
        else if (who.kind === 'run') this.claimForRun(who.runId, task.id);
        if (action === 'reject' || action === 'reopen' || (action === 'start' && who.kind === 'run')) {
          for (const holder of this.activeHolders(task)) {
            if (action === 'start' && who.kind === 'run' && holder.id === who.runId) continue;
            withdraw(this.repos, holder, task.id);
          }
        }
        if (duplicate && byRunRule && next && who.kind === 'run')
          created.push(this.duplicateNotice(next, duplicate, from, note!, who));
        resolved.push(...this.resolveStaleItems(task, next?.status ?? task.status, created, action === 'block'));
        // Work cycles (VM-1607): a dev run's start joins the filling cycle, a move back out of it leaves.
        const devStart = action === 'start' && who.kind === 'run' && who.mode === 'dev';
        return next ? cycleMoved(this.repos, next, from, devStart) : next;
      }) ?? task;
    const settledParent = updated.parent_id && from !== updated.status ? updated.parent_id : null;

    // The owner or a controller closes a task in review (VM-3175): no test run verifies it, which the history says, and
    // the test runs that have it leave it.
    const untested =
      who.kind !== 'run' && from === 'review' && (updated.status === 'done' || updated.status === 'verified');
    const testers = untested ? this.activeHolders(task).filter((r) => r.mode === 'test') : [];
    const recorded =
      untested && action === 'done' && this.kindOf(task.project_id, task.type) !== 'design'
        ? `${NO_TEST_RUN_PREFIX}closed by ${who.actor}${note?.trim() ? `: ${note.trim()}` : ''}`
        : note;
    // A verify without a browser check names its reason in the summary the Activity page shows (task VM-161).
    // So does one without a test run (VM-2736).
    const reason = [NO_BROWSER_PREFIX, NO_TEST_RUN_PREFIX].some((p) => recorded?.startsWith(p))
      ? ` — ${recorded!.slice(0, 200)}`
      : '';
    const notice = duplicate ? created.find(isDuplicateNotice) : undefined;
    this.publish('task.updated', updated, who, `${task.key}: ${from} → ${updated.status} (${action})${reason}`, {
      action,
      from,
      to: updated.status,
      ...(recorded ? { note: recorded } : {}),
      // Audit of a duplicate cancel (tasks VM-885, VM-2826): what it duplicates and, for a run's, the owner's notice.
      ...(duplicate ? { duplicate_of: duplicate.key, notice_id: notice?.id ?? null } : {}),
      ...(opts.atDispatch ? { at_dispatch: true } : {}),
    });
    if (action === 'release' && from !== updated.status) {
      this.opts.events?.publish({
        type: 'task.released',
        project_id: task.project_id,
        actor: who.actor,
        summary: `${task.key} released by ${who.actor}: ${note!.trim().slice(0, 200)}`,
        task_id: task.id,
        data: { task: updated, note: note!.trim() },
      });
      // The owner or a controller released it: the runs holding it leave it (VM-344's steer path).
      if (who.kind !== 'run') {
        this.steerHolders(updated, from, updated.status, note!.trim(), who.kind === 'owner' ? 'owner' : 'controller');
      }
    }
    if (steered.length && from !== updated.status && updated.status !== 'in_progress') {
      const why = note?.trim() || `${action} without a note`;
      this.steerHolders(updated, from, updated.status, why, who.kind === 'owner' ? 'owner' : 'controller', steered);
    }
    if (testers.length) {
      const why = (recorded ?? action).slice(0, 500);
      const by = who.kind === 'owner' ? 'owner' : 'controller';
      this.steerHolders(
        updated,
        from,
        updated.status,
        why,
        by,
        testers.map((r) => r.id),
      );
    }
    this.releaseHeld(updated, from, note, who);
    this.announceItems(task, updated, who, created, resolved);
    if (action === 'review' && from !== updated.status && updated.for_task_id) this.reportFindings(updated, who);
    // The subtask's events come first, then its parent's completion (same transaction).
    if (settledParent) this.settleParent(settledParent, updated);
    return updated;
  }

  /**
   * Inbox items follow the task (task 127): a `blocked` item lives while the task is blocked, an `approval` item while
   * it is verified. Leaving that status (or blocking again: `reblock`) resolves the old items.
   */
  private resolveStaleItems(task: Task, status: TaskStatus, created: InboxItem[], reblock: boolean): InboxItem[] {
    const stale = this.repos.inbox.list({ project_id: task.project_id, status: 'open' }).filter(
      (i) =>
        i.task_ids.includes(task.id) &&
        !created.some((c) => c.id === i.id) &&
        ((i.type === 'blocked' && (status !== 'blocked' || reblock)) ||
          (i.type === 'approval' && i.gate === null && status !== 'verified') ||
          // A design's review item lives while the design is in review (VM-218).
          (i.type === 'approval' && i.gate === DESIGN_GATE && i.task_ids[0] === task.id && status !== 'review') ||
          // A variants review (VM-504) lives while every variant it shows is in review.
          (isVariantsReview(i) && reviewedVariants(i).includes(task.id) && status !== 'review')),
    );
    const resolved: InboxItem[] = [];
    for (const i of stale) {
      const r = this.repos.inbox.update(i.id, { status: 'resolved' });
      if (r) resolved.push(r);
    }
    return resolved;
  }

  private announceItems(task: Task, updated: Task, who: TaskActor, created: InboxItem[], resolved: InboxItem[]): void {
    for (const item of resolved) {
      this.opts.events?.publish({
        type: 'inbox.resolved',
        project_id: item.project_id,
        actor: who.actor,
        summary: `${item.title} (resolved: ${task.key} is ${updated.status})`,
        data: item,
      });
    }
    for (const item of created) {
      this.opts.events?.publish({
        type: 'inbox.created',
        project_id: item.project_id,
        actor: who.actor,
        summary: item.title,
        data: item,
      });
    }
  }

  private applyAction(
    task: Task,
    action: TaskAction,
    who: TaskActor,
    now: string,
    created: InboxItem[],
    note: string | undefined,
    blockedBy?: InboxItem,
    duplicateOf?: string,
  ): Task | undefined {
    const repos = this.repos;
    switch (action) {
      case 'start':
        return repos.tasks.update(task.id, {
          status: 'in_progress',
          started_at: task.started_at ?? now,
          waiting_on: null,
        });
      case 'review':
        // A finished design goes to its reviewer (VM-523, VM-218: `task_types.design.approval`), not to tests — sent by the
        // dev run that drew it (VM-1839; a design run before), or by the owner or a controller for it (VM-939: e.g.
        // while the run could not). With the design rules off a design task is plain dev work.
        if (
          task.type === 'design' &&
          (who.kind !== 'run' || who.mode === 'design' || who.mode === 'dev') &&
          this.kindOf(task.project_id, task.type) === 'design'
        ) {
          // A design variant (VM-504) waits in review for its siblings; the last one makes the one item for all.
          if (isVariant(task)) {
            const updated = repos.tasks.update(task.id, { status: 'review' });
            const item = updated ? this.variantsReviewItem(updated, who) : null;
            if (item) created.push(item);
            return updated;
          }
          const approval = this.designApproval(task.project_id);
          created.push(this.designReviewItem(task, who, note, approval));
          if (approval === 'none')
            return repos.tasks.update(task.id, { status: 'done', done_at: now, waiting_on: null });
          return repos.tasks.update(task.id, { status: 'review' });
        }
        if (this.opts.requireTestVerification?.(task.project_id) === false) {
          const why = 'Test verification is off for this project (require_test_verification: false).';
          if (task.owner_check) {
            // Nobody will do the run's part (VM-3124): the owner gets the whole check and why.
            const card = this.ownerCard(task, task.owner_check, who, why);
            created.push(card);
            return repos.tasks.update(task.id, { status: 'waiting', waiting_on: card.id, owner_check: null });
          }
          return this.applyAction(task, 'verify', who, now, created, note ? `${note}\n\n${why}` : why);
        }
        return repos.tasks.update(task.id, { status: 'review' });
      case 'verify': {
        // The run's part of a split owner check is done: now the owner's (VM-3124). The owner's own verify is both.
        const waiting = who.kind === 'owner' ? null : this.ownerPart(task, who, created, note);
        if (waiting) return waiting;
        if (!task.owner_review) return repos.tasks.update(task.id, { status: 'done', done_at: now, owner_check: null });
        created.push(
          repos.inbox.create({
            project_id: task.project_id,
            type: 'approval',
            title: `Approve ${task.key}: ${task.title}`.slice(0, 200),
            context: note ?? 'The test run verified the acceptance criteria; owner review is required.',
            options: [
              { key: 'approve', label: 'Approve (done)' },
              { key: 'reject', label: 'Reject (back to ready)' },
            ],
            default_option: 'approve',
            task_ids: [task.id],
            ...(who.kind === 'run' ? { run_id: who.runId } : {}),
            created_by: who.actor,
          }),
        );
        return repos.tasks.update(task.id, { status: 'verified', owner_check: null });
      }
      case 'done': {
        const waiting = who.kind === 'run' ? this.ownerPart(task, who, created, note) : null;
        if (waiting) return waiting;
        return repos.tasks.update(task.id, { status: 'done', done_at: now, waiting_on: null, owner_check: null });
      }
      case 'reject': {
        // Rejecting a parent because its subtasks are still open costs no attempt (task VM-108).
        if (this.openSubtasks(task).length) {
          const why = 'Back to ready: its subtasks are still open; it completes on its own when they are finished.';
          return repos.tasks.update(task.id, { status: 'ready', handoff: note ? `${why} ${note}` : task.handoff });
        }
        const attempts = task.attempts + 1;
        const handoff = note ? `Rejected (attempt ${attempts}): ${note}` : task.handoff;
        if (attempts >= task.max_attempts) {
          created.push(
            this.blockedItem(
              task,
              who,
              `Rejected ${attempts} times (max ${task.max_attempts}).${note ? ` Last rejection: ${note}` : ''}`,
            ),
          );
          return repos.tasks.update(task.id, { status: 'blocked', attempts, handoff });
        }
        return repos.tasks.update(task.id, { status: 'ready', attempts, handoff });
      }
      case 'block':
        if (!blockedBy) created.push(this.blockedItem(task, who, note ?? 'Blocked without a note.'));
        return repos.tasks.update(task.id, { status: 'blocked' });
      case 'reopen':
        return repos.tasks.update(task.id, { status: 'ready', done_at: null, waiting_on: null });
      case 'unready':
        return repos.tasks.update(task.id, { status: 'backlog' });
      case 'cancel':
        return repos.tasks.update(task.id, {
          status: 'cancelled',
          waiting_on: null,
          owner_check: null,
          duplicate_of: duplicateOf ?? null,
        });
      case 'release': {
        // The note goes into the handoff (task VM-885), so the next run starts from why it was given back.
        const by = who.kind === 'run' ? `${who.mode} run ${who.runId}` : who.kind;
        const line = `Released by ${by}: ${note!.trim()}`;
        const handoff = task.handoff?.trim() ? `${task.handoff.trimEnd()}\n\n${line}` : line;
        return repos.tasks.update(task.id, { status: 'ready', waiting_on: null, handoff: handoff.slice(-TEXT_MAX) });
      }
    }
  }

  /**
   * The owner's notice about a duplicate a run cancelled (task VM-885): low urgency, nobody has to answer; Reopen
   * puts the task back to the status it had, Keep (the default after a week) leaves it cancelled.
   */
  private duplicateNotice(
    task: Task,
    original: Task,
    from: TaskStatus,
    note: string,
    who: Extract<TaskActor, { kind: 'run' }>,
  ): InboxItem {
    return this.repos.inbox.create({
      project_id: task.project_id,
      type: 'proposal',
      title: `${task.key} cancelled as a duplicate of ${original.key}`.slice(0, 200),
      context:
        `${who.mode} run ${who.runId} cancelled ${task.key} (${from}, filed by ${task.created_by}): ${task.title}\n\n` +
        `${note}\n\nReopen puts it back to ${from}; nothing to do if the run is right.`,
      options: [
        { key: DUPLICATE_NOTICE_KEEP, label: 'Keep cancelled' },
        { key: DUPLICATE_NOTICE_REOPEN, label: `Reopen ${task.key}`, description: `Back to ${from}` },
      ],
      default_option: DUPLICATE_NOTICE_KEEP,
      urgency: 'low',
      blocking: false,
      task_ids: [task.id, original.id],
      run_id: who.runId,
      dedup_key: `${DUPLICATE_NOTICE_PREFIX}${from}:${task.id}`,
      auto_resolve_at: new Date(this.now() + DUPLICATE_NOTICE_TTL_MS).toISOString(),
      created_by: who.actor,
    });
  }

  /**
   * The owner's Reopen on a duplicate notice (task VM-885): a task still cancelled goes back to the status it had
   * (backlog or ready). Returns the task, unchanged when it already moved on.
   */
  reopenCancelledDuplicate(item: InboxItem, who: TaskActor): Task | undefined {
    const m = /^cancelled-duplicate:(backlog|ready):(.+)$/.exec(item.dedup_key ?? '');
    const task = m ? this.repos.tasks.get(m[2]!) : undefined;
    if (!m || !task || task.status !== 'cancelled') return task;
    const to = m[1] as 'backlog' | 'ready';
    const updated = this.opts.db.transaction(() => {
      const next = this.repos.tasks.update(task.id, { status: to, done_at: null, waiting_on: null }) ?? task;
      this.checkReopened(task.status, next);
      return next;
    });
    this.publish('task.updated', updated, who, `${task.key}: cancelled → ${to} (reopened from the duplicate notice)`, {
      action: 'reopen',
      from: 'cancelled',
      to,
      note: `Reopened from inbox ${item.id}`,
    });
    if (updated.parent_id) this.reopenParent(updated.parent_id, updated);
    return updated;
  }

  handoff(task: Task, text: string, who: TaskActor): Task {
    return this.atomic(() => this.doHandoff(task, text, who));
  }

  private doHandoff(task: Task, text: string, who: TaskActor): Task {
    this.checkClaim(task, who, 'handoff');
    const next = who.kind === 'run' ? this.runHandoff(task, text, who) : { handoff: text, appended: false };
    const updated = this.repos.tasks.update(task.id, { handoff: next.handoff }) ?? task;
    this.publish(
      'task.updated',
      updated,
      who,
      `${task.key}: handoff ${next.appended ? 'section appended' : 'written'}`,
      next.appended ? { fields: ['handoff'], appended: true } : { fields: ['handoff'] },
    );
    return updated;
  }

  /**
   * Who wrote a task's current handoff (task VM-886): the actor of the newest history version that changed it; null
   * without a history repository or a recorded change.
   */
  handoffAuthor(task: Task): string | null {
    const history = this.repos.history;
    if (!history || !task.handoff) return null;
    const versions = history.list('task', task.id, 1000);
    for (let i = 0; i < versions.length; i++) {
      const cur = versions[i]!;
      const prev = versions[i + 1];
      if (!prev || (cur.data.handoff ?? null) !== (prev.data.handoff ?? null)) return cur.actor;
    }
    return null;
  }

  /**
   * A run's handoff write (task VM-886, SPEC §12.1 `tasks.handoff`): it replaces an empty handoff or one the same run
   * wrote; a handoff written by anyone else keeps its text and gets a section signed with the run, its mode and the
   * time appended. A run that already appended a section replaces only its own section on the next write.
   */
  private runHandoff(
    task: Task,
    text: string,
    who: Extract<TaskActor, { kind: 'run' }>,
  ): { handoff: string; appended: boolean } {
    const current = task.handoff ?? '';
    if (!current.trim()) return { handoff: text, appended: false };
    const author = this.handoffAuthor(task);
    const mine = author !== null && author.toUpperCase() === who.actor.toUpperCase();
    const marker = `--- handoff by ${who.actor} (`;
    const own = current.lastIndexOf(marker);
    if (mine && own < 0) return { handoff: text, appended: false };
    const base = (own >= 0 && mine ? current.slice(0, own) : current).trimEnd();
    const section = `${marker}${who.mode} run, ${new Date(this.now()).toISOString()}) ---\n${text}`;
    const handoff = base ? `${base}\n\n${section}` : section;
    if (handoff.length > TEXT_MAX) {
      throw new HttpError(
        400,
        'validation_failed',
        `${task.key}'s handoff was written by ${author ?? 'someone else'}; appending your section would exceed ` +
          `${TEXT_MAX} characters — shorten it or write a note (vibem task note ${task.key})`,
        { field: 'text' },
      );
    }
    return { handoff, appended: true };
  }

  /**
   * Appends a signed note to a task (task VM-879): evidence or a remark from anyone who may read the task — every run
   * of the project, controllers, the owner (`tasks.note`, checked by the route). The task itself does not change (no
   * version bump), so a note never collides with the holder's edits; audited as `task.note`.
   */
  addNote(task: Task, text: string, who: TaskActor): TaskNote {
    const notes = this.repos.taskNotes;
    if (!notes) throw new HttpError(503, 'unavailable', 'task notes are not available');
    const note = notes.append({
      task_id: task.id,
      project_id: task.project_id,
      actor: who.actor,
      run_id: who.kind === 'run' ? who.runId : null,
      run_mode: who.kind === 'run' ? who.mode : null,
      text,
    });
    this.opts.events?.publish({
      type: 'task.note',
      project_id: task.project_id,
      actor: who.actor,
      summary: `${task.key}: note by ${who.actor}`,
      task_id: task.id,
      data: { task: { id: task.id, key: task.key }, note },
    });
    return note;
  }

  /** Notes of a task, newest first; `limit` caps them (task VM-879). */
  notes(task: Task, limit?: number): { items: TaskNote[]; total: number } {
    const notes = this.repos.taskNotes;
    if (!notes) return { items: [], total: 0 };
    return { items: notes.list(task.id, limit), total: notes.count(task.id) };
  }

  addAssumption(task: Task, text: string, who: TaskActor): Task {
    return this.atomic(() => this.doAddAssumption(task, text, who));
  }

  /**
   * Replaces the assumption recorded for inbox item `itemId` (`… (inbox <id>; open until answered)`, or one already
   * answered, `… (inbox <id>; <outcome>)`) by `text` (task 313: the owner answered the question; task VM-97: a later
   * review). No-op when the task has no such assumption.
   */
  answerAssumption(task: Task, itemId: string, text: string, who: TaskActor): Task {
    const marker = `(inbox ${itemId};`;
    if (!task.assumptions.some((a) => a.includes(marker))) return task;
    const assumptions = task.assumptions.map((a) => (a.includes(marker) ? text : a));
    const updated = this.repos.tasks.update(task.id, { assumptions }) ?? task;
    this.publish('task.updated', updated, who, `${task.key}: assumption answered`, { fields: ['assumptions'] });
    return updated;
  }

  private doAddAssumption(task: Task, text: string, who: TaskActor): Task {
    const updated = this.repos.tasks.update(task.id, { assumptions: [...task.assumptions, text] }) ?? task;
    this.publish('task.updated', updated, who, `${task.key}: assumption recorded`, { fields: ['assumptions'] });
    return updated;
  }

  /**
   * Bulk operations, applied in order and independently (one failing op does not undo the others). Create ops may
   * carry a `ref` alias; later ops can use it in `depends_on`, `parent_id` or `id` (imports of external backlogs).
   */
  bulk(
    ops: (TaskBulkOp & { ref?: string })[],
    grant: Grant | null,
    who: TaskActor,
    opts: { checkDuplicates?: boolean } = {},
  ): TaskBulkResult {
    return this.atomic(() => this.doBulk(ops, grant, who, opts));
  }

  private doBulk(
    ops: (TaskBulkOp & { ref?: string })[],
    grant: Grant | null,
    who: TaskActor,
    opts: { checkDuplicates?: boolean },
  ): TaskBulkResult {
    const own = grant ? projectRestriction(grant) : null;
    const aliases = new Map<string, string>();
    const results: TaskBulkResult['results'] = [];
    // Dependencies on aliases created later in the request are applied after all ops (forward references).
    const allRefs = new Set(ops.flatMap((op) => (op.op === 'create' && op.ref ? [op.ref] : [])));
    const pending = new Set(allRefs);
    const deferred: { index: number; taskId: string; refs: string[] }[] = [];
    const seenRefs = new Set<string>();
    // Aliases each successful create op asked for (depends_on/parent_id) — if one of them is rolled back later, the
    // requested relation is gone, so that op fails too (task 186).
    const created: { index: number; taskId: string; ref?: string; uses: string[] }[] = [];
    ops.forEach((op, index) => {
      try {
        const confine = (projectId: string) => {
          if (own !== null && projectId !== own) {
            throw new HttpError(403, 'forbidden', 'this token is confined to another project');
          }
        };
        const target = (ref: string, expected?: number) => {
          const task = this.repos.tasks.resolve(aliases.get(ref) ?? ref);
          if (!task || (own !== null && task.project_id !== own)) throw HttpError.notFound(`task not found: ${ref}`);
          refuseTrashed(this.repos.projects.get(task.project_id));
          return checkVersion(task, expected === undefined ? undefined : [expected]);
        };
        // The single route's capability per op (VM-2010): an explicit deny of tasks.create, tasks.edit or tasks.delete
        // closes the bulk op too (status actions resolve theirs in act). Not inside delete(): its rollbacks of a
        // run's failed creates below run without tasks.delete.
        const allowed = (capability: string, projectId: string) => {
          if (!this.permitted(who, capability, projectId, true)) {
            throw new HttpError(403, 'forbidden', `permissions: ${capability} is denied for this caller`, {
              capability,
            });
          }
        };
        // Run tokens file in bulk only (VM-880): each create is checked like a single create; their edits, deletes and
        // status actions go through the single routes, where the run's scope applies.
        if (who.kind === 'run' && op.op !== 'create') {
          throw new HttpError(403, 'forbidden', `a run may only create tasks in bulk, not ${op.op} them`, {
            field: 'op',
          });
        }
        let task: Task | undefined;
        switch (op.op) {
          case 'create': {
            const project = this.repos.projects.get(op.project_id);
            if (!project || (own !== null && project.id !== own)) throw HttpError.notFound('project not found');
            confine(project.id);
            refuseTrashed(project);
            allowed('tasks.create', project.id);
            // A ref names one task per request; rebinding it would retarget later ops silently (task 128).
            if (op.ref && seenRefs.has(op.ref)) {
              throw new HttpError(400, 'validation_failed', `duplicate ref ${op.ref} in this request`);
            }
            if (op.ref) seenRefs.add(op.ref);
            const deps = op.task.depends_on ?? [];
            const later = deps.filter((d) => pending.has(d) && !aliases.has(d));
            const input = { ...op.task, depends_on: deps.filter((d) => !later.includes(d)) } as ParsedCreate;
            task = this.create(project.id, input, who, aliases, opts);
            if (op.ref) {
              aliases.set(op.ref, task.id);
              pending.delete(op.ref);
            }
            if (later.length > 0) deferred.push({ index, taskId: task.id, refs: later });
            const uses = [...deps, ...(op.task.parent_id ? [op.task.parent_id] : [])].filter((d) => allRefs.has(d));
            created.push({ index, taskId: task.id, ...(op.ref ? { ref: op.ref } : {}), uses });
            break;
          }
          case 'update': {
            const current = target(op.id, op.expected_version);
            allowed('tasks.edit', current.project_id);
            task = this.update(current, op.patch as TaskPatch, who, aliases);
            break;
          }
          case 'delete': {
            const current = target(op.id, op.expected_version);
            allowed('tasks.delete', current.project_id);
            this.delete(current, who);
            break;
          }
          case 'action':
            task = this.act(target(op.id, op.expected_version), op.action, who, op.note);
            break;
        }
        results.push({ index, ok: true, ...(task ? { task } : {}) });
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        results.push({ index, ok: false, error: { code: err.code, message: err.message } });
      }
    });
    const rolledBack = new Set<number>();
    for (const d of deferred) {
      const result = results[d.index];
      const task = this.repos.tasks.get(d.taskId);
      if (!result || !task) continue;
      try {
        const updated = this.update(task, { depends_on: [...task.depends_on, ...d.refs] }, who, aliases);
        results[d.index] = { ...result, task: updated };
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        // A failed op leaves nothing behind (task 128): roll the create back so a client can retry failed ops.
        this.delete(task, who);
        results[d.index] = { index: d.index, ok: false, error: { code: err.code, message: err.message } };
        rolledBack.add(d.index);
      }
    }
    // Cascade: a create op whose requested alias dependency/parent was rolled back fails as well (to a fixpoint).
    const failedRefs = new Set<string>();
    for (let changed = rolledBack.size > 0; changed;) {
      changed = false;
      for (const c of created) {
        if (c.ref && results[c.index]?.ok === false) failedRefs.add(c.ref);
      }
      for (const c of created) {
        const lost = c.uses.find((u) => failedRefs.has(u));
        if (!results[c.index]?.ok || lost === undefined) continue;
        const task = this.repos.tasks.get(c.taskId);
        if (task) this.delete(task, who);
        results[c.index] = {
          index: c.index,
          ok: false,
          error: { code: 'dependency_failed', message: `the op creating ${lost.slice(0, 64)} failed` },
        };
        changed = true;
      }
    }
    // Rollbacks changed other tasks (depends_on, parent): report every ok task as stored now.
    if (rolledBack.size > 0) {
      results.forEach((r, i) => {
        if (r.ok && r.task) {
          const now = this.repos.tasks.get(r.task.id);
          if (now) results[i] = { ...r, task: now };
        }
      });
    }
    return { results };
  }

  /**
   * `POST /tasks/:id/wait-owner` (tasks VM-113, VM-3124): an acceptance check the run cannot do. Its steps are split:
   * those a run can do stay on the task (`owner_check`) for its test run, whose verify files the owner's card
   * ({@link ownerPart}); a check that needs only a person, or that no run can do, becomes the card now — an
   * `owner_task` item with options Done / Failed the task waits on (`waiting`, `waiting_on` = the item). The owner's
   * answer moves it on ({@link ownerChecked}).
   */
  waitOwner(task: Task, input: WaitOwnerBody, who: TaskActor): Task {
    if (!OWNER_WAIT_FROM.includes(task.status)) {
      throw new HttpError(409, 'invalid_transition', `cannot wait for the owner: ${task.key} is ${task.status}`, {
        from: task.status,
        action: 'wait_owner',
      });
    }
    // Only the run that holds the task sends it to the owner (VM-2009), and then holds it below.
    this.checkClaim(task, who, 'wait_owner');
    const plan = input.steps ? null : this.checkPlan(task, input, who);
    if (!plan && who.kind !== 'owner') {
      throw HttpError.badRequest(
        'split the check: owner_steps (--owner-step) for what needs a person, run_steps (--run-step) for the rest',
        { field: 'steps' },
      );
    }
    // Never ask the owner to answer an item that is answered already (VM-1074): the run gets the answer instead.
    if (who.kind !== 'owner') {
      const confined = who.actor !== 'controller:global' && who.actor !== SYSTEM.actor;
      const steps = [...(plan?.owner_steps ?? []).flatMap((s) => [s.do, s.look_for]), ...(plan?.run_steps ?? [])];
      refuseAnsweredAsk(
        [...steps, plan?.verified ?? ''].join('\n'),
        task.project_id,
        inboxRefLookup(this.repos),
        confined,
      );
    }
    let cannot = input.run_cannot ?? null;
    if (plan?.run_steps.length && !cannot) {
      const route = this.variantConfig(task.project_id)?.inbox.owner_checks ?? 'controller_first';
      if (route === 'controller_first') return this.keepForTestRun(task, plan, who);
      cannot = `This project's owner checks are all yours (inbox.owner_checks: ${route}), so no run was asked.`;
    }
    const from = task.status;
    const { item, updated } = this.atomic(() => {
      const item = this.ownerCard(task, plan ?? input, who, cannot);
      const updated =
        this.repos.tasks.update(task.id, { status: 'waiting', waiting_on: item.id, owner_check: null }) ?? task;
      if (who.kind === 'run') this.claimForRun(who.runId, task.id);
      return { item, updated };
    });
    this.opts.events?.publish({
      type: 'inbox.created',
      project_id: task.project_id,
      actor: who.actor,
      summary: item.title,
      data: item as unknown as JsonObject,
    });
    const left = plan ? (plan.left_for_owner ?? plan.owner_steps.map((s) => s.do).join('; ')) : input.left_for_owner;
    this.publish('task.updated', updated, who, `${task.key}: ${from} → waiting (owner check ${item.id})`, {
      action: 'wait_owner',
      from,
      to: 'waiting',
      waiting_on: item.id,
      // Task VM-1662: where the run checked it first (owner check measures by place).
      verified_in: plan?.verified_in ?? input.verified_in ?? 'none',
      left_for_owner: (left || cannot || '').trim().slice(0, 300),
    });
    return updated;
  }

  /**
   * The split check of a `wait-owner` call: what it leaves out comes from the check the task carries, so a test run
   * that cannot do its part only says why. Git commands and builds are never a person's part.
   */
  private checkPlan(task: Task, input: WaitOwnerBody, who: TaskActor): TaskOwnerCheck {
    const refuse = (field: string, message: string) => HttpError.badRequest(message, { field });
    const kept = task.owner_check ?? null;
    const owner_steps = input.owner_steps ?? kept?.owner_steps ?? [];
    const run_steps = input.run_steps ?? (input.run_cannot ? (kept?.run_steps ?? []) : []);
    const verified_in = input.verified_in ?? kept?.verified_in;
    if (!owner_steps.length && !run_steps.length) {
      throw refuse('run_steps', `${task.key} carries no owner check: name its steps (run_steps, owner_steps)`);
    }
    if (input.run_cannot && !run_steps.length) {
      throw refuse('run_steps', 'run_cannot says why no run can do the run_steps: name them');
    }
    if (!verified_in) throw refuse('verified_in', 'verified_in is required: where the run checked it first');
    const place = input.place ?? kept?.place ?? null;
    if (owner_steps.length && !place) throw refuse('place', 'place is required with owner_steps');
    for (const s of owner_steps) {
      const work = runWorkIn(`${s.do} ${s.look_for}`);
      if (work) {
        throw refuse(
          'owner_steps',
          `"${work}" is a run's work, not the owner's: put that step in run_steps (--run-step) and leave the owner ` +
            'only what needs a person',
        );
      }
    }
    for (const s of input.run_cannot ? run_steps : []) {
      const work = gitOrBuildIn(s);
      if (work) {
        throw refuse('run_steps', `"${work}": a run can always do that; do it and name only the steps no run can do`);
      }
    }
    return {
      run_steps,
      owner_steps,
      place: place && (this.testDeviceAt(place)?.name ?? place),
      verified: input.verified?.trim() || kept?.verified || null,
      verified_in,
      evidence: input.verified_in ? (input.evidence ?? null) : (kept?.evidence ?? null),
      reason: input.verified_in ? (input.reason ?? null) : (kept?.reason ?? null),
      left_for_owner: input.left_for_owner ?? null,
      by: who.actor,
    };
  }

  /** The registered test device a check's place names, if any. */
  private testDeviceAt(place: string) {
    return this.repos.testDevices?.list().find((d) => placeKey(d.name) === placeKey(place));
  }

  /**
   * A check with steps a run can do (task VM-3124) stays on its task: the test run that verifies it does them first.
   * A registered test device the project may use now becomes a requirement, so that run gets it.
   */
  private keepForTestRun(task: Task, plan: TaskOwnerCheck, who: TaskActor): Task {
    if (who.kind === 'run' && who.mode === 'test') {
      throw HttpError.badRequest(
        'you are the test run: do the run_steps now, then file only the owner_steps; what you cannot do needs ' +
          'run_cannot (--run-cannot "<why>")',
        { field: 'run_steps' },
      );
    }
    if (who.kind === 'run' && this.opts.requireTestVerification?.(task.project_id) === false) {
      throw HttpError.badRequest(
        'this project has no test runs (require_test_verification: false): do the run_steps yourself, or say why no ' +
          'run can with run_cannot',
        { field: 'run_steps' },
      );
    }
    const device = plan.place ? this.testDeviceAt(plan.place) : undefined;
    const usable =
      device?.online && (device.all_projects || device.allowed_projects.includes(task.project_id)) ? device : null;
    const devices = task.requirements?.devices ?? [];
    const named = devices.some((d) => d.trim().toLowerCase() === usable?.name.trim().toLowerCase());
    const updated = this.atomic(() => {
      const next = this.repos.tasks.update(task.id, {
        owner_check: plan,
        ...(usable && !named ? { requirements: { ...task.requirements, devices: [...devices, usable.name] } } : {}),
      });
      if (who.kind === 'run') this.claimForRun(who.runId, task.id);
      return next ?? task;
    });
    const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;
    this.publish(
      'task.updated',
      updated,
      who,
      `${task.key}: owner check split (${count(plan.run_steps.length, 'step')} for its test run, ` +
        `${plan.owner_steps.length} for the owner)`,
      { action: 'split_owner_check', from: task.status, to: updated.status },
    );
    return updated;
  }

  /**
   * The owner's part of a split check once its test run did the rest (task VM-3124): the card, and the task waits on
   * it. Null when nothing is left for the owner.
   */
  private ownerPart(task: Task, who: TaskActor, created: InboxItem[], note?: string): Task | null {
    const plan = task.owner_check;
    if (!plan?.owner_steps.length) return null;
    const verified = [note?.trim(), plan.verified].filter(Boolean).join('\n\n');
    const card = this.ownerCard(task, { ...plan, run_steps: [], verified, by: who.actor }, who, null);
    created.push(card);
    return this.repos.tasks.update(task.id, { status: 'waiting', waiting_on: card.id, owner_check: null }) ?? task;
  }

  /** The `owner_task` item of a check: a split one, or the owner's own free text. */
  private ownerCard(
    task: Task,
    check: TaskOwnerCheck | WaitOwnerBody,
    who: TaskActor,
    cannot: string | null,
  ): InboxItem {
    const plan = 'by' in check ? check : null;
    const mine = plan?.owner_steps ?? [];
    const steps = plan
      ? [
          ...plan.run_steps,
          ...mine.map((s) => `${s.do}\n   Look for: ${s.look_for}\n   Time: ${aboutMinutes(s.minutes)}`),
        ]
          .map((s, i) => `${i + 1}. ${s}`)
          .join('\n')
      : ((check as WaitOwnerBody).steps ?? '').trim();
    const context = [
      `## Steps for the owner\n${steps}`,
      cannot ? `## Why a run could not do it\n${cannot}` : '',
      ownerCheckEvidence(check),
      check.verified?.trim() ? `## Already verified by ${plan?.by ?? who.actor}\n${check.verified.trim()}` : '',
      this.droppedCriteria(task),
      `Answer **Done** when it works, or **Failed** with what you saw: the task is verified or goes back to ready with your note.`,
    ]
      .filter(Boolean)
      .join('\n\n')
      .slice(0, TEXT_MAX);
    const title = `Owner check needed: ${task.key} ${task.title}`.slice(0, 200);
    const place = plan?.place ?? null;
    const device = place ? this.testDeviceAt(place) : undefined;
    const created = this.repos.inbox.create({
      project_id: task.project_id,
      type: 'owner_task',
      title,
      context,
      options: [
        { key: 'done', label: 'Done — it works' },
        { key: 'failed', label: 'Failed' },
      ],
      task_ids: [task.id],
      ...(who.kind === 'run' ? { run_id: who.runId } : {}),
      ...(plan
        ? {
            owner_check: {
              place,
              session: device ? `device:${device.id}` : place && `${task.project_id}:${placeKey(place)}`,
              minutes: mine.length ? mine.reduce((sum, s) => sum + s.minutes, 0) : null,
              cannot,
            },
          }
        : {}),
      created_by: who.actor,
    });
    // Task VM-1761: a run's check without a step that needs a person goes to the project controller
    // (`inbox.owner_checks: controller_first`); marked before the event, so it pushes nothing to the owner.
    const route = who.kind === 'run' ? this.variantConfig(task.project_id)?.inbox.owner_checks : undefined;
    const routed = !route
      ? null
      : mine.length && route === 'controller_first'
        ? { who: 'owner' as const, reason: `${mine.length} step${mine.length === 1 ? ' needs' : 's need'} a person` }
        : routeOwnerCheck(route, { title, context });
    if (!routed) return created;
    const at = new Date(this.now()).toISOString();
    const toController = routed.who === 'controller';
    const text = toController ? routedNote(routed.reason) : `Kept for the owner: ${routed.reason}.`;
    return (
      this.repos.inbox.update(created.id, {
        ...(toController ? { handled_by: projectController(task.project_id), handled_at: at } : {}),
        thread: [{ by: 'system', text, at }],
      }) ?? created
    );
  }

  /**
   * Acceptance criteria of the task's cancelled subtasks (task VM-1074): an owner check lists them as dropped with the
   * cancel reason, so nobody reads them as pending on the owner. Empty when there are none.
   */
  droppedCriteria(task: Pick<Task, 'id'>): string {
    const lines: string[] = [];
    for (const child of this.repos.tasks.children(task.id)) {
      if (child.status !== 'cancelled' || child.acceptance.length === 0) continue;
      const cancel = this.repos.events
        ?.list({ type: 'task.updated', task_id: child.id, limit: 50 })
        .find((e) => (e.data as { to?: unknown }).to === 'cancelled');
      const note = (cancel?.data as { note?: unknown } | undefined)?.note;
      const reason = typeof note === 'string' && note.trim() ? note.trim().replace(/\s+/g, ' ').slice(0, 300) : null;
      const why = reason ? `dropped (${reason})` : 'dropped (cancelled, no reason given)';
      for (const ac of child.acceptance) lines.push(`- ${child.key}: ${ac} — ${why}`);
    }
    return lines.length ? `## Dropped with cancelled subtasks (not for the owner)\n${lines.join('\n')}` : '';
  }

  /**
   * Integration `pull_request` (SPEC §17.13, task VM-21): a task the run finished waits for the pull request carrying
   * its work (`waiting_on` = the pull request URL) instead of a test run, which would test `merge_to` without it; the
   * merged pull request completes it, a closed one sends it back. Only from review/verified (unfinished work is
   * released by the run's end as usual).
   */
  waitPullRequest(task: Task, url: string, who: TaskActor): Task {
    if (!['review', 'verified'].includes(task.status)) return task;
    return this.toPullRequest(task, url, who);
  }

  /**
   * The pull request was opened again (VM-2317): the task its close sent back to `ready` waits for it once more. Only
   * when that move, known by its note `sentBack`, is the task's last one and no run holds it.
   */
  rejoinPullRequest(task: Task, url: string, sentBack: string, who: TaskActor): Task {
    if (task.status !== 'ready' || this.activeHolders(task).length) return task;
    const last = this.repos.events
      ?.list({ type: 'task.updated', task_id: task.id, limit: 50 })
      .map((e) => e.data as { from?: unknown; to?: unknown; note?: unknown })
      .find((d) => typeof d.to === 'string' && d.to !== d.from);
    return last?.to === 'ready' && last.note === sentBack ? this.toPullRequest(task, url, who) : task;
  }

  private toPullRequest(task: Task, url: string, who: TaskActor): Task {
    return this.atomic(() => {
      const from = task.status;
      const updated = this.repos.tasks.update(task.id, { status: 'waiting', waiting_on: url }) ?? task;
      this.publish('task.updated', updated, who, `${task.key}: ${from} → waiting (pull request ${url})`, {
        action: 'wait_pull_request',
        from,
        to: 'waiting',
        waiting_on: url,
      });
      return updated;
    });
  }

  /**
   * A negative answer's reason on an inbox item linked to the task (task VM-931: Reject, Declined, Failed, Change, …)
   * that did not move the task: recorded as a note in the task's history, so it reads why next to its other events.
   */
  answerNoted(task: Task, item: Pick<InboxItem, 'id' | 'title'>, reason: string, who: TaskActor): void {
    this.publish(
      'task.updated',
      task,
      who,
      `${task.key}: answered "${item.title.slice(0, 80)}" — ${reason.slice(0, 300)}`,
      {
        action: 'note',
        note: reason,
        inbox_item: item.id,
      },
    );
  }

  /**
   * The owner answered a task's `owner_task` item (task VM-113): Done → done (the owner checked it), Failed → back to
   * ready through `reject` with the owner's note (attempts + 1). Only a task still waiting on that item moves.
   */
  ownerChecked(task: Task, itemId: string, ok: boolean, note: string | null, who: TaskActor): Task {
    if (task.status !== 'waiting' || task.waiting_on !== itemId) return task;
    if (ok) return this.act(task, 'done', who, note ? `owner check passed: ${note}` : 'owner check passed');
    const inReview = this.repos.tasks.update(task.id, { status: 'review', waiting_on: null }) ?? task;
    return this.act(inReview, 'reject', who, `Owner check failed${note ? `: ${note}` : ''}`);
  }

  private blockedItem(task: Task, who: TaskActor, context: string): InboxItem {
    return this.repos.inbox.create({
      project_id: task.project_id,
      type: 'blocked',
      title: `${task.key} is blocked: ${task.title}`.slice(0, 200),
      context,
      blocking: true,
      task_ids: [task.id],
      ...(who.kind === 'run' ? { run_id: who.runId } : {}),
      created_by: who.actor,
    });
  }

  private resolveRef(ref: string, aliases?: Map<string, string>): Task | undefined {
    return this.repos.tasks.resolve(aliases?.get(ref) ?? ref);
  }

  /** Dependency refs → ids (any project); rejects unknown refs and self-dependencies. */
  private resolveDeps(projectId: string, refs: string[], selfId?: string, aliases?: Map<string, string>): string[] {
    void projectId;
    const ids: string[] = [];
    for (const ref of refs) {
      const dep = this.resolveRef(ref, aliases);
      if (!dep) throw new HttpError(400, 'validation_failed', `unknown dependency ${ref.slice(0, 64)}`);
      if (dep.id === selfId) throw new HttpError(400, 'validation_failed', 'a task cannot depend on itself');
      if (!ids.includes(dep.id)) ids.push(dep.id);
    }
    return ids;
  }

  /**
   * Refuses links that would make tasks wait for each other for ever (VM-2305). Besides its dependencies a parent waits
   * for its open subtasks and an asking task for its design. Only links that are new count, so a loop stored before
   * does not make other edits fail. `task`: absent = a task being created.
   */
  private checkWaits(next: Pick<Task, 'depends_on' | 'parent_id' | 'type' | 'for_task_id'>, task?: Task): void {
    const cycle = (why = '') => new HttpError(400, 'validation_failed', `dependencies would form a cycle${why}`);
    const planned: PlannedLinks | undefined = task && new Map([[task.id, next]]);
    const added = next.depends_on.filter((id) => !task?.depends_on.includes(id));
    if (task && added.length && this.reaches(added, task.id, planned)) throw cycle();
    if (task && CLOSED.has(task.status)) return;
    const from = task ? [task.id] : next.depends_on;
    const waits = (id: string | null, what: string) => {
      const waiting = id ? this.repos.tasks.get(id) : undefined;
      if (!waiting || CLOSED.has(waiting.status) || !this.reaches(from, waiting.id, planned)) return;
      throw cycle(`: ${waiting.key} waits for its ${what}`);
    };
    if (next.parent_id !== task?.parent_id) waits(next.parent_id, 'open subtasks');
    if (next.type === 'design' && (task?.type !== 'design' || next.for_task_id !== task.for_task_id)) {
      waits(next.for_task_id, 'design');
    }
  }

  /**
   * Refuses to open a closed task (done, cancelled) that would then wait for itself (VM-2943): closed, it held nobody,
   * so its links were free to change. Called after the write, in its transaction. Tasks that wait for nothing any more
   * end the search: closed ones, and the dependencies of one in review.
   */
  private checkReopened(from: TaskStatus, task: Task, planned?: PlannedLinks): void {
    if (!CLOSED.has(from) || CLOSED.has(task.status)) return;
    const waits = (t: Task) =>
      t.status === 'review' || t.status === 'verified'
        ? this.openSubtasks(t).map((c) => c.id)
        : this.waitsFor(t, planned);
    const seen = new Set<string>();
    let paths = [[task]];
    while (paths.length > 0) {
      const longer: Task[][] = [];
      for (const path of paths) {
        for (const next of this.repos.tasks.getMany(waits(path.at(-1)!))) {
          if (next.id === task.id) {
            const loop = [...path, task].map((t) => t.key).join(' waits for ');
            throw new HttpError(
              400,
              'validation_failed',
              `cannot reopen ${task.key}: its dependencies would form a cycle (${loop}); change its dependencies or parent first`,
            );
          }
          if (seen.has(next.id) || CLOSED.has(next.status)) continue;
          seen.add(next.id);
          longer.push([...path, next]);
        }
      }
      paths = longer;
    }
  }

  /** What a task waits for: its dependencies and, while it is open, its open subtasks. */
  private waitsFor(task: Task, planned?: PlannedLinks): string[] {
    const deps = planned?.get(task.id)?.depends_on ?? task.depends_on;
    if (CLOSED.has(task.status)) return deps;
    const children = this.openSubtasks(task)
      .map((c) => c.id)
      .filter((id) => !planned?.has(id));
    const moved = [...(planned ?? [])]
      .filter(([, links]) => links.parent_id === task.id)
      .map(([id]) => this.repos.tasks.get(id))
      .filter((c) => c && !CLOSED.has(c.status))
      .map((c) => c!.id);
    return [...deps, ...children, ...moved];
  }

  /** Whether `target` is among what `start` waits for, directly or not (`planned` links instead of a task's own). */
  private reaches(start: string[], target: string, planned?: PlannedLinks): boolean {
    const seen = new Set<string>();
    let frontier = start;
    while (frontier.length > 0) {
      if (frontier.includes(target)) return true;
      frontier.forEach((id) => seen.add(id));
      frontier = this.repos.tasks
        .getMany(frontier)
        .flatMap((t) => this.waitsFor(t, planned))
        .filter((id) => !seen.has(id));
    }
    return false;
  }

  /** Whether `id` is `ancestor` or one of its descendants. Ends on stored parents that already form a loop, too. */
  private isBelow(id: string, ancestor: string, planned?: PlannedLinks): boolean {
    const seen = new Set<string>();
    let cur: string | null | undefined = id;
    while (cur && !seen.has(cur)) {
      if (cur === ancestor) return true;
      seen.add(cur);
      const links: Pick<Task, 'parent_id'> | undefined = planned?.get(cur) ?? this.repos.tasks.get(cur);
      cur = links?.parent_id;
    }
    return false;
  }

  /** Parent must be a task of the same project, and not the task itself or one of its descendants. */
  private resolveParent(
    projectId: string,
    ref: string | null,
    selfId?: string,
    aliases?: Map<string, string>,
  ): string | null {
    if (ref === null) return null;
    const parent = this.resolveRef(ref, aliases);
    if (!parent || parent.project_id !== projectId) {
      throw new HttpError(400, 'validation_failed', `parent ${ref.slice(0, 64)} is not a task of this project`);
    }
    if (selfId && this.isBelow(parent.id, selfId)) {
      throw new HttpError(400, 'validation_failed', 'parent would form a cycle');
    }
    return parent.id;
  }

  /** The asking task of a research task (VM-225): a task of the same project, not the task itself. */
  private resolveFor(
    projectId: string,
    ref: string | null,
    selfId?: string,
    aliases?: Map<string, string>,
  ): string | null {
    if (ref === null) return null;
    const asking = this.resolveRef(ref, aliases);
    if (!asking || asking.project_id !== projectId) {
      throw new HttpError(400, 'validation_failed', `asking task ${ref.slice(0, 64)} is not a task of this project`, {
        field: 'for_task_id',
      });
    }
    if (asking.id === selfId) {
      throw new HttpError(400, 'validation_failed', 'a task cannot be filed for itself', { field: 'for_task_id' });
    }
    return asking.id;
  }

  /**
   * What a research or design run (VM-112/225, amended by VM-880; since VM-1839 a dev run of that kind) may file: tasks of its own mode's types as asked; any other type
   * too, but as `backlog` for the owner or a controller to review — unless one of its tasks has `allow_tasks`, which
   * lets it file `ready` follow-ups (status as asked, VM-803 Q5). A side run never grants `allow_tasks` itself.
   * Returns the status to file with (or undefined: as asked).
   */
  private sideRunGate(projectId: string, input: ParsedCreate, who: TaskActor): TaskStatus | undefined {
    if (who.kind !== 'run' || (who.mode !== 'dev' && !isSideMode(who.mode))) return undefined;
    // A dev run of research or design work (VM-1839) files by that kind's rules.
    const run = this.repos.runs.get(who.runId);
    const mode = run
      ? sideRulesOf(this.sideModesOf(projectId), run, (id) => this.repos.tasks.get(id)?.type)
      : isSideMode(who.mode)
        ? who.mode
        : null;
    if (!mode) return undefined;
    if (input.allow_tasks) {
      throw new HttpError(403, 'forbidden', `a ${mode} run cannot file a task with allow_tasks`, {
        field: 'allow_tasks',
      });
    }
    const types = this.sideModesOf(projectId).find((r) => r.mode === mode)?.types ?? [mode];
    if (types.includes(input.type ?? 'feature')) return undefined;
    const allowing = this.repos.tasks.getMany(run?.task_ids ?? []).some((t) => t.allow_tasks);
    return allowing ? undefined : 'backlog';
  }

  /**
   * A task filed for another one goes to review (VM-225): its handoff (the findings) is put in front of the asking
   * task's handoff, so the asking task's next run reads it first.
   */
  private reportFindings(task: Task, who: TaskActor): void {
    const asking = task.for_task_id ? this.repos.tasks.get(task.for_task_id) : undefined;
    if (!asking) return;
    const findings = `Findings of ${task.key} (${task.title}): ${task.handoff?.trim() || '(no handoff written)'}`;
    const handoff = [findings, asking.handoff ?? ''].filter(Boolean).join('\n\n').slice(0, TEXT_MAX);
    const updated = this.repos.tasks.update(asking.id, { handoff }) ?? asking;
    this.publish('task.updated', updated, who, `${asking.key}: findings of ${task.key} added to the handoff`, {
      fields: ['handoff'],
      action: 'findings',
      from_task: task.key,
    });
  }

  private checkMilestone(projectId: string, id: string | null): string | null {
    if (id === null) return null;
    const m = this.repos.milestones.get(id);
    if (!m || m.project_id !== projectId) {
      throw new HttpError(400, 'validation_failed', 'milestone is not part of this project');
    }
    return m.id;
  }

  private publish(
    type: 'task.created' | 'task.updated',
    task: Task,
    who: TaskActor,
    summary: string,
    extra = {},
  ): void {
    const event = this.opts.events?.publish({
      type,
      project_id: task.project_id,
      actor: who.actor,
      summary,
      task_id: task.id,
      data: { task, ...extra },
    });
    if (event) this.repos.history?.linkEvent('task', task.id, event.seq);
    if (task.milestone_id) this.opts.milestoneTouched?.(task.milestone_id, who.actor);
    this.opts.taskSettled?.(task.project_id, who.actor);
  }
}

function defaultSource(who: TaskActor): string {
  if (who.kind === 'owner') return 'owner';
  if (who.kind === 'controller') return 'controller';
  return who.mode === 'test' ? 'test' : 'agent';
}

/** Trimmed, non-empty, unique labels. */
function normLabels(labels: string[]): string[] {
  return [...new Set(labels.map((l) => l.trim()).filter(Boolean))];
}

/** First non-empty lines of a description, at most ~240 characters (task-key previews, task VM-159). */
export function descriptionExcerpt(text: string, max = 240): string {
  const lines: string[] = [];
  let fence: string | null = null;
  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    const mark = /^(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (mark && line.startsWith(fence)) fence = null;
      continue;
    }
    if (mark) {
      fence = mark;
      continue;
    }
    if (line) lines.push(line);
    if (lines.length === 4) break;
  }
  const joined = lines.join('\n');
  return joined.length > max ? `${joined.slice(0, max - 1).trimEnd()}…` : joined;
}

/**
 * The `## Evidence` section of an owner check (task VM-1662): where the run checked it first, its reference (or why
 * nothing could), and what is left for the owner. The inbox card reads it back (`ownerCheckParts` in the web app).
 */
export function ownerCheckEvidence(
  input: Pick<WaitOwnerBody | TaskOwnerCheck, 'verified_in' | 'evidence' | 'reason' | 'left_for_owner'>,
) {
  const line = (t: string) => t.trim().replace(/\s+/g, ' ');
  return [
    '## Evidence',
    `- Verified in: ${input.verified_in}`,
    input.verified_in === 'none'
      ? `- Why not: ${line(input.reason ?? '')}`
      : `- Reference: ${line(input.evidence ?? '')}`,
    ...(input.left_for_owner ? [`- Left for the owner: ${line(input.left_for_owner)}`] : []),
  ].join('\n');
}
