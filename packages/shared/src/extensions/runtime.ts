/**
 * Runtime (SPEC §3.4, §4.7, §17.4): executes a command for a run on a node — `docker` (container per run) or `host`
 * (systemd unit per run). Nodes own runtimes; the master only sees their capabilities.
 */
import type { Extension } from './registry.js';

export interface RuntimeCapabilities {
  /** `container` (own filesystem/network namespace) or `process` (host unit). */
  isolation: 'container' | 'process';
  /** CPU/memory/PID limits are enforced. */
  resourceLimits: boolean;
  /** Per-run network policy can be enforced (SPEC §17.26). */
  networkPolicy: boolean;
  /** GPUs can be passed through. */
  gpu: boolean;
  /** Can list and inspect its instances (containers/images view, SPEC §17.28). */
  inspect: boolean;
}

export interface RuntimeLimits {
  memoryMb?: number;
  cpus?: number;
  pids?: number;
  /**
   * Hard quota of the container's writable layer (task 256; Docker `StorageOpt size`). Enforced only where the storage
   * driver supports it (overlay2 on xfs with `pquota`); elsewhere the master's measured quota (task 132) applies.
   * Bind-mounted workspaces are not covered.
   */
  diskGb?: number;
  /**
   * Priority under host pressure (task VM-130; agent runs): `memory.high` (the kernel reclaims above it, below the hard
   * `memoryMb`), the OOM score adjustment (high = killed first) and the CPU weight in Docker `CpuShares` units (1024 =
   * the default the master and node run with). Runtimes apply what they can.
   */
  memoryHighMb?: number;
  oomScoreAdj?: number;
  cpuShares?: number;
  /** Swap on top of `memoryMb` (node setting `runs.swap_mb`, task VM-134); absent/0 = no swap. */
  swapMb?: number;
}

export interface RuntimeSpec {
  runId: string;
  /** Image (docker) or toolchain fingerprint (host). */
  image?: string;
  argv: readonly string[];
  env: Readonly<Record<string, string>>;
  /**
   * Session secrets (task 252): in the session's process env like `env`, but never in the runtime's stored config —
   * the docker runtime hands them to the run image's entrypoint over stdin (`VIBEM_SECRETS_STDIN`), not as `Env`,
   * which Docker keeps in the container config on the node disk until removal. Names must be env names.
   */
  secretEnv?: Readonly<Record<string, string>>;
  cwd: string;
  stdin?: string;
  /** Keep stdin open after `stdin` (task 316); the handle's `write` / `endInput` feed and close it. */
  stdinOpen?: boolean;
  /**
   * Stdin through a relay that outlives the node process (VM-1673): `dir` is a prepared relay dir on the node
   * (`stdin-relay.ts`), mounted at `target`; the runtime wraps argv in the relay and writes input into its pipe.
   */
  stdinRelay?: { dir: string; target: string };
  files?: Readonly<Record<string, string>>;
  /**
   * Host path (`bind`, default) or named volume (`volume`, e.g. a per-project cache) → runtime path, read-only by
   * default.
   */
  mounts?: readonly RuntimeMount[];
  limits?: RuntimeLimits;
  /**
   * Host device nodes passed through at the same path (task 519); `readonly` = no writes to the device. `gid` = the
   * device's group on the host, added to the run user's groups so a non-root run can open it (the Docker runtime
   * looks it up when missing).
   */
  devices?: readonly { path: string; readonly: boolean; gid?: number }[];
  /**
   * GPUs the master gave the run (task VM-272): the vendor's passthrough on top of `devices` (which already hold their
   * render nodes). Docker: NVIDIA via `DeviceRequests` + `NVIDIA_VISIBLE_DEVICES` (by `index`), AMD adds `/dev/kfd`.
   * The host runtime has no GPU passthrough: the master refuses such runs there.
   */
  gpus?: readonly RuntimeGpu[];
  /** Labels for ownership (`vibem.run=<id>`); listing only shows labelled instances. */
  labels?: Readonly<Record<string, string>>;
  /** User inside the container (default: the image's user, non-root in `vibemachine-run`). */
  user?: string;
  /**
   * An owner's root workspace terminal (task 533): the container keeps Docker's default capability set and may gain
   * privileges (no `no-new-privileges`), so a root shell exec'd into it can run apt, dpkg and su. Never for agent runs.
   */
  rootShell?: boolean;
  /**
   * Full machine access (decision 67, task VM-36): Docker keeps its default capability set and allows privilege gains
   * (as {@link rootShell}); the host runtime drops `NoNewPrivileges` and gives the run user passwordless sudo through a
   * sudoers drop-in that lives exactly as long as the unit.
   */
  fullAccess?: boolean;
  /** DNS servers of the instance (node setting `runtime.dns`, task VM-134); absent = the runtime's default. */
  dns?: readonly string[];
  /** `host:ip` entries for the instance's `/etc/hosts` (node setting `runtime.extra_hosts`, task VM-134). */
  extraHosts?: readonly string[];
  /** Network: `bridge` (default), `none`, or a named network (per-run network policy, SPEC §17.26). Never `host`. */
  network?: string;
  /**
   * Restricted egress (network policy `allowlist`/`none`, SPEC §17.26): the run gets an internal network whose only
   * way out is an egress proxy that allows these hosts; `network` is ignored. See `RuntimeEgress`.
   */
  egress?: RuntimeEgress;
  /**
   * Shared session container (VM-2121, the global controller's chats): sessions with the same key run as processes in
   * one worker container instead of a container each. Runtimes without it, and a session that does not fit the shared
   * container (other image, mounts, network or files), start an instance of their own.
   */
  share?: { key: string };
}

export interface RuntimeGpu {
  vendor: 'nvidia' | 'amd' | 'intel' | 'other';
  /** The vendor tool's index (`nvidia-smi`); NVIDIA passthrough needs it. */
  index: number | null;
  /** Its render node (`/dev/dri/renderD128`). */
  path: string;
}

export interface RuntimeEgress {
  /** Allowed hosts: `example.com`, `*.example.com`, IPv4 literals and CIDRs. */
  allow: readonly string[];
  /**
   * TCP ports of the egress sidecar forwarded to `host:port` targets (e.g. the master API for clients without proxy
   * support). Inside the run the sidecar is reachable as `egressHost(runId)`.
   */
  forwards?: readonly { port: number; target: string }[];
  /**
   * More names of the sidecar inside the run's network (task VM-580: `vibem-master`, a name in the master's server
   * certificate, so git reaches the master's read proxy over TLS through the forward with the host name checked).
   */
  aliases?: readonly string[];
}

export interface RuntimeMount {
  source: string;
  target: string;
  readonly?: boolean;
  type?: 'bind' | 'volume';
  /**
   * The owner's host path (node mounts, task VM-135): a runtime never changes its ownership (the host runtime hands
   * other rw mounts to the run user).
   */
  keepOwner?: boolean;
}

export interface RuntimeExit {
  exitCode: number | null;
  signal?: string;
  /** Killed after the grace period of `stop`. */
  killed: boolean;
  /** Killed by the kernel for exceeding the memory limit (run failure reason `oom`). */
  oom?: boolean;
  /**
   * Processes/threads of the run (task VM-758), from the run image entrypoint's report of its cgroup: the high-water
   * mark (`pids.peak`, null where the kernel has none), the limit (`pids.max`, null = none) and how often the limit
   * refused a new process or thread (`pids.events` max).
   */
  pids?: { peak: number | null; limit: number | null; refused: number };
  /** The last stderr lines of the command (task VM-758; at most ~2 KB), for a crash or signal exit's reason. */
  stderrTail?: string;
}

export interface RuntimeHandle {
  /** Container id / unit name. */
  readonly id: string;
  /** Combined stdout/stderr lines. */
  output(): AsyncIterable<string>;
  wait(): Promise<RuntimeExit>;
  /** Graceful interrupt (SIGINT), then kill after `graceMs` (SPEC §6.1 step 7). */
  stop(graceMs: number): Promise<RuntimeExit>;
  /** More stdin for a session started with `stdinOpen` (false when stdin is closed or not open). */
  write?(data: string): boolean;
  /** Closes stdin of a session started with `stdinOpen` (idempotent). */
  endInput?(): void;
  /**
   * Runs a short command inside the running instance as its user (task 439: workshop auto-commit) and resolves with
   * its stdout. Rejects when the instance is gone.
   */
  exec?(argv: readonly string[]): Promise<string>;
  /**
   * Where the output consumed so far ends (VM-1673: the host runtime's byte offsets), for a later node process to
   * re-adopt the instance from exactly there; read after each line. Absent: lines are counted instead.
   */
  cursor?(): string;
}

export interface RuntimeInstance {
  id: string;
  runId: string | null;
  state: 'running' | 'exited';
  labels: Readonly<Record<string, string>>;
}

export interface Runtime extends Extension<RuntimeCapabilities> {
  /** `docker`, `host`, `fake`. */
  readonly name: string;
  start(spec: RuntimeSpec): Promise<RuntimeHandle>;
  /** Labelled instances this runtime manages. */
  list(): Promise<RuntimeInstance[]>;
  /**
   * Re-adopts an instance a previous node process started (VM-1661): its output after the first `skipLines` lines (or
   * after `cursor`, VM-1673), its exit, stop; `write`/`endInput` while the instance's stdin relay still takes input.
   * Runtimes whose instances die with the node process do not have it.
   */
  adopt?(
    id: string,
    opts?: { skipLines?: number; cursor?: string; stdinDir?: string },
  ): Promise<RuntimeHandle & { running: boolean }>;
  /** How an exited instance ended (VM-2285), leaving it as it is; exit code null = it was cut off, e.g. by a reboot. */
  exitOf?(id: string): Promise<Pick<RuntimeExit, 'exitCode' | 'oom'>>;
  /**
   * What this runtime cannot enforce of `spec` (task VM-2167: the macOS host runtime has no cgroups, no
   * NoNewPrivileges, no mount namespace): short phrases the run's stamp lists. Absent or empty = everything enforced.
   */
  isolationGaps?(spec: RuntimeSpec): string[];
}
