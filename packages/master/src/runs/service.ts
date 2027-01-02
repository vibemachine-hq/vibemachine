import { activeHolders, claimIds } from '../tasks/claims.js';
import { boundedSet } from '../bounded-map.js';
import {
  editedMessage,
  COMPACT_PROVIDERS,
  editedMessageOf,
  isCompactInput,
  nodeSetting,
  OOM_CHILD_NOTE,
  parseProviderRef,
  RUN_GROUP_FIELDS,
  VERSION,
  parseRunGroupBy,
  resolveConfig,
  withFullAccess,
  type Account,
  type ChatStart,
  type ControllerPendingList,
  type ControllerPendingMessage,
  type ConfigOverrides,
  type Effort,
  type GpuRequest,
  type JsonObject,
  type Lane,
  type Config,
  type NodeAttachment,
  type Node,
  type Project,
  type Provider,
  type Run,
  type RunPipelineStep,
  type RunVerdictRequest,
  type RunInputList,
  type RunInputRecord,
  type RunControlAction,
  type RunControlState,
  type RunPushResult,
  type RunGitStatus,
  type RunGitStatusRepo,
  RUN_PUSH_MIN_INTERVAL_S,
  RUN_GIT_STATUS_MIN_INTERVAL_S,
  type RunListQuery,
  type RunMcpStamp,
  type RunResources,
  type RunPreview,
  type RunStart,
  type RunStats,
  type RunStatsParams,
  type Task,
  type TaskStatus,
  type RunRuntime,
  configModeOf,
  sideModeStartHint,
  type ScheduledMode,
  contextKind,
  contextThresholds,
  ownerTimeZone,
  dangerActive,
  serviceAmounts,
  type ServiceReservation,
  accountLimitedUntil,
  providerNearLimit,
  INTERACTIVE_MODES,
  SOFT_STOP_MS,
  FINISH_TIMEOUT_DEFAULT_MINUTES,
  type SoftStopKind,
  workCycle,
  otherProvider,
  effectiveRunProfile,
  modelProvider,
  runProfileProvider,
  runProfileKey,
  attachedElsewhere,
  pickTestDevices,
} from '@vibem/shared';
import { isOomFailure, oomRetryRefusal, planOomRetry, type OomRetryPlan, type OomRetryRefusal } from './oom-retry.js';
import { ClaudeCodeAdapter, CodexAdapter, contextWindowOf, isShortThrottle } from '@vibem/agent-adapters';
import type { ProviderAdapter } from '@vibem/shared';
import type { AccountMode, AccountService } from '../accounts/index.js';
import type { MasterDatabase, Repositories, RunListFilter } from '../db/index.js';
import { HttpError } from '../errors.js';
import { newId } from '../db/ids.js';
import { countReleasedAttempts, releaseRunTasks, reopenUnmergedReview, type ReleaseDeps } from '../tasks/release.js';
import { revokeRunTokenRows } from '../auth/tokens.js';
import { wakeWorkshop } from '../projects/workshop.js';
import type { EventBus } from '../events/index.js';
import type { ModeChoice } from './mode.js';
import { keptLimitText } from '../accounts/limits.js';
import { isVariant, isVariantRun, runVariant, variantName } from '../tasks/design-variants.js';
import { chatModel, chooseModel, variantModel, type ModelChoice, type ProfileInput } from './model-policy.js';
import { explainPlacement, modeLimitRefusal, placeRun } from './placement.js';
import {
  pickDevices,
  deviceWants,
  pickGpus,
  runGpuRequest,
  spareGpus,
  wantsDevices,
  type DeviceWants,
} from '../nodes/devices.js';
import type { TestDeviceService } from '../nodes/test-devices.js';
import { projectFilesRefusal, requiredMountRefusal } from '../nodes/mounts.js';
import type { NodeScopeTarget } from '@vibem/shared';
import type { RunLogService } from './run-log.js';
import {
  resolveRunResources,
  LIVE_STATS_MAX_AGE_MS,
  requestShare,
  resourceRefusal,
  resourceShortfall,
  memoryAccount,
  memoryFitNote,
  type LiveMemory,
  type MemoryAccount,
  type MemoryCounting,
  runResources,
  type WantedResources,
} from './resources.js';
import { gitStatusFromNode, gitStatusFromRun, recordPushedTip, type PushedRuns } from './git-status.js';
import {
  MEMORY_DEFAULT_WINDOW,
  measuredMemory,
  measuredStatuses,
  memorySetBy,
  withMeasuredMemory,
} from './memory-stats.js';
import { RunMemoryWindow } from './memory-window.js';
import { groupRuns, stampHash } from './stamps.js';
import { settledByRuns } from './test-continuation.js';
import { gateSuccessor, gateTakeoverMessage, testRoleFor } from './test-gate.js';
import {
  accountLimit,
  limitClock,
  longWait,
  nextCheckIn,
  pendingMessage,
  queuedNote,
  startLimit,
  withDroppedFiles,
  type ControllerDelivery,
  type ControllerLimit,
  type TurnMessage,
  viaMeta,
  viaOf,
} from './controller-queue.js';
import { controllerEventOf, eventWaits, type ControllerEvents } from './controller-events.js';
import { ANSWER_WAKE_RETRY_MS, answerOf, answerWaits, type AnswerDelivery } from './answer-delivery.js';
import {
  attachmentsSuffix,
  messageWithAttachments,
  storeAttachments,
  validateAttachments,
  type AttachmentInput,
  type AttachmentSources,
  type AttachmentStore,
  type PreparedAttachments,
  type ValidatedAttachment,
} from './attachments.js';
import { setupErrorKey } from './setup-hold.js';
import type { ServiceOutages } from '../outages/service-outages.js';
import {
  afterRetriesReason,
  isTransientSetupFailure,
  outageReason,
  planSetupRetry,
  SETUP_RETRY_EVENT,
  SETUP_RETRY_MAX,
  SETUP_RETRY_MODES,
  SETUP_RETRY_WINDOW_MS,
  setupRetryReason,
} from './setup-retry.js';

/** Statuses after which a run is over (no stop, no dispatch). */
/** A CPU amount for log lines: `1 CPU`, `0.1 CPUs`, `2 CPUs` (task VM-623). */
/** `4096 MB, 4096 pids, 2 CPUs` of a test-service reservation (task VM-860); zero amounts left out. */
export function serviceText(s: { memory_mb: number; pids: number; cpus: number }): string {
  return [s.memory_mb ? `${s.memory_mb} MB` : '', s.pids ? `${s.pids} pids` : '', s.cpus ? cpusText(s.cpus) : '']
    .filter(Boolean)
    .join(', ');
}

export function cpusText(n: number): string {
  return `${n} ${n === 1 ? 'CPU' : 'CPUs'}`;
}

/** Activity that can make an account usable again (VM-1418): held controller messages are tried at once. */
const ACCOUNT_FREED_EVENTS: ReadonlySet<string> = new Set(['account.state', 'account.created', 'account.updated']);

/**
 * Events after which a node may have room for a session (VM-3200): a run ended, a session went to sleep, a node's
 * settings or state changed.
 */
const ROOM_FREED_EVENTS: ReadonlySet<string> = new Set(['run.ended', 'run.idle', 'node.updated', 'node.status']);
/** Free memory is known only from the next heartbeats: while messages wait for a session they are a reason too, this often. */
const ROOM_HEARTBEAT_MS = 60_000;

/** A controller/chat session that was refreshed but has not ended yet (its stop is on the way to the node). */
export function refreshPending(run: Pick<Run, 'status' | 'reason'>): boolean {
  return !ENDED_RUN_STATUSES.has(run.status) && (run.reason?.startsWith('refreshed (') ?? false);
}

export const ENDED_RUN_STATUSES: ReadonlySet<Run['status']> = new Set([
  'succeeded',
  'failed',
  'stopped',
  'lost',
  'yielded',
  'limited',
]);

/**
 * Hands runs to their node (task 268: `run.start`/`run.stop` over the node channel). Without one, started runs stay
 * `queued` with their node and account assigned.
 */
export interface RunDispatcher {
  /**
   * Sends the run to its node; a rejection marks the run `failed` with the message as reason. `message`: the first
   * user message of an interactive session (task 360).
   */
  start(run: Run, opts?: { message?: string; attachments?: NodeAttachment[]; message_id?: string }): Promise<void>;
  /**
   * A user message into a running interactive session (task 360), with attachments (task 537). `messageId` (VM-3158, also
   * of `start` and `resume`): the session runs a message with the same id once and reports it (`input_read`).
   */
  input?(run: Run, text: string, attachments?: NodeAttachment[], messageId?: string): Promise<void>;
  /** Resumes an idle interactive session with a user message (task 360), with attachments (task 537). */
  resume?(
    run: Run,
    text: string,
    attachments?: NodeAttachment[],
    /** A kept limited session moved from this node-login account to `run.account_id` (VM-1677). */
    fromAccount?: { id: string; name: string },
    messageId?: string,
  ): Promise<void>;
  /** Merges what an ended run pushed into `merge_to` (task 52), in the background; no-op without pushed branches. */
  mergeEnded?(run: Run): void;
  /** Takeover (task 81): interrupts the run on its node, keeping the session resumable (`idle`). */
  takeover?(run: Run, reason: string): Promise<void>;
  /**
   * Asks the node to stop the run's session; the node reports the exit. False = the node has no such session; a
   * rejection = no answer (not connected, a timeout), which says nothing about the session (VM-2288).
   */
  stop(run: Run, reason: string, kill?: boolean): Promise<boolean>;
  /**
   * Whether the node's channel is up now (VM-2014): a stop that a connected node refused (it has no such session)
   * ends the run; one it did not get or answer waits. Absent = not known (treated as disconnected).
   */
  nodeConnected?(nodeId: string): boolean;
  /** Manual control on the run's node (task 184); the node's new control state. */
  control?(run: Run, action: RunControlAction): Promise<RunControlState>;
  /** Push on demand on the run's node (task VM-154). */
  push?(run: Run): Promise<RunPushResult['repos']>;
  /** The run branch's local commits on the run's node (task VM-944). */
  gitStatus?(run: Run): Promise<RunGitStatusRepo[]>;
  /** A steer message into the running session (task 316). */
  steer?(run: Run, text: string, by: string, attachments?: NodeAttachment[]): Promise<void>;
}

export interface RunServiceOptions {
  /** The project has files (VM-3075): only nodes that can fetch them take its runs. */
  hasProjectFiles?: (projectId: string) => boolean;
  /** The protocol a connected node speaks; null = not connected. */
  nodeProtocol?: (nodeId: string) => number | null;
  db: Pick<MasterDatabase, 'transaction'>;
  repos: Pick<Repositories, 'runs' | 'projects' | 'tasks' | 'nodes' | 'config'> &
    Partial<
      Pick<
        Repositories,
        | 'repos'
        | 'devices'
        | 'testDevices'
        | 'events'
        | 'accounts'
        | 'controllerPending'
        | 'controllerTurnInputs'
        | 'controllerChats'
        | 'apiTokens'
      >
    >;
  /** Test devices (task VM-3120): a new run holds those of its task from its creation. */
  testDevices?: Pick<TestDeviceService, 'acquire'>;
  accounts?: Pick<AccountService, 'select'> & Partial<Pick<AccountService, 'explain' | 'choose' | 'providerFor'>>;
  events?: EventBus;
  /** Nodes with a live channel (default: every `ready` node). */
  connectedNodes?: () => Node[];
  /**
   * The build identities stamped on a run (task VM-533): the master's and the node's `<version>+<short sha>`; default
   * the bare versions.
   */
  buildStamps?: (node: Node) => { vibem_version: string; node_version: string | null };
  dispatcher?: RunDispatcher;
  /** MCP servers a run of the project/mode/provider gets (stamped on the run; task 156). */
  mcpStamps?: (project: Project, mode: Run['mode'], provider: Provider) => RunMcpStamp[];
  /** Skills a run of the project/mode gets as `name@hash` (stamped on the run; task 145). */
  skillStamps?: (project: Project, mode: Run['mode']) => string[];
  /** Mode choice of SPEC §6.2 (task 47) for starts without a mode; without it they run `dev`. */
  selectMode?: (project: Project, config: Config) => ModeChoice;
  /** Fallback beyond `on_limit: fallback` (task 50, LimitPolicy.fallbackAllowed). */
  limitFallback?: (project: Project, provider: Provider) => boolean;
  /** A run's session was kept on a usage limit (VM-2328): the limit policy may ask the owner, as after a run's end. */
  onLimitKept?: (run: Run) => void;
  /** Daily-budget hold of the project (task 55, BudgetMonitor.holdMessage): a message refuses the start (409). */
  budgetHold?: (project: Project) => string | null;
  /**
   * Why the project's runs are held for missing secrets (task VM-1517, `ProjectSecretNeeds.holdMessage`); null = not
   * held. Refuses every start but interactive sessions (controller, chats), which help to fix it.
   */
  secretsHold?: (project: Project) => string | null;
  /**
   * Outside services that do not answer (task VM-3123): starts that need one are refused (409 `service_unavailable`),
   * like {@link secretsHold} not for interactive sessions; a run that fails in setup because of one ends `stopped`.
   */
  outages?: Pick<ServiceOutages, 'hold' | 'verdict' | 'setupFailure'>;
  /** Share of the project's daily budget spent today, 0–100 (model policy input; null = no budget). */
  budgetPct?: (project: Project, config: Config) => number | null;
  /**
   * Limit pacing (VM-1809, model policy input): why the project's runs are paced near an account window's limit
   * (`limits.pacing` on), else null.
   */
  pacing?: (project: Project) => string | null;
  /**
   * Writes the refresh summary of a controller session before it is ended for a fresh one (task 78,
   * RunSummaries.refresh). Errors are logged; the refresh goes on.
   */
  controllerRefreshSummary?: (run: Run, reason: string) => void;
  /**
   * The resume block of a lost controller or chat session (task VM-1771, `resumeBlock()`): the old session's context
   * the fresh one starts with, before the replayed message. Errors are logged; the fresh session then starts with a
   * short note only.
   */
  resumeBlock?: (run: Run, cause: string, pending: string) => string | null;
  /** Called after a run ended (outside the transaction; task 54: summaries and handoffs). Errors are logged. */
  afterEnd?: (run: Run) => void;
  /** The run's system log (task VM-54): queued, placement, dispatch and end steps. */
  runLog?: Pick<RunLogService, 'record'>;
  /**
   * Whether a running session's last turn ended and no new one started (VM-973, transcript activity `turn_ended`):
   * an idle controller/chat session holds only a 512 MB baseline (or its live use) in placement.
   */
  turnEnded?: (runId: string) => boolean;
  /** Parallel lanes (SPEC §17.35, task 475): a lane by key/ULID (404 unknown) and the open lane holding a task. */
  lanes?: { load(project: Project, ref: string): Lane; ofTask(task: Task): Lane | undefined };
  /** Where message attachments are stored (task 537: artifacts of the run); without it they are only delivered. */
  attachmentStore?: AttachmentStore;
  /**
   * Where large attachments come from (task VM-2106): staged uploads of the caller (`upload_id`) and stored files of
   * held messages copied back to disk (`artifact_id`). Without it only inline attachments are taken.
   */
  attachmentSources?: (actor: string) => AttachmentSources;
  /** Secret redaction of text attachments (task 537, the master's `Redactor`). */
  redact?: (text: string) => string;
  now?: () => number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

/**
 * Manual runs (SPEC §4.6, API.md "Runs"; task 267, part 1 of 42): start = a `queued` run with mode, provider/model/effort
 * from the project's effective config, the chosen node and account, handed to the dispatcher; stop; list/show.
 * Placement here is the manual-start subset of SPEC §8: an explicit node, else the first ready, connected node that
 * accepts runs (disk) and has a usable account for the provider.
 */
/**
 * Context size of an interactive session (task VM-78): the provider-reported current context (the latest model call's
 * prompt + output, `context_tokens`; reset by a compaction). Sessions without it (older runs, providers that report no
 * per-call usage) fall back to the estimate of task 78: new input + newly cached input + output summed over the run.
 */
export function sessionContextTokens(run: Pick<Run, 'usage'> & { context_tokens?: number | null }): number {
  if (typeof run.context_tokens === 'number') return run.context_tokens;
  const u = run.usage;
  return u ? u.input + u.cache_write + u.output : 0;
}

/**
 * The session's context window (task VM-78): reported by the provider (or the last known for its account and model,
 * filled in when the session starts), else the fallback table of the adapters.
 */
export function sessionContextWindow(
  run: Pick<Run, 'provider' | 'model'> & { context_window?: number | null },
): number | null {
  return run.context_window ?? contextWindowOf(run.provider, run.model);
}

/** Runs that count toward run caps (SPEC §7: controllers and chats do not). */
const WORK_RUN_MODES = new Set(['dev', 'test', 'merge']);
/** The modes "Finish and stop" applies to (VM-1713): runs that work on tasks (not controller or chat sessions). */
const FINISH_MODES = ['dev', 'test', 'merge', 'research', 'design'] as const;

/**
 * How activity summaries name a run (task 435): its kind and the short id the UI shows (`dev run 4X9964`,
 * `chat F4NB0F`, `controller session DK96M0`); the event's `run_id` carries the full id for links.
 */
export function runLabel(run: Pick<Run, 'id' | 'mode'>): string {
  const short = run.id.slice(-6).toUpperCase();
  if (run.mode === 'chat') return `chat ${short}`;
  if (run.mode === 'controller') return `controller session ${short}`;
  return `${run.mode} run ${short}`;
}

/** Providers whose CLI reads more messages on stdin while it runs (Claude stream-json); Codex exec does not. */
const LIVE_INPUT_PROVIDERS = new Set(
  ([new ClaudeCodeAdapter(), new CodexAdapter()] as ProviderAdapter[]).filter((a) => a.userMessage).map((a) => a.name),
);

/** A message held for a session (task VM-172). */
interface HeldInput {
  id: string;
  text: string;
  actor: string;
  attachments: NodeAttachment[];
  created_at: string;
  /** The channel it came through (VM-2339). */
  via?: string | null;
  /** The messages in it, for the controller queue (VM-2354): several when held ones went in with a new one. */
  turn: TurnMessage[];
  /** The chat request it answers (VM-3158): it is alone in its input and never in a queue ({@link AnswerDelivery}). */
  answer?: string;
  /** The request from a run it carries (VM-3159): alone too, its queue is {@link ControllerEvents}. */
  event?: string;
}

/** Why a message was dropped with its session (`run.input.dropped`). */
const SESSION_ENDED = 'session ended';

/** A session whose wake-up failed before its agent started is woken again after this long, doubling (VM-2477). */
const WAKE_RETRY_MS = 5 * 60_000;
const WAKE_RETRY_MAX_MS = 60 * 60_000;
function wakeRetryDelay(failed: number): number {
  return Math.min(WAKE_RETRY_MS * 2 ** Math.min(failed - 1, 10), WAKE_RETRY_MAX_MS);
}

/** What a session was woken with: goes to a fresh session when the old one cannot go on. */
interface WakeMessage {
  text: string;
  actor: string;
  attachments: AttachmentInput[];
  via?: string | null;
  turn: TurnMessage[];
  /** The `run.input` data of an owner's answer (VM-3158) or a request from a run (VM-3159): a message that goes alone. */
  answer?: JsonObject;
}

/**
 * Messages delivered together as one input (task VM-1416): in order, a rule line between them so the agent reads them
 * as separate messages; one message goes in as it is.
 */
export const QUEUED_SEPARATOR = '\n\n---\n\n';
export function joinQueued(texts: readonly string[]): string {
  return texts.join(QUEUED_SEPARATOR);
}

/**
 * How many of the waiting messages go in as the next input (VM-2352): all of them, unless a `/compact` waits — the
 * messages before it, then the command alone, then the rest, each at the end of the turn before.
 */
function nextInputCount(provider: string, texts: readonly string[]): number {
  const at = texts.findIndex((t) => isCompactInput(provider, t));
  return at < 0 ? texts.length : Math.max(at, 1);
}

/** Held messages' stored files as message attachments for a fresh session (VM-1297). */
function heldAsMessageAttachments(held: readonly HeldInput[]): AttachmentInput[] {
  return held.flatMap((m) =>
    m.attachments.map((a) => {
      const name = a.path.split('/').pop() || a.path;
      // A large file travelled by reference (VM-2106): its stored artifact is read back for the fresh session.
      if (a.data === undefined && a.artifact_id) return { name, mime: a.mime, artifact_id: a.artifact_id };
      return { name, mime: a.mime, data: a.data ?? '' };
    }),
  );
}

/** Delivered/dropped messages kept per run for `GET /runs/:id/inputs`. */
const INPUT_HISTORY = 50;
/** Runs whose message history is kept (VM-688): the most recently messaged ones, not every run since the start. */
export const INPUT_HISTORY_RUNS = 200;
/**
 * Sleeping (idle) controller and chat sessions end after this long asleep (VM-959): the node keeps an idle session's
 * dir that long across restarts (`keptSessionTtlMs`, VM-288), so a later resume would find nothing anyway.
 */
export const SLEEP_EXPIRY_MS = 14 * 24 * 3600_000;
/** Run events that show a turn is running (task VM-172); `result` ends it. */
const TURN_EVENTS = new Set(['text', 'tool', 'compacting']);

/** A node's refusal of a message that the session takes once it is idle (it is answering or letting go). */
const RESUMABLE_REFUSAL = /take no live input|went idle/;

/** The node refuses a start of a run it is already running (`run.start` of an active run). */
export const ALREADY_ACTIVE = /is already active on this node/;
/** The provider's answer to a resume of a conversation it no longer has (Claude Code; task VM-252, VM-1771). */
const NO_CONVERSATION = /No conversation found/i;

/** The options of {@link RunService.start}. */
type StartOptions = NonNullable<Parameters<RunService['start']>[3]>;

/**
 * Whether a run start is automatic (VM-939): the scheduler (lanes, side runs), the system (OOM retries), schedules,
 * automations and device-triggered runbooks. A paused project refuses only these; the owner, controllers and runs
 * start by hand.
 */
export function automaticStart(actor: string): boolean {
  return actor === 'scheduler' || actor === 'system' || automaticSession(actor);
}

/**
 * Whether an interactive session start is automatic (VM-2019): a scheduled or device-triggered runbook's chat
 * (`schedule:`, `runbook:`) or an automation's. Not `system`: the master's own controller sessions (follow-ups, guard
 * holds, wake-ups) keep working while the project is paused (VM-939).
 */
export function automaticSession(actor: string): boolean {
  return actor.startsWith('schedule:') || actor.startsWith('automation:') || actor.startsWith('runbook:');
}

/**
 * Who stopped a run, for people (VM-1424): `owner`, `project controller`, `Controller` (the global one, VM-1599), `run <id>`,
 * `the master` (system); anything else as it is.
 */
export function stopActorText(actor: string): string {
  if (actor === 'controller:global') return 'Controller';
  if (actor.startsWith('controller:')) return 'project controller';
  if (actor.startsWith('run:')) return `run ${actor.slice(4)}`;
  if (actor === 'system') return 'the master';
  return actor;
}

export class RunService {
  private dispatcher: RunDispatcher | undefined;
  private readonly now: () => number;
  /** The master's own node (its in-process node, server.ts): where danger mode runs by default (task VM-473). */
  private masterNodeId: string | null = null;
  /**
   * Messages held on the master (tasks 450, VM-172): sent while the session was busy (a turn or compaction running,
   * letting go, resuming) or to a session without live input (Codex answers one message per process). They go
   * together, in order, at the turn's end (live input) or by resuming the idle session; editable and removable
   * until then.
   */
  private readonly queuedInput = new Map<string, HeldInput[]>();
  /** Interactive sessions with a turn running (task VM-172): from delivered input and run events until `result`. */
  private readonly busy = new Set<string>();
  /**
   * The message an idle session was resumed with, until its next turn shows the resume worked (task VM-252): when the
   * provider no longer has the conversation, the message goes into a fresh session instead of being lost.
   */
  private readonly resumedWith = new Map<string, WakeMessage>();
  /**
   * The messages a sleeping session is being woken with, until its next turn starts (VM-2477): a wake-up that fails
   * before the agent started puts them back in front of the queue.
   */
  private readonly wokenWith = new Map<string, HeldInput[]>();
  /** Failed wake-ups in a row and when the waiting messages wake the session again ({@link retryWakes}, VM-2477). */
  private readonly wakeRetry = new Map<string, { failed: number; at: number }>();
  /** Sessions whose resume found no conversation (an `error` event with reason `resume_not_found`, task VM-252). */
  private readonly resumeLost = new Set<string>();
  /** The latest delivered/dropped messages per run (task VM-172; in memory, bounded). */
  private readonly inputHistory = new Map<string, RunInputRecord[]>();

  /** The controller queue's delivery timer (task VM-645); only armed once {@link startPendingDelivery} ran. */
  private pendingTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Controller chats (`<project>:<chat>`) whose messages wait because no session could take them, not for a usage limit
   * (VM-3200): tried again when a node may have room. A turn that fails on its limit is not in it, so its own end never
   * sends it again.
   */
  private readonly waitingForSession = new Set<string>();
  /** When a heartbeat last made the master try them again. */
  private roomTriedAt = 0;
  private pendingArmed = false;
  /** Deliveries of held messages on their way to the node (VM-2361), by project and chat; settle, never reject. */
  private readonly heldInFlight = new Map<string, Promise<void>>();
  /** Messages that are starting the next controller session (VM-2373), by project and chat; settle, never reject. */
  private readonly controllerOpening = new Map<string, Promise<void>>();
  /** The running delivery pass ({@link deliverPending}); the next one waits for it. */
  private delivering: Promise<unknown> = Promise.resolve();
  /** Stops listening for accounts that become usable (VM-1418), set while the delivery is armed. */
  private pendingUnsubscribe: (() => void) | null = null;
  private startedUnsubscribe: (() => void) | null = null;
  private roomUnsubscribe: (() => void) | null = null;
  /** Adds a note to an inbox item's thread (late binding: the inbox is built after the service). */
  private noteItem: ((itemId: string, text: string) => void) | null = null;
  /** Context for a controller's next owner message (VM-1035: outcomes of approved calls), by controller actor. */
  private controllerNotes: ((actor: string, chat: string | null) => string | null) | null = null;

  /** The owner's answers on their way to sessions (VM-3158; late binding: chat requests are built after the service). */
  private answers: AnswerDelivery | null = null;
  /** Answers whose wake-up failed on the node before its answer to the resume was handled, by input id. */
  private readonly answersBack = new Set<string>();
  /** Requests from runs (VM-3159; late binding, like the answers). */
  private workerEvents: ControllerEvents | null = null;
  /** Sessions a message is on its way to. */
  private readonly landing = new Set<string>();

  /** When each run last asked for a push on demand (task VM-154; in memory: a master restart forgets it). */
  private readonly lastPush = new Map<string, number>();
  /** `GET /runs/:id/git` (task VM-944): the node is asked at most every RUN_GIT_STATUS_MIN_INTERVAL_S per run. */
  private readonly gitStatusAsked = new Map<
    string,
    { at: number; answer: Promise<{ repos: RunGitStatusRepo[]; at: string }> }
  >();

  constructor(private readonly opts: RunServiceOptions) {
    this.dispatcher = opts.dispatcher;
    this.now = opts.now ?? Date.now;
    this.memoryWindow = new RunMemoryWindow(() => this.now());
    // Recent memory peaks of active runs for placement's used mode (VM-1311), from the nodes' heartbeats.
    opts.events?.subscribe((event) => this.memoryWindow.onEvent(event));
  }

  /** Live memory samples of active runs (VM-1311). */
  readonly memoryWindow: RunMemoryWindow;

  /**
   * How placement counts the memory of `node`'s active runs (VM-1311): the node setting `placement.memory_mode`, else
   * the config's; `used` falls back to reserved after a recent OOM kill on the node and reports swap or PSI pressure
   * (VM-1317).
   */
  memoryCounting(node: Node, config: Pick<Config, 'placement'>): MemoryCounting {
    const p = config.placement;
    const own = nodeSetting(node.settings, 'placement.memory_mode');
    const mode = own === 'reserved' || own === 'used' ? own : p.memory_mode;
    const windowMs = p.memory_window_min * 60_000;
    const hb = node.last_heartbeat;
    const at = hb?.at ? Date.parse(hb.at) : NaN;
    const fresh = Number.isFinite(at) && this.now() - at <= LIVE_STATS_MAX_AGE_MS;
    const swap = fresh ? hb?.system?.swap : null;
    const swapPct = swap && swap.total_mb > 0 ? ((swap.total_mb - swap.free_mb) / swap.total_mb) * 100 : null;
    // Memory PSI (VM-1317): `full` avg10 of a fresh heartbeat; nodes without PSI (or older nodes) are not checked.
    const psi = fresh ? (hb?.memory_pressure?.full_avg10 ?? null) : null;
    const pressure =
      swapPct !== null && swapPct > p.memory_swap_max_pct
        ? `swap ${Math.round(swapPct)} % used > placement.memory_swap_max_pct ${p.memory_swap_max_pct} %`
        : psi !== null && psi > p.memory_psi_max
          ? `memory PSI full avg10 ${psi} % > placement.memory_psi_max ${p.memory_psi_max} %`
          : null;
    return {
      mode,
      headroomPct: p.memory_headroom_pct,
      floorMb: p.memory_floor_mb,
      windowMin: p.memory_window_min,
      peakMb: (runId) => this.memoryWindow.peakMb(runId, windowMs),
      fallback: mode === 'used' ? this.recentOomKill(node, p.memory_oom_fallback_min) : null,
      pressure,
    };
  }

  /**
   * Live memory of `node` for placement (VM-973): its last heartbeat while fresh — per-run use and free RAM; idle
   * sessions; how active runs' memory counts under `config` (VM-1311).
   */
  liveMemory(node: Node, config: Pick<Config, 'placement'>): LiveMemory {
    const hb = node.last_heartbeat;
    const at = hb?.at ? Date.parse(hb.at) : NaN;
    const fresh = Number.isFinite(at) && this.now() - at <= LIVE_STATS_MAX_AGE_MS;
    const stats = fresh ? (hb?.run_stats ?? {}) : {};
    return {
      usedMb: (id) => stats[id]?.memory_mb ?? null,
      idle: (run) =>
        (run.mode === 'controller' || run.mode === 'chat') &&
        this.opts.repos.runs.get(run.id)?.status === 'running' &&
        (this.opts.turnEnded?.(run.id) ?? false),
      freeMb: fresh && hb?.ram ? hb.ram.free_mb : null,
      minFreeMb: node.capacity.min_free_ram_mb,
      counting: this.memoryCounting(node, config),
    };
  }

  /**
   * How placement counts the memory of `node`'s active runs under the global config (VM-1311; `GET /nodes`
   * `runs_resources.memory`): projects that set their own `placement.memory_mode` count their runs their way.
   */
  nodeMemoryAccount(node: Node, active: readonly Run[]): MemoryAccount {
    const global = resolveConfig({ global: (this.opts.repos.config.get()?.data ?? {}) as ConfigOverrides }).config;
    return memoryAccount(active, this.liveMemory(node, global));
  }

  /** A run on the node killed for memory (or that lost a process to the OOM killer) in the last `minutes`, said. */
  private recentOomKill(node: Pick<Node, 'id' | 'name'>, minutes: number): string | null {
    if (minutes <= 0) return null;
    const since = this.now() - minutes * 60_000;
    // The newest runs of the node: one that ended within the window started among them.
    for (const r of this.opts.repos.runs.list({ node_id: node.id, limit: 50 }) as Run[]) {
      const ended = r.ended_at ? Date.parse(r.ended_at) : NaN;
      if (!Number.isFinite(ended) || ended < since) continue;
      if (!isOomFailure(r) && !r.reason?.includes(OOM_CHILD_NOTE)) continue;
      const until = new Date(ended + minutes * 60_000).toISOString().slice(11, 16);
      return (
        `OOM kill of run ${r.id} on ${node.name} at ${(r.ended_at ?? '').slice(11, 16)} UTC ` +
        `(placement.memory_oom_fallback_min ${minutes}: until ${until} UTC)`
      );
    }
    return null;
  }

  /** Late binding: the node channel is built after the service (task 268). */
  setDispatcher(dispatcher: RunDispatcher): void {
    this.dispatcher = dispatcher;
  }

  private atomic<T>(fn: () => T): T {
    return this.opts.events
      ? this.opts.events.atomic(() => this.opts.db.transaction(fn))
      : this.opts.db.transaction(fn);
  }

  /** Runs matching the query, newest first; `restrictTo` = the caller's project confinement. */
  list(
    query: Pick<RunListQuery, 'project' | 'node' | 'status' | 'mode' | 'since' | 'until'>,
    restrictTo: string | null,
    page: Pick<RunListFilter, 'after' | 'limit'> = {},
  ): Run[] {
    const { repos } = this.opts;
    let projectId: string | undefined;
    if (query.project) {
      const p = repos.projects.resolve(query.project);
      if (!p) throw HttpError.notFound('project not found');
      projectId = p.id;
    }
    if (restrictTo !== null) {
      if (projectId && projectId !== restrictTo) {
        throw new HttpError(403, 'forbidden', 'this token is confined to another project');
      }
      projectId = restrictTo;
    }
    let nodeId: string | undefined;
    if (query.node) {
      const n = repos.nodes.get(query.node) ?? repos.nodes.getByName(query.node);
      if (!n) throw HttpError.notFound('node not found');
      nodeId = n.id;
    }
    return repos.runs.list({
      ...(projectId ? { project_id: projectId } : {}),
      ...(nodeId ? { node_id: nodeId } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.mode ? { mode: query.mode } : {}),
      ...(query.since ? { since: query.since } : {}),
      ...(query.until ? { until: query.until } : {}),
      ...page,
    } as never) as Run[];
  }

  /** `GET /runs/stats` (task 156): the runs matching the filters grouped by `group_by`. */
  stats(query: RunStatsParams, restrictTo: string | null): RunStats {
    const { fields, unknown } = parseRunGroupBy(query.group_by);
    if (unknown.length > 0) {
      throw new HttpError(400, 'validation_failed', `cannot group runs by ${unknown.join(', ')}`, [
        { path: 'query.group_by', message: `one of ${RUN_GROUP_FIELDS.join(', ')}` },
      ]);
    }
    const runs = this.list(query, restrictTo).filter(
      (r) => (!query.provider || r.provider === query.provider) && (!query.model || r.model === query.model),
    );
    // Tasks verified or rejected per test run (task VM-511), from the runs' own task events.
    const tests = runs.filter((r) => r.mode === 'test' && ENDED_RUN_STATUSES.has(r.status));
    const events = this.opts.repos.events;
    let settled: Map<string, number> | undefined;
    if (tests.length > 0 && events) {
      const since = tests.reduce((min, r) => (r.created_at < min ? r.created_at : min), tests[0]!.created_at);
      const projects = new Set(tests.map((r) => r.project_id));
      settled = new Map();
      for (const project of projects.size === 1 ? projects : [undefined]) {
        for (const [run, ids] of settledByRuns({ events }, project, since)) settled.set(run, ids.size);
      }
    }
    return groupRuns(runs, fields, settled);
  }

  load(id: string): Run {
    const run = this.opts.repos.runs.get(id);
    if (!run) throw HttpError.notFound('run not found');
    return run as Run;
  }

  /** `GET /projects/:id/next-mode` (task 47): what a start without a mode would choose now. */
  nextMode(project: Project): ModeChoice {
    const config = resolveConfig({
      global: (this.opts.repos.config.get()?.data ?? {}) as ConfigOverrides,
      project: project.config_overrides as ConfigOverrides,
    }).config;
    return this.opts.selectMode?.(project, config) ?? { mode: 'dev', reason: 'default' };
  }

  /** `POST /projects/:id/runs`: creates the run (queued), then dispatches it. */
  async start(
    project: Project,
    body: RunStart,
    actor: string,
    opts: {
      /** Scheduler starts respect each node's `capacity.max_runs` (SPEC §7); manual starts do not (task 48). */
      nodeCaps?: boolean;
      /** A controller under the `allow_all` preset (task VM-290): may start anyway (`force`) like the owner. */
      trusted?: boolean;
      /**
       * An interactive controller/chat session (task 360) instead of a work run: dev config (resources, network; the
       * model from its own row of the model table, VM-1675), no task, and the first user message after the assembled context.
       */
      interactive?: {
        mode: 'controller' | 'chat';
        message?: string;
        /** Attachments of the opening message (task 537). */
        attachments?: AttachmentInput[];
        /** Extra data of the opening message's `run.input` event (the chat request it answers, VM-1150). */
        meta?: JsonObject;
        /** A chat's provider/model/effort the owner chose (task 80); the model policy fills the rest. */
        profile?: { provider: Provider; model?: string | undefined; effort?: Effort | undefined };
        /**
         * Sent to the session before the opening message but not shown as the owner's (task VM-1771: the resume block
         * of a lost session).
         */
        preamble?: string;
        /** The global controller chat a controller session belongs to (VM-2120); null/absent = the main chat. */
        chat?: string | null;
        /** The messages in `message` (VM-2354); absent = it is one. */
        turn?: TurnMessage[];
      };
      /** The scheduler's lane for this dev run (null = the main stream); wins over `body.lane`. */
      lane?: Lane | null;
      /** Only the checks and the placement, nothing is created (see {@link preflight}). */
      dryRun?: boolean;
      /** With `dryRun`: receives what the start would have done (see {@link preview}, task VM-499). */
      onDryRun?: (preview: RunPreview) => void;
      /**
       * Smaller requests than the config's for a light session (the provisioning agent, task VM-179): what placement
       * reserves; capped at the limits, which stay as configured.
       */
      requests?: Partial<RunResources['requests']>;
      /**
       * Sibling containers the run starts (task VM-860: a runbook's heavy test services, `requires.resources`): added
       * to its requests on top of the limits, so placement takes only a node that holds both; dispatch raises the
       * Docker-in-run budget to it.
       */
      services?: { reservation: ServiceReservation; source: string };
      /** The automatic retry of a run killed for memory (task VM-322): its raised memory limit, stamped on the run. */
      oomRetry?: { of: string; memoryMb: number };
      /**
       * A design variant's run (VM-504, the scheduler): its provider/model/effort instead of the model policy's, and
       * only its accounts when they name accounts of the provider.
       */
      variant?: {
        name: string;
        provider: Provider;
        model?: string | undefined;
        effort?: Effort | undefined;
        accounts: readonly string[];
      };
      /**
       * A pipeline `agent` step's run (task VM-1190): its prompt carries the step's instruction and inputs instead of
       * the task loop (no task, no queue, no test role), and it ends with a verdict (`vibem verdict`).
       */
      pipelineStep?: RunPipelineStep;
    } = {},
  ): Promise<Run> {
    // Attachments are checked before anything is created (task 537).
    const attached = opts.interactive?.attachments?.length
      ? await this.validate(project, opts.interactive.attachments, actor)
      : [];
    const checked = this.checkStart(project, body, actor, opts);
    // The checks only read and compute; a dry run stops before the first side effect (task 543).
    if (opts.dryRun) {
      opts.onDryRun?.(checked.preview);
      return undefined as unknown as Run;
    }
    return this.launch(project, actor, opts, attached, checked);
  }

  /**
   * The checks of {@link start}, in one synchronous step: whether the run may start now, and with what (mode, model,
   * node, account, resources). Throws the start's refusal; creates nothing. The OOM retry plans with it (VM-2480).
   */
  private checkStart(project: Project, body: RunStart, actor: string, opts: StartOptions) {
    const nodeCaps = opts.nodeCaps === true;
    // Start anyway on taken resources (task VM-177): the owner's call only.
    const force = body.force === true;
    if (force && actor !== 'owner' && !opts.trusted) {
      throw new HttpError(403, 'forbidden', 'only the owner starts a run anyway (force)');
    }
    // Research and design are task types of dev runs (VM-1727): a start naming them as its mode is refused with what to
    // do instead (VM-1905; the API schema refuses it first, this catches callers that build the body themselves).
    const sideHint = body.mode ? sideModeStartHint(body.mode) : null;
    if (sideHint) throw new HttpError(400, 'validation_failed', sideHint, { reason: 'side_mode' });
    const interactive = opts.interactive;
    if (interactive) body = { ...(body.node ? { node: body.node } : {}), mode: 'dev' };
    // Pause stops only the automatic starts (VM-939, owner decision 2026-12-06; VM-160 kept controller and chats): the
    // owner's and controllers' starts work while paused. Archived or done projects start nothing.
    if (project.status === 'paused' && (interactive ? automaticSession(actor) : automaticStart(actor))) {
      throw new HttpError(
        409,
        'project_paused',
        `project ${project.slug} is paused: no automatic run starts (${actor}); start it by hand or resume the project`,
      );
    }
    if (project.status !== 'active' && project.status !== 'paused') {
      // With the word of the web UI's button (VM-2716); the trash refuses before this.
      const back = { archived: 'unarchive', done: 'reopen', deleted: 'restore' }[project.status];
      throw HttpError.conflict(`project ${project.slug} is ${project.status}; ${back} it before starting runs`);
    }
    const hold = this.opts.budgetHold?.(project) ?? null;
    if (hold) throw HttpError.conflict(hold, { reason: 'budget_exceeded' });
    const needs = interactive ? null : (this.opts.secretsHold?.(project) ?? null);
    if (needs) throw new HttpError(409, 'needs_secrets', needs);
    // The owner may start anyway (`force`): the master's view of the service may be the wrong one.
    const outage = interactive || force ? null : (this.opts.outages?.hold(project) ?? null);
    if (outage) throw new HttpError(409, 'service_unavailable', outage);
    const effective = resolveConfig({
      global: (this.opts.repos.config.get()?.data ?? {}) as ConfigOverrides,
      project: project.config_overrides as ConfigOverrides,
    });
    const resolved = effective.config;
    // Danger mode (task VM-473): the global controller's session runs on the host runtime of the mode's node with full
    // machine access; the node must still allow full access and the host runtime (placement says which it refuses).
    const danger = interactive?.mode === 'controller' ? this.dangerSession(project, resolved) : null;
    if (danger) body = { ...body, node: danger.node };
    // Full machine access (task VM-36): network full and every prompt-builder action allowed for this project's runs.
    const config = withFullAccess(
      danger ? { ...resolved, full_access: true, runtime: { ...resolved.runtime, dev: 'host' } } : resolved,
    );
    const fullAccess = config.full_access;
    const taskIds: string[] = [];
    let task: Task | undefined;
    if (body.task) {
      task = this.opts.repos.tasks.resolve(body.task);
      if (!task || task.project_id !== project.id) throw HttpError.notFound(`task not found in ${project.slug}`);
      taskIds.push(task.id);
    }
    // An explicit mode is the owner's one-time force (SPEC §6.2); a given task implies its mode; else choose.
    const choice: ModeChoice<ScheduledMode> = body.mode
      ? { mode: body.mode, reason: `forced ${body.mode}` }
      : task
        ? taskMode(task)
        : (this.opts.selectMode?.(project, config) ?? { mode: 'dev', reason: 'default' });
    // No work in any mode: a manual start still runs dev (the agent picks with `vibem next` or files work).
    const mode: ScheduledMode = choice.mode ?? 'dev';
    if (task && !interactive) {
      const holder = activeHolders(this.opts.repos, task).find(
        (r) =>
          r.mode !== 'chat' &&
          ((r.mode === 'test') === (mode === 'test') ||
            // An OOM retry is planned while its task is still in progress for the killed run (VM-2480).
            (task.status === 'in_progress' && !opts.oomRetry)),
      );
      if (holder)
        throw new HttpError(409, 'taken_by_run', `${task.key} is taken by ${holder.mode} run ${holder.id}`, {
          reason: 'taken_by_run',
          key: task.key,
          run_id: holder.id,
          mode: holder.mode,
          action: 'start',
          status: task.status,
        });
    }
    // The settings of the mode: research and design have none of their own (VM-1840), they read dev's.
    const cfgMode = configModeOf(mode);
    // Parallel lanes (SPEC §17.35, task 475): dev runs only; an explicit lane must be open, a task's lane is implied.
    let lane: Lane | undefined;
    if (!interactive) {
      if (opts.lane !== undefined) lane = opts.lane ?? undefined;
      else if (body.lane) {
        if (!this.opts.lanes) throw HttpError.notFound('lane not found');
        lane = this.opts.lanes.load(project, body.lane);
        if (lane.status !== 'open') throw HttpError.conflict(`lane ${lane.key} is closed`, { reason: 'lane_closed' });
        if (mode !== 'dev') {
          throw HttpError.conflict(`lane runs are dev runs (got ${mode})`, { reason: 'lane_mode' });
        }
      } else if (task && mode === 'dev') lane = this.opts.lanes?.ofTask(task);
      if (mode !== 'dev') lane = undefined;
    }
    // A repo planned without a git provider has no remote: the node could not clone it (task 276).
    const noRemote = (this.opts.repos.repos?.list(project.id) ?? []).filter((r) => !r.remote.trim());
    if (noRemote.length > 0) {
      const names = noRemote.map((r) => r.name).join(', ');
      throw new HttpError(
        409,
        'conflict',
        `repo ${names} of ${project.slug} has no remote (no git provider configured); set one with ` +
          `\`vibem repo set ${noRemote[0]!.name} --project ${project.slug} --remote <url>\` or configure a git provider`,
        { reason: 'repo_without_remote', repos: noRemote.map((r) => r.name) },
      );
    }
    // Repos saved before provider refs were resolved on save (task VM-48) would reach the node as a local path.
    const unresolved = (this.opts.repos.repos?.list(project.id) ?? []).filter((r) => parseProviderRef(r.remote));
    if (unresolved.length > 0) {
      const r = unresolved[0]!;
      throw new HttpError(
        409,
        'conflict',
        `repo ${unresolved.map((x) => x.name).join(', ')} of ${project.slug} has the unresolved provider ref ` +
          `${r.remote}; save it again (\`vibem repo set ${r.name} --project ${project.slug} --remote ${r.remote}\`) ` +
          `to resolve it to the provider's clone URL, or set the clone URL`,
        { reason: 'repo_unresolved_ref', repos: unresolved.map((x) => x.name) },
      );
    }
    // Memory from measured history (task VM-974): the mode's p50/p95 × 1.25 where the config leaves memory unset.
    const sessionMode: Run['mode'] = interactive?.mode ?? mode;
    const memorySet = memorySetBy(effective.explain);
    const measured =
      memorySet.request && memorySet.limit
        ? null // nothing is left to the measured default
        : measuredMemory(
            this.opts.repos.runs.newestMeasured(project.id, sessionMode, measuredStatuses(), MEMORY_DEFAULT_WINDOW),
            sessionMode,
          );
    const fromConfig = withMeasuredMemory(runResources(config), memorySet, measured);
    const configured: WantedResources = opts.oomRetry
      ? { ...fromConfig, limits: { ...fromConfig.limits, memory_mb: opts.oomRetry.memoryMb } }
      : fromConfig;
    const requested: WantedResources = opts.requests
      ? {
          ...configured,
          requests: {
            ...configured.requests,
            ...Object.fromEntries(
              Object.entries(opts.requests).map(([k, v]) => {
                const limit = configured.limits[k as keyof WantedResources['limits']];
                return [k, limit === null ? v : Math.min(v, limit)];
              }),
            ),
          },
        }
      : configured;
    const services = serviceAmounts(opts.services?.reservation);
    const wantedResources: WantedResources = services
      ? {
          ...requested,
          services,
          notes: [
            ...(requested.notes ?? []),
            `requests include ${opts.services!.source}'s test services: ${serviceText(services)}`,
          ],
        }
      : requested;
    // Node work windows apply to work runs, not to the controller and chats the owner talks to (task VM-3).
    const windowsTz = interactive ? null : ownerTimeZone(config.schedule.timezone);
    // Placement labels (SPEC §8, task 91): the mode's config plus the task's own requirements (they win per key).
    const placementLabels = {
      require: { ...config.placement[cfgMode].require, ...(task?.requirements?.labels ?? {}) },
      prefer: { ...config.placement[cfgMode].prefer },
    };
    // Devices the task requires (VM-2): only a node that can give them takes the run (dispatch then locks them).
    const devices = deviceWants(interactive ? null : task);
    // GPUs (task VM-271): the task's requirement, else the config; controllers and chats take none.
    const gpu = interactive ? null : runGpuRequest([task], config.resources.limits.gpu);
    // Runtime (SPEC §3.4, task 467): host runs cannot enforce egress rules, so only `full` network runs go there.
    const runtime = config.runtime[cfgMode];
    if (runtime === 'host') {
      const net = config.network[cfgMode];
      const policy =
        config.prompt_builder[cfgMode].forbid.includes('network') && net.policy === 'full' ? 'allowlist' : net.policy;
      if (policy !== 'full') {
        throw HttpError.conflict(
          `${mode} runs of ${project.slug} use runtime host, which cannot enforce the network policy ${policy}; ` +
            `use runtime docker or network policy full`,
          { reason: 'runtime_network', runtime, policy },
        );
      }
      // The host runtime has no GPU passthrough (task VM-272): a GPU run there would start without its GPUs.
      if (gpu) {
        throw HttpError.conflict(
          `${mode} runs of ${project.slug} use runtime host, which cannot pass GPUs into a run; ` +
            `use runtime docker or drop the GPU request (${task?.requirements?.gpu ? `task ${task.key}` : 'resources.limits.gpu'})`,
          { reason: 'runtime_gpu', runtime },
        );
      }
    }
    // Where the run goes for a provider: the node the start named, else the lane's preferred node, else any node. A
    // preference never holds the lane (VM-2539): a node that is gone or refuses the run leaves the choice to placement.
    let preferredNote: string | null = null;
    const placeOn = (provider: Provider, accountNames: readonly string[] | undefined, pin: string | undefined) => {
      const on = (nodeRef: string | undefined) =>
        this.place(
          project,
          provider,
          nodeRef,
          wantedResources,
          nodeCaps,
          runtime,
          placementLabels,
          windowsTz,
          force,
          interactive?.mode ?? mode,
          fullAccess,
          devices,
          gpu,
          accountNames,
          undefined,
          pin,
        );
      preferredNote = null;
      if (body.node || !lane?.node) return on(body.node);
      try {
        return on(lane.node);
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        const why = err.message.replace(/^no node can take the run: /, '');
        preferredNote = `the preferred node ${lane.node} of lane ${lane.key} cannot take the run: ${why}`;
        return on(undefined);
      }
    };
    // Provider/model/effort by the model policy (SPEC §17.23, task 175); a provider counts as usable when it places.
    // A dev run started for a research or design task (VM-1839) gets the model rules of its task type (VM-1840).
    const profileMode: ScheduledMode = mode;
    const wanted = interactive?.profile ?? opts.variant;
    let chosen: ModelChoice | null = null;
    if (wanted) {
      try {
        chosen = opts.variant
          ? variantModel(
              config,
              chooseModel({ mode, provider: this.accountProvider(project, mode), config, task: task ?? null }),
              opts.variant,
            )
          : chatModel(config, wanted);
      } catch (err) {
        throw new HttpError(400, 'validation_failed', err instanceof Error ? err.message : String(err));
      }
    }
    // A run that draws a design variant says so (VM-2302), also one started by hand for the variant's task.
    const drawn = interactive || mode !== 'dev' ? null : (opts.variant ?? null);
    const designVariant = drawn
      ? { name: drawn.name, accounts: [...drawn.accounts] }
      : !interactive && mode === 'dev' && task && isVariant(task)
        ? { name: variantName(task)!, accounts: [] }
        : null;
    // The task's or its lane's run profile (VM-1911): dev runs only, not design variants (they name their own).
    const runProfile = interactive || opts.variant || mode !== 'dev' ? null : this.profileInput(task, lane);
    const profile =
      chosen ??
      chooseModel({
        mode: profileMode,
        // Controller sessions and chats take their own row of the model table (VM-1675).
        session: interactive?.mode,
        // The provider follows the account (VM-1906): the first serviceable account in the mode's order.
        provider: this.accountProvider(project, interactive?.mode ?? mode),
        config,
        task: task ?? null,
        ...(lane?.model ? { laneModel: { model: lane.model, lane: lane.key } } : {}),
        profile: runProfile,
        budgetPct: this.opts.budgetPct?.(project, config) ?? null,
        pacing: this.opts.pacing?.(project) ?? null,
        ...(this.opts.limitFallback
          ? { fallbackAllowed: (provider: Provider) => this.opts.limitFallback!(project, provider) }
          : {}),
        usable: (provider, pin) => {
          try {
            placeOn(provider, opts.variant?.accounts, pin);
            return true;
          } catch {
            return false;
          }
        },
      });
    // A pinned account or provider that cannot take the run, without allow_fallback (VM-1911): the task waits.
    if (profile.waiting) {
      let why = '';
      try {
        placeOn(profile.provider, undefined, profile.account);
      } catch (err) {
        why = err instanceof Error ? err.message.replace(/^no node can take the run: /, '') : String(err);
      }
      const who = task ? `task ${task.key}` : `lane ${lane?.key ?? ''}`;
      const message = `${who} waits: ${profile.waiting}${why ? ` (${why})` : ''}`;
      if (task && !opts.dryRun) this.noteRunWait(task, message);
      throw new HttpError(409, 'conflict', message, {
        reason: 'run_profile_wait',
        ...(task ? { task: task.key } : {}),
        ...(lane ? { lane: lane.key } : {}),
      });
    }
    const { node, account, explain, resources, overcommit, accountReason } = placeOn(
      profile.provider,
      opts.variant?.accounts,
      profile.account,
    );
    const preview: RunPreview = {
      mode,
      mode_reason: choice.reason,
      provider: profile.provider,
      model: profile.model,
      effort: profile.effort,
      model_reason: profile.reason,
      node: { id: node.id, name: node.name },
      lane: lane ? { id: lane.id, key: lane.key, name: lane.name } : null,
      runtime,
      overcommit: overcommit ?? null,
      placement: explain,
      account: account ? { id: account.id, name: account.name } : null,
    };
    return {
      preview,
      body,
      config,
      cfgMode,
      fullAccess,
      task,
      taskIds,
      choice,
      mode,
      lane,
      gpu,
      runtime,
      designVariant,
      runProfile,
      profile,
      node,
      account,
      explain,
      resources,
      overcommit,
      accountReason,
      preferredNote: preferredNote as string | null,
    };
  }

  /** Creates the run {@link checkStart} allowed and dispatches it. */
  private async launch(
    project: Project,
    actor: string,
    opts: StartOptions,
    attached: ValidatedAttachment[],
    checked: ReturnType<RunService['checkStart']>,
  ): Promise<Run> {
    const { body, config, cfgMode, fullAccess, task, taskIds, choice, mode, lane, gpu, runtime } = checked;
    const { designVariant, runProfile, profile, node, account, explain, resources, overcommit, accountReason } =
      checked;
    const { preferredNote } = checked;
    const interactive = opts.interactive;
    // "No sudo / system packages" in the prompt builder keeps the run's user non-root (task 309).
    // Full machine access (task VM-36): Docker runs are container root; host runs keep `run_as` (the run user gets sudo).
    const asRoot =
      (fullAccess && runtime === 'docker') ||
      (config.run_as[cfgMode] === 'root' &&
        !config.prompt_builder[cfgMode].forbid.some((f) => f === 'sudo' || f === 'system_packages'));
    const runMode: Run['mode'] = interactive?.mode ?? mode;
    // A dormant workshop wakes with its next run or chat (task 441) — once one is placed, not on a refused start (445).
    project = wakeWorkshop(this.opts.repos, this.opts.events, project, actor);
    const run = this.atomic(() => {
      // The account's limit is checked again where the run is reserved (VM-1655): a limit reported between the choice
      // and here (another run's transcript) refuses the start instead of a run that ends limited at once.
      const held = account ? this.opts.repos.accounts?.get(account.id) : undefined;
      const limitedUntil = held
        ? (accountLimitedUntil(held, this.now()) ?? providerNearLimit(held.provider_limits, this.now())?.until ?? null)
        : null;
      if (held && limitedUntil) {
        throw new HttpError(409, 'conflict', `no node can take the run: ${held.name} limited until ${limitedUntil}`, {
          reason: 'no_placement',
          nodes: [`${node.name}: ${held.name} limited until ${limitedUntil}`],
        });
      }
      // Parallel test sessions (VM-657): one gate session per pass runs the full quality gate.
      const testRole =
        runMode === 'test' && !opts.pipelineStep && workCycle(config).testSessions > 1
          ? testRoleFor(this.opts.repos.runs.list({ project_id: project.id, mode: 'test' }) as Run[])
          : null;
      const created = this.opts.repos.runs.create({
        project_id: project.id,
        mode: runMode,
        ...(testRole ? { test_role: testRole } : {}),
        node_id: node.id,
        account_id: account?.id ?? null,
        provider: profile.provider,
        model: profile.model,
        effort: profile.effort,
        task_ids: taskIds,
        lane_id: lane?.id ?? null,
        ...(opts.pipelineStep ? { pipeline_step: opts.pipelineStep } : {}),
        ...(interactive?.mode === 'controller' && interactive.chat ? { chat_id: interactive.chat } : {}),
        as_root: asRoot,
        full_access: fullAccess,
        runtime,
        resources: {
          ...resources,
          ...(gpu ? { gpu } : {}),
          ...(opts.oomRetry ? { limit_source: 'oom_retry' as const, oom_retry_of: opts.oomRetry.of } : {}),
        },
        // Version stamps known at creation (SPEC §17.7); the dispatcher adds the prompt, the node image and CLI.
        stamps: {
          ...(this.opts.buildStamps?.(node) ?? { vibem_version: VERSION, node_version: node.vibem_version || null }),
          config_hash: stampHash(config),
          model_reason: profile.reason,
          ...(profile.rule ? { model_rule: profile.rule } : {}),
          ...(profile.profile ? { model_profile: profile.profile } : {}),
          ...(profile.account !== undefined ? { account_pin: profile.account } : {}),
          ...(designVariant ? { design_variant: designVariant } : {}),
          ...(runProfileKey(runProfile?.profile) ? { run_profile: runProfileKey(runProfile?.profile)! } : {}),
          ...(accountReason ? { account_reason: accountReason.reason } : {}),
          mcp: this.opts.mcpStamps?.(project, runMode, profile.provider) ?? [],
          skills: this.opts.skillStamps?.(project, runMode) ?? [],
          ...(overcommit ? { overcommit } : {}),
          // A node the start named (by hand or a danger session's): automatic setup retries keep it.
          ...(body.node ? { node_pinned: true } : {}),
        },
      }) as Run;
      // Held from now on (VM-3120), not only from its dispatch: two starts at once cannot both count on the device.
      if (!interactive) this.opts.testDevices?.acquire(created.id, deviceWants(task), project.id, node.id);
      this.opts.events?.publish({
        type: 'run.queued',
        actor,
        project_id: project.id,
        run_id: created.id,
        node_id: node.id,
        summary:
          `${runMode} run queued on ${node.name} (${profile.provider} ${profile.model}` +
          `${account ? `, account ${account.name}` : ''}${asRoot ? ', as root' : ''}` +
          `${fullAccess ? ', FULL MACHINE ACCESS' : ''}; ${choice.reason})` +
          (overcommit ? `; started anyway by ${actor}, node overcommitted: ${overcommit}` : ''),
        data: {
          run: created,
          mode_reason: choice.reason,
          placement: explain,
          ...(overcommit ? { overcommit } : {}),
        } as unknown as JsonObject,
      });
      return created;
    });
    // The task's run profile no longer holds it (VM-1911).
    if (task?.run_wait) this.opts.repos.tasks.update(task.id, { run_wait: null });
    this.opts.runLog?.record(run.id, {
      step: 'queued',
      state: 'info',
      detail: `${runMode} run started by ${actor} (${choice.reason})`,
    });
    this.opts.runLog?.record(run.id, {
      step: 'placement',
      state: 'ok',
      detail:
        `node ${node.name}; ${profile.provider} ${profile.model} (${profile.effort})` +
        `${account ? `; account ${account.name}` : ''}${asRoot ? '; as root' : ''}${profile.reason ? ` — ${profile.reason}` : ''}`,
    });
    if (preferredNote) {
      this.opts.runLog?.record(run.id, { step: 'placement', state: 'info', detail: preferredNote.slice(0, 500) });
    }
    // Only a choice among several candidates is worth a log line (one usable account or a pin is in the stamp).
    if (accountReason?.compared) {
      this.opts.runLog?.record(run.id, {
        step: 'placement',
        state: 'info',
        detail: `account choice: ${accountReason.reason}`,
      });
    }
    if (overcommit) {
      this.opts.runLog?.record(run.id, {
        step: 'placement',
        state: 'info',
        detail: `started anyway: node ${node.name} is overcommitted — ${overcommit}; the run may be OOM-killed`,
      });
    }
    // The limits it got on that node (task VM-130): automatic ones, and limits capped at the node's per-run max.
    this.opts.runLog?.record(run.id, {
      step: 'placement',
      state: resources.notes?.length ? 'warn' : 'info',
      detail:
        `limits ${cpusText(resources.limits.cpus)}, ${resources.limits.memory_mb} MB` +
        `${resources.auto?.length ? ` (${resources.auto.map((k) => (k === 'cpus' ? 'CPU' : 'memory')).join(' and ')} auto: node default)` : ''}` +
        `; requests ${cpusText(resources.requests.cpus)}, ${resources.requests.memory_mb} MB` +
        `${resources.notes?.length ? ` — ${resources.notes.join('; ')}` : ''}`,
    });
    // The message that opens an interactive session, like later ones (task 406: the chat shows the owner's side),
    // with its attachments stored as artifacts of the new run (task 537).
    const prepared = await this.prepareAttachments(run, attached, actor);
    const message = interactive ? messageWithAttachments(interactive.message ?? '', prepared.refs) : '';
    const answer = answerOf(interactive?.meta);
    const event = controllerEventOf(interactive?.meta);
    if (interactive && message) {
      // Delivered with the start, like later messages (task VM-1415: the owner may edit it while it is the last one).
      const inputId = newId();
      const at = new Date(this.now()).toISOString();
      this.remember({
        id: inputId,
        run_id: run.id,
        text: message,
        actor,
        state: 'delivered',
        created_at: at,
        delivered_at: at,
        dropped_at: null,
        drop_reason: null,
        ...(answer ? { chat_request_id: answer.request_id } : {}),
        ...(event ? { controller_event_id: event } : {}),
      });
      if (!answer) {
        this.turnGot(
          run,
          inputId,
          interactive.turn ?? [
            this.turnMessage(interactive.message ?? '', actor, interactive.attachments, { meta: interactive.meta }),
          ],
        );
      }
      this.opts.events?.publish({
        type: 'run.input',
        actor,
        project_id: project.id,
        run_id: run.id,
        ...(run.node_id ? { node_id: run.node_id } : {}),
        summary:
          `${runLabel(run)}: started by ${actor}: ${(interactive.message ?? '').replace(/\s+/g, ' ').slice(0, 120)}` +
          attachmentsSuffix(prepared.refs),
        data: {
          text: interactive.message ?? '',
          input_id: inputId,
          started: true,
          mode: run.mode,
          ...interactive.meta,
          ...(prepared.refs.length ? { attachments: prepared.refs } : {}),
        } as unknown as JsonObject,
      });
    }
    // An interactive session starts with its first turn (task VM-172): messages wait for its end.
    if (interactive && message) this.busy.add(run.id);
    // Stopped (or archived, budget-stopped) while its attachments were stored (task VM-1276): it stays ended.
    if (this.dispatcher && this.opts.repos.runs.get(run.id)?.status !== 'queued') {
      this.busy.delete(run.id);
      this.opts.runLog?.record(run.id, { step: 'dispatch', state: 'info', detail: 'run ended before its dispatch' });
      return this.load(run.id);
    }
    if (this.dispatcher) {
      this.opts.runLog?.record(run.id, { step: 'dispatch', state: 'started', detail: `to node ${node.name}` });
      try {
        const sent =
          message && interactive?.preamble ? `${interactive.preamble.trimEnd()}\n\n---\n\n${message}` : message;
        await this.dispatcher.start(
          run,
          sent
            ? {
                message: sent,
                ...(prepared.node.length ? { attachments: prepared.node } : {}),
                ...(answer ? { message_id: answer.message_id } : {}),
              }
            : {},
        );
        if (answer) this.answers?.took(answer.request_id, run.id, true);
        if (event) this.workerEvents?.took(event, run.id);
        const ended = ENDED_RUN_STATUSES.has(this.opts.repos.runs.get(run.id)?.status ?? 'queued');
        this.opts.runLog?.record(
          run.id,
          ended
            ? { step: 'dispatch', state: 'info', detail: 'run ended before its dispatch' }
            : { step: 'dispatch', state: 'ok' },
        );
      } catch (err) {
        this.opts.runLog?.record(run.id, {
          step: 'dispatch',
          state: 'failed',
          output: err instanceof Error ? err.message : String(err),
        });
        return this.end(
          run,
          'failed',
          `dispatch failed: ${err instanceof Error ? err.message : String(err)}`,
          'system',
        );
      }
    }
    return this.load(run.id);
  }

  /**
   * `POST /runs/:id/stop`: a queued run ends `stopped` at once; a running one whose node is disconnected keeps the stop
   * pending until the node is back (VM-2014; a node past the unreachable grace loses its runs anyway); an active run is
   * stopped by its node, which reports the exit (the run keeps its status until then; `reason` records the request,
   * `why` replaces the default "stopped by <actor>", e.g. for budget stops).
   */
  async stop(run: Run, actor: string, why?: string, kill = false): Promise<Run> {
    if (ENDED_RUN_STATUSES.has(run.status)) throw HttpError.conflict(`run ${run.id} already ended (${run.status})`);
    const reason = why ?? `${kill ? 'killed' : 'stopped'} by ${stopActorText(actor)}`;
    // An idle session has no container (task 360): it just ends. What it pushed when it went idle is merged now
    // (task 80: chat edits reach merge_to when the chat ends).
    if (run.status === 'queued' || run.status === 'idle' || !this.dispatcher) {
      const ended = this.end(run, 'stopped', reason, actor);
      if (run.status === 'idle') {
        this.dispatcher?.mergeEnded?.(ended);
        // Its node drops the kept worktree now (task 493; best effort — a node restart reaps it anyway).
        if (run.node_id) void this.dispatcher?.stop(run, reason).catch(() => false);
      }
      return ended;
    }
    const delivered = await this.dispatcher.stop(run, reason, kill).catch(() => null);
    // The session may have gone idle while the stop was on its way (its turn ended first; task VM-93): the idle
    // report could not know about the stop, so the run would stay resumable — end it now, an idle one has no process.
    const now = (this.opts.repos.runs.get(run.id) as Run | undefined) ?? run;
    if (ENDED_RUN_STATUSES.has(now.status)) return now;
    if (now.status === 'idle') {
      const ended = this.end(now, 'stopped', reason, actor);
      this.dispatcher.mergeEnded?.(ended);
      // The node may have asked for credentials to push its work before this end (VM-2869): refused then, it asks again.
      if (now.node_id && now.stamps?.work_kept) void this.dispatcher.stop(now, reason).catch(() => false);
      return ended;
    }
    // The node is only disconnected (VM-2014; past the unreachable grace its runs are lost already) or did not answer
    // (VM-2288): the stop waits for it, so the node still interrupts the run, pushes what was committed and the run
    // merges as usual.
    if (
      !delivered &&
      now.node_id &&
      now.status === 'running' &&
      (delivered === null || this.dispatcher.nodeConnected?.(now.node_id) !== true)
    ) {
      return this.pendStop(now, reason, actor, kill);
    }
    if (!delivered) return this.end(now, 'stopped', `${reason} (node unreachable)`, actor);
    // The node reports the exit later: only this request's reason may name who stopped it (VM-1424).
    // Stored on the run (VM-1456): a master restart before the exit keeps who stopped it.
    this.opts.repos.runs.setStopRequest(run.id, reason);
    // A stop still pending from a disconnect (VM-2014) is this one now.
    return this.opts.repos.runs.update(run.id, {
      reason,
      ...(now.stamps?.stop_pending ? { unstamp: ['stop_pending' as const] } : {}),
    }) as Run;
  }

  /**
   * A soft stop (VM-1656, SPEC §17.19): every stop that is not the owner's (guards, budgets, controllers, the system)
   * first steers "stop now: commit, write the handoff, end" into the running session and stamps `stamps.soft_stop`;
   * {@link finishSoftStops} stops it hard {@link SOFT_STOP_MS} later unless it ended before. The hard stop goes through
   * the node, which pushes what was committed and reports the exit (merged as usual). A run that is not running, cannot
   * be steered or refuses the steer is stopped at once; a second soft stop while one is pending changes nothing.
   */
  async softStop(run: Run, kind: SoftStopKind, actor: string, why: string): Promise<Run> {
    const fresh = (this.opts.repos.runs.get(run.id) as Run | undefined) ?? run;
    if (ENDED_RUN_STATUSES.has(fresh.status)) return fresh;
    if (fresh.stamps?.soft_stop) return fresh;
    if (fresh.status !== 'running' || !fresh.node_id || !this.dispatcher?.steer) {
      return this.stop(fresh, actor, why);
    }
    try {
      await this.dispatcher.steer(fresh, softStopMessage(why), 'system');
    } catch (err) {
      this.opts.log?.('soft stop: the steer message failed, stopping at once', {
        run_id: fresh.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return this.stop(fresh, actor, why);
    }
    const at = this.now();
    const latest = (this.opts.repos.runs.get(run.id) as Run | undefined) ?? fresh;
    if (ENDED_RUN_STATUSES.has(latest.status)) return latest;
    const updated = this.opts.repos.runs.update(run.id, {
      stamps: {
        ...latest.stamps,
        soft_stop: {
          kind,
          reason: why,
          actor,
          at: new Date(at).toISOString(),
          until: new Date(at + SOFT_STOP_MS).toISOString(),
        },
      },
    }) as Run;
    this.opts.events?.publish({
      type: 'run.steer',
      actor,
      project_id: run.project_id,
      run_id: run.id,
      ...(run.node_id ? { node_id: run.node_id } : {}),
      summary: `${runLabel(run)}: stopping in ${SOFT_STOP_MS / 60_000} min (${why}); asked to commit and hand off`,
      data: { text: softStopMessage(why), soft_stop: { kind, reason: why } } as unknown as JsonObject,
    });
    return updated;
  }

  /**
   * "Finish and stop" (VM-1713, SPEC §17.19): a running work run is steered to finish its current task (tests, commit,
   * push, `vibem task review` or a handoff), take no new one and end. It is stamped `stamps.finish_request`: task
   * start/next of a task it has not claimed answers 409 `finish_requested`, a succeeded end says "finished on request"
   * and {@link finishSoftStops} gives it a soft stop (kind `finish`) after `modes.<mode>.finish_timeout_minutes`. A
   * session without live input (Codex exec) is stamped all the same (`delivered: false`): its next `vibem next` tells
   * it. Asking again while one is pending changes nothing; an ended run answers 409.
   */
  async requestFinish(run: Run, actor: string, why?: string): Promise<Run> {
    const fresh = (this.opts.repos.runs.get(run.id) as Run | undefined) ?? run;
    if (ENDED_RUN_STATUSES.has(fresh.status)) {
      throw HttpError.conflict(`run ${fresh.id} already ended (${fresh.status})`);
    }
    if (!(FINISH_MODES as readonly string[]).includes(fresh.mode)) {
      throw HttpError.conflict(
        `run ${fresh.id} is a ${fresh.mode} session: only task runs (${FINISH_MODES.join(', ')}) finish their task; stop it instead`,
        { reason: 'not_work_run' },
      );
    }
    if (fresh.status !== 'running') {
      throw HttpError.conflict(
        `run ${fresh.id} is ${fresh.status}: only a running run can finish and stop; stop it instead`,
        {
          reason: 'not_running',
        },
      );
    }
    if (fresh.stamps?.finish_request) return fresh;
    const reason = why ?? `requested by ${stopActorText(actor)}`;
    const task = this.currentTaskOf(fresh);
    let minutes = FINISH_TIMEOUT_DEFAULT_MINUTES;
    try {
      const mode = this.config(this.projectOf(fresh)).modes[configModeOf(fresh.mode as (typeof FINISH_MODES)[number])];
      minutes = mode.finish_timeout_minutes ?? FINISH_TIMEOUT_DEFAULT_MINUTES;
    } catch {
      // an invalid config keeps the default
    }
    const text = finishRequestMessage(task?.key ?? null, stopActorText(actor));
    let undelivered: string | null = null;
    try {
      if (!this.dispatcher?.steer) throw new Error('this master cannot reach the run on its node');
      await this.dispatcher.steer(fresh, text, 'system');
    } catch (err) {
      undelivered = err instanceof Error ? err.message : String(err);
    }
    const latest = (this.opts.repos.runs.get(run.id) as Run | undefined) ?? fresh;
    if (ENDED_RUN_STATUSES.has(latest.status)) return latest;
    const at = this.now();
    const updated = this.opts.repos.runs.update(run.id, {
      stamps: {
        ...latest.stamps,
        finish_request: {
          actor,
          reason,
          task_key: task?.key ?? null,
          at: new Date(at).toISOString(),
          until: new Date(at + minutes * 60_000).toISOString(),
          ...(undelivered ? { delivered: false as const } : {}),
        },
      },
    }) as Run;
    const what = task ? `finishing ${task.key}` : 'finishing';
    this.opts.runLog?.record(run.id, {
      step: 'session',
      state: 'info',
      output:
        `Finish and stop ${reason}: ${what}, then the run ends (no new task; a soft stop after ${minutes} min)` +
        (undelivered ? `; the steer was not delivered (${undelivered}), its next \`vibem next\` tells it` : ''),
    });
    this.opts.events?.publish({
      type: 'run.steer',
      actor,
      project_id: run.project_id,
      run_id: run.id,
      ...(run.node_id ? { node_id: run.node_id } : {}),
      summary:
        `${runLabel(run)}: ${what}, stops after this task (${reason}; soft stop after ${minutes} min)` +
        (undelivered ? `; the steer was not delivered (${undelivered})` : ''),
      data: {
        text,
        finish_request: { actor, reason, task_key: task?.key ?? null, minutes },
        ...(undelivered ? { delivered: false, error: undelivered } : {}),
      } as unknown as JsonObject,
    });
    return updated;
  }

  /**
   * Cancel of "Finish and stop" (VM-1713): the stamp goes and the run is told to carry on (best effort: a session
   * without live input just gets tasks again). A run without a pending request answers 409.
   */
  async cancelFinish(run: Run, actor: string): Promise<Run> {
    const fresh = (this.opts.repos.runs.get(run.id) as Run | undefined) ?? run;
    if (ENDED_RUN_STATUSES.has(fresh.status)) {
      throw HttpError.conflict(`run ${fresh.id} already ended (${fresh.status})`);
    }
    const pending = fresh.stamps?.finish_request;
    if (!pending) {
      throw HttpError.conflict(`run ${fresh.id} has no pending "Finish and stop"`, { reason: 'no_finish_request' });
    }
    if (fresh.stamps?.soft_stop) {
      throw HttpError.conflict(`run ${fresh.id} is already being stopped (${fresh.stamps.soft_stop.reason})`, {
        reason: 'stopping',
      });
    }
    const updated = this.opts.repos.runs.update(run.id, { unstamp: ['finish_request'] }) as Run;
    const text = finishCancelMessage(stopActorText(actor));
    let undelivered: string | null = null;
    if (fresh.status === 'running' && this.dispatcher?.steer && pending.delivered !== false) {
      try {
        await this.dispatcher.steer(fresh, text, 'system');
      } catch (err) {
        undelivered = err instanceof Error ? err.message : String(err);
      }
    }
    this.opts.runLog?.record(run.id, {
      step: 'session',
      state: 'info',
      output: `Finish and stop cancelled by ${stopActorText(actor)}: the run carries on`,
    });
    this.opts.events?.publish({
      type: 'run.steer',
      actor,
      project_id: run.project_id,
      run_id: run.id,
      ...(run.node_id ? { node_id: run.node_id } : {}),
      summary: `${runLabel(run)}: Finish and stop cancelled by ${stopActorText(actor)}; carries on`,
      data: {
        text,
        finish_request: null,
        ...(undelivered ? { delivered: false, error: undelivered } : {}),
      } as unknown as JsonObject,
    });
    return updated;
  }

  /** The task a run works on now: its last claimed task still in progress (VM-1713), else null. */
  private currentTaskOf(run: Run): Task | null {
    for (const id of [...claimIds(run)].reverse()) {
      const task = this.opts.repos.tasks.get(id) as Task | undefined;
      if (task?.status === 'in_progress') return task;
    }
    return null;
  }

  /**
   * Context thresholds of unattended runs (VM-1679, `context_limits.<mode>`), checked as the transcript reports the
   * session's context: past `warn` the run is steered once to finish its step, commit, push, hand over and end
   * (`stamps.context_warn`; no new task, a succeeded end says "context limit"); past `critical` it gets a soft stop
   * (kind `context`, not a failure). Controllers and chats are refreshed instead (`controllerSayNow`). Returns what it
   * did.
   */
  async checkContext(run: Run): Promise<'warn' | 'critical' | null> {
    const fresh = (this.opts.repos.runs.get(run.id) as Run | undefined) ?? run;
    if (fresh.status !== 'running' || fresh.takeover || !fresh.node_id) return null;
    if (fresh.mode === 'controller' || fresh.mode === 'chat') return null;
    if (typeof fresh.context_tokens !== 'number' || fresh.stamps?.soft_stop) return null;
    let project: Project;
    try {
      project = this.projectOf(fresh);
    } catch {
      return null;
    }
    let limits;
    try {
      limits = this.config(project).context_limits[contextKind(fresh.mode, project.internal)];
    } catch {
      return null; // an invalid config never stops work
    }
    const window = sessionContextWindow(fresh);
    const t = contextThresholds(limits, window);
    const used = fresh.context_tokens;
    const of = window ? ` of ${window}` : '';
    if (t.critical !== null && used >= t.critical) {
      const stopped = await this.softStop(
        fresh,
        'context',
        'system',
        `context critical: ~${used}${of} tokens ≥ ${t.critical}`,
      );
      // Past the warning too: no new task, and a succeeded end says "context limit".
      if (!ENDED_RUN_STATUSES.has(stopped.status) && !stopped.stamps?.context_warn) {
        this.opts.repos.runs.update(run.id, {
          stamps: {
            ...stopped.stamps,
            context_warn: { tokens: used, threshold: t.warn, window, at: new Date(this.now()).toISOString() },
          },
        });
      }
      return 'critical';
    }
    if (used < t.warn || fresh.stamps?.context_warn) return null;
    const text = contextWarnMessage(used, window, t.warn);
    // A session without live input (Codex exec, VM-1681) cannot take the steer: it is stamped all the same — it gets
    // no new task (409 `context_limit` tells it to hand over and end) — and the run's log says so.
    let undelivered: string | null = null;
    try {
      if (!this.dispatcher?.steer) throw new Error('this master cannot reach the run on its node');
      await this.dispatcher.steer(fresh, text, 'system');
    } catch (err) {
      undelivered = err instanceof Error ? err.message : String(err);
    }
    const latest = (this.opts.repos.runs.get(run.id) as Run | undefined) ?? fresh;
    if (ENDED_RUN_STATUSES.has(latest.status)) return null;
    this.opts.repos.runs.update(run.id, {
      stamps: {
        ...latest.stamps,
        context_warn: {
          tokens: used,
          threshold: t.warn,
          window,
          at: new Date(this.now()).toISOString(),
          ...(undelivered ? { delivered: false } : {}),
        },
      },
    });
    this.opts.events?.publish({
      type: 'run.steer',
      actor: 'system',
      project_id: run.project_id,
      run_id: run.id,
      ...(run.node_id ? { node_id: run.node_id } : {}),
      summary:
        `${runLabel(run)}: context ~${used}${of} tokens ≥ ${t.warn}; ` +
        (undelivered
          ? `the steer was not delivered (${undelivered}): no new task from now on, its next \`vibem next\` tells it to hand over and end`
          : 'asked to hand over and end'),
      data: {
        text,
        context_warn: { tokens: used, threshold: t.warn },
        ...(undelivered ? { delivered: false, error: undelivered } : {}),
      } as unknown as JsonObject,
    });
    return 'warn';
  }

  /** Keeps an undelivered stop pending on the run (VM-2014): {@link deliverPendingStop} sends it once the node is back. */
  private pendStop(run: Run, reason: string, actor: string, kill: boolean): Run {
    this.opts.repos.runs.setStopRequest(run.id, reason);
    this.opts.runLog?.record(run.id, {
      step: 'session',
      state: 'info',
      output: `Stop not delivered: the node is not connected or did not answer; it is sent again (${reason})`,
    });
    return this.opts.repos.runs.update(run.id, {
      reason,
      stamps: { stop_pending: { reason, actor, kill, at: new Date(this.now()).toISOString() } },
    }) as Run;
  }

  /**
   * Sends a stop that waited for the run's node (VM-2014): when the node reports the session again and on the 30 s
   * tick. A soft stop's window is over by then, so it is a kill (the session had its wrap-up turn). True when the node
   * took it; the pending stop is cleared then and the run ends with the node's exit and the stop's reason.
   *
   * A node that has no such session ends the run here, since nothing will report its exit. Not so with `atHello`
   * (VM-2288): the stop goes out before `welcome`, and the node sends the exits it queued only after that, so the
   * session it "does not have" may be one whose exit is on its way. The tick's stop is answered after those exits.
   */
  async deliverPendingStop(run: Run, atHello = false): Promise<boolean> {
    const fresh = (this.opts.repos.runs.get(run.id) as Run | undefined) ?? run;
    const pending = fresh.stamps?.stop_pending;
    if (!pending || !this.dispatcher || ENDED_RUN_STATUSES.has(fresh.status)) return false;
    const kill = pending.kill || !!fresh.stamps.soft_stop;
    const delivered = await this.dispatcher.stop(fresh, pending.reason, kill).catch(() => null);
    if (!delivered) {
      if (delivered === false && !atHello && fresh.node_id && this.dispatcher.nodeConnected?.(fresh.node_id) === true) {
        const now = (this.opts.repos.runs.get(run.id) as Run | undefined) ?? fresh;
        if (!ENDED_RUN_STATUSES.has(now.status)) {
          this.end(now, 'stopped', `${pending.reason} (not running on its node)`, pending.actor);
        }
      }
      return false;
    }
    this.opts.repos.runs.update(run.id, { unstamp: ['stop_pending'] });
    this.opts.runLog?.record(run.id, { step: 'session', state: 'info', output: `Stop delivered: ${pending.reason}` });
    return true;
  }

  /**
   * Hard-stops the soft-stopped runs whose window is over (VM-1656); called every wake-up tick (30 s), so a master
   * restart keeps the deadline. Stops pending on a disconnected node (VM-2014) are sent again. Returns the runs it
   * stopped.
   */
  async finishSoftStops(): Promise<Run[]> {
    const now = this.now();
    const out: Run[] = [];
    for (const run of this.opts.repos.runs.list({ status: 'running' }) as Run[]) {
      // A stop that waited for the node (VM-2014): sent again on every tick until the node takes it.
      if (run.stamps?.stop_pending) {
        await this.deliverPendingStop(run);
        continue;
      }
      // "Finish and stop" past its limit (VM-1713): the soft stop's 2 minutes to commit and hand off, then the stop.
      const finish = run.stamps?.finish_request;
      if (
        finish &&
        !run.stamps.soft_stop &&
        Date.parse(finish.until) <= now &&
        !this.opts.repos.runs.stopRequest(run.id)
      ) {
        const minutes = Math.round((Date.parse(finish.until) - Date.parse(finish.at)) / 60_000);
        this.opts.runLog?.record(run.id, {
          step: 'session',
          state: 'info',
          output: `Finish and stop: still running after ${minutes} min; soft stop (${SOFT_STOP_MS / 60_000} min to commit and hand off)`,
        });
        try {
          await this.softStop(
            run,
            'finish',
            finish.actor,
            `finish and stop ${finish.reason}: not finished after ${minutes} min`,
          );
        } catch (err) {
          this.opts.log?.('the finish-and-stop timeout failed', {
            run_id: run.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        continue;
      }
      const soft = run.stamps?.soft_stop;
      if (!soft || Date.parse(soft.until) > now || this.opts.repos.runs.stopRequest(run.id)) continue;
      try {
        out.push(await this.stop(run, soft.actor, soft.reason));
      } catch (err) {
        this.opts.log?.('finishing a soft stop failed', {
          run_id: run.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // A work run that hit a usage limit inside its window is kept idle on the limit (VM-1677), not running: its soft
    // stop still happens when the window is over (VM-1803), and the limit resumer leaves it alone meanwhile.
    for (const run of this.opts.repos.runs.list({ status: 'idle' }) as Run[]) {
      const soft = run.stamps?.soft_stop;
      if (!soft || Date.parse(soft.until) > now || run.takeover === true) continue;
      if ((INTERACTIVE_MODES as readonly string[]).includes(run.mode)) continue;
      try {
        out.push(await this.stop(run, soft.actor, soft.reason));
      } catch (err) {
        this.opts.log?.('finishing a soft stop failed', {
          run_id: run.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return out;
  }

  /**
   * A work run that failed before its agent started while a service it needs does not answer (task VM-3123): the
   * reason to end it `stopped` with — no attempt, no stall, no setup hold; the tasks wait for the service. Null = its
   * failure stands (a service only suspected is probed now, and {@link retrySetup} tries the run again).
   */
  outageStop(run: Run, reason: string): string | null {
    if (run.started_at || !SETUP_RETRY_MODES.has(run.mode)) return null;
    const verdict = this.opts.outages?.setupFailure({ id: run.project_id }, reason);
    return verdict?.state === 'down' ? outageReason(verdict.message, reason) : null;
  }

  /** Whether a service the run's project needs does not answer now (VM-3123): a refused push then says nothing. */
  serviceDown(run: Pick<Run, 'project_id'>): boolean {
    return this.opts.outages?.verdict({ id: run.project_id })?.state === 'down';
  }

  /**
   * A task run that failed in setup (VM-1744, SPEC §6.4): with a transient cause and retries left it goes back to
   * `queued` and {@link dispatchSetupRetries} sends it again after the backoff; its tasks stay with it (no attempt
   * counted, no setup hold, no stall). Returns whether it was re-queued; false = end it as before.
   */
  retrySetup(run: Run, reason: string, actor: string): boolean {
    if (this.opts.repos.runs.stopRequest(run.id)) return false;
    const now = this.now();
    const key = setupErrorKey(reason);
    const recent = (
      this.opts.repos.events?.list({
        project_id: run.project_id,
        type: SETUP_RETRY_EVENT,
        since: new Date(now - SETUP_RETRY_WINDOW_MS).toISOString(),
        limit: 100,
      }) ?? []
    )
      .filter((e) => (e.data as { key?: unknown } | null)?.key === key)
      .map((e) => e.ts);
    const suspected =
      !run.started_at && this.opts.outages?.setupFailure({ id: run.project_id }, reason)?.state === 'checking';
    const plan = planSetupRetry(run, reason, recent, now, suspected);
    if (!plan.retry) {
      if (plan.attempts > 0 || isTransientSetupFailure(reason)) {
        this.opts.runLog?.record(run.id, {
          step: 'queued',
          state: 'info',
          detail: `setup failed, no automatic retry: ${plan.why}`,
        });
      }
      return false;
    }
    const at = new Date(now).toISOString();
    const attempts = [
      ...(run.stamps?.setup_retry?.attempts ?? []),
      { at, reason: reason.slice(0, 500), node_id: run.node_id, retry_at: plan.retryAt },
    ];
    const queued = this.opts.repos.runs.updateIfStatus(run.id, ['queued', 'starting', 'running'], {
      status: 'queued',
      reason: setupRetryReason(plan.attempt, plan.retryAt, reason.slice(0, 500)),
      stamps: { setup_retry: { attempts, next_at: plan.retryAt } },
    });
    if (!queued) return false;
    this.opts.runLog?.record(run.id, {
      step: 'queued',
      state: 'warn',
      detail: `setup failed (${reason.slice(0, 300)}): automatic retry ${plan.attempt} of ${SETUP_RETRY_MAX} at ${plan.retryAt.slice(11, 16)} UTC`,
    });
    this.opts.events?.publish({
      type: SETUP_RETRY_EVENT,
      actor,
      project_id: run.project_id,
      run_id: run.id,
      ...(run.node_id ? { node_id: run.node_id } : {}),
      summary: `${runLabel(run)} failed in setup; retry ${plan.attempt} of ${SETUP_RETRY_MAX} at ${plan.retryAt.slice(11, 16)} UTC: ${reason.slice(0, 200)}`,
      data: {
        attempt: plan.attempt,
        max: SETUP_RETRY_MAX,
        cause: reason.slice(0, 500),
        key,
        retry_at: plan.retryAt,
        node_id: run.node_id,
      },
    });
    return true;
  }

  /**
   * Sends the runs whose setup retry is due (VM-1744) to their node again; checked with the wake-up tick, so a master
   * restart keeps the backoff. A dispatch that fails is a setup failure too: retried while retries are left, else the
   * run fails.
   */
  async dispatchSetupRetries(): Promise<Run[]> {
    if (!this.dispatcher) return [];
    const now = this.now();
    const out: Run[] = [];
    for (const run of this.opts.repos.runs.list({ status: 'queued' }) as Run[]) {
      const retry = run.stamps?.setup_retry;
      if (!retry?.next_at) continue;
      // The service it needs turned out to be down (VM-3123): it ends now and its tasks wait, not the run. One that
      // is still being checked keeps the run waiting.
      const outage = this.opts.outages?.verdict({ id: run.project_id });
      if (outage?.state === 'down') {
        const last = retry.attempts.at(-1)?.reason ?? '';
        out.push(this.end(run, 'stopped', outageReason(outage.message, last), 'system'));
        continue;
      }
      if (outage || Date.parse(retry.next_at) > now) continue;
      // Claimed by clearing `next_at` while still queued: a stop meanwhile, or a second tick, wins or skips.
      const claimed = this.opts.repos.runs.updateIfStatus(run.id, ['queued'], {
        reason: null,
        stamps: { setup_retry: { attempts: retry.attempts, next_at: null } },
      }) as Run | undefined;
      if (!claimed) continue;
      const n = retry.attempts.length;
      const moved = this.movedForRetry(claimed);
      const node = moved.node_id ? this.opts.repos.nodes.get(moved.node_id) : undefined;
      this.opts.runLog?.record(run.id, {
        step: 'dispatch',
        state: 'started',
        detail: `automatic retry ${n} of ${SETUP_RETRY_MAX} to node ${node?.name ?? moved.node_id ?? '?'}`,
      });
      try {
        await this.dispatcher.start(moved);
        this.opts.runLog?.record(run.id, { step: 'dispatch', state: 'ok' });
        out.push(this.load(run.id));
      } catch (err) {
        const why = `dispatch failed: ${err instanceof Error ? err.message : String(err)}`;
        this.opts.runLog?.record(run.id, { step: 'dispatch', state: 'failed', output: why });
        const current = this.opts.repos.runs.get(run.id) as Run | undefined;
        if (!current || ENDED_RUN_STATUSES.has(current.status)) continue;
        const down = this.outageStop(current, why);
        if (down) out.push(this.end(current, 'stopped', down, 'system'));
        else if (!this.retrySetup(current, why, 'system')) {
          out.push(this.end(current, 'failed', afterRetriesReason(why, n), 'system'));
        }
      }
    }
    return out;
  }

  /**
   * A due setup retry (VM-1813) is placed again on the nodes where its setup has not failed yet, with the run's
   * provider, resources, runtime and the mode's and task's placement needs, and a fresh account there; when none of
   * them fits (or the start named its node: `node_pinned`) it stays where it is. Returns the run as it is dispatched.
   */
  private movedForRetry(run: Run): Run {
    const attempts = run.stamps?.setup_retry?.attempts ?? [];
    const failed = new Set(attempts.map((a) => a.node_id).filter((id): id is string => !!id));
    if (run.stamps?.node_pinned || !run.node_id || !run.provider || failed.size === 0) return run;
    const project = this.opts.repos.projects.get(run.project_id);
    if (!project) return run;
    const from = this.opts.repos.nodes.get(run.node_id)?.name ?? run.node_id;
    const config = withFullAccess(this.config(project));
    const task = run.task_ids[0] ? this.opts.repos.tasks.get(run.task_ids[0]) : undefined;
    // The mode's placement labels (the config's other `placement` keys are no modes).
    const byMode = (config.placement as unknown as Record<string, unknown>)[run.mode];
    const placement =
      byMode && typeof byMode === 'object' && 'require' in byMode
        ? (byMode as { require: Record<string, string>; prefer: Record<string, string> })
        : undefined;
    // Runs from before resources were stored take the mode's config, as a new start would.
    const wanted: WantedResources = run.resources ? retryResources(run.resources) : runResources(config);
    let placed: ReturnType<RunService['place']>;
    try {
      placed = this.place(
        project,
        run.provider,
        undefined,
        wanted,
        true,
        run.runtime,
        {
          require: { ...(placement?.require ?? {}), ...(task?.requirements?.labels ?? {}) },
          prefer: { ...(placement?.prefer ?? {}) },
        },
        ownerTimeZone(config.schedule.timezone),
        false,
        run.mode,
        run.full_access,
        deviceWants(task),
        run.resources?.gpu ?? null,
        // A design variant's run keeps to the variant's accounts (VM-2302).
        this.variantOf(run, config)?.accounts,
        failed,
        run.stamps?.account_pin,
        run.id,
      );
    } catch (err) {
      const why = err instanceof HttpError ? err.message.replace(/^no node can take the run: /, '') : String(err);
      this.opts.runLog?.record(run.id, {
        step: 'placement',
        state: 'info',
        detail: `no other node fits the setup retry, it stays on ${from}: ${why.slice(0, 300)}`,
      });
      return run;
    }
    const { node, account, resources } = placed;
    const moved = this.opts.repos.runs.updateIfStatus(run.id, ['queued'], {
      node_id: node.id,
      account_id: account?.id ?? null,
      resources: {
        ...resources,
        ...(run.resources?.gpu ? { gpu: run.resources.gpu } : {}),
        ...(run.resources?.limit_source ? { limit_source: run.resources.limit_source } : {}),
        ...(run.resources?.oom_retry_of ? { oom_retry_of: run.resources.oom_retry_of } : {}),
      },
    }) as Run | undefined;
    if (!moved) return run;
    this.opts.runLog?.record(run.id, {
      step: 'placement',
      state: 'ok',
      detail: `setup retry moves from ${from} to node ${node.name}${account ? `; account ${account.name}` : ''}`,
    });
    return moved;
  }

  /**
   * The reason of a stop this master asked the node for and whose exit is still to come (VM-1424), else undefined:
   * a stored `reason` alone (an idle note, an earlier request) never turns a session's own end into "stopped by …".
   */
  stopRequested(runId: string): string | undefined {
    return this.opts.repos.runs.stopRequest(runId) ?? undefined;
  }

  /**
   * `POST /runs/:id/control` (SPEC §17.29, task 184): manual control of a running run on its node. Live limits must
   * fit the node's per-run max. The node's new control state is stored on the run and the action is audited as
   * `run.control` (actor, action, state).
   */
  async control(run: Run, action: RunControlAction, actor: string): Promise<Run> {
    if (run.status !== 'running') {
      throw HttpError.conflict(`run ${run.id} is ${run.status}; only running runs can be controlled`, {
        reason: 'not_running',
      });
    }
    if (!this.dispatcher?.control || !run.node_id) {
      throw new HttpError(503, 'unavailable', 'this master cannot reach the run on its node');
    }
    // Sleep (task VM-957): controller and chat sessions only; a work run ends instead.
    if (action.action === 'sleep' && run.mode !== 'controller' && run.mode !== 'chat') {
      throw HttpError.conflict(`run ${run.id} is a ${run.mode} run; only controller and chat sessions sleep`, {
        reason: 'not_interactive',
      });
    }
    if (action.action === 'limits') {
      if (action.cpus === undefined && action.memory_mb === undefined) {
        throw HttpError.badRequest('limits: give cpus and/or memory_mb');
      }
      const node = this.opts.connectedNodes?.().find((n) => n.id === run.node_id);
      const max = node?.effective_resources.limits_per_run_max;
      const over = [
        action.cpus !== undefined && max?.cpus != null && action.cpus > max.cpus
          ? `cpus ${action.cpus} > ${max.cpus}`
          : null,
        action.memory_mb !== undefined && max?.memory_mb != null && action.memory_mb > max.memory_mb
          ? `memory ${action.memory_mb} MB > ${max.memory_mb} MB`
          : null,
      ].filter(Boolean);
      if (over.length > 0) {
        throw HttpError.badRequest(`above the node's per-run max (${over.join(', ')})`, { reason: 'above_max' });
      }
    }
    const state = await this.dispatcher.control(run, action);
    return this.atomic(() => {
      const updated = this.opts.repos.runs.update(run.id, { control: state } as never) as Run;
      this.opts.events?.publish({
        type: 'run.control',
        actor,
        project_id: run.project_id,
        run_id: run.id,
        ...(run.node_id ? { node_id: run.node_id } : {}),
        summary: `${runLabel(run)}: ${describeControl(action)} by ${actor}`,
        data: { action, state, mode: run.mode } as unknown as JsonObject,
      });
      return updated;
    });
  }

  /**
   * `POST /runs/:id/push` (task VM-154): asks the run's node to push the run's own branch of every writable repo now
   * (the push token stays on the node). Running runs only; at most once per {@link RUN_PUSH_MIN_INTERVAL_S} per run —
   * a request the node answered with per-repo results counts (even with errors), a refused one does not. Audited as
   * `run.pushed`.
   */
  async push(run: Run, actor: string): Promise<RunPushResult> {
    if (run.status !== 'running') {
      throw HttpError.conflict(`run ${run.id} is ${run.status}; only running runs push on demand`, {
        reason: 'not_running',
      });
    }
    if (!this.dispatcher?.push || !run.node_id) {
      throw new HttpError(503, 'unavailable', 'this master cannot reach the run on its node');
    }
    const now = this.now();
    for (const [id, at] of this.lastPush) if (now - at >= RUN_PUSH_MIN_INTERVAL_S * 1000) this.lastPush.delete(id);
    const last = this.lastPush.get(run.id);
    if (last !== undefined) {
      const retry = Math.max(1, Math.ceil((last + RUN_PUSH_MIN_INTERVAL_S * 1000 - now) / 1000));
      throw new HttpError(
        429,
        'rate_limited',
        `push on demand: at most once per ${RUN_PUSH_MIN_INTERVAL_S} s per run; try again in ${retry} s`,
        { retry_after_s: retry },
      );
    }
    this.lastPush.set(run.id, now);
    let repos: RunPushResult['repos'];
    try {
      repos = await this.dispatcher.push(run);
    } catch (err) {
      // Nothing was pushed (offline or outdated node, not running there, a push in progress): it may ask again now.
      this.lastPush.delete(run.id);
      throw err;
    }
    const at = new Date(this.now()).toISOString();
    this.forgetGitStatus(run.id);
    // The remote has these tips now (task VM-944); the git proxy records node pushes over it too.
    for (const r of repos) {
      if ((r.status === 'pushed' || r.status === 'up_to_date') && r.sha) {
        recordPushedTip(this.opts.repos.runs as unknown as PushedRuns, run.id, r.repo, {
          branch: r.branch,
          sha: r.sha,
          at,
          by: 'node',
        });
      }
    }
    this.opts.events?.publish({
      type: 'run.pushed',
      actor,
      project_id: run.project_id,
      run_id: run.id,
      ...(run.node_id ? { node_id: run.node_id } : {}),
      summary:
        `${runLabel(run)}: pushed on demand by ${actor}: ` +
        (repos.length ? repos.map((r) => `${r.repo} ${r.status}`).join(', ') : 'no writable repos'),
      data: { repos } as unknown as JsonObject,
    });
    return { run_id: run.id, at, repos };
  }

  /**
   * A push of the run was recorded (task VM-944): the next `GET /runs/:id/git` asks the node again instead of serving
   * the last answer, so the card shows commits made since together with the new pushed tip.
   */
  forgetGitStatus(runId: string): void {
    this.gitStatusAsked.delete(runId);
  }

  /**
   * `GET /runs/:id/git` (task VM-944): per writable repo the run branch, its local commits and the pushed tip. A
   * running run's node reads them from the session (frozen briefly; asked at most every
   * {@link RUN_GIT_STATUS_MIN_INTERVAL_S} s per run, concurrent callers share one request, the answer is reused); other
   * runs answer from what they recorded (post-run git, pushed tips). A node that cannot answer (outdated, offline, a
   * push in progress) yields the recorded state with `error`.
   */
  async gitStatus(run: Run): Promise<RunGitStatus> {
    if (run.status !== 'running' || !run.node_id) return gitStatusFromRun(run);
    const dispatcher = this.dispatcher;
    if (!dispatcher?.gitStatus) return gitStatusFromRun(run, 'this master cannot reach the run on its node');
    const now = this.now();
    const ttl = RUN_GIT_STATUS_MIN_INTERVAL_S * 1000;
    for (const [id, asked] of this.gitStatusAsked) if (now - asked.at >= ttl) this.gitStatusAsked.delete(id);
    let asked = this.gitStatusAsked.get(run.id);
    if (!asked) {
      const at = new Date(now).toISOString();
      // A synchronous refusal (no node, no channel) becomes the answer too.
      const answer = Promise.resolve()
        .then(() => dispatcher.gitStatus!(run))
        .then((repos: RunGitStatusRepo[]) => ({ repos, at }));
      answer.catch(() => undefined);
      asked = { at: now, answer };
      this.gitStatusAsked.set(run.id, asked);
    }
    try {
      const { repos, at } = await asked.answer;
      // Pushes recorded meanwhile count: the run is read again.
      return gitStatusFromNode((this.opts.repos.runs.get(run.id) as Run | undefined) ?? run, repos, at);
    } catch (err) {
      const fresh = (this.opts.repos.runs.get(run.id) as Run | undefined) ?? run;
      return gitStatusFromRun(fresh, (err instanceof Error ? err.message : String(err)).slice(0, 2000));
    }
  }

  /**
   * `POST /runs/:id/steer` (SPEC §17.29, task 316): a message into the running session without takeover; the node
   * writes it to the CLI's input and into the transcript as an owner event; audited as `run.steer`.
   */
  async steer(run: Run, text: string, actor: string, attachments: AttachmentInput[] = []): Promise<Run> {
    if (run.status !== 'running') {
      throw HttpError.conflict(`run ${run.id} is ${run.status}; only running runs can be steered`, {
        reason: 'not_running',
      });
    }
    if (!this.dispatcher?.steer || !run.node_id) {
      throw new HttpError(503, 'unavailable', 'this master cannot reach the run on its node');
    }
    const prepared = await this.prepareAttachments(
      run,
      await this.validate(this.projectOf(run), attachments, actor),
      actor,
    );
    await this.dispatcher.steer(
      run,
      messageWithAttachments(text, prepared.refs),
      actor,
      ...(prepared.node.length ? [prepared.node] : []),
    );
    this.opts.events?.publish({
      type: 'run.steer',
      actor,
      project_id: run.project_id,
      run_id: run.id,
      ...(run.node_id ? { node_id: run.node_id } : {}),
      summary:
        `${runLabel(run)}: message from ${actor}: ${text.replace(/\s+/g, ' ').slice(0, 120)}` +
        attachmentsSuffix(prepared.refs),
      data: { text, ...(prepared.refs.length ? { attachments: prepared.refs } : {}) } as unknown as JsonObject,
    });
    return this.opts.repos.runs.get(run.id) as Run;
  }

  /**
   * `POST /runs/:id/input` (task 360): a user message to a controller/chat session — delivered to a running one,
   * or resuming an idle one on its node (`starting` again until the node reports it running). Audited as `run.input`.
   */
  /**
   * `POST /runs/:id/compact` (task VM-79): compacts the session's context in place — the provider's `/compact
   * [instructions]` goes in like a message ({@link input}: delivered to a running session, whose CLI runs it after the
   * current turn, or resuming an idle one), so the session, its run and its transcript go on. The transcript shows
   * the compaction (VM-77) and the master resets the session's current context on its boundary (VM-78).
   */
  async compact(run: Run, actor: string, instructions?: string): Promise<Run> {
    if (!COMPACT_PROVIDERS.has(run.provider)) {
      throw HttpError.conflict(
        `${run.provider} sessions cannot be compacted in place; use Fresh context (a new session from a summary)`,
        { reason: 'not_supported' },
      );
    }
    const extra = instructions?.trim();
    return this.input(run, extra ? `/compact ${extra}` : '/compact', actor);
  }

  /** `POST /projects/:id/controller/compact` · `/controller/compact` (task VM-79): the controller's own session. */
  async controllerCompact(
    project: Project,
    actor: string,
    instructions?: string,
    chat: string | null = null,
  ): Promise<Run> {
    const current = this.controllerOf(project, chat);
    if (!current || refreshPending(current)) throw HttpError.notFound('the controller has no session to compact');
    return this.compact(current, actor, instructions);
  }

  async input(
    run: Run,
    text: string,
    actor: string,
    attachments: AttachmentInput[] = [],
    stored?: PreparedAttachments,
    /** Extra data of its `run.input` event: the chat request it answers (VM-1150). */
    meta?: JsonObject,
    /** The message's id, given by the caller (an edited message, VM-1415); else a new one. */
    presetId?: string,
    /** The messages in `text` (VM-2354); absent = it is one. */
    turn: TurnMessage[] = [this.turnMessage(text, actor, attachments, { meta })],
  ): Promise<Run> {
    if (run.mode !== 'controller' && run.mode !== 'chat' && !run.takeover) {
      throw HttpError.conflict(
        `run ${run.id} is a ${run.mode} run; only controller and chat sessions and taken-over runs take input`,
        { reason: 'not_interactive' },
      );
    }
    // The master wakes no sleeping session (scheduled wake-ups, follow-ups) of a project put away meanwhile (VM-2331).
    if (run.status === 'idle' && (actor === 'system' || automaticSession(actor))) {
      const closed = this.projectClosed(run);
      if (closed) throw HttpError.conflict(`${closed}; its sessions stay asleep`, { reason: 'resume_blocked' });
    }
    const dispatcher = this.dispatcher;
    /** The owner's answer to a chat request (VM-3158): alone, into the running turn, or not at all for now. */
    const answer = answerOf(meta);
    /** A request from a run (VM-3159): alone, as a turn of its own, or not at all for now. */
    const event = controllerEventOf(meta);
    const alone = !!answer || !!event;
    // A sleeping session whose node or account is gone (VM-959) continues in a fresh session instead. Asked before the
    // node is needed: removing a node leaves its sessions without one (VM-2330).
    if (dispatcher && run.status === 'idle' && run.session_ref) {
      const blocker = this.wakeBlocker(run);
      if (blocker) {
        // Taken-over work is its session, branch and uncommitted files (SPEC §6.6): it waits, nothing replaces it
        // (VM-2424), like a taken-over run whose conversation the provider lost (VM-252).
        if (run.takeover) {
          throw HttpError.conflict(
            `the taken-over session can't resume: ${blocker}; it stays taken over. Send the message again when that ` +
              'is resolved, or release the run',
            { reason: 'resume_blocked', blocker },
          );
        }
        const message = { text, actor, attachments: stored ? [] : attachments, via: viaOf(meta), turn };
        return this.wakeElsewhere(run, blocker, alone ? { ...message, answer: meta! } : message);
      }
    }
    // A session resuming (`starting` with a provider session) takes messages too: they wait for its turn (VM-172).
    let resuming = run.status === 'starting' && !!run.session_ref && !stored;
    // Before the node: an ended session of a removed node has none (VM-2886).
    if (run.status !== 'running' && run.status !== 'idle' && !resuming) {
      throw HttpError.conflict(`run ${run.id} is ${run.status}; only running or idle sessions take input`, {
        reason: 'not_running',
      });
    }
    if (!dispatcher?.input || !dispatcher.resume || !run.node_id) {
      throw new HttpError(503, 'unavailable', 'this master cannot reach the session on its node');
    }
    if (answer) this.answerMustWait(run);
    // Attachments (task 537): validated and stored once; queued messages carry what was stored (`stored`, whose text
    // already has the note about them).
    const prepared =
      stored ??
      (await this.prepareAttachments(run, await this.validate(this.projectOf(run), attachments, actor), actor));
    if (!stored) {
      // Storing the files awaited: another message may have resumed the session meanwhile (VM-1296). Decide on the
      // run as it is now, so only one message resumes it and the other is held for its turn (VM-172).
      const now = this.opts.repos.runs.get(run.id);
      if (now && now.status !== run.status) {
        run = now;
        resuming = run.status === 'starting' && !!run.session_ref;
        if (run.status !== 'running' && run.status !== 'idle' && !resuming) {
          throw HttpError.conflict(`run ${run.id} is ${run.status}; only running or idle sessions take input`, {
            reason: 'not_running',
          });
        }
        if (answer) this.answerMustWait(run);
      }
    }
    const message = stored ? text : messageWithAttachments(text, prepared.refs);
    const id = presetId ?? newId();
    /** Held messages that went in with this one as one input (VM-1297): they share its group (VM-1416). */
    let group: string | null = null;
    const files = prepared.node.length ? [prepared.node] : [];
    let queued = false;
    /** The node refused it (the session is letting go): only the idle resume delivers it. */
    let refused = false;
    /** The wake-up failed on the node already (VM-2477): the message is back in the queue. */
    let requeued = false;
    const heldNow = (): HeldInput => ({
      id,
      text: message,
      actor,
      attachments: prepared.node,
      created_at: new Date(this.now()).toISOString(),
      via: viaOf(meta),
      turn,
      ...(answer ? { answer: answer.request_id } : {}),
      ...(event ? { event } : {}),
    });
    /** Whether an answer starts a turn: else the session has it in the one that runs. */
    const opener = !this.busy.has(run.id);
    if (run.status === 'running' || resuming) {
      // Held while a turn runs (VM-172) — for every provider, so the sender can still edit or remove it — and for a
      // session without live input until it is idle (task 450).
      if (resuming || (this.busy.has(run.id) && !answer) || !LIVE_INPUT_PROVIDERS.has(run.provider)) {
        if (event) throw eventWaits('the session is working');
        queued = true;
      } else {
        try {
          // On its way: no request from a run may start a turn beside it.
          this.landing.add(run.id);
          if (answer) await dispatcher.input(run, message, files[0], answer.message_id);
          else await dispatcher.input(run, message, ...files);
          this.busy.add(run.id);
          if (!answer) this.turnGot(run, id, turn);
        } catch (err) {
          if (!(err instanceof HttpError && RESUMABLE_REFUSAL.test(err.message))) throw err;
          // It ended while its node was asked (VM-2631): nothing would take a queued message any more.
          const now = this.opts.repos.runs.get(run.id) as Run | undefined;
          if (now && ENDED_RUN_STATUSES.has(now.status)) {
            throw HttpError.conflict(`run ${run.id} is ${now.status}; only running or idle sessions take input`, {
              reason: 'not_running',
            });
          }
          if (answer) throw answerWaits('the session is letting go');
          if (event) throw eventWaits('the session is letting go');
          queued = true;
          refused = true;
        } finally {
          this.landing.delete(run.id);
        }
      }
    } else if (run.status === 'idle') {
      if (!run.session_ref) {
        throw HttpError.conflict("this session can't be resumed (the provider recorded no session); start a new one", {
          reason: 'no_session',
        });
      }
    }
    // Messages still held from a resume that failed and this one do not fit one input (a `/compact` among them,
    // VM-2352): it queues behind them, and the queue resumes the session below, one input per turn.
    // An answer goes in alone; they follow at the end of its turn.
    const waiting = stored || alone ? [] : (this.queuedInput.get(run.id) ?? []).map((m) => m.text);
    if (run.status === 'idle' && nextInputCount(run.provider, [...waiting, message]) <= waiting.length) {
      queued = true;
    } else if (run.status === 'idle') {
      // No `await` from here to `starting`: chats woken at once see each other. What the session had queued itself
      // (`stored`) goes on in the place it just left.
      const full = stored ? null : this.chatWakeRoom(run);
      if (full) throw noRoom(full);
      this.opts.repos.runs.update(run.id, { status: 'starting', reason: null });
      // Messages still held from a resume that failed go in first, in order (VM-1297, VM-172).
      const held = stored || alone ? [] : this.takeHeld(run.id);
      const heldFiles = held.flatMap((m) => m.attachments);
      const resumeFiles = [...heldFiles, ...prepared.node];
      // Before the node is asked: its failed wake-up may be reported before the answer is handled here. Queued
      // messages (`stored`) were noted by the caller.
      if (!stored) this.wokenWith.set(run.id, [...held, heldNow()]);
      const first = this.wokenWith.get(run.id)?.[0]?.id;
      const withFiles = resumeFiles.length ? resumeFiles : undefined;
      const resumeArgs: [NodeAttachment[]?, undefined?, string?] = answer
        ? [withFiles, undefined, answer.message_id]
        : withFiles
          ? [withFiles]
          : [];
      try {
        await dispatcher.resume(run, joinQueued([...held.map((m) => m.text), message]), ...resumeArgs);
        requeued = this.isQueued(run.id, first) || this.answersBack.delete(id);
        if (!requeued) this.busy.add(run.id);
        if (!requeued) for (const m of held) this.turnGot(run, m.id, m.turn);
        // Queued messages (`stored`) are recorded with their own ids by the caller.
        if (!stored && !requeued && !answer) this.turnGot(run, id, turn);
        // Kept until the session's next turn starts: a lost conversation continues in a fresh session (VM-252).
        // Queued messages (`stored`) were stored already; their text carries the notes about their files.
        if (!requeued) {
          this.resumedWith.set(run.id, {
            text: joinQueued([...held.map((m) => m.text), text]),
            actor,
            attachments: [...heldAsMessageAttachments(held), ...(stored ? [] : attachments)],
            via: viaOf(meta) ?? viaOf(viaMeta(held)),
            turn: [...held.flatMap((m) => m.turn), ...turn],
            ...(alone ? { answer: meta! } : {}),
          });
        }
        this.resumeLost.delete(run.id);
        if (held.length && !requeued) {
          group = held[0]!.id;
          this.delivered(run, held, group);
        }
      } catch (err) {
        this.wokenWith.delete(run.id);
        // The next resume takes them.
        this.putBack(run, held);
        // The node was not reachable: the session stays resumable. A node already running it (a resume from
        // elsewhere) keeps it: the run is not idle (VM-1296).
        if (!ALREADY_ACTIVE.test(err instanceof Error ? err.message : String(err))) {
          // Only from `starting`: the node may have reported it running before its answer got lost (VM-2446).
          this.opts.repos.runs.updateIfStatus(run.id, ['starting'], { status: 'idle', reason: run.reason });
        }
        throw err instanceof HttpError
          ? err
          : HttpError.conflict(
              `the session could not be resumed: ${err instanceof Error ? err.message : String(err)}`,
              {
                reason: 'resume_failed',
              },
            );
      }
    }
    // Queued messages resuming the session (`stored`) were published when they came in (`queued`); publishing their
    // joined text again would show them twice in the chat, with the agent's attachment notes (task 537).
    if (stored) return this.opts.repos.runs.get(run.id) as Run;
    const at = new Date(this.now()).toISOString();
    if (queued) {
      const list = this.queuedInput.get(run.id) ?? [];
      list.push(heldNow());
      this.queuedInput.set(run.id, list);
    } else if (!requeued) {
      this.remember({
        id,
        run_id: run.id,
        text: message,
        actor,
        state: 'delivered',
        created_at: at,
        delivered_at: at,
        dropped_at: null,
        drop_reason: null,
        ...(group ? { group } : {}),
        ...(answer ? { chat_request_id: answer.request_id } : {}),
        ...(event ? { controller_event_id: event } : {}),
      });
    }
    if (event && !requeued) this.workerEvents?.took(event, run.id);
    if (answer && !requeued) this.answers?.took(answer.request_id, run.id, opener);
    this.opts.events?.publish({
      type: 'run.input',
      actor,
      project_id: run.project_id,
      run_id: run.id,
      node_id: run.node_id ?? undefined,
      summary:
        `${runLabel(run)}: ${run.status === 'idle' ? 'resumed by' : queued ? 'message queued from' : 'message from'} ${actor}: ${text
          .replace(/\s+/g, ' ')
          .slice(0, 120)}` + attachmentsSuffix(prepared.refs),
      data: {
        text,
        input_id: id,
        state: queued || requeued ? 'queued' : 'delivered',
        resumed: run.status === 'idle',
        mode: run.mode,
        ...meta,
        ...(queued || requeued ? { queued: true } : {}),
        ...(group ? { group } : {}),
        ...(prepared.refs.length ? { attachments: prepared.refs } : {}),
      } as unknown as JsonObject,
    });
    if (queued) {
      // It may have gone idle or ended its turn meanwhile (the node's report raced this message): deliver now.
      const now = this.opts.repos.runs.get(run.id) as Run | undefined;
      if (now?.status === 'idle') void this.resumeQueued(now);
      else if (now?.status === 'running' && !refused && !this.busy.has(run.id)) void this.deliverHeld(now);
    }
    return this.opts.repos.runs.get(run.id) as Run;
  }

  /** Late binding (VM-3158): the owner's answers, delivered beside the queues of ordinary messages. */
  setAnswers(answers: AnswerDelivery): void {
    this.answers = answers;
    // The turn that read the answer may still fail on the usage limit: the session is then sent back to work, without
    // getting the answer as new.
    answers.onRead = (req, runId) => {
      const run = this.opts.repos.runs.get(runId) as Run | undefined;
      if (run?.status !== 'running') return;
      this.turnGot(run, req.id, [
        this.turnMessage(
          `You read the owner's answer to chat request ${req.id} (${req.summary ?? req.state}) before the usage limit ` +
            'stopped you. Go on with it; do not repeat what is done already.',
          'system',
        ),
      ]);
    };
  }

  /** Late binding (VM-3159): the requests from runs, delivered between the turns of the owner's conversation. */
  setControllerEvents(events: ControllerEvents): void {
    this.workerEvents = events;
  }

  /**
   * A request from a run into the project controller's main chat (VM-3159): a turn of its own, a fresh session when
   * there is none. Whatever the owner wrote goes first. Throws `event_waits` when it cannot go now.
   */
  async sendEvent(project: Project, text: string, meta: JsonObject): Promise<Run> {
    const now = this.controllerOf(project, null);
    const current = now && !refreshPending(now) ? now : null;
    const limit = current?.account_id
      ? accountLimit(this.opts.repos.accounts?.get(current.account_id), this.now())
      : null;
    if (limit && current && !(await this.moveController(project, current, limit, text)))
      throw eventWaits(limit.reason, limit);
    if (current && !limit) {
      if (current.status !== 'running' && current.status !== 'idle') throw eventWaits('the session is starting');
      const works = this.busy.has(current.id) || !LIVE_INPUT_PROVIDERS.has(current.provider);
      if (current.status === 'running' && (works || this.landing.has(current.id)))
        throw eventWaits('the session is working');
      if (this.queuedInput.get(current.id)?.length || this.answers?.waitingFor(current))
        throw eventWaits("the owner's messages go first");
    }
    if (this.opts.repos.controllerPending?.list(project.id, null).length) throw eventWaits('held messages go first');
    try {
      return await this.controllerSayNow(project, text, 'system', [], meta, null, []);
    } catch (err) {
      const limited = startLimit(err, this.opts.repos.accounts?.list() ?? [], project.id, this.now());
      if (limited) throw eventWaits(limited.reason, limited);
      if (controllerStarting(err)) throw eventWaits('the session is starting');
      if (project.internal && waitsForRoom(err)) throw eventWaits((err as HttpError).message);
      throw err;
    }
  }

  /** Throws when a session cannot take an answer right now, without having sent anything (VM-3158). */
  private answerMustWait(run: Run): void {
    if (run.status === 'starting' || run.status === 'queued') throw answerWaits('the session is starting');
    if (run.status !== 'running') return;
    if (!LIVE_INPUT_PROVIDERS.has(run.provider)) throw answerWaits('the session takes no message while it works');
    const account = run.account_id ? this.opts.repos.accounts?.get(run.account_id) : undefined;
    const limit = accountLimit(account, this.now());
    if (limit) throw answerWaits(limit.reason);
  }

  /**
   * The owner's answer to a chat request of `run` (VM-3158), into that session or — for a controller — its chat's
   * current one, a fresh one when there is none. Never joined with held messages, never put in their queues: when no
   * session can take it now, it throws `answer_waits` and {@link AnswerDelivery} sends it again.
   */
  async sendAnswer(
    run: Run,
    project: Project,
    text: string,
    actor: string,
    attachments: AttachmentInput[],
    meta: JsonObject,
    chat: string | null,
  ): Promise<Run> {
    const open = !ENDED_RUN_STATUSES.has(run.status) && !refreshPending(run);
    if (run.mode !== 'controller') {
      if (open) return this.input(run, text, actor, attachments, undefined, meta);
      throw HttpError.conflict(`the chat ${run.id} ended; its requests can no longer be answered`, {
        reason: 'session_ended',
      });
    }
    const now = this.controllerOf(project, chat);
    const current = now && !refreshPending(now) ? now : null;
    if (open && current?.id !== run.id) return this.input(run, text, actor, attachments, undefined, meta);
    const limit = current?.account_id
      ? accountLimit(this.opts.repos.accounts?.get(current.account_id), this.now())
      : null;
    if (limit && current && !(await this.moveController(project, current, limit, text)))
      throw answerWaits(limit.reason);
    try {
      return await this.controllerSayNow(project, text, actor, attachments, meta, chat);
    } catch (err) {
      const limited = startLimit(err, this.opts.repos.accounts?.list() ?? [], project.id, this.now());
      if (limited) throw answerWaits(limited.reason);
      if (controllerStarting(err)) throw answerWaits('the controller session is starting');
      if (project.internal && waitsForRoom(err)) throw answerWaits((err as HttpError).message);
      throw err;
    }
  }

  /**
   * Run events of a session (task VM-172): text, tool calls and compaction mean a turn is running; `result` ends it,
   * and the messages held meanwhile go into the session together.
   */
  onRunEvents(runId: string, events: readonly { kind: string; reason?: unknown; [key: string]: unknown }[]): void {
    let ended = false;
    this.answers?.onEvents(runId, events);
    for (const ev of events) {
      // The resume found no conversation (task VM-252): handled when the session ends.
      if (ev.kind === 'error' && ev.reason === 'resume_not_found') this.resumeLost.add(runId);
      // A turn started: the resume worked.
      if (TURN_EVENTS.has(ev.kind)) {
        this.resumedWith.delete(runId);
        this.wokenWith.delete(runId);
        this.wakeRetry.delete(runId);
      }
      if (ev.kind === 'result') {
        this.busy.delete(runId);
        ended = true;
      } else if (TURN_EVENTS.has(ev.kind)) {
        this.busy.add(runId);
        ended = false;
      }
    }
    // A controller turn failed on a usage limit (task VM-645): its messages wait for the reset, not the next turn.
    const limit = events.find((ev) => ev.kind === 'limit');
    if (limit) {
      const run = this.opts.repos.runs.get(runId) as Run | undefined;
      if (run) this.onControllerLimit(run, limit);
    } else if (events.some((ev) => ev.kind === 'result' && ev.ok !== false)) {
      // The turn ended well: what it got arrived.
      this.opts.repos.controllerTurnInputs?.clear(runId);
    }
    // Answers that came while the session started or its account was away go into its turn (VM-3158).
    if (!limit && this.answers && events.some((ev) => TURN_EVENTS.has(ev.kind) || ev.kind === 'result')) {
      const run = this.opts.repos.runs.get(runId) as Run | undefined;
      if (run?.status === 'running' && LIVE_INPUT_PROVIDERS.has(run.provider) && this.answers.waitingFor(run)) {
        void this.answers.sendTo(run);
      }
    }
    if (ended && this.queuedInput.get(runId)?.length) {
      const run = this.opts.repos.runs.get(runId) as Run | undefined;
      if (run?.status === 'running') void this.deliverHeld(run);
    }
    // Last: the owner's messages above go before the next request from a run (VM-3159).
    this.workerEvents?.onEvents(runId, events);
  }

  /** Whether a session has a turn running, as far as the master knows (task VM-172). */
  isBusy(runId: string): boolean {
    return this.busy.has(runId);
  }

  /**
   * The held messages into a running session with live input at a turn's end (task VM-172): together, in order, as one
   * message; around a `/compact` one input per turn (VM-2352), the rest stays held. A refusal (it is letting go) keeps
   * them for the resume.
   */
  private async deliverHeld(run: Run): Promise<void> {
    if (!LIVE_INPUT_PROVIDERS.has(run.provider) || !this.dispatcher?.input) return;
    const list = this.takeNextInput(run);
    if (!list.length) return;
    this.busy.add(run.id);
    const files = list.flatMap((m) => m.attachments);
    try {
      await this.dispatcher.input(run, joinQueued(list.map((m) => m.text)), ...(files.length ? [files] : []));
      for (const m of list) this.turnGot(run, m.id, m.turn);
      this.delivered(run, list);
    } catch (err) {
      this.busy.delete(run.id);
      // The idle resume takes them.
      this.putBack(run, list);
      if (!(err instanceof HttpError && RESUMABLE_REFUSAL.test(err.message))) {
        this.opts.log?.('delivering queued messages failed', {
          run_id: run.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /**
   * `run.input.delivered` for messages that reached the session (task VM-172). Several went in as one input: they share
   * a `group` (the first one's id, task VM-1416), so the chat shows them as one message of several parts.
   */
  private delivered(run: Run, list: readonly HeldInput[], shared: string | null = null): void {
    const at = new Date(this.now()).toISOString();
    const group = shared ?? (list.length > 1 ? list[0]!.id : null);
    for (const m of list) {
      this.remember({ ...this.record(run.id, m, 'delivered'), delivered_at: at, ...(group ? { group } : {}) });
      this.opts.events?.publish({
        type: 'run.input.delivered',
        actor: 'system',
        project_id: run.project_id,
        run_id: run.id,
        ...(run.node_id ? { node_id: run.node_id } : {}),
        summary: `${runLabel(run)}: queued message from ${m.actor} delivered`,
        data: {
          input_id: m.id,
          delivered_at: at,
          together: list.length,
          ...(group ? { group } : {}),
        } as unknown as JsonObject,
      });
    }
  }

  /** `run.input.dropped` for messages the session never got (task VM-172). */
  private dropped(
    run: Pick<Run, 'id' | 'project_id' | 'node_id' | 'mode'>,
    list: readonly HeldInput[],
    reason: string,
    actor: string,
  ): void {
    const at = new Date(this.now()).toISOString();
    for (const m of list) {
      this.remember({ ...this.record(run.id, m, 'dropped'), dropped_at: at, drop_reason: reason });
      this.opts.events?.publish({
        type: 'run.input.dropped',
        actor,
        project_id: run.project_id,
        run_id: run.id,
        ...(run.node_id ? { node_id: run.node_id } : {}),
        summary: `${runLabel(run as Run)}: queued message from ${m.actor} dropped (${reason})`,
        data: { input_id: m.id, dropped_at: at, reason } as unknown as JsonObject,
      });
    }
  }

  private record(runId: string, m: HeldInput, state: RunInputRecord['state']): RunInputRecord {
    return {
      id: m.id,
      run_id: runId,
      text: m.text,
      actor: m.actor,
      state,
      created_at: m.created_at,
      delivered_at: null,
      dropped_at: null,
      drop_reason: null,
    };
  }

  private remember(r: RunInputRecord): void {
    const list = this.inputHistory.get(r.run_id) ?? [];
    list.push(r);
    if (list.length > INPUT_HISTORY) list.splice(0, list.length - INPUT_HISTORY);
    boundedSet(this.inputHistory, r.run_id, list, INPUT_HISTORY_RUNS);
  }

  /** `GET /runs/:id/inputs` (task VM-172): the latest delivered/dropped messages, then the queued ones. */
  inputs(run: Run): RunInputList {
    const queued = (this.queuedInput.get(run.id) ?? []).map((m) => this.record(run.id, m, 'queued'));
    return { busy: this.busy.has(run.id), items: [...(this.inputHistory.get(run.id) ?? []), ...queued] };
  }

  /** The sender (or the owner) may change a queued message; anyone else gets 403. */
  private heldFor(run: Run, inputId: string, actor: string, owner: boolean): { list: HeldInput[]; index: number } {
    const list = this.queuedInput.get(run.id) ?? [];
    const index = list.findIndex((m) => m.id === inputId);
    if (index < 0) {
      const past = this.inputHistory.get(run.id)?.find((r) => r.id === inputId);
      if (past) {
        throw HttpError.conflict(`the message was ${past.state} already`, { reason: 'not_queued', state: past.state });
      }
      throw HttpError.notFound('no such message for this run');
    }
    if (!owner && list[index]!.actor !== actor) {
      throw new HttpError(403, 'forbidden', 'only its sender or the owner may change a queued message');
    }
    return { list, index };
  }

  /** `PATCH /runs/:id/inputs/:input_id` (task VM-172): new text of a queued message. */
  editInput(run: Run, inputId: string, text: string, actor: string, owner: boolean): RunInputRecord {
    const { list, index } = this.heldFor(run, inputId, actor, owner);
    const m = list[index]!;
    // An edited message waiting for the stopped turn (task VM-1415) keeps the line telling the session to drop its
    // earlier answer.
    m.text = editedMessageOf(m.text).edited ? editedMessage(editedMessageOf(text).text) : text;
    text = m.text;
    m.turn = [{ ...m.turn[0]!, text, actor: m.actor }];
    this.opts.events?.publish({
      type: 'run.input.updated',
      actor,
      project_id: run.project_id,
      run_id: run.id,
      ...(run.node_id ? { node_id: run.node_id } : {}),
      summary: `${runLabel(run)}: queued message edited by ${actor}: ${text.replace(/\s+/g, ' ').slice(0, 120)}`,
      data: { input_id: m.id, text } as unknown as JsonObject,
    });
    return this.record(run.id, m, 'queued');
  }

  /** `DELETE /runs/:id/inputs/:input_id` (task VM-172): a queued message is not sent (dropped, `cancelled`). */
  removeInput(run: Run, inputId: string, actor: string, owner: boolean): RunInputRecord {
    const { list, index } = this.heldFor(run, inputId, actor, owner);
    const [m] = list.splice(index, 1);
    if (list.length === 0) this.queuedInput.delete(run.id);
    this.dropped(run, [m!], 'cancelled', actor);
    return this.inputHistory.get(run.id)!.at(-1)!;
  }

  /**
   * `POST /runs/:id/turn/stop` (task VM-1415): stops the reply in progress — the node interrupts the agent but keeps
   * the session (like a takeover: the run goes `idle`, resumable), so what it wrote stays and the next message resumes
   * it; messages sent meanwhile are held and resume it. `run.turn_stopped` marks the place in the chat.
   */
  async stopTurn(run: Run, actor: string): Promise<Run> {
    if (run.mode !== 'controller' && run.mode !== 'chat' && !run.takeover) {
      throw HttpError.conflict(`run ${run.id} is a ${run.mode} run; only sessions have a reply to stop`, {
        reason: 'not_interactive',
      });
    }
    if (run.status !== 'running' || !this.busy.has(run.id)) {
      throw HttpError.conflict(`run ${run.id} has no reply in progress`, { reason: 'not_busy' });
    }
    if (!this.dispatcher?.takeover) throw new HttpError(503, 'unavailable', 'this master cannot reach the session');
    await this.dispatcher.takeover(run, `reply stopped by ${actor}`);
    const at = new Date(this.now()).toISOString();
    this.opts.events?.publish({
      type: 'run.turn_stopped',
      actor,
      project_id: run.project_id,
      run_id: run.id,
      ...(run.node_id ? { node_id: run.node_id } : {}),
      summary: `${runLabel(run)}: reply stopped by ${actor}`,
      data: { stopped_at: at, mode: run.mode },
    });
    return this.opts.repos.runs.get(run.id) as Run;
  }

  /**
   * `POST /runs/:id/inputs/:input_id/rerun` (task VM-1415): the sender (or the owner) edits their last message after it
   * was sent. A reply in progress is stopped first; the edited text goes in as a new message (held until the stopped
   * session is idle, then it resumes it) with a line telling the session to drop its earlier answer;
   * `run.input.superseded` lets the chat collapse that answer. A message still queued is just edited.
   */
  async rerunInput(run: Run, inputId: string, text: string, actor: string, owner: boolean): Promise<RunInputRecord> {
    if (this.queuedInput.get(run.id)?.some((m) => m.id === inputId)) {
      return this.editInput(run, inputId, text, actor, owner);
    }
    const history = this.inputHistory.get(run.id) ?? [];
    const old = history.find((r) => r.id === inputId);
    if (!old) throw HttpError.notFound('no such message for this run (or the master restarted since)');
    if (!owner && old.actor !== actor) {
      throw new HttpError(403, 'forbidden', 'only its sender or the owner may edit a message');
    }
    if (old.state !== 'delivered') {
      throw HttpError.conflict(`the message was ${old.state}`, { reason: 'not_delivered', state: old.state });
    }
    const later = history.slice(history.indexOf(old) + 1).some((r) => r.state === 'delivered');
    if (later || this.queuedInput.get(run.id)?.length) {
      throw HttpError.conflict('only the last message can be edited', { reason: 'not_last' });
    }
    const stopping = run.status === 'running' && this.busy.has(run.id);
    if (stopping) await this.stopTurn(run, actor);
    // The owner took the old text back: a usage limit must not send it again (VM-2354).
    this.opts.repos.controllerTurnInputs?.clear(run.id, inputId);
    const id = newId();
    await this.input(
      (this.opts.repos.runs.get(run.id) as Run | undefined) ?? run,
      editedMessage(text),
      actor,
      [],
      undefined,
      { supersedes: inputId },
      id,
    );
    this.opts.events?.publish({
      type: 'run.input.superseded',
      actor,
      project_id: run.project_id,
      run_id: run.id,
      ...(run.node_id ? { node_id: run.node_id } : {}),
      summary: `${runLabel(run)}: message edited by ${actor}${stopping ? '; the reply in progress was stopped' : ''}`,
      data: { input_id: inputId, by: id, stopped: stopping },
    });
    const made = this.inputs(run).items.find((r) => r.id === id);
    if (!made) throw HttpError.conflict('the edited message did not reach the session', { reason: 'not_delivered' });
    return made;
  }

  /**
   * Throws what {@link start} would throw for this start right now (project state, budget, repos, placement) without
   * creating anything (task 543).
   */
  /**
   * `POST /projects/:id/runs/preview` (task VM-499): what {@link start} would do with this body — the same checks,
   * mode, model and placement, nothing created; a refusal throws the start's own error.
   */
  async preview(
    project: Project,
    body: RunStart,
    actor: string,
    opts: { trusted?: boolean } = {},
  ): Promise<RunPreview> {
    let out: RunPreview | undefined;
    await this.start(project, body, actor, { ...opts, dryRun: true, onDryRun: (p) => (out = p) });
    if (!out) throw new Error('run preview produced nothing');
    return out;
  }

  async preflight(
    project: Project,
    opts: { interactive: { mode: 'controller' | 'chat'; message?: string } },
  ): Promise<RunPreview | undefined> {
    let out: RunPreview | undefined;
    await this.start(project, {}, 'system', { ...opts, dryRun: true, onDryRun: (p) => (out = p) });
    return out;
  }

  /**
   * The project's pinned controller session (task 76): its newest controller run that is not over, or null. A session
   * whose refresh its node has not confirmed yet yields to a fresh one started meanwhile (VM-1418: moved mid-turn).
   * `chat` (VM-2120): the global controller's chat (null = the main chat, the only one of a project controller).
   */
  controllerOf(project: Project, chat: string | null = null): Run | null {
    const runs = this.opts.repos.runs
      .list({ project_id: project.id })
      .filter(
        (r) => r.mode === 'controller' && !ENDED_RUN_STATUSES.has(r.status) && (r.chat_id ?? null) === chat,
      ) as Run[];
    runs.sort((a, b) => b.created_at.localeCompare(a.created_at));
    return runs.find((r) => !refreshPending(r)) ?? runs[0] ?? null;
  }

  /** The master's own node id (server.ts, once its in-process node started; task VM-473). */
  setMasterNode(id: string | null): void {
    this.masterNodeId = id;
  }

  /**
   * Danger mode (task VM-473): while `controllers.danger_mode` is on, the global controller's (internal project's)
   * sessions run on the host runtime of `controllers.danger_mode_node` — null = the master's own node — with full
   * machine access. Null when the mode is off or this is not the global controller's project.
   */
  dangerSession(project: Project, config: Config = this.config(project)): { node: string } | null {
    if (!project.internal || !dangerActive(config, 'danger_mode', this.now())) return null;
    const node = config.controllers.danger_mode_node ?? this.masterNodeId;
    if (!node) {
      throw HttpError.conflict(
        "danger mode runs on the master's host, but this master has no node of its own; turn it on with a node " +
          '(vibem danger on --node <node>)',
        { reason: 'danger_mode_no_node' },
      );
    }
    return { node };
  }

  /** Whether a controller session's rights differ from what danger mode wants now (elevated ⇔ the mode is on). */
  private dangerMismatch(project: Project, run: Run): boolean {
    if (!project.internal || run.mode !== 'controller') return false;
    const config = this.config(project);
    const on = dangerActive(config, 'danger_mode', this.now());
    const elevated = run.full_access === true && run.runtime === 'host';
    if (!on) return elevated && !(config.full_access && config.runtime.dev === 'host');
    const node = config.controllers.danger_mode_node ?? this.masterNodeId;
    return !elevated || (node !== null && run.node_id !== null && run.node_id !== node);
  }

  /**
   * Danger mode started or ended (task VM-473): the global controller's session with the wrong rights ends now — an
   * elevated one at once, mid-turn too (the host runtime removes its sudoers drop-in with the unit). The next message
   * starts a session with the right rights; the chat keeps its history (earlier sessions, refresh summary).
   */
  async dangerChanged(project: Project, chat?: string | null): Promise<Run | null> {
    // Every chat of the global controller (VM-2120); `chat` = only that one.
    const chats = chat === undefined ? this.controllerChatsOf(project) : [chat];
    let out: Run | null = null;
    for (const c of chats) {
      const current = this.controllerOf(project, c);
      if (!current || !this.dangerMismatch(project, current)) continue;
      const on = dangerActive(this.config(project), 'danger_mode', this.now());
      const ended = await this.refreshSession(current, 'system', on ? 'danger mode started' : 'danger mode ended');
      if (c === null || !out) out = ended;
    }
    return out;
  }

  /** The chats with a live controller session in `project` (VM-2120): null = the main chat. */
  private controllerChatsOf(project: Project): (string | null)[] {
    const chats = new Set<string | null>([null]);
    for (const r of this.opts.repos.runs.list({ project_id: project.id, mode: 'controller' }) as Run[]) {
      if (!ENDED_RUN_STATUSES.has(r.status)) chats.add(r.chat_id ?? null);
    }
    return [...chats];
  }

  /**
   * `POST /projects/:id/controller` (SPEC §10, task 76): a message to the project's pinned controller — delivered to
   * its running session, resuming an idle one, or starting a new interactive controller session with it.
   */
  async controllerSay(
    project: Project,
    text: string,
    actor: string,
    attachments: AttachmentInput[] = [],
    opts: { meta?: JsonObject; hold_if_unavailable?: boolean | 'starting'; chat?: string | null } = {},
  ): Promise<Run> {
    const sent = await this.controllerSend(project, text, actor, attachments, opts);
    if (sent.run) return sent.run;
    // Held for the limit with no session to show (task VM-645): the newest controller session, ended or not.
    const last = this.lastController(project, opts.chat ?? null);
    if (last) return last;
    throw HttpError.conflict(sent.queued!.note, {
      reason: 'controller_queued',
      limited_until: sent.queued!.until,
    });
  }

  /**
   * A message to a session by its run (`POST /runs/:id/input`, live answers): for a controller session whose account
   * is at its usage limit it goes through {@link controllerSend} — held and delivered after the reset, with the
   * inbox item it answers (task VM-659) — instead of a turn that fails and loses it. Everything else is {@link input}.
   * `hold_if_unavailable` (VM-2226): a message nobody sends again that the controller session cannot take now (asleep
   * on a node that is away, still starting) is held in the same queue instead of refused; see {@link controllerSend}.
   * A session being refreshed is over (VM-2363): the message goes to the chat's next session through
   * {@link controllerSend}, to the main chat's when its chat was closed.
   */
  async controllerInput(
    run: Run,
    text: string,
    actor: string,
    attachments: AttachmentInput[] = [],
    opts: { item_id?: string | null; meta?: JsonObject; hold_if_unavailable?: boolean } = {},
  ): Promise<Run> {
    const stored = (this.opts.repos.runs.get(run.id) as Run | undefined) ?? run;
    // A `/compact` is only for the session it was sent to.
    if (run.mode === 'controller' && !run.takeover && refreshPending(stored) && !isCompactInput(run.provider, text)) {
      const closed = !!stored.chat_id && !!this.opts.repos.controllerChats?.get(stored.chat_id)?.closed_at;
      const next = closed ? null : (stored.chat_id ?? null);
      const sent = await this.controllerSend(this.projectOf(run), text, actor, attachments, { ...opts, chat: next });
      return sent.run ?? stored;
    }
    const limited =
      run.mode === 'controller' &&
      !run.takeover &&
      !!this.opts.repos.controllerPending &&
      !!run.account_id &&
      accountLimit(this.opts.repos.accounts?.get(run.account_id), this.now()) !== null;
    const project = this.projectOf(run);
    const chat = run.chat_id ?? null;
    const message = this.turnMessage(text, actor, attachments, opts);
    if (!limited) {
      try {
        return await this.input(run, text, actor, attachments, undefined, opts.meta, undefined, [message]);
      } catch (err) {
        const hold = opts.hold_if_unavailable || (waitsForRoom(err) && attachments.length === 0);
        const why = hold && run.mode === 'controller' && !run.takeover ? unavailable(err) : null;
        if (!why || !this.opts.repos.controllerPending) throw err;
        const current = (this.opts.repos.runs.get(run.id) as Run | undefined) ?? run;
        this.holdUnavailable(project, [message], why, current, chat);
        return current;
      }
    }
    // Only the project's current controller session: an older one is not where held messages go.
    if (this.controllerOf(project, chat)?.id !== run.id) {
      return this.input(run, text, actor, attachments, undefined, opts.meta, undefined, [message]);
    }
    const sent = await this.controllerSend(project, text, actor, attachments, { ...opts, chat });
    return sent.run ?? (this.opts.repos.runs.get(run.id) as Run | undefined) ?? run;
  }

  /** A message as the controller queue keeps it (VM-645): its files only by name. */
  private turnMessage(
    text: string,
    actor: string,
    attachments: AttachmentInput[] = [],
    opts: { item_id?: string | null; meta?: JsonObject | undefined } = {},
  ): TurnMessage {
    return {
      text: withDroppedFiles(text, attachments),
      actor,
      item_id: opts.item_id ?? null,
      created_at: new Date(this.now()).toISOString(),
      via: viaOf(opts.meta),
    };
  }

  /** Keeps what a controller's turn got until the turn ends well (VM-2354), on every way into the session. */
  private turnGot(run: Run, inputId: string, messages: readonly TurnMessage[]): void {
    if (run.mode === 'controller') this.opts.repos.controllerTurnInputs?.add(run.id, inputId, messages);
  }

  /** The project's newest controller session in any state, or null; `chat` as in {@link controllerOf}. */
  lastController(project: Project, chat: string | null = null): Run | null {
    const runs = this.opts.repos.runs
      .list({ project_id: project.id })
      .filter((r) => r.mode === 'controller' && (r.chat_id ?? null) === chat) as Run[];
    return runs.sort((a, b) => b.created_at.localeCompare(a.created_at))[0] ?? null;
  }

  /**
   * A message to a project or global controller that survives its usage limit (task VM-645). When the controller's
   * account is limited — known before delivery, or no account can start a session — the message is persisted as
   * pending (`queued`) and goes in after the reset; an idle session on a limited account moves to another free account
   * of the provider (a fresh session) instead. Held messages go in first, together with this one, oldest first.
   * `text: null` only delivers what is held. `item_id`: the inbox item the message is about (gets the notes). `meta`:
   * extra data of its `run.input` event when it goes in alone (the chat request it answers, VM-1150).
   * `skip_if_limited` (VM-1939): a message that is only worth it now — when the controller is limited it is dropped
   * instead of held (`skipped`), and nothing held goes in with it.
   * `hold_if_unavailable` (VM-2018): a message nobody sends again (a fired follow-up, a system notice) is held the
   * same way when the controller cannot take it now — its session is queued or starting (409 `controller_starting`)
   * or a fresh one is refused (no node) — and goes in once a controller session runs (`run.started`) or at the next
   * retry. `text: null` (delivering what is held) always keeps what is held on such a refusal. `'starting'` (VM-2355)
   * holds it only while a session is queued or starting: a sender with a fallback (the owner) takes any other refusal.
   */
  async controllerSend(
    project: Project,
    text: string | null,
    actor: string,
    attachments: AttachmentInput[] = [],
    opts: {
      item_id?: string | null;
      meta?: JsonObject;
      skip_if_limited?: boolean;
      hold_if_unavailable?: boolean | 'starting';
      /** The global controller chat (VM-2120); null/absent = the main chat. */
      chat?: string | null;
    } = {},
  ): Promise<ControllerDelivery> {
    const chat = opts.chat ?? null;
    // The owner writes: outcomes of the controller's approved calls go in first, as context (VM-1035).
    if (text !== null && actor === 'owner' && this.controllerNotes) {
      const notes = this.controllerNotes(project.internal ? 'controller:global' : `controller:${project.id}`, chat);
      if (notes) text = `${notes}\n\n${text}`;
    }
    const store = this.opts.repos.controllerPending;
    if (!store) {
      if (text === null) return { run: null, queued: null };
      return { run: await this.controllerSayNow(project, text, actor, attachments, opts.meta, chat), queued: null };
    }
    const fresh: TurnMessage[] = text === null ? [] : [this.turnMessage(text, actor, attachments, opts)];
    // Held messages leave the store only when the node took them. A send that would read them meanwhile waits and looks
    // again, so they go in once and before this one (VM-2361). No `await` between {@link sendWithHeld}'s last look and its claim.
    const key = `${project.id}:${chat ?? ''}`;
    for (;;) {
      const inFlight = this.heldInFlight.get(key);
      if (inFlight) await inFlight;
      const out = await this.sendWithHeld(project, text, actor, attachments, opts, { store, fresh, chat, key });
      if (out) return out;
    }
  }

  /** One try of {@link controllerSend}; null = a delivery of the held messages began meanwhile: wait and try again. */
  private async sendWithHeld(
    project: Project,
    text: string | null,
    actor: string,
    attachments: AttachmentInput[],
    opts: Parameters<RunService['controllerSend']>[4] & object,
    {
      store,
      fresh,
      chat,
      key,
    }: {
      store: NonNullable<RunServiceOptions['repos']['controllerPending']>;
      fresh: TurnMessage[];
      chat: string | null;
      key: string;
    },
  ): Promise<ControllerDelivery | null> {
    let current = this.controllerOf(project, chat);
    // A session whose refresh the node has not confirmed yet is over: the message starts the fresh one (VM-1418).
    if (current && refreshPending(current)) current = null;
    let limit = current?.account_id
      ? accountLimit(this.opts.repos.accounts?.get(current.account_id), this.now())
      : null;
    // Another usable account of the mode's pool (the runs' account choice, VM-645/VM-1418): a fresh session there now,
    // whatever the session's state (asleep, idle or mid-turn); only with none the messages wait for the reset.
    if (limit && current && (await this.moveController(project, current, limit, text ?? 'held messages'))) limit = null;
    if (limit && opts.skip_if_limited) return { run: current, queued: null, skipped: limit };
    if (limit) return this.holdForLimit(project, fresh, limit, current, false, chat);
    if (this.heldInFlight.has(key)) return null;
    const held = store.list(project.id, chat);
    if (held.length === 0 && fresh.length === 0) return { run: null, queued: null };
    const turn: TurnMessage[] = [
      ...held.map((m) => ({
        text: m.text,
        actor: m.actor,
        item_id: m.inbox_item_id,
        created_at: m.created_at,
        via: m.via,
      })),
      ...fresh,
    ];
    const message = pendingMessage(held, text === null ? null : { text, actor });
    let landed: (() => void) | undefined;
    if (held.length) this.heldInFlight.set(key, new Promise((resolve) => (landed = resolve)));
    try {
      const run = await this.controllerSayNow(
        project,
        message,
        held.length ? 'system' : actor,
        attachments,
        held.length ? viaMeta([...held, ...fresh]) : opts.meta,
        chat,
        turn,
      );
      if (held.length) this.pendingDelivered(project, held, run);
      return { run, queued: null };
    } catch (err) {
      const refused = startLimit(err, this.opts.repos.accounts?.list() ?? [], project.id, this.now());
      if (!refused) {
        const why = unavailable(err);
        const hold =
          text === null ||
          (opts.hold_if_unavailable === 'starting' ? controllerStarting(err) : opts.hold_if_unavailable === true) ||
          // A chat of the global controller waits for room (VM-3181). Files are not kept while a message waits: one
          // with files is refused instead, and its sender keeps them.
          (!!project.internal && waitsForRoom(err) && attachments.length === 0);
        if (why && !opts.skip_if_limited && hold) {
          return this.holdUnavailable(project, fresh, why, current, chat);
        }
        throw err;
      }
      if (opts.skip_if_limited) {
        // The held messages stay held; only this one is dropped.
        return { run: current, queued: null, skipped: refused };
      }
      return this.holdForLimit(project, fresh, refused, current, false, chat);
    } finally {
      if (landed) {
        this.heldInFlight.delete(key);
        landed();
      }
    }
  }

  /** `GET /projects/:id/controller/pending` (task VM-645): the messages held for the controller's limit. */
  controllerPending(project: Project, chat: string | null = null): ControllerPendingList {
    const items = (this.opts.repos.controllerPending?.list(project.id, chat) ?? []).map(
      ({ owner_noted: _noted, via: _via, ...m }) => m,
    );
    const current = this.controllerOf(project, chat) ?? this.lastController(project, chat);
    const live = current?.account_id
      ? accountLimit(this.opts.repos.accounts?.get(current.account_id), this.now())
      : null;
    const until = live?.until ?? items.map((m) => m.limited_until).find((u) => !!u && Date.parse(u) > this.now());
    return { limited_until: until ?? null, items };
  }

  /**
   * Moves a controller whose account is limited to another usable account (VM-1418): the start's own account choice
   * (account priority, then headroom, VM-1728; never a limited, invalid or disallowed account)
   * is checked first by a dry run; when it names another account the session is refreshed (its summary carries the
   * context into the next one), reason `moved to <account>: <old> limited until HH:MM`. False when no account can
   * take it (the caller holds the messages for the reset) or the session is already being refreshed.
   */
  private async moveController(project: Project, current: Run, limit: ControllerLimit, message: string) {
    let target: RunPreview | undefined;
    try {
      target = await this.preflight(project, { interactive: { mode: 'controller', message } });
    } catch {
      return false;
    }
    if (!target?.account || target.account.id === current.account_id) return false;
    // A concurrent message may have moved it meanwhile: refresh it once.
    const now = this.opts.repos.runs.get(current.id) as Run | undefined;
    if (!now || ENDED_RUN_STATUSES.has(now.status) || refreshPending(now)) return true;
    const old = current.account_id ? this.opts.repos.accounts?.get(current.account_id) : undefined;
    const state = limit.until
      ? `limited until ${limitClock(limit.until, this.now())}`
      : old?.state === 'exhausted'
        ? 'out of credits'
        : 'limited';
    await this.refreshSession(now, 'system', `moved to ${target.account.name}: ${old?.name ?? 'its account'} ${state}`);
    return true;
  }

  /** Persists messages for the limit, notes their items, tells the chat and arms the delivery. */
  private holdForLimit(
    project: Project,
    messages: readonly TurnMessage[],
    limit: ControllerLimit,
    current: Run | null,
    redelivery: boolean,
    chat: string | null = null,
  ): ControllerDelivery {
    const store = this.opts.repos.controllerPending!;
    this.waitingForSession.delete(`${project.id}:${chat ?? ''}`);
    const now = this.now();
    const note = queuedNote(limit, now, redelivery);
    for (const m of messages) {
      store.create({
        project_id: project.id,
        chat_id: chat,
        text: m.text,
        actor: m.actor,
        inbox_item_id: m.item_id,
        reason: limit.reason,
        limited_until: limit.until,
        redelivery,
        created_at: m.created_at,
        via: m.via ?? null,
      });
      if (m.item_id) this.noteItem?.(m.item_id, note);
    }
    // The newest limit state counts for every held message (a later report may know the reset better).
    store.setLimit(project.id, limit.until, limit.reason);
    const held = store.list(project.id);
    for (const m of held) {
      if (m.owner_noted || !m.inbox_item_id || !longWait(limit, Date.parse(m.created_at), now)) continue;
      this.noteItem?.(
        m.inbox_item_id,
        `The controller's usage limit lasts ${limit.until ? `until ${limit.until}` : 'with no known reset'} — ` +
          'longer than 2 h. Owner: please decide this yourself, or let it wait; it still goes to the controller ' +
          'after the reset.',
      );
      store.markOwnerNoted(m.id);
    }
    this.publishPending(project, held.length, limit.until, current, 0);
    this.armPending();
    return {
      run: current,
      queued: { until: limit.until, reason: limit.reason, note, count: held.length },
    };
  }

  /**
   * Persists messages the controller cannot take now (VM-2018: its session is starting, or no session can start) and
   * arms the retry; a controller session that starts delivers them at once (`startPendingDelivery`).
   */
  private holdUnavailable(
    project: Project,
    messages: readonly TurnMessage[],
    reason: string,
    current: Run | null,
    chat: string | null = null,
  ): ControllerDelivery {
    const store = this.opts.repos.controllerPending!;
    this.waitingForSession.add(`${project.id}:${chat ?? ''}`);
    const note = `The controller cannot take messages now (${reason}); queued, it goes in once a controller session runs.`;
    for (const m of messages) {
      store.create({
        project_id: project.id,
        chat_id: chat,
        text: m.text,
        actor: m.actor,
        inbox_item_id: m.item_id,
        reason,
        limited_until: null,
        redelivery: false,
        created_at: m.created_at,
        via: m.via ?? null,
      });
      if (m.item_id) this.noteItem?.(m.item_id, note);
    }
    const count = store.list(project.id).length;
    if (!messages.length) {
      this.opts.log?.('controller cannot take held messages now', { project_id: project.id, reason, count });
    } else {
      this.opts.events?.publish({
        type: 'controller.pending',
        actor: 'system',
        project_id: project.id,
        ...(current ? { run_id: current.id } : {}),
        summary: `controller cannot take messages now (${reason}), ${count} message${count === 1 ? '' : 's'} queued`,
        data: { count, limited_until: null },
      });
    }
    this.armPending();
    return { run: current, queued: { until: null, reason, note, count } };
  }

  /** Held messages reached the controller: removed from the queue, their items told. */
  private pendingDelivered(project: Project, held: readonly ControllerPendingMessage[], run: Run): void {
    this.opts.repos.controllerPending?.delete(held.map((m) => m.id));
    for (const m of held) this.waitingForSession.delete(`${m.project_id}:${m.chat_id ?? ''}`);
    for (const m of held) {
      if (m.inbox_item_id) {
        this.noteItem?.(m.inbox_item_id, `Delivered to the controller after its usage limit (session ${run.id}).`);
      }
    }
    this.publishPending(
      project,
      this.opts.repos.controllerPending?.list(project.id).length ?? 0,
      null,
      run,
      held.length,
    );
  }

  private publishPending(
    project: Project,
    count: number,
    until: string | null,
    run: Run | null,
    delivered: number,
  ): void {
    this.opts.events?.publish({
      type: 'controller.pending',
      actor: 'system',
      project_id: project.id,
      ...(run ? { run_id: run.id } : {}),
      summary: delivered
        ? `controller: ${delivered} message${delivered === 1 ? '' : 's'} held for its usage limit delivered`
        : `controller limited${until ? ` until ${until}` : ''}, ${count} message${count === 1 ? '' : 's'} queued`,
      data: { count, limited_until: until, ...(delivered ? { delivered } : {}) },
    });
  }

  /**
   * A controller turn failed on a usage limit (task VM-645): what the turn got and what waits for the session go back
   * into the persisted queue, after the reset they go in again.
   */
  private onControllerLimit(run: Run, ev: { message?: unknown; resetAt?: unknown; reason?: unknown }): void {
    if (run.mode !== 'controller' || !this.opts.repos.controllerPending) return;
    const project = this.opts.repos.projects.get(run.project_id) as Project | undefined;
    if (!project) return;
    const turn = this.opts.repos.controllerTurnInputs?.list(run.id) ?? [];
    this.opts.repos.controllerTurnInputs?.clear(run.id);
    const waiting = this.queuedInput.get(run.id) ?? [];
    this.queuedInput.delete(run.id);
    if (waiting.length) this.dropped(run, waiting, 'held for the usage limit reset', 'system');
    const account = run.account_id ? this.opts.repos.accounts?.get(run.account_id) : undefined;
    const until =
      ev.reason === 'credits'
        ? null
        : typeof ev.resetAt === 'string'
          ? ev.resetAt
          : (account?.limited_until ?? new Date(this.now() + 3_600_000).toISOString());
    const reason =
      typeof ev.message === 'string' && ev.message.trim() ? ev.message.trim().slice(0, 300) : 'usage limit';
    // A `/compact` is no message (VM-2352): joined with the others it would swallow them.
    const messages = [...turn, ...waiting.flatMap((h) => h.turn)]
      .filter((t) => !isCompactInput(run.provider, t.text))
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
    // Another usable account (VM-1418): the messages are persisted first (nothing is lost if the master stops now),
    // then the session moves there and gets them at once; only with no free account they wait for the reset.
    void this.moveOnLimit(project, run, messages, { until, reason });
  }

  private async moveOnLimit(project: Project, run: Run, messages: TurnMessage[], limit: ControllerLimit) {
    const store = this.opts.repos.controllerPending!;
    const chat = run.chat_id ?? null;
    const kept = messages.map((m) =>
      store.create({
        project_id: project.id,
        chat_id: chat,
        text: m.text,
        actor: m.actor,
        inbox_item_id: m.item_id,
        reason: limit.reason,
        limited_until: limit.until,
        redelivery: true,
        created_at: m.created_at,
        via: m.via ?? null,
      }),
    );
    let moved: boolean;
    try {
      moved = await this.moveController(project, run, limit, 'held messages');
      if (moved) moved = !(await this.controllerSend(project, null, 'system', [], { chat })).queued;
    } catch (err) {
      moved = false;
      this.opts.log?.('moving a limited controller to another account failed', {
        project_id: project.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (moved) return;
    // Still held (none free, or the move failed): announce them as before; held messages are not stored twice.
    const left = new Set(store.list(project.id).map((m) => m.id));
    const again = kept.filter((m) => left.has(m.id));
    store.delete(again.map((m) => m.id));
    const back = messages.filter((_, i) => left.has(kept[i]!.id));
    this.holdForLimit(project, back, limit, (this.opts.repos.runs.get(run.id) as Run | undefined) ?? run, true, chat);
  }

  /**
   * Late binding (task VM-1035): context a controller session gets with the owner's next message — never a message of
   * its own (no turn, no tokens before the owner writes).
   */
  setControllerNotes(notes: (actor: string, chat: string | null) => string | null): void {
    this.controllerNotes = notes;
  }

  /** Late binding (task VM-645): notes on inbox items of held controller messages. */
  setItemNotes(note: (itemId: string, text: string) => void): void {
    this.noteItem = note;
  }

  /** Arms the controller queue's delivery (task VM-645; master start, after a restart too). */
  startPendingDelivery(): void {
    this.pendingArmed = true;
    // An account that becomes usable (reset early, set back to ok, logged in again, added or switched on; VM-1418):
    // held messages go out now on it, not only at the original account's reset.
    this.pendingUnsubscribe ??=
      this.opts.events?.subscribe((e) => {
        if (e.type !== 'activity') return;
        const row = e.data as { type?: string; data?: { account?: { state?: string; enabled?: boolean } } };
        if (!row.type || !ACCOUNT_FREED_EVENTS.has(row.type)) return;
        const account = row.data?.account;
        if (account?.state === 'ok' && account.enabled !== false) this.armPending(0);
      }) ?? null;
    // A controller session runs now (VM-2018): what was held while it was queued or starting goes in.
    this.startedUnsubscribe ??=
      this.opts.events?.subscribe((e) => {
        // `run.started` is a WebSocket type: it arrives as itself, its data the event's (`{ run, image }`).
        if (e.type !== 'run.started' || !e.project_id) return;
        if ((e.data as { run?: { mode?: string } } | undefined)?.run?.mode !== 'controller') return;
        if (this.opts.repos.controllerPending?.list(e.project_id).length) this.armPending(0);
      }) ?? null;
    // Room on a node (VM-3200): what waits for a session goes in now, not at the next retry.
    this.roomUnsubscribe ??=
      this.opts.events?.subscribe((e) => {
        const type = e.type === 'activity' ? (e.data as { type?: string }).type : e.type;
        if (!type || this.waitingForSession.size === 0) return;
        const beat = type === 'node.heartbeat' && this.now() - this.roomTriedAt >= ROOM_HEARTBEAT_MS;
        if (!beat && !ROOM_FREED_EVENTS.has(type)) return;
        if (beat) this.roomTriedAt = this.now();
        this.armPending(0);
      }) ?? null;
    this.armPending();
  }

  /** A node connected (VM-2226): messages held because no session could take them are tried again now. */
  nodeConnected(): void {
    if (this.opts.repos.controllerPending?.list().some((m) => !m.limited_until)) this.armPending(0);
  }

  stopPendingDelivery(): void {
    this.pendingArmed = false;
    this.pendingUnsubscribe?.();
    this.pendingUnsubscribe = null;
    this.startedUnsubscribe?.();
    this.startedUnsubscribe = null;
    this.roomUnsubscribe?.();
    this.roomUnsubscribe = null;
    if (this.pendingTimer) clearTimeout(this.pendingTimer);
    this.pendingTimer = null;
  }

  /** Arms the delivery timer: at the next reset of what is held, or after `delayMs` (an account became usable). */
  private armPending(delayMs?: number): void {
    if (!this.pendingArmed) return;
    if (this.pendingTimer) clearTimeout(this.pendingTimer);
    this.pendingTimer = null;
    const held = this.opts.repos.controllerPending?.list() ?? [];
    if (held.length === 0) return;
    this.pendingTimer = setTimeout(
      () => {
        this.pendingTimer = null;
        void this.deliverPending().finally(() => this.armPending());
      },
      delayMs ?? nextCheckIn(held, this.now()),
    );
    this.pendingTimer.unref?.();
  }

  /**
   * Delivers what is held for each controller whose limit is over (task VM-645): one message per controller, oldest
   * first, into its session (resumed) or a fresh one. Returns how many messages went out. One pass at a time: a node or
   * session that comes up during a pass must not send the same messages again (VM-2226).
   */
  deliverPending(): Promise<number> {
    const pass = this.delivering.then(() => this.deliverHeldPass());
    this.delivering = pass.catch(() => undefined);
    return pass;
  }

  private async deliverHeldPass(): Promise<number> {
    const store = this.opts.repos.controllerPending;
    if (!store) return 0;
    let sent = 0;
    // One delivery per controller chat (VM-2120: the global controller's chats each get their own).
    const targets = new Map<string, { id: string; chat: string | null }>();
    for (const m of store.list()) {
      const chat = m.chat_id ?? null;
      targets.set(`${m.project_id}\u0000${chat ?? ''}`, { id: m.project_id, chat });
    }
    for (const { id, chat } of targets.values()) {
      const project = this.opts.repos.projects.get(id) as Project | undefined;
      if (!project) continue;
      const before = store.list(id, chat).length;
      try {
        const out = await this.controllerSend(project, null, 'system', [], { chat });
        if (!out.queued) sent += before;
      } catch (err) {
        this.opts.log?.('delivering held controller messages failed', {
          project_id: id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return sent;
  }

  private async controllerSayNow(
    project: Project,
    text: string,
    actor: string,
    attachments: AttachmentInput[] = [],
    meta?: JsonObject,
    chat: string | null = null,
    turn: TurnMessage[] = [this.turnMessage(text, actor, attachments, { meta })],
  ): Promise<Run> {
    const key = `${project.id}:${chat ?? ''}`;
    for (;;) {
      const current = this.controllerOf(project, chat);
      const live = current && !refreshPending(current) ? current : null;
      const takesInput = live?.status === 'running' || live?.status === 'idle';
      const opening = this.controllerOpening.get(key);
      // Another message is starting the chat's next session (VM-2373): this one waits until it is known, then looks again.
      if (opening && (!live || takesInput)) {
        await opening;
        continue;
      }
      if (live && (opening || !this.dangerMismatch(project, live))) {
        if (!takesInput) {
          throw HttpError.conflict(`the controller session is ${live.status}; send the message once it runs`, {
            reason: 'controller_starting',
            run_id: live.id,
          });
        }
        if (!this.outworn(project, live)) {
          return this.input(live, text, actor, attachments, undefined, meta, undefined, turn);
        }
      }
      // No `await` since the look above: one message at a time ends the old session and starts the next one.
      let opened!: () => void;
      this.controllerOpening.set(key, new Promise((resolve) => (opened = resolve)));
      try {
        const run = await this.openController(project, current, text, actor, attachments, meta, chat, turn);
        if (run) return run;
      } finally {
        this.controllerOpening.delete(key);
        opened();
      }
    }
  }

  /**
   * Automatic refresh (task 78): why an idle session is ended with a summary and the next message starts a fresh one —
   * it is past its context warning (`context_limits.controller.warn`, `global_controller` for the internal project,
   * VM-1679) or cannot be resumed; null = it goes on. A running session is never cut off mid-turn; it is refreshed once
   * idle.
   */
  private outworn(project: Project, run: Run): string | null {
    if (run.status !== 'idle') return null;
    const limit = contextThresholds(
      this.config(project).context_limits[contextKind('controller', project.internal)],
      sessionContextWindow(run),
    ).warn;
    const used = sessionContextTokens(run);
    if (used >= limit) return `automatic: ~${used} context tokens ≥ ${limit}`;
    // Nothing to resume (the provider never reported a session): carry on in a fresh session with a summary instead of
    // refusing the message (task 430).
    return run.session_ref ? null : 'the idle session could not be resumed';
  }

  /**
   * Starts the chat's next controller session with the message, after ending `current` when it is over. Null = the
   * session woke up meanwhile: look again. Only {@link controllerSayNow} calls it, one at a time per chat.
   */
  private async openController(
    project: Project,
    current: Run | null,
    text: string,
    actor: string,
    attachments: AttachmentInput[],
    meta: JsonObject | undefined,
    chat: string | null,
    turn: TurnMessage[],
  ): Promise<Run | null> {
    if (current && refreshPending(current)) {
      // A refreshed session whose stop the node has not confirmed yet (it may even report `idle` first) takes no more
      // messages (task VM-99): an idle one ends now, and the message starts the fresh session.
      if (current.status === 'idle') await this.stop(current, actor, current.reason!);
    } else if (current && this.dangerMismatch(project, current)) {
      // Danger mode changed since the session started (task VM-473; the event handler missed it, e.g. a restart): that
      // session ends and the message starts one with the right rights.
      await this.dangerChanged(project, chat);
    } else if (current) {
      // The fresh session must be able to start before the idle one is ended (task 543): otherwise a refused start
      // (no node can take it) would leave the owner with neither.
      await this.preflight(project, { interactive: { mode: 'controller', message: text } });
      const now = this.opts.repos.runs.get(current.id) as Run | undefined;
      const why = now && !refreshPending(now) ? this.outworn(project, now) : null;
      if (!now || !why) return null;
      await this.refreshSession(now, 'system', why);
    }
    const startOpts = {
      interactive: {
        mode: 'controller' as const,
        message: text,
        attachments,
        turn,
        ...(meta ? { meta } : {}),
        ...(chat ? { chat } : {}),
      },
    };
    // The global controller's chats share one worker container on their node (VM-2121): a new chat session goes to the
    // node of a live sibling chat when that node can take it, else wherever placement puts it.
    const sibling = project.internal ? this.siblingChatNode(project, chat) : null;
    if (sibling) {
      try {
        return await this.start(project, { node: sibling }, actor, startOpts);
      } catch (err) {
        if (!(err instanceof HttpError) || (err.statusCode !== 409 && err.statusCode !== 503)) throw err;
      }
    }
    return this.start(project, {}, actor, startOpts);
  }

  /** The node of another live chat of the global controller (VM-2121), for a new chat session to share it. */
  private siblingChatNode(project: Project, chat: string | null): string | null {
    const live = (this.opts.repos.runs.list({ project_id: project.id, mode: 'controller' }) as Run[]).filter(
      (r) =>
        (r.chat_id ?? null) !== chat &&
        (r.status === 'running' || r.status === 'starting') &&
        !!r.node_id &&
        r.runtime !== 'host',
    );
    return live[0]?.node_id ?? null;
  }

  /**
   * `POST /runs/:id/takeover` (SPEC §6.6, task 81): the owner takes over a running dev/test/merge run — its node
   * interrupts the agent but keeps the session (the run becomes `idle` with `takeover`), the project's loop pauses
   * (the scheduler starts nothing while the run is taken over) and the owner's messages (`POST /runs/:id/input`)
   * resume the same provider session interactively in the same worktree. Audited as `run.takeover`.
   */
  async takeover(run: Run, actor: string): Promise<Run> {
    if (!WORK_RUN_MODES.has(run.mode)) {
      throw HttpError.conflict(`run ${run.id} is a ${run.mode} session; talk to it directly`, {
        reason: 'not_a_work_run',
      });
    }
    if (run.takeover) return run;
    if (run.status !== 'running') {
      throw HttpError.conflict(`run ${run.id} is ${run.status}; only running runs can be taken over`, {
        reason: 'not_running',
      });
    }
    if (!run.session_ref) {
      throw HttpError.conflict(`run ${run.id} has no provider session yet; try again in a moment`, {
        reason: 'no_session',
      });
    }
    if (!this.dispatcher?.takeover) {
      throw new HttpError(503, 'unavailable', 'this master cannot reach the run on its node');
    }
    const reason = `taken over by ${actor}`;
    const updated = this.opts.repos.runs.update(run.id, { takeover: true, reason }) as Run;
    try {
      await this.dispatcher.takeover(updated, reason);
    } catch (err) {
      this.opts.repos.runs.update(run.id, { takeover: false, reason: run.reason });
      throw err;
    }
    this.opts.events?.publish({
      type: 'run.takeover',
      actor,
      project_id: run.project_id,
      run_id: run.id,
      ...(run.node_id ? { node_id: run.node_id } : {}),
      summary: `${runLabel(run)} taken over by ${actor}; the project loop pauses until release`,
      data: { taken: true, mode: run.mode },
    });
    return this.opts.repos.runs.get(run.id) as Run;
  }

  /**
   * `POST /runs/:id/release` (SPEC §6.6, task 81): ends a taken-over run — an idle session ends `stopped` at once, a
   * running one is stopped by its node — and what it committed merges like any run; the project loop resumes.
   * Audited as `run.released`.
   */
  async release(run: Run, actor: string): Promise<Run> {
    if (!run.takeover) {
      throw HttpError.conflict(`run ${run.id} is not taken over`, { reason: 'not_taken_over' });
    }
    if (ENDED_RUN_STATUSES.has(run.status)) return run;
    this.opts.events?.publish({
      type: 'run.released',
      actor,
      project_id: run.project_id,
      run_id: run.id,
      ...(run.node_id ? { node_id: run.node_id } : {}),
      summary: `${runLabel(run)} released by ${actor}; the project loop resumes`,
      data: { taken: false, mode: run.mode },
    });
    return this.stop(run, actor, `released by ${actor} after takeover`);
  }

  /**
   * `POST /projects/:id/chats` (SPEC §10, task 80): a manual chat — an interactive `chat` session opened with its first
   * message, on its own `vibem/chat-<id>` branch; what it commits is merged into `merge_to` when it ends (task 52).
   */
  startChat(
    project: Project,
    body: ChatStart,
    actor: string,
    opts: {
      requests?: Partial<RunResources['requests']>;
      /** A runbook's test services (task VM-860), see {@link start}. */
      services?: { reservation: ServiceReservation; source: string };
    } = {},
  ): Promise<Run> {
    const profile = body.provider
      ? { provider: body.provider, model: body.model, effort: body.effort }
      : body.model || body.effort
        ? { provider: this.accountProvider(project, 'chat'), model: body.model, effort: body.effort }
        : undefined;
    return this.start(
      project,
      { ...(body.node ? { node: body.node } : {}), ...(body.force ? { force: true } : {}) },
      actor,
      {
        ...(opts.requests ? { requests: opts.requests } : {}),
        ...(opts.services ? { services: opts.services } : {}),
        interactive: {
          mode: 'chat',
          message: body.text,
          ...(body.attachments?.length ? { attachments: body.attachments } : {}),
          ...(profile ? { profile } : {}),
        },
      },
    );
  }

  /**
   * `POST /runs/:id/verdict` (task VM-1190): a pipeline agent step's run records its verdict (a later one replaces it);
   * 409 for any other run and for a run that ended.
   */
  verdict(run: Run, body: RunVerdictRequest): Run {
    const step = run.pipeline_step;
    if (!step) {
      throw HttpError.conflict('only the run of a pipeline agent step gives a verdict', {
        reason: 'not_pipeline_step',
      });
    }
    if (ENDED_RUN_STATUSES.has(run.status)) throw HttpError.conflict(`run ${run.id} is ${run.status}`);
    const verdict = { result: body.result, message: body.message, at: new Date(this.now()).toISOString() };
    const updated = this.opts.repos.runs.update(run.id, { verdict }) ?? run;
    this.opts.events?.publish({
      type: 'run.verdict',
      actor: `run:${run.id}`,
      project_id: run.project_id,
      run_id: run.id,
      ...(run.node_id ? { node_id: run.node_id } : {}),
      summary: `${runLabel(run)}: verdict ${body.result} for step ${step.step} of pipeline ${step.pipeline}`,
      data: { result: body.result, pipeline_run_id: step.pipeline_run_id, step: step.step },
    });
    return updated;
  }

  /**
   * `POST /projects/:id/controller/refresh` · `POST /controller/refresh` (SPEC §10, task 78): ends the controller's
   * session after writing its refresh summary; the next message starts a fresh session that gets the summary in its
   * prompt. 404 without a session, 409 while it starts. Returns the old session (ended, or stopping on its node).
   */
  async controllerRefresh(project: Project, actor: string, chat: string | null = null): Promise<Run> {
    const current = this.controllerOf(project, chat);
    if (!current) throw HttpError.notFound('the controller has no session to refresh');
    if (current.status !== 'running' && current.status !== 'idle') {
      throw HttpError.conflict(`the controller session is ${current.status}; refresh it once it runs`, {
        reason: 'controller_starting',
        run_id: current.id,
      });
    }
    return this.refreshSession(current, actor, `by ${actor}`);
  }

  private async refreshSession(run: Run, actor: string, why: string): Promise<Run> {
    try {
      this.opts.controllerRefreshSummary?.(run, why);
    } catch (err) {
      this.opts.log?.('controller refresh summary failed', {
        run_id: run.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    this.opts.events?.publish({
      type: 'run.refreshed',
      actor,
      project_id: run.project_id,
      run_id: run.id,
      ...(run.node_id ? { node_id: run.node_id } : {}),
      summary: `${runLabel(run)} refreshed (${why})`,
      data: {
        reason: why,
        context_tokens: sessionContextTokens(run),
        ...(run.context_window ? { context_window: run.context_window } : {}),
        mode: run.mode,
      },
    });
    const reason = `refreshed (${why})`;
    if (run.status !== 'running' && run.status !== 'starting') return this.stop(run, actor, reason);
    // Marked before the node is asked (VM-2363): what comes in while the stop is on its way goes to the next session,
    // not behind the turn that is ending. The stop is stored as pending with it, so a master that stops right here
    // sends it after its restart; `stop` clears it once the node took it.
    this.opts.repos.runs.update(run.id, {
      reason,
      stamps: { stop_pending: { reason, actor, kill: false, at: new Date(this.now()).toISOString() } },
    });
    try {
      return await this.stop(run, actor, reason);
    } catch (err) {
      const now = this.opts.repos.runs.get(run.id) as Run | undefined;
      if (now && refreshPending(now)) {
        this.opts.repos.runs.update(run.id, { reason: run.reason, unstamp: ['stop_pending'] });
      }
      throw err;
    }
  }

  /** Validates a message's attachments against the project's config `attachments` (task 537). */
  private validate(
    project: Project,
    attachments: readonly AttachmentInput[],
    actor: string,
  ): Promise<ValidatedAttachment[]> {
    if (attachments.length === 0) return Promise.resolve([]);
    return validateAttachments(
      attachments,
      this.config(project).attachments,
      this.opts.redact ?? ((t) => t),
      new Date(this.now()),
      this.opts.attachmentSources?.(actor) ?? {},
    );
  }

  /** Stores validated attachments as artifacts of `run` (task 537). */
  private prepareAttachments(
    run: Run,
    list: readonly ValidatedAttachment[],
    actor: string,
  ): Promise<PreparedAttachments> {
    if (list.length === 0) return Promise.resolve({ refs: [], node: [] });
    return storeAttachments(run, list, this.opts.attachmentStore, actor, this.opts.log);
  }

  private projectOf(run: Run): Project {
    const project = this.opts.repos.projects.get(run.project_id) as Project | undefined;
    if (!project) throw HttpError.notFound('project not found');
    return project;
  }

  private config(project: Project) {
    return resolveConfig({
      global: (this.opts.repos.config.get()?.data ?? {}) as ConfigOverrides,
      project: project.config_overrides as ConfigOverrides,
    }).config;
  }

  /**
   * An interactive session was let go after its idle time or lost its node process (task 360): `idle` keeps it
   * resumable (no end, no merge); published as `run.idle`.
   * `wake` (VM-2477): it was being woken and its agent never started — `failed` on the node (published as
   * `run.wake_failed`: it did not go to sleep again, it still sleeps), or `interrupted` by a node restart. The messages
   * it was woken with wait again; after a failure they wake it after a while ({@link retryWakes}), or the next one does.
   */
  idle(
    reported: Run,
    reason: string,
    actor: string,
    opts: { limitKept?: boolean; wake?: 'failed' | 'interrupted' } = {},
  ): Run {
    this.opts.repos.runs.setStopRequest(reported.id, null);
    // The stored run, not the caller's copy: a refresh may have marked it since (task VM-93).
    const run = (this.opts.repos.runs.get(reported.id) as Run | undefined) ?? reported;
    if (ENDED_RUN_STATUSES.has(run.status)) return run;
    const woken = this.wokenWith.get(run.id);
    this.wokenWith.delete(run.id);
    if (opts.wake) {
      this.requeue(run, woken ?? []);
      // After a master restart only the answer and the card know they were in that wake-up (VM-3174, VM-3173).
      this.answers?.notWoken(run.id);
      this.workerEvents?.notWoken(run.id);
    }
    // Refreshed mid-turn (task VM-99): the turn ended before the node acted on the stop — the session ends now instead
    // of waiting idle, where the next message would resume it (and the idle reason would hide the refresh).
    if (refreshPending(run)) {
      void this.stop({ ...run, status: 'idle' }, actor, run.reason!).catch(() => undefined);
      return (this.opts.repos.runs.get(run.id) as Run | undefined) ?? run;
    }
    if (opts.wake === 'failed') return this.stillAsleep(run, reason, actor);
    this.wakeRetry.delete(run.id);
    if (opts.limitKept) {
      try {
        this.opts.onLimitKept?.({ ...run, reason });
      } catch (err) {
        this.opts.log?.('the limit policy failed', { run_id: run.id, error: String(err) });
      }
    }
    const updated = this.atomic(() => {
      // A session kept on a usage limit (VM-1677) is timed from here (VM-2030), not from when a master process first
      // saw it: its 36 h end survives master restarts.
      const kept = opts.limitKept
        ? {
            stamps: {
              limit_kept_at: new Date(this.now()).toISOString(),
              limit_aside: this.fallbackOpen({ ...run, reason }),
            },
          }
        : {};
      const updated = this.opts.repos.runs.update(run.id, { status: 'idle', reason, ...kept }) as Run;
      this.opts.events?.publish({
        type: 'run.idle',
        actor,
        project_id: run.project_id,
        run_id: run.id,
        ...(run.node_id ? { node_id: run.node_id } : {}),
        summary: `run idle: ${reason}`,
        data: { run: updated, reason, ...(opts.limitKept ? { limit_kept: true } : {}) } as unknown as JsonObject,
      });
      return updated;
    });
    // Let go after its turn (task VM-172): no turn runs; held messages resume it.
    this.busy.delete(run.id);
    this.answers?.idled(run.id);
    this.workerEvents?.idled(run.id);
    // An answer goes in front of the owner's texts (VM-3158); those follow at the end of its turn.
    if (this.answers?.waitingFor(updated)) void this.answersFirst(updated);
    else this.goOnIdle(updated);
    return updated;
  }

  private goOnIdle(run: Run): void {
    if (this.queuedInput.has(run.id)) void this.resumeQueued(run);
    else this.refreshPastCritical(run);
  }

  private async answersFirst(run: Run): Promise<void> {
    await this.answers?.sendTo(run);
    const now = this.opts.repos.runs.get(run.id) as Run | undefined;
    if (now?.status === 'idle') this.goOnIdle(now);
  }

  /** Puts the messages of a wake-up that never reached the agent back in front of the queue (VM-2477). */
  private requeue(run: Run, list: readonly HeldInput[]): void {
    this.busy.delete(run.id);
    this.resumedWith.delete(run.id);
    for (const m of list.filter((m) => m.answer)) {
      // An answer waits in its request (VM-3158); it wakes the session again after a while.
      this.answersBack.add(m.id);
      setTimeout(() => this.answersBack.delete(m.id), 60_000).unref?.();
      this.answers?.missed(m.answer!, { reached: false, retryMs: ANSWER_WAKE_RETRY_MS });
    }
    for (const m of list.filter((m) => m.event)) {
      this.answersBack.add(m.id);
      setTimeout(() => this.answersBack.delete(m.id), 60_000).unref?.();
      this.workerEvents?.missed(m.event!);
    }
    list = list.filter((m) => !m.answer && !m.event);
    if (!list.length) return;
    const ids = new Set(list.map((m) => m.id));
    this.queuedInput.set(run.id, [...list, ...(this.queuedInput.get(run.id) ?? [])]);
    const history = this.inputHistory.get(run.id);
    if (history) {
      this.inputHistory.set(
        run.id,
        history.filter((r) => !ids.has(r.id)),
      );
    }
    for (const m of list) {
      this.opts.repos.controllerTurnInputs?.clear(run.id, m.id);
      this.opts.events?.publish({
        type: 'run.input.requeued',
        actor: 'system',
        project_id: run.project_id,
        run_id: run.id,
        ...(run.node_id ? { node_id: run.node_id } : {}),
        summary: `${runLabel(run)}: message from ${m.actor} waits again (the session did not wake)`,
        data: { input_id: m.id, ...(m.via ? { via: m.via } : {}) } as unknown as JsonObject,
      });
    }
  }

  private isQueued(runId: string, inputId: string | undefined): boolean {
    return inputId !== undefined && !!this.queuedInput.get(runId)?.some((m) => m.id === inputId);
  }

  /**
   * A wake-up failed before the agent started (VM-2477): the session sleeps on. A work run kept on a usage limit gets
   * back the account its session is on and why it was kept, and its 36 h go on (LimitedSessions tries again).
   */
  private stillAsleep(run: Run, error: string, actor: string): Run {
    const at = new Date(this.now()).toISOString();
    const kept = WORK_RUN_MODES.has(run.mode) && !run.takeover;
    const before = kept ? run.stamps?.limit_resume : undefined;
    // Its old account may have been removed meanwhile: it stays on the one it moved to.
    const account = before?.account_id && this.opts.repos.accounts?.get(before.account_id) ? before.account_id : null;
    let retryAt: string | null = null;
    if (!kept && this.queuedInput.get(run.id)?.length) {
      const failed = (this.wakeRetry.get(run.id)?.failed ?? 0) + 1;
      const next = this.now() + wakeRetryDelay(failed);
      this.wakeRetry.set(run.id, { failed, at: next });
      retryAt = new Date(next).toISOString();
    }
    const failure = `the session could not wake: ${error}`.slice(0, 1800);
    const reason = kept
      ? (before?.reason ?? failure)
      : `${failure}; it stays asleep, ` +
        (retryAt
          ? `the next message or a retry at ${retryAt.slice(11, 16)} UTC wakes it`
          : 'the next message wakes it');
    return this.atomic(() => {
      const updated = this.opts.repos.runs.update(run.id, {
        status: 'idle',
        reason,
        ...(account ? { account_id: account } : {}),
        ...(kept ? { stamps: { wake_failed_at: at } } : {}),
      }) as Run;
      this.opts.events?.publish({
        type: 'run.wake_failed',
        actor,
        project_id: run.project_id,
        run_id: run.id,
        ...(run.node_id ? { node_id: run.node_id } : {}),
        summary: `${runLabel(run)}: ${failure}`,
        data: { run: updated, error, retry_at: retryAt } as unknown as JsonObject,
      });
      return updated;
    });
  }

  /**
   * Wakes sessions whose last wake-up failed and whose messages still wait (VM-2477): 5 min after the first failure,
   * then twice as long each time, at most an hour. Checked with the wake-up tick.
   */
  async retryWakes(): Promise<void> {
    for (const [id, retry] of [...this.wakeRetry]) {
      if (retry.at > this.now()) continue;
      const run = this.opts.repos.runs.get(id) as Run | undefined;
      if (!run || ENDED_RUN_STATUSES.has(run.status) || !this.queuedInput.get(id)?.length) {
        this.wakeRetry.delete(id);
        continue;
      }
      if (run.status !== 'idle') continue;
      // Also when the node refuses the start: no report of a failed wake-up comes then.
      retry.at = this.now() + wakeRetryDelay(retry.failed + 1);
      await this.resumeQueued(run);
    }
  }

  /**
   * A controller whose turn ended past its critical context threshold (VM-1681, `context_limits.controller.critical`,
   * `global_controller` for the internal project) is refreshed at once, not when the next message comes; the fresh
   * session starts with the next message.
   */
  private refreshPastCritical(run: Run): void {
    if (run.mode !== 'controller' || run.status !== 'idle' || typeof run.context_tokens !== 'number') return;
    let project: Project;
    let critical: number | null;
    try {
      project = this.projectOf(run);
      critical = contextThresholds(
        this.config(project).context_limits[contextKind('controller', project.internal)],
        sessionContextWindow(run),
      ).critical;
    } catch {
      return;
    }
    if (critical === null || run.context_tokens < critical) return;
    if (this.controllerOf(project, run.chat_id ?? null)?.id !== run.id) return;
    void this.refreshSession(
      run,
      'system',
      `automatic: context critical, ~${run.context_tokens} tokens ≥ ${critical}`,
    ).catch((err: unknown) =>
      this.opts.log?.('refreshing a controller past its critical context failed', {
        run_id: run.id,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }

  /**
   * Resumes a work run kept on a usage limit (VM-1677; LimitedSessions): the same provider session on its node with
   * `text` as the next prompt — on its own account after the reset, or moved to `moveTo` (another account of the
   * provider; a node login's session files are copied over by the node, never shared, SPEC §17.30). The run is
   * `starting` until the node reports it running; a refused resume leaves it idle (and on its old account).
   */
  async resumeLimited(
    run: Run,
    text: string,
    actor: string,
    moveTo?: Pick<Account, 'id' | 'name'> | null,
  ): Promise<Run> {
    const dispatcher = this.dispatcher;
    if (!dispatcher?.resume || !run.node_id) {
      throw new HttpError(503, 'unavailable', 'this master cannot reach the session on its node');
    }
    const now = (this.opts.repos.runs.get(run.id) as Run | undefined) ?? run;
    if (now.status !== 'idle') throw HttpError.conflict(`run ${run.id} is ${now.status}; only kept sessions resume`);
    if (!now.session_ref) throw HttpError.conflict(`run ${run.id} has no provider session to resume`);
    // Nothing starts in a project put away meanwhile, nor on a drained node (VM-2331).
    const closed = this.projectClosed(now) ?? this.nodeEmptied(now);
    if (closed) throw HttpError.conflict(closed, { reason: 'resume_blocked' });
    // Nothing goes on by itself beside the owner's session (VM-2952).
    const taken = this.takenOverHold(now);
    if (taken) throw HttpError.conflict(taken, { reason: 'taken_over' });
    // A held project spends nothing (VM-2029): the kept session waits like a start would be refused (409).
    const hold = this.budgetHoldOf(now);
    if (hold) throw HttpError.conflict(hold, { reason: 'budget_exceeded' });
    // It resumes into a free slot only (VM-2035): its own was taken while it waited.
    const room = this.resumeRoom(now);
    if (room) throw HttpError.conflict(room, { reason: 'no_slot' });
    const from = now.account_id ? this.opts.repos.accounts?.get(now.account_id) : undefined;
    const moving = !!moveTo && moveTo.id !== now.account_id;
    const starting = this.opts.repos.runs.update(now.id, {
      status: 'starting',
      reason: null,
      ...(moving ? { account_id: moveTo!.id } : {}),
      // What comes back if the wake-up fails on the node (VM-2477).
      stamps: { limit_resume: { account_id: now.account_id, reason: now.reason?.slice(0, 4000) ?? null } },
    }) as Run;
    try {
      await dispatcher.resume(
        starting,
        text,
        undefined,
        moving && from && from.secret === null ? { id: from.id, name: from.name } : undefined,
      );
    } catch (err) {
      if (!ALREADY_ACTIVE.test(err instanceof Error ? err.message : String(err))) {
        this.opts.repos.runs.updateIfStatus(now.id, ['starting'], {
          status: 'idle',
          reason: now.reason,
          account_id: now.account_id,
        });
      }
      throw err;
    }
    const summary = moving
      ? `${runLabel(now)}: kept session resumed on account ${moveTo!.name} (${from?.name ?? 'its account'} still limited)`
      : `${runLabel(now)}: kept session resumed after the usage limit`;
    this.opts.events?.publish({
      type: 'run.limit_resumed',
      actor,
      project_id: now.project_id,
      run_id: now.id,
      ...(now.node_id ? { node_id: now.node_id } : {}),
      summary,
      data: {
        account_id: moving ? moveTo!.id : now.account_id,
        ...(moving ? { from_account_id: now.account_id, moved: true } : { moved: false }),
      } as unknown as JsonObject,
    });
    return (this.opts.repos.runs.get(now.id) as Run | undefined) ?? starting;
  }

  /**
   * Why a kept session may not resume now, or null: its project was archived, finished or deleted, or its node is
   * drained or held for an update (VM-2331); the owner took over another run of the project (VM-2952); its project's
   * daily budget hold (task 55, VM-2029); no room in the cluster or on its node ({@link resumeRoom}); or the project's
   * own rules (VM-2328).
   */
  resumeHold(
    run: Pick<Run, 'project_id' | 'node_id'> &
      Partial<Pick<Run, 'id' | 'mode' | 'stamps' | 'lane_id' | 'resources' | 'pipeline_step'>>,
  ): string | null {
    return (
      this.projectClosed(run) ??
      this.nodeEmptied(run) ??
      this.takenOverHold(run) ??
      this.budgetHoldOf(run) ??
      this.resumeRoom(run) ??
      this.projectBusy(run)
    );
  }

  /** Why the run's project starts nothing (SPEC §4.1: archived, done or in the trash; paused is no reason), or null. */
  private projectClosed(run: Pick<Run, 'project_id'>): string | null {
    const project = this.opts.repos.projects.get(run.project_id) as Project | undefined;
    if (!project || project.status === 'active' || project.status === 'paused') return null;
    return `project ${project.slug} is ${project.status}`;
  }

  /**
   * The project's loop pauses while the owner has one of its runs, waiting or answering (SPEC §6.6, VM-2952), or null.
   * A pipeline agent step's run is no run of the loop (VM-2036): its pipeline goes on.
   */
  private takenOverHold(run: Pick<Run, 'project_id'> & Partial<Pick<Run, 'pipeline_step'>>): string | null {
    if (run.pipeline_step) return null;
    const taken = (['idle', 'queued', 'starting', 'running'] as const)
      .flatMap((status) => this.opts.repos.runs.list({ project_id: run.project_id, status }) as Run[])
      .find((r) => r.takeover);
    return taken ? `the owner took over ${runLabel(taken)} of the project (it waits for the release)` : null;
  }

  /**
   * Why the run's node takes no kept run back (VM-2331), or null: it is draining, or cordoned by a drain, an update or
   * a protocol mismatch. The owner's own cordon lets the node go on with its own sessions (VM-959).
   */
  private nodeEmptied(run: Pick<Run, 'node_id'>): string | null {
    const node = run.node_id ? this.opts.repos.nodes.get(run.node_id) : undefined;
    if (node?.status === 'draining') return `node ${node.name} is draining`;
    if (node?.status !== 'cordoned' || !node.cordon_reason || node.cordon_reason === 'owner') return null;
    return `node ${node.name} is cordoned (${node.cordon_reason})`;
  }

  /**
   * Whether the limit policy (or the owner's answer) lets the project go on with the other provider while `run` waits
   * for its own (VM-2328): no account of the run's provider can serve it on any node, one of the other can. Not for a
   * short throttle, over in minutes (VM-2334), nor a design variant, which is no run of the project's loop.
   */
  private fallbackOpen(run: Run): boolean {
    if (run.mode !== 'dev' && run.mode !== 'merge' && run.mode !== 'test') return false;
    const { accounts } = this.opts;
    const other = otherProvider(run.provider);
    if (!accounts || !other || run.takeover || isVariantRun(run)) return false;
    if (isShortThrottle(keptLimitText(run.reason ?? ''), new Date(this.now()))) return false;
    const project = this.opts.repos.projects.get(run.project_id) as Project | undefined;
    if (!project) return false;
    const policy = this.config(project).limits.on_limit === 'fallback';
    if (!policy && !this.opts.limitFallback?.(project, run.provider)) return false;
    const mode = configModeOf(run.mode);
    const served = (provider: Provider) =>
      (this.opts.connectedNodes?.() ?? []).some((n) =>
        accounts.select({ provider, projectId: project.id, nodeId: n.id, mode }),
      );
    return !served(run.provider) && served(other);
  }

  /** Lets a kept run step aside, or count again, as the limit policy says now (every resume tick, VM-2328). */
  syncLimitAside(run: Run): void {
    const aside = this.fallbackOpen(run);
    if (aside !== (run.stamps?.limit_aside === true)) {
      this.opts.repos.runs.update(run.id, { stamps: { limit_aside: aside } });
    }
  }

  /**
   * Why the project's own rules leave a kept run no room (VM-2328): while it stood aside the other provider may have
   * taken its place. Direct phases do not overlap; `max_dev_runs` and the test sessions hold in both modes.
   */
  private projectBusy(
    run: Pick<Run, 'project_id'> & Partial<Pick<Run, 'id' | 'mode' | 'stamps' | 'lane_id'>>,
  ): string | null {
    const project = this.opts.repos.projects.get(run.project_id) as Project | undefined;
    if (!project || !run.mode || isVariantRun(run as Run)) return null;
    const cycle = workCycle(this.config(project));
    const others = (['queued', 'starting', 'running'] as const)
      .flatMap((status) => this.opts.repos.runs.list({ project_id: project.id, status }) as Run[])
      .filter((r) => r.id !== run.id && !r.pipeline_step && !isVariantRun(r))
      .filter((r) => r.mode === 'dev' || r.mode === 'merge' || r.mode === 'test');
    const phase = cycle.testsBeside ? undefined : others.find((r) => r.mode !== run.mode);
    if (phase) return `a ${phase.mode} run of the project is active (workflow.mode direct)`;
    const same = others.filter((r) => r.mode === run.mode);
    // Direct mode without lanes has one dev run at a time; lanes and automatic parallel runs go up to `max_dev_runs`.
    const several = cycle.auto || !!run.lane_id || same.some((r) => r.lane_id);
    const max =
      run.mode === 'dev' ? (several ? cycle.devRuns : 1) : run.mode === 'test' ? cycle.testSessions : Infinity;
    return same.length >= Math.max(1, max) ? `${same.length} ${run.mode} runs of the project are active` : null;
  }

  private budgetHoldOf(run: Pick<Run, 'project_id'>): string | null {
    const project = this.opts.repos.projects.get(run.project_id) as Project | undefined;
    return project ? (this.opts.budgetHold?.(project) ?? null) : null;
  }

  /** The design variant `run` draws, or null (VM-2302). */
  variantOf(run: Run, config = this.config(this.projectOf(run))): { name: string; accounts: string[] } | null {
    return runVariant(run, config, (id) => this.opts.repos.tasks.get(id));
  }

  /**
   * Why there is no room for a kept run now, or null. It holds nothing while it waits, so other runs may have taken its
   * place: `cluster.max_parallel_runs` or its node's `capacity.max_runs` (VM-2035), the node's `max_runs_per_mode` or
   * its allocatable resources (VM-2491), checked and said as for a new run. It cannot go to another node.
   */
  private resumeRoom(
    run: Pick<Run, 'project_id' | 'node_id'> & Partial<Pick<Run, 'mode' | 'stamps' | 'resources'>>,
  ): string | null {
    const { repos } = this.opts;
    const active = (['queued', 'starting', 'running'] as const)
      .flatMap((status) => repos.runs.list({ status }) as Run[])
      .filter((r) => WORK_RUN_MODES.has(r.mode));
    const max = resolveConfig({ global: (repos.config.get()?.data ?? {}) as ConfigOverrides }).config.cluster
      .max_parallel_runs;
    // Design variant runs take no cluster slot, resumed or beside it (VM-2302); their node counts them.
    const work = isVariantRun(run) ? 0 : active.filter((r) => !isVariantRun(r)).length;
    if (work >= max) return `the cluster runs ${work} work runs (cluster.max_parallel_runs ${max})`;
    const node = run.node_id ? repos.nodes.get(run.node_id) : undefined;
    if (node) {
      const busy = active.filter((r) => r.node_id === node.id).length;
      if (busy >= node.capacity.max_runs) {
        return `node ${node.name} is at its run limit (capacity.max_runs ${node.capacity.max_runs})`;
      }
      // Controllers and chats take no run slot, but memory.
      const onNode = (['queued', 'starting', 'running'] as const).flatMap(
        (status) => repos.runs.list({ node_id: node.id, status }) as Run[],
      );
      const full = run.mode ? modeLimitRefusal(node, configModeOf(run.mode), onNode) : null;
      if (full) return `node ${node.name} is ${full}`;
      const project = repos.projects.get(run.project_id) as Project | undefined;
      if (run.resources && project) {
        const short = resourceShortfall(node, run.resources, onNode, this.liveMemory(node, this.config(project)));
        // More than the whole node may give (forced by the owner, or the node shrank): waiting frees nothing for it,
        // so it goes on once no other work run is there.
        const never = busy === 0 && resourceShortfall(node, run.resources, []) !== null;
        if (short && !never) return `node ${node.name}: ${short}`;
      }
    }
    return null;
  }

  /**
   * Ends a work run kept on a usage limit for good (VM-1677: no account could resume it in time): `limited` like a run
   * whose session was not kept — its tasks go back to the queue, what it pushed is merged, its node drops the worktree.
   */
  async endLimitKept(run: Run, reason: string, actor: string): Promise<Run> {
    const now = (this.opts.repos.runs.get(run.id) as Run | undefined) ?? run;
    if (now.status !== 'idle') return now;
    const ended = this.end(now, 'limited', reason, actor);
    this.dispatcher?.mergeEnded?.(ended);
    if (now.node_id) await this.dispatcher?.stop(now, reason).catch(() => false);
    return ended;
  }

  /**
   * Why a sleeping chat of the global controller cannot wake now, or null (VM-3181): its node has no room for another
   * session beside the chats that are awake there. The only chat awake always gets through: the owner can reach the
   * Controller on a node full of runs, and no chat waits for room it would never get.
   */
  private chatWakeRoom(run: Run): string | null {
    const { repos } = this.opts;
    const project = repos.projects.get(run.project_id) as Project | undefined;
    const node = run.node_id ? repos.nodes.get(run.node_id) : undefined;
    if (run.mode !== 'controller' || !project?.internal || !node || !run.resources) return null;
    const onNode = (['queued', 'starting', 'running'] as const)
      .flatMap((status) => repos.runs.list({ node_id: node.id, status }) as Run[])
      .filter((r) => r.id !== run.id);
    if (!onNode.some((r) => r.mode === 'controller' && r.project_id === project.id)) return null;
    const short = resourceShortfall(node, run.resources, onNode, this.liveMemory(node, this.config(project)));
    return short && `node ${node.name} has no room for another chat session: ${short}`;
  }

  /** Takes the messages held for a session out of its queue (they are delivered or put back by the caller). */
  private takeHeld(runId: string): HeldInput[] {
    const list = this.queuedInput.get(runId) ?? [];
    this.queuedInput.delete(runId);
    return list;
  }

  /**
   * Puts messages the session refused back in front of anything that came in meanwhile. The session may have ended
   * while its node was asked (VM-2631): its queue is gone then, nothing would take them, so they are dropped like the
   * others it never got.
   */
  private putBack(run: Run, list: readonly HeldInput[]): void {
    if (!list.length) return;
    const now = this.opts.repos.runs.get(run.id) as Run | undefined;
    if (now && ENDED_RUN_STATUSES.has(now.status)) return this.dropped(run, list, SESSION_ENDED, 'system');
    this.queuedInput.set(run.id, [...list, ...(this.queuedInput.get(run.id) ?? [])]);
  }

  /** Takes the held messages that go in as the session's next input; what follows a `/compact` stays (VM-2352). */
  private takeNextInput(run: Run): HeldInput[] {
    const list = this.takeHeld(run.id);
    const count = nextInputCount(
      run.provider,
      list.map((m) => m.text),
    );
    if (count < list.length) this.queuedInput.set(run.id, list.slice(count));
    return list.slice(0, count);
  }

  /** Resumes an idle session with the messages queued while it ran (task 450); a failure is logged, not thrown. */
  private async resumeQueued(run: Run): Promise<void> {
    const list = this.takeNextInput(run);
    if (!list.length) return;
    const text = joinQueued(list.map((m) => m.text));
    // Already published and stored when they came in (task 537): resume with what was stored.
    const stored: PreparedAttachments = { refs: [], node: list.flatMap((m) => m.attachments) };
    const turn = list.flatMap((m) => m.turn);
    this.wokenWith.set(run.id, list);
    await this.input(run, text, list.at(-1)!.actor, [], stored, viaMeta(list), undefined, turn).then(
      (into) => {
        // The wake-up failed on the node already: they wait again (VM-2477).
        if (this.isQueued(run.id, list[0]!.id)) return;
        // Not when it went to a fresh session (VM-959): that one's start recorded it.
        if (into.id === run.id && !ENDED_RUN_STATUSES.has(into.status)) {
          for (const m of list) this.turnGot(run, m.id, m.turn);
        }
        this.delivered(run, list);
      },
      (err: unknown) => {
        this.wokenWith.delete(run.id);
        // Still resumable: the messages stay queued for the next try (task VM-172).
        this.putBack(run, list);
        this.opts.log?.('resuming a session with queued messages failed', {
          run_id: run.id,
          error: err instanceof Error ? err.message : String(err),
        });
      },
    );
  }

  /** Ends a run with `status` and publishes `run.ended`. */
  end(run: Run, status: Run['status'], reason: string, actor: string): Run {
    this.opts.repos.runs.setStopRequest(run.id, null);
    // The resume found no conversation: the adapter's `resume_not_found` event, or only the failed exit's reason (an
    // answer on stderr the adapter never saw as an event; task VM-1771).
    const lost =
      this.resumeLost.delete(run.id) || (status === 'failed' && !!run.session_ref && NO_CONVERSATION.test(reason));
    const remembered = this.resumedWith.get(run.id);
    this.resumedWith.delete(run.id);
    this.wokenWith.delete(run.id);
    this.wakeRetry.delete(run.id);
    if (lost && status === 'failed' && (run.mode === 'controller' || run.mode === 'chat') && !run.takeover) {
      // What it was resumed with; after a master restart the in-memory record is gone, the activity log still has it.
      const pending = remembered ?? this.unansweredInput(run);
      if (pending) return this.continueLost(run, pending, actor);
    }
    // A work run killed for its memory limit starts again with more (task VM-322). What it was working on, before the
    // end puts it back to ready: the retry goes on with it (VM-2308).
    const workingOn = isOomFailure({ status, reason })
      ? claimIds(run).filter((id) => this.opts.repos.tasks.get(id)?.status === 'in_progress')
      : [];
    const { ended, oomPlan, released } = this.endRecord(run, status, reason, actor, workingOn);
    this.answers?.over(run.id);
    this.workerEvents?.over(run.id);
    if (oomPlan?.retry) {
      void this.startOomRetry(ended, oomPlan, workingOn, released).catch((err: unknown) =>
        this.opts.log?.('OOM retry could not be recorded', {
          run_id: run.id,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
    this.handOverGate(ended);
    // A run that never got past setup keeps the hint on the step that failed (task VM-54).
    this.opts.runLog?.record(run.id, {
      step: 'end',
      // A succeeded run during which a process was killed for memory warns (task VM-313).
      state:
        status === 'succeeded'
          ? reason?.includes(OOM_CHILD_NOTE)
            ? 'warn'
            : 'ok'
          : // A lost run is a failure like a failed one (VM-400): red, not a warning (VM-1238).
            status === 'failed' || status === 'lost'
            ? 'failed'
            : 'warn',
      detail: `${status}${reason ? `: ${reason}` : ''} (by ${actor})`,
      ...(status === 'failed' && ended.started_at ? { hint: null } : {}),
    });
    try {
      this.opts.afterEnd?.(ended);
    } catch (err) {
      this.opts.log?.('after-run work failed', {
        run_id: run.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return ended;
  }

  /**
   * A gate session that ended without succeeding (VM-657) hands the gate to the oldest other active test session of
   * the pass: its role changes, and a running one is told (steer); a queued one gets the gate prompt at dispatch.
   */
  private handOverGate(ended: Run): void {
    if (ended.mode !== 'test' || ended.test_role !== 'gate') return;
    const next = gateSuccessor(
      this.opts.repos.runs.list({ project_id: ended.project_id, mode: 'test' }) as Run[],
      ended,
    );
    if (!next) return;
    const updated = this.opts.repos.runs.update(next.id, { test_role: 'gate' } as never) as Run;
    this.opts.events?.publish({
      type: 'run.test_role',
      actor: 'system',
      project_id: ended.project_id,
      run_id: next.id,
      ...(next.node_id ? { node_id: next.node_id } : {}),
      summary: `${runLabel(next)} is the gate session now (gate session ${ended.id} ended ${ended.status})`,
      data: { test_role: 'gate', from_run: ended.id } as unknown as JsonObject,
    });
    if (updated.status !== 'running') return;
    void this.steer(updated, gateTakeoverMessage(ended), 'system').catch((err: unknown) =>
      this.opts.log?.('gate hand-over message not delivered', {
        run_id: next.id,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }

  /**
   * A controller or chat session whose resume found no conversation (task VM-252: the provider lost it, e.g. its
   * config dir was not kept): it ends as refreshed — the controller's summary is written as for Fresh context — and a
   * fresh session starts with the same message and attachments. Once: the fresh session starts without a resume, and a
   * failed start is reported (event `run.resume_lost`, run log), never retried. Taken-over work runs only fail.
   */
  /**
   * Why a sleeping session cannot wake where it slept (VM-959), or null: its node was removed, is unreachable,
   * draining or not connected; its account was removed, switched off, is at its limit or its login on that node was
   * refused. A cordoned node still resumes its own sessions (no new work, existing work continues), a drained one does
   * not: it stays empty until uncordoned (VM-2331).
   */
  wakeBlocker(run: Run): string | null {
    const { repos } = this.opts;
    // Removing a node or an account clears the run's reference to it (VM-2330); runs without a registered account
    // exist, so a removed one is stamped.
    if (!run.node_id) return 'its node was removed';
    if (!run.account_id && run.stamps?.account_removed) return `its account ${run.stamps.account_removed} was removed`;
    if (run.node_id) {
      const node = repos.nodes.get(run.node_id);
      if (!node) return 'its node was removed';
      if (node.status === 'unreachable' || node.status === 'draining') return `its node ${node.name} is ${node.status}`;
      if (node.status === 'cordoned' && node.cordon_reason === 'drain') return `its node ${node.name} is drained`;
      const connected = this.opts.connectedNodes?.();
      if (connected && !connected.some((n) => n.id === node.id)) return `its node ${node.name} is not connected`;
    }
    if (run.account_id && repos.accounts) {
      const account = repos.accounts.get(run.account_id);
      if (!account) return 'its account was removed';
      if (account.enabled === false) return `its account ${account.name} is switched off`;
      const limit = accountLimit(account, this.now());
      if (limit) return `${limit.reason}${limit.until ? ` until ${limit.until}` : ''}`;
      if (run.node_id && account.node_states[run.node_id]?.state === 'invalid') {
        return `the login of account ${account.name} on its node was refused`;
      }
    }
    return null;
  }

  /**
   * Wakes a sleeping session that cannot resume where it slept (VM-959): when a fresh session can start (another
   * node or account; checked first, so a session nothing can take stays asleep with a 409 `resume_blocked`), the old one
   * ends — a controller with its refresh summary, which the fresh controller session starts from — and the message goes
   * to the fresh one, published as `run.resume_lost` like a conversation the provider lost (VM-252).
   */
  private async wakeElsewhere(run: Run, blocker: string, pending: WakeMessage): Promise<Run> {
    const project = this.projectOf(run);
    const interactive =
      run.mode === 'controller'
        ? { mode: 'controller' as const, message: pending.text, ...(run.chat_id ? { chat: run.chat_id } : {}) }
        : {
            mode: 'chat' as const,
            message: pending.text,
            profile: { provider: run.provider, model: run.model, effort: run.effort as Effort },
          };
    try {
      await this.start(project, {}, pending.actor, { interactive, dryRun: true });
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw HttpError.conflict(
        `the session can't wake: ${blocker}, and a new session can't start (${why}); it stays asleep`,
        { reason: 'resume_blocked', blocker },
      );
    }
    let fresh: Promise<Run> | undefined;
    const ended = this.continueLost(
      run,
      pending,
      pending.actor,
      { why: `it slept and could not wake on its node: ${blocker}`, chat: `it slept and ${blocker}` },
      (started) => (fresh = started),
    );
    // The caller of an answer needs the session that has it (VM-3158).
    return pending.answer && fresh ? fresh : ended;
  }

  /**
   * Ends sleeping controller and chat sessions asleep longer than {@link SLEEP_EXPIRY_MS} (VM-959), like the node's
   * kept sessions: a controller writes its refresh summary first (the next controller session starts from it), a chat
   * merges what it pushed. Returns the ended runs.
   */
  async expireSleeping(): Promise<Run[]> {
    const { repos } = this.opts;
    const now = this.now();
    const out: Run[] = [];
    for (const run of repos.runs.list({ status: 'idle' }) as Run[]) {
      if (run.mode !== 'controller' && run.mode !== 'chat') continue;
      const idled = repos.events?.list({ run_id: run.id, types: ['run.idle'], limit: 1 })[0]?.ts;
      const since = idled ?? run.started_at ?? run.created_at;
      if (now - Date.parse(since) < SLEEP_EXPIRY_MS) continue;
      const why = `expired (asleep since ${since}; sleeping sessions end after ${SLEEP_EXPIRY_MS / 86_400_000} days)`;
      if (run.mode === 'controller') {
        try {
          this.opts.controllerRefreshSummary?.(run, why);
        } catch (err) {
          this.opts.log?.('controller refresh summary failed', {
            run_id: run.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      try {
        out.push(await this.stop(run, 'system', why));
      } catch (err) {
        this.opts.log?.('ending an expired sleeping session failed', {
          run_id: run.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return out;
  }

  /**
   * The owner's messages a session was resumed with and never answered, from the activity log (task VM-1771): the
   * `run.input` events since it last went to sleep (`run.idle`). Only asked when the resume found no conversation, so
   * no turn of that process answered them. Null when there are none.
   */
  private unansweredInput(run: Run): WakeMessage | null {
    const events = this.opts.repos.events;
    if (!events) return null;
    const slept = events.list({ run_id: run.id, types: ['run.idle'], limit: 1 })[0]?.ts;
    if (!slept) return null;
    const since = events
      .list({ run_id: run.id, types: ['run.input'], since: slept, limit: 50, order: 'asc' })
      .filter((e) => e.type === 'run.input' && typeof (e.data as { text?: unknown }).text === 'string');
    // Answers wait in their requests (VM-3158); only when nothing else was sent one of them opens the fresh session.
    // Requests from runs too, in their own store (VM-3159).
    const inputs = since.filter((e) => !answerOf(e.data as JsonObject) && !controllerEventOf(e.data as JsonObject));
    const alone = since.at(-1);
    if (!inputs.length && alone && !controllerEventOf(alone.data as JsonObject)) {
      const { text, ...meta } = alone.data as JsonObject & { text: string };
      const { chat_request_id, chat_request_kind, message_id } = meta;
      const answer = { chat_request_id, chat_request_kind, message_id } as JsonObject;
      return { text, actor: alone.actor, attachments: [], via: viaOf(meta), turn: [], answer };
    }
    if (!inputs.length) return null;
    const all = inputs.map((e) => (e.data as { text: string }).text).filter((t) => t.trim());
    if (!all.length) return null;
    // A `/compact` among them is not for the fresh session (VM-2352).
    const messages = all.filter((t) => !isCompactInput(run.provider, t));
    const texts = messages.length ? messages : all.slice(0, 1);
    const via = viaMeta(inputs.map((e) => ({ via: viaOf(e.data as JsonObject) })));
    const turn = inputs
      .map((e) => ({
        ...this.turnMessage((e.data as { text: string }).text, e.actor, [], { meta: e.data as JsonObject }),
        created_at: e.ts,
      }))
      .filter((t) => texts.includes(t.text));
    return { text: joinQueued(texts), actor: inputs.at(-1)!.actor, attachments: [], via: viaOf(via), turn };
  }

  private continueLost(
    run: Run,
    pending: WakeMessage,
    actor: string,
    cause: { why: string; chat: string } = {
      why: 'the provider lost the session',
      chat: 'the provider lost its conversation',
    },
    onStart?: (started: Promise<Run>) => void,
  ): Run {
    const why = cause.why;
    // Messages held while it resumed (VM-1297) go to the fresh session after the one it was resumed with, not dropped
    // with the old session (VM-252: nothing is lost).
    // A `/compact` among them is dropped (VM-2352): a fresh session has nothing to compact, and as the start of its
    // opening message the command would swallow the rest.
    const waiting = this.takeHeld(run.id);
    const [compacts, held] = [true, false].map((c) =>
      waiting.filter((m) => isCompactInput(run.provider, m.text) === c),
    ) as [HeldInput[], HeldInput[]];
    if (compacts.length) this.dropped(run, compacts, 'a fresh session has nothing to compact', 'system');
    if (held.length) {
      // An answer is never joined with the owner's texts (VM-3158): the fresh session opens with those, and the answer,
      // waiting in its request, goes into that turn.
      const first = pending.answer || isCompactInput(run.provider, pending.text) ? [] : [pending.text];
      pending = {
        actor: pending.answer ? held.at(-1)!.actor : pending.actor,
        text: joinQueued([...first, ...held.map((m) => m.text)]),
        attachments: [...(pending.answer ? [] : pending.attachments), ...heldAsMessageAttachments(held)],
        via: pending.via ?? viaOf(viaMeta(held)),
        turn: [...(first.length ? pending.turn : []), ...held.flatMap((m) => m.turn)],
      };
    }
    this.answers?.startMove(run.id);
    this.workerEvents?.startMove(run.id);
    const eventGoes = !!controllerEventOf(pending.answer);
    // The old session's context for the fresh one (task VM-1771): read before its refresh summary supersedes the
    // summary the session wrote itself.
    let preamble: string | null = null;
    try {
      preamble = this.opts.resumeBlock?.(run, cause.chat, pending.text) ?? null;
    } catch (err) {
      this.opts.log?.('resume block failed', {
        run_id: run.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (run.mode === 'controller') {
      try {
        this.opts.controllerRefreshSummary?.(run, why);
      } catch (err) {
        this.opts.log?.('controller refresh summary failed', {
          run_id: run.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    const ended = this.end(run, 'stopped', `refreshed (${why}; the message went to a new session)`, actor);
    if (run.status === 'idle') {
      // A sleeping session (VM-959): what it pushed is merged, its node drops the kept worktree (best effort).
      this.dispatcher?.mergeEnded?.(ended);
      if (run.node_id) void this.dispatcher?.stop(run, ended.reason ?? why).catch(() => false);
    }
    const project = this.projectOf(run);
    // Without a resume block a chat (which has no refresh summary) is still told what happened.
    preamble ??=
      run.mode === 'chat'
        ? `[VibeMachine] The previous chat session (run ${run.id}) could not be resumed: ${cause.chat}. ` +
          'This is a fresh session without its context; ask the owner for anything you need.'
        : null;
    const message = pending.text;
    // Its message has a new id since the old session is over (VM-3158).
    const opening = answerOf(pending.answer);
    const answerId = opening && this.answers?.messageId(opening.request_id);
    // The opening message is the owner's as sent; the chat marks it as resumed (`resumed_from`).
    const resumed = {
      ...(preamble ? { preamble } : {}),
      meta: {
        ...pending.answer,
        ...(answerId ? { message_id: answerId } : {}),
        resumed_from: run.id,
        resume_reason: why,
        ...viaMeta([pending]),
      } as JsonObject,
    };
    const publish = (summary: string, data: Record<string, unknown>) =>
      this.opts.events?.publish({
        type: 'run.resume_lost',
        actor: 'system',
        project_id: run.project_id,
        run_id: run.id,
        ...(run.node_id ? { node_id: run.node_id } : {}),
        summary,
        data: { mode: run.mode, ...data } as JsonObject,
      });
    const start =
      run.mode === 'controller'
        ? this.start(project, {}, pending.actor, {
            interactive: {
              mode: 'controller',
              message,
              turn: pending.turn,
              attachments: pending.attachments,
              ...resumed,
              ...(run.chat_id ? { chat: run.chat_id } : {}),
            },
          })
        : this.start(project, {}, pending.actor, {
            interactive: {
              mode: 'chat',
              message,
              attachments: pending.attachments,
              profile: { provider: run.provider, model: run.model, effort: run.effort as Effort },
              ...resumed,
            },
          });
    onStart?.(start);
    void start.then(
      (fresh) => {
        this.answers?.moved(run.id, fresh.id);
        this.workerEvents?.moved(run.id, eventGoes && !ENDED_RUN_STATUSES.has(fresh.status) ? fresh.id : null);
        if (held.length) this.delivered(run, held);
        publish(`${runLabel(run)}: ${why}; the message went to a new session ${fresh.id}`, {
          continued_in: fresh.id,
          reason: why,
        });
      },
      (err: unknown) => {
        const error = err instanceof Error ? err.message : String(err);
        this.answers?.moved(run.id, null);
        this.workerEvents?.moved(run.id, null);
        if (held.length) this.dropped(run, held, `a new session could not start: ${error}`, 'system');
        this.opts.runLog?.record(run.id, {
          step: 'end',
          state: 'failed',
          detail: `continuing in a new session failed: ${error}`,
        });
        publish(`${runLabel(run)}: ${why} and a new session could not start: ${error}`, {
          error,
          reason: why,
        });
      },
    );
    return ended;
  }

  /**
   * Whether and where a run that just ended is retried after an OOM kill (task VM-322); null when it is no OOM kill.
   * Every node is asked with the start's own checks (VM-2480): what is planned here can start.
   */
  private oomRetryPlan(run: Run, workingOn: readonly string[]): OomRetryPlan | null {
    if (!isOomFailure(run)) return null;
    try {
      const setting = this.config(this.projectOf(run)).resources.oom_retry;
      // Its own request is no longer held (VM-1274).
      const active = (nodeId: string) =>
        (['queued', 'starting', 'running'] as const)
          .flatMap((s) => this.opts.repos.runs.list({ node_id: nodeId, status: s }))
          .filter((r) => r.id !== run.id);
      const refusal = (nodeId: string, memoryMb: number): OomRetryRefusal | null => {
        try {
          const { project, body, opts } = this.oomRetryStart(run, nodeId, memoryMb, workingOn);
          this.checkStart(project, body, 'system', { ...opts, dryRun: true });
          return null;
        } catch (err) {
          return oomRetryRefusal(err);
        }
      };
      return planOomRetry(run, setting, this.opts.repos.nodes.list(), active, refusal);
    } catch (err) {
      this.opts.log?.('OOM retry not planned', {
        run_id: run.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /**
   * The task an OOM retry goes on with: the one the run was killed on (`workingOn`, its tasks in progress then; the
   * newest), else the first of its tasks a run of its mode can take. Never one it finished and merged on review
   * (VM-2022, VM-1603/1605), which stays test work (release and salvage skip those too, VM-1789), nor one it left
   * blocked or waiting (VM-2308). Undefined: the retry asks for its next task.
   */
  private oomRetryTask(run: Run, workingOn: readonly string[]): Task | undefined {
    const workable: readonly TaskStatus[] =
      run.mode === 'test' ? ['review'] : run.mode === 'merge' ? ['ready', 'review'] : ['ready'];
    const tasks = claimIds(run).flatMap((id) => {
      const t = this.opts.repos.tasks.get(id);
      return t && !Object.values(t.merged ?? {}).some((m) => m?.run_id === run.id) ? [t] : [];
    });
    return (
      // A design variant's task stays in progress while its other runs draw it.
      tasks.findLast((t) => workingOn.includes(t.id) && (t.status === 'in_progress' || workable.includes(t.status))) ??
      tasks.find((t) => workable.includes(t.status))
    );
  }

  /** The start of an OOM retry on a node: same mode and task, the raised limit. */
  private oomRetryStart(run: Run, nodeId: string, memoryMb: number, workingOn: readonly string[]) {
    const open = this.oomRetryTask(run, workingOn);
    // A design variant (the task its run was started for) is drawn again with the killed run's profile (VM-2302).
    const variant = this.variantOf(run);
    const body: RunStart = {
      // A research/design run recorded before VM-1839 is retried as the dev run that work runs in now (VM-1905).
      mode: configModeOf(run.mode as ScheduledMode),
      node: nodeId,
      ...(open ? { task: open.id } : {}),
    };
    const opts: StartOptions = {
      oomRetry: { of: run.id, memoryMb },
      ...(variant && open && open.id === run.task_ids[0]
        ? { variant: { ...variant, provider: run.provider, model: run.model, effort: run.effort as Effort } }
        : {}),
    };
    return { project: this.projectOf(run), body, opts };
  }

  /**
   * Starts the planned retry on the planned node; `run.oom_retry`. Refused after all (something changed since the
   * plan): the tasks the end released (`released`) count their attempt and `run.oom_retry_failed` corrects what
   * `run.ended` announced (the health item, the failure diagnosis; VM-2480).
   */
  private async startOomRetry(
    run: Run,
    plan: Extract<OomRetryPlan, { retry: true }>,
    workingOn: readonly string[],
    released: readonly string[],
  ): Promise<Run | null> {
    let retry: Run;
    try {
      const { project, body, opts } = this.oomRetryStart(run, plan.node.id, plan.newLimitMb, workingOn);
      retry = await this.start(project, body, 'system', opts);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.opts.log?.('OOM retry could not start', { run_id: run.id, error });
      const reason = `the start on ${plan.node.name} was refused: ${error}`;
      this.atomic(() => {
        countReleasedAttempts(
          { repos: this.opts.repos as ReleaseDeps['repos'], events: this.opts.events, now: this.now },
          released,
          run,
          reason,
        );
        this.opts.events?.publish({
          type: 'run.oom_retry_failed',
          actor: 'system',
          project_id: run.project_id,
          run_id: run.id,
          node_id: plan.node.id,
          summary: `${runLabel(run)} was killed for memory at ${plan.oldLimitMb} MB and not retried: ${reason}`,
          data: {
            run,
            oom_retry: { retry: false, reason, old_limit_mb: plan.oldLimitMb },
          } as unknown as JsonObject,
        });
      });
      return null;
    }
    this.opts.events?.publish({
      type: 'run.oom_retry',
      actor: 'system',
      project_id: run.project_id,
      run_id: run.id,
      node_id: plan.node.id,
      summary:
        `${runLabel(run)} was killed for memory at ${plan.oldLimitMb} MB: retried as ${retry.id} with ` +
        `${plan.newLimitMb} MB on ${plan.node.name}`,
      data: {
        run_id: run.id,
        retry_run_id: retry.id,
        old_limit_mb: plan.oldLimitMb,
        new_limit_mb: plan.newLimitMb,
        node: plan.node.name,
      },
    });
    this.opts.runLog?.record(retry.id, {
      step: 'queued',
      state: 'info',
      detail: `automatic retry of ${run.id} (killed for memory at ${plan.oldLimitMb} MB) with ${plan.newLimitMb} MB`,
    });
    return retry;
  }

  private endRecord(
    run: Run,
    status: Run['status'],
    reason: string,
    actor: string,
    /** The tasks in progress of a run killed for memory (see {@link end}). */
    workingOn: readonly string[],
  ): { ended: Run; oomPlan: OomRetryPlan | null; released: string[] } {
    // Messages the session never got (task VM-172): dropped with it.
    const held = this.queuedInput.get(run.id);
    this.queuedInput.delete(run.id);
    this.busy.delete(run.id);
    this.opts.repos.controllerTurnInputs?.clear(run.id);
    if (held?.length) this.dropped(run, held, SESSION_ENDED, 'system');
    return this.atomic(() => {
      const ended = this.opts.repos.runs.update(run.id, {
        status,
        reason,
        ended_at: new Date(this.now()).toISOString(),
      }) as Run;
      // Its tokens die with it on every path that ends it, also when its node is out of reach (VM-2008).
      if (this.opts.repos.apiTokens) revokeRunTokenRows(this.opts.repos.apiTokens, run.id);
      // Decided before its tasks are released, so a retried run's tasks keep their attempts (task VM-322).
      const oomPlan = this.oomRetryPlan(ended, workingOn);
      // Its tasks still in progress go back to ready (task VM-128): nothing else would give them out again.
      const released = releaseRunTasks(
        { repos: this.opts.repos as ReleaseDeps['repos'], events: this.opts.events, now: this.now },
        ended,
        reason,
        actor,
        // The limit, not the work, failed it: a retried run costs its tasks no attempt (task VM-322).
        oomPlan?.retry ? { countAttempts: false } : {},
      ).map((t) => t.id);
      // Its tasks in review whose work never reached the merge branch (lost/failed dev or merge run) too (VM-632).
      reopenUnmergedReview(
        { repos: this.opts.repos as ReleaseDeps['repos'], events: this.opts.events, now: this.now },
        ended,
        reason,
        actor,
      );
      this.opts.events?.publish({
        type: 'run.ended',
        actor,
        project_id: run.project_id,
        run_id: run.id,
        ...(run.node_id ? { node_id: run.node_id } : {}),
        summary: `run ${status}: ${reason}`,
        data: {
          run: ended,
          reason,
          ...(oomPlan
            ? {
                oom_retry: oomPlan.retry
                  ? {
                      retry: true,
                      node: oomPlan.node.name,
                      old_limit_mb: oomPlan.oldLimitMb,
                      new_limit_mb: oomPlan.newLimitMb,
                    }
                  : { retry: false, reason: oomPlan.reason, old_limit_mb: oomPlan.oldLimitMb },
              }
            : {}),
        } as unknown as JsonObject,
      });
      return { ended, oomPlan, released };
    });
  }

  /**
   * The provider of a run of `runMode` (VM-1906, owner 2026-12-14): the provider of the first serviceable account by
   * priority (`AccountService.providerFor`, VM-1728; the internal project's controller as the global controller, as
   * placement does); `claude` without an account service or accounts.
   */
  private accountProvider(project: Project, runMode: Run['mode']): Provider {
    const mode: AccountMode =
      project.internal && runMode === 'controller' ? 'global_controller' : configModeOf(runMode);
    return this.opts.accounts?.providerFor?.(project.id, mode) ?? 'claude';
  }

  /**
   * The run profile a dev run of `task` (else of `lane`) follows (VM-1911, `effectiveRunProfile`: the task's own, else
   * its lane's) with the provider it pins: the named account's provider, `provider:<p>`, else its model's provider.
   * An account name that no longer exists pins nothing but itself: the run waits for it.
   */
  private profileInput(task: Task | undefined, lane: Lane | undefined): ProfileInput | null {
    const profile = effectiveRunProfile(task ?? null, lane ?? null);
    if (!profile) return null;
    const own = !!task && effectiveRunProfile(task, null) !== null;
    const source = own ? ('task' as const) : ('lane' as const);
    const key = own ? task!.key : (lane?.key ?? '');
    const named = profile.account !== undefined ? runProfileProvider(profile.account) : null;
    const account = profile.account !== undefined && named === null ? profile.account : null;
    const accountProvider =
      account !== null ? (this.opts.repos.accounts?.list().find((a) => a.name === account)?.provider ?? null) : null;
    const provider = named ?? accountProvider ?? (profile.model ? modelProvider(profile.model) : null) ?? null;
    return { source, key, profile, provider, account };
  }

  /** Records why the task's run profile keeps it waiting (VM-1911); only a changed reason is written. */
  private noteRunWait(task: Task, reason: string): void {
    const current = this.opts.repos.tasks.get(task.id);
    if (!current || current.run_wait?.reason === reason) return;
    const updated = this.opts.repos.tasks.update(task.id, {
      run_wait: { reason: reason.slice(0, 1000), since: current.run_wait?.since ?? new Date(this.now()).toISOString() },
    });
    this.opts.events?.publish({
      type: 'task.updated',
      actor: 'system',
      project_id: task.project_id,
      task_id: task.id,
      summary: reason.slice(0, 300),
      data: { task: updated, action: 'run_wait' } as unknown as JsonObject,
    });
  }

  /** Node and account for a run by the placement engine (SPEC §8, task 91); 409 with the reason per node. */
  private place(
    project: Project,
    provider: Provider,
    nodeRef: string | undefined,
    wanted: WantedResources,
    nodeCaps = false,
    runtime: RunRuntime = 'docker',
    labels: { require: Record<string, string>; prefer: Record<string, string> } = { require: {}, prefer: {} },
    windowsTimeZone: string | null = null,
    /** The owner starts it anyway (task VM-177): the requests sum does not refuse; `overcommit` says what is short. */
    force = false,
    /** The run's mode, for the node settings `runtime.allowed_modes` and `max_runs_per_mode` (task VM-134). */
    runMode?: Run['mode'],
    /** Full machine access (task VM-36): only nodes with `runtime.allow_full_access`. */
    fullAccess = false,
    /** The devices the run's task requires (VM-2, VM-3129). */
    devices: DeviceWants = { labels: [], match: [] },
    /** GPUs the run asks for (task VM-271). */
    gpu: GpuRequest | null = null,
    /** A design variant's account names (VM-504): only those when they name accounts of the provider. */
    accountNames?: readonly string[],
    /** Nodes left out (VM-1813: a setup retry tries the nodes where its setup did not fail first). */
    avoid?: ReadonlySet<string>,
    /** A run profile's pinned account (VM-1911): only that account. */
    accountPin?: string,
    /** The run being moved (VM-1813): the test devices it holds are free for it. */
    forRun?: string,
  ): {
    node: Node;
    account: ReturnType<AccountService['select']>;
    explain: string[];
    resources: RunResources;
    overcommit: string | null;
    /** Why the account (VM-968): its priority or the candidates' scores; null without accounts. */
    accountReason: { reason: string; compared: boolean } | null;
  } {
    const { repos } = this.opts;
    const connected = new Set(
      (this.opts.connectedNodes?.() ?? repos.nodes.list().filter((n) => n.status === 'ready')).map((n) => n.id),
    );
    let nodes: Node[];
    if (nodeRef) {
      const node = repos.nodes.get(nodeRef) ?? repos.nodes.getByName(nodeRef);
      if (!node) throw HttpError.notFound('node not found');
      nodes = [node];
    } else {
      nodes = repos.nodes.list().sort((a, b) => a.name.localeCompare(b.name));
    }
    if (avoid?.size) nodes = nodes.filter((n) => !avoid.has(n.id));
    // Requests of the runs that hold resources on a node (SPEC §4.7.1).
    const activeCache = new Map<string, Run[]>();
    const active = (nodeId: string) => {
      let list = activeCache.get(nodeId);
      if (!list) {
        list = (['queued', 'starting', 'running'] as const).flatMap(
          (status) => repos.runs.list({ node_id: nodeId, status }) as Run[],
        );
        activeCache.set(nodeId, list);
      }
      return list;
    };
    // Locality: nodes that ran this project lately keep its mirrors and caches warm.
    const recentNodes = new Set(
      (repos.runs.list({ project_id: project.id, limit: 50 }) as Run[])
        .map((r) => r.node_id)
        .filter((id): id is string => !!id),
    );
    // Live memory (VM-973): the node's last heartbeat while fresh — per-run use and free RAM; idle sessions; how
    // active runs' memory counts (VM-1311: the project's placement.memory_* and the node's override).
    const projectConfig = this.config(project);
    const liveCache = new Map<string, LiveMemory>();
    const live = (node: Node): LiveMemory => {
      let view = liveCache.get(node.id);
      if (!view) {
        view = this.liveMemory(node, projectConfig);
        liveCache.set(node.id, view);
      }
      return view;
    };
    const accounts = this.opts.accounts;
    // The account choice's reason per node (VM-968), for the chosen node's run details.
    const accountReasons = new Map<string, { reason: string; compared: boolean }>();
    // Accounts per role (VM-503): the global controller's sessions have a list of their own.
    const accountMode: AccountMode | undefined = runMode
      ? project.internal && runMode === 'controller'
        ? 'global_controller'
        : configModeOf(runMode)
      : undefined;
    const accountQuery = (node: Node) => ({
      provider,
      projectId: project.id,
      nodeId: node.id,
      ...(accountMode ? { mode: accountMode } : {}),
      ...(accountNames?.length ? { names: accountNames } : {}),
      ...(accountPin !== undefined ? { pin: accountPin } : {}),
    });
    // Without the devices repository (tests without devices) a device requirement cannot be met anywhere.
    const holds = (id: string) => {
      const holder = repos.runs.get(id);
      return !!holder && !ENDED_RUN_STATUSES.has(holder.status);
    };
    // Test devices (VM-3120): one that cannot be had now refuses every node, an attached one all but its own. One asked
    // for by its properties (VM-3129) is picked per node, as `acquire` does for the chosen one.
    const testDevices = wantsDevices(devices) ? (repos.testDevices?.list() ?? []) : [];
    const hasFiles = this.opts.hasProjectFiles?.(project.id) ?? false;
    const deviceRefusal = (node: Node): string | null => {
      const own = repos.devices?.list(node.id) ?? [];
      const { short, picked, rest } = pickTestDevices(
        testDevices,
        devices.labels,
        project.id,
        forRun ?? null,
        holds,
        this.now(),
        { match: devices.match, nodeDevices: own, keepHeld: true },
      );
      if (short) return `device "${short.label}": ${short.why}`;
      const away = attachedElsewhere(picked, own);
      if (away) return away;
      const res = pickDevices(own, rest, project.id, null, holds);
      return 'short' in res ? `device "${res.short.label}": ${res.short.why}` : null;
    };
    const gpuRefusal = (node: Node): string | null => {
      if (!gpu) return null;
      const res = pickGpus(repos.devices?.list(node.id) ?? [], gpu, project.id, null, holds);
      return 'short' in res ? `gpu: ${res.short}` : null;
    };
    const attempt = (overcommit: boolean) =>
      placeRun({
        nodes,
        connected,
        runtime,
        require: labels.require,
        prefer: labels.prefer,
        active,
        ...(nodeCaps ? { countsTowardLimit: (r: Run) => WORK_RUN_MODES.has(r.mode) } : {}),
        resourceRefusal: (node, list) => resourceRefusal(node, wanted, list, overcommit, live(node)),
        fitShare: (node, list) => requestShare(node, resolveRunResources(node, wanted), list, live(node)),
        ...(gpu ? {} : { spareGpus: (node: Node) => spareGpus(repos.devices?.list(node.id) ?? []) }),
        ...(accounts
          ? {
              account: (node: Node) => {
                if (!accounts.choose) return accounts.select(accountQuery(node)) ?? null;
                const chosen = accounts.choose(accountQuery(node));
                if (chosen) accountReasons.set(node.id, { reason: chosen.reason, compared: chosen.compared });
                return chosen?.account ?? null;
              },
              ...(accounts.explain ? { accountWhy: (node: Node) => accounts.explain!(accountQuery(node)) } : {}),
            }
          : {}),
        recentNodes,
        provider,
        ...(windowsTimeZone ? { workWindows: { now: this.now(), timeZone: windowsTimeZone } } : {}),
        // A node whose heartbeat stopped (a starved agent) gets no new run (VM-1042).
        now: this.now(),
        ...(runMode ? { mode: configModeOf(runMode) } : {}),
        projectSlug: project.slug,
        ...(fullAccess ? { fullAccess } : {}),
        ...(wantsDevices(devices) || gpu
          ? { deviceRefusal: (node: Node) => deviceRefusal(node) ?? gpuRefusal(node) }
          : {}),
        mountRefusal: (node: Node) =>
          requiredMountRefusal(node, {
            projectId: project.id,
            projectSlug: project.slug,
            mode: configModeOf(runMode ?? 'dev') as NodeScopeTarget['mode'],
          }) ?? projectFilesRefusal(hasFiles, this.opts.nodeProtocol?.(node.id) ?? null),
      });
    const result = attempt(force);
    const explain = explainPlacement(result);
    if (result.chosen) {
      const { node } = result.chosen;
      const fitted = resolveRunResources(node, wanted);
      // How the memory fit was counted (VM-1311): in the run's resource notes (run log), in used mode only.
      const fitNote = memoryFitNote(node, fitted, active(node.id), live(node));
      const resources = fitNote ? { ...fitted, notes: [...(fitted.notes ?? []), fitNote] } : fitted;
      const overcommit = force ? resourceShortfall(node, resources, active(node.id), live(node)) : null;
      return {
        node,
        account: result.chosen.account,
        explain,
        resources,
        overcommit,
        accountReason: result.chosen.account ? (accountReasons.get(node.id) ?? null) : null,
      };
    }
    // Only the requests sum refused (task VM-177): the owner may start it anyway; the answer says so and what is short.
    const forced = force ? null : attempt(true).chosen;
    const shortfall = forced
      ? resourceShortfall(
          forced.node,
          resolveRunResources(forced.node, wanted),
          active(forced.node.id),
          live(forced.node),
        )
      : null;
    throw new HttpError(
      409,
      'conflict',
      explain.length ? `no node can take the run: ${explain.join('; ')}` : 'no nodes have joined this master',
      {
        reason: 'no_placement',
        nodes: explain,
        // A node could take it once memory or other resources are free (VM-3181).
        ...(forced || result.candidates.some((c) => c.refused?.startsWith('free RAM ')) ? { no_room: true } : {}),
        ...(forced && shortfall ? { forceable: true, force_node: forced.node.name, overcommit: shortfall } : {}),
      },
    );
  }
}

/**
 * The mode a run for one given task gets: merge tasks merge, tasks in review are verified, other ready work is dev —
 * research and design tasks too (VM-1839) — whatever the task's mode (VM-495: a test run cannot start a ready task,
 * VM-467).
 */
export function taskMode(task: Pick<Task, 'type' | 'status' | 'mode'>): ModeChoice<ScheduledMode> {
  if (task.type === 'merge') return { mode: 'merge', reason: 'merge task' };
  if (task.status === 'review') return { mode: 'test', reason: 'task in review' };
  return { mode: 'dev', reason: task.type === 'research' || task.type === 'design' ? `${task.type} task` : 'task' };
}

/** One line for the audit event of a control action. */
function describeControl(a: RunControlAction): string {
  switch (a.action) {
    case 'pause':
    case 'resume':
      return a.action === 'pause' ? 'paused' : 'resumed';
    case 'kill':
      return `${a.signal ?? 'TERM'} to ${a.group ? 'process group' : 'process'} ${a.pid}`;
    case 'stop_container':
      return `child container ${a.container} stopped`;
    case 'limits':
      return `limits → ${[
        a.cpus !== undefined ? cpusText(a.cpus) : null,
        a.memory_mb !== undefined ? `${a.memory_mb} MB` : null,
      ]
        .filter(Boolean)
        .join(', ')}`;
    case 'time_limit':
      return `time limit → ${a.max_run_minutes} min`;
    case 'sleep':
      return 'put to sleep';
  }
}

/** The steer of "Finish and stop" (VM-1713). */
export function finishRequestMessage(taskKey: string | null, by: string): string {
  const what = taskKey ? `finish ${taskKey}` : 'finish the task you are working on';
  return (
    `[VibeMachine] ${whoAsked(by)} asked you to stop after the current task: ${what} (tests, commit, push, ` +
    '`vibem task review` or a handoff), take no new task (`vibem next` answers `finish_requested`), write the run ' +
    'summary, then end the run.'
  );
}

/** The steer when "Finish and stop" is cancelled (VM-1713). */
export function finishCancelMessage(by: string): string {
  return `[VibeMachine] Carry on: ${whoAsked(by).toLowerCase()} cancelled the request to stop after the current task. Take tasks as usual.`;
}

/** `The owner`, `The project controller`, `The Controller`, `The master`, `Run …` (who of {@link stopActorText}). */
function whoAsked(by: string): string {
  if (by === 'the master') return 'The master';
  if (by === 'Controller') return 'The Controller';
  if (by === 'owner' || by === 'project controller') return `The ${by}`;
  return by.charAt(0).toUpperCase() + by.slice(1);
}

/** The steer of a work run past its context warning (VM-1679). */
export function contextWarnMessage(used: number, window: number | null, warn: number): string {
  const k = (n: number) => `${Math.round(n / 1000)}k`;
  return (
    `[VibeMachine] Context ${k(used)}${window ? ` of ${k(window)}` : ''} tokens (past the warning at ${k(warn)}): ` +
    'finish the current step, commit, push, update the handoffs of your tasks and end the run. Take no new task ' +
    '(`vibem next` answers `context_limit`); a fresh run continues from your handoff.'
  );
}

/** The steer message of a soft stop (VM-1656). */
export function softStopMessage(why: string): string {
  return (
    `[VibeMachine] Stop now (${why}): commit your work, write the handoffs of your tasks and the run summary, then ` +
    `end. The run is stopped hard in ${SOFT_STOP_MS / 60_000} minutes; what is committed by then is pushed.`
  );
}

/**
 * What a run placed before asked for (VM-1813: a setup retry placed again): automatic limits become automatic again
 * (the new node's per-run max), and the sibling services' share comes out of the requests (`services` adds it back).
 */
export function retryResources(r: RunResources): WantedResources {
  const auto = new Set(r.auto ?? []);
  const s = r.services;
  return {
    limits: {
      ...r.limits,
      cpus: auto.has('cpus') ? null : r.limits.cpus,
      memory_mb: auto.has('memory_mb') ? null : r.limits.memory_mb,
    },
    requests: s
      ? {
          ...r.requests,
          cpus: Math.max(0, r.requests.cpus - s.cpus),
          memory_mb: Math.max(0, r.requests.memory_mb - s.memory_mb),
          pids: Math.max(0, r.requests.pids - s.pids),
        }
      : r.requests,
    ...(s ? { services: s } : {}),
  };
}

/**
 * Why the controller cannot take a message now (VM-2018), or null: its session is queued or starting (409
 * `controller_starting`), or a fresh session was refused (409/503, e.g. no node can take it). Held and sent again.
 */
function unavailable(err: unknown): string | null {
  if (!(err instanceof HttpError) || (err.statusCode !== 409 && err.statusCode !== 503)) return null;
  return err.message.slice(0, 300);
}

/** A session that cannot run now because its node is full (VM-3181). */
function noRoom(message: string): HttpError {
  return HttpError.conflict(message, { reason: 'no_room', no_room: true });
}

/** Whether only missing room on the nodes refused a session: it can run once other sessions or runs are gone. */
function waitsForRoom(err: unknown): boolean {
  return err instanceof HttpError && (err.details as { no_room?: unknown } | undefined)?.no_room === true;
}

/** Whether a controller refused a message only because its session is queued or starting: it takes it soon (VM-2355). */
function controllerStarting(err: unknown): boolean {
  return (
    err instanceof HttpError && (err.details as { reason?: unknown } | undefined)?.reason === 'controller_starting'
  );
}
