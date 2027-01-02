import { z } from 'zod';
import { Timestamp, Ulid, Version } from './common.js';
import { named } from './registry.js';

/** SPEC §4.8 */
export const DEVICE_KINDS = ['usb', 'block', 'serial', 'kvm', 'gpu', 'other'] as const;
export const DeviceKind = named('DeviceKind', z.enum(DEVICE_KINDS));
export type DeviceKind = z.infer<typeof DeviceKind>;

export const DEVICE_PROTECTS = ['none', 'readonly', 'no-format'] as const;
export const DeviceProtect = named('DeviceProtect', z.enum(DEVICE_PROTECTS));
export type DeviceProtect = z.infer<typeof DeviceProtect>;

/** GPU vendors (SPEC §4.8). */
export const GPU_VENDORS = ['nvidia', 'amd', 'intel', 'other'] as const;

/**
 * What discovery knows about a GPU (SPEC §4.8, task VM-189): vendor, model, VRAM (null = unknown or shared system
 * memory), driver, the vendor tool's index (`nvidia-smi` / `rocm-smi`), and why runs cannot use it on this node
 * (`unavailable`: the container runtime or kernel driver it needs is missing; null = usable once exposed).
 */
export const GpuInfo = named(
  'GpuInfo',
  z.object({
    vendor: z.enum(GPU_VENDORS),
    model: z.string().max(200),
    vram_mb: z.number().nullable(),
    driver: z.string().max(100).nullable(),
    index: z.int().min(0).nullable(),
    unavailable: z.string().max(300).nullable(),
  }),
);
export type GpuInfo = z.infer<typeof GpuInfo>;

/** How runs get a GPU (SPEC §4.8, task VM-271): one run at a time (`exclusive`, the default) or time-shared. */
export const GPU_SHARES = ['exclusive', 'shared'] as const;
export const GpuShare = named('GpuShare', z.enum(GPU_SHARES));
export type GpuShare = z.infer<typeof GpuShare>;

/** Most runs one shared GPU takes at once (`max_shared_runs`). */
export const MAX_SHARED_RUNS_LIMIT = 64;

/**
 * GPUs a run asks for (SPEC §4.7.1/§4.8, task VM-271): `count` GPUs of the node, optionally of one vendor and with at
 * least `min_vram_mb` VRAM each. `vram_mb` is the run's VRAM limit (monitored, VM-191); a GPU with less VRAM than it
 * does not count either. From the config `resources.limits.gpu` or a task's `requirements.gpu`.
 */
export const GpuRequest = named(
  'GpuRequest',
  z.object({
    count: z.int().min(1).max(16),
    vendor: z.enum(GPU_VENDORS).optional(),
    min_vram_mb: z.int().min(1).optional(),
    vram_mb: z.int().min(1).optional(),
  }),
);
export type GpuRequest = z.infer<typeof GpuRequest>;

/** Stable device match: vendor:product:serial, never `/dev/sdX`. */
export const DeviceMatch = named(
  'DeviceMatch',
  z.object({
    vendor: z.string().optional(),
    product: z.string().optional(),
    serial: z.string().optional(),
    /** Where it is plugged in (the USB port, a GPU's PCI address); with a serial number only where it was seen last. */
    path: z.string().optional(),
    /** Set by the master: several devices of the node have this serial number, so `path` tells them apart (VM-3109). */
    serial_shared: z.boolean().optional(),
    /** Which part of its USB device a disk or serial port is: interface (`1.1`), disks with their LUN (`1.0:0:0:1`). */
    unit: z.string().optional(),
    /** Set by the master: the USB device has several parts of this kind, so `unit` tells them apart (VM-3202). */
    multi_unit: z.boolean().optional(),
  }),
);
export type DeviceMatch = z.infer<typeof DeviceMatch>;

export const Device = named(
  'Device',
  z.object({
    id: Ulid,
    version: Version,
    node_id: Ulid,
    kind: DeviceKind,
    match: DeviceMatch,
    label: z.string(),
    /** What discovery calls it (`SanDisk Cruzer Blade`, `FT232R USB UART`); the owner's `label` wins in the UI. */
    name: z.string(),
    /** Its device node on the host while connected (`/dev/sdb`, `/dev/ttyUSB0`, `/dev/bus/usb/001/004`). */
    dev_path: z.string().nullable(),
    /** Last heartbeat that reported it. */
    last_seen_at: Timestamp.nullable(),
    connected: z.boolean(),
    /** May be passed into containers. */
    expose: z.boolean(),
    exclusive: z.boolean(),
    protect: DeviceProtect,
    /**
     * Projects whose runs may get it (task 521): their ids, or every project when `all_projects`. Exposed devices reach
     * no run until the owner picks (secrets-style allowlist; a run's task can name any label).
     */
    allowed_projects: z.array(Ulid),
    all_projects: z.boolean(),
    lock_run_id: Ulid.nullable(),
    /**
     * How runs get this GPU (kind `gpu`, task VM-271): `exclusive` (default) = one run at a time, locked like an exclusive
     * device (`lock_run_id`); `shared` = up to `max_shared_runs` runs at once (`shared_run_ids`). Ignored for other kinds.
     */
    share: GpuShare,
    /** Shared GPUs: most runs at once (null = 1 until the owner sets it). */
    max_shared_runs: z.int().min(1).max(MAX_SHARED_RUNS_LIMIT).nullable(),
    /** Runs that hold this shared GPU (an ended run's entry is stale). */
    shared_run_ids: z.array(Ulid),
    /** GPU facts from discovery (kind `gpu`, task VM-189); null for other devices and before the first report. */
    gpu: GpuInfo.nullable().optional(),
  }),
  'A hardware device of a node (SPEC §4.8)',
);
export type Device = z.infer<typeof Device>;

/** `PATCH /nodes/:id/devices/:dev` */
export const DevicePatch = named(
  'DevicePatch',
  z
    .object({
      label: z.string(),
      expose: z.boolean(),
      exclusive: z.boolean(),
      protect: DeviceProtect,
      /** Project ids or slugs; replaces the list. */
      allowed_projects: z.array(z.string().min(1)),
      all_projects: z.boolean(),
      /** GPUs only (task VM-271). */
      share: GpuShare,
      /** GPUs only; null = back to 1. */
      max_shared_runs: z.int().min(1).max(MAX_SHARED_RUNS_LIMIT).nullable(),
    })
    .partial(),
);
export type DevicePatch = z.input<typeof DevicePatch>;

/**
 * A device as a node discovers it (task 518): reported in every heartbeat (`devices`), registered by the master per
 * node. `match` identifies it across replugs: vendor:product:serial, or vendor:product + the USB port (`path`, the sysfs
 * port like `1-1.2`) when it has no serial or shares it with another device; never the `/dev` name.
 */
export const DiscoveredDevice = named(
  'DiscoveredDevice',
  z.object({
    kind: DeviceKind,
    match: DeviceMatch,
    name: z.string().max(200),
    dev_path: z.string().max(200).nullable(),
    size_mb: z.number().optional(),
    gpu: GpuInfo.optional(),
    /** An Android device with USB debugging on: one of its USB interfaces speaks ADB (task VM-3128). */
    adb: z.boolean().optional(),
  }),
);
export type DiscoveredDevice = z.infer<typeof DiscoveredDevice>;

/**
 * What announced itself on a node's network by mDNS (task VM-3128, SPEC §4.8): `adb_tls` = wireless debugging of Android
 * 11+, `adb` = ADB over TCP of older ones, `ssh` = an SSH server. Said by the device, not checked.
 */
export const NetworkFinding = named(
  'NetworkFinding',
  z.object({
    service: z.enum(['adb_tls', 'adb', 'ssh']),
    host: z.ipv4(),
    port: z.int().min(1).max(65535),
    /** Its name in the announcement; for Android `adb-<serial number>[-<random>]`. */
    instance: z.string().max(100),
    name: z.string().max(100),
  }),
);
export type NetworkFinding = z.infer<typeof NetworkFinding>;
