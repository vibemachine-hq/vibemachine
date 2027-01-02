import { createHash } from 'node:crypto';
import {
  nodeSecretRefs,
  effectivePermissions,
  INTERACTIVE_IDLE_MINUTES,
  mcpServesProvider,
  pathInGlobs,
  MCP_COMMAND_TOOLS,
  dangerActive,
  resolveConfig,
  withFullAccess,
  FULL_ACCESS_NOTE,
  attachmentPathName,
  taskAttachmentDir,
  configModeOf,
  type ConfigOverrides,
  type JsonObject,
  type Node,
  type McpServer,
  type NodeAttachment,
  type NodeRunExitMessage,
  type NodeRunStepMessage,
  type NodeRunStartMessage,
  type NodeRunStatusMessage,
  type Redactor,
  type InboxItem,
  type Run,
  type RunResourcesUsed,
  type Project,
  type Repo,
  type Task,
  PUSH_FILE_LIMIT_BYTES,
  PUSH_REFUSED,
  runTimings,
  RUN_BACKGROUND_HOLD_MINUTES,
  RUN_LEFTOVER_GRACE_MINUTES,
  TEST_RUN_MAX_TASKS,
  FINISHED_ON_REQUEST_REASON,
  pinsOfKind,
  PROJECT_FILES_ENV,
  PROJECT_FILES_PATH,
  projectFilesSize,
  type RunProjectFiles,
} from '@vibem/shared';
import type {
  GitProvider,
  NodePreviousExit,
  RunControlAction,
  RunControlState,
  RunPushRepoResult,
  RunGitStatusRepo,
  RunSkill,
} from '@vibem/shared';
import { HttpError } from '../errors.js';
import { pushedAfterExit } from './git-status.js';
import type { TokenService } from '../auth/tokens.js';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { HealthItems, toolInstallKey } from '../inbox/health.js';
import { pushDenials, pushDeniedReason } from './push-denied.js';
import { NOTICE_LANE_PREFIX } from '../inbox/notice.js';
import type { NodeService } from '../nodes/index.js';
import { AUTO_LIMIT_UNKNOWN_NODE } from './resources.js';
import { applyNodeCeilings } from './node-ceilings.js';
import { runNodeMounts } from '../nodes/mounts.js';
import { MERGE_RULES_PROMPT, type MergeService, type TerminalPush } from './merge.js';
import { ALREADY_ACTIVE, ENDED_RUN_STATUSES, runLabel, type RunDispatcher, type RunService } from './service.js';
import { assembleContext, taskTerms, type AssembledContext, type ContextInput } from './context.js';
import { pipelineStepHarness } from '../pipelines/agent-prompt.js';
import {
  approvedDesigns,
  awaitingDesignReview,
  dependencySatisfied,
  TEST_DEPENDENCY_MET,
} from '../tasks/design-review.js';
import { recordDocChange } from '../tasks/document-review.js';
import { devGate } from '../tasks/review-gate.js';

import { stampHash } from './stamps.js';
import { givenName, sizeLabel } from './attachments.js';
import { controllerChatTag, lastRunSummary, runTag, summaryOnRun } from './summary.js';
import { effectiveHarness } from '../prompts/preview.js';
import { globalControllerChatLimit, globalControllerHarness } from './global-controller.js';
import { HARNESS_DEFAULTS } from '../prompts/harness.js';
import {
  kindOfType,
  outsideWritePaths,
  projectConfigOf,
  runSideRules as sideRulesOf,
  sideKindRules,
  sideRoutes,
} from './side-modes.js';
import { sessionMcpEnv } from '../mcp/catalog.js';
import { nodeInstallable, repoHostMcp, usableWithGit } from '../mcp/service.js';
import { entryRunInstalls } from '../tools/preinstall.js';
import type { SkillService } from '../skills/service.js';
import { repoGit, type ProjectGit } from '../git/providers.js';
import { parseCredential, REMOTE_CREDS_ENV, type RemoteCredential } from '../git/remote-creds.js';
import { RunGitCipher, type SecretVault } from '../secrets/vault.js';
import { dangerRepoPlan, type DangerRepoPlan } from './danger-repos.js';
import { hostAdminBlock } from './host-admin.js';
import type { RunLogService } from './run-log.js';
import { limitLine } from './limit-drift.js';
import { SALVAGE_WINDOW_MS } from './salvage.js';
import { deviceWants, type DeviceService, type DeviceWants, type RunDevice } from '../nodes/devices.js';
import { liveLayers, PermissionService } from '../auth/permissions.js';
import { permissionsSummary } from './permissions-summary.js';
import { READ_PROXY_PREFIX, type GitReadProxy } from '../git/read-proxy.js';
import { sweepStaleMemory } from '../memory/stale.js';
import {
  claimedByOtherTests,
  supersededMerge,
  testRunScope,
  unmergedDependency,
  unmergedReview,
} from '../tasks/test-scope.js';
import { afterRetriesReason } from './setup-retry.js';

/** `record` with every value mapped by `fn`. */
const mapValues = (record: Readonly<Record<string, string>>, fn: (v: string) => string): Record<string, string> =>
  Object.fromEntries(Object.entries(record).map(([k, v]) => [k, fn(v)]));

export interface NodeRunDispatcherOptions {
  repos: Pick<Repositories, 'runs' | 'projects' | 'repos' | 'config' | 'tasks' | 'accounts'> &
    Partial<
      Pick<
        Repositories,
        'inbox' | 'nodes' | 'mcpCatalog' | 'prompts' | 'memory' | 'lanes' | 'events' | 'integrations' | 'gitGrants'
      >
    >;
  /**
   * The task a run works on, like `vibem next` with the run's id (its own task first; TaskService.next), with the
   * answered inbox items linked to it (task 46). Without it only the run's own first task goes into the prompt.
   */
  nextTask?: (
    projectId: string,
    mode: 'dev' | 'test' | 'merge' | 'research' | 'design',
    runId: string,
  ) => { task: Task | null; answers: InboxItem[] };
  /**
   * Starts a merge run's task when the run is dispatched (task VM-195): the merge task the prompt names goes
   * `ready` → `in_progress`, held by the run, so `vibem task review` at the end works without a `task start` and the
   * scheduler does not hand the same task to another merge run. Returns the started task.
   */
  startTask?: (task: Task, run: Run) => Task;
  /** Post-run merge into `merge_to` (task 52); without it run branches stay unmerged. */
  merges?: Pick<MergeService, 'afterRun'> & Partial<Pick<MergeService, 'afterTerminal'>>;
  nodes: Pick<NodeService, 'startRun' | 'stopRun'> &
    Partial<Pick<NodeService, 'runControl' | 'runSteer' | 'runInput' | 'runPush' | 'runGitStatus' | 'connected'>>;
  /** The highest transcript seq stored for a run (a resumed session continues after it; task 360). */
  transcriptSeq?: (runId: string) => number;
  runs: Pick<RunService, 'end'> &
    Partial<
      Pick<RunService, 'idle' | 'stopRequested' | 'retrySetup' | 'outageStop' | 'serviceDown' | 'deliverPendingStop'>
    >;
  /** Seconds a work run works before a usage limit keeps its session (VM-1677; default {@link LIMIT_KEEP_AFTER_S}). */
  limitKeepAfterS?: number;
  tokens: Pick<TokenService, 'create' | 'revokeRunTokens'>;
  events?: EventBus;
  /** Run tokens handed to sessions are redacted from logs and transcripts. */
  redactor?: Redactor;
  /**
   * The master's read-only git proxy (task VM-237): a run of a provider without per-run tokens (Gitea regular mode)
   * gets a proxy read token for its provider repos, so it can fetch from inside its container; revoked at run end.
   */
  readProxy?: Pick<GitReadProxy, 'issue' | 'revoke'>;
  /** Git provider for run-scoped repo credentials (task 269); without scoped tokens runs clone anonymously. */
  git?: Pick<GitProvider, 'capabilities' | 'issueScopedToken' | 'revokeScopedTokens'> &
    Partial<Pick<GitProvider, 'gitCredential'>> & { readonly name?: string };
  /** Providers per project (decision 59, task 411); preferred over `git`. */
  gitFor?: Pick<ProjectGit, 'forProject' | 'forRepo'>;
  /** The run's system log (task VM-54): node steps (`run.step`) and the session start. */
  runLog?: Pick<RunLogService, 'record'>;
  /** Pins the SSH host keys of the run's SSH remotes before the node connects (task 323). */
  knownHosts?: { ensure(remotes: readonly string[]): Promise<void> };
  /** Host devices of the run's tasks (task 519): locked and passed into the container. */
  devices?: Pick<DeviceService, 'acquire' | 'release'> &
    Partial<Pick<DeviceService, 'acquireGpus' | 'testDeviceHosts' | 'testDeviceNote'>>;
  /** Skills of the run's mode (task 145): delivered by the node to the provider CLI. */
  skills?: Pick<SkillService, 'forRun'>;
  /** "MCP for agents" (VM-821): integration MCP servers a project's runs of a mode get, through the master's proxy. */
  integrationMcp?: { entries(projectId: string, mode: Run['mode']): McpServer[] };
  /**
   * The files attached to the run's task (task VM-150), within the config `attachments` limits: saved by the node
   * under `attachments/task-<KEY>/` and named in the prompt; images also go to the CLI as image input.
   */
  taskFiles?: (task: Task) => Promise<TaskFiles>;
  /** The project's files (SPEC §17.46): what the node must have, and the names at the top for the prompt. */
  projectFiles?: {
    forRun(projectId: string): RunProjectFiles | null;
    top(projectId: string, limit: number): { name: string; dir: boolean; size: number }[];
  };
  log?: (msg: string, data?: Record<string, unknown>) => void;
  /** The master's own run image (`VIBEM_RUN_IMAGE`, task VM-298): `run.start.master_image` of Docker runs. */
  masterRunImage?: string;
  /** Vault for the danger session's repo credentials (task VM-548); without it they are cloned anonymously. */
  vault?: Pick<SecretVault, 'reveal'> & Partial<Pick<SecretVault, 'runGit'>>;
  now?: () => number;
}

/** Run modes that are long-lived interactive sessions (task 360). */
export const INTERACTIVE_MODES: ReadonlySet<string> = new Set(['controller', 'chat']);

/**
 * Minutes without a message before an interactive session sleeps (goes idle; task VM-957): the mode's
 * `sessions.auto_sleep_minutes` for controller and chat sessions (0 = never: the node's longest), the fixed default for
 * a work run the owner took over.
 */
export function sleepAfterMinutes(
  run: Pick<Run, 'mode'>,
  config: { sessions: { auto_sleep_minutes: { controller: number; chat: number } } },
): number {
  if (run.mode !== 'controller' && run.mode !== 'chat') return INTERACTIVE_IDLE_MINUTES;
  return config.sessions.auto_sleep_minutes[run.mode] || 7 * 24 * 60;
}

/** Controller and chat sessions, and work runs the owner took over (task 81), are interactive. */
/** The reason of a work run kept on a usage limit (VM-1677); {@link isLimitKept} reads such runs. */
export function limitKeptReason(run: Pick<Run, 'provider'>, why: string): string {
  const limit = why.replace(/\s+/g, ' ').trim().slice(0, 1500);
  return (
    `${LIMIT_KEPT_PREFIX}${limit ? ` (${limit})` : ''} — the session is kept and resumes after the reset or on ` +
    `another ${run.provider} account`
  );
}

/** The reason prefix of a work run kept on a usage limit (VM-1677). */
export const LIMIT_KEPT_PREFIX = 'usage limit';

/**
 * A work run that hit a usage limit after working this long keeps its session on its node (VM-1677): earlier ends are
 * quick ends (VM-1655) whose new run loses little; later ones would re-read the task and redo the work.
 */
export const LIMIT_KEEP_AFTER_S = 300;

/** The end reason of a work run that ended itself after its context warning (VM-1679). */
export const CONTEXT_LIMIT_REASON = 'context limit';

export function isInteractive(run: Pick<Run, 'mode' | 'takeover'>): boolean {
  return INTERACTIVE_MODES.has(run.mode) || run.takeover === true;
}

/** Token labels of a project's machine account for runs (task 238): read-only for the container, push for the node. */
/**
 * A run's git token names (task 505): one pair per run, so overlapping runs of one project (chats, lanes, a controller)
 * never replace or revoke each other's tokens — the provider replaces a token of the same principal + name.
 */
export const runGitTokenNames = (runId: string) => {
  const read = `vibem-run-${runId.toLowerCase()}`;
  return { read, push: `${read}-push` };
};

/**
 * Runs on nodes (task 268, part 2 of 42): `run.start` with everything the node needs except secrets; the node's
 * `run.status` (container up → `running`) and `run.exit` (→ the run's final status) reports; `run.stop`. The session
 * env (run token, account credential, vault secrets) is delivered by `secrets.request` (see {@link sessionEnv}).
 */
/** How long a revoked run's tokens stay registered with the redactor (VM-688): late lines are still redacted. */
export const SECRET_RETIRE_MS = 60 * 60_000;

const standaloneCipher = new RunGitCipher();

/** The higher of two measurements; one that was not taken does not count. */
const highest = (a: number | null | undefined, b: number | null | undefined) =>
  a === null || a === undefined ? b : b === null || b === undefined ? a : Math.max(a, b);

/**
 * What a run used, with the part that ended now. A session of several parts (idle → resumed, a usage limit, a take-over)
 * reports each one on its own exit, measured from zero: the run keeps its highest peaks and any OOM (VM-974, work runs
 * VM-2436). Taken as maximum, a repeated report changes nothing.
 */
function usedSoFar(run: Run, msg: NodeRunExitMessage): RunResourcesUsed {
  const prev = run.resources_used;
  const pids_peak = highest(prev?.pids_peak, msg.pids_peak);
  const pids_limit = msg.pids_limit ?? prev?.pids_limit ?? msg.pids_limit;
  const pids_refused = highest(prev?.pids_refused, msg.pids_refused) ?? undefined;
  return {
    peak_memory_mb: highest(prev?.peak_memory_mb, msg.peak_memory_mb) ?? null,
    limit_mb: msg.limit_mb ?? run.resources?.limits.memory_mb ?? null,
    oom: msg.oom || (prev?.oom ?? false),
    // Processes/threads (VM-758): nodes before it send none.
    ...(pids_peak !== undefined ? { pids_peak } : {}),
    ...(pids_limit !== undefined ? { pids_limit } : {}),
    ...(pids_refused !== undefined ? { pids_refused } : {}),
  };
}

export class NodeRunDispatcher implements RunDispatcher {
  /** The changed paths of the last `run.exit` per run (task VM-170), taken by {@link takeChangedPaths}. */
  private readonly exitPaths = new Map<string, Record<string, string[]>>();

  /** The paths a run changed per repo (its node's `run.exit`), once; undefined when unknown. */
  takeChangedPaths(runId: string): Record<string, string[]> | undefined {
    const paths = this.exitPaths.get(runId);
    this.exitPaths.delete(runId);
    return paths;
  }

  private readonly now: () => number;
  /** Only the provider env is sealed for restart. Proxy grants are stored separately as hashes. */
  private readonly gitCipher: RunGitCipher;
  /** Git credentials per active run, dropped at the run's end. */
  private readonly gitEnv = new Map<string, Record<string, string>>();
  /** Machine-account principal (project slug) per run that got git tokens, for revocation at the run's end. */
  private readonly gitPrincipal = new Map<string, string>();
  /** The danger session's extra repos per run (task VM-548), from its payload until its credentials are issued. */
  private readonly dangerPlans = new Map<string, DangerRepoPlan>();
  /** Projects whose machine accounts issued tokens for a danger session's extra repos: revoked when it ends. */
  private readonly dangerPrincipals = new Map<string, { projectId: string; slug: string }[]>();
  /** Git provider token calls per principal, in order: a run's revocation never races the next run's issue. */
  private readonly gitQueue = new Map<string, Promise<unknown>>();
  /** Secrets each run, script or terminal registered with the redactor (VM-688), until they are retired. */
  private readonly ownSecrets = new Map<string, string[]>();
  /** Revoked owners' secrets, oldest first, removed from the redactor after {@link SECRET_RETIRE_MS}. */
  private readonly retiring: { at: number; values: string[] }[] = [];

  constructor(private readonly opts: NodeRunDispatcherOptions) {
    this.now = opts.now ?? Date.now;
    // The master supplies its stable vault key. Standalone dispatchers without a vault share a process-only key.
    this.gitCipher = opts.vault?.runGit ?? standaloneCipher;
    for (const row of opts.repos.gitGrants?.recover() ?? []) {
      const value = this.gitCipher.open(row.run_id, row.value_enc);
      if (value === undefined) {
        opts.log?.('could not decrypt run git credentials', { run_id: row.run_id });
        continue;
      }
      const { env, extra } = JSON.parse(value) as {
        env: Record<string, string>;
        extra?: { projectId: string; slug: string }[];
      };
      this.gitEnv.set(row.run_id, env);
      if (extra) this.dangerPrincipals.set(row.run_id, extra);
      for (const secret of [env.VIBEM_GIT_TOKEN, env.VIBEM_GIT_PUSH_TOKEN]) {
        if (secret) this.addOwnSecret(runGitTokenNames(row.run_id).read, secret);
      }
      for (const cred of JSON.parse(env[REMOTE_CREDS_ENV] ?? '[]') as RemoteCredential[]) {
        this.addOwnSecret(row.run_id, cred.password);
      }
    }
  }
  /** The git provider of a project (task 411). */
  private git(projectId: string): NodeRunDispatcherOptions['git'] {
    return this.opts.gitFor?.forProject(projectId) ?? this.opts.git;
  }

  async start(
    run: Run,
    opts: { message?: string; attachments?: NodeAttachment[]; message_id?: string } = {},
  ): Promise<void> {
    if (!run.node_id) throw new Error('the run has no node');
    const { payload, context, task } = this.payload(run);
    // Who the session commits as (task VM-1337): in the run's system log, so a commit's author can be traced.
    if (payload.git_identity) {
      const who = payload.git_identity;
      this.opts.runLog?.record(run.id, {
        step: 'dispatch',
        state: 'info',
        detail: `commits as ${who.name} <${who.email}>`,
      });
    }
    // The task's files (task VM-150): into the workspace, named before an interactive first message.
    const files = task && this.opts.taskFiles ? await this.loadTaskFiles(run, task) : null;
    if (task && files && (files.files.length || files.skipped)) {
      payload.prompt = `${payload.prompt.trimEnd()}\n\n${taskFilesNote(task.key, files)}\n`;
      if (files.files.length) payload.attachments = taskFileAttachments(task.key, files.files);
    }
    // Its test devices (VM-3120): the address and what the owner says must not be touched.
    const deviceNote = this.opts.devices?.testDeviceNote?.(this.deviceWants(run).labels, run.id);
    if (deviceNote) payload.prompt = `${payload.prompt.trimEnd()}\n\n${deviceNote}\n`;
    // The project's files (VM-3075) are at a fixed path in every run; the node fetches what it lacks first.
    const shared = this.opts.projectFiles?.forRun(run.project_id);
    if (shared) {
      payload.project_files = shared;
      const top = this.opts.projectFiles!.top(run.project_id, PROJECT_FILES_NAMED + 1);
      payload.prompt = `${payload.prompt.trimEnd()}\n\n${projectFilesNote(shared, top)}\n`;
    }
    // An interactive session's first user message follows the assembled context (task 360).
    if (opts.message) payload.prompt = `${payload.prompt.trimEnd()}\n\n${opts.message}\n`;
    if (opts.message_id) payload.prompt_id = opts.message_id;
    // Its attachments (task 537) are saved into the workspace by the node; images go to the CLI as image input.
    if (opts.attachments?.length) payload.attachments = [...(payload.attachments ?? []), ...opts.attachments];
    // The prompt as sent, with the run's own id masked so runs of one prompt share the hash (SPEC §17.7);
    // prompt-builder blocks and options join with task 142.
    const promptHash = stampHash(payload.prompt.replaceAll(run.id, '{run}'));
    // The time limit as configured now is the run's (task VM-171): later config changes apply to the next runs.
    // The run's permissions are fixed at its start (task VM-900): a later permissions change applies to the next runs.
    const permissions =
      this.opts.repos.runs.get(run.id)?.stamps.permissions ??
      new PermissionService(this.opts.repos, this.now).snapshotFor(run.id, new Date(this.now()).toISOString());
    // Only a run still queued starts (task VM-1276): a stop, budget stop or archive while the task files loaded
    // ended it (its tasks released); writing 'starting' over that would bring it back to life on its node.
    const starting = this.opts.repos.runs.updateIfStatus(run.id, ['queued'], {
      status: 'starting',
      stamps: {
        prompt_hash: promptHash,
        max_run_minutes: payload.max_run_minutes,
        ...(permissions ? { permissions } : {}),
      },
    });
    if (!starting) {
      this.opts.log?.('run ended before its dispatch: not sent to its node', {
        run_id: run.id,
        status: this.opts.repos.runs.get(run.id)?.status ?? 'gone',
      });
      return;
    }
    // What went into the prompt (task 46): sections with token estimates and the ids of included/dropped items.
    this.opts.events?.publish({
      type: 'run.context',
      actor: 'system',
      project_id: run.project_id,
      run_id: run.id,
      summary: `prompt assembled: ~${context.tokens} tokens (${context.sections.map((s) => s.name).join(', ')})`,
      data: {
        tokens: context.tokens,
        prompt_hash: promptHash,
        sections: context.sections,
        dropped: context.dropped,
      } as unknown as JsonObject,
    });
    this.attachDevices(run, payload);
    const caps = this.nodeCeilings(run, payload);
    // The GPUs the run got (task VM-273), after the node's ceiling: stamped for the run page.
    const gpus = (payload.devices ?? []).flatMap((d) =>
      d.kind === 'gpu' && d.gpu ? [{ label: d.label, vendor: d.gpu.vendor, index: d.gpu.index, path: d.path }] : [],
    );
    if (gpus.length) this.opts.repos.runs.update(run.id, { stamps: { gpus } });
    if (payload.full_access) {
      // Every full-access run is audited (decision 67, task VM-36) and says what it gets in its system log.
      const sudo = payload.runtime === 'host' && !payload.as_root;
      this.opts.events?.publish({
        type: 'run.full_access',
        actor: 'system',
        project_id: run.project_id,
        run_id: run.id,
        node_id: run.node_id,
        summary:
          `run ${run.id} starts with FULL MACHINE ACCESS on its node ` +
          `(${run.runtime}${payload.as_root ? ', root' : ''}${sudo ? ', passwordless sudo' : ''})`,
        data: { runtime: run.runtime, as_root: payload.as_root, sudo },
      });
      this.opts.runLog?.record(run.id, {
        step: 'placement',
        state: 'warn',
        detail: `full machine access: ${FULL_ACCESS_NOTE[run.runtime]}`,
      });
    }
    if (caps.length) {
      // What the node's settings capped (task VM-134): on the run (stamps) and in its system log, never silent.
      this.opts.repos.runs.update(run.id, { stamps: { node_caps: caps } });
      this.opts.runLog?.record(run.id, {
        step: 'placement',
        state: 'warn',
        detail: `node settings: ${caps.join('; ')}`,
      });
    }
    const mounts = this.nodeMounts(run, payload);
    if (mounts.node_mounts || mounts.node_env) {
      // The node's automatic mounts and env (task VM-135): stamped (paths, mode, env names) and in the system log.
      this.opts.repos.runs.update(run.id, { stamps: mounts });
      this.opts.runLog?.record(run.id, {
        step: 'placement',
        state: 'ok',
        detail: [
          mounts.node_mounts?.length
            ? `node mounts: ${mounts.node_mounts.map((m) => `${m.source} → ${m.target} (${m.mode})`).join(', ')}`
            : null,
          mounts.node_env?.length ? `node env: ${mounts.node_env.join(', ')}` : null,
        ]
          .filter(Boolean)
          .join('; '),
      });
    }
    await this.startOnNode(run, run.node_id, payload);
  }

  /**
   * The node's automatic mounts and plain env matching the run's project and mode (task VM-135) onto the start
   * message; returns the stamp. Secret-backed env comes with the session secrets.
   */
  private nodeMounts(
    run: Run,
    payload: NodeRunStartMessage['run'],
  ): { node_mounts?: { source: string; target: string; mode: 'ro' | 'rw' }[]; node_env?: string[] } {
    const node = run.node_id ? this.opts.repos.nodes?.get(run.node_id) : undefined;
    if (!node) return {};
    const project = this.opts.repos.projects.get(run.project_id);
    const m = runNodeMounts(node, {
      projectId: run.project_id,
      projectSlug: project?.slug,
      mode: configModeOf(run.mode),
    });
    if (m.node_mounts) payload.node_mounts = m.node_mounts;
    if (m.node_env) payload.node_env = m.node_env;
    return m.stamp;
  }

  /** The node's settings as a ceiling on the start message (task VM-134); the notes of what was capped. */
  private nodeCeilings(run: Run, payload: NodeRunStartMessage['run']): string[] {
    const node = run.node_id ? this.opts.repos.nodes?.get(run.node_id) : undefined;
    return node ? applyNodeCeilings(node, payload) : [];
  }

  /** The task's files; a failure is logged and the run starts without them (the prompt names `vibem task files`). */
  private async loadTaskFiles(run: Run, task: Task): Promise<TaskFiles> {
    try {
      return await this.opts.taskFiles!(task);
    } catch (err) {
      this.opts.log?.('loading the task files for a run failed', {
        run_id: run.id,
        task: task.key,
        error: err instanceof Error ? err.message : String(err),
      });
      return { files: [], skipped: 0 };
    }
  }

  /** The devices the run's tasks require (`requirements.devices` labels, task 519; `requirements.test_devices`, VM-3129) and its GPUs (VM-271), locked for it. */
  private attachDevices(run: Run, payload: NodeRunStartMessage['run']): void {
    try {
      const devices = this.lockDevices(run);
      if (devices.length) payload.devices = devices;
      // The run's test devices (VM-3120) are reachable under an allow list too.
      const hosts = this.opts.devices?.testDeviceHosts?.(run.id) ?? [];
      if (hosts.length && payload.network.policy === 'allowlist') {
        payload.network.allow = [...new Set([...payload.network.allow, ...hosts])];
      }
    } catch (err) {
      // The devices were locked and the GPU was taken: nothing starts, so nothing stays locked (VM-2446).
      this.opts.devices?.release(run.id);
      throw err;
    }
  }

  private deviceWants(run: Run): DeviceWants {
    return deviceWants(...(run.task_ids ?? []).map((id) => this.opts.repos.tasks.get(id)));
  }

  private lockDevices(run: Run): RunDevice[] {
    if (!this.opts.devices || !run.node_id) return [];
    const { labels, match } = this.deviceWants(run);
    const devices = this.opts.devices.acquire(run.id, run.node_id, labels, run.project_id, match);
    // GPUs the run asked for (task VM-271): chosen and locked (exclusive) or counted (shared) on its node.
    const gpus = this.opts.devices.acquireGpus?.(run.id, run.node_id, run.resources?.gpu, run.project_id) ?? [];
    return [...devices, ...gpus];
  }

  /** Whether the node's channel is up now (VM-2014); unknown (no NodeService) counts as not connected. */
  nodeConnected(nodeId: string): boolean {
    return this.opts.nodes.connected?.(nodeId) ?? false;
  }

  /**
   * False = the node says it has no such session; rejects when it gave no answer (not connected, a timeout; VM-2288).
   * `salvage`: the run was given up already, the node saves its work like a lost run's (VM-2283).
   */
  async stop(run: Run, reason: string, kill = false, salvage = false): Promise<boolean> {
    if (!run.node_id) return false;
    return this.opts.nodes.stopRun(run.node_id, run.id, reason, kill, ...(salvage ? [false, true] : []));
  }

  /**
   * Takeover (SPEC §6.6, task 81): interrupts the run on its node but keeps the session — the node reports it `idle`
   * with its worktree kept, and the owner's messages resume the provider session interactively. Rejects (409) when
   * the node is not reachable or too old.
   */
  async takeover(run: Run, reason: string): Promise<void> {
    if (!run.node_id) throw HttpError.conflict(`run ${run.id} has no node`);
    const ok = await this.opts.nodes.stopRun(run.node_id, run.id, reason, false, true);
    if (!ok) throw HttpError.conflict(`run ${run.id} is not active on its node`, { reason: 'not_running' });
  }

  /** A user message into the run's running interactive session (task 360). */
  input(run: Run, text: string, attachments?: NodeAttachment[], messageId?: string): Promise<void> {
    if (!run.node_id) throw HttpError.conflict(`run ${run.id} has no node`);
    if (!this.opts.nodes.runInput) throw new HttpError(503, 'unavailable', 'this master cannot reach sessions');
    return this.opts.nodes.runInput(run.node_id, run.id, text, attachments, messageId);
  }

  /**
   * Resumes an idle interactive run on its node (task 360): `run.start` with the provider session id, the message as
   * the prompt and the transcript seq to continue after; the node reuses the kept session dir and branch.
   */
  async resume(
    run: Run,
    text: string,
    attachments?: NodeAttachment[],
    /** The node-login account whose CLI state holds the session, when it moves to `run.account_id` (VM-1677). */
    fromAccount?: { id: string; name: string },
    messageId?: string,
  ): Promise<void> {
    if (!run.node_id) throw HttpError.conflict(`run ${run.id} has no node`);
    if (!run.session_ref) throw HttpError.conflict(`run ${run.id} has no provider session to resume`);
    const { payload } = this.payload(run);
    payload.prompt = text;
    if (messageId) payload.prompt_id = messageId;
    if (attachments?.length) payload.attachments = attachments;
    payload.resume_session = run.session_ref;
    // The run's time limit, not today's config (VM-1804, the runDeadline rule): the owner's live change, else the limit
    // fixed at start (VM-171).
    const limit = run.control?.max_run_minutes ?? run.stamps?.max_run_minutes;
    if (payload.max_run_minutes !== null && typeof limit === 'number') {
      payload.max_run_minutes = limit;
      const warn = warnBefore({ max_run_minutes: limit });
      if (warn) payload.warn_before_minutes = warn;
      else delete payload.warn_before_minutes;
    }
    if (fromAccount && fromAccount.id !== run.account_id) payload.resume_from_account = fromAccount;
    delete payload.context;
    const after = this.opts.transcriptSeq?.(run.id) ?? 0;
    if (after > 0) payload.transcript_after = after;
    this.attachDevices(run, payload);
    this.nodeCeilings(run, payload);
    this.nodeMounts(run, payload);
    const files = this.opts.projectFiles?.forRun(run.project_id);
    if (files) payload.project_files = files;
    await this.startOnNode(run, run.node_id, payload);
  }

  /** Git credentials, known hosts and `run.start` on the node (a fresh start or a resume). */
  private async startOnNode(run: Run, nodeId: string, payload: NodeRunStartMessage['run']): Promise<void> {
    try {
      await this.issueGitCredentials(run, payload);
      await this.opts.knownHosts?.ensure(payload.repos.map((r) => r.remote)).catch(() => undefined);
      await this.opts.nodes.startRun(nodeId, payload);
    } catch (err) {
      // The start failed (VM-688): its git credentials go and its tokens are revoked, or they stayed for good.
      this.endGit(run.id);
      // So do its devices (VM-2446): a kept session sleeps on without them. Not when the node runs it after all.
      const active = ALREADY_ACTIVE.test(err instanceof Error ? err.message : String(err));
      if (!active && this.opts.repos.runs.get(run.id)?.status !== 'running') this.opts.devices?.release(run.id);
      throw err;
    }
  }

  /** A steer message on the run's node (task 316). */
  steer(run: Run, text: string, by: string, attachments?: NodeAttachment[]): Promise<void> {
    if (!run.node_id) throw HttpError.conflict(`run ${run.id} has no node`);
    if (!this.opts.nodes.runSteer) throw new HttpError(503, 'unavailable', 'this master cannot steer runs');
    return this.opts.nodes.runSteer(run.node_id, run.id, text, by, attachments);
  }

  /** Manual control on the run's node (task 184); node errors become 409s with the node's message. */
  control(run: Run, action: RunControlAction): Promise<RunControlState> {
    if (!run.node_id) throw HttpError.conflict(`run ${run.id} has no node`);
    if (!this.opts.nodes.runControl) throw new HttpError(503, 'unavailable', 'this master cannot control runs');
    return this.opts.nodes.runControl(run.node_id, run.id, action);
  }

  /** Push on demand on the run's node (task VM-154); per-repo results. */
  async push(run: Run): Promise<RunPushRepoResult[]> {
    if (!run.node_id) throw HttpError.conflict(`run ${run.id} has no node`);
    if (!this.opts.nodes.runPush) throw new HttpError(503, 'unavailable', 'this master cannot push runs on demand');
    const results = await this.opts.nodes.runPush(run.node_id, run.id);
    this.pushRefused(
      run,
      run.node_id,
      results.flatMap((r) => (r.error ? [`${r.repo}: ${r.error}`] : [])),
    );
    return results;
  }

  /** The run branch's local commits on the run's node (task VM-944); node errors become 409s. */
  gitStatus(run: Run): Promise<RunGitStatusRepo[]> {
    if (!run.node_id) throw HttpError.conflict(`run ${run.id} has no node`);
    if (!this.opts.nodes.runGitStatus) {
      throw new HttpError(503, 'unavailable', 'this master cannot read run branches while they run');
    }
    return this.opts.nodes.runGitStatus(run.node_id, run.id);
  }

  /**
   * The node refused to push a run branch whose new commits add a huge file or a core dump (task VM-675), or files in
   * Git LFS whose contents it could not bring to the remote (VM-2410): one inbox
   * item per run for the owner, and a note on the handoff of each of the run's tasks naming the file and the commit.
   * The branch stays on the node; nothing of that repo is merged.
   */
  private pushRefused(run: Run, nodeId: string, errors: readonly string[]): void {
    const refused = errors.filter((e) => e.includes(PUSH_REFUSED));
    const inbox = this.opts.repos.inbox;
    if (refused.length === 0 || !inbox) return;
    const node = this.opts.repos.nodes?.get(nodeId)?.name ?? nodeId;
    const lines = refused.map((e) => `- ${e.slice(0, 1500)}`).join('\n');
    const lfs = refused.every((e) => e.includes('(Git LFS)'));
    const { item, created } = new HealthItems({ repos: { inbox }, events: this.opts.events }).raise({
      key: `push-refused:${run.id}`,
      project_id: run.project_id,
      run_id: run.id,
      node_id: nodeId,
      urgency: 'normal',
      oneShot: true,
      title: lfs
        ? `Push of ${runLabel(run)} refused: its Git LFS files are not on the remote`
        : `Push of ${runLabel(run)} refused: it adds a huge file or a core dump`,
      context: lfs
        ? `The node ${node} did not push the run's branch because the contents of files it keeps in Git LFS could not ` +
          `be brought to the remote:\n\n${lines}\n\nNothing of that repo was merged. The branch and the contents stay ` +
          `on the node: fix the reason above and push again (\`vibem run push\`), or start a run on the task to redo ` +
          `the work without Git LFS.`
        : `The node ${node} did not push the run's branch because its new commits add files that must never reach the ` +
          `remote (over ${Math.round(PUSH_FILE_LIMIT_BYTES / 1024 / 1024)} MB, or named like a core dump):\n\n${lines}\n\n` +
          `Nothing of that repo was merged. The branch stays on the node for a fix run: remove the file from the run's ` +
          `commits and push again (\`vibem run push\`), or start a run on the task to redo the work without it.`,
    });
    if (!created) return;
    if (run.task_ids.length) inbox.update(item.id, { task_ids: [...run.task_ids] });
    const note = `Push refused by the node (${lfs ? 'Git LFS contents did not reach the remote' : 'huge file or core dump'}):\n${lines}`;
    for (const id of run.task_ids) {
      const task = this.opts.repos.tasks.get(id);
      if (!task) continue;
      const handoff = task.handoff ? `${task.handoff}\n\n${note}` : note;
      this.opts.repos.tasks.update(id, { handoff: handoff.slice(0, 20_000) });
    }
  }

  /** `run.status` from the run's node. Reports for foreign or ended runs are ignored. */
  onStatus(nodeId: string, msg: NodeRunStatusMessage): void {
    const run = this.opts.repos.runs.get(msg.run_id) as Run | undefined;
    if (!run || run.node_id !== nodeId || ENDED_RUN_STATUSES.has(run.status) || run.status === 'running') return;
    // A session kept on a usage limit starts again (VM-1677): the same run continued, not a new start (VM-2040).
    const resumed = !!run.started_at;
    // The node did start it and only its answer was late: the devices given back then are its own again (VM-2446).
    if (run.status === 'idle') {
      try {
        this.lockDevices(run);
      } catch (err) {
        this.opts.runLog?.record(run.id, {
          step: 'session',
          state: 'warn',
          detail: `the session started late, its devices are not locked for it: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
    const apply = () => {
      const updated = this.opts.repos.runs.update(run.id, {
        status: 'running',
        started_at: msg.at,
        // What the node ran (task 156); older nodes send only the image.
        ...(msg.image_digest ? { image_digest: msg.image_digest } : {}),
        stamps: {
          ...(resumed ? {} : { first_started_at: msg.at }),
          image: msg.image,
          ...(msg.cli_version !== undefined ? { cli_version: msg.cli_version } : {}),
          ...(msg.cli_source !== undefined ? { cli_source: msg.cli_source } : {}),
          ...(msg.vibem_cli !== undefined ? { vibem_cli: msg.vibem_cli } : {}),
          ...(msg.isolation_gaps?.length ? { isolation_gaps: msg.isolation_gaps } : {}),
        },
      }) as Run;
      // The run's limit and deadline from its start (task VM-171).
      const limit = limitLine(updated, this.now());
      if (limit) this.opts.runLog?.record(run.id, { step: 'session', state: 'info', detail: limit });
      if (msg.context?.length) {
        const tokens = msg.context.reduce((n, c) => n + c.tokens, 0);
        this.opts.events?.publish({
          type: 'run.context',
          actor: `node:${nodeId}`,
          project_id: run.project_id,
          run_id: run.id,
          node_id: nodeId,
          summary: `worktree context added: ~${tokens} tokens (${msg.context.map((c) => `${c.name} ~${c.tokens}`).join(', ')})`,
          data: {
            worktree: true,
            tokens,
            prompt_hash: run.stamps?.prompt_hash ?? '',
            sections: msg.context.map((c) => ({ ...c, ids: [] })),
            dropped: [],
          } as unknown as JsonObject,
        });
      }
      this.opts.events?.publish({
        type: 'run.started',
        actor: `node:${nodeId}`,
        project_id: run.project_id,
        run_id: run.id,
        node_id: nodeId,
        summary: `${run.mode} run started (${run.provider} ${run.model})`,
        data: { run: updated, image: msg.image, ...(resumed ? { resumed: true } : {}) } as unknown as JsonObject,
      });
    };
    if (this.opts.events) this.opts.events.atomic(apply);
    else apply();
    this.opts.runLog?.record(run.id, {
      step: 'session',
      state: 'info',
      at: msg.at,
      detail:
        `agent started: ${run.provider} ${msg.cli_version ? `CLI ${msg.cli_version} ` : ''}in ${msg.image}` +
        (msg.image_digest ? ` (${msg.image_digest.slice(0, 19)})` : ''),
    });
  }

  /** `run.step` from the run's node (protocol 24, task VM-54): a step of the run's system log. */
  onStep(nodeId: string, msg: NodeRunStepMessage): void {
    const run = this.opts.repos.runs.get(msg.run_id) as Run | undefined;
    if (!run || run.node_id !== nodeId) return;
    this.opts.runLog?.record(run.id, {
      step: msg.step,
      state: msg.state,
      source: 'node',
      at: msg.at,
      ...(msg.duration_ms !== undefined ? { duration_ms: msg.duration_ms } : {}),
      detail: msg.detail ?? null,
      output: msg.output ?? null,
    });
    // The node's answer on its automatic mounts (task VM-3074): the stamp says which of them the run does not have.
    if (msg.mounts_skipped && run.stamps?.node_mounts) {
      const skipped = new Map(msg.mounts_skipped.map((s) => [s.target, s.problem]));
      this.opts.repos.runs.update(run.id, {
        stamps: {
          node_mounts: run.stamps.node_mounts.map(({ source, target, mode }) => {
            const problem = skipped.get(target);
            return { source, target, mode, ...(problem ? { skipped: problem } : {}) };
          }),
        },
      });
    }
    // What fetching the session's other repos brought (task VM-772): the workshop chat's wake row and the attached
    // repos' fetch time and head.
    if (msg.fetched?.length) {
      const project = this.opts.repos.projects.get(run.project_id);
      const fresh = msg.fetched.reduce((n, f) => n + (f.new_commits ?? 0), 0);
      this.opts.events?.publish({
        type: 'run.repos_fetched',
        actor: `node:${nodeId}`,
        project_id: run.project_id,
        run_id: run.id,
        node_id: nodeId,
        summary: `${runLabel(run)}: fetched ${msg.fetched.map((f) => f.repo).join(', ')}${fresh ? ` (${fresh} new commits)` : ''}`,
        data: {
          workshop: project?.kind === 'workshop',
          repos: msg.fetched.map((f) => ({ ...f })),
        },
      });
    }
    // The owner's root setup ran as root on the node (task VM-35): audited, whether it worked or not.
    if (msg.root_setup) {
      const r = msg.root_setup;
      this.opts.events?.publish({
        type: 'run.root_setup',
        actor: `node:${nodeId}`,
        project_id: run.project_id,
        run_id: run.id,
        node_id: nodeId,
        summary:
          `${runLabel(run)}: host root setup ${r.sha256.slice(0, 12)} ran as root on the node: ` +
          (r.ok ? 'ok' : `failed (exit ${r.exit_code ?? '?'})`),
        data: { sha256: r.sha256, ok: r.ok, exit_code: r.exit_code },
      });
    }
  }

  /** `run.exit` from the run's node: final status, run tokens revoked. */
  onExit(nodeId: string, msg: NodeRunExitMessage): void {
    const run = this.opts.repos.runs.get(msg.run_id) as Run | undefined;
    if (!run || run.node_id !== nodeId) return;
    if (ENDED_RUN_STATUSES.has(run.status)) {
      // Ended here while its node was away (a lost run is salvageable anyway); no exit of it was handled before.
      if (msg.work_kept && run.status !== 'lost' && !run.resources_used) this.keepWork(run);
      return;
    }
    // A run waiting for its setup retry (VM-1744) already handled this attempt's exit: a repeated one changes nothing.
    if (run.status === 'queued' && run.stamps?.setup_retry?.next_at) return;
    // A stop this master asked for keeps its reason (`stopped by owner`; the node may say just "interrupted"). Only a
    // pending request counts (VM-1424): a stored reason from before (an idle note, an earlier request) is no stop. The
    // request is stored on the run, so a master restart before the exit keeps it (VM-1456).
    const requested = this.opts.runs.stopRequested?.(run.id);
    const interactive = run.mode === 'chat' || run.mode === 'controller';
    const reason =
      msg.outcome === 'stopped' && requested
        ? requested
        : // A work run that ended itself after its context warning (VM-1679): the reason the run stats group by.
          !interactive && msg.outcome === 'succeeded' && run.stamps?.finish_request
          ? FINISHED_ON_REQUEST_REASON
          : !interactive && msg.outcome === 'succeeded' && run.stamps?.context_warn
            ? CONTEXT_LIMIT_REASON
            : msg.reason ||
              (interactive && msg.outcome === 'succeeded'
                ? 'the session ended by itself'
                : msg.outcome === 'stopped'
                  ? 'stopped on its node'
                  : msg.reason);
    // What the run used (task VM-441): nodes before it send no peak, the run keeps null.
    const used =
      msg.peak_memory_mb !== undefined || msg.limit_mb !== undefined || msg.pids_peak !== undefined
        ? { resources_used: usedSoFar(run, msg) }
        : {};
    if (msg.branches || msg.commits || used.resources_used) {
      this.opts.repos.runs.update(run.id, {
        ...(msg.branches ? { branches: msg.branches } : {}),
        ...(msg.commits ? { commits: msg.commits } : {}),
        // Post-run git pushed the newest commit of each branch it names (task VM-944: the Branches card).
        ...(msg.branches && Object.keys(msg.branches).length
          ? {
              pushed: pushedAfterExit(run.pushed, msg.branches, msg.commits ?? [], new Date(this.now()).toISOString()),
            }
          : {}),
        ...used,
      });
    }
    if (msg.work_kept) this.keepWork(run);
    // An idle session pushed after its next turn what had failed before (VM-2869). A failed wake-up pushed nothing.
    else if (run.stamps?.work_kept && !msg.resume_failed) {
      this.opts.repos.runs.update(run.id, { unstamp: ['work_kept'] });
    }
    this.docChanges(run, msg);
    const git = [
      ...(msg.git_errors?.length ? [`git: ${msg.git_errors.join('; ')}`] : []),
      ...(msg.work_kept && !msg.resume_failed
        ? [
            msg.outcome === 'idle' || msg.session_kept
              ? 'the node keeps the work and pushes it after the next turn or when the session ends'
              : 'the node keeps the work and tries to push it again',
          ]
        : []),
    ];
    const why = git.length ? [reason || msg.outcome, ...git].join('; ') : reason;
    this.pushRefused(run, nodeId, msg.git_errors ?? []);
    if (run.lane_id && msg.changed_paths) this.laneWarning(run, msg.changed_paths);
    this.opts.tokens.revokeRunTokens(run.id);
    this.endGit(run.id);
    // An idle interactive session keeps no device: the next message acquires them again (task 519).
    this.opts.devices?.release(run.id);
    // A wake-up that failed before its agent started (VM-2477): the session sleeps on, its messages wait again.
    if (msg.resume_failed && run.session_ref && this.opts.runs.idle) {
      this.opts.runs.idle(run, why || 'the session did not start', `node:${nodeId}`, { wake: 'failed' });
      if (msg.tool_failure) this.toolFailure(run, nodeId, msg.tool_failure);
      return;
    }
    // An interactive session let go after its idle time (task 360): resumable, not ended (no merge yet).
    if (msg.outcome === 'idle' && this.opts.runs.idle) {
      this.opts.runs.idle(run, why || 'idle', `node:${nodeId}`);
      return;
    }
    // A work run whose node kept its session on a usage limit (VM-1677): it waits idle, LimitedSessions resumes it
    // after the reset or on another account of the provider (no new run re-reading the task, no merge yet).
    if (msg.outcome === 'limited' && msg.session_kept && run.session_ref && this.opts.runs.idle) {
      this.opts.runs.idle(run, limitKeptReason(run, why), `node:${nodeId}`, { limitKept: true });
      return;
    }
    // Side runs (VM-112) may only change their mode's write_paths: anything else is refused — no merge, run failed.
    // For the automatic handoff written when the run ends (task VM-170); read once, right after; bounded.
    if (msg.changed_paths) {
      this.exitPaths.set(run.id, msg.changed_paths);
      if (this.exitPaths.size > 100) this.exitPaths.delete(this.exitPaths.keys().next().value!);
    }
    const refused = this.pathGuard(run, msg);
    if (refused) {
      this.opts.runs.end(run, 'failed', refused, `node:${nodeId}`);
      if (msg.tool_failure) this.toolFailure(run, nodeId, msg.tool_failure);
      return;
    }
    // The remote refused the post-run push for auth/permission (VM-2182): the repo's credential cannot write, so every
    // run would end the same way. Failed (nothing of it merges), with the remote's message; setup-hold counts it.
    // Not while its server does not answer (VM-3123): the node keeps the work and pushes it later.
    const denied =
      !interactive && (msg.outcome === 'succeeded' || msg.outcome === 'failed') && !this.opts.runs.serviceDown?.(run)
        ? pushDenials(msg.git_errors)
        : [];
    if (denied.length) {
      this.opts.runs.end(run, 'failed', pushDeniedReason(denied), `node:${nodeId}`);
      if (msg.tool_failure) this.toolFailure(run, nodeId, msg.tool_failure);
      return;
    }
    // A service it needs does not answer (VM-3123): not the run's failure nor its tasks'; they wait for the service.
    const outage =
      msg.outcome === 'failed' && !requested ? (this.opts.runs.outageStop?.(run, why || 'failed') ?? null) : null;
    if (outage) {
      this.opts.runs.end(run, 'stopped', outage, `node:${nodeId}`);
      if (msg.tool_failure) this.toolFailure(run, nodeId, msg.tool_failure);
      return;
    }
    // A transient setup failure (VM-1744): the same run is dispatched again after a backoff, its tasks keep it.
    if (msg.outcome === 'failed' && !requested && this.opts.runs.retrySetup?.(run, why || 'failed', `node:${nodeId}`)) {
      if (msg.tool_failure) this.toolFailure(run, nodeId, msg.tool_failure);
      return;
    }
    const status = msg.outcome === 'idle' ? 'stopped' : msg.outcome;
    // After its automatic setup retries, the reason says how many it had.
    const retries = !run.started_at ? (run.stamps?.setup_retry?.attempts.length ?? 0) : 0;
    const final = status === 'failed' ? afterRetriesReason(why || msg.outcome, retries) : why || msg.outcome;
    const ended = this.opts.runs.end(run, status, final, `node:${nodeId}`);
    // Merge what the node pushed into merge_to (task 52); conflicts become merge tasks.
    if (msg.branches && Object.keys(msg.branches).length > 0) this.mergeEnded(ended);
    if (msg.tool_failure) this.toolFailure(run, nodeId, msg.tool_failure);
  }

  /** The run's node may fetch git credentials for the ended run until its work is pushed ({@link RunSalvage}, VM-2283). */
  private keepWork(run: Run): void {
    this.opts.repos.runs.update(run.id, { stamps: { work_kept: { at: new Date(this.now()).toISOString() } } });
  }

  /**
   * The path guard of research and design work (VM-112, SPEC §6.2.1; VM-1839: a dev run of that kind, or a run
   * recorded in mode research/design): the reason to refuse it when it pushed changes outside the kind's
   * `write_paths` — or pushed a repo whose changed paths the node could not list (unverifiable = refused) — else null.
   * A refused run's branch stays on the provider for the owner to look at; nothing is merged.
   */
  private pathGuard(
    run: Run,
    msg: { branches?: Record<string, string>; changed_paths?: Record<string, string[]> },
  ): string | null {
    if (!msg.branches || Object.keys(msg.branches).length === 0) return null;
    const kind = sideRulesOf(this.opts.repos, run);
    if (!kind) return null;
    const paths = projectConfigOf(this.opts.repos, run.project_id).task_types[kind].write_paths;
    const changed = msg.changed_paths ?? {};
    const unlisted = Object.keys(msg.branches).filter((repo) => !changed[repo]);
    const outside = outsideWritePaths(changed, paths);
    if (unlisted.length === 0 && outside.length === 0) return null;
    const shown = outside.slice(0, 10).join(', ') + (outside.length > 10 ? `, … ${outside.length - 10} more` : '');
    const reason =
      `${run.mode === kind ? `${kind} run` : `dev run of ${kind} work`} refused: it may only change ${paths.join(', ')}` +
      (outside.length ? `; it changed ${shown}` : '') +
      (unlisted.length ? `; changed paths of ${unlisted.join(', ')} unknown` : '') +
      ' — not merged (the branch stays for review)';
    this.opts.events?.publish({
      type: 'run.path_guard',
      actor: 'system',
      project_id: run.project_id,
      run_id: run.id,
      summary: reason,
      data: { mode: run.mode, kind, write_paths: paths, outside: outside.slice(0, 200), unlisted },
    });
    return reason;
  }

  /**
   * Whether the run changed anything but documents (`stamps.doc_changes`, VM-2736): what its session's exit says. A
   * push that failed, commits without a branch or a repo without a path list leave it unknown.
   */
  private docChanges(run: Run, msg: NodeRunExitMessage): void {
    if (run.mode === 'test' || run.task_ids.length === 0) return;
    const branches = Object.keys(msg.branches ?? {});
    const listed = msg.changed_paths ?? {};
    const repos = new Set([...branches, ...Object.keys(listed), ...(msg.commits ?? []).map((c) => c.repo)]);
    recordDocChange(this.opts.repos, run.id, {
      at: new Date(this.now()).toISOString(),
      changed: Object.fromEntries([...repos].map((r) => [r, listed[r] ?? null])),
      unknown: !!msg.git_errors?.length || msg.work_kept === true,
      final: true,
    });
  }

  /**
   * A lane run that changed paths outside its lane's owned globs (SPEC §17.35, task 475): a `run.lane_warning` event;
   * the run's summary gets the warning (RunSummaries). Lanes that closed meanwhile are not checked.
   */
  private laneWarning(run: Run, changed: Readonly<Record<string, readonly string[]>>): void {
    const lane = run.lane_id ? this.opts.repos.lanes?.get(run.lane_id) : undefined;
    if (!lane) return;
    const outside = Object.entries(changed).flatMap(([repo, paths]) =>
      paths.filter((p) => !pathInGlobs(p, lane.owned_paths)).map((p) => `${repo}:${p}`),
    );
    if (outside.length === 0) return;
    const shown = outside.slice(0, 10).join(', ') + (outside.length > 10 ? `, … ${outside.length - 10} more` : '');
    this.opts.events?.publish({
      type: 'run.lane_warning',
      actor: 'system',
      project_id: run.project_id,
      run_id: run.id,
      summary: `run changed ${outside.length} path${outside.length === 1 ? '' : 's'} outside lane ${lane.key}: ${shown}`,
      data: { lane_id: lane.id, lane: lane.key, owned_paths: lane.owned_paths, outside: outside.slice(0, 200) },
    });
  }

  /**
   * Merges what an ended run pushed into `merge_to` (task 52) in the background — after its exit, or when an idle
   * session that pushed before going idle is stopped (task 80). Conflicts become merge tasks.
   */
  mergeEnded(ended: Run): void {
    const run = (this.opts.repos.runs.get(ended.id) as Run | undefined) ?? ended;
    if (!this.opts.merges || !run.branches || Object.keys(run.branches).length === 0) return;
    void this.opts.merges.afterRun(run).catch((err: unknown) =>
      this.opts.log?.('run merge failed', {
        run_id: run.id,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }

  /** Merges what a workspace terminal pushed (task 495) through the run merge queue. */
  mergeTerminal(t: TerminalPush): void {
    if (!this.opts.merges?.afterTerminal) return;
    void this.opts.merges.afterTerminal(t).catch((err: unknown) =>
      this.opts.log?.('terminal merge failed', {
        terminal_id: t.id,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }

  /** The node could not install the provider CLI on first use (task 259): one open inbox item per tool and node. */
  private toolFailure(run: Run, nodeId: string, failure: { tool: string; error: string }): void {
    const inbox = this.opts.repos.inbox;
    if (!inbox) return;
    const node = this.opts.repos.nodes?.get(nodeId)?.name ?? nodeId;
    const title = `Installing ${failure.tool} failed on ${node}`;
    if (inbox.list({ status: 'open' }).some((i) => i.title === title)) return;
    // A health item (task VM-166): resolved when a preinstall pass installs the tool there.
    new HealthItems({ repos: { inbox }, events: this.opts.events }).raise({
      key: toolInstallKey(failure.tool, nodeId),
      node_id: nodeId,
      title,
      context:
        `Run ${run.id} needed ${failure.tool}, which no image carries; the node installs it from the official ` +
        `source on first use and that failed: ${failure.error.slice(0, 1500)}. Check the node's network ` +
        `(npm registry), then retry the run or install it with \`vibem tool update ${failure.tool} --node ${node}\`.`,
    });
  }

  /**
   * The node (re)connected and reported its live sessions: every other `starting`/`running` run placed on it ended
   * with the node (restart, crash) and is `lost` (SPEC §8: recovery requeues them in M3/M7).
   */
  onNodeSessions(nodeId: string, activeRuns: readonly string[], previousExit?: NodePreviousExit): void {
    // Why the node restarted, when it knows (task VM-528): crash with its error, or killed (OOM, Docker/host restart).
    const why = previousExit ? ` (${previousExit.detail.slice(0, 500)})` : '';
    const live = new Set(activeRuns);
    // Sessions the master gave up while the node was away (lost after the grace, task VM-4; or stopped meanwhile):
    // their tasks may already continue elsewhere, so the node stops them instead of letting two runs work one task.
    for (const runId of live) {
      const run = this.opts.repos.runs.get(runId) as Run | undefined;
      if (run && ENDED_RUN_STATUSES.has(run.status)) {
        const why = `the master ended this run (${run.status}) while the node was unreachable`;
        void this.stop(run, why, true, true).catch(() => false);
      }
    }
    // Sleeping sessions that ended while the node was away (VM-2869): it did not hear of it and still has work to push.
    const since = new Date(this.now() - SALVAGE_WINDOW_MS).toISOString();
    for (const run of this.opts.repos.runs.list({ node_id: nodeId, ended_since: since }) as Run[]) {
      if (live.has(run.id) || !run.stamps?.work_kept || !ENDED_RUN_STATUSES.has(run.status)) continue;
      void this.stop(run, run.reason ?? `the run ended (${run.status})`).catch(() => false);
    }
    for (const status of ['starting', 'running'] as const) {
      for (const run of this.opts.repos.runs.list({ node_id: nodeId, status }) as Run[]) {
        if (live.has(run.id)) {
          // A stop that came due while the node was away (VM-2014) goes out now; the exit merges as usual.
          if (run.stamps?.stop_pending) void this.opts.runs.deliverPendingStop?.(run, true);
          continue;
        }
        this.opts.tokens.revokeRunTokens(run.id);
        this.endGit(run.id);
        this.opts.devices?.release(run.id);
        // An interactive session with a provider session id resumes on the next message (task 360).
        if (isInteractive(run) && run.session_ref && this.opts.runs.idle) {
          // One that was still waking up never got the messages it was woken with (VM-2477).
          const wake = run.status === 'starting' ? { wake: 'interrupted' as const } : {};
          // No post-run git ran for the turn that was cut off: its work is only in the node's session dir (VM-2961).
          if (run.status === 'running') this.keepWork(run);
          this.opts.runs.idle(run, 'the node restarted; the next message resumes the session', 'system', wake);
          continue;
        }
        // A kept run whose wake-up went with the node process sleeps on: the node still has its session (VM-2477).
        if (run.status === 'starting' && run.session_ref && run.stamps?.limit_kept_at && this.opts.runs.idle) {
          this.opts.runs.idle(run, `the node restarted${why}`, 'system', { wake: 'failed' });
          continue;
        }
        this.opts.runs.end(run, 'lost', `the node restarted${why}; the session is gone`, 'system');
      }
    }
  }

  /**
   * The node has been unreachable longer than the grace (task VM-4, SPEC §3.3): its queued/starting/running runs are
   * `lost` (tasks back to `ready` with their handoff; the scheduler continues them on another node, which clones the
   * workspace from the git remote). Interactive sessions end too: an idle one would resume on the missing node; the
   * next message starts a fresh one. Should the node come back with such a session alive, {@link onNodeSessions} stops
   * it.
   */
  onNodeUnreachable(node: Pick<Node, 'id' | 'name'>, minutes: number): void {
    this.giveUpRuns(
      (status) => this.opts.repos.runs.list({ node_id: node.id, status }) as Run[],
      `node ${node.name} unreachable for ${minutes} min`,
    );
  }

  /**
   * The owner removes the node (VM-2330): its runs end as on a node that stays unreachable. Called before its record is
   * deleted, which clears `node_id` of its runs. Sleeping controller and chat sessions stay: their next message starts
   * a fresh session (RunService.wakeBlocker).
   */
  onNodeRemoved(node: Pick<Node, 'id' | 'name'>): void {
    this.giveUpRuns(
      (status) => this.opts.repos.runs.list({ node_id: node.id, status }) as Run[],
      `node ${node.name} was removed`,
    );
  }

  /**
   * At the master's start: active and kept runs whose node was removed before it ended them (VM-2330). Only runs that
   * had a node: its version is stamped at creation, or they started.
   */
  endRunsWithoutNode(): void {
    this.giveUpRuns(
      (status) =>
        (this.opts.repos.runs.list({ status }) as Run[]).filter(
          (r) => !r.node_id && !!(r.stamps?.node_version || r.started_at || r.session_ref),
        ),
      'its node was removed',
    );
  }

  /** Ends the active and kept runs of a node that is gone as `lost`; `why` starts their reason. */
  private giveUpRuns(runsOf: (status: Run['status']) => Run[], why: string): void {
    for (const status of ['queued', 'starting', 'running'] as const) {
      for (const run of runsOf(status)) {
        this.opts.tokens.revokeRunTokens(run.id);
        this.endGit(run.id);
        this.opts.devices?.release(run.id);
        this.opts.runs.end(run, 'lost', `${why}; the session is gone (uncommitted work stays on that node)`, 'system');
      }
    }
    // Work runs kept there on a usage limit (VM-1677) cannot resume elsewhere: their tasks go back to the queue now,
    // what they pushed at the limit is merged (controller/chat sessions resume elsewhere on their next message).
    for (const run of runsOf('idle')) {
      if (isInteractive(run)) continue;
      const ended = this.opts.runs.end(run, 'lost', `${why}; the session kept on its usage limit is gone`, 'system');
      if (run.branches && Object.keys(run.branches).length > 0) this.mergeEnded(ended);
    }
  }

  /**
   * Session env added by the master for a run (a `SessionSecretSource`): a fresh run-scoped API token (older tokens of
   * the run are revoked, so a re-request does not pile them up) and the run's identity.
   */
  sessionEnv(run: { id: string; project_id: string; node_id: string; adopt?: boolean }): Record<string, string> {
    // A restarted node re-adopts the running session (VM-1661): it keeps the token it holds; the node gets the rest
    // (git credentials, identity) for post-run git and redaction.
    if (run.adopt) {
      const project = this.opts.repos.projects.get(run.project_id);
      const global = this.opts.repos.runs.get(run.id)?.mode === 'controller' && project?.internal === true;
      return {
        ...this.gitEnv.get(run.id),
        VIBEM_RUN_ID: run.id,
        VIBEM_NODE: run.node_id,
        ...(project && !global ? { VIBEM_PROJECT: project.slug } : {}),
      };
    }
    this.opts.tokens.revokeRunTokens(run.id);
    // A project controller acts with the controller scope of its project (SPEC §10, task 76), the global controller
    // (the internal project's controller, task 77) with `controller:global`; other runs are run-scoped.
    const current = this.opts.repos.runs.get(run.id);
    // A restart between dispatch and the first secrets request needs a new agent token. Adoption above
    // must keep the original grant because a live container still uses it.
    if (
      current &&
      (current.status === 'starting' || current.status === 'running') &&
      !this.gitEnv.get(run.id)?.VIBEM_GIT_READ_TOKEN &&
      this.opts.readProxy
    ) {
      const workspace = this.opts.repos.repos.list(run.project_id).find((r) => r.role === 'workspace');
      const issued = this.gitEnv.get(run.id) ?? {};
      this.gitEnv.set(run.id, {
        ...issued,
        ...this.readProxyEnv(current as Run, issued, runBranch(current, workspace)),
      });
    }
    const mode = current?.mode;
    const project = this.opts.repos.projects.get(run.project_id);
    const global = mode === 'controller' && project?.internal === true;
    const scope = global
      ? 'controller:global'
      : mode === 'controller'
        ? `controller:${run.project_id}`
        : `run:${run.id}`;
    const { secret } = this.opts.tokens.create({ scope, name: `run ${run.id}` });
    this.addOwnSecret(run.id, secret);
    // Dev runs below verification `full` run no e2e (tasks VM-1031, VM-1602): the run image's entrypoint preloads the
    // e2e guard into every Node process. At `full` they run the full gate including e2e per task.
    const guardE2e =
      mode === 'dev' &&
      project !== undefined &&
      resolveConfig({
        global: (this.opts.repos.config.get()?.data ?? {}) as ConfigOverrides,
        project: project.config_overrides as ConfigOverrides,
      }).config.prompt_builder.dev.verification !== 'full';
    return {
      ...this.gitEnv.get(run.id),
      VIBEM_TOKEN: secret,
      VIBEM_RUN_ID: run.id,
      VIBEM_NODE: run.node_id,
      ...(guardE2e ? { VIBEM_E2E_GUARD: '1' } : {}),
      // The global controller has no default project: it names one per command (`-p <slug>`).
      ...(project && !global ? { VIBEM_PROJECT: project.slug } : {}),
    };
  }

  /**
   * Repo-scoped tokens of the project's machine account for the repos on the git provider's origin (task 269), kept
   * for the session env. Two tokens (task 238, SECURITY.md G5): `VIBEM_GIT_TOKEN` is **read-only** and is what the
   * container sees (fetch, the gitea MCP server); `VIBEM_GIT_PUSH_TOKEN` (write, only when a repo may be changed)
   * stays on the node, which clones and pushes the run branch itself after the container exited. Best effort: without
   * them the node clones anonymously and cannot push.
   */
  private async issueGitCredentials(run: Run, payload: NodeRunStartMessage['run']): Promise<void> {
    try {
      const issued = await this.issueRepoTokens(run.project_id, payload.project_slug, payload.repos, {
        ...runGitTokenNames(run.id),
      });
      if (issued) {
        this.gitEnv.set(run.id, issued);
        this.gitPrincipal.set(run.id, payload.project_slug);
      }
    } catch (err) {
      this.opts.log?.('run git credentials could not be issued', {
        run_id: run.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    await this.dangerCredentials(run);
    const env = this.gitEnv.get(run.id);
    if (env) {
      const value = JSON.stringify({ env, extra: this.dangerPrincipals.get(run.id) });
      this.opts.repos.gitGrants?.saveEnv(run.id, this.gitCipher.seal(run.id, value));
    }
    // Every run type reads through the proxy (VM-804), whatever the provider issued (or failed to issue).
    const proxy = this.readProxyEnv(run, this.gitEnv.get(run.id) ?? {}, payload.branch);
    if (Object.keys(proxy).length) this.gitEnv.set(run.id, { ...this.gitEnv.get(run.id), ...proxy });
    this.dropGiteaMcp(run, payload);
  }

  /**
   * Node-only credentials of a danger session's extra repos (task VM-548), added to the session's git env under
   * {@link REMOTE_CREDS_ENV}: scoped tokens of each project's own machine account (the push token where a repo may be
   * changed), a repo's own vault credential, the companion's vault secret. Best effort: a repo without one is cloned
   * anonymously; the run log says what was left out.
   */
  private async dangerCredentials(run: Run): Promise<void> {
    const plan = this.dangerPlans.get(run.id);
    this.dangerPlans.delete(run.id);
    if (!plan) return;
    const creds: RemoteCredential[] = [];
    const notes = [...plan.notes];
    const reveal = (name: string): { username: string; password: string } | null => {
      try {
        const cred = this.opts.vault ? parseCredential(this.opts.vault.reveal(name)) : null;
        if (cred) this.opts.redactor?.addSecret(cred.password);
        return cred;
      } catch (err) {
        notes.push(`vault secret ${name} unavailable: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      }
    };
    const principals: { projectId: string; slug: string }[] = [];
    for (const { project, repos } of plan.projects) {
      // http(s) credentials only: an ssh remote's key (VM-833) never leaves the master.
      for (const { repo, spec } of repos.filter((x) => x.repo.credential && /^https?:\/\//i.test(x.repo.remote))) {
        const cred = reveal(repo.credential!);
        if (cred) creds.push({ repo: spec.name, remote: spec.remote, ...cred });
      }
      const provider = repos.filter((x) => !x.repo.credential && x.repo.provider_access);
      if (provider.length === 0) continue;
      try {
        const issued = await this.issueRepoTokens(
          project.id,
          project.slug,
          provider.map((x) => runStartRepo(x.repo)),
          runGitTokenNames(run.id),
        );
        if (!issued) continue;
        principals.push({ projectId: project.id, slug: project.slug });
        const byName = new Map(provider.map((x) => [x.repo.name, x.spec]));
        if (issued.VIBEM_GIT_TOKEN && issued.VIBEM_GIT_ORIGIN) {
          for (const { spec } of provider) {
            if (!spec.remote.startsWith(`${issued.VIBEM_GIT_ORIGIN}/`)) continue;
            const password = issued.VIBEM_GIT_PUSH_TOKEN ?? issued.VIBEM_GIT_TOKEN;
            creds.push({ repo: spec.name, remote: spec.remote, username: issued.VIBEM_GIT_USER ?? 'git', password });
          }
        }
        // A provider without per-run tokens hands out node-only credentials per repo (task VM-178): renamed here.
        for (const c of JSON.parse(issued[REMOTE_CREDS_ENV] ?? '[]') as RemoteCredential[]) {
          const spec = byName.get(c.repo);
          if (spec) creds.push({ ...c, repo: spec.name });
        }
      } catch (err) {
        notes.push(`git tokens for ${project.slug} not issued: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (plan.companion?.credential) {
      const cred = reveal(plan.companion.credential);
      if (cred) creds.push({ repo: plan.companion.spec.name, remote: plan.companion.spec.remote, ...cred });
    }
    if (principals.length) this.dangerPrincipals.set(run.id, principals);
    if (creds.length) {
      const env = { ...this.gitEnv.get(run.id) };
      const earlier = JSON.parse(env[REMOTE_CREDS_ENV] ?? '[]') as RemoteCredential[];
      env[REMOTE_CREDS_ENV] = JSON.stringify([...earlier, ...creds]);
      this.gitEnv.set(run.id, env);
    }
    const names = plan.specs.map((r) => r.name);
    this.opts.runLog?.record(run.id, {
      step: 'dispatch',
      state: notes.length ? 'warn' : 'info',
      detail: [
        names.length ? `danger mode repos: ${names.join(', ')} (under danger/)` : 'danger mode repos: none',
        ...notes,
      ].join('; '),
    });
  }

  /**
   * The Gitea MCP server needs a Gitea URL and a per-run Gitea token in the session env (`VIBEM_GITEA_URL`,
   * `VIBEM_GIT_TOKEN`). A run without them — Gitea regular mode, where `VIBEM_GIT_TOKEN` is only the read proxy's git
   * token, or a provider that failed to issue tokens — does not get the server at all (task VM-238, SPEC §17.33): it is
   * neither installed on the node nor told to the provider CLI, and the run log says why.
   */
  private dropGiteaMcp(run: Run, payload: NodeRunStartMessage['run']): void {
    if (this.gitEnv.get(run.id)?.VIBEM_GITEA_URL) return;
    const needsGitea = (e: { env?: Readonly<Record<string, string>> | null }) =>
      Object.values(e.env ?? {}).some((v) => typeof v === 'string' && v.includes('${VIBEM_GITEA_URL}'));
    const dropped = (payload.mcp_servers ?? []).filter(needsGitea).map((s) => s.name);
    if (dropped.length === 0) return;
    const kept = payload.mcp_servers!.filter((s) => !needsGitea(s));
    if (kept.length) payload.mcp_servers = kept;
    else delete payload.mcp_servers;
    if (payload.mcp_installs) {
      const installs = payload.mcp_installs.filter((i) => !dropped.includes(i.name));
      if (installs.length) payload.mcp_installs = installs;
      else delete payload.mcp_installs;
    }
    const regular = !!this.gitEnv.get(run.id)?.[REMOTE_CREDS_ENV];
    this.opts.runLog?.record(run.id, {
      step: 'dispatch',
      state: 'info',
      detail:
        `MCP server${dropped.length > 1 ? 's' : ''} ${dropped.join(', ')} left out: ` +
        (regular
          ? 'the Gitea token is not a site admin (regular mode), so runs get no per-run Gitea token'
          : 'the run has no Gitea URL and token'),
    });
  }

  /**
   * Fetch access through the master's read proxy for every run type (tasks VM-237, VM-804): a proxy read token for all
   * repos of the run's project — for the global controller every project's — resolved per fetch, so repos, branches
   * and commits that appear after the session started are readable too. `VIBEM_GIT_READ_TOKEN` and
   * `VIBEM_GIT_READ_PROXY` (the path prefix on the master) reach the container: the node points the repos it holds node-only credentials for
   * at the proxy, and `vibem repo clone/fetch` uses it for the rest. Without per-run provider tokens (Gitea regular
   * mode, generic remotes only, no provider) the proxy token is also `VIBEM_GIT_USER`/`VIBEM_GIT_TOKEN` with
   * `VIBEM_GIT_PROXY` as before (older nodes read them); there is no `VIBEM_GIT_ORIGIN` for it, so the node never uses
   * it for its own git.
   */
  private readProxyEnv(run: Run, issued: Readonly<Record<string, string>>, branch?: string): Record<string, string> {
    if (!this.opts.readProxy) return {};
    // The same token pushes the session branch of the run's own repos (VM-806); the proxy checks every push.
    const push = branch && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(branch) ? { branch } : undefined;
    const read = this.opts.readProxy.issue(run.id, this.isGlobalController(run) ? 'all' : 'project', push);
    this.addOwnSecret(run.id, read.token);
    // `VIBEM_GIT_PROXY` only next to a proxy `VIBEM_GIT_TOKEN`: an older node pairs the two, and would answer the proxy
    // with a provider token. Newer nodes read `VIBEM_GIT_READ_PROXY` + `VIBEM_GIT_READ_TOKEN`.
    return {
      ...(issued.VIBEM_GIT_TOKEN
        ? {}
        : { VIBEM_GIT_USER: read.username, VIBEM_GIT_TOKEN: read.token, VIBEM_GIT_PROXY: READ_PROXY_PREFIX }),
      VIBEM_GIT_READ_TOKEN: read.token,
      VIBEM_GIT_READ_PROXY: READ_PROXY_PREFIX,
      // The proxy serves SSH remotes over the master's bridge (VM-960): the node routes SSH repos through it (VM-961).
      VIBEM_GIT_READ_PROXY_SSH: '1',
      // The node points the session repos' push URL at the proxy for this branch (VM-806).
      ...(push ? { VIBEM_GIT_PUSH_BRANCH: push.branch } : {}),
    };
  }

  /** The internal project's controller (task 77): the global controller. */
  private isGlobalController(run: Run): boolean {
    const mode = this.opts.repos.runs.get(run.id)?.mode ?? run.mode;
    return mode === 'controller' && this.opts.repos.projects.get(run.project_id)?.internal === true;
  }

  /**
   * Git env of an automation script (task 356): a **read-scoped** token of the project's machine account under its own
   * label. The account's repo access is granted exactly like for a run (write where a run may push), so a script
   * never downgrades a concurrent run's access, and the calls go through the same per-principal queue. Null without a
   * provider with scoped tokens or provider repos; rejects when the provider fails.
   */
  async scriptGitEnv(
    projectId: string,
    slug: string,
    repos: NodeRunStartMessage['run']['repos'],
    tokenName: string,
  ): Promise<Record<string, string> | null> {
    return this.issueRepoTokens(projectId, slug, repos, { read: tokenName });
  }

  /**
   * Git env of a workspace terminal (task 481): a read token and a push token of the project's machine account, both
   * named after the terminal (the node pushes the terminal's branch with the push token when it ends).
   */
  async terminalGitEnv(
    projectId: string,
    slug: string,
    repos: NodeRunStartMessage['run']['repos'],
    tokenName: string,
  ): Promise<Record<string, string> | null> {
    return this.issueRepoTokens(projectId, slug, repos, { read: tokenName, push: `${tokenName}-push` });
  }

  /** Revokes a workspace terminal's read and push tokens (best effort). */
  revokeTerminalGit(slug: string, tokenName: string): Promise<void> {
    this.retireSecrets(tokenName);
    const project = this.opts.repos.projects.getBySlug(slug);
    const git = project ? this.git(project.id) : this.opts.git;
    return this.revokeTokens(git, project?.id, slug, [tokenName, `${tokenName}-push`]);
  }

  /** Revokes a script's token (best effort, queued behind the principal's other token calls). */
  revokeScriptGit(slug: string, tokenName: string): Promise<void> {
    this.retireSecrets(tokenName);
    const project = this.opts.repos.projects.getBySlug(slug);
    const git = project ? this.git(project.id) : this.opts.git;
    return this.revokeTokens(git, project?.id, slug, [tokenName]);
  }

  /**
   * Repo-scoped tokens of the project's machine account (principal = slug) for its repos on the provider's origin:
   * a read token, plus a write token when `names.push` is set and a repo may be changed. Null when there is nothing to
   * issue.
   */
  private async issueRepoTokens(
    projectId: string,
    principal: string,
    repos: NodeRunStartMessage['run']['repos'],
    names: { read: string; push?: string },
  ): Promise<Record<string, string> | null> {
    const rows = this.opts.repos.repos.list(projectId);
    const elsewhere = new Set(rows.filter((r) => r.host).map((r) => r.name));
    // The project's provider failing leaves the other hosts' credentials in place; without any the failure is the answer.
    let failed: { err: unknown } | undefined;
    const own = await this.issueProjectTokens(
      projectId,
      principal,
      repos.filter((r) => !elsewhere.has(r.name)),
      names,
    ).catch((err: unknown) => {
      failed = { err };
      return null;
    });
    // Repos on a host of their own (VM-3117): a credential of that host, for the node only.
    const extra: RemoteCredential[] = [];
    const hosted = new Map<string, Repo[]>();
    for (const row of rows.filter((r) => r.host && !r.credential && r.provider_access)) {
      hosted.set(row.host!, [...(hosted.get(row.host!) ?? []), row]);
    }
    for (const [host, onHost] of hosted) {
      if (!this.opts.gitFor) break;
      const specs = onHost.flatMap((row) => {
        const r = repos.find((x) => x.name === row.name);
        const url = r && parseUrl(r.remote);
        return r && url ? [{ r, url }] : [];
      });
      if (!specs.length) continue;
      try {
        extra.push(...(await this.hostCredentials(repoGit(this.opts.gitFor, onHost[0]!), principal, specs, names)));
      } catch (err) {
        this.opts.log?.('git credential of a repo host not available', {
          project_id: projectId,
          host,
          repos: specs.map((x) => x.r.name).join(', '),
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (!extra.length) {
      if (failed) throw failed.err;
      return own;
    }
    if (failed) {
      this.opts.log?.("git tokens of the project's provider not available", {
        project_id: projectId,
        error: failed.err instanceof Error ? failed.err.message : String(failed.err),
      });
    }
    const earlier = JSON.parse(own?.[REMOTE_CREDS_ENV] ?? '[]') as RemoteCredential[];
    return { ...own, [REMOTE_CREDS_ENV]: JSON.stringify([...earlier, ...extra]) };
  }

  /**
   * Node-only credentials for repos on a host other than the project's (VM-3117): a token for exactly these repos where
   * the host mints them (revoked like the run's other tokens), else the host's own credential.
   */
  private async hostCredentials(
    git: GitProvider,
    principal: string,
    specs: readonly OnProvider[],
    names: { read: string; push?: string },
  ): Promise<RemoteCredential[]> {
    if (git.capabilities.scopedTokens) {
      const access = specs.map(repoAccess);
      const scope = names.push && access.some((r) => r.access === 'write') ? 'write' : 'read';
      const tokenName = scope === 'write' ? names.push! : names.read;
      try {
        const token = await this.gitCall(principal, () =>
          git.issueScopedToken({ principal, repos: access, tokenName, scope }),
        );
        this.addOwnSecret(names.read, token.token);
        return specs.map((x) => ({
          repo: x.r.name,
          remote: x.r.remote,
          username: token.username,
          password: token.token,
        }));
      } catch (err) {
        // Known only after the first call: this host mints none (a regular Gitea token).
        if (git.capabilities.scopedTokens) throw err;
      }
    }
    const creds: RemoteCredential[] = [];
    for (const origin of new Set(specs.map((x) => x.url.origin))) {
      const got = await this.providerNodeCredentials(git, specs, origin);
      creds.push(...(JSON.parse(got?.[REMOTE_CREDS_ENV] ?? '[]') as RemoteCredential[]));
    }
    return creds;
  }

  /** The other hosts of a project's repos that mint tokens: a principal's tokens are revoked there too (VM-3117). */
  private tokenHosts(projectId: string): GitProvider[] {
    const { gitFor } = this.opts;
    if (!gitFor) return [];
    const rows = this.opts.repos.repos.list(projectId).filter((r) => r.host);
    const hosts = new Map(rows.map((r) => [r.host!, repoGit(gitFor, r)]));
    return [...hosts.values()].filter((g) => g.capabilities.scopedTokens);
  }

  /** Revokes a principal's tokens on every host of the project's repos, one call after the other. */
  private async revokeTokens(
    own: Pick<GitProvider, 'capabilities' | 'revokeScopedTokens'> | undefined,
    projectId: string | undefined,
    principal: string,
    names: readonly string[],
  ): Promise<void> {
    const hosts = [...(own ? [own] : []), ...(projectId ? this.tokenHosts(projectId) : [])];
    const done = await Promise.allSettled(
      hosts.map((g) => this.gitCall(principal, () => g.revokeScopedTokens(principal, names))),
    );
    const failed = done.find((d) => d.status === 'rejected');
    if (failed) throw failed.reason;
  }

  /** {@link issueRepoTokens} for the repos on the project's own provider. */
  private async issueProjectTokens(
    projectId: string,
    principal: string,
    repos: NodeRunStartMessage['run']['repos'],
    names: { read: string; push?: string },
  ): Promise<Record<string, string> | null> {
    const git = this.git(projectId);
    if (!git) return null;
    // Repos with their own credential are generic remotes (task 332): the provider has nothing to issue for them.
    // Only repos the provider provisioned for this project or the owner bound carry provider access: a remote a
    // controller added may be another project's repo (task 414).
    const granted = new Set(
      this.opts.repos.repos
        .list(projectId)
        .filter((r) => !r.credential && r.provider_access)
        .map((r) => r.name),
    );
    const onProvider = repos
      .filter((r) => granted.has(r.name))
      .map((r) => ({ r, url: parseUrl(r.remote) }))
      .filter((x): x is { r: (typeof repos)[number]; url: URL } => x.url !== null);
    const origin = onProvider[0]?.url.origin;
    if (!origin) return null;
    // A provider that mints no per-run tokens (a Gitea regular-mode token, task VM-178): the node clones, fetches and
    // pushes the repos with the provider's own credential, which never enters the container (like a repo credential).
    if (!git.capabilities.scopedTokens) return this.providerNodeCredentials(git, onProvider, origin);
    const access = onProvider.filter((x) => x.url.origin === origin).map(repoAccess);
    return this.gitCall(principal, async () => {
      let read: Awaited<ReturnType<typeof git.issueScopedToken>>;
      try {
        read = await git.issueScopedToken({ principal, repos: access, tokenName: names.read, scope: 'read' });
      } catch (err) {
        // The provider found out only now that it mints no run tokens (a Gitea token's mode is known after its
        // first call): fall back like above. Other failures stay failures.
        if (git.capabilities.scopedTokens) throw err;
        const fallback = await this.providerNodeCredentials(git, onProvider, origin);
        if (!fallback) throw err;
        return fallback;
      }
      this.addOwnSecret(names.read, read.token);
      const push =
        names.push && access.some((r) => r.access === 'write')
          ? await git.issueScopedToken({ principal, repos: access, tokenName: names.push, scope: 'write' })
          : undefined;
      if (push) this.addOwnSecret(names.read, push.token);
      return {
        VIBEM_GIT_USER: read.username,
        VIBEM_GIT_TOKEN: read.token,
        ...(push ? { VIBEM_GIT_PUSH_TOKEN: push.token } : {}),
        VIBEM_GIT_ORIGIN: origin,
        // The gitea MCP server's host (catalog `GITEA_HOST: ${VIBEM_GITEA_URL}`, task 292).
        ...(git.name === 'gitea' ? { VIBEM_GITEA_URL: origin } : {}),
      };
    });
  }

  /**
   * Node-only credentials for the project's repos on a provider without per-run tokens (task VM-178): the provider's
   * own identity per repo under {@link REMOTE_CREDS_ENV}, which the node strips before the container starts. The run
   * itself gets no provider credential (it cannot fetch from inside, like generic remotes); the node clones, fetches
   * and pushes the run branch. Null when the provider has no identity to hand out.
   */
  private async providerNodeCredentials(
    git: NonNullable<NodeRunDispatcherOptions['git']>,
    onProvider: readonly { r: NodeRunStartMessage['run']['repos'][number]; url: URL }[],
    origin: string,
  ): Promise<Record<string, string> | null> {
    const cred = await git.gitCredential?.();
    if (!cred) return null;
    this.opts.redactor?.addSecret(cred.password);
    const creds: RemoteCredential[] = onProvider
      .filter((x) => x.url.origin === origin)
      .map((x) => ({ repo: x.r.name, remote: x.r.remote, username: cred.username, password: cred.password }));
    return { [REMOTE_CREDS_ENV]: JSON.stringify(creds) };
  }

  /** The run ended: forget its git credentials and revoke its tokens at the provider (best effort, task 238). */
  private endGit(runId: string): void {
    this.gitEnv.delete(runId);
    this.opts.repos.gitGrants?.forgetEnv(runId);
    this.retireSecrets(runId);
    this.retireSecrets(runGitTokenNames(runId).read);
    this.opts.readProxy?.revoke(runId);
    const run = this.opts.repos.runs.get(runId);
    const git = run ? this.git(run.project_id) : this.opts.git;
    // The principal is the project's slug; after a master restart the in-memory map is empty, but the names derive
    // from the run id, so the run's tokens are still revoked (and only its own, task 505).
    const principal =
      this.gitPrincipal.get(runId) ?? (run ? this.opts.repos.projects.get(run.project_id)?.slug : undefined);
    this.gitPrincipal.delete(runId);
    // A danger session's tokens of other projects' machine accounts (task VM-548).
    for (const extra of this.dangerPrincipals.get(runId) ?? []) {
      const own = this.git(extra.projectId);
      if (!own?.capabilities.scopedTokens) continue;
      const n = runGitTokenNames(runId);
      void this.gitCall(extra.slug, () => own.revokeScopedTokens(extra.slug, [n.read, n.push])).catch(() => undefined);
    }
    this.dangerPrincipals.delete(runId);
    this.dangerPlans.delete(runId);
    if (!principal) return;
    const names = runGitTokenNames(runId);
    const own = git?.capabilities.scopedTokens ? git : undefined;
    void this.revokeTokens(own, run?.project_id, principal, [names.read, names.push]).catch((err: unknown) =>
      this.opts.log?.('run git tokens could not be revoked', {
        run_id: runId,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }

  /** Registers a secret with the redactor under its owner (a run id, or a script's/terminal's token name). */
  private addOwnSecret(owner: string, value: string): void {
    this.opts.redactor?.addSecret(value);
    const list = this.ownSecrets.get(owner) ?? [];
    list.push(value);
    this.ownSecrets.set(owner, list);
  }

  /**
   * The owner's tokens are revoked (VM-688): its secrets leave the redactor {@link SECRET_RETIRE_MS} later — late log
   * and transcript lines are still redacted, and the redactor no longer grows by a few values per run (every string it
   * redacts was checked against every token of every run since the start).
   */
  private retireSecrets(owner: string): void {
    const now = this.now();
    const values = this.ownSecrets.get(owner);
    this.ownSecrets.delete(owner);
    if (values?.length) this.retiring.push({ at: now, values });
    while (this.retiring.length && now - this.retiring[0]!.at >= SECRET_RETIRE_MS) {
      for (const v of this.retiring.shift()!.values) this.opts.redactor?.removeSecret(v);
    }
  }

  /** Secrets registered per owner and not yet removed from the redactor (tests). */
  get ownSecretCount(): number {
    let n = this.retiring.reduce((sum, r) => sum + r.values.length, 0);
    for (const v of this.ownSecrets.values()) n += v.length;
    return n;
  }

  /** Runs `fn` after the principal's earlier git token calls (each call's failure stays its own). */
  /** Runs `fn` in the principal's queue of token calls (task VM-795: re-issuing a project's machine account). */
  queueGitCall<T>(principal: string, fn: () => Promise<T>): Promise<T> {
    return this.gitCall(principal, fn);
  }

  private gitCall<T>(principal: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.gitQueue.get(principal) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.catch(() => undefined);
    this.gitQueue.set(principal, settled);
    void settled.then(() => {
      if (this.gitQueue.get(principal) === settled) this.gitQueue.delete(principal);
    });
    return next;
  }

  /** Waits for queued git token calls (tests). */
  async gitSettled(): Promise<void> {
    await Promise.all([...this.gitQueue.values()]);
  }

  private payload(run: Run): { payload: NodeRunStartMessage['run']; context: AssembledContext; task: Task | null } {
    const { repos } = this.opts;
    const project = repos.projects.get(run.project_id);
    if (!project) throw new Error('the run has no project');
    // A full-access run (task VM-36) keeps its mode for its life: network full, every action allowed.
    const resolved = resolveConfig({
      global: (repos.config.get()?.data ?? {}) as ConfigOverrides,
      project: project.config_overrides as ConfigOverrides,
    }).config;
    const config = run.full_access ? withFullAccess({ ...resolved, full_access: true }) : resolved;
    const mode = run.mode === 'test' || run.mode === 'merge' ? run.mode : 'dev';
    const projectRepos = repos.repos.list(project.id);
    const workspace = projectRepos.find((r) => r.role === 'workspace');
    // Danger mode (task VM-548): the global controller's host session also gets the configured projects' repos and
    // the companion repo.
    const danger =
      project.internal &&
      run.mode === 'controller' &&
      run.full_access &&
      dangerActive(resolved, 'danger_mode', this.now())
        ? dangerRepoPlan(resolved, projectRepos, {
            project: (slug) => repos.projects.getBySlug(slug) ?? undefined,
            repos: (id) => repos.repos.list(id),
          })
        : null;
    if (danger && (danger.specs.length > 0 || danger.notes.length > 0)) this.dangerPlans.set(run.id, danger);
    else this.dangerPlans.delete(run.id);
    // A manual chat works on its own branch (task 80), so it never mixes with a run's work.
    const branch = runBranch(run, workspace);
    const account = run.account_id ? repos.accounts.get(run.account_id) : undefined;
    // The prompt builder's "no network" also narrows the runtime (task 309): full egress becomes the allowlist
    // (package registries + the master and git provider the node adds).
    const configured = config.network[mode];
    const network =
      config.prompt_builder[mode].forbid.includes('network') && configured.policy === 'full'
        ? { ...configured, policy: 'allowlist' as const }
        : configured;
    const { task, ...context } = this.context(
      run,
      project,
      config.context.dynamic_budget_tokens,
      // A test pass verifies at most TEST_RUN_MAX_TASKS of its cycle (VM-1606, fixed since VM-1786).
      run.mode === 'merge' ? config.prompt_builder.merge.max_tasks : TEST_RUN_MAX_TASKS,
      INTERACTIVE_MODES.has(run.mode) ? null : config.modes[mode],
      // The danger session's "Host admin" rules (task VM-474).
      danger
        ? hostAdminBlock({
            controllers: resolved.controllers,
            companion: danger.companion !== null,
            node: resolved.controllers.danger_mode_node
              ? ((run.node_id ? repos.nodes?.get(run.node_id)?.name : undefined) ??
                resolved.controllers.danger_mode_node)
              : null,
          })
        : null,
    );
    // Worktree context providers on the node (task 164): repo map + code search for the task's terms.
    const { repo_map_tokens, code_search_tokens } = config.context;
    const worktreeContext =
      repo_map_tokens > 0 || code_search_tokens > 0
        ? { terms: taskTerms(task), repo_map_tokens, code_search_tokens }
        : null;
    // The project's tool list (`tools.project`): its npm tools and MCP servers are installed before the run (VM-896).
    const listed = entryRunInstalls(config.tools.project, config.tools.custom);
    const payload: NodeRunStartMessage['run'] = {
      id: run.id,
      project_id: project.id,
      project_slug: project.slug,
      mode: run.mode,
      provider: run.provider,
      model: run.model,
      effort: run.effort,
      as_root: run.as_root,
      ...(run.full_access ? { full_access: true as const } : {}),
      ...(run.runtime === 'host' ? { runtime: 'host' as const } : {}),
      // Every node runs the master's run image when it has it or can pull it (task VM-298); host runs have none.
      ...(run.runtime !== 'host' && this.opts.masterRunImage ? { master_image: this.opts.masterRunImage } : {}),
      // The project's host setup script (task VM-33): host runs only; the node runs it once per script hash.
      ...(run.runtime === 'host' && config.host_setup?.trim()
        ? {
            host_setup: {
              script: config.host_setup,
              sha256: createHash('sha256').update(config.host_setup).digest('hex'),
            },
          }
        : {}),
      // The owner's root setup (task VM-35): host runs only; the node runs it as root once per node and hash.
      ...(run.runtime === 'host' && config.host_root_setup?.trim()
        ? {
            host_root_setup: {
              script: config.host_root_setup,
              sha256: createHash('sha256').update(config.host_root_setup).digest('hex'),
            },
          }
        : {}),
      prompt: context.prompt,
      ...(worktreeContext ? { context: worktreeContext } : {}),
      resume_session: null,
      // Controller and chat sessions stay open across messages and go idle after a quiet spell (tasks 359, 360).
      ...(isInteractive(run) ? { interactive: { idle_minutes: sleepAfterMinutes(run, config) } } : {}),
      // The global controller's chats share one worker container on their node (VM-2121); host runs keep a unit each.
      ...(run.mode === 'controller' && project.internal && run.runtime !== 'host'
        ? { share_key: controllerShareKey(project.id) }
        : {}),
      // Work runs keep their session on a usage limit after working a while (VM-1677): resumed, not restarted.
      ...(isInteractive(run) ? {} : { limit_keep: { after_s: this.opts.limitKeepAfterS ?? LIMIT_KEEP_AFTER_S } }),
      // A workshop's chats commit the folder of files after every turn (SPEC §17.34, task 439).
      ...(run.mode === 'chat' && project.kind === 'workshop' ? { autocommit: true } : {}),
      // The project's commit identity (task VM-1337): the session's git [user] and its auto-commits.
      git_identity: { ...config.git.identity },
      branch,
      // Controller and chat sessions never time out (owner decision, task VM-87): they go idle and resume instead.
      max_run_minutes: INTERACTIVE_MODES.has(run.mode) ? null : config.modes[mode].max_run_minutes,
      // Time-left warning (task VM-169): derived from the limit (VM-1601); 0 = none.
      ...(INTERACTIVE_MODES.has(run.mode) || !warnBefore(config.modes[mode])
        ? {}
        : { warn_before_minutes: warnBefore(config.modes[mode]) }),
      // Work runs wait for a pending background job at most this long after a result (task VM-338).
      ...(INTERACTIVE_MODES.has(run.mode) ? {} : { background_hold_minutes: RUN_BACKGROUND_HOLD_MINUTES }),
      // A finished session that does not exit is stopped with its leftovers this long after its result (task VM-966).
      ...(INTERACTIVE_MODES.has(run.mode) ? {} : { leftover_grace_minutes: RUN_LEFTOVER_GRACE_MINUTES }),
      // Docker limits of the run (task 212), resolved for its node at placement (VM-130); runs from before carry none
      // and use the current config (automatic limits as the fixed defaults of that time).
      resources: (({ memory_mb, cpus, pids, disk_gb }) => ({ mem_limit_mb: memory_mb, cpus, pids, disk_gb }))(
        run.resources?.limits ?? {
          ...config.resources.limits,
          cpus: config.resources.limits.cpus ?? AUTO_LIMIT_UNKNOWN_NODE.cpus,
          memory_mb: config.resources.limits.memory_mb ?? AUTO_LIMIT_UNKNOWN_NODE.memory_mb,
        },
      ),
      network: { policy: network.policy, allow: [...network.allow] },
      // A filtered Docker socket for test stacks (task 97; owner-only config). Host runs have none.
      ...(config.docker_in_run.enabled && run.runtime !== 'host'
        ? { docker_in_run: dockerInRunBudget(config.docker_in_run.mem_limit_mb, run.resources?.services) }
        : {}),
      account: account ? { id: account.id, name: account.name, node_login: account.secret === null } : null,
      // Tool versions the project pins (task 280); its nixpkgs-commit pins are the packages' (VM-1732).
      ...((pins) => (Object.keys(pins).length ? { tools: pins } : {}))(pinsOfKind(config.tools.pins, 'version')),
      ...((needs) => (needs.length ? { needs } : {}))(
        this.needs(
          run,
          [...config.tools.require, ...listed.tools],
          [
            ...this.mcpServers(run, project.id, config.mcp[configModeOf(run.mode)]),
            ...this.listedMcp(project.id, listed.mcp),
          ],
        ),
      ),
      // MCP servers a node installs (task 257): installed when missing, on the session PATH at their pinned version;
      // also the `mcp` entries of the project's tool list (VM-896), configured for the session or not.
      ...((installs) => (installs.length ? { mcp_installs: installs } : {}))([
        ...new Map(
          [
            ...this.mcpServers(run, project.id, config.mcp[configModeOf(run.mode)]),
            ...this.listedMcp(project.id, listed.mcp),
          ]
            .filter(nodeInstallable)
            .map((e) => [e.name, { name: e.name, command: e.command, install: e.install }] as const),
        ).values(),
      ]),
      // What the provider CLI is told (task 292): the node resolves the references and renders the config.
      ...((servers) => (servers.length ? { mcp_servers: servers } : {}))(
        this.mcpServers(run, project.id, config.mcp[configModeOf(run.mode)]).map((e) => ({
          name: e.name,
          transport: e.transport,
          command: e.command,
          args: [...e.args],
          url: e.url,
          // A run's own mode's servers and vibem tool set (controller/chat: `mcp.controller`, task 76).
          // External secret refs (VM-1217) reach the node under their session env name (`secretEnvName`).
          env: mapValues(sessionMcpEnv(e, config, run.mode, { global: project.internal }), nodeSecretRefs),
          headers: mapValues(e.headers, nodeSecretRefs),
          tool_allowlist: [...e.tool_allowlist],
        })),
      ),
      // Skills of the mode (task 145): project > global > built-in; unknown names are skipped.
      ...((skills) => (skills.length ? { skills } : {}))(this.runSkills(project, run.mode)),
      repos: [...projectRepos.map(runStartRepo), ...(danger?.specs ?? [])],
    };
    return { payload, context, task };
  }

  private runSkills(project: Project, mode: Run['mode']): RunSkill[] {
    if (!this.opts.skills) return [];
    const { skills, missing } = this.opts.skills.forRun(project, mode);
    if (missing.length) this.opts.log?.(`skills not found for ${mode} runs of ${project.slug}: ${missing.join(', ')}`);
    return skills;
  }

  /**
   * Tools the run needs on its node besides the provider CLI (task 288): config `tools.require` and the `tool` entries
   * of `tools.project` (VM-896: `tools.require` reads as its alias), plus those of the MCP servers it installs (the
   * enabled stdio servers of its mode and the list's `mcp` entries; the browser MCPs need Playwright's Chromium).
   */
  private needs(run: Run, require: readonly string[], servers: readonly McpServer[]): string[] {
    const needs = new Set(require);
    for (const entry of servers) {
      for (const tool of MCP_COMMAND_TOOLS[entry.command ?? ''] ?? []) needs.add(tool);
    }
    needs.delete(run.provider);
    return [...needs].sort();
  }

  /** Enabled MCP catalog servers a project's tool list names (any provider: they are installed, not configured). */
  private listedMcp(projectId: string, names: readonly string[]): McpServer[] {
    return names
      .map((name) => this.opts.repos.mcpCatalog?.get(name))
      .filter((e): e is McpServer => !!e && e.enabled)
      .filter((e) => e.scope !== 'project' || e.project_id === projectId);
  }

  /** Enabled MCP entries of the run's mode it may use (provider, project scope). */
  private mcpServers(run: Run, projectId: string, mcp: readonly string[]): McpServer[] {
    // The default list's repo host server follows the project's repo host (VM-1666).
    const names = repoHostMcp(run.mode, mcp, this.git(projectId)?.name).names;
    return (
      [...new Set(names)]
        .map((name) => this.opts.repos.mcpCatalog?.get(name))
        .filter((e): e is McpServer => !!e && e.enabled && mcpServesProvider(e.providers, run.provider))
        .filter((e) => e.scope !== 'project' || e.project_id === projectId)
        // Servers that need the Gitea URL only exist for runs on a gitea provider (task 327: not on builtin/none).
        .filter((e) => usableWithGit(e, this.git(projectId)?.name))
        .concat(
          (this.opts.integrationMcp?.entries(projectId, run.mode) ?? []).filter((e) =>
            mcpServesProvider(e.providers, run.provider),
          ),
        )
    );
  }

  /**
   * One merge run merges every pending branch (VM-327): besides its first merge task it starts every other `ready`
   * merge task of the project (oldest first, up to `prompt_builder.merge.max_tasks` in all), so they are its tasks and
   * no second merge run is started for them; the prompt lists them with their branches and shared files.
   */
  private claimMergeBatch(run: Run, projectId: string, first: Task, max: number): Task[] {
    const { repos } = this.opts;
    const held = new Set([first.id, ...run.task_ids]);
    const mine = repos.tasks
      .getMany(run.task_ids)
      .filter((t) => t.id !== first.id && t.type === 'merge' && t.status === 'in_progress');
    const ready = repos.tasks
      .list(projectId, { status: 'ready' })
      .filter((t) => t.type === 'merge' && !held.has(t.id))
      .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.key.localeCompare(b.key, 'en', { numeric: true }));
    const out = [...mine];
    for (const t of ready) {
      if (out.length >= max - 1) break;
      if (!this.opts.startTask) {
        out.push(t);
        continue;
      }
      try {
        out.push(this.opts.startTask(t, run));
      } catch (err) {
        this.opts.log?.('starting a batched merge task failed', {
          run_id: run.id,
          task: t.key,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return out;
  }

  /**
   * The run's permissions summary for its prompt (task VM-902): a run's as they are fixed at its start (its stamp, or
   * the snapshot the start stamps right after this), a controller's live (its token is not stamped).
   */
  private permissionsText(run: Run, project: Project): string | null {
    const service = new PermissionService(this.opts.repos, this.now);
    if (run.mode === 'controller') {
      const role = project.internal ? 'global_controller' : 'project_controller';
      const layers = liveLayers(this.opts.repos, project.internal ? null : project.id);
      return permissionsSummary(role, effectivePermissions(layers, role), { live: true });
    }
    const snapshot = run.stamps.permissions ?? service.snapshotFor(run.id, new Date(this.now()).toISOString());
    if (!snapshot) return null;
    const layers = service.layers({ role: snapshot.role, project: run.project_id, snapshot });
    return permissionsSummary(snapshot.role, effectivePermissions(layers, snapshot.role), { runId: run.id });
  }

  /** Inputs of the run's prompt from the stores, assembled by {@link assembleContext} (SPEC §6.3, task 46). */
  private context(
    run: Run,
    project: Project,
    budget: number,
    /** Most tasks of a test run's review queue (task 532) or of a merge run's batch (VM-327). */
    queueMaxTasks = 10,
    limits: { max_run_minutes: number } | null = null,
    /** Appended to the harness: the danger session's "Host admin" block (task VM-474). */
    hostAdmin: string | null = null,
  ): AssembledContext & { task: Task | null } {
    const { repos } = this.opts;
    // A pipeline `agent` step's run (VM-1190): the step's instruction instead of the mode's task loop.
    const step = run.pipeline_step ?? null;
    const work = step
      ? null
      : run.mode === 'test' ||
          run.mode === 'merge' ||
          run.mode === 'dev' ||
          run.mode === 'research' ||
          run.mode === 'design'
        ? run.mode
        : null;
    // The harness: work modes are assembled by the prompt builder (options, additional instructions, an owner-edited
    // mode prompt; task 142); other modes use their stored prompt (project, else global; task 44).
    // The global controller (internal project, task 77): its project's prompt, else the built-in global harness.
    // Parallel test sessions (VM-657): a `tasks` session is told which run is the pass's gate session.
    const gateRunId =
      run.test_role === 'tasks'
        ? (repos.runs
            .list({ project_id: project.id, mode: 'test' })
            .find((r) => r.test_role === 'gate' && ['queued', 'starting', 'running', 'idle'].includes(r.status))?.id ??
          null)
        : null;
    const harness = work
      ? effectiveHarness(
          repos,
          project,
          work,
          undefined,
          run.test_role ? { role: run.test_role, gateRunId } : undefined,
        ).text
      : ((
          repos.prompts?.list(project.id).find((p) => p.name === run.mode) ??
          (project.internal && run.mode === 'controller'
            ? undefined
            : repos.prompts?.list(null).find((p) => p.name === run.mode))
        )?.body ??
        (project.internal && run.mode === 'controller'
          ? globalControllerHarness(globalControllerChatLimit(repos.config))
          : // A chat without a stored prompt still gets the chat harness, never the task loop (VM-813).
            run.mode === 'chat'
            ? HARNESS_DEFAULTS.chat
            : null));
    const stepHarness = step ? pipelineStepHarness(step, run.mode) : null;
    let harnessText = stepHarness ?? (hostAdmin ? `${(harness ?? '').trimEnd()}\n\n${hostAdmin}`.trimStart() : harness);
    // Merge runs follow the project's agent-editable merge rules (task 52).
    const mergeRules =
      run.mode === 'merge' ? repos.prompts?.list(project.id).find((p) => p.name === MERGE_RULES_PROMPT)?.body : null;
    let task: Task | null = null;
    let answers: InboxItem[] = [];
    if (work && this.opts.nextTask) ({ task, answers } = this.opts.nextTask(project.id, work, run.id));
    else if (run.task_ids[0] && !step) task = repos.tasks.get(run.task_ids[0]) ?? null;
    // A merge run's task is started at dispatch (VM-195); so is a dev run's first task (VM-1606) unless the direct-mode
    // dev phase closed (VM-1786) or the review queue is full (VM-2126): a queued run holds its task, and parallel runs never take the same one.
    const startNow =
      task?.status === 'ready' &&
      (run.mode === 'merge' ||
        (run.mode === 'dev' &&
          !step &&
          (run.task_ids.includes(task.id) || (run.task_ids.length === 0 && devGate(repos, project) === null))));
    if (task && startNow && this.opts.startTask) {
      try {
        task = this.opts.startTask(task, run);
      } catch (err) {
        this.opts.log?.(`starting the ${run.mode} task failed`, {
          run_id: run.id,
          task: task.key,
          error: err instanceof Error ? err.message : String(err),
        });
        task = null;
        answers = [];
      }
    }
    // A dev run's research or design task (VM-1839): that kind's rules follow the dev harness.
    if (run.mode === 'dev' && task && !step && harnessText) {
      const config = projectConfigOf(repos, project.id);
      const kind = kindOfType(sideRoutes(config), task.type);
      if (kind) harnessText = `${harnessText.trimEnd()}\n\n${sideKindRules(kind, config)}`;
    }
    // Entries whose subject is over (or whose expiry passed) go stale first and stay out of the prompt (VM-1595).
    if (repos.memory && repos.lanes) {
      sweepStaleMemory(
        {
          repos: { memory: repos.memory, tasks: repos.tasks, lanes: repos.lanes },
          now: () => this.now(),
          ...(this.opts.events ? { events: this.opts.events } : {}),
        },
        project.id,
      );
    }
    const memory = repos.memory?.list(project.id, { current_only: true }) ?? [];
    // A test run sees the whole review queue (task 532), oldest first, so one session verifies all of it — beside dev
    // (VM-183) only the tasks merged when it started.
    const scope = run.mode === 'test' ? testRunScope(repos, run) : null;
    // Parallel test sessions (VM-333): tasks other active test sessions hold are theirs.
    const others = run.mode === 'test' ? claimedByOtherTests(repos, project.id, run.id) : null;
    // Review tasks whose work is not merged yet (VM-529) are not in the queue either.
    const unmerged = run.mode === 'test' ? unmergedReview(repos, project.id, this.now(), run.id) : null;
    // Designs waiting for their review item are the reviewer's (VM-218).
    const designReview = run.mode === 'test' ? awaitingDesignReview(repos, project.id) : null;
    const queue =
      run.mode === 'test' && !step
        ? repos.tasks
            .list(project.id, { status: 'review' })
            .filter(
              (t) =>
                t.id !== task?.id &&
                (!scope || scope(t)) &&
                !others?.has(t.id) &&
                !unmerged?.has(t.id) &&
                !designReview?.has(t.id) &&
                t.depends_on.every((id) => {
                  const dep = repos.tasks.get(id);
                  if (supersededMerge(repos, dep)) return true;
                  // A dependency in review counts once its work is merged (VM-923), a cancelled one (VM-2175) at
                  // once, as in `next`.
                  return (
                    dependencySatisfied(dep, TEST_DEPENDENCY_MET) &&
                    !unmergedDependency(repos, dep!, unmerged ?? new Map())
                  );
                }),
            )
            .sort(
              (a, b) => a.created_at.localeCompare(b.created_at) || a.key.localeCompare(b.key, 'en', { numeric: true }),
            )
            .slice(0, Math.max(0, queueMaxTasks - (task?.status === 'review' ? 1 : 0)))
        : run.mode === 'merge' && task
          ? this.claimMergeBatch(run, project.id, task, queueMaxTasks)
          : [];
    const assembled = assembleContext({
      run: { id: run.id, mode: run.mode },
      // Checks by touched path (VM-1745): a test run gets the ones of its queue's merged paths.
      ...(run.mode === 'test'
        ? {
            pathChecks: resolveConfig({
              global: (repos.config.get()?.data ?? {}) as ConfigOverrides,
              project: project.config_overrides as ConfigOverrides,
            }).config.verification.paths,
          }
        : {}),
      // The run starts right after this: its deadline is now + the mode's limit (task VM-84).
      ...(limits
        ? {
            deadline: {
              at: new Date(this.now() + limits.max_run_minutes * 60_000).toISOString(),
              limit_minutes: limits.max_run_minutes,
              min_minutes_for_new_task: runTimings(limits.max_run_minutes).min_minutes_for_new_task,
            },
          }
        : {}),
      project,
      // Which container platforms the run's node runs (task VM-509), from its last heartbeat.
      ...((n) => (n ? { node: { name: n.name, platforms: n.last_heartbeat?.system?.platforms ?? null } } : {}))(
        run.node_id ? repos.nodes?.get(run.node_id) : undefined,
      ),
      // Where each repo is and whether the platform merges it after the run (task VM-153).
      repos: repos.repos
        .list(project.id)
        .map((r) => ({ name: r.name, path: r.path, role: r.role, merge_to: r.merge_to, readonly: r.readonly })),
      harness: harnessText,
      mergeRules: mergeRules ?? null,
      // What the run's role may do, ask for and may not do (task VM-902).
      permissions: this.permissionsText(run, project),
      state: memory.find((m) => m.kind === 'state') ?? null,
      task,
      answers,
      // The approved designs a dev task depends on (VM-218): its run matches them.
      ...(task && run.mode === 'dev' ? { designs: approvedDesigns(repos, task) } : {}),
      ...(queue.length ? { queue, queueAnswers: answersByTask(repos, project.id, queue) } : {}),
      // Heads-ups other runs posted to the lane since its last merge (task VM-882).
      ...(run.mode === 'dev' && run.lane_id ? laneNotices(repos, run.project_id, run.lane_id) : {}),
      // Project controllers see the open tasks nobody gave a milestone (VM-340).
      ...(run.mode === 'controller' && !project.internal
        ? {
            noMilestone: repos.tasks
              .list(project.id, { status: [...OPEN_FOR_MILESTONE] })
              .filter((t) => t.milestone_id === null)
              .reverse()
              .map((t) => t.key),
          }
        : {}),
      memory,
      lastSummary: step
        ? null
        : summaryOnRun(run)
          ? lastRunSummary(repos, run)
          : (memory.find(
              (m) =>
                m.kind === 'run_summary' &&
                m.tags.includes(run.mode) &&
                !m.tags.includes(runTag(run.id)) &&
                sameControllerChat(run, m.tags, (id) => repos.runs.get(id)?.chat_id),
            ) ?? null),
      // Workshop chats start with the last few chats' summaries (task 440).
      ...(run.mode === 'chat' && project.kind === 'workshop'
        ? {
            recentSummaries: memory
              .filter((m) => m.kind === 'run_summary' && m.tags.includes('chat') && !m.tags.includes(runTag(run.id)))
              .slice(0, WORKSHOP_CHAT_SUMMARIES),
          }
        : {}),
      budgetTokens: budget,
    });
    return { ...assembled, task };
  }
}

/**
 * Whether a controller summary belongs to the run's own global controller chat (VM-2120): a chat's session starts from
 * its chat's summary, the main chat's from the main chat's. The summarised session (`run:<id>`, through `chatOfRun`)
 * decides — its chat moves when the owner makes another chat the main one (VM-2117) —, else the summary's tag
 * (`chat:<id>`; none for the main chat). Other modes: always.
 */
export function sameControllerChat(
  run: Pick<Run, 'mode' | 'chat_id'>,
  tags: readonly string[],
  chatOfRun?: (runId: string) => string | null | undefined,
): boolean {
  if (run.mode !== 'controller') return true;
  const summarised = tags.find((t) => t.startsWith('run:'))?.slice(4);
  const chat = summarised && chatOfRun ? chatOfRun(summarised.toUpperCase()) : undefined;
  if (chat !== undefined) return (chat ?? null) === (run.chat_id ?? null);
  return run.chat_id ? tags.includes(controllerChatTag(run.chat_id)) : !tags.some((t) => t.startsWith('chat:'));
}

/** The shared session container key of a project's controller chats (VM-2121; `run.start.share_key`). */
export function controllerShareKey(projectId: string): string {
  return `controller-${projectId.toLowerCase()}`;
}

/** Task statuses that still need a milestone (VM-340): not settled. */
const OPEN_FOR_MILESTONE = ['backlog', 'ready', 'in_progress', 'review', 'verified', 'blocked', 'waiting'] as const;

/** Answered inbox items of the project linked to each of `tasks` (task VM-140: the test run's whole queue). */
function answersByTask(
  repos: { inbox?: { list(f: { project_id: string; status: 'answered' }): InboxItem[] } | undefined },
  projectId: string,
  tasks: readonly Task[],
): Map<string, InboxItem[]> {
  const ids = new Set(tasks.map((t) => t.id));
  const out = new Map<string, InboxItem[]>();
  for (const item of repos.inbox?.list({ project_id: projectId, status: 'answered' }) ?? []) {
    for (const id of item.task_ids) {
      if (ids.has(id)) out.set(id, [...(out.get(id) ?? []), item]);
    }
  }
  return out;
}

/** Earlier chat summaries a workshop chat's prompt carries (task 440). */
const WORKSHOP_CHAT_SUMMARIES = 3;

function parseUrl(remote: string): URL | null {
  if (!/^https?:\/\//.test(remote)) return null;
  try {
    return new URL(remote);
  } catch {
    return null;
  }
}

/** A repo as the node clones it (`run.start`, `git.merge`): no credentials, those travel separately. */
export function runStartRepo(r: Repo): NodeRunStartMessage['run']['repos'][number] {
  return {
    name: r.name,
    role: r.role,
    remote: r.remote,
    path: r.path,
    default_branch: r.default_branch,
    merge_to: r.merge_to,
    readonly: r.readonly,
    push_allow: r.push_allow,
    push_deny: r.push_deny,
  };
}

/** A file attached to a task, read for a run on it (task VM-150). */
export interface TaskFile {
  name: string;
  mime: string;
  kind: 'image' | 'file';
  size: number;
  /** The bytes as base64; absent for a large file the node streams from the store (task VM-2106, protocol 49). */
  data?: string;
  artifact_id: string;
}

/** A task's files for a run: those within the limits, and how many were left out. */
export interface TaskFiles {
  files: TaskFile[];
  skipped: number;
}

/** The node attachments of a task's files: `attachments/task-<KEY>/<name>` (the name in ASCII). */
export function taskFileAttachments(key: string, files: readonly TaskFile[]): NodeAttachment[] {
  return files.map((f) => ({
    path: `${taskAttachmentDir(key)}/${attachmentPathName(f.name)}`,
    mime: f.mime,
    kind: f.kind,
    ...(f.data !== undefined ? { data: f.data } : { size: f.size }),
    artifact_id: f.artifact_id,
  }));
}

/** Names of project files the prompt lists. */
const PROJECT_FILES_NAMED = 20;

/** What the prompt says about the project's files (VM-3075). */
export function projectFilesNote(
  files: RunProjectFiles,
  top: readonly { name: string; dir: boolean; size: number }[],
): string {
  const shown = top.slice(0, PROJECT_FILES_NAMED);
  return [
    '## Project files',
    `Large files of this project are at ${PROJECT_FILES_PATH} (env ${PROJECT_FILES_ENV}), read-only and not in git ` +
      `(${files.files} files, ${projectFilesSize(files.bytes)}); copy what you must change. At the top:`,
    ...shown.map((e) => `- ${e.name}${e.dir ? '/' : ''} (${projectFilesSize(e.size)})`),
    ...(top.length > shown.length ? ['- …'] : []),
  ].join('\n');
}

/** What the prompt says about the task's files (task VM-150). */
export function taskFilesNote(key: string, { files, skipped }: TaskFiles): string {
  const dir = taskAttachmentDir(key);
  const lines = [`## Files attached to ${key}`];
  if (files.length) {
    lines.push(
      'The owner attached these files to the task; they are in your workspace (git-excluded, not committed):',
      ...files.map(
        (f) =>
          `- ${dir}/${attachmentPathName(f.name)} (${f.mime}, ${sizeLabel(f.size)})${givenName(f.name)}${f.kind === 'image' ? ' — also sent to you as an image' : ''}`,
      ),
    );
  }
  if (skipped) {
    lines.push(
      `${skipped === 1 ? 'One more file is' : `${skipped} more files are`} attached but over the attachment limits of a prompt.`,
    );
  }
  lines.push(`\`vibem task files ${key}\` saves them (again) into ${dir}/; use it for every later task you take too.`);
  return lines.join('\n');
}

/** The time-left warning of a work run (task VM-169): `min(15, ⌊limit / 4⌋)` (VM-1601); 0 = none. */
export function warnBefore(mode: { max_run_minutes: number }): number {
  return runTimings(mode.max_run_minutes).warn_before_minutes;
}

/** The session branch of a run (a manual chat works on its own branch, task 80; else the workspace repo's pattern). */
export function runBranch(
  run: Pick<Run, 'id' | 'mode'>,
  workspace: { agent_branch_pattern?: string | null } | undefined,
): string {
  return run.mode === 'chat'
    ? `vibem/chat-${run.id}`
    : (workspace?.agent_branch_pattern ?? 'vibem/run-{run}').replace('{run}', run.id);
}

/** The per-container pids cap of Docker-in-run siblings without a reservation (node proxy default). */
export const DOCKER_IN_RUN_PIDS = 1024;

/**
 * The run's Docker-in-run budget (task VM-860): the config's memory, raised to the test services the run reserved
 * (a runbook's `requires.resources`), and a per-container pids cap above the node's default when they need more.
 */
export function dockerInRunBudget(
  memLimitMb: number,
  services: { memory_mb: number; pids: number } | undefined,
): { mem_limit_mb: number; max_pids?: number } {
  const mem = Math.max(memLimitMb, Math.ceil(services?.memory_mb ?? 0));
  const pids = Math.ceil(services?.pids ?? 0);
  return { mem_limit_mb: mem, ...(pids > DOCKER_IN_RUN_PIDS ? { max_pids: pids } : {}) };
}

/**
 * The notices posted to a lane (task VM-882, `vibem notice --lane`) that no merge of the lane has passed yet: created
 * after the newest `run.merged` of a run of that lane. Oldest first; none → nothing.
 */
export function laneNotices(
  repos: Pick<Repositories, 'runs'> & Partial<Pick<Repositories, 'inbox' | 'lanes' | 'events'>>,
  projectId: string,
  laneId: string,
): { notices: NonNullable<ContextInput['notices']> } | Record<string, never> {
  const key = `${NOTICE_LANE_PREFIX}${laneId}`;
  const items = (repos.inbox?.list({ project_id: projectId, type: 'notice' }) ?? []).filter((i) => i.dedup_key === key);
  if (!items.length) return {};
  const oldest = items.reduce((a, i) => (i.created_at < a ? i.created_at : a), items[0]!.created_at);
  const lastMerge = (repos.events?.list({ type: 'run.merged', project_id: projectId, since: oldest }) ?? [])
    .filter((e) => e.run_id && repos.runs.get(e.run_id)?.lane_id === laneId)
    .reduce<string | null>((a, e) => (a === null || e.ts > a ? e.ts : a), null);
  const shown = items
    .filter((i) => lastMerge === null || i.created_at > lastMerge)
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  if (!shown.length) return {};
  const lane = repos.lanes?.get(laneId);
  return {
    notices: {
      lane: lane?.key ?? laneId,
      items: shown.map((i) => ({ id: i.id, by: i.created_by, at: i.created_at, text: i.context || i.title })),
    },
  };
}

/** A repo of a run on a git provider, with its parsed remote. */
interface OnProvider {
  r: NodeRunStartMessage['run']['repos'][number];
  url: URL;
}

/** What a run may do with a repo, by its name at the provider. */
function repoAccess(x: OnProvider): { name: string; access: 'read' | 'write' } {
  return {
    name: x.url.pathname
      .split('/')
      .pop()!
      .replace(/\.git$/, ''),
    access: x.r.readonly || x.r.role === 'reference' ? 'read' : 'write',
  };
}
