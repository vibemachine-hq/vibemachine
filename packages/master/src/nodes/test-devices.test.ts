// Test devices (VM-3120), whatever connects them: one run at a time, the owner's "in use" mark, release at the run's end, and a
// credential that reaches only the holder.
import { randomBytes } from 'node:crypto';
import {
  parseFacts,
  Redactor,
  type Project,
  type Run,
  type TestDeviceConnection,
  type TestDeviceView,
} from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { EventBus } from '../events/bus.js';
import { NodeRunDispatcher } from '../runs/dispatch.js';
import { ENDED_RUN_STATUSES, RunService } from '../runs/service.js';
import { InlineSecrets } from '../secrets/inline.js';
import { SessionSecrets } from '../secrets/session.js';
import { SecretVault } from '../secrets/vault.js';
import { TaskService } from '../tasks/service.js';
import { DeviceService } from './devices.js';
import { TestDeviceService } from './test-devices.js';

const PASSWORD = 'device-login-4711'; // secret-scan: allow (fake)
const T0 = Date.parse('2026-12-30T10:00:00Z');

let db: MasterDatabase;
let shop: Project;
let nodeId: string;
let vault: SecretVault;
let net: TestDeviceService;
let devices: DeviceService;
let runs: RunService;
let dispatcher: NodeRunDispatcher;
let clock: number;
/** What the master asked of adb. */
let authorized: { host: string; key: string; pairing?: unknown }[];
/** Whether the device's port answers. */
let up: boolean;
/** Ports nothing listens on, while `up`. */
let closed: Set<number>;
/** The node refuses the next start. */
let refuse: boolean;
let started: { id: string; prompt: string; devices?: unknown[]; network: { policy: string; allow: string[] } }[];

beforeEach(async () => {
  db = memoryDb();
  clock = T0;
  up = true;
  closed = new Set();
  refuse = false;
  authorized = [];
  started = [];
  const now = () => clock;
  const events = new EventBus({ repos: db.repos, transaction: db.transaction });
  shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  db.repos.repos.create({
    provider_access: true,
    project_id: shop.id,
    name: 'workspace',
    role: 'workspace',
    remote: 'http://git/a.git',
  } as never);
  nodeId = db.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64', status: 'ready' } as never).id;
  vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
  // Scoped to the project on purpose: even then only the holder gets it.
  vault.put({ name: 'SP_LOGIN', value: PASSWORD, project_ids: [shop.id] });
  const runActive = (id: string) => {
    const run = db.repos.runs.get(id);
    return !!run && !ENDED_RUN_STATUSES.has(run.status);
  };
  net = new TestDeviceService({
    repos: db.repos,
    runActive,
    vault,
    inline: new InlineSecrets(vault, events),
    events,
    now,
    check: (_host, port) => Promise.resolve(up && !closed.has(port)),
    adb: {
      authorize: (req) => {
        authorized.push(req);
        return Promise.resolve('vibem.os=android\nvibem.api_level=34\nvibem.arch=aarch64\n');
      },
    },
  });
  devices = new DeviceService({ repos: db.repos, runActive, testDevices: net });
  runs = new RunService({ db, repos: db.repos, events, testDevices: net });
  dispatcher = new NodeRunDispatcher({
    repos: db.repos,
    nodes: {
      startRun: async (_node: string, payload: (typeof started)[number]) => {
        await Promise.resolve();
        if (refuse) throw new Error('no space left on device');
        started.push(payload);
      },
      stopRun: () => Promise.resolve(true),
    },
    runs,
    tokens: new TokenService({ repos: db.repos }),
    events,
    redactor: new Redactor(),
    devices,
  } as never);
  runs.setDispatcher(dispatcher);
  net.create(
    {
      name: 'Lab Board',
      connection: { type: 'ssh', host: '192.0.2.20', port: 22, username: 'root' },
      credential: 'SP_LOGIN',
      labels: [],
      notes: 'Do not flash it.',
      allowed_projects: ['shop'],
      all_projects: false,
    },
    'owner',
  );
  await net.tick();
});
afterEach(() => db.close());

const device = () => net.list()[0]!;
const task = (title = 'Measure memory') =>
  db.repos.tasks.create({
    project_id: shop.id,
    title,
    status: 'ready',
    requirements: { devices: ['lab board'] },
  } as never);
const newRun = (task_ids: string[] = [], project_id = shop.id) =>
  db.repos.runs.create({
    project_id,
    mode: 'dev',
    provider: 'claude',
    model: 'claude-opus-5-5',
    effort: 'medium',
    node_id: nodeId,
    task_ids,
    ...(task_ids.length ? {} : { status: 'running' }),
  } as never) as Run;
const exit = (run: Run, outcome: string) =>
  dispatcher.onExit(nodeId, {
    type: 'run.exit',
    run_id: run.id,
    outcome,
    reason: 'x',
    exit_code: outcome === 'failed' ? 1 : 0,
    oom: false,
    killed: false,
    at: new Date().toISOString(),
  } as never);
const envOf = (run: Run) =>
  new SessionSecrets({
    repos: db.repos,
    vault,
    withheld: () => net.credentialNames(),
    sources: [(r) => net.sessionEnv(r.id)],
  }).forRun(nodeId, run.id, { secure: true } as never);

describe('test devices by their properties (VM-3129)', () => {
  const wanting = (test_devices: unknown[], title = 'Play a film') =>
    db.repos.tasks.create({ project_id: shop.id, title, status: 'ready', requirements: { test_devices } } as never);
  const phone = (name: string, api_level: number, over: object = {}) => {
    const made = net.create(
      {
        name,
        connection: { type: 'adb_wifi', host: '192.0.2.30', port: 5000 + api_level },
        credential: null,
        labels: ['tv'],
        notes: '',
        allowed_projects: ['shop'],
        all_projects: false,
        ...over,
      },
      'owner',
    );
    db.repos.testDevices.setState(made.id, {
      facts: parseFacts(`vibem.os=android\nvibem.api_level=${api_level}\nvibem.arch=aarch64`),
      online: true,
    });
    return made;
  };
  const want = { os: 'android', arch: 'arm64', min_api_level: 30, labels: ['tv'] };
  const next = () => new TaskService({ db }).next(shop.id, 'dev', { explain: true });

  it('the run holds the one that fits from its creation and is told its name; the next task waits and says why', async () => {
    phone('Old TV', 28);
    const tv = phone('New TV', 34);
    const first = await runs.start(shop, { mode: 'dev', task: wanting([want]).key } as never, 'owner');
    expect(net.held(first.id).map((d) => d.name)).toEqual([tv.name]);
    await dispatcher.start(db.repos.runs.get(first.id)!);
    expect(net.held(first.id).map((d) => d.name)).toEqual([tv.name]);
    expect(started[0]!.prompt).toContain('- New TV: Android over Wi-Fi (ADB)');
    expect(started[0]!.prompt).not.toContain('Old TV');

    const waiting = wanting([want], 'Play another');
    expect(next().task).toBeNull();
    expect(next().reason).toContain(
      `${waiting.key} waits for device os=android, arch=arm64, api>=30, label=tv: no free device fits ` +
        `(New TV: it is in use by run ${first.id}; `,
    );
    expect(next().reason).toContain('Old TV: API 28 is below 30');
    await expect(runs.start(shop, { mode: 'dev', task: waiting.key } as never, 'owner')).rejects.toThrow(
      `it is in use by run ${first.id}`,
    );
    net.release(first.id);
    expect(next().task?.key).toBe(waiting.key);
  });

  it('take by properties: a free one on the network, the same again, a bad text is refused', () => {
    phone('New TV', 34);
    const run = newRun();
    expect(net.take('os=android, api>=30', run.id).name).toBe('New TV');
    expect(net.take('label=tv', run.id).name).toBe('New TV');
    expect(() => net.take('os=android', newRun().id)).toThrow(`New TV: it is in use by run ${run.id}`);
    expect(() => net.take('api=30', run.id)).toThrow('use os=, arch=, version>=, api>= or label=');
  });
});

describe('test devices (VM-3120)', () => {
  it('two runs never hold a device at once; the waiting one shows why and gets it afterwards', async () => {
    const [first, second] = [newRun([task().id]), newRun([task('Test input').id])];
    await dispatcher.start(first);
    expect(device().holder).toMatchObject({ run_id: first.id, project: 'shop', task_key: 'SHO-1' });
    await expect(dispatcher.start(second)).rejects.toThrow(`it is in use by run ${first.id}`);
    expect(() => net.take('Lab Board', newRun().id)).toThrow(`it is in use by run ${first.id}`);
    expect(device().lock_run_id).toBe(first.id);
    const waiting = task('Next one');
    const next = () => new TaskService({ db }).next(shop.id, 'dev', { explain: true });
    expect(next()).toMatchObject({ task: null });
    expect(next().reason).toContain(`${waiting.key} waits for device Lab Board: it is in use by run ${first.id}`);
    exit(first, 'completed');
    expect(device().holder).toBeNull();
    expect(next().task).not.toBeNull();
  });

  it('a second start is refused as soon as the first run is queued', async () => {
    const [a, b] = [task(), task('Test input')];
    const start = (t: { key: string }) =>
      runs.start(shop, { task: t.key, mode: 'dev' } as never, 'owner').then(
        () => 'started',
        (err: Error) => err.message,
      );
    const results = await Promise.all([start(a), start(b)]);
    expect(results[0]).toBe('started');
    expect(results[1]).toMatch(/device "Lab Board".*in use by run/);
    expect(device().holder?.task_key).toBe(a.key);
  });

  it('is free again after a failed run, a failed start and a run lost without a word', async () => {
    const run = newRun([task().id]);
    await dispatcher.start(run);
    exit(run, 'failed');
    expect(device().lock_run_id).toBeNull();
    refuse = true;
    await expect(dispatcher.start(newRun([task('b').id]))).rejects.toThrow('no space');
    expect(device().lock_run_id).toBeNull();
    // The master was down when this one ended: its lock is still stored and counts for nothing.
    const lost = newRun();
    net.take('lab board', lost.id);
    db.repos.runs.update(lost.id, { status: 'lost' });
    expect(device().holder).toBeNull();
    const after = newRun();
    expect(net.take('Lab Board', after.id).holder?.run_id).toBe(after.id);
  });

  it('the owner has it: no new run gets it until freed or the time is over; the holder keeps it', async () => {
    const holder = newRun();
    net.take('Lab Board', holder.id);
    const until = new Date(clock + 3_600_000).toISOString();
    expect(net.use('Lab Board', { in_use: true, until, note: 'playing' }, 'owner')).toMatchObject({
      holder: { run_id: holder.id },
      owner_use: { until, note: 'playing' },
    });
    expect(net.take('Lab Board', holder.id).holder?.run_id).toBe(holder.id);
    net.giveBack('Lab Board', holder.id);
    expect(() => net.take('Lab Board', holder.id)).toThrow(`the owner is using it until ${until}`);
    clock += 3_600_001;
    expect(device().owner_use).toBeNull();
    await net.tick();
    expect(db.repos.testDevices.list()[0]!.owner_use).toBeNull();
    net.take('Lab Board', holder.id);
    net.giveBack('Lab Board', holder.id);

    net.use('Lab Board', { in_use: true }, 'owner');
    clock += 30 * 86_400_000;
    expect(() => net.take('Lab Board', holder.id)).toThrow('the owner is using it');
    net.use('Lab Board', { in_use: false }, 'owner');
    expect(net.take('Lab Board', holder.id).holder?.run_id).toBe(holder.id);
    expect(() => net.use('Lab Board', { in_use: true, until: '2026-01-01T00:00:00Z' }, 'owner')).toThrow('future');
  });

  it('only the holder gets the credential, and it is redacted', async () => {
    const [holder, other] = [newRun([task().id]), newRun()];
    await dispatcher.start(holder);
    expect(envOf(holder)).toEqual({
      VIBEM_TEST_DEVICES: 'Lab Board=ssh root@192.0.2.20:22',
      VIBEM_DEVICE_LAB_BOARD_CREDENTIAL: PASSWORD,
    });
    expect(envOf(other)).toEqual({});
    expect(net.access('Lab Board', holder.id)).toMatchObject({ connection: { username: 'root' }, secret: PASSWORD });
    expect(() => net.access('Lab Board', other.id)).toThrow('only the run holding');
    exit(holder, 'completed');
    expect(() => net.access('Lab Board', holder.id)).toThrow('only the run holding');
    expect(vault.redactor.redactString(`login ${PASSWORD}`)).not.toContain(PASSWORD);
    expect(JSON.stringify([net.list(), db.repos.events.list()])).not.toContain(PASSWORD);
    // The run is told what it holds and what the owner says about it.
    expect(started[0]!.prompt).toContain("SSH, root@192.0.2.20:22. Owner's notes: Do not flash it.");
  });

  it('a device of other projects is unknown to a run; one that does not answer twice is offline', async () => {
    const other = db.repos.projects.create({ slug: 'other', name: 'Other' });
    expect(net.list(other.id)).toEqual([]);
    expect(() => net.take('Lab Board', newRun([], other.id).id)).toThrow();
    up = false;
    await net.tick();
    expect(device().online).toBe(true);
    clock += 60_000;
    await net.tick();
    expect(device()).toMatchObject({ online: false, last_seen_at: new Date(T0).toISOString() });
    const run = newRun();
    expect(() => net.take('Lab Board', run.id)).toThrow('it is offline (last seen 2026-12-30T10:00:00.000Z)');
    up = true;
    await net.tick();
    expect(net.take('Lab Board', run.id).online).toBe(true);
    expect(() => net.delete('Lab Board', 'owner')).toThrow('is in use by run');
  });

  it('names are unique among test devices and labels of node devices, both ways', () => {
    devices.sync(nodeId, [{ kind: 'usb', match: { serial: 's1' }, name: 'Board', dev_path: '/dev/ttyUSB0' } as never]);
    const usb = db.repos.devices.list(nodeId)[0]!;
    expect(() => devices.patch(nodeId, usb.id, { label: 'lab board' }, 'owner')).toThrow('name of a test device');
    devices.patch(nodeId, usb.id, { label: 'esp32' }, 'owner');
    expect(() => net.patch('Lab Board', { name: 'ESP32' }, 'owner')).toThrow('taken by a device of node pi');
  });
});

describe('Android and attached devices (VM-3120)', () => {
  const usb = (over: object = {}) => ({
    kind: 'usb',
    match: { vendor: '18d1', product: '4ee7', serial: 'PHONE1' },
    name: 'Phone',
    dev_path: '/dev/bus/usb/001/004',
    ...over,
  });
  const plug = (...found: object[]) => {
    devices.sync(nodeId, found as never);
    return db.repos.devices.list(nodeId)[0]!;
  };
  const add = (name: string, connection: TestDeviceConnection) =>
    net.create(
      {
        name,
        connection,
        credential: null,
        labels: ['tv'],
        notes: '',
        allowed_projects: ['shop'],
        all_projects: false,
      },
      'owner',
    );
  const taskFor = (name: string) =>
    db.repos.tasks.create({
      project_id: shop.id,
      title: name,
      status: 'ready',
      requirements: { devices: [name] },
    } as never);
  const by = (name: string) => net.list().find((d) => d.name === name)!;

  it('over Wi-Fi: a key of its own, reserved like any other, an adb serial for the holder', async () => {
    const phone = add('Phone', { type: 'adb_wifi', host: '192.0.2.30', port: 5555 });
    await net.tick();
    expect(phone.credential).toMatch(/^DEVICE_PHONE/);
    const run = newRun([taskFor('Phone').id]);
    await dispatcher.start(run);
    const key = vault.reveal(phone.credential!);
    expect(net.access('Phone', run.id)).toMatchObject({ adb_serial: '192.0.2.30:5555', secret: key });
    expect(envOf(run)).toEqual({
      VIBEM_TEST_DEVICES: 'Phone=adb_wifi 192.0.2.30:5555',
      VIBEM_DEVICE_PHONE_CREDENTIAL: key,
      ADB_VENDOR_KEYS: `/tmp/vibem-devices-${run.id}`,
    });
    await expect(dispatcher.start(newRun([taskFor('Phone').id]))).rejects.toThrow(`in use by run ${run.id}`);
    exit(run, 'failed');
    expect(by('Phone').holder).toBeNull();
  });

  it('pairing hands the code to adb and stores what the device says about itself', async () => {
    const phone = add('Phone', { type: 'adb_wifi', host: '192.0.2.30', port: 5555 });
    const pairing = { port: 37001, code: '123456' };
    expect(await net.authorize('Phone', { pairing }, 'owner')).toMatchObject({
      facts: { os: 'android', api_level: 34, arch: 'arm64', model: null },
    });
    expect(authorized).toEqual([{ host: '192.0.2.30', port: 5555, key: vault.reveal(phone.credential!), pairing }]);
    await expect(net.authorize('Lab Board', {}, 'owner')).rejects.toThrow('has no key to accept');
  });

  it('over USB: the run goes to its node and gets the device node; unplugged it is offline at once', async () => {
    db.repos.nodes.create({ name: 'big', url: 'http://big', arch: 'amd64', status: 'ready' } as never);
    const row = plug(usb());
    const phone = add('Phone', { type: 'adb_usb', device_id: row.id });
    await net.tick();
    expect(phone.node).toEqual({ id: nodeId, name: 'pi' });
    expect(() => add('Again', { type: 'node', device_id: row.id })).toThrow('is the test device "Phone" already');
    expect(() => devices.patch(nodeId, row.id, { label: 'x' }, 'owner')).toThrow('this is the test device "Phone"');
    const t = taskFor('phone');
    await expect(runs.start(shop, { task: t.key, mode: 'dev', node: 'big' } as never, 'owner')).rejects.toThrow(
      'attached to another node',
    );
    const run = newRun([t.id]);
    await dispatcher.start(run);
    expect(started[0]!.devices).toEqual([
      { path: '/dev/bus/usb/001/004', kind: 'usb', label: 'Phone', protect: 'none' },
    ]);
    expect(db.repos.devices.get(row.id)!.lock_run_id).toBe(run.id);
    expect(net.access('Phone', run.id)).toMatchObject({ adb_serial: 'PHONE1', dev_path: '/dev/bus/usb/001/004' });
    // It is in the run's container: neither given back early nor given to a run that is already going.
    expect(() => net.giveBack('Phone', run.id)).toThrow('until the run ends');
    exit(run, 'failed');
    expect([by('Phone').holder, db.repos.devices.get(row.id)!.lock_run_id]).toEqual([null, null]);
    expect(() => net.take('Phone', newRun().id)).toThrow('only a run whose task names it');
    devices.sync(nodeId, []);
    await new Promise((resolve) => setImmediate(resolve));
    expect(by('Phone').online).toBe(false);
  });

  it('the owner marks an attached device; a serial port works the same way and has no credential', async () => {
    const row = plug(usb({ kind: 'serial', match: { path: '1-1' }, dev_path: '/dev/ttyUSB0' }));
    expect(() => add('Console', { type: 'adb_usb', device_id: row.id })).toThrow('serial number');
    expect(add('Console', { type: 'node', device_id: row.id }).credential).toBeNull();
    await net.tick();
    net.use('Console', { in_use: true }, 'owner');
    await expect(dispatcher.start(newRun([taskFor('Console').id]))).rejects.toThrow('the owner is using it');
    net.use('Console', { in_use: false }, 'owner');
    const run = newRun([taskFor('Console').id]);
    await dispatcher.start(run);
    expect(envOf(run)).toEqual({ VIBEM_TEST_DEVICES: 'Console=node /dev/ttyUSB0' });
  });

  it('another connection forgets what was known; it cannot change while a run holds the device', async () => {
    const run = newRun();
    net.take('Lab Board', run.id);
    net.report('Lab Board', run.id, parseFacts('vibem.os=Linux')!);
    expect(device().facts?.os).toBe('linux');
    const connection = { type: 'adb_wifi' as const, host: '192.0.2.31', port: 5555 };
    expect(() => net.patch('Lab Board', { connection }, 'owner')).toThrow('in use by run');
    net.release(run.id);
    const moved = net.patch('Lab Board', { connection }, 'owner');
    expect(moved.facts).toBeNull();
    // A password is no adb key.
    expect(moved.credential).not.toBe('SP_LOGIN');
    await net.tick();
  });
});

describe('devices nodes found (VM-3128)', () => {
  const usbPhone = (serial: string, over: object = {}) => ({
    ...{ kind: 'usb', match: { vendor: '18d1', product: '4ee7', serial }, name: 'Google Pixel 7', adb: true },
    dev_path: '/dev/bus/usb/001/004',
    ...over,
  });
  const seen = (service: string, host: string, port: number, instance: string, name = instance) => ({
    ...{ service, host, port, instance, name },
  });
  const report = (usb: object[], network: object[], node = nodeId) =>
    devices.sync(node, usb as never, network as never);
  const add = (name: string, connection: TestDeviceConnection) =>
    net.create(
      { name, connection, credential: null, labels: [], notes: '', allowed_projects: [], all_projects: true },
      'owner',
    );
  const proposed = () => net.proposals().map((p) => `${p.name}: ${p.connection.type}`);

  it('proposes Android on USB and what announces itself, each once and only until it is added', () => {
    const second = db.repos.nodes.create({ name: 'big', url: 'http://big', arch: 'amd64', status: 'ready' } as never);
    const tls = seen('adb_tls', '192.0.2.30', 37123, 'adb-WIFI1-aB3dE9', 'Zoë’s phone');
    const network = [
      seen('ssh', '192.0.2.40', 22, 'nas'),
      seen('adb', '192.0.2.30', 5555, 'adb-WIFI1'),
      tls,
      // Registered as "Lab Board" already.
      seen('ssh', '192.0.2.20', 2222, 'board'),
    ];
    const keyboard = { ...usbPhone('K1'), adb: undefined };
    const nameless = { ...usbPhone(''), match: { vendor: '18d1', product: '4ee7', path: '1-2' } };
    report([usbPhone('USB1'), keyboard, nameless], network);
    report([], [tls], second.id);
    expect(net.proposals()).toMatchObject([
      { name: 'Google Pixel 7', connection: { type: 'adb_usb' }, serial: 'USB1', node: { name: 'pi' } },
      { name: 'Zoe s phone', connection: { type: 'adb_wifi', host: '192.0.2.30', port: 37123 }, serial: 'WIFI1' },
      { name: 'nas', connection: { type: 'ssh', host: '192.0.2.40', port: 22, username: '' }, serial: null },
    ]);
    // Nothing is registered, so no run can name or take one.
    expect(net.list().map((d) => d.name)).toEqual(['Lab Board']);
    expect(() => net.take('nas', newRun().id)).toThrow('not found');
    for (const p of net.proposals()) add(p.name, p.connection);
    expect(net.proposals()).toEqual([]);
  });

  it('one phone by cable and over Wi-Fi is not proposed a second time', () => {
    const wifi = seen('adb_tls', '192.0.2.30', 37123, 'adb-PHONE1-aB3dE9');
    report([usbPhone('PHONE1')], [wifi]);
    expect(proposed()).toEqual(['Google Pixel 7: adb_usb', 'adb-PHONE1-aB3dE9: adb_wifi']);
    const row = add('Phone', { type: 'adb_wifi', host: '192.0.2.30', port: 37123 });
    expect(proposed()).toEqual([]);
    net.delete(row.id, 'owner');
    add('Phone', net.proposals()[0]!.connection);
    expect(proposed()).toEqual([]);
  });

  it('two devices with one placeholder serial number: the second is proposed when the first is added (VM-3109)', () => {
    const at = (path: string, dev_path: string) => ({
      ...usbPhone('0123456789', { dev_path }),
      match: { vendor: '1d6b', product: '0104', serial: '0123456789', path },
    });
    report([at('1-1', '/dev/bus/usb/001/004'), at('1-2', '/dev/bus/usb/001/005')], []);
    expect(proposed()).toEqual(['Google Pixel 7: adb_usb', 'Google Pixel 7: adb_usb']);
    add('One', net.proposals()[0]!.connection);
    expect(proposed()).toEqual(['Google Pixel 7: adb_usb']);
    add('Two', net.proposals()[0]!.connection);
    expect(proposed()).toEqual([]);
  });

  it('forgets what is unplugged and what a silent node reported', () => {
    report([usbPhone('USB1')], [seen('ssh', '192.0.2.40', 22, 'nas')]);
    report([], [seen('ssh', '192.0.2.40', 22, 'nas')]);
    expect(proposed()).toEqual(['nas: ssh']);
    clock += 180_000;
    expect(proposed()).toEqual([]);
  });

  it('follows the new wireless debugging port of a known device, also while a run holds it', async () => {
    add('Phone', { type: 'adb_wifi', host: '192.0.2.30', port: 37123 });
    const phone = () => net.list().find((d) => d.name === 'Phone')!;
    report([], [seen('adb_tls', '192.0.2.30', 37123, 'adb-P1-aB3dE9')]);
    await net.tick();
    const run = newRun();
    net.take('Phone', run.id);
    // Announced, but the old port still answers.
    report([], [seen('adb_tls', '192.0.2.30', 40001, 'adb-P1-aB3dE9')]);
    await net.tick();
    expect(phone().connection).toMatchObject({ port: 37123 });
    closed.add(37123);
    await net.tick();
    expect(phone()).toMatchObject({ connection: { host: '192.0.2.30', port: 40001 }, online: true });
    expect(net.access('Phone', run.id).adb_serial).toBe('192.0.2.30:40001');
  });

  it('does not follow another device, a choice of several, or a port that does not answer', async () => {
    add('Phone', { type: 'adb_wifi', host: '192.0.2.30', port: 37123 });
    const port = () => (net.list().find((d) => d.name === 'Phone')!.connection as { port: number }).port;
    report([], [seen('adb_tls', '192.0.2.30', 37123, 'adb-P1-aB3dE9')]);
    await net.tick();
    closed.add(37123);
    const now = async (...network: object[]) => {
      report([], network);
      await net.tick();
      return port();
    };
    // Its address went to another phone.
    expect(await now(seen('adb_tls', '192.0.2.30', 40001, 'adb-P2-zzzzzz'))).toBe(37123);
    const own = seen('adb_tls', '192.0.2.30', 40001, 'adb-P1-aB3dE9');
    expect(await now(own, seen('adb_tls', '192.0.2.30', 40002, 'adb-P3-yyyyyy'))).toBe(37123);
    expect(await now({ ...own, host: '192.0.2.31' })).toBe(37123);
    closed.add(40001);
    expect(await now(own)).toBe(37123);
    closed.delete(40001);
    expect(await now(own)).toBe(40001);
  });
});

describe('/test-devices routes', () => {
  let app: FastifyInstance;
  let tokens: TokenService;
  beforeEach(async () => {
    tokens = new TokenService({ repos: db.repos });
    app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
  });
  afterEach(() => app.close());

  it('the owner manages devices; runs take and give back their own, and see their project only', async () => {
    const call = async (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, token: string, payload?: object) => {
      const res = await app.inject({
        method,
        url: `/api/v1/test-devices${url}`,
        headers: { authorization: `Bearer ${token}` },
        ...(payload ? { payload } : {}),
      });
      return { status: res.statusCode, body: res.json() as TestDeviceView & { items: TestDeviceView[] } };
    };
    const owner = tokens.create({ scope: 'owner' }).secret;
    const holder = newRun();
    const run = tokens.create({ scope: `run:${holder.id}` }).secret;
    const other = tokens.create({ scope: `run:${newRun().id}` }).secret;
    expect((await call('POST', '', run, { name: 'x', connection: { type: 'ssh', host: 'h' } })).status).toBe(403);
    expect(
      (await call('POST', '', owner, { name: 'x', connection: { type: 'ssh', host: '-oProxyCommand=sh' } })).status,
    ).toBe(400);
    expect((await call('GET', '', run)).body.items.map((d) => d.name)).toEqual(['Lab Board']);
    expect((await call('GET', '/found', run)).status).toBe(403);
    expect(await call('GET', '/found', owner)).toMatchObject({ status: 200, body: { items: [] } });
    const taken = await call('POST', '/lab%20board/take', run);
    expect([taken.status, taken.body.holder?.run_id]).toEqual([200, holder.id]);
    const refused = await call('POST', '/lab%20board/take', other);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ error: { details: { reason: 'device_locked', run_id: holder.id } } });
    expect((await call('GET', '/lab%20board/connection', other)).status).toBe(403);
    expect((await call('GET', '/lab%20board/connection', owner)).status).toBe(403);
    expect((await call('POST', '/lab%20board/use', run, { in_use: true })).status).toBe(403);
    expect((await call('POST', '/lab%20board/use', owner, { in_use: true })).body.owner_use?.until).toBeNull();
    expect((await call('POST', '/lab%20board/release', run)).body.holder).toBeNull();
    expect((await call('DELETE', '/lab%20board', owner)).status).toBe(200);
  });
});
