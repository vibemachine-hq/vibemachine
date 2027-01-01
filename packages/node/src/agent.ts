/**
 * The node side of the node channel (SPEC §3.3, task 30): connects to `/api/v1/nodes/ws` with its node token, sends
 * `hello`, then a heartbeat at the interval from `welcome`; reconnects with exponential backoff and jitter whenever
 * the connection drops (master restart, network). A protocol mismatch stops it (the node needs an update).
 * Protocol 5 (task 214): `requestSecrets(runId)` fetches a session's env over the channel (kept in memory, redacted
 * from the run's spool) and `accounts.wipe` removes node-local logins.
 */
import { mountSourceProblem } from './node-mounts.js';
import type { RegistryTestInput } from './registry-test.js';
import { ReportStore, type StoredReport } from './report-store.js';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { PassThrough, type Readable } from 'node:stream';
import type { ClientOptions, WebSocket as WsWebSocket } from 'ws';
import type {
  NodeUpdateFinishResult,
  NodeSmokeRunResult,
  LogsOpenMessage,
  NodeAttachment,
  FilesRequest,
  NodeBrowserOpenMessage,
  NodeBrowserSession,
  NodeGitMergeMessage,
  NodeHeartbeat,
  NodeHelloInfo,
  NodeDockerActionMessage,
  NodeInventory,
  NodeProjectFilesCopy,
  NodeMcpInstallSpec,
  NodePackageProfileSpec,
  NodeRunExitMessage,
  NodeRunStepMessage,
  NodeRunStartMessage,
  NodeScriptRunMessage,
  RunControlAction,
  RunControlState,
  RunGitStatusRepo,
  RunPushRepoResult,
  NodeRunSalvagedMessage,
  NodeRunStatusMessage,
  NodeSecretsResultMessage,
  NodeToMasterMessage,
  NodeWatchdogConfigMessage,
  NodeLogBatch,
  WatchdogEvent,
} from '@vibem/shared';
import { masterStream, masterUpload } from './join.js';
import type { ProjectFilesCache } from './project-files.js';
import {
  MasterToNodeMessage,
  API_PREFIX,
  PROJECT_FILES_PROTOCOL,
  COMMAND_LINE_MAX,
  REDACTED,
  NodeUpdateOffer,
  NODE_HEARTBEAT_INTERVAL_MS,
  NODE_INVENTORY_INTERVAL_MS,
  NODE_WS_CLOSE,
  RUN_EVENT_BATCH,
  RUN_STEP_PROTOCOL,
  RUN_SALVAGE_PROTOCOL,
  WATCHDOG_PROTOCOL,
  NODE_LOG_PROTOCOL,
  TEST_MACHINE_COPY_CHUNK_BYTES,
  ATTACHMENT_STREAM_PROTOCOL,
} from '@vibem/shared/node';
import { isMutatingAction, type DockerActionHandler, type DockerActionOutcome } from './docker/actions.js';
import { nodeChannelUrl } from './join.js';
import type { NodeExecInput, NodeExecOutput } from './node-exec.js';
import type { TestMachineCreateInput } from './test-machines.js';
import type {
  NodeExecResult as TmExecResult,
  NodeTestMachine,
  NodeTestMachineCreateMessage,
  NodeTestMachineExecCancelMessage,
  NodeTestMachineExecMessage,
  NodeTestMachineListMessage,
  NodeTestMachineReapMessage,
  NodeTestMachineCopyStartMessage,
  NodeTestMachineCopyInputMessage,
  NodeTestMachineCopyFinishMessage,
  NodeTestMachineCopyAbortMessage,
  NodeTestMachineCopyAckMessage,
  NodeTestMachineRemoved,
  NodeTestMachineRemoveMessage,
} from '@vibem/shared';

/** The `test_machine.*` messages (protocol 37, task VM-534). */
type TestMachineMessage =
  | NodeTestMachineCreateMessage
  | NodeTestMachineListMessage
  | NodeTestMachineExecMessage
  | NodeTestMachineExecCancelMessage
  | NodeTestMachineRemoveMessage
  | NodeTestMachineReapMessage
  | NodeTestMachineCopyStartMessage
  | NodeTestMachineCopyInputMessage
  | NodeTestMachineCopyFinishMessage
  | NodeTestMachineCopyAbortMessage
  | NodeTestMachineCopyAckMessage;

/** What the agent hands `test_machine.*` to (`TestMachines` on a real node; a fake in tests). */
export interface TestMachineHandler {
  create(input: TestMachineCreateInput): Promise<NodeTestMachine>;
  list(runId?: string): Promise<NodeTestMachine[]>;
  exec(
    input: { run_id: string; id: string; script: string; timeout_s: number },
    out: NodeExecOutput,
    signal: AbortSignal,
  ): Promise<TmExecResult>;
  copyIn(input: { run_id: string; id: string; path: string }, tar: Readable): Promise<void>;
  copyOut(input: { run_id: string; id: string; path: string }): Promise<Readable>;
  remove(runId: string, id?: string): Promise<NodeTestMachineRemoved>;
  reap(activeRuns: ReadonlySet<string> | null): Promise<NodeTestMachineRemoved>;
}
import type { TranscriptSpool } from './spool.js';
import type { TerminalManager } from './terminals.js';
import { TunnelHandler, type TunnelResolver } from './tunnel.js';
import type { PurgeInput, PurgeResult } from './purge.js';
import type { GcInput, GcResult } from './disk.js';
import type { LeftoversInput, LeftoversOutcome } from './docker/leftovers.js';
import type {
  NodeRegistryTestResult,
  NodeSessionsPruneMessage,
  NodeSessionsPruneResult,
  NodeRemoveResult,
  ProbeCommand,
  ProbeExecResult,
  NodeExecResult,
  NodeSelfUpdateMessage,
  NodeSelfUpdateResult,
  RunMonitorSnapshot,
} from '@vibem/shared';
import type { McpCheckResult, McpCheckTarget } from './mcp-check.js';
import type { McpSidecars } from './mcp-sidecar.js';

/** The part of the WHATWG WebSocket the agent uses (Node's global WebSocket, or a fake in tests). */
export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  /** Bytes queued for sending (WHATWG); reported when the master goes silent (task VM-601). */
  readonly bufferedAmount?: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string, headers: Record<string, string>) => WebSocketLike;

/** Node's global WebSocket (undici) accepts headers as a non-standard init option. */
export const defaultWebSocketFactory: WebSocketFactory = (url, headers) =>
  new (WebSocket as unknown as new (url: string, init: { headers: Record<string, string> }) => WebSocketLike)(url, {
    headers,
  });

/**
 * The node channel to an `https://` master with the pinned internal CA (task 260): only that CA is trusted and the
 * host name is not checked (the CA is the master's own and issues nothing else). Node's global WebSocket cannot take a
 * CA, so this uses `ws`.
 */
export function pinnedWebSocketFactory(ca: string): WebSocketFactory {
  // Loaded on first use: `ws` costs ~24 MB of RSS, which nodes without the internal TLS should not pay (perf budget).
  let Ws: typeof WsWebSocket | undefined;
  return (url, headers) =>
    new (Ws ??= (createRequire(import.meta.url)('ws') as { WebSocket: typeof WsWebSocket }).WebSocket)(url, {
      headers,
      ca,
      // Passed through to tls.connect, where `undefined` means "accept" (ws's typing says boolean).
      checkServerIdentity: (() => undefined) as unknown as ClientOptions['checkServerIdentity'],
    }) as unknown as WebSocketLike;
}

/** Session env keys that identify, not authenticate: never redacted from transcripts (task 273). */
export const SESSION_PUBLIC_ENV: ReadonlySet<string> = new Set([
  'VIBEM_RUN_ID',
  'VIBEM_NODE',
  'VIBEM_PROJECT',
  'VIBEM_GIT_USER',
  'VIBEM_GIT_ORIGIN',
  // Git provider base URLs for MCP servers (task 314): addresses, not credentials.
  'VIBEM_GITEA_URL',
  'GITEA_HOST',
]);

export type AgentState = 'idle' | 'connecting' | 'connected' | 'waiting' | 'incompatible' | 'stopped';

export interface NodeAgentOptions {
  /** Master base URL (`http://host:3100`). */
  master: string;
  /** Node token (`node:<id>` scope). */
  token: string;
  hello: () => NodeHelloInfo;
  heartbeat: () => Promise<NodeHeartbeat> | NodeHeartbeat;
  /**
   * The cheap part of a heartbeat (VM-1043: load, CPU, RAM from `/proc`, no Docker or CLI calls). When the full
   * collection misses {@link heartbeatDeadlineMs} (an overloaded host), the node sends the last full heartbeat with
   * these fresh values instead of nothing, so the master does not take it for gone.
   */
  quickHeartbeat?: () => Partial<NodeHeartbeat>;
  /** How long a heartbeat waits for the full collection before it goes out with the quick values (default 5 s). */
  heartbeatDeadlineMs?: number;
  /**
   * Why a configured mount source cannot be mounted now, null = present, undefined = not known (left out; task VM-226:
   * the heartbeat's `mount_sources` for the sources of `mounts.watch`). Default: the run-start rules without the data dir.
   */
  mountCheck?: (source: string) => Promise<string | null | undefined>;
  connect?: WebSocketFactory;
  /** The master's pinned internal CA, for HTTP requests to it (project files, VM-3075). */
  ca?: string;
  /** The node's copies of project files (protocol 51, VM-3075). */
  projectFiles?: Pick<ProjectFilesCache, 'prune' | 'reportAll'>;
  /** First reconnect delay (default 1 s), doubled per failed attempt up to `maxBackoffMs` (default 30 s). */
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  /** A handshake that has not opened after this long counts as failed (default 15 s). */
  connectTimeoutMs?: number;
  /**
   * Liveness (task VM-601): once the master answered a heartbeat with `heartbeat.ack` on a connection, hearing nothing
   * from it for this long closes the socket and reconnects (default 3 heartbeat intervals, at least 30 s). A
   * half-open connection (master gone, NAT/Wi-Fi dropped the flow) otherwise stays OPEN until TCP gives up, hours later.
   */
  livenessTimeoutMs?: number;
  /** 0..1, for the ±20 % jitter (default Math.random). */
  random?: () => number;
  /**
   * A connection closed sooner than this after `welcome` does not reset the reconnect backoff (default 30 s, VM-630):
   * a master that drops the channel right after the replay must not be hammered every second.
   */
  stableAfterMs?: number;
  /** Clock (default Date.now). */
  now?: () => number;
  log?: (msg: string) => void;
  onState?: (state: AgentState) => void;
  /** Transcript spool (task 39): run output is spooled on disk and replayed after every reconnect. */
  spool?: TranscriptSpool;
  /** Node inventory (task 180): sent after every `welcome` and then every `inventoryIntervalMs` (default 60 s). */
  inventory?: () => Promise<NodeInventory>;
  inventoryIntervalMs?: number;
  /** Docker actions requested by the master (protocol 4, task 233); without it they are answered `unsupported`. */
  dockerActions?: DockerActionHandler;
  /** `accounts.wipe` (protocol 5, task 214): removes node-local account logins; without it answered `unsupported`. */
  wipeAccounts?: () => Promise<{ removed: string[]; busy: string[] }>;
  /** `files` (protocol 13, task 167): the read-only file browser; without it `unsupported`. */
  files?: (request: FilesRequest) => Promise<object>;
  /** `git.merge` (protocol 14, task 333): a merge of a generic remote's branches in a throwaway repo; without it `unsupported`. */
  gitMerge?: (msg: NodeGitMergeMessage) => Promise<object>;
  /** `browser.open/close/list` (protocol 15, task 165): built-in browser sessions; without it `unsupported`. */
  browsers?: {
    open(session: NodeBrowserOpenMessage['session']): Promise<NodeBrowserSession>;
    close(id: string): Promise<{ closed: boolean }>;
    list(): NodeBrowserSession[];
  };
  /** `terminal.*` (protocol 21, task 480): PTY sessions in containers; without it `unsupported`. */
  terminals?: Pick<TerminalManager, 'open' | 'close' | 'list' | 'attach'> &
    Partial<Pick<TerminalManager, 'takeReports' | 'history' | 'closeAll'>>;
  /** `run.monitor` (protocol 6, task 183): a snapshot of what a run is doing; without it `unsupported`. */
  runMonitor?: (runId: string) => Promise<RunMonitorSnapshot>;
  /** `mcp.check` (protocol 6, task 137): starts an MCP server and lists its tools; without it `unsupported`. */
  mcpCheck?: (server: McpCheckTarget) => Promise<McpCheckResult>;
  /**
   * `mcp.sidecar` / `mcp.sidecar_stop` (protocol 43, task VM-1058): stdio MCP servers of integrations in memory-capped
   * sidecars; without it `unsupported`.
   */
  mcpSidecars?: Pick<McpSidecars, 'send' | 'stop'>;
  /** `mcp.install` (protocol 9, task 257): installs an MCP server's pinned version into the node data dir. */
  mcpInstall?: (server: NodeMcpInstallSpec) => Promise<{ tool: string; version: string; installed: boolean }>;
  /** `disk.gc` (protocol 6, task 132): frees disk in the SPEC §4.7.1 order; without it answered `unsupported`. */
  diskGc?: (input: GcInput) => Promise<GcResult>;
  /** `docker.leftovers` (protocol 50, VM-3077); without it answered `unsupported`. */
  dockerLeftovers?: (input: LeftoversInput) => Promise<LeftoversOutcome>;
  /** `registry.test` (protocol 29, task VM-206): login, push and pull through a registry; else `unsupported`. */
  registryTest?: (input: RegistryTestInput) => Promise<NodeRegistryTestResult>;
  /**
   * Makes the host's Docker trust the master's CA for its built-in registry (`welcome.registry_ca_host`, task VM-292);
   * absent = the node does nothing about it.
   */
  trustRegistry?: (host: string) => Promise<void>;
  /**
   * `node.remove` (protocol 33, task VM-275): the owner removed this node and wipes the machine. Resolves with the plan
   * (answered to the master first) and starts the teardown itself only afterwards. Only the `vibem-node` daemon sets
   * it — never the master's in-process node.
   */
  removeSelf?: (input: { wipe: boolean }) => Promise<NodeRemoveResult>;
  /**
   * `host.inspect` (protocol 34, task VM-136): one read-only diagnostic command on this machine (a throwaway container,
   * host `/` read-only at `/host`, non-root, no capabilities, no network); its output lines go out as
   * `command.progress` with `stream` while it runs (VM-3036).
   */
  inspectHost?: (input: { command: ProbeCommand; timeout_s: number }, out?: NodeExecOutput) => Promise<ProbeExecResult>;
  /**
   * `node.exec` (protocol 35, task VM-347): one shell command as the node's user or (owner-allowed) as root on the
   * machine; output lines go out as `command.progress` with `stream`, the node token redacted.
   */
  exec?: (input: NodeExecInput, out: NodeExecOutput, signal: AbortSignal) => Promise<NodeExecResult>;
  /**
   * `test_machine.*` (protocol 37, task VM-534): node-managed privileged test machines for runs — create, list, exec
   * (output as `command.progress` with `stream`, the node token redacted), remove and orphan reaping.
   */
  testMachines?: TestMachineHandler;
  /**
   * `node.self_update` (protocol 33, task VM-439): pulls the image and starts the helper that swaps the node container;
   * resolves before the swap. Only the `vibem-node` daemon sets it.
   */
  selfUpdate?: (input: Omit<NodeSelfUpdateMessage, 'type' | 'request_id'>) => Promise<NodeSelfUpdateResult>;
  /**
   * The master refused this node's protocol and offers an update (task VM-448, `NodeUpdateOffer` on the
   * `protocol_mismatch` error): the node pulls the images and replaces its container. Called before the 4426 close.
   */
  onUpdateOffer?: (offer: NodeUpdateOffer) => void;
  /** `node.smoke_run` (task VM-468): the node update smoke's tiny hello run through the run runtime. */
  smokeRun?: (input: { image?: string }) => Promise<NodeSmokeRunResult>;
  /** `node.update_finish` (task VM-465): confirm (remove the kept old container) or restore it. */
  updateFinish?: (ok: boolean) => Promise<NodeUpdateFinishResult>;
  /** `project.purge` (protocol 20, task 452): removes a purged project's data on this node. */
  purgeProject?: (input: PurgeInput) => Promise<PurgeResult>;
  /** `sessions.prune` (protocol 31, task VM-7): deletes provider session files of runs past transcript retention. */
  pruneSessions?: (sessions: NodeSessionsPruneMessage['sessions']) => Promise<NodeSessionsPruneResult>;
  /**
   * `account.login` (protocol 8, task 281): starts a device login and resolves with URL + code; the outcome is
   * reported as `account.login_done`. Without it `unsupported`.
   */
  accountLogin?: (
    account: { id: string; name: string },
    provider: string,
    onDone: (outcome: { ok: boolean; error?: string }) => void,
  ) => Promise<object>;
  /**
   * `account.probe` (protocol 22, task 541): one cheap call with an account to read its provider-reported limits;
   * `secrets` fetches a vault account's credential for the probe id. Without it `unsupported`.
   */
  accountProbe?: (
    input: {
      probeId: string;
      account: { id: string; name: string; node_login: boolean };
      provider: 'claude' | 'codex';
    },
    secrets: () => Promise<Record<string, string>>,
  ) => Promise<object>;
  /**
   * `account.auth_check` (VM-2208, `hello.capabilities.account_auth_check`): is a node login still accepted? Without it
   * `unsupported`.
   */
  accountAuthCheck?: (input: {
    account: { id: string; name: string };
    provider: 'claude' | 'codex';
  }) => Promise<object>;
  /**
   * `account.setup_token*` (protocol 23, task 545): Claude "Log in here" — `claude setup-token` in a throwaway
   * container; `start` resolves with the authorize URL, `code` with the token (sent to the master only). Without it
   * `unsupported`.
   */
  setupToken?: {
    start(loginId: string): Promise<{ url: string; expires_at: string }>;
    code(loginId: string, code: string): Promise<{ token: string }>;
    cancel(loginId: string): Promise<boolean>;
  };
  /**
   * Called when the node's account logins changed (a device login ended, accounts were wiped) so cached facts such as
   * the heartbeat's account list are rescanned at once (task 281: a stale list dropped a fresh login for 5 min).
   */
  onAccountsChanged?: () => void;
  /** `tools.list|update|rollback` (protocol 8, task 211): the node's tool manager; without it `unsupported`. */
  tools?: {
    list(): Promise<object[]>;
    /** `conformance`: run the format-drift check of the new version (task 217; `tools.update.conformance`). */
    update(name: string, version?: string, keep?: readonly string[], opts?: { conformance?: boolean }): Promise<object>;
    rollback(name: string, version?: string): Promise<object>;
  };
  /** `packages.converge|list|gc` (protocol 11, task 297): the node's Nix store; without it `unsupported`. */
  packages?: {
    converge(input: { revision: string; profiles: NodePackageProfileSpec[] }): Promise<object>;
    list(): Promise<object>;
    gc(): Promise<object>;
  };
  /**
   * Allow `requestSecrets` over plain ws:// to a non-loopback master (owner opt-in for a trusted LAN/VPN,
   * `VIBEM_NODE_SECRETS_INSECURE=1`; SECURITY.md G2). Default: only https:// or loopback masters.
   */
  allowInsecureSecrets?: boolean;
  /** How long `requestSecrets` waits for the master (default 30 s). */
  secretsTimeoutMs?: number;
  /** Tunnel targets (task 158): where a run's port is reachable; without it `tunnel.open` is refused. */
  tunnel?: TunnelResolver;
  /**
   * Master-down watchdog (protocol 27, task VM-144): takes `watchdog.config`, its finished outages are reported after
   * every `welcome` (`watchdog.events`) and dropped once the master sends `watchdog.ack`.
   */
  watchdog?: {
    configure(msg: NodeWatchdogConfigMessage): Promise<void> | void;
    pending(): Promise<WatchdogEvent[]> | WatchdogEvent[];
    ack(ids: readonly string[]): Promise<void> | void;
  };
  /** Followed container logs over the tunnel (protocol 10, task 258); without it `logs.open` is refused. */
  containerLogs?: (msg: LogsOpenMessage) => Promise<Readable>;
  /**
   * The node's own log (protocol 36, task VM-470): its buffer goes out on `hello` (with the `node_log` capability), new
   * lines with every heartbeat, and `logs.open` with `source: node` follows it live.
   */
  nodeLog?: { batch(afterSeq?: number): NodeLogBatch; readonly lastSeq: number; follow(tail: number): Readable };
  /**
   * Run sessions (protocol 7, task 268): `start` resolves once the node accepted the run (the session continues in
   * the background and reports through {@link NodeAgent.reportRun}); `stop` resolves false for an unknown run.
   * Without it `run.start`/`run.stop` are answered `unsupported`.
   */
  runs?: {
    start(run: NodeRunStartMessage['run']): Promise<void>;
    stop(runId: string, reason: string, kill?: boolean, keep?: boolean, salvage?: boolean): Promise<boolean>;
    /** Manual control (protocol 12, task 184). */
    control?(runId: string, action: RunControlAction): Promise<RunControlState>;
    /** Push on demand of the run's branch (protocol 28, task VM-154): per-repo results. */
    pushNow?(runId: string): Promise<{ repos: RunPushRepoResult[] }>;
    /** The run branch's local commits per writable repo (protocol 39, task VM-944). */
    gitStatus?(runId: string): Promise<{ repos: RunGitStatusRepo[] }>;
    /** A steer message into the running session (protocol 12, task 316). */
    steer?(
      runId: string,
      text: string,
      by: string,
      attachments?: readonly NodeAttachment[],
    ): Promise<{ delivered: boolean; queued: boolean }>;
    /** A user message into an interactive session (protocol 16, task 359); attachments since protocol 22 (task 537). */
    input?(runId: string, text: string, attachments?: readonly NodeAttachment[], messageId?: string): Promise<void>;
    /** An automation script (protocol 17, task 356): resolves with its exit and output tail. */
    script?(spec: NodeScriptRunMessage['script']): Promise<object>;
    /** `script.release` (protocol 42, VM-1152). */
    releaseScriptWorkspace?(key: string): Promise<object>;
    /** `script.stop` (protocol 42, VM-1152). */
    stopScript?(id: string): Promise<object>;
  };
}

/** Why a session env could not be fetched (`code`: `insecure`, `disconnected`, `timeout`, or the master's code). */
/** The master protocol that answers `secrets.request.adopt` (VM-1661). */
export const ADOPT_PROTOCOL = 47;

/** How long an attachment stream may stay silent before the node gives up (task VM-2106). */
const ATTACHMENT_IDLE_MS = 120_000;

/** An `attachment.fetch` stream: chunks received and not yet consumed, how it ended, its waiter. */
interface AttachmentStream {
  queue: { seq: number; data: Buffer }[];
  done: boolean;
  size?: number;
  error?: Error;
  wake?: (() => void) | undefined;
}

export class SecretsError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'SecretsError';
  }
}

/** Is `master` (an http(s) base URL) https, or a loopback host? */
export function secureMasterUrl(master: string): boolean {
  let url: URL;
  try {
    url = new URL(master);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return true;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '::1' || /^127\./.test(host);
}

const OPEN = 1;
/** How long a sent but unconfirmed report is sent again after a reconnect (VM-1295). */
const UNCONFIRMED_EXIT_MAX_MS = 10 * 60_000;
/** Reports kept until the master confirms them; steps and statuses are not. */
const stored = (msg: { type: string }): msg is StoredReport => msg.type === 'run.exit' || msg.type === 'run.salvaged';
interface LiveScript {
  projectId: string;
  stopping: boolean;
  orphan: boolean;
  ended: Promise<void>;
}
/** How long a script waits for the scripts of a lost connection to stop (their containers get 10 s, then a kill). */
const SCRIPT_ORPHAN_WAIT_MS = 60_000;

/** Transcript bytes of a run sent but not yet acknowledged (task VM-592); the rest waits in the spool. */
export const RUN_EVENT_WINDOW_BYTES = 4 * 1024 * 1024;
/** Largest answer of an MCP sidecar sent back to the master (as the master reads from remote servers). */
export const MCP_SIDECAR_ANSWER_MAX = 4 * 1024 * 1024;
/** A heartbeat waits this long for the full collection, then goes out with the quick values (VM-1043). */
export const HEARTBEAT_DEADLINE_MS = 5_000;
/** Largest `run.event` message (at least one entry). */
export const RUN_EVENT_BATCH_BYTES = 1024 * 1024;

export class NodeAgent {
  private ws: WebSocketLike | undefined;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  /** The last full heartbeat (VM-1043): resent with fresh quick values while a collection is slow. */
  private lastBeat: NodeHeartbeat | undefined;
  /** The collection in progress (VM-1043: one at a time — slow ones must not pile up on an overloaded host). */
  private collecting: { promise: Promise<NodeHeartbeat>; since: number } | undefined;
  /** Mount sources the master asked about (`mounts.watch`, task VM-226). */
  private mountSources: string[] = [];
  private inventoryTimer: NodeJS.Timeout | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private connectTimer: NodeJS.Timeout | undefined;
  /** Liveness (task VM-601): checks every heartbeat interval when the master was last heard. */
  private livenessTimer: NodeJS.Timeout | undefined;
  /** When the current connection last got any message from the master. */
  private lastHeard = 0;
  /** The master answers heartbeats on this connection (`heartbeat.ack`): only then the liveness timeout applies. */
  private acked = false;
  /** Ends the current socket without waiting for its close handshake (set per connection). */
  private abandonSocket: ((reason: string) => void) | undefined;
  private attempt = 0;
  /** When the current connection got its `welcome` (0 = not welcomed). */
  private welcomedAt = 0;
  /** Connections in a row the master closed before they were stable (VM-630). */
  private shortLived = 0;
  private _state: AgentState = 'idle';
  /** Node id from the last `welcome`. */
  nodeId: string | undefined;
  /** How often the agent connected successfully (welcome received). */
  connections = 0;
  /** Highest transcript seq sent per run on the current connection. */
  private readonly sent = new Map<string, number>();
  /** Runs whose transcript is being sent (`true`: flush again when done, more came meanwhile). */
  private readonly flushing = new Map<string, boolean>();
  /** `secrets.request`s waiting for their `secrets.result`. */
  private readonly secretWaits = new Map<
    string,
    { resolve: (msg: NodeSecretsResultMessage) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();
  private requestSeq = 0;
  /** `attachment.fetch` streams waiting for their chunks (protocol 49, task VM-2106). */
  private readonly attachmentStreams = new Map<string, AttachmentStream>();
  /** Tunnel streams of the current connection (task 158). */
  /** Run reports waiting for a connection (task 268). */
  private readonly runReports: (
    NodeRunStatusMessage | NodeRunExitMessage | NodeRunStepMessage | NodeRunSalvagedMessage
  )[] = [];
  /**
   * `run.exit`s and `run.salvaged`s sent on the current connection that the master has not confirmed yet (VM-1295). A socket can be dead
   * without looking dead (a network drop the liveness check notices only after ≥ 30 s): what goes into it is lost.
   * An exit counts as delivered once the master acknowledges a heartbeat sent after it (one ordered channel, one ack per
   * heartbeat). When the connection ends first, the exit is queued again: its run stays in the next `hello`'s
   * `active_runs` and the exit is sent again after `welcome` (the master ignores reports for runs that already ended).
   * Until then they are on disk too (VM-2286, {@link ReportStore}): the next node process sends what this one could not.
   */
  private unconfirmed: { msg: StoredReport; beats: number; at: number }[] = [];
  private readonly reports: ReportStore | undefined;
  /** Heartbeats sent and `heartbeat.ack`s received on the current connection (VM-1295). */
  private beatsSent = 0;
  private beatsAcked = 0;
  /** Protocol agreed in the last `welcome` (`run.step` needs {@link RUN_STEP_PROTOCOL}). */
  private proto = 0;
  /** The newest node log line the master got on this connection (task VM-470). */
  private logSent = 0;
  private tunnel: TunnelHandler | undefined;
  /** Running `node.exec`s by request id (task VM-347): cancelled by the master or when the connection closes. */
  private readonly execs = new Map<string, AbortController>();
  /** Running `test_machine.exec`s by request id (task VM-534). */
  private readonly tmExecs = new Map<string, AbortController>();
  /** Scripts of `script.run` until they ended (VM-2258); `orphan` = their connection is gone, nobody gets the result. */
  private readonly scripts = new Map<string, LiveScript>();
  private readonly tmCopyStreams = new Map<string, PassThrough>();
  private readonly tmCopyAcks = new Map<string, () => void>();
  private readonly tmCopyAborted = new Set<string>();

  constructor(private readonly opts: NodeAgentOptions) {
    // Without a spool dir (tests) reports live in memory only.
    const dir = opts.spool?.reportDir;
    if (dir) this.reports = new ReportStore(dir, (msg) => opts.log?.(msg));
  }

  get state(): AgentState {
    return this._state;
  }

  private setState(state: AgentState): void {
    if (this._state === state) return;
    this._state = state;
    this.opts.onState?.(state);
  }

  start(): void {
    if (this._state !== 'idle' && this._state !== 'stopped') return;
    // Before the first hello, which lists the runs of queued exits.
    const left = this.reports?.load(this.now()) ?? [];
    if (left.length) this.opts.log?.(`${left.length} run report(s) of the previous node process go out again`);
    this.runReports.unshift(...left);
    this.connect();
  }

  stop(): void {
    this.setState('stopped');
    this.clearTimers();
    const ws = this.ws;
    this.ws = undefined;
    ws?.close(1000, 'node stopping');
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /** Delay before reconnect attempt `n` (0-based): 1 s, 2 s, 4 s, … ≤ 30 s, ±20 % jitter. */
  backoffMs(n: number): number {
    const base = Math.min(this.opts.maxBackoffMs ?? 30_000, (this.opts.initialBackoffMs ?? 1000) * 2 ** n);
    const jitter = 0.8 + 0.4 * (this.opts.random ?? Math.random)();
    return Math.round(base * jitter);
  }

  private connect(): void {
    this.setState('connecting');
    const connect = this.opts.connect ?? defaultWebSocketFactory;
    let ws: WebSocketLike;
    try {
      ws = connect(nodeChannelUrl(this.opts.master), {
        authorization: `Bearer ${this.opts.token}`,
        'user-agent': 'vibem-node',
      });
    } catch (err) {
      this.opts.log?.(`connect failed: ${(err as Error).message}`);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    this.beatsSent = 0;
    this.beatsAcked = 0;
    // Each socket ends exactly once: by `close`, by an `error` before it opened (Node 22's WebSocket fires `error`
    // but never `close` when the handshake fails — the socket stays CONNECTING), or by the handshake timeout.
    const ended = (code: number, reason: string) => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.requeueUnconfirmed();
      this.clearTimers();
      if (this._state === 'stopped') return;
      if (code === NODE_WS_CLOSE.protocolMismatch) {
        this.opts.log?.(`master refused the node: ${reason || 'protocol mismatch'} — update the node`);
        this.setState('incompatible');
        return;
      }
      const welcomed = this.welcomedAt;
      this.welcomedAt = 0;
      if (welcomed > 0) {
        if (this.now() - welcomed >= (this.opts.stableAfterMs ?? 30_000)) {
          this.attempt = 0;
          this.shortLived = 0;
        } else this.shortLived++;
      }
      this.opts.log?.(`disconnected (${code}${reason ? ` ${reason}` : ''})`);
      // Logged once per streak: a master that keeps closing right after the welcome (VM-630: an entry it cannot store,
      // 4400 internal error) is a master problem the reconnects cannot fix — back off instead of hammering it.
      if (this.shortLived === 3)
        this.opts.log?.(
          `the master closed the channel ${this.shortLived} times in a row right after connecting (last: ${code}` +
            `${reason ? ` ${reason}` : ''}); backing off up to ${Math.round((this.opts.maxBackoffMs ?? 30_000) / 1000)} s ` +
            'between attempts — check the master log',
        );
      this.scheduleReconnect();
    };
    const abandon = (reason: string) => {
      ended(1006, reason);
      try {
        ws.close();
      } catch {
        // already closing
      }
    };
    this.abandonSocket = abandon;
    this.connectTimer = setTimeout(() => {
      if (ws.readyState !== OPEN) abandon('connect timeout');
    }, this.opts.connectTimeoutMs ?? 15_000);
    ws.onopen = () => {
      if (this.connectTimer) clearTimeout(this.connectTimer);
      this.connectTimer = undefined;
      this.send(this.helloMessage());
    };
    ws.onmessage = (ev) => this.onMessage(ws, ev.data);
    ws.onerror = () => {
      // After open, `close` follows and handles the reconnect; before open it may never come.
      if (ws.readyState !== OPEN) abandon('connect failed');
    };
    ws.onclose = (ev) => ended(ev.code, ev.reason);
  }

  private onMessage(ws: WebSocketLike, data: unknown): void {
    if (ws === this.ws) this.lastHeard = Date.now();
    let raw: unknown;
    try {
      raw = JSON.parse(typeof data === 'string' ? data : String(data));
    } catch {
      return;
    }
    // The update offer (task VM-448) is read from the raw message, never through the union: it must reach a node of
    // any protocol, whatever else changed in the messages.
    const r = raw as { type?: unknown; code?: unknown; update?: unknown } | null;
    if (r?.type === 'error' && r.code === 'protocol_mismatch' && r.update !== undefined) {
      const offer = NodeUpdateOffer.safeParse(r.update);
      if (offer.success && this.opts.onUpdateOffer) {
        this.opts.log?.(`master: protocol mismatch; it offers an update to ${offer.data.image}`);
        this.opts.onUpdateOffer(offer.data);
      }
    }
    const parsed = MasterToNodeMessage.safeParse(raw);
    if (!parsed.success) return;
    const msg = parsed.data;
    if (msg.type === 'error') {
      this.opts.log?.(`master: ${msg.code}: ${msg.message}`);
      return;
    }
    if (msg.type === 'watchdog.config') {
      void Promise.resolve(this.opts.watchdog?.configure(msg)).catch((err: Error) =>
        this.opts.log?.(`watchdog: ${err.message}`),
      );
      return;
    }
    if (msg.type === 'heartbeat.ack') {
      if (ws === this.ws) {
        this.acked = true;
        this.beatsAcked++;
        const open = this.unconfirmed;
        this.unconfirmed = open.filter((e) => e.beats >= this.beatsAcked);
        for (const e of open) if (e.beats < this.beatsAcked) this.reports?.drop(e.msg);
      }
      return;
    }
    if (msg.type === 'mounts.watch') {
      this.mountSources = [...new Set(msg.sources)];
      return;
    }
    if (msg.type === 'watchdog.ack') {
      void Promise.resolve(this.opts.watchdog?.ack(msg.ids)).catch((err: Error) =>
        this.opts.log?.(`watchdog: ${err.message}`),
      );
      return;
    }
    if (msg.type === 'run.ack') {
      // The window has room again: the run's next entries go out (VM-592).
      void this.opts.spool
        ?.ack(msg.run_id, msg.seq)
        .then(() => this.flush(msg.run_id))
        .catch((err: Error) => this.opts.log?.(`spool: ${err.message}`));
      return;
    }
    if (msg.type === 'docker.action') {
      void this.dockerAction(ws, msg);
      return;
    }
    if (msg.type === 'attachment.chunk' || msg.type === 'attachment.end') {
      const st = this.attachmentStreams.get(msg.request_id);
      if (!st) return;
      if (msg.type === 'attachment.chunk') st.queue.push({ seq: msg.seq, data: Buffer.from(msg.data, 'base64') });
      else if (msg.ok) {
        st.done = true;
        if (msg.size !== undefined) st.size = msg.size;
      } else st.error = new Error(msg.error?.message ?? 'the master could not stream the attachment');
      st.wake?.();
      return;
    }
    if (msg.type === 'secrets.result') {
      const wait = this.secretWaits.get(msg.request_id);
      if (wait) {
        this.secretWaits.delete(msg.request_id);
        clearTimeout(wait.timer);
        wait.resolve(msg);
      }
      return;
    }
    if (msg.type === 'accounts.wipe') {
      const wipe = this.opts.wipeAccounts;
      void this.command(
        ws,
        msg.request_id,
        wipe &&
          (() =>
            wipe().finally(() => {
              this.accountsChanged();
            })),
        'this node has no account store',
      );
      return;
    }
    if (msg.type === 'files') {
      const files = this.opts.files;
      const request = msg.request;
      void this.command(ws, msg.request_id, files && (() => files(request)), 'this node has no file browser');
      return;
    }
    if (msg.type === 'git.merge') {
      const merge = this.opts.gitMerge;
      void this.command(ws, msg.request_id, merge && (() => merge(msg)), 'this node cannot merge branches');
      return;
    }
    if (msg.type === 'browser.open' || msg.type === 'browser.close' || msg.type === 'browser.list') {
      const b = this.opts.browsers;
      const run =
        b &&
        (msg.type === 'browser.open'
          ? () => b.open(msg.session)
          : msg.type === 'browser.close'
            ? () => b.close(msg.id)
            : () => Promise.resolve({ sessions: b.list() }));
      void this.command(ws, msg.request_id, run, 'this node has no browser sessions');
      return;
    }
    if (msg.type === 'terminal.history') {
      const t = this.opts.terminals;
      const id = msg.id;
      void this.command(ws, msg.request_id, t?.history && (() => t.history!(id)), 'this node has no terminal history');
      return;
    }
    if (msg.type === 'terminal.open' || msg.type === 'terminal.close' || msg.type === 'terminal.list') {
      const t = this.opts.terminals;
      const run =
        t &&
        (msg.type === 'terminal.open'
          ? () => t.open(msg.terminal)
          : msg.type === 'terminal.close'
            ? () => t.close(msg.id)
            : () => Promise.resolve({ terminals: t.list(), ...(t.takeReports?.(msg.ack) ?? { ended: [], kept: [] }) }));
      void this.command(ws, msg.request_id, run, 'this node has no terminals');
      return;
    }
    if (msg.type === 'run.monitor') {
      const monitor = this.opts.runMonitor;
      const runId = msg.run_id;
      void this.command(ws, msg.request_id, monitor && (() => monitor(runId)), 'this node has no run monitor');
      return;
    }
    if (msg.type === 'run.start') {
      const runs = this.opts.runs;
      const run = msg.run;
      this.forgetReports(run.id);
      void this.command(
        ws,
        msg.request_id,
        runs && (() => runs.start(run).then(() => ({ accepted: true }))),
        'this node cannot run sessions',
      );
      return;
    }
    if (msg.type === 'script.run') {
      const script = this.opts.runs?.script?.bind(this.opts.runs);
      const spec = msg.script;
      void this.command(
        ws,
        msg.request_id,
        script && (() => this.runScript(spec, script)),
        'this node cannot run automation scripts',
      );
      return;
    }
    if (msg.type === 'script.release') {
      const release = this.opts.runs?.releaseScriptWorkspace?.bind(this.opts.runs);
      const { key } = msg;
      void this.command(
        ws,
        msg.request_id,
        release && (() => release(key)),
        'this node has no shared script workspaces',
      );
      return;
    }
    if (msg.type === 'script.stop') {
      const stop = this.opts.runs?.stopScript?.bind(this.opts.runs);
      const { id } = msg;
      const live = this.scripts.get(id);
      if (live && stop) live.stopping = true;
      void this.command(ws, msg.request_id, stop && (() => stop(id)), 'this node cannot stop automation scripts');
      return;
    }
    if (msg.type === 'run.input') {
      const input = this.opts.runs?.input?.bind(this.opts.runs);
      const { run_id, text, attachments, message_id } = msg;
      void this.command(
        ws,
        msg.request_id,
        input && (() => input(run_id, text, attachments ?? [], message_id).then(() => ({ delivered: true }))),
        'this node has no interactive sessions',
      );
      return;
    }
    if (msg.type === 'run.steer') {
      const steer = this.opts.runs?.steer?.bind(this.opts.runs);
      const { run_id, text, by, attachments } = msg;
      void this.command(
        ws,
        msg.request_id,
        steer && (() => steer(run_id, text, by, attachments ?? [])),
        'this node cannot steer runs',
      );
      return;
    }
    if (msg.type === 'run.control') {
      const control = this.opts.runs?.control?.bind(this.opts.runs);
      const { run_id, control: action } = msg;
      void this.command(
        ws,
        msg.request_id,
        control && (() => control(run_id, action)),
        'this node cannot control runs',
      );
      return;
    }
    if (msg.type === 'run.push') {
      const pushNow = this.opts.runs?.pushNow?.bind(this.opts.runs);
      const { run_id } = msg;
      void this.command(ws, msg.request_id, pushNow && (() => pushNow(run_id)), 'this node cannot push runs on demand');
      return;
    }
    if (msg.type === 'run.git_status') {
      const gitStatus = this.opts.runs?.gitStatus?.bind(this.opts.runs);
      const { run_id } = msg;
      void this.command(
        ws,
        msg.request_id,
        gitStatus && (() => gitStatus(run_id)),
        'this node cannot read run branches while they run',
      );
      return;
    }
    if (msg.type === 'run.stop') {
      const runs = this.opts.runs;
      const { run_id, reason, kill, keep, salvage } = msg;
      void this.command(
        ws,
        msg.request_id,
        runs &&
          (async () => {
            if (!(await runs.stop(run_id, reason, kill === true, keep === true, salvage === true))) {
              throw new Error(`run ${run_id} is not active on this node`);
            }
            return { stopping: true };
          }),
        'this node cannot run sessions',
      );
      return;
    }
    if (msg.type === 'mcp.check') {
      const check = this.opts.mcpCheck;
      const server = msg.server;
      void this.command(ws, msg.request_id, check && (() => check(server)), 'this node cannot check MCP servers');
      return;
    }
    if (msg.type === 'mcp.sidecar') {
      const sidecars = this.opts.mcpSidecars;
      const { sidecar, message, timeout_ms } = msg;
      const handler =
        sidecars &&
        (async () => {
          // The credential travels in the message: only over a secure channel (or the explicit opt-in), like secrets.
          if (
            Object.keys(sidecar.secret_env).length > 0 &&
            !this.opts.allowInsecureSecrets &&
            !secureMasterUrl(this.opts.master)
          ) {
            throw Object.assign(new Error('the MCP sidecar credential needs a secure channel to the master'), {
              code: 'insecure',
            });
          }
          const answer = await sidecars.send(sidecar, message, timeout_ms);
          if (answer !== null && JSON.stringify(answer).length > MCP_SIDECAR_ANSWER_MAX) {
            throw Object.assign(new Error('the MCP server answered too much'), { code: 'result_too_large' });
          }
          return { answer };
        });
      void this.command(ws, msg.request_id, handler, 'this node cannot run MCP sidecars');
      return;
    }
    if (msg.type === 'mcp.sidecar_stop') {
      const sidecars = this.opts.mcpSidecars;
      const key = msg.key;
      void this.command(
        ws,
        msg.request_id,
        sidecars && (async () => ({ stopped: await sidecars.stop(key) })),
        'this node cannot run MCP sidecars',
      );
      return;
    }
    if (msg.type === 'mcp.install') {
      const install = this.opts.mcpInstall;
      const server = msg.server;
      void this.command(ws, msg.request_id, install && (() => install(server)), 'this node cannot install MCP servers');
      return;
    }
    if (msg.type === 'account.login') {
      const login = this.opts.accountLogin;
      const accountId = msg.account_id;
      const handler =
        login &&
        (() =>
          login({ id: accountId, name: msg.name }, msg.provider, (outcome) => {
            if (this.ws?.readyState === OPEN)
              this.send({ type: 'account.login_done', account_id: accountId, ...outcome });
            this.accountsChanged();
          }));
      void this.command(ws, msg.request_id, handler, 'this node cannot run account logins');
      return;
    }
    if (
      msg.type === 'account.setup_token' ||
      msg.type === 'account.setup_token_code' ||
      msg.type === 'account.setup_token_cancel'
    ) {
      const st = this.opts.setupToken;
      const handler =
        st &&
        (msg.type === 'account.setup_token'
          ? () => st.start(msg.login_id)
          : msg.type === 'account.setup_token_code'
            ? () => st.code(msg.login_id, msg.code)
            : async () => ({ cancelled: await st.cancel(msg.login_id) }));
      void this.command(ws, msg.request_id, handler, 'this node cannot run Claude logins');
      return;
    }
    if (msg.type === 'account.probe') {
      const probe = this.opts.accountProbe;
      const probeId = msg.probe_id;
      const input = { probeId, account: msg.account, provider: msg.provider };
      const handler = probe && (() => probe(input, () => this.requestSecrets(probeId)));
      void this.command(ws, msg.request_id, handler, 'this node cannot probe accounts');
      return;
    }
    if (msg.type === 'account.auth_check') {
      const check = this.opts.accountAuthCheck;
      const input = { account: msg.account, provider: msg.provider };
      void this.command(ws, msg.request_id, check && (() => check(input)), 'this node cannot check account logins');
      return;
    }
    if (msg.type === 'tools.list' || msg.type === 'tools.update' || msg.type === 'tools.rollback') {
      const tools = this.opts.tools;
      const version = 'version' in msg && msg.version ? msg.version : undefined;
      const handler =
        tools &&
        (msg.type === 'tools.list'
          ? async () => ({ tools: await tools.list() })
          : msg.type === 'tools.update'
            ? () => tools.update(msg.name, version, msg.keep ?? [], { conformance: msg.conformance === true })
            : () => tools.rollback(msg.name, version));
      void this.command(ws, msg.request_id, handler, 'this node cannot manage tools');
      return;
    }
    if (msg.type === 'packages.converge' || msg.type === 'packages.list' || msg.type === 'packages.gc') {
      const pkgs = this.opts.packages;
      const handler =
        pkgs &&
        (msg.type === 'packages.converge'
          ? () => pkgs.converge({ revision: msg.revision, profiles: msg.profiles })
          : msg.type === 'packages.list'
            ? () => pkgs.list()
            : () => pkgs.gc());
      void this.command(ws, msg.request_id, handler, 'this node cannot manage packages');
      return;
    }
    if (msg.type === 'inventory.request') {
      const handler = this.opts.inventory && (() => this.reportInventory(ws).then(() => ({})));
      void this.command(ws, msg.request_id, handler, 'this node reports no inventory');
      return;
    }
    if (msg.type === 'project.purge') {
      const purge = this.opts.purgeProject;
      const input = { project_id: msg.project_id, slug: msg.slug };
      void this.command(ws, msg.request_id, purge && (() => purge(input)), 'this node cannot purge projects');
      return;
    }
    if (msg.type === 'project_files.prune') {
      const files = this.opts.projectFiles;
      const { project_id, rev } = msg;
      void this.command(
        ws,
        msg.request_id,
        files && (() => files.prune(project_id, rev)),
        'this node keeps no project files',
      );
      return;
    }
    if (msg.type === 'host.inspect') {
      const inspect = this.opts.inspectHost;
      const input = { command: msg.command, timeout_s: msg.timeout_s };
      const requestId = msg.request_id;
      const out: NodeExecOutput = (stream, lines) => {
        if (this.ws === ws && ws.readyState === OPEN) this.sendOutput(requestId, stream, lines);
      };
      void this.command(ws, requestId, inspect && (() => inspect(input, out)), 'this node cannot inspect its host');
      return;
    }
    if (msg.type === 'node.remove') {
      const remove = this.opts.removeSelf;
      const input = { wipe: msg.wipe };
      void this.command(ws, msg.request_id, remove && (() => remove(input)), 'this node cannot remove itself');
      return;
    }
    if (msg.type === 'node.self_update') {
      const update = this.opts.selfUpdate;
      const { type: _t, request_id: _r, ...input } = msg;
      void this.command(ws, msg.request_id, update && (() => update(input)), 'this node cannot update itself');
      return;
    }
    if (msg.type === 'node.smoke_run') {
      const run = this.opts.smokeRun;
      const input = msg.image ? { image: msg.image } : {};
      void this.command(ws, msg.request_id, run && (() => run(input)), 'this node cannot start a hello run');
      return;
    }
    if (msg.type === 'node.update_finish') {
      const finish = this.opts.updateFinish;
      const ok = msg.ok;
      void this.command(ws, msg.request_id, finish && (() => finish(ok)), 'this node cannot finish an update');
      return;
    }
    if (msg.type === 'sessions.prune') {
      const prune = this.opts.pruneSessions;
      const sessions = msg.sessions;
      void this.command(ws, msg.request_id, prune && (() => prune(sessions)), 'this node cannot prune sessions');
      return;
    }
    if (msg.type === 'registry.test') {
      const test = this.opts.registryTest;
      const { type: _t, request_id: _r, registry_ca_host: caHost, ...input } = msg;
      void this.command(
        ws,
        msg.request_id,
        test && (() => this.trustFirst(caHost).then(() => test(input))),
        'this node cannot test registries',
      );
      return;
    }
    if (msg.type === 'node.exec') {
      const exec = this.opts.exec;
      const { type: _t, request_id: requestId, ...input } = msg;
      const abort = new AbortController();
      const out: NodeExecOutput = (stream, lines) => {
        if (this.ws === ws && ws.readyState === OPEN) this.sendOutput(requestId, stream, lines);
      };
      if (exec) this.execs.set(requestId, abort);
      void this.command(
        ws,
        requestId,
        exec && (() => exec(input, out, abort.signal).finally(() => this.execs.delete(requestId))),
        'this node cannot run commands',
      );
      return;
    }
    if (
      msg.type === 'test_machine.create' ||
      msg.type === 'test_machine.list' ||
      msg.type === 'test_machine.exec' ||
      msg.type === 'test_machine.exec_cancel' ||
      msg.type === 'test_machine.remove' ||
      msg.type === 'test_machine.reap' ||
      msg.type === 'test_machine.copy.start' ||
      msg.type === 'test_machine.copy.input' ||
      msg.type === 'test_machine.copy.finish' ||
      msg.type === 'test_machine.copy.abort' ||
      msg.type === 'test_machine.copy.ack'
    ) {
      this.onTestMachine(ws, msg);
      return;
    }
    if (msg.type === 'node.exec_cancel') {
      this.execs.get(msg.request_id)?.abort('cancel');
      return;
    }
    if (msg.type === 'docker.leftovers') {
      const run = this.opts.dockerLeftovers;
      const { dry_run, kinds } = msg;
      void this.command(ws, msg.request_id, run && (() => run({ dry_run, kinds })), 'this node has no Docker clean-up');
      return;
    }
    if (msg.type === 'disk.gc') {
      const gc = this.opts.diskGc;
      const { type: _t, request_id: _r, ...input } = msg;
      void this.command(ws, msg.request_id, gc && (() => gc(input)), 'this node has no disk GC');
      return;
    }
    if (
      msg.type === 'tunnel.open' ||
      msg.type === 'logs.open' ||
      msg.type === 'terminal.attach' ||
      msg.type === 'tunnel.data' ||
      msg.type === 'tunnel.end' ||
      msg.type === 'tunnel.ack' ||
      msg.type === 'tunnel.error'
    ) {
      const t = msg;
      if (
        (t.type === 'tunnel.open' && !this.opts.tunnel) ||
        (t.type === 'logs.open' && t.source !== 'node' && !this.opts.containerLogs) ||
        (t.type === 'logs.open' && t.source === 'node' && !this.opts.nodeLog) ||
        (t.type === 'terminal.attach' && !this.opts.terminals)
      ) {
        this.send({
          type: 'tunnel.error',
          stream_id: t.stream_id,
          code: 'unsupported',
          message:
            t.type === 'logs.open'
              ? t.source === 'node'
                ? 'this node does not keep its own log'
                : 'this node does not follow container logs'
              : t.type === 'terminal.attach'
                ? 'this node has no terminals'
                : 'no tunnel on this node',
        });
        return;
      }
      const resolve = this.opts.tunnel;
      this.tunnel ??= new TunnelHandler({
        resolve: resolve ?? (() => Promise.reject(new Error('no tunnel on this node'))),
        ...(this.opts.containerLogs || this.opts.nodeLog ? { logs: (m: LogsOpenMessage) => this.openLogs(m) } : {}),
        ...(this.opts.terminals ? { terminal: this.opts.terminals.attach.bind(this.opts.terminals) } : {}),
        send: (m) => {
          if (this.ws === ws) this.send(m);
        },
        ...(this.opts.log ? { log: this.opts.log } : {}),
      });
      this.tunnel.handle(t);
      return;
    }
    this.nodeId = msg.node_id;
    this.proto = msg.proto;
    // The backoff resets only once the connection proved stable (see `ended`): a welcome alone does not.
    this.welcomedAt = this.now();
    this.connections++;
    this.setState('connected');
    for (const report of this.runReports.splice(0)) {
      if (this.reportable(report)) this.sendReport(report);
      else if (stored(report)) this.reports?.drop(report);
    }
    const every = msg.heartbeat_interval_ms > 0 ? msg.heartbeat_interval_ms : NODE_HEARTBEAT_INTERVAL_MS;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    const beat = () => void this.beat(ws);
    beat();
    this.heartbeatTimer = setInterval(beat, every);
    this.heartbeatTimer.unref?.();
    this.watchLiveness(ws, every);
    if (this.opts.inventory) {
      if (this.inventoryTimer) clearInterval(this.inventoryTimer);
      const report = () => void this.reportInventory(ws);
      report();
      this.inventoryTimer = setInterval(report, this.opts.inventoryIntervalMs ?? NODE_INVENTORY_INTERVAL_MS);
      this.inventoryTimer.unref?.();
    }
    // Replay what the master has not acknowledged (it skips seqs it already stored).
    this.sent.clear();
    void this.replay();
    if (this.opts.watchdog && this.proto >= WATCHDOG_PROTOCOL) void this.reportWatchdog(ws);
    // The master answers with what the copies should drop: changes made while this node was away.
    void this.opts.projectFiles
      ?.reportAll()
      .catch((err: Error) => this.opts.log?.(`listing the project files failed: ${err.message}`));
    if (msg.registry_ca_host && this.opts.trustRegistry) {
      const host = msg.registry_ca_host;
      void this.opts
        .trustRegistry(host)
        .catch((err: Error) =>
          this.opts.log?.(`registry ${host}: could not install the master's CA into Docker's certs.d: ${err.message}`),
        );
    }
  }

  /**
   * Makes Docker trust the master's CA for its built-in registry before a registry operation (VM-451). A failure is
   * logged (and shown as a progress line) but does not stop the operation: the CA may be there by hand, and a login
   * that fails on the certificate names the file to create.
   */
  private async trustFirst(host: string | undefined, line?: (text: string) => void): Promise<void> {
    if (!host || !this.opts.trustRegistry) return;
    try {
      await this.opts.trustRegistry(host);
      line?.(`registry ${host}: Docker trusts the master's CA (certs.d)`);
    } catch (err) {
      const text = `registry ${host}: could not install the master's CA into Docker's certs.d: ${(err as Error).message}`;
      this.opts.log?.(text);
      line?.(text);
    }
  }

  /** Reports the watchdog's finished outages to the master that is back (task VM-144). */
  private async reportWatchdog(ws: WebSocketLike): Promise<void> {
    try {
      const events = await this.opts.watchdog!.pending();
      if (events.length > 0 && this.ws === ws && this._state === 'connected') {
        this.send({ type: 'watchdog.events', events: events.slice(0, 100) });
      }
    } catch (err) {
      this.opts.log?.(`watchdog: ${(err as Error).message}`);
    }
  }

  /** Runs a `docker.action` and answers with `docker.result`; a change is followed by a fresh inventory report. */
  private async dockerAction(ws: WebSocketLike, msg: NodeDockerActionMessage): Promise<void> {
    const handler = this.opts.dockerActions;
    const outcome: DockerActionOutcome = handler
      ? await handler(msg).catch((err: unknown) => ({
          ok: false,
          error: { code: 'failed', message: String((err as Error)?.message ?? err).slice(0, 2000) },
        }))
      : { ok: false, error: { code: 'unsupported', message: 'this node does not run Docker actions' } };
    if (this.ws === ws && ws.readyState === OPEN) {
      this.send({ type: 'docker.result', request_id: msg.request_id, ...outcome });
    }
    if (outcome.ok && isMutatingAction(msg.action)) void this.reportInventory(ws);
  }

  /** Runs a node command and answers `command.result` (`unsupported` without a handler). */
  /** `test_machine.*` (protocol 37, task VM-534). */
  private onTestMachine(ws: WebSocketLike, msg: TestMachineMessage): void {
    const tm = this.opts.testMachines;
    const no = 'this node has no test machines';
    if (msg.type === 'test_machine.copy.input') {
      void this.writeTestMachineCopyInput(ws, msg);
      return;
    }
    if (msg.type === 'test_machine.copy.finish') {
      this.tmCopyStreams.get(msg.request_id)?.end();
      return;
    }
    if (msg.type === 'test_machine.copy.abort') {
      this.tmCopyAborted.add(msg.request_id);
      this.tmCopyStreams.get(msg.request_id)?.destroy(new Error('copy aborted'));
      this.tmCopyStreams.delete(msg.request_id);
      for (const [key, resolve] of this.tmCopyAcks) {
        if (key.startsWith(`${msg.request_id}:`)) {
          resolve();
          this.tmCopyAcks.delete(key);
        }
      }
      return;
    }
    if (msg.type === 'test_machine.copy.ack') {
      const key = `${msg.request_id}:${msg.seq}`;
      this.tmCopyAcks.get(key)?.();
      this.tmCopyAcks.delete(key);
      return;
    }
    if (msg.type === 'test_machine.copy.start') {
      this.startTestMachineCopy(ws, msg, tm, no);
      return;
    }
    if (msg.type === 'test_machine.exec_cancel') {
      this.tmExecs.get(msg.request_id)?.abort('cancel');
      return;
    }
    if (msg.type === 'test_machine.create') {
      const { request_id: _r, type: _t, ...input } = msg;
      void this.command(ws, msg.request_id, tm && (() => tm.create(input)), no);
      return;
    }
    if (msg.type === 'test_machine.list') {
      const runId = msg.run_id;
      void this.command(ws, msg.request_id, tm && (async () => ({ items: await tm.list(runId) })), no);
      return;
    }
    if (msg.type === 'test_machine.remove') {
      const { run_id: runId, id } = msg;
      void this.command(ws, msg.request_id, tm && (() => tm.remove(runId, id)), no);
      return;
    }
    if (msg.type === 'test_machine.reap') {
      const active = new Set(msg.active_runs);
      void this.command(ws, msg.request_id, tm && (() => tm.reap(active)), no);
      return;
    }
    const { request_id: requestId, type: _t, ...input } = msg;
    const abort = new AbortController();
    const out: NodeExecOutput = (stream, lines) => {
      if (this.ws === ws && ws.readyState === OPEN) this.sendOutput(requestId, stream, lines);
    };
    if (tm) this.tmExecs.set(requestId, abort);
    void this.command(
      ws,
      requestId,
      tm && (() => tm.exec(input, out, abort.signal).finally(() => this.tmExecs.delete(requestId))),
      no,
    );
  }

  /** Sends output lines of a command; a line too long for one message goes in pieces (`continues`). */
  private sendOutput(request_id: string, stream: 'stdout' | 'stderr', lines: string[]): void {
    // The node's own token never leaves in a command's output (`cat` of its config, `env` of a root shell).
    const token = this.opts.token;
    const clean = token && token.length >= 8 ? lines.map((l) => l.split(token).join(REDACTED)) : lines;
    const send = (part: string[], continues = false) =>
      this.send({
        type: 'command.progress',
        request_id,
        percent: null,
        lines: part,
        stream,
        ...(continues ? { continues } : {}),
      });
    let batch: string[] = [];
    for (const line of clean) {
      let at = 0;
      for (; line.length - at > COMMAND_LINE_MAX; at += COMMAND_LINE_MAX) {
        send([...batch, line.slice(at, at + COMMAND_LINE_MAX)], true);
        batch = [];
      }
      batch.push(line.slice(at));
    }
    if (batch.length) send(batch);
  }

  private startTestMachineCopy(
    ws: WebSocketLike,
    msg: NodeTestMachineCopyStartMessage,
    tm: TestMachineHandler | undefined,
    unavailable: string,
  ): void {
    if (msg.direction === 'in') {
      const stream = new PassThrough({ highWaterMark: TEST_MACHINE_COPY_CHUNK_BYTES });
      this.tmCopyStreams.set(msg.request_id, stream);
      void this.command(
        ws,
        msg.request_id,
        tm &&
          (async () => {
            try {
              await tm.copyIn({ run_id: msg.run_id, id: msg.id, path: msg.path }, stream);
              return { copied: true };
            } finally {
              this.tmCopyStreams.delete(msg.request_id);
              this.tmCopyAborted.delete(msg.request_id);
            }
          }),
        unavailable,
      );
      return;
    }
    void this.command(
      ws,
      msg.request_id,
      tm &&
        (async () => {
          const archive = await tm.copyOut({ run_id: msg.run_id, id: msg.id, path: msg.path });
          let seq = 0;
          let bytes = 0;
          try {
            for await (const part of archive) {
              const chunk = Buffer.from(part);
              for (let at = 0; at < chunk.length; at += TEST_MACHINE_COPY_CHUNK_BYTES) {
                const data = chunk.subarray(at, at + TEST_MACHINE_COPY_CHUNK_BYTES);
                const key = `${msg.request_id}:${seq}`;
                const ack = new Promise<void>((resolve) => this.tmCopyAcks.set(key, resolve));
                if (this.ws === ws && ws.readyState === OPEN) {
                  this.send({
                    type: 'command.progress',
                    request_id: msg.request_id,
                    percent: null,
                    lines: [`tmcopy:${seq}:${data.toString('base64')}`],
                  });
                }
                await ack;
                if (this.tmCopyAborted.has(msg.request_id)) throw new Error('copy aborted');
                bytes += data.length;
                seq++;
              }
            }
          } finally {
            this.tmCopyAborted.delete(msg.request_id);
            for (const key of this.tmCopyAcks.keys()) {
              if (key.startsWith(`${msg.request_id}:`)) this.tmCopyAcks.delete(key);
            }
          }
          return { bytes };
        }),
      unavailable,
    );
  }

  private async writeTestMachineCopyInput(ws: WebSocketLike, msg: NodeTestMachineCopyInputMessage): Promise<void> {
    const stream = this.tmCopyStreams.get(msg.request_id);
    if (!stream) return;
    try {
      const writable = stream.write(Buffer.from(msg.data, 'base64'));
      if (!writable) await once(stream, 'drain');
    } catch {
      return;
    }
    if (this.ws === ws && ws.readyState === OPEN) {
      this.send({
        type: 'command.progress',
        request_id: msg.request_id,
        percent: null,
        lines: [`tmcopy-ack:${msg.seq}`],
      });
    }
  }

  private async command(
    ws: WebSocketLike,
    requestId: string,
    handler: (() => Promise<object>) | undefined,
    unsupported: string,
  ): Promise<void> {
    let outcome: { ok: boolean; result?: Record<string, unknown>; error?: { code: string; message: string } };
    if (!handler) outcome = { ok: false, error: { code: 'unsupported', message: unsupported } };
    else {
      try {
        outcome = { ok: true, result: { ...(await handler()) } };
      } catch (err) {
        // Typed errors (e.g. ToolError `smoke_failed`) keep their lower-case code; anything else is `failed`.
        const code = (err as { code?: unknown } | null)?.code;
        outcome = {
          ok: false,
          error: {
            code: typeof code === 'string' && /^[a-z_]{1,32}$/.test(code) ? code : 'failed',
            message: String((err as Error)?.message ?? err).slice(0, 2000),
          },
        };
      }
    }
    if (this.ws === ws && ws.readyState === OPEN)
      this.send({ type: 'command.result', request_id: requestId, ...outcome });
  }

  /**
   * The env of a run's session from the master (protocol 5, task 214; SPEC §17.30.1). Values stay in memory: they are
   * registered with the spool, which redacts them from the run's transcript before anything is written to disk.
   * Throws {@link SecretsError}: `insecure` (plain ws:// to a non-loopback master without the opt-in), `disconnected`,
   * `timeout`, or the master's refusal (`not_found`, `forbidden`).
   */
  async requestSecrets(runId: string, opts: { adopt?: boolean } = {}): Promise<Record<string, string>> {
    if (!this.opts.allowInsecureSecrets && !secureMasterUrl(this.opts.master)) {
      throw new SecretsError(
        'insecure',
        'session secrets need an https:// master URL (or a loopback master); set VIBEM_NODE_SECRETS_INSECURE=1 only on a trusted network',
      );
    }
    const ws = this.ws;
    if (this._state !== 'connected' || !ws || ws.readyState !== OPEN) {
      throw new SecretsError('disconnected', 'the node is not connected to the master');
    }
    // A re-adopted run (VM-1661) must keep its run token: an older master would revoke it and mint a new one.
    if (opts.adopt && this.proto < ADOPT_PROTOCOL) {
      throw new SecretsError(
        'unsupported',
        `the master (protocol ${this.proto}) cannot hand a re-adopted run its env without a new run token (protocol ${ADOPT_PROTOCOL})`,
      );
    }
    const requestId = `s${++this.requestSeq}-${runId}`.slice(0, 64);
    const res = await new Promise<NodeSecretsResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.secretWaits.delete(requestId);
        reject(new SecretsError('timeout', 'the master did not answer the secrets request in time'));
      }, this.opts.secretsTimeoutMs ?? 30_000);
      timer.unref?.();
      this.secretWaits.set(requestId, { resolve, reject, timer });
      this.send({
        type: 'secrets.request',
        request_id: requestId,
        run_id: runId,
        ...(opts.adopt ? { adopt: true } : {}),
      });
    });
    if (!res.ok || !res.env) {
      throw new SecretsError(
        res.error?.code ?? 'failed',
        res.error?.message ?? 'the master refused the secrets request',
      );
    }
    // Identity values (run id, node id, project slug, git user/origin) stay readable in transcripts (task 273); every
    // other value — tokens, vault secrets, credentials, whatever their names — is redacted.
    this.opts.spool?.setSecrets(
      runId,
      Object.entries(res.env)
        .filter(([key]) => !SESSION_PUBLIC_ENV.has(key))
        .map(([, value]) => value),
    );
    return res.env;
  }

  /**
   * Records one provider output line of a run with its normalised events (spooled on disk first) and sends it when
   * connected; otherwise it goes out with the replay after the next `welcome`.
   */
  async runEvent(
    runId: string,
    line: string,
    events: readonly { kind: string; [k: string]: unknown }[],
  ): Promise<void> {
    const spool = this.requireSpool();
    await spool.append(runId, line, events);
    this.flush(runId);
  }

  /** A run this node re-adopts after a restart (VM-1661): its transcript continues with the next seq. */
  adoptTranscript(runId: string): void {
    this.requireSpool().reopen(runId);
  }

  /** A resumed run continues its transcript after the seq the master already stores (task 360). */
  async continueTranscript(runId: string, seq: number): Promise<void> {
    await this.requireSpool().continueFrom(runId, seq);
    if (seq > (this.sent.get(runId) ?? 0)) this.sent.set(runId, seq);
  }

  /** The run produced its last line; the spool forgets it once the master acknowledged everything. */
  async closeRun(runId: string): Promise<void> {
    await this.requireSpool().close(runId);
  }

  private requireSpool(): TranscriptSpool {
    if (!this.opts.spool) throw new Error('node agent has no transcript spool');
    return this.opts.spool;
  }

  private async replay(): Promise<void> {
    const spool = this.opts.spool;
    if (!spool) return;
    try {
      await spool.load();
      for (const runId of spool.pendingRunIds()) this.flush(runId);
    } catch (err) {
      this.opts.log?.(`transcript replay failed: ${(err as Error).message}`);
    }
  }

  /**
   * Sends the spooled entries of a run that this connection has not sent yet, in order and in batches — at most
   * {@link RUN_EVENT_WINDOW_BYTES} not yet acknowledged (task VM-592): a slow or stuck master holds the rest in the
   * spool's files instead of the agent's memory, and each `run.ack` sends the next. One loop per run at a time.
   */
  private flush(runId: string): void {
    if (this.flushing.has(runId)) {
      this.flushing.set(runId, true);
      return;
    }
    this.flushing.set(runId, false);
    void this.flushLoop(runId)
      .catch((err: Error) => this.opts.log?.(`transcript send failed: ${err.message}`))
      .finally(() => {
        const again = this.flushing.get(runId);
        this.flushing.delete(runId);
        if (again) this.flush(runId);
      });
  }

  private async flushLoop(runId: string): Promise<void> {
    const spool = this.opts.spool;
    for (;;) {
      const ws = this.ws;
      if (!spool || this._state !== 'connected' || ws?.readyState !== OPEN) return;
      const sent = this.sent.get(runId) ?? 0;
      const room = RUN_EVENT_WINDOW_BYTES - spool.unackedBytes(runId, sent);
      if (room <= 0) return; // the next ack sends more
      const batch = await spool.pendingAfter(runId, sent, {
        maxEntries: RUN_EVENT_BATCH,
        maxBytes: Math.min(RUN_EVENT_BATCH_BYTES, room),
      });
      if (batch.length === 0) return;
      // The connection changed while the entries were read: the new one replays from its own start.
      if (this.ws !== ws || ws.readyState !== OPEN || (this.sent.get(runId) ?? 0) !== sent) return;
      this.send({ type: 'run.event', run_id: runId, entries: batch });
      this.sent.set(runId, batch.at(-1)!.seq);
    }
  }

  /** Account logins changed: rescan cached facts and send a fresh heartbeat now (task 281). */
  private accountsChanged(): void {
    this.opts.onAccountsChanged?.();
    if (this.ws && this.ws.readyState === OPEN) void this.beat(this.ws);
  }

  /** The watched mount sources as this node sees them now. */
  private async mountPresence(): Promise<NonNullable<NodeHeartbeat['mount_sources']>> {
    const check = this.opts.mountCheck ?? ((source: string) => mountSourceProblem(source));
    const seen = await Promise.all(
      this.mountSources.map(async (source) => {
        const problem = await check(source).catch((err: Error) => err.message);
        if (problem === undefined) return [];
        return [{ source, present: problem === null, problem: problem === null ? null : problem.slice(0, 500) }];
      }),
    );
    return seen.flat();
  }

  /**
   * Runs that ended while the channel was down still count as active in `hello` until their queued `run.exit` is sent
   * after `welcome` (VM-630): the master ends every running run missing from `active_runs` as lost ("the node
   * restarted"), so a channel that flapped while a run finished turned its real outcome into a lost run.
   */
  private withQueuedExits<T extends { active_runs?: string[] | undefined }>(hello: T): T {
    if (!hello.active_runs) return hello;
    const queued = this.runReports.filter((r) => r.type === 'run.exit').map((r) => r.run_id);
    if (queued.length === 0) return hello;
    return { ...hello, active_runs: [...new Set([...hello.active_runs, ...queued])] };
  }

  /** `hello` with the node's log buffer and the `node_log` capability (task VM-470). */
  private helloMessage(): NodeToMasterMessage {
    const hello = this.withQueuedExits(this.opts.hello());
    if (!this.opts.nodeLog) return { type: 'hello', ...hello };
    const log = this.opts.nodeLog.batch();
    this.logSent = log.lines.at(-1)?.seq ?? this.opts.nodeLog.lastSeq;
    return { type: 'hello', ...hello, capabilities: { ...hello.capabilities, node_log: true }, log };
  }

  /** `logs.open`: the node's own log (`source: node`, task VM-470) or a container's (task 258). */
  private openLogs(msg: LogsOpenMessage): Promise<Readable> {
    if (msg.source === 'node') {
      if (!this.opts.nodeLog) return Promise.reject(Object.assign(new Error('no node log'), { code: 'unsupported' }));
      return Promise.resolve(this.opts.nodeLog.follow(msg.tail));
    }
    if (!this.opts.containerLogs) {
      return Promise.reject(
        Object.assign(new Error('this node does not follow container logs'), { code: 'unsupported' }),
      );
    }
    return this.opts.containerLogs(msg);
  }

  /** The node log lines the master has not had yet (protocol 36), as the heartbeat's `log`. */
  private logSince(): { log?: NodeLogBatch } {
    if (!this.opts.nodeLog || this.proto < NODE_LOG_PROTOCOL) return {};
    const log = this.opts.nodeLog.batch(this.logSent);
    if (log.lines.length === 0) return {};
    this.logSent = log.lines.at(-1)!.seq;
    return { log };
  }

  /**
   * Liveness of the connection (task VM-601): every heartbeat interval, once the master acknowledges heartbeats here,
   * a master silent for longer than the timeout ends the socket and the agent reconnects (with backoff, as after any
   * drop); the transcript spool replays what was not acknowledged.
   */
  private watchLiveness(ws: WebSocketLike, every: number): void {
    if (this.livenessTimer) clearInterval(this.livenessTimer);
    this.acked = false;
    this.lastHeard = Date.now();
    const timeout = this.opts.livenessTimeoutMs ?? Math.max(30_000, 3 * every);
    this.livenessTimer = setInterval(
      () => {
        if (this.ws !== ws || !this.acked) return;
        const silent = Date.now() - this.lastHeard;
        if (silent <= timeout) return;
        const queued = ws.bufferedAmount ?? 0;
        this.opts.log?.(
          `master silent for ${Math.round(silent / 1000)} s` +
            (queued > 0 ? ` (${Math.round(queued / 1024)} KiB unsent)` : '') +
            ': the connection is dead, reconnecting',
        );
        this.abandonSocket?.('master silent');
      },
      Math.min(every, timeout),
    );
    this.livenessTimer.unref?.();
  }

  private async beat(ws: WebSocketLike): Promise<void> {
    try {
      const heartbeat = await this.collectBeat();
      if (!heartbeat) return;
      // The node's clock: the master derives the clock skew from it (self-test, task VM-121).
      if (this.ws === ws && ws.readyState === OPEN) {
        this.send({ type: 'heartbeat', heartbeat: { ...heartbeat, at: new Date().toISOString() }, ...this.logSince() });
        this.beatsSent++;
      }
    } catch (err) {
      this.opts.log?.(`heartbeat failed: ${(err as Error).message}`);
    }
  }

  /**
   * The heartbeat to send now (VM-1043). One full collection at a time; when it takes longer than the deadline (an
   * overloaded host: Docker, `df` or CLI probes stall), the last full heartbeat goes out with fresh load/CPU/RAM and
   * `slow_collect_s` (how long the collection runs) — a starved collection must not make the node look offline.
   * Undefined = nothing to send yet (no full heartbeat so far and the first one is still running).
   */
  private async collectBeat(): Promise<NodeHeartbeat | undefined> {
    if (!this.collecting) {
      const promise = (async () => {
        const hb = await this.opts.heartbeat();
        if (this.mountSources.length) hb.mount_sources = await this.mountPresence();
        return hb;
      })();
      const entry = { promise, since: this.now() };
      this.collecting = entry;
      promise.then(
        (hb) => {
          this.lastBeat = hb;
          if (this.collecting === entry) this.collecting = undefined;
        },
        (err: Error) => {
          if (this.collecting === entry) this.collecting = undefined;
          this.opts.log?.(`heartbeat failed: ${err.message}`);
        },
      );
    }
    const { promise, since } = this.collecting;
    const deadline = this.opts.heartbeatDeadlineMs ?? HEARTBEAT_DEADLINE_MS;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), Math.max(0, since + deadline - this.now()));
      timer.unref?.();
    });
    const full = await Promise.race([promise.catch(() => undefined), late]).finally(() => clearTimeout(timer));
    if (full) return full;
    if (!this.lastBeat) return undefined;
    const quick = (() => {
      try {
        return this.opts.quickHeartbeat?.() ?? {};
      } catch {
        return {};
      }
    })();
    return { ...this.lastBeat, ...quick, slow_collect_s: Math.round((this.now() - since) / 1000) };
  }

  /** Collects and sends the inventory now (also used after container changes); no-op while disconnected. */
  async reportInventory(ws: WebSocketLike | undefined = this.ws): Promise<void> {
    if (!this.opts.inventory || !ws) return;
    try {
      const inventory = await this.opts.inventory();
      if (this.ws === ws && ws.readyState === OPEN) this.send({ type: 'inventory', inventory });
    } catch (err) {
      this.opts.log?.(`inventory failed: ${(err as Error).message}`);
    }
  }

  /**
   * Reports a run's lifecycle (`run.status`, `run.exit`; task 268). Sent now when connected, else queued and sent after
   * the next `welcome` (the master ignores reports for runs that already ended).
   */
  reportRun(msg: NodeRunStatusMessage | NodeRunExitMessage | NodeRunStepMessage | NodeRunSalvagedMessage): void {
    const connected = this.ws?.readyState === OPEN && this._state === 'connected';
    if (stored(msg) && (!connected || this.reportable(msg))) this.reports?.put(msg);
    if (connected) {
      if (this.reportable(msg)) this.sendReport(msg);
    } else this.runReports.push(msg);
  }

  /** Sends a run report; an exit or salvage is kept until the master confirms it (VM-1295, {@link unconfirmed}). */
  private sendReport(
    msg: NodeRunStatusMessage | NodeRunExitMessage | NodeRunStepMessage | NodeRunSalvagedMessage,
  ): void {
    this.send(msg);
    if (stored(msg)) this.unconfirmed.push({ msg, beats: this.beatsSent, at: this.now() });
  }

  /**
   * The master starts a run again (a message to an idle chat, a setup retry): it knows how the run ended before, and
   * that report sent again would end the new session.
   */
  private forgetReports(runId: string): void {
    for (const e of this.unconfirmed) if (e.msg.run_id === runId) this.reports?.drop(e.msg);
    this.unconfirmed = this.unconfirmed.filter((e) => e.msg.run_id !== runId);
  }

  /**
   * The connection ended (VM-1295): reports it never confirmed go back to the front of the queue, so the next `hello`
   * still lists the ended runs and they are sent again after `welcome`. Those older than {@link UNCONFIRMED_EXIT_MAX_MS}
   * are dropped: a master that never acknowledges heartbeats (older ones) would otherwise get them on every reconnect.
   */
  private requeueUnconfirmed(): void {
    const key = (r: { type: string; run_id: string }) => `${r.type} ${r.run_id}`;
    const queued = new Set(this.runReports.map(key));
    const again: StoredReport[] = [];
    for (const { msg, at } of this.unconfirmed) {
      if (this.now() - at > UNCONFIRMED_EXIT_MAX_MS) this.reports?.drop(msg);
      else if (!queued.has(key(msg))) again.push(msg);
    }
    this.unconfirmed = [];
    this.runReports.unshift(...again);
  }

  /**
   * Masters reject unknown message types: before protocol 24 they get no system log steps (task VM-54), before 28 no
   * salvage reports (task VM-155; the salvage itself still happened and is in the node log).
   */
  private reportable(msg: { type: string }): boolean {
    if (msg.type === 'run.step') return this.proto >= RUN_STEP_PROTOCOL;
    if (msg.type === 'run.salvaged') return this.proto >= RUN_SALVAGE_PROTOCOL;
    return true;
  }

  private send(msg: NodeToMasterMessage): void {
    if (this.ws?.readyState === OPEN) this.ws.send(JSON.stringify(msg));
  }

  private scheduleReconnect(): void {
    if (this._state === 'stopped') return;
    this.setState('waiting');
    const delay = this.backoffMs(this.attempt++);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this._state !== 'stopped') this.connect();
    }, delay);
  }

  /** A `GET` below the master's API with the node token, over the address and CA of the node channel (VM-3075). */
  masterGet(path: string, opts: { from?: number; signal?: AbortSignal }): ReturnType<typeof masterStream> {
    return masterStream(`${this.opts.master.replace(/\/+$/, '')}${API_PREFIX}${path}`, {
      token: this.opts.token,
      ...(this.opts.ca ? { ca: this.opts.ca } : {}),
      ...opts,
    });
  }

  /** A `POST` of a file below the master's API with the node token, like {@link masterGet} (VM-3148). */
  masterPost(
    path: string,
    body: AsyncIterable<Uint8Array>,
    opts: { size: number; mime: string; signal?: AbortSignal },
  ): ReturnType<typeof masterUpload> {
    return masterUpload(`${this.opts.master.replace(/\/+$/, '')}${API_PREFIX}${path}`, body, {
      token: this.opts.token,
      ...(this.opts.ca ? { ca: this.opts.ca } : {}),
      ...opts,
    });
  }

  /** What this node holds of project files; what is not sent now comes with the full report after the next welcome. */
  reportProjectFiles(copies: NodeProjectFilesCopy[], full: boolean): void {
    if (this.ws?.readyState !== OPEN || this._state !== 'connected' || this.proto < PROJECT_FILES_PROTOCOL) return;
    this.send({ type: 'project_files.copies', full, copies: copies.slice(0, 1000) });
  }

  /**
   * The content of attachment `artifactId` of run `runId`, streamed from the master (protocol 49, task VM-2106) in
   * chunks; each chunk is acknowledged once the consumer asks for the next, so at most the master's window is held.
   * Throws when the master is older, the connection drops or the master refuses.
   */
  async *fetchAttachment(runId: string, artifactId: string): AsyncGenerator<Buffer> {
    const ws = this.ws;
    if (this._state !== 'connected' || !ws || ws.readyState !== OPEN) {
      throw new Error('the node is not connected to the master');
    }
    if (this.proto < ATTACHMENT_STREAM_PROTOCOL) {
      throw new Error(`the master (protocol ${this.proto}) cannot stream attachments`);
    }
    const requestId = `a${++this.requestSeq}-${artifactId}`.slice(0, 64);
    const st: AttachmentStream = { queue: [], done: false };
    this.attachmentStreams.set(requestId, st);
    this.send({ type: 'attachment.fetch', request_id: requestId, run_id: runId, artifact_id: artifactId });
    let received = 0;
    try {
      for (;;) {
        const chunk = st.queue.shift();
        if (chunk) {
          received += chunk.data.length;
          yield chunk.data;
          if (this.ws !== ws) throw new Error('the connection to the master closed during the attachment');
          this.send({ type: 'attachment.ack', request_id: requestId, seq: chunk.seq });
          continue;
        }
        if (st.error) throw st.error;
        if (st.done) {
          if (st.size !== undefined && st.size !== received) {
            throw new Error(`the attachment arrived incomplete (${received} of ${st.size} bytes)`);
          }
          return;
        }
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            st.wake = undefined;
            reject(new Error('the master stopped sending the attachment'));
          }, ATTACHMENT_IDLE_MS);
          timer.unref?.();
          st.wake = () => {
            clearTimeout(timer);
            st.wake = undefined;
            resolve();
          };
        });
      }
    } finally {
      this.attachmentStreams.delete(requestId);
    }
  }

  /**
   * Runs a script of `script.run`. The master has failed the scripts of a lost connection, so what it sends next (a
   * retry, a rollback, a rerun) first waits until those of the project have stopped: a deploy never runs beside itself.
   */
  private async runScript(
    spec: NodeScriptRunMessage['script'],
    run: (spec: NodeScriptRunMessage['script']) => Promise<object>,
  ): Promise<object> {
    const before = [...this.scripts.values()].filter((s) => s.orphan && s.projectId === spec.project_id);
    let end!: () => void;
    const live: LiveScript = {
      projectId: spec.project_id,
      stopping: false,
      orphan: false,
      ended: new Promise<void>((resolve) => (end = resolve)),
    };
    this.scripts.set(spec.id, live);
    try {
      if (before.length) {
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('a script of a lost connection is still running on this node: nothing started')),
            SCRIPT_ORPHAN_WAIT_MS,
          );
          timer.unref?.();
        });
        await Promise.race([Promise.all(before.map((s) => s.ended)), late]).finally(() => clearTimeout(timer));
        if (live.stopping || live.orphan) throw new Error(`script ${spec.id} was stopped before it started`);
      }
      return await run(spec);
    } finally {
      this.scripts.delete(spec.id);
      end();
    }
  }

  /** Stops the scripts of the connection that ended: nobody can stop them or get their result any more (VM-2258). */
  private stopOrphanScripts(): void {
    const stop = this.opts.runs?.stopScript?.bind(this.opts.runs);
    for (const [id, live] of this.scripts) {
      live.orphan = true;
      if (live.stopping || !stop) continue;
      live.stopping = true;
      this.opts.log?.(`script ${id}: the connection to the master ended, stopping it`);
      void stop(id).catch((err: Error) => this.opts.log?.(`script ${id}: stopping failed: ${err.message}`));
    }
  }

  /** Fails every waiting `requestSecrets` (the connection is gone; the master cannot answer on a new one). */
  private failSecretWaits(): void {
    for (const st of this.attachmentStreams.values()) {
      st.error = new Error('the connection to the master closed during the attachment');
      st.wake?.();
    }
    for (const wait of this.secretWaits.values()) {
      clearTimeout(wait.timer);
      wait.reject(new SecretsError('disconnected', 'the connection to the master closed before it answered'));
    }
    this.secretWaits.clear();
  }

  private clearTimers(): void {
    if (this.livenessTimer) clearInterval(this.livenessTimer);
    this.livenessTimer = undefined;
    this.acked = false;
    this.failSecretWaits();
    // Tunnel streams belong to one connection: the master fails its side when the socket closes.
    this.tunnel?.closeAll();
    this.tunnel = undefined;
    for (const exec of this.execs.values()) exec.abort('disconnected');
    this.execs.clear();
    for (const exec of this.tmExecs.values()) exec.abort('disconnected');
    this.tmExecs.clear();
    this.stopOrphanScripts();
    for (const stream of this.tmCopyStreams.values()) stream.destroy(new Error('disconnected'));
    this.tmCopyStreams.clear();
    for (const [key, resolve] of this.tmCopyAcks) {
      this.tmCopyAborted.add(key.slice(0, key.lastIndexOf(':')));
      resolve();
    }
    this.tmCopyAcks.clear();
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.inventoryTimer) clearInterval(this.inventoryTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.heartbeatTimer = undefined;
    this.inventoryTimer = undefined;
    this.reconnectTimer = undefined;
    this.connectTimer = undefined;
  }
}
