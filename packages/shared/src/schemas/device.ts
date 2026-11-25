import { z } from 'zod';
import { Ulid, Version } from './common.js';
import { named } from './registry.js';

/** SPEC §4.8 */
export const DEVICE_KINDS = ['usb', 'block', 'serial', 'kvm', 'gpu', 'other'] as const;
export const DeviceKind = named('DeviceKind', z.enum(DEVICE_KINDS));
export type DeviceKind = z.infer<typeof DeviceKind>;

export const DEVICE_PROTECTS = ['none', 'readonly', 'no-format'] as const;
export const DeviceProtect = named('DeviceProtect', z.enum(DEVICE_PROTECTS));
export type DeviceProtect = z.infer<typeof DeviceProtect>;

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
    connected: z.boolean(),
    /** May be passed into containers. */
    expose: z.boolean(),
    exclusive: z.boolean(),
    protect: DeviceProtect,
    lock_run_id: Ulid.nullable(),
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
    })
    .partial(),
);
export type DevicePatch = z.input<typeof DevicePatch>;
