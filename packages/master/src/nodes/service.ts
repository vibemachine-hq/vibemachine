/**
 * Node registry and the node channel (SPEC §3.3, task 30): join tokens, the join flow (join token → node + node
 * token), `hello`/`heartbeat` on `/nodes/ws`, protocol version check (incompatible → cordoned) and the
 * `unreachable` sweep (no heartbeat for 60 s). Connected sockets are kept so later tasks can send `run.start` etc.
 */
import type { Readable } from 'node:stream';
import {
  parseExternalSecretRef,
  NODE_LOG_PROTOCOL,
  type NodeLogBatch,
  NodeRegistryTestResult,
  REGISTRY_TEST_PROTOCOL,
  SCRIPT_SHARED_PROTOCOL,
  TEST_NODE_LABEL,
  type NodeRegistryTestMessage,
} from '@vibem/shared';
import type { NodeAgentMemoryMonitor } from './agent-memory.js';
import type { NodeThermalMonitor } from './thermal.js';
import type { NodeResourceHistory } from './resource-history.js';
import type { OnExecOutput } from './exec-output.js';
import type { NodeUpdateMonitor } from './updates.js';
import {
  MasterToNodeMessage as MasterToNodeMessageSchema,
  NodeRemoveResult,
  NodeSelfUpdateResult,
  NodeUpdateFinishResult,
  NodeSmokeRunResult,
  ProbeExecResult,
  NODE_EXEC_PROTOCOL,
  NodeExecResult,
  type NodeExecAs,
  type NodeSelfUpdateMessage,
  type NodeUpdateOffer,
  type ProbeCommand,
} from '@vibem/shared';
import { describeCommand } from './probes.js';
import type { DeviceService } from './devices.js';
import type { AccountService } from '../accounts/index.js';
import type {
  NodePreviousExit,
  MasterToNodeMessage,
  NodeAttachment,
  NodeAccountLoginDoneMessage,
  NodeCommandResultMessage,
  NodeSessionsPruneMessage,
  NodeSessionsPruneResult,
  FilesRequest,
  MergeBranchResult,
  NodeBrowserOpenMessage,
  NodeTerminalOpenMessage,
  NodeGitMergeMessage,
  NodePackageProfileSpec,
  NodeDiskGcMessage,
  NodeDiskGcRequest,
  NodeDockerLeftoversRequest,
  NodeMcpCheckMessage,
  NodeMcpInstallSpec,
  NodeDockerActionMessage,
  NodeDockerResultMessage,
  NodeRunExitMessage,
  NodeRunStepMessage,
  NodeRunStartMessage,
  NodeScriptRunMessage,
  NodeRunStatusMessage,
} from '@vibem/shared';
import { randomUUID } from 'node:crypto';
import {
  AccountAuthCheckResult,
  AccountProbeResult,
  NODE_HEARTBEAT_INTERVAL_MS,
  ScriptRunResult,
  NODE_HELLO_TIMEOUT_MS,
  NODE_JOIN_TOKEN_TTL_S,
  NODE_LOST_AFTER_MS,
  NODE_UNREACHABLE_AFTER_MS,
  NODE_WS_CLOSE,
  NodeResourceSettings,
  NodeToMasterMessage,
  DOCKER_LEFTOVERS_PROTOCOL,
  PROJECT_FILES_PROTOCOL,
  type NodeProjectFilesCopiesMessage,
  PROTOCOL_VERSION,
  LEGACY_MAX_RUN_MINUTES,
  NO_TIME_LIMIT_PROTOCOL,
  TASK_ATTACHMENTS_PROTOCOL,
  ATTACHMENT_CHUNK_BYTES,
  ARTIFACT_MAX_BYTES,
  ATTACHMENT_STREAM_PROTOCOL,
  ATTACHMENT_STREAM_WINDOW,
  WATCHDOG_PROTOCOL,
  RUN_PUSH_PROTOCOL,
  RUN_GIT_STATUS_PROTOCOL,
  RunGitStatusRepo,
  RunPushRepoResult,
  type NodeRunSalvagedMessage,
  type NodeWatchdogConfigMessage,
  type WatchdogEvent,
  NodeDiskGcResult,
  NodeDockerLeftoversResult,
  NodeSettings,
  nodeSetting,
  OWNER_ONLY_NODE_SETTINGS,
  TEST_MACHINE_PROTOCOL,
  TEST_MACHINE_COPY_PROTOCOL,
  TEST_MACHINE_COPY_CHUNK_BYTES,
  MCP_SIDECAR_PROTOCOL,
  type NodeMcpSidecarSpec,
  nodeSettingIssue,
  perRunMaxProblems,
  nodeSettingMeta,
  nodeSettingsProblems,
  NodeToolChange,
  NodeTools,
  RunControlState,
  RunMonitorSnapshot,
  type RunControlAction,
  type JsonObject,
  type NodeToolChangeRequest,
  effectiveNodeResources,
  nodeResourceProblems,
  type NodePatch,
  type ApiTokenCreated,
  type Node,
  type NodeHeartbeat,
  type NodeHelloInfo,
  type NodeJoined,
  type NodeJoinRequest,
  type NodeJoinTokenCreate,
  type NodeStatus,
  type NodeInventory,
  type ContainerOrphan,
  type InventoryContainer,
  type NodeInventoryView,
  type ProjectContainers,
} from '@vibem/shared';
import type { TokenService } from '../auth/tokens.js';
import type { MasterDatabase, Repositories } from '../db/index.js';
import { checkVersion, HttpError } from '../errors.js';
import { TunnelClient } from './tunnel.js';
import { RejectedMessages, repairMessage, messageType, type RejectedNodeMessage } from './rejected.js';
import { normalArch } from './node-image.js';
import { DISK_GC_PROTOCOL, gcTargetMb, type NodeDiskMonitor } from './disk.js';
import type { NodeVramMonitor } from './vram.js';
import type { NodeUpdate } from '../db/repositories/nodes.js';
import { withEnv, withMount, withoutEnv, withoutMount } from './mounts.js';

/** Labels only the master sets (task VM-556): `vibem.test-machine`, `vibem.test-run` of a run's test node. */
const RESERVED_LABEL_PREFIX = 'vibem.test-';

/** Nodes that report their mount sources (`mounts.watch`, task VM-226). */
const MOUNTS_WATCH_PROTOCOL = 32;
/**
 * A node refused for its protocol counts as on for this long after its last try (VM-2364): its container restarts and
 * tries again about once a minute, without heartbeats.
 */
const REFUSED_SILENCE_MS = 5 * 60_000;
import { HealthItems } from '../inbox/health.js';
import type { TranscriptService } from '../transcripts/index.js';
import type { EventBus } from '../events/index.js';
import { dockerDownSince, dockerLastOkAt, OVERLOAD_SILENCE_MS, overloadedBeat } from './problems.js';
import { resolveNodeItems } from '../inbox/health.js';

/** The part of a WebSocket the hub uses (the `ws` socket in production, a fake in unit tests). */
export interface NodeSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  /** Drops the socket without the closing handshake (`ws`): a half-open peer never answers a close (VM-642). */
  terminate?(): void;
  on(event: 'message', listener: (data: unknown) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
}

export interface NodeServiceOptions {
  db: Pick<MasterDatabase, 'transaction'> & {
    repos: Pick<Repositories, 'nodes' | 'apiTokens' | 'projects' | 'nodePurges'> &
      Partial<Pick<Repositories, 'events' | 'inbox' | 'runs'>>;
  };
  tokens: TokenService;
  events?: EventBus;
  now?: () => number;
  /** Account registry: node-local logins from heartbeats (task 41). */
  accounts?: Pick<AccountService, 'syncNodeLogins'> & Partial<Pick<AccountService, 'nodeLoginsWiped'>>;
  /** Device registry: what the node discovered, from heartbeats (task 518). */
  devices?: Pick<DeviceService, 'sync'>;
  /** Sweep interval of `start()` (default 10 s). */
  sweepMs?: number;
  /** Host trees never mounted into runs besides the built-in list (the master's data dir; task VM-135). */
  mountForbidden?: readonly string[];
  unreachableAfterMs?: number;
  helloTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  /** Grace before an unreachable node's runs are lost (default {@link NODE_LOST_AFTER_MS}, task VM-4). */
  lostAfterMs?: number;
  /**
   * Session secrets for `secrets.request` (protocol 5, task 214): the env of a run of this node, or a thrown
   * `HttpError` whose code is sent back (`not_found`, `forbidden`, `insecure`). Without it requests are refused.
   */
  /**
   * Why a node env var's `secret` cannot be referenced (VM-1221): an external ref must name an existing `secrets`
   * integration (`SecretVault.refProblem`); null = fine. Vault names are not checked here (as before).
   */
  secretRefProblem?: (ref: string) => string | null;
  sessionSecrets?: (
    nodeId: string,
    runId: string,
    channel: NodeChannelInfo,
    /** A restarted node re-adopts the running run (VM-1661): no new run token. */
    opts?: { adopt?: boolean },
  ) => Record<string, string> | Promise<Record<string, string>>;
  /**
   * The content of an attachment a node streams into a run's workspace (`attachment.fetch`, protocol 49, task
   * VM-2106): an artifact of the run's messages or of one of its tasks, for a run placed on that node; throws an
   * `HttpError` (`not_found`, `forbidden`) otherwise.
   */
  attachmentContent?: (nodeId: string, runId: string, artifactId: string) => Promise<AsyncIterable<Uint8Array>>;
  /** Stores `run.event` transcripts (task 39); without it run events are acknowledged and dropped. */
  transcripts?: Pick<TranscriptService, 'ingest'>;
  onError?: (err: unknown) => void;
  /** Logs a node message that failed the schema: type and field paths, no values (VM-2919). */
  onRejected?: (entry: RejectedNodeMessage) => void;
  /** The built-in registry's `host:port` for `welcome` (task VM-292), null when another kind is configured. */
  registryCaHost?: () => string | null;
  /** Stores the node's own log lines from `hello` and heartbeats (task VM-470); without it they are dropped. */
  nodeLogs?: { ingest(nodeId: string, batch: NodeLogBatch): number };
}

/** How a node channel reached the master (decides whether secrets may travel over it; task 214). */
export interface NodeChannelInfo {
  /** TLS to the master (or to a trusted proxy that forwarded https), or a loopback peer. */
  secure: boolean;
}

interface Pending {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each request knows its own result type
  resolve: (msg: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  /** `command.progress` of a long command (protocol 30, task VM-277); `stream` for `node.exec` output (VM-347). */
  progress?: (percent: number | null, lines: string[], stream?: 'stdout' | 'stderr', continues?: boolean) => void;
}

interface Connection {
  socket: NodeSocket;
  helloTimer: NodeJS.Timeout | undefined;
  greeted: boolean;
  /** Protocol the node speaks (from `hello`; N or N-1). */
  proto: number;
  /** `docker.action` / `accounts.wipe` requests waiting for their result. */
  pending: Map<string, Pending>;
  channel: NodeChannelInfo;
  /** Tunnel streams over this connection (protocol 5, task 158). */
  tunnel: TunnelClient;
  /** Node deploy targets from `hello.capabilities.deploy_targets` (protocol 31, task VM-231). */
  deployTargets: string[];
  /** Entries the node refused, with why (`hello.capabilities.deploy_targets_refused`, VM-257). */
  deployTargetsRefused: { name: string; reason: string }[];
  /** The build commit from the hello (task VM-438); null = unknown. */
  buildCommit?: string | null;
  /** The master's in-process node (`hello.capabilities.in_process`, task VM-448). */
  inProcess?: boolean;
  /** When its hello was accepted (ms). */
  greetedAt?: number;
  /** When the last message of any kind came in (ms; VM-642: a connection silent past the unreachable limit is closed). */
  lastMessageAt?: number;
  /** It answers `node.update_finish` (`hello.capabilities.update_finish`, task VM-465). */
  updateFinish?: boolean;
  /** It answers `node.smoke_run` (`hello.capabilities.smoke_run`, task VM-468). */
  smokeRun?: boolean;
  /** It answers `account.auth_check` (`hello.capabilities.account_auth_check`, VM-2208). */
  accountAuthCheck?: boolean;
  /** Its own log can be followed (`hello.capabilities.node_log`, task VM-470). */
  nodeLog?: boolean;
}

/** What the master saw of a node it refused for a protocol mismatch (task VM-448); kept until a compatible hello. */
export interface ProtocolMismatch {
  proto: number;
  vibem_version: string;
  commit: string | null;
  arch: string;
  at: string;
}

/** An update offer waiting for the node's next (refused) hello (task VM-448). */
interface PendingOffer {
  offer: NodeUpdateOffer;
  allowInsecure: boolean;
  resolve: () => void;
  reject: (err: Error) => void;
}

/** Time a node gets beyond a command's own limit (helper container, kill grace, removal; task VM-347). */
const NODE_EXEC_GRACE_MS = 60_000;
/** First protocol with `host.inspect` (read-only host inspection through the node, task VM-136). */
export const HOST_INSPECT_PROTOCOL = 34;
/** Time a node gets beyond the command's own limit (container create, start, log read, removal). */
const HOST_INSPECT_GRACE_MS = 45_000;
/** First protocol with `node.remove` (wipe the machine on removal, task VM-275). */
export const NODE_REMOVE_PROTOCOL = 33;
/** First protocol with `node.self_update` (task VM-439). */
export const NODE_SELF_UPDATE_PROTOCOL = 33;
/** A self-update answers after the pull (15 min at most on the node) and the helper's start. */
const NODE_SELF_UPDATE_TIMEOUT_MS = 17 * 60_000;
/** The node acknowledges a removal before it starts deleting. */
const NODE_REMOVE_TIMEOUT_MS = 30_000;
/** First protocol with `docker.action` (task 233). */
export const DOCKER_ACTIONS_PROTOCOL = 4;
/** First protocol with session secrets and `accounts.wipe` (task 214). */
export const SECRETS_PROTOCOL = 5;
/** First protocol with `run.start` / `run.stop` (task 268). */
export const RUNS_PROTOCOL = 7;
/** First protocol with `script.run` (automation scripts, task 356). */
export const SCRIPT_PROTOCOL = 17;
/** First protocol with node deploy targets (`hello.capabilities.deploy_targets`, `script.run.deploy_target`; VM-231). */
export const DEPLOY_TARGET_PROTOCOL = 31;
/** Time a node gets beyond a script's own timeout: checkout before, the stop grace after. */
export const SCRIPT_SLACK_MS = 5 * 60_000;
/** The node accepts a run once it validated it (the session itself reports later). */
export const RUN_START_TIMEOUT_MS = 30_000;
/** How long the master waits for a node's acknowledgement of one attachment chunk (task VM-2106). */
const ATTACHMENT_ACK_TIMEOUT_MS = 60_000;
/** The slowest node link a large attachment is given time for (bytes per second; task VM-2106). */
const ATTACHMENT_MIN_RATE = 512 * 1024;

/** Bytes of the attachments the node streams from the master (those without inline data). */
function streamedBytes(list: readonly NodeAttachment[] | undefined): number {
  return (list ?? []).reduce((n, a) => (a.data === undefined ? n + (a.size ?? 0) : n), 0);
}

/** The protocol a message with these attachments needs: 49 with streamed ones, 22 with any, else `base`. */
function attachmentsProtocol(list: readonly NodeAttachment[] | undefined, base: number): number {
  if (!list?.length) return base;
  return list.some((a) => a.data === undefined) ? ATTACHMENT_STREAM_PROTOCOL : Math.max(base, ATTACHMENTS_PROTOCOL);
}

/** The node saves a message's attachments before it answers: time for streaming the large ones. */
function attachmentsTimeout(list: readonly NodeAttachment[] | undefined): number {
  return RUN_START_TIMEOUT_MS + streamMs(streamedBytes(list));
}
/** Time the slowest link gets for `bytes` streamed to a node. */
function streamMs(bytes: number): number {
  return Math.ceil((bytes / ATTACHMENT_MIN_RATE) * 1000);
}
/** How long the master waits for a `docker.result` (stop/restart wait up to 10 s for the container). */
export const DOCKER_ACTION_TIMEOUT_MS = 60_000;
/** `docker exec` + stats of a busy run. */
export const RUN_MONITOR_TIMEOUT_MS = 20_000;
/** An MCP check may install nothing but still starts a container. */
export const MCP_CHECK_TIMEOUT_MS = 90_000;
/** On top of a sidecar message's own budget: starting (and initializing) the sidecar first (task VM-1058). */
const MCP_SIDECAR_START_MS = 75_000;
/** `du` and image removal on a big node take a while. */
export const DISK_GC_TIMEOUT_MS = 10 * 60_000;
/** Login + build + push + pull of a 1-byte image (task VM-206). */
export const REGISTRY_TEST_TIMEOUT_MS = 8 * 60_000;

/** What `registry.test` sends besides type and request id. */
export type RegistryTestInput = Omit<NodeRegistryTestMessage, 'type' | 'request_id'>;
/** `project.purge` (task 452). */
export const PROJECT_PURGE_PROTOCOL = 20;
/** `sessions.prune` (task VM-7). */
export const SESSIONS_PRUNE_PROTOCOL = 31;
/** Sessions per `sessions.prune` message. */
const SESSIONS_PRUNE_BATCH = 200;
/** First protocol with `tools.*` (task 211). */
export const TOOLS_PROTOCOL = 8;
/** First protocol with `mcp.install` and installed-version checks (task 257). */
export const MCP_INSTALL_PROTOCOL = 9;
/** An MCP install downloads packages (and for uv a Python): allow a while. */
const MCP_INSTALL_TIMEOUT_MS = 15 * 60_000;
/** A tool install (npm in a container) may take minutes on a Pi. */
export const TOOLS_TIMEOUT_MS = 15 * 60_000;

/** What a node reported for an `mcp.check`. */
export interface NodeMcpCheckResult {
  ok: boolean;
  tools: string[];
  schema_tokens: number;
  ms: number;
  error: string | null;
  /** Ran in the run image of the server's project (VM-3083); absent: no project was sent, or an older node. */
  project_image?: boolean;
}

/** First protocol with `inventory.request` (task 262). */
export const INVENTORY_REQUEST_PROTOCOL = 10;
/** First protocol with `packages.*` (Nix packages, task 297). */
export const PACKAGES_PROTOCOL = 11;
/** First protocol with `run.control` and `run.stop.kill` (task 184). */
export const RUN_CONTROL_PROTOCOL = 12;
/** First protocol with the `sleep` run control (task VM-957). */
export const RUN_SLEEP_PROTOCOL = 38;
/** First protocol with interactive sessions: `run.start.interactive`, `run.input` (task 359). */
export const INTERACTIVE_PROTOCOL = 16;
/** `run.stop.keep`: takeover keeps the interrupted session (task 81). */
export const TAKEOVER_PROTOCOL = 19;
/** The file browser (task 167). */
export const FILES_PROTOCOL = 13;
/** `git.merge` (task 333): node-side merges of generic remotes. */
export const GIT_MERGE_PROTOCOL = 14;
/** Earlier nodes strip sha and would merge the moving branch tip (VM-1995). */
export const GIT_MERGE_SHA_PROTOCOL = 48;
export const GIT_MERGE_TIMEOUT_MS = 5 * 60_000;
/** Built-in browser sessions (task 165) and their CDP target in `tunnel.open`. */
export const BROWSER_PROTOCOL = 15;
/** Opening may install the playwright tool (Chromium) first. */
export const BROWSER_OPEN_TIMEOUT_MS = 10 * 60_000;
export const FILES_TIMEOUT_MS = 60_000;
/** A closed workspace terminal commits (up to 60 s per repo) and pushes before it answers (VM-2479). */
const TERMINAL_CLOSE_TIMEOUT_MS = 180_000;
/** Terminals (task 480): TTY execs in containers, `terminal.attach` streams. */
export const TERMINAL_PROTOCOL = 21;
/** Limits refresh (task 541): one cheap provider call with an account. */
export const ACCOUNT_PROBE_PROTOCOL = 22;
/** The call itself is capped at 120 s on the node (plus image start and the account lock). */
export const ACCOUNT_PROBE_TIMEOUT_MS = 180_000;
/** Claude "Log in here" (task 545): `account.setup_token*`. */
export const SETUP_TOKEN_PROTOCOL = 23;
/**
 * The node waits up to 60 s for the URL (plus image and CLI start), after installing the Claude CLI on first use
 * (VM-1851: an npm install on a Pi takes minutes).
 */
export const SETUP_TOKEN_START_TIMEOUT_MS = 8 * 60_000;
/** A device login (task 281): up to 60 s for URL and code, after installing the CLI on first use (VM-1851). */
export const ACCOUNT_LOGIN_START_TIMEOUT_MS = 8 * 60_000;
/** The node waits up to 60 s for the token after typing the code. */
export const SETUP_TOKEN_CODE_TIMEOUT_MS = 90_000;
/** `attachments` on `run.start` / `run.input` / `run.steer` (task 537). */
export const ATTACHMENTS_PROTOCOL = 22;
/** A kill waits up to its grace period (≤ 120 s) inside the node. */
export const RUN_CONTROL_TIMEOUT_MS = 150_000;
/** Push on demand (task VM-154): the node's freeze + import and one bounded git push per repo. */
export const RUN_PUSH_TIMEOUT_MS = 120_000;
/** `run.git_status` (task VM-944): a freeze + import per writable repo, no network. */
export const RUN_GIT_STATUS_TIMEOUT_MS = 60_000;
/** A converge may bootstrap Nix and download large closures on a Pi. */
export const PACKAGES_TIMEOUT_MS = 60 * 60_000;

export class NodeService {
  private readonly now: () => number;
  private readonly connections = new Map<string, Connection>();
  private readonly rejected = new RejectedMessages({
    now: () => this.now(),
    items: () => this.healthItems(),
    log: (entry) => this.opts.onRejected?.(entry),
  });
  /**
   * When each node last joined or greeted (VM-715, this master process only): a node without a heartbeat yet counts as
   * offline only when it is not connected and was not seen within the unreachable limit — the same rule as heartbeats.
   */
  private readonly seenAt = new Map<string, number>();
  private readonly mismatches = new Map<string, ProtocolMismatch>();
  private readonly offers = new Map<string, PendingOffer>();
  /** Build-only holds (task VM-531): the node's next refused hello keeps its connection open for image builds. */

  /** Last inventory report per node (task 180; in memory — nodes report again within a minute of a restart). */
  private readonly inventories = new Map<string, { received_at: string; inventory: NodeInventory }>();
  private timer: NodeJS.Timeout | undefined;
  /** Orphan flags for the views (task 234; set by the app once the tracker exists). */
  orphans: { orphanOf(nodeId: string, containerId: string): ContainerOrphan | null } | undefined;
  /** Disk quotas and automatic GC (task 132; set by the app). */
  disk: NodeDiskMonitor | undefined;
  /** GPU VRAM per run against its `vram_mb` (task VM-191; set by the app). */
  vram: NodeVramMonitor | undefined;
  /** Resource history (task VM-310): every heartbeat is folded into the node's 1m/15m buckets. */
  history: NodeResourceHistory | undefined;
  /** The node agent's own memory against its limit (task VM-551; set by the app). */
  agentMemory: NodeAgentMemoryMonitor | undefined;
  /** Thermal policy (task VM-3): set by the app once runs can be controlled. */
  thermal: NodeThermalMonitor | undefined;
  /** Node re-check (task VM-37): pending OS updates, reboot, agent version → one health item per node. */
  updates: NodeUpdateMonitor | undefined;
  /** Run lifecycle reports of the node (`run.status`, `run.exit`; task 268; set by the app). */
  runReports:
    | {
        status(nodeId: string, msg: NodeRunStatusMessage): void;
        exit(nodeId: string, msg: NodeRunExitMessage): void;
        /** `run.step` (protocol 24, task VM-54); optional for older wiring. */
        step?(nodeId: string, msg: NodeRunStepMessage): void;
        /** `run.salvaged` (protocol 28, task VM-155): a restarted node saved a lost run's work. */
        salvaged?(nodeId: string, msg: NodeRunSalvagedMessage): void;
        /** The node's live sessions at (re)connect: its other active runs are lost (task 269). */
        lost(nodeId: string, activeRuns: readonly string[], previousExit?: NodePreviousExit): void;
        /** The node has been unreachable past {@link NODE_LOST_AFTER_MS}: its active runs are lost (task VM-4). */
        unreachable?(node: Node, minutes: number): void;
        /** The owner removes the node: its active and kept runs are lost (VM-2330). */
        removed?(node: Node): void;
      }
    | undefined;

  constructor(private readonly opts: NodeServiceOptions) {
    this.now = opts.now ?? Date.now;
  }

  private get repos() {
    return this.opts.db.repos;
  }

  /** `registry_ca_host` of `welcome` (task VM-292); a failing lookup sends nothing. */
  private registryCa(): { registry_ca_host?: string } {
    try {
      const host = this.opts.registryCaHost?.();
      return host ? { registry_ca_host: host } : {};
    } catch {
      return {};
    }
  }

  /**
   * `registry_ca_host` for a registry operation (VM-451): set when it targets the built-in registry, so a node that
   * connected before the setting named it trusts the master's CA before it logs in.
   */
  private registryCaFor(registry: string): { registry_ca_host?: string } {
    const ca = this.registryCa();
    return ca.registry_ca_host?.toLowerCase() === registry.toLowerCase() ? ca : {};
  }

  private get heartbeatMs(): number {
    return this.opts.heartbeatIntervalMs ?? NODE_HEARTBEAT_INTERVAL_MS;
  }

  /** Every node, by name. */
  list(): Node[] {
    return this.repos.nodes.list();
  }

  /**
   * The status the API shows (VM-2375): a `ready` node whose agent never connected (just joined: no heartbeat yet, no
   * live connection) reads `unreachable`, as placement refuses it. Only shown, not stored: a stored `unreachable`
   * would raise the "Node is offline" item and push on every join; the sweep stores it after the limit.
   */
  shownStatus(node: Pick<Node, 'id' | 'status' | 'last_heartbeat'>): NodeStatus {
    return node.status === 'ready' && !node.last_heartbeat && !this.connected(node.id) ? 'unreachable' : node.status;
  }

  /** A node by ULID or name (404 otherwise). */
  load(ref: string): Node {
    const node = this.repos.nodes.get(ref) ?? this.repos.nodes.getByName(ref) ?? this.byFormerName(ref);
    if (!node) throw HttpError.notFound('node not found');
    return node;
  }

  /**
   * A renamed node under one of its former names (task VM-102): the newest `node.renamed` from `name`, while no other
   * node has taken the name. The CLI prints a hint when the answer carries another name.
   */
  private byFormerName(name: string): Node | undefined {
    const hit = this.repos.events
      ?.list({ type: 'node.renamed', limit: 200 })
      .find((e) => (e.data as { from?: unknown }).from === name);
    const id = (hit?.data as { node_id?: unknown } | undefined)?.node_id;
    return typeof id === 'string' ? this.repos.nodes.get(id) : undefined;
  }

  /** `GET /nodes/:id/inventory`: the node's last inventory report (SPEC §17.28). */
  inventory(ref: string): NodeInventoryView {
    const node = this.load(ref);
    const last = this.inventories.get(node.id);
    return {
      node_id: node.id,
      node_name: node.name,
      received_at: last?.received_at ?? null,
      inventory: last
        ? { ...last.inventory, containers: last.inventory.containers.map((c) => this.flag(node.id, c)) }
        : null,
    };
  }

  /**
   * Asks a connected node of protocol ≥ 10 for a fresh inventory and waits until it arrived (task 262). Returns false
   * (the last report stays) when the node is offline, older, or does not answer within `timeoutMs`.
   */
  async refreshInventory(ref: string, timeoutMs = 15_000): Promise<boolean> {
    const node = this.load(ref);
    try {
      const res = await this.request<NodeCommandResultMessage>(
        node.id,
        INVENTORY_REQUEST_PROTOCOL,
        'inventory refresh',
        timeoutMs,
        (request_id) => ({ type: 'inventory.request', request_id }),
      );
      return res.ok;
    } catch {
      return false;
    }
  }

  /** The container with the master's orphan flag (a node-sent `orphan` is never trusted). */
  private flag<C extends InventoryContainer>(nodeId: string, c: C): C {
    return { ...c, orphan: this.orphans?.orphanOf(nodeId, c.id) ?? null };
  }

  /**
   * `registry.test` (protocol 29, task VM-206): the node logs in to the registry, pushes a tiny image and pulls it back.
   * The caller checks the channel is secure (the password travels in the message). 409 for an older node.
   */
  async registryTest(nodeId: string, input: RegistryTestInput): Promise<NodeRegistryTestResult> {
    const res = await this.request<NodeCommandResultMessage>(
      nodeId,
      REGISTRY_TEST_PROTOCOL,
      'registry test',
      REGISTRY_TEST_TIMEOUT_MS,
      (request_id) => ({ type: 'registry.test', request_id, ...input, ...this.registryCaFor(input.registry) }),
    );
    if (!res.ok && res.error?.code === 'unsupported') {
      throw HttpError.conflict(res.error.message, { reason: 'node_unsupported' });
    }
    if (!res.ok) {
      throw new HttpError(502, 'unavailable', res.error?.message ?? 'the node could not run the registry test', {
        reason: res.error?.code ?? 'failed',
      });
    }
    const parsed = NodeRegistryTestResult.safeParse(res.result);
    if (!parsed.success) throw new HttpError(502, 'unavailable', 'the node sent an invalid registry test result');
    return parsed.data;
  }

  /**
   * `node.self_update` (protocol 33, task VM-439): the node pulls `image` and hands over to a helper that recreates its
   * container on it (rolling back on failure). Resolves once the helper started; the node then reconnects on the new
   * build. The caller checks the channel is secure when a password travels. 409 `node_outdated` / `node_unsupported`
   * (not in a container), 409 `up_to_date`, else 502 with the node's code.
   */
  async selfUpdate(
    nodeId: string,
    input: Omit<NodeSelfUpdateMessage, 'type' | 'request_id'>,
  ): Promise<NodeSelfUpdateResult> {
    const res = await this.request<NodeCommandResultMessage>(
      nodeId,
      NODE_SELF_UPDATE_PROTOCOL,
      'node self-updates',
      NODE_SELF_UPDATE_TIMEOUT_MS,
      (request_id) => ({ type: 'node.self_update', request_id, ...input }),
    );
    if (!res.ok) {
      const code = res.error?.code ?? 'failed';
      const message = res.error?.message ?? 'the node could not update itself';
      if (code === 'unsupported') throw HttpError.conflict(message, { reason: 'node_unsupported' });
      if (code === 'up_to_date') throw HttpError.conflict(message, { reason: 'up_to_date' });
      throw new HttpError(502, 'unavailable', message, { reason: code });
    }
    const parsed = NodeSelfUpdateResult.safeParse(res.result);
    if (!parsed.success) throw new HttpError(502, 'unavailable', 'the node sent an invalid self-update result');
    return parsed.data;
  }

  /** Whether the connected node answers `node.smoke_run` (task VM-468). */
  canSmokeRun(nodeId: string): boolean {
    const conn = this.connections.get(nodeId);
    return conn?.greeted === true && conn.smokeRun === true;
  }

  /**
   * `node.smoke_run` (task VM-468): the node update smoke's tiny hello run (`echo hello` in a one-off container of
   * `image`, or the replay runtime in test mode). 409 `node_unsupported` for a node without the capability.
   */
  async smokeRun(nodeId: string, image: string | null): Promise<NodeSmokeRunResult> {
    if (!this.canSmokeRun(nodeId)) {
      throw HttpError.conflict('the node cannot start a hello run', { reason: 'node_unsupported' });
    }
    const res = await this.request<NodeCommandResultMessage>(
      nodeId,
      NODE_SELF_UPDATE_PROTOCOL,
      'hello run',
      120_000,
      (request_id) => ({ type: 'node.smoke_run', request_id, ...(image ? { image } : {}) }),
    );
    if (!res.ok) {
      throw new HttpError(502, 'unavailable', res.error?.message ?? 'the node could not start the hello run', {
        reason: res.error?.code ?? 'failed',
      });
    }
    const parsed = NodeSmokeRunResult.safeParse(res.result);
    if (!parsed.success) throw new HttpError(502, 'unavailable', 'the node sent an invalid hello run result');
    return parsed.data;
  }

  /** Whether the connected node answers `node.update_finish` (task VM-465). */
  canFinishUpdate(nodeId: string): boolean {
    const conn = this.connections.get(nodeId);
    return conn?.greeted === true && conn.updateFinish === true;
  }

  /**
   * `node.update_finish` (task VM-465): `ok` = the smoke passed, the node removes its kept old container; else it
   * restores it (a helper stops the new container). 409 `node_unsupported` for a node without the capability.
   */
  async updateFinish(nodeId: string, ok: boolean): Promise<NodeUpdateFinishResult> {
    if (!this.canFinishUpdate(nodeId)) {
      throw HttpError.conflict('the node cannot finish an update (it keeps no old container)', {
        reason: 'node_unsupported',
      });
    }
    const res = await this.request<NodeCommandResultMessage>(
      nodeId,
      NODE_SELF_UPDATE_PROTOCOL,
      'node update finish',
      60_000,
      (request_id) => ({ type: 'node.update_finish', request_id, ok }),
    );
    if (!res.ok) {
      throw new HttpError(502, 'unavailable', res.error?.message ?? 'the node could not finish the update', {
        reason: res.error?.code ?? 'failed',
      });
    }
    const parsed = NodeUpdateFinishResult.safeParse(res.result);
    if (!parsed.success) throw new HttpError(502, 'unavailable', 'the node sent an invalid update finish result');
    return parsed.data;
  }

  /** Managed containers, images and volumes labelled with the project (`vibem.project`) on every node. */
  projectInventory(projectId: string): ProjectContainers {
    const out: ProjectContainers = { containers: [], images: [], volumes: [] };
    for (const node of this.list()) {
      const inv = this.inventories.get(node.id)?.inventory;
      if (!inv) continue;
      const at = { node_id: node.id, node_name: node.name };
      for (const c of inv.containers) {
        if (c.managed && c.project_id === projectId) out.containers.push({ ...this.flag(node.id, c), ...at });
      }
      for (const i of inv.images) if (i.managed && i.project_id === projectId) out.images.push({ ...i, ...at });
      for (const v of inv.volumes) if (v.managed && v.project_id === projectId) out.volumes.push({ ...v, ...at });
    }
    return out;
  }

  /**
   * Sends a `docker.action` to a connected node and waits for its `docker.result` (task 233). 409 `conflict` with
   * `reason: node_unavailable` (offline) or `node_outdated` (protocol without Docker actions), 504 on timeout.
   */
  dockerAction(
    nodeId: string,
    action: Omit<NodeDockerActionMessage, 'type' | 'request_id'>,
    timeoutMs = DOCKER_ACTION_TIMEOUT_MS,
  ): Promise<NodeDockerResultMessage> {
    return this.request(nodeId, DOCKER_ACTIONS_PROTOCOL, 'Docker actions', timeoutMs, (request_id) => ({
      type: 'docker.action',
      request_id,
      ...action,
    }));
  }

  /**
   * `POST /nodes/:id/cordon` (task VM-450): no new runs on the node, active ones go on. Cordoned by the owner (also
   * over a cordon of another kind, which then no longer lifts by itself). Audited as `node.status` with the actor.
   */
  cordon(ref: string, actor = 'owner'): Node {
    const node = this.load(ref);
    if (node.status === 'cordoned' && node.cordon_reason === 'owner') return node;
    // An offline node stays `unreachable` (task VM-557): its offline item must not read "recovered". The cordon is kept
    // as the reason and applies when it comes back ({@link backStatus}).
    if (node.status === 'unreachable') {
      if (node.cordon_reason === 'owner') return node;
      const held = this.repos.nodes.update(node.id, { cordon_reason: 'owner' }) ?? node;
      this.publish(
        'node.status',
        held,
        `node ${node.name} cordoned by ${actor} (offline: applies when it is back)`,
        actor,
      );
      return held;
    }
    const updated = this.repos.nodes.update(node.id, { status: 'cordoned', cordon_reason: 'owner' }) ?? node;
    this.publish('node.status', updated, `node ${node.name} cordoned by ${actor}`, actor);
    return updated;
  }

  /**
   * `POST /nodes/:id/drain` (task VM-5): no new runs, and the node empties — its active (queued/starting/running) runs
   * finish. `draining` while any is active; then `cordoned` with `cordon_reason: drain` (checked now and by every
   * sweep), so it stays empty until uncordoned. A node without active runs is drained at once; an offline one holds
   * the drain like a cordon (VM-557) and comes back cordoned. Audited as `node.status` with the actor.
   */
  drain(ref: string, actor = 'owner'): Node {
    const node = this.load(ref);
    if (node.status === 'cordoned' && node.cordon_reason === 'drain') return node;
    if (node.status === 'unreachable') {
      if (node.cordon_reason === 'drain') return node;
      const held = this.repos.nodes.update(node.id, { cordon_reason: 'drain' }) ?? node;
      this.publish(
        'node.status',
        held,
        `node ${node.name} drained by ${actor} (offline: applies when it is back)`,
        actor,
      );
      return held;
    }
    const active = this.activeRuns(node.id);
    if (active === 0) {
      const drained = this.repos.nodes.update(node.id, { status: 'cordoned', cordon_reason: 'drain' }) ?? node;
      this.publish('node.status', drained, `node ${node.name} drained by ${actor} (no active runs)`, actor);
      return drained;
    }
    // Draining again changes nothing while runs are left (once they ended, the call above finishes it).
    if (node.status === 'draining') return node;
    const updated = this.repos.nodes.update(node.id, { status: 'draining' }) ?? node;
    this.publish(
      'node.status',
      updated,
      `node ${node.name} draining by ${actor}: waiting for ${active} active run(s) to end`,
      actor,
    );
    return updated;
  }

  /** Queued, starting or running runs placed on the node (what a drain waits for; none without a runs repository). */
  activeRuns(nodeId: string): number {
    const runs = this.repos.runs;
    if (!runs) return 0;
    return (['queued', 'starting', 'running'] as const).reduce(
      (sum, status) => sum + runs.list({ node_id: nodeId, status }).length,
      0,
    );
  }

  /** `draining` nodes whose runs all ended become `cordoned` (`drain`), task VM-5. Returns the nodes that changed. */
  finishDrains(): Node[] {
    const changed: Node[] = [];
    for (const node of this.repos.nodes.list()) {
      if (node.status !== 'draining' || this.activeRuns(node.id) > 0) continue;
      const updated = this.repos.nodes.setState(node.id, { status: 'cordoned', cordon_reason: 'drain' });
      if (updated) {
        changed.push(updated);
        this.publish('node.status', updated, `node ${node.name} drained: its runs ended`);
      }
    }
    return changed;
  }

  /**
   * `POST /nodes/:id/uncordon` (task VM-450): back to `ready` whatever cordoned it (or ended a drain); the sweep marks it
   * `unreachable` again when it sends no heartbeat. A node that is neither cordoned nor draining is returned as it is.
   * An incompatible node is cordoned again on its next hello.
   */
  uncordon(ref: string, actor = 'owner'): Node {
    const node = this.load(ref);
    // An offline node with a held cordon (task VM-557): the cordon goes, the node stays offline.
    if (node.status === 'unreachable') {
      if (!node.cordon_reason) return node;
      const cleared = this.repos.nodes.update(node.id, { cordon_reason: null }) ?? node;
      this.publish('node.status', cleared, `node ${node.name} uncordoned by ${actor} (still offline)`, actor);
      return cleared;
    }
    if (node.status !== 'cordoned' && node.status !== 'draining') return node;
    // Without a fresh heartbeat it is not ready (task VM-557): it is offline, which the sweep would find within a minute.
    const offline = this.stale(node);
    const updated = this.repos.nodes.update(node.id, { status: offline ? 'unreachable' : 'ready' }) ?? node;
    const was =
      node.status === 'draining' ? 'draining' : `cordoned${node.cordon_reason ? `: ${node.cordon_reason}` : ''}`;
    this.publish(
      'node.status',
      updated,
      `node ${node.name} uncordoned by ${actor} (was ${was})${offline ? '; it is offline (no recent heartbeat)' : ''}`,
      actor,
    );
    return updated;
  }

  /**
   * Whether a node's heartbeat is too old — the sweep's rule. Without any heartbeat (just joined: the first beat takes a
   * few seconds) it is stale when it is not connected and did not join or greet within the limit either (VM-715): a
   * node between its join and its hello, or reconnecting, is not offline yet.
   */
  private stale(node: Node): boolean {
    const limit = this.silenceLimit(node);
    const at = node.last_heartbeat?.at ? Date.parse(node.last_heartbeat.at) : undefined;
    if (at !== undefined) return this.now() - at > limit;
    if (this.connected(node.id)) return false;
    const seen = this.seenAt.get(node.id);
    return seen === undefined || this.now() - seen > limit;
  }

  /** Whether the master refused the node's protocol within {@link REFUSED_SILENCE_MS}. */
  private refusedLately(nodeId: string): boolean {
    const refused = this.mismatches.get(nodeId);
    return refused !== undefined && this.now() - Date.parse(refused.at) <= REFUSED_SILENCE_MS;
  }

  /**
   * How long the node may stay silent before it counts as offline: the unreachable limit, or {@link OVERLOAD_SILENCE_MS}
   * after a heartbeat that showed overload (VM-1043: a starved agent beats late; its channel and runs are kept).
   */
  private silenceLimit(node: Node): number {
    const limit = this.opts.unreachableAfterMs ?? NODE_UNREACHABLE_AFTER_MS;
    return overloadedBeat(node) ? Math.max(limit, OVERLOAD_SILENCE_MS) : limit;
  }

  /** The status an `unreachable` node comes back to: `cordoned` when the owner cordoned it while offline (VM-557). */
  private backStatus(node: Node): NodeStatus {
    return node.cordon_reason ? 'cordoned' : 'ready';
  }

  /**
   * Read-only host inspection through the node (task VM-136): one diagnostic command in a throwaway container on the
   * node's machine (host `/` read-only at `/host`, non-root, no capabilities, no network). For machines without a
   * provisioning probe (`DiagnosticsService.inspect`). 409 `node_unavailable` / `node_outdated` (protocol < 34) /
   * `node_unsupported`; a Docker failure on the node is a 502. Audited as `node.inspect` with the command and outcome.
   */
  async inspectHost(
    ref: string,
    command: ProbeCommand,
    timeoutS: number,
    actor: string,
    /** Of a call that runs as a job (VM-3036): its output while it runs (a node before that sends none) and its id. */
    opts: { onOutput?: OnExecOutput | undefined; job_id?: string | undefined } = {},
  ): Promise<{ node_id: string; node_name: string; result: ProbeExecResult }> {
    const node = this.load(ref);
    const res = await this.request<NodeCommandResultMessage>(
      node.id,
      HOST_INSPECT_PROTOCOL,
      'host inspection',
      timeoutS * 1000 + HOST_INSPECT_GRACE_MS,
      (request_id) => ({ type: 'host.inspect', request_id, command, timeout_s: timeoutS }),
      opts.onOutput
        ? (_percent, lines, stream, continues) => opts.onOutput?.(stream ?? 'stdout', lines, continues)
        : undefined,
    );
    if (!res.ok && res.error?.code === 'unsupported') {
      throw HttpError.conflict(res.error.message, { reason: 'node_unsupported' });
    }
    const parsed = res.ok ? ProbeExecResult.safeParse(res.result ?? {}) : null;
    if (!parsed?.success) {
      throw new HttpError(
        502,
        'unavailable',
        `${node.name} could not inspect its host: ${res.ok ? 'malformed result' : (res.error?.message ?? 'failed')}`,
        { reason: res.error?.code ?? 'failed' },
      );
    }
    const result = parsed.data;
    const shown = describeCommand(command);
    this.opts.events?.publish({
      type: 'node.inspect',
      actor,
      node_id: node.id,
      summary: `inspect ${node.name} (read-only): ${shown.length > 200 ? `${shown.slice(0, 199)}…` : shown} → ${result.error ?? (result.timed_out ? 'timed out' : `exit ${result.exit_code ?? result.signal}`)}`,
      data: {
        node_id: node.id,
        command: shown,
        exit_code: result.exit_code,
        timed_out: result.timed_out,
        error: result.error,
        ...(opts.job_id ? { job_id: opts.job_id } : {}),
      },
    });
    return { node_id: node.id, node_name: node.name, result };
  }

  /**
   * `node.exec` (protocol 35, task VM-347): one shell command on the node, as its user or (`as: host`) as root. Output
   * lines arrive through `onOutput` while it runs; aborting `signal` sends `node.exec_cancel` and the node ends it
   * (the result says `cancelled`). 409 `node_unavailable` / `node_outdated` (protocol < 35) / `node_unsupported`,
   * 409 `host_exec_refused` / `host_exec_unavailable` when the node will not or cannot run it as root, 502 otherwise.
   * The caller checks `runtime.allow_host_exec` and audits.
   */
  async exec(
    nodeId: string,
    input: { command: string; as: NodeExecAs; timeout_s: number; memory_mb: number; cwd?: string | undefined },
    opts: { onOutput?: OnExecOutput; signal?: AbortSignal } = {},
  ): Promise<NodeExecResult> {
    let requestId: string | undefined;
    const onAbort = () => {
      const conn = this.connections.get(nodeId);
      if (conn && requestId) this.send(conn.socket, { type: 'node.exec_cancel', request_id: requestId });
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    let res: NodeCommandResultMessage;
    try {
      res = await this.request<NodeCommandResultMessage>(
        nodeId,
        NODE_EXEC_PROTOCOL,
        'commands on nodes',
        input.timeout_s * 1000 + NODE_EXEC_GRACE_MS,
        (request_id) => {
          requestId = request_id;
          return {
            type: 'node.exec',
            request_id,
            command: input.command,
            as: input.as,
            timeout_s: input.timeout_s,
            memory_mb: input.memory_mb,
            ...(input.cwd ? { cwd: input.cwd } : {}),
          };
        },
        // Output lines (`stream` set); a node never sends progress lines without one for an exec.
        (_percent, lines, stream, continues) => opts.onOutput?.(stream ?? 'stdout', lines, continues),
      );
    } finally {
      opts.signal?.removeEventListener('abort', onAbort);
    }
    if (!res.ok) {
      const code = res.error?.code ?? 'failed';
      const text = res.error?.message ?? 'the node could not run the command';
      if (code === 'unsupported') throw HttpError.conflict(text, { reason: 'node_unsupported' });
      if (code === 'host_exec_refused' || code === 'host_exec_unavailable') {
        throw HttpError.conflict(text, { reason: code });
      }
      throw new HttpError(502, 'unavailable', text, { reason: code });
    }
    const parsed = NodeExecResult.safeParse(res.result ?? {});
    if (!parsed.success) throw new HttpError(502, 'unavailable', 'the node sent an invalid command result');
    return parsed.data;
  }

  /**
   * `POST /nodes/:id/wipe-accounts` (task 214, SPEC §17.30.1): the node removes its local account logins except those
   * a session holds. Same errors as {@link dockerAction}; a node-side failure is a 502.
   */
  async wipeAccounts(ref: string): Promise<{ node_id: string; node_name: string; removed: string[]; busy: string[] }> {
    const node = this.load(ref);
    const res = await this.request<NodeCommandResultMessage>(
      node.id,
      SECRETS_PROTOCOL,
      'wiping accounts',
      DOCKER_ACTION_TIMEOUT_MS,
      (request_id) => ({ type: 'accounts.wipe', request_id }),
    );
    if (!res.ok && res.error?.code === 'unsupported') {
      throw HttpError.conflict(res.error.message, { reason: 'node_unsupported' });
    }
    if (!res.ok) {
      throw new HttpError(502, 'unavailable', res.error?.message ?? 'the node could not wipe its accounts', {
        reason: res.error?.code ?? 'failed',
      });
    }
    const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
    // The accounts show it at once, not with the next heartbeat (VM-2830).
    this.opts.accounts?.nodeLoginsWiped?.(node.id, ids(res.result?.removed));
    this.opts.events?.publish({
      type: 'node.accounts_wiped',
      actor: 'owner',
      node_id: node.id,
      summary: `accounts wiped on ${node.name}`,
      data: { node_id: node.id, removed: ids(res.result?.removed), busy: ids(res.result?.busy) },
    });
    return { node_id: node.id, node_name: node.name, removed: ids(res.result?.removed), busy: ids(res.result?.busy) };
  }

  /**
   * `POST /nodes/:id/gc` (task 132): the node frees disk in the SPEC §4.7.1 order down to `target_mb` (default 80 % of
   * `allocatable.disk_gb`); `dry_run` (default) only lists what it would remove. 409 without a budget or for
   * protocol < 6; GC errors of single items are part of the result.
   */
  async diskGc(ref: string, req: NodeDiskGcRequest = {}): Promise<NodeDiskGcResult> {
    const node = this.load(ref);
    this.connectionFor(node.id, DISK_GC_PROTOCOL, 'disk GC');
    const budget = node.effective_resources.disk.budget_mb;
    const target = req.target_mb ?? (budget === null ? undefined : gcTargetMb(node));
    if (target === undefined) {
      throw HttpError.conflict('the node has no disk budget yet (no heartbeat): pass target_mb', {
        reason: 'no_budget',
      });
    }
    if (!this.disk) throw new HttpError(503, 'unavailable', 'disk GC is not available on this master');
    return this.sendDiskGc(node.id, this.disk.gcInput(node.id, target, req.dry_run ?? true));
  }

  /**
   * `POST /nodes/:id/docker-leftovers` (VM-3077): what fills the node's Docker without a VibeMachine label. Listed by
   * default; `dry_run: false` removes the chosen kinds. The node decides what is safe to take.
   */
  async dockerLeftovers(
    ref: string,
    req: NodeDockerLeftoversRequest,
    actor: string,
  ): Promise<NodeDockerLeftoversResult> {
    const node = this.load(ref);
    const res = await this.request<NodeCommandResultMessage>(
      node.id,
      DOCKER_LEFTOVERS_PROTOCOL,
      'Docker leftovers',
      DISK_GC_TIMEOUT_MS,
      (request_id) => ({
        type: 'docker.leftovers',
        request_id,
        dry_run: req.dry_run ?? true,
        kinds: req.kinds ?? [],
      }),
    );
    if (!res.ok && res.error?.code === 'unsupported') {
      throw HttpError.conflict(res.error.message, { reason: 'node_unsupported' });
    }
    if (!res.ok) {
      throw new HttpError(502, 'unavailable', res.error?.message ?? 'the node could not read its Docker', {
        reason: res.error?.code ?? 'failed',
      });
    }
    const parsed = NodeDockerLeftoversResult.safeParse({ ...res.result, node_id: node.id, node_name: node.name });
    if (!parsed.success) throw new HttpError(502, 'unavailable', 'the node sent an invalid list of Docker leftovers');
    const result = parsed.data;
    if (!result.dry_run) {
      this.opts.events?.publish({
        type: 'node.docker_leftovers_removed',
        actor,
        node_id: node.id,
        summary:
          `Docker leftovers removed on ${node.name}: ` +
          result.removed.map((r) => `${r.count} ${r.kind.replace('_', ' ')}`).join(', ') +
          ` (${result.before_mb} → ${result.after_mb} MB)`,
        data: { node_id: node.id, before_mb: result.before_mb, after_mb: result.after_mb, removed: result.removed },
      });
    }
    return result;
  }

  /** What nodes report about their copies of project files (VM-3075); set by the app. */
  projectFileCopies?: (nodeId: string, msg: NodeProjectFilesCopiesMessage) => void;

  /**
   * Has the node drop what version `rev` of a project's files does not need (null: everything). A node that is away
   * hears it when it next reports its copies, right after its hello.
   */
  async pruneProjectFiles(nodeId: string, projectId: string, rev: string | null): Promise<boolean> {
    const proto = this.protocolOf(nodeId);
    if (proto === null || proto < PROJECT_FILES_PROTOCOL) return false;
    const res = await this.request<NodeCommandResultMessage>(
      nodeId,
      PROJECT_FILES_PROTOCOL,
      'project files',
      DISK_GC_TIMEOUT_MS,
      (request_id) => ({ type: 'project_files.prune', request_id, project_id: projectId, rev }),
    );
    if (!res.ok) throw new Error(res.error?.message ?? 'failed');
    return true;
  }

  /** Completion of device logins on nodes (task 281); set by the app to the account registry. */
  loginReports?: (nodeId: string, msg: NodeAccountLoginDoneMessage) => void;
  /**
   * Labels and taints a joining node gets from the join token it used (task VM-535: a run's test machine joins with
   * `vibem.test-machine` labels and taint); null = none. Set by the app.
   */
  joinDecorator?: (joinTokenId: string) => { labels: Record<string, string>; taints: string[] } | null;
  /** Called after a node's `welcome` (tool preinstall, task 266; set by the app). */
  onConnected?: (nodeId: string) => void;
  /**
   * Master-down watchdog (protocol 27, task VM-144): `config` is what a node may push with on its own (null = send
   * nothing), sent after `welcome` and on {@link NodeService.refreshWatchdog}; `events` stores the outages a node
   * reports when it is back (acknowledged afterwards; a throw leaves them queued on the node).
   */
  watchdog?: {
    config(nodeId: string, channel: NodeChannelInfo): Omit<NodeWatchdogConfigMessage, 'type'> | null;
    events(nodeId: string, events: WatchdogEvent[]): void;
  };
  /** Device logins started on each node whose `account.login_done` has not arrived (task 285). */
  private readonly pendingLogins = new Map<string, Set<string>>();

  /**
   * Starts a device login of a node account on the node (task 281) and returns the URL + one-time code once the CLI
   * printed them; the outcome comes later as `account.login_done` ({@link loginReports}).
   */
  async accountLogin(
    ref: string,
    account: { id: string; name: string; provider: 'claude' | 'codex' },
  ): Promise<{ url: string; code: string; expires_at: string }> {
    const node = this.load(ref);
    const res = await this.request<NodeCommandResultMessage>(
      node.id,
      TOOLS_PROTOCOL,
      'account logins',
      ACCOUNT_LOGIN_START_TIMEOUT_MS,
      (request_id) => ({
        type: 'account.login',
        request_id,
        account_id: account.id,
        name: account.name,
        provider: account.provider,
      }),
    );
    if (!res.ok) {
      const code = res.error?.code ?? 'failed';
      const msg = res.error?.message ?? 'the node could not start the login';
      if (code === 'unsupported') throw HttpError.conflict(msg, { reason: 'node_unsupported' });
      if (code === 'busy') throw HttpError.conflict(msg, { reason: 'busy' });
      if (code === 'unsupported_provider') throw HttpError.badRequest(msg);
      throw new HttpError(502, 'unavailable', msg, { reason: code });
    }
    const r = res.result ?? {};
    if (typeof r.url !== 'string' || typeof r.code !== 'string' || typeof r.expires_at !== 'string') {
      throw new HttpError(502, 'unavailable', 'the node sent an invalid login prompt');
    }
    const pending = this.pendingLogins.get(node.id) ?? new Set<string>();
    pending.add(account.id);
    this.pendingLogins.set(node.id, pending);
    return { url: r.url, code: r.code, expires_at: r.expires_at };
  }

  /**
   * Claude "Log in here" (protocol 23, task 545): `claude setup-token` on the node; resolves with its authorize URL.
   * Node error codes come back as {@link HttpError}s (`busy` → 409, `no_prompt`/`failed` → 502).
   */
  async setupTokenStart(ref: string, loginId: string): Promise<{ url: string; expires_at: string }> {
    const res = await this.setupTokenRequest(ref, SETUP_TOKEN_START_TIMEOUT_MS, (request_id) => ({
      type: 'account.setup_token',
      request_id,
      login_id: loginId,
    }));
    const r = res ?? {};
    if (typeof r.url !== 'string' || !/^https:\/\//.test(r.url) || typeof r.expires_at !== 'string') {
      throw new HttpError(502, 'unavailable', 'the node sent an invalid sign-in URL');
    }
    return { url: r.url, expires_at: r.expires_at };
  }

  /** The owner's code for a pending `claude setup-token`; resolves with the long-lived token (never log it). */
  async setupTokenCode(ref: string, loginId: string, code: string): Promise<string> {
    const r = await this.setupTokenRequest(ref, SETUP_TOKEN_CODE_TIMEOUT_MS, (request_id) => ({
      type: 'account.setup_token_code',
      request_id,
      login_id: loginId,
      code,
    }));
    if (typeof r?.token !== 'string' || !/^sk-ant-oat\d{2}-[A-Za-z0-9_-]{20,}$/.test(r.token)) {
      throw new HttpError(502, 'unavailable', 'the node sent no valid Claude token');
    }
    return r.token;
  }

  /** Stops a pending `claude setup-token` (best effort). */
  async setupTokenCancel(ref: string, loginId: string): Promise<void> {
    await this.setupTokenRequest(ref, 15_000, (request_id) => ({
      type: 'account.setup_token_cancel',
      request_id,
      login_id: loginId,
    }));
  }

  private async setupTokenRequest(
    ref: string,
    timeoutMs: number,
    message: (requestId: string) => MasterToNodeMessage,
  ): Promise<Record<string, unknown> | undefined> {
    const node = this.load(ref);
    const res = await this.request<NodeCommandResultMessage>(
      node.id,
      SETUP_TOKEN_PROTOCOL,
      'Claude logins',
      timeoutMs,
      message,
    );
    if (res.ok) return res.result;
    const code = res.error?.code ?? 'failed';
    const msg = res.error?.message ?? 'the node could not run the Claude login';
    if (code === 'unsupported') throw HttpError.conflict(msg, { reason: 'node_unsupported' });
    if (code === 'busy') throw HttpError.conflict(msg, { reason: 'busy' });
    if (code === 'not_found') throw HttpError.notFound(msg);
    if (code === 'bad_code') throw HttpError.badRequest(msg, { reason: 'bad_code' });
    throw new HttpError(502, 'unavailable', msg, { reason: code });
  }

  /**
   * One cheap provider call with an account on the node (protocol 22, task 541) for its provider-reported limit
   * windows. A vault account's credential is fetched by the node with `secrets.request` on `probeId`.
   */
  async accountProbe(
    ref: string,
    probeId: string,
    account: { id: string; name: string; provider: 'claude' | 'codex'; node_login: boolean },
  ): Promise<AccountProbeResult> {
    const node = this.load(ref);
    const res = await this.request<NodeCommandResultMessage>(
      node.id,
      ACCOUNT_PROBE_PROTOCOL,
      'limits refresh',
      ACCOUNT_PROBE_TIMEOUT_MS,
      (request_id) => ({
        type: 'account.probe',
        request_id,
        probe_id: probeId,
        account: { id: account.id, name: account.name, node_login: account.node_login },
        provider: account.provider,
      }),
    );
    if (!res.ok) {
      const code = res.error?.code ?? 'failed';
      const msg = res.error?.message ?? 'the node could not run the call';
      if (code === 'unsupported') throw HttpError.conflict(msg, { reason: 'node_unsupported' });
      if (code === 'busy') throw HttpError.conflict(msg, { reason: 'busy' });
      if (code === 'no_login') throw HttpError.conflict(msg, { reason: 'no_login' });
      throw new HttpError(502, 'unavailable', msg, { reason: code });
    }
    const parsed = AccountProbeResult.safeParse(res.result ?? {});
    if (!parsed.success) throw new HttpError(502, 'unavailable', 'the node sent an invalid probe result');
    return parsed.data;
  }

  /** Whether the connected node answers `account.auth_check` (VM-2208). */
  canCheckAccountAuth(nodeId: string): boolean {
    const conn = this.connections.get(nodeId);
    return conn?.greeted === true && conn.accountAuthCheck === true;
  }

  /**
   * `account.auth_check` (VM-2208): does the provider still accept the account's login on the node? Reads the login's
   * credential file and asks the provider's free usage endpoint; never a model call. 409 `node_unsupported` without the
   * capability, `no_login` when the node holds no login of the account, `busy`/`unavailable` as other commands.
   */
  async accountAuthCheck(
    nodeId: string,
    account: { id: string; name: string; provider: 'claude' | 'codex' },
  ): Promise<AccountAuthCheckResult> {
    if (!this.canCheckAccountAuth(nodeId)) {
      throw HttpError.conflict('the node cannot check account logins', { reason: 'node_unsupported' });
    }
    const res = await this.request<NodeCommandResultMessage>(nodeId, 1, 'login check', 60_000, (request_id) => ({
      type: 'account.auth_check',
      request_id,
      account: { id: account.id, name: account.name },
      provider: account.provider,
    }));
    if (!res.ok) {
      const code = res.error?.code ?? 'failed';
      const msg = res.error?.message ?? 'the node could not check the login';
      if (code === 'unsupported') throw HttpError.conflict(msg, { reason: 'node_unsupported' });
      if (code === 'no_login') throw HttpError.conflict(msg, { reason: 'no_login' });
      throw new HttpError(502, 'unavailable', msg, { reason: code });
    }
    const parsed = AccountAuthCheckResult.safeParse(res.result ?? {});
    if (!parsed.success) throw new HttpError(502, 'unavailable', 'the node sent an invalid login check result');
    return parsed.data;
  }

  /** `GET /nodes/:id/tools` (task 211): the node's tools, installed versions and current. */
  async tools(ref: string): Promise<NodeTools> {
    const node = this.load(ref);
    const result = await this.toolCommand(node, 'list tools', 30_000, (request_id) => ({
      type: 'tools.list',
      request_id,
    }));
    const parsed = NodeTools.safeParse({ ...result, node_id: node.id, node_name: node.name });
    if (!parsed.success) throw new HttpError(502, 'unavailable', 'the node sent an invalid tool list');
    return parsed.data;
  }

  /**
   * `POST /nodes/:id/tools/:name/update|rollback` (task 211): install (default latest) + smoke test + switch, or switch
   * back to an installed version. Audited as `node.tool_changed`.
   */
  async changeTool(
    ref: string,
    name: string,
    kind: 'update' | 'rollback',
    req: NodeToolChangeRequest,
    actor: string,
    /** Versions projects pin (task 280): the update's cleanup keeps them. */
    keep: readonly string[] = [],
    /** Ask for the format-drift check of the new version (task 217; config `tools.conformance`). */
    conformance = false,
  ): Promise<NodeToolChange> {
    const node = this.load(ref);
    // Rollback takes any installed version directory (task 303); an update installs a published semver.
    if (kind === 'update' && req.version && !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,40})?$/.test(req.version)) {
      throw new HttpError(
        400,
        'validation_failed',
        `update needs an exact version such as 2.1.332 (got ${req.version})`,
        [{ path: 'body.version', message: 'expected an exact version such as 2.1.332' }],
      );
    }
    const result = await this.toolCommand(node, `${kind} ${name}`, TOOLS_TIMEOUT_MS, (request_id) =>
      kind === 'update'
        ? {
            type: 'tools.update',
            request_id,
            name,
            version: req.version ?? null,
            ...(keep.length ? { keep: [...keep] } : {}),
            ...(conformance ? { conformance: true } : {}),
          }
        : { type: 'tools.rollback', request_id, name, version: req.version ?? null },
    );
    const parsed = NodeToolChange.safeParse({ ...result, node_id: node.id, node_name: node.name });
    if (!parsed.success) throw new HttpError(502, 'unavailable', 'the node sent an invalid tool result');
    const change = parsed.data;
    if (change.action !== 'unchanged') {
      this.opts.events?.publish({
        type: 'node.tool_changed',
        actor,
        node_id: node.id,
        summary: `${name} on ${node.name}: ${change.previous ?? 'none'} → ${change.current ?? 'none'} (${kind})`,
        data: { ...change } as unknown as JsonObject,
      });
    }
    return change;
  }

  /**
   * Nix packages of a node (SPEC §17.32, task 297): `list` (installed per profile), `converge` (make the named profiles
   * hold exactly their packages from a nixpkgs revision) and `gc`. The master's package lists and API are task 298.
   */
  async packages(
    ref: string,
    command:
      | { type: 'packages.list' }
      | { type: 'packages.gc' }
      | { type: 'packages.converge'; revision: string; profiles: NodePackageProfileSpec[] },
  ): Promise<Record<string, unknown>> {
    const node = this.load(ref);
    // A message the node's schema refuses would never be answered: check it here.
    const checked = MasterToNodeMessageSchema.safeParse({ ...command, request_id: 'check' });
    if (!checked.success) {
      const issue = checked.error.issues[0];
      const msg = issue ? `${issue.path.join('.')}: ${issue.message}` : 'invalid packages command';
      throw new HttpError(400, 'validation_failed', msg, [{ path: 'body', message: msg }]);
    }
    const res = await this.request<NodeCommandResultMessage>(
      node.id,
      PACKAGES_PROTOCOL,
      'packages',
      command.type === 'packages.list' ? 30_000 : PACKAGES_TIMEOUT_MS,
      (request_id) => ({ ...command, request_id }) as MasterToNodeMessage,
    );
    if (res.ok) return res.result ?? {};
    const code = res.error?.code ?? 'failed';
    const msg = res.error?.message ?? `the node could not run ${command.type}`;
    if (code === 'unsupported') throw HttpError.conflict(msg, { reason: 'node_unsupported' });
    if (code === 'invalid') throw new HttpError(400, 'validation_failed', msg, [{ path: 'body', message: msg }]);
    throw new HttpError(502, 'unavailable', msg, { reason: code });
  }

  private async toolCommand(
    node: Node,
    what: string,
    timeoutMs: number,
    message: (requestId: string) => MasterToNodeMessage,
  ): Promise<Record<string, unknown>> {
    const res = await this.request<NodeCommandResultMessage>(
      node.id,
      TOOLS_PROTOCOL,
      'tool updates',
      timeoutMs,
      message,
    );
    if (res.ok) return res.result ?? {};
    const code = res.error?.code ?? 'failed';
    const msg = res.error?.message ?? `the node could not ${what}`;
    if (code === 'unsupported') throw HttpError.conflict(msg, { reason: 'node_unsupported' });
    if (code === 'unknown_tool' || code === 'not_installed' || code === 'bad_version') {
      throw new HttpError(400, 'validation_failed', msg, [{ path: 'params.name', message: msg }]);
    }
    if (code === 'busy') throw HttpError.conflict(msg, { reason: 'busy' });
    throw new HttpError(502, 'unavailable', msg, { reason: code });
  }

  private async sendDiskGc(
    nodeId: string,
    input: Omit<NodeDiskGcMessage, 'type' | 'request_id'>,
  ): Promise<NodeDiskGcResult> {
    const node = this.load(nodeId);
    const res = await this.request<NodeCommandResultMessage>(
      node.id,
      DISK_GC_PROTOCOL,
      'disk GC',
      DISK_GC_TIMEOUT_MS,
      (request_id) => ({ type: 'disk.gc', request_id, ...input }),
    );
    if (!res.ok && res.error?.code === 'unsupported') {
      throw HttpError.conflict(res.error.message, { reason: 'node_unsupported' });
    }
    if (!res.ok) {
      throw new HttpError(502, 'unavailable', res.error?.message ?? 'the node could not run the disk GC', {
        reason: res.error?.code ?? 'failed',
      });
    }
    const parsed = NodeDiskGcResult.safeParse({ ...res.result, node_id: node.id, node_name: node.name });
    if (!parsed.success) throw new HttpError(502, 'unavailable', 'the node sent an invalid disk GC result');
    return parsed.data;
  }

  /** `mcp.check` on a node (protocol 6, task 137): the node starts the server and lists its tools. */
  /** `mcp.install` (task 257): installs an MCP server's pinned version on the node (made current). */
  async mcpInstall(
    nodeId: string,
    server: NodeMcpInstallSpec,
  ): Promise<{ tool: string; version: string; installed: boolean }> {
    const res = await this.request<NodeCommandResultMessage>(
      nodeId,
      MCP_INSTALL_PROTOCOL,
      'MCP installs',
      MCP_INSTALL_TIMEOUT_MS,
      (request_id) => ({ type: 'mcp.install', request_id, server }),
    );
    if (!res.ok) {
      throw new HttpError(502, 'unavailable', res.error?.message ?? 'the node could not install the server', {
        reason: res.error?.code ?? 'failed',
      });
    }
    const r = res.result ?? {};
    return { tool: String(r.tool ?? ''), version: String(r.version ?? ''), installed: r.installed === true };
  }

  async mcpCheck(nodeId: string, server: NodeMcpCheckMessage['server']): Promise<NodeMcpCheckResult> {
    const res = await this.request<NodeCommandResultMessage>(
      nodeId,
      DISK_GC_PROTOCOL,
      'MCP checks',
      MCP_CHECK_TIMEOUT_MS,
      (request_id) => ({ type: 'mcp.check', request_id, server }),
    );
    if (!res.ok && res.error?.code === 'unsupported') {
      throw HttpError.conflict(res.error.message, { reason: 'node_unsupported' });
    }
    if (!res.ok) {
      throw new HttpError(502, 'unavailable', res.error?.message ?? 'the node could not check the server', {
        reason: res.error?.code ?? 'failed',
      });
    }
    const r = res.result ?? {};
    return {
      ok: r.ok === true,
      tools: Array.isArray(r.tools) ? r.tools.filter((t): t is string => typeof t === 'string').slice(0, 1000) : [],
      schema_tokens: typeof r.schema_tokens === 'number' ? Math.max(0, Math.round(r.schema_tokens)) : 0,
      ms: typeof r.ms === 'number' ? Math.max(0, Math.round(r.ms)) : 0,
      error: typeof r.error === 'string' ? r.error.slice(0, 2000) : null,
      ...(typeof r.project_image === 'boolean' ? { project_image: r.project_image } : {}),
    };
  }

  /**
   * Connected nodes that can run stdio MCP sidecars (protocol 43, task VM-1058), by name; `secure` = the channel may
   * carry the integration's credential.
   */
  mcpSidecarNodes(allowInsecure = false): { id: string; name: string; secure: boolean }[] {
    return this.connectedNodeIds(MCP_SIDECAR_PROTOCOL)
      .map((id) => ({
        id,
        name: this.repos.nodes.get(id)?.name ?? id,
        secure: allowInsecure || this.channelSecure(id),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * `mcp.sidecar` (protocol 43, task VM-1058): one JSON-RPC message to an integration's stdio MCP sidecar on the node;
   * resolves with the server's answer (null for a notification). 502 with the node's error otherwise.
   */
  async mcpSidecar(
    nodeId: string,
    sidecar: NodeMcpSidecarSpec,
    message: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> {
    const res = await this.request<NodeCommandResultMessage>(
      nodeId,
      MCP_SIDECAR_PROTOCOL,
      'MCP sidecars',
      timeoutMs + MCP_SIDECAR_START_MS,
      (request_id) => ({ type: 'mcp.sidecar', request_id, sidecar, message, timeout_ms: timeoutMs }),
    );
    if (!res.ok) {
      const code = res.error?.code ?? 'failed';
      throw new HttpError(
        code === 'unsupported' || code === 'insecure' ? 409 : 502,
        code === 'unsupported' || code === 'insecure' ? 'conflict' : 'unavailable',
        res.error?.message ?? 'the node could not run the MCP sidecar',
        { reason: code === 'unsupported' ? 'node_unsupported' : code === 'failed' ? 'integration_failed' : code },
      );
    }
    return res.result?.answer ?? null;
  }

  /** `mcp.sidecar_stop` (protocol 43, task VM-1058): stops an integration's sidecar; whether one ran. */
  async mcpSidecarStop(nodeId: string, key: string): Promise<boolean> {
    const res = await this.request<NodeCommandResultMessage>(
      nodeId,
      MCP_SIDECAR_PROTOCOL,
      'MCP sidecars',
      30_000,
      (request_id) => ({ type: 'mcp.sidecar_stop', request_id, key }),
    );
    return res.ok && res.result?.stopped === true;
  }

  /** `run.start` on the run's node (protocol 7, task 268); rejects with the node's error. */
  async startRun(nodeId: string, run: NodeRunStartMessage['run']): Promise<void> {
    // A node before protocol 25 refuses a null time limit (task VM-87): it gets the longest one it accepts.
    const proto = this.protocolOf(nodeId);
    if (run.max_run_minutes === null && proto !== null && proto < NO_TIME_LIMIT_PROTOCOL) {
      run = { ...run, max_run_minutes: LEGACY_MAX_RUN_MINUTES };
    }
    // A node before protocol 26 refuses `attachments/task-<KEY>/` paths (task VM-150): it gets the message ones only.
    if (run.attachments?.length && proto !== null && proto < TASK_ATTACHMENTS_PROTOCOL) {
      const kept = run.attachments.filter((a) => !a.path.startsWith('attachments/task-'));
      const { attachments: _all, ...rest } = run;
      run = kept.length ? { ...rest, attachments: kept } : rest;
    }
    // A node before protocol 49 cannot stream large files (task VM-2106): it gets the task's other files (the prompt
    // names `vibem task files <KEY>`); a large message attachment needs the update (the request refuses it).
    if (run.attachments?.length && proto !== null && proto < ATTACHMENT_STREAM_PROTOCOL) {
      const kept = run.attachments.filter((a) => a.data !== undefined || !a.path.startsWith('attachments/task-'));
      const { attachments: _all, ...rest } = run;
      run = kept.length ? { ...rest, attachments: kept } : rest;
    }
    const res = await this.request<NodeCommandResultMessage>(
      nodeId,
      attachmentsProtocol(run.attachments, RUNS_PROTOCOL),
      streamedBytes(run.attachments) ? 'large attachments' : 'runs',
      attachmentsTimeout(run.attachments),
      (request_id) => ({ type: 'run.start', request_id, run }),
    );
    if (!res.ok) throw new Error(res.error?.message ?? 'the node refused the run');
  }

  /**
   * `script.run` (protocol 17, task 356): an automation script in a fresh checkout on the node; resolves when it
   * ended (any exit code) with its output tail, rejects when the node could not start it.
   */
  async runScript(nodeId: string, script: NodeScriptRunMessage['script']): Promise<ScriptRunResult> {
    const res = await this.request<NodeCommandResultMessage>(
      nodeId,
      SCRIPT_PROTOCOL,
      'automation scripts',
      // The files come before the script's own time starts (VM-3142), the one it built goes up after it (VM-3148).
      script.timeout_s * 1000 +
        SCRIPT_SLACK_MS +
        streamMs((script.files ?? []).reduce((n, f) => n + f.size, script.collect ? ARTIFACT_MAX_BYTES : 0)),
      (request_id) => ({ type: 'script.run', request_id, script }),
    );
    if (!res.ok) throw new Error(res.error?.message ?? 'the node could not run the script');
    const parsed = ScriptRunResult.safeParse(res.result ?? {});
    if (!parsed.success) throw new Error('the node sent an invalid script result');
    return parsed.data;
  }

  /**
   * `script.release` (protocol 42, VM-1152): the node removes the shared script workspace `key`. False when the node
   * does not know the key; rejects when it is not connected or speaks an older protocol.
   */
  async releaseScriptWorkspace(nodeId: string, key: string): Promise<boolean> {
    const res = await this.request<NodeCommandResultMessage>(
      nodeId,
      SCRIPT_SHARED_PROTOCOL,
      'shared script workspaces',
      RUN_START_TIMEOUT_MS,
      (request_id) => ({ type: 'script.release', request_id, key }),
    );
    if (!res.ok) throw new Error(res.error?.message ?? 'the node could not release the workspace');
    return (res.result as { released?: unknown } | undefined)?.released === true;
  }

  /**
   * `script.stop` (protocol 42, VM-1152): the node stops the running script `id` (its `script.run` then ends with
   * `stopped`). False when no such script runs there; rejects when it is not connected or speaks an older protocol.
   */
  async stopScript(nodeId: string, id: string): Promise<boolean> {
    const res = await this.request<NodeCommandResultMessage>(
      nodeId,
      SCRIPT_SHARED_PROTOCOL,
      'stopping scripts',
      RUN_START_TIMEOUT_MS,
      (request_id) => ({ type: 'script.stop', request_id, id }),
    );
    if (!res.ok) throw new Error(res.error?.message ?? 'the node could not stop the script');
    return (res.result as { stopped?: unknown } | undefined)?.stopped === true;
  }

  /** `run.stop` on the run's node; false when the node is not connected or does not know the run. */
  async stopRun(
    nodeId: string,
    runId: string,
    reason: string,
    kill = false,
    keep = false,
    salvage = false,
  ): Promise<boolean> {
    const res = await this.request<NodeCommandResultMessage>(
      nodeId,
      keep ? TAKEOVER_PROTOCOL : RUNS_PROTOCOL,
      keep ? 'takeover' : 'runs',
      RUN_START_TIMEOUT_MS,
      // Nodes before protocol 12 ignore `kill` (they interrupt with their grace period).
      (request_id) => ({
        type: 'run.stop',
        request_id,
        run_id: runId,
        reason,
        ...(kill ? { kill: true } : {}),
        ...(keep ? { keep: true } : {}),
        ...(salvage ? { salvage: true } : {}),
      }),
    );
    return res.ok;
  }

  /** `run.steer` on the run's node (protocol 12, task 316): the message is in the session's input. */
  async runSteer(
    nodeId: string,
    runId: string,
    text: string,
    by: string,
    attachments?: NodeAttachment[],
  ): Promise<void> {
    const res = await this.request<NodeCommandResultMessage>(
      nodeId,
      attachmentsProtocol(attachments, RUN_CONTROL_PROTOCOL),
      streamedBytes(attachments) ? 'large attachments' : attachments?.length ? 'attachments' : 'steer',
      attachmentsTimeout(attachments),
      (request_id) => ({
        type: 'run.steer',
        request_id,
        run_id: runId,
        text,
        by,
        ...(attachments?.length ? { attachments } : {}),
      }),
    );
    if (!res.ok) {
      throw HttpError.conflict(res.error?.message ?? 'the node could not deliver the message', {
        reason: res.error?.code === 'unsupported' ? 'node_unsupported' : (res.error?.code ?? 'failed'),
      });
    }
  }

  /** `run.input` (protocol 16, task 359): a user message into the run's interactive session. */
  async runInput(
    nodeId: string,
    runId: string,
    text: string,
    attachments?: NodeAttachment[],
    messageId?: string,
  ): Promise<void> {
    const res = await this.request<NodeCommandResultMessage>(
      nodeId,
      attachmentsProtocol(attachments, INTERACTIVE_PROTOCOL),
      streamedBytes(attachments) ? 'large attachments' : attachments?.length ? 'attachments' : 'interactive sessions',
      attachmentsTimeout(attachments),
      (request_id) => ({
        type: 'run.input',
        request_id,
        run_id: runId,
        text,
        ...(messageId ? { message_id: messageId } : {}),
        ...(attachments?.length ? { attachments } : {}),
      }),
    );
    if (!res.ok) {
      throw HttpError.conflict(res.error?.message ?? 'the node could not deliver the message', {
        reason: res.error?.code === 'unsupported' ? 'node_unsupported' : (res.error?.code ?? 'failed'),
      });
    }
  }

  /** `run.control` on the run's node (protocol 12, task 184); the node's new control state of the run. */
  async runControl(nodeId: string, runId: string, control: RunControlAction): Promise<RunControlState> {
    const res = await this.request<NodeCommandResultMessage>(
      nodeId,
      control.action === 'sleep' ? RUN_SLEEP_PROTOCOL : RUN_CONTROL_PROTOCOL,
      control.action === 'sleep' ? 'sleep' : 'run control',
      RUN_CONTROL_TIMEOUT_MS,
      (request_id) => ({ type: 'run.control', request_id, run_id: runId, control }),
    );
    if (!res.ok && res.error?.code === 'unsupported') {
      throw HttpError.conflict(res.error.message, { reason: 'node_unsupported' });
    }
    if (!res.ok) {
      throw HttpError.conflict(res.error?.message ?? 'the node could not control the run', {
        reason: res.error?.code ?? 'failed',
      });
    }
    const parsed = RunControlState.safeParse(res.result);
    if (!parsed.success) throw new HttpError(502, 'unavailable', 'the node sent an invalid run control state');
    return parsed.data;
  }

  /**
   * `run.push` on the run's node (protocol 28, task VM-154): the node pushes the run's own branch of every writable
   * repo now; its per-repo results. Node errors (not running there, a push in progress, host runtime) become 409s.
   */
  async runPush(nodeId: string, runId: string): Promise<RunPushRepoResult[]> {
    const res = await this.request<NodeCommandResultMessage>(
      nodeId,
      RUN_PUSH_PROTOCOL,
      'push on demand',
      RUN_PUSH_TIMEOUT_MS,
      (request_id) => ({ type: 'run.push', request_id, run_id: runId }),
    );
    if (!res.ok) {
      throw HttpError.conflict(res.error?.message ?? 'the node could not push the run', {
        reason: res.error?.code === 'unsupported' ? 'node_unsupported' : (res.error?.code ?? 'failed'),
      });
    }
    const parsed = RunPushRepoResult.array()
      .max(100)
      .safeParse((res.result as { repos?: unknown } | undefined)?.repos);
    if (!parsed.success) throw new HttpError(502, 'unavailable', 'the node sent an invalid push result');
    return parsed.data;
  }

  /**
   * `run.git_status` on the run's node (protocol 39, task VM-944): the run branch's local commits per writable repo
   * (the node freezes the run briefly to read its untrusted repos and caches the answer). Node errors become 409s; an
   * older node 409 `node_outdated`.
   */
  async runGitStatus(nodeId: string, runId: string): Promise<RunGitStatusRepo[]> {
    const res = await this.request<NodeCommandResultMessage>(
      nodeId,
      RUN_GIT_STATUS_PROTOCOL,
      'the run branch status',
      RUN_GIT_STATUS_TIMEOUT_MS,
      (request_id) => ({ type: 'run.git_status', request_id, run_id: runId }),
    );
    if (!res.ok) {
      throw HttpError.conflict(res.error?.message ?? 'the node could not read the run branches', {
        reason: res.error?.code === 'unsupported' ? 'node_unsupported' : (res.error?.code ?? 'failed'),
      });
    }
    const parsed = RunGitStatusRepo.array()
      .max(100)
      .safeParse((res.result as { repos?: unknown } | undefined)?.repos);
    if (!parsed.success) throw new HttpError(502, 'unavailable', 'the node sent an invalid run branch status');
    return parsed.data;
  }

  /**
   * `files` on a node (protocol 13, task 167): the node's answer as is, or an `HttpError` from its error code
   * (`not_found` 404, `invalid` 400, `forbidden` 403, `unsupported` 409, anything else 502).
   */
  async files(nodeId: string, request: FilesRequest): Promise<Record<string, unknown>> {
    const res = await this.request<NodeCommandResultMessage>(
      nodeId,
      FILES_PROTOCOL,
      'the file browser',
      FILES_TIMEOUT_MS,
      (request_id) => ({ type: 'files', request_id, request }),
    );
    if (res.ok) return (res.result ?? {}) as Record<string, unknown>;
    const message = res.error?.message ?? 'the node could not read the files';
    const code = res.error?.code;
    if (code === 'not_found') throw new HttpError(404, 'not_found', message);
    if (code === 'invalid') throw new HttpError(400, 'validation_failed', message);
    if (code === 'forbidden') throw new HttpError(403, 'forbidden', message);
    if (code === 'unsupported') throw HttpError.conflict(message, { reason: 'node_unsupported' });
    throw new HttpError(502, 'unavailable', message, { reason: code ?? 'failed' });
  }

  /**
   * `git.merge` on a node (protocol 14, task 333): the node's `MergeBranchResult`, or an `HttpError` (409 offline /
   * outdated node, 502 when the node's git failed — the message says why).
   */
  async gitMerge(nodeId: string, input: Omit<NodeGitMergeMessage, 'type' | 'request_id'>): Promise<MergeBranchResult> {
    const res = await this.request<NodeCommandResultMessage>(
      nodeId,
      input.sha === undefined ? GIT_MERGE_PROTOCOL : GIT_MERGE_SHA_PROTOCOL,
      'node-side merges',
      GIT_MERGE_TIMEOUT_MS,
      (request_id) => ({ type: 'git.merge', request_id, ...input }),
    );
    if (!res.ok) {
      throw new HttpError(502, 'unavailable', res.error?.message ?? 'the node could not merge', {
        reason: res.error?.code ?? 'failed',
      });
    }
    const r = (res.result ?? {}) as MergeBranchResult;
    if (!['fast_forward', 'merged', 'up_to_date', 'conflict', 'missing'].includes(r.status)) {
      throw new HttpError(502, 'unavailable', 'the node sent an invalid merge result');
    }
    return r;
  }

  /** `browser.open` / `browser.close` / `browser.list` (protocol 15, task 165). */
  async browser(
    nodeId: string,
    msg:
      | { type: 'browser.open'; session: NodeBrowserOpenMessage['session'] }
      | { type: 'browser.close'; id: string }
      | { type: 'browser.list' },
  ): Promise<Record<string, unknown>> {
    const res = await this.request<NodeCommandResultMessage>(
      nodeId,
      BROWSER_PROTOCOL,
      'browser sessions',
      msg.type === 'browser.open' ? BROWSER_OPEN_TIMEOUT_MS : 30_000,
      (request_id) => ({ ...msg, request_id }) as MasterToNodeMessage,
    );
    if (!res.ok) {
      throw new HttpError(502, 'unavailable', res.error?.message ?? 'the node could not handle the browser', {
        reason: res.error?.code ?? 'failed',
      });
    }
    return res.result ?? {};
  }

  /** `terminal.open` / `terminal.close` / `terminal.list` (protocol 21, task 480); node error codes map to HTTP. */
  async terminal(
    nodeId: string,
    msg:
      | { type: 'terminal.open'; terminal: NodeTerminalOpenMessage['terminal'] }
      | { type: 'terminal.close'; id: string }
      | { type: 'terminal.history'; id: string }
      | { type: 'terminal.list'; ack?: string[] },
  ): Promise<Record<string, unknown>> {
    const res = await this.request<NodeCommandResultMessage>(
      nodeId,
      TERMINAL_PROTOCOL,
      'terminals',
      // A workspace terminal clones the repos and starts a container first.
      msg.type === 'terminal.open' && msg.terminal.workspace
        ? BROWSER_OPEN_TIMEOUT_MS
        : msg.type === 'terminal.close'
          ? TERMINAL_CLOSE_TIMEOUT_MS
          : 30_000,
      (request_id) => ({ ...msg, request_id }) as MasterToNodeMessage,
    );
    if (!res.ok) {
      const code = res.error?.code ?? 'failed';
      const message = res.error?.message ?? 'the node could not handle the terminal';
      if (code === 'not_found') throw HttpError.notFound(message);
      if (code === 'forbidden') throw new HttpError(403, 'forbidden', message);
      if (code === 'conflict') {
        throw HttpError.conflict(message, {
          reason: /is in use by another session/.test(message) ? 'account_busy' : 'container_not_running',
        });
      }
      if (code === 'unsupported') throw HttpError.conflict(message, { reason: 'node_unsupported' });
      throw new HttpError(502, 'unavailable', message, { reason: code });
    }
    return res.result ?? {};
  }

  /** `run.monitor` on the run's node (protocol 6, task 183). */
  async runMonitor(nodeId: string, runId: string): Promise<RunMonitorSnapshot> {
    const res = await this.request<NodeCommandResultMessage>(
      nodeId,
      DISK_GC_PROTOCOL,
      'the run monitor',
      RUN_MONITOR_TIMEOUT_MS,
      (request_id) => ({ type: 'run.monitor', request_id, run_id: runId }),
    );
    if (!res.ok && res.error?.code === 'unsupported') {
      throw HttpError.conflict(res.error.message, { reason: 'node_unsupported' });
    }
    if (!res.ok) {
      throw new HttpError(502, 'unavailable', res.error?.message ?? 'the node could not read the run', {
        reason: res.error?.code ?? 'failed',
      });
    }
    const parsed = RunMonitorSnapshot.safeParse(res.result);
    if (!parsed.success) throw new HttpError(502, 'unavailable', 'the node sent an invalid run monitor snapshot');
    return parsed.data;
  }

  /** Did the node's channel arrive over TLS or loopback (task 214)? */
  channelSecure(nodeId: string): boolean {
    return this.connections.get(nodeId)?.channel.secure === true;
  }

  /** Nodes connected right now. */
  connectedNodes(): Node[] {
    return this.repos.nodes.list().filter((n) => this.connected(n.id));
  }

  /**
   * Removes a purged project's data on every node (protocol 20, task 452): one line per node. A node that is offline,
   * speaks an older protocol or fails (also in part) keeps a pending purge (task 454) that is sent again when it next says hello.
   */
  async purgeProject(project: { id: string; slug: string }): Promise<string[]> {
    const lines: string[] = [];
    for (const node of this.repos.nodes.list()) {
      const proto = this.protocolOf(node.id);
      if (proto === null) {
        this.repos.nodePurges.add(node.id, project, 'offline', false);
        lines.push(`node ${node.name}: offline — purged when it reconnects`);
        continue;
      }
      if (proto < PROJECT_PURGE_PROTOCOL) {
        this.repos.nodePurges.add(node.id, project, `protocol ${proto}`, false);
        lines.push(
          `node ${node.name}: protocol ${proto} < ${PROJECT_PURGE_PROTOCOL} — purged when it reconnects updated`,
        );
        continue;
      }
      try {
        lines.push(`node ${node.name}: ${await this.sendPurge(node.id, project)}`);
        this.repos.nodePurges.remove(node.id, project.id);
      } catch (err) {
        this.repos.nodePurges.add(node.id, project, (err as Error).message.slice(0, 500), true);
        lines.push(`node ${node.name}: purge failed (retried when it reconnects): ${(err as Error).message}`);
      }
    }
    return lines;
  }

  private async sendPurge(nodeId: string, project: { id: string; slug: string }): Promise<string> {
    const res = await this.request<NodeCommandResultMessage>(
      nodeId,
      PROJECT_PURGE_PROTOCOL,
      'project purge',
      DISK_GC_TIMEOUT_MS,
      (request_id) => ({ type: 'project.purge', request_id, project_id: project.id, slug: project.slug }),
    );
    if (!res.ok) throw new Error(res.error?.message ?? 'failed');
    const r = (res.result ?? {}) as {
      containers?: number;
      images?: number;
      volumes?: number;
      dirs?: string[];
      kept?: string[];
      errors?: string[];
    };
    const line = `removed ${r.containers ?? 0} containers, ${r.images ?? 0} images, ${r.volumes ?? 0} volumes, ${(r.dirs ?? []).join(', ') || 'no directories'}${r.kept?.length ? `; kept: ${r.kept.join('; ')}` : ''}${r.errors?.length ? `; errors: ${r.errors.join('; ')}` : ''}`;
    // Part of the data is still there: the purge stays pending and is sent again (VM-2456).
    if (r.errors?.length) throw new Error(line);
    return line;
  }

  /**
   * Deletes provider session files of runs past transcript retention on their node (`sessions.prune`, task VM-7);
   * resolves to the run ids the node handled. A node that is not connected or older answers nothing (the gc job asks
   * again next time); a node error throws.
   */
  async pruneSessions(
    nodeId: string,
    sessions: readonly NodeSessionsPruneMessage['sessions'][number][],
  ): Promise<string[]> {
    const proto = this.protocolOf(nodeId);
    if (proto === null || proto < SESSIONS_PRUNE_PROTOCOL) return [];
    const pruned: string[] = [];
    for (let i = 0; i < sessions.length; i += SESSIONS_PRUNE_BATCH) {
      const batch = sessions.slice(i, i + SESSIONS_PRUNE_BATCH).map((s) => ({
        run_id: s.run_id,
        account_id: s.account_id,
        provider: s.provider,
        session_id: s.session_id,
      }));
      const res = await this.request<NodeCommandResultMessage>(
        nodeId,
        SESSIONS_PRUNE_PROTOCOL,
        'session pruning',
        DISK_GC_TIMEOUT_MS,
        (request_id) => ({ type: 'sessions.prune', request_id, sessions: batch }),
      );
      if (!res.ok) throw new Error(res.error?.message ?? 'failed');
      pruned.push(...(((res.result ?? {}) as Partial<NodeSessionsPruneResult>).pruned ?? []));
    }
    return pruned;
  }

  private readonly replaying = new Set<string>();

  /**
   * Sends the purges a (re)connected node still owes (task 454), one after the other; a failure stays pending for the
   * next hello. Each success is recorded as a `node.project_purged` activity event.
   */
  async replayPurges(nodeId: string): Promise<number> {
    if (this.replaying.has(nodeId)) return 0;
    const proto = this.protocolOf(nodeId);
    if (proto === null || proto < PROJECT_PURGE_PROTOCOL) return 0;
    const pending = this.repos.nodePurges.list(nodeId);
    if (pending.length === 0) return 0;
    this.replaying.add(nodeId);
    let done = 0;
    try {
      for (const p of pending) {
        const project = { id: p.project_id, slug: p.slug };
        // The slug names the workspaces folder, and a new project may have it by now: its folder stays. The id in its
        // place names none; the old project's leftover session folders go at the node's next start.
        const taken = this.repos.projects.getBySlug(p.slug) !== undefined;
        const name = this.repos.nodes.get(nodeId)?.name ?? nodeId;
        try {
          const line = await this.sendPurge(nodeId, taken ? { ...project, slug: p.project_id.toLowerCase() } : project);
          this.repos.nodePurges.remove(nodeId, p.project_id);
          done++;
          this.opts.events?.publish({
            type: 'node.project_purged',
            node_id: nodeId,
            actor: 'system',
            summary: `node ${name} removed the data of purged project ${p.slug}`,
            data: { slug: p.slug, purged_project_id: p.project_id, result: line },
          });
        } catch (err) {
          this.repos.nodePurges.add(nodeId, project, (err as Error).message.slice(0, 500), true);
        }
      }
    } finally {
      this.replaying.delete(nodeId);
    }
    return done;
  }

  /** For the disk monitor: an automatic GC of a connected node. */
  readonly autoDiskGc = (nodeId: string, input: Omit<NodeDiskGcMessage, 'type' | 'request_id'>) =>
    this.sendDiskGc(nodeId, input);

  /** Throws 409 `node_unavailable` / `node_outdated` unless the node is connected with at least `minProto`. */
  connectionCheck(nodeId: string, minProto: number, what: string): void {
    this.connectionFor(nodeId, minProto, what);
  }

  /**
   * Deploy targets a connected node declared in its hello (task VM-231); empty for an offline node or one before
   * protocol 31.
   */
  /**
   * A connected node's deploy targets with the entries it refused (VM-257); null while it is not connected (or speaks
   * a protocol without targets): the targets file lives on the node, the master stores nothing.
   */
  deployTargetsInfo(nodeId: string): { names: string[]; refused: { name: string; reason: string }[] } | null {
    const conn = this.connections.get(nodeId);
    if (!conn?.greeted || conn.proto < DEPLOY_TARGET_PROTOCOL) return null;
    return { names: [...conn.deployTargets], refused: conn.deployTargetsRefused.map((r) => ({ ...r })) };
  }

  /** The protocol mismatch the master last refused the node for (task VM-448); null after a compatible hello. */
  mismatchOf(nodeId: string): ProtocolMismatch | null {
    return this.mismatches.get(nodeId) ?? null;
  }

  /** When the node's current connection was greeted (ms); null while it is not connected (task VM-448). */
  helloAt(nodeId: string): number | null {
    const conn = this.connections.get(nodeId);
    return conn?.greeted ? (conn.greetedAt ?? null) : null;
  }

  /** The master's own in-process node (task VM-448), while connected. */
  inProcess(nodeId: string): boolean {
    return this.connections.get(nodeId)?.inProcess === true;
  }

  /**
   * Puts an update offer on the node's next refused hello (task VM-448, the protocol-independent update path):
   * resolves once it went out, rejects when the credentials cannot travel (plain ws://) or the offer is withdrawn.
   * A newer offer replaces an older one.
   */
  offerUpdate(nodeId: string, offer: NodeUpdateOffer, opts: { allowInsecure?: boolean } = {}): Promise<void> {
    this.offers.get(nodeId)?.reject(new Error('replaced by a newer update offer'));
    return new Promise<void>((resolve, reject) => {
      this.offers.set(nodeId, { offer, allowInsecure: opts.allowInsecure === true, resolve, reject });
    });
  }

  /** Drops a pending update offer (the job ended or was cancelled). */
  withdrawOffer(nodeId: string, why = 'the update was cancelled'): void {
    const pending = this.offers.get(nodeId);
    if (!pending) return;
    this.offers.delete(nodeId);
    pending.reject(new Error(why));
  }

  /** The build a connected node runs, from its hello (task VM-438); null while it is not connected. */
  liveBuild(nodeId: string): { commit: string | null } | null {
    const conn = this.connections.get(nodeId);
    return conn?.greeted ? { commit: conn.buildCommit ?? null } : null;
  }

  deployTargetsOf(nodeId: string): string[] {
    const conn = this.connections.get(nodeId);
    return conn?.greeted && conn.proto >= DEPLOY_TARGET_PROTOCOL ? [...conn.deployTargets] : [];
  }

  /** Protocol of a connected, greeted node; null when it is not connected. */
  protocolOf(nodeId: string): number | null {
    const conn = this.connections.get(nodeId);
    return conn?.greeted ? conn.proto : null;
  }

  /** The connection of a greeted node of at least protocol `minProto`; 409 `node_unavailable` / `node_outdated`. */
  private connectionFor(nodeId: string, minProto: number, what: string): Connection {
    const conn = this.connections.get(nodeId);
    if (!conn?.greeted) {
      throw HttpError.conflict('the node is not connected', { reason: 'node_unavailable' });
    }
    if (conn.proto < minProto) {
      throw HttpError.conflict(`the node speaks protocol ${conn.proto}; update it for ${what}`, {
        reason: 'node_outdated',
      });
    }
    return conn;
  }

  /**
   * A `test_machine.*` request (protocol 37, task VM-534): sends `message` to a connected node and resolves its
   * `command.result` (ok or not); progress lines (a script's output, `stream` set) go to `onOutput`. 409
   * `node_unavailable` / `node_outdated`; 504 when the node does not answer in `timeoutMs`. The caller checks the
   * opt-ins and audits.
   */
  testMachineRequest(
    nodeId: string,
    timeoutMs: number,
    message: (requestId: string) => MasterToNodeMessage,
    onOutput?: OnExecOutput,
  ): Promise<NodeCommandResultMessage> {
    return this.request<NodeCommandResultMessage>(
      nodeId,
      TEST_MACHINE_PROTOCOL,
      'test machines',
      timeoutMs,
      message,
      onOutput ? (_percent, lines, stream, continues) => onOutput(stream ?? 'stdout', lines, continues) : undefined,
    );
  }

  /** Streams one archive into a node-owned test machine, awaiting each chunk's write acknowledgement. */
  async testMachineCopyIn(
    nodeId: string,
    input: { run_id: string; id: string; path: string },
    source: AsyncIterable<Uint8Array>,
  ): Promise<void> {
    const conn = this.connectionFor(nodeId, TEST_MACHINE_COPY_PROTOCOL, 'test-machine file copy');
    let requestId = '';
    const acks = new Map<number, () => void>();
    const result = this.request<NodeCommandResultMessage>(
      nodeId,
      TEST_MACHINE_COPY_PROTOCOL,
      'test-machine file copy',
      30 * 60_000,
      (request_id) => {
        requestId = request_id;
        return { type: 'test_machine.copy.start', request_id, ...input, direction: 'in' };
      },
      (_percent, lines) => {
        for (const line of lines) {
          const match = /^tmcopy-ack:(\d+)$/.exec(line);
          if (match) {
            const seq = Number(match[1]);
            acks.get(seq)?.();
            acks.delete(seq);
          }
        }
      },
    );
    let seq = 0;
    try {
      for await (const part of source) {
        const chunk = Buffer.from(part);
        for (let at = 0; at < chunk.length; at += TEST_MACHINE_COPY_CHUNK_BYTES) {
          const data = chunk.subarray(at, at + TEST_MACHINE_COPY_CHUNK_BYTES);
          const ack = new Promise<void>((resolve) => acks.set(seq, resolve));
          this.send(conn.socket, {
            type: 'test_machine.copy.input',
            request_id: requestId,
            seq,
            data: data.toString('base64'),
          });
          await Promise.race([
            ack,
            result.then(() => {
              throw new Error('test machine ended before acknowledging the archive chunk');
            }),
          ]);
          seq++;
        }
      }
      this.send(conn.socket, { type: 'test_machine.copy.finish', request_id: requestId });
      const done = await result;
      if (!done.ok) throw new Error(done.error?.message ?? 'the node could not copy the archive');
    } catch (err) {
      this.send(conn.socket, { type: 'test_machine.copy.abort', request_id: requestId });
      throw err;
    }
  }

  /** Streams a test-machine Docker archive to `onChunk`, awaiting backpressure before acknowledging each chunk. */
  async testMachineCopyOut(
    nodeId: string,
    input: { run_id: string; id: string; path: string },
    onChunk: (chunk: Buffer) => void | Promise<void>,
  ): Promise<void> {
    const conn = this.connectionFor(nodeId, TEST_MACHINE_COPY_PROTOCOL, 'test-machine file copy');
    let requestId = '';
    let failure: Error | undefined;
    const result = this.request<NodeCommandResultMessage>(
      nodeId,
      TEST_MACHINE_COPY_PROTOCOL,
      'test-machine file copy',
      30 * 60_000,
      (request_id) => {
        requestId = request_id;
        return { type: 'test_machine.copy.start', request_id, ...input, direction: 'out' };
      },
      (_percent, lines) => {
        for (const line of lines) {
          const match = /^tmcopy:(\d+):([A-Za-z0-9+/=]+)$/.exec(line);
          if (!match) continue;
          const seq = Number(match[1]);
          void Promise.resolve(onChunk(Buffer.from(match[2]!, 'base64')))
            .then(() => this.send(conn.socket, { type: 'test_machine.copy.ack', request_id: requestId, seq }))
            .catch((err: unknown) => {
              failure = err instanceof Error ? err : new Error(String(err));
              this.send(conn.socket, { type: 'test_machine.copy.abort', request_id: requestId });
            });
        }
      },
    );
    try {
      const done = await result;
      if (failure) throw failure;
      if (!done.ok) throw new Error(done.error?.message ?? 'the node could not copy the archive');
    } catch (err) {
      this.send(conn.socket, { type: 'test_machine.copy.abort', request_id: requestId });
      throw err;
    }
  }

  /** Sends `test_machine.exec_cancel` for a running script (no answer expected; task VM-534). */
  cancelTestMachineExec(nodeId: string, requestId: string): void {
    const conn = this.connections.get(nodeId);
    if (conn?.greeted) this.send(conn.socket, { type: 'test_machine.exec_cancel', request_id: requestId });
  }

  /** Ids of the greeted nodes of at least protocol `minProto` (task VM-534). */
  connectedNodeIds(minProto = 0): string[] {
    return [...this.connections.entries()].filter(([, c]) => c.greeted && c.proto >= minProto).map(([id]) => id);
  }

  /** Sends a request message to a connected node of at least protocol `minProto` and waits for its result. */
  private request<R>(
    nodeId: string,
    minProto: number,
    what: string,
    timeoutMs: number,
    message: (requestId: string) => MasterToNodeMessage,
    progress?: Pending['progress'],
  ): Promise<R> {
    let conn: Connection;
    try {
      conn = this.connectionFor(nodeId, minProto, what);
    } catch (err) {
      return Promise.reject(err as Error);
    }
    const request_id = randomUUID();
    return new Promise<R>((resolve, reject) => {
      const timer = setTimeout(() => {
        conn.pending.delete(request_id);
        reject(new HttpError(504, 'unavailable', 'the node did not answer in time', { reason: 'node_timeout' }));
      }, timeoutMs);
      timer.unref?.();
      conn.pending.set(request_id, { resolve, reject, timer, ...(progress ? { progress } : {}) });
      this.send(conn.socket, message(request_id));
    });
  }

  /** The tunnel of a connected node of protocol ≥ 5 (task 158); 409 `node_unavailable` / `node_outdated` otherwise. */
  tunnel(nodeId: string): TunnelClient {
    const conn = this.connections.get(nodeId);
    if (!conn?.greeted) throw HttpError.conflict('the node is not connected', { reason: 'node_unavailable' });
    if (conn.proto < SECRETS_PROTOCOL) {
      throw HttpError.conflict(`the node speaks protocol ${conn.proto}; update it for the tunnel`, {
        reason: 'node_outdated',
      });
    }
    return conn.tunnel;
  }

  /** Is the node connected right now (a socket that sent `hello`)? */
  connected(nodeId: string): boolean {
    return this.connections.get(nodeId)?.greeted === true;
  }

  /**
   * `PATCH /nodes/:id` (tasks 131, VM-134): name, labels, taints, capacity, work windows, resource settings and the
   * flat `settings` map of catalog keys (`NODE_SETTINGS`; resource/capacity/label keys go to their own fields).
   * Resource and settings keys are merged; a key set to null returns to its default. Values are checked against the
   * catalog and the detected totals (task 224 pattern); every change is audited as `node.updated` with its fields.
   */
  patch(
    ref: string,
    rawInput: NodePatch,
    ifMatch?: number[],
    actor = 'owner',
    /** Whether the caller's permissions open the owner-only settings (`nodes.update`, VM-917); asked only when set. */
    ownerSettings?: () => boolean,
  ): Node {
    const node = checkVersion(this.load(ref), ifMatch);
    const input = routeSettings(rawInput, node);
    // Owner-only node settings (task VM-36): only the owner gives a machine away to full-access projects.
    if (actor !== 'owner' && input.settings) {
      const denied = OWNER_ONLY_NODE_SETTINGS.filter((k) => k in input.settings!);
      if (denied.length > 0 && !ownerSettings?.()) {
        throw new HttpError(403, 'forbidden', `only the owner can change ${denied.join(', ')}`, { paths: denied });
      }
    }
    const patch: NodeUpdate = {};
    if (input.name !== undefined && input.name !== node.name) {
      if (this.repos.nodes.getByName(input.name)) throw HttpError.conflict(`node name ${input.name} is taken`);
      patch.name = input.name;
    }
    if (input.labels !== undefined) {
      // Test-node labels (task VM-556) are set only at join from a run's test-machine session: a run may remove the
      // node they name, so nobody adds, changes or drops them by hand.
      const reserved = [...new Set([...Object.keys(node.labels), ...Object.keys(input.labels)])].filter(
        (k) => k.startsWith(RESERVED_LABEL_PREFIX) && node.labels[k] !== input.labels![k],
      );
      if (reserved.length > 0) {
        throw HttpError.badRequest(
          `${reserved.join(', ')} ${reserved.length > 1 ? 'are' : 'is'} reserved: set only when a run's test machine joins`,
          { reason: 'reserved_label', paths: reserved.map((k) => `labels.${k}`) },
        );
      }
      patch.labels = input.labels;
    }
    if (input.taints !== undefined) patch.taints = input.taints;
    if (input.work_windows !== undefined) patch.work_windows = input.work_windows;
    if (input.capacity !== undefined) patch.capacity = { ...node.capacity, ...input.capacity };
    let resources = node.resources;
    if (input.resources !== undefined) {
      const merged: Record<string, Record<string, number>> = structuredClone(node.resources) as never;
      for (const section of ['allocatable', 'reserve', 'limits_per_run_max'] as const) {
        const changes = input.resources[section];
        if (!changes) continue;
        const cur = { ...(merged[section] ?? {}) };
        const allowed =
          section === 'allocatable' ? ['cpus', 'memory_mb', 'disk_gb', 'pids'] : ['cpus', 'memory_mb', 'disk_gb'];
        const bad = Object.keys(changes).find((k) => !allowed.includes(k));
        if (bad) throw HttpError.badRequest(`resources.${section}.${bad} is not a setting (${allowed.join(', ')})`);
        for (const [k, v] of Object.entries(changes)) {
          if (v === null) delete cur[k];
          else cur[k] = v;
        }
        if (Object.keys(cur).length > 0) merged[section] = cur;
        else delete merged[section];
      }
      const parsed = NodeResourceSettings.strict().safeParse(merged);
      if (!parsed.success) {
        throw HttpError.badRequest('invalid resource settings', {
          issues: parsed.error.issues.map((i) => ({ path: ['resources', ...i.path].join('.'), message: i.message })),
        });
      }
      const eff = effectiveNodeResources(parsed.data, node.last_heartbeat);
      // Values beyond the detected totals are refused; without a heartbeat they are accepted and reported in
      // effective_resources.warnings once totals are known (task 224).
      // Only the keys set by this patch are checked, so an older value beyond shrunk totals does not block the fix.
      const changed = (path: string) => {
        const [section, key] = path.split('.') as ['allocatable' | 'reserve', string];
        return (input.resources?.[section] as Record<string, unknown> | undefined)?.[key] != null;
      };
      const problem = nodeResourceProblems(parsed.data, eff.totals).find((p) => changed(p.split(' ')[0]!));
      if (problem) throw HttpError.badRequest(problem);
      // A per-run max that was too high before (the machine shrank) blocks nothing either (VM-2471): it is a warning.
      const stale = new Set(
        perRunMaxProblems(node.resources, effectiveNodeResources(node.resources, node.last_heartbeat)).map(
          (p) => p.key,
        ),
      );
      const tooHigh = perRunMaxProblems(parsed.data, eff).find(
        (p) => input.resources?.limits_per_run_max?.[p.key] != null || !stale.has(p.key),
      );
      if (tooHigh) throw HttpError.badRequest(tooHigh.message);
      patch.resources = parsed.data;
      resources = parsed.data;
    }
    if (input.settings !== undefined) {
      const merged: Record<string, unknown> = { ...node.settings };
      for (const [k, v] of Object.entries(input.settings)) {
        if (v === null) delete merged[k];
        else merged[k] = v;
      }
      const parsed = NodeSettings.safeParse(merged);
      if (!parsed.success) {
        throw HttpError.badRequest(parsed.error.issues[0]?.message ?? 'invalid node settings', {
          issues: parsed.error.issues.map((i) => ({ path: ['settings', ...i.path].join('.'), message: i.message })),
        });
      }
      const cross = nodeSettingsProblems(parsed.data)[0];
      if (cross) throw HttpError.badRequest(cross);
      // Against the node's own ceilings and detected totals (task 224 pattern): only keys this patch sets.
      const eff = effectiveNodeResources(resources, node.last_heartbeat, parsed.data);
      for (const k of ['cpus', 'memory_mb'] as const) {
        const want = input.settings[`per_run_default.${k}`];
        const max = eff.limits_per_run_max[k];
        if (typeof want === 'number' && max !== null && want > max) {
          throw HttpError.badRequest(`per_run_default.${k} (${want}) exceeds the per-run max (${max})`);
        }
      }
      const dind = input.settings['runtime.docker_in_run_max_mb'];
      if (typeof dind === 'number' && eff.allocatable.memory_mb !== null && dind > eff.allocatable.memory_mb) {
        throw HttpError.badRequest(
          `runtime.docker_in_run_max_mb (${dind}) exceeds allocatable.memory_mb (${eff.allocatable.memory_mb})`,
        );
      }
      for (const k of ['images', 'caches'] as const) {
        const want = input.settings[`disk.${k}_budget_gb`];
        if (typeof want === 'number' && eff.allocatable.disk_gb !== null && want > eff.allocatable.disk_gb) {
          throw HttpError.badRequest(
            `disk.${k}_budget_gb (${want}) exceeds allocatable.disk_gb (${eff.allocatable.disk_gb})`,
          );
        }
      }
      patch.settings = parsed.data;
    }
    const updated = this.repos.nodes.update(node.id, patch) ?? node;
    if (patch.name !== undefined) {
      this.opts.events?.publish({
        type: 'node.renamed',
        actor: 'owner',
        node_id: node.id,
        summary: `node renamed ${node.name} → ${updated.name}`,
        data: { node_id: node.id, from: node.name, name: updated.name },
      });
    }
    const changes = settingChanges(node, updated);
    if (Object.keys(changes).length > 0) {
      this.opts.events?.publish({
        type: 'node.updated',
        actor,
        node_id: node.id,
        summary: `node ${updated.name} settings: ${Object.keys(changes).join(', ')}`,
        data: { node_id: node.id, fields: Object.keys(changes), changes } as unknown as JsonObject,
      });
    }
    const allowed = nodeSetting(updated.settings, 'runtime.allow_full_access');
    if (allowed !== nodeSetting(node.settings, 'runtime.allow_full_access')) {
      this.opts.events?.publish({
        type: 'node.full_access',
        actor,
        node_id: node.id,
        summary: `node ${updated.name}: full machine access ${allowed ? 'ALLOWED' : 'no longer allowed'}`,
        data: { node_id: node.id, allowed },
      });
    }
    return updated;
  }

  /**
   * `POST /nodes/:id/mounts` (task VM-135): a host path the node passes into runs of its scope. Forbidden sources and
   * reserved targets are refused with 400; rw from a controller is confirmed by the owner (route `destructive`).
   */
  addMount(ref: string, input: unknown, actor = 'owner'): Node {
    const node = this.load(ref);
    const { mounts, added } = withMount(node.mounts ?? [], input, this.opts.mountForbidden);
    const updated = this.repos.nodes.update(node.id, { mounts }) ?? node;
    this.sendMountsWatch(node.id);
    this.auditMounts(updated, actor, `mount ${added.id} added: ${added.source} → ${added.target} (${added.mode})`, {
      mount: added,
    });
    return updated;
  }

  /** `DELETE /nodes/:id/mounts/:mount` (task VM-135): by id, target or source. */
  removeMount(ref: string, mountRef: string, actor = 'owner'): Node {
    const node = this.load(ref);
    const { mounts, removed } = withoutMount(node.mounts ?? [], mountRef);
    const updated = this.repos.nodes.update(node.id, { mounts }) ?? node;
    this.sendMountsWatch(node.id);
    this.auditMounts(updated, actor, `mount ${removed.id} removed: ${removed.source} → ${removed.target}`, {
      mount: removed,
    });
    return updated;
  }

  /** `PUT /nodes/:id/env/:name` (task VM-135): a value or a vault secret reference (never a secret value). */
  setEnv(ref: string, name: string, input: unknown, actor = 'owner'): Node {
    const node = this.load(ref);
    const { env, set } = withEnv(node.env ?? [], name, input);
    if (set.secret && parseExternalSecretRef(set.secret)) {
      const problem = this.opts.secretRefProblem?.(set.secret) ?? null;
      if (problem) throw HttpError.badRequest(problem, { field: 'secret' });
    }
    const updated = this.repos.nodes.update(node.id, { env }) ?? node;
    this.auditMounts(updated, actor, `env ${name} set${set.secret ? ` from secret ${set.secret}` : ''}`, {
      env: { name, ...(set.secret ? { secret: set.secret } : {}), scope: set.scope },
    });
    return updated;
  }

  /** `DELETE /nodes/:id/env/:name` (task VM-135). */
  unsetEnv(ref: string, name: string, actor = 'owner'): Node {
    const node = this.load(ref);
    const { env } = withoutEnv(node.env ?? [], name);
    const updated = this.repos.nodes.update(node.id, { env }) ?? node;
    this.auditMounts(updated, actor, `env ${name} removed`, { env: { name } });
    return updated;
  }

  private auditMounts(node: Node, actor: string, what: string, data: Record<string, unknown>): void {
    this.opts.events?.publish({
      type: 'node.updated',
      actor,
      node_id: node.id,
      summary: `node ${node.name}: ${what}`,
      data: { node_id: node.id, fields: [Object.keys(data)[0] === 'env' ? 'env' : 'mounts'], ...data } as JsonObject,
    });
  }

  /**
   * Creates a single-use join token (`join` scope, 1 h by default). With an `actor` it is audited as `token.created`,
   * like the tokens of `POST /tokens`, and open Nodes pages list it (VM-2913); the master's own local node uses its
   * token up at once and names none.
   */
  createJoinToken(input: NodeJoinTokenCreate, actor?: string): ApiTokenCreated {
    const ttl = input.expires_in_s ?? NODE_JOIN_TOKEN_TTL_S;
    const { events } = this.opts;
    const create = () => {
      const created = this.opts.tokens.create({
        name: input.name ?? 'node join',
        scope: 'join',
        expires_at: new Date(this.now() + ttl * 1000).toISOString(),
      });
      const { id, name, scope } = created.token;
      if (actor) {
        events?.publish({
          type: 'token.created',
          actor,
          summary: `node join token ${name ? `"${name}" ` : ''}created`,
          data: { id, name, scope },
        });
      }
      return created;
    };
    return events ? events.atomic(create) : create();
  }

  /**
   * Joins a node: the join token must be a live `join` token (401 otherwise) and is used up. A new name creates a
   * node; the name of an existing node re-registers it (its old node tokens are revoked, settings kept). Returns the
   * node token once.
   */
  join(input: NodeJoinRequest): NodeJoined {
    const granted = this.opts.tokens.resolve(input.token);
    if (!granted || granted.grant.kind !== 'join') {
      throw new HttpError(401, 'unauthorized', 'invalid or expired join token');
    }
    const { hello } = input;
    const name = input.name.trim();
    const result = this.opts.db.transaction(() => {
      // Single use: a replayed join token fails.
      this.repos.apiTokens.delete(granted.token.id);
      // A node renamed on the master still joins under the name in its own config (task VM-102): same node.
      const decor = this.joinDecorator?.(granted.token.id) ?? null;
      const existing = this.repos.nodes.getByName(name) ?? this.byFormerName(name);
      let node: Node;
      // A test machine's join token (task VM-556) joins only as a new node or as its own test node again: re-registering
      // another node by name would label it as the run's test node, which the run may then remove.
      if (existing && decor && existing.labels[TEST_NODE_LABEL] !== decor.labels[TEST_NODE_LABEL]) {
        throw new HttpError(
          409,
          'conflict',
          `a node named ${name} exists already: a test machine joins as a new node`,
          {
            reason: 'name_taken',
          },
        );
      }
      if (existing) {
        for (const t of this.repos.apiTokens.list({ scope: `node:${existing.id}` })) this.repos.apiTokens.delete(t.id);
        node =
          this.repos.nodes.update(existing.id, { arch: normalArch(hello.arch), vibem_version: hello.vibem_version }) ??
          existing;
      } else {
        node = this.repos.nodes.create({ name, arch: normalArch(hello.arch), vibem_version: hello.vibem_version });
      }
      if (decor) {
        node =
          this.repos.nodes.update(node.id, {
            labels: { ...node.labels, ...decor.labels },
            taints: [...new Set([...node.taints, ...decor.taints])],
          }) ?? node;
      }
      const token = this.opts.tokens.create({ name: `node ${name}`, scope: `node:${node.id}` });
      return { node, token: token.secret, rejoined: existing !== undefined };
    });
    this.seenAt.set(result.node.id, this.now());
    // A re-registered node may still be connected with its old token: drop that socket.
    this.connections.get(result.node.id)?.socket.close(NODE_WS_CLOSE.replaced, 'node re-registered');
    // The token's id tells a used token from a revoked one, which is gone from the list as well (VM-2569).
    this.publish(
      'node.status',
      result.node,
      `node ${result.node.name} ${result.rejoined ? 're-joined' : 'joined'}`,
      'system',
      { join_token_id: granted.token.id },
    );
    return {
      node: { ...result.node, status: this.shownStatus(result.node) },
      token: result.token,
      heartbeat_interval_ms: this.heartbeatMs,
    };
  }

  /**
   * Removes a joined node (task VM-274): its node tokens are revoked and its record deleted (runs keep their history
   * with no node; devices, mounts and settings go with it), its channel is closed. The machine keeps its data and the
   * node process, which can no longer connect; joining again creates a new node. Audited as `node.removed`. Its active
   * and kept runs end `lost` first, as on a node that stays unreachable (VM-2330).
   *
   * `wipe` (task VM-275): first the connected node is told (`node.remove`) and acknowledges what it will delete — its
   * runs, data dir and own container — and does so once the channel closes. An offline, older or built-in node cannot:
   * it is removed anyway with its data kept, and the result's `notes` say why. A node that does not answer in time keeps
   * its record (504), so the owner can try again or remove it keeping its data.
   */
  async remove(
    ref: string,
    actor = 'owner',
    opts: { wipe?: boolean } = {},
  ): Promise<{
    id: string;
    name: string;
    removed: true;
    wiped: boolean;
    wipe?: NodeRemoveResult;
    notes: string[];
  }> {
    const node = this.load(ref);
    const notes: string[] = [];
    let wipe: NodeRemoveResult | undefined;
    if (opts.wipe) {
      const proto = this.protocolOf(node.id);
      if (proto === null) {
        notes.push(`${node.name} is offline: its data stays on the machine (remove it there)`);
      } else if (proto < NODE_REMOVE_PROTOCOL) {
        notes.push(`${node.name} speaks protocol ${proto} and cannot wipe itself: its data stays on the machine`);
      } else {
        const res = await this.request<NodeCommandResultMessage>(
          node.id,
          NODE_REMOVE_PROTOCOL,
          'node removal',
          NODE_REMOVE_TIMEOUT_MS,
          (request_id) => ({ type: 'node.remove', request_id, wipe: true }),
        );
        const parsed = res.ok ? NodeRemoveResult.safeParse(res.result ?? {}) : null;
        if (parsed?.success) {
          wipe = parsed.data;
          notes.push(...wipe.notes);
        } else {
          const why = res.ok ? 'it gave no plan' : (res.error?.message ?? 'refused');
          notes.push(`${node.name} cannot wipe itself (${why}): its data stays on the machine`);
        }
      }
    }
    // Before the record goes: deleting it clears `node_id` of its runs, and nothing finds them by their node any more.
    this.runReports?.removed?.(node);
    this.opts.db.transaction(() => {
      for (const t of this.repos.apiTokens.list({ scope: `node:${node.id}` })) this.repos.apiTokens.delete(t.id);
      this.repos.nodes.delete(node.id);
    });
    const conn = this.connections.get(node.id);
    if (conn) {
      this.connections.delete(node.id);
      conn.socket.close(NODE_WS_CLOSE.replaced, 'node removed');
    }
    this.rejected.forget(node.id);
    // Its health and node items end with it (task VM-326).
    const inbox = this.repos.inbox;
    if (inbox) resolveNodeItems({ repos: { inbox }, events: this.opts.events }, node);
    this.opts.events?.publish({
      type: 'node.removed',
      actor,
      node_id: node.id,
      summary: wipe
        ? `node ${node.name} removed; the machine wipes its node data and container`
        : `node ${node.name} removed (its data stays on the machine)`,
      data: {
        node_id: node.id,
        name: node.name,
        wiped: !!wipe,
        ...(wipe ? { container: wipe.container, volumes: wipe.volumes, data_dir: wipe.data_dir } : {}),
        ...(notes.length ? { notes } : {}),
      },
    });
    return { id: node.id, name: node.name, removed: true, wiped: !!wipe, ...(wipe ? { wipe } : {}), notes };
  }

  /**
   * Attaches the WS of an authenticated node (`node:<id>` token). `allowed` says before each message whether that token
   * still counts; its owner closes the socket and calls {@link detach} when it does not.
   */
  attach(
    nodeId: string,
    socket: NodeSocket,
    channel: NodeChannelInfo = { secure: false },
    allowed: () => boolean = () => true,
  ): void {
    const previous = this.connections.get(nodeId);
    if (previous) {
      this.connections.delete(nodeId);
      previous.socket.close(NODE_WS_CLOSE.replaced, 'replaced by a newer connection');
    }
    const conn: Connection = {
      socket,
      greeted: false,
      helloTimer: undefined,
      proto: 0,
      pending: new Map(),
      channel,
      tunnel: new TunnelClient((msg) => this.send(socket, msg)),
      deployTargets: [],
      deployTargetsRefused: [],
    };
    conn.helloTimer = setTimeout(() => {
      if (!conn.greeted) socket.close(NODE_WS_CLOSE.helloTimeout, 'no hello');
    }, this.opts.helloTimeoutMs ?? NODE_HELLO_TIMEOUT_MS);
    conn.helloTimer.unref?.();
    this.connections.set(nodeId, conn);
    socket.on('message', (data) => {
      try {
        if (!allowed()) return;
        this.onMessage(nodeId, conn, data);
      } catch (err) {
        this.opts.onError?.(err);
        this.reportChannelError(nodeId, err);
        socket.close(NODE_WS_CLOSE.badMessage, 'internal error');
      }
    });
    socket.on('close', () => this.dropConnection(nodeId, conn));
  }

  /** Forgets this socket's connection at once, without waiting for the node to answer the close. */
  detach(nodeId: string, socket: NodeSocket): void {
    const conn = this.connections.get(nodeId);
    if (conn?.socket === socket) this.dropConnection(nodeId, conn);
  }

  /** Forgets a connection: pending requests fail as disconnected, tunnel streams end (socket closed or given up). */
  private dropConnection(nodeId: string, conn: Connection): void {
    if (conn.helloTimer) clearTimeout(conn.helloTimer);
    for (const p of conn.pending.values()) {
      clearTimeout(p.timer);
      p.reject(
        new HttpError(503, 'unavailable', 'the node disconnected before answering', { reason: 'node_disconnected' }),
      );
    }
    conn.pending.clear();
    conn.tunnel.closeAll();
    if (this.connections.get(nodeId) === conn) this.connections.delete(nodeId);
  }

  /**
   * Closes greeted connections that sent nothing for longer than the unreachable limit (VM-642): a half-open socket
   * (node machine gone, network dropped) keeps `connected()` true until TCP gives up, hours later, so the node's runs
   * would never be ended as lost. The master's in-process node is left alone. The node, if it is alive after all, reconnects.
   */
  private closeSilent(limit: number): void {
    for (const [nodeId, conn] of [...this.connections]) {
      if (!conn.greeted || conn.inProcess) continue;
      const last = conn.lastMessageAt ?? conn.greetedAt;
      // An overloaded node keeps its channel longer (VM-1043): kill and steer must still reach its runs.
      const node = this.repos.nodes.get(nodeId);
      const allowed = node ? Math.max(limit, this.silenceLimit(node)) : limit;
      if (last === undefined || this.now() - last <= allowed) continue;
      this.dropConnection(nodeId, conn);
      try {
        conn.socket.close(NODE_WS_CLOSE.silent, 'no heartbeat');
        conn.socket.terminate?.();
      } catch (err) {
        this.opts.onError?.(err);
      }
    }
  }

  private healthItems(): HealthItems | undefined {
    const inbox = this.repos.inbox;
    if (!inbox) return undefined;
    return new HealthItems({
      repos: { inbox },
      ...(this.opts.events ? { events: this.opts.events } : {}),
      now: this.now,
    });
  }

  /**
   * One health item per node and episode when a node message fails inside the master (VM-630): the channel closes and
   * the node reconnects and replays, so a message that fails every time would otherwise only show as a node that keeps
   * dropping. The open item absorbs the repeats.
   */
  private reportChannelError(nodeId: string, err: unknown): void {
    try {
      const node = this.repos.nodes.get(nodeId);
      this.healthItems()?.raise({
        key: `node-channel-error:${nodeId}`,
        title: `Node ${node?.name ?? nodeId}: the master closed its channel after an internal error`,
        context:
          `Handling a message of node ${node?.name ?? nodeId} failed on the master (${String((err as Error)?.message ?? err).slice(0, 500)}), ` +
          'so the master closed the node channel (4400 internal error). If the node keeps reconnecting with the same ' +
          'message, it keeps dropping and its runs suffer: check the master log ("node channel error") and report it ' +
          'as a bug.',
        urgency: 'urgent',
        node_id: nodeId,
        oneShot: true,
      });
    } catch {
      // reporting must not hide the original error
    }
  }

  private onMessage(nodeId: string, conn: Connection, data: unknown): void {
    conn.lastMessageAt = this.now();
    let raw: unknown;
    try {
      raw = JSON.parse(String(data));
    } catch {
      raw = undefined;
    }
    const parsed = NodeToMasterMessage.safeParse(raw);
    if (parsed.success) this.handle(nodeId, conn, parsed.data);
    else this.onInvalid(nodeId, conn, raw, parsed.error.issues);
  }

  /**
   * A message that failed the schema (VM-2919). A greeted node keeps its channel, else it would reconnect and send the
   * same again forever: the usable rest is handled, and whoever waits for the message gets an answer. Closed (4400) are
   * what is no message of the protocol and everything before a valid hello.
   */
  private onInvalid(
    nodeId: string,
    conn: Connection,
    raw: unknown,
    issues: readonly { path: PropertyKey[]; code: string }[],
  ): void {
    const type = messageType(raw);
    const report = (closed: boolean) => {
      try {
        const name = this.repos.nodes.get(nodeId)?.name ?? nodeId;
        const entry = this.rejected.add({ id: nodeId, name }, raw, issues, closed);
        if (!entry && !closed) return;
      } catch (err) {
        this.opts.onError?.(err); // reporting must not decide about the channel
      }
      const message = type === 'unknown' ? 'malformed or unknown message' : `invalid ${type} message`;
      this.send(conn.socket, { type: 'error', code: 'bad_message', message });
    };
    if (type === 'hello' && !conn.greeted) {
      // Its log lines are the only part of a hello the node can do without.
      const parsed = NodeToMasterMessage.safeParse({ ...(raw as object), log: undefined });
      if (parsed.success) {
        report(false);
        this.handle(nodeId, conn, parsed.data);
        return;
      }
    }
    if (type === 'unknown' || type === 'hello' || !conn.greeted) {
      report(true);
      conn.socket.close(NODE_WS_CLOSE.badMessage, 'bad message');
      return;
    }
    const repaired = repairMessage(raw, this.now());
    // An older node's inventory that only had to be clipped is no fault.
    if (type !== 'inventory' || repaired.kind !== 'message') report(false);
    switch (repaired.kind) {
      case 'message':
        this.handle(nodeId, conn, repaired.message, repaired.ack);
        return;
      case 'refuse':
        this.send(conn.socket, {
          type: repaired.answer,
          request_id: repaired.request_id,
          ok: false,
          error: { code: 'bad_message', message: 'the master could not read the request' },
        });
        return;
      case 'fail_stream':
        conn.tunnel.handle({
          type: 'tunnel.error',
          stream_id: repaired.stream_id,
          code: 'bad_message',
          message: 'the node sent an invalid message on this stream',
        });
        return;
      case 'drop':
        if (Array.isArray(repaired.ack)) this.send(conn.socket, { type: 'watchdog.ack', ids: repaired.ack });
        else if (repaired.ack) this.send(conn.socket, { type: 'run.ack', ...repaired.ack });
    }
  }

  /** `ack`: what to confirm of a repaired batch (`run.event` seq, `watchdog.events` ids), dropped parts included. */
  private handle(nodeId: string, conn: Connection, msg: NodeToMasterMessage, ack?: number | string[]): void {
    if (msg.type === 'hello') {
      this.onHello(nodeId, conn, msg);
      return;
    }
    if (!conn.greeted) {
      this.send(conn.socket, { type: 'error', code: 'bad_message', message: 'hello first' });
      conn.socket.close(NODE_WS_CLOSE.badMessage, 'hello first');
      return;
    }
    if (msg.type === 'run.event') {
      const entries = msg.entries;
      let seq: number;
      try {
        seq = this.opts.transcripts
          ? this.opts.transcripts.ingest(nodeId, msg.run_id, entries)
          : Math.max(...entries.map((e) => e.seq));
      } catch (err) {
        // A batch the master cannot store must not close the channel (VM-630): the node would reconnect and replay the
        // same entries forever, and every drop ended its runs as lost. Reported, acknowledged and dropped; the
        // transcript goes on after the gap (VM-2430).
        this.opts.onError?.(err);
        seq = Math.max(0, ...entries.map((e) => e.seq));
      }
      if (typeof ack === 'number') seq = Math.max(seq, ack);
      this.send(conn.socket, { type: 'run.ack', run_id: msg.run_id, seq });
      return;
    }
    if (
      msg.type === 'tunnel.response' ||
      msg.type === 'tunnel.data' ||
      msg.type === 'tunnel.end' ||
      msg.type === 'tunnel.ack' ||
      msg.type === 'tunnel.error'
    ) {
      conn.tunnel.handle(msg);
      return;
    }
    if (msg.type === 'run.status') {
      this.runReports?.status(nodeId, msg);
      return;
    }
    if (msg.type === 'run.exit') {
      this.runReports?.exit(nodeId, msg);
      return;
    }
    if (msg.type === 'run.step') {
      this.runReports?.step?.(nodeId, msg);
      return;
    }
    if (msg.type === 'run.salvaged') {
      this.runReports?.salvaged?.(nodeId, msg);
      return;
    }
    if (msg.type === 'account.login_done') {
      this.pendingLogins.get(nodeId)?.delete(msg.account_id);
      this.loginReports?.(nodeId, msg);
      return;
    }
    if (msg.type === 'secrets.request') {
      this.onSecretsRequest(nodeId, conn, msg.request_id, msg.run_id, msg.adopt === true);
      return;
    }
    if (msg.type === 'attachment.fetch') {
      void this.onAttachmentFetch(nodeId, conn, msg.request_id, msg.run_id, msg.artifact_id);
      return;
    }
    if (msg.type === 'project_files.copies') {
      this.projectFileCopies?.(nodeId, msg);
      return;
    }
    if (msg.type === 'attachment.ack') {
      const key = `${nodeId}:${msg.request_id}`;
      this.attachmentAcks.get(key)?.get(msg.seq)?.();
      this.attachmentAcks.get(key)?.delete(msg.seq);
      return;
    }
    if (msg.type === 'command.progress') {
      conn.pending.get(msg.request_id)?.progress?.(msg.percent, msg.lines, msg.stream, msg.continues);
      return;
    }
    if (msg.type === 'docker.result' || msg.type === 'command.result') {
      const p = conn.pending.get(msg.request_id);
      if (p) {
        conn.pending.delete(msg.request_id);
        clearTimeout(p.timer);
        p.resolve(msg);
      }
      return;
    }
    if (msg.type === 'watchdog.events') {
      this.watchdog?.events(nodeId, msg.events);
      this.send(conn.socket, { type: 'watchdog.ack', ids: Array.isArray(ack) ? ack : msg.events.map((e) => e.id) });
      return;
    }
    if (msg.type === 'inventory') {
      this.inventories.set(nodeId, { received_at: new Date(this.now()).toISOString(), inventory: msg.inventory });
      return;
    }
    if (msg.log) this.ingestLog(nodeId, msg.log);
    this.onHeartbeat(nodeId, msg.heartbeat);
    try {
      this.rejected.settled(nodeId, conn.greetedAt ?? this.now());
    } catch (err) {
      this.opts.onError?.(err); // a health item problem must not break the heartbeat
    }
    // The node's liveness signal (task VM-601): it reconnects when these stop coming.
    this.send(conn.socket, { type: 'heartbeat.ack', at: new Date(this.now()).toISOString() });
  }

  private ingestLog(nodeId: string, batch: NodeLogBatch): void {
    try {
      this.opts.nodeLogs?.ingest(nodeId, batch);
    } catch (err) {
      // a storage problem must not break the channel
      this.opts.onError?.(err);
    }
  }

  /**
   * Why the node's own log cannot be followed live now (task VM-470): not connected, an older protocol or no
   * `node_log` capability; null = it can.
   */
  nodeLogUnavailable(nodeId: string): string | null {
    const conn = this.connections.get(nodeId);
    if (!conn?.greeted) return 'the node is not connected';
    if (conn.proto < NODE_LOG_PROTOCOL || !conn.nodeLog) {
      return `the node speaks protocol ${conn.proto} without a live log; update it to follow its log`;
    }
    return null;
  }

  /** Follows a connected node's own log (NDJSON lines from the node; 409 when {@link nodeLogUnavailable}). */
  followNodeLog(nodeId: string, tail: number): Promise<Readable> {
    const why = this.nodeLogUnavailable(nodeId);
    if (why) {
      return Promise.reject(
        HttpError.conflict(why, { reason: this.connected(nodeId) ? 'node_outdated' : 'node_unavailable' }),
      );
    }
    return this.connections.get(nodeId)!.tunnel.logs({ container: 'vibem-node', tail, source: 'node' });
  }

  /** Answers `secrets.request`: the run's session env, or an error code — never a partial env. */
  /** Acknowledgement waiters of the attachment streams to nodes, by `<node id>:<request id>` and chunk seq. */
  private readonly attachmentAcks = new Map<string, Map<number, () => void>>();

  /**
   * `attachment.fetch` (protocol 49, task VM-2106): streams an artifact to the node in `attachment.chunk`s, at most
   * `ATTACHMENT_STREAM_WINDOW` unacknowledged at once, then `attachment.end`. Neither side holds the file whole.
   */
  private async onAttachmentFetch(
    nodeId: string,
    conn: Connection,
    requestId: string,
    runId: string,
    artifactId: string,
  ): Promise<void> {
    const key = `${nodeId}:${requestId}`;
    const waiting = new Map<number, () => void>();
    this.attachmentAcks.set(key, waiting);
    const ackOf = (seq: number) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiting.delete(seq);
          reject(new Error('the node did not acknowledge the attachment chunk in time'));
        }, ATTACHMENT_ACK_TIMEOUT_MS);
        timer.unref?.();
        waiting.set(seq, () => {
          clearTimeout(timer);
          resolve();
        });
      });
    try {
      if (!this.opts.attachmentContent)
        throw new HttpError(403, 'forbidden', 'this master does not stream attachments');
      const data = await this.opts.attachmentContent(nodeId, runId, artifactId);
      const inflight: Promise<void>[] = [];
      let seq = 0;
      let size = 0;
      for await (const part of data) {
        const buf = Buffer.isBuffer(part) ? part : Buffer.from(part);
        for (let at = 0; at < buf.length; at += ATTACHMENT_CHUNK_BYTES) {
          if (this.connections.get(nodeId) !== conn) throw new Error('the node disconnected');
          const piece = buf.subarray(at, at + ATTACHMENT_CHUNK_BYTES);
          const ack = ackOf(seq);
          ack.catch(() => undefined);
          inflight.push(ack);
          this.send(conn.socket, {
            type: 'attachment.chunk',
            request_id: requestId,
            seq,
            data: piece.toString('base64'),
          });
          seq++;
          size += piece.length;
          if (inflight.length >= ATTACHMENT_STREAM_WINDOW) await inflight.shift();
        }
      }
      await Promise.all(inflight);
      this.send(conn.socket, { type: 'attachment.end', request_id: requestId, ok: true, size });
    } catch (err) {
      const code = err instanceof HttpError ? err.code : 'failed';
      const message = err instanceof Error ? err.message : String(err);
      if (!(err instanceof HttpError)) this.opts.onError?.(err);
      this.send(conn.socket, {
        type: 'attachment.end',
        request_id: requestId,
        ok: false,
        error: { code: code.slice(0, 32), message: message.slice(0, 2000) },
      });
    } finally {
      this.attachmentAcks.delete(key);
    }
  }

  private onSecretsRequest(nodeId: string, conn: Connection, requestId: string, runId: string, adopt = false): void {
    const fail = (err: unknown) => {
      const code = err instanceof HttpError ? err.code : 'failed';
      const message = err instanceof HttpError ? err.message : 'secrets could not be read';
      if (!(err instanceof HttpError)) this.opts.onError?.(err);
      this.send(conn.socket, { type: 'secrets.result', request_id: requestId, ok: false, error: { code, message } });
    };
    const ok = (env: Record<string, string>) =>
      this.send(conn.socket, { type: 'secrets.result', request_id: requestId, ok: true, env });
    let env: Record<string, string> | Promise<Record<string, string>>;
    try {
      if (!this.opts.sessionSecrets) throw new HttpError(403, 'forbidden', 'this master does not deliver secrets');
      env = adopt
        ? this.opts.sessionSecrets(nodeId, runId, conn.channel, { adopt: true })
        : this.opts.sessionSecrets(nodeId, runId, conn.channel);
    } catch (err) {
      fail(err);
      return;
    }
    // Async for a salvaged workspace terminal (task 498: its git tokens are issued first).
    if (env instanceof Promise) env.then(ok, fail);
    else ok(env);
  }

  private onHello(nodeId: string, conn: Connection, hello: NodeHelloInfo): void {
    const node = this.repos.nodes.get(nodeId);
    if (!node) {
      conn.socket.close(NODE_WS_CLOSE.badMessage, 'unknown node');
      return;
    }
    if (conn.helloTimer) clearTimeout(conn.helloTimer);
    // The node's own log (task VM-470), also from a node refused below: its last lines say why.
    if (hello.log) this.ingestLog(nodeId, hello.log);
    if (!isCompatibleProtocol(hello.proto)) {
      // SPEC §3.3: an incompatible node is cordoned; the UI offers "update node". N-1 stays connected (§17.27).
      this.mismatches.set(nodeId, {
        proto: hello.proto,
        vibem_version: hello.vibem_version,
        commit: hello.build_commit ?? null,
        arch: normalArch(hello.arch),
        at: new Date(this.now()).toISOString(),
      });
      // An existing cordon of another kind (the owner's) keeps its reason: only that one lifts it (task VM-450). Also
      // one held while the node was offline, and a drain still waiting for its runs (VM-2364).
      const held = node.status === 'draining' ? 'drain' : node.cordon_reason;
      const keep = held && held !== 'protocol_mismatch' ? held : null;
      const updated = this.repos.nodes.setState(nodeId, {
        status: 'cordoned',
        cordon_reason: keep ?? 'protocol_mismatch',
        vibem_version: hello.vibem_version,
      });
      if (updated && node.status !== 'cordoned') {
        this.publish(
          'node.status',
          updated,
          `node ${node.name} cordoned: protocol ${hello.proto} ≠ ${PROTOCOL_VERSION}` +
            (keep ? ` (stays cordoned after its update: ${keep})` : ''),
        );
      }
      // The owner started an update (task VM-448): the offer rides on the error, whatever the node's protocol.
      const pending = this.offers.get(nodeId);
      let offer: NodeUpdateOffer | undefined;
      if (pending) {
        this.offers.delete(nodeId);
        if (pending.offer.password && !pending.allowInsecure && !conn.channel.secure) {
          pending.reject(
            new Error(
              'the node connects over plain ws://: registry credentials only travel over TLS or loopback ' +
                '(connect it with https:// or set VIBEM_NODE_SECRETS_INSECURE=1)',
            ),
          );
        } else {
          offer = pending.offer;
          pending.resolve();
        }
      }
      this.send(conn.socket, {
        type: 'error',
        code: 'protocol_mismatch',
        message: `node protocol ${hello.proto}, master protocol ${PROTOCOL_VERSION} (accepts ${PROTOCOL_VERSION - 1}–${PROTOCOL_VERSION}): ${offer ? 'updating the node to ' + offer.image : 'update the node'}`,
        ...(offer ? { update: offer } : {}),
      });
      conn.socket.close(NODE_WS_CLOSE.protocolMismatch, 'protocol mismatch');
      return;
    }
    conn.greeted = true;
    this.seenAt.set(nodeId, this.now());
    conn.proto = hello.proto;
    conn.deployTargets = hello.capabilities?.deploy_targets ?? [];
    conn.deployTargetsRefused = hello.capabilities?.deploy_targets_refused ?? [];
    conn.buildCommit = hello.build_commit ?? null;
    conn.inProcess = hello.capabilities?.in_process === true;
    conn.updateFinish = hello.capabilities?.update_finish === true;
    conn.smokeRun = hello.capabilities?.smoke_run === true;
    conn.accountAuthCheck = hello.capabilities?.account_auth_check === true;
    conn.nodeLog = hello.capabilities?.node_log === true;
    conn.greetedAt = this.now();
    this.mismatches.delete(nodeId);
    const patch: { vibem_version?: string; arch?: string; status?: NodeStatus } = {};
    if (hello.vibem_version !== node.vibem_version) patch.vibem_version = hello.vibem_version;
    // Nodes report Node's `os.arch()` (`x64`); the master keeps the Docker/release name (`amd64`, VM-198).
    if (normalArch(hello.arch) !== node.arch) patch.arch = normalArch(hello.arch);
    if (node.status === 'unreachable') patch.status = this.backStatus(node);
    // The master's own protocol cordon lifts once the node speaks a compatible protocol (task VM-450); others stay.
    const protocolFixed = node.status === 'cordoned' && node.cordon_reason === 'protocol_mismatch';
    if (protocolFixed) patch.status = 'ready';
    const updated = Object.keys(patch).length > 0 ? (this.repos.nodes.setState(nodeId, patch) ?? node) : node;
    if (patch.status) {
      this.publish(
        'node.status',
        updated,
        protocolFixed ? `node ${node.name} is back: protocol ${hello.proto}` : `node ${node.name} is back`,
      );
    }
    if (hello.active_runs) this.runReports?.lost(nodeId, hello.active_runs, hello.previous_exit);
    // A (re)connecting node lost the connection its pending logins would report over; a restarted node also removed
    // their containers (task 285). Report them failed; a login that still completes reports ok afterwards.
    for (const accountId of this.pendingLogins.get(nodeId) ?? []) {
      this.loginReports?.(nodeId, {
        type: 'account.login_done',
        account_id: accountId,
        ok: false,
        error: 'the connection to the node was lost during the login (node restart?); start the login again',
      });
    }
    this.pendingLogins.delete(nodeId);
    this.send(conn.socket, {
      type: 'welcome',
      node_id: nodeId,
      name: node.name,
      // The node's own protocol when it is N-1: it speaks that version, the master only sends what N-1 understands.
      proto: Math.min(hello.proto, PROTOCOL_VERSION),
      heartbeat_interval_ms: this.heartbeatMs,
      at: new Date(this.now()).toISOString(),
      ...this.registryCa(),
    });
    this.sendWatchdog(nodeId, conn);
    this.sendMountsWatch(nodeId, conn, false);
    try {
      this.onConnected?.(nodeId);
    } catch {
      // a failing hook must not break the connection
    }
    void this.replayPurges(nodeId).catch(() => undefined);
  }

  private onHeartbeat(nodeId: string, heartbeat: NodeHeartbeat): void {
    const node = this.repos.nodes.get(nodeId);
    if (!node) return;
    // Devices live in their own table (task 518), not in the stored heartbeat.
    const { devices, network, ...rest } = heartbeat;
    // The node's own clock in `at` gives the clock skew for the self-test (task VM-121); `at` becomes receipt time.
    const received = this.now();
    const sent = typeof rest.at === 'string' ? Date.parse(rest.at) : NaN;
    const { clock_skew_ms: _ignored, docker_down_since: _ignoredDown, docker_last_ok_at: _ignoredOk, ...fields } = rest;
    const at = new Date(received).toISOString();
    const downSince = dockerDownSince(node.last_heartbeat, fields.docker_ok, at);
    const lastOk = dockerLastOkAt(node.last_heartbeat, fields.docker_ok, at);
    const stamped: NodeHeartbeat = {
      ...fields,
      at,
      ...(Number.isFinite(sent) ? { clock_skew_ms: sent - received } : {}),
      ...(downSince ? { docker_down_since: downSince } : {}),
      ...(lastOk ? { docker_last_ok_at: lastOk } : {}),
    };
    this.repos.nodes.recordHeartbeat(nodeId, stamped);
    try {
      this.history?.record(nodeId, stamped);
    } catch {
      // the history must not break the heartbeat
    }
    if (Array.isArray(devices)) {
      try {
        this.opts.devices?.sync(nodeId, devices, network);
      } catch {
        // a bad device list must not break the heartbeat
      }
    }
    // Node-local account logins (task 41): `accounts/<id>/` on the node → `account.nodes`.
    if (Array.isArray(heartbeat.accounts)) {
      this.opts.accounts?.syncNodeLogins(nodeId, heartbeat.accounts, heartbeat.account_plans ?? {});
    }
    if (this.disk || this.updates) {
      const fresh = this.repos.nodes.get(nodeId);
      if (fresh && this.disk) this.disk.onHeartbeat(fresh, stamped, this.connections.get(nodeId)?.proto ?? 0);
      try {
        if (fresh) this.updates?.onHeartbeat(fresh);
      } catch {
        // a report problem must not break the heartbeat
      }
    }
    this.vram?.onHeartbeat(node, stamped);
    try {
      this.agentMemory?.onHeartbeat(node, stamped);
    } catch {
      // a health item problem must not break the heartbeat
    }
    if (this.thermal) void this.thermal.onHeartbeat(node, stamped).catch(() => undefined);
    if (node.status === 'unreachable') {
      const updated = this.repos.nodes.setState(nodeId, { status: this.backStatus(node) });
      if (updated) {
        this.publish(
          'node.status',
          updated,
          `node ${node.name} is back${updated.status === 'cordoned' ? ' (cordoned while it was offline)' : ''}`,
        );
      }
    }
    this.opts.events?.publish({
      type: 'node.heartbeat',
      actor: `node:${nodeId}`,
      node_id: nodeId,
      data: { node_id: nodeId, heartbeat: stamped } as never,
    });
  }

  /**
   * Marks `ready`/`draining` nodes — and nodes the owner cordoned or a drain left cordoned (VM-1278: their active runs
   * go on, so a node powered off after its cordon must still have them lost) — `unreachable` when their last heartbeat
   * is older than 60 s (or they never sent one, are not connected and were not seen within 60 s: {@link stale}); 5 min
   * after a heartbeat that showed overload (VM-1043). The cordon reason stays, so the node comes back cordoned
   * ({@link backStatus}). Cordons the master manages itself (protocol mismatch, node updates) are left alone: a
   * mismatched node reconnects without heartbeats and an updating one restarts, and their flows read `cordoned`; their
   * runs are still given up after the grace ({@link sweepLost}, VM-2359).
   * An owner's or a drain's cordon is left alone too while the node keeps being refused for its protocol (VM-2364).
   * Connections silent for as long are closed first (VM-642). Returns the nodes that changed.
   */
  sweep(): Node[] {
    const limit = this.opts.unreachableAfterMs ?? NODE_UNREACHABLE_AFTER_MS;
    this.closeSilent(limit);
    const changed: Node[] = [];
    for (const node of this.repos.nodes.list()) {
      if (node.status !== 'ready' && node.status !== 'draining' && !heldCordon(node)) continue;
      if (!this.stale(node)) continue;
      // Refused for its protocol a moment ago: it is on and sends no heartbeats, so it is not offline (VM-2364).
      if (node.status === 'cordoned' && this.refusedLately(node.id)) continue;
      // A draining node holds its drain while offline (VM-5): it comes back cordoned, not ready.
      const updated = this.repos.nodes.setState(node.id, {
        status: 'unreachable',
        ...(node.status === 'draining' ? { cordon_reason: 'drain' as const } : {}),
        // A held cordon keeps its reason (leaving `cordoned` clears it otherwise); one without a recorded reason (older
        // rows) still comes back as the owner's cordon.
        ...(node.status === 'cordoned' ? { cordon_reason: node.cordon_reason ?? ('owner' as const) } : {}),
      });
      if (updated) {
        changed.push(updated);
        const held =
          node.status === 'cordoned' ? ` (cordoned: ${node.cordon_reason ?? 'owner'}; applies when it is back)` : '';
        this.publish('node.status', updated, `node ${node.name} is unreachable (no heartbeat)${held}`);
      }
    }
    this.sweepLost();
    try {
      this.finishDrains();
    } catch (err) {
      this.opts.onError?.(err);
    }
    return changed;
  }

  /**
   * Nodes unreachable for longer than the grace (default {@link NODE_LOST_AFTER_MS}, task VM-4): their active runs
   * are given up (the dispatcher ends them `lost`, which releases their tasks). So are those of a node as silent under
   * one of the master's own cordons, which never becomes `unreachable` (VM-2359: it died during its update, or this
   * master refuses its protocol). Called every sweep; the dispatcher only acts on runs still active, so repeats are free.
   */
  private sweepLost(): void {
    const report = this.runReports?.unreachable;
    if (!report) return;
    const grace = this.opts.lostAfterMs ?? NODE_LOST_AFTER_MS;
    for (const node of this.repos.nodes.list()) {
      if (this.connected(node.id)) continue;
      if (node.status !== 'unreachable' && !(node.status === 'cordoned' && this.stale(node))) continue;
      // Without any heartbeat it never ran anything (runs are placed on connected nodes only).
      const at = node.last_heartbeat?.at ? Date.parse(node.last_heartbeat.at) : NaN;
      if (!Number.isFinite(at) || this.now() - at <= grace) continue;
      try {
        report(node, Math.round((this.now() - at) / 60_000));
      } catch (err) {
        this.opts.onError?.(err);
      }
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      try {
        this.sweep();
      } catch (err) {
        this.opts.onError?.(err);
      }
    }, this.opts.sweepMs ?? 10_000);
    this.timer.unref();
  }

  /** Stops the sweep and closes every node socket (master shutdown: nodes reconnect to the next master). */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const [id, conn] of this.connections) {
      if (conn.helloTimer) clearTimeout(conn.helloTimer);
      conn.socket.close(1001, 'master shutting down');
      this.connections.delete(id);
    }
  }

  /** Sends the current watchdog settings to every connected node that speaks protocol 27 (settings changed). */
  refreshWatchdog(): void {
    for (const [nodeId, conn] of this.connections) if (conn.greeted) this.sendWatchdog(nodeId, conn);
  }

  /**
   * The node's configured mount sources (task VM-226, protocol ≥ 32): after `welcome` and on every mount change; the
   * node answers with their presence in its heartbeats, which placement reads.
   */
  private sendMountsWatch(
    nodeId: string,
    conn: Connection | undefined = this.connections.get(nodeId),
    /** false (after `welcome`): a node without mounts gets nothing; a change always tells (an empty list stops it). */
    empty = true,
  ): void {
    if (!conn?.greeted || conn.proto < MOUNTS_WATCH_PROTOCOL) return;
    const sources = [...new Set((this.repos.nodes.get(nodeId)?.mounts ?? []).map((m) => m.source))].slice(0, 100);
    if (!sources.length && !empty) return;
    this.send(conn.socket, { type: 'mounts.watch', sources });
  }

  private sendWatchdog(nodeId: string, conn: Connection): void {
    if (!this.watchdog || conn.proto < WATCHDOG_PROTOCOL) return;
    try {
      const config = this.watchdog.config(nodeId, conn.channel);
      if (config) this.send(conn.socket, { type: 'watchdog.config', ...config });
    } catch (err) {
      this.opts.onError?.(err);
    }
  }

  private send(socket: NodeSocket, msg: MasterToNodeMessage): void {
    socket.send(JSON.stringify(msg));
  }

  private publish(
    type: 'node.status',
    node: Node,
    summary: string,
    actor = 'system',
    more: { join_token_id?: string } = {},
  ): void {
    this.opts.events?.publish({
      type,
      actor,
      node_id: node.id,
      summary,
      data: {
        node_id: node.id,
        name: node.name,
        status: node.status,
        ...(node.cordon_reason ? { cordon_reason: node.cordon_reason } : {}),
        ...more,
      } as never,
    });
  }
}

/**
 * Node protocols the master accepts (SPEC §17.27): the current one and the previous one, so nodes can be updated after
 * the master without dropping their runs. Every master→node message of protocol N-1 is still understood by N-1 nodes
 * (N added only the node→master `inventory` report).
 */
export function isCompatibleProtocol(proto: number): boolean {
  return proto === PROTOCOL_VERSION || proto === PROTOCOL_VERSION - 1;
}

type PatchInput = Omit<NodePatch, 'settings' | 'resources' | 'capacity'> & {
  resources?: {
    allocatable?: Record<string, number | null>;
    reserve?: Record<string, number | null>;
    limits_per_run_max?: Record<string, number | null>;
  };
  capacity?: Partial<Node['capacity']>;
  settings?: Record<string, unknown>;
};

/**
 * The part of a new value the node does not have yet: the new items of a list (the whole list when it grows past its
 * limit), null for an unchanged capacity value.
 */
function added(key: string, value: unknown, node?: Parameters<typeof routeSettings>[1]): unknown {
  if (!node) return value;
  if ((key === 'taints' || key === 'work_windows') && Array.isArray(value)) {
    const max = nodeSettingMeta(key)?.maxItems ?? Infinity;
    if (value.length > max && value.length > node[key].length) return value;
    return value.filter((v) => !node[key].includes(v as string));
  }
  return key in node.capacity && node.capacity[key as 'max_runs'] === value ? null : value;
}

/**
 * Splits the flat `settings` map of a patch (task VM-134) into the node fields its keys live in: `reserve.*`,
 * `allocatable.*` and `per_run_max.*` → `resources`, capacity keys → `capacity` (null = the default), labels/taints/
 * work windows → their fields; the rest stays in `settings`. Each value is checked against the catalog (400), also one
 * sent in its own field (`taints`, `capacity.max_runs`; VM-2471). What `node` has already is not checked again: an old
 * value must not block a change.
 */
export function routeSettings(
  input: NodePatch,
  node?: Pick<Node, 'labels' | 'taints' | 'work_windows' | 'capacity'>,
): PatchInput {
  const { settings, ...rest } = input as NodePatch & { settings?: Record<string, unknown> };
  const out = structuredClone(rest) as PatchInput;
  const check = (key: string, value: unknown, path: string) => {
    const problem = nodeSettingMeta(key)
      ? nodeSettingIssue(key, added(key, value, node))
      : `${key} is not a node setting`;
    if (problem) throw HttpError.badRequest(problem, { issues: [{ path, message: problem }] });
  };
  for (const key of ['labels', 'taints', 'work_windows'] as const) {
    if (rest[key] !== undefined) check(key, rest[key], key);
  }
  for (const [key, value] of Object.entries(rest.capacity ?? {})) {
    if (value !== undefined) check(key, value, `capacity.${key}`);
  }
  if (!settings) return out;
  const stored: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(settings)) {
    const meta = nodeSettingMeta(key);
    check(key, value, `settings.${key}`);
    switch (meta!.storage) {
      case 'resource': {
        const [section, k] = key.split('.') as [string, string];
        const target = section === 'per_run_max' ? 'limits_per_run_max' : (section as 'reserve' | 'allocatable');
        out.resources ??= {};
        (out.resources[target] ??= {})[k] = value as number | null;
        break;
      }
      case 'capacity':
        (out.capacity ??= {})[key as 'max_runs'] = (value ?? meta!.default) as number;
        break;
      case 'node':
        if (key === 'labels') out.labels = (value ?? {}) as Record<string, string>;
        else if (key === 'taints') out.taints = (value ?? []) as string[];
        else out.work_windows = (value ?? []) as string[];
        break;
      default:
        stored[key] = value;
    }
  }
  if (Object.keys(stored).length) out.settings = { ...(out.settings ?? {}), ...stored };
  return out;
}

/** Effective settings that a patch changed, key → from/to (the `node.updated` audit, task VM-134). */
/**
 * A cordon the sweep may turn into `unreachable` while it is held (VM-1278): the owner's own and the one a drain leaves
 * (or one without a recorded reason). The master's protocol and update cordons are not: see {@link NodeService.sweep}.
 */
function heldCordon(node: Node): boolean {
  if (node.status !== 'cordoned') return false;
  return !node.cordon_reason || node.cordon_reason === 'owner' || node.cordon_reason === 'drain';
}

function settingChanges(before: Node, after: Node): Record<string, { from: unknown; to: unknown }> {
  const out: Record<string, { from: unknown; to: unknown }> = {};
  const [effA, effB] = [before.effective_settings ?? {}, after.effective_settings ?? {}];
  for (const k of new Set([...Object.keys(effA), ...Object.keys(effB)])) {
    if (k === 'status') continue;
    if (JSON.stringify(effA[k]) !== JSON.stringify(effB[k])) out[k] = { from: effA[k] ?? null, to: effB[k] ?? null };
  }
  // A setting set to its default value changes nothing effective but is still the owner's edit.
  const [setA, setB] = [before.settings ?? {}, after.settings ?? {}];
  for (const k of new Set([...Object.keys(setA), ...Object.keys(setB)])) {
    if (!(k in out) && JSON.stringify(setA[k]) !== JSON.stringify(setB[k])) {
      out[k] = { from: setA[k] ?? null, to: setB[k] ?? null };
    }
  }
  if (before.name !== after.name) out.name = { from: before.name, to: after.name };
  return out;
}
