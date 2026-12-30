import { DOCKER_LEFTOVER_KINDS } from '../constants.js';
import { z } from 'zod';
import { NonEmptyString, StringMap, TEXT_LIMITS, Timestamp, Ulid, Version } from './common.js';
import { Device, DiscoveredDevice, GPU_VENDORS, NetworkFinding } from './device.js';
import { named } from './registry.js';
import { parseWorkWindow } from '../config/schedule.js';
import { nodeReserveMemoryMb, NODE_RESERVE_DEFAULT } from './node-reserve.js';
import { NodeEffectiveSettings, NodeSettings, nodeSetting } from './node-settings.js';
import { NodeEnvVar, NodeMount } from './node-mounts.js';
import { AUTO_UPDATE_CHANNELS } from './node-settings-meta.js';

/**
 * Node auto-update state (task VM-438, part A of VM-199; `GET /nodes`, `GET /nodes/:id`): the node's channel
 * (`maintenance.auto_update`), the build it runs (from its hello; commit null = unknown), the target build of its
 * channel — `latest` and `follow_master` (VM-1593) = the master's own build, `stable` = the same only when it is a tagged release — once the registry
 * has a pushed node image of it for the node's arch, else null, and whether an update is available, with why.
 */
export const NodeAutoUpdate = named(
  'NodeAutoUpdate',
  z.object({
    channel: z.enum(AUTO_UPDATE_CHANNELS),
    current: z.object({ version: z.string(), commit: z.string().nullable() }),
    target: z.object({ version: z.string(), commit: z.string(), image: z.string() }).nullable(),
    update_available: z.boolean(),
    reason: z.string(),
    /** The update in flight (task VM-440): the node is cordoned until it is back on this build. */
    in_progress: z.object({ version: z.string(), commit: z.string(), since: Timestamp }).nullable().optional(),
  }),
);
export type NodeAutoUpdate = z.infer<typeof NodeAutoUpdate>;

/** A `follow_master` node whose update waits longer than this for its active runs counts as behind (VM-1593). */
export const FOLLOW_MASTER_WAIT_MS = 2 * 3_600_000;

/**
 * Whether the node is about to update itself or doing so (VM-1593): channel `follow_master` with an update available
 * or in flight, and not waiting longer than {@link FOLLOW_MASTER_WAIT_MS}. Such a node gets no "Behind the master"
 * problem and no update banner.
 */
export function updatesItself(a: NodeAutoUpdate | null | undefined, now: number): boolean {
  if (!a || a.channel !== 'follow_master') return false;
  if (a.in_progress) return now - Date.parse(a.in_progress.since) < FOLLOW_MASTER_WAIT_MS;
  return a.update_available;
}

/**
 * Manual node update (task VM-448; `GET /nodes`, `GET /nodes/:id`, computed on read): whether the node runs something
 * else than the master — its build (version/commit), its protocol (incl. a node cordoned for a protocol mismatch) or
 * the master's run image (`VIBEM_RUN_IMAGE` tag) — and what `POST /nodes/:id/image-update` would move it to. `node`/`run_image`
 * are `{from, to}` labels (null = no change or unknown); `job` = the latest node update job of the node.
 */
export const NodeUpdateState = named(
  'NodeUpdateState',
  z.object({
    available: z.boolean(),
    reason: z.string(),
    node: z.object({ from: z.string(), to: z.string() }).nullable(),
    run_image: z.object({ from: z.string().nullable(), to: z.string() }).nullable(),
    /** The node's protocol when the master refused it (closed with 4426); null = no mismatch seen. */
    protocol_mismatch: z.object({ proto: z.int(), master_proto: z.int(), at: Timestamp }).nullable(),
    /** The master's in-process node: never updated (it is the master's image). */
    in_process: z.boolean(),
    job: z.object({ id: Ulid, status: z.string(), created_at: Timestamp, ended_at: Timestamp.nullable() }).nullable(),
  }),
);
export type NodeUpdateState = z.infer<typeof NodeUpdateState>;

/** Progress of a `node.update` job while it waits for the node's active runs (VM-2830): the UI lists them then. */
export const NODE_UPDATE_WAITING_PERCENT = 20;

/** `POST /nodes/:id/image-update` (task VM-448). */
export const NodeUpdateRequest = named(
  'NodeUpdateRequest',
  z.strictObject({
    /** Update even when nothing differs, and without waiting for running runs to end (they are lost). While an
     * update of the node already waits for its runs, that one starts at once (VM-2830). */
    force: z.boolean().optional(),
    /** Update even when nothing differs, but wait for running runs as usual (VM-2570; implied by `force`). */
    reinstall: z.boolean().optional(),
    /**
     * Drain with "Finish and stop" (VM-1713): the running task runs are asked to finish their current task, take no
     * new one and end; the update waits for them (ignored with `force`).
     */
    finish: z.boolean().optional(),
  }),
);
export type NodeUpdateRequest = z.infer<typeof NodeUpdateRequest>;

/** One check of the after-update smoke (task VM-448). */
export const NodeUpdateCheck = z.object({ name: z.string(), ok: z.boolean(), detail: z.string() });
export type NodeUpdateCheck = z.infer<typeof NodeUpdateCheck>;

/** The `node.update` job's result (task VM-448); also the audit event `node.update`. */
export const NodeUpdateResult = named(
  'NodeUpdateResult',
  z.object({
    node_id: Ulid,
    node_name: z.string(),
    result: z.enum(['updated', 'no_op']),
    from: z.object({ version: z.string(), commit: z.string().nullable(), proto: z.int().nullable() }),
    to: z.object({ version: z.string(), commit: z.string().nullable(), proto: z.int() }),
    images: z.object({ node: z.string().nullable(), run: z.string().nullable() }),
    smoke: z.array(NodeUpdateCheck),
  }),
);
export type NodeUpdateResult = z.infer<typeof NodeUpdateResult>;

export * from './node-reserve.js';
export * from './node-settings.js';
export * from './node-mounts.js';

export const NODE_PROBLEM_CODES = [
  'protocol_mismatch',
  'unreachable',
  'cordoned_by_owner',
  'cordoned_for_update',
  'cordoned',
  'draining',
  'docker_unavailable',
  'disk_low',
  'too_hot',
  'overloaded',
  'agent_memory_high',
  'agent_heap_mismatch',
  'node_image_outdated',
  'behind_master',
] as const;

/**
 * One problem of a node (task VM-469): `title` is short (the Nodes list pill), `message` says what it means and what to
 * do, `since` when it started if known, `fix` an action the UI/CLI offers directly (`uncordon`).
 */
export const NodeProblem = named(
  'NodeProblem',
  z.object({
    code: z.enum(NODE_PROBLEM_CODES),
    severity: z.enum(['error', 'warning', 'info']),
    title: z.string(),
    message: z.string(),
    since: Timestamp.nullable(),
    fix: z.object({ action: z.enum(['uncordon']), label: z.string() }).nullable(),
  }),
);
export type NodeProblem = z.infer<typeof NodeProblem>;

/** SPEC §4.7 */
export const NODE_STATUSES = ['ready', 'cordoned', 'draining', 'unreachable'] as const;
export const NodeStatus = named('NodeStatus', z.enum(NODE_STATUSES));
export type NodeStatus = z.infer<typeof NodeStatus>;

/**
 * Why a node is cordoned (task VM-450): `protocol_mismatch` = the master cordoned it on an incompatible hello and lifts
 * it on the next compatible one; `owner` = `POST /nodes/:id/cordon` (only the owner lifts it); `drain` = drained;
 * `auto_update` / `update_plan` / `image_update` (manual node update, VM-448) = cordoned for an update and lifted by it. null when not cordoned.
 */
export const NODE_CORDON_REASONS = [
  'protocol_mismatch',
  'owner',
  'drain',
  'auto_update',
  'update_plan',
  'image_update',
] as const;
export const NodeCordonReason = named('NodeCordonReason', z.enum(NODE_CORDON_REASONS));
export type NodeCordonReason = z.infer<typeof NodeCordonReason>;

export const NodeCapacity = named(
  'NodeCapacity',
  z.object({
    max_runs: z.int().min(0),
    min_free_ram_mb: z.int().min(0),
    max_temp_c: z.number(),
    // The legacy per-node `cpu_limit` / `mem_limit_mb` are gone (task VM-187): run limits come from the config's
    // `resources.limits` and the node's per-run max (§4.7.1). Stored rows may still carry them; the repository drops them.
  }),
);
export type NodeCapacity = z.infer<typeof NodeCapacity>;

/**
 * Pending OS package updates of a node's host (task VM-37, SPEC §17.36 "re-check & update", owner decision: check and
 * report only). Read without root: `apt list --upgradable` (Debian/Ubuntu, from the host's own package lists),
 * `dnf check-update`, `apk version -l '<'`; a containerised node reads the host through a read-only mount in a
 * throwaway container. `reboot_required`: Debian's `/var/run/reboot-required` (null = unknown on this OS).
 */
export const NodeOsUpdates = named(
  'NodeOsUpdates',
  z.object({
    checked_at: Timestamp,
    /** Package manager found on the host; null = none known (nothing to report). */
    manager: z.enum(['apt', 'dnf', 'apk']).nullable(),
    /** How the host was read: directly, through a throwaway container, or not at all (`error` says why). */
    source: z.enum(['host', 'container', 'unavailable']),
    count: z.int().min(0),
    /** Updates from a security source (apt `*-security` suites; dnf/apk: not told apart → 0). */
    security: z.int().min(0),
    /** At most 200 packages. */
    packages: z
      .array(z.object({ name: z.string().max(200), from: z.string().max(100).nullable(), to: z.string().max(100) }))
      .max(200),
    reboot_required: z.boolean().nullable(),
    error: z.string().max(500).optional(),
  }),
);
export type NodeOsUpdates = z.infer<typeof NodeOsUpdates>;

/**
 * System facts of a node (task VM-133): everything about the machine that is not a live metric, collected at most once
 * a minute and sent with the heartbeat (`system`). Never contains secrets: no environment, no tokens, the master URL
 * without credentials. Fields a node cannot learn are null.
 */
/**
 * The container platforms a node runs (task VM-509): its native one and those the host emulates through QEMU user
 * binfmt (`qemu-user-binfmt` / `qemu-user-static`), read from the host's `/proc/sys/fs/binfmt_misc` (entries with the
 * `F` flag: only those work inside containers). For test containers only (CLAUDE.md rule 4); runs never register
 * binfmt. Checked at most every 10 min; absent from older nodes.
 */
export const NodePlatforms = named(
  'NodePlatforms',
  z.object({
    checked_at: Timestamp,
    /** `linux/<docker arch>` of the node itself, e.g. `linux/arm64`. */
    native: z.string().max(32),
    /** Foreign platforms its containers run under QEMU, e.g. `["linux/amd64"]`; empty = no emulation. */
    emulated: z.array(z.string().max(32)).max(16),
    /** Where the answer comes from: the node's own `/proc`, a read-only host inspection container, or unknown. */
    source: z.enum(['binfmt', 'host-inspect', 'unknown']),
    /** Why emulation is missing or unknown, or entries that do not work in containers (no `F` flag); null = fine. */
    note: z.string().max(500).nullable(),
  }),
);
export type NodePlatforms = z.infer<typeof NodePlatforms>;

/** A Mac node's macOS and Xcode facts (task VM-2167); absent on other nodes. */
export const NodeMacos = named(
  'NodeMacos',
  z.object({
    /** `sw_vers -productVersion` (`15.2`). */
    version: z.string().max(50).nullable(),
    /** `xcodebuild -version` (`16.2`, build `16C5032a`); null without Xcode (the Command Line Tools alone). */
    xcode: z.string().max(50).nullable(),
    xcode_build: z.string().max(50).nullable(),
    /** `xcrun` works (Xcode or the Command Line Tools). */
    xcrun: z.boolean(),
    /** `xcodebuild -showsdks` names (`iphoneos18.2`, `macosx15.2`, …). */
    sdks: z.array(z.string().max(100)).max(50),
    /** Available simulators (`xcrun simctl list devices available`); null when unknown. */
    simulators: z.int().min(0).nullable(),
  }),
);
export type NodeMacos = z.infer<typeof NodeMacos>;

export const NodeSystemInfo = named(
  'NodeSystemInfo',
  z.looseObject({
    collected_at: Timestamp,
    hostname: z.string().max(255),
    os: z.object({
      name: z.string().max(200).nullable(),
      kernel: z.string().max(200),
      arch: z.string().max(50),
      /** `process.platform` of the node (`linux`, `darwin`; task VM-2167); absent from older nodes. */
      platform: z.string().max(20).optional(),
    }),
    uptime_s: z.number(),
    cpu: z.object({ model: z.string().max(200).nullable(), cores: z.number() }),
    swap: z.object({ total_mb: z.number(), free_mb: z.number() }).nullable(),
    /** Real filesystems (no tmpfs/proc/overlay), with free space. */
    mounts: z
      .array(z.object({ path: z.string().max(500), fs: z.string().max(50), total_mb: z.number(), free_mb: z.number() }))
      .max(50),
    docker: z
      .object({
        version: z.string().max(50).nullable(),
        storage_driver: z.string().max(50).nullable(),
        root_dir: z.string().max(500).nullable(),
        cgroup_version: z.string().max(10).nullable(),
        cgroup_driver: z.string().max(50).nullable(),
        rootless: z.boolean(),
        runtimes: z.array(z.string().max(50)).max(20),
      })
      .nullable(),
    host: z.object({
      /** `systemctl --version` first line, null without systemd. */
      systemd: z.string().max(100).nullable(),
      /** Host runtime of the node (task 467): `root`, `sudo` (development) or `off: <why>`; null = not reported. */
      host_runtime: z.string().max(300).nullable(),
      /** The node runs inside a container. */
      in_container: z.boolean(),
      /**
       * What the node's host runtime cannot enforce (task VM-2167: macOS has no cgroups, NoNewPrivileges, mount or
       * network namespace); absent when it enforces what Docker does or has no host runtime.
       */
      isolation_gaps: z.array(z.string().max(300)).max(20).optional(),
    }),
    network: z.object({
      addresses: z.array(z.object({ iface: z.string().max(50), address: z.string().max(100) })).max(50),
      /** The master URL the node connects to, without credentials. */
      master_url: z.string().max(500).nullable(),
    }),
    vibem: z.object({
      version: z.string().max(50),
      protocol: z.number(),
      data_dir: z.string().max(500).nullable(),
    }),
    /** Pending OS updates of the host (task VM-37), checked at most every 6 h; absent from older nodes. */
    updates: NodeOsUpdates.optional(),
    /** Container platforms: native + emulated under QEMU (task VM-509); absent from older nodes. */
    platforms: NodePlatforms.optional(),
    /** macOS and Xcode facts of a Mac node (task VM-2167); absent on other nodes. */
    macos: NodeMacos.optional(),
  }),
);
export type NodeSystemInfo = z.infer<typeof NodeSystemInfo>;

/**
 * Last heartbeat (SPEC §3.3). The node protocol is specified in detail later; known fields are typed, unknown
 * fields are kept.
 */
/** One configured mount source as the node sees it (task VM-226). */
export const NodeMountPresence = z.object({
  source: z.string().min(1).max(1000),
  present: z.boolean(),
  /** Why it cannot be mounted (missing, refused); null when present. */
  problem: z.string().max(500).nullable(),
});
export type NodeMountPresence = z.infer<typeof NodeMountPresence>;

/** Memory PSI of the node in the heartbeat (`memory_pressure`, VM-1317): % of time stalled. */
export const NodeMemoryPressure = z.object({
  some_avg10: z.number().min(0).max(100),
  some_avg60: z.number().min(0).max(100),
  full_avg10: z.number().min(0).max(100).nullable(),
  full_avg60: z.number().min(0).max(100).nullable(),
});
export type NodeMemoryPressure = z.infer<typeof NodeMemoryPressure>;

/** One GPU's live use in the heartbeat (`gpu_usage`, task VM-191). */
export const NodeGpuUsage = z.object({
  /** PCI address (`0000:01:00.0`), as the GPU device's `match.path`. */
  pci: z.string().max(64),
  vendor: z.enum(GPU_VENDORS),
  /** The vendor tool's index (`nvidia-smi`), null when unknown. */
  index: z.int().min(0).nullable(),
  utilization_pct: z.number().min(0).max(100).nullable(),
  vram_used_mb: z.number().min(0).nullable(),
  vram_total_mb: z.number().min(0).nullable(),
});
export type NodeGpuUsage = z.infer<typeof NodeGpuUsage>;

/** Everything in a machine's Docker by the SIZE column of `docker system df` (task VM-3077), VibeMachine's or not. */
export const DockerUsage = z.object({
  images_mb: z.number(),
  containers_mb: z.number(),
  volumes_mb: z.number(),
  build_cache_mb: z.number(),
  total_mb: z.number(),
});
export type DockerUsage = z.infer<typeof DockerUsage>;

export const NodeHeartbeat = named(
  'NodeHeartbeat',
  z.looseObject({
    /** The node's clock when it sent the heartbeat; the master stores its own receive time here. */
    at: Timestamp.optional(),
    /** Node clock minus master clock at receipt, in ms (set by the master from the node's `at`; task VM-121). */
    clock_skew_ms: z.number().optional(),
    /**
     * Master receipt time of the first heartbeat of the current run of `docker_ok: false` heartbeats, carried over
     * until Docker is back (set by the master; task VM-606): when Docker went down, not the latest heartbeat.
     */
    docker_down_since: Timestamp.optional(),
    /**
     * Master receipt time of the last heartbeat with `docker_ok: true`, carried over while Docker is down (set by the
     * master; task VM-2705). Absent = Docker never answered on this node, see `nodeDockerState`.
     */
    docker_last_ok_at: Timestamp.optional(),
    cpu: z.number().optional(),
    load: z.array(z.number()).optional(),
    /**
     * The full collection has been running this long past its deadline (VM-1043: an overloaded host stalls Docker, `df`
     * and CLI probes): load, CPU and RAM are fresh, the rest repeats the last full heartbeat.
     */
    slow_collect_s: z.number().optional(),
    /** CPU cores of the node (task 131). */
    cpus: z.number().optional(),
    ram: z.object({ total_mb: z.number(), free_mb: z.number() }).optional(),
    /**
     * Memory pressure stall information of the node's kernel (VM-1317, `/proc/pressure/memory`): the share of time in
     * % over the last 10 s / 60 s that some tasks (`some_*`) or all non-idle tasks (`full_*`, null when the kernel has
     * no `full` line) were stalled waiting for memory. Read with every heartbeat, also the quick one of an overloaded
     * host. Absent on kernels without PSI (`psi=0`, before 4.20) and from older nodes.
     */
    memory_pressure: NodeMemoryPressure.optional(),
    /**
     * The node agent's own memory (task VM-551): its process RSS and its cgroup (the node container, or the master's
     * for the in-process node) — `used_mb` = what the kernel cannot reclaim: anon + shmem + unreclaimable kernel
     * memory + socket buffers from `memory.stat`, file cache (active and inactive) excluded (task VM-600),
     * `peak_mb` = `memory.peak` (cache included), `limit_mb` = `memory.max` (null = unlimited or no cgroup v2).
     * `heap_used_mb` / `heap_limit_mb` (task VM-592): the V8 heap in use and its limit — the agent aborts with
     * "JavaScript heap out of memory" at the heap limit even far below the container limit. `with_master` (task
     * VM-600): the in-process node of `VIBEM_ROLE=master+node` — RSS, heap and cgroup are the master's process and
     * container (master + node agent). `file_mb` (task VM-687): the cgroup's file cache (`memory.stat` file, the
     * kernel drops it before it kills anything; null without cgroup v2). Absent from older nodes.
     */
    agent_memory: z
      .object({
        rss_mb: z.number(),
        used_mb: z.number().nullable(),
        peak_mb: z.number().nullable(),
        limit_mb: z.number().nullable(),
        // The cgroup's reclaimable file cache, MB (task VM-687); absent from older nodes.
        file_mb: z.number().nullable().optional(),
        heap_used_mb: z.number().optional(),
        heap_limit_mb: z.number().optional(),
        // The V8 heap in use right after the last major GC (task VM-726): live objects only, garbage excluded — a
        // leak shows as this rising; absent until the first major GC and from older nodes.
        heap_live_mb: z.number().optional(),
        // The container size (MB) the entrypoint sized the heap for (task VM-686); absent when the heap was set by hand.
        heap_sized_for_mb: z.number().optional(),
        // The agent shares the master's process and container (VIBEM_ROLE=master+node, task VM-600).
        with_master: z.boolean().optional(),
      })
      .optional(),
    disk: z.object({ total_mb: z.number(), free_mb: z.number() }).optional(),
    temperature: z.number().nullable().optional(),
    throttling: z.string().nullable().optional(),
    running_runs: z.array(z.string()).optional(),
    /**
     * Running runs a restarted node process re-adopts (VM-1661: Docker runs whose session lives only in its container);
     * a node update waits only for the others. Absent from older nodes = none.
     */
    adoptable_runs: z.array(z.string()).optional(),
    docker_ok: z.boolean().optional(),
    /** Run runtimes the node offers (task 467); absent from older nodes = `docker` only. */
    runtimes: z.array(z.enum(['docker', 'host'])).optional(),
    clis: z.record(z.string(), z.string()).optional(),
    accounts: z.array(z.string()).optional(),
    /** Plans read from those logins (VM-970), by the same `<provider>/<dir>` keys; absent from older nodes. */
    account_plans: z.record(z.string(), z.string().max(32)).optional(),
    /** What VibeMachine uses on the node's disk (task 132, SPEC §4.7.1), measured at most every minute. */
    disk_usage: z
      .object({
        measured_at: Timestamp,
        images_mb: z.number(),
        caches_mb: z.number(),
        workspaces_mb: z.number(),
        /** Copies of project files (VM-3075); absent from older nodes. */
        project_files_mb: z.number().optional(),
        /** The node's Nix store (packages, task 297); absent from older nodes. */
        nix_mb: z.number().optional(),
        /** All of Docker on the machine, also what is not VibeMachine's (VM-3077); absent from older nodes. */
        docker: DockerUsage.optional(),
        total_mb: z.number(),
      })
      .optional(),
    /** Per run: session directory + container writable layer, MB (task 132). */
    run_disk_mb: z.record(z.string(), z.number()).optional(),
    /**
     * Per run: live CPU (100 = one core, since the previous measurement; null on the first) and memory without page
     * cache, MB (task 277), measured at most every 30 s.
     */
    run_stats: z
      .record(
        z.string(),
        // `peak_mb` (task VM-441): the run's highest memory so far; absent from older nodes.
        z.object({ cpu_pct: z.number().nullable(), memory_mb: z.number(), peak_mb: z.number().optional() }),
      )
      .optional(),
    /**
     * Live use of the node's GPUs (SPEC §4.8, task VM-191), measured at most every 30 s: per GPU (by PCI address, the
     * GPU device's `match.path`) its utilisation and used VRAM — null when the vendor tools do not tell (Intel, a node
     * without `nvidia-smi`). Absent on nodes without GPUs.
     */
    gpu_usage: z.array(NodeGpuUsage).max(32).optional(),
    /**
     * Per run: VRAM its processes use, MB (task VM-191) — only where the vendor tool tells per-process use
     * (`nvidia-smi --query-compute-apps`, `rocm-smi --showpids`); a run without GPU processes is absent.
     */
    run_vram_mb: z.record(z.string(), z.number()).optional(),
    /** Devices discovered on the node (task 518); the master keeps them as `Device`s, not in the stored heartbeat. */
    devices: z.array(DiscoveredDevice).max(200).optional(),
    /** What announces itself on the node's network (task VM-3128); not stored either. Absent = the node does not look. */
    network: z.array(NetworkFinding).max(100).optional(),
    /** System facts (task VM-133), at most once a minute; older nodes send none. */
    system: NodeSystemInfo.optional(),
    /**
     * Presence of the node's configured mount sources (task VM-226), for the sources the master named in
     * `mounts.watch`: checked with the run-start rules (exists, a dir or file, not a login or the data dir). Absent from
     * older nodes = unknown (placement does not refuse on it).
     */
    mount_sources: z.array(NodeMountPresence).max(100).optional(),
  }),
);
export type NodeHeartbeat = z.infer<typeof NodeHeartbeat>;

// ── Resources (SPEC §4.7.1, task 131) ─────────────────────────────────────

const cpusAmount = z.number().positive().max(1024);
const mbAmount = z
  .int()
  .min(64)
  .max(16 * 1024 * 1024);
const gbAmount = z
  .number()
  .positive()
  .max(1024 * 1024);
/** Owner-set resource settings of a node; unset keys use the defaults (`effective_resources`). */
export const NodeResourceSettings = named(
  'NodeResourceSettings',
  z.object({
    /** What VibeMachine may use on the node (default: detected totals minus `reserve`). */
    allocatable: z
      .object({ cpus: cpusAmount, memory_mb: mbAmount, disk_gb: gbAmount, pids: z.int().min(64).max(4_194_304) })
      .partial()
      .optional(),
    /**
     * Kept for the host (default 0 CPU, memory {@link nodeReserveMemoryMb} = max(768 MB, 10% of RAM) up to 4 GB,
     * 20 GB disk; task VM-130).
     */
    reserve: z
      .object({ cpus: z.number().min(0).max(1024), memory_mb: z.int().min(0), disk_gb: z.number().min(0) })
      .partial()
      .optional(),
    /** Hard ceiling for any single run (default: allocatable). */
    limits_per_run_max: z.object({ cpus: cpusAmount, memory_mb: mbAmount, disk_gb: gbAmount }).partial().optional(),
  }),
);
export type NodeResourceSettings = z.infer<typeof NodeResourceSettings>;

const Amounts = z.object({
  cpus: z.number().nullable(),
  memory_mb: z.number().nullable(),
  disk_gb: z.number().nullable(),
  pids: z.number().nullable(),
});
/** Effective resources: detected totals (last heartbeat), reserve, allocatable and the per-run ceiling. */
export const NodeEffectiveResources = named(
  'NodeEffectiveResources',
  z.object({
    totals: Amounts,
    reserve: Amounts.omit({ pids: true }),
    allocatable: Amounts,
    limits_per_run_max: Amounts.omit({ pids: true }),
    /**
     * Settings that do not fit the detected totals (e.g. allocatable above the total after the node shrank, or a
     * reserve that leaves less than the allocatable floor of 0.5 CPU / 256 MB / 1 GB), human-readable (task 224).
     */
    warnings: z.array(z.string()),
    /** Disk usage against the budget and the host floor (task 132, SPEC §4.7.1). */
    disk: z.object({
      /** VibeMachine usage on the node (images, caches, workspaces, run layers; heartbeat `disk_usage`). */
      used_mb: z.number().nullable(),
      /** `allocatable.disk_gb` in MB. */
      budget_mb: z.number().nullable(),
      used_pct: z.number().nullable(),
      /** Free space of the host filesystem, percent. */
      host_free_pct: z.number().nullable(),
      /**
       * Usage above the GC threshold of the budget (node setting `disk.gc_threshold_pct`, default
       * {@link DISK_GC_THRESHOLD}) or images/caches above their own budgets (task VM-134): the node GCs and, while it
       * stays there, takes no runs.
       */
      pressure: z.boolean(),
      /** Why there is pressure (task VM-134); absent from older masters. */
      pressure_reasons: z.array(z.string()).optional(),
      /** Host free space below {@link HOST_DISK_FLOOR_PCT}: no new runs. */
      below_floor: z.boolean(),
      accepting_runs: z.boolean(),
    }),
  }),
);
export type NodeEffectiveResources = z.infer<typeof NodeEffectiveResources>;

/** Node disk GC starts above this share of the budget (SPEC §4.7.1) … */
export const DISK_GC_THRESHOLD = 0.9;
/** … and frees down to this share, so it does not run again right away. */
export const DISK_GC_TARGET = 0.8;
/** New runs are refused while the host filesystem has less free space than this (percent). */
export const HOST_DISK_FLOOR_PCT = 10;
/** A run gets a warning at this share of its `disk_gb` limit and is stopped (`disk_quota`) at 100 %. */
export const RUN_DISK_WARN = 0.9;

function validWorkWindow(w: string): boolean {
  try {
    parseWorkWindow(w);
    return true;
  } catch {
    return false;
  }
}

export const NODE_PIDS_DEFAULT = 8192;

type DiskHeartbeat = {
  disk?: { total_mb: number; free_mb?: number };
  disk_usage?: { total_mb: number; images_mb?: number; caches_mb?: number };
};

/**
 * Effective resources of a node from its settings and last heartbeat (`cpus`, `ram`, `disk` totals); `nodeSettings`
 * = the node's `settings` map (disk thresholds and budgets, task VM-134).
 */
export function effectiveNodeResources(
  settings: NodeResourceSettings,
  heartbeat:
    | ({
        cpus?: number | undefined;
        ram?: { total_mb: number };
      } & DiskHeartbeat)
    | null,
  nodeSettings?: Readonly<Record<string, unknown>> | null,
): NodeEffectiveResources {
  const totals = {
    cpus: heartbeat?.cpus ?? null,
    memory_mb: heartbeat?.ram ? Math.round(heartbeat.ram.total_mb) : null,
    disk_gb: heartbeat?.disk ? Math.round((heartbeat.disk.total_mb / 1024) * 10) / 10 : null,
    pids: null,
  };
  const reserve = {
    cpus: settings.reserve?.cpus ?? NODE_RESERVE_DEFAULT.cpus,
    memory_mb: settings.reserve?.memory_mb ?? nodeReserveMemoryMb(totals.memory_mb),
    disk_gb: settings.reserve?.disk_gb ?? NODE_RESERVE_DEFAULT.disk_gb,
  };
  const minus = (total: number | null, r: number, min: number) =>
    total === null ? null : Math.max(min, Math.round((total - r) * 10) / 10);
  const warnings = nodeResourceProblems(settings, totals);
  for (const [k, min] of Object.entries(NODE_ALLOCATABLE_FLOOR) as [keyof typeof NODE_ALLOCATABLE_FLOOR, number][]) {
    const total = totals[k];
    if (settings.allocatable?.[k] === undefined && total !== null && total - reserve[k] < min) {
      warnings.push(`allocatable.${k} uses the floor of ${min} (total ${total} minus reserve ${reserve[k]})`);
    }
  }
  const allocatable = {
    cpus: settings.allocatable?.cpus ?? minus(totals.cpus, reserve.cpus, 0.5),
    memory_mb: settings.allocatable?.memory_mb ?? minus(totals.memory_mb, reserve.memory_mb, 256),
    disk_gb: settings.allocatable?.disk_gb ?? minus(totals.disk_gb, reserve.disk_gb, 1),
    pids: settings.allocatable?.pids ?? NODE_PIDS_DEFAULT,
  };
  // A stored value above what the machine has (it shrank) is reported and never handed to a run (VM-2471).
  warnings.push(...perRunMaxProblems(settings, { allocatable, totals }).map((p) => p.message));
  const perRunMax = (k: PerRunMaxKey) => {
    const known = [settings.limits_per_run_max?.[k], allocatable[k], totals[k]].filter((v) => typeof v === 'number');
    return known.length ? Math.min(...known) : null;
  };
  return {
    totals,
    reserve,
    allocatable,
    limits_per_run_max: {
      cpus: perRunMax('cpus'),
      memory_mb: perRunMax('memory_mb'),
      disk_gb: perRunMax('disk_gb'),
    },
    warnings,
    disk: diskState(allocatable.disk_gb, heartbeat, nodeSettings),
  };
}

function diskState(
  budgetGb: number | null,
  heartbeat: DiskHeartbeat | null,
  nodeSettings?: Readonly<Record<string, unknown>> | null,
): NodeEffectiveResources['disk'] {
  const pct = (n: number) => Math.round(n * 1000) / 10;
  const used = heartbeat?.disk_usage?.total_mb ?? null;
  const budget = budgetGb === null ? null : Math.round(budgetGb * 1024);
  const hostDisk = heartbeat?.disk;
  const hostFree =
    hostDisk && hostDisk.free_mb !== undefined && hostDisk.total_mb > 0
      ? pct(hostDisk.free_mb / hostDisk.total_mb)
      : null;
  const threshold = nodeSetting(nodeSettings, 'disk.gc_threshold_pct') / 100;
  const floor = nodeSetting(nodeSettings, 'disk.host_floor_pct');
  const reasons: string[] = [];
  if (used !== null && budget !== null && budget > 0 && used > budget * threshold) {
    reasons.push(`usage ${Math.round(used)} MB above ${Math.round(threshold * 100)}% of the ${budget} MB budget`);
  }
  for (const [k, label] of [
    ['images', 'images'],
    ['caches', 'caches'],
  ] as const) {
    const cap = nodeSetting(nodeSettings, `disk.${k}_budget_gb`);
    const have = heartbeat?.disk_usage?.[`${k}_mb`];
    if (cap !== null && have !== undefined && have > cap * 1024) {
      reasons.push(`${label} ${Math.round(have)} MB above their ${cap} GB budget`);
    }
  }
  const pressure = reasons.length > 0;
  const belowFloor = hostFree !== null && hostFree < floor;
  return {
    used_mb: used,
    budget_mb: budget,
    used_pct: used !== null && budget ? pct(used / budget) : null,
    host_free_pct: hostFree,
    pressure,
    ...(reasons.length ? { pressure_reasons: reasons } : {}),
    below_floor: belowFloor,
    accepting_runs: !pressure && !belowFloor,
  };
}

/** Smallest default allocatable amount, whatever the reserve (SPEC §4.7.1). */
export const NODE_ALLOCATABLE_FLOOR = { cpus: 0.5, memory_mb: 256, disk_gb: 1 } as const;

/**
 * Explicit settings that exceed the node's detected totals (task 224): allocatable above a total, or a reserve that
 * takes the whole total. Unknown totals (no heartbeat yet) are not checked.
 */
export function nodeResourceProblems(
  settings: NodeResourceSettings,
  totals: { cpus: number | null; memory_mb: number | null; disk_gb: number | null },
): string[] {
  const out: string[] = [];
  for (const k of ['cpus', 'memory_mb', 'disk_gb'] as const) {
    const total = totals[k];
    if (total === null) continue;
    const alloc = settings.allocatable?.[k];
    if (alloc !== undefined && alloc > total) out.push(`allocatable.${k} (${alloc}) exceeds the node total (${total})`);
    const reserve = settings.reserve?.[k];
    if (reserve !== undefined && reserve >= total) {
      out.push(`reserve.${k} (${reserve}) is not below the node total (${total})`);
    }
  }
  return out;
}

type PerRunMaxKey = 'cpus' | 'memory_mb' | 'disk_gb';

/** Stored per-run maxima above the node's allocatable or its detected total (VM-2471); unknown amounts are not checked. */
export function perRunMaxProblems(
  settings: NodeResourceSettings,
  node: {
    allocatable: Readonly<Record<PerRunMaxKey, number | null>>;
    totals: Readonly<Record<PerRunMaxKey, number | null>>;
  },
): { key: PerRunMaxKey; message: string }[] {
  const out: { key: PerRunMaxKey; message: string }[] = [];
  for (const key of ['cpus', 'memory_mb', 'disk_gb'] as const) {
    const max = settings.limits_per_run_max?.[key];
    if (max === undefined) continue;
    const alloc = node.allocatable[key];
    const total = node.totals[key];
    if (alloc !== null && max > alloc) {
      out.push({ key, message: `limits_per_run_max.${key} (${max}) exceeds allocatable.${key} (${alloc})` });
    } else if (total !== null && max > total) {
      out.push({ key, message: `limits_per_run_max.${key} (${max}) exceeds the node total (${total})` });
    }
  }
  return out;
}

export const NODE_ROLES = ['master+node', 'node'] as const;
export type NodeRole = (typeof NODE_ROLES)[number];

export const Node = named(
  'Node',
  z.object({
    id: Ulid,
    version: Version,
    name: NonEmptyString,
    arch: z.string(),
    status: NodeStatus,
    /** Why it is cordoned (task VM-450); null otherwise. Absent from older masters. */
    cordon_reason: NodeCordonReason.nullable().optional(),
    labels: StringMap,
    /** `key=value:effect` strings. */
    taints: z.array(z.string()),
    capacity: NodeCapacity,
    /** e.g. `Mon-Fri 09:00-18:00`. */
    work_windows: z.array(z.string()),
    last_heartbeat: NodeHeartbeat.nullable(),
    /** VibeMachine software version of the node agent (the entity `version` is the concurrency counter). */
    vibem_version: z.string(),
    /** Owner-set resource settings (SPEC §4.7.1). */
    resources: NodeResourceSettings,
    /** Effective resources (computed from `resources` and the last heartbeat). */
    effective_resources: NodeEffectiveResources,
    /**
     * Owner-set node settings (task VM-134): catalog key → value for the keys without a node field of their own
     * (`NODE_SETTINGS` with storage `settings`); absent keys use their default. Optional for older masters.
     */
    settings: NodeSettings.optional(),
    /** Effective value of every catalog key (stored settings, resources, capacity, labels, …; task VM-134). */
    effective_settings: NodeEffectiveSettings.optional(),
    /**
     * Host paths and env vars the node passes into runs of their scope (task VM-135). Secret env vars show the vault
     * secret's name, never a value. Absent from older masters.
     */
    mounts: z.array(NodeMount).optional(),
    env: z.array(NodeEnvVar).optional(),
    devices: z.array(Device),
    /**
     * The node's deploy targets as its hello listed them (VM-231/257; `GET /nodes`, `GET /nodes/:id`): the names and
     * the entries of its `deploy-targets.json` it refused, with why. Read-only — the file is the owner's on the host.
     * null while the node is not connected (or speaks a protocol without targets).
     */
    deploy_targets: z
      .object({
        names: z.array(z.string()),
        refused: z.array(z.object({ name: z.string(), reason: z.string() })),
      })
      .nullable()
      .optional(),
    /**
     * The build the connected node runs (task VM-533): `<vibem_version>+<short sha>` from its hello, `+unknown` when it
     * sent no commit (built from sources, older nodes); null while not connected. Computed on read.
     */
    build: z.string().nullable().optional(),
    /**
     * Role in the cluster (task VM-794): `master+node` = the in-process node of a `VIBEM_ROLE=master+node` master (its
     * heartbeat's `agent_memory.with_master`), `node` = a node agent of its own. Computed on read; absent from older
     * masters.
     */
    role: z.enum(NODE_ROLES).optional(),
    /**
     * Live connection (task VM-26): the protocol of the node's greeted connection and when it was greeted; both null
     * while it is not connected. Computed on read (the master keeps the hello in memory); absent from older masters.
     */
    protocol: z.number().int().nullable().optional(),
    connected_at: Timestamp.nullable().optional(),
    /** Auto-update state (task VM-438): computed on read; absent from older masters. */
    auto_update: NodeAutoUpdate.optional(),
    /** Manual update offer (task VM-448): computed on read; absent from older masters. */
    update: NodeUpdateState.optional(),
    /**
     * What is wrong with the node, most serious first (task VM-469): computed on read from its status, cordon reason,
     * last heartbeat, effective resources and auto-update state. Absent from older masters.
     */
    problems: z.array(NodeProblem).optional(),
    /**
     * What the node's queued/starting/running runs hold (task 277; `GET /nodes`, `GET /nodes/:id`): summed requests
     * against `allocatable`, and per run its requests, limits and live usage from the last heartbeat (`run_stats`,
     * `run_disk_mb`; null before the first measurement).
     */
    runs_resources: z
      .object({
        active_runs: z.int(),
        /**
         * Of those, the work runs (dev/test/merge) — what counts toward `capacity.max_runs`; the rest are controller,
         * chat and other sessions (task VM-490). Absent from older masters.
         */
        work_runs: z.int().optional(),
        requested: z.object({ cpus: z.number(), memory_mb: z.number(), pids: z.number(), disk_gb: z.number() }),
        /**
         * How placement counts their memory (VM-1311) under the global config (a project may set its own mode):
         * `mode` in effect (`reserved` while `fallback` says why a node configured for `used` counts reserved),
         * `reserved_mb` = summed requests, `counted_mb` = what placement counts, `used_mb` = summed recent peak (used)
         * or live use (reserved) of the `measured` runs (null = none), `headroom_pct` in used mode. Absent from older
         * masters.
         */
        memory: z
          .object({
            mode: z.enum(['reserved', 'used']),
            fallback: z.string().nullable(),
            reserved_mb: z.number(),
            counted_mb: z.number(),
            used_mb: z.number().nullable(),
            measured: z.int(),
            headroom_pct: z.number().nullable(),
          })
          .optional(),
        runs: z.array(
          z.object({
            run_id: Ulid,
            project_id: Ulid,
            status: z.string(),
            /** The run's mode (task VM-490); absent from older masters. */
            mode: z.string().optional(),
            /** The key of the run's first task (`VM-12`, task VM-704); null for sessions, absent from older masters. */
            task_key: z.string().nullable().optional(),
            requests: z
              .object({ cpus: z.number(), memory_mb: z.number(), pids: z.number(), disk_gb: z.number() })
              .nullable(),
            limits: z
              .object({ cpus: z.number(), memory_mb: z.number(), pids: z.number(), disk_gb: z.number() })
              .nullable(),
            usage: z
              .object({
                cpu_pct: z.number().nullable(),
                memory_mb: z.number().nullable(),
                disk_mb: z.number().nullable(),
              })
              .nullable(),
          }),
        ),
      })
      .optional(),
  }),
  'A machine that executes runs (SPEC §4.7)',
);
export type Node = z.infer<typeof Node>;

/** `PATCH /nodes/:id` */
export const NodePatch = named(
  'NodePatch',
  z
    .object({
      /** Rename (task VM-102): the join name rule (`NodeName`), so the machine could also join under it. */
      name: z
        .string()
        .trim()
        .min(1)
        .max(TEXT_LIMITS.name)
        .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'letters, digits, ".", "_" and "-", starting with a letter or digit'),
      labels: StringMap,
      taints: z.array(z.string()),
      capacity: NodeCapacity.partial(),
      /** `[days ]HH:MM-HH:MM` (`Mon-Fri 09:00-18:00`, `22:00-06:00`; task VM-3), owner time zone. */
      work_windows: z.array(
        z.string().refine(validWorkWindow, 'expected [days ]HH:MM-HH:MM, e.g. Mon-Fri 09:00-18:00'),
      ),
      /** Merged into the stored settings; a key set to null returns to its default. */
      resources: z.object({
        allocatable: z.record(z.string(), z.number().nullable()).optional(),
        reserve: z.record(z.string(), z.number().nullable()).optional(),
        limits_per_run_max: z.record(z.string(), z.number().nullable()).optional(),
      }),
      /**
       * Any catalog key (`NODE_SETTINGS`, task VM-134) → value; null returns it to its default. Resource, capacity,
       * label, taint and work-window keys go to their own fields (`per_run_max.cpus` = `resources.limits_per_run_max`).
       */
      settings: z.record(z.string(), z.unknown()),
    })
    .partial(),
);
export type NodePatch = z.input<typeof NodePatch>;

// ── Disk GC (task 132) ────────────────────────────────────────────────────

/** `nix_store` (task 297): unreferenced Nix store paths and old profile generations, collected first. */
export const DISK_GC_STEPS = [
  'nix_store',
  'dangling_image',
  'old_run_image',
  'inactive_cache',
  'archived_workspace',
] as const;

/** `POST /nodes/:id/gc` */
export const NodeDiskGcRequest = named(
  'NodeDiskGcRequest',
  z.object({
    /** Plan only (default true: the CLI previews unless `--apply`). */
    dry_run: z.boolean().optional(),
    /** Free down to this usage (default 80 % of `allocatable.disk_gb`). */
    target_mb: z.number().min(0).optional(),
  }),
);
export type NodeDiskGcRequest = z.infer<typeof NodeDiskGcRequest>;

/** What a node GC removed (or would remove), in the SPEC §4.7.1 order. */
export const NodeDiskGcResult = named(
  'NodeDiskGcResult',
  z.object({
    node_id: Ulid,
    node_name: z.string(),
    dry_run: z.boolean(),
    before_mb: z.number(),
    after_mb: z.number(),
    target_mb: z.number(),
    over_target: z.boolean(),
    items: z.array(
      z.object({
        step: z.enum(DISK_GC_STEPS),
        /** Image id or directory on the node. */
        target: z.string(),
        label: z.string(),
        freed_mb: z.number(),
        error: z.string().optional(),
      }),
    ),
  }),
);
export type NodeDiskGcResult = z.infer<typeof NodeDiskGcResult>;

// ── Docker leftovers (task VM-3077) ───────────────────────────────────────

/** `POST /nodes/:id/docker-leftovers` */
export const NodeDockerLeftoversRequest = named(
  'NodeDockerLeftoversRequest',
  z
    .object({
      /** List only (default true). */
      dry_run: z.boolean().optional(),
      /** What to remove; needed with `dry_run: false`. */
      kinds: z.array(z.enum(DOCKER_LEFTOVER_KINDS)).max(DOCKER_LEFTOVER_KINDS.length).optional(),
    })
    .refine((b) => b.dry_run !== false || (b.kinds?.length ?? 0) > 0, {
      message: 'name the kinds to remove',
      path: ['kinds'],
    }),
);
export type NodeDockerLeftoversRequest = z.infer<typeof NodeDockerLeftoversRequest>;

export const DockerLeftoverGroup = z.object({
  kind: z.enum(DOCKER_LEFTOVER_KINDS),
  count: z.number(),
  /** At least this much: an image counts only the layers no other image has. */
  size_mb: z.number(),
  /** Kept because they are younger than `min_age_hours`. */
  recent: z.number(),
  /** Why none of them can go now (a build is running). */
  blocked: z.string().nullable(),
  /** The largest ones (at most 100). */
  items: z.array(
    z.object({ target: z.string(), label: z.string(), size_mb: z.number(), created_at: z.string().nullable() }),
  ),
});
export type DockerLeftoverGroup = z.infer<typeof DockerLeftoverGroup>;

export const DockerLeftoverRemoval = z.object({
  kind: z.enum(DOCKER_LEFTOVER_KINDS),
  count: z.number(),
  freed_mb: z.number(),
  failed: z.number(),
  /** The first failure. */
  error: z.string().optional(),
});
export type DockerLeftoverRemoval = z.infer<typeof DockerLeftoverRemoval>;

/** The leftovers of a node's Docker; after a removal those that are left. */
export const NodeDockerLeftoversResult = named(
  'NodeDockerLeftoversResult',
  z.object({
    node_id: Ulid,
    node_name: z.string(),
    dry_run: z.boolean(),
    min_age_hours: z.number(),
    /** Docker's total (`docker system df`) before and after. */
    before_mb: z.number(),
    after_mb: z.number(),
    groups: z.array(DockerLeftoverGroup),
    removed: z.array(DockerLeftoverRemoval),
  }),
);
export type NodeDockerLeftoversResult = z.infer<typeof NodeDockerLeftoversResult>;

/** A tool on a node (task 211): installed versions (oldest first) and the one sessions start with. */
/**
 * One tool set of a node (VM-2172): `linux` = `tools/` (container runs), `darwin-<arch>` = the darwin builds of a
 * macOS node's host runs.
 */
export const NodeToolSet = named(
  'NodeToolSet',
  z.object({ platform: z.string(), current: z.string().nullable(), versions: z.array(z.string()) }),
);
export type NodeToolSet = z.infer<typeof NodeToolSet>;

export const NodeTool = named(
  'NodeTool',
  z.object({
    name: z.string(),
    /** npm package for catalog tools (claude, codex), null for others found in the data dir. */
    package: z.string().nullable(),
    /** With several tool sets (a macOS node with the host runtime, VM-2172): the oldest current of them. */
    current: z.string().nullable(),
    versions: z.array(z.string()),
    /** Per tool set, only on nodes with more than one (absent: the Linux `tools/` only). */
    sets: z.array(NodeToolSet).optional(),
  }),
);
export type NodeTool = z.infer<typeof NodeTool>;

/** `GET /nodes/:id/tools` */
export const NodeTools = named(
  'NodeTools',
  z.object({
    node_id: Ulid,
    node_name: z.string(),
    tools: z.array(NodeTool),
    /**
     * Listed tools (`tools.preinstall`) the node lacks because its last install pass failed on them (VM-2709), with the
     * reason. Absent when none failed, and while a pass is queued or running.
     */
    failures: z.array(z.object({ name: z.string(), error: z.string(), at: z.string().nullable() })).optional(),
  }),
  'Provider CLIs and other tools in the node data dir (SPEC §17.30)',
);
export type NodeTools = z.infer<typeof NodeTools>;

/** `GET /tools/catalog` (task 266): installable tools and the master's preinstall list. */
export const ToolCatalog = named(
  'ToolCatalog',
  z.object({
    tools: z.array(
      z.object({
        name: z.string(),
        /** agent, browser, search, data, quality, performance, git, media, toolchain, mcp (custom entries: any). */
        category: z.string(),
        description: z.string(),
        /**
         * tool = node tool from npm (tools/), nix = nixpkgs into the shared profile, mcp = MCP catalog server, image =
         * already in the run image (pnpm/yarn, task VM-90; nothing to install).
         */
        source: z.enum(['tool', 'nix', 'mcp', 'image']),
        /** npm package (tool), nixpkgs attribute (nix) or MCP catalog name (mcp). */
        package: z.string(),
        size_mb: z.number(),
        licence: z.string(),
        recommended: z.boolean(),
        /** Shell command that must exit 0 once installed. */
        smoke: z.string().nullable(),
        login: z.boolean(),
        /** Architectures without a build. */
        unavailable: z.array(z.string()),
        /** Owner-added (`tools.custom`). */
        custom: z.boolean(),
        /** On the master's preinstall list (`tools.preinstall`). */
        preinstall: z.boolean(),
        /**
         * Package-cache env vars the tool's downloads use (task VM-90, from the VM-89 table): they point into the
         * project's `/vibem/cache`, so nothing is set up per project.
         */
        cache_env: z.array(z.string()),
      }),
    ),
    /** Global config `tools.preinstall` and `tools.exclude` (node name → tools). */
    preinstall: z.array(z.string()),
    exclude: z.record(z.string(), z.array(z.string())),
  }),
  'Tools nodes can install (SPEC §17.30) and which of them every node preinstalls',
);
export type ToolCatalog = z.infer<typeof ToolCatalog>;

/** `POST /tools/catalog/custom` (task 296): an owner-added nixpkgs entry. */
export const ToolCatalogCustom = named(
  'ToolCatalogCustom',
  z.object({
    name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, 'expected a lower-case tool name'),
    attr: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,127}$/, 'expected a nixpkgs attribute'),
    category: z
      .string()
      .regex(/^[a-z]{1,20}$/)
      .optional(),
    description: z.string().min(1).max(300),
    smoke: z.string().max(300).optional(),
    size_mb: z.number().nonnegative().max(100_000).optional(),
    licence: z.string().max(100).optional(),
  }),
  'A custom catalog entry: a nixpkgs package under a catalog name',
);
export type ToolCatalogCustom = z.infer<typeof ToolCatalogCustom>;

/** `GET|POST /tools/catalog/:name/latest` (VM-1268): the registry's newest version of a `tool` entry. */
export const ToolLatest = named(
  'ToolLatest',
  z.object({
    name: z.string(),
    /** npm package asked. */
    package: z.string(),
    /** Newest published version; null = never checked (no tool_update check of a node had it, no Check now yet). */
    latest: z.string().nullable(),
    /** When that version was found (ISO); null with `latest`. */
    checked_at: z.string().nullable(),
    /** check = a node's tool_update job, now = an on-demand check (Check now). */
    source: z.enum(['check', 'now']).nullable(),
    /** The last on-demand check failed (the registry's message); `latest` keeps the older answer. */
    error: z.string().nullable(),
  }),
  "The registry's newest version of a catalog tool and when it was checked",
);
export type ToolLatest = z.infer<typeof ToolLatest>;

export const ToolCatalogNameParams = z.object({ name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/) });

/** `POST /nodes/:id/tools/:name/update` and `/rollback` body. */
export const NodeToolChangeRequest = named(
  'NodeToolChangeRequest',
  z.object({
    /**
     * Exact version (`2.1.332`); default: the registry's latest (update) or the newest older version (rollback).
     * Rollback takes any installed version directory (e.g. the test kit's `mock`; task 303); update needs semver.
     */
    version: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/)
      .optional(),
  }),
);
export type NodeToolChangeRequest = z.infer<typeof NodeToolChangeRequest>;

/** Outcome of the format-drift check after a tool update (task 217). */
export const ToolConformance = named(
  'ToolConformance',
  z.object({
    status: z.enum(['ok', 'drift', 'skipped', 'failed']),
    /** Node login (account directory) the call used. */
    account: z.string().max(64).optional(),
    /** JSON events the CLI printed. */
    events: z.int().min(0).optional(),
    /** One line per drift issue (at most 50). */
    drift: z.array(z.string().max(1000)).max(50).optional(),
    reason: z.string().max(1000).optional(),
  }),
);
export type ToolConformance = z.infer<typeof ToolConformance>;

/** Result of a tool update or rollback on a node. */
export const NodeToolChange = named(
  'NodeToolChange',
  z.object({
    node_id: Ulid,
    node_name: z.string(),
    name: z.string(),
    previous: z.string().nullable(),
    current: z.string().nullable(),
    /** `installed` (new version), `switched` (already installed, made current) or `unchanged`. */
    action: z.enum(['installed', 'switched', 'unchanged']),
    /** `--version` output of the smoke test. */
    smoke: z.string().nullable(),
    /** Old versions removed (current + the 2 previous ones are kept, and versions live sessions run). */
    removed: z.array(z.string()),
    /**
     * Format-drift check of the new version (task 217, SPEC §17.31; claude/codex with `tools.conformance: on`):
     * `ok`, `drift` (the output no longer matches the mock's schema → inbox item), `skipped` (no free node login of
     * the provider) or `failed` (the call failed without drift: inconclusive). Absent when no check ran.
     */
    conformance: ToolConformance.optional(),
    /** Per tool set on nodes with more than one (VM-2172): its change, or why it failed there. */
    sets: z
      .array(
        z.object({
          platform: z.string(),
          change: z
            .object({
              previous: z.string().nullable(),
              current: z.string().nullable(),
              action: z.enum(['installed', 'switched', 'unchanged']),
            })
            .optional(),
          error: z.string().optional(),
        }),
      )
      .optional(),
  }),
);
export type NodeToolChange = z.infer<typeof NodeToolChange>;
