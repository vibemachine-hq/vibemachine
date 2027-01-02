/**
 * Run sessions on the node (task 268, part 2 of 42; SPEC §6.1): `run.start` from the master → workspace (session
 * worktrees on `vibem/run-<id>`), node-login account lease + node data dir mounts, the session env from the master
 * (`secrets.request`: run token, account credential, vault secrets), network plan, the provider CLI in the run
 * container; its output lines are parsed by the provider adapter and streamed as `run.event`; the exit is reported
 * as `run.exit` with an outcome. Post-run git (commits, push) is task 269.
 */
import {
  CLONE_FAILED_EXIT,
  CloneStepTracker,
  cloneExitReason,
  watchCloneStep,
  type CloneProbe,
  type CloneWatchLimits,
} from './clone-plan.js';
import { exitPeak, type RunPeaks } from './run-peaks.js';
import { ProjectFilesNoSpace, type MasterGet, type ProjectFilesCache } from './project-files.js';
import { checkNodeMounts, skippedMountsText, type NodeMountCheckOptions } from './node-mounts.js';
import { collectScriptFile, fetchScriptFiles, type MasterPost } from './script-files.js';
import { prepareStdinDir } from './stdin-relay.js';
import type { SheddableRun } from './shedding.js';
import {
  HOST_SETUP_LIMIT_MS,
  readRepoSetup,
  REPO_SETUP_FILE,
  type HostSetupKind,
  type HostSetups,
} from './host/setup.js';
import { harnessOf, renderMcpConfig, type McpFormat, type RenderedMcpConfig } from '@vibem/agent-adapters';
import type {
  RunLogState,
  RunLogStep,
  NodeRunStepMessage,
  AgentEvent,
  AgentImage,
  NodeAttachment,
  NodeMcpInstallSpec,
  NodeRunExitMessage,
  NodeProjectFilesCopy,
  NodeRunSalvagedMessage,
  NodeRunStartMessage,
  NodeRunStatusMessage,
  NodeScriptRunMessage,
  ProviderAdapter,
  RunControlAction,
  RunControlState,
  RunGitStatusRepo,
  RunPushRepoResult,
  Runtime,
  RuntimeMount,
  RuntimeGpu,
  RuntimeSpec,
  RuntimeExit,
  RuntimeHandle,
  RuntimeInstance,
  ScriptRunResult,
  RegistryAccess,
} from '@vibem/shared';
import {
  PLACEMENT_REFUSED_PREFIX,
  PROJECT_FILES_ENV,
  PROJECT_FILES_PATH,
  projectFilesSize,
  salvageBranch,
  managedLabels,
  planRunNetwork,
  SCRIPT_OUTPUT_MAX_BYTES,
  SHARED_SCRIPT_WORKSPACE_IDLE_MS,
  VIBEM_LABELS,
  RUN_GIT_STATUS_MAX_SHAS,
  RUN_LOG_OUTPUT_MAX,
  runPressureLimits,
  REGISTRY_AUTH_ENV,
  registryAccessOf,
  publishedImage,
  registryRunImageRef,
  JOBS_STOPPED_NOTE,
  LEFTOVERS_STOPPED_NOTE,
  OOM_CHILD_NOTE,
  maskValues,
} from '@vibem/shared/node';
import { registryAuthHeader } from './docker/deploy-proxy.js';
import { dockerArch } from './arch.js';
import { ImageBuildError, type ProjectImages } from './images.js';
import { ACTIVITY_SCRIPT, jobWorked, parseActivity, type ActivitySample } from './job-activity.js';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';
import { failedNote, saveAttachments } from './attachments.js';
import { CodexRolloutTail, codexRateWindows } from './codex-limits.js';
import { runContainerName, runNetworkName, STEP_LABEL, type DockerRuntime } from './docker/runtime.js';
import { captureCloneSnapshot, hostSnapshotSource } from './clone-snapshot.js';
import { RunDockerProxy } from './docker/socket-proxy.js';
import { DeployDockerProxy } from './docker/deploy-proxy.js';
import type { DeployTarget, DeployTargetSource } from './docker/deploy-targets.js';
import type { BrowserAttachment } from './browsers.js';
import type { AccountLease, AccountLocks, NodeDataDir, ToolPlatform } from './data-dir.js';
import type { RunControl } from './docker/run-control.js';
import { skillDelivery } from './skills.js';
import { cachedCertNames, localGitVersion, masterCertNames, readProxyBase, resolveHost } from './master-tls.js';
import type { WorktreeContext, WorktreeContextSection } from './context.js';
import { NODE_DEFAULT_GIT_IDENTITY } from './workspace.js';
import { copyProviderSession } from './session-copy.js';
import type {
  CloneResult,
  GitCredentials,
  GitIdentity,
  PreparedWorkspace,
  PrepareInput,
  SshCredentials,
  StrayCommits,
  WorkspaceRepo,
} from './workspace.js';

export type RunStart = NodeRunStartMessage['run'];
export type ScriptStart = NodeScriptRunMessage['script'];

/** Run env with the forwarder header of the attached browser session (`name: value`; a secret, task 358). */
export const BROWSER_CDP_HEADER_ENV = 'VIBEM_BROWSER_CDP_HEADER';

/**
 * With an attached browser session (task 358) the run's Playwright MCP servers connect to it over CDP instead of
 * launching their own Chromium: `PLAYWRIGHT_MCP_CDP_ENDPOINT` / `PLAYWRIGHT_MCP_CDP_HEADERS` reference the run env
 * (Codex starts MCP servers with only their configured env, so the references go into each server's env).
 */
export function attachBrowserMcp(run: RunStart): RunStart {
  if (!run.mcp_servers?.length) return run;
  return {
    ...run,
    mcp_servers: run.mcp_servers.map((srv) =>
      srv.transport === 'stdio' && srv.command === 'playwright-mcp'
        ? {
            ...srv,
            env: {
              ...srv.env,
              PLAYWRIGHT_MCP_CDP_ENDPOINT: '${VIBEM_BROWSER_CDP}',
              PLAYWRIGHT_MCP_CDP_HEADERS: `\${${BROWSER_CDP_HEADER_ENV}}`,
            },
          }
        : srv,
    ),
  };
}

/** Where Claude's rendered `.mcp.json` is written in the run container (task 292; references only, no secrets). */
export const RUN_MCP_CONFIG_PATH = '/tmp/vibem-mcp.json';
/** The master's internal CA inside a session (task VM-34). */
export const RUN_MASTER_CA_PATH = '/tmp/vibem-master-ca.pem';

/** The plain-HTTP form of an https master URL with the internal CA (same port, see the master's polyglot server). */
export function plainMasterUrl(masterUrl: string, ca: string | undefined): string {
  return ca ? masterUrl.replace(/^https:/i, 'http:') : masterUrl;
}

/**
 * The provider config of the run's MCP servers (task 292): their `${VAR}` / `{{secret:NAME}}` references resolved
 * against what the container sees (session env + container secrets — never the node-only push token). Null without
 * servers.
 */
export function runMcpConfig(
  run: Pick<RunStart, 'provider' | 'mcp_servers'>,
  runEnv: Readonly<Record<string, string | undefined>>,
): RenderedMcpConfig | null {
  if (!run.mcp_servers?.length) return null;
  return renderMcpConfig(
    runCli(run) as McpFormat,
    run.mcp_servers.map((s) => ({ ...s, url: masterRelativeUrl(s.url, runEnv), providers: [run.provider] })),
    runEnv,
  );
}

/**
 * The run-log warning for MCP servers the session goes without (VM-2193), null when none. A missing value is usually
 * a `{{secret:NAME}}` that is not in the vault (or not readable) or a `${VAR}` the run does not have.
 */
export function mcpSkippedDetail(skipped: readonly { name: string; reason: string }[]): string | null {
  if (skipped.length === 0) return null;
  const missing = skipped.some((s) => /^needs \S+ in the run env$/.test(s.reason));
  return (
    `MCP ${skipped.length === 1 ? 'server' : 'servers'} left out of this session: ` +
    skipped.map((s) => `${s.name} (${s.reason})`).join('; ') +
    (missing ? ' — add the secret in Settings › Secrets or fix the server’s env/headers in Integrations › MCP' : '')
  );
}

/**
 * The CLI that runs a provider's models (its harness, VM-1153): `claude` or `codex`. Tools, skills, MCP config and the
 * version stamp follow the CLI, accounts the provider.
 */
export function runCli(run: Pick<RunStart, 'provider'> | string): string {
  const provider = typeof run === 'string' ? run : run.provider;
  return harnessOf(provider) ?? provider;
}

/** The adapter of a run: its provider's. */
function runAdapter(
  adapters: Readonly<Record<string, ProviderAdapter | undefined>>,
  run: Pick<RunStart, 'provider'>,
): ProviderAdapter | undefined {
  return adapters[run.provider];
}

/** Prefix of a server URL the master serves itself ("MCP for agents" proxy, VM-821): the run's `VIBEM_API` goes there. */
export const MASTER_URL_REF = '${VIBEM_API}';

/** A URL starting with `${VIBEM_API}` → the master URL as the run reaches it (urls take no other references). */
export function masterRelativeUrl<T extends string | null | undefined>(
  url: T,
  runEnv: Readonly<Record<string, string | undefined>>,
): T {
  if (!url || !url.startsWith(MASTER_URL_REF) || !runEnv.VIBEM_API) return url;
  return (runEnv.VIBEM_API.replace(/\/+$/, '') + url.slice(MASTER_URL_REF.length)) as T;
}

/** What the executor needs from the node channel (the {@link NodeAgent}). */
export interface RunChannel {
  /** `adopt` (VM-1661): the env of a re-adopted run, without a new run token (the agent refuses it on old masters). */
  requestSecrets(runId: string, opts?: { adopt?: boolean }): Promise<Record<string, string>>;
  /** A large attachment's content from the master (protocol 49, task VM-2106); absent on older agents. */
  fetchAttachment?(runId: string, artifactId: string): AsyncIterable<Uint8Array>;
  /** A `GET` below the master's API with the node token (project files, VM-3075). */
  masterGet?: MasterGet;
  /** A `POST` of a file, likewise (the file a script built, VM-3148). */
  masterPost?: MasterPost;
  reportProjectFiles?(copies: NodeProjectFilesCopy[], full: boolean): void;
  runEvent(runId: string, line: string, events: readonly AgentEvent[]): Promise<void>;
  closeRun(runId: string): Promise<void>;
  /** Lifecycle reports; `run.step` (task VM-54) goes only to masters on protocol ≥ 24 (the agent checks). */
  reportRun(msg: NodeRunStatusMessage | NodeRunExitMessage | NodeRunStepMessage | NodeRunSalvagedMessage): void;
  /** A resumed run continues its transcript after `seq` (task 360). */
  continueTranscript?(runId: string, seq: number): Promise<void>;
  /** A re-adopted run's transcript continues its seq (VM-1661); called before the channel connects. */
  adoptTranscript?(runId: string): void;
}

/** The tool installs of one tool set (task VM-2169): see {@link RunExecutorOptions.ensureTool} and the others. */
export interface RunToolSet {
  platform: ToolPlatform;
  ensureTool?: (name: string, version: string) => Promise<boolean>;
  ensureProvider?: (provider: string) => Promise<string | null>;
  ensureMcp?: (server: NodeMcpInstallSpec) => Promise<{ tool: string; version: string; installed: boolean } | null>;
  ensureCurrent?: (name: string) => Promise<string | null>;
}

export interface RunExecutorOptions {
  /** The node's copies of project files (VM-3075): brought up to date before a run starts, mounted read-only. */
  projectFiles?: Pick<ProjectFilesCache, 'ensure' | 'release'>;
  runtime: Runtime;
  /** Peak memory per run (task VM-441), recorded by the heartbeat's run stats; reported in `run.exit`. */
  runPeaks?: RunPeaks;
  /** The `host` runtime (systemd units, SPEC §3.4, task 467) for runs with `runtime: host`; absent = docker only. */
  hostRuntime?: Runtime;
  /** Host setup scripts (task VM-33): run once per project and script hash before host runs. */
  hostSetups?: HostSetups;
  /**
   * `uid:gid` host runs use instead of the session owner (task 468: a root node's dedicated run user); root runs stay
   * `0:0`. Absent: the session owner, as for containers.
   */
  hostRunUser?: string;
  /** Where node mount sources are looked up (task VM-3074); default: this process's filesystem. */
  mountView?: NodeMountCheckOptions['view'];
  workspace: {
    prepare(input: PrepareInput): Promise<PreparedWorkspace>;
    /**
     * Finishes a session after the run's clone step (task VM-952). Without it runs never clone in the container: their
     * workspace prepares the repos itself.
     */
    afterClone?(input: PrepareInput, ws: PreparedWorkspace, result: CloneResult): Promise<PreparedWorkspace>;
    /** Post-run git (task 269); optional for runtimes without repos. */
    commits?(
      slug: string,
      sessionId: string,
      repo: WorkspaceRepo,
      branch: string,
      base: string,
    ): Promise<{ sha: string; message: string }[]>;
    /** Commits outside the run branch (VM-2422): those that continue it are taken as the run branch, the rest returned. */
    strayCommits?(
      slug: string,
      sessionId: string,
      repo: WorkspaceRepo,
      branch: string,
      base: string,
      since: number,
    ): Promise<StrayCommits[]>;
    /** Paths changed by the run, excluding merged upstream changes (VM-2002). */
    changedPaths?(
      slug: string,
      sessionId: string,
      repo: WorkspaceRepo,
      branch: string,
      base: string,
      pushed?: boolean,
    ): Promise<string[]>;
    push?(
      slug: string,
      sessionId: string,
      repo: WorkspaceRepo,
      branch: string,
      credentials?: GitCredentials,
      ssh?: SshCredentials,
      /** Push on demand (task VM-154): the branch is already in the staging repo; `timeoutMs` bounds the push. */
      /** `to`: the remote branch when it is not `branch` (a rewritten branch, VM-2283). */
      opts?: { imported?: boolean; timeoutMs?: number; to?: string },
    ): Promise<void>;
    release?(slug: string, sessionId: string, repos: readonly WorkspaceRepo[]): Promise<void>;
    /** Removes session dirs of sessions not in `active` (node start, task 274). */
    reapSessions?(active: ReadonlySet<string>, failed?: (id: string, err: Error) => void): Promise<string[]>;
    /** Removes the old shared repo mirrors no session borrows from any more (node start, VM-955). */
    removeLegacyMirrors?(): Promise<string[]>;
  };
  dataDir: Pick<NodeDataDir, 'sessionData'> & Partial<Pick<NodeDataDir, 'accountDir' | 'currentTool' | 'path'>>;
  /**
   * Runs a session's clone step (task VM-952) and feeds its output lines to `line`; resolves with its exit code.
   * Default: docker runs start a short first container of the run (the run image's entrypoint clones from
   * `VIBEM_CLONE_PLAN`, then exits); host runs run the same script as a node child process. Tests inject one.
   */
  cloneStep?: (req: CloneStepRequest, line: (text: string) => void) => Promise<number | null>;
  /** No-progress limits of the clone step (VM-1560; defaults: `CLONE_WATCH_DEFAULTS` in clone-plan.ts). Tests shorten them. */
  cloneWatch?: CloneWatchLimits;
  /**
   * The runtime runs sessions as node child processes, not containers (the test-only scripted replay mode, VM-1546):
   * the clone step and the master's git proxy work as for host runs (the script as a child process, the proxy's TLS
   * name resolved by git itself), since there is no container to start or to give a hosts entry.
   */
  sessionsInProcess?: boolean;
  /**
   * Id/digest and labels of the run image (version stamping, task 156): the provider CLI version comes from the
   * image's `io.vibemachine.versions` label when the data dir has no `tools/<provider>/current`.
   */
  imageInfo?: (image: string) => Promise<{ digest: string | null; labels: Record<string, string> }>;
  /** Installs a pinned tool version when missing (project pins, task 280; the node's ToolManager). */
  ensureTool?: (name: string, version: string) => Promise<boolean>;
  /**
   * Installs the provider CLI (latest) into the data dir when the node has none yet (task 259: images carry no
   * provider CLIs); resolves with the installed version or null when it was there. Rejects when the install failed.
   */
  ensureProvider?: (provider: string) => Promise<string | null>;
  /** Installs an MCP server's pinned version when missing (run `mcp_installs`, task 257); null: nothing to install. */
  ensureMcp?: (server: NodeMcpInstallSpec) => Promise<{ tool: string; version: string; installed: boolean } | null>;
  /** Installs a catalog tool's latest version and makes it current when the node has none (run `needs`, task 288). */
  ensureCurrent?: (name: string) => Promise<string | null>;
  /**
   * The tool set of host runs when it is not the containers' (task VM-2169): a macOS node installs darwin builds into
   * `tools-darwin-<arch>/` and mounts that at `/vibem/tools` for host runs; container runs keep the Linux `tools/`.
   */
  hostTools?: RunToolSet;
  locks: Pick<AccountLocks, 'acquire'>;
  adapters: Readonly<Record<string, ProviderAdapter>>;
  /** Run image (`vibemachine-run`). */
  image: string;
  /** The node's Docker images, to run the master's run image (task VM-298); absent = always {@link image}. */
  runImages?: RunImageSource;
  /** Project run images from `.vibemachine/Dockerfile` (task VM-302); absent = Docker runs use the run image as is. */
  projectImages?: Pick<ProjectImages, 'ensure'>;
  /** A run resolved its image without a warning (task VM-314): helper containers use it from then on. */
  onImageResolved?: (image: string) => void;
  /** Master URL as the run reaches it (`VIBEM_API`). */
  masterUrl: string;
  /**
   * The master's internal CA (task VM-34): with an https `masterUrl` sessions get it as a file (`VIBEM_CA_FILE`,
   * `NODE_EXTRA_CA_CERTS`) and reach the master over TLS.
   */
  masterCa?: string;
  /**
   * The names in the master's server certificate (task VM-580: git reaches the read proxy over TLS when it carries
   * `vibem-master`); default: read from the master over TLS with {@link masterCa}, cached.
   */
  masterCertNames?: () => Promise<string[]>;
  /** The node's address of a host name (the master's, for a `full` run's `/etc/hosts`); default: DNS. */
  resolveHost?: (host: string) => Promise<string | null>;
  /** The host's git version for host-runtime runs (task VM-660: `http.curloptResolve` needs 2.37); default: `git --version`. */
  hostGitVersion?: () => Promise<string | null>;
  /**
   * This node's ULID: run containers are labelled `vibem.node=<id>` and orphan reaping only touches those (several
   * nodes or masters may share one Docker daemon; task 232). Without it reaping touches every managed run container.
   */
  /**
   * Docker-in-run (task 97): the node's Docker daemon socket the per-run socket proxy forwards to; absent = runs that
   * ask for `docker_in_run` start without it (logged).
   */
  dockerInRun?: { daemonSocket: string };
  /**
   * Live input of Docker run containers through a stdin relay in the session dir (VM-1673): a re-adopted session
   * takes steer and chat messages again. Needs a named pipe shared with the container (Linux, same kernel).
   */
  stdinRelay?: boolean | (() => Promise<boolean>);
  /**
   * Node deploy targets (task VM-231): a `script.run` with `deploy_target` gets that target's scoped Docker socket
   * (`DeployDockerProxy`, through `dockerInRun.daemonSocket`); absent = such scripts are refused.
   */
  deployTargets?: Pick<DeployTargetSource, 'get'>;
  nodeId?: string;
  /**
   * Where workspace terminals' bookkeeping lives (task 498): `<dir>/<id>.json` (spec + prepared checkout, never
   * secrets) while a terminal is open, so a node that died without closing it commits and pushes its work on the next
   * start. Without it leftovers are only reaped.
   */
  terminalStateDir?: string;
  /**
   * Where runs' bookkeeping lives (task VM-155): `<dir>/<id>.json` (the run's repos + prepared checkout, never secrets)
   * while its session is live, so a node that died meanwhile salvages the run's work on its next start (WIP commit and
   * push of the run branch) instead of removing it. Without it leftover session dirs are only reaped.
   */
  runStateDir?: string;
  /**
   * How long the kept session of an idle run survives node restarts (task VM-288; default 14 days since it went idle):
   * `<runStateDir>/kept/<id>.json` brings it back at the next start, so the resume finds its worktree and the CLI's
   * conversation; older ones (the master may have ended the run while the node was away) are reaped.
   */
  keptSessionTtlMs?: number;
  /** How often a running run's adoption state is written (VM-1661; tests; default {@link ADOPT_SAVE_MS}). */
  adoptSaveMs?: number;
  /** Retry delay of a re-adopted run's env while the master is not reachable yet (VM-1661; tests; default 2 s). */
  adoptRetryMs?: number;
  /** Delays between push attempts of a salvaged terminal while the master is unreachable (tests; default 5 s … 5 min). */
  salvageRetryMs?: readonly number[];
  /** When a kept terminal or run is tried again: after its first failure, then after each later one (default 1 min, 1 h). */
  keptTerminalRetryMs?: readonly [number, number];
  /** How often and how many times the clean-up at start asks a runtime that does not answer (VM-2494; tests). */
  cleanUpRetry?: { every: number; tries: number };
  /** How long a run waits for its node-login account (default 60 s). */
  accountWaitMs?: number;
  /** How often a running Codex session's rollout is read for usage and account windows (VM-1984; default 30 s). */
  codexRolloutPollMs?: number;
  /** Grace between SIGINT and kill on stop/timeout (default 10 s). */
  stopGraceMs?: number;
  /** Idle time after which an unreleased shared script workspace is removed (VM-1152; tests). */
  sharedScriptIdleMs?: number;
  /** Manual control of running runs (task 184: pause, limits, kill, child containers); without it only time limits. */
  control?: RunControl;
  /** Worktree context providers (task 164): repo map + code search added to the prompt after checkout. */
  worktreeContext?: Pick<WorktreeContext, 'gather'>;
  /** The project's open browser session for a run (task 358); without it runs never attach to one. */
  browsers?: { attach(projectId: string): Promise<BrowserAttachment | null> };
  /** Live-input sessions: close stdin this long after a result while a steer message is unanswered (default 30 s). */
  inputQuietMs?: number;
  /**
   * A session that ended its turn with a background job still running (VM-213) keeps stdin open at most this long for
   * the job's notification turn when the run start names no `background_hold_minutes` (default 10 min, VM-338); a
   * scheduled wake-up holds until its time plus {@link WAKE_SLACK_MS}.
   */
  backgroundHoldMs?: number;
  /**
   * A work session that has not exited this long after its final result closed stdin (nothing held) is stopped with
   * the background commands it left, when the run start names no `leftover_grace_minutes` (default 5 min, VM-966).
   */
  leftoverGraceMs?: number;
  /** Such a session is reported as waiting for its leftovers once it outlived its closed stdin this long (30 s). */
  leftoverNoticeMs?: number;
  /**
   * The processes of a run's session now (VM-966: which background jobs still have a process, which leftovers a stop
   * kills); null = cannot tell (no container, the host runtime). Without it jobs are taken as they were reported.
   */
  processes?: (runId: string) => Promise<readonly { cmd: string; background: boolean }[] | null>;
  /** A graceful stop of a waiting session waits this long for its wrap-up turn before the interrupt (default 3 min). */
  wrapUpMs?: number;
  /** Idle time of interactive sessions in ms instead of `run.interactive.idle_minutes` (tests). */
  interactiveIdleMs?: number;
  now?: () => number;
  log?: (msg: string) => void;
}

interface ActiveRun {
  handle?: RuntimeHandle;
  /**
   * Re-adoption (VM-1661): `adopted` = this process took the run's container over from the previous node process
   * (stdin closed, no steer continuation); `track` = what a later process needs to adopt it, saved every few seconds.
   */
  adopted?: boolean;
  track?: AdoptTracker;
  /** Runs in the host runtime (task 467): no manual control (pause, live limits, kill) yet. */
  host?: boolean;
  /** A started host run's user and workspace (terminals into it, task 482). */
  hostShell?: { user: string; cwd: string };
  stopReason?: string;
  /** That stop was a kill: a session taken over only after it (VM-2284) gets no grace either. */
  stopKill?: boolean;
  /**
   * The background-job hold gave up (VM-596): the node stopped the session and the background processes it left; the
   * run still ends `succeeded` when the agent's last result was ok.
   */
  jobsAbandoned?: boolean;
  /** The commands of those jobs, named in the run's result (VM-3090). */
  jobsStopped?: string[];
  /**
   * The session did not exit after its final result (VM-966): the notice timer, the stop at `until` and the commands it
   * left; `killed` once the node stopped it for them.
   */
  leftover?: { until: number; notice: NodeJS.Timeout; stop: NodeJS.Timeout; commands: string[]; killed?: boolean };
  /** Takeover (task 81): the stop keeps the session — the exit is `idle`, the session dir stays. */
  keepSession?: boolean;
  abort: AbortController;
  /** When the session's container started (the time limit counts from here). */
  startedAt?: number;
  /** The master had given the run up when it stopped it (VM-2283): no post-run git, its work is salvaged. */
  salvage?: boolean;
  /** The time-limit timer (re-armed by `control` time_limit, task 184). */
  timer?: NodeJS.Timeout;
  /** The time-left warning (task VM-169): minutes before the limit, its timer and whether it was sent. */
  warn?: { minutes: number; timer?: NodeJS.Timeout; sent: boolean };
  /** Manual control state (task 184). */
  control: RunControlState;
  /** The CPU limit the run started with and the node's `max_load_per_core` (load shedding, VM-1048). */
  cpus?: number;
  maxLoadPerCore?: number;
  /** The load shedder lowered the CPU limit (VM-1048): the limit before and now. */
  shed?: { from: number; to: number };
  /**
   * Live input of a session started with `stdinOpen` (task 316): messages written (the prompt counts) and results
   * seen; stdin is closed once every message got its result.
   */
  input?: {
    /** The run (VM-966: leftover events go to its transcript). */
    runId: string;
    written: number;
    results: number;
    open: boolean;
    quiet?: NodeJS.Timeout;
    /** A wake-up the agent scheduled in this turn (VM-213; ms, Claude ScheduleWakeup). */
    wakeAt?: number;
    /**
     * Background jobs still running (VM-338; Bash/Agent `run_in_background`, Monitor) by their starting call's id: the
     * adapter's `background_task` events add them and their completion (or a kill) removes them.
     */
    jobs: Map<string, { taskId?: string; command?: string; agent?: boolean; watch?: boolean }>;
    /** During a hold for jobs (VM-3090): the sampling timer, the last sample and when a job was last seen working. */
    probe?: { timer: NodeJS.Timeout; last?: ActivitySample; workedAt?: number; told?: boolean };
    /** When the last background subagent reported its end (ms, VM-2239). */
    agentEndedAt?: number;
    /** Longest hold after a result while a job runs (VM-338; `background_hold_minutes`). */
    holdMs: number;
    /** How long a finished session may outlive its closed stdin before it is stopped (VM-966). */
    leftoverMs: number;
    /** The agent wrote its run summary (`vibem summary`): its final result ends the run, no hold (VM-338). */
    summarized?: boolean;
    /** Records why the session waits in the run's system log (VM-338). */
    logHold?: (detail: string) => void;
    /** Between turns with a wake-up or job pending: stdin stays open so steer and stop reach the session. */
    holding?: { until: number; timer: NodeJS.Timeout };
    /** A graceful stop's wrap-up turn: resolved by its result. */
    wrapUp?: () => void;
  };
  /**
   * Interactive session (task 359): stdin stays open across turns; `idle` fires `idleMs` after the last answered
   * message and lets the CLI go (outcome `idle`, the session dir is kept). `sleep` (task VM-957): the owner asked it to
   * sleep — it goes idle as soon as every message is answered.
   */
  interactive?: {
    idleMs: number;
    idle?: NodeJS.Timeout;
    wentIdle: boolean;
    sleep?: boolean;
    /** When every message was last answered (VM-958: the idle time and the job hold count from here). */
    idleSince?: number;
    /** Kept awake for background jobs (VM-958; logged once). */
    heldForJobs?: boolean;
  };
  /** The provider adapter of the session (formats steer messages). */
  adapter?: ProviderAdapter;
  /** Tool versions on the session's PATH (kept by tool updates, task 211). */
  tools?: Record<string, string>;
  /** The tool set `tools` names versions of (default `linux`; darwin for macOS host runs, task VM-2169). */
  toolPlatform?: ToolPlatform;
  /** Workshop auto-commit (task 439): the chain of per-turn commits and the turns seen. */
  autocommit?: { chain: Promise<void>; turns: number };
  /** The interactive session's run and checkout (leftover commit on idle/stop, task 501). */
  session?: RunStart;
  ws?: PreparedWorkspace;
  /** The session's workspace root once prepared: attachments of later messages are saved there (task 537). */
  wsDir?: string;
  /** The leftover commit of an interactive session once started (task 501). */
  leftovers?: Promise<void>;
  /** The run's Docker socket proxy (task 97) and what it was made with (re-adoption, VM-1661). */
  dockerProxy?: RunDockerProxy;
  docker?: AdoptDocker;
  /** What a push on demand needs (task VM-154): the checkout and the node's credentials (never in the container). */
  git?: RunGit;
  /** The session's container exited: post-run git owns the repos now (task VM-154). */
  exited?: boolean;
  /**
   * Steer messages that arrived while the session took no live input but the run was not over yet (VM-527): stdin
   * closed after a result (the background-job hold ran out) while the CLI kept working, or between its exit and
   * post-run. They resume the session as its next input once the CLI exits.
   */
  queuedSteers?: { text: string; by: string; message: string; images: AgentImage[] }[];
  /** Post-run (commit, push, merge) started: steer is refused from here on (VM-527). */
  postRun?: boolean;
  /** A push on demand in progress (one at a time per run, task VM-154). */
  pushing?: boolean;
  /** Set while a push on demand keeps the container frozen; stop and control wait for it (task VM-154). */
  frozen?: Promise<void>;
  /** Branch tips pushed on demand per repo: the same tip again is `up_to_date` without a network push. */
  pushed?: Map<string, string>;
  /** The last read of the run branches (task VM-944): `run.git_status` within {@link RUN_GIT_STATUS_CACHE_MS} reuses it. */
  gitStatus?: { at: number; repos: RunGitStatusRepo[] };
}

/** A run's checkout and the node-only git credentials (push on demand, task VM-154). */
interface RunGit {
  run: RunStart;
  ws: PreparedWorkspace;
  credentials: GitCredentials | undefined;
  remoteCreds: Readonly<Record<string, GitCredentials>>;
  ssh: SshCredentials | undefined;
}

/** Limit of one git push on demand (task VM-154); the master waits up to 120 s. */
export const RUN_PUSH_GIT_TIMEOUT_MS = 45_000;
/**
 * `run.git_status` (task VM-944) answers from the last read for this long: each read freezes the run briefly. The
 * master asks at most every 20 s per run; this only coalesces requests close together.
 */
export const RUN_GIT_STATUS_CACHE_MS = 3_000;

/** One run's reading of its events: the last result, a limit, the last error. */
/** `script.stop` of one running script (VM-1152). */
interface ScriptStopControl {
  stopped: boolean;
  /** Ends the upload of the file the script built (VM-3148). */
  upload: AbortController;
  handle?: RuntimeHandle;
}

/** A checkout shared by the scripts with one `workspace_key` (VM-1152). */
interface SharedScriptWorkspace {
  projectSlug: string;
  repos: ScriptStart['repos'];
  ready: Promise<{ ws: PreparedWorkspace; container: { files?: Record<string, string>; extraHosts?: string[] } }>;
  /** Scripts using it now (also those waiting for its checkout). */
  users: number;
  /** `script.release` came (or it idled out): removed once no script uses it, no new script joins. */
  releasing: boolean;
  /** Its checkout failed: removed with its last user. */
  broken: boolean;
  dropped?: boolean;
  idle?: NodeJS.Timeout;
}

export interface Tally {
  result?: boolean;
  /** The usage limit the last turn failed on; a later ok result clears it (VM-2332): the session worked again. */
  limit?: string;
  error?: string;
  auth?: boolean;
  /** The last turn ended mid tool use (VM-1774): the session was ended while it worked; a later ok result clears it. */
  interrupted?: boolean;
  /** The agent went on after its last result (a steer, a wake-up; VM-2285): that result was not its final one. */
  working?: boolean;
}

export class RunExecutor {
  private channel: RunChannel | undefined;
  private readonly active = new Map<string, ActiveRun>();
  /** Automation scripts in progress (task 356): their session dirs survive a reap like those of runs. */
  private readonly scripts = new Set<string>();
  /** Running scripts' stop controls (protocol 42, VM-1152: `script.stop`). */
  private readonly scriptStops = new Map<string, ScriptStopControl>();
  /** Checkouts shared by the scripts with one `workspace_key` (VM-1152), kept until `script.release` or idle. */
  private readonly sharedScripts = new Map<string, SharedScriptWorkspace>();
  /** Runs idle in their kept session dir here (task 490): session shells start on their worktree. */
  private readonly kept = new Map<string, KeptSession>();
  /** Session shell containers per run (task 490), stopped when the run's session is released here. */
  private readonly sessionShells = new Map<string, Set<WorkspaceShell>>();
  /** Executions in progress (`execute` promises), for {@link drain}. */
  private readonly executing = new Set<Promise<void>>();
  /** Aborted by `drain` (node stop): runs still waiting for an account lease give up instead of taking it later. */
  private readonly closing = new AbortController();
  /** Workspace terminals a previous node process left behind (task 498), until their push ended. */
  private readonly salvaging = new Set<string>();
  /** Salvages of lost runs in progress: a resume of the run stops its salvage and waits for it (VM-2220). */
  private readonly runSalvages = new Map<string, { resumed: AbortController; done: Promise<void> }>();
  /** The next try of runs whose work is not saved yet (VM-2283). */
  private readonly salvageTimers = new Map<string, NodeJS.Timeout>();
  /**
   * Sessions this process works on. Live, not a snapshot (VM-1299): the clean-up at start takes a while and the node is
   * already connected, so a run the master dispatches meanwhile is active — still cloning, no container yet — and its
   * session dir must stay.
   */
  private readonly live = new LiveIds(() => [...this.active.keys(), ...this.scripts, ...this.sharedScripts.keys()]);
  /** Runtimes that did not answer {@link adoptRuns} (VM-2494): asked again before their orphans are removed. */
  private readonly unlisted = new Set<Runtime>();
  /** The next pass of the clean-up after the previous node process (VM-2494). */
  private cleanUpTimer: NodeJS.Timeout | undefined;
  /** Gets what a salvaged terminal pushed (the terminal manager reports it to the master, task 498). */
  private terminalEnded: ((end: SalvagedTerminal) => void) | undefined;
  private readonly now: () => number;
  private certNames: (() => Promise<string[]>) | undefined;

  /** The names in the master's certificate (task VM-580), read once per 10 min. */
  private masterCertNames(): Promise<string[]> {
    if (this.opts.masterCertNames) return this.opts.masterCertNames();
    this.certNames ??= cachedCertNames(() => masterCertNames(this.opts.masterUrl, this.opts.masterCa ?? ''));
    return this.certNames();
  }

  /** The internal CA for sessions when they reach the master over https (task VM-34), else undefined. */
  /**
   * How the node itself reaches this session's SSH repos (task VM-963): the master's git proxy with the node token
   * from the session env, as the host runtime reaches it (`vibem-master` + `http.curloptResolve` over TLS with the
   * master's CA, else the plain URL). Undefined without a token (no SSH repos, or an older master).
   */
  private async sshProxy(secrets: Readonly<Record<string, string>>): Promise<SshCredentials | undefined> {
    const token = secrets[NODE_PROXY_TOKEN_ENV];
    const path = secrets[NODE_PROXY_ENV];
    if (!token || !path || !/^\/[A-Za-z0-9/_-]*$/.test(path)) return undefined;
    const ca = this.sessionCa();
    const base = await readProxyBase({
      masterUrl: this.opts.masterUrl,
      ca,
      restricted: false,
      host: true,
      certNames: () => this.masterCertNames(),
      resolve: this.opts.resolveHost ?? resolveHost,
      gitVersion: this.opts.hostGitVersion ?? localGitVersion,
    });
    if (base.plainBecause) this.opts.log?.(`SSH repos through the master's git proxy: ${base.plainBecause}`);
    const u = new URL(base.base);
    const repos = (secrets[NODE_PROXY_REPOS_ENV] ?? '').split(',').filter(Boolean);
    return {
      url: `${u.origin}${u.pathname.replace(/\/+$/, '')}${path}`,
      token,
      ...(repos.length ? { repos } : {}),
      ...(base.tls && ca ? { ca } : {}),
      ...(base.tls?.resolve ? { resolve: base.tls.resolve } : {}),
    };
  }

  private sessionCa(): string | undefined {
    return this.opts.masterCa && /^https:/i.test(this.opts.masterUrl) ? this.opts.masterCa : undefined;
  }

  /**
   * Where git finds the master's CA for the read proxy: the session's own file (in the container, the host unit), or —
   * for sessions that are node child processes (VM-1546), which see no such file — a node-side copy.
   */
  private async proxyCaFile(): Promise<string> {
    const ca = this.sessionCa();
    if (!this.opts.sessionsInProcess || !ca) return RUN_MASTER_CA_PATH;
    const dir = join(tmpdir(), `vibem-node-ca-${process.pid}`);
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'master-ca.pem');
    await writeFile(file, ca);
    return file;
  }

  /** Session env for that CA: the vibem CLI pins it (`VIBEM_CA_FILE`); other Node clients trust it as an extra CA. */
  private sessionCaEnv(): Record<string, string> {
    return this.sessionCa() ? { VIBEM_CA_FILE: RUN_MASTER_CA_PATH, NODE_EXTRA_CA_CERTS: RUN_MASTER_CA_PATH } : {};
  }

  constructor(private readonly opts: RunExecutorOptions) {
    this.now = opts.now ?? Date.now;
  }

  /**
   * How a run's clone step runs here (task VM-952), or undefined when runs cannot clone themselves (the node then
   * prepares their repos): the injected one, a first container of the run on the docker runtime, the script as a child
   * process for host runs when the node has it.
   */
  private cloneStepFor(host: boolean): RunExecutorOptions['cloneStep'] {
    const runner = this.rawCloneStep(host);
    // Every clone step gets the node's no-progress backstop (VM-1560): a stalled clone fails fast with its stage.
    return runner ? watchCloneStep(runner, this.opts.cloneWatch, Date.now, this.opts.log) : undefined;
  }

  private rawCloneStep(host: boolean): RunExecutorOptions['cloneStep'] {
    if (this.opts.cloneStep) return this.opts.cloneStep;
    if (host) {
      const script = hostCloneScript();
      return script ? (req, line) => this.cloneOnHost(script, req, line) : undefined;
    }
    return this.opts.runtime.name === 'docker' ? (req, line) => this.cloneInContainer(req, line) : undefined;
  }

  /**
   * The clone step in a short first container of the run (task VM-952): the run image, the session's mounts, user,
   * secrets (over stdin, as for the run) and network policy; its entrypoint clones from `VIBEM_CLONE_PLAN` and the
   * command (`true`) exits. The agent's container then finds the repos and keeps them.
   */
  private async cloneInContainer(req: CloneStepRequest, line: (text: string) => void): Promise<number | null> {
    const { run, ws } = req;
    const id = `${run.id}-clone`;
    const plan = planRunNetwork({
      runId: id,
      projectId: run.project_id,
      policy: run.network.policy,
      allow: run.network.allow,
      provider: run.provider,
      masterUrl: this.opts.masterUrl,
      ...(this.sessionCa() ? { masterCaPinned: true } : {}),
      gitUrls: run.repos.map((r) => r.remote).filter((r) => /^https?:\/\//.test(r)),
    });
    const handle = await this.opts.runtime.start({
      runId: id,
      image: req.image,
      argv: ['true'],
      ...splitSecretEnv(
        {
          ...run.node_env,
          ...ws.env,
          VIBEM_API: this.opts.masterUrl,
          ...this.sessionCaEnv(),
          VIBEM_CLONE_PLAN: ws.clone!.path,
        },
        containerSecrets(req.secrets),
        plan.env,
      ),
      cwd: ws.dir,
      ...(this.sessionCa() ? { files: { [RUN_MASTER_CA_PATH]: this.sessionCa()! } } : {}),
      mounts: ws.mounts,
      limits: {
        memoryMb: Math.min(run.resources.mem_limit_mb, 1024),
        cpus: run.resources.cpus,
        pids: Math.min(run.resources.pids ?? 512, 512),
      },
      ...(run.dns?.length ? { dns: run.dns } : {}),
      ...(run.extra_hosts?.length || req.extraHost
        ? { extraHosts: [...(run.extra_hosts ?? []), ...(req.extraHost ? [req.extraHost] : [])] }
        : {}),
      // The real run id (VM-1568): the master's orphan sweeper and the node's start reaper keep the clone container
      // while its run is active; `vibem.step` tells it from the agent's container in the views.
      labels: {
        'vibem.run': run.id,
        'vibem.project': run.project_id,
        'vibem.mode': run.mode,
        [STEP_LABEL]: 'clone',
        ...(this.opts.nodeId ? { [VIBEM_LABELS.node]: this.opts.nodeId } : {}),
      },
      user: ws.user,
      ...(plan.egress ? { egress: plan.egress } : plan.network ? { network: plan.network } : {}),
    });
    const snapshotOf = (this.opts.runtime as { cloneSnapshot?: DockerRuntime['cloneSnapshot'] }).cloneSnapshot;
    if (req.probe && typeof snapshotOf === 'function') {
      const secrets = Object.values(req.secrets);
      // The stall snapshot (VM-1569): processes, sockets and networks of this container before it is stopped.
      req.probe.snapshot = () => snapshotOf.call(this.opts.runtime, handle.id, { secrets });
    }
    const stop = () => void handle.stop(this.opts.stopGraceMs ?? 10_000).catch(() => undefined);
    req.signal.addEventListener('abort', stop, { once: true });
    // Aborted while the container was starting (the no-progress backstop, VM-1560): the listener would never fire.
    if (req.signal.aborted) stop();
    try {
      for await (const text of handle.output()) line(text);
      const ended = await handle.wait();
      return ended.exitCode;
    } finally {
      req.signal.removeEventListener('abort', stop);
    }
  }

  /** The clone step of a host run (task VM-952): the run image's script as a node child process, same env. */
  private cloneOnHost(script: string, req: CloneStepRequest, line: (text: string) => void): Promise<number | null> {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [script, req.ws.clone!.path], {
        cwd: req.ws.dir,
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: process.env.HOME ?? '/tmp',
          ...req.ws.env,
          ...containerSecrets(req.secrets),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        signal: req.signal,
      });
      // Streamed (VM-1569): the watchdog sees the script's `stall` marker while its git still hangs.
      const ended = [child.stdout, child.stderr].map((stream) => {
        const rl = createInterface({ input: stream, crlfDelay: Infinity });
        rl.on('line', (l) => {
          if (l.trim()) line(l);
        });
        return new Promise<void>((r) => rl.once('close', () => r()));
      });
      if (child.pid !== undefined && req.probe) {
        const pid = child.pid;
        const secrets = Object.values(req.secrets);
        req.probe.snapshot = () => captureCloneSnapshot(hostSnapshotSource(pid), { secrets });
      }
      let settled = false;
      const done = (code: number) => {
        if (settled) return;
        settled = true;
        void Promise.all(ended).then(() => resolve(code));
      };
      child.on('error', () => done(CLONE_FAILED_EXIT));
      child.on('close', (code) => done(code ?? CLONE_FAILED_EXIT));
    });
  }

  /** Where salvaged workspace terminals report what they pushed (task 498). */
  onTerminalSalvaged(cb: (end: SalvagedTerminal) => void): void {
    this.terminalEnded = cb;
  }

  /** Binds the node channel (the agent is built after its options). */
  attach(channel: RunChannel): void {
    this.channel = channel;
  }

  /** The attached node channel. */
  get link(): RunChannel | undefined {
    return this.channel;
  }

  /**
   * Cleans up after the previous node process: removes managed run containers and host units without a live session
   * here (after a node restart nothing is live, so every leftover `vibem-run-*` goes; task 269), keeps its idle
   * sessions, salvages its lost runs and terminals, then removes leftover session dirs (task 274). Runtimes without
   * the capability keep their containers. A runtime that does not answer (VM-2494: Docker starts after the node, or
   * there is none) holds up only its own part, which is tried again in the background for a while. Returns the run ids
   * of the containers and units removed by the first pass.
   */
  async reapOrphans(): Promise<string[]> {
    clearTimeout(this.cleanUpTimer);
    const since = Date.now();
    // What the previous process left is read before anything else: what this process adds later is not a leftover.
    const terminals = (await this.loadTerminalStates()).filter(
      (t) => !this.live.has(t.spec.id) && !this.salvaging.has(t.spec.id),
    );
    const runs = new Set((await this.loadRunStates()).map((s) => s.run.id).filter((id) => this.leftBehind(id)));
    const host = this.opts.hostRuntime;
    const work: StartCleanUp = {
      since,
      tries: 0,
      parts: [
        { runtime: this.opts.runtime, host: false, done: false, running: null },
        ...(host ? [{ runtime: host, host: true, done: false, running: null }] : []),
      ],
      terminals,
      runs,
    };
    // Idle sessions need no runtime. One with run state too waits: its run may have died during a resumed turn.
    await this.keepIdleSessions((id) => !runs.has(id));
    return this.cleanUp(work);
  }

  /** One pass of {@link reapOrphans}: the parts whose runtime has not answered yet, then what they held up. */
  private async cleanUp(work: StartCleanUp): Promise<string[]> {
    const { every, tries } = this.opts.cleanUpRetry ?? CLEAN_UP_RETRY;
    const reaped = (await Promise.all(work.parts.filter((p) => !p.done).map((p) => this.reapRuntime(p, work)))).flat();
    for (const id of reaped) this.opts.log?.(`removed orphan run container of ${id}`);
    if (this.closing.signal.aborted) return reaped;
    const waiting = work.parts.filter((p) => !p.done);
    const last = waiting.length === 0 || work.tries >= tries;
    if (!last) {
      if (work.tries === 0)
        for (const p of waiting)
          this.opts.log?.(`clean-up after the previous node process: ${p.error}; trying again for a while`);
      work.tries++;
      this.cleanUpTimer = setTimeout(() => {
        void this.cleanUp(work).catch((err: Error) => this.opts.log?.(`orphan reaping failed: ${err.message}`));
      }, every);
      this.cleanUpTimer.unref?.();
    } else {
      for (const p of waiting)
        this.opts.log?.(`clean-up after the previous node process: ${p.error}; going on without it`);
    }
    const settled = (host: boolean) => last || work.parts.every((p) => p.host !== host || p.done);
    const running = work.parts.flatMap((p) => p.running ?? []);
    // Runs that died with the previous node process (task VM-155): their work is salvaged before the dir goes. A
    // session whose run still has a running container (another node process sharing this data dir and daemon) is kept.
    const states = await this.loadRunStates();
    const lost = states.filter(
      ({ run }) =>
        work.runs.has(run.id) &&
        this.leftBehind(run.id) &&
        !running.includes(run.id) &&
        // State files of older nodes do not say where the run ran: every runtime has to answer.
        (run.host === undefined ? settled(false) && settled(true) : settled(run.host)),
    );
    for (const s of lost) work.runs.delete(s.run.id);
    const terminals = settled(false) ? work.terminals.splice(0) : [];
    if (last) {
      const left = new Set(work.runs);
      for (const s of lost) left.delete(s.run.id);
      await this.keepIdleSessions((id) => left.has(id) && this.leftBehind(id));
    }
    // Only when every runtime told what still runs: a dir may be the checkout of a session nobody could see.
    if (last && work.parts.every((p) => p.running)) {
      const keptTerminals = (await this.loadTerminalStates()).map((t) => t.spec.id);
      const sessions = await this.opts.workspace
        .reapSessions?.(
          new LiveIds(() => [
            ...this.live,
            ...running,
            ...terminals.map((t) => t.spec.id),
            ...keptTerminals,
            ...lost.map((s) => s.run.id),
            ...this.kept.keys(),
            ...this.salvaging,
            ...this.salvageTimers.keys(),
          ]),
          (id, err) => this.opts.log?.(`removing leftover session dir ${id} failed: ${err.message}`),
        )
        .catch((err: Error) => {
          this.opts.log?.(`removing leftover session dirs failed: ${err.message}`);
          return [];
        });
      if (sessions?.length)
        this.opts.log?.(`removed ${sessions.length} leftover session dir(s): ${sessions.join(', ')}`);
      // Old shared repo mirrors (before VM-955): gone once no kept session borrows from them.
      const mirrors = await this.opts.workspace.removeLegacyMirrors?.().catch((err: Error) => {
        this.opts.log?.(`removing old repo mirrors failed: ${err.message}`);
        return [];
      });
      if (mirrors?.length) this.opts.log?.(`removed ${mirrors.length} old repo mirror dir(s): ${mirrors.join(', ')}`);
    }
    for (const t of terminals) void this.salvageTerminal(t);
    for (const s of lost) void this.salvageRun(s);
    return reaped;
  }

  /** The part of one runtime: its orphans go, then it tells which sessions still run. Not done when it fails. */
  private async reapRuntime(part: CleanUpPart, work: StartCleanUp): Promise<string[]> {
    const runtime = part.runtime as Runtime & {
      reapOrphans?: (
        active: ReadonlySet<string>,
        nodeId?: string,
        before?: number,
      ) => Promise<{ runId: string | null }[]>;
    };
    try {
      // It did not answer when its runs were to be re-adopted: that comes first, or they would go as orphans.
      if (this.unlisted.has(runtime)) {
        await runtime.list();
        await this.adoptRuns(runtime);
      }
      // A later pass leaves alone what this process started meanwhile.
      const reaped =
        (await runtime.reapOrphans?.(this.live, this.opts.nodeId, ...(work.tries > 0 ? [work.since] : []))) ?? [];
      part.running = await this.runningIn(runtime);
      part.done = true;
      return reaped.map((r) => r.runId ?? '?');
    } catch (err) {
      part.error = `${runtime.name}: ${(err as Error).message}`;
      part.running = await this.runningIn(runtime).catch(() => null);
      return [];
    }
  }

  private async runningIn(runtime: Runtime): Promise<string[]> {
    return (await runtime.list()).filter((c) => c.state === 'running' && c.runId).map((c) => c.runId!);
  }

  /** Whether nothing in this process deals with a run that the previous one left. */
  private leftBehind(id: string): boolean {
    return !this.live.has(id) && !this.salvaging.has(id) && !this.salvageTimers.has(id);
  }

  /**
   * Idle sessions of the previous node process (task VM-288): kept, so their next message resumes the same worktree
   * and CLI conversation.
   */
  private async keepIdleSessions(which: (id: string) => boolean): Promise<void> {
    for (const k of await this.loadKeptStates()) {
      if (this.live.has(k.id) || this.kept.has(k.id) || !which(k.id)) continue;
      this.kept.set(k.id, k.kept);
      this.opts.log?.(`run ${k.id}: idle session kept from the previous node process`);
      // The master may have ended the run while this node was away (VM-2869): its answer says whether to push now.
      if (k.kept.unsaved) void this.salvageRun(k.kept.unsaved);
    }
  }

  /**
   * Re-adopts the Docker run containers a previous node process left (VM-1661, SPEC §6.1 step 4): a run whose state
   * says it could be adopted and whose labelled container of this node is still there (running, or exited while no
   * node watched it) becomes active again before the agent connects — `hello` lists it, so the master keeps it — and
   * goes on once the master hands its env ({@link adoptRun}). Everything else stays for {@link reapOrphans}: reaped and
   * salvaged as before. Returns the adopted run ids. `only`: the runs of this runtime, which did not answer before
   * (VM-2494).
   */
  async adoptRuns(only?: Runtime): Promise<string[]> {
    const channel = this.channel;
    if (!channel) return [];
    const states = (await this.loadRunStates()).filter(
      (s) =>
        s.adopt &&
        this.leftBehind(s.run.id) &&
        typeof this.adoptRuntime(s.adopt)?.adopt === 'function' &&
        (!only || this.adoptRuntime(s.adopt) === only),
    );
    if (only) this.unlisted.delete(only);
    if (states.length === 0) return [];
    const listed = new Map<Runtime, RuntimeInstance[] | null>();
    const adopted: string[] = [];
    for (const state of states) {
      const id = state.run.id;
      const a = state.adopt!;
      const runtime = this.adoptRuntime(a)!;
      if (!listed.has(runtime)) {
        listed.set(
          runtime,
          await runtime.list().catch((err: Error) => {
            this.opts.log?.(`listing ${runtime.name} runs for re-adoption failed: ${err.message}`);
            this.unlisted.add(runtime);
            return null;
          }),
        );
      }
      const containers = listed.get(runtime);
      if (!containers) continue;
      const c = containers.find((x) => x.id === a.container);
      const mine = !this.opts.nodeId || c?.labels[VIBEM_LABELS.node] === this.opts.nodeId;
      if (!c || c.runId !== id || !mine) {
        this.opts.log?.(`run ${id}: its container ${a.container.slice(0, 12)} is gone; salvaged instead of re-adopted`);
        continue;
      }
      if (!runAdapter(this.opts.adapters, a.run)) {
        this.opts.log?.(`run ${id}: no ${a.run.provider} adapter on this node any more; not re-adopted`);
        continue;
      }
      // Cut off with its machine or Docker (VM-2285): nothing to take over. The master ends the run as lost (an
      // interactive one goes idle) and the salvage saves its work.
      if (c.state !== 'running' && !a.stop) {
        const end = await runtime.exitOf?.(c.id).catch(() => undefined);
        if (end && cutOff(end, a.tally, !!a.run.interactive)) {
          this.opts.log?.(
            `run ${id}: its session was cut off (exit code ${end.exitCode ?? 'unknown'}); not re-adopted`,
          );
          continue;
        }
      }
      const entry: ActiveRun = {
        abort: new AbortController(),
        control: { paused_at: null, max_run_minutes: null, cpus: null, memory_mb: null, ...a.control },
        cpus: a.run.resources.cpus,
        ...(a.shed ? { shed: a.shed } : {}),
        ...(a.run.resources.max_load_per_core !== undefined
          ? { maxLoadPerCore: a.run.resources.max_load_per_core }
          : {}),
        adopted: true,
        ...(a.host ? { host: true, hostShell: a.host } : {}),
        ...(a.stop ? { stopReason: a.stop.reason, keepSession: a.stop.keep === true } : {}),
      };
      this.active.set(id, entry);
      channel.adoptTranscript?.(id);
      this.opts.log?.(`run ${id}: re-adopting its container ${a.container.slice(0, 12)} (${c.state})`);
      const done: Promise<void> = this.adoptRun(state, entry, channel)
        .catch((err: unknown) => this.opts.log?.(`run ${id}: ${(err as Error).message ?? String(err)}`))
        .finally(() => this.executing.delete(done));
      this.executing.add(done);
      adopted.push(id);
    }
    return adopted;
  }

  /**
   * One re-adopted run (VM-1661): its env from the master — which answers only while it still lists the run as active
   * on this node, and without a new run token — then the session goes on in {@link execute}. A master that ended the
   * run meanwhile (lost after the grace, stopped) refuses: the container is stopped and its work salvaged like a lost
   * run's (task VM-155). A master too old to keep the token gets the run stopped and finished normally (post-run git).
   * Neither a stop of the node nor one of the run is a refusal (VM-2284): the first leaves the session and its record
   * to the next node process, the second still takes the session over and stops it then ({@link readopt}), so its
   * commits are pushed and its exit is reported.
   */
  private async adoptRun(state: RunState, entry: ActiveRun, channel: RunChannel): Promise<void> {
    const a = state.adopt!;
    const id = a.run.id;
    const closing = this.closing.signal;
    let secrets: Record<string, string> | null = null;
    let refused: string;
    try {
      secrets = await this.adoptSecrets(id, channel, entry.abort.signal);
    } catch (err) {
      refused = err instanceof Error ? err.message : String(err);
      if ((err as { code?: string }).code === 'unsupported' && !closing.aborted) {
        secrets = await channel.requestSecrets(id).catch(() => null);
        entry.stopReason ??= `the node agent restarted and the master cannot re-adopt the session (${refused})`;
      }
    }
    if (!secrets) {
      if (closing.aborted && !entry.stopReason) {
        this.opts.log?.(`run ${id}: the node stops before the master answered; its session goes on without it`);
        return; // the next node process adopts or salvages it
      }
      this.opts.log?.(
        `run ${id}: not re-adopted (${refused!}); its container is stopped` +
          (closing.aborted ? '' : ' and its work salvaged'),
      );
      const handle = await this.adoptRuntime(a)!.adopt!(a.container, a.cursor ? { cursor: a.cursor } : {}).catch(
        () => undefined,
      );
      await handle?.stop(closing.aborted ? 0 : (this.opts.stopGraceMs ?? 10_000)).catch(() => undefined);
      if (closing.aborted) {
        // Stopped while its node stops too: the next node process adopts the ended container and reports the stop.
        const stop = { reason: entry.stopReason!, ...(entry.keepSession ? { keep: true } : {}) };
        await this.saveRunState(a.run, state.ws, { ...a, stop }).catch(() => undefined);
        this.active.delete(id);
        return;
      }
      this.active.delete(id);
      await this.saveRunState(a.run, state.ws).catch(() => undefined);
      if (!this.salvaging.has(id)) await this.salvageRun({ run: state.run, ws: state.ws });
      return;
    }
    await this.execute(a.run, entry, channel, { state: a, ws: state.ws, secrets });
  }

  /**
   * The env of a re-adopted run (VM-1661), retried while the node is not connected yet; throws the master's refusal.
   * Only a stop of the node ends the wait: a stop of the run (`stopped`, VM-2284) asks again at once, since the master
   * that sent it is there.
   */
  private async adoptSecrets(id: string, channel: RunChannel, stopped: AbortSignal): Promise<Record<string, string>> {
    const closing = this.closing.signal;
    for (;;) {
      if (closing.aborted) throw new Error('the node stopped before the master answered');
      const wake = stopped.aborted ? closing : AbortSignal.any([stopped, closing]);
      try {
        return await channel.requestSecrets(id, { adopt: true });
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code !== 'disconnected' && code !== 'timeout') throw err;
      }
      await abortableDelay(this.opts.adoptRetryMs ?? 2_000, wake);
    }
  }

  /** Takes the container over (VM-1661) and says in the run log what the transcript missed. */
  private async readopt(
    run: RunStart,
    entry: ActiveRun,
    adoption: Adoption,
    report: (step: RunLogStep, state: RunLogState, extra: { detail?: string }) => void,
  ): Promise<RuntimeHandle> {
    const { state } = adoption;
    const handle = await this.adoptRuntime(state)!.adopt!(state.container, {
      skipLines: state.lines,
      ...(state.cursor ? { cursor: state.cursor } : {}),
      ...(state.stdinDir ? { stdinDir: state.stdinDir } : {}),
    });
    // A session without live input whose prompt the previous process may not have ended (VM-1673): ended now.
    if (!state.stdinOpen) handle.endInput?.();
    if (run.interactive) {
      entry.session = run;
      entry.ws = adoption.ws;
    }
    entry.handle = handle;
    entry.adopted = true;
    // Docker-in-run: a new proxy on the same socket path; the session sees it through its mounted directory.
    if (state.docker) {
      if (!this.opts.dockerInRun)
        throw new Error('this node offers no Docker-in-run any more; the session cannot go on');
      const proxy = this.runDockerProxy(run, state.docker);
      proxy.adoptTags(state.docker.tags ?? []);
      proxy.adoptBuilds(state.docker.builds ?? []);
      await proxy.start();
      entry.dockerProxy = proxy;
      entry.docker = state.docker;
    }
    const since = Date.parse(state.savedAt);
    const down = Number.isFinite(since) ? `${Math.max(0, Math.round((this.now() - since) / 1000))} s` : 'a while';
    report('session', 'warn', {
      detail:
        `the node agent restarted: this run's ${state.host ? 'systemd unit' : 'container'} ` +
        `${state.host ? handle.id : handle.id.slice(0, 12)} was re-adopted ` +
        `(${handle.running ? 'still running' : 'it ended while the agent was down'}). The transcript continues after ` +
        `output line ${state.lines}: what the session wrote while the agent was down (${down}) follows now from the ` +
        `${state.host ? "unit's output files" : 'container log'}; lines of the last ` +
        `${Math.round((this.opts.adoptSaveMs ?? ADOPT_SAVE_MS) / 1000)} s before the restart may repeat. ` +
        (!state.stdinOpen
          ? 'It had no live input.'
          : handle.write
            ? 'Its stdin relay takes input again (steer, messages).'
            : 'Its stdin is closed: no steer or live input for this session.'),
    });
    this.opts.log?.(`run ${run.id}: re-adopted after line ${state.lines}`);
    // A stop that came while the env was fetched (VM-2284: also one that waited for the node to come back).
    if (entry.stopReason) this.stopSession(entry, handle, entry.stopKill === true);
    return handle;
  }

  /** The Docker-in-run socket proxy of a run (task 97). */
  private runDockerProxy(run: RunStart, docker: AdoptDocker): RunDockerProxy {
    return new RunDockerProxy({
      daemonSocket: this.opts.dockerInRun!.daemonSocket,
      socketPath: docker.socketPath,
      run: {
        runId: run.id,
        projectId: run.project_id,
        nodeId: this.opts.nodeId,
        network: docker.network,
        restricted: docker.restricted,
        memLimitMb: docker.memLimitMb,
        ...(docker.maxPids ? { maxPids: docker.maxPids } : {}),
      },
      runContainer: runContainerName(run.id),
      log: (m) => this.opts.log?.(`run ${run.id}: ${m}`),
    });
  }

  /** The runtime that re-adopts a saved session (VM-1673: a host run's unit through the host runtime). */
  private adoptRuntime(a: Pick<AdoptState, 'host'>): Runtime | undefined {
    return a.host ? this.opts.hostRuntime : this.opts.runtime;
  }

  /** Why a later node process could not take this run's session over (VM-1661), or null when it could. */
  private notAdoptable(
    run: RunStart,
    entry: ActiveRun,
    runtime: Runtime,
    browser: boolean,
    relayed: boolean,
  ): string | null {
    if (!this.opts.runStateDir) return 'no run state dir';
    if (typeof runtime.adopt !== 'function') return `the ${runtime.name} runtime's sessions end with the node process`;
    // Its stdin must outlive this process (VM-1673): a session without the relay resumes from idle instead.
    if (run.interactive && !relayed) return 'an interactive session without a stdin relay resumes from idle instead';
    if (entry.dockerProxy && !entry.docker) return 'its Docker-in-run socket proxy lives in the node process';
    if (browser) return 'its browser session lives in the node process';
    return null;
  }

  /** Starts saving a run's adoption state (VM-1661): now, then every few seconds while something changed. */
  private trackAdoption(entry: ActiveRun, ws: PreparedWorkspace, state: AdoptState): Promise<void> {
    const track: AdoptTracker = { state, ws, dirty: true, chain: Promise.resolve() };
    entry.track = track;
    track.timer = setInterval(() => {
      if (track.dirty && entry.track === track) void this.saveAdopt(entry);
    }, this.opts.adoptSaveMs ?? ADOPT_SAVE_MS);
    track.timer.unref?.();
    return this.saveAdopt(entry);
  }

  /** Writes the run state with its adoption state as it is now (writes queue; the last one wins). */
  private saveAdopt(entry: ActiveRun): Promise<void> {
    const track = entry.track;
    if (!track) return Promise.resolve();
    track.dirty = false;
    const st = track.state;
    st.results = entry.input?.results ?? st.results;
    if (entry.input) {
      st.written = entry.input.written;
      st.waits = adoptWaits(entry.input, entry);
    }
    const { paused_at, cpus, memory_mb } = entry.control;
    st.control = { paused_at, cpus, memory_mb };
    st.shed = entry.shed;
    if (typeof entry.control.max_run_minutes === 'number') st.maxRunMinutes = entry.control.max_run_minutes;
    if (entry.warn?.sent) st.warnSent = true;
    if (st.docker && entry.dockerProxy) {
      const { createdTags, buildImages } = entry.dockerProxy;
      st.docker = { ...st.docker, tags: [...createdTags], builds: buildImages };
    }
    const snapshot: AdoptState = { ...st, tally: { ...st.tally }, savedAt: new Date(this.now()).toISOString() };
    track.chain = track.chain
      .then(() => this.saveRunState(st.run, track.ws, snapshot))
      .catch((err: Error) => this.opts.log?.(`run ${st.run.id}: saving its adoption state failed: ${err.message}`));
    return track.chain;
  }

  /** One more output line consumed (VM-1661): a re-adopting process skips it in the container log. */
  private noteLine(entry: ActiveRun, threadId: string | undefined): void {
    const track = entry.track;
    if (!track) return;
    track.state.lines++;
    const cursor = entry.handle?.cursor?.();
    if (cursor !== undefined) track.state.cursor = cursor;
    if (threadId) track.state.threadId = threadId;
    track.dirty = true;
  }

  /**
   * The session's container is gone (VM-1661): no more adoption state; `keep` writes the plain run state again (the
   * salvage bookkeeping until post-run git is done).
   */
  private async untrack(entry: ActiveRun, keep = true): Promise<void> {
    const track = entry.track;
    if (!track) return;
    entry.track = undefined;
    clearInterval(track.timer);
    await track.chain;
    if (keep) {
      await this.saveRunState(track.state.run, track.ws).catch((err: Error) =>
        this.opts.log?.(`run ${track.state.run.id}: ${err.message}`),
      );
    }
  }

  private runStateFile(id: string): string | undefined {
    const dir = this.opts.runStateDir;
    return dir && TERMINAL_ID.test(id) ? join(dir, `${id}.json`) : undefined;
  }

  /** Records a live run's checkout (task VM-155): what a later node process needs to salvage its work. */
  private async saveRunState(run: RunStart, ws: PreparedWorkspace, adopt?: AdoptState): Promise<void> {
    await this.writeRunState({ ...this.runState(run, ws), ...(adopt ? { adopt } : {}) });
  }

  private runState(run: RunStart, ws: PreparedWorkspace): RunState {
    return {
      run: {
        id: run.id,
        project_id: run.project_id,
        project_slug: run.project_slug,
        branch: run.branch,
        repos: run.repos,
        memory_mb: run.resources.mem_limit_mb,
        provider: run.provider,
        network: run.network,
        host: run.runtime === 'host',
        ...(run.as_root ? { as_root: true } : {}),
        ...(run.git_identity ? { git_identity: run.git_identity } : {}),
      },
      ws,
    };
  }

  private async writeRunState(state: RunState): Promise<void> {
    const file = this.runStateFile(state.run.id);
    if (!file) return;
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 });
    await rename(`${file}.tmp`, file);
  }

  private async dropRunState(id: string): Promise<void> {
    const file = this.runStateFile(id);
    if (file) await rm(file, { force: true }).catch(() => undefined);
  }

  private keptStateFile(id: string): string | undefined {
    const dir = this.opts.runStateDir;
    return dir && TERMINAL_ID.test(id) ? join(dir, 'kept', `${id}.json`) : undefined;
  }

  /** Records an idle run's kept session (task VM-288): a later node process keeps its dir and session shells work. */
  private async saveKeptState(id: string, kept: KeptSession, at = this.now()): Promise<void> {
    const file = this.keptStateFile(id);
    if (!file) return;
    const state: KeptState = { id, at: new Date(at).toISOString(), kept };
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 });
    await rename(`${file}.tmp`, file);
  }

  private async dropKeptState(id: string): Promise<void> {
    const file = this.keptStateFile(id);
    if (file) await rm(file, { force: true }).catch(() => undefined);
  }

  /**
   * Kept sessions of idle runs a previous node process left; unreadable and expired ones are dropped. One with work that
   * is not pushed does not expire (VM-2869): {@link keepIdleSessions} asks the master what becomes of it.
   */
  private async loadKeptStates(): Promise<KeptState[]> {
    const dir = this.opts.runStateDir && join(this.opts.runStateDir, 'kept');
    if (!dir) return [];
    const ttl = this.opts.keptSessionTtlMs ?? KEPT_SESSION_TTL_MS;
    const out: KeptState[] = [];
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      const id = name.endsWith('.json') ? name.slice(0, -5) : '';
      if (!TERMINAL_ID.test(id)) continue;
      let why: string;
      try {
        const state = JSON.parse(await readFile(join(dir, name), 'utf8')) as KeptState;
        const k = state?.kept;
        const at = Date.parse(state?.at ?? '');
        if (
          state?.id !== id ||
          !Number.isFinite(at) ||
          !k?.projectSlug ||
          !k.dir ||
          !Array.isArray(k.repos) ||
          !Array.isArray(k.mounts)
        )
          throw new Error('incomplete');
        if (this.now() - at <= ttl || k.unsaved) {
          out.push(state);
          continue;
        }
        why = `idle since ${state.at}, its session dir is removed`;
      } catch (err) {
        why = `unreadable kept session (${(err as Error).message}), dropped`;
      }
      this.opts.log?.(`run ${id}: ${why}`);
      await rm(join(dir, name), { force: true }).catch(() => undefined);
    }
    return out;
  }

  /** The bookkeeping of runs a previous node process left (unreadable files are dropped). */
  private async loadRunStates(): Promise<RunState[]> {
    const dir = this.opts.runStateDir;
    if (!dir) return [];
    const out: RunState[] = [];
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      const id = name.endsWith('.json') ? name.slice(0, -5) : '';
      if (!TERMINAL_ID.test(id)) continue;
      try {
        const state = JSON.parse(await readFile(join(dir, name), 'utf8')) as RunState;
        if (
          state?.run?.id !== id ||
          !state.run.project_slug ||
          !Array.isArray(state.run.repos) ||
          !state.ws?.dir ||
          !Array.isArray(state.ws.repos) ||
          !Array.isArray(state.ws.mounts)
        )
          throw new Error('incomplete');
        out.push(state);
      } catch (err) {
        this.opts.log?.(`run ${id}: unreadable leftover state (${(err as Error).message}), dropped`);
        await rm(join(dir, name), { force: true }).catch(() => undefined);
      }
    }
    return out;
  }

  /**
   * Salvage of a run that died with the previous node process (task VM-155, owner decision 2026-11-30). The master is
   * asked first (`secrets.request` on the run). For a lost run it answers with fresh git credentials: its uncommitted
   * work becomes a `WIP from lost run <id>` commit per writable repo — on the kept checkout, hooks off, never in the
   * node process ({@link commitLostWork}) — and the run branch of every writable repo with commits is pushed
   * (never forced). Only after the WIP commit and every push worked is the session dir removed and `run.salvaged`
   * reported; a failed push keeps the dir and the bookkeeping for another try ({@link salvageAgain}). So does a failed WIP commit
   * (VM-2256): the dir holds the only copy of the uncommitted work. What was committed is pushed all the same, and
   * `run.salvaged` with `kept` reports the error. An interactive session the master keeps `idle` (or resumes
   * already) is not lost: its dir stays for the resume (VM-2220). Any other refusal (the run ended, or too old) ends
   * the salvage: the dir is removed. A {@link start} of the same run takes over: the salvage stops and removes nothing.
   *
   * Also for a run that ended here with work that is not pushed (VM-2283, `state.ended`): only the repos whose push
   * failed, and a WIP commit only when the end did not go its normal way. A branch the agent rewrote after it was
   * pushed goes to {@link salvageBranch}, since pushes are never forced.
   */
  private salvageRun(state: RunState): Promise<void> {
    const id = state.run.id;
    // Resumed while the reaping ran: the session dir is in use.
    if (this.active.has(id)) return Promise.resolve();
    clearTimeout(this.salvageTimers.get(id));
    const resumed = new AbortController();
    const salvage = { resumed, done: Promise.resolve() };
    this.runSalvages.set(id, salvage);
    salvage.done = this.salvageLostRun(state, resumed.signal).finally(() => {
      if (this.runSalvages.get(id) === salvage) this.runSalvages.delete(id);
    });
    return salvage.done;
  }

  /** Plans the next try of a run whose work is not saved yet (VM-2283); the master ends the tries after 7 days. */
  private salvageAgain(state: RunState): void {
    const id = state.run.id;
    const [first, later] = this.opts.keptTerminalRetryMs ?? KEPT_TERMINAL_RETRY_MS;
    const timer = setTimeout(
      () => {
        if (!this.closing.signal.aborted && !this.salvaging.has(id)) void this.salvageRun(state);
      },
      this.salvageTimers.has(id) ? later : first,
    );
    timer.unref?.();
    this.salvageTimers.set(id, timer);
  }

  /**
   * Commits what a dead session left uncommitted as `WIP from lost run <id>` per writable repo, where the session ran:
   * in a fresh network-less run-image container on its checkout, or for a host run in a unit of the host runtime as the
   * run's user (VM-2897: its machine may have no Docker); never in the node process. Throws when anything could not be
   * committed.
   */
  private async commitLostWork(run: RunState['run'], ws: PreparedWorkspace): Promise<void> {
    const id = run.id;
    const host = run.host ? this.opts.hostRuntime : undefined;
    let handle: RuntimeHandle | undefined;
    try {
      handle = await (host ?? this.opts.runtime).start({
        // Units are named after the run: under the session's own name a later node process would re-adopt this one as it.
        runId: host ? `${id}-commit` : id,
        image: this.opts.image,
        argv: ['sleep', 'infinity'],
        env: { ...ws.env, VIBEM_RUN_ID: id },
        cwd: ws.dir,
        mounts: ws.mounts,
        limits: { memoryMb: Math.min(run.memory_mb, 512), cpus: 1, pids: 256 },
        labels: managedLabels({
          kind: 'run',
          createdBy: 'system',
          project: run.project_id,
          run: id,
          ...(this.opts.nodeId ? { node: this.opts.nodeId } : {}),
        }),
        user: host && !run.as_root && this.opts.hostRunUser ? this.opts.hostRunUser : ws.user,
        network: 'none',
      });
      const log = (msg: string) => this.opts.log?.(`run ${id}: ${msg}`);
      await this.commitWorktree(ws, handle, `${LOST_RUN_WIP_SUBJECT} ${id}`, log, run.git_identity, true);
    } finally {
      await handle?.stop(0).catch(() => undefined);
    }
  }

  private async salvageLostRun(state: RunState, resumed: AbortSignal): Promise<void> {
    const { run, ws, ended } = state;
    const id = run.id;
    const log = (msg: string) => this.opts.log?.(`run ${id}: ${msg}`);
    this.salvaging.add(id);
    const errors: string[] = [];
    let settled = false;
    const stop = AbortSignal.any([this.closing.signal, resumed]);
    try {
      const delays = this.opts.salvageRetryMs ?? SALVAGE_RETRY_MS;
      let secrets: Record<string, string> | undefined;
      for (let attempt = 0; secrets === undefined; attempt++) {
        if (attempt > delays.length * 3) {
          log('the master gave no credentials to save its work; trying again later');
          return;
        }
        const delay = attempt === 0 ? 0 : delays[Math.min(attempt - 1, delays.length - 1)]!;
        if (delay > 0 && !(await abortableDelay(delay, stop))) return;
        if (stop.aborted) return;
        try {
          if (!this.channel) throw Object.assign(new Error('the node channel is not ready'), { code: 'disconnected' });
          secrets = await untilAborted(this.channel.requestSecrets(id), stop);
        } catch (err) {
          const code = (err as { code?: string }).code;
          if (stop.aborted) return;
          if (code === 'disconnected' || code === 'timeout') continue;
          if (code === 'forbidden' && /\bis idle\b/.test((err as Error).message)) {
            await this.keepLostSession(state);
            settled = true;
            return;
          }
          // The master does not let this run be salvaged (not lost on this node, or too long ago): nothing to save.
          log(`not salvaged (${(err as Error).message}); removing its session dir`);
          await this.releaseLostRun(state);
          settled = true;
          return;
        }
      }
      if (stop.aborted) return;
      // The run's whole env instead of a salvage's git credentials: the master is resuming the session right now.
      if (secrets.VIBEM_TOKEN) {
        // A run that ended here is not resumed: the master has not taken its exit yet.
        if (ended) return;
        await this.keepLostSession(state);
        settled = true;
        return;
      }
      if (!ended || ended.wip) {
        try {
          await this.commitLostWork(run, ws);
        } catch (err) {
          // Stopped meanwhile: the next node process salvages the run, or its resume has the dir.
          if (stop.aborted) return;
          errors.push(`WIP commit${ended ? '' : ' after a node restart'}: ${(err as Error).message}`.slice(0, 2000));
        }
      }
      const credentials = gitCredentials(secrets);
      const remoteCreds = remoteCredentials(secrets, log);
      const ssh = await this.sshProxy(secrets);
      const { commits: list, push } = this.opts.workspace;
      const pushed: NodeRunSalvagedMessage['pushed'] = [];
      const failed: string[] = [];
      for (const p of ws.repos) {
        const repo = run.repos.find((r) => r.name === p.name);
        if (!repo || !p.branch || p.readonly || repo.role === 'reference' || !list || !push) continue;
        if (ended?.repos && !ended.repos.includes(repo.name)) continue;
        const own = p.branch;
        const pushTo = (to?: string) =>
          push.call(
            this.opts.workspace,
            run.project_slug,
            id,
            repo,
            own,
            remoteCreds[repo.name] ?? credentials,
            ssh,
            ...(to ? [{ to }] : []),
          );
        try {
          const strays = await this.strayCommits(run, repo, own, p.base);
          const found = await list.call(this.opts.workspace, run.project_slug, id, repo, own, p.base);
          if (found.length > 0) {
            let branch = own;
            try {
              await pushTo();
            } catch (err) {
              if (!NON_FAST_FORWARD.test((err as Error).message)) throw err;
              branch = salvageBranch(own);
              await pushTo(branch);
            }
            pushed.push({
              repo: repo.name,
              branch,
              commits: found.map((c) => ({ sha: c.sha, message: c.message.slice(0, 1000) })),
            });
            log(`pushed ${branch} of ${repo.name} (${found.length} commits)${ended ? '' : ' after a node restart'}`);
          }
          for (const s of strays) {
            const access = remoteCreds[repo.name] ?? credentials;
            await push.call(this.opts.workspace, run.project_slug, id, repo, s.branch, access, ssh, { imported: true });
            pushed.push({
              repo: repo.name,
              branch: s.branch,
              commits: s.commits.map((c) => ({ sha: c.sha, message: c.message.slice(0, 1000) })),
            });
            log(`pushed ${s.branch} of ${repo.name} (${s.commits.length} commits on ${s.from})`);
          }
        } catch (err) {
          failed.push(`${repo.name}: ${(err as Error).message}`.slice(0, 2000));
        }
      }
      for (const f of failed) log(`salvage push failed: ${f}; the session dir is kept for another try`);
      for (const e of errors) log(`${e}; the session dir is kept for another try`);
      if (resumed.aborted) return;
      if (errors.length) {
        // The uncommitted work is only in the session dir (VM-2256): kept, and the owner hears why.
        this.channel?.reportRun({
          type: 'run.salvaged',
          run_id: id,
          at: new Date(this.now()).toISOString(),
          pushed,
          errors: [...errors, ...failed],
          kept: true,
        });
        return;
      }
      if (failed.length) return;
      await this.releaseLostRun(state);
      settled = true;
      // Also with nothing to push: the master no longer waits for its work. Whether it does is not known here for a
      // session cut off by the restart (VM-2961: its owner may have ended it before this node asked).
      this.channel?.reportRun({
        type: 'run.salvaged',
        run_id: id,
        at: new Date(this.now()).toISOString(),
        pushed,
        errors,
      });
      if (!pushed.length) log('nothing to salvage; session dir removed');
    } catch (err) {
      log(`salvaging failed: ${(err as Error).message}`);
    } finally {
      if (settled) this.salvageTimers.delete(id);
      else {
        this.salvaging.delete(id);
        if (!stop.aborted) this.salvageAgain(state);
      }
    }
  }

  /**
   * A session that died with the previous node process but goes on (VM-2220): the master keeps it idle or is resuming
   * it. It becomes a kept session like one that went idle by itself. So does one that was idle already and has work to
   * push (VM-2869, `state.ended`): it stays as it was. No post-run git ran for the turn that was cut off, so what it
   * committed and left uncommitted is only in the session dir (VM-2961): saved when the session ends before its next turn.
   */
  private async keepLostSession(state: RunState): Promise<void> {
    const { run, ws } = state;
    // State files of older nodes lack provider and network; the kept state of its last idle time may have them.
    const stored = (await this.loadKeptStates()).find((k) => k.id === run.id);
    const before = stored?.kept;
    const writable = ws.repos.some((r) => !r.readonly && r.role !== 'reference' && r.branch);
    const cutOff: RunState | undefined =
      this.opts.workspace.push && writable ? { run, ws, ended: { wip: true } } : before?.unsaved;
    const unsaved = state.ended ? state : cutOff;
    const kept: KeptSession = {
      projectId: run.project_id,
      projectSlug: run.project_slug,
      provider: run.provider ?? before?.provider ?? 'claude',
      network: run.network ?? before?.network ?? { policy: 'none', allow: [] },
      memoryMb: Math.min(run.memory_mb, 2048),
      dir: ws.dir,
      user: ws.user,
      mounts: ws.mounts,
      env: ws.env,
      repos: run.repos,
      ...(unsaved ? { unsaved } : {}),
    };
    this.kept.set(run.id, kept);
    await this.saveKeptState(run.id, kept, state.ended && stored ? Date.parse(stored.at) : undefined);
    await this.dropRunState(run.id);
    this.salvaging.delete(run.id);
    this.opts.log?.(
      state.ended
        ? `run ${run.id}: idle on the master; its session is kept with the work that is not pushed`
        : `run ${run.id}: its session ended with the previous node process; kept for its next message`,
    );
  }

  private async releaseLostRun(state: RunState): Promise<void> {
    this.kept.delete(state.run.id);
    await this.closeSessionShells(state.run.id);
    await this.opts.workspace
      .release?.(state.run.project_slug, state.run.id, state.run.repos)
      .catch((err: Error) => this.opts.log?.(`run ${state.run.id}: releasing the workspace failed: ${err.message}`));
    await this.dropRunState(state.run.id);
    await this.dropKeptState(state.run.id);
    this.salvaging.delete(state.run.id);
  }

  private terminalStateFile(id: string): string | undefined {
    const dir = this.opts.terminalStateDir;
    return dir && TERMINAL_ID.test(id) ? join(dir, `${id}.json`) : undefined;
  }

  /** Records an open workspace terminal (task 498): what a later node process needs to commit and push its work. */
  private async saveTerminalState(state: TerminalState): Promise<void> {
    const file = this.terminalStateFile(state.spec.id);
    if (!file) return;
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 });
    await rename(`${file}.tmp`, file);
  }

  private async dropTerminalState(id: string): Promise<void> {
    const file = this.terminalStateFile(id);
    if (file) await rm(file, { force: true }).catch(() => undefined);
  }

  /** The bookkeeping of workspace terminals a previous node process left (unreadable files are dropped). */
  private async loadTerminalStates(): Promise<TerminalState[]> {
    const dir = this.opts.terminalStateDir;
    if (!dir) return [];
    const out: TerminalState[] = [];
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      const id = name.endsWith('.json') ? name.slice(0, -5) : '';
      if (!TERMINAL_ID.test(id)) continue;
      try {
        const state = JSON.parse(await readFile(join(dir, name), 'utf8')) as TerminalState;
        if (
          state?.spec?.id !== id ||
          !state.ws?.dir ||
          !Array.isArray(state.ws.repos) ||
          !Array.isArray(state.ws.mounts)
        )
          throw new Error('incomplete');
        out.push(state);
      } catch (err) {
        this.opts.log?.(`terminal ${id}: unreadable leftover state (${(err as Error).message}), dropped`);
        await rm(join(dir, name), { force: true }).catch(() => undefined);
      }
    }
    return out;
  }

  /**
   * A workspace terminal the previous node process never closed (task 498: crash, killed shutdown): its uncommitted
   * work becomes the usual WIP commit — in a fresh network-less container on the kept checkout, never on the node —
   * then, once the master answers with fresh git credentials for it, its branch is pushed like on a close, the checkout
   * removed and the end reported (`terminal.closed`, merge per `terminal.merge`). While the master is unreachable the
   * push is retried, every hour in the end (VM-2482), and that time is no failure; a node stopped meanwhile tries again
   * on its next start. When the commit or a push fails (VM-2274) or the master refuses the credentials (VM-2482)
   * the checkout stays too, for {@link SALVAGE_KEEP_MS} after the first failure, and is tried again every hour and on
   * the next node start: the terminal is reported as `kept`, not as ended, so the master still answers the next try. A
   * close whose commit or push failed comes here the same way (VM-2300).
   */
  private async salvageTerminal(state: TerminalState): Promise<void> {
    const { spec, ws } = state;
    this.salvaging.add(spec.id);
    const errors: string[] = [];
    let finished = false;
    /** The try is over: the checkout stays for another one when something failed, else it goes. */
    const settle = async (pushed: WorkspaceShellEnd['pushed']) => {
      if (errors.length && (await this.keepTerminal(state, errors))) {
        this.terminalEnded?.({ id: spec.id, project_id: spec.project_id, pushed, errors, kept: true });
        return;
      }
      finished = true;
      await this.finishSalvage(spec, pushed, errors);
    };
    try {
      let handle: RuntimeHandle | undefined;
      try {
        handle = await this.opts.runtime.start({
          runId: spec.id,
          image: this.opts.image,
          argv: ['sleep', 'infinity'],
          env: { ...ws.env, VIBEM_TERMINAL_ID: spec.id },
          cwd: ws.dir,
          mounts: ws.mounts,
          limits: { memoryMb: Math.min(spec.memory_mb, 512), cpus: 1, pids: 256 },
          labels: managedLabels({
            kind: 'terminal',
            createdBy: 'owner',
            project: spec.project_id,
            ...(this.opts.nodeId ? { node: this.opts.nodeId } : {}),
          }),
          user: ws.user,
          network: 'none',
        });
        await this.commitLeftovers(spec, ws, handle, true);
      } catch (err) {
        if (this.closing.signal.aborted) return; // the next node process salvages it
        errors.push(`auto-commit: ${(err as Error).message}`.slice(0, 2000));
      } finally {
        if (handle) await handle.stop(0).catch(() => undefined);
      }
      const delays = this.opts.salvageRetryMs ?? SALVAGE_RETRY_MS;
      for (let attempt = 0; ; attempt++) {
        const delay = attempt === 0 ? 0 : delays[Math.min(attempt - 1, delays.length - 1)]!;
        if (attempt > 0 && attempt > delays.length * 3) {
          this.opts.log?.(`terminal ${spec.id}: the master gave no credentials to push; trying again later`);
          this.retryTerminal(state, true);
          return;
        }
        if (delay > 0 && !(await abortableDelay(delay, this.closing.signal))) return;
        if (this.closing.signal.aborted) return;
        let secrets: Record<string, string>;
        try {
          if (!this.channel) throw Object.assign(new Error('the node channel is not ready'), { code: 'disconnected' });
          secrets = await this.channel.requestSecrets(spec.id);
        } catch (err) {
          const code = (err as { code?: string }).code;
          if (code === 'disconnected' || code === 'timeout') continue;
          // The master does not know the terminal as open (or delivers no secrets): nothing can be pushed now.
          errors.push(`push: ${(err as Error).message}`.slice(0, 2000));
          await settle([]);
          return;
        }
        const credentials = gitCredentials(secrets);
        const remoteCreds = remoteCredentials(secrets, (msg) => this.opts.log?.(`terminal ${spec.id}: ${msg}`));
        const ssh = await this.sshProxy(secrets);
        const end = await this.pushTerminal(spec, ws, credentials, remoteCreds, ssh);
        errors.push(...end.errors);
        await settle(end.pushed);
        return;
      }
    } catch (err) {
      const why = `salvaging failed: ${(err as Error).message}`.slice(0, 2000);
      this.opts.log?.(`terminal ${spec.id}: ${why}`);
      if (!finished && !this.closing.signal.aborted) {
        errors.push(why);
        await settle([]);
      }
    } finally {
      if (!finished) this.salvaging.delete(spec.id);
    }
  }

  /**
   * Keeps a terminal's checkout and bookkeeping after a failed close or salvage (VM-2274, VM-2300) and plans the next
   * try. False once the first failure is {@link SALVAGE_KEEP_MS} ago: then it ends like any other.
   */
  private async keepTerminal(state: TerminalState, errors: readonly string[]): Promise<boolean> {
    const { spec } = state;
    const since = state.salvage_failed_at ?? new Date(this.now()).toISOString();
    if (this.now() - Date.parse(since) > SALVAGE_KEEP_MS) return false;
    const next: TerminalState = { ...state, salvage_failed_at: since };
    if (!state.salvage_failed_at)
      await this.saveTerminalState(next).catch((err: Error) => this.opts.log?.(`terminal ${spec.id}: ${err.message}`));
    for (const e of errors) this.opts.log?.(`terminal ${spec.id}: ${e}; its checkout is kept for another try`);
    this.retryTerminal(next, state.salvage_failed_at !== undefined);
    return true;
  }

  /** Plans the next try of a terminal whose work is not saved yet: in a minute, or `later` in an hour. */
  private retryTerminal(state: TerminalState, later: boolean): void {
    const { id } = state.spec;
    const delays = this.opts.keptTerminalRetryMs ?? KEPT_TERMINAL_RETRY_MS;
    const timer = setTimeout(
      () => {
        if (!this.closing.signal.aborted && !this.salvaging.has(id)) void this.salvageTerminal(state);
      },
      delays[later ? 1 : 0],
    );
    timer.unref?.();
  }

  private async finishSalvage(spec: WorkspaceShellSpec, pushed: WorkspaceShellEnd['pushed'], errors: string[]) {
    for (const p of pushed) this.opts.log?.(`terminal ${spec.id}: pushed ${p.branch} of ${p.repo} (salvaged)`);
    for (const e of errors) this.opts.log?.(`terminal ${spec.id}: ${e}`);
    await this.opts.workspace
      .release?.(spec.project_slug, spec.id, spec.repos)
      .catch((err: Error) => this.opts.log?.(`terminal ${spec.id}: releasing the workspace failed: ${err.message}`));
    await this.dropTerminalState(spec.id);
    this.salvaging.delete(spec.id);
    this.terminalEnded?.({ id: spec.id, project_id: spec.project_id, pushed, errors });
  }

  /**
   * Pushes the terminal branch of every writable repo that got commits (close and salvage, tasks 481/498), and beside it
   * what the owner committed outside it (VM-2891, {@link strayCommits}).
   */
  private async pushTerminal(
    spec: WorkspaceShellSpec,
    prepared: PreparedWorkspace,
    credentials: GitCredentials | undefined,
    remoteCreds: Record<string, GitCredentials>,
    ssh: SshCredentials | undefined,
  ): Promise<WorkspaceShellEnd> {
    const end: WorkspaceShellEnd = { pushed: [], errors: [] };
    const { workspace } = this.opts;
    const { commits, push } = workspace;
    for (const p of prepared.repos) {
      const repo = spec.repos.find((r) => r.name === p.name);
      if (!repo || !p.branch || p.readonly || repo.role === 'reference' || !commits || !push) continue;
      const own = p.branch;
      const access = remoteCreds[repo.name] ?? credentials;
      // One failure does not hold back the rest; any error keeps the checkout for another try.
      const attempt = async (work: () => Promise<void>) => {
        try {
          await work();
        } catch (err) {
          end.errors.push(`${repo.name}: ${(err as Error).message}`.slice(0, 2000));
        }
      };
      let strays: StrayCommits[] = [];
      // First: commits that continue the terminal branch elsewhere become the terminal branch.
      await attempt(async () => {
        strays = await this.strayCommits(spec, repo, own, p.base);
      });
      await attempt(async () => {
        const found = await commits.call(workspace, spec.project_slug, spec.id, repo, own, p.base);
        if (found.length === 0) return;
        await push.call(workspace, spec.project_slug, spec.id, repo, own, access, ssh);
        end.pushed.push({ repo: repo.name, branch: own, commits: found.length });
      });
      for (const s of strays) {
        await attempt(async () => {
          await push.call(workspace, spec.project_slug, spec.id, repo, s.branch, access, ssh, { imported: true });
          end.pushed.push({ repo: repo.name, branch: s.branch, commits: s.commits.length });
        });
      }
    }
    return end;
  }

  /**
   * The master's run image for a Docker run (task VM-298) via {@link resolveRunImage}; a pull or a fallback is a
   * `container` step in the run log.
   */
  private async runImage(
    run: RunStart,
    secrets: Readonly<Record<string, string>>,
    report: (step: RunLogStep, state: RunLogState, extra: { detail?: string; ms?: number }) => void,
  ): Promise<string> {
    const started = this.now();
    const r = await resolveRunImage({
      own: this.opts.image,
      ...(run.master_image ? { master: run.master_image } : {}),
      ...(registryAccessOf(secrets) ? { access: registryAccessOf(secrets)! } : {}),
      ...(this.opts.runImages ? { images: this.opts.runImages } : {}),
      arch: dockerArch(process.arch),
    });
    if (r.detail) report('container', r.state, { detail: r.detail, ms: this.now() - started });
    if (r.state === 'warn') this.opts.log?.(`run ${run.id}: ${r.detail}`);
    else this.opts.onImageResolved?.(r.image);
    return r.image;
  }

  /**
   * The project run image on `base` (task VM-302) as the `image` step of the run log: built, cached, pulled from the
   * registry or — without anything to add — the base itself (no step). A failed build is a warning with the log tail;
   * the run starts on `base` and the returned note tells the agent.
   */
  private async projectImage(
    run: RunStart,
    workspaceDir: string,
    base: string,
    secrets: Readonly<Record<string, string>>,
    signal: AbortSignal,
    begin: (step: RunLogStep, detail?: string) => void,
    done: (state?: RunLogState, extra?: { detail?: string; output?: string }) => void,
  ): Promise<{ image: string; note: string | null }> {
    const lines: string[] = [];
    const registry = registryAccessOf(secrets);
    let begun = false;
    const start = () => {
      if (!begun) begin('image', `.vibemachine/Dockerfile on ${base}`);
      begun = true;
    };
    try {
      const r = await this.opts.projectImages!.ensure({
        projectId: run.project_id,
        projectSlug: run.project_slug,
        workspaceDir,
        baseImage: base,
        skipTemplate: true,
        ...(registry ? { registry } : {}),
        signal,
        onLine: (line) => {
          start();
          lines.push(line);
          if (lines.length > 40) lines.shift();
        },
      });
      if (r.cacheKey === null) {
        if (begun)
          done('ok', { detail: `nothing to add to ${base}`, ...(lines.length ? { output: lines.join('\n') } : {}) });
        return { image: base, note: null };
      }
      start();
      const how = r.pulled ? 'pulled from the registry' : r.built ? 'built' : 'cached';
      done(r.built && r.pushed === false ? 'warn' : 'ok', {
        detail: `${r.image} (${how}${r.built && r.pushed ? ', pushed to the registry' : ''})`,
        ...(lines.length ? { output: lines.join('\n') } : {}),
      });
      return { image: r.image, note: null };
    } catch (err) {
      const why = (err instanceof Error ? err.message : String(err)).slice(0, 400);
      const tail = err instanceof ImageBuildError && err.logTail.length ? err.logTail : lines;
      start();
      done('warn', {
        detail: `${why}; running on ${base}`,
        ...(tail.length ? { output: tail.slice(-40).join('\n') } : {}),
      });
      this.opts.log?.(`run ${run.id}: project image: ${why}; running on ${base}`);
      return {
        image: base,
        note:
          `The project run image (.vibemachine/Dockerfile) did not build (${why}); this session runs on the base ` +
          'image without it. Fix the Dockerfile if the task needs its tools.',
      };
    }
  }

  /**
   * Image digest and provider CLI version of a session (SPEC §17.7): data-dir tools win over the image's own CLI, as
   * on the session's PATH. Never throws (unknown = null).
   */
  private async versionStamps(
    provider: string,
    /** The data-dir version on the session's PATH (current or a project pin). */
    sessionTool: string | undefined,
    /** The run's image; null = a host run: it has none, and Docker is not asked (VM-2459). */
    image: string | null,
  ): Promise<{
    image_digest: string | null;
    cli_version: string | null;
    cli_source: 'tools' | 'image' | null;
  }> {
    const [tool, info] = await Promise.all([
      sessionTool !== undefined
        ? Promise.resolve(sessionTool)
        : this.opts.dataDir.currentTool?.(provider).catch(() => undefined),
      image === null ? undefined : this.opts.imageInfo?.(image).catch(() => undefined),
    ]);
    const fromImage = info ? imageCliVersion(info.labels, provider) : null;
    return {
      image_digest: info?.digest ?? null,
      cli_version: tool ?? fromImage,
      cli_source: tool ? 'tools' : fromImage ? 'image' : null,
    };
  }

  private async accountKey(account: { id: string; name?: string | undefined }): Promise<string> {
    if (!account.name || !this.opts.dataDir.accountDir) return account.id;
    const exists = (dir: string) =>
      stat(dir).then(
        (s) => s.isDirectory(),
        () => false,
      );
    if (await exists(this.opts.dataDir.accountDir(account.id))) return account.id;
    try {
      return (await exists(this.opts.dataDir.accountDir(account.name))) ? account.name : account.id;
    } catch {
      return account.id; // a name that is not a valid directory name
    }
  }

  /** Run ids with a live session on this node. */
  /** Runs a later node process could re-adopt (VM-1661): a node update need not wait for them. */
  adoptableRuns(): string[] {
    return [...this.active].filter(([, e]) => e.track).map(([id]) => id);
  }

  activeRuns(): string[] {
    return [...this.active.keys()];
  }

  /** Tool versions live sessions run, per tool (a tool update never removes them; task 211). */
  toolVersionsInUse(platform: ToolPlatform = 'linux'): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const run of this.active.values()) {
      if ((run.toolPlatform ?? 'linux') !== platform) continue;
      for (const [name, version] of Object.entries(run.tools ?? {})) (out[name] ??= []).push(version);
    }
    return out;
  }

  /**
   * An automation script (protocol 17, task 356): a fresh checkout of the project's repos (git credentials from
   * `secrets.request` with the script id, like a run), `sh -c <command>` in the run image as the session user with the
   * workspace as working directory, memory-capped and labelled `vibem.kind=job` (a node restart reaps leftovers);
   * stopped after `timeout_s`. Nothing is pushed and the checkout is removed afterwards. Resolves with the exit and the
   * tail of the combined output; rejects when the checkout or the container could not start.
   */
  async script(spec: ScriptStart): Promise<ScriptRunResult> {
    const channel = this.channel;
    if (!channel) throw new Error('the node channel is not ready');
    if (this.scripts.has(spec.id) || this.active.has(spec.id)) throw new Error(`script ${spec.id} is already running`);
    const key = spec.workspace_key;
    const existing = key ? this.sharedScripts.get(key) : undefined;
    if (existing && existing.projectSlug !== spec.project_slug) {
      throw new Error(`the shared workspace ${key} belongs to another project`);
    }
    if (existing?.releasing) throw new Error(`the shared workspace ${key} is being released`);
    // A deployment's target (task VM-231) is checked before anything is checked out.
    const target = spec.deploy_target ? await this.deployTarget(spec.deploy_target) : undefined;
    this.scripts.add(spec.id);
    const stop: ScriptStopControl = { stopped: false, upload: new AbortController() };
    this.scriptStops.set(spec.id, stop);
    let shared: SharedScriptWorkspace | undefined;
    const started = this.now();
    let ws: PreparedWorkspace | undefined;
    let handle: RuntimeHandle | undefined;
    let proxy: DeployDockerProxy | undefined;
    let timer: NodeJS.Timeout | undefined;
    let ended = false;
    try {
      const secrets = await channel.requestSecrets(spec.id);
      const credentials = gitCredentials(secrets);
      const remoteCreds = remoteCredentials(secrets, (msg) => this.opts.log?.(`script ${spec.id}: ${msg}`));
      const ssh = await this.sshProxy(secrets);
      const checkOut = () =>
        this.sessionCheckout(
          `script ${spec.id}`,
          {
            projectSlug: spec.project_slug,
            sessionId: key ?? spec.id,
            branch: spec.branch,
            repos: spec.repos,
            ...(credentials ? { credentials } : {}),
            ...(Object.keys(remoteCreds).length ? { remoteCredentials: remoteCreds } : {}),
            ...(ssh ? { ssh } : {}),
            // A deployment's source (VM-255): exact commits, or a branch/tag in the repos that have it.
            ...(spec.checkout ? { start: spec.checkout } : {}),
          },
          {
            id: spec.id,
            project_id: spec.project_id,
            mode: 'script',
            network: { policy: 'full', allow: [] },
            provider: 'claude',
            repos: spec.repos,
            resources: spec.resources,
          },
          secrets,
        );
      // A shared workspace (VM-1152): the first script with the key checks out, the others wait for it and reuse it.
      if (key) {
        shared = this.sharedScripts.get(key);
        if (shared?.releasing) throw new Error(`the shared workspace ${key} is being released`);
        if (!shared) {
          const entry: SharedScriptWorkspace = {
            projectSlug: spec.project_slug,
            repos: spec.repos,
            users: 0,
            releasing: false,
            broken: false,
            ready: checkOut().catch((err: unknown) => {
              entry.broken = true;
              throw err;
            }),
          };
          this.sharedScripts.set(key, entry);
          shared = entry;
        }
        shared.users++;
        if (shared.idle) clearTimeout(shared.idle);
        shared.idle = undefined;
      }
      const checkout = shared ? await shared.ready : await checkOut();
      ws = checkout.ws;
      if (stop.stopped) throw new Error(`script ${spec.id} was stopped before it started`);
      // A deployment to a node deploy target (task VM-231): the target's scoped Docker socket as the container's
      // docker.sock, its env, and the project's tools (Nix profiles: docker CLI and compose from `docker-client`).
      const deploy: { env: Record<string, string>; mounts: PreparedWorkspace['mounts'] } = { env: {}, mounts: [] };
      if (target) {
        const socketPath = runDockerSocketPath(
          join(dirname(ws.dir), 'docker.sock'),
          this.opts.dataDir.path?.('sock'),
          spec.id,
        );
        if (!socketPath) throw new Error(`the data dir path is too long for the deploy socket of ${spec.id}`);
        const registry = registryAccessOf(secrets);
        proxy = new DeployDockerProxy({
          daemonSocket: this.opts.dockerInRun!.daemonSocket,
          socketPath,
          target,
          // The project's registry access (VM-308): pushes into its prefix and pulls get the node's login.
          ...(registry ? { registry } : {}),
          log: (m) => this.opts.log?.(`script ${spec.id} (deploy target ${target.name}): ${m}`),
        });
        await proxy.start();
        const session = await this.terminalSession(spec.project_id);
        deploy.mounts = [
          ...session.mounts,
          { source: proxy.socketPath, target: '/var/run/docker.sock', readonly: false },
        ];
        deploy.env = {
          ...session.env,
          ...target.env,
          // BuildKit sessions are not proxied: builds use the classic builder.
          DOCKER_HOST: 'unix:///var/run/docker.sock',
          DOCKER_BUILDKIT: '0',
          COMPOSE_DOCKER_CLI_BUILD: '0',
          VIBEM_DEPLOY_TARGET: target.name,
        };
      } else if (spec.tools) {
        // A pipeline docker step (protocol 40, VM-849): the project's tools (the docker CLI and compose from
        // `docker-client`) for a remote engine; no Docker socket of this node.
        const session = await this.terminalSession(spec.project_id);
        deploy.mounts = session.mounts;
        deploy.env = { ...session.env };
      }
      const files = spec.files?.length
        ? await fetchScriptFiles(join(dirname(ws.dir), 'files'), spec.files, this.attachmentFetch(spec.id))
        : { env: {}, mounts: [] };
      if (stop.stopped) throw new Error(`script ${spec.id} was stopped before it started`);
      const startSpec = {
        runId: spec.id,
        image: this.opts.image,
        argv: ['sh', '-c', spec.command],
        // The container sees the project's vault secrets and the read-only git token, never node-only credentials.
        ...splitSecretEnv(ws.env, containerSecrets(secrets), {
          ...deploy.env,
          VIBEM_SCRIPT_ID: spec.id,
          ...files.env,
          ...registryContainerEnv(secrets),
        }),
        cwd: ws.dir,
        // The master's CA and the proxy's host entry when its repos fetch through the git proxy (VM-971).
        ...checkout.container,
        mounts: [...ws.mounts, ...deploy.mounts, ...files.mounts],
        limits: { memoryMb: spec.resources.mem_limit_mb, cpus: spec.resources.cpus, pids: spec.resources.pids },
        labels: managedLabels({
          kind: 'job',
          createdBy: 'automation',
          project: spec.project_id,
          job: spec.id,
          ...(this.opts.nodeId ? { node: this.opts.nodeId } : {}),
        }),
        user: ws.user,
      };
      handle = await this.opts.runtime.start(startSpec);
      let timedOut = false;
      const running = handle;
      stop.handle = running;
      if (stop.stopped) void running.stop(this.opts.stopGraceMs ?? 10_000).catch(() => undefined);
      timer = setTimeout(() => {
        timedOut = true;
        void running.stop(this.opts.stopGraceMs ?? 10_000).catch(() => undefined);
      }, spec.timeout_s * 1000);
      const tail = new OutputTail(SCRIPT_OUTPUT_MAX_BYTES);
      // What the checkout could not honour (a repo without the deployed branch/tag, VM-255) leads the output.
      for (const w of ws.warnings ?? []) tail.push(`vibem: ${w}`);
      for await (const line of handle.output()) tail.push(line);
      const exit = await handle.wait();
      ended = true;
      clearTimeout(timer);
      let collectError: string | undefined;
      if (spec.collect && exit.exitCode === 0 && !timedOut && !stop.stopped) {
        await collectScriptFile(
          ws.dir,
          spec.collect.path,
          spec.id,
          channel.masterPost?.bind(channel),
          stop.upload.signal,
        ).catch((err: unknown) => {
          collectError = err instanceof Error ? err.message : String(err);
        });
      }
      return {
        ...(collectError !== undefined ? { collect_error: collectError } : {}),
        ...(stop.stopped ? { stopped: true } : {}),
        exit_code: exit.exitCode,
        output: tail.text(),
        truncated: tail.truncated,
        timed_out: timedOut,
        oom: exit.oom === true,
        duration_ms: Math.max(0, this.now() - started),
        // What was checked out (deployments record it, task 160).
        commits: Object.fromEntries(ws.repos.map((r) => [r.name, r.base])),
      };
    } finally {
      if (timer) clearTimeout(timer);
      // A failed output stream or wait must not leave the container running on a removed checkout.
      if (handle && !ended) await handle.stop(this.opts.stopGraceMs ?? 10_000).catch(() => undefined);
      // The deploy socket goes with the container (what the deploy started keeps running).
      await proxy?.close().catch(() => undefined);
      this.scripts.delete(spec.id);
      this.scriptStops.delete(spec.id);
      if (key && shared) {
        // A shared workspace stays for the next script with the key unless its checkout failed or it is released.
        shared.users--;
        if (shared.broken || shared.releasing) await this.dropSharedScript(key, shared);
        else if (shared.users === 0) this.idleSharedScript(key, shared);
      } else if (this.opts.workspace.release) {
        // Also after a checkout that failed half-way (session dir, SSH key dir).
        await this.opts.workspace
          .release(spec.project_slug, spec.id, spec.repos)
          .catch((err: Error) => this.opts.log?.(`script ${spec.id}: releasing the workspace failed: ${err.message}`));
      }
    }
  }

  /**
   * `script.release` (protocol 42, VM-1152): removes the shared script workspace `key`; a script still running in it
   * keeps it until it ends. False when the node has no such workspace.
   */
  async releaseScriptWorkspace(key: string): Promise<{ released: boolean }> {
    const entry = this.sharedScripts.get(key);
    if (!entry) return { released: false };
    entry.releasing = true;
    await this.dropSharedScript(key, entry);
    return { released: true };
  }

  /**
   * `script.stop` (protocol 42, VM-1152): stops the running script `id` (its container gets the stop signal, killed
   * after the grace period); its `script.run` ends with `stopped: true`. False when no such script runs here.
   */
  stopScript(id: string): Promise<{ stopped: boolean }> {
    const control = this.scriptStops.get(id);
    if (!control) return Promise.resolve({ stopped: false });
    control.stopped = true;
    control.upload.abort();
    void control.handle?.stop(this.opts.stopGraceMs ?? 10_000).catch(() => undefined);
    return Promise.resolve({ stopped: true });
  }

  /** The shared script workspaces this node keeps (tests, diagnostics). */
  sharedScriptWorkspaces(): string[] {
    return [...this.sharedScripts.keys()];
  }

  /** Arms the idle removal of a shared workspace no script uses ({@link SHARED_SCRIPT_WORKSPACE_IDLE_MS}). */
  private idleSharedScript(key: string, entry: SharedScriptWorkspace): void {
    if (entry.idle) clearTimeout(entry.idle);
    entry.idle = setTimeout(() => {
      entry.idle = undefined;
      if (entry.users > 0) return;
      this.opts.log?.(
        `shared script workspace ${key}: unused for ${SHARED_SCRIPT_WORKSPACE_IDLE_MS / 3600_000} h, removed`,
      );
      entry.releasing = true;
      void this.dropSharedScript(key, entry);
    }, this.opts.sharedScriptIdleMs ?? SHARED_SCRIPT_WORKSPACE_IDLE_MS);
    entry.idle.unref?.();
  }

  /** Removes a shared workspace once no script runs in it (once). */
  private async dropSharedScript(key: string, entry: SharedScriptWorkspace): Promise<void> {
    if (entry.users > 0 || entry.dropped) return;
    entry.dropped = true;
    if (entry.idle) clearTimeout(entry.idle);
    if (this.sharedScripts.get(key) === entry) this.sharedScripts.delete(key);
    // A checkout still being made is awaited, so its directory goes too.
    await entry.ready.catch(() => undefined);
    await this.opts.workspace
      .release?.(entry.projectSlug, key, entry.repos)
      .catch((err: Error) => this.opts.log?.(`shared script workspace ${key}: releasing failed: ${err.message}`));
  }

  /** A deploy target this node declares (task VM-231), or a clear error. */
  private async deployTarget(name: string): Promise<DeployTarget> {
    if (!this.opts.dockerInRun) {
      throw new Error(
        `deploy target ${name}: this node has no Docker socket to offer deployments (Docker runtime only)`,
      );
    }
    const target = await this.opts.deployTargets?.get(name);
    if (!target) {
      throw new Error(
        `this node has no deploy target ${name}: the owner declares it in deploy-targets.json in the node's data dir`,
      );
    }
    return target;
  }

  /**
   * A workspace terminal's environment (task 481): a fresh checkout of the project's repos on `spec.branch` (git
   * credentials from `secrets.request` with the terminal id, like a script), and a memory-capped run-image container
   * idling on it (`vibem.kind=terminal`; a node restart reaps leftovers) for the terminal to exec its shell into.
   * `close` pushes the branch of every repo that got commits, stops the container and removes the checkout.
   */
  async workspaceShell(spec: WorkspaceShellSpec): Promise<WorkspaceShell> {
    const channel = this.channel;
    if (!channel) throw new Error('the node channel is not ready');
    if (this.scripts.has(spec.id) || this.active.has(spec.id)) throw new Error(`session ${spec.id} is already active`);
    this.scripts.add(spec.id);
    let ws: PreparedWorkspace | undefined;
    let handle: RuntimeHandle | undefined;
    let lease: AccountLease | undefined;
    /** Stops the container and frees the account; the checkout stays. */
    const stop = async () => {
      if (handle) await handle.stop(this.opts.stopGraceMs ?? 10_000).catch(() => undefined);
      // The account is free again once nothing in the container can use it (task 496).
      await lease?.release().catch(() => undefined);
      this.scripts.delete(spec.id);
    };
    const release = async () => {
      await stop();
      await this.opts.workspace
        .release?.(spec.project_slug, spec.id, spec.repos)
        .catch((err: Error) => this.opts.log?.(`terminal ${spec.id}: releasing the workspace failed: ${err.message}`));
      await this.dropTerminalState(spec.id);
    };
    try {
      // The node's automatic mounts (task VM-222): checked first, like a run's, so a missing required source refuses
      // the terminal before anything is cloned.
      let nodeMounts: RuntimeMount[] = [];
      if (spec.node_mounts?.length) {
        const tools = this.opts.dataDir.path?.('tools');
        const checked = await checkNodeMounts(spec.node_mounts, {
          dataDir: tools ? dirname(tools) : undefined,
          view: this.opts.mountView,
        });
        if (checked.refused) throw new Error(`${PLACEMENT_REFUSED_PREFIX}${checked.refused}`);
        nodeMounts = checked.mounts;
        if (checked.skipped.length)
          this.opts.log?.(`terminal ${spec.id}: node mounts skipped: ${skippedMountsText(checked.skipped)}`);
      }
      const secrets = await channel.requestSecrets(spec.id);
      const credentials = gitCredentials(secrets);
      const remoteCreds = remoteCredentials(secrets, (msg) => this.opts.log?.(`terminal ${spec.id}: ${msg}`));
      const ssh = await this.sshProxy(secrets);
      const checkout = await this.sessionCheckout(
        `terminal ${spec.id}`,
        {
          projectSlug: spec.project_slug,
          sessionId: spec.id,
          branch: spec.branch,
          repos: spec.repos,
          ...(credentials ? { credentials } : {}),
          ...(Object.keys(remoteCreds).length ? { remoteCredentials: remoteCreds } : {}),
          ...(ssh ? { ssh } : {}),
        },
        {
          id: spec.id,
          project_id: spec.project_id,
          mode: 'terminal',
          network: { policy: spec.network?.policy ?? 'full', allow: [...(spec.network?.allow ?? [])] },
          provider: spec.network?.provider ?? 'claude',
          repos: spec.repos,
          ...(spec.node_env ? { node_env: spec.node_env } : {}),
          resources: { mem_limit_mb: spec.memory_mb, cpus: 2, pids: 512 },
        },
        secrets,
      );
      ws = checkout.ws;
      // Before the container exists: a node that dies from here on finds the checkout again (task 498).
      await this.saveTerminalState({ spec, ws });
      const plan = this.terminalNetwork(spec.id, spec.project_id, spec.network);
      // A node-login account (task 496): locked for the terminal like for a run (one session at a time, SPEC §17.30).
      if (spec.account?.node_login) {
        const key = await this.accountKey(spec.account);
        lease = await this.opts.locks
          .acquire(key, spec.id, { timeoutMs: 2000, signal: this.closing.signal, mode: 'session' })
          .catch(() => {
            throw new Error(`account ${spec.account!.name ?? spec.account!.id} is in use by another session`);
          });
      }
      // The run environment (task 494): data-dir tools, Nix profiles, the vibem CLI, the project cache.
      const session = await this.terminalSession(
        spec.project_id,
        lease && spec.account ? { lease, provider: spec.account.provider } : undefined,
      );
      handle = await this.opts.runtime.start({
        runId: spec.id,
        image: this.opts.image,
        argv: ['sleep', 'infinity'],
        // No secrets in the container config (task 252: Docker keeps Env on disk): the project's secrets go into the
        // shell's exec env only (`env` below); the node pushes with its own credentials.
        // The node env is the lowest layer (task VM-222), as for runs.
        env: { ...spec.node_env, ...ws.env, ...session.env, ...plan.env, VIBEM_TERMINAL_ID: spec.id },
        cwd: ws.dir,
        // The master's CA and the proxy's host entry when its repos fetch through the git proxy (VM-971).
        ...checkout.container,
        mounts: [...ws.mounts, ...session.mounts, ...nodeMounts],
        limits: { memoryMb: spec.memory_mb, cpus: 2, pids: 512 },
        labels: managedLabels({
          kind: 'terminal',
          createdBy: 'owner',
          project: spec.project_id,
          ...(this.opts.nodeId ? { node: this.opts.nodeId } : {}),
        }),
        user: ws.user,
        ...(spec.root ? { rootShell: true } : {}),
        ...(plan.egress ? { egress: plan.egress } : plan.network ? { network: plan.network } : {}),
      });
      const prepared = ws;
      let closed: Promise<WorkspaceShellEnd> | undefined;
      // The project's vault secrets and the read-only git token, never the push token or node-only keys.
      const shellEnv = containerSecrets(secrets);
      return {
        container: handle.id,
        user: prepared.user,
        dir: prepared.dir,
        ...(Object.keys(shellEnv).length ? { env: shellEnv } : {}),
        close: () =>
          (closed ??= (async () => {
            const errors: string[] = [];
            // What the owner left uncommitted becomes a WIP commit first (decision 66, task 495), inside the
            // container: the worktree is the shell's, its hooks and git config must never run on the node.
            await this.commitLeftovers(spec, prepared, handle!).catch((err: Error) =>
              errors.push(`auto-commit: ${err.message}`.slice(0, 2000)),
            );
            const end = await this.pushTerminal(spec, prepared, credentials, remoteCreds, ssh);
            end.errors.unshift(...errors);
            if (end.errors.length) {
              // The checkout has the only copy of what failed (VM-2300): kept, and the salvage tries again.
              await stop();
              if (await this.keepTerminal({ spec, ws: prepared }, end.errors)) return { ...end, kept: true };
            }
            await release();
            return end;
          })()),
      };
    } catch (err) {
      await release();
      throw err;
    }
  }

  /**
   * The network of a terminal's container (task 491): the project's policy like a run of the project — `full` on the
   * project network, restricted ones behind an egress sidecar named after the terminal — never the default bridge.
   */
  /**
   * The checkout of a workspace terminal or a script (task VM-971), like a run's (VM-952): with the master's git proxy
   * (the session's read token) and a clone step (Docker, or an injected one) its repos clone fresh in a short first
   * container of the session, then `afterClone`; else (an older master, another runtime, an image without the clone
   * step) the node prepares them as before. `container` is what the session's own container needs to keep fetching
   * through the proxy: the master's CA file and the proxy name's host entry (VM-580).
   */
  private async sessionCheckout(
    label: string,
    input: PrepareInput,
    session: CloneSession,
    secrets: Readonly<Record<string, string>>,
  ): Promise<{ ws: PreparedWorkspace; container: { files?: Record<string, string>; extraHosts?: string[] } }> {
    const runner = this.cloneStepFor(false);
    const workspace = this.opts.workspace;
    const full: PrepareInput = { ...input };
    let extraHost: string | undefined;
    let ca: string | undefined;
    if (runner && workspace.afterClone && readProxyPath(secrets)) {
      const base = await readProxyBase({
        masterUrl: this.opts.masterUrl,
        ca: this.sessionCa(),
        restricted: session.network.policy !== 'full',
        host: false,
        certNames: () => this.masterCertNames(),
        resolve: this.opts.resolveHost ?? resolveHost,
      });
      if (base.plainBecause) this.opts.log?.(`${label}: ${base.plainBecause}`);
      const readProxy = readProxyUrl(base.base, secrets);
      if (readProxy) {
        full.readProxy = readProxy;
        full.clone = true;
        if (secrets[READ_PROXY_SSH_ENV] === '1') full.readProxySsh = true;
        if (base.tls) {
          full.readProxyCaFile = RUN_MASTER_CA_PATH;
          ca = this.sessionCa();
        }
        extraHost = base.tls?.extraHost;
      }
    }
    let ws = await workspace.prepare(full);
    if (ws.clone && runner && workspace.afterClone) {
      const tracker = new CloneStepTracker(() => undefined);
      const output: string[] = [];
      const code = await runner(
        {
          run: session,
          ws,
          secrets,
          image: this.opts.image,
          ...(extraHost ? { extraHost } : {}),
          signal: this.closing.signal,
        },
        (text) => {
          if (!tracker.feed(text) && output.length < 40) output.push(text);
        },
      );
      if (tracker.failure || code !== 0) {
        throw new Error(tracker.failure ?? cloneExitReason(code, output));
      }
      if (!tracker.started) {
        this.opts.log?.(`${label}: the image ${this.opts.image} has no clone step; the node prepares the repos`);
        ws = await workspace.prepare({ ...full, clone: false });
      } else {
        ws = await workspace.afterClone(full, ws, { repos: tracker.repos, warnings: tracker.warnings });
      }
    }
    return {
      ws,
      container: {
        ...(ca ? { files: { [RUN_MASTER_CA_PATH]: ca } } : {}),
        ...(extraHost ? { extraHosts: [extraHost] } : {}),
      },
    };
  }

  private terminalNetwork(id: string, projectId: string, network: TerminalNetwork | undefined) {
    return planRunNetwork({
      runId: id,
      projectId,
      policy: network?.policy ?? 'full',
      allow: network?.allow ?? [],
      provider: network?.provider ?? 'claude',
      masterUrl: this.opts.masterUrl,
    });
  }

  /**
   * Commits what a workspace terminal left uncommitted (task 495): `WIP from terminal <id> <n>` in every writable repo
   * of the checkout, run in the terminal's container with hooks off (the workshop auto-commit script, task 439); the
   * workspace repo excludes the nested repos. Errors are collected, the push still runs.
   */
  private async commitLeftovers(
    spec: WorkspaceShellSpec,
    ws: PreparedWorkspace,
    handle: RuntimeHandle,
    staleLocks = false,
  ): Promise<void> {
    const log = (msg: string) => this.opts.log?.(`terminal ${spec.id}: ${msg}`);
    const subject = `WIP from terminal ${spec.id.slice(-8).toLowerCase()}`;
    await this.commitWorktree(ws, handle, subject, log, undefined, staleLocks);
  }

  /**
   * Commits what is uncommitted in every writable repo of a checkout as `<subject> <n>`, inside `handle`'s container
   * (hooks off, the workshop auto-commit script); the workspace repo excludes the nested repos. Returns the repos that
   * got a commit; throws the collected errors after trying every repo.
   */
  private async commitWorktree(
    ws: PreparedWorkspace,
    handle: RuntimeHandle,
    subject: string,
    log: (msg: string) => void,
    /** Author and committer (VM-1337: the run's `git_identity`); default the node's. */
    identity?: GitIdentity,
    /** The checkout's session is dead: git locks it left are stale and removed first (VM-2256). */
    staleLocks = false,
  ): Promise<string[]> {
    if (!handle.exec) return [];
    const errors: string[] = [];
    const committed: string[] = [];
    for (const p of ws.repos) {
      if (p.readonly || !p.branch) continue;
      const excludes =
        p.role === 'workspace' ? ws.repos.filter((r) => r !== p).map((r) => `:(exclude)${relative(p.dir, r.dir)}`) : [];
      let timer: NodeJS.Timeout | undefined;
      try {
        const out = await Promise.race([
          handle.exec(autoCommitArgv(p.dir, subject, 1, excludes, identity, staleLocks)),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('timed out after 60 s')), AUTOCOMMIT_TIMEOUT_MS);
            timer.unref?.();
          }),
        ]);
        const marker = /^VIBEM_AUTOCOMMIT (\S+)(.*)$/m.exec(out);
        if (!marker) throw new Error(out.trim().slice(-500) || 'no output');
        if (marker[1] === 'error') throw new Error((marker[2] ?? '').trim().slice(0, 500));
        if (marker[1] !== 'none') {
          committed.push(p.name);
          log(`committed leftovers in ${p.name} as ${marker[1]}`);
        }
      } catch (err) {
        errors.push(`${p.name}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    if (errors.length) throw new Error(errors.join('; '));
    return committed;
  }

  /**
   * Interactive sessions (chats, controllers; task 501): what the agent left uncommitted becomes `WIP from chat <id>
   * <n>` on the run branch before the session lets go — when it goes idle (post-run git then pushes it and ending the
   * idle session merges it) and when it is stopped (not killed, not taken over). At most once per session start.
   */
  private commitSessionLeftovers(run: RunStart, entry: ActiveRun): Promise<void> {
    const handle = entry.handle;
    const ws = entry.ws;
    if (!handle?.exec || !ws || entry.host) return Promise.resolve();
    return (entry.leftovers ??= this.commitWorktree(
      ws,
      handle,
      `WIP from chat ${run.id.slice(-8).toLowerCase()}`,
      (msg) => this.opts.log?.(`run ${run.id}: ${msg}`),
      run.git_identity,
    ).then(
      () => undefined,
      (err: Error) => this.opts.log?.(`run ${run.id}: committing leftovers failed: ${err.message}`),
    ));
  }

  /**
   * After an answered turn of a session without live input (Codex exec; task 523) the agent's container has exited:
   * a short-lived, network-less run-image container on the same worktree commits what the turn left — as the
   * workshop's per-turn auto-commit (`Workshop chat turn <n>`, task 439) or else as `WIP from chat <id> <n>`
   * (task 501). Also after a turn that ended the session with an error (VM-2499; `ended`: git locks it left are stale).
   * Returns the repos that got a commit, or null after a failure, which is logged; the session still goes idle.
   */
  private async commitAfterExit(run: RunStart, ws: PreparedWorkspace, ended = false): Promise<string[] | null> {
    if (!ws.repos.some((r) => !r.readonly && r.branch)) return [];
    const log = (msg: string) => this.opts.log?.(`run ${run.id}: ${msg}`);
    let handle: RuntimeHandle | undefined;
    try {
      handle = await this.opts.runtime.start({
        runId: `${run.id}-commit`,
        image: this.opts.image,
        argv: ['sleep', 'infinity'],
        env: { ...ws.env },
        cwd: ws.dir,
        mounts: ws.mounts,
        limits: { memoryMb: 256, cpus: 1, pids: 128 },
        labels: {
          ...managedLabels({
            kind: 'job',
            createdBy: 'system',
            project: run.project_id,
            run: run.id,
            ...(this.opts.nodeId ? { node: this.opts.nodeId } : {}),
          }),
          [STEP_LABEL]: 'commit',
        },
        user: ws.user,
        network: 'none',
      });
      const subject = run.autocommit ? WORKSHOP_TURN_SUBJECT : `WIP from chat ${run.id.slice(-8).toLowerCase()}`;
      return await this.commitWorktree(ws, handle, subject, log, run.git_identity, ended);
    } catch (err) {
      log(`committing the turn failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    } finally {
      await handle?.stop(0).catch(() => undefined);
    }
  }

  /**
   * Data-dir mounts and env of a terminal container (task 494): tools, Nix profiles, the vibem CLI and the project
   * cache like a run of the project, without an account. A data dir that cannot provide them leaves the image's PATH.
   */
  private async terminalSession(
    projectId: string,
    account?: { lease: AccountLease; provider: RunStart['provider'] },
  ): Promise<{ env: Record<string, string>; mounts: PreparedWorkspace['mounts'] }> {
    try {
      const session = await this.opts.dataDir.sessionData({
        projectId,
        ...(account && (account.provider === 'claude' || account.provider === 'codex')
          ? { account: account.lease, provider: account.provider }
          : {}),
      });
      return { env: session.env, mounts: session.mounts };
    } catch (err) {
      // An account that cannot be mounted is an error; without one the image's PATH will do.
      if (account) throw err;
      this.opts.log?.(`terminal session data unavailable: ${(err as Error).message}`);
      return { env: {}, mounts: [] };
    }
  }

  /** Whether a run is idle in its kept session dir here (a session shell can start on it, task 490). */
  hasKeptSession(runId: string): boolean {
    return this.kept.has(runId);
  }

  /**
   * A session shell (task 490): a memory-capped run-image container idling on the kept worktree of a run that went
   * idle here (taken over), for a terminal to exec into — the agent's own container is gone once it stopped. It gets
   * the run's git env and network but no secrets or provider login; `close` only stops the container (the worktree
   * stays the run's). Closed when the run's session is released here.
   */
  async sessionShell(runId: string, id: string): Promise<WorkspaceShell> {
    const kept = this.kept.get(runId);
    if (!kept) throw new Error(`run ${runId} has no kept session on this node`);
    const plan = this.terminalNetwork(id, kept.projectId, { ...kept.network, provider: kept.provider });
    const session = await this.terminalSession(kept.projectId);
    const handle = await this.opts.runtime.start({
      runId: id,
      image: this.opts.image,
      argv: ['sleep', 'infinity'],
      env: { ...kept.env, ...session.env, ...plan.env, VIBEM_TERMINAL_ID: id, VIBEM_RUN_ID: runId },
      cwd: kept.dir,
      mounts: [...kept.mounts, ...session.mounts],
      limits: { memoryMb: kept.memoryMb, cpus: 2, pids: 512 },
      labels: managedLabels({
        kind: 'terminal',
        createdBy: 'owner',
        project: kept.projectId,
        ...(this.opts.nodeId ? { node: this.opts.nodeId } : {}),
      }),
      user: kept.user,
      ...(plan.egress ? { egress: plan.egress } : plan.network ? { network: plan.network } : {}),
    });
    const shells = this.sessionShells.get(runId) ?? new Set<WorkspaceShell>();
    this.sessionShells.set(runId, shells);
    let closed: Promise<WorkspaceShellEnd> | undefined;
    const shell: WorkspaceShell = {
      container: handle.id,
      user: kept.user,
      dir: kept.dir,
      close: () =>
        (closed ??= (async () => {
          shells.delete(shell);
          if (shells.size === 0 && this.sessionShells.get(runId) === shells) this.sessionShells.delete(runId);
          await handle.stop(this.opts.stopGraceMs ?? 10_000).catch(() => undefined);
          return { pushed: [], errors: [] };
        })()),
    };
    shells.add(shell);
    return shell;
  }

  /**
   * Drops the kept session of an idle run that ended (task 493): its session shells, then its worktree. When the last
   * push of its work failed, the worktree goes only once the salvage pushed it (VM-2869).
   */
  private async releaseKept(runId: string): Promise<void> {
    let kept = this.kept.get(runId);
    if (!kept || this.active.has(runId)) return;
    if (kept.unsaved) {
      // One that still asks what becomes of the idle session (node start) may get the answer from before the end.
      const asking = this.runSalvages.get(runId);
      asking?.resumed.abort();
      await asking?.done;
      // Pushed and released meanwhile, or kept once more by that answer.
      kept = this.kept.get(runId);
      if (!kept?.unsaved) return;
      await this.closeSessionShells(runId);
      // On a full disk the kept state stays: the next node process asks the master with it.
      await this.writeRunState(kept.unsaved).then(
        () => this.dropKeptState(runId),
        (err: Error) => this.opts.log?.(`run ${runId}: ${err.message}`),
      );
      if (this.kept.get(runId) !== kept) return; // another stop was faster
      this.kept.delete(runId);
      this.opts.log?.(
        `run ${runId}: ended while idle with work that is not pushed; its session dir goes after the push`,
      );
      void this.salvageRun(kept.unsaved);
      return;
    }
    this.kept.delete(runId);
    await this.dropKeptState(runId);
    await this.closeSessionShells(runId);
    await this.opts.workspace
      .release?.(kept.projectSlug, runId, kept.repos)
      .catch((err: Error) => this.opts.log?.(`run ${runId}: releasing the kept session failed: ${err.message}`));
    this.opts.log?.(`run ${runId}: kept session released (the run ended while idle)`);
  }

  /** Stops the session shells of a run whose worktree is about to go (task 490). */
  private async closeSessionShells(runId: string): Promise<void> {
    const shells = this.sessionShells.get(runId);
    if (!shells) return;
    await Promise.all([...shells].map((s) => s.close().catch(() => undefined)));
  }

  /** Accepts a run (validation only); the session runs in the background. */
  /** User and workspace of a live host-runtime run here (terminals, task 482), else null. */
  hostShellOf(runId: string): { user: string; cwd: string } | null {
    return this.active.get(runId)?.hostShell ?? null;
  }

  /** Runtimes this node offers runs (heartbeat `runtimes`, task 467). */
  runtimes(): ('docker' | 'host')[] {
    return this.opts.hostRuntime ? ['docker', 'host'] : ['docker'];
  }

  start(run: RunStart): Promise<void> {
    if (!this.channel) return Promise.reject(new Error('the node channel is not ready'));
    if (this.active.has(run.id)) return Promise.reject(new Error(`run ${run.id} is already active on this node`));
    if (!runAdapter(this.opts.adapters, run)) {
      return Promise.reject(new Error(`no ${run.provider} adapter on this node`));
    }
    if (run.runtime === 'host' && !this.opts.hostRuntime) {
      return Promise.reject(new Error('this node has no host runtime (systemd as root, VIBEM_HOST_RUNTIME)'));
    }
    const entry: ActiveRun = {
      ...(run.runtime === 'host' ? { host: true } : {}),
      abort: new AbortController(),
      control: { paused_at: null, max_run_minutes: null, cpus: null, memory_mb: null },
      cpus: run.resources.cpus,
      ...(run.resources.max_load_per_core !== undefined ? { maxLoadPerCore: run.resources.max_load_per_core } : {}),
    };
    this.active.set(run.id, entry);
    const channel = this.channel;
    // A salvage of this run's previous session must not touch the session dir any more (VM-2220).
    clearTimeout(this.salvageTimers.get(run.id));
    this.salvageTimers.delete(run.id);
    const salvage = this.runSalvages.get(run.id);
    salvage?.resumed.abort();
    const done: Promise<void> = (
      salvage ? salvage.done.then(() => this.execute(run, entry, channel)) : this.execute(run, entry, channel)
    )
      .catch((err: unknown) => this.opts.log?.(`run ${run.id}: ${(err as Error).message ?? String(err)}`))
      .finally(() => this.executing.delete(done));
    this.executing.add(done);
    return Promise.resolve();
  }

  /**
   * Waits (at most `timeoutMs`) until every run execution in progress has finished its bookkeeping — exit report,
   * account lock release, session dir writes — so a node stop leaves its data dir quiet (task 447). Sessions that keep
   * running (a container outlives the node process) are not stopped; the wait just ends at the timeout. Runs that
   * still wait for their account lease are abandoned, so none takes a lock after the node stopped (task 471).
   */
  async drain(timeoutMs = 5000): Promise<void> {
    clearTimeout(this.cleanUpTimer);
    // Where each session's output stands (VM-1661): the next node process re-adopts it from exactly there.
    await Promise.all([...this.active.values()].map((e) => this.saveAdopt(e)));
    this.closing.abort();
    if (this.executing.size === 0) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled([...this.executing]),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]);
    clearTimeout(timer);
  }

  /**
   * Stops a run's session: before its container started the run is abandoned, else SIGINT then kill after the grace
   * period — or at once with `kill` (task 184). A paused run is resumed first so it can react. `salvage` (VM-2283): the
   * master gave the run up and withdrew its git tokens, so its work is saved like a lost run's after it stopped.
   */
  async stop(runId: string, reason: string, kill = false, keep = false, salvage = false): Promise<boolean> {
    const entry = this.active.get(runId);
    if (!entry) {
      // An idle run the master ended (task 493): its kept worktree and session shells go now, not at the next restart.
      // Not for a takeover (`keep`), which wants the session. Still false: no exit will be reported for it.
      if (!keep && this.kept.has(runId)) await this.releaseKept(runId);
      return false;
    }
    if (keep && !entry.stopReason) entry.keepSession = true;
    if (salvage) entry.salvage = true;
    entry.stopReason ??= reason;
    if (kill) entry.stopKill = true;
    entry.abort.abort();
    // A push on demand importing the branch keeps the container frozen for a moment (task VM-154).
    await entry.frozen;
    if (entry.control.paused_at && this.opts.control) {
      await this.opts.control.resume(runId).catch(() => undefined);
      entry.control.paused_at = null;
    }
    const handle = entry.handle;
    // A session waiting for a wake-up (VM-213): a graceful stop first gives it one turn to commit and hand off.
    const input = entry.input;
    const steer = entry.adapter?.steer?.bind(entry.adapter);
    if (handle?.write && !kill && !keep && input?.open && input.holding && steer) {
      this.endHold(input, false);
      const turn = new Promise<void>((resolve) => {
        input.wrapUp = resolve;
        setTimeout(resolve, this.opts.wrapUpMs ?? 3 * 60_000).unref?.();
      });
      if (handle.write(steer(wrapUpMessage(reason), []))) {
        input.written++;
        void turn.finally(() => handle.stop(this.opts.stopGraceMs ?? 10_000)).catch(() => undefined);
        return true;
      }
      input.wrapUp = undefined;
    }
    if (handle) this.stopSession(entry, handle, kill);
    return true;
  }

  /**
   * Interrupts a session, killed after the grace or at once with `kill`. A stopped chat keeps its work (task 501):
   * leftovers become a WIP commit before the interrupt; a kill or a takeover (which resumes the same worktree) skip it.
   */
  private stopSession(entry: ActiveRun, handle: RuntimeHandle, kill: boolean): void {
    const leftovers =
      entry.session && !kill && !entry.keepSession
        ? this.commitSessionLeftovers(entry.session, entry)
        : Promise.resolve();
    void leftovers.finally(() => handle.stop(kill ? 0 : (this.opts.stopGraceMs ?? 10_000))).catch(() => undefined);
  }

  /**
   * Manual control of a running run (SPEC §17.29, task 184); returns the run's control state. Errors (not running
   * here, no such process/container, unsupported) are thrown for the master's `command.result`.
   */
  async control(runId: string, action: RunControlAction): Promise<RunControlState> {
    const entry = this.active.get(runId);
    if (!entry?.handle || entry.startedAt === undefined) throw new Error('the run is not running on this node');
    if (entry.stopReason) throw new Error('the run is stopping');
    // Pause/resume must not race the freeze of a push on demand (task VM-154).
    await entry.frozen;
    // Sleep (task VM-957) only closes the session's input: no container control, host runs too.
    const own = action.action === 'time_limit' || action.action === 'sleep';
    if (entry.host && !own) {
      throw new Error('manual control of host runs is not supported yet (time limit and sleep only)');
    }
    const ctl = this.opts.control;
    if (!ctl && !own) throw new Error('this node cannot control runs');
    const state = entry.control;
    switch (action.action) {
      case 'pause':
        if (!state.paused_at) {
          await ctl!.pause(runId);
          state.paused_at = new Date(this.now()).toISOString();
        }
        break;
      case 'resume':
        // A run taken over from an older node may be paused without a record of it (VM-2287); no-op when it is not.
        if (state.paused_at || entry.adopted) {
          await ctl!.resume(runId);
          state.paused_at = null;
        }
        break;
      case 'kill':
        await ctl!.kill(runId, action.pid, {
          ...(action.group !== undefined ? { group: action.group } : {}),
          ...(action.signal ? { signal: action.signal } : {}),
          graceMs: (action.grace_s ?? 5) * 1000,
        });
        break;
      case 'stop_container':
        await ctl!.stopChild(runId, action.container);
        break;
      case 'limits':
        await ctl!.update(runId, {
          ...(action.cpus !== undefined ? { cpus: action.cpus } : {}),
          ...(action.memory_mb !== undefined ? { memoryMb: action.memory_mb } : {}),
        });
        if (action.cpus !== undefined) {
          state.cpus = action.cpus;
          // The owner's limit wins over load shedding (VM-1048): the shedder leaves the run alone from now on.
          entry.shed = undefined;
        }
        if (action.memory_mb !== undefined) state.memory_mb = action.memory_mb;
        break;
      case 'time_limit':
        state.max_run_minutes = action.max_run_minutes;
        this.arm(entry, action.max_run_minutes);
        break;
      case 'sleep': {
        // Now when every message is answered, else right after the current turn (settleInput).
        const interactive = entry.interactive;
        if (!interactive || !entry.input?.open || interactive.wentIdle) {
          throw new Error('only a live controller or chat session can sleep');
        }
        // Its background jobs would die with the container (VM-958): no sleep while they run.
        if (entry.input.jobs.size > 0) throw new Error(`cannot sleep yet: ${jobsText(entry.input)}`);
        interactive.sleep = true;
        this.letGo(entry);
        break;
      }
    }
    // At once, not with the next output (VM-2287): a paused run prints nothing, and the next node process must know.
    await this.saveAdopt(entry);
    await this.ownerEvent(runId, { action: action.action, text: describeControl(action) });
    return { ...state };
  }

  /**
   * A steer message into the running session (task 316): written to the CLI's stdin at once (the CLI takes it at its
   * next turn) and recorded in the transcript as an owner event. Sessions without live input (Codex exec) refuse.
   */
  async steer(
    runId: string,
    text: string,
    by: string,
    attachments: readonly NodeAttachment[] = [],
  ): Promise<{ delivered: boolean; queued: boolean }> {
    const entry = this.active.get(runId);
    if (!entry?.handle || entry.startedAt === undefined) throw new Error('the run is not running on this node');
    if (entry.postRun) throw postRunError();
    if (entry.stopReason) throw new Error('the run is stopping');
    const steer = entry.adapter?.steer?.bind(entry.adapter);
    if (entry.adopted && !entry.handle.write) {
      throw new Error('the session was re-adopted after a node restart: its stdin is closed, so it takes no steer');
    }
    if (!steer || !entry.input || !entry.handle.write) {
      throw new Error(`${entry.adapter?.name ?? 'this'} sessions take no live input; steer needs a Claude run`);
    }
    // An idle interactive session ends for good (its next message resumes it); a work run between turns does not.
    if (entry.interactive && !entry.input.open) throw new Error(FINISHED);
    const { message, images } = await this.withAttachments(runId, entry, text, attachments);
    if (entry.postRun) throw postRunError();
    if (entry.stopReason) throw new Error('the run is stopping');
    if (entry.interactive && !entry.input.open) throw new Error(FINISHED);
    let queued = false;
    if (!entry.input.open || entry.exited) {
      // VM-527: stdin is closed but the run goes on (the CLI still works, or post-run has not started): the message
      // waits and resumes the session as its next input when the CLI exits.
      (entry.queuedSteers ??= []).push({ text, by, message, images });
      queued = true;
    } else {
      // A waiting session (VM-213): the message starts its next turn now instead of at the wake-up.
      if (entry.input.holding) this.endHold(entry.input, false);
      if (!entry.handle.write(steer(message, images))) {
        (entry.queuedSteers ??= []).push({ text, by, message, images });
        queued = true;
      } else entry.input.written++;
    }
    await this.ownerEvent(runId, {
      action: 'steer',
      text: queued ? `${text}\n${QUEUED_NOTE}` : text,
      by,
      // What the transcript shows with the message (task 537): names and artifacts, never the bytes.
      ...(attachments.length
        ? {
            attachments: attachments.map((a) => ({
              artifact_id: a.artifact_id ?? null,
              name: a.path.split('/').pop()!,
              mime: a.mime,
              size:
                a.data === undefined
                  ? (a.size ?? 0)
                  : Math.floor((a.data.length * 3) / 4) - (a.data.endsWith('==') ? 2 : a.data.endsWith('=') ? 1 : 0),
              kind: a.kind,
              path: a.path,
            })),
          }
        : {}),
    });
    return { delivered: !queued, queued };
  }

  /** Large attachments of `runId` streamed from the master (task VM-2106), when the channel can. */
  private attachmentFetch(runId: string): ((artifactId: string) => AsyncIterable<Uint8Array>) | undefined {
    const channel = this.channel;
    if (!channel?.fetchAttachment) return undefined;
    return (artifactId) => channel.fetchAttachment!(runId, artifactId);
  }

  /** Saves a message's attachments into the session workspace (task 537); the images for the adapter. */
  private async withAttachments(
    runId: string,
    entry: ActiveRun,
    text: string,
    attachments: readonly NodeAttachment[],
  ): Promise<{ message: string; images: AgentImage[] }> {
    if (attachments.length === 0) return { message: text, images: [] };
    if (!entry.wsDir) throw new Error('the session has no workspace for attachments');
    const saved = await saveAttachments(entry.wsDir, attachments, this.attachmentFetch(runId));
    return { message: text + failedNote(saved.failed), images: saved.images };
  }

  /** An owner event in the run's transcript (task 316): steer messages and manual control actions. */
  /** Runs the load shedder may throttle (VM-1048): running Docker runs that are not stopping. */
  sheddable(): SheddableRun[] {
    if (!this.opts.control) return [];
    const out: SheddableRun[] = [];
    for (const [runId, e] of this.active) {
      if (!e.handle || e.startedAt === undefined || e.host || e.stopReason || e.cpus === undefined) continue;
      out.push({
        runId,
        startedAt: e.startedAt,
        cpus: e.shed?.to ?? e.control.cpus ?? e.cpus,
        shed: e.shed !== undefined,
        pinned: e.shed === undefined && e.control.cpus !== null,
        ...(e.maxLoadPerCore !== undefined ? { maxLoadPerCore: e.maxLoadPerCore } : {}),
      });
    }
    return out;
  }

  /** Lowers a run's CPU limit for load shedding (VM-1048); logged and noted in its transcript as the node's action. */
  async shed(runId: string, cpus: number, text: string): Promise<void> {
    const entry = this.sheddableEntry(runId);
    await entry.frozen;
    const from = entry.shed?.from ?? entry.control.cpus ?? entry.cpus!;
    await this.opts.control!.update(runId, { cpus });
    entry.shed = { from, to: cpus };
    await this.saveAdopt(entry);
    this.opts.log?.(`run ${runId}: ${text}`);
    await this.ownerEvent(runId, { action: 'limits', text, by: 'node' });
  }

  /** Gives a shed run its CPU limit back (VM-1048). */
  async unshed(runId: string, text: string): Promise<void> {
    const entry = this.sheddableEntry(runId);
    const shed = entry.shed;
    if (!shed) return;
    await entry.frozen;
    await this.opts.control!.update(runId, { cpus: shed.from });
    entry.shed = undefined;
    await this.saveAdopt(entry);
    this.opts.log?.(`run ${runId}: ${text}`);
    await this.ownerEvent(runId, { action: 'limits', text, by: 'node' });
  }

  private sheddableEntry(runId: string): ActiveRun {
    const entry = this.active.get(runId);
    if (!entry?.handle || entry.startedAt === undefined || entry.stopReason) throw new Error('the run is not running');
    if (!this.opts.control || entry.host || entry.cpus === undefined) throw new Error('the run has no live limits');
    return entry;
  }

  private async ownerEvent(
    runId: string,
    ev: { action: string; text: string; by?: string; attachments?: object[] },
  ): Promise<void> {
    const line = JSON.stringify({ type: 'vibem.owner', ...ev });
    await this.channel?.runEvent(runId, line, [{ kind: 'owner', ...ev }]).catch(() => undefined);
  }

  /**
   * A user message into an interactive session (task 359): written to the CLI's stdin as the next turn; the idle
   * timer waits until it is answered.
   */
  async input(
    runId: string,
    text: string,
    attachments: readonly NodeAttachment[] = [],
    messageId?: string,
  ): Promise<void> {
    const entry = this.active.get(runId);
    if (!entry?.handle || entry.startedAt === undefined) throw new Error('the run is not running on this node');
    if (entry.stopReason) throw new Error('the run is stopping');
    if (!entry.interactive) throw new Error('the run is not an interactive session');
    const message = entry.adapter?.userMessage?.bind(entry.adapter);
    if (!message || !entry.input || !entry.handle.write) {
      throw new Error(`${entry.adapter?.name ?? 'this'} sessions take no live input`);
    }
    if (!entry.input.open || entry.interactive.wentIdle) throw new Error('the session went idle; resume it');
    // Saved first (task 537): the checks below and the write happen without a pause in between.
    const withFiles = await this.withAttachments(runId, entry, text, attachments);
    if (!entry.input.open || entry.interactive.wentIdle) throw new Error('the session went idle; resume it');
    if (entry.interactive.idle) clearTimeout(entry.interactive.idle);
    entry.interactive.idle = undefined;
    if (entry.input.quiet) clearTimeout(entry.input.quiet);
    entry.input.quiet = undefined;
    if (!entry.handle.write(message(withFiles.message, withFiles.images, messageId))) {
      throw new Error('the session no longer reads its input');
    }
    entry.input.written++;
  }

  /**
   * Lets an interactive session go idle (task 359): every message is answered, so stdin closes and the CLI exits;
   * outcome `idle`, the session dir is kept for a resume. From its idle timer or a sleep (task VM-957).
   */
  private letGo(entry: ActiveRun): void {
    const input = entry.input;
    const interactive = entry.interactive;
    if (!input?.open || !interactive || input.results < input.written) return;
    if (interactive.idle) clearTimeout(interactive.idle);
    interactive.idle = undefined;
    interactive.wentIdle = true;
    input.open = false;
    // Leftovers first (task 501): post-run git pushes them with the session's commits.
    const leftovers = entry.session ? this.commitSessionLeftovers(entry.session, entry) : Promise.resolve();
    void leftovers.finally(() => entry.handle?.endInput?.());
  }

  /**
   * The idle time of an interactive session is over (VM-958): it goes idle — unless background jobs still run, which
   * would die with its container. Then it stays awake and checks again every minute, until the jobs end or
   * {@link SESSION_JOB_HOLD_MS} past the idle time (a job that never reports its end).
   */
  private idleDue(entry: ActiveRun): void {
    const input = entry.input;
    const interactive = entry.interactive;
    if (!input?.open || !interactive || interactive.wentIdle) return;
    interactive.idle = undefined;
    const since = interactive.idleSince ?? this.now();
    const deadline = since + (interactive.sleep ? 0 : interactive.idleMs) + SESSION_JOB_HOLD_MS;
    if (input.jobs.size > 0 && this.now() < deadline) {
      if (!interactive.heldForJobs) {
        interactive.heldForJobs = true;
        input.logHold?.(`staying awake: ${jobsText(input)}; it sleeps when they end`);
      }
      interactive.idle = setTimeout(() => this.idleDue(entry), SESSION_JOB_RECHECK_MS);
      interactive.idle.unref?.();
      return;
    }
    if (input.jobs.size > 0) {
      input.logHold?.(
        `going to sleep after ${holdText(SESSION_JOB_HOLD_MS)} more: ${jobsText(input)} never reported an end`,
      );
    }
    interactive.heldForJobs = false;
    this.letGo(entry);
  }

  /** After a result of a live-input session: close stdin when every message was answered (task 316). */
  private settleInput(entry: ActiveRun, now = this.now()): void {
    const input = entry.input;
    if (!input?.open) return;
    if (input.quiet) clearTimeout(input.quiet);
    const interactive = entry.interactive;
    if (interactive) {
      // Interactive sessions keep stdin open; once every message is answered the idle timer runs.
      if (interactive.idle) clearTimeout(interactive.idle);
      interactive.idle = undefined;
      if (input.results < input.written) {
        // A message the CLI folded into the running turn gets no result of its own (VM-3158): with no further output it
        // counts as answered, else the session would never sleep.
        input.quiet = setTimeout(() => {
          input.quiet = undefined;
          if (!input.open || entry.exited) return;
          input.written = input.results;
          this.settleInput(entry);
        }, this.opts.inputQuietMs ?? 30_000);
        input.quiet.unref?.();
        return;
      }
      interactive.idleSince = now;
      if (interactive.sleep && input.jobs.size === 0) {
        this.letGo(entry);
        return;
      }
      // A sleep asked for mid-turn waits for the turn's background jobs like the idle time does (VM-958).
      interactive.idle = setTimeout(() => this.idleDue(entry), interactive.sleep ? 0 : interactive.idleMs);
      interactive.idle.unref?.();
      return;
    }
    if (input.wrapUp) {
      input.wrapUp();
      input.wrapUp = undefined;
    }
    if (input.results >= input.written) {
      // VM-213: a wake-up or a still-running background job is pending — the session is alive and starts another turn
      // by itself, so stdin stays open for steer and a graceful stop until then (bounded). VM-338: only jobs that did
      // not complete yet count, at most `holdMs` after the result, and not after the run summary.
      const until = input.summarized ? 0 : holdUntil(input, now);
      if (until > now) {
        const job = [...input.jobs].at(-1);
        if (job && input.holdMs > 0) {
          const [id, j] = job;
          const what = j.command ? ` (${j.command.replace(/\s+/g, ' ').slice(0, 200)})` : '';
          const more = input.jobs.size > 1 ? ` and ${input.jobs.size - 1} more` : '';
          input.logHold?.(
            `holding for background job ${j.taskId ?? id}${what}${more}, at most ${holdText(input.holdMs)} after the result unless it is still working`,
          );
          this.probeJobs(entry, input);
        } else if (input.wakeAt !== undefined) {
          input.logHold?.(`holding for a scheduled wake-up at ${new Date(input.wakeAt).toISOString()}`);
        }
        const expire = () => {
          if (!input.holding) return;
          // The session is gone or this input was replaced (a resume): nothing to hold for (VM-1917).
          if (entry.exited || entry.input !== input) {
            this.dropInputTimers(input);
            return;
          }
          const jobs = input.jobs.size;
          const again = (ms: number) => {
            const next = setTimeout(expire, ms);
            next.unref?.();
            input.holding = { until: this.now() + ms, timer: next };
          };
          // Background subagents (VM-1501) report their end and wake the session: hold on for them, another `holdMs` at
          // a time (the run's time limit bounds it), instead of stopping it, whatever else is open (VM-2239).
          const agents = [...input.jobs.values()].filter((j) => j.agent).length;
          if (agents > 0) {
            input.logHold?.(`${agents} background subagent(s) still running: holding ${holdText(input.holdMs)} more`);
            again(input.holdMs);
            return;
          }
          // The last subagent reported during this hold: its turn may be about to start, so the commands still open get
          // their `holdMs` from then.
          const left =
            jobs > 0 && input.agentEndedAt !== undefined ? input.agentEndedAt + input.holdMs - this.now() : 0;
          if (left > 0) {
            again(left);
            return;
          }
          // A job seen working (VM-3090: a 25 min gate) is waited for until it has been idle for half a hold; the run's
          // time limit bounds it. One that did nothing lately ends with the first hold.
          const probe = input.probe;
          const busy = jobs > 0 && probe?.workedAt !== undefined ? probe.workedAt + input.holdMs / 2 - this.now() : 0;
          if (probe && busy > 0) {
            if (!probe.told) {
              input.logHold?.(
                `${jobs} background job(s) still working: holding on until idle for ${holdText(input.holdMs / 2)}`,
              );
            }
            probe.told = true;
            again(busy);
            return;
          }
          if (jobs > 0) {
            input.logHold?.(`stopped waiting: ${jobs} background job(s) did not report completion; ending the session`);
          }
          this.endHold(input, true, entry);
          // VM-596: a closed stdin is not enough — the CLI lives on until its background processes end and a late
          // notification even starts another turn. Stop the session now: the container (or unit) and every process in it.
          if (jobs > 0 && entry.handle && !entry.exited && !entry.stopReason) {
            entry.jobsAbandoned = true;
            entry.jobsStopped = [...input.jobs].map(([id, job]) => jobName(id, job));
            input.logHold?.('stopping the session and its background processes');
            void this.jobsKilled(input, 'killed with the session: it did not finish while the node waited for it');
            void entry.handle.stop(this.opts.stopGraceMs ?? 10_000).catch(() => undefined);
          }
        };
        const timer = setTimeout(expire, until - now);
        timer.unref?.();
        input.holding = { until, timer };
        return;
      }
      input.open = false;
      entry.handle?.endInput?.();
      this.armLeftover(entry);
      return;
    }
    // A message the CLI folded into the running turn gets no result of its own: do not wait for it forever.
    input.quiet = setTimeout(() => {
      if (!input.open) return;
      input.open = false;
      entry.handle?.endInput?.();
    }, this.opts.inputQuietMs ?? 30_000);
    input.quiet.unref?.();
  }

  /** Samples what the pending jobs do while the session holds for them (VM-3090), until the hold ends. */
  private probeJobs(entry: ActiveRun, input: NonNullable<ActiveRun['input']>): void {
    if (input.probe) clearInterval(input.probe.timer);
    const handle = entry.handle;
    if (!handle?.exec) return;
    const exec = handle.exec.bind(handle);
    let sampling = false;
    const sample = async () => {
      if (sampling) return;
      sampling = true;
      try {
        const text = await exec(['sh', '-c', ACTIVITY_SCRIPT]);
        const now = parseActivity(text, this.now(), entry.host ? handle.id : undefined);
        if (!now || input.probe !== probe) return;
        const last = probe.last;
        probe.last = now;
        const jobs = [...input.jobs.values()].filter((j) => j.command && !j.agent && !j.watch);
        if (last && jobs.some((j) => jobWorked(last, now, (cmd) => commandRuns(cmd, j.command!)))) {
          probe.workedAt = now.at;
        }
      } catch {
        // No answer (the container is busy or ending): the next sample compares with the last one.
      } finally {
        sampling = false;
      }
    };
    const timer = setInterval(() => void sample(), Math.min(JOB_SAMPLE_MS, input.holdMs / 10));
    timer.unref?.();
    const probe: NonNullable<typeof input.probe> = { timer };
    input.probe = probe;
    void sample();
  }

  /** The open jobs end with the session: the transcript shows them killed, not running. */
  private async jobsKilled(input: NonNullable<ActiveRun['input']>, summary: string): Promise<void> {
    const ended: AgentEvent[] = [...input.jobs].map(([id, job]) => ({
      kind: 'background_task',
      id,
      status: 'killed',
      ...(job.taskId ? { taskId: job.taskId } : {}),
      summary,
    }));
    input.jobs.clear();
    if (ended.length === 0) return;
    await this.channel
      ?.runEvent(input.runId, JSON.stringify({ type: 'vibem.leftover_jobs' }), ended)
      .catch(() => undefined);
  }

  /**
   * The last background job completed while the session held (VM-338): the CLI usually starts a turn for its
   * notification; the hold shrinks to the quiet time for that turn to begin, then stdin closes.
   */
  private graceHold(input: NonNullable<ActiveRun['input']>, entry: ActiveRun): void {
    if (!input.holding) return;
    const until = this.now() + (this.opts.inputQuietMs ?? 30_000);
    if (until >= input.holding.until) return;
    clearTimeout(input.holding.timer);
    const timer = setTimeout(() => {
      if (input.holding) this.endHold(input, true, entry);
    }, until - this.now());
    timer.unref?.();
    input.holding = { until, timer };
  }

  /**
   * The session's process is gone (VM-1917): the live input's hold and quiet timers go with it. A hold for background
   * subagents re-arms itself every `holdMs`; left pending after the session exited it kept the run's whole state (its
   * entry, the run start with the prompt, the launch spec) reachable from the timer list for the life of the node.
   */
  private dropInputTimers(input: ActiveRun['input']): void {
    if (!input) return;
    if (input.holding) clearTimeout(input.holding.timer);
    input.holding = undefined;
    if (input.probe) clearInterval(input.probe.timer);
    input.probe = undefined;
    if (input.quiet) clearTimeout(input.quiet);
    input.quiet = undefined;
  }

  /** Ends a hold between turns (VM-213); `close` = nothing came: let the CLI go as before. */
  private endHold(input: NonNullable<ActiveRun['input']>, close: boolean, entry?: ActiveRun): void {
    if (input.holding) clearTimeout(input.holding.timer);
    input.holding = undefined;
    if (input.probe) clearInterval(input.probe.timer);
    input.probe = undefined;
    input.wakeAt = undefined;
    if (close && input.open) {
      input.open = false;
      entry?.handle?.endInput?.();
      if (entry) this.armLeftover(entry);
    }
  }

  /**
   * A work session's stdin closed after its final result (VM-966): it should exit now. Background commands it left (a
   * polling loop, a server, a job that never notified) keep the CLI alive, so after the notice time it is reported as
   * waiting for them — jobs without a process any more are marked finished — and after `leftoverMs` it is stopped with
   * them; the run then ends like a finished one (push, merge). Not for interactive sessions (they go idle) or a run
   * already stopping.
   */
  private armLeftover(entry: ActiveRun): void {
    const input = entry.input;
    if (!input || entry.interactive || entry.leftover || entry.exited || entry.stopReason || !entry.handle) return;
    if (input.results === 0) return;
    const until = this.now() + input.leftoverMs;
    const noticeMs = Math.min(this.opts.leftoverNoticeMs ?? LEFTOVER_NOTICE_MS, input.leftoverMs);
    const notice = setTimeout(() => void this.noticeLeftover(entry).catch(() => undefined), noticeMs);
    const stop = setTimeout(() => void this.stopLeftover(entry).catch(() => undefined), input.leftoverMs);
    notice.unref?.();
    stop.unref?.();
    entry.leftover = { until, notice, stop, commands: [] };
    if (entry.track) entry.track.dirty = true;
  }

  /**
   * Output after the final result, stdin closed (VM-1501): a background task (a subagent, by default in the background
   * now) finished and the CLI started a turn by itself. Working again disarms the exit timer; the turn's result arms
   * it anew. Jobs are still noted, so the timer knows the subagents that run.
   */
  private afterFinalResult(entry: ActiveRun, events: AgentEvent[]): void {
    const input = entry.input;
    if (!input || entry.exited || entry.stopReason || entry.leftover?.killed) return;
    for (const ev of events) noteWake(input, ev, this.now());
    const results = events.filter((e) => e.kind === 'result').length;
    if (results > 0) {
      input.results += results;
      if (!entry.leftover) {
        input.logHold?.('the turn after the final result ended; waiting for the session to exit');
        this.armLeftover(entry);
      }
      return;
    }
    const left = entry.leftover;
    if (!left || !events.some((e) => e.kind === 'text' || e.kind === 'tool')) return;
    clearTimeout(left.notice);
    clearTimeout(left.stop);
    entry.leftover = undefined;
    input.logHold?.(
      'working again after its final result (a background task woke it): the exit timer waits for the next result',
    );
  }

  /** The session outlived its closed stdin (VM-966): finish the jobs without a process, report what it waits for. */
  private async noticeLeftover(entry: ActiveRun): Promise<void> {
    const input = entry.input;
    const left = entry.leftover;
    if (!input || !left || entry.exited || left.killed) return;
    const commands = await this.leftoverCommands(entry, input);
    if (entry.exited || entry.leftover !== left || left.killed) return;
    left.commands = commands;
    const at = new Date(left.until).toISOString();
    input.logHold?.(
      `finished, waiting for ${leftoverText(commands)} (kills at ${at.slice(11, 16)} UTC, ` +
        `${holdText(input.leftoverMs)} after the final result)`,
    );
    await this.leftoverEvent(input.runId, { state: 'waiting', until: at, commands });
  }

  /** The grace after the final result is over (VM-966): stop the session and what it left; the run ends normally. */
  private async stopLeftover(entry: ActiveRun): Promise<void> {
    const input = entry.input;
    const left = entry.leftover;
    if (!input || !left || entry.exited || entry.stopReason || !entry.handle || left.killed) return;
    // Background subagents still running (VM-1501) wake the session when they finish: wait for them like for a turn,
    // another grace at a time; the run's time limit bounds it.
    const agents = [...input.jobs.values()].filter((j) => j.agent).length;
    if (agents > 0) {
      left.until = this.now() + input.leftoverMs;
      left.stop = setTimeout(() => void this.stopLeftover(entry).catch(() => undefined), input.leftoverMs);
      left.stop.unref?.();
      input.logHold?.(
        `${agents} background subagent(s) still running: waiting ${holdText(input.leftoverMs)} more for them`,
      );
      return;
    }
    left.killed = true;
    clearTimeout(left.notice);
    const commands = await this.leftoverCommands(entry, input).catch(() => left.commands);
    if (entry.exited || entry.stopReason) return;
    left.commands = commands;
    entry.jobsAbandoned = true;
    input.logHold?.(
      commands.length
        ? `killed leftover background: ${commands.join('; ').slice(0, 1000)}`
        : `killed the session: it did not exit ${holdText(input.leftoverMs)} after its final result`,
    );
    entry.jobsStopped = commands;
    await this.jobsKilled(input, 'killed with the session: still running after the final result');
    await this.leftoverEvent(input.runId, { state: 'killed', until: new Date(this.now()).toISOString(), commands });
    await entry.handle.stop(this.opts.stopGraceMs ?? 10_000).catch(() => undefined);
  }

  /**
   * What keeps a finished session alive (VM-966): its background jobs that still have a process (the others are marked
   * completed in the transcript) and processes left running in the background with no job. Without a process list the
   * jobs as reported.
   */
  private async leftoverCommands(entry: ActiveRun, input: NonNullable<ActiveRun['input']>): Promise<string[]> {
    const procs = await (this.opts.processes?.(input.runId) ?? Promise.resolve(null)).catch(() => null);
    if (!procs) return [...input.jobs].map(([id, job]) => jobName(id, job));
    const gone: AgentEvent[] = [];
    const out: string[] = [];
    const matched = new Set<number>();
    for (const [id, job] of [...input.jobs]) {
      const i = job.command ? procs.findIndex((p) => commandRuns(p.cmd, job.command!)) : -1;
      if (job.command && i < 0) {
        input.jobs.delete(id);
        gone.push({
          kind: 'background_task',
          id,
          status: 'completed',
          ...(job.taskId ? { taskId: job.taskId } : {}),
          summary: 'no process left: it ended without a completion notification',
        });
        continue;
      }
      if (i >= 0) matched.add(i);
      out.push(jobName(id, job));
    }
    procs.forEach((p, i) => {
      if (p.background && !matched.has(i)) out.push(oneLine(p.cmd).slice(0, 200));
    });
    if (gone.length && !entry.exited) {
      await this.channel
        ?.runEvent(input.runId, JSON.stringify({ type: 'vibem.leftover_jobs' }), gone)
        .catch(() => undefined);
    }
    return out;
  }

  /** Writes the leftover state into the run's transcript (VM-966). */
  private async leftoverEvent(
    runId: string,
    ev: { state: 'waiting' | 'killed'; until: string; commands: string[] },
  ): Promise<void> {
    await this.channel
      ?.runEvent(runId, JSON.stringify({ type: 'vibem.leftover', ...ev }), [{ kind: 'leftover', ...ev }])
      .catch(() => undefined);
  }

  /**
   * (Re-)arms the time limit: `minutes` after the container started; already past → stop now. null = no limit
   * (controller and chat sessions, task VM-87).
   */
  private arm(entry: ActiveRun, minutes: number | null): void {
    if (entry.track) entry.track.dirty = true;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    const handle = entry.handle;
    if (minutes === null || !handle || entry.startedAt === undefined) return;
    const left = Math.max(0, entry.startedAt + minutes * 60_000 - this.now());
    entry.timer = setTimeout(() => {
      entry.stopReason ??= `timed out after ${minutes} min`;
      void handle.stop(this.opts.stopGraceMs ?? 10_000).catch(() => undefined);
    }, left);
    entry.timer.unref?.();
    this.armWarning(entry, minutes);
  }

  /**
   * The time-left warning (task VM-169): `warn.minutes` before the limit — re-armed with it, sent once per run. A limit
   * already closer than that (a short run, a lowered limit) warns at once, unless the limit is over already.
   */
  private armWarning(entry: ActiveRun, minutes: number): void {
    const warn = entry.warn;
    if (!warn) return;
    if (warn.timer) clearTimeout(warn.timer);
    warn.timer = undefined;
    if (warn.sent || entry.startedAt === undefined) return;
    const end = entry.startedAt + minutes * 60_000;
    if (end <= this.now()) return;
    const due = Math.max(0, end - warn.minutes * 60_000 - this.now());
    warn.timer = setTimeout(() => void this.sendWarning(entry, end), due);
    warn.timer.unref?.();
  }

  /**
   * Writes the warning into a session with live input (Claude) as a plain user message — it starts the next turn of a
   * session that waits for a wake-up — and records it in the transcript either way; a session without live input
   * (Codex exec) cannot take it, which the transcript says (its prompt has the deadline).
   */
  private async sendWarning(entry: ActiveRun, end: number): Promise<void> {
    const warn = entry.warn;
    if (!warn || warn.sent || entry.stopReason || !entry.handle) return;
    warn.sent = true;
    const left = Math.max(1, Math.min(warn.minutes, Math.round((end - this.now()) / 60_000)));
    const text = timeLeftMessage(left);
    const input = entry.input;
    const write = entry.adapter?.userMessage?.bind(entry.adapter);
    let delivered = false;
    if (write && input?.open && entry.handle.write) {
      if (input.holding) this.endHold(input, false);
      delivered = entry.handle.write(write(text, []));
      if (delivered) input.written++;
    }
    const runId = [...this.active.entries()].find(([, e]) => e === entry)?.[0];
    if (!runId) return;
    await this.ownerEvent(runId, {
      action: 'time_left',
      text: delivered ? text : `${text} (not delivered: this session takes no live input; its prompt has the deadline)`,
      by: 'system',
    });
  }

  private async execute(run: RunStart, entry: ActiveRun, channel: RunChannel, adoption?: Adoption): Promise<void> {
    const adapter = runAdapter(this.opts.adapters, run)!;
    const cli = runCli(run);
    let lease: AccountLease | undefined;
    /** Host path of the session's CODEX_HOME (task 540), when the node knows it. */
    let codexHome: string | undefined;
    /** The Codex rollout poll (VM-1984): stopped when the session ends, also when the run fails on the way. */
    let rolloutTimer: NodeJS.Timeout | undefined;
    const tally: Tally = {};
    let ws: PreparedWorkspace | undefined;
    let credentials: GitCredentials | undefined;
    let remoteCreds: Record<string, GitCredentials> | undefined;
    let ssh: SshCredentials | undefined;
    /** `vibem-master:<ip>` for a `full` run's git to reach the read proxy over TLS (task VM-580). */
    let proxyHost: string | undefined;
    let git: Pick<NodeRunExitMessage, 'branches' | 'commits' | 'git_errors' | 'changed_paths'> = {};
    let exit: Omit<NodeRunExitMessage, 'type' | 'run_id' | 'at'> = {
      outcome: 'failed',
      reason: 'the session did not start',
      exit_code: null,
      oom: false,
      killed: false,
    };
    // The run's system log (task VM-54): one open step at a time; a failure closes it with the error as output.
    let secretValues: string[] = [];
    /** The session stays on this node for a resume after its usage limit (VM-1677). */
    let limitKept = false;
    /** A resume that ended before its agent started (VM-2477): the session stays asleep as it was. */
    let stillAsleep = false;
    /** Repos whose post-run git failed, and whether it ran at all (VM-2283). */
    const unpushed: string[] = [];
    let postRunDone = false;
    /** The uncommitted work of a session that was cut off could not be committed (VM-2285). */
    let wipLeft = false;
    /** This node stops and the session was cut off with it (VM-2285): all of it is the next node process's. */
    let left = false;
    let clone: CloneStepTracker | undefined;
    const mask = (text: string) =>
      maskValues(text, secretValues, { mask: '***', minLength: 6 }).slice(-RUN_LOG_OUTPUT_MAX);
    let open: { step: RunLogStep; at: number } | null = null;
    const report = (
      step: RunLogStep,
      state: RunLogState,
      extra: {
        detail?: string;
        output?: string;
        ms?: number;
        root_setup?: NodeRunStepMessage['root_setup'];
        fetched?: NodeRunStepMessage['fetched'];
        mounts_skipped?: NodeRunStepMessage['mounts_skipped'];
      },
    ) =>
      channel.reportRun({
        type: 'run.step',
        run_id: run.id,
        step,
        state,
        at: new Date(this.now()).toISOString(),
        ...(extra.ms !== undefined ? { duration_ms: Math.max(0, Math.round(extra.ms)) } : {}),
        ...(extra.detail ? { detail: mask(extra.detail).slice(0, 500) } : {}),
        ...(extra.output ? { output: mask(extra.output) } : {}),
        ...(extra.root_setup ? { root_setup: extra.root_setup } : {}),
        ...(extra.fetched?.length ? { fetched: extra.fetched } : {}),
        ...(extra.mounts_skipped ? { mounts_skipped: extra.mounts_skipped } : {}),
      });
    const begin = (step: RunLogStep, detail?: string) => {
      open = { step, at: this.now() };
      report(step, 'started', detail ? { detail } : {});
    };
    const done = (
      state: RunLogState = 'ok',
      extra: {
        detail?: string;
        output?: string;
        root_setup?: NodeRunStepMessage['root_setup'];
        fetched?: NodeRunStepMessage['fetched'];
      } = {},
    ) => {
      const o = open as { step: RunLogStep; at: number } | null;
      if (!o) return;
      open = null;
      report(o.step, state, { ...extra, ms: this.now() - o.at });
    };
    let prompt = run.prompt;
    let contextSections: WorktreeContextSection[] | undefined;
    let browser: BrowserAttachment | null | undefined;
    let exited = false;
    /** Pids the run image's entrypoint reported (VM-758), summed over the session's containers (steer resumes). */
    let endedPids: RuntimeExit['pids'] | undefined;
    let nodeMounts: RuntimeMount[] = [];
    /** The project's files (VM-3075), read-only. */
    let fileMounts: RuntimeMount[] = [];
    /** The session (container, unit) and, for a run this process started, what a steer continuation needs. */
    let handle: RuntimeHandle;
    let launched:
      | {
          runtime: Runtime;
          spec: RuntimeSpec;
          commandSpec: Parameters<ProviderAdapter['command']>[0];
          stdinOpen: boolean;
        }
      | undefined;
    try {
      if (adoption) {
        // VM-1661: the container of a previous node process — no preparation, the session goes on where it is.
        handle = await this.readopt(run, entry, adoption, report);
        ws = adoption.ws;
        Object.assign(tally, adoption.state.tally);
        codexHome = adoption.state.codexHome;
        const secrets = adoption.secrets;
        secretValues = Object.values(secrets).filter((v) => v.length >= 6);
        credentials = gitCredentials(secrets);
        remoteCreds = remoteCredentials(secrets, (msg) => this.opts.log?.(`run ${run.id}: ${msg}`));
        ssh = await this.sshProxy(secrets);
        entry.wsDir = ws.dir;
        entry.git = { run, ws, credentials, remoteCreds, ssh };
        // Adoptable again by the next node process, from where this one stands.
        await this.trackAdoption(entry, ws, { ...adoption.state, tally });
        if (adoption.state.leaseKey) {
          // A stop must not end the run here (VM-2284): the stopped one still needs its post-run git and exit, and the
          // session of a node that stops goes on. Both do without the lease.
          lease = await this.opts.locks
            .acquire(adoption.state.leaseKey, run.id, {
              timeoutMs: entry.stopReason ? 0 : (this.opts.accountWaitMs ?? 60_000),
              signal: this.closing.signal,
              mode: 'session',
            })
            .catch((err: unknown) => {
              if (entry.stopReason || this.closing.signal.aborted) return undefined;
              throw err;
            });
        }
      } else {
        // A resumed interactive run (task 360): its transcript continues after what the master stores.
        if (run.transcript_after) await channel.continueTranscript?.(run.id, run.transcript_after);
        // The node's automatic mounts (task VM-135): checked first, so a missing required source refuses the run
        // before anything is cloned or installed.
        if (run.node_mounts?.length) {
          const tools = this.opts.dataDir.path?.('tools');
          const checked = await checkNodeMounts(run.node_mounts, {
            dataDir: tools ? dirname(tools) : undefined,
            view: this.opts.mountView,
          });
          if (checked.refused) {
            report('placement', 'failed', { detail: checked.refused });
            exit = { ...exit, outcome: 'failed', reason: `${PLACEMENT_REFUSED_PREFIX}${checked.refused}` };
            this.opts.log?.(`run ${run.id}: ${exit.reason}`);
            return;
          }
          nodeMounts = checked.mounts;
          report('placement', checked.skipped.length ? 'warn' : 'info', {
            detail: [
              nodeMounts.length
                ? `node mounts: ${nodeMounts.map((m) => `${m.source} → ${m.target} (${m.readonly ? 'ro' : 'rw'})`).join(', ')}`
                : null,
              checked.skipped.length ? `skipped: ${skippedMountsText(checked.skipped)}` : null,
            ]
              .filter(Boolean)
              .join('; '),
            mounts_skipped: checked.skipped.map((s) => ({ ...s, problem: s.problem.slice(0, 500) })),
          });
        }
        // The session env first: it carries the run's git credentials for cloning (task 269).
        begin('secrets');
        const secrets = await channel.requestSecrets(run.id);
        secretValues = Object.values(secrets).filter((v) => v.length >= 6);
        done('ok', {
          detail: Object.keys(secrets).length ? `names: ${Object.keys(secrets).sort().join(', ')}` : 'none',
        });
        // The project's files next: a node they do not fit on refuses the run before anything is cloned.
        if (run.project_files) {
          begin('files', `${run.project_files.files} files, ${projectFilesSize(run.project_files.bytes)}`);
          if (!this.opts.projectFiles) throw new Error('this node keeps no project files');
          const files = await this.opts.projectFiles
            .ensure(
              run.project_id,
              run.project_files,
              run.id,
              AbortSignal.any([entry.abort.signal, this.closing.signal]),
            )
            .catch((err: Error) => {
              if (err instanceof ProjectFilesNoSpace) throw new Error(`${PLACEMENT_REFUSED_PREFIX}${err.message}`);
              throw err;
            });
          if (files) fileMounts = [{ source: files.dir, target: PROJECT_FILES_PATH, readonly: true, keepOwner: true }];
          done('ok', {
            detail: files
              ? `${files.files} files, ${projectFilesSize(files.bytes)} at ${PROJECT_FILES_PATH} (` +
                `${files.fetched ? `${projectFilesSize(files.fetched)} fetched` : 'all on this node already'})`
              : 'none any more',
          });
        }
        credentials = gitCredentials(secrets);
        remoteCreds = remoteCredentials(secrets, (msg) => this.opts.log?.(`run ${run.id}: ${msg}`));
        ssh = await this.sshProxy(secrets);
        // git checks the host name against the master's certificate: it reaches the read proxy as `vibem-master` over
        // TLS with the pinned CA where it can, else on the plain port of the same master (task VM-580).
        // Sessions that are node child processes (a host run; the scripted replay mode, VM-1546) reach the proxy and
        // clone as the node does.
        const onHost = entry.host === true || this.opts.sessionsInProcess === true;
        const proxyBase = readProxyPath(secrets)
          ? await readProxyBase({
              masterUrl: this.opts.masterUrl,
              ca: this.sessionCa(),
              restricted: run.network.policy !== 'full',
              host: onHost,
              certNames: () => this.masterCertNames(),
              resolve: this.opts.resolveHost ?? resolveHost,
              ...(onHost ? { gitVersion: this.opts.hostGitVersion ?? localGitVersion } : {}),
            })
          : undefined;
        if (proxyBase?.plainBecause) this.opts.log?.(`run ${run.id}: ${proxyBase.plainBecause}`);
        const readProxy = proxyBase ? readProxyUrl(proxyBase.base, secrets) : undefined;
        if (proxyBase?.tls?.extraHost) proxyHost = proxyBase.tls.extraHost;
        // The run clones its repos itself (task VM-952, VM-805): with the master's git proxy (the run's own read token)
        // and a way to run the clone step; else (an older master, a runtime without the run image) the node prepares
        // them as before.
        const cloneRunner = this.cloneStepFor(onHost);
        const prepInput: PrepareInput = {
          projectSlug: run.project_slug,
          sessionId: run.id,
          branch: run.branch,
          repos: run.repos,
          asRoot: run.as_root,
          // The project's commit identity (VM-1337): the session git config's [user].
          ...(run.git_identity ? { identity: run.git_identity } : {}),
          ...(readProxy ? { readProxy } : {}),
          // The master lets the run push its own branch through the proxy (VM-806).
          ...(readProxy && secrets.VIBEM_GIT_PUSH_BRANCH === run.branch ? { pushProxy: true } : {}),
          // The master's proxy serves SSH remotes (VM-960): SSH repos go through it and clone in the run (VM-961).
          ...(readProxy && secrets[READ_PROXY_SSH_ENV] === '1' ? { readProxySsh: true } : {}),
          ...(readProxy && proxyBase?.tls ? { readProxyCaFile: await this.proxyCaFile() } : {}),
          ...(readProxy && proxyBase?.tls?.resolve ? { readProxyResolve: proxyBase.tls.resolve } : {}),
          ...(credentials ? { credentials } : {}),
          ...(Object.keys(remoteCreds).length ? { remoteCredentials: remoteCreds } : {}),
          ...(ssh ? { ssh } : {}),
          ...(readProxy && cloneRunner && this.opts.workspace.afterClone ? { clone: true } : {}),
        };
        // The clone container runs the run image: resolved before the workspace when the run clones.
        let resolvedBase: string | undefined;
        if (prepInput.clone && !onHost && !run.image) resolvedBase = await this.runImage(run, secrets, report);
        begin('workspace', `${run.repos.map((r) => r.name).join(', ')} on ${run.branch}`);
        ws = await this.opts.workspace.prepare(prepInput);
        if (ws.clone && cloneRunner && this.opts.workspace.afterClone) {
          // No salvage state yet (saved below, once the bases are known): a node that dies during the clone reaps the
          // half-cloned session at its next start (task 274).
          const tracker = new CloneStepTracker((state, extra) => {
            if (state === 'failed') report('workspace', 'failed', extra);
          });
          const output: string[] = [];
          const code = await cloneRunner(
            {
              run,
              ws,
              secrets,
              image: resolvedBase ?? run.image ?? this.opts.image,
              ...(proxyHost ? { extraHost: proxyHost } : {}),
              signal: entry.abort.signal,
            },
            (text) => {
              if (!tracker.feed(text) && output.length < 40) output.push(text);
            },
          );
          if (tracker.failure || code !== 0) {
            open = null;
            const reason = tracker.failure ?? cloneExitReason(code, output);
            if (!tracker.failure) report('workspace', 'failed', { detail: reason, output: output.join('\n') });
            exit = { ...exit, outcome: entry.stopReason ? 'stopped' : 'failed', reason: entry.stopReason ?? reason };
            this.opts.log?.(`run ${run.id}: ${exit.reason}`);
            return;
          }
          if (!tracker.started) {
            // A run image older than the clone step (VM-951) ran `true` without cloning: the node prepares the repos.
            this.opts.log?.(
              `run ${run.id}: the run image ${resolvedBase ?? run.image ?? this.opts.image} has no clone step; the node prepares the repos`,
            );
            ws = await this.opts.workspace.prepare({ ...prepInput, clone: false });
          } else {
            ws = await this.opts.workspace.afterClone(prepInput, ws, {
              repos: tracker.repos,
              warnings: tracker.warnings,
            });
          }
        }
        done(ws.warnings?.length ? 'warn' : 'ok', {
          detail: ws.repos.map((r) => `${r.name}${r.branch ? ` → ${r.branch}` : ' (read-only)'}`).join(', '),
          ...(ws.warnings?.length ? { output: ws.warnings.join('\n') } : {}),
          // What the fetch of the other repos brought (task VM-772): the master publishes run.repos_fetched.
          ...(ws.fetched?.length ? { fetched: ws.fetched } : {}),
        });
        entry.wsDir = ws.dir;
        entry.git = { run, ws, credentials, remoteCreds, ssh };
        // Bookkeeping for a salvage if this node process dies before post-run git (task VM-155).
        await this.saveRunState(run, ws).catch((err: Error) => this.opts.log?.(`run ${run.id}: ${err.message}`));
        // What the session lacks (an empty remote, a missing reference branch; task VM-69): the agent hears it too.
        if (ws.warnings?.length) {
          prompt = `${prompt.trimEnd()}\n\n## Workspace notes\n${ws.warnings.map((w) => `- ${w}`).join('\n')}\n`;
        }
        // Worktree context providers (task 164): repo map + code search, appended to the master's prompt.
        if (run.context && this.opts.worktreeContext) {
          const added = await this.opts.worktreeContext
            .gather(
              run.context,
              ws.repos.map((r) => ({ name: r.name, dir: r.dir })),
              { projectId: run.project_id },
            )
            .catch((err: Error) => {
              this.opts.log?.(`run ${run.id}: worktree context failed: ${err.message}`);
              return null;
            });
          if (added?.text) prompt = `${prompt.trimEnd()}\n\n${added.text}\n`;
          if (added?.sections.length) contextSections = added.sections;
        }
        // The run image (task VM-298): the node's settings' one, else the master's (present or pulled from the registry),
        // else the node's own with a warning. Resolved before the tool installs: they start helper containers on the
        // image runs resolved (VM-314), and a fresh node has no `vibemachine-run:latest` of its own.
        const baseImage =
          resolvedBase ?? run.image ?? (entry.host ? this.opts.image : await this.runImage(run, secrets, report));
        // The project's run image (task VM-302): `.vibemachine/Dockerfile` on top of the run image, cached by key,
        // pulled from or pushed to the registry. A failed build warns and runs the base image; the agent hears why.
        let image = baseImage;
        if (!entry.host && this.opts.projectImages) {
          const project = await this.projectImage(run, ws.dir, baseImage, secrets, entry.abort.signal, begin, done);
          image = project.image;
          if (project.note) prompt = `${prompt.trimEnd()}\n\n## Workspace notes\n- ${project.note}\n`;
        }
        // First use of the provider CLI on this node (task 259): no image carries it; install the latest into the data
        // dir before taking the account (an install may take minutes). A project pin of the provider installs below.
        begin('tools');
        // Host runs of a macOS node use the darwin tool set (VM-2169); every other run the Linux one.
        const toolSet: Omit<RunToolSet, 'platform'> & { platform?: ToolPlatform } =
          entry.host && this.opts.hostTools ? this.opts.hostTools : this.opts;
        if (toolSet.ensureProvider && !run.tools?.[cli]) {
          try {
            const installed = await toolSet.ensureProvider(cli);
            if (installed) this.opts.log?.(`run ${run.id}: installed ${cli} ${installed} (first use)`);
          } catch (err) {
            const error = (err instanceof Error ? err.message : String(err)).slice(0, 1500);
            exit = {
              ...exit,
              outcome: 'failed',
              reason: `installing ${cli} failed: ${error}`,
              tool_failure: { tool: cli, error },
            };
            this.opts.log?.(`run ${run.id}: ${exit.reason}`);
            return;
          }
        }
        // Tools the run needs (task 288: Playwright + its Chromium, chrome-devtools-mcp, config `tools.require`).
        for (const tool of run.needs ?? []) {
          if (tool === cli || run.tools?.[tool]) continue; // ensured above / pinned below
          try {
            if (!toolSet.ensureCurrent) throw new Error('this node cannot install tools');
            const installed = await toolSet.ensureCurrent(tool);
            if (installed) this.opts.log?.(`run ${run.id}: installed ${tool} ${installed} (first use)`);
          } catch (err) {
            const error = (err instanceof Error ? err.message : String(err)).slice(0, 1500);
            exit = {
              ...exit,
              outcome: 'failed',
              reason: `installing ${tool} failed: ${error}`,
              tool_failure: { tool, error },
            };
            this.opts.log?.(`run ${run.id}: ${exit.reason}`);
            return;
          }
        }
        if (run.account?.node_login) {
          // `accounts/<id>/`, or `accounts/<name>/` when only that exists (a login made by hand, task 229).
          const key = await this.accountKey(run.account);
          // Codex writes its account limits into the session rollout under CODEX_HOME (task 540).
          if (run.provider === 'codex' && this.opts.dataDir.accountDir) {
            codexHome = join(this.opts.dataDir.accountDir(key), 'codex');
          }
          lease = await this.opts.locks.acquire(key, run.id, {
            timeoutMs: this.opts.accountWaitMs ?? 60_000,
            signal: AbortSignal.any([entry.abort.signal, this.closing.signal]),
            // Shared with this node's other sessions (task 486); a device login still waits for all of them.
            mode: 'session',
          });
          // A limited session moved to this account (VM-1677): its CLI state is copied over from the old account's dir
          // (only read there), so the resume finds it and no two accounts write one session dir (SPEC §17.30).
          if (run.resume_from_account && run.resume_session && this.opts.dataDir.accountDir) {
            const from = await this.accountKey(run.resume_from_account);
            if (from !== key) {
              const copied = await copyProviderSession(
                join(this.opts.dataDir.accountDir(from), cli),
                join(this.opts.dataDir.accountDir(key), cli),
                run.resume_session,
              );
              this.opts.log?.(
                `run ${run.id}: session ${run.resume_session} moved from account ${run.resume_from_account.name} to ` +
                  `${run.account.name} (${copied.length ? `${copied.length} entries copied` : 'nothing to copy'})`,
              );
            }
          }
        }
        // MCP servers installed on nodes (task 257): their pinned versions go on the session PATH like pins.
        const mcpPins: Record<string, string> = {};
        for (const server of run.mcp_installs ?? []) {
          try {
            if (!toolSet.ensureMcp) throw new Error('this node cannot install MCP servers');
            const r = await toolSet.ensureMcp(server);
            if (r) {
              mcpPins[r.tool] = r.version;
              if (r.installed) this.opts.log?.(`run ${run.id}: installed MCP ${server.name} ${r.version}`);
            }
          } catch (err) {
            const error = (err instanceof Error ? err.message : String(err)).slice(0, 1500);
            const tool = `mcp-${server.name}`;
            exit = {
              ...exit,
              outcome: 'failed',
              reason: `installing MCP ${server.name} failed: ${error}`,
              tool_failure: { tool, error },
            };
            this.opts.log?.(`run ${run.id}: ${exit.reason}`);
            return;
          }
        }
        // Project pins (task 280): install missing versions first; the session PATH uses them instead of current.
        const projectPins = run.tools ?? {};
        for (const [name, version] of Object.entries(projectPins)) {
          if (!toolSet.ensureTool) throw new Error(`this node cannot install pinned tools (${name} ${version})`);
          if (await toolSet.ensureTool(name, version)) this.opts.log?.(`installed pinned ${name} ${version}`);
        }
        const pins = { ...mcpPins, ...projectPins };
        done('ok', {
          detail: [
            lease ? 'account login leased' : null,
            Object.keys(pins).length
              ? `pins: ${Object.entries(pins)
                  .map(([k, v]) => `${k} ${v}`)
                  .join(', ')}`
              : null,
          ]
            .filter(Boolean)
            .join('; '),
        });
        const session = await this.opts.dataDir.sessionData({
          ...(lease ? { account: lease } : {}),
          // Node logins are Claude's and Codex's.
          ...(cli === 'claude' || cli === 'codex' ? { provider: cli } : {}),
          projectId: run.project_id,
          ...(Object.keys(pins).length ? { pins } : {}),
          ...(toolSet.platform && toolSet.platform !== 'linux' ? { toolPlatform: toolSet.platform } : {}),
          ...(entry.host ? { host: true } : {}),
        });
        entry.tools = session.tools;
        if (toolSet.platform && toolSet.platform !== 'linux') entry.toolPlatform = toolSet.platform;
        // An interactive session without a node login (vault token/API key, task 404): the CLI keeps its conversation
        // history in its config dir, which would die with the container — give it one in the kept session dir, so a
        // resume after idle finds it (removed with the session).
        if ((run.interactive || run.limit_keep) && !session.env.CLAUDE_CONFIG_DIR && !session.env.CODEX_HOME) {
          // A work run that may keep its session on a usage limit (VM-1677) too: its resume, on this or another vault
          // account, finds the conversation there.
          const dir = join(dirname(ws.metaDir), `${cli}-config`);
          await mkdir(dir, { recursive: true, mode: 0o700 });
          session.mounts.push({ source: dir, target: dir, readonly: false });
          session.env[cli === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME'] = dir;
          if (cli === 'codex') codexHome = dir;
        }
        // The project's open browser session (task 358): the run's Playwright MCP attaches to it over CDP.
        browser = await this.opts.browsers?.attach(run.project_id).catch((err: Error) => {
          this.opts.log?.(`run ${run.id}: the browser session cannot be attached: ${err.message}`);
          return null;
        });
        const plan = planRunNetwork({
          runId: run.id,
          projectId: run.project_id,
          policy: run.network.policy,
          allow: run.network.allow,
          provider: run.provider,
          masterUrl: this.opts.masterUrl,
          ...(this.sessionCa() ? { masterCaPinned: true } : {}),
          gitUrls: run.repos.map((r) => r.remote).filter((r) => /^https?:\/\//.test(r)),
          ...(browser ? { browser: { host: browser.host, port: browser.port } } : {}),
        });
        const visibleSecrets = {
          ...containerSecrets(secrets),
          ...(browser ? { [BROWSER_CDP_HEADER_ENV]: browser.header } : {}),
        };
        const mcp = runMcpConfig(browser ? attachBrowserMcp(run) : run, {
          ...ws.env,
          ...session.env,
          VIBEM_API: this.opts.masterUrl,
          ...this.sessionCaEnv(),
          ...visibleSecrets,
          ...(plan.env.VIBEM_BROWSER_CDP ? { VIBEM_BROWSER_CDP: plan.env.VIBEM_BROWSER_CDP } : {}),
        });
        for (const skipped of mcp?.skipped ?? []) {
          this.opts.log?.(`run ${run.id}: MCP server ${skipped.name} skipped: ${skipped.reason}`);
        }
        // Visible in the run's log too (VM-2193): a server dropped for a missing secret was only in the node log.
        const mcpWarning = mcpSkippedDetail(mcp?.skipped ?? []);
        if (mcpWarning) report('tools', 'warn', { detail: mcpWarning });
        const withMcp = mcp && mcp.servers.length > 0 ? mcp : null;
        // Skills of the run (task 145): files in the container, a session plugin for Claude.
        const skills = skillDelivery(cli, run.skills);
        // Attachments of the opening/resuming message (task 537): saved into the workspace, images as image input.
        let images: AgentImage[] = [];
        if (run.attachments?.length) {
          const saved = await saveAttachments(ws.dir, run.attachments, this.attachmentFetch(run.id));
          images = saved.images;
          prompt += failedNote(saved.failed);
        }
        const commandSpec = {
          runId: run.id,
          prompt,
          ...(images.length ? { images } : {}),
          model: run.model,
          effort: run.effort,
          cwd: ws.dir,
          root: run.as_root,
          ...(run.prompt_id ? { promptId: run.prompt_id } : {}),
          ...(run.interactive ? { reportInput: true } : {}),
          ...(run.resume_session ? { resumeSessionId: run.resume_session } : {}),
          ...(withMcp?.format === 'json' ? { mcpConfigPath: RUN_MCP_CONFIG_PATH } : {}),
          ...(withMcp?.allowed_tools.length ? { allowedTools: withMcp.allowed_tools } : {}),
          ...(withMcp?.overrides.length ? { configOverrides: withMcp.overrides } : {}),
          ...(skills.pluginDirs.length ? { pluginDirs: skills.pluginDirs } : {}),
        };
        const command = adapter.command(commandSpec);
        const files = {
          ...skills.files,
          ...command.files,
          ...(withMcp?.format === 'json' ? { [RUN_MCP_CONFIG_PATH]: withMcp.content } : {}),
          ...(this.sessionCa() ? { [RUN_MASTER_CA_PATH]: this.sessionCa()! } : {}),
        };
        if (entry.abort.signal.aborted) {
          exit = { ...exit, outcome: 'stopped', reason: entry.stopReason ?? 'stopped before start' };
          return;
        }
        // GPUs (task VM-272): the host runtime cannot pass them; the master refuses such runs, an older master may not.
        const gpus = runGpus(run.devices);
        if (entry.host && gpus.length) {
          throw new Error('the host runtime has no GPU passthrough: run GPU work with runtime docker');
        }
        const stamps = this.versionStamps(cli, session.tools[cli], entry.host ? null : image);
        const runtime = entry.host ? this.opts.hostRuntime! : this.opts.runtime;
        // Docker-in-run (task 97): a filtered socket of its own, in the session dir, as the container's docker.sock.
        const dockerMounts: PreparedWorkspace['mounts'] = [];
        const dockerEnv: Record<string, string> = {};
        // In a directory of its own (VM-1661): the container mounts the directory too, so the proxy of a restarted node
        // (a new socket at the same path) reaches a re-adopted session.
        const sessionSocket = join(dirname(ws.dir), 'docker', 'docker.sock');
        const dockerSocket = runDockerSocketPath(sessionSocket, this.opts.dataDir.path?.('sock'), run.id, true);
        if (run.docker_in_run && !entry.host) {
          if (!this.opts.dockerInRun) {
            this.opts.log?.(`run ${run.id}: docker_in_run is on but this node has no Docker socket to offer; skipped`);
          } else if (!dockerSocket) {
            this.opts.log?.(
              `run ${run.id}: docker_in_run skipped: the data dir path is too long for a socket (${sessionSocket})`,
            );
          } else {
            const docker: AdoptDocker = {
              socketPath: dockerSocket,
              network: plan.egress ? runNetworkName(run.id) : (plan.network ?? 'bridge'),
              restricted: !!plan.egress,
              memLimitMb: run.docker_in_run.mem_limit_mb,
              ...(run.docker_in_run.max_pids ? { maxPids: run.docker_in_run.max_pids } : {}),
            };
            const proxy = this.runDockerProxy(run, docker);
            await proxy.start();
            entry.dockerProxy = proxy;
            entry.docker = docker;
            // The socket's directory (DOCKER_HOST) survives a node restart; /var/run/docker.sock is for tools that
            // ignore DOCKER_HOST, until then (VM-1661).
            dockerMounts.push({ source: dirname(proxy.socketPath), target: RUN_DOCKER_DIR, readonly: false });
            dockerMounts.push({ source: proxy.socketPath, target: '/var/run/docker.sock', readonly: false });
            // BuildKit sessions are not proxied: builds use the classic builder.
            Object.assign(dockerEnv, {
              DOCKER_HOST: `unix://${RUN_DOCKER_DIR}/docker.sock`,
              DOCKER_BUILDKIT: '0',
              COMPOSE_DOCKER_CLI_BUILD: '0',
              // What the proxy lets the run's sibling containers use (task VM-860): scripts/it-services.mjs refuses a
              // service that would not fit instead of its pids cap being lowered silently (an exit 134 later).
              VIBEM_DOCKER_MEM_MB: String(run.docker_in_run.mem_limit_mb),
              VIBEM_DOCKER_MAX_PIDS: String(Math.max(run.docker_in_run.max_pids ?? 1024, 1024)),
            });
          }
        }
        // Live input of a container of its own through a stdin relay (VM-1673): a session dir pipe the session reads
        // across node agent restarts, so a re-adopted session still takes steer and chat messages.
        const shared = !!run.share_key && !entry.host && dockerMounts.length === 0;
        let stdinRelay: RuntimeSpec['stdinRelay'];
        const relayOn = this.opts.stdinRelay;
        if (
          command.stdinOpen &&
          !shared &&
          !entry.host &&
          runtime.name === 'docker' &&
          (typeof relayOn === 'function' ? await relayOn() : relayOn === true)
        ) {
          const dir = join(dirname(ws.dir), 'io');
          try {
            await prepareStdinDir(dir);
            stdinRelay = { dir, target: RUN_STDIN_DIR };
            dockerMounts.push({ source: dir, target: RUN_STDIN_DIR, readonly: false });
          } catch (err) {
            this.opts.log?.(
              `run ${run.id}: no stdin relay (${(err as Error).message}); its input ends with this process`,
            );
          }
        }
        const spec: RuntimeSpec = {
          runId: run.id,
          image,
          argv: command.argv,
          ...(stdinRelay ? { stdinRelay } : {}),
          // Later layers win: worker counts from the CPU limit (VM-1041) < node env (task VM-135) < workspace git env <
          // node data dir < master env (secrets) < MCP server env < network < the CLI's own. Secrets travel apart from
          // Env (task 252); a key a later layer sets is left to that layer. The MCP servers' resolved env may hold
          // secrets (a git token, vault secrets), so it travels with them.
          ...splitSecretEnv(
            {
              ...workerEnv(run.resources.cpus),
              ...run.node_env,
              ...ws.env,
              ...session.env,
              VIBEM_API: this.opts.masterUrl,
              ...this.sessionCaEnv(),
              ...(fileMounts.length ? { [PROJECT_FILES_ENV]: PROJECT_FILES_PATH } : {}),
            },
            { ...visibleSecrets, ...withMcp?.env },
            { ...plan.env, ...dockerEnv, ...deviceEnv(run.devices), ...skills.env, ...command.env },
          ),
          cwd: ws.dir,
          ...(command.stdin !== undefined ? { stdin: command.stdin } : {}),
          ...(command.stdinOpen ? { stdinOpen: true } : {}),
          ...(Object.keys(files).length ? { files } : {}),
          mounts: [...ws.mounts, ...session.mounts, ...dockerMounts, ...nodeMounts, ...fileMounts],
          // Host devices the master granted the run (task 519); the host runtime has no device passthrough.
          ...(run.devices?.length && !entry.host
            ? { devices: run.devices.map((d) => ({ path: d.path, readonly: d.protect === 'readonly' })) }
            : {}),
          ...(gpus.length ? { gpus } : {}),
          limits: {
            memoryMb: run.resources.mem_limit_mb,
            cpus: run.resources.cpus,
            pids: run.resources.pids,
            ...(run.resources.disk_gb ? { diskGb: run.resources.disk_gb } : {}),
            // Runs die first under host pressure and yield CPU to the host, master and node (task VM-130), as the
            // node's settings say (task VM-134).
            ...runPressureLimits(run.resources.mem_limit_mb, run.resources),
            ...(run.resources.swap_mb ? { swapMb: run.resources.swap_mb } : {}),
          },
          ...(run.dns?.length ? { dns: run.dns } : {}),
          ...(run.extra_hosts?.length || proxyHost
            ? { extraHosts: [...(run.extra_hosts ?? []), ...(proxyHost ? [proxyHost] : [])] }
            : {}),
          labels: {
            'vibem.run': run.id,
            'vibem.project': run.project_id,
            'vibem.mode': run.mode,
            ...(this.opts.nodeId ? { [VIBEM_LABELS.node]: this.opts.nodeId } : {}),
          },
          user: entry.host && !run.as_root && this.opts.hostRunUser ? this.opts.hostRunUser : ws.user,
          // Full machine access (task VM-36): sudo on the host, Docker's default capabilities in a container.
          ...(run.full_access ? { fullAccess: true } : {}),
          ...(plan.egress ? { egress: plan.egress } : plan.network ? { network: plan.network } : {}),
          // The global controller's chats share one worker container (VM-2121); Docker-in-run keeps a container each.
          ...(shared ? { share: { key: run.share_key! } } : {}),
        };
        // Host setup scripts (tasks VM-33, VM-35), once per node and script hash before the session: the owner's root
        // setup as root, the owner's host_setup and the repo's .vibemachine/setup.sh as the run user.
        if (entry.host && this.opts.hostSetups) {
          const setups = this.opts.hostSetups;
          const repoScript = await readRepoSetup(ws.dir);
          const steps: { kind: HostSetupKind; label: string; setup: { script: string; sha256: string } | undefined }[] =
            [
              { kind: 'root', label: 'host root setup script', setup: run.host_root_setup },
              { kind: 'config', label: 'host setup script', setup: run.host_setup },
              {
                kind: 'repo',
                label: REPO_SETUP_FILE,
                setup: repoScript?.trim()
                  ? { script: repoScript, sha256: createHash('sha256').update(repoScript).digest('hex') }
                  : undefined,
              },
            ];
          let failed: string | null = null;
          for (const { kind, label, setup: script } of steps) {
            if (!script) continue;
            const as = kind === 'root' || run.as_root ? 'as root' : 'as the run user';
            begin('tools', `${label} ${script.sha256.slice(0, 12)} (${as})`);
            const setup = await setups.ensure(run.project_id, script, runtime, spec, kind, {
              signal: entry.abort.signal,
              // The run's own limit starts with its session; a short one still leaves an install its hour.
              limitMs: Math.max((run.max_run_minutes ?? 0) * 60_000, HOST_SETUP_LIMIT_MS),
              graceMs: () => (entry.stopKill ? 0 : (this.opts.stopGraceMs ?? 10_000)),
            });
            // The root setup is audited by the master whenever it actually ran (task VM-35).
            const audit =
              kind === 'root' && setup.ran
                ? { root_setup: { sha256: script.sha256, ok: setup.ok, exit_code: setup.exitCode ?? null } }
                : {};
            if (setup.stopped) {
              done('warn', { detail: 'stopped', ...(setup.tail ? { output: setup.tail } : {}), ...audit });
              exit = { ...exit, outcome: 'stopped', reason: entry.stopReason ?? 'stopped before start' };
              return;
            }
            if (!setup.ok) {
              done('failed', {
                detail: `exit ${setup.exitCode ?? '?'}`,
                ...(setup.tail ? { output: setup.tail } : {}),
                ...audit,
              });
              failed = `${label} failed (exit ${setup.exitCode ?? '?'}): ${(setup.tail ?? '').slice(-1500)}`;
              break;
            }
            done('ok', {
              detail: setup.ran ? 'ran' : 'already ran on this node',
              ...(setup.tail ? { output: setup.tail } : {}),
              ...audit,
            });
          }
          if (failed) {
            exit = { ...exit, outcome: 'failed', reason: failed };
            this.opts.log?.(`run ${run.id}: ${exit.reason}`);
            return;
          }
        }
        // What the host runtime cannot enforce for this run (VM-2167: macOS), stamped and logged, never skipped silently.
        const isolationGaps = entry.host ? (runtime.isolationGaps?.(spec) ?? []) : [];
        begin(
          'container',
          entry.host
            ? `host runtime (${runtime.isolationGaps ? 'macOS process' : 'systemd unit'})${
                isolationGaps.length ? `; not enforced: ${isolationGaps.join('; ')}` : ''
              }`.slice(0, 500)
            : `image ${image}`,
        );
        entry.handle = await runtime.start(spec);
        handle = entry.handle;
        done('ok');
        if (entry.host) {
          entry.hostShell = {
            user: !run.as_root && this.opts.hostRunUser ? this.opts.hostRunUser : run.as_root ? '0:0' : ws.user,
            cwd: ws.dir,
          };
        }
        channel.reportRun({
          type: 'run.status',
          run_id: run.id,
          status: 'running',
          at: new Date(this.now()).toISOString(),
          // A host run has no image (task 467).
          image: entry.host ? 'host' : image,
          ...(await stamps),
          vibem_cli: session.cli ?? null,
          ...(isolationGaps.length ? { isolation_gaps: isolationGaps.slice(0, 20) } : {}),
          ...(contextSections ? { context: contextSections } : {}),
        });
        // A stop that raced the start.
        if (entry.stopReason) void handle.stop(this.opts.stopGraceMs ?? 10_000).catch(() => undefined);
        launched = { runtime, spec, commandSpec, stdinOpen: command.stdinOpen === true };
        // A later node process may take the container over (VM-1661) when nothing of the session lives in this one.
        const notAdoptable = this.notAdoptable(run, entry, runtime, !!browser, !!(stdinRelay || entry.host));
        if (notAdoptable) {
          this.opts.log?.(`run ${run.id}: not re-adoptable after a node restart (${notAdoptable})`);
        } else {
          await this.trackAdoption(entry, ws, {
            container: handle.id,
            run: { ...run, prompt: '', attachments: undefined },
            startedAt: this.now(),
            lines: 0,
            tally,
            results: 0,
            stdinOpen: command.stdinOpen === true,
            ...(stdinRelay ? { stdinDir: stdinRelay.dir } : {}),
            ...(entry.hostShell ? { host: entry.hostShell } : {}),
            ...(lease ? { leaseKey: await this.accountKey(run.account!) } : {}),
            ...(codexHome ? { codexHome } : {}),
            ...(entry.docker ? { docker: entry.docker } : {}),
            savedAt: '',
          });
        }
      }
      entry.startedAt = adoption ? adoption.state.startedAt : this.now();
      entry.adapter = adapter;
      const liveInput = (written: number): NonNullable<ActiveRun['input']> => ({
        runId: run.id,
        written,
        results: 0,
        open: true,
        jobs: new Map(),
        holdMs:
          run.background_hold_minutes !== undefined
            ? run.background_hold_minutes * 60_000
            : (this.opts.backgroundHoldMs ?? DEFAULT_BACKGROUND_HOLD_MS),
        leftoverMs:
          run.leftover_grace_minutes !== undefined
            ? run.leftover_grace_minutes * 60_000
            : (this.opts.leftoverGraceMs ?? DEFAULT_LEFTOVER_GRACE_MS),
        logHold: (detail) => report('session', 'info', { detail }),
      });
      // What a re-adopted session waits for (VM-2287), known before its input is looked at.
      const waits = adoption?.state.waits;
      // One look at the clock: a wake-up due now is still ahead when its hold is set below (VM-2898).
      const takenOver = this.now();
      if (launched?.stdinOpen && handle.write) entry.input = liveInput(1);
      // A re-adopted session with a stdin relay takes input again (VM-1673): where its messages and results stood.
      else if (adoption?.state.stdinOpen && handle.write)
        entry.input = {
          ...liveInput(adoption.state.written ?? 1),
          results: adoption.state.results,
          ...restoredWaits(waits, takenOver),
          open: !!run.interactive || !waits?.closed,
        };
      // Without one its stdin is closed (VM-1661): it finishes its turn; its result arms the exit timer.
      else if (adoption?.state.stdinOpen)
        entry.input = {
          ...liveInput(1),
          results: adoption.state.results,
          ...restoredWaits(waits, takenOver),
          open: false,
        };
      if (run.interactive && entry.input) {
        entry.interactive = {
          idleMs: this.opts.interactiveIdleMs ?? run.interactive.idle_minutes * 60_000,
          wentIdle: false,
        };
      }
      // Leftovers of a stopped session become a WIP commit (task 501), with or without live input (task 523).
      if (run.interactive) {
        entry.session = run;
        entry.ws = ws;
      }
      if (run.warn_before_minutes) {
        entry.warn = { minutes: run.warn_before_minutes, sent: adoption?.state.warnSent === true };
      }
      if (adoption && adoption.state.maxRunMinutes !== undefined) {
        entry.control.max_run_minutes = adoption.state.maxRunMinutes;
      }
      this.arm(entry, adoption?.state.maxRunMinutes !== undefined ? adoption.state.maxRunMinutes : run.max_run_minutes);
      // A re-adopted session that had answered everything (VM-1673): its hold, idle or end timers again, as after a
      // result — unless it was in a turn it started itself (VM-2287), whose own result sets them.
      if (adoption && handle.write && entry.input && entry.input.results >= entry.input.written && !waits?.turn) {
        if (entry.input.open) this.settleInput(entry, takenOver);
        else this.armLeftover(entry);
      }
      // A resumed session keeps its id even before the CLI reports it again (VM-1677: kept again on a limit).
      // A re-adopted session (VM-1661) keeps the id it reported before the node restarted (VM-1984: its rollout).
      let threadId: string | undefined = run.resume_session ?? adoption?.state.threadId ?? undefined;
      // Codex: the thread's rollout followed while it runs (VM-1984): live usage and account windows.
      let rollout: { tail: CodexRolloutTail; timer: NodeJS.Timeout } | undefined;
      const followRollout = () => {
        if (rollout || !codexHome || !threadId || cli !== 'codex') return;
        const tail = new CodexRolloutTail(codexHome, threadId, {
          now: this.now,
          // A resumed or re-adopted thread: its earlier calls were counted already.
          fromEnd: !!(run.resume_session || adoption),
          emit: (events) => channel.runEvent(run.id, JSON.stringify({ type: 'vibem.codex_rollout' }), events),
        });
        const timer = setInterval(() => void tail.poll(), this.opts.codexRolloutPollMs ?? 30_000);
        timer.unref?.();
        rolloutTimer = timer;
        rollout = { tail, timer };
      };
      followRollout();
      let ended: RuntimeExit;
      let continuations = 0;
      let interruptResumes = 0;
      // Whether this CLI process reported its session (VM-2329); a re-adopted one did so to the node process before.
      let sessionReported = !!adoption;
      // The session goes on in a new process of the same spec, `stdin` as its first input and live input open again.
      const resumeSession = async (
        { runtime, spec, commandSpec }: NonNullable<typeof launched>,
        sessionId: string,
        stdin: string,
      ): Promise<RuntimeHandle> => {
        const { argv } = adapter.command({
          ...commandSpec,
          prompt: '',
          images: undefined,
          promptId: undefined,
          resumeSessionId: sessionId,
        });
        // The ended process's relay dir still says that its input is over: the new one gets a fresh dir (VM-2251).
        if (spec.stdinRelay) await prepareStdinDir(spec.stdinRelay.dir);
        const started = await runtime.start({ ...spec, argv, stdin, stdinOpen: true });
        sessionReported = false;
        return started;
      };
      // The container's own clone step (VM-951): its markers become the run's workspace step, not transcript lines.
      const cloneStep = new CloneStepTracker((state, extra) => report('workspace', state, extra));
      clone = cloneStep;
      for (;;) {
        for await (const line of handle.output()) {
          if (cloneStep.feed(line)) {
            this.noteLine(entry, threadId);
            continue;
          }
          const events = adapter.parse(line);
          if (!sessionReported) {
            const at = events.findIndex((e) => e.kind === 'session');
            const ev = events[at];
            if (ev?.kind === 'session') {
              events[at] = { ...ev, newProcess: true };
              sessionReported = true;
            }
          }
          // The turn's exact usage replaces its live figures (VM-1984): the rollout up to here counts no more.
          if (rollout && events.some((e) => e.kind === 'usage')) await rollout.tail.settle();
          // A message the session took is echoed whole, images included (VM-3158): the transcript keeps only its id.
          const read = events.length === 1 && events[0]!.kind === 'input_read' ? events[0]! : undefined;
          await channel.runEvent(
            run.id,
            read ? JSON.stringify({ type: 'vibem.input_read', id: read.id }) : line,
            events,
          );
          for (const ev of events) if (ev.kind === 'session') threadId = ev.sessionId;
          if (rollout && /^\s*\{"type":"turn\.started"/.test(line)) rollout.tail.turnStarted();
          followRollout();
          for (const ev of events) tallyEvent(tally, ev);
          this.noteLine(entry, threadId);
          if (entry.input?.open) {
            const input = entry.input;
            // VM-338: a batch with only job updates (a completion notification) is not yet the next turn; the last job
            // completing with nothing else pending lets the session go at once.
            for (const ev of events) noteWake(input, ev, this.now());
            if (input.holding && events.length > 0) {
              const turn = events.some((e) => e.kind !== 'background_task');
              if (turn) this.endHold(input, false);
              else if (holdUntil(input, this.now()) <= this.now()) this.graceHold(input, entry);
            }
            const results = events.filter((e) => e.kind === 'result').length;
            if (results > 0) {
              entry.input.results += results;
              this.settleInput(entry);
              if (run.autocommit && ws) this.queueAutoCommit(run, entry, ws.dir);
            } else if (entry.input.quiet) {
              // Output again: the CLI is working on the unanswered message; wait for its result.
              clearTimeout(entry.input.quiet);
              entry.input.quiet = undefined;
            }
          } else if (entry.input && !entry.interactive && (entry.input.results > 0 || entry.adopted)) {
            this.afterFinalResult(entry, events);
          }
        }
        ended = await handle.wait();
        exited = true;
        // The container is gone: nothing left to re-adopt; a salvage takes what post-run git does not finish.
        await this.untrack(entry);
        if (ended.pids) {
          const p = ended.pids;
          endedPids = endedPids
            ? {
                peak: p.peak === null ? endedPids.peak : Math.max(p.peak, endedPids.peak ?? 0),
                limit: p.limit ?? endedPids.limit,
                refused: endedPids.refused + p.refused,
              }
            : p;
        }
        entry.exited = true;
        // Its hold and quiet timers neither (VM-1917): a subagent hold re-arms itself and kept the run alive forever.
        this.dropInputTimers(entry.input);
        // The session exited by itself or was stopped for its leftovers (VM-966): no leftover timer outlives it.
        if (entry.leftover) {
          clearTimeout(entry.leftover.notice);
          clearTimeout(entry.leftover.stop);
          // A steer continuation (VM-527) is a new session with a timer of its own.
          if (!entry.leftover.killed) entry.leftover = undefined;
        }
        // A push on demand still importing holds the staging repo's lock; post-run git queues behind it.
        await entry.frozen;
        // VM-527: steer messages that came while the session took no live input resume it as its next input — the
        // same workspace and conversation in a new process (Claude `--resume`), before post-run.
        const queued = entry.queuedSteers ?? [];
        // VM-1774: a session ended mid tool use (the CLI's `[ede_diagnostic] … stop_reason=tool_use`: killed or
        // aborted while it worked, not stopped by the owner or the time limit) resumes with a note instead of failing.
        const message = adapter.userMessage?.bind(adapter);
        if (
          queued.length === 0 &&
          tally.interrupted &&
          !tally.limit &&
          !entry.stopReason &&
          !run.interactive &&
          threadId &&
          message &&
          launched &&
          interruptResumes < MAX_INTERRUPT_RESUMES
        ) {
          interruptResumes++;
          report('session', 'warn', {
            detail:
              `the session ended mid tool use (${oneLine(tally.error ?? 'interrupted').slice(0, 200)}): ` +
              `resuming it (${interruptResumes} of ${MAX_INTERRUPT_RESUMES})`,
          });
          try {
            handle = await resumeSession(launched, threadId, message(INTERRUPTED_NOTE));
          } catch (err) {
            report('session', 'warn', {
              detail: `could not resume the interrupted session: ${err instanceof Error ? err.message : String(err)}`,
            });
            break;
          }
          // The resumed session is judged by its own turns; the node's exit timers of the ended one are gone.
          delete tally.result;
          delete tally.error;
          tally.interrupted = false;
          entry.jobsAbandoned = false;
          entry.jobsStopped = undefined;
          entry.leftover = undefined;
          entry.handle = handle;
          exited = false;
          entry.exited = false;
          entry.input = liveInput(1);
          this.arm(entry, entry.control.max_run_minutes ?? run.max_run_minutes);
          if (entry.stopReason) void handle.stop(this.opts.stopGraceMs ?? 10_000).catch(() => undefined);
          continue;
        }
        const write = adapter.steer?.bind(adapter);
        if (
          queued.length === 0 ||
          entry.stopReason ||
          entry.jobsAbandoned ||
          !threadId ||
          !write ||
          !launched ||
          continuations >= MAX_STEER_CONTINUATIONS ||
          outcomeOf(ended, tally, undefined).outcome !== 'succeeded'
        ) {
          break;
        }
        continuations++;
        entry.queuedSteers = [];
        report('session', 'info', {
          detail: `resuming the session for ${queued.length} steer message(s) that came after its input closed`,
        });
        try {
          const messages = queued.map((q) => write(q.message, q.images)).join('');
          handle = await resumeSession(launched, threadId, messages);
        } catch (err) {
          // Not delivered: reported with the run's end below.
          entry.queuedSteers = [...queued, ...(entry.queuedSteers ?? [])];
          report('session', 'warn', {
            detail: `could not resume the session for steer messages: ${err instanceof Error ? err.message : String(err)}`,
          });
          break;
        }
        entry.handle = handle;
        exited = false;
        entry.exited = false;
        entry.input = liveInput(queued.length);
        this.arm(entry, entry.control.max_run_minutes ?? run.max_run_minutes);
        // A stop that raced the resume.
        if (entry.stopReason) void handle.stop(this.opts.stopGraceMs ?? 10_000).catch(() => undefined);
      }
      // From here on a steer cannot reach this run (VM-527); one queued too late is reported, not lost silently.
      entry.postRun = true;
      if (entry.queuedSteers?.length) {
        const lost = entry.queuedSteers;
        entry.queuedSteers = [];
        report('session', 'warn', {
          detail: `${lost.length} steer message(s) were not delivered: the session ended (${entry.stopReason ?? outcomeOf(ended, tally, undefined).reason}) before it could take them`,
        });
        for (const q of lost) {
          await this.ownerEvent(run.id, {
            action: 'steer_not_delivered',
            text: `Not delivered (the run ended before the session could take it): ${q.text}`,
            by: q.by,
          });
        }
      }
      // Codex account limits from the thread's rollout (task 540): a synthetic line carries the rate_windows event.
      if (rollout) {
        clearInterval(rollout.timer);
        await rollout.tail.finish();
      } else if (codexHome && threadId) {
        const windows = await codexRateWindows(codexHome, threadId);
        if (windows) await channel.runEvent(run.id, JSON.stringify({ type: 'vibem.codex_rate_limits' }), [windows]);
      }
      await entry.autocommit?.chain;
      exit = outcomeOf(ended, tally, entry.stopReason);
      // A failed clone ended the container before the command (VM-951): that is the reason, not the exit code.
      if (cloneStep.failure && !entry.stopReason) exit = { ...exit, outcome: 'failed', reason: cloneStep.failure };
      // The node stopped the session after the hold (VM-596): the agent had finished with an ok result.
      if (
        entry.jobsAbandoned &&
        !entry.stopReason &&
        tally.result === true &&
        (exit.outcome === 'failed' || exit.outcome === 'succeeded') &&
        !tally.limit
      ) {
        // Also when the CLI took the stop as a normal end (VM-3090): the result names what was cut off.
        const cmds = entry.jobsStopped ?? [];
        const named = cmds.length ? `: ${cmds.join('; ').slice(0, 400)}` : '';
        const finished = exit.outcome === 'succeeded' && exit.reason ? exit.reason : 'agent finished';
        exit = {
          ...exit,
          outcome: 'succeeded',
          reason: entry.leftover?.killed
            ? `${finished}; ${LEFTOVERS_STOPPED_NOTE} ${holdText(entry.input?.leftoverMs ?? 0)} after its final result${named}`
            : `${finished}; ${JOBS_STOPPED_NOTE}${named}`,
        };
      }
      // A work run that hit a usage limit after working keeps its session for a resume (VM-1677).
      if (
        keepOnLimit(run, exit.outcome, {
          stopped: !!entry.stopReason,
          sessionId: threadId,
          workedMs: entry.startedAt === undefined ? 0 : this.now() - entry.startedAt,
          host: !!entry.host,
        })
      ) {
        limitKept = true;
        exit = { ...exit, session_kept: true };
      }
      if (entry.interactive?.wentIdle && !entry.stopReason && exit.outcome !== 'limited') {
        const reason = entry.interactive.sleep ? 'put to sleep' : `idle for ${idleText(entry.interactive.idleMs)}`;
        exit = { ...exit, outcome: 'idle', reason };
      }
      // A provider without live input (Codex exec) answers one message per process (task 450): the session stays
      // resumable and the next message resumes it — it does not end the controller or chat.
      if (run.interactive && !entry.input && exit.outcome === 'succeeded' && !entry.keepSession) {
        exit = { ...exit, outcome: 'idle', reason: 'answered; the next message resumes the session' };
        // Its container is gone: a helper on the worktree commits what the turn left (task 523), pushed below.
        if (ws && !entry.host) await this.commitAfterExit(run, ws);
      }
      // Taken over (task 81): the interrupted session stays resumable in its worktree.
      if (entry.keepSession && exit.outcome === 'stopped')
        exit = { ...exit, outcome: 'idle', reason: entry.stopReason! };
      // Killed from outside before the agent's result (VM-2285): its uncommitted work is saved like a lost run's.
      const cut = !entry.stopReason && !entry.jobsAbandoned && !cloneStep.failure && !ended.killed;
      if (cut && cutOff(ended, tally, !!run.interactive)) {
        if (this.closing.signal.aborted) {
          left = true;
          return;
        }
        const how = `the session was cut off (exit code ${ended.exitCode ?? 'unknown'})`;
        // The master resumes an interactive one in its kept worktree on the next message, as after a node restart.
        if (run.interactive && threadId && !entry.host) {
          exit = { ...exit, outcome: 'idle', reason: `${how}; the next message resumes it` };
        }
      }
      const died = diedWithoutResult(ended, tally) || cutOff(ended, tally, !!run.interactive);
      if (cut && died && exit.outcome === 'failed' && ws) {
        await this.commitLostWork(this.runState(run, ws).run, ws).catch((err: Error) => {
          wipLeft = true;
          this.opts.log?.(`run ${run.id}: WIP commit of the cut-off session failed: ${err.message}; tried again`);
        });
      } else if (
        // A chat or controller that ends by itself, with an error or on a usage limit, loses nothing either (VM-2499).
        // One that was let go or stopped committed before; a kill gives the work up.
        run.interactive &&
        ws &&
        !entry.host &&
        !entry.stopReason &&
        !entry.leftovers &&
        !entry.salvage &&
        !cloneStep.failure &&
        exit.outcome !== 'idle'
      ) {
        const saved = await this.commitAfterExit(run, ws, true);
        if (!saved) wipLeft = true;
        // The branch of a failed chat is pushed but not merged: its end says where the files are.
        else if (saved.length && exit.outcome === 'failed') {
          const where = `; the files it left uncommitted are on ${run.branch} (${saved.join(', ')})`;
          exit = { ...exit, reason: `${(exit.reason ?? '').slice(0, 2000 - where.length)}${where}` };
        }
      }
      // Post-run git only after the container is gone (task 220: nothing of the run can still write the repos).
      begin('push');
      if (!entry.salvage) git = await this.postRun(run, ws, credentials, remoteCreds ?? {}, ssh, unpushed);
      postRunDone = true;
      const pushed = Object.entries(git.branches ?? {});
      done(git.git_errors?.length ? 'warn' : 'ok', {
        detail: entry.salvage
          ? 'the master had given the run up: its work is pushed with fresh credentials'
          : pushed.length
            ? pushed.map(([repo, b]) => `${repo} → ${b}`).join(', ')
            : 'nothing to push',
        ...(git.git_errors?.length ? { output: git.git_errors.join('\n') } : {}),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Docker went away under a node that stops too (VM-2285): the next node process finds out how the session ended.
      left = this.closing.signal.aborted && entry.startedAt !== undefined && !exited && !entry.stopReason;
      limitKept = false;
      const { session_kept: _kept, ...before } = exit;
      exit = entry.stopReason
        ? { ...before, outcome: 'stopped', reason: entry.stopReason }
        : { ...before, outcome: 'failed', reason: message.slice(0, 2000) };
      this.opts.log?.(`run ${run.id}: ${message}`);
    } finally {
      clearInterval(rolloutTimer);
      // A step left open ended the run: a failure (with its error) or a stop (task VM-54).
      if (open) done(exit.outcome === 'failed' ? 'failed' : 'warn', { output: exit.reason });
      // A wake-up that never started the agent ends nothing (VM-2477): Docker restarting, a folder not mounted, an
      // account being logged in. Only a stop (without `keep`) or the end of the session gives the session dir up.
      if (run.resume_session && !adoption && !left && (!entry.handle || clone?.failure)) {
        if (exit.outcome === 'failed') {
          stillAsleep = true;
          limitKept = !run.interactive;
          exit = {
            ...exit,
            ...(run.interactive ? { outcome: 'idle' } : { outcome: 'limited', session_kept: true }),
            resume_failed: true,
          };
        } else if (exit.outcome === 'stopped' && entry.keepSession) {
          stillAsleep = true;
          exit = { ...exit, outcome: 'idle' };
        }
      }
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.warn?.timer) clearTimeout(entry.warn.timer);
      this.dropInputTimers(entry.input);
      if (entry.interactive?.idle) clearTimeout(entry.interactive.idle);
      // A failed output stream or wait must not leave the container running on a released workspace (task 403).
      if (entry.handle && !exited && !left) {
        await entry.handle.stop(this.opts.stopGraceMs ?? 10_000).catch(() => undefined);
      }
      await lease?.release().catch(() => undefined);
      browser?.release();
      if (left) {
        this.opts.log?.(`run ${run.id}: cut off while the node stops; the next node process saves its work`);
        clearInterval(entry.track?.timer);
        await entry.dockerProxy?.close().catch(() => undefined);
        this.active.delete(run.id);
      } else {
        // Its version of the project's files goes unless it is the current one or another run has it.
        await this.opts.projectFiles
          ?.release(run.project_id, run.id)
          .catch((err: Error) => this.opts.log?.(`run ${run.id}: releasing the project files failed: ${err.message}`));
        // The run's test stack goes with it (task 97): containers, networks, volumes, images and tags it created through
        // the proxy (images labelled vibem.keep=true stay for runtime.run_image_ttl_hours, VM-884).
        if (entry.dockerProxy) {
          const proxy = entry.dockerProxy;
          entry.dockerProxy = undefined;
          await proxy.close().catch(() => undefined);
          const removed = await proxy.cleanup();
          const { containers, networks, volumes, images, stages, tags, kept, errors } = removed;
          if (containers || networks || volumes || images || stages || tags || kept || errors.length) {
            this.opts.log?.(
              `run ${run.id}: removed its test stack (${containers} containers, ${networks} networks, ` +
                `${volumes} volumes, ${images} images, ${stages} build stages, ${tags} tags${kept ? `; kept ${kept} images labelled vibem.keep` : ''})` +
                `${errors.length ? `; ${errors.join('; ')}` : ''}`,
            );
          }
        }
        const push = this.opts.workspace.push;
        // What the session had not pushed when it went to sleep (VM-2869): still so unless post-run git ran now. From
        // the disk while a restarted node has not taken its kept sessions over yet.
        const asleep =
          postRunDone || !run.resume_session || !push
            ? undefined
            : (this.kept.get(run.id) ?? (await this.loadKeptStates()).find((k) => k.id === run.id)?.kept)?.unsaved;
        let idleUnsaved = asleep;
        // An idle interactive session keeps its session dir: the resume continues in the same worktree (task 359).
        // Released also after a checkout that failed half-way (session dir, SSH key dir; task 403).
        if (stillAsleep && (this.kept.has(run.id) || !ws)) {
          // Kept since it went to sleep, and only that long (its expiry counts from there); its shells stay open.
        } else if ((exit.outcome === 'idle' || limitKept) && ws && !entry.host) {
          if (unpushed.length && push)
            idleUnsaved = { ...this.runState(run, ws), ended: { wip: false, repos: unpushed } };
          const kept: KeptSession = {
            projectId: run.project_id,
            projectSlug: run.project_slug,
            provider: run.provider,
            network: run.network,
            memoryMb: Math.min(run.resources.mem_limit_mb, 2048),
            dir: ws.dir,
            user: ws.user,
            mounts: ws.mounts,
            env: ws.env,
            repos: run.repos,
            ...(idleUnsaved ? { unsaved: idleUnsaved } : {}),
          };
          this.kept.set(run.id, kept);
          // On disk too (task VM-288): a node restart would otherwise reap the dir, and with it the CLI's conversation.
          await this.saveKeptState(run.id, kept).catch((err: Error) =>
            this.opts.log?.(`run ${run.id}: recording the kept session failed: ${err.message}`),
          );
        } else {
          this.kept.delete(run.id);
          await this.dropKeptState(run.id);
          await this.closeSessionShells(run.id);
        }
        // The session dir has the only copy of what was not pushed (VM-2283): it stays, and the salvage tries again.
        const began = entry.startedAt !== undefined || !!adoption;
        const sleeps = exit.outcome === 'idle' || limitKept;
        const unsaved: RunState | undefined =
          ws &&
          began &&
          !sleeps &&
          !clone?.failure &&
          (!postRunDone || entry.salvage || wipLeft || unpushed.length > 0) &&
          push &&
          ws.repos.some((r) => !r.readonly && r.role !== 'reference' && r.branch)
            ? {
                ...this.runState(run, ws),
                ended: !postRunDone || entry.salvage || wipLeft ? { wip: true } : { wip: false, repos: unpushed },
              }
            : sleeps
              ? undefined
              : asleep;
        if (this.opts.workspace.release && !sleeps && !unsaved) {
          await this.opts.workspace
            .release(run.project_slug, run.id, run.repos)
            .catch((err: Error) => this.opts.log?.(`run ${run.id}: releasing the workspace failed: ${err.message}`));
        }
        await this.untrack(entry, false);
        await channel.closeRun(run.id).catch(() => undefined);
        if (unsaved) {
          // On a full disk the state written at the start stays: a later node process salvages the run from it.
          await this.writeRunState(unsaved).catch((err: Error) => this.opts.log?.(`run ${run.id}: ${err.message}`));
        } else await this.dropRunState(run.id);
        // What it used (task VM-441): the peak the run stats saw (at least the limit for an OOM kill) and the limit.
        const limitMb = run.resources.mem_limit_mb ?? null;
        const peak = exitPeak(this.opts.runPeaks?.take(run.id) ?? null, limitMb, exit.oom);
        // Processes/threads (VM-758): the entrypoint's cgroup report, else the highest sample of the run stats.
        const sampledPids = this.opts.runPeaks?.takePids(run.id) ?? null;
        const pidsPeak =
          endedPids?.peak !== null && endedPids?.peak !== undefined
            ? Math.max(endedPids.peak, sampledPids ?? 0)
            : sampledPids;
        // Active until its exit is queued (VM-2286): a hello in between must still list it.
        this.active.delete(run.id);
        channel.reportRun({
          type: 'run.exit',
          run_id: run.id,
          at: new Date(this.now()).toISOString(),
          ...exit,
          ...git,
          peak_memory_mb: peak,
          limit_mb: limitMb,
          pids_peak: pidsPeak,
          pids_limit: endedPids?.limit ?? run.resources.pids ?? null,
          ...(endedPids ? { pids_refused: endedPids.refused } : {}),
          ...(unsaved || (sleeps && idleUnsaved) ? { work_kept: true } : {}),
        });
        if (unsaved) void this.salvageRun(unsaved);
      }
    }
  }

  /**
   * Workshop auto-commit (SPEC §17.34, task 439): after an answered turn, commits what changed in the workspace repo —
   * inside the run's container (the worktree is the run's: git config, hooks and filters it wrote must never run on
   * the node), hooks off, the other repos of the session excluded. Commits queue behind each other; failures are logged
   * and the next turn tries again. Post-run git then lists and pushes the commits like the agent's own.
   */
  private queueAutoCommit(run: RunStart, entry: ActiveRun, dir: string): void {
    const handle = entry.handle;
    if (!handle?.exec) return;
    const state = (entry.autocommit ??= { chain: Promise.resolve(), turns: 0 });
    const turn = ++state.turns;
    const excludes = run.repos
      .filter((r) => r.role !== 'workspace')
      .map((r) => `:(exclude)${(r.path || r.name).replace(/^\.\/+/, '')}`);
    state.chain = state.chain.then(async () => {
      let timer: NodeJS.Timeout | undefined;
      try {
        const out = await Promise.race([
          handle.exec!(autoCommitArgv(dir, WORKSHOP_TURN_SUBJECT, turn, excludes, run.git_identity)),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('timed out after 60 s')), AUTOCOMMIT_TIMEOUT_MS);
            timer.unref?.();
          }),
        ]);
        const marker = /^VIBEM_AUTOCOMMIT (\S+)(.*)$/m.exec(out);
        if (!marker) throw new Error(out.trim().slice(-500) || 'no output');
        if (marker[1] === 'error') throw new Error((marker[2] ?? '').trim().slice(0, 500));
        if (marker[1] !== 'none') this.opts.log?.(`run ${run.id}: auto-committed turn ${turn} as ${marker[1]}`);
      } catch (err) {
        this.opts.log?.(
          `run ${run.id}: auto-commit of turn ${turn} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        if (timer) clearTimeout(timer);
      }
    });
  }

  /**
   * Push on demand (task VM-154, protocol 28): pushes the run's own branch of every writable code repo of the session
   * to its remote now, with the node's credentials (the push token never enters the container). The session repos are
   * the run's (untrusted, task 220): the container is frozen while the branch is imported into the node-owned staging
   * repo (layout checks + fetch, as for post-run git), then thawed; the push reads only that repo, never forced, bounded
   * by {@link RUN_PUSH_GIT_TIMEOUT_MS}. A run the owner paused stays paused. Per-repo results; errors are per repo
   * except when nothing could be tried (not running here, ending, host runtime, a push already in progress).
   */
  async pushNow(runId: string): Promise<{ repos: RunPushRepoResult[] }> {
    const entry = this.active.get(runId);
    if (!entry?.handle || entry.startedAt === undefined) throw new Error('the run is not running on this node');
    if (entry.stopReason || entry.exited) {
      throw new Error('the run is ending; post-run git pushes its branch');
    }
    if (entry.host) {
      throw new Error('push on demand is not supported for host runs yet; post-run git pushes the branch at the end');
    }
    const ctl = this.opts.control;
    const { commits: list, push } = this.opts.workspace;
    if (!ctl || !list || !push) throw new Error('this node cannot push runs on demand');
    if (!entry.git) throw new Error('the run has no workspace');
    if (entry.pushing) throw new Error('a push of this run is already in progress');
    entry.pushing = true;
    try {
      return { repos: await this.pushRunBranches(runId, entry, entry.git, ctl) };
    } finally {
      entry.pushing = false;
    }
  }

  /**
   * The run branches of a running session (task VM-944, protocol 39): per writable code repo the commits since the
   * session base, newest first. Read like a push on demand's first phase (frozen, imported into the node-owned staging
   * repo, thawed; the session repos are untrusted, task 220) and cached for {@link RUN_GIT_STATUS_CACHE_MS}, so a page
   * that polls does not freeze the run each time. While a push runs the last read is answered (or an error).
   */
  async gitStatus(runId: string): Promise<{ repos: RunGitStatusRepo[] }> {
    const entry = this.active.get(runId);
    if (!entry?.handle || entry.startedAt === undefined) throw new Error('the run is not running on this node');
    if (entry.stopReason || entry.exited) throw new Error('the run is ending; post-run git records its branch');
    if (entry.host) throw new Error('host runs report their branches at the end only');
    const ctl = this.opts.control;
    if (!ctl || !this.opts.workspace.commits) throw new Error('this node cannot read run branches while they run');
    if (!entry.git) throw new Error('the run has no workspace');
    const cached = entry.gitStatus;
    if (cached && this.now() - cached.at < RUN_GIT_STATUS_CACHE_MS) return { repos: cached.repos };
    if (entry.pushing) {
      if (cached) return { repos: cached.repos };
      throw new Error('a push of this run is in progress; ask again in a moment');
    }
    entry.pushing = true;
    try {
      await this.readRunBranches(runId, entry, entry.git, ctl);
      return { repos: entry.gitStatus?.repos ?? [] };
    } finally {
      entry.pushing = false;
    }
  }

  /**
   * Phase 1 of a push on demand and the whole of `run.git_status`: with the run frozen (nothing of it can write the
   * session repos while git reads them), each writable repo's run branch is imported into the node-owned staging repo
   * and its commits since the base listed; then thawed. A run the owner paused stays paused. Also refreshes
   * {@link ActiveRun.gitStatus}.
   */
  private async readRunBranches(
    runId: string,
    entry: ActiveRun,
    git: RunGit,
    ctl: RunControl,
  ): Promise<{
    targets: { repo: RunStart['repos'][number]; branch: string; base: string }[];
    found: Map<string, { sha: string; message: string }[] | Error>;
  }> {
    const workspace = this.opts.workspace;
    const run = git.run;
    const targets = git.ws.repos.flatMap((prepared) => {
      const repo = run.repos.find((r) => r.name === prepared.name);
      return repo && !prepared.readonly && repo.role !== 'reference' && prepared.branch
        ? [{ repo, branch: prepared.branch, base: prepared.base }]
        : [];
    });
    const found = new Map<string, { sha: string; message: string }[] | Error>();
    if (targets.length === 0) {
      entry.gitStatus = { at: this.now(), repos: [] };
      return { targets, found };
    }
    const ownerPaused = entry.control.paused_at !== null;
    let thaw!: () => void;
    entry.frozen = new Promise<void>((resolve) => (thaw = resolve));
    try {
      if (!ownerPaused) await ctl.pause(runId);
      try {
        for (const t of targets) {
          try {
            found.set(
              t.repo.name,
              await workspace.commits!.call(workspace, run.project_slug, runId, t.repo, t.branch, t.base),
            );
          } catch (err) {
            found.set(t.repo.name, err instanceof Error ? err : new Error(String(err)));
          }
        }
      } finally {
        if (!ownerPaused) await this.thawAfterPush(runId, ctl);
      }
    } finally {
      entry.frozen = undefined;
      thaw();
    }
    entry.gitStatus = {
      at: this.now(),
      repos: targets.map((t) => {
        const list = found.get(t.repo.name);
        const error = list instanceof Error ? list.message.slice(0, 2000) : null;
        const commits = list instanceof Error || !list ? [] : list;
        return {
          repo: t.repo.name,
          branch: t.branch,
          commits: commits.length,
          sha: commits[0]?.sha ?? null,
          message: commits[0]?.message.slice(0, 1000) ?? null,
          shas: commits.slice(0, RUN_GIT_STATUS_MAX_SHAS).map((c) => c.sha),
          error,
        };
      }),
    };
    return { targets, found };
  }

  private async pushRunBranches(
    runId: string,
    entry: ActiveRun,
    git: RunGit,
    ctl: RunControl,
  ): Promise<RunPushRepoResult[]> {
    const workspace = this.opts.workspace;
    const run = git.run;
    const results = new Map<string, RunPushRepoResult>();
    const tips = new Map<string, { sha: string; commits: number }>();
    const fail = (name: string, branch: string, err: unknown, commits = 0) =>
      results.set(name, {
        repo: name,
        branch,
        status: 'error',
        sha: null,
        commits,
        error: (err instanceof Error ? err.message : String(err)).slice(0, 2000),
      });
    // Phase 1, frozen: nothing of the run can write the session repos while git reads them.
    const { targets, found: read } = await this.readRunBranches(runId, entry, git, ctl);
    if (targets.length === 0) return [];
    for (const t of targets) {
      const found = read.get(t.repo.name);
      if (found instanceof Error || !found) fail(t.repo.name, t.branch, found ?? 'not read');
      else if (found.length === 0) {
        results.set(t.repo.name, {
          repo: t.repo.name,
          branch: t.branch,
          status: 'nothing',
          sha: null,
          commits: 0,
          error: null,
        });
      } else tips.set(t.repo.name, { sha: found[0]!.sha, commits: found.length });
    }
    // Phase 2: the push reads only the node-owned staging repo.
    const pushed = (entry.pushed ??= new Map());
    for (const t of targets) {
      const tip = tips.get(t.repo.name);
      if (!tip) continue;
      const ok = (status: 'pushed' | 'up_to_date') =>
        results.set(t.repo.name, {
          repo: t.repo.name,
          branch: t.branch,
          status,
          sha: tip.sha,
          commits: tip.commits,
          error: null,
        });
      if (pushed.get(t.repo.name) === tip.sha) {
        ok('up_to_date');
        continue;
      }
      try {
        await workspace.push!.call(
          workspace,
          run.project_slug,
          runId,
          t.repo,
          t.branch,
          git.remoteCreds[t.repo.name] ?? git.credentials,
          git.ssh,
          { imported: true, timeoutMs: RUN_PUSH_GIT_TIMEOUT_MS },
        );
        pushed.set(t.repo.name, tip.sha);
        ok('pushed');
      } catch (err) {
        fail(t.repo.name, t.branch, err, tip.commits);
        this.opts.log?.(`run ${runId}: push on demand of ${t.repo.name}: ${(err as Error).message}`.slice(0, 2000));
      }
    }
    const out = targets.map((t) => results.get(t.repo.name)!);
    this.opts.log?.(
      `run ${runId}: pushed on demand: ${out.map((r) => `${r.repo} ${r.status}${r.sha ? ` ${r.sha.slice(0, 12)}` : ''}`).join(', ')}`,
    );
    return out;
  }

  /** Thaws a run frozen for a push on demand; one retry, then logged (the owner can `vibem run resume`). */
  private async thawAfterPush(runId: string, ctl: RunControl): Promise<void> {
    try {
      await ctl.resume(runId);
    } catch {
      await ctl.resume(runId).catch((err: Error) => {
        this.opts.log?.(`run ${runId}: could not resume the run after a push on demand: ${err.message}`);
      });
    }
  }

  /**
   * Commits a run or workspace terminal (VM-2891) made outside its branch (VM-2422): it starts no earlier than its ULID
   * was made (by the master's clock, which may be ahead of this node's).
   */
  private async strayCommits(
    run: { id: string; project_slug: string },
    repo: WorkspaceRepo,
    branch: string,
    base: string,
  ): Promise<StrayCommits[]> {
    const { workspace } = this.opts;
    return (
      (await workspace.strayCommits?.(
        run.project_slug,
        run.id,
        repo,
        branch,
        base,
        ulidTime(run.id) - CLOCK_SKEW_MS,
      )) ?? []
    );
  }

  /**
   * Commits per repo since the session base and a push of the run branch for repos with new commits (not reference or
   * read-only repos). Commits outside the run branch are pushed beside it and named in the errors (VM-2422). Failures are reported, never thrown: the run's outcome stays the agent's.
   */
  private async postRun(
    run: RunStart,
    ws: PreparedWorkspace | undefined,
    credentials: GitCredentials | undefined,
    remoteCreds: Readonly<Record<string, GitCredentials>> = {},
    ssh?: SshCredentials,
    /** Gets the repos whose commits could not be listed or pushed (VM-2283). */
    unpushed: string[] = [],
  ): Promise<Pick<NodeRunExitMessage, 'branches' | 'commits' | 'git_errors' | 'changed_paths'>> {
    const { commits: list, push, changedPaths } = this.opts.workspace;
    if (!ws || !list) return {};
    const branches: Record<string, string> = {};
    const changed: Record<string, string[]> = {};
    const commits: NonNullable<NodeRunExitMessage['commits']> = [];
    const errors: string[] = [];
    for (const prepared of ws.repos) {
      const repo = run.repos.find((r) => r.name === prepared.name);
      if (!repo || prepared.readonly || repo.role === 'reference' || !prepared.branch) continue;
      let hasChanges = false;
      const failed = (err: unknown) => {
        const text = `${repo.name}: ${err instanceof Error ? err.message : String(err)}`.slice(0, 2000);
        errors.push(text);
        if (!unpushed.includes(repo.name)) unpushed.push(repo.name);
        this.opts.log?.(`run ${run.id}: post-run git: ${text}`);
      };
      const access = remoteCreds[repo.name] ?? credentials;
      let strays: StrayCommits[] = [];
      let unread: unknown;
      try {
        strays = await this.strayCommits(run, repo, prepared.branch, prepared.base).catch((err: unknown) => {
          unread = err; // the run branch goes out anyway
          return [];
        });
        const found = await list.call(
          this.opts.workspace,
          run.project_slug,
          run.id,
          repo,
          prepared.branch,
          prepared.base,
        );
        for (const c of found) commits.push({ repo: repo.name, sha: c.sha, message: c.message.slice(0, 1000) });
        hasChanges = found.length > 0;
        if (hasChanges && push) {
          await push.call(this.opts.workspace, run.project_slug, run.id, repo, prepared.branch, access, ssh);
          branches[repo.name] = prepared.branch;
        }
        if (unread) failed(unread);
      } catch (err) {
        failed(err);
      }
      for (const s of push ? strays : []) {
        try {
          await push!.call(this.opts.workspace, run.project_slug, run.id, repo, s.branch, access, ssh, {
            imported: true,
          });
          const text = strayText(repo.name, s);
          errors.push(text);
          this.opts.log?.(`run ${run.id}: post-run git: ${text}`);
        } catch (err) {
          failed(err);
        }
      }
      if (hasChanges && changedPaths) {
        try {
          const paths = await changedPaths.call(
            this.opts.workspace,
            run.project_slug,
            run.id,
            repo,
            prepared.branch,
            prepared.base,
            branches[repo.name] === prepared.branch,
          );
          changed[repo.name] = paths.map((p) => p.slice(0, 1000));
        } catch (err) {
          this.opts.log?.(`run ${run.id}: listing changed paths of ${repo.name} failed: ${(err as Error).message}`);
        }
      }
    }
    return {
      branches,
      commits,
      ...(Object.keys(changed).length ? { changed_paths: changed } : {}),
      ...(errors.length ? { git_errors: errors.slice(0, 50) } : {}),
    };
  }
}

/** How far the clocks of the master and a node may be apart when commits are told from older ones (VM-2422). */
const CLOCK_SKEW_MS = 10 * 60_000;

/** The time a ULID was made (ms). */
function ulidTime(id: string): number {
  let ms = 0;
  for (const c of id.slice(0, 10)) ms = ms * 32 + '0123456789ABCDEFGHJKMNPQRSTVWXYZ'.indexOf(c);
  return ms;
}

/** The `git_errors` line about commits outside the run branch that are saved beside it (VM-2422). */
function strayText(repo: string, s: StrayCommits): string {
  const n = s.commits.length;
  const named = s.commits.slice(0, 5).map((c) => `${c.sha.slice(0, 12)} ${c.message.slice(0, 100)}`);
  return (
    `${repo}: ${n} commit${n === 1 ? '' : 's'} on ${s.from.slice(0, 200)} ${n === 1 ? 'is' : 'are'} not on the run ` +
    `branch and not merged; saved on ${s.branch} (${named.join(', ')}${n > 5 ? `, … ${n - 5} more` : ''})`
  );
}

/** A run's clone step (task VM-952): what {@link RunExecutorOptions.cloneStep} gets. */
/**
 * What the clone step needs of its session: a run's fields (task VM-952), or a workspace terminal's or script's shaped
 * like them (task VM-971).
 */
export interface CloneSession {
  id: string;
  project_id: string;
  /** The `vibem.mode` label (a run mode, `terminal` or `script`). */
  mode: string;
  network: Pick<RunStart['network'], 'policy' | 'allow'>;
  provider: RunStart['provider'];
  repos: RunStart['repos'];
  node_env?: RunStart['node_env'];
  resources: Pick<RunStart['resources'], 'mem_limit_mb' | 'cpus' | 'pids'>;
  dns?: RunStart['dns'];
  extra_hosts?: RunStart['extra_hosts'];
}

export interface CloneStepRequest {
  run: CloneSession;
  /** The prepared session with its clone plan. */
  ws: PreparedWorkspace;
  secrets: Readonly<Record<string, string>>;
  image: string;
  /** `host:ip` of the master's read proxy name (VM-580), as for the run's container. */
  extraHost?: string;
  signal: AbortSignal;
  /** Set by the runner (VM-1569): the stall snapshot the node's watchdog takes before it stops a stalled step. */
  probe?: CloneProbe;
}

/**
 * The clone step script on this node for host runs (task VM-952): the run image's copy is not on the host. The node's
 * build ships a copy beside its code (`dist/vibem-clone.mjs`, task VM-972), so installs without the source tree — the
 * vibemachine image's `/app/master` deploy and the native bundle built from it — have it; a source checkout (vitest on
 * `src/`) falls back to `images/vibemachine-run/vibem-clone.mjs`, the one source file. Undefined when neither exists.
 */
export function hostCloneScript(moduleUrl: string = import.meta.url): string | undefined {
  for (const rel of [`./${CLONE_SCRIPT_NAME}`, `../../../images/vibemachine-run/${CLONE_SCRIPT_NAME}`]) {
    const path = fileURLToPath(new URL(rel, moduleUrl));
    if (existsSync(path)) return path;
  }
  return undefined;
}

/** File name of the clone step script (images/vibemachine-run, copied into the node's `dist/` by its build). */
export const CLONE_SCRIPT_NAME = 'vibem-clone.mjs';

/** A workspace terminal's checkout + container (task 481). */
export interface WorkspaceShellSpec {
  id: string;
  project_id: string;
  project_slug: string;
  branch: string;
  repos: RunStart['repos'];
  memory_mb: number;
  /** The project's network policy (task 491); absent: the project network (`full`). */
  network?: TerminalNetwork;
  /** A node-login account to lock and mount (task 496). */
  account?: { id: string; name?: string | undefined; provider: RunStart['provider']; node_login: boolean };
  /** The owner opens it as root (task 533): Docker's default capabilities, so apt/su work in the root shell. */
  root?: boolean;
  /** The node's mounts and plain env of scope mode `terminal` (task VM-222), as on `run.start`. */
  node_mounts?: RunStart['node_mounts'];
  node_env?: RunStart['node_env'];
}

/** Network of a terminal's container (task 491): the project's policy like its runs. */
export interface TerminalNetwork {
  policy: RunStart['network']['policy'];
  allow: readonly string[];
  provider: RunStart['provider'];
}

/**
 * What a node keeps of a run that went idle in its kept session dir (a takeover or an idle interactive session): what
 * a session shell needs to start a container on the same worktree (task 490).
 */
interface KeptSession {
  projectId: string;
  projectSlug: string;
  provider: RunStart['provider'];
  network: RunStart['network'];
  memoryMb: number;
  dir: string;
  user: string;
  mounts: PreparedWorkspace['mounts'];
  env: Record<string, string>;
  /** The run's repos (releasing the session dir, task 493). */
  repos: RunStart['repos'];
  /** Its last push failed for `ended.repos` (VM-2869): what a salvage needs once the run ends while idle. */
  unsaved?: RunState;
}

/** An idle run's kept session on disk (task VM-288): `<runStateDir>/kept/<id>.json`, never secrets. */
interface KeptState {
  id: string;
  /** When the run went idle (ISO). */
  at: string;
  kept: KeptSession;
}

const KEPT_SESSION_TTL_MS = 14 * 24 * 3600_000;

export interface WorkspaceShellEnd {
  /** The terminal branch, and a `strayBranch` for commits made outside it (VM-2891; the master does not merge those). */
  pushed: { repo: string; branch: string; commits: number }[];
  errors: string[];
  /** Not over: the commit or a push failed, the checkout is kept for another try (VM-2274, VM-2300). */
  kept?: boolean;
}

export interface WorkspaceShell {
  /** Container name to exec the shell in. */
  container: string;
  /** Session user (`uid:gid`) the shell runs as. */
  user: string;
  /** Workspace directory (the shell starts there). */
  dir: string;
  /** Extra env of the shell's exec only (project secrets, task 494): never in the container config. */
  env?: Record<string, string>;
  /** Pushes the branch where it got commits, stops the container and removes the checkout (once). */
  close(): Promise<WorkspaceShellEnd>;
}

const AUTOCOMMIT_TIMEOUT_MS = 60_000;

/** A workspace terminal's bookkeeping on the node (task 498): no secrets, only what a commit + push needs. */
interface TerminalState {
  spec: WorkspaceShellSpec;
  ws: PreparedWorkspace;
  /** When its salvage first failed (VM-2274): the checkout is kept for {@link SALVAGE_KEEP_MS} from then. */
  salvage_failed_at?: string;
}

/** A live run's bookkeeping on the node (task VM-155): no secrets, only what a WIP commit + push of its branch needs. */
interface RunState {
  run: Pick<RunStart, 'id' | 'project_id' | 'project_slug' | 'branch' | 'repos' | 'git_identity'> & {
    memory_mb: number;
    /** Whether it is a host run (VM-2494); state files of older nodes do not say. */
    host?: boolean;
  } & Partial<Pick<RunStart, 'provider' | 'network' | 'as_root'>>;
  ws: PreparedWorkspace;
  /** Set while the run's Docker container runs and could be re-adopted by a later node process (VM-1661). */
  adopt?: AdoptState;
  /**
   * The run ended here, or went idle (VM-2869), with work that is not pushed (VM-2283). `wip`: uncommitted changes are
   * saved too (the end did not go its normal way); `repos`: only these are left to push.
   */
  ended?: { wip: boolean; repos?: string[] };
}

/**
 * What a later node process needs to re-adopt a running Docker run (VM-1661): the container, the run's start message
 * without prompt and attachments, how many output lines the session's transcript already has and what they told
 * (result, limit, error, the provider session). No secrets: the master hands the env again (`secrets.request.adopt`).
 */
export interface AdoptState {
  container: string;
  run: RunStart;
  /** When the session's container started (ms): the time limit keeps counting from here. */
  startedAt: number;
  /** Output lines consumed (sent to the transcript spool); a re-adopting process skips them in the container log. */
  lines: number;
  tally: Tally;
  threadId?: string;
  /**
   * Results seen, messages written and whether the session had live input: an adopted one takes input again through
   * its stdin relay (`stdinDir`, VM-1673), else it continues with stdin closed.
   */
  results: number;
  written?: number;
  stdinOpen: boolean;
  /** The session's stdin relay dir on this node (VM-1673; Docker runs; host units keep theirs in the unit's dir). */
  stdinDir?: string;
  /** A host run (VM-1673): its systemd unit is re-adopted through the host runtime; the shell of its terminals. */
  host?: { user: string; cwd: string };
  /** Where the consumed output ends in the runtime's terms ({@link RuntimeHandle.cursor}), instead of `lines`. */
  cursor?: string;
  /** The account login lease (`accounts/<key>/`) and the Codex home of the session. */
  leaseKey?: string;
  codexHome?: string;
  /** A time limit changed by `run.control` (task 184); undefined = the run's own. */
  maxRunMinutes?: number | null;
  warnSent?: boolean;
  /** What the session waits for between its turns (VM-2287); absent in a record of an older node. */
  waits?: AdoptWaits;
  /** The owner's pause and changed limits (`run.control`, VM-2287) and those of the load shedder (VM-1048). */
  control?: Pick<RunControlState, 'paused_at' | 'cpus' | 'memory_mb'>;
  shed?: { from: number; to: number };
  /** Docker-in-run: the proxy a re-adopting process starts again on the same socket path. */
  docker?: AdoptDocker;
  /** The run was stopped while the node process that was taking it over stopped too (VM-2284); `keep`: a takeover. */
  stop?: { reason: string; keep?: boolean };
  savedAt: string;
}

/** The part of a session's live input a later node process cannot learn from its further output (VM-2287). */
interface AdoptWaits {
  /** Background jobs still running by their starting call's id, the planned wake-up (ms) and what bounds the hold. */
  jobs: [id: string, job: { taskId?: string; command?: string; agent?: boolean; watch?: boolean }][];
  wakeAt?: number;
  agentEndedAt?: number;
  summarized?: boolean;
  /** Its stdin was closed after a result. */
  closed?: boolean;
  /** Every message was answered, but it was in a turn it started itself (a wake-up, a job's notification). */
  turn?: boolean;
}

/** A run's Docker socket proxy settings (task 97), kept for re-adoption (VM-1661). */
export interface AdoptDocker {
  socketPath: string;
  network: string;
  restricted: boolean;
  memLimitMb: number;
  maxPids?: number;
  /** Tags the run created through the proxy so far (VM-884: untagged at run end). */
  tags?: string[];
  /** Unlabelled images its builds made or used (VM-3077: removed at run end). */
  builds?: { id: string; built: boolean }[];
}

/** How often a running run's adoption state is written (VM-1661): at most this much output repeats after a crash. */
export const ADOPT_SAVE_MS = 2_000;

/** Bookkeeping of a run that could be re-adopted: the state and a dirty flag the save timer writes. */
/** A run this process re-adopts (VM-1661): its saved state, checkout and the env the master handed again. */
interface Adoption {
  state: AdoptState;
  ws: PreparedWorkspace;
  secrets: Record<string, string>;
}

interface AdoptTracker {
  state: AdoptState;
  ws: PreparedWorkspace;
  dirty: boolean;
  timer?: NodeJS.Timeout;
  /** The writes in order (the last one wins); the final drop waits for it. */
  chain: Promise<void>;
}

/** Subject of the WIP commit of a run salvaged after a node restart (task VM-155), followed by the run id. */
export const LOST_RUN_WIP_SUBJECT = 'WIP from lost run';

/** What a salvaged workspace terminal pushed (task 498), reported like one that ended on its own. */
export interface SalvagedTerminal extends WorkspaceShellEnd {
  id: string;
  project_id: string;
}

/** A runtime that does not answer at the node's start (VM-2494) is asked every 5 s for 10 min: Docker Desktop is slow. */
const CLEAN_UP_RETRY = { every: 5_000, tries: 120 };

/** One runtime's part of the clean-up at start (VM-2494). */
interface CleanUpPart {
  runtime: Runtime;
  host: boolean;
  /** It answered: its orphans are gone and `running` is known. */
  done: boolean;
  /** Runs with a running session there; null when it could not be listed. */
  running: string[] | null;
  error?: string;
}

/** What the previous node process left (VM-2494), until every runtime answered or the tries ended. */
interface StartCleanUp {
  /** When it began (ms): sessions started later belong to this process. */
  since: number;
  tries: number;
  parts: CleanUpPart[];
  /** Its open workspace terminals (task 498): their work is committed and pushed. */
  terminals: TerminalState[];
  /** Runs with a state file nobody has looked at yet. */
  runs: Set<string>;
}

/** How long a terminal whose salvage fails is kept (VM-2274), as long as the master lets a lost run be salvaged. */
const SALVAGE_KEEP_MS = 7 * 24 * 60 * 60_000;
/** When a kept terminal is tried again: soon after its first failure (its container may have died), then hourly. */
const KEPT_TERMINAL_RETRY_MS = [60_000, 3600_000] as const;
/** git's or the git proxy's refusal of a push that would drop commits the remote branch has. */
const NON_FAST_FORWARD = /non-fast-forward|\(fetch first\)/;
const TERMINAL_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
/** Push attempts of a salvaged terminal while the master is unreachable. */
const SALVAGE_RETRY_MS = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000];

/** Resolves true after `ms`, false at once when `signal` aborts. */
function abortableDelay(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * The auto-commit script (task 439), run in the container: nothing to commit → `VIBEM_AUTOCOMMIT none`, else
 * `VIBEM_AUTOCOMMIT <sha>`; failures print `VIBEM_AUTOCOMMIT error <git output>`. The message lists up to 20 changed
 * paths. Args: `$1` dir, `$2` subject, then pathspec excludes.
 */
const AUTOCOMMIT_SCRIPT = `cd "$1" 2>/dev/null || { echo "VIBEM_AUTOCOMMIT error no workspace"; exit 0; }
prefix="$2"; n="$3"; name="$4"; email="$5"; shift 5
g() { git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c commit.gpgsign=false "$@"; }
# The number continues the branch's own auto-commits: a resumed session's counter starts at 1 again.
last=$(g log --format=%s -n 500 2>/dev/null | sed -n "s/^$prefix \\([0-9][0-9]*\\)$/\\1/p" | head -n 1)
if [ -n "$last" ] && [ "$last" -ge "$n" ] 2>/dev/null; then n=$((last + 1)); fi
subject="$prefix $n"
out=$(g add -A -- . "$@" 2>&1) || { echo "VIBEM_AUTOCOMMIT error $out" | head -c 600; exit 0; }
if g diff --cached --quiet 2>/dev/null; then echo "VIBEM_AUTOCOMMIT none"; exit 0; fi
files=$(g diff --cached --name-only | head -n 20)
out=$(g -c user.name="$name" -c user.email="$email" commit --quiet --no-verify -m "$subject" -m "$files" 2>&1) || { echo "VIBEM_AUTOCOMMIT error $out" | head -c 600; exit 0; }
echo "VIBEM_AUTOCOMMIT $(g rev-parse HEAD)"`;

/**
 * Removes the locks a killed git left on what the auto-commit writes: the index, HEAD and the current branch
 * (VM-2256). Only for a checkout no process uses any more.
 */
const STALE_LOCKS_SCRIPT = `(cd "$1" 2>/dev/null || exit 0
for ref in index HEAD "$(git symbolic-ref -q HEAD)"; do
  [ -n "$ref" ] && lock=$(git rev-parse --git-path "$ref.lock" 2>/dev/null) && rm -f -- "$lock"
done) >/dev/null 2>&1
`;

/** Subject of a workshop chat's per-turn auto-commit (task 439), numbered per branch. */
const WORKSHOP_TURN_SUBJECT = 'Workshop chat turn';

/**
 * Whether a run that ended `outcome` keeps its session for a resume after a usage limit (VM-1677): a work run the
 * master asked it of (`limit_keep`), limited by the provider — not stopped, not interactive (those go idle anyway),
 * not a host run (its worktree is the node user's) — with a provider session id, that worked at least `after_s` or is
 * itself a resume (a session that hit the limit again keeps what it has).
 */
export function keepOnLimit(
  run: Pick<RunStart, 'limit_keep' | 'interactive'> & Partial<Pick<RunStart, 'resume_session'>>,
  outcome: NodeRunExitMessage['outcome'],
  state: { stopped: boolean; sessionId: string | undefined; workedMs: number; host: boolean },
): boolean {
  if (!run.limit_keep || run.interactive || outcome !== 'limited' || state.stopped || state.host) return false;
  if (!state.sessionId) return false;
  return !!run.resume_session || state.workedMs >= run.limit_keep.after_s * 1000;
}

/** "30 min" / "3 s": how long an interactive session waited before it went idle. */
export function idleText(ms: number): string {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.max(1, Math.round(ms / 1000))} s`;
}

/** argv of the auto-commit in the container (exported for tests). */
export function autoCommitArgv(
  dir: string,
  prefix: string,
  turn: number,
  excludes: readonly string[],
  identity: GitIdentity = NODE_DEFAULT_GIT_IDENTITY,
  /** Remove stale git locks first (VM-2256); only when no other process uses the checkout. */
  staleLocks = false,
): string[] {
  // The identity goes in as arguments (VM-1337): never through the shell's parser.
  const who = [identity.name, identity.email];
  const script = staleLocks ? STALE_LOCKS_SCRIPT + AUTOCOMMIT_SCRIPT : AUTOCOMMIT_SCRIPT;
  return ['sh', '-c', script, 'vibem-autocommit', dir, prefix, String(turn), ...who, ...excludes];
}

function tallyEvent(t: Tally, ev: AgentEvent): void {
  if (ev.kind === 'result') {
    t.result = ev.ok;
    t.working = false;
    if (ev.ok) {
      t.interrupted = false;
      delete t.limit;
    }
  } else if (ev.kind === 'text' || ev.kind === 'tool') t.working = true;
  else if (ev.kind === 'limit') t.limit = ev.message;
  else if (ev.kind === 'error') {
    t.error = ev.message;
    if (ev.reason === 'auth') t.auth = true;
    if (ev.reason === 'interrupted') t.interrupted = true;
  }
}

const SIGNAL_NAMES: Record<number, string> = {
  1: 'SIGHUP',
  2: 'SIGINT',
  3: 'SIGQUIT',
  4: 'SIGILL',
  5: 'SIGTRAP',
  6: 'SIGABRT',
  7: 'SIGBUS',
  8: 'SIGFPE',
  9: 'SIGKILL',
  11: 'SIGSEGV',
  13: 'SIGPIPE',
  15: 'SIGTERM',
};

/** The last few lines of a crash's stderr for its reason (VM-758): at most 5 lines, 600 chars, `⏎`-joined. */
export function stderrForReason(tail: string | undefined): string {
  if (!tail) return '';
  const lines = tail
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-5);
  const text = lines.join(' ⏎ ');
  return text.length > 600 ? `…${text.slice(-599)}` : text;
}

/** The session died on a signal, or nobody knows how, before the agent gave its final result (VM-2285). */
function diedWithoutResult(exit: Pick<RuntimeExit, 'exitCode'>, t: Tally): boolean {
  return (exit.exitCode === null || exit.exitCode > 128) && (t.result === undefined || t.working === true) && !t.limit;
}

/** Exit codes of a session killed from outside: SIGKILL, SIGTERM and Docker's 255 for a container a power cut ended. */
const OUTSIDE_EXITS: ReadonlySet<number | null> = new Set([null, 137, 143, 255]);

/**
 * Whether a session that nobody stopped was cut off (VM-2285): its machine or Docker went down, or it was killed from
 * outside. A work run only before its agent's final result; an interactive one has a result per turn and never ends.
 */
export function cutOff(
  exit: Pick<RuntimeExit, 'exitCode' | 'oom'> & Partial<Pick<RuntimeExit, 'pids'>>,
  t: Tally,
  interactive: boolean,
): boolean {
  if (!OUTSIDE_EXITS.has(exit.exitCode) || exit.oom || exit.pids?.refused || t.limit || t.auth) return false;
  return interactive || diedWithoutResult(exit, t);
}

/** The run's outcome from the container exit and what the adapter saw. */
export function outcomeOf(
  exit: Pick<RuntimeExit, 'exitCode' | 'killed' | 'oom' | 'pids' | 'stderrTail'>,
  t: Tally,
  stopReason: string | undefined,
): Omit<NodeRunExitMessage, 'type' | 'run_id' | 'at'> {
  const base = { exit_code: exit.exitCode, oom: exit.oom === true, killed: exit.killed };
  if (stopReason) return { ...base, outcome: 'stopped', reason: stopReason };
  if (t.limit) return { ...base, outcome: 'limited', reason: t.limit.slice(0, 2000) };
  // An OOM kill seen during the run (the `oom` event or the entrypoint's marker count any process of the container)
  // fails the run only when the agent did not finish: a build or test child killed for memory while the agent went on
  // and exited 0 with an ok result is a note on a succeeded run, whose work is merged (task VM-313).
  if (exit.exitCode === 0 && t.result !== false) {
    return { ...base, outcome: 'succeeded', reason: exit.oom ? OOM_CHILD_NOTE : 'agent finished' };
  }
  if (exit.oom) return { ...base, outcome: 'failed', reason: 'oom: the run exceeded its memory limit' };
  // Died on a signal the node did not send (VM-758): its name and the command's last stderr lines.
  const crashed = exit.exitCode !== null && exit.exitCode > 128 && !exit.killed;
  const signal = crashed ? SIGNAL_NAMES[exit.exitCode! - 128] : undefined;
  const why =
    t.error ??
    (t.result === false
      ? 'the agent reported a failed result'
      : exit.exitCode === null
        ? 'the session was cut off: it left no exit code'
        : `exit code ${exit.exitCode}${signal ? ` (${signal})` : ''}`);
  // The pids limit refused a process or thread (VM-758): Node and other runtimes abort when they cannot start a
  // thread, so the limit is the likely cause, named with its config key.
  const pids = exit.pids && exit.pids.refused > 0 ? exit.pids : undefined;
  const pidsWhy = pids
    ? `pids limit hit: the run reached its limit of ${pids.limit ?? '?'} processes/threads ` +
      `(${pids.refused} refused) — raise resources.limits.pids; `
    : '';
  const stderr = crashed ? stderrForReason(exit.stderrTail) : '';
  return {
    ...base,
    outcome: 'failed',
    reason: `${pidsWhy}${t.auth ? 'login failed: ' : ''}${why}${stderr ? `; last stderr: ${stderr}` : ''}`.slice(
      0,
      2000,
    ),
  };
}

/**
 * The node's own git credentials from the session env (task 269): the push token `VIBEM_GIT_PUSH_TOKEN` when the
 * master sent one (task 238), else the read-only `VIBEM_GIT_TOKEN`.
 */
export function gitCredentials(env: Readonly<Record<string, string>>): GitCredentials | undefined {
  const { VIBEM_GIT_USER: username, VIBEM_GIT_ORIGIN: origin } = env;
  const token = env.VIBEM_GIT_PUSH_TOKEN || env.VIBEM_GIT_TOKEN;
  return username && token && origin ? { username, token, origin } : undefined;
}

/** Session env without what only the node may hold: the push token never enters the container (task 238). */
/**
 * `env` (stored by the runtime) and `secretEnv` (task 252: never stored) of a session with the layering of before:
 * secrets override `below` and are overridden by `above`.
 */
export function splitSecretEnv(
  below: Readonly<Record<string, string>>,
  secrets: Readonly<Record<string, string>>,
  above: Readonly<Record<string, string>>,
): { env: Record<string, string>; secretEnv?: Record<string, string> } {
  const secretEnv = Object.fromEntries(Object.entries(secrets).filter(([k]) => !(k in above)));
  const env = Object.fromEntries(Object.entries({ ...below, ...above }).filter(([k]) => !(k in secretEnv)));
  return Object.keys(secretEnv).length ? { env, secretEnv } : { env };
}

export function containerSecrets(env: Readonly<Record<string, string>>): Record<string, string> {
  const {
    VIBEM_GIT_PUSH_TOKEN: _push,
    [REMOTE_CREDS_ENV]: _remotes,
    [NODE_PROXY_TOKEN_ENV]: _nodeToken,
    [NODE_PROXY_ENV]: _nodeProxy,
    [NODE_PROXY_REPOS_ENV]: _nodeProxyRepos,
    [REGISTRY_AUTH_ENV]: _registry,
    ...rest
  } = env;
  return Object.fromEntries(Object.entries(rest).filter(([k]) => !LEGACY_SSH_ENV.includes(k)));
}

/**
 * What a deploy container learns about the project's registry (task VM-208): the host and the image prefix
 * (`<registry>/<namespace>/<project>-`), never the credential — the deploy-target Docker socket logs pushes and pulls
 * of those images in on the node.
 */
export function registryContainerEnv(env: Readonly<Record<string, string>>): Record<string, string> {
  const access = registryAccessOf(env);
  return access ? { VIBEM_REGISTRY: access.registry, VIBEM_IMAGE_PREFIX: access.prefix } : {};
}

/** Set (`1`) by a master whose git proxy serves SSH remotes (task VM-960); not a secret. */
export const READ_PROXY_SSH_ENV = 'VIBEM_GIT_READ_PROXY_SSH';

/**
 * The node's own token for the master's git proxy and the proxy's path (task VM-963): node-only, never in the
 * container. The node fetches and pushes SSH repos through the proxy with it (the deploy key stays on the master).
 */
export const NODE_PROXY_TOKEN_ENV = 'VIBEM_GIT_NODE_PROXY_TOKEN';
export const NODE_PROXY_ENV = 'VIBEM_GIT_NODE_PROXY';
/** The http(s) repos the node reaches through the proxy too (VM-1355: the provider's credential expires). */
export const NODE_PROXY_REPOS_ENV = 'VIBEM_GIT_NODE_PROXY_REPOS';
/** What masters before VM-963 sent (the deploy key and host keys): still kept out of containers. */
const LEGACY_SSH_ENV = ['VIBEM_GIT_SSH_KEY', 'VIBEM_GIT_KNOWN_HOSTS'];

/**
 * The master's read-only git proxy for the run (tasks VM-237, VM-804): the master sends its path with a proxy read
 * token ({@link readProxyPath}); the run reaches it under the node's master URL, like the API. Undefined without one.
 */
export function readProxyUrl(masterUrl: string, env: Readonly<Record<string, string>>): string | undefined {
  const path = readProxyPath(env);
  if (!path) return undefined;
  try {
    const base = new URL(masterUrl);
    if (base.protocol !== 'http:' && base.protocol !== 'https:') return undefined;
    return `${base.origin}${base.pathname.replace(/\/+$/, '')}${path}`;
  } catch {
    return undefined;
  }
}

/**
 * The read proxy's path from the session env: `VIBEM_GIT_READ_PROXY` with `VIBEM_GIT_READ_TOKEN` (every run type,
 * VM-804), else the older pair `VIBEM_GIT_PROXY` + `VIBEM_GIT_TOKEN` (VM-237). Undefined without one.
 */
export function readProxyPath(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const path = env.VIBEM_GIT_READ_TOKEN
    ? (env.VIBEM_GIT_READ_PROXY ?? env.VIBEM_GIT_PROXY)
    : env.VIBEM_GIT_TOKEN
      ? env.VIBEM_GIT_PROXY
      : undefined;
  return path && /^\/[A-Za-z0-9/_-]*$/.test(path) ? path : undefined;
}

/** Session env variable with the credentials of generic remotes (task 332): node-only, never in the container. */
export const REMOTE_CREDS_ENV = 'VIBEM_GIT_REMOTE_CREDS';

/**
 * Per-repo credentials of generic remotes from the session env (task 332): JSON `[{repo, remote, username,
 * password}]`, each scoped to its remote's origin. Entries for non-http(s) remotes or malformed ones are skipped.
 */
export function remoteCredentials(
  env: Readonly<Record<string, string>>,
  log?: (msg: string) => void,
): Record<string, GitCredentials> {
  const raw = env[REMOTE_CREDS_ENV];
  if (!raw) return {};
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    log?.(`${REMOTE_CREDS_ENV} is not JSON; ignored`);
    return {};
  }
  const out: Record<string, GitCredentials> = {};
  for (const c of Array.isArray(list) ? (list as Record<string, unknown>[]) : []) {
    const { repo, remote, username, password } = c ?? {};
    if (typeof repo !== 'string' || typeof remote !== 'string' || typeof password !== 'string') continue;
    let origin: string;
    try {
      const url = new URL(remote);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
      origin = url.origin;
    } catch {
      continue;
    }
    out[repo] = { username: typeof username === 'string' && username ? username : 'git', token: password, origin };
  }
  return out;
}

/** Package names of the provider CLIs in the run image's `io.vibemachine.versions` label (`name=version …`). */
const IMAGE_CLI_PACKAGES: Readonly<Record<string, string>> = { claude: 'claude-code', codex: 'codex' };

/** The provider CLI version the run image declares, or null. */
export function imageCliVersion(labels: Readonly<Record<string, string>>, provider: string): string | null {
  const pkg = IMAGE_CLI_PACKAGES[provider];
  const versions = labels['io.vibemachine.versions'];
  if (!pkg || !versions) return null;
  for (const pair of versions.split(/\s+/)) {
    const eq = pair.indexOf('=');
    if (eq > 0 && pair.slice(0, eq) === pkg && pair.slice(eq + 1)) return pair.slice(eq + 1);
  }
  return null;
}

/** The owner event text of a control action (task 316). */
function describeControl(a: RunControlAction): string {
  switch (a.action) {
    case 'pause':
      return 'paused the run';
    case 'resume':
      return 'resumed the run';
    case 'kill':
      return `sent ${a.signal ?? 'TERM'} to ${a.group ? 'process group' : 'process'} ${a.pid}`;
    case 'stop_container':
      return `stopped child container ${a.container}`;
    case 'limits':
      return `changed limits: ${[
        a.cpus !== undefined ? `${a.cpus} CPUs` : null,
        a.memory_mb !== undefined ? `${a.memory_mb} MB` : null,
      ]
        .filter(Boolean)
        .join(', ')}`;
    case 'time_limit':
      return `set the time limit to ${a.max_run_minutes} min`;
    case 'sleep':
      return 'put the session to sleep (after its current turn); the next message wakes it';
  }
}

/** The last `maxBytes` of a line stream (whole lines; task 356). */
export class OutputTail {
  private readonly lines: string[] = [];
  private bytes = 0;
  truncated = false;

  constructor(private readonly maxBytes: number) {}

  push(line: string): void {
    const cut = line.length > this.maxBytes ? line.slice(-this.maxBytes) : line;
    this.lines.push(cut);
    this.bytes += Buffer.byteLength(cut) + 1;
    while (this.bytes > this.maxBytes && this.lines.length > 1) {
      this.bytes -= Buffer.byteLength(this.lines.shift()!) + 1;
      this.truncated = true;
    }
    if (cut !== line) this.truncated = true;
  }

  text(): string {
    return this.lines.join('\n');
  }
}

/** The run's GPUs for the runtime's passthrough (task VM-272): its `kind: gpu` devices that carry vendor facts. */
export function runGpus(devices: NodeRunStartMessage['run']['devices']): RuntimeGpu[] {
  return (devices ?? []).flatMap((d) =>
    d.kind === 'gpu' && d.gpu ? [{ vendor: d.gpu.vendor, index: d.gpu.index, path: d.path }] : [],
  );
}

/**
 * `VIBEM_DEVICES` (task 519): the host devices of the run as `label=path:protect` lines, so the agent knows what it may
 * use (and that `no-format` devices must not be formatted or partitioned).
 */
export function deviceEnv(devices: NodeRunStartMessage['run']['devices']): Record<string, string> {
  if (!devices?.length) return {};
  return { VIBEM_DEVICES: devices.map((d) => `${d.label || d.kind}=${d.path}:${d.protect}`).join('\n') };
}

/** Longest unix socket path (`sun_path` is 108 bytes with the terminating NUL). */
const UNIX_SOCKET_MAX = 107;

/** Where a Docker-in-run session finds its proxy socket's directory (VM-1661; `DOCKER_HOST` points into it). */
export const RUN_DOCKER_DIR = '/run/vibem-docker';

/** Where a run container sees its stdin relay dir (VM-1673). */
export const RUN_STDIN_DIR = '/run/vibem-io';

/**
 * Host path of a run's Docker-in-run socket (task VM-109): the session dir when its path fits a unix socket, else
 * `<data dir>/sock/<run>.sock` — deep data dirs (e.g. `~/.local/share/vibemachine/node-prod/workspaces/<project>/
 * sessions/<run>`) are past the limit, which used to skip Docker-in-run without the run noticing. Undefined when
 * neither fits. `ownDir` (a run's socket, VM-1661): `<data dir>/sock/<run>/docker.sock`, a directory of its own.
 */
export function runDockerSocketPath(
  sessionSocket: string,
  sockDir: string | undefined,
  runId: string,
  ownDir = false,
): string | undefined {
  const fallback = sockDir ? [ownDir ? join(sockDir, runId, 'docker.sock') : join(sockDir, `${runId}.sock`)] : [];
  const candidates = [sessionSocket, ...fallback];
  return candidates.find((p) => Buffer.byteLength(p) <= UNIX_SOCKET_MAX);
}

/** Steer refusal when an interactive session went idle (VM-213: says what the run does now). */
const FINISHED =
  'the session finished its last turn and the run is ending (post-run: commit, push, merge); add a task or steer the next run';

/** Steer refusal once post-run started (VM-527): code `post_run`, the master answers 409 with that reason. */
function postRunError(): Error {
  return Object.assign(
    new Error(
      'the session ended and post-run started (commit, push, merge); the message cannot reach this run — add a task or steer the next run',
    ),
    { code: 'post_run' },
  );
}

/** Added to a queued steer in the transcript (VM-527). */
const QUEUED_NOTE = '(queued: the session takes no live input right now; delivered as its next input when it resumes)';

/** A run resumes its session for queued steer messages at most this often (VM-527). */
export const MAX_STEER_CONTINUATIONS = 10;

/** A session ended mid tool use resumes at most this often per run (VM-1774). */
export const MAX_INTERRUPT_RESUMES = 2;

/** The first input of a session resumed after it ended mid tool use (VM-1774). */
export const INTERRUPTED_NOTE =
  '[VibeMachine] Your session was interrupted in the middle of a tool call (the process ended before it finished) ' +
  'and has been resumed in the same workspace. The interrupted step may not have completed: check its effect ' +
  '(git status, files, background jobs) before you rely on it, then continue the task where you left off.';

/** Slack after a scheduled wake-up before a holding session's stdin closes (VM-213). */
export const WAKE_SLACK_MS = 5 * 60_000;

/** An interactive session past its idle time stays awake this long at most for its background jobs (VM-958). */
export const SESSION_JOB_HOLD_MS = 2 * 3_600_000;
/** How often a session kept awake for background jobs checks whether they ended (VM-958). */
export const SESSION_JOB_RECHECK_MS = 60_000;

/** `2 background jobs running (pnpm build and 1 more)` (VM-958). */
function jobsText(input: NonNullable<ActiveRun['input']>): string {
  const [first] = [...input.jobs.values()];
  const what = first?.command ? first.command.replace(/\s+/g, ' ').slice(0, 120) : null;
  const n = input.jobs.size;
  const more = what && n > 1 ? ` and ${n - 1} more` : '';
  return `${n} background job${n === 1 ? '' : 's'} running${what ? ` (${what}${more})` : ''}`;
}

/**
 * Worker counts for the tools in a run from its CPU limit (VM-1030/VM-1041): test runners and builds otherwise size
 * their pools to the host's cores, so a few runs on one node start dozens of workers. Whole CPUs, at least 1. The
 * lowest env layer: node, project and session env override every key. `VIBEM_RUN_CPUS` is the limit itself (this
 * repo's scripts/test-workers.mjs caps at it).
 */
export function workerEnv(cpus: number): Record<string, string> {
  if (!Number.isFinite(cpus) || cpus <= 0) return {};
  const n = String(Math.max(1, Math.floor(cpus)));
  return {
    VIBEM_RUN_CPUS: n,
    VITEST_MAX_WORKERS: n,
    VITEST_MAX_THREADS: n,
    VITEST_MIN_THREADS: '1',
    PLAYWRIGHT_WORKERS: n,
    MAKEFLAGS: `-j${n}`,
    CARGO_BUILD_JOBS: n,
  };
}

/** Default longest hold for a still-running background job after a work run's result (VM-338). */
export const DEFAULT_BACKGROUND_HOLD_MS = 10 * 60_000;
/** Default time a finished work session may outlive its closed stdin before it is stopped (VM-966). */
export const DEFAULT_LEFTOVER_GRACE_MS = 5 * 60_000;
/** A finished session still alive this long after its stdin closed is reported as waiting for leftovers (VM-966). */
export const LEFTOVER_NOTICE_MS = 30_000;

/** `2 leftover background commands` / `the session to exit` (VM-966). */
function leftoverText(commands: readonly string[]): string {
  if (commands.length === 0) return 'the session to exit';
  const n = commands.length;
  return `${n} leftover background command${n === 1 ? '' : 's'} (${commands[0]!.slice(0, 120)}${n > 1 ? ` and ${n - 1} more` : ''})`;
}

/** How often a hold looks at what its jobs do (VM-3090). */
const JOB_SAMPLE_MS = 60_000;

const jobName = (id: string, job: { taskId?: string; command?: string }) =>
  oneLine(job.command ?? `background job ${job.taskId ?? id}`).slice(0, 200);

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
/** Quotes, escapes and spacing differ between a command and the shell that runs it (`bash -c … eval '…'`). */
const squash = (s: string) => s.replace(/['"\\\s]+/g, '');

/**
 * Whether process command line `cmd` runs shell command `command` (VM-966): Claude runs a Bash call as `bash -c` with
 * the command inside (quoted again), so the start of the command, without quotes, escapes and spaces, must appear.
 */
export function commandRuns(cmd: string, command: string): boolean {
  const want = squash(command).slice(0, 60);
  return want.length > 0 && squash(cmd).includes(want);
}

/** `vibem summary` in a shell command: the agent wrote its run summary (VM-338). */
function holdText(ms: number): string {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.max(1, Math.round(ms / 1000))} s`;
}

const SUMMARY_CALL = /(?:^|[\s;&|(`$])vibem\s+summary\b/;

/**
 * Notes pending wake-ups and background jobs from the session's events (VM-213, VM-338): `wakeup_scheduled` sets or
 * clears the wake-up; `background_task` adds a job when it starts and removes it once it completed, failed or was killed;
 * a `KillShell`/`TaskStop`/`KillBash` call removes the job it names; a `vibem summary` call marks the run summarized.
 */
function noteWake(input: NonNullable<ActiveRun['input']>, ev: AgentEvent, now: number): void {
  if (ev.kind === 'wakeup_scheduled') {
    input.wakeAt = ev.delaySeconds === null ? undefined : now + Math.max(0, ev.delaySeconds) * 1000;
  } else if (ev.kind === 'background_task') {
    if (ev.status === 'started' || ev.status === 'running') {
      // A progress notification names the task id only (a Monitor event, VM-387): it updates the job started under
      // its tool-use id instead of adding a second one.
      const known = [...input.jobs.entries()].find(
        ([, j]) => j.taskId !== undefined && (j.taskId === ev.id || j.taskId === ev.taskId),
      )?.[0];
      const key = input.jobs.has(ev.id) ? ev.id : (known ?? ev.id);
      const job = input.jobs.get(key) ?? {};
      if (ev.taskId) job.taskId = ev.taskId;
      if (ev.command) job.command = ev.command;
      // A background subagent (VM-1501): no process of its own to look for, it reports its end.
      if (ev.tool === 'Agent' || ev.tool === 'Task') job.agent = true;
      // A watch (VM-387) reports events; its growing output is not work to wait for (VM-3090).
      if (ev.tool === 'Monitor') job.watch = true;
      input.jobs.set(key, job);
    } else {
      for (const [id, job] of input.jobs) {
        if (id !== ev.id && job.taskId !== ev.id && !(ev.taskId && job.taskId === ev.taskId)) continue;
        if (job.agent) input.agentEndedAt = now;
        input.jobs.delete(id);
      }
    }
  } else if (ev.kind === 'tool') {
    const args = (ev.input ?? {}) as Record<string, unknown>;
    if (ev.name === 'Bash' && typeof args['command'] === 'string' && SUMMARY_CALL.test(args['command'])) {
      input.summarized = true;
    } else if (ev.name === 'KillShell' || ev.name === 'KillBash' || ev.name === 'TaskStop') {
      const target = args['shell_id'] ?? args['task_id'] ?? args['bash_id'] ?? args['id'];
      if (typeof target === 'string') {
        for (const [id, job] of input.jobs) if (id === target || job.taskId === target) input.jobs.delete(id);
      }
    }
  }
}

/**
 * Until when a session that answered every message stays open (VM-213, VM-338): a future wake-up plus slack, a running
 * background job at most `holdMs` from now; ≤ now = nothing pending.
 */
function holdUntil(input: NonNullable<ActiveRun['input']>, now: number): number {
  return Math.max(
    input.wakeAt !== undefined && input.wakeAt > now ? input.wakeAt + WAKE_SLACK_MS : 0,
    input.jobs.size > 0 && input.holdMs > 0 ? now + input.holdMs : 0,
  );
}

/** What the next node process must know about a session's input (VM-2287). */
function adoptWaits(input: NonNullable<ActiveRun['input']>, entry: ActiveRun): AdoptWaits {
  const answered = input.results > 0 && input.results >= input.written;
  // After a result a work session holds or its stdin is closed with the exit timer armed; neither = it works again.
  const turn = !entry.interactive && answered && !(input.open ? input.holding : entry.leftover);
  return {
    jobs: [...input.jobs].map(([id, job]) => [id, { ...job }]),
    ...(input.wakeAt !== undefined ? { wakeAt: input.wakeAt } : {}),
    ...(input.agentEndedAt !== undefined ? { agentEndedAt: input.agentEndedAt } : {}),
    ...(input.summarized ? { summarized: true } : {}),
    ...(input.open ? {} : { closed: true }),
    ...(turn ? { turn: true } : {}),
  };
}

/**
 * The saved waits as live input again (VM-2287). A wake-up that came while no node process ran counts as due now: the
 * turn it started follows in the output still to be read.
 */
function restoredWaits(waits: AdoptWaits | undefined, now: number): Partial<NonNullable<ActiveRun['input']>> {
  if (!waits) return {};
  return {
    jobs: new Map(waits.jobs),
    ...(waits.wakeAt !== undefined ? { wakeAt: Math.max(waits.wakeAt, now + 1) } : {}),
    ...(waits.agentEndedAt !== undefined ? { agentEndedAt: waits.agentEndedAt } : {}),
    ...(waits.summarized ? { summarized: true } : {}),
  };
}

/** The message a graceful stop sends to a waiting session (VM-213). */
/** The time-left warning (task VM-169). */
export function timeLeftMessage(minutes: number): string {
  return (
    `[VibeMachine] ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} left in this run: update the handoffs of your ` +
    'tasks now, start no long steps, finish or hand over.'
  );
}

function wrapUpMessage(reason: string): string {
  return `The run is being stopped (${reason}). Do not wait for scheduled wake-ups or background jobs: commit your work, write the handoffs of your tasks and the run summary now, then end.`;
}

/** What {@link resolveRunImage} needs of the node's Docker (DockerEngine; a fake in unit tests). */
export interface RunImageSource {
  imageExists(ref: string): Promise<boolean>;
  /** Pulls `ref`; `auth` is an `X-Registry-Auth` value. */
  imagePull(ref: string, auth?: string): Promise<void>;
  imageTag(source: string, target: string): Promise<void>;
}

/**
 * The image a Docker run starts on (task VM-298): the master's run image (`run.start.master_image`) when this node has
 * it, pulls it from where it is published (VM-1333) or from the registry (`<registry>/<namespace>/<name>:<tag>`, tagged locally as the master's name), else
 * the node's own image with a warning that names the fix. Without a master image (older masters) or a Docker image
 * source the node's own, as before.
 */
export async function resolveRunImage(input: {
  own: string;
  master?: string;
  access?: RegistryAccess;
  images?: RunImageSource;
  /** This node's architecture (`amd64`, `arm64`): also tries `<tag>-<arch>`. */
  arch?: string;
}): Promise<{ image: string; state: 'ok' | 'warn'; detail: string | null }> {
  const { own, master, access, images } = input;
  if (!master || master === own || !images) return { image: own, state: 'ok', detail: null };
  const why = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 500);
  try {
    if (await images.imageExists(master)) return { image: master, state: 'ok', detail: null };
  } catch (err) {
    return {
      image: own,
      state: 'warn',
      detail: `could not look up the master's run image ${master} (${why(err)}); running this node's ${own}`,
    };
  }
  const failures: string[] = [];
  // A published run image (VM-1333: `ghcr.io/vibemachine-hq/vibemachine-run:<version>`, multi-arch): pulled from where
  // it is published first; the platform registry is the fallback for a node that cannot reach it.
  if (publishedImage(master)) {
    try {
      await images.imagePull(master);
      return { image: master, state: 'ok', detail: `pulled the master's run image ${master}` };
    } catch (err) {
      failures.push(`pulling ${master} failed: ${why(err)}`);
    }
  }
  if (access) {
    // The multi-arch tag first, then this architecture's own (`<tag>-<arch>`: pushed before the manifest exists).
    const multi = registryRunImageRef(access, master);
    const refs = input.arch ? [multi, `${multi}-${input.arch}`] : [multi];
    for (const ref of refs) {
      try {
        await images.imagePull(ref, registryAuthHeader(access));
        await images.imageTag(ref, master);
        return { image: master, state: 'ok', detail: `pulled the master's run image ${master} from ${ref}` };
      } catch (err) {
        failures.push(`pulling ${ref} failed: ${why(err).split(access.password).join('***')}`);
      }
    }
  }
  const reason = failures.length ? failures.join('; ') : 'no container registry is configured';
  return {
    image: own,
    state: 'warn',
    detail:
      `this node has no ${master} (the master's run image) and ${reason}; running this node's ${own} instead — ` +
      'push the run image for this architecture to the registry or build it on this node',
  };
}

/** `p`, or a rejection as soon as `signal` aborts (the result is then ignored). */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error('aborted'));
    if (signal.aborted) abort();
    signal.addEventListener('abort', abort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/**
 * A set of ids read fresh on every lookup (VM-1299): what a long reaping pass keeps must include what became active
 * after it began. Iteration and `size` read the ids at that moment too.
 */
class LiveIds implements ReadonlySet<string> {
  constructor(private readonly ids: () => Iterable<string>) {}
  private now(): Set<string> {
    return new Set(this.ids());
  }
  has(id: string): boolean {
    return this.now().has(id);
  }
  get size(): number {
    return this.now().size;
  }
  forEach(fn: (value: string, key: string, set: ReadonlySet<string>) => void, thisArg?: unknown): void {
    for (const id of this.now()) fn.call(thisArg, id, id, this);
  }
  entries(): SetIterator<[string, string]> {
    return this.now().entries();
  }
  keys(): SetIterator<string> {
    return this.now().keys();
  }
  values(): SetIterator<string> {
    return this.now().values();
  }
  [Symbol.iterator](): SetIterator<string> {
    return this.now()[Symbol.iterator]();
  }
}
