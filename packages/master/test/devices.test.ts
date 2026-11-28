// Devices of nodes (task 518): the heartbeat's discovered list → one Device per identity, replug/unplug with events,
// owner settings kept across replugs, GET/PATCH /nodes/:id/devices.
import type { Device, DiscoveredDevice, Node } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let tokens: TokenService;
let node: Node;

beforeEach(async () => {
  db = memoryDb();
  tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
  node = db.repos.nodes.create({ name: 'pi', arch: 'arm64' });
});
afterEach(async () => {
  await app.close();
  db.close();
});

const STICK: DiscoveredDevice = {
  kind: 'block',
  match: { vendor: '0781', product: '5567', serial: '4C530001' },
  name: 'SanDisk Cruzer Blade (30 GB)',
  dev_path: '/dev/sda',
  size_mb: 30533,
};
const SERIAL: DiscoveredDevice = {
  kind: 'serial',
  match: { vendor: '0403', product: '6001', path: '1-2' },
  name: 'FTDI FT232R USB UART',
  dev_path: '/dev/ttyUSB0',
};

/** A heartbeat as the node sends it (the WS handler; the protocol itself is covered by the node e2e tests). */
const heartbeat = (devices: DiscoveredDevice[]) =>
  (app.nodes as unknown as { onHeartbeat(id: string, hb: object): void }).onHeartbeat(node.id, {
    at: new Date().toISOString(),
    cpus: 4,
    devices,
  });

const call = async (method: 'GET' | 'PATCH', url: string, payload?: object, token = owner) => {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}` },
    payload,
  });
  return { status: res.statusCode, body: res.json() as never };
};
const list = async () => ((await call('GET', `/nodes/${node.name}/devices`)).body as { items: Device[] }).items;
const events = (type: string) => db.repos.events.list().filter((e) => e.type === type);

describe('node devices (task 518)', () => {
  it('registers discovered devices, unexposed; the stored heartbeat does not keep the list', async () => {
    heartbeat([STICK, SERIAL]);
    const items = await list();
    expect(items.map((d) => [d.kind, d.name, d.dev_path, d.connected, d.expose, d.protect])).toEqual([
      ['block', 'SanDisk Cruzer Blade (30 GB)', '/dev/sda', true, false, 'none'],
      ['serial', 'FTDI FT232R USB UART', '/dev/ttyUSB0', true, false, 'none'],
    ]);
    expect(events('device.connected')).toHaveLength(2);
    expect(db.repos.nodes.get(node.id)!.last_heartbeat).not.toHaveProperty('devices');
    // The node view lists them too.
    const view = (await call('GET', `/nodes/${node.id}`)).body as Node;
    expect(view.devices.map((d) => d.kind).sort()).toEqual(['block', 'serial']);
    // The same list again changes nothing.
    heartbeat([STICK, SERIAL]);
    expect(await list()).toHaveLength(2);
    expect(events('device.connected')).toHaveLength(2);
  });

  it('unplug and replug (another /dev name) keep the device and its owner settings', async () => {
    heartbeat([STICK]);
    const [stick] = await list();
    const patched = await call('PATCH', `/nodes/pi/devices/${stick!.id}`, {
      label: 'backup stick',
      expose: true,
      exclusive: true,
      protect: 'readonly',
    });
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({ label: 'backup stick', expose: true, exclusive: true, protect: 'readonly' });
    heartbeat([]);
    expect(await list()).toMatchObject([{ id: stick!.id, connected: false, dev_path: null }]);
    expect(events('device.disconnected')[0]!.summary).toBe('block device "backup stick" was unplugged from pi');
    heartbeat([{ ...STICK, dev_path: '/dev/sdb' }]);
    expect(await list()).toMatchObject([
      {
        id: stick!.id,
        connected: true,
        dev_path: '/dev/sdb',
        label: 'backup stick',
        expose: true,
        protect: 'readonly',
      },
    ]);
    // Events are listed newest first.
    expect(events('device.connected').map((e) => e.summary)).toEqual([
      'block device "backup stick" is back on pi',
      'block device "SanDisk Cruzer Blade (30 GB)" appeared on pi',
    ]);
  });

  it('a device without a serial is told apart by its USB port', async () => {
    heartbeat([SERIAL, { ...SERIAL, match: { ...SERIAL.match, path: '1-3' }, dev_path: '/dev/ttyUSB1' }]);
    expect((await list()).map((d) => d.dev_path)).toEqual(['/dev/ttyUSB0', '/dev/ttyUSB1']);
  });

  it('only the owner changes settings; a device of another node is not found; bad values are refused', async () => {
    heartbeat([STICK]);
    const [stick] = await list();
    const other = db.repos.nodes.create({ name: 'x86', arch: 'amd64' });
    expect((await call('PATCH', `/nodes/${other.id}/devices/${stick!.id}`, { expose: true })).status).toBe(404);
    expect((await call('PATCH', `/nodes/pi/devices/${stick!.id}`, { protect: 'wipe' })).status).toBe(400);
    expect((await call('PATCH', `/nodes/pi/devices/${stick!.id}`, { label: 'x'.repeat(101) })).status).toBe(400);
    const ctl = tokens.create({ scope: 'controller:global' }).secret;
    expect((await call('PATCH', `/nodes/pi/devices/${stick!.id}`, { expose: true }, ctl)).status).toBe(403);
    expect((await call('GET', '/nodes/nope/devices')).status).toBe(404);
    expect((await list())[0]!.expose).toBe(false);
  });
});
