/**
 * The capabilities a node agent offers the master beyond heartbeats: inventory, Docker actions, the tunnel to run
 * ports and account wipes (tasks 158, 180, 214, 233). `vibem-node run` and the in-process node of a `master+node`
 * master both build their agent from {@link nodeCapabilities}, so a new capability cannot be wired into one and missed
 * in the other (task 254).
 */
import { dockerCliRegistry, runRegistryTest } from './registry-test.js';
import { registryTrust } from './registry-trust.js';
import { RunImageState } from './run-image-state.js';
import { HostSetups } from './host/setup.js';
import { join } from 'node:path';
import { BrowserManager } from './browsers.js';
import { homedir, hostname } from 'node:os';
import { existsSync, readFileSync } from 'node:fs';
import { startHostPty } from './host-pty.js';
import { TerminalManager } from './terminals.js';
import { ClaudeCodeAdapter, CodexAdapter } from '@vibem/agent-adapters';
import type { NodeGitMergeMessage, NodeInventory, Runtime } from '@vibem/shared';
import { Redactor } from '@vibem/shared/node';
import { DockerRunControl, type RunControl } from './docker/run-control.js';
import { RunExecutor, type RunExecutorOptions } from './runs.js';
import { hostGit, WorkspaceManager, type GitCredentials } from './workspace.js';
import { WorktreeContext } from './context.js';
import { FileBrowser } from './files.js';
import type { NodeAgentOptions } from './agent.js';
import { containerLogFollower, dockerActions, type DockerActionHandler } from './docker/actions.js';
import { DockerLeftovers } from './docker/leftovers.js';
import { DockerEngine } from './docker/engine.js';
import { DeployTargetSource, ownComposeProject } from './docker/deploy-targets.js';
import { collectInventory } from './docker/inventory.js';
import { dockerTunnelResolver } from './docker/tunnel-target.js';
import { containerNixRunner, NixManager, type NixRunner } from './nix.js';
import { AccountLocks, hostToolPlatform, type NodeDataDir, type ToolPlatform } from './data-dir.js';
import {
  engineDiskDocker,
  GC_DU_TIMEOUT_MS,
  hostDiskFs,
  measureDisk,
  runDiskGc,
  type DiskDocker,
  type DiskFs,
  type DiskLayout,
  type DiskReport,
} from './disk.js';
import type { TunnelResolver } from './tunnel.js';
import { checkOnNode, type McpCheckResult, type McpCheckTarget } from './mcp-check.js';
import { McpSidecars } from './mcp-sidecar.js';
import { probeAccount, type AccountProbeOptions } from './account-probe.js';
import { checkAccountLogin } from './account-auth.js';
import { SETUP_TOKEN_TTL_MS, SetupTokenLogins } from './setup-token.js';
import { DockerRuntime } from './docker/runtime.js';
import { hostRuntimeMode } from './host/detect.js';
import { HostRuntime, hostCommands } from './host/runtime.js';
import { DarwinHostRuntime } from './host/darwin.js';
import { RunMonitor, type MonitorEngine } from './run-monitor.js';
import { DockerCli, ProjectImages, RUN_BASE_IMAGE } from './images.js';
import { HostInspector } from './host-inspect.js';
import type { NodeMountCheckOptions } from './node-mounts.js';
import { SMOKE_RUN_TIMEOUT_MS, smokeRun } from './smoke-run.js';
import { execDropUser, execSelf, hostExecMode, NodeExecutor } from './node-exec.js';
import { TestMachines } from './test-machines.js';
import {
  containerToolInstaller,
  dockerAbsent,
  dockerOrNativeInstaller,
  nativeToolInstaller,
  npmRegistry,
  TOOL_CATALOG,
  ToolManager,
  ToolSets,
  type ToolInstaller,
  type ToolRegistry,
} from './tools.js';
import { stat } from 'node:fs/promises';
import { ProjectFilesCache } from './project-files.js';
import { enginePurgeDocker, hostPurgeFs, purgeProject } from './purge.js';
import { pruneProviderSessions } from './provider-sessions.js';
import { RunStatsCollector, type RunStat } from './run-stats.js';
import type { RunPeaks } from './run-peaks.js';
import { AccountLogin, LOGIN_TIMEOUT_MS } from './login.js';
import {
  checkToolConformance,
  CONFORMANCE_TIMEOUT_MS,
  containerConformanceRunner,
  isConformanceTool,
  nodeLogins,
  type ConformanceRunner,
} from './conformance.js';

/** The agent options every node sets; the rest (master, token, hello, heartbeat, spool, logging) is per caller. */
export type NodeCapabilityOptions = Required<
  Pick<
    NodeAgentOptions,
    | 'inventory'
    | 'dockerActions'
    | 'tunnel'
    | 'containerLogs'
    | 'wipeAccounts'
    | 'diskGc'
    | 'dockerLeftovers'
    | 'registryTest'
    | 'purgeProject'
    | 'pruneSessions'
    | 'mcpCheck'
    | 'mcpSidecars'
    | 'mcpInstall'
    | 'runMonitor'
    | 'files'
    | 'gitMerge'
    | 'browsers'
    | 'terminals'
    | 'accountLogin'
    | 'accountProbe'
    | 'accountAuthCheck'
    | 'setupToken'
    | 'allowInsecureSecrets'
    | 'inspectHost'
    | 'exec'
    | 'smokeRun'
    | 'testMachines'
  >
> & {
  /** Copies of project files (protocol 51, VM-3075). */
  projectFiles: ProjectFilesCache;
  /** Tool updates (protocol 8, task 211). */
  tools: ToolManager | ToolSets;
  /** Run sessions (task 268); call `runs.attach(agent)` once the agent exists. */
  runs: RunExecutor;
  /** Nix packages (protocol 11, task 297). */
  packages: NonNullable<NodeAgentOptions['packages']>;
  /**
   * Node deploy targets (task VM-231): `await deployTargets.load()` before the agent starts; the hello lists
   * `deployTargets.names()` as `capabilities.deploy_targets`.
   */
  deployTargets: DeployTargetSource;
  /** With the master's CA: trust its built-in registry in the host's Docker (task VM-292). */
  trustRegistry?: NonNullable<NodeAgentOptions['trustRegistry']>;
};

/** Names of the capabilities in {@link NodeCapabilityOptions} (for tests that compare nodes). */
export const NODE_CAPABILITIES = [
  'inventory',
  'dockerActions',
  'tunnel',
  'containerLogs',
  'wipeAccounts',
  'diskGc',
  'dockerLeftovers',
  'registryTest',
  'purgeProject',
  'projectFiles',
  'pruneSessions',
  'mcpCheck',
  'mcpSidecars',
  'mcpInstall',
  'runMonitor',
  'files',
  'gitMerge',
  'browsers',
  'terminals',
  'accountLogin',
  'accountProbe',
  'accountAuthCheck',
  'setupToken',
  'tools',
  'allowInsecureSecrets',
  'runs',
  'packages',
  'deployTargets',
  'inspectHost',
  'exec',
  'smokeRun',
  'testMachines',
] as const;

export interface NodeCapabilitiesInput {
  /** The node data directory (SPEC §17.30); account wipes act on its `accounts/` under its `locks/`. */
  dataDir: NodeDataDir;
  /** Peak memory per run, shared with the run stats of the heartbeat (task VM-441). */
  runPeaks?: RunPeaks;
  env: Readonly<Record<string, string | undefined>>;
  /** Overrides for tests; defaults use the local Docker engine. */
  inventory?: () => Promise<NodeInventory>;
  dockerActions?: DockerActionHandler;
  /** Registry test runner (task VM-206); default: the docker CLI. */
  registryTest?: NodeCapabilityOptions['registryTest'];
  tunnel?: TunnelResolver;
  containerLogs?: NodeAgentOptions['containerLogs'];
  /** Terminals (tests); default: TTY execs through the local Docker engine (task 480). */
  terminals?: NonNullable<NodeAgentOptions['terminals']>;
  /** Disk access for the GC (tests); default: the host filesystem and the local Docker engine. */
  diskFs?: DiskFs;
  diskDocker?: DiskDocker;
  /** Docker's leftovers (VM-3077; default: over the local engine). */
  leftovers?: Pick<DockerLeftovers, 'run'>;
  /** MCP checks (tests); default: stdio servers in the run image through the Docker runtime. */
  mcpCheck?: (server: McpCheckTarget) => Promise<McpCheckResult>;
  /** stdio MCP sidecars (tests); default: run-image containers through the Docker runtime (task VM-1058). */
  mcpSidecars?: NodeCapabilityOptions['mcpSidecars'];
  /** Run monitor engine (tests); default: the local Docker engine. */
  monitorEngine?: MonitorEngine;
  /** Master URL of the node; runs reach it as `VIBEM_API` unless `VIBEM_RUN_MASTER_URL` says otherwise. */
  masterUrl?: string;
  /** The node's ULID (labels its run containers; scopes orphan reaping, task 232). */
  nodeId?: string;
  /** Run sessions (tests): runtime and workspace; defaults: Docker and `<data>/workspaces`. */
  runtime?: Runtime;
  workspace?: RunExecutorOptions['workspace'];
  /** The runtime's sessions are node child processes (the test-only scripted replay mode, VM-1546). */
  sessionsInProcess?: boolean;
  /** Run image inspection for version stamps (tests); default: the local Docker engine. */
  imageInfo?: RunExecutorOptions['imageInfo'];
  /** Tool updates (tests): registry and installer; defaults: npm (`VIBEM_NPM_REGISTRY`) and the run image. */
  toolRegistry?: ToolRegistry;
  toolInstaller?: ToolInstaller;
  /**
   * The tool set of host runs (task VM-2169); default: `darwin-<arch>` on a macOS node with the host runtime, else the
   * containers' `linux` one. Not `linux`: a second tool manager installs into `tools-<platform>/` with
   * {@link hostToolInstaller} (default the native installer); `linux`: that installer fills the common `tools/` while
   * the machine has no Docker (VM-2711).
   */
  hostToolPlatform?: ToolPlatform;
  hostToolInstaller?: ToolInstaller;
  /** Format-drift calls after tool updates (tests: a fake); default: the CLI in the run image (task 217). */
  conformanceRunner?: ConformanceRunner;
  /** Overrides of the limits-refresh probe (tests: adapters, timeout; task 541). */
  probe?: Partial<AccountProbeOptions>;
  /** Nix writes (tests: a fake); default: helper containers of the run image (task 297). */
  nixRunner?: NixRunner;
  /** Browser sessions (tests); default: the Docker {@link BrowserManager}. */
  browsers?: NonNullable<NodeAgentOptions['browsers']> & {
    touch(target: string): void;
    /** Where a browser session's CDP is reached, with its forwarder token (task 361). */
    resolveTarget?: TunnelResolver;
  };
  /** Manual run control (task 184); default: the Docker one when the runtime is Docker. */
  runControl?: RunControl;
  /** The host runtime (task 467); default: from `VIBEM_HOST_RUNTIME` and the host (root + systemd), null = none. */
  hostRuntime?: Runtime | null;
  /** The node log: startup notes (why the host runtime is off) and what the components report. Never a secret. */
  log?: (msg: string) => void;
  /** The master's CA the node pinned: with it the node trusts the master's built-in registry (task VM-292). */
  masterCa?: string;
  /** The run image helper containers use (task VM-314); created over the data dir when omitted. */
  runImageState?: RunImageState;
  /** The node's own container (hostname inside Docker), null for a native install; detected when omitted. */
  selfContainer?: string | null;
  /** Where node mount sources are looked up (task VM-3074); default: the node's own filesystem. */
  mountView?: NonNullable<NodeMountCheckOptions['view']>;
}

export function nodeCapabilities(input: NodeCapabilitiesInput): NodeCapabilityOptions {
  // Sessions of this node share a node-login account (task 486); `VIBEM_ACCOUNT_SHARING=0` keeps one session each.
  const runStateDir = join(input.dataDir.path('terminals'), 'runs');
  const accountLockOpts = {
    shareSessions: input.env.VIBEM_ACCOUNT_SHARING?.trim() !== '0',
    // A run kept for re-adoption (VM-1661) keeps its lease across the node restart until it is re-adopted (VM-2034).
    adoptable: (holder: string) => adoptableRun(runStateDir, holder),
  };
  const engine = (timeoutMs: number) => new DockerEngine({ timeoutMs });
  const inventoryEngine = input.inventory ? undefined : engine(10_000);
  const monitor = new RunMonitor(input.monitorEngine ?? engine(15_000), {
    ...(input.runPeaks ? { peaks: input.runPeaks } : {}),
  });
  const fileBrowser = new FileBrowser(input.dataDir.path('workspaces'));
  const runControl =
    input.runControl ??
    (input.runtime === undefined || input.runtime instanceof DockerRuntime
      ? new DockerRunControl(engine(60_000))
      : undefined);
  const workspace = input.workspace ?? new WorkspaceManager(input.dataDir.path('workspaces'));
  const hostMode = input.hostRuntime === undefined ? hostRuntimeMode(input.env) : null;
  if (hostMode && !hostMode.enabled && (input.env.VIBEM_HOST_RUNTIME?.trim() || hostMode.why.includes('run user'))) {
    input.log?.(`host runtime off: ${hostMode.why}`);
  }
  const hostRuntime =
    input.hostRuntime ??
    (hostMode?.enabled && hostMode.darwin
      ? // macOS (VM-2167): a process group in a per-run directory, no systemd.
        new DarwinHostRuntime({
          stateDir: join(input.dataDir.path('runtime'), 'host'),
          ...(input.log ? { log: input.log } : {}),
        })
      : hostMode?.enabled
        ? new HostRuntime({
            stateDir: join(input.dataDir.path('runtime'), 'host'),
            commands: hostCommands({ sudo: hostMode.sudo }),
            chownRw: !hostMode.sudo,
            ...(hostMode.sudo ? {} : { closedDir: input.dataDir.root }),
          })
        : undefined);
  const hostRunUser = hostMode?.enabled ? hostMode.user : undefined;
  const toolRegistry = input.toolRegistry ?? npmRegistry(input.env.VIBEM_NPM_REGISTRY?.trim() || undefined);
  // macOS (VM-2169): host runs need darwin builds and a Mac may have no Docker, so they get their own tool set,
  // installed natively into `tools-darwin-<arch>/`; container runs of a Mac with Docker keep the Linux `tools/`.
  const hostPlatform: ToolPlatform =
    input.hostToolPlatform ?? (hostRuntime && hostMode?.enabled && hostMode.darwin ? hostToolPlatform() : 'linux');
  const hostTools: ToolManager | undefined =
    hostRuntime && hostPlatform !== 'linux'
      ? new ToolManager({
          dataDir: input.dataDir,
          platform: hostPlatform,
          registry: toolRegistry,
          installer: input.hostToolInstaller ?? nativeToolInstaller(),
          inUse: (): Record<string, string[]> => runs.toolVersionsInUse(hostPlatform),
          ...(input.log ? { log: input.log } : {}),
        })
      : undefined;
  const dockerRuntime = input.runtime === undefined || input.runtime instanceof DockerRuntime;
  // Deploy targets (task VM-231): the owner's file in the data dir; the instance the node runs in is never one.
  const deployTargets = new DeployTargetSource({
    dataDir: input.dataDir.root,
    ...(dockerRuntime
      ? {
          ownProject: () =>
            ownComposeProject((id) =>
              engine(5000)
                .json<{ Config?: { Labels?: Record<string, string> } }>(
                  'GET',
                  `/containers/${encodeURIComponent(id)}/json`,
                )
                .then((c) => c.Config?.Labels ?? {}),
            ),
        }
      : {}),
    ...(input.log ? { log: input.log } : {}),
  });
  // The image helper containers start on: the one runs last resolved, else the node's own (task VM-314).
  const runImageState =
    input.runImageState ??
    new RunImageState(
      input.env.VIBEM_RUN_IMAGE?.trim() || RUN_BASE_IMAGE,
      join(input.dataDir.path('runtime'), 'run-image'),
      input.log,
    );
  const log = input.log ? { log: input.log } : {};
  // Project run images from `.vibemachine/Dockerfile` (task VM-302); real Docker only (the docker CLI, BuildKit).
  const projectImages = input.runtime === undefined ? new ProjectImages(new DockerCli()) : undefined;
  const projectFiles = new ProjectFilesCache({
    ...log,
    root: input.dataDir.path('files'),
    get: async (path, opts) => {
      if (!runs.link?.masterGet) throw new Error('the node is not connected to the master');
      return runs.link.masterGet(path, opts);
    },
    report: (copies, full) => runs.link?.reportProjectFiles?.(copies, full),
  });
  const runs: RunExecutor = new RunExecutor({
    projectFiles,
    // Run-session lines (kept, salvaged, removed, failed pushes) belong in the node log (VM-2232).
    ...log,
    runtime: input.runtime ?? new DockerRuntime({ engine: engine(120_000), ...log }),
    ...(hostRuntime
      ? { hostRuntime, hostSetups: new HostSetups(join(input.dataDir.path('runtime'), 'host-setup')) }
      : {}),
    ...(hostRunUser ? { hostRunUser } : {}),
    ...(input.mountView ? { mountView: input.mountView } : {}),
    ...(hostTools
      ? {
          hostTools: {
            platform: hostTools.platform,
            ensureTool: (name: string, version: string) => hostTools.ensure(name, version),
            ensureProvider: (provider: string) =>
              provider in TOOL_CATALOG ? hostTools.ensureCurrent(provider) : Promise.resolve(null),
            ensureCurrent: (name: string) => hostTools.ensureCurrent(name),
            ensureMcp: (server: Parameters<ToolManager['ensureMcp']>[0]) => hostTools.ensureMcp(server),
          },
        }
      : {}),
    workspace,
    ...(input.sessionsInProcess ? { sessionsInProcess: true } : {}),
    dataDir: input.dataDir,
    locks: new AccountLocks(input.dataDir.path('locks'), accountLockOpts),
    adapters: {
      claude: new ClaudeCodeAdapter(),
      codex: new CodexAdapter(),
    },
    image: runImageState.own,
    // The master's run image when this node has it or can pull it (task VM-298); real Docker only.
    ...(input.runtime === undefined ? { runImages: engine(60_000) } : {}),
    ...(projectImages ? { projectImages } : {}),
    onImageResolved: (image) => runImageState.resolved(image),
    // Test knob (task 360 e2e): interactive sessions go idle after this many ms instead of their idle_minutes.
    ...(Number(input.env.VIBEM_INTERACTIVE_IDLE_MS) > 0
      ? { interactiveIdleMs: Number(input.env.VIBEM_INTERACTIVE_IDLE_MS) }
      : {}),
    masterUrl: input.env.VIBEM_RUN_MASTER_URL?.trim() || input.masterUrl || 'http://127.0.0.1:3100',
    // The internal CA for sessions of an https master (task VM-34).
    ...(input.masterCa ? { masterCa: input.masterCa } : {}),
    ...(input.nodeId ? { nodeId: input.nodeId } : {}),
    ...(input.runPeaks ? { runPeaks: input.runPeaks } : {}),
    // Docker-in-run (task 97): only with the Docker runtime, through the daemon socket the node itself uses.
    ...(dockerRuntime ? { dockerInRun: { daemonSocket: engine(1000).socketPath } } : {}),
    // Live input of run containers through a stdin relay that survives a node restart (VM-1673): a named pipe in the
    // session dir needs the containers on this kernel (Linux, not Docker Desktop's VM; VIBEM_STDIN_RELAY=0 turns it off).
    ...(dockerRuntime && process.platform === 'linux' && input.env.VIBEM_STDIN_RELAY !== '0'
      ? { stdinRelay: sameKernelDocker(() => engine(5_000).json<{ OperatingSystem?: unknown }>('GET', '/info')) }
      : {}),
    deployTargets,
    // Open workspace terminals survive a node restart as bookkeeping (task 498).
    terminalStateDir: input.dataDir.path('terminals'),
    // Live runs' checkouts survive a node restart as bookkeeping: their work is salvaged (task VM-155).
    runStateDir,
    imageInfo: input.imageInfo ?? engineImageInfo(engine(15_000)),
    ensureTool: (name, version) => tools.ensure(name, version),
    // Catalog tools only (claude, codex); other providers (tests' fakes) bring their own CLI.
    ensureProvider: (provider) => (provider in TOOL_CATALOG ? tools.ensureCurrent(provider) : Promise.resolve(null)),
    ensureCurrent: (name) => tools.ensureCurrent(name),
    ensureMcp: (server) => tools.ensureMcp(server),
    ...(runControl ? { control: runControl } : {}),
    // A finished session that does not exit (VM-966): which background jobs still have a process, what a stop kills.
    processes: (runId) => monitor.processes(runId),
    worktreeContext: WorktreeContext.forGit(hostGit(60_000), input.log),
    // Runs attach to their project's open browser session (task 358); `browsers` is built below.
    browsers: {
      attach: (projectId) => (browsers instanceof BrowserManager ? browsers.attach(projectId) : Promise.resolve(null)),
    },
  });
  const nodeUser = process.getuid && process.getgid ? `${process.getuid()}:${process.getgid()}` : undefined;
  // Cheapest models for the one-word calls (conformance, limits refresh): node env overrides.
  const cheapModels = {
    ...(input.env.VIBEM_CONFORMANCE_MODEL_CLAUDE?.trim()
      ? { claude: input.env.VIBEM_CONFORMANCE_MODEL_CLAUDE.trim() }
      : {}),
    ...(input.env.VIBEM_CONFORMANCE_MODEL_CODEX?.trim()
      ? { codex: input.env.VIBEM_CONFORMANCE_MODEL_CODEX.trim() }
      : {}),
  };
  const probeRuntime = (): Runtime =>
    input.runtime ?? new DockerRuntime({ engine: engine(CONFORMANCE_TIMEOUT_MS + 60_000) });
  // One cheap real call per updated provider CLI when the master asks for it (`tools.conformance`, task 217).
  const conformanceRunner =
    input.conformanceRunner ??
    containerConformanceRunner({
      runtime: probeRuntime(),
      get image() {
        return runImageState.current();
      },
      dataDir: input.dataDir,
      locks: new AccountLocks(input.dataDir.path('locks'), accountLockOpts),
      ...(nodeUser ? { user: nodeUser } : {}),
      ...(input.nodeId ? { nodeId: input.nodeId } : {}),
      models: cheapModels,
    });
  // Limits refresh (task 541): the same kind of call with one account, for its provider-reported windows.
  const probeOpts: AccountProbeOptions = {
    runtime: probeRuntime(),
    get image() {
      return runImageState.current();
    },
    dataDir: input.dataDir,
    locks: new AccountLocks(input.dataDir.path('locks'), accountLockOpts),
    ...(nodeUser ? { user: nodeUser } : {}),
    ...(input.nodeId ? { nodeId: input.nodeId } : {}),
    models: cheapModels,
    ...input.probe,
  };
  const containerInstaller = containerToolInstaller({
    runtime: new DockerRuntime({ engine: engine(15 * 60_000) }),
    get image() {
      return runImageState.current();
    },
    ...(nodeUser ? { user: nodeUser } : {}),
    ...(input.nodeId ? { nodeId: input.nodeId } : {}),
  });
  // A Linux machine without Docker whose runs use the host runtime gets its tools natively (VM-2711).
  const nativeTools = () =>
    hostRuntime && hostPlatform === 'linux'
      ? dockerAbsent(() => engine(10_000).json('GET', '/version'))
      : Promise.resolve(false);
  const tools: ToolManager = new ToolManager({
    ...log,
    dataDir: input.dataDir,
    registry: toolRegistry,
    installer:
      input.toolInstaller ??
      dockerOrNativeInstaller({
        absent: nativeTools,
        container: containerInstaller,
        native: input.hostToolInstaller ?? nativeToolInstaller({ sessionPaths: true }),
      }),
    inUse: () => runs.toolVersionsInUse(),
    conformance: async (name, version) =>
      // The check's call runs in a container; without Docker there is nothing to report as failed (VM-2711).
      !input.conformanceRunner && isConformanceTool(name) && (await nativeTools())
        ? { status: 'skipped', reason: 'the check needs Docker, which this machine does not have' }
        : checkToolConformance(name, version, {
            ...log,
            runner: conformanceRunner,
            accounts: nodeLogins(input.dataDir),
          }),
  });
  // The node channel's tool commands (list/update/rollback, mcp.install) cover the darwin set too (VM-2172).
  const toolSets: ToolManager | ToolSets = hostTools ? new ToolSets([tools, hostTools], input.log) : tools;
  // Login lines name the account or login id and the CLI version, never the code or the token (VM-2233).
  const login = new AccountLogin({
    ...log,
    runtime: input.runtime ?? new DockerRuntime({ engine: engine(LOGIN_TIMEOUT_MS + 60_000) }),
    dataDir: input.dataDir,
    locks: new AccountLocks(input.dataDir.path('locks'), accountLockOpts),
    get image() {
      return runImageState.current();
    },
    ensureCli: (provider) => tools.ensureCurrent(provider),
    ...(nodeUser ? { user: nodeUser } : {}),
    ...(input.nodeId ? { nodeId: input.nodeId } : {}),
  });
  const setupToken = new SetupTokenLogins({
    ...log,
    runtime: input.runtime ?? new DockerRuntime({ engine: engine(SETUP_TOKEN_TTL_MS + 60_000) }),
    dataDir: input.dataDir,
    get image() {
      return runImageState.current();
    },
    ensureCli: () => tools.ensureCurrent('claude'),
    ...(nodeUser ? { user: nodeUser } : {}),
    ...(input.nodeId ? { nodeId: input.nodeId } : {}),
  });
  const nix = new NixManager({
    ...log,
    storeDir: input.dataDir.path('nix'),
    runner:
      input.nixRunner ??
      containerNixRunner({
        runtime: new DockerRuntime({ engine: engine(60 * 60_000) }),
        get image() {
          return runImageState.current();
        },
        storeDir: input.dataDir.path('nix'),
        ...(nodeUser ? { user: nodeUser } : {}),
        ...(input.nodeId ? { nodeId: input.nodeId } : {}),
      }),
  });
  const tunnelResolver = input.tunnel ?? dockerTunnelResolver(engine(10_000));
  // Built-in browser sessions (task 165): Chromium of the playwright tool in run-image containers.
  const browsers =
    input.browsers ??
    new BrowserManager({
      ...log,
      runtime: input.runtime ?? new DockerRuntime({ engine: engine(60_000) }),
      get image() {
        return runImageState.current();
      },
      dataDir: input.dataDir,
      ensureTool: (name) => tools.ensureCurrent(name),
      resolve: tunnelResolver,
      ...(nodeUser ? { user: nodeUser } : {}),
      ...(input.nodeId ? { nodeId: input.nodeId } : {}),
    });
  if (browsers instanceof BrowserManager) browsers.startSweeper();
  // Workspace terminals that ended without the master's close are kept on disk until reported (task 498).
  const terminals =
    input.terminals ??
    (() => {
      const t = new TerminalManager({
        ...log,
        endedFile: join(input.dataDir.path('terminals'), 'ended.json'),
        engine: engine(30_000),
        shells: (spec) => runs.workspaceShell(spec),
        runSessions: { has: (runId) => runs.hasKeptSession(runId), shell: (runId, id) => runs.sessionShell(runId, id) },
        // Host terminals (task 482): the node's own shell (off with VIBEM_HOST_TERMINAL=0) and host-runtime runs.
        host: {
          start: startHostPty,
          nodeShell: {
            enabled: input.env.VIBEM_HOST_TERMINAL?.trim() !== '0',
            cwd: homedir(),
            root: process.getuid?.() === 0,
          },
          run: (runId) => runs.hostShellOf(runId),
        },
      });
      runs.onTerminalSalvaged((end) => void t.reportEnded(end));
      return t;
    })();
  return {
    inventory: input.inventory ?? (() => collectInventory(inventoryEngine!)),
    dockerActions: input.dockerActions ?? dockerActions(engine(60_000)),
    // CDP traffic to a browser session keeps it alive (idle timeout, task 165).
    tunnel: (target, port) => {
      if (target.startsWith('browser-')) {
        browsers.touch(target);
        // The forwarder only answers requests carrying the session token, which only the node adds (task 361).
        if (browsers.resolveTarget) return browsers.resolveTarget(target, port);
      }
      return tunnelResolver(target, port);
    },
    containerLogs: input.containerLogs ?? containerLogFollower(engine(15_000)),
    wipeAccounts: () => input.dataDir.wipeAccounts(new AccountLocks(input.dataDir.path('locks'), accountLockOpts)),
    purgeProject: (p) =>
      purgeProject(
        {
          workspaces: input.dataDir.path('workspaces'),
          cache: input.dataDir.path('cache'),
          browserProfiles: input.dataDir.path('browser-profiles'),
          files: input.dataDir.path('files'),
          nix: input.dataDir.path('nix'),
        },
        hostPurgeFs(),
        enginePurgeDocker(engine(120_000)),
        p,
      ),
    pruneSessions: (sessions) =>
      pruneProviderSessions(input.dataDir.path('accounts'), sessions, (dir) => input.dataDir.assertNotHostLogin(dir)),
    registryTest: input.registryTest ?? ((test) => runRegistryTest(test, dockerCliRegistry())),
    ...(input.masterCa
      ? {
          trustRegistry: registryTrust({
            engine: engine(60_000),
            ca: input.masterCa,
            get image() {
              return runImageState.current();
            },
            // The node's own image runs the helper: a fresh machine has no run image yet (VM-451).
            selfContainer: input.selfContainer !== undefined ? input.selfContainer : ownContainer(),
            ...(input.log ? { log: input.log } : {}),
          }),
        }
      : {}),
    diskGc: (gc) =>
      runDiskGc(
        {
          ...nodeDiskLayout(input.dataDir, nix),
          runImages: () => [runImageState.current(), runImageState.own],
        },
        input.diskFs ?? hostDiskFs(GC_DU_TIMEOUT_MS),
        input.diskDocker ?? engineDiskDocker(engine(120_000)),
        gc,
      ).finally(() => {
        if (!gc.dry_run) void projectFiles.reportAll().catch(() => undefined);
      }),
    projectFiles,
    dockerLeftovers: (msg) => (input.leftovers ?? nodeDockerLeftovers()).run(msg),
    mcpCheck:
      input.mcpCheck ??
      ((server) =>
        checkOnNode(server, input.dataDir, {
          runtime: new DockerRuntime({ engine: engine(60_000) }),
          get image() {
            return runImageState.current();
          },
          ...(projectImages ? { projectImage: (project) => projectImages.current(project) } : {}),
          timeoutMs: 60_000,
        })),
    mcpSidecars:
      input.mcpSidecars ??
      new McpSidecars({
        runtime: new DockerRuntime({ engine: engine(60_000) }),
        image: () => runImageState.current(),
        ...(input.nodeId ? { nodeId: input.nodeId } : {}),
        ...(input.log ? { log: input.log } : {}),
      }),
    mcpInstall: (server) =>
      toolSets.ensureMcp(server).then((r) => {
        if (!r) throw new Error(`${server.name} has no node install (preinstalled or remote)`);
        return r;
      }),
    runMonitor: (runId) => monitor.snapshot(runId),
    // Read-only host inspection for diagnostics (task VM-136): a throwaway run-image container, host `/` at `/host`.
    // The node update smoke's hello run (task VM-468): the run runtime (Docker, or the test replay runtime).
    smokeRun: (() => {
      const runtime = input.runtime ?? new DockerRuntime({ engine: engine(SMOKE_RUN_TIMEOUT_MS + 30_000) });
      return (msg: { image?: string }) =>
        smokeRun(
          { runtime, image: () => runImageState.current(), ...(input.nodeId ? { nodeId: input.nodeId } : {}) },
          msg,
        );
    })(),
    inspectHost: (() => {
      const inspector = new HostInspector({
        docker: engine(60_000),
        // The image runs resolved (VM-314), read per call: it may change after the inspector is built.
        get image() {
          return runImageState.current();
        },
        ...(input.nodeId ? { nodeId: input.nodeId } : {}),
        ...(input.log ? { log: input.log } : {}),
      });
      return ({ command, timeout_s }, out) => inspector.run(command, timeout_s, out);
    })(),
    // Commands on this node (task VM-347): as its own user, or root through the nsenter helper / itself / sudo.
    exec: (() => {
      const self = input.selfContainer !== undefined ? input.selfContainer : ownContainer();
      const docker = engine(60_000);
      const execRedactor = new Redactor();
      const executor = new NodeExecutor({
        host: hostExecMode(input.env, self),
        hostAllowed: input.env.VIBEM_HOST_EXEC?.trim().toLowerCase() !== 'off',
        dropTo: execDropUser(input.env),
        self: execSelf(),
        docker: { json: (m, p, b, t) => docker.json(m, p, b, t), followSplit: (id, on) => docker.followSplit(id, on) },
        helperImage: async () => {
          if (!self) return runImageState.current();
          const own = await docker
            .json<{ Image?: string }>('GET', `/containers/${encodeURIComponent(self)}/json`)
            .catch(() => null);
          return own?.Image || runImageState.current();
        },
        // Known secret patterns (the agent also redacts the node's own token).
        redact: (text) => execRedactor.redactString(text),
        ...(input.nodeId ? { nodeId: input.nodeId } : {}),
        ...(input.log ? { log: input.log } : {}),
      });
      return (cmd, out, signal) => executor.run(cmd, out, signal);
    })(),
    // Test machines for runs (task VM-534): privileged systemd + dockerd containers the node creates and owns; the
    // master asks only when the node's owner allowed them.
    testMachines: (() => {
      const docker = engine(60_000);
      const tmRedactor = new Redactor();
      return new TestMachines({
        docker: {
          json: (m, p, b, t) => docker.json(m, p, b, t),
          putArchive: (id, path, tar) => docker.putArchive(id, path, tar),
          getArchive: (id, path) => docker.getArchive(id, path),
          execFollow: (id, cmd, on, o) => docker.execFollow(id, cmd, on, o),
          buildImage: (ctx, q, t, on) => docker.buildImage(ctx, q, t, on),
        },
        redact: (text) => tmRedactor.redactString(text),
        ...(input.nodeId ? { nodeId: input.nodeId } : {}),
        ...(input.log ? { log: input.log } : {}),
      });
    })(),
    browsers,
    terminals,
    files: (request) => fileBrowser.handle(request),
    // Node-side merges of generic remotes (task 333), each in a throwaway repo fetched fresh from the remote.
    gitMerge: (msg: NodeGitMergeMessage) =>
      workspace instanceof WorkspaceManager
        ? gitMerge(workspace, msg)
        : Promise.reject(Object.assign(new Error('this node cannot merge branches'), { code: 'unsupported' })),
    runs,
    tools: toolSets,
    packages: {
      converge: (i) => nix.converge(i),
      list: async () => ({ bootstrapped: await nix.bootstrapped(), profiles: await nix.list() }),
      gc: () => nix.gc(),
    },
    // The login directory is the account ULID, or its name when a directory of that name exists (task 270).
    accountLogin: async (account, provider, onDone) => {
      const named = await stat(input.dataDir.accountDir(account.name)).then(
        (s) => s.isDirectory(),
        () => false,
      );
      const key = named ? account.name : account.id;
      return login.start(key, provider, onDone);
    },
    accountProbe: (probe, secrets) => probeAccount(probe, secrets, probeOpts),
    // Login check (VM-2208): the login's credential file and the provider's free usage endpoint, no model call.
    accountAuthCheck: (check) => checkAccountLogin(check, { dataDir: input.dataDir, locks: probeOpts.locks }),
    setupToken,
    allowInsecureSecrets: /^(?:1|true|yes)$/i.test(input.env.VIBEM_NODE_SECRETS_INSECURE?.trim() ?? ''),
    deployTargets,
  };
}

/** Where the node keeps what its disk budget covers (task 132). */
export function nodeDiskLayout(dataDir: NodeDataDir, nix?: Pick<NixManager, 'gc'>): DiskLayout {
  return {
    cache: dataDir.path('cache'),
    files: dataDir.path('files'),
    workspaces: dataDir.path('workspaces'),
    nix: dataDir.path('nix'),
    ...(nix ? { nixGc: () => nix.gc() } : {}),
  };
}

/** Docker's disk use and leftovers (VM-3077). Its calls take long: `system df` walks the volumes, a prune deletes GBs. */
export const nodeDockerLeftovers = (): DockerLeftovers =>
  new DockerLeftovers({ engine: new DockerEngine({ timeoutMs: 8 * 60_000 }) });

/** The heartbeat's disk measurement of a node (`MetricsOptions.diskUsage`), over the local Docker engine. */
/** Live CPU/memory of this node's run containers for the heartbeat (task 277). */
export function nodeRunStats(nodeId?: string, runPeaks?: RunPeaks): () => Promise<Record<string, RunStat>> {
  const collector = new RunStatsCollector(
    new DockerEngine({ timeoutMs: 15_000 }),
    nodeId,
    runPeaks ? { runs: runPeaks } : undefined,
  );
  return () => collector.collect();
}

/** `dockerUse`: everything in Docker, as `docker system df` counts it (VM-3077). */
export function nodeDiskUsage(dataDir: NodeDataDir, dockerUse?: DockerLeftovers): () => Promise<DiskReport> {
  const docker = engineDiskDocker(new DockerEngine({ timeoutMs: 60_000 }));
  const fs = hostDiskFs();
  return async () => {
    const report = await measureDisk(nodeDiskLayout(dataDir), fs, docker);
    const all = dockerUse?.usage();
    return all ? { ...report, docker: all } : report;
  };
}

/**
 * Id (or registry digest when pulled) and labels of an image over the Docker Engine API (run version stamps, task
 * 156); the in-process node of a master container has no docker CLI.
 */
export function engineImageInfo(
  engine: Pick<DockerEngine, 'json'>,
): (image: string) => Promise<{ digest: string | null; labels: Record<string, string> }> {
  return async (image) => {
    const info = await engine.json<{
      Id?: string;
      RepoDigests?: string[] | null;
      Config?: { Labels?: Record<string, string> | null };
    }>('GET', `/images/${encodeURIComponent(image)}/json`);
    return { digest: info.RepoDigests?.[0] ?? info.Id ?? null, labels: info.Config?.Labels ?? {} };
  };
}

/** `git.merge` (task 333): the credential is scoped to the repo's remote origin; a bad message is `invalid`. */
async function gitMerge(workspace: WorkspaceManager, msg: NodeGitMergeMessage): Promise<object> {
  let credentials: GitCredentials | undefined;
  if (msg.credentials) {
    let origin: string;
    try {
      origin = new URL(msg.repo.remote).origin;
    } catch {
      throw Object.assign(new Error('credentials need an http(s) remote'), { code: 'invalid' });
    }
    credentials = { username: msg.credentials.username || 'git', token: msg.credentials.password, origin };
  }
  return workspace.mergeBranch(msg.project_slug, msg.repo, {
    head: msg.head,
    base: msg.base,
    title: msg.title,
    deleteHead: msg.delete_head,
    ...(msg.sha !== undefined ? { sha: msg.sha } : {}),
    ...(credentials ? { credentials } : {}),
    ...(msg.git_identity ? { identity: msg.git_identity } : {}),
  });
}

/** The container this node runs in (its hostname is the container id inside Docker), null outside one. */
function ownContainer(): string | null {
  return existsSync('/.dockerenv') || existsSync('/run/.containerenv') ? hostname() : null;
}

/** Whether `<runStateDir>/<holder>.json` is a run kept for re-adoption with an account lease (VM-2034). */
function adoptableRun(runStateDir: string, holder: string): boolean {
  if (!/^[0-9A-Z]{26}$/.test(holder)) return false;
  try {
    const state = JSON.parse(readFileSync(join(runStateDir, `${holder}.json`), 'utf8')) as {
      adopt?: { leaseKey?: unknown };
    };
    return typeof state.adopt?.leaseKey === 'string';
  } catch {
    return false;
  }
}

/**
 * Whether the Docker daemon runs run containers on this node's kernel (VM-1673: the stdin relay's named pipe is shared
 * through a bind mount): not Docker Desktop, whose containers live in a VM. Asked once; unknown counts as no.
 */
export function sameKernelDocker(info: () => Promise<{ OperatingSystem?: unknown }>): () => Promise<boolean> {
  let answer: Promise<boolean> | undefined;
  return () =>
    (answer ??= info().then(
      (i) => !/docker desktop/i.test(typeof i.OperatingSystem === 'string' ? i.OperatingSystem : ''),
      () => false,
    ));
}
