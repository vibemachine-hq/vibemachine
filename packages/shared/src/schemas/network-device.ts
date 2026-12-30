/**
 * Network test devices (SPEC §4.8, task VM-3120): devices runs reach over the network (SSH) instead of through a node.
 * They sit beside node devices: a task asks for one by its name in `requirements.devices`, one run at a time holds it.
 */
import { z } from 'zod';
import { Timestamp, Ulid, Version } from './common.js';
import { SecretInput, SecretName } from './misc.js';
import { named } from './registry.js';

/** The name tasks ask for: it is matched like a device label, so no commas (the task form splits on them). */
export const NetworkDeviceName = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/, 'letters, digits, spaces, dots, dashes and underscores');

/** A host name or IP address; never starts with a dash (it ends up on ssh command lines). */
export const NetworkDeviceHost = z
  .string()
  .trim()
  .max(253)
  .regex(/^(?:[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?|[0-9A-Fa-f:]*:[0-9A-Fa-f:.]+)$/, 'a host name or IP address');

const Username = z
  .string()
  .trim()
  .max(64)
  .regex(/^(?:[A-Za-z0-9_][A-Za-z0-9._-]*)?$/, 'a login name');

/** "In use by me": the owner has the device in hand; no new run gets it until `until` (null = until released). */
export const DeviceOwnerUse = named(
  'DeviceOwnerUse',
  z.object({ since: Timestamp, until: Timestamp.nullable(), note: z.string() }),
);
export type DeviceOwnerUse = z.infer<typeof DeviceOwnerUse>;

export const NetworkDevice = named(
  'NetworkDevice',
  z.object({
    id: Ulid,
    version: Version,
    name: z.string(),
    host: z.string(),
    port: z.int().min(1).max(65535),
    username: z.string(),
    /** Name of the vault secret (password or SSH private key); its value reaches only the run holding the device. */
    credential: SecretName.nullable(),
    /** Firmware, what must not be touched: shown to the run that gets the device. */
    notes: z.string(),
    allowed_projects: z.array(Ulid),
    all_projects: z.boolean(),
    /** Whether its port answered the master's last checks; null = not checked yet. */
    online: z.boolean().nullable(),
    last_seen_at: Timestamp.nullable(),
    lock_run_id: Ulid.nullable(),
    owner_use: DeviceOwnerUse.nullable(),
  }),
  'A test device reached over the network (SPEC §4.8)',
);
export type NetworkDevice = z.infer<typeof NetworkDevice>;

/** A device as the API shows it: with who holds it (a lock of an ended run is not shown). */
export const NetworkDeviceView = named(
  'NetworkDeviceView',
  NetworkDevice.extend({
    holder: z
      .object({
        run_id: Ulid,
        project_id: Ulid,
        project: z.string().nullable(),
        task_key: z.string().nullable(),
      })
      .nullable(),
  }),
);
export type NetworkDeviceView = z.infer<typeof NetworkDeviceView>;

const fields = {
  name: NetworkDeviceName,
  host: NetworkDeviceHost,
  port: z.int().min(1).max(65535),
  username: Username,
  credential: SecretInput.nullable(),
  notes: z.string().max(4000),
  /** Project ids or slugs; replaces the list. */
  allowed_projects: z.array(z.string().min(1)),
  all_projects: z.boolean(),
};

/** `POST /network-devices` */
export const NetworkDeviceCreate = named(
  'NetworkDeviceCreate',
  z.strictObject({
    ...fields,
    port: fields.port.default(22),
    username: fields.username.default(''),
    credential: fields.credential.default(null),
    notes: fields.notes.default(''),
    allowed_projects: fields.allowed_projects.default([]),
    all_projects: fields.all_projects.default(false),
  }),
);
export type NetworkDeviceCreate = z.input<typeof NetworkDeviceCreate>;

/** `PATCH /network-devices/:dev` */
export const NetworkDevicePatch = named('NetworkDevicePatch', z.strictObject(fields).partial());
export type NetworkDevicePatch = z.input<typeof NetworkDevicePatch>;

/** `POST /network-devices/:dev/use` */
export const NetworkDeviceUse = named(
  'NetworkDeviceUse',
  z.strictObject({
    in_use: z.boolean(),
    /** When the device is free again by itself; without it the owner releases it. */
    until: Timestamp.nullable().optional(),
    note: z.string().trim().max(200).optional(),
  }),
);
export type NetworkDeviceUse = z.input<typeof NetworkDeviceUse>;

/** `GET /network-devices/:dev/credential`: only for the run holding the device. */
export const NetworkDeviceCredential = named(
  'NetworkDeviceCredential',
  z.object({
    host: z.string(),
    port: z.int(),
    username: z.string(),
    /** The password or private key; null when the device has none. */
    secret: z.string().nullable(),
  }),
);
export type NetworkDeviceCredential = z.infer<typeof NetworkDeviceCredential>;

/** `Lab Board` → `VIBEM_DEVICE_LAB_BOARD_CREDENTIAL`: the session variable with the device's credential. */
export function networkDeviceEnv(name: string): string {
  return `VIBEM_DEVICE_${name
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')}_CREDENTIAL`;
}
