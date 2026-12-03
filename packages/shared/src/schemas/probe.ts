/**
 * The provisioning probe (SPEC §17.36, task 503): a small root service the bootstrap line installs on a new machine.
 * It registers once with its provisioning token, then keeps a WebSocket to the master (`/api/v1/probes/ws`), reports
 * what the machine is (inventory) and runs commands as root — only inside a provisioning/diagnostic session the master
 * opened on it, every command audited.
 */
import { z } from 'zod';
import { Timestamp, Ulid } from './common.js';
import { named } from './registry.js';

export const PROBE_PROTOCOL = 1;
export const PROBE_ARCH = ['arm64', 'amd64'] as const;
/** Limits of one command's captured output (bytes per stream) and runtime. */
export const PROBE_OUTPUT_MAX = 256 * 1024;
export const PROBE_EXEC_MAX_S = 3600;

const Short = z.string().max(200);

export const ProbeHello = named(
  'ProbeHello',
  z.object({
    proto: z.int().min(1),
    version: Short,
    hostname: Short,
    arch: z.enum(PROBE_ARCH),
    /** `PRETTY_NAME` of os-release. */
    os: Short,
  }),
);
export type ProbeHello = z.infer<typeof ProbeHello>;

/** `POST /probes/register` (public; the provisioning token is the credential and is used up). */
export const ProbeRegisterRequest = named(
  'ProbeRegisterRequest',
  z.object({ token: z.string().min(1).max(200), hello: ProbeHello }),
);
export type ProbeRegisterRequest = z.infer<typeof ProbeRegisterRequest>;

/** What the probe found on the machine (the provisioning plan starts from it, task 421). */
export const ProbeInventory = named(
  'ProbeInventory',
  z.object({
    collected_at: Timestamp,
    hostname: Short,
    arch: z.enum(PROBE_ARCH),
    kernel: Short,
    os: z.object({ id: Short, id_like: z.array(Short).max(10), name: Short, version: Short }),
    cpu: z.object({ count: z.int().min(0), model: Short }),
    memory_mb: z.int().min(0),
    swap_mb: z.int().min(0),
    /** Mounted filesystems (no pseudo filesystems). */
    filesystems: z.array(z.object({ mount: Short, fs: Short, size_gb: z.number(), free_gb: z.number() })).max(64),
    /** Block devices (`lsblk`): disks and their partitions; `mount` null = not mounted. */
    block_devices: z
      .array(
        z.object({
          name: Short,
          type: Short,
          size_gb: z.number(),
          mount: Short.nullable(),
          model: Short.nullable(),
        }),
      )
      .max(128),
    gpus: z.array(z.object({ vendor: Short, model: Short })).max(16),
    nvidia_driver: Short.nullable(),
    kvm: z.boolean(),
    /** A graphical session or display manager is active (desktop machine: keep its setup, no sleep while a node). */
    desktop: z.boolean(),
    ssh: z.boolean(),
    runtimes: z.object({ docker: Short.nullable(), podman: Short.nullable(), nix: Short.nullable() }),
    network: z.array(z.object({ name: Short, addresses: z.array(Short).max(16) })).max(32),
    /** Problems while collecting (a missing tool is not an error: its field stays empty). */
    notes: z.array(z.string().max(500)).max(20),
  }),
);
export type ProbeInventory = z.infer<typeof ProbeInventory>;

export const ProbeStatus = z.enum(['connected', 'disconnected']);

export const Probe = named(
  'Probe',
  z.object({
    id: Ulid,
    name: z.string(),
    hostname: z.string(),
    arch: z.enum(PROBE_ARCH),
    os: z.string(),
    version: z.string(),
    status: ProbeStatus,
    inventory: ProbeInventory.nullable(),
    /** Sessions allowed to run commands on it now (provisioning/diagnostics). */
    sessions: z.array(z.string()),
    created_at: Timestamp,
    last_seen_at: Timestamp.nullable(),
    /** The run's test machine this probe runs in (task VM-535): that run drives its provisioning; absent/null = none. */
    test_machine: z.object({ run_id: Ulid, id: z.string() }).nullable().optional(),
  }),
);
export type Probe = z.infer<typeof Probe>;

export const ProbeRegistered = named('ProbeRegistered', z.object({ probe: Probe, secret: z.string() }));
export type ProbeRegistered = z.infer<typeof ProbeRegistered>;

/** A command: an argv (no shell) or a script for `sh -c`. */
export const ProbeCommand = z.union([
  z.object({ argv: z.array(z.string().max(4096)).min(1).max(256) }),
  z.object({
    script: z
      .string()
      .min(1)
      .max(64 * 1024),
  }),
]);
export type ProbeCommand = z.infer<typeof ProbeCommand>;

export const MasterToProbeMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('welcome'), probe_id: Ulid, name: z.string() }),
  z.object({ type: z.literal('session.open'), session_id: z.string().min(1).max(100) }),
  z.object({ type: z.literal('session.close'), session_id: z.string().min(1).max(100) }),
  z.object({
    type: z.literal('exec'),
    request_id: z.string().min(1).max(100),
    session_id: z.string().min(1).max(100),
    command: ProbeCommand,
    timeout_s: z.int().min(1).max(PROBE_EXEC_MAX_S),
  }),
  z.object({ type: z.literal('inventory.request') }),
]);
export type MasterToProbeMessage = z.infer<typeof MasterToProbeMessage>;

export const ProbeExecResult = named(
  'ProbeExecResult',
  z.object({
    ok: z.boolean(),
    exit_code: z.int().nullable(),
    signal: z.string().nullable(),
    timed_out: z.boolean(),
    stdout: z.string(),
    stderr: z.string(),
    /** Output beyond `PROBE_OUTPUT_MAX` was dropped. */
    truncated: z.boolean(),
    /** Why it did not run (refused outside a session, spawn failure). */
    error: z.string().nullable(),
  }),
);
export type ProbeExecResult = z.infer<typeof ProbeExecResult>;

export const ProbeToMasterMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello'), hello: ProbeHello }),
  z.object({ type: z.literal('inventory'), inventory: ProbeInventory }),
  z.object({
    type: z.literal('exec.output'),
    request_id: z.string().max(100),
    stream: z.enum(['stdout', 'stderr']),
    data: z.string().max(64 * 1024),
  }),
  z.object({ type: z.literal('exec.result'), request_id: z.string().max(100), result: ProbeExecResult }),
]);
export type ProbeToMasterMessage = z.infer<typeof ProbeToMasterMessage>;

export const PROBE_WS_CLOSE = { badMessage: 4400, noHello: 4408, replaced: 4409, protocol: 4426 } as const;
