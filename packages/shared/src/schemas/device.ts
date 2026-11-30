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

/** Stable device match: vendor:product:serial, never `/dev/sdX`. */
export const DeviceMatch = named(
  'DeviceMatch',
  z.object({
    vendor: z.string().optional(),
    product: z.string().optional(),
    serial: z.string().optional(),
    path: z.string().optional(),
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
    })
    .partial(),
);
export type DevicePatch = z.input<typeof DevicePatch>;

/**
 * A device as a node discovers it (task 518): reported in every heartbeat (`devices`), registered by the master per
 * node. `match` identifies it across replugs: vendor:product:serial, or vendor:product + the USB port (`path`, the sysfs
 * port like `1-1.2`) when it has no serial; never the `/dev` name.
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
  }),
);
export type DiscoveredDevice = z.infer<typeof DiscoveredDevice>;
