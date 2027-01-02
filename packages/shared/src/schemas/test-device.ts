/**
 * Test devices (SPEC §4.8, task VM-3120): one registry for every real device runs test on, whatever connects it. A task
 * asks for one by its name in `requirements.devices`, one run at a time holds it. What differs between connection types
 * is in {@link TestDeviceConnection} here, in `test-devices.ts` (texts) and in the master's adapters.
 */
import { z } from 'zod';
import { Timestamp, Ulid, Version } from './common.js';
import { SecretInput, SecretName } from './misc.js';
import { named } from './registry.js';

/** The name tasks ask for: it is matched like a device label, so no commas (the task form splits on them). */
export const TestDeviceName = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/, 'letters, digits, spaces, dots, dashes and underscores');

/** A host name or IP address; never starts with a dash (it ends up on ssh command lines). */
export const TestDeviceHost = z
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

const Port = z.int().min(1).max(65535);

/** How runs reach a device. A new type is one more member here, one entry in `CONNECTIONS` and one master adapter. */
export const TEST_DEVICE_CONNECTIONS = ['ssh', 'adb_wifi', 'adb_usb', 'node'] as const;
export const TestDeviceConnectionType = named('TestDeviceConnectionType', z.enum(TEST_DEVICE_CONNECTIONS));
export type TestDeviceConnectionType = z.infer<typeof TestDeviceConnectionType>;

/** `device_id` is a device a node discovered (`GET /nodes/:id/devices`): the run is placed on that node. */
export const TestDeviceConnection = named(
  'TestDeviceConnection',
  z.discriminatedUnion('type', [
    z.strictObject({
      type: z.literal('ssh'),
      host: TestDeviceHost,
      port: Port.default(22),
      username: Username.default(''),
    }),
    z.strictObject({ type: z.literal('adb_wifi'), host: TestDeviceHost, port: Port.default(5555) }),
    z.strictObject({ type: z.literal('adb_usb'), device_id: Ulid }),
    z.strictObject({ type: z.literal('node'), device_id: Ulid }),
  ]),
  'SSH, Android over Wi-Fi or USB (ADB), or another device attached to a node',
);
export type TestDeviceConnection = z.infer<typeof TestDeviceConnection>;

/** What the device says about itself, as far as it could be read; every value comes from the device. */
export const TestDeviceFacts = named(
  'TestDeviceFacts',
  z.object({
    model: z.string().max(200).nullable(),
    /** `android`, `linux`, … (lower case). */
    os: z.string().max(100).nullable(),
    os_version: z.string().max(200).nullable(),
    /** Android API level. */
    api_level: z.int().min(1).max(10_000).nullable(),
    /** As Docker and nodes name it: `arm64`, `amd64`, `arm`. */
    arch: z.string().max(50).nullable(),
    /** `1080x2400`. */
    screen: z.string().max(50).nullable(),
    battery_percent: z.int().min(0).max(100).nullable(),
    free_mb: z.int().min(0).nullable(),
  }),
);
export type TestDeviceFacts = z.infer<typeof TestDeviceFacts>;

const Label = z
  .string()
  .trim()
  .min(1)
  .max(50)
  .regex(/^[A-Za-z0-9][A-Za-z0-9 ._=-]*$/, 'letters, digits, spaces, dots, dashes, underscores and =');

const FactWord = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(50)
  .regex(/^[a-z0-9][a-z0-9._-]*$/, 'letters, digits, dots, dashes and underscores');

/**
 * A test device asked for by what it is instead of by its name (VM-3129): every key given has to fit, the run gets one
 * device exclusively. Its text form (`os=android, api>=30`) is in `test-devices.ts`.
 */
export const TestDeviceRequirement = named(
  'TestDeviceRequirement',
  z
    .strictObject({
      os: FactWord.optional(),
      arch: FactWord.optional(),
      /** Compared number by number: `13.1` is at least `13`. */
      min_os_version: z
        .string()
        .trim()
        .max(50)
        .regex(/^\d+(?:\.\d+)*$/, 'a version like 14 or 24.04')
        .optional(),
      min_api_level: z.int().min(1).max(10_000).optional(),
      /** All of them; upper and lower case are the same. */
      labels: z.array(Label).min(1).max(30).optional(),
    })
    .refine((r) => Object.values(r).some((v) => v !== undefined), { message: 'Name at least one property' }),
  'A test device by its properties: each run gets one free device that fits',
);
export type TestDeviceRequirement = z.infer<typeof TestDeviceRequirement>;

/** Most devices one task asks for by their properties. */
export const MAX_TEST_DEVICE_REQUIREMENTS = 10;

export const TestDevice = named(
  'TestDevice',
  z.object({
    id: Ulid,
    version: Version,
    name: z.string(),
    connection: TestDeviceConnection,
    /** Vault secret (password, SSH or ADB private key); its value reaches only the run holding the device. */
    credential: SecretName.nullable(),
    labels: z.array(z.string()),
    /** Firmware, what must not be touched: shown to the run that gets the device. */
    notes: z.string(),
    allowed_projects: z.array(Ulid),
    all_projects: z.boolean(),
    facts: TestDeviceFacts.nullable(),
    facts_at: Timestamp.nullable(),
    /** Whether it answered the last checks (attached devices: plugged in); null = not checked yet. */
    online: z.boolean().nullable(),
    last_seen_at: Timestamp.nullable(),
    lock_run_id: Ulid.nullable(),
    owner_use: DeviceOwnerUse.nullable(),
  }),
  'A test device runs reserve (SPEC §4.8)',
);
export type TestDevice = z.infer<typeof TestDevice>;

/** A device as the API shows it: with who holds it (a lock of an ended run is not shown). */
export const TestDeviceView = named(
  'TestDeviceView',
  TestDevice.extend({
    /** The node an attached device hangs on; null for one on the network. */
    node: z.object({ id: Ulid, name: z.string() }).nullable(),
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
export type TestDeviceView = z.infer<typeof TestDeviceView>;

/** A device a node found and nobody registered (task VM-3128): `connection` is ready for `POST /test-devices`. */
export const TestDeviceProposal = named(
  'TestDeviceProposal',
  z.object({
    /** What it calls itself, as far as a name may hold it; the owner may pick another. */
    name: z.string(),
    connection: TestDeviceConnection,
    /** Android's serial number; null for other machines. */
    serial: z.string().nullable(),
    /** The node that found it. */
    node: z.object({ id: Ulid, name: z.string() }),
  }),
);
export type TestDeviceProposal = z.infer<typeof TestDeviceProposal>;

const fields = {
  name: TestDeviceName,
  connection: TestDeviceConnection,
  credential: SecretInput.nullable(),
  labels: z.array(Label).max(30),
  notes: z.string().max(4000),
  /** Project ids or slugs; replaces the list. */
  allowed_projects: z.array(z.string().min(1)),
  all_projects: z.boolean(),
};

/** `POST /test-devices` */
export const TestDeviceCreate = named(
  'TestDeviceCreate',
  z.strictObject({
    ...fields,
    credential: fields.credential.default(null),
    labels: fields.labels.default([]),
    notes: fields.notes.default(''),
    allowed_projects: fields.allowed_projects.default([]),
    all_projects: fields.all_projects.default(false),
  }),
);
export type TestDeviceCreate = z.input<typeof TestDeviceCreate>;

/** `PATCH /test-devices/:dev` */
export const TestDevicePatch = named('TestDevicePatch', z.strictObject(fields).partial());
export type TestDevicePatch = z.input<typeof TestDevicePatch>;

/** `POST /test-devices/:dev/use` */
export const TestDeviceUse = named(
  'TestDeviceUse',
  z.strictObject({
    in_use: z.boolean(),
    /** When the device is free again by itself; without it the owner releases it. */
    until: Timestamp.nullable().optional(),
    note: z.string().trim().max(200).optional(),
  }),
);
export type TestDeviceUse = z.input<typeof TestDeviceUse>;

/** `GET /test-devices/:dev/connection`: only for the run holding the device. */
export const TestDeviceAccess = named(
  'TestDeviceAccess',
  z.object({
    name: z.string(),
    connection: TestDeviceConnection,
    /** `adb -s <serial>`; null for devices that are not reached over ADB. */
    adb_serial: z.string().nullable(),
    /** Its device node in the run (`/dev/ttyUSB0`); null for one on the network. */
    dev_path: z.string().nullable(),
    /** The password or private key; null when the device has none. */
    secret: z.string().nullable(),
    notes: z.string(),
  }),
);
export type TestDeviceAccess = z.infer<typeof TestDeviceAccess>;

/** `POST /test-devices/:dev/authorize`: the device learns VibeMachine's ADB key. */
export const TestDeviceAuthorize = named(
  'TestDeviceAuthorize',
  z.strictObject({
    /** Android 11+ "Pair device with pairing code": the port and code its dialog shows. Without it the device asks. */
    pairing: z
      .strictObject({
        port: Port,
        code: z
          .string()
          .trim()
          .regex(/^\d{6}$/, 'six digits'),
      })
      .optional(),
  }),
);
export type TestDeviceAuthorize = z.input<typeof TestDeviceAuthorize>;

/** `Lab Board` → `VIBEM_DEVICE_LAB_BOARD_CREDENTIAL`: the session variable with the device's credential. */
export function testDeviceEnv(name: string): string {
  return `VIBEM_DEVICE_${name
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')}_CREDENTIAL`;
}
