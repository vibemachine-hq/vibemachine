/**
 * Master ⇄ node protocol (SPEC §3.3, task 30): the join flow (`POST /nodes/join`, join token → node token) and the
 * JSON messages on the node channel `/api/v1/nodes/ws`. Every message carries `type`; `hello` carries the protocol
 * version (`PROTOCOL_VERSION`), an incompatible node is cordoned and the socket closed with
 * `NODE_WS_CLOSE.protocolMismatch`. Protocol 2 adds transcripts (task 39): `run.event` batches with per-run seqs and
 * `run.ack` with the highest seq the master stored, so the node replays its on-disk spool after a reconnect.
 * Protocol 3 adds the node inventory (task 180): `inventory` with the node's containers, images, volumes and networks
 * (SPEC §17.28), sent after `welcome` and then periodically. Protocol 4 adds Docker actions (task 233): master → node
 * `docker.action {request_id, action, target}`, node → master `docker.result {request_id, ok, result | error}`.
 * Protocol 5 adds session secrets (task 214, SPEC §17.30.1): node → master `secrets.request {request_id, run_id}`,
 * master → node `secrets.result {request_id, ok, env | error}`; and master → node `accounts.wipe {request_id}`
 * answered by `command.result {request_id, ok, result | error}`. Protocol 5 also carries the tunnel (task 158, SPEC
 * §17.10): HTTP and WebSocket streams from the master to a port inside a run, multiplexed by `stream_id`, with
 * credit-based flow control (`tunnel.ack`: the receiver consumed that many bytes; a sender keeps at most
 * `TUNNEL_WINDOW` unacknowledged bytes in flight per stream). Protocol 6 adds the disk GC (task 132, SPEC §4.7.1):
 * master → node `disk.gc {request_id, target_mb, dry_run, projects, active_runs}` answered by `command.result` with
 * the GC result, `mcp.check {request_id, server}` (task 137) answered by `command.result` with the check result, and
 * `run.monitor {request_id, run_id}` (task 183) answered by `command.result` with a `RunMonitorSnapshot`.
 */
import { z } from 'zod';
import {
  GIT_IDENTITY_EMAIL,
  GIT_IDENTITY_NAME,
  LINE_CONTROL_CHARS,
  PROVIDERS,
  RUN_MODES,
  TEXT_LIMITS,
  Timestamp,
  Ulid,
} from './common.js';
import { NodeInventory } from './inventory.js';
import { FilesRequest } from './files.js';
import { DeviceKind, DeviceProtect, GPU_VENDORS } from './device.js';
import { DOCKER_LEFTOVER_KINDS } from '../constants.js';
import { Node, NodeHeartbeat } from './node.js';
import { named } from './registry.js';
import { RUN_LOG_OUTPUT_MAX, RunControlAction, RunLogState, RunLogStep } from './run.js';
import { RunSkill } from './skill.js';
import { TerminalKind } from './terminal.js';
import { ATTACHMENT_MAX_FILES, NodeAttachment } from './attachment.js';
import { ProbeCommand } from './probe.js';
import { NodeProjectFilesCopiesMessage, NodeProjectFilesPruneMessage, RunProjectFiles } from './project-files.js';
import { NodeLogBatch } from './node-log.js';

/** Heartbeat interval the master asks for (SPEC §3.3: every 10 s). */
export const NODE_HEARTBEAT_INTERVAL_MS = 10_000;
/** A node without a heartbeat for this long is `unreachable` (SPEC §3.3). */
export const NODE_UNREACHABLE_AFTER_MS = 60_000;
/**
 * An unreachable node's active runs are `lost` once its last heartbeat is this old (SPEC §3.3, task VM-4): their tasks
 * go back to `ready` with the handoff, and the scheduler continues them on another node.
 */
export const NODE_LOST_AFTER_MS = 10 * 60_000;
/** The node must send `hello` this soon after connecting. */
export const NODE_HELLO_TIMEOUT_MS = 10_000;
/** Default lifetime of a join token. */
export const NODE_JOIN_TOKEN_TTL_S = 3600;

/** Application close codes of the node channel (4000–4999). */
export const NODE_WS_CLOSE = {
  /** Malformed or unexpected message. */
  badMessage: 4400,
  /** No `hello` in time. */
  helloTimeout: 4408,
  /** The same node connected again; the older socket is closed. */
  replaced: 4409,
  /** Nothing from the node for longer than the unreachable limit (VM-642): the master gives the socket up; reconnect. */
  silent: 4410,
  /** `hello.proto` is neither the master's protocol nor the previous one: the node is cordoned until it is updated. Do not reconnect. */
  protocolMismatch: 4426,
} as const;

/** Node names: one line, letters/digits/`._-`, used in `vibem node show <name>`. */
export const NodeName = z
  .string()
  .trim()
  .min(1)
  .max(TEXT_LIMITS.name)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'letters, digits, ".", "_" and "-", starting with a letter or digit');

/** What a node tells about itself (join body and the first WS message). */
/**
 * Why the node's previous process ended (task VM-528): `crash` (an uncaught error, recorded before it died) or `killed`
 * (no clean stop: an OOM kill of the node agent, a Docker/host restart, a power loss). Sent in the first hello of a
 * process only; absent after a clean stop, on the first start and from older nodes.
 */
export const NodePreviousExit = named(
  'NodePreviousExit',
  z.object({
    cause: z.enum(['crash', 'killed']),
    at: z.string().max(40).nullable(),
    detail: z.string().max(1000),
  }),
);
export type NodePreviousExit = z.infer<typeof NodePreviousExit>;

export const NodeHelloInfo = named(
  'NodeHelloInfo',
  z.object({
    proto: z.int().min(1),
    /** Node software version. */
    vibem_version: z.string().max(64),
    /**
     * The commit the node was built from (its `dist/build-info.json`, task VM-438; protocol 33, additive): node
     * auto-update compares it with the target build. null = unknown (built from sources); absent from older nodes.
     */
    build_commit: z
      .string()
      .regex(/^[0-9a-f]{7,40}$/)
      .nullable()
      .optional(),
    arch: z.string().min(1).max(32),
    /** Free-form capabilities (providers, docker, …); typed fields arrive with their tasks. */
    capabilities: z
      .looseObject({
        providers: z.array(z.string().max(64)).max(32).optional(),
        docker: z.boolean().optional(),
        /**
         * Node deploy targets the owner declared in the node's `deploy-targets.json` (protocol 31, VM-231): a
         * pipeline node step with a `docker_target` runs only on a node that lists it (SPEC §17.45.8).
         */
        deploy_targets: z.array(z.string().max(64)).max(64).optional(),
        /** The master's in-process node (task VM-448): it runs the master's own image, so it is never updated. */
        in_process: z.boolean().optional(),
        /** The node answers `node.update_finish` (task VM-465). */
        update_finish: z.boolean().optional(),
        /** The node answers `node.smoke_run` (task VM-468): the update smoke's tiny hello run. */
        smoke_run: z.boolean().optional(),
        /** The node answers `account.auth_check` (VM-2208): a node login proven without a provider call that spends. */
        account_auth_check: z.boolean().optional(),
        /**
         * Entries of `deploy-targets.json` the node refused, with why (VM-257): shown on the node page and in the
         * error of a pipeline step whose target no node has. `*` = the whole file.
         */
        deploy_targets_refused: z
          .array(z.object({ name: z.string().max(64), reason: z.string().max(500) }))
          .max(64)
          .optional(),
      })
      .optional(),
    /**
     * Runs with a live session on the node (protocol 7, task 269). The master ends the node's other
     * `starting`/`running` runs as `lost` (their session died with a node restart). Absent = not reported.
     */
    active_runs: z.array(Ulid).max(1000).optional(),
    /**
     * The node's own log buffer (protocol 36, task VM-470): the master keeps it, also when it refuses the hello (a
     * protocol mismatch), so a cordoned node still shows why. Older masters ignore it.
     */
    log: NodeLogBatch.optional(),
    /** The previous node process ended without a clean stop (task VM-528): first hello of a process only. */
    previous_exit: NodePreviousExit.optional(),
  }),
);
export type NodeHelloInfo = z.infer<typeof NodeHelloInfo>;

/** `POST /nodes/tokens` — a single-use join token. */
export const NodeJoinTokenCreate = named(
  'NodeJoinTokenCreate',
  z.object({
    name: z
      .string()
      .trim()
      .max(TEXT_LIMITS.name)
      .refine((s) => !LINE_CONTROL_CHARS.test(s), { message: 'Must not contain control characters' })
      .optional(),
    /** Lifetime in seconds (default 1 h, at most 7 days). */
    expires_in_s: z
      .int()
      .min(60)
      .max(7 * 24 * 3600)
      .optional(),
  }),
);
export type NodeJoinTokenCreate = z.input<typeof NodeJoinTokenCreate>;

/** `POST /nodes/join` */
export const NodeJoinRequest = named(
  'NodeJoinRequest',
  z.object({
    /** The join token secret (single use). */
    token: z.string().min(1).max(200),
    /** Node name (unique); joining with the name of an existing node re-registers that node. */
    name: NodeName,
    hello: NodeHelloInfo,
  }),
);
export type NodeJoinRequest = z.input<typeof NodeJoinRequest>;

/** Response of `POST /nodes/join`: the node and its node token (returned once). */
export const NodeJoined = named(
  'NodeJoined',
  z.object({
    node: Node,
    /** Node token secret (`node:<id>` scope); store it 0600 on the node. */
    token: z.string(),
    heartbeat_interval_ms: z.int(),
  }),
);
export type NodeJoined = z.infer<typeof NodeJoined>;

// ── WS messages ────────────────────────────────────────────────────────────

export const NodeHelloMessage = NodeHelloInfo.extend({ type: z.literal('hello') });
export const NodeHeartbeatMessage = z.object({
  type: z.literal('heartbeat'),
  heartbeat: NodeHeartbeat,
  /** New lines of the node's own log since the last heartbeat (protocol 36, task VM-470). */
  log: NodeLogBatch.optional(),
});
/** Most transcript entries per `run.event` message (the node batches its spool). */
export const RUN_EVENT_BATCH = 200;
/** Longest provider output line kept in a transcript (longer lines are cut). */
export const TRANSCRIPT_LINE_MAX = 256 * 1024;

/**
 * One transcript entry (task 39): a provider output line with its normalised events (`AgentEvent`s of the adapter,
 * may be empty). `seq` counts from 1 per run without gaps; the node assigns it and the master stores each seq once.
 */
export const TranscriptEntry = named(
  'TranscriptEntry',
  z.object({
    seq: z.int().min(1),
    at: Timestamp,
    /** Raw provider output line (`format=raw`). */
    line: z.string().max(TRANSCRIPT_LINE_MAX),
    /** Normalised events (`format=normalized`): `{kind: …}` objects (see `AgentEvent`). */
    events: z.array(z.looseObject({ kind: z.string().max(32) })).max(64),
  }),
);
export type TranscriptEntry = z.infer<typeof TranscriptEntry>;

/** Transcript entries of a run, oldest first, consecutive seqs (replays after a reconnect may repeat stored ones). */
export const NodeRunEventMessage = z.object({
  type: z.literal('run.event'),
  run_id: Ulid,
  entries: z.array(TranscriptEntry).min(1).max(RUN_EVENT_BATCH),
});
/** How often a node reports its inventory (besides right after `welcome`). */
export const NODE_INVENTORY_INTERVAL_MS = 60_000;
/** The node's containers, images, volumes and networks (protocol 3, task 180). */
export const NodeInventoryMessage = z.object({ type: z.literal('inventory'), inventory: NodeInventory });
/** Docker actions the master can ask a node to perform (protocol 4, SPEC §17.28, task 233). */
export const DOCKER_ACTIONS = [
  'container.logs',
  'container.inspect',
  'container.stop',
  'container.restart',
  'container.rm',
  'image.rm',
  'volume.rm',
] as const;
export const DockerActionName = z.enum(DOCKER_ACTIONS);
export type DockerActionName = z.infer<typeof DockerActionName>;
/** Most log lines a `container.logs` action returns. */
export const DOCKER_LOGS_MAX_TAIL = 5000;
/** Logs are cut to this many bytes (the newest kept). */
export const DOCKER_LOGS_MAX_BYTES = 1024 * 1024;

/**
 * Master → node: perform one Docker action. The master has already authorised the caller; the node additionally
 * refuses objects without `vibem.managed=true` unless `allow_unmanaged` is set (owner opt-in per node).
 */
export const NodeDockerActionMessage = z.object({
  type: z.literal('docker.action'),
  request_id: z.string().min(1).max(64),
  action: DockerActionName,
  /** Container id/name, image id/reference or volume name. */
  target: z.string().min(1).max(512),
  tail: z.int().min(1).max(DOCKER_LOGS_MAX_TAIL).optional(),
  force: z.boolean().optional(),
  allow_unmanaged: z.boolean().optional(),
});
export type NodeDockerActionMessage = z.infer<typeof NodeDockerActionMessage>;

/** Node → master: the outcome of a `docker.action`. `result`: logs `{logs}`, inspect `{inspect}`, others `{}`. */
export const NodeDockerResultMessage = z.object({
  type: z.literal('docker.result'),
  request_id: z.string().min(1).max(64),
  ok: z.boolean(),
  result: z.record(z.string(), z.unknown()).optional(),
  /** `not_found`, `conflict` (e.g. running container without force), `forbidden` (unmanaged), `failed`. */
  error: z.object({ code: z.string().max(32), message: z.string().max(2000) }).optional(),
});
export type NodeDockerResultMessage = z.infer<typeof NodeDockerResultMessage>;

/** Env var names of session secrets (same rule as vault secret names). */
const EnvName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/);

/**
 * Node → master (protocol 5, task 214): the secrets a run's session needs, asked right before the node starts it.
 * The master answers only for an active run assigned to this node, over a TLS or loopback channel (or with the owner's
 * opt-in for a trusted LAN); the node keeps the values in memory and redacts them from the run's spool.
 */
export const NodeSecretsRequestMessage = z.object({
  type: z.literal('secrets.request'),
  request_id: z.string().min(1).max(64),
  run_id: Ulid,
  /**
   * Protocol 47 (VM-1661): a restarted node re-adopts the run's still running container. The env comes without the
   * run token (`VIBEM_TOKEN`) and per-run MCP tokens: the session keeps the ones it holds, none is revoked or minted.
   */
  adopt: z.boolean().optional(),
});
export type NodeSecretsRequestMessage = z.infer<typeof NodeSecretsRequestMessage>;

/** Master → node: the session env (`{NAME: value}`) or why there is none (`not_found`, `forbidden`, `insecure`). */
export const NodeSecretsResultMessage = z.object({
  type: z.literal('secrets.result'),
  request_id: z.string().min(1).max(64),
  ok: z.boolean(),
  env: z.record(EnvName, z.string()).optional(),
  error: z.object({ code: z.string().max(32), message: z.string().max(2000) }).optional(),
});
export type NodeSecretsResultMessage = z.infer<typeof NodeSecretsResultMessage>;

/** Master → node (protocol 5): remove every node-local account login (`accounts/<id>/`) not in use by a session. */
export const NodeAccountsWipeMessage = z.object({
  type: z.literal('accounts.wipe'),
  request_id: z.string().min(1).max(64),
});
export type NodeAccountsWipeMessage = z.infer<typeof NodeAccountsWipeMessage>;

/** Master → node (protocol 6, task 132): free disk in the SPEC §4.7.1 GC order down to `target_mb`. */
export const NodeDiskGcMessage = z.object({
  type: z.literal('disk.gc'),
  request_id: z.string().min(1).max(64),
  target_mb: z.number().min(0),
  dry_run: z.boolean(),
  /** The master's projects; projects missing here count as archived on the node. */
  projects: z
    .array(z.object({ id: Ulid, slug: z.string().min(1).max(100), state: z.enum(['active', 'inactive', 'archived']) }))
    .max(100_000),
  /** Active runs on the node: their sessions are kept. */
  active_runs: z.array(Ulid).max(100_000),
});
export type NodeDiskGcMessage = z.infer<typeof NodeDiskGcMessage>;

/** First protocol with `docker.leftovers` (task VM-3077). */
export const DOCKER_LEFTOVERS_PROTOCOL = 50;

/** Master → node: list the unlabelled Docker leftovers, or remove those of `kinds` (`dry_run: false`). */
export const NodeDockerLeftoversMessage = z.object({
  type: z.literal('docker.leftovers'),
  request_id: z.string().min(1).max(64),
  dry_run: z.boolean(),
  kinds: z.array(z.enum(DOCKER_LEFTOVER_KINDS)).max(DOCKER_LEFTOVER_KINDS.length),
});
export type NodeDockerLeftoversMessage = z.infer<typeof NodeDockerLeftoversMessage>;

/** First protocol with `registry.test` (task VM-206). */
export const REGISTRY_TEST_PROTOCOL = 29;

/**
 * Master → node (protocol 29, task VM-206): log in to `registry` as `username` with `password`, push a tiny image as
 * `image` and pull it back. Answered by `command.result` with {@link NodeRegistryTestResult}. The node uses a throwaway
 * Docker config dir, so the login is never stored; it never logs or echoes the password.
 */
export const NodeRegistryTestMessage = z.object({
  type: z.literal('registry.test'),
  request_id: z.string().min(1).max(64),
  registry: z.string().min(1).max(300),
  image: z.string().min(1).max(500),
  username: z.string().min(1).max(200),
  password: z.string().min(1).max(10_000),
  /**
   * The built-in registry's `host:port` (VM-451): the node makes its Docker trust the master's CA for it first, like
   * `welcome.registry_ca_host` — for nodes that connected before the registry setting named it. Absent otherwise.
   */
  registry_ca_host: z.string().min(1).max(300).optional(),
});
export type NodeRegistryTestMessage = z.infer<typeof NodeRegistryTestMessage>;

/** Characters of one line in a `command.progress`; the node sends a longer line in pieces. */
export const COMMAND_LINE_MAX = 64 * 1024;
/**
 * Node → master (protocol 30): progress of a long command (`node.exec`) before its `command.result` — log lines and
 * an optional percentage. The master forwards them to the job; unknown request ids are dropped.
 */
export const NodeCommandProgressMessage = z.object({
  type: z.literal('command.progress'),
  request_id: z.string().min(1).max(64),
  percent: z.number().min(0).max(100).nullable(),
  lines: z.array(z.string().max(COMMAND_LINE_MAX)).max(200),
  /** Output lines of a `node.exec` (protocol 35, task VM-347): which stream they came from. Absent = progress lines. */
  stream: z.enum(['stdout', 'stderr']).optional(),
  /** The last of `lines` goes on in the next message of its stream (a line over {@link COMMAND_LINE_MAX}, VM-2342). */
  continues: z.boolean().optional(),
});
export type NodeCommandProgressMessage = z.infer<typeof NodeCommandProgressMessage>;

/**
 * Master → node (protocol 20, decision 65, task 452): remove everything of a purged project on this node (containers,
 * images and volumes labelled with it, workspace, cache, browser profile, Nix profile). Answered by `command.result`
 * with `{containers, images, volumes, dirs, errors}`.
 */
export const NodeProjectPurgeMessage = z.object({
  type: z.literal('project.purge'),
  request_id: z.string().min(1).max(64),
  project_id: Ulid,
  slug: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/),
});
export type NodeProjectPurgeMessage = z.infer<typeof NodeProjectPurgeMessage>;

/**
 * Master → node (protocol 33, task VM-275): the owner removed this node and asked to wipe the machine. The node answers
 * `command.result` first (`NodeRemoveResult`), then stops its runs and removes their containers, deletes its data dir,
 * and removes its own container (its `vibem-*` named volumes with it); a native install stops and exits instead. Only
 * sent with `wipe: true` (a node removed keeping its data is not told, task VM-274).
 */
export const NodeRemoveMessage = z.object({
  type: z.literal('node.remove'),
  request_id: z.string().min(1).max(64),
  wipe: z.boolean(),
});
export type NodeRemoveMessage = z.infer<typeof NodeRemoveMessage>;

/** `command.result.result` of `node.remove`: what the node is about to do. */
export const NodeRemoveResult = z.object({
  /** Its own container (name), removed last; null = not in a container (native install). */
  container: z.string().nullable(),
  /** Named volumes of that container that go with it (`vibem-*` only). */
  volumes: z.array(z.string()),
  /** The data dir it deletes. */
  data_dir: z.string(),
  /** What stays behind and needs the owner (a native service unit, a compose definition). */
  notes: z.array(z.string()),
});
export type NodeRemoveResult = z.infer<typeof NodeRemoveResult>;

/**
 * Master → node (protocol 33, task VM-439, part B of VM-199): update this node to `image` (`<registry>/<ns>/
 * vibemachine:<version>-<arch>`). The node pulls it (with the registry's read-only credentials; they travel only over
 * TLS/loopback), then starts a short-lived helper container of the new image that recreates the node container with the
 * same settings on the new image and rolls back to the old one when the new one does not stay up. Answered by
 * `command.result` once the helper started (`NodeSelfUpdateResult`); the channel then drops and the node comes back on
 * the new build. Error codes: `unsupported` (not in a container), `no_socket`, `up_to_date`, `pull_failed`, `failed`.
 */
export const NodeSelfUpdateMessage = z.object({
  type: z.literal('node.self_update'),
  request_id: z.string().min(1).max(64),
  image: z.string().min(1).max(300),
  registry: z.string().max(300).nullable(),
  username: z.string().max(200).nullable(),
  password: z.string().max(4096).nullable(),
  /**
   * The master's run image for this node's arch in the registry (task VM-448, additive): the node pulls it as well and
   * tags it `run_image_local` (the master's `VIBEM_RUN_IMAGE`, what `run.start.master_image` names). Absent = none.
   */
  run_image: z.string().min(1).max(300).nullable().optional(),
  run_image_local: z.string().min(1).max(300).nullable().optional(),
  /**
   * Keep the old container (stopped, `<name>-old`) after the swap until the master's `node.update_finish` (task
   * VM-465): the update job confirms after its smoke or restores it. Absent = remove it once the new one stays up.
   */
  keep_old: z.boolean().optional(),
});
export type NodeSelfUpdateMessage = z.infer<typeof NodeSelfUpdateMessage>;

/**
 * Master → node (task VM-465; nodes with `hello.capabilities.update_finish`): the end of a node update. `ok` = the
 * smoke passed: the node removes its old container (`<name>-old`); else it starts a helper that stops this container
 * and restores the old one. Answered by `command.result` with `NodeUpdateFinishResult`.
 */
/** Lines of the failed container's log a `node.update_finish` with `ok: false` sends back (task VM-468). */
export const NODE_UPDATE_LOG_TAIL = 40;
export const NodeUpdateFinishMessage = z.object({
  type: z.literal('node.update_finish'),
  request_id: z.string().min(1).max(64),
  ok: z.boolean(),
});
export type NodeUpdateFinishMessage = z.infer<typeof NodeUpdateFinishMessage>;
export const NodeUpdateFinishResult = z.object({
  /** `removed_old` after a confirm, `restoring` when the rollback helper started, `nothing` without an old one. */
  action: z.enum(['removed_old', 'restoring', 'nothing']),
  container: z.string(),
  detail: z.string(),
  /**
   * With `ok: false` (task VM-468, additive): the last lines of this (failed) container's own Docker log, read before
   * the restore helper takes it away; the update job puts them into its failure item. Absent = not read.
   */
  log_tail: z.array(z.string().max(2000)).max(NODE_UPDATE_LOG_TAIL).optional(),
});
export type NodeUpdateFinishResult = z.infer<typeof NodeUpdateFinishResult>;

/**
 * Master → node (task VM-468; nodes with `hello.capabilities.smoke_run`): the node update smoke's tiny run without a
 * provider. The node starts `echo hello` through its run runtime — a one-off container of `image` (the master's run
 * image; absent = the node's own) with no network, 64 MB and no capabilities, removed afterwards; in the test-only
 * replay mode the replay runtime — and answers `command.result` with a {@link NodeSmokeRunResult}.
 */
export const NodeSmokeRunMessage = z.object({
  type: z.literal('node.smoke_run'),
  request_id: z.string().min(1).max(64),
  image: z.string().min(1).max(300).optional(),
});
export type NodeSmokeRunMessage = z.infer<typeof NodeSmokeRunMessage>;
export const NodeSmokeRunResult = z.object({
  /** It started, exited 0 and (outside the replay mode) printed `hello`. */
  ok: z.boolean(),
  /** The runtime it ran with (`docker`, `replay`). */
  runtime: z.string(),
  image: z.string().nullable(),
  exit_code: z.int().nullable(),
  /** The last output lines. */
  output: z.array(z.string().max(2000)).max(20),
  duration_ms: z.int().min(0),
  error: z.string().nullable(),
});
export type NodeSmokeRunResult = z.infer<typeof NodeSmokeRunResult>;

/**
 * The update offer (task VM-448): the tiny, versioned channel that reaches a node whatever its protocol. When the owner
 * started a node update (`POST /nodes/:id/image-update`) of a node the master cordons for a protocol mismatch, the master
 * puts this on the `error {code: "protocol_mismatch"}` message it sends before closing with 4426. The node reads it
 * straight from the raw JSON (never through the message union, which may change), pulls `image` (and `run_image`,
 * tagged `run_image_local`) and replaces its own container like `node.self_update`. Never-breaking: later versions only
 * add fields (`v` grows); a node acts on the fields it knows. The credentials are read-only, short-lived, and travel
 * only over TLS or loopback.
 */
export const NODE_UPDATE_OFFER_VERSION = 1;
export const NodeUpdateOffer = z.looseObject({
  v: z.int().min(1),
  image: z.string().min(1).max(300),
  registry: z.string().max(300).nullable(),
  username: z.string().max(200).nullable(),
  password: z.string().max(4096).nullable(),
  run_image: z.string().min(1).max(300).nullable().optional(),
  run_image_local: z.string().min(1).max(300).nullable().optional(),
  keep_old: z.boolean().optional(),
});
export type NodeUpdateOffer = z.infer<typeof NodeUpdateOffer>;

export const NodeSelfUpdateResult = z.object({
  container: z.string(),
  from_image: z.string(),
  to_image: z.string(),
  helper: z.string(),
});
export type NodeSelfUpdateResult = z.infer<typeof NodeSelfUpdateResult>;

/** Longest read-only host inspection (`host.inspect`, as `POST /diagnostics/inspect`). */
export const HOST_INSPECT_MAX_S = 300;

/**
 * Master → node (protocol 34, task VM-136): one read-only command on the node's machine for diagnostics, when the
 * machine has no provisioning probe. The node runs it in a throwaway container of its run image with the host's `/`
 * read-only at `/host` (non-root, no capabilities, no network) and answers `command.result` with a `ProbeExecResult`.
 */
export const NodeHostInspectMessage = z.object({
  type: z.literal('host.inspect'),
  request_id: z.string().min(1).max(64),
  command: ProbeCommand,
  timeout_s: z.int().min(1).max(HOST_INSPECT_MAX_S),
});
export type NodeHostInspectMessage = z.infer<typeof NodeHostInspectMessage>;

/** First protocol with `node.exec` / `node.exec_cancel` (commands on nodes, task VM-347). */
export const NODE_EXEC_PROTOCOL = 35;
/** Longest command on a node (`POST /nodes/:id/exec`, `node.exec`). */
export const NODE_EXEC_MAX_S = 600;
/** Memory a node command may use by default and at most (MB). */
export const NODE_EXEC_MEMORY_DEFAULT_MB = 512;
export const NODE_EXEC_MEMORY_MAX_MB = 4096;
/** Output a node keeps per stream of one command (bytes); the rest is dropped and the result says `truncated`. */
export const NODE_EXEC_OUTPUT_MAX = 1024 * 1024;
/** How a command runs on a node: `node` = the node's own non-root service user, `host` = root on the machine. */
export const NODE_EXEC_AS = ['node', 'host'] as const;
export type NodeExecAs = (typeof NODE_EXEC_AS)[number];

/**
 * Master → node (protocol 35, task VM-347): run one shell command (`sh -c`) on the node — `as: node` as the node's
 * own service user in its own environment (container or host service; a root node drops to its run user), `as: host`
 * as root on the machine (a container node through a short-lived privileged helper that enters the host's namespaces;
 * only sent when the owner allowed it on the node). Output lines stream as `command.progress` with `stream`; the
 * answer is `command.result` with a {@link NodeExecResult}. The node kills it after `timeout_s` and caps its memory.
 */
export const NodeExecMessage = z.object({
  type: z.literal('node.exec'),
  request_id: z.string().min(1).max(64),
  command: z
    .string()
    .min(1)
    .max(64 * 1024),
  as: z.enum(NODE_EXEC_AS),
  timeout_s: z.int().min(1).max(NODE_EXEC_MAX_S),
  memory_mb: z.int().min(16).max(NODE_EXEC_MEMORY_MAX_MB),
  /** Working directory; absent = the user's home (node) or `/root` (host). */
  cwd: z.string().min(1).max(1024).optional(),
});
export type NodeExecMessage = z.infer<typeof NodeExecMessage>;

/** Master → node (protocol 35): stop the `node.exec` of `request_id` (job cancelled); its result says `cancelled`. */
export const NodeExecCancelMessage = z.object({
  type: z.literal('node.exec_cancel'),
  request_id: z.string().min(1).max(64),
});
export type NodeExecCancelMessage = z.infer<typeof NodeExecCancelMessage>;

/** The outcome of a `node.exec` (`command.result.result`); the output itself came as `command.progress`. */
export const NodeExecResult = named(
  'NodeExecResult',
  z.object({
    /** Exit code; null when killed by a signal or it never started. */
    exit_code: z.int().nullable(),
    signal: z.string().nullable(),
    timed_out: z.boolean(),
    cancelled: z.boolean(),
    duration_ms: z.int().min(0),
    /** Output bytes per stream (before the cap). */
    stdout_bytes: z.int().min(0),
    stderr_bytes: z.int().min(0),
    /** Output beyond `NODE_EXEC_OUTPUT_MAX` per stream was dropped. */
    truncated: z.boolean(),
    /** Who it ran as on the node, e.g. `node (uid 1000)` or `root (host namespaces)`. */
    user: z.string().max(200),
    /** Why it did not run or ended early (did not start, timed out, …); null after a normal exit. */
    error: z.string().max(2000).nullable(),
  }),
);
export type NodeExecResult = z.infer<typeof NodeExecResult>;

// ── Test machines (protocol 37, task VM-534, SPEC §17.43) ──────────────────────

/** First protocol with the `test_machine.*` messages (node-managed privileged test machines, task VM-534). */
export const TEST_MACHINE_PROTOCOL = 37;
/** First protocol with streamed test-machine file transfers (VM-1534). */
export const TEST_MACHINE_COPY_PROTOCOL = 46;
/** Raw bytes per test-machine copy protocol chunk; base64 envelopes stay below 64 KiB. */
export const TEST_MACHINE_COPY_CHUNK_BYTES = 45 * 1024;
/** `vibem.kind` of a test machine's container and its Docker volume: the only objects the test-machine code touches. */
export const TEST_MACHINE_KIND = 'test-machine';
/** Name prefix of test machine containers (`vibem-test-machine-<id>`) and volumes (`…-<id>-docker`). */
export const TEST_MACHINE_PREFIX = 'vibem-test-machine-';
/** Label with the test machine's id (`<run suffix>-<n>`). */
export const TEST_MACHINE_ID_LABEL = 'vibem.test_machine';
/** Label with the test machine's expiry (ISO timestamp): the node removes it after that, also after a restart. */
export const TEST_MACHINE_EXPIRES_LABEL = 'vibem.expires';
/** Memory of a test machine (MB): default, minimum and maximum. */
export const TEST_MACHINE_MEMORY_DEFAULT_MB = 3072;
export const TEST_MACHINE_MEMORY_MIN_MB = 512;
export const TEST_MACHINE_MEMORY_MAX_MB = 4096;
/** Longest life of a test machine (minutes). */
export const TEST_MACHINE_TTL_MAX_MIN = 240;
/** Longest script in a test machine (s) and the default. */
export const TEST_MACHINE_EXEC_MAX_S = 3600;
/** Maximum test-machine script size (8 MiB UTF-8), fed over stdin rather than exec argv. */
export const TEST_MACHINE_EXEC_MAX_BYTES = 8 * 1024 * 1024;
export const TEST_MACHINE_EXEC_DEFAULT_S = 600;
/** Test machines one run may have at once. */
export const TEST_MACHINES_PER_RUN = 1;
/** A test machine's id: `<run suffix>-<n>` (lowercase, the container name without the prefix). */
export const TestMachineId = z.string().regex(/^[a-z0-9]{4,16}-[0-9]{1,4}$/);

/** A test machine as its node sees it (from the container's labels and state). */
export const NodeTestMachine = named(
  'NodeTestMachine',
  z.object({
    id: TestMachineId,
    run_id: Ulid,
    container: z.string(),
    volume: z.string(),
    image: z.string(),
    /** The node's Docker architecture (`amd64`, `arm64`, …): test machines are always native. */
    arch: z.string(),
    /** Docker state: `running`, `created`, `exited`, … */
    status: z.string(),
    memory_mb: z.int().min(0),
    created_at: Timestamp.nullable(),
    expires_at: Timestamp.nullable(),
  }),
);
export type NodeTestMachine = z.infer<typeof NodeTestMachine>;

/**
 * Master → node (protocol 37, task VM-534): create and start test machine `id` for run `run_id` — a privileged
 * container (`--cgroupns private`, systemd as PID 1, its own dockerd on a Docker volume) of the node's natively built
 * `vibem-test-machine` image, memory capped without swap, on the default bridge. Answered by `command.result` with a
 * {@link NodeTestMachine}; error codes `limit` (the run has one already), `unsupported`, `failed`.
 */
export const NodeTestMachineCreateMessage = z.object({
  type: z.literal('test_machine.create'),
  request_id: z.string().min(1).max(64),
  id: TestMachineId,
  run_id: Ulid,
  memory_mb: z.int().min(TEST_MACHINE_MEMORY_MIN_MB).max(TEST_MACHINE_MEMORY_MAX_MB),
  expires_at: Timestamp,
});
export type NodeTestMachineCreateMessage = z.infer<typeof NodeTestMachineCreateMessage>;

/** Master → node (protocol 37): the node's test machines (of `run_id`); `command.result` with `{items}`. */
export const NodeTestMachineListMessage = z.object({
  type: z.literal('test_machine.list'),
  request_id: z.string().min(1).max(64),
  run_id: Ulid.optional(),
});
export type NodeTestMachineListMessage = z.infer<typeof NodeTestMachineListMessage>;

/**
 * Master → node (protocol 37): run a shell script (`sh -c`, as root) inside test machine `id` of run `run_id`. Output
 * lines stream as `command.progress` with `stream`; the answer is `command.result` with a {@link NodeExecResult}.
 */
export const NodeTestMachineExecMessage = z.object({
  type: z.literal('test_machine.exec'),
  request_id: z.string().min(1).max(64),
  id: TestMachineId,
  run_id: Ulid,
  script: z
    .string()
    .min(1)
    .max(TEST_MACHINE_EXEC_MAX_BYTES)
    .refine((script) => new TextEncoder().encode(script).byteLength <= TEST_MACHINE_EXEC_MAX_BYTES),
  timeout_s: z.int().min(1).max(TEST_MACHINE_EXEC_MAX_S),
});
export type NodeTestMachineExecMessage = z.infer<typeof NodeTestMachineExecMessage>;

/** Master → node (protocol 37): stop the `test_machine.exec` of `request_id`; its result says `cancelled`. */
export const NodeTestMachineExecCancelMessage = z.object({
  type: z.literal('test_machine.exec_cancel'),
  request_id: z.string().min(1).max(64),
});
export type NodeTestMachineExecCancelMessage = z.infer<typeof NodeTestMachineExecCancelMessage>;

/**
 * Master → node (protocol 37): remove test machine `id`, or every one of `run_id` (container and its Docker volume,
 * nothing else). `command.result` with `{removed: NodeTestMachine[], errors: string[]}`.
 */
export const NodeTestMachineRemoveMessage = z.object({
  type: z.literal('test_machine.remove'),
  request_id: z.string().min(1).max(64),
  run_id: Ulid,
  id: TestMachineId.optional(),
});
export type NodeTestMachineRemoveMessage = z.infer<typeof NodeTestMachineRemoveMessage>;

/**
 * Master → node (protocol 37): orphan reaping — remove every test machine whose run is not in `active_runs` or whose
 * expiry passed, and test-machine volumes without their container. `command.result` like `test_machine.remove`.
 */
export const NodeTestMachineReapMessage = z.object({
  type: z.literal('test_machine.reap'),
  request_id: z.string().min(1).max(64),
  active_runs: z.array(Ulid).max(10_000),
});
export type NodeTestMachineReapMessage = z.infer<typeof NodeTestMachineReapMessage>;

/** Master → node: begin one bounded test-machine archive transfer. */
export const NodeTestMachineCopyStartMessage = z.object({
  type: z.literal('test_machine.copy.start'),
  request_id: z.string().min(1).max(64),
  id: TestMachineId,
  run_id: Ulid,
  direction: z.enum(['in', 'out']),
  path: z.string().min(1).max(4096),
});
export type NodeTestMachineCopyStartMessage = z.infer<typeof NodeTestMachineCopyStartMessage>;

/** Master → node: one base64 chunk of an upload into the test machine. */
export const NodeTestMachineCopyInputMessage = z.object({
  type: z.literal('test_machine.copy.input'),
  request_id: z.string().min(1).max(64),
  seq: z.int().min(0),
  data: z
    .string()
    .min(1)
    .max(64 * 1024),
});
export type NodeTestMachineCopyInputMessage = z.infer<typeof NodeTestMachineCopyInputMessage>;

/** Master → node: finish an upload. */
export const NodeTestMachineCopyFinishMessage = z.object({
  type: z.literal('test_machine.copy.finish'),
  request_id: z.string().min(1).max(64),
});
export type NodeTestMachineCopyFinishMessage = z.infer<typeof NodeTestMachineCopyFinishMessage>;
/** Master → node: abort a transfer. */
export const NodeTestMachineCopyAbortMessage = z.object({
  type: z.literal('test_machine.copy.abort'),
  request_id: z.string().min(1).max(64),
});
export type NodeTestMachineCopyAbortMessage = z.infer<typeof NodeTestMachineCopyAbortMessage>;
/** Master → node: acknowledge one downloaded chunk. */
export const NodeTestMachineCopyAckMessage = z.object({
  type: z.literal('test_machine.copy.ack'),
  request_id: z.string().min(1).max(64),
  seq: z.int().min(0),
});
export type NodeTestMachineCopyAckMessage = z.infer<typeof NodeTestMachineCopyAckMessage>;

/** `command.result.result` of `test_machine.remove` / `test_machine.reap`. */
export const NodeTestMachineRemoved = z.object({
  removed: z.array(NodeTestMachine),
  errors: z.array(z.string().max(2000)),
});
export type NodeTestMachineRemoved = z.infer<typeof NodeTestMachineRemoved>;

/**
 * Master → node (protocol 31, task VM-7): delete the provider session files the platform created for runs whose
 * transcripts retention removed — the CLI's conversation under the account dir (`accounts/<id>/claude/projects/<cwd>/
 * <session>.jsonl` and its `<session>/` dir, `todos/<session>-agent-<x>.json`; `accounts/<id>/codex/sessions/<y>/<m>/<d>/
 * rollout-<time>-<session>.jsonl`). Answered by `command.result` with `{pruned: run_id[], files, errors[]}`; a run is in
 * `pruned` once nothing of its session is left (also when there was nothing to delete).
 */
export const NodeSessionsPruneMessage = z.object({
  type: z.literal('sessions.prune'),
  request_id: z.string().min(1).max(64),
  sessions: z
    .array(
      z.object({
        run_id: Ulid,
        account_id: Ulid.nullable(),
        provider: z.enum(PROVIDERS),
        session_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/),
      }),
    )
    .max(500),
});
export type NodeSessionsPruneMessage = z.infer<typeof NodeSessionsPruneMessage>;

/** Result of `sessions.prune` (task VM-7). */
export interface NodeSessionsPruneResult {
  pruned: string[];
  files: number;
  errors: string[];
}

/**
 * Master → node (protocol 10, task 262): report the inventory now. The node sends `inventory` and then answers
 * `command.result {}` on the same socket, so the master holds the fresh inventory when the result arrives.
 */
export const NodeInventoryRequestMessage = z.object({
  type: z.literal('inventory.request'),
  request_id: z.string().min(1).max(64),
});
export type NodeInventoryRequestMessage = z.infer<typeof NodeInventoryRequestMessage>;

/** A package profile on the wire (protocol 11, SPEC §17.32, task 297): `shared` or one project's. */
export const NodePackageProfileSpec = z.object({
  scope: z.enum(['shared', 'project']),
  project_id: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/)
    .optional(),
  /** nixpkgs attribute paths, optionally `@<commit>` (a pin); the profile is made to hold exactly these. */
  attrs: z.array(z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,127}(?:@[0-9a-f]{40})?$/)).max(500),
  /**
   * Shell commands that must exit 0 once their package is in the profile, by attribute (the checks of custom catalog
   * entries, VM-2844). Optional: a node from before it ignores them.
   */
  smoke: z.record(z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,127}$/), z.string().min(1).max(300)).optional(),
});
export type NodePackageProfileSpec = z.infer<typeof NodePackageProfileSpec>;

/**
 * Master → node (protocol 11, task 297): make the named Nix profiles hold exactly their packages from nixpkgs
 * `revision` (bootstraps Nix on first use); answered by `command.result {revision, profiles[{scope, project_id?,
 * packages[{attr, version, revision, store_paths}], installed[], removed[], failed[{attr, error}],
 * failed_checks?[{attr, command, output, at}]}]}`. Profiles not named are left alone.
 */
export const NodePackagesConvergeMessage = z.object({
  type: z.literal('packages.converge'),
  request_id: z.string().min(1).max(64),
  revision: z.string().regex(/^[0-9a-f]{40}$/),
  profiles: z.array(NodePackageProfileSpec).max(1000),
});
export type NodePackagesConvergeMessage = z.infer<typeof NodePackagesConvergeMessage>;

/** Master → node (protocol 11): installed packages per profile → `command.result {bootstrapped, profiles[]}`. */
export const NodePackagesListMessage = z.object({
  type: z.literal('packages.list'),
  request_id: z.string().min(1).max(64),
});
export type NodePackagesListMessage = z.infer<typeof NodePackagesListMessage>;

/** Master → node (protocol 11): drop old profile generations + collect the store → `{freed_mb, deleted_paths}`. */
export const NodePackagesGcMessage = z.object({
  type: z.literal('packages.gc'),
  request_id: z.string().min(1).max(64),
});
export type NodePackagesGcMessage = z.infer<typeof NodePackagesGcMessage>;

/** Tool names and versions on the wire (task 211). */
const ToolName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const ToolVersion = z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,40})?$/);
/** Any installed version directory (rollback): semver, or e.g. the test kit's `mock` (task 303). */
const InstalledToolVersion = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/);

/**
 * Master → node (protocol 8, task 281): start the provider's device login of a node account; answered by
 * `command.result {url, code, expires_at}` once the CLI printed them, then `account.login_done` when it ended.
 */
export const NodeAccountLoginMessage = z.object({
  type: z.literal('account.login'),
  request_id: z.string().min(1).max(64),
  account_id: Ulid,
  /** Account name (the login directory may be named after it, task 270). */
  name: z.string().min(1).max(200),
  provider: z.enum(['claude', 'codex']),
});
export type NodeAccountLoginMessage = z.infer<typeof NodeAccountLoginMessage>;

/**
 * Master → node (protocol 22, task 541): one cheap provider call with an account (cheapest model, lowest effort,
 * "reply OK") in a throwaway run-image container, to read the provider-reported limit windows. A node login is used
 * under its single-writer lock (busy → error `busy`); a vault account's credential comes with `secrets.request`
 * (`run_id` = `probe_id`). Answered by `command.result` with an {@link AccountProbeResult}.
 */
export const NodeAccountProbeMessage = z.object({
  type: z.literal('account.probe'),
  request_id: z.string().min(1).max(64),
  probe_id: Ulid,
  account: z.object({ id: Ulid, name: z.string().min(1).max(200), node_login: z.boolean() }),
  provider: z.enum(['claude', 'codex']),
});
export type NodeAccountProbeMessage = z.infer<typeof NodeAccountProbeMessage>;

/**
 * Master → node (protocol 23, task 545): run `claude setup-token` in a throwaway run-image container (pty via
 * util-linux `script`, `HOME=/tmp`, no account mount) and answer with `command.result {url, expires_at}` once the CLI
 * printed its authorize URL. The container waits for the code (`account.setup_token_code`) until it expires.
 */
export const NodeSetupTokenMessage = z.object({
  type: z.literal('account.setup_token'),
  request_id: z.string().min(1).max(64),
  login_id: Ulid,
});
export type NodeSetupTokenMessage = z.infer<typeof NodeSetupTokenMessage>;

/**
 * Master → node (protocol 23, task 545): the code the owner pasted after signing in; the node types it into the CLI
 * and answers `command.result {token}` with the long-lived token it printed (only ever sent to the master; never
 * logged). Error codes `not_found` (no such login or it ended), `bad_code` (the CLI printed no token), `failed`.
 */
export const NodeSetupTokenCodeMessage = z.object({
  type: z.literal('account.setup_token_code'),
  request_id: z.string().min(1).max(64),
  login_id: Ulid,
  code: z.string().trim().min(1).max(2000),
});
export type NodeSetupTokenCodeMessage = z.infer<typeof NodeSetupTokenCodeMessage>;

/** Master → node (protocol 23, task 545): stop a pending `claude setup-token` (the owner closed the dialog). */
export const NodeSetupTokenCancelMessage = z.object({
  type: z.literal('account.setup_token_cancel'),
  request_id: z.string().min(1).max(64),
  login_id: Ulid,
});
export type NodeSetupTokenCancelMessage = z.infer<typeof NodeSetupTokenCancelMessage>;

/** `command.result.result` of an `account.probe`. */
export const AccountProbeResult = z.object({
  status: z.enum(['ok', 'failed']),
  reason: z.string().max(1000).optional(),
  /** `auth`: the provider refused the credential (re-login needed). */
  auth_failed: z.boolean().optional(),
  windows: z
    .array(
      z.object({
        name: z.string().max(100),
        utilization: z.number().min(0),
        resetsAt: z.string().max(64).optional(),
        status: z.string().max(64).optional(),
        windowMinutes: z.int().optional(),
      }),
    )
    .max(20),
});
export type AccountProbeResult = z.infer<typeof AccountProbeResult>;

/**
 * Master → node (VM-2208; nodes with `hello.capabilities.account_auth_check`): is a node login still accepted? The node
 * reads the login's credential file under its single-writer lock (busy → `unchecked`) and, while the file's access
 * token has not expired, asks the provider's free usage endpoint with it (no model call, no limits spent). It never
 * refreshes a token: an expired access token is `unchecked` (the CLI renews it at the next session). Answered by
 * `command.result` with an {@link AccountAuthCheckResult}; error `no_login` when the node holds no login of it.
 */
export const NodeAccountAuthCheckMessage = z.object({
  type: z.literal('account.auth_check'),
  request_id: z.string().min(1).max(64),
  account: z.object({ id: Ulid, name: z.string().min(1).max(200) }),
  provider: z.enum(['claude', 'codex']),
});
export type NodeAccountAuthCheckMessage = z.infer<typeof NodeAccountAuthCheckMessage>;

/**
 * The outcome of a login check (VM-2208): `ok` = the provider accepted the credential; `refused` = it refused it (re-login
 * needed); `unchecked` = nothing could tell (expired access token, busy login, provider unreachable, unexpected answer).
 */
export const AccountAuthCheckResult = z.object({
  status: z.enum(['ok', 'refused', 'unchecked']),
  reason: z.string().max(1000).optional(),
});
export type AccountAuthCheckResult = z.infer<typeof AccountAuthCheckResult>;

/** Node → master (protocol 8, task 281): the device login of an account ended. */
export const NodeAccountLoginDoneMessage = z.object({
  type: z.literal('account.login_done'),
  account_id: Ulid,
  ok: z.boolean(),
  error: z.string().max(1000).optional(),
});
export type NodeAccountLoginDoneMessage = z.infer<typeof NodeAccountLoginDoneMessage>;

/** Master → node (protocol 8, task 211): the node's tools with their installed versions and `current`. */
export const NodeToolsListMessage = z.object({ type: z.literal('tools.list'), request_id: z.string().min(1).max(64) });
export type NodeToolsListMessage = z.infer<typeof NodeToolsListMessage>;

/** Master → node (protocol 8): install (or re-activate) `version` — null = the registry's latest — and make it current. */
export const NodeToolsUpdateMessage = z.object({
  type: z.literal('tools.update'),
  request_id: z.string().min(1).max(64),
  name: ToolName,
  version: ToolVersion.nullable(),
  /** Versions projects pin (task 280): never removed by this update's cleanup. */
  keep: z.array(ToolVersion).max(500).optional(),
  /**
   * Run the format-drift check of the new version (task 217, SPEC §17.31; config `tools.conformance`): one cheap real
   * call with a node login of the provider, compared with the mock's output schema; the outcome is the result's
   * `conformance`. Absent (older masters) = no check.
   */
  conformance: z.boolean().optional(),
});
export type NodeToolsUpdateMessage = z.infer<typeof NodeToolsUpdateMessage>;

/** Master → node (protocol 8): make an installed version current again (null = the newest older one). */
export const NodeToolsRollbackMessage = z.object({
  type: z.literal('tools.rollback'),
  request_id: z.string().min(1).max(64),
  name: ToolName,
  version: InstalledToolVersion.nullable(),
});
export type NodeToolsRollbackMessage = z.infer<typeof NodeToolsRollbackMessage>;

/**
 * The installable part of an MCP server (task 257): `npx` → npm, `uvx`/`pip` → uv; the pinned version is required.
 * `binary` (task 291) adds the asset's arch map, checksums and archive member (see `McpInstall`).
 */
export const NodeMcpInstallSpec = z.object({
  name: z.string().min(1).max(200),
  command: z.string().max(4096).nullable(),
  install: z
    .object({
      kind: z.string().max(32),
      package: z.string().max(500).optional(),
      version: z.string().max(100).optional(),
      arch: z.record(z.string().max(16), z.string().max(40)).optional(),
      /** `{os}` values (task VM-2169). */
      os: z.record(z.string().max(16), z.string().max(40)).optional(),
      sha256: z.record(z.string().max(16), z.string().max(64)).optional(),
      checksums: z.string().max(500).optional(),
      member: z.string().max(200).optional(),
    })
    .nullable(),
});
export type NodeMcpInstallSpec = z.infer<typeof NodeMcpInstallSpec>;

/**
 * Master → node (protocol 9, task 257): install an MCP server's pinned version into `tools/mcp-<name>/<version>/`
 * (made current); answered by `command.result` `{tool, version, installed}`.
 */
export const NodeMcpInstallMessage = z.object({
  type: z.literal('mcp.install'),
  request_id: z.string().min(1).max(64),
  server: NodeMcpInstallSpec,
});
export type NodeMcpInstallMessage = z.infer<typeof NodeMcpInstallMessage>;

/** Master → node (protocol 6, task 137): start an MCP server the way runs do and list its tools. */
export const NodeMcpCheckMessage = z.object({
  type: z.literal('mcp.check'),
  request_id: z.string().min(1).max(64),
  server: z.object({
    name: z.string().min(1).max(200),
    transport: z.enum(['stdio', 'http', 'sse']),
    command: z.string().max(4096).nullable(),
    args: z.array(z.string().max(4096)).max(256),
    url: z.string().max(4096).nullable(),
    /** Resolved env (secrets only over a secure channel); `${VAR}` run-env references are left out. */
    env: z.record(EnvName, z.string().max(65_536)),
    headers: z.record(z.string().max(128), z.string().max(65_536)),
    /**
     * Install spec (task 257): a server installed on nodes is checked against its installed version (tools mounted,
     * on PATH); a node without that version reports the check failed. Older masters send none.
     */
    install: NodeMcpInstallSpec.shape.install.optional(),
    /**
     * The project of a project-only stdio server (VM-3083): it is checked in that project's run image. The result's
     * `project_image` says whether the node had it; older nodes ignore this field and report no `project_image`.
     */
    project: z
      .object({
        id: Ulid,
        slug: z.string().min(1).max(200),
        /**
         * The project's latest work run, on any node, used an image of the project's own (VM-3107): a session here that
         * ran on the plain image (an older checkout) does not make that the project's image. Older nodes ignore it.
         */
        own_image: z.literal(true).optional(),
      })
      .optional(),
  }),
});
export type NodeMcpCheckMessage = z.infer<typeof NodeMcpCheckMessage>;

/** Master → node (protocol 43, task VM-1058): the stdio form of "MCP for agents" (SPEC §17.44.6). */
export const MCP_SIDECAR_PROTOCOL = 43;

/** A stdio MCP server run as a memory-capped sidecar on the node, one per integration (`key`). */
export const NodeMcpSidecarSpec = z.object({
  key: z.string().min(1).max(64),
  name: z.string().min(1).max(200),
  command: z.string().min(1).max(4096),
  args: z.array(z.string().max(4096)).max(256),
  env: z.record(EnvName, z.string().max(65_536)),
  /** The integration's credential (secure channel only); in the process env, never in the container config. */
  secret_env: z.record(EnvName, z.string().max(65_536)),
  memory_mb: z.number().int().min(32).max(8192),
  idle_s: z.number().int().min(10).max(86_400),
});
export type NodeMcpSidecarSpec = z.infer<typeof NodeMcpSidecarSpec>;

/**
 * Master → node (protocol 43, task VM-1058): one JSON-RPC message for an integration's stdio MCP sidecar (started,
 * or replaced when its spec changed); answered by `command.result` `{answer}` (null for a notification).
 */
export const NodeMcpSidecarMessage = z.object({
  type: z.literal('mcp.sidecar'),
  request_id: z.string().min(1).max(64),
  sidecar: NodeMcpSidecarSpec,
  message: z.record(z.string(), z.unknown()),
  timeout_ms: z.number().int().min(1000).max(600_000),
});
export type NodeMcpSidecarMessage = z.infer<typeof NodeMcpSidecarMessage>;

/** Master → node (protocol 43, task VM-1058): stops an integration's sidecar; `command.result` `{stopped}`. */
export const NodeMcpSidecarStopMessage = z.object({
  type: z.literal('mcp.sidecar_stop'),
  request_id: z.string().min(1).max(64),
  key: z.string().min(1).max(64),
});
export type NodeMcpSidecarStopMessage = z.infer<typeof NodeMcpSidecarStopMessage>;

/** Master → node (protocol 6, task 183): what the run is doing right now (processes, ports, child containers). */
export const NodeRunMonitorMessage = z.object({
  type: z.literal('run.monitor'),
  request_id: z.string().min(1).max(64),
  run_id: Ulid,
});
export type NodeRunMonitorMessage = z.infer<typeof NodeRunMonitorMessage>;

/** Master → node (protocol 15, task 165): start (or return) a browser session of a project. */
export const NodeBrowserOpenMessage = z.object({
  type: z.literal('browser.open'),
  request_id: z.string().min(1).max(64),
  session: z.object({
    id: Ulid,
    project_id: Ulid,
    persistent: z.boolean(),
    memory_mb: z.int().min(256).max(16_384),
    idle_minutes: z
      .int()
      .min(1)
      .max(24 * 60),
  }),
});
export type NodeBrowserOpenMessage = z.infer<typeof NodeBrowserOpenMessage>;
/** Master → node (protocol 15): stop a browser session (result `{closed}`). */
export const NodeBrowserCloseMessage = z.object({
  type: z.literal('browser.close'),
  request_id: z.string().min(1).max(64),
  id: Ulid,
});
export type NodeBrowserCloseMessage = z.infer<typeof NodeBrowserCloseMessage>;
/** Master → node (protocol 15): the node's browser sessions (result `{sessions: NodeBrowserSession[]}`). */
export const NodeBrowserListMessage = z.object({
  type: z.literal('browser.list'),
  request_id: z.string().min(1).max(64),
});
export type NodeBrowserListMessage = z.infer<typeof NodeBrowserListMessage>;

// ── Runs (protocol 7, task 268) ───────────────────────────────────────────────

/** A repo of the run's workspace as the node clones it (no credentials: those come with the session secrets). */
/** Author and committer of commits a node makes (task VM-1337), checked like config `git.identity`. */
export const NodeGitIdentity = z.object({
  name: z.string().min(1).max(100).regex(GIT_IDENTITY_NAME),
  email: z.string().max(254).regex(GIT_IDENTITY_EMAIL),
});
export type NodeGitIdentity = z.infer<typeof NodeGitIdentity>;

export const RunStartRepo = z.object({
  name: z.string().min(1).max(200),
  role: z.enum(['workspace', 'code', 'reference']),
  remote: z.string().max(4096),
  path: z.string().max(1024),
  default_branch: z.string().max(255),
  merge_to: z.string().max(255),
  readonly: z.boolean(),
  push_allow: z.array(z.string().max(255)).max(100),
  push_deny: z.array(z.string().max(255)).max(100),
});
export type RunStartRepo = z.infer<typeof RunStartRepo>;

/** The node's automatic mounts matching a run or workspace terminal (task VM-135, VM-222), as sent to the node. */
export const StartNodeMounts = z
  .array(
    z.object({
      source: z.string().min(1).max(1000),
      target: z.string().min(1).max(1000),
      readonly: z.boolean(),
      required: z.boolean(),
    }),
  )
  .max(50);
/** The node's plain env vars matching a run or workspace terminal (task VM-135, VM-222): the lowest env layer. */
export const StartNodeEnv = z.record(z.string().max(128), z.string().max(4096));

/** Master → node (protocol 21, task 480): start a terminal (a TTY `exec` of a shell in a container; result `NodeTerminal`). */
export const NodeTerminalOpenMessage = z.object({
  type: z.literal('terminal.open'),
  request_id: z.string().min(1).max(64),
  terminal: z.object({
    id: Ulid,
    kind: TerminalKind,
    /** Kind `run`: the node finds the run's container. */
    run_id: Ulid.nullable(),
    /** Kind `container`: container name or id. */
    container: z.string().max(256).nullable(),
    user: z.string().max(64).nullable(),
    cols: z.int().min(10).max(500),
    rows: z.int().min(4).max(200),
    idle_minutes: z
      .int()
      .min(1)
      .max(24 * 60),
    /** Kind `container`: also containers VibeMachine does not manage (the master's `containers.allow_unmanaged`). */
    allow_unmanaged: z.boolean().optional(),
    /**
     * Kind `workspace` (task 481): the node checks the repos out on `branch` (git credentials via `secrets.request`
     * with the terminal id), starts a memory-capped run-image container on it and opens the shell there; commits on
     * `branch` are pushed when the terminal ends.
     */
    workspace: z
      .object({
        project_id: Ulid,
        project_slug: z.string().min(1).max(200),
        branch: z.string().min(1).max(255),
        repos: z.array(RunStartRepo).max(50),
        memory_mb: z.int().min(128).max(16_384),
        /**
         * The terminal's provider account (task 496): a node login (`node_login`) is locked and mounted while the
         * terminal is open; a vault-backed one reaches the shell through `secrets.request`.
         */
        account: z
          .object({
            id: z.string().min(1).max(64),
            name: z.string().min(1).max(64).optional(),
            provider: z.enum(PROVIDERS),
            node_login: z.boolean(),
          })
          .optional(),
        /**
         * The node's mounts and plain env of scope mode `terminal` (task VM-222): checked and bound like a run's (a
         * missing required source refuses the terminal); secret-backed node env comes with the session env. Older
         * masters send none.
         */
        node_mounts: StartNodeMounts.optional(),
        node_env: StartNodeEnv.optional(),
      })
      .optional(),
    /**
     * Network of a container the node starts for the terminal (a workspace terminal, a taken-over run's session shell;
     * task 491): the project's network policy like its runs. Absent: the project's own network (`full`), never the
     * default bridge shared with other projects.
     */
    network: z
      .object({
        policy: z.enum(['full', 'allowlist', 'none']),
        allow: z.array(z.string().max(255)).max(500),
        provider: z.enum(PROVIDERS),
      })
      .optional(),
    /**
     * Kind `run` (task 490): open the shell in a session container on the run's kept worktree (a run-image container
     * idling on the session dir, independent of the agent's container) — the master sets it while the run is taken
     * over, so the terminal survives the agent stopping and resumed turns. Without a kept session the node falls back
     * to the run's own container, and the other way round.
     */
    session: z.boolean().optional(),
  }),
});
export type NodeTerminalOpenMessage = z.infer<typeof NodeTerminalOpenMessage>;
/** Master → node (protocol 21): end a terminal (result `{closed}`). */
export const NodeTerminalCloseMessage = z.object({
  type: z.literal('terminal.close'),
  request_id: z.string().min(1).max(64),
  id: Ulid,
});
export type NodeTerminalCloseMessage = z.infer<typeof NodeTerminalCloseMessage>;
/** Master → node (protocol 21): the node's terminals (result `{terminals: NodeTerminal[], ended, kept}`; `kept`, VM-2274, additive:
 * terminals whose salvage failed, still open, `{id, project_id, pushed, errors}`). Each entry of `ended` and `kept` has a
 * `report` id and is answered again until a later list names it in `ack` (VM-2479); without `ack` (an older master) each is
 * answered once. An older node ignores `ack` and sends no `report`. */
export const NodeTerminalListMessage = z.object({
  type: z.literal('terminal.list'),
  request_id: z.string().min(1).max(64),
  ack: z.array(z.string().min(1).max(64)).max(1000).optional(),
});
export type NodeTerminalListMessage = z.infer<typeof NodeTerminalListMessage>;
/**
 * Master → node (task 497): the commands typed in a terminal's shell (bash appends each to the terminal's history file
 * as it runs); result `{lines: string[]}` (last 500). Nodes without it answer an unknown-message error.
 */
export const NodeTerminalHistoryMessage = z.object({
  type: z.literal('terminal.history'),
  request_id: z.string().min(1).max(64),
  id: Ulid,
});
export type NodeTerminalHistoryMessage = z.infer<typeof NodeTerminalHistoryMessage>;

/** An MCP server of a run (`run.start` `mcp_servers`, task 292). */
export const RunMcpServer = z.object({
  name: z.string().min(1).max(200),
  transport: z.enum(['stdio', 'http', 'sse']),
  command: z.string().max(4096).nullable(),
  args: z.array(z.string().max(4096)).max(256),
  url: z.string().max(4096).nullable(),
  env: z.record(EnvName, z.string().max(4096)),
  headers: z.record(z.string().max(128), z.string().max(4096)),
  tool_allowlist: z.array(z.string().max(200)).max(500),
});
export type RunMcpServer = z.infer<typeof RunMcpServer>;

/** What the node adds to a run's prompt from the checked-out worktree (`run.start` `context`, task 164). */
export const RunWorktreeContext = z.object({
  terms: z.array(z.string().min(1).max(64)).max(20),
  repo_map_tokens: z.int().min(0).max(50_000),
  code_search_tokens: z.int().min(0).max(50_000),
});
export type RunWorktreeContext = z.infer<typeof RunWorktreeContext>;

/** Token accounting of one worktree context provider (`run.status` `context`). */
export const RunWorktreeContextSection = z.object({
  name: z.enum(['repo_map', 'code_search']),
  tokens: z.int().min(0),
  items: z.int().min(0),
  truncated: z.boolean().optional(),
});
export type RunWorktreeContextSection = z.infer<typeof RunWorktreeContextSection>;

/**
 * Master → node: start the run's session (answered by `command.result` once the node accepted it; the session then
 * reports `run.status` and `run.exit`). Carries no secrets: the node fetches the session env (run token, account
 * credential, vault secrets) with `secrets.request`, which has its own channel rules (task 214).
 */
export const NodeRunStartMessage = z.object({
  type: z.literal('run.start'),
  request_id: z.string().min(1).max(64),
  run: z.object({
    id: Ulid,
    project_id: Ulid,
    project_slug: z.string().min(1).max(64),
    mode: z.enum(RUN_MODES),
    provider: z.enum(PROVIDERS),
    model: z.string().min(1).max(200),
    effort: z.string().min(1).max(32),
    as_root: z.boolean(),
    /**
     * Full machine access (decision 67, task VM-36): a host run's user gets passwordless sudo (a sudoers drop-in the
     * node writes for the run and removes when it ends; no NoNewPrivileges), a Docker run keeps Docker's default
     * capabilities (with `as_root`). Absent = off; the master only sends it to nodes with `runtime.allow_full_access`.
     */
    full_access: z.literal(true).optional(),
    /** `host` = a systemd unit instead of a container (task 467); absent from older masters = `docker`. */
    runtime: z.enum(['docker', 'host']).optional(),
    /**
     * The project's host setup script (config `host_setup`, task VM-33): a host run runs it first, once per node and
     * `sha256` (the node keeps the last good hash per project). Docker runs never get it; older masters send none.
     */
    host_setup: z.object({ script: z.string().max(20_000), sha256: z.string().regex(/^[0-9a-f]{64}$/) }).optional(),
    /**
     * The owner's root setup script (config `host_root_setup`, task VM-35): system steps a host run's node runs as root
     * first, once per node and `sha256` (whatever the run user). Docker runs never get it; older masters send none.
     */
    host_root_setup: z
      .object({ script: z.string().max(20_000), sha256: z.string().regex(/^[0-9a-f]{64}$/) })
      .optional(),
    prompt: z.string().max(200_000),
    /** The id of the message in `prompt`, as in `run.input` (task VM-3158); older nodes ignore it. */
    prompt_id: z.uuid().optional(),
    resume_session: z.string().max(200).nullable(),
    /**
     * A resumed interactive run (task 360): the master already stores its transcript up to this seq, so the node
     * continues numbering after it (its spool forgot the run when the previous session ended).
     */
    transcript_after: z.int().min(0).optional(),
    /**
     * Keep the session on a usage limit (VM-1677): a work run whose provider reports a limit after working at least
     * `after_s` seconds (or that is itself a resume) keeps its worktree and provider session like an idle session and
     * reports `run.exit` `limited` with `session_kept`; the master resumes it after the reset or on another account of
     * the provider. Older masters send none and older nodes ignore it (the run ends limited).
     */
    limit_keep: z.object({ after_s: z.int().min(0).max(86_400) }).optional(),
    /**
     * Resume on another account (VM-1677): the account (node login) whose CLI state holds `resume_session`. The node
     * copies the session's files (Claude: `projects/<cwd>/<id>.jsonl`; Codex: its rollout) into this run's account
     * before the resume, so no two accounts ever write one session dir (SPEC §17.30).
     */
    resume_from_account: z.object({ id: Ulid, name: z.string().min(1).max(200) }).optional(),
    /**
     * Shared session container (VM-2121): sessions with the same key run as processes in one worker container of the
     * node (the global controller's chats) instead of a container each. Older nodes ignore it (a container each); the
     * node falls back to a container of its own when the session does not fit the shared one (other mounts or network).
     */
    share_key: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
      .optional(),
    /**
     * A long-lived controller/chat session (protocol 16, task 359): stdin stays open across turns, user messages come
     * as `run.input`, and after `idle_minutes` without input the CLI is let go — outcome `idle`, the session dir and
     * worktree are kept for a resume (`resume_session`).
     */
    interactive: z
      .object({
        idle_minutes: z
          .int()
          .min(1)
          .max(7 * 24 * 60),
      })
      .optional(),
    /**
     * Workshop chats (SPEC §17.34, task 439): after every answered turn the node commits what changed in the workspace
     * repo, inside the run's container (`git add -A`, other repos excluded). Older nodes ignore it.
     */
    autocommit: z.boolean().optional(),
    /**
     * Author and committer of the session's commits and its autocommit (task VM-1337, the project's `git.identity`).
     * Older masters send none and older nodes ignore it: the node's default `VibeMachine agent
     * <agent@vibemachine.invalid>`.
     */
    git_identity: NodeGitIdentity.optional(),
    /**
     * Attachments of the message that starts or resumes the session (protocol 22, task 537): saved into the workspace
     * at their `path` before the CLI starts; images also go to the CLI as image input. Older nodes ignore them (the
     * master sends none to them).
     */
    attachments: z.array(NodeAttachment).max(ATTACHMENT_MAX_FILES).optional(),
    /**
     * The project has files (protocol 51, SPEC §17.46): the node fetches what it lacks over HTTP with its node token and
     * mounts them read-only at `/vibem/files` before the session starts. Absent = none.
     */
    project_files: RunProjectFiles.optional(),
    branch: z.string().min(1).max(255),
    /** Wall-clock limit; null = none (controller and chat sessions never time out, task VM-87). */
    max_run_minutes: z
      .int()
      .min(1)
      .max(24 * 60)
      .nullable(),
    /**
     * Time-left warning (task VM-169): this many minutes before the limit the node writes "N minutes left: …" into the
     * live session and records it in the transcript (`owner` event, action `time_left`, by `system`). Absent or null =
     * none. Older nodes ignore it.
     */
    warn_before_minutes: z.int().min(1).max(240).nullable().optional(),
    /**
     * Work runs (task VM-338): after a result with a background job still pending, stdin stays open at most this long
     * (`runs.background_hold_minutes`; 0 = no hold for jobs). Absent = the node's default (10). Older nodes ignore it.
     */
    background_hold_minutes: z.int().min(0).max(240).optional(),
    /**
     * Work runs (task VM-966): a session that does not exit this long after its final result (stdin closed, nothing
     * held) is stopped with its leftover background commands (`runs.leftover_grace_minutes`). Absent = the node's
     * default (5). Older nodes ignore it.
     */
    leftover_grace_minutes: z.int().min(1).max(240).optional(),
    resources: z.object({
      mem_limit_mb: z.int().min(64),
      cpus: z.number().positive(),
      pids: z.int().min(16),
      /** Hard quota of the container layer where the storage driver supports it (task 256); older masters send none. */
      disk_gb: z.number().positive().optional(),
      /**
       * The node's run pressure settings (task VM-134; absent = the defaults of task VM-130): swap on top of the memory
       * limit, `memory.high` share of the limit (100 = off), OOM score adjustment, CPU weight (Docker CpuShares).
       */
      swap_mb: z.int().min(0).optional(),
      memory_high_pct: z.int().min(50).max(100).optional(),
      oom_score_adj: z.int().min(0).max(1000).optional(),
      cpu_shares: z.int().min(2).max(1024).optional(),
      /**
       * The node setting `max_load_per_core` (VM-1048): the node's load shedding throttles its newest runs while the
       * 1-minute load stays above cores × this (0 = off). Absent = the default 1.5; older nodes ignore it.
       */
      max_load_per_core: z.number().min(0).max(100).optional(),
    }),
    /** Run image of this node's settings (`runtime.run_image`, task VM-134) instead of the node's own; absent = own. */
    image: z.string().min(1).max(255).optional(),
    /**
     * The master's own run image (its `VIBEM_RUN_IMAGE`, e.g. `vibemachine-run:prod-<sha>`, task VM-298): a Docker run
     * without `image` uses it when the node has it or can pull it from the registry (`<registry>/<namespace>/<name>:<tag>`
     * with the node-only `VIBEM_REGISTRY_AUTH`), else the node's own image with a warning. Absent = the node's own.
     */
    master_image: z.string().min(1).max(255).optional(),
    /** DNS servers and `host:ip` entries of run containers (node settings `runtime.dns`/`runtime.extra_hosts`). */
    dns: z.array(z.string().max(64)).max(5).optional(),
    extra_hosts: z.array(z.string().max(300)).max(50).optional(),
    /**
     * The node's automatic mounts matching this run (task VM-135): host `source` → `target`, `readonly` unless the
     * owner approved rw. The node re-checks each source (forbidden paths, its data dir) on the real path; a missing
     * `required` source fails the run before its container starts, a missing optional one is skipped. Older masters
     * send none.
     */
    node_mounts: StartNodeMounts.optional(),
    /**
     * Plain env vars of the node matching this run (task VM-135); the lowest env layer (the workspace, master and CLI
     * env win). Secret-backed ones come with `secrets.request`.
     */
    node_env: StartNodeEnv.optional(),
    network: z.object({
      policy: z.enum(['full', 'allowlist', 'none']),
      allow: z.array(z.string().max(255)).max(500),
    }),
    /**
     * Docker-in-run (task 97, config `docker_in_run`): the run gets a filtered Docker socket for sibling containers
     * (test stacks) that may use `mem_limit_mb` together; absent = no Docker access.
     */
    docker_in_run: z
      .object({
        mem_limit_mb: z.int().min(256),
        /**
         * The pids cap of each sibling container (task VM-860); absent = 1024. Raised for a run that reserved test
         * services needing more (GitLab CE: 4096).
         */
        max_pids: z.int().min(64).optional(),
      })
      .optional(),
    /**
     * Host devices passed into the run's container (task 519): exposed, connected devices of this node the run's task
     * requires (by label). `readonly` → read-only device node; `no-format` → read-write, the agent is told not to
     * format or partition it (best effort). Older masters send none.
     */
    devices: z
      .array(
        z.object({
          path: z
            .string()
            .regex(/^\/dev\/[A-Za-z0-9/_.-]+$/)
            .max(200),
          kind: DeviceKind,
          label: z.string().max(100),
          protect: DeviceProtect,
          /**
           * A GPU the master chose for the run (kind `gpu`, task VM-271): vendor and the vendor tool's index, for the
           * runtime's GPU passthrough (VM-190 part B). Older nodes ignore it.
           */
          gpu: z.object({ vendor: z.enum(GPU_VENDORS), index: z.int().min(0).nullable() }).optional(),
        }),
      )
      .max(20)
      .optional(),
    /** Node-local login (`accounts/<id>/`, mounted under a single-writer lease) or null (vault credential / none). */
    account: z
      .object({
        id: z.string().min(1).max(64),
        /** The login dir may be named by the account's name (`accounts/<name>/`) as well as its ULID. */
        name: z.string().min(1).max(64).optional(),
        node_login: z.boolean(),
      })
      .nullable(),
    repos: z.array(RunStartRepo).max(50),
    /** Tool versions pinned by the project (task 280): installed when missing, on the session PATH instead of current. */
    tools: z.record(z.string().max(64), z.string().max(100)).optional(),
    /**
     * Tools the run needs besides its provider CLI (task 288: config `tools.require` and the `tool` entries of
     * `tools.project` (VM-896) + those of its browser MCP
     * servers, e.g. `playwright`): installed (latest, made current) before the session starts unless present or pinned.
     */
    needs: z.array(z.string().max(64)).max(50).optional(),
    /** MCP servers of the run with a node install (task 257): installed when missing, on the session PATH. */
    mcp_installs: z.array(NodeMcpInstallSpec).max(100).optional(),
    /**
     * The MCP servers of the run (task 292): its mode's effective `mcp.<mode>` entries the provider can use. Env and
     * header values are literals, `${VAR}` run-env or `{{secret:NAME}}` references — never secret values; the node
     * resolves them against the session env and renders the provider's config (Claude `--mcp-config`, Codex `-c`).
     * Older masters send none (the run gets no MCP servers).
     */
    mcp_servers: z.array(RunMcpServer).max(100).optional(),
    /**
     * Skills of the run (protocol 18, task 145): its mode's effective `skills.<mode>` (project > global > built-in).
     * The node writes them into the session: Claude gets a session-only plugin (`--plugin-dir`), Codex
     * `$HOME/.agents/skills/<name>/`. Older masters send none.
     */
    skills: z.array(RunSkill).max(100).optional(),
    /**
     * Worktree context providers (task 164, SPEC §17.17): after checkout the node appends a repo map and `git grep`
     * hits for `terms` to `prompt`, each within its token budget (0 = off). Older masters send none.
     */
    context: RunWorktreeContext.optional(),
  }),
});
export type NodeRunStartMessage = z.infer<typeof NodeRunStartMessage>;

/** `script.run.checkout` (protocol 32, VM-255). */
export const ScriptCheckout = z.union([
  z.strictObject({ branch: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/) }),
  z.strictObject({ tag: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/) }),
  z.strictObject({ commits: z.record(z.string().min(1).max(200), z.string().regex(/^[0-9a-f]{7,64}$/)) }),
]);
export type ScriptCheckout = z.infer<typeof ScriptCheckout>;

/** `script.run.files` (protocol 52, VM-3142). */
export const ScriptFile = z.object({
  env: z.string().regex(/^VIBEM_BUILD_[A-Z0-9_]{1,64}$/),
  /** One path part: no directory, not `.` or `..`. */
  name: z.string().regex(/^(?!\.{1,2}$)[A-Za-z0-9._][A-Za-z0-9 ._()+,=@-]{0,199}$/),
  artifact_id: Ulid,
  size: z.int().min(0),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type ScriptFile = z.infer<typeof ScriptFile>;

/** Output a `script.run` result carries at most (the tail; task 356). */
export const SCRIPT_OUTPUT_MAX_BYTES = 64 * 1024;

/**
 * Master → node (protocol 17, task 356): run an automation's shell command in a fresh checkout of the project's repos
 * inside a run-image container (memory-capped, no provider credentials; nothing is pushed). The node fetches the git
 * credentials with `secrets.request` (`run_id` = the script id) like a run. Answered by `command.result` once the
 * command ended: `{exit_code, output, truncated, timed_out, oom, duration_ms}` (`output` = stdout+stderr tail).
 */
export const NodeScriptRunMessage = z.object({
  type: z.literal('script.run'),
  request_id: z.string().min(1).max(64),
  script: z.object({
    id: Ulid,
    project_id: Ulid,
    project_slug: z.string().min(1).max(64),
    command: z.string().min(1).max(4000),
    /** Session branch of the throwaway checkout (`vibem/script-<id>`). */
    branch: z.string().min(1).max(255),
    timeout_s: z
      .int()
      .min(1)
      .max(2 * 3600),
    resources: z.object({ mem_limit_mb: z.int().min(64), cpus: z.number().positive(), pids: z.int().min(16) }),
    repos: z.array(RunStartRepo).max(50),
    /**
     * A deployment's node deploy target (protocol 31, VM-231): the container gets the target's scoped Docker socket
     * as `/var/run/docker.sock` (`DOCKER_HOST`, `DOCKER_BUILDKIT=0`), the target's env and the project's tools (Nix
     * profiles: the docker CLI and compose from `docker-client`). A node without the target refuses the script.
     */
    deploy_target: z.string().min(1).max(64).optional(),
    /**
     * What to check out instead of the merge branch heads (protocol 32, VM-255): a branch or tag (every repo that has
     * it; the others stay at their merge branch, a warning in the output; none has it → the script fails), or commits
     * per repo name (each must exist: the node fetches an unknown one by id once, then fails naming repo and commit).
     */
    checkout: ScriptCheckout.optional(),
    /**
     * The project's tools in the container (protocol 40, VM-849: pipeline docker steps), as a deploy target gets them
     * (Nix profiles: the docker CLI and compose from `docker-client`), without any Docker socket of the node.
     */
    tools: z.boolean().optional(),
    /**
     * A checkout shared by several scripts (protocol 42, VM-1152: the steps of one pipeline run on this node): the
     * first script with the key checks out (`checkout`, `repos`) and the node keeps the workspace after it ends;
     * later scripts with the key run in the same directory, so files a step leaves are there for the next one (their
     * own `checkout` is ignored). Removed by `script.release`, else after {@link SHARED_SCRIPT_WORKSPACE_IDLE_MS}
     * without a script, and when the node restarts.
     */
    workspace_key: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,63}$/)
      .optional(),
    /**
     * Stored files the script gets (protocol 52, VM-3142: a pipeline's input builds): the node streams each with
     * `attachment.fetch` (`run_id` = the script id), checks its sha256 and mounts it read-only outside the checkout;
     * the variable `env` holds its path.
     */
    files: z.array(ScriptFile).max(10).optional(),
    /**
     * A file the script leaves in its checkout (protocol 52, VM-3148): once it exited with 0 the node uploads the one
     * file that matches `path` (relative to the checkout, `*` in the file name) with `POST /runs/<script id>/artifacts`,
     * before it answers. What goes wrong is `collect_error` of the result.
     */
    collect: z.object({ path: z.string().min(1).max(500) }).optional(),
  }),
});

/** First protocol whose `script.run` takes `files` (VM-3142) and `collect` (VM-3148). */
export const SCRIPT_FILES_PROTOCOL = 52;
/** First protocol whose `script.run` takes `tools` (VM-849). */
export const SCRIPT_TOOLS_PROTOCOL = 40;
/** First protocol with `script.run.workspace_key`, `script.release` and `script.stop` (VM-1152). */
export const SCRIPT_SHARED_PROTOCOL = 42;
/** A shared script workspace nobody used for this long is removed by the node (a master that never released it). */
export const SHARED_SCRIPT_WORKSPACE_IDLE_MS = 6 * 3600_000;

/**
 * Master → node (protocol 42, VM-1152): remove the shared script workspace `key` (`script.run.workspace_key`). A
 * script still running in it keeps it until it ends. Answered by `command.result` `{released}` (false = unknown key).
 */
export const NodeScriptReleaseMessage = z.object({
  type: z.literal('script.release'),
  request_id: z.string().min(1).max(64),
  key: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
});
export type NodeScriptReleaseMessage = z.infer<typeof NodeScriptReleaseMessage>;

/**
 * Master → node (protocol 42, VM-1152): stop the running script `id` (a cancelled pipeline step): its container gets
 * the stop signal and is killed after the node's grace period; the `script.run` then ends with `stopped: true`.
 * Answered by `command.result` `{stopped}` (false = no such script running).
 */
export const NodeScriptStopMessage = z.object({
  type: z.literal('script.stop'),
  request_id: z.string().min(1).max(64),
  id: Ulid,
});
export type NodeScriptStopMessage = z.infer<typeof NodeScriptStopMessage>;
export type NodeScriptRunMessage = z.infer<typeof NodeScriptRunMessage>;

/** `command.result.result` of a `script.run`. */
export const ScriptRunResult = z.object({
  exit_code: z.int().nullable(),
  output: z.string(),
  truncated: z.boolean(),
  timed_out: z.boolean(),
  oom: z.boolean(),
  duration_ms: z.int().min(0),
  /** The commit each repo was checked out at (deployments record it, task 160). */
  commits: z.record(z.string(), z.string()).optional(),
  /** Ended by `script.stop` (protocol 42, VM-1152). */
  stopped: z.boolean().optional(),
  /** Why the file of `collect` was not stored (protocol 52, VM-3148). */
  collect_error: z.string().optional(),
});
export type ScriptRunResult = z.infer<typeof ScriptRunResult>;

/** Master → node: stop the run's session (SIGINT, then kill after the grace period); answered by `command.result`. */
export const NodeRunStopMessage = z.object({
  type: z.literal('run.stop'),
  request_id: z.string().min(1).max(64),
  run_id: Ulid,
  reason: z.string().max(500),
  /** Kill at once instead of interrupt + grace period (protocol 12, task 184). */
  kill: z.boolean().optional(),
  /**
   * Takeover (protocol 19, task 81): interrupt the session but keep it — the node reports `run.exit` outcome `idle`
   * and keeps its session dir, so the provider session resumes interactively in the same worktree.
   */
  keep: z.boolean().optional(),
  /**
   * The master had already given the run up and withdrew its git tokens (VM-2283): the node keeps the session dir and
   * saves the work like a lost run's, with fresh credentials. Older nodes drop the field.
   */
  salvage: z.boolean().optional(),
});
export type NodeRunStopMessage = z.infer<typeof NodeRunStopMessage>;

/**
 * Master → node (protocol 12, task 184): manual control of a running run — pause/resume, kill a process (group), stop
 * a child container, live CPU/memory limits, time limit. Answered by `command.result` (`result`: the node's new
 * control state for the run).
 */
export const NodeRunControlMessage = z.object({
  type: z.literal('run.control'),
  request_id: z.string().min(1).max(64),
  run_id: Ulid,
  control: RunControlAction,
});
export type NodeRunControlMessage = z.infer<typeof NodeRunControlMessage>;

/** First protocol with `run.push` (push on demand, task VM-154). */
export const RUN_PUSH_PROTOCOL = 28;

/**
 * Master → node (protocol 28, task VM-154): push the run's own branch of every writable code repo of its session to
 * the remote now, with the node's push credentials (they never enter the run container). The node freezes the run
 * container while it imports the branch from the session repo, pushes from its mirror without force and answers with
 * `command.result` (`result`: `{ repos: RunPushRepoResult[] }`).
 */
export const NodeRunPushMessage = z.object({
  type: z.literal('run.push'),
  request_id: z.string().min(1).max(64),
  run_id: Ulid,
});
export type NodeRunPushMessage = z.infer<typeof NodeRunPushMessage>;

/** First protocol with `run.git_status` (the run branch's local commits while it runs, task VM-944). */
export const RUN_GIT_STATUS_PROTOCOL = 39;

/**
 * Master → node (protocol 39, task VM-944): the run's own branch of every writable code repo of its session — commits
 * since the session base, the newest one. The session repos are untrusted (task 220): the node freezes the run
 * container while it imports the branch into the node-owned staging repo (as for `run.push`), then thaws it; it
 * answers from a cache when asked again within a few seconds. `command.result` (`result`: `{ repos:
 * RunGitStatusRepo[] }`).
 */
export const NodeRunGitStatusMessage = z.object({
  type: z.literal('run.git_status'),
  request_id: z.string().min(1).max(64),
  run_id: Ulid,
});
export type NodeRunGitStatusMessage = z.infer<typeof NodeRunGitStatusMessage>;

/** Master → node (protocol 13, task 167): a read-only file browser request, answered by `command.result`. */
export const NodeFilesMessage = z.object({
  type: z.literal('files'),
  request_id: z.string().min(1).max(64),
  request: FilesRequest,
});
export type NodeFilesMessage = z.infer<typeof NodeFilesMessage>;

/**
 * Master → node (protocol 14, task 333): merge `head` into `base` of a repo without a merging provider (a generic
 * remote with a vault credential, SPEC §17.33; SSH remotes merge on the master since VM-963) in a throwaway repo on the node and push `base`; answered by `command.result` with a `MergeBranchResult`.
 * `credentials` = the remote's credential (only sent over a secure channel, like session secrets); error codes
 * `invalid`, `failed`.
 */
export const NodeGitMergeMessage = z.object({
  type: z.literal('git.merge'),
  request_id: z.string().min(1).max(64),
  project_slug: z.string().min(1).max(64),
  repo: RunStartRepo,
  head: z.string().min(1).max(255),
  base: z.string().min(1).max(255),
  title: z.string().max(500),
  delete_head: z.boolean(),
  /** Protocol 48 (VM-1995). Older nodes would silently merge the branch tip instead. */
  sha: z
    .string()
    .regex(/^[0-9a-f]{7,64}$/)
    .optional(),
  credentials: z.object({ username: z.string().max(255), password: z.string().max(65536) }).nullable(),
  /** Author and committer of the merge commit (task VM-1337); older nodes ignore it and use their default. */
  git_identity: NodeGitIdentity.optional(),
  // No `ssh` any more (task VM-963): SSH remotes merge on the master, the deploy key never reaches a node. An older
  // master's `ssh` field is stripped by the schema.
});
export type NodeGitMergeMessage = z.infer<typeof NodeGitMergeMessage>;

/** Master → node (protocol 12, task 316): a steer message into the running session; `by` names who sent it. */
export const NodeRunSteerMessage = z.object({
  type: z.literal('run.steer'),
  request_id: z.string().min(1).max(64),
  run_id: Ulid,
  /** The owner's text (≤ 4000) plus the note about attachments (task 537). */
  text: z.string().min(1).max(8000),
  by: z.string().max(200),
  /** Protocol 22 (task 537): saved into the workspace; images go to the CLI as image content. */
  attachments: z.array(NodeAttachment).max(ATTACHMENT_MAX_FILES).optional(),
});
export type NodeRunSteerMessage = z.infer<typeof NodeRunSteerMessage>;

/** Master → node (protocol 16, task 359): a user message into an interactive session (result `{delivered}`). */
export const NodeRunInputMessage = z.object({
  type: z.literal('run.input'),
  request_id: z.string().min(1).max(64),
  run_id: Ulid,
  text: z.string().min(1).max(100_000),
  /** Protocol 22 (task 537): saved into the workspace; images go to the CLI as image content. */
  attachments: z.array(NodeAttachment).max(ATTACHMENT_MAX_FILES).optional(),
  /**
   * The message's own id (task VM-3158, a UUID): the session gets it once, also when the master sends it again, and
   * reports it (`input_read`). Older nodes ignore it.
   */
  message_id: z.uuid().optional(),
});
export type NodeRunInputMessage = z.infer<typeof NodeRunInputMessage>;

/** Node → master: the run's container is up (`running`). */
export const NodeRunStatusMessage = z.object({
  type: z.literal('run.status'),
  run_id: Ulid,
  status: z.literal('running'),
  at: Timestamp,
  image: z.string().max(500).nullable(),
  /** Image id/digest of `image` (task 156; optional for older nodes). */
  image_digest: z.string().max(200).nullable().optional(),
  /** Provider CLI version and where it came from (task 156). */
  cli_version: z.string().max(100).nullable().optional(),
  cli_source: z.enum(['tools', 'image']).nullable().optional(),
  /** Hash of the node's vibem CLI bundle on the session PATH; null = the image's own `vibem` (task 302). */
  vibem_cli: z.string().max(100).nullable().optional(),
  /**
   * What the host runtime could not enforce for this run (VM-2167: macOS has no cgroups, NoNewPrivileges or mount
   * namespace); absent = everything enforced (Docker, systemd) or an older node.
   */
  isolation_gaps: z.array(z.string().max(300)).max(20).optional(),
  /** What the worktree context providers added to the prompt (task 164); none when the master asked for nothing. */
  context: z.array(RunWorktreeContextSection).max(10).optional(),
});
export type NodeRunStatusMessage = z.infer<typeof NodeRunStatusMessage>;

/** One repo fetched before a session (task VM-772); `before` null = first clone on this node. */
export const RepoFetch = z.object({
  repo: z.string().max(64),
  branch: z.string().max(200),
  before: z.string().max(64).nullable(),
  after: z.string().max(64).nullable(),
  /** Commits `after` has that `before` had not; null when unknown (first clone, history rewritten). */
  new_commits: z.int().min(0).nullable(),
});
export type RepoFetch = z.infer<typeof RepoFetch>;

/**
 * Node → master (protocol 24, task VM-54): a step of the run's system log — secrets, workspace, tools, image, container,
 * session, push — with the step's output (stderr tail, redacted on the node). Sent only to masters on protocol ≥ 24.
 */
export const NodeRunStepMessage = z.object({
  type: z.literal('run.step'),
  run_id: Ulid,
  step: RunLogStep,
  state: RunLogState,
  at: Timestamp,
  duration_ms: z.int().min(0).nullable().optional(),
  detail: z.string().max(500).nullable().optional(),
  output: z.string().max(RUN_LOG_OUTPUT_MAX).nullable().optional(),
  /**
   * The owner's root setup script ran on the node for this run (task VM-35): which version and how it ended. The
   * master audits it as `run.root_setup`. Absent when nothing ran as root (already done on this node, or none).
   */
  root_setup: z
    .object({ sha256: z.string().regex(/^[0-9a-f]{64}$/), ok: z.boolean(), exit_code: z.int().nullable() })
    .optional(),
  /**
   * On the `workspace` step (task VM-772): what fetching the session's other repos (a workshop's attached repos, code
   * and reference repos) brought — the tracked branch's head before and after and the new commits. The master
   * publishes it as `run.repos_fetched`. Older masters drop the field.
   */
  fetched: z.array(RepoFetch).max(50).optional(),
  /**
   * On the `placement` step (task VM-3074): the run's node mounts the node left out, with the reason ([] = none). The
   * master marks them in the run's stamps. Older masters drop the field.
   */
  mounts_skipped: z
    .array(z.object({ source: z.string().max(1000), target: z.string().max(1000), problem: z.string().max(500) }))
    .max(100)
    .optional(),
});
export type NodeRunStepMessage = z.infer<typeof NodeRunStepMessage>;
/** First protocol with `run.step`. */
export const RUN_STEP_PROTOCOL = 24;

/** First protocol with `run.salvaged` (salvage of a lost run's work, task VM-155). */
export const RUN_SALVAGE_PROTOCOL = 28;

/** Where a node saves a run branch that the agent rewrote after it was pushed: pushes are never forced (VM-2283). */
export const salvageBranch = (branch: string) => `${branch}-salvaged`;

/** Where a node saves commits a run made outside its run branch (VM-2422); `sha` = their newest commit. */
export const strayBranch = (branch: string, sha: string) => `${salvageBranch(branch)}-${sha.slice(0, 8)}`;
/** Whether a branch is one of {@link strayBranch}. */
export const isStrayBranch = (name: string) => /-salvaged-[0-9a-f]{8}$/.test(name);

/**
 * Node → master (protocol 28, task VM-155): a restarted node saved the work of a run that died with its previous
 * process — uncommitted changes committed as `WIP from lost run <id>`, the run branch pushed with fresh git credentials
 * (`secrets.request` on the lost run) — and removed its session dir. Per repo: the branch and the run's commits on it.
 * Sent when something was pushed, and with `kept` when the uncommitted work could not be committed (VM-2256): `errors`
 * says why, `pushed` may be empty, and the node keeps the session dir and tries again. A run that ended with
 * `run.exit.work_kept` (VM-2283) is reported the same way once its work is pushed, also when nothing was left to push.
 */
export const NodeRunSalvagedMessage = z.object({
  type: z.literal('run.salvaged'),
  run_id: Ulid,
  at: Timestamp,
  pushed: z
    .array(
      z.object({
        repo: z.string().max(200),
        branch: z.string().max(300),
        commits: z.array(z.object({ sha: z.string().max(64), message: z.string().max(1000) })).max(500),
      }),
    )
    .max(100),
  errors: z.array(z.string().max(2000)).max(100),
  /** The session dir with uncommitted work stays on the node for another try (VM-2256). Older masters drop the field. */
  kept: z.boolean().optional(),
});
export type NodeRunSalvagedMessage = z.infer<typeof NodeRunSalvagedMessage>;

/**
 * Protocol 25 (task VM-87): `run.start.max_run_minutes` may be null (no wall-clock limit). An older node gets the
 * longest limit it accepts instead.
 */
export const NO_TIME_LIMIT_PROTOCOL = 25;
/**
 * Protocol 26 (task VM-150): `run.start.attachments` may also carry a task's files under `attachments/task-<KEY>/`.
 * An older node's schema refuses those paths, so it gets the message attachments only (the prompt names
 * `vibem task files <KEY>` instead).
 */
export const TASK_ATTACHMENTS_PROTOCOL = 26;
/** The longest `max_run_minutes` a protocol-24 node accepts. */
export const LEGACY_MAX_RUN_MINUTES = 24 * 60;

/** Node → master: the session ended; `outcome` is the node's reading of exit code + the adapter's events. */
export const NodeRunExitMessage = z.object({
  type: z.literal('run.exit'),
  run_id: Ulid,
  /** `idle` (protocol 16): an interactive session let go after its idle time; resumable. */
  outcome: z.enum(['succeeded', 'failed', 'stopped', 'limited', 'idle']),
  reason: z.string().max(2000),
  exit_code: z.int().nullable(),
  oom: z.boolean(),
  killed: z.boolean(),
  at: Timestamp,
  /** Repo name → the run branch the node pushed (task 269). */
  branches: z.record(z.string().max(200), z.string().max(255)).optional(),
  /** The run's commits since the session base, per repo (newest first). */
  commits: z
    .array(z.object({ repo: z.string().max(200), sha: z.string().max(64), message: z.string().max(1000) }))
    .max(2000)
    .optional(),
  /** Paths the run branch changes since the session base, per pushed repo (≤ 2000 each; lane warnings, task 475). */
  changed_paths: z.record(z.string().max(200), z.array(z.string().max(1000)).max(2000)).optional(),
  /** Post-run git problems (push refused, …); the outcome is still the agent's. */
  git_errors: z.array(z.string().max(2000)).max(50).optional(),
  /** The provider CLI could not be installed on first use (task 259): the master raises an inbox item. */
  tool_failure: z.object({ tool: z.string().max(64), error: z.string().max(2000) }).optional(),
  /**
   * The run's peak memory in MB (task VM-441): cgroup `memory.peak` where the node can read it, else the highest
   * sample; null = not measured. Absent from older nodes.
   */
  peak_memory_mb: z.number().nonnegative().nullable().optional(),
  /** The memory limit the run had (MB). */
  limit_mb: z.number().positive().nullable().optional(),
  /**
   * Processes/threads (task VM-758): the run's peak (cgroup `pids.peak`, else the highest sample; null = not
   * measured), its pids limit and how often the limit refused a new process or thread. Absent from older nodes.
   */
  pids_peak: z.int().nonnegative().nullable().optional(),
  pids_limit: z.int().positive().nullable().optional(),
  pids_refused: z.int().nonnegative().optional(),
  /**
   * With outcome `limited` (VM-1677, `limit_keep`): the node kept the worktree and the provider session; the master
   * resumes it (`resume_session`) instead of ending the run. Absent from older nodes.
   */
  session_kept: z.literal(true).optional(),
  /**
   * Work of the run is not pushed yet (VM-2283): the node kept its session dir, asks for fresh git credentials and
   * reports `run.salvaged`. Older masters drop the field and refuse the credentials.
   */
  work_kept: z.literal(true).optional(),
  /**
   * A resume failed before its agent started (VM-2477), `reason` says why: the node kept the session as it was, still
   * asleep (`idle`, a work run kept on a limit `limited` + `session_kept`). Absent from older nodes.
   */
  resume_failed: z.literal(true).optional(),
});
export type NodeRunExitMessage = z.infer<typeof NodeRunExitMessage>;

/** Node → master: the outcome of a node command (`accounts.wipe`: `{removed: [ids], busy: [ids]}`). */
export const NodeCommandResultMessage = z.object({
  type: z.literal('command.result'),
  request_id: z.string().min(1).max(64),
  ok: z.boolean(),
  result: z.record(z.string(), z.unknown()).optional(),
  error: z.object({ code: z.string().max(32), message: z.string().max(2000) }).optional(),
});
export type NodeCommandResultMessage = z.infer<typeof NodeCommandResultMessage>;

// ── Tunnel (task 158) ─────────────────────────────────────────────────────────

/** Unacknowledged bytes a sender may have in flight per stream. */
export const TUNNEL_WINDOW = 256 * 1024;
/** Largest raw chunk per `tunnel.data` (base64 adds a third). */
export const TUNNEL_CHUNK = 48 * 1024;
/** Concurrent tunnel streams per node connection. */
export const TUNNEL_MAX_STREAMS = 64;
/** Largest WebSocket message relayed through the tunnel. */
export const TUNNEL_WS_MAX_MESSAGE = 1024 * 1024;

const StreamId = z.string().min(1).max(64);
const HeaderList = z.array(z.tuple([z.string().max(256), z.string().max(8192)])).max(200);

/** Master → node: open a stream to `port` inside the run's session (`http` request or `ws` upgrade). */
export const TunnelOpenMessage = z.object({
  type: z.literal('tunnel.open'),
  stream_id: StreamId,
  /** The run, or a browser session as `browser-<id>` (protocol 15, task 165). */
  run_id: z.union([Ulid, z.string().regex(/^browser-[0-9A-HJKMNP-TV-Z]{26}$/)]),
  port: z.int().min(1).max(65_535),
  kind: z.enum(['http', 'ws']),
  method: z.string().regex(/^[A-Z]{1,16}$/),
  /** Path + query on the target (starts with `/`). */
  path: z.string().startsWith('/').max(8192),
  headers: HeaderList,
});
export type TunnelOpenMessage = z.infer<typeof TunnelOpenMessage>;

/**
 * Master → node (protocol 10, task 258): follow a container's log (`docker logs -f`) as a tunnel stream. The node
 * answers `tunnel.response {status: 200}` (or `tunnel.error` with `not_found` / `forbidden` / `unsupported`), then
 * relays the decoded stdout+stderr as `tunnel.data` under the tunnel's credit window and sends `tunnel.end` when the
 * container stops. The master closes it with `tunnel.error {code: aborted}`.
 */
export const LogsOpenMessage = z.object({
  type: z.literal('logs.open'),
  stream_id: StreamId,
  /** Container id (resolved by the master from the inventory) or name. */
  container: z.string().min(1).max(256),
  /** Last lines before following (Docker's `tail`). */
  tail: z.int().min(0).max(5000),
  allow_unmanaged: z.boolean().optional(),
  /**
   * `node` (protocol 36, task VM-470, only to nodes with the `node_log` capability): follow the node agent's own log
   * instead of a container (`container` is ignored); the stream carries NDJSON `NodeLogLine`s, the last `tail` of its
   * buffer first.
   */
  source: z.enum(['container', 'node']).optional(),
});
export type LogsOpenMessage = z.infer<typeof LogsOpenMessage>;

/**
 * Master → node (protocol 21, task 480): attach to a terminal as a stream. The node answers `tunnel.response` 200,
 * sends the scrollback and then the live output as `tunnel.data` (credit window like HTTP bodies); the master sends
 * `tunnel.data` with `binary` true = input bytes, `binary` false = a JSON control frame `{"cols":n,"rows":n}`.
 * `tunnel.end`/`tunnel.error` from the master detach (the terminal lives on); the node ends the stream when the
 * terminal ends.
 */
export const TerminalAttachMessage = z.object({
  type: z.literal('terminal.attach'),
  stream_id: StreamId,
  id: Ulid,
});
export type TerminalAttachMessage = z.infer<typeof TerminalAttachMessage>;

/** Node → master: the target answered (`status` 101 = WebSocket open). */
export const TunnelResponseMessage = z.object({
  type: z.literal('tunnel.response'),
  stream_id: StreamId,
  status: z.int().min(100).max(599),
  headers: HeaderList,
});
export type TunnelResponseMessage = z.infer<typeof TunnelResponseMessage>;

/** Both directions: body bytes / one WebSocket message (`binary` false = text frame). */
export const TunnelDataMessage = z.object({
  type: z.literal('tunnel.data'),
  stream_id: StreamId,
  /** base64 */
  data: z.string().max(Math.ceil(TUNNEL_WS_MAX_MESSAGE / 3) * 4 + 4),
  binary: z.boolean().optional(),
});
export type TunnelDataMessage = z.infer<typeof TunnelDataMessage>;

/** Both directions: the sender's side is complete (request/response body ended, WebSocket closed). */
export const TunnelEndMessage = z.object({
  type: z.literal('tunnel.end'),
  stream_id: StreamId,
  code: z.int().min(1000).max(4999).optional(),
});
export type TunnelEndMessage = z.infer<typeof TunnelEndMessage>;

/** Both directions: the receiver consumed `bytes` more of the stream (flow-control credit). */
export const TunnelAckMessage = z.object({
  type: z.literal('tunnel.ack'),
  stream_id: StreamId,
  bytes: z
    .int()
    .min(1)
    .max(TUNNEL_WINDOW * 4),
});
export type TunnelAckMessage = z.infer<typeof TunnelAckMessage>;

/** Both directions: the stream failed or was aborted (`code`: `refused`, `not_found`, `limit`, `aborted`, …). */
export const TunnelErrorMessage = z.object({
  type: z.literal('tunnel.error'),
  stream_id: StreamId,
  code: z.string().max(32),
  message: z.string().max(2000),
});
export type TunnelErrorMessage = z.infer<typeof TunnelErrorMessage>;

/**
 * Master-down watchdog (protocol 27, task VM-144, SPEC §17.37): the master sends each node the push channels it may
 * use on its own (`watchdog.config`, after `welcome` and whenever the settings change); when the node channel stays
 * down for `after_s`, the node pushes directly and queues the outage, and after the next `welcome` it reports the
 * queue (`watchdog.events`), which the master turns into a health item and acknowledges (`watchdog.ack`).
 */
export const WATCHDOG_PROTOCOL = 27;

export const WatchdogChannels = z.object({
  ntfy: z
    .object({ server: z.string().max(500), topic: z.string().max(64), token: z.string().max(500).nullable() })
    .nullable(),
  telegram: z.object({ token: z.string().max(200), chat_id: z.string().max(32) }).nullable(),
  webpush: z
    .object({
      vapid: z.object({ publicKey: z.string().max(200), privateKey: z.string().max(200) }),
      subject: z.string().max(200),
      subscriptions: z
        .array(z.object({ endpoint: z.string().max(2000), p256dh: z.string().max(200), auth: z.string().max(100) }))
        .max(100),
    })
    .nullable(),
});
export type WatchdogChannels = z.infer<typeof WatchdogChannels>;

/**
 * One notification target a node pushes to by name (task VM-1354): the built-in `ntfy` / `telegram` channels and the
 * enabled notify integrations the owner added (e.g. a second ntfy server `ntfy-phone`) that `notifications.channels`
 * names, with their credentials. The node reports a delivery under `name`. Providers a node cannot push to itself
 * (Discord, Slack, Matrix, email, webhooks) are not handed out.
 */
export const WatchdogTarget = z.discriminatedUnion('provider', [
  z.object({
    name: z.string().min(1).max(64),
    provider: z.literal('ntfy'),
    server: z.string().max(500),
    topic: z.string().max(64),
    /** The full `Authorization` header (Bearer token or Basic login); null = anonymous. */
    authorization: z.string().max(1000).nullable(),
  }),
  z.object({
    name: z.string().min(1).max(64),
    provider: z.literal('telegram'),
    token: z.string().max(200),
    chat_id: z.string().max(64),
  }),
]);
export type WatchdogTarget = z.infer<typeof WatchdogTarget>;

export const NodeWatchdogConfigMessage = z.object({
  type: z.literal('watchdog.config'),
  enabled: z.boolean(),
  /** How long the node channel must stay down before the node alerts. */
  after_s: z.int().min(10).max(86_400),
  /** Where the owner opens VibeMachine (links in the alert); null = none. */
  ui_url: z.string().max(500).nullable(),
  channels: WatchdogChannels,
  /**
   * ntfy / Telegram targets by name (VM-1354). A node that reads it pushes to exactly these and ignores
   * `channels.ntfy` / `channels.telegram`, which stay filled for nodes before it; absent = a master before VM-1354.
   */
  integrations: z.array(WatchdogTarget).max(20).optional(),
  /** Why credentials were left out (a plain-text channel to the master); null = all configured channels are here. */
  withheld: z.string().max(300).nullable(),
});
export type NodeWatchdogConfigMessage = z.infer<typeof NodeWatchdogConfigMessage>;

/**
 * The node's configured mount sources (task VM-226, protocol ≥ 32): sent after `welcome` and whenever the node's mounts
 * change; the node then reports their presence in every heartbeat (`mount_sources`). An empty list stops the reports.
 */
export const NodeMountsWatchMessage = z.object({
  type: z.literal('mounts.watch'),
  sources: z.array(z.string().min(1).max(1000)).max(100),
});
export type NodeMountsWatchMessage = z.infer<typeof NodeMountsWatchMessage>;

/** Targets one alert can go out on: the `integrations` of {@link NodeWatchdogConfigMessage} and Web Push. */
const WATCHDOG_CHANNELS_MAX = 21;
const WatchdogChannelName = z.string().max(64);
/** What `pushed` of a master before VM-2956 takes; one report over it was lost there without a word. */
const WATCHDOG_PUSHED_LIMITS = { names: 10, length: 20 };

export const WatchdogEvent = z.object({
  id: z.string().min(1).max(64),
  kind: z.literal('master_unreachable'),
  /** When the node channel went down (or the node started without reaching the master). */
  started_at: Timestamp,
  /** When the watchdog alerted (`started_at + after_s`). */
  detected_at: Timestamp,
  /** When the node reached the master again; null while the outage lasts. */
  ended_at: Timestamp.nullable(),
  /** The last connection error the node saw. */
  reason: z.string().max(300),
  /**
   * Channels the direct alert went out on (`local` = only the node's own alert log). Shortened by a node since VM-2956
   * to what every master takes; nodes before it send all names here.
   */
  pushed: z.array(WatchdogChannelName).max(WATCHDOG_CHANNELS_MAX),
  /** All of them in full, where `pushed` had to be shortened (VM-2956; older masters ignore it). */
  channels: z.array(WatchdogChannelName).max(WATCHDOG_CHANNELS_MAX).optional(),
  errors: z.array(z.string().max(300)).max(10),
});
export type WatchdogEvent = z.infer<typeof WatchdogEvent>;

/** An outage as a node reports it to a master of any version: {@link WatchdogEvent.pushed} within the old limits. */
export function watchdogReport(event: WatchdogEvent): WatchdogEvent {
  const { names, length } = WATCHDOG_PUSHED_LIMITS;
  const all = event.channels ?? event.pushed;
  if (all.length <= names && all.every((n) => n.length <= length)) return event;
  return { ...event, pushed: all.slice(0, names).map((n) => n.slice(0, length)), channels: all };
}

/** The channels an outage was announced on; empty when only the node's own log has it. */
export const watchdogChannels = (event: WatchdogEvent): string[] =>
  (event.channels ?? event.pushed).filter((c) => c !== 'local');

export const NodeWatchdogEventsMessage = z.object({
  type: z.literal('watchdog.events'),
  events: z.array(WatchdogEvent).min(1).max(100),
});
export type NodeWatchdogEventsMessage = z.infer<typeof NodeWatchdogEventsMessage>;

/** The master stored these watchdog events (the node drops them from its queue). */
export const NodeWatchdogAckMessage = z.object({
  type: z.literal('watchdog.ack'),
  ids: z.array(z.string().min(1).max(64)).max(100),
});

// ── Attachment streams (protocol 49, task VM-2106) ────────────────────────────

/** Protocol 49: `NodeAttachment` without `data` (a large file) and the `attachment.*` stream messages. */
export const ATTACHMENT_STREAM_PROTOCOL = 49;
/** Largest raw chunk per `attachment.chunk` (base64 adds a third). */
export const ATTACHMENT_CHUNK_BYTES = 256 * 1024;
/** Chunks the master may have in flight (sent, not acknowledged) per stream. */
export const ATTACHMENT_STREAM_WINDOW = 4;

/**
 * Node → master: stream the content of `artifact_id` (an attachment of `run_id`'s messages or a file of one of its
 * tasks) for saving into the run's workspace. The master answers with `attachment.chunk`s (each acknowledged with
 * `attachment.ack` once written) and one `attachment.end`.
 */
export const NodeAttachmentFetchMessage = z.object({
  type: z.literal('attachment.fetch'),
  request_id: z.string().min(1).max(64),
  run_id: Ulid,
  artifact_id: Ulid,
});
export type NodeAttachmentFetchMessage = z.infer<typeof NodeAttachmentFetchMessage>;

/** Node → master: chunk `seq` of the stream is written; the master may send the next one. */
export const NodeAttachmentAckMessage = z.object({
  type: z.literal('attachment.ack'),
  request_id: z.string().min(1).max(64),
  seq: z.int().min(0),
});
export type NodeAttachmentAckMessage = z.infer<typeof NodeAttachmentAckMessage>;

/** Master → node: chunk `seq` (from 0) of an `attachment.fetch` stream, base64. */
export const NodeAttachmentChunkMessage = z.object({
  type: z.literal('attachment.chunk'),
  request_id: z.string().min(1).max(64),
  seq: z.int().min(0),
  data: z
    .string()
    .min(1)
    .max(Math.ceil(ATTACHMENT_CHUNK_BYTES / 3) * 4 + 4),
});
export type NodeAttachmentChunkMessage = z.infer<typeof NodeAttachmentChunkMessage>;

/** Master → node: the stream ended — all `size` bytes were sent (`ok`), or why not (`not_found`, `forbidden`, …). */
export const NodeAttachmentEndMessage = z.object({
  type: z.literal('attachment.end'),
  request_id: z.string().min(1).max(64),
  ok: z.boolean(),
  size: z.int().min(0).optional(),
  error: z.object({ code: z.string().max(32), message: z.string().max(2000) }).optional(),
});
export type NodeAttachmentEndMessage = z.infer<typeof NodeAttachmentEndMessage>;

/** Node → master. Unknown types are rejected (close `badMessage`). */
export const NodeToMasterMessage = z.discriminatedUnion('type', [
  NodeHelloMessage,
  NodeHeartbeatMessage,
  NodeRunEventMessage,
  NodeInventoryMessage,
  NodeDockerResultMessage,
  NodeSecretsRequestMessage,
  NodeCommandResultMessage,
  NodeCommandProgressMessage,
  NodeRunStatusMessage,
  NodeRunExitMessage,
  NodeRunStepMessage,
  NodeRunSalvagedMessage,
  NodeAccountLoginDoneMessage,
  NodeWatchdogEventsMessage,
  NodeAttachmentFetchMessage,
  NodeAttachmentAckMessage,
  NodeProjectFilesCopiesMessage,
  TunnelResponseMessage,
  TunnelDataMessage,
  TunnelEndMessage,
  TunnelAckMessage,
  TunnelErrorMessage,
]);
export type NodeToMasterMessage = z.infer<typeof NodeToMasterMessage>;

export const NodeWelcomeMessage = z.object({
  type: z.literal('welcome'),
  node_id: Ulid,
  name: z.string(),
  proto: z.int(),
  heartbeat_interval_ms: z.int(),
  at: Timestamp,
  /**
   * The master's built-in registry (task VM-292): `host:port` whose TLS uses the internal CA. The node writes the CA it
   * pinned to `/etc/docker/certs.d/<host:port>/ca.crt` so its Docker pulls and pushes there; absent = nothing to do.
   * Older nodes ignore it.
   */
  registry_ca_host: z.string().min(1).max(300).optional(),
});
export const NodeErrorMessage = z.object({
  type: z.literal('error'),
  code: z.string(),
  message: z.string(),
  /** `protocol_mismatch` only, when the owner started an update of the node (task VM-448). */
  update: NodeUpdateOffer.optional(),
});
/** The master stored every entry of the run up to `seq` (the node may drop them from its spool). */
export const NodeRunAckMessage = z.object({ type: z.literal('run.ack'), run_id: Ulid, seq: z.int().min(0) });
/**
 * Master → node answer to every `heartbeat` (task VM-601): the node's liveness signal. A node that got one on its
 * connection and then hears nothing from the master for its liveness timeout closes the socket and reconnects (a
 * half-open connection stays OPEN for hours otherwise). Additive: older nodes drop it unparsed, a node of an older
 * master never sees one and keeps no timeout.
 */
export const NodeHeartbeatAckMessage = z.object({ type: z.literal('heartbeat.ack'), at: z.string() });
/** Master → node. */
export const MasterToNodeMessage = z.discriminatedUnion('type', [
  NodeFilesMessage,
  NodeGitMergeMessage,
  NodeWelcomeMessage,
  NodeErrorMessage,
  NodeRunAckMessage,
  NodeHeartbeatAckMessage,
  NodeWatchdogConfigMessage,
  NodeMountsWatchMessage,
  NodeWatchdogAckMessage,
  NodeDockerActionMessage,
  NodeSecretsResultMessage,
  NodeAccountsWipeMessage,
  NodeDiskGcMessage,
  NodeDockerLeftoversMessage,
  NodeRegistryTestMessage,
  NodeProjectPurgeMessage,
  NodeRemoveMessage,
  NodeSelfUpdateMessage,
  NodeUpdateFinishMessage,
  NodeSmokeRunMessage,
  NodeHostInspectMessage,
  NodeExecMessage,
  NodeExecCancelMessage,
  NodeTestMachineCreateMessage,
  NodeTestMachineListMessage,
  NodeTestMachineExecMessage,
  NodeTestMachineExecCancelMessage,
  NodeTestMachineRemoveMessage,
  NodeTestMachineReapMessage,
  NodeTestMachineCopyStartMessage,
  NodeTestMachineCopyInputMessage,
  NodeTestMachineCopyFinishMessage,
  NodeTestMachineCopyAbortMessage,
  NodeTestMachineCopyAckMessage,
  NodeSessionsPruneMessage,
  NodeInventoryRequestMessage,
  NodeMcpCheckMessage,
  NodeMcpInstallMessage,
  NodeMcpSidecarMessage,
  NodeMcpSidecarStopMessage,
  NodeRunMonitorMessage,
  NodeBrowserOpenMessage,
  NodeBrowserCloseMessage,
  NodeBrowserListMessage,
  NodeTerminalOpenMessage,
  NodeTerminalCloseMessage,
  NodeTerminalListMessage,
  NodeTerminalHistoryMessage,
  NodeRunStartMessage,
  NodeRunInputMessage,
  NodeRunStopMessage,
  NodeRunControlMessage,
  NodeRunPushMessage,
  NodeRunGitStatusMessage,
  NodeRunSteerMessage,
  NodeScriptRunMessage,
  NodeScriptReleaseMessage,
  NodeScriptStopMessage,
  NodeToolsListMessage,
  NodeToolsUpdateMessage,
  NodeToolsRollbackMessage,
  NodeAccountLoginMessage,
  NodeAccountProbeMessage,
  NodeAccountAuthCheckMessage,
  NodeSetupTokenMessage,
  NodeSetupTokenCodeMessage,
  NodeSetupTokenCancelMessage,
  NodePackagesConvergeMessage,
  NodePackagesListMessage,
  NodePackagesGcMessage,
  LogsOpenMessage,
  TerminalAttachMessage,
  NodeAttachmentChunkMessage,
  NodeAttachmentEndMessage,
  NodeProjectFilesPruneMessage,
  TunnelOpenMessage,
  TunnelDataMessage,
  TunnelEndMessage,
  TunnelAckMessage,
  TunnelErrorMessage,
]);
export type MasterToNodeMessage = z.infer<typeof MasterToNodeMessage>;
