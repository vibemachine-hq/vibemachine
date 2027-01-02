// Devices of nodes (task 518): the heartbeat's discovered list → one Device per identity, replug/unplug with events,
// owner settings kept across replugs, GET/PATCH /nodes/:id/devices.
import type { Device, DiscoveredDevice, Node } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { DeviceService } from '../src/nodes/devices.js';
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

  it('stores GPU facts and follows their changes; other devices have none (task VM-189)', async () => {
    const gpu = {
      vendor: 'nvidia' as const,
      model: 'NVIDIA GeForce RTX 4060 Ti',
      vram_mb: 16380,
      driver: 'nvidia 550.54.14',
      index: 0,
      unavailable: 'Docker has no nvidia runtime: install nvidia-container-toolkit',
    };
    const GPU: DiscoveredDevice = {
      kind: 'gpu',
      match: { vendor: '10de', product: '2786', path: '0000:01:00.0' },
      name: 'NVIDIA 0x2786 (nvidia)',
      dev_path: '/dev/dri/renderD128',
      gpu,
    };
    heartbeat([GPU, SERIAL]);
    const [g, serial] = await list();
    expect(g!.gpu).toEqual(gpu);
    expect(serial!.gpu).toBeNull();
    // The owner installs the toolkit: the next report clears the reason on the same device.
    heartbeat([{ ...GPU, gpu: { ...gpu, unavailable: null } }, SERIAL]);
    const [after] = await list();
    expect([after!.id, after!.gpu?.unavailable]).toEqual([g!.id, null]);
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

  describe('devices with the same vendor, product and serial (VM-3109)', () => {
    /** A handheld at a USB port; `n` is its device number, new after every plug. */
    const pad = (path: string | undefined, n: number): DiscoveredDevice => ({
      kind: 'usb',
      match: { vendor: '1d6b', product: '0104', serial: '0123456789', ...(path ? { path } : {}) },
      name: 'Handheld',
      dev_path: `/dev/bus/usb/001/00${n}`,
    });
    /** Label, port and presence of every record, by port. */
    const records = async () =>
      (await list())
        .map(
          (d) => `${d.label || '-'} ${d.expose ? 'exposed ' : ''}@${d.match.path ?? '?'}${d.connected ? '' : ' gone'}`,
        )
        .sort();
    const share = async () => {
      const [d] = await list();
      await call('PATCH', `/nodes/pi/devices/${d!.id}`, { label: 'mine', expose: true });
      return d!.id;
    };

    it('both are listed; the first keeps its record, the second is new and unexposed', async () => {
      heartbeat([pad('1-2', 4)]);
      const id = await share();
      // The second one sits at a port that sorts first.
      heartbeat([pad('1-1', 5), pad('1-2', 4)]);
      expect(await records()).toEqual(['- @1-1', 'mine exposed @1-2']);
      expect((await list()).find((d) => d.label === 'mine')!.id).toBe(id);
      expect(events('device.connected')[0]!.summary).toBe(
        'usb device "Handheld" appeared on pi at USB port 1-1 (its serial number is not unique)',
      );
      // The same list again changes nothing.
      heartbeat([pad('1-1', 5), pad('1-2', 4)]);
      expect(await list()).toHaveLength(2);
      expect(events('device.connected')).toHaveLength(2);
    });

    it('unplugged, its label and exposure do not go to the other one, at whatever port that is', async () => {
      heartbeat([pad('1-1', 4)]);
      await share();
      heartbeat([pad('1-1', 4), pad('1-2', 5)]);
      heartbeat([pad('1-2', 5)]);
      expect(await records()).toEqual(['- @1-2', 'mine exposed @1-1 gone']);
      heartbeat([pad('1-3', 6)]);
      expect(await records()).toEqual(['- @1-2 gone', '- @1-3', 'mine exposed @1-1 gone']);
      heartbeat([pad('1-1', 7)]);
      expect(await records()).toEqual(['- @1-2 gone', '- @1-3 gone', 'mine exposed @1-1']);
    });

    it('the record waits at its port when two others appear while it is unplugged', async () => {
      heartbeat([pad('1-1', 4)]);
      await share();
      heartbeat([]);
      heartbeat([pad('1-2', 5), pad('1-3', 6)]);
      expect(await records()).toEqual(['- @1-2', '- @1-3', 'mine exposed @1-1 gone']);
    });

    it('alone it keeps its record at every port', async () => {
      heartbeat([pad('1-1', 4)]);
      const id = await share();
      heartbeat([pad('1-2', 5)]);
      heartbeat([]);
      heartbeat([pad('1-3', 6)]);
      expect(await records()).toEqual(['mine exposed @1-3']);
      expect((await list())[0]!.id).toBe(id);
    });

    it('a record of a node that did not tell the port stays with the device that is still there', async () => {
      heartbeat([pad(undefined, 4)]);
      await share();
      heartbeat([pad('1-1', 5), pad('1-2', 4)]);
      expect(await records()).toEqual(['- @1-1', 'mine exposed @1-2']);
    });

    it('a node that is older again, without ports, adds one record at most', async () => {
      heartbeat([pad('1-1', 4), pad('1-2', 5)]);
      for (let i = 0; i < 3; i++) heartbeat([pad(undefined, 4), pad(undefined, 5)]);
      expect(await list()).toHaveLength(3);
    });

    it('their disks follow; the functions of one device are no second device', async () => {
      const disk = (path: string, dev_path: string): DiscoveredDevice => ({ ...pad(path, 0), kind: 'block', dev_path });
      heartbeat([pad('1-1', 4), disk('1-1', '/dev/sda')]);
      expect((await list()).some((d) => d.match.serial_shared)).toBe(false);
      // The second one has no disk yet when it is first seen; its disk must not get the record of the first one's.
      heartbeat([pad('1-1', 4), pad('1-2', 5), disk('1-1', '/dev/sda')]);
      heartbeat([pad('1-2', 5), disk('1-2', '/dev/sda')]);
      const disks = (await list()).filter((d) => d.kind === 'block');
      expect(disks.map((d) => [d.match.path, d.connected])).toEqual([
        ['1-2', true],
        ['1-1', false],
      ]);
    });
  });

  describe('one USB device with several ports or disks (VM-3202)', () => {
    /** A port of an FT2232; `unit` is undefined from a node that does not tell it. */
    const port = (unit: string | undefined, tty: number, path = '1-2'): DiscoveredDevice => ({
      kind: 'serial',
      match: { vendor: '0403', product: '6010', serial: 'FT1', path, ...(unit ? { unit } : {}) },
      name: 'FT2232',
      dev_path: `/dev/ttyUSB${tty}`,
    });
    const records = async () =>
      (await list())
        .map((d) => `${d.label || '-'} ${d.expose ? 'exposed ' : ''}${d.match.unit ?? '?'} ${d.dev_path ?? 'gone'}`)
        .sort();
    const label = async () => {
      const [d] = await list();
      await call('PATCH', `/nodes/pi/devices/${d!.id}`, { label: 'console', expose: true });
    };

    it('each is listed, and the settings stay with the part whatever its /dev name', async () => {
      heartbeat([port('1.0', 0)]);
      await label();
      heartbeat([port('1.0', 0), port('1.1', 1)]);
      expect(await records()).toEqual(['- 1.1 /dev/ttyUSB1', 'console exposed 1.0 /dev/ttyUSB0']);
      expect(events('device.connected')[0]!.summary).toContain('part 1.1 of its USB device');
      heartbeat([port('1.0', 0), port('1.1', 1)]);
      expect(events('device.connected')).toHaveLength(2);
      // Replugged at another port, with the names swapped.
      heartbeat([]);
      heartbeat([port('1.1', 0, '1-3'), port('1.0', 1, '1-3')]);
      expect(await records()).toEqual(['- 1.1 /dev/ttyUSB0', 'console exposed 1.0 /dev/ttyUSB1']);
      // One alone is still that one.
      heartbeat([port('1.1', 0, '1-3')]);
      expect(await records()).toEqual(['- 1.1 /dev/ttyUSB0', 'console exposed 1.0 gone']);
    });

    it('a record from before the node told the part stays with the one under its device node', async () => {
      heartbeat([port(undefined, 1)]);
      await label();
      heartbeat([port('1.0', 0), port('1.1', 1)]);
      expect(await records()).toEqual(['- 1.0 /dev/ttyUSB0', 'console exposed 1.1 /dev/ttyUSB1']);
    });

    it('unplugged meanwhile, such a record goes to the first part', async () => {
      heartbeat([port(undefined, 0)]);
      await label();
      heartbeat([]);
      heartbeat([port('1.1', 0), port('1.0', 1)]);
      expect(await records()).toEqual(['- 1.1 /dev/ttyUSB0', 'console exposed 1.0 /dev/ttyUSB1']);
    });

    it('a device with one part keeps its record when the part is another one', async () => {
      heartbeat([port('1.0', 0)]);
      await label();
      heartbeat([port('1.2', 0)]);
      expect(await records()).toEqual(['console exposed 1.2 /dev/ttyUSB0']);
    });

    it('two such adapters with one serial number are four devices', async () => {
      const both = [port('1.0', 0), port('1.1', 1), port('1.0', 2, '1-4'), port('1.1', 3, '1-4')];
      heartbeat(both.slice(0, 2));
      await label();
      const before = (await records()).find((r) => r.startsWith('console'));
      heartbeat(both);
      heartbeat(both);
      expect(await list()).toHaveLength(4);
      expect(await records()).toContain(before);
    });
  });

  it('the owner and the global controller change settings; a device of another node is not found; bad values are refused', async () => {
    heartbeat([STICK]);
    const [stick] = await list();
    const other = db.repos.nodes.create({ name: 'x86', arch: 'amd64' });
    expect((await call('PATCH', `/nodes/${other.id}/devices/${stick!.id}`, { expose: true })).status).toBe(404);
    expect((await call('PATCH', `/nodes/pi/devices/${stick!.id}`, { protect: 'wipe' })).status).toBe(400);
    expect((await call('PATCH', `/nodes/pi/devices/${stick!.id}`, { label: 'x'.repeat(101) })).status).toBe(400);
    // A project controller cannot; the global controller can (standing right, VM-346), audited as itself.
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const projectCtl = tokens.create({ scope: `controller:${project.id}` }).secret;
    expect((await call('PATCH', `/nodes/pi/devices/${stick!.id}`, { expose: true }, projectCtl)).status).toBe(403);
    expect((await call('GET', '/nodes/nope/devices')).status).toBe(404);
    expect((await list())[0]!.expose).toBe(false);
    const ctl = tokens.create({ scope: 'controller:global' }).secret;
    expect((await call('PATCH', `/nodes/pi/devices/${stick!.id}`, { label: 'stick' }, ctl)).status).toBe(200);
    expect((await list())[0]!.label).toBe('stick');
    expect(events('device.updated').at(-1)?.actor).toBe('controller:global');
    // A stale If-Match changes nothing (VM-2366).
    const stale = await app.inject({
      method: 'PATCH',
      url: `/api/v1/nodes/pi/devices/${stick!.id}`,
      headers: { authorization: `Bearer ${owner}`, 'if-match': '"99"' },
      payload: { label: 'old' },
    });
    expect(stale.json()).toMatchObject({ error: { code: 'version_conflict' } });
    expect((await list())[0]!.label).toBe('stick');
  });

  it('runs get the exposed devices their task requires; exclusive ones are locked until the run ends (task 519)', async () => {
    heartbeat([STICK, SERIAL]);
    const [stick, serial] = await list();
    const project = db.repos.projects.create({ slug: 'hw', name: 'HW' });
    await call('PATCH', `/nodes/pi/devices/${stick!.id}`, {
      label: 'Backup',
      expose: true,
      protect: 'readonly',
      allowed_projects: ['hw'],
    });
    await call('PATCH', `/nodes/pi/devices/${serial!.id}`, { label: 'esp32', exclusive: true, all_projects: true });
    const mk = () =>
      db.repos.runs.create({ project_id: project.id, mode: 'dev', provider: 'claude', model: 'm', effort: 'low' }).id;
    const R1 = mk();
    const R2 = mk();
    const active = new Set<string>([R1, R2]);
    const svc = new DeviceService({ repos: db.repos, runActive: (id) => active.has(id) });
    // Labels match case-insensitively; read-only protection travels with the device.
    expect(svc.acquire(R1, node.id, ['backup'], project.id)).toEqual([
      { path: '/dev/sda', kind: 'block', label: 'Backup', protect: 'readonly' },
    ]);
    // Not exposed yet / unknown label / unplugged → 409 with the reason.
    expect(() => svc.acquire(R1, node.id, ['esp32'], project.id)).toThrow(/esp32.*not exposed/);
    expect(() => svc.acquire(R1, node.id, ['tv'], project.id)).toThrow(/no device has that label/);
    await call('PATCH', `/nodes/pi/devices/${serial!.id}`, { expose: true });
    expect(svc.acquire(R1, node.id, ['esp32', 'esp32'], project.id)).toEqual([
      { path: '/dev/ttyUSB0', kind: 'serial', label: 'esp32', protect: 'none' },
    ]);
    expect(db.repos.devices.get(serial!.id)!.lock_run_id).toBe(R1);
    // Exclusive: a second run waits; the same run gets it again (resume).
    expect(() => svc.acquire(R2, node.id, ['esp32'], project.id)).toThrow(new RegExp(`in use by run ${R1}`));
    expect(svc.acquire(R1, node.id, ['esp32'], project.id)).toHaveLength(1);
    // A shared device goes to both.
    expect(svc.acquire(R2, node.id, ['backup'], project.id)).toHaveLength(1);
    // The run ended without a release (master restart): the stale lock is taken over.
    active.delete(R1);
    expect(svc.acquire(R2, node.id, ['esp32'], project.id)).toHaveLength(1);
    expect(db.repos.devices.get(serial!.id)!.lock_run_id).toBe(R2);
    svc.release(R2);
    expect(db.repos.devices.get(serial!.id)!.lock_run_id).toBeNull();
    // Unplugged → unavailable.
    heartbeat([STICK]);
    expect(() => svc.acquire(R2, node.id, ['esp32'], project.id)).toThrow(/not plugged in/);
    expect(svc.acquire(R2, node.id, [], project.id)).toEqual([]);
  });
  it('an exposed device reaches only the projects the owner allowed (task 521)', async () => {
    heartbeat([STICK]);
    const [stick] = await list();
    const alpha = db.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    const beta = db.repos.projects.create({ slug: 'beta', name: 'Beta' });
    const run = (p: { id: string }) =>
      db.repos.runs.create({ project_id: p.id, mode: 'dev', provider: 'claude', model: 'm', effort: 'low' }).id;
    const svc = new DeviceService({ repos: db.repos, runActive: () => true });
    // Exposed but no project picked yet: no run gets it.
    expect((await call('PATCH', `/nodes/pi/devices/${stick!.id}`, { label: 'Backup', expose: true })).status).toBe(200);
    expect((await list())[0]).toMatchObject({ allowed_projects: [], all_projects: false });
    expect(() => svc.acquire(run(alpha), node.id, ['backup'], alpha.id)).toThrow(/not allowed for this project/);
    // Allowed for alpha (by slug): alpha's run gets it, beta's run is refused with 409 device_unavailable.
    const patched = await call('PATCH', `/nodes/pi/devices/${stick!.id}`, { allowed_projects: ['alpha'] });
    expect(patched.status).toBe(200);
    expect((patched.body as Device).allowed_projects).toEqual([alpha.id]);
    expect(svc.acquire(run(alpha), node.id, ['backup'], alpha.id)).toHaveLength(1);
    try {
      svc.acquire(run(beta), node.id, ['BACKUP'], beta.id);
      expect.unreachable();
    } catch (err) {
      expect(err).toMatchObject({ statusCode: 409, details: { reason: 'device_unavailable', device: 'backup' } });
      expect(String((err as Error).message)).toMatch(/not allowed for this project/);
    }
    // All projects: beta too. Unknown project refs are refused.
    await call('PATCH', `/nodes/pi/devices/${stick!.id}`, { all_projects: true });
    expect(svc.acquire(run(beta), node.id, ['backup'], beta.id)).toHaveLength(1);
    expect((await call('PATCH', `/nodes/pi/devices/${stick!.id}`, { allowed_projects: ['nope'] })).status).toBe(404);
    // A project controller never picks; the global controller may (standing right, VM-346) — checked last below.
    const t = tokens.create({ scope: `controller:${beta.id}` }).secret;
    expect((await call('PATCH', `/nodes/pi/devices/${stick!.id}`, { allowed_projects: ['beta'] }, t)).status).toBe(403);
    // The change is audited with the list.
    const ev = db.repos.events.list({ type: 'device.updated', limit: 1 })[0]!;
    expect(ev.summary).toMatch(/for all projects/);
    expect(ev.data).toMatchObject({ allowed_projects: [alpha.id], all_projects: true });
  });
  it('a device is addressed by id, label (any case), kind when unique or name (task 522)', async () => {
    heartbeat([STICK, SERIAL]);
    const [stick, serial] = await list();
    expect((await call('PATCH', `/nodes/pi/devices/${stick!.id}`, { label: 'Backup' })).status).toBe(200);
    const byLabel = await call('PATCH', '/nodes/pi/devices/backup', { protect: 'readonly' });
    expect(byLabel.status).toBe(200);
    expect((byLabel.body as Device).id).toBe(stick!.id);
    const byKind = await call('PATCH', '/nodes/pi/devices/serial', { label: 'esp32' });
    expect((byKind.body as Device).id).toBe(serial!.id);
    expect(
      (await call('PATCH', `/nodes/pi/devices/${encodeURIComponent(serial!.name)}`, { exclusive: true })).status,
    ).toBe(200);
    expect((await call('PATCH', '/nodes/pi/devices/printer', { expose: true })).status).toBe(404);
    // Two devices with one label → 409, use the id.
    await call('PATCH', `/nodes/pi/devices/${serial!.id}`, { label: 'BACKUP' });
    expect((await call('PATCH', '/nodes/pi/devices/Backup', { expose: true })).status).toBe(409);
  });
});
