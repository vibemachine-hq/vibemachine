/**
 * What the master does per connection type of a test device (task VM-3120, SPEC §4.8). Reservation, "in use" marks,
 * credentials and the UI are the same for all; a new type is an adapter here and its texts in `CONNECTIONS`
 * (`packages/shared/src/test-devices.ts`).
 */
import { connect } from 'node:net';
import type { Device, TestDeviceConnection, TestDeviceConnectionType } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { AdbTool } from './adb.js';

type Of<T extends TestDeviceConnectionType> = Extract<TestDeviceConnection, { type: T }>;

export interface TestDeviceAdapter<C extends TestDeviceConnection = TestDeviceConnection> {
  /** Whether a run could use the device now. */
  check(c: C): Promise<boolean>;
  /** Missed checks in a row after which it is offline. */
  misses: number;
  /** Throws when the connection cannot work. */
  validate?(c: C): void;
  /** Has the device learn the key; returns the output of `FACTS_SCRIPT`. */
  authorize?(c: C, key: string, pairing?: { port: number; code: string }): Promise<string>;
}

export type TestDeviceAdapters = { [T in TestDeviceConnectionType]: TestDeviceAdapter<Of<T>> };

/** Whether something accepts TCP connections at `host:port`. */
export type PortCheck = (host: string, port: number) => Promise<boolean>;

const CONNECT_TIMEOUT_MS = 5_000;

export const tcpCheck: PortCheck = (host, port) =>
  new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });

/** Node devices that can be a test device; GPUs and KVM are shared and asked for in other ways. */
export const ATTACHABLE_KINDS: ReadonlySet<Device['kind']> = new Set(['usb', 'serial', 'block', 'other']);

export function testDeviceAdapters(deps: {
  repos: Pick<Repositories, 'devices' | 'nodes'>;
  tcp: PortCheck;
  adb: AdbTool;
}): TestDeviceAdapters {
  const { devices, nodes } = deps.repos;
  const device = (id: string): Device => {
    const d = devices.get(id);
    if (!d) throw HttpError.badRequest('connection.device_id: no node has this device');
    if (!ATTACHABLE_KINDS.has(d.kind)) throw HttpError.badRequest(`a ${d.kind} device cannot be a test device`);
    return d;
  };
  // One missed check over the network is no news: devices on Wi-Fi drop a connection now and then.
  const network = { check: (c: { host: string; port: number }) => deps.tcp(c.host, c.port), misses: 2 };
  const attached = {
    check: (c: { device_id: string }) => {
      const d = devices.get(c.device_id);
      return Promise.resolve(!!d?.connected && !!d.dev_path && nodes.get(d.node_id)?.status === 'ready');
    },
    misses: 1,
  };
  return {
    ssh: network,
    adb_wifi: {
      ...network,
      authorize: (c, key, pairing) => deps.adb.authorize({ host: c.host, port: c.port, key, pairing }),
    },
    adb_usb: {
      ...attached,
      validate: (c) => {
        const d = device(c.device_id);
        if (d.kind !== 'usb' || !d.match.serial) {
          throw HttpError.badRequest('ADB over USB needs a USB device with a serial number');
        }
      },
    },
    node: { ...attached, validate: (c) => void device(c.device_id) },
  };
}
