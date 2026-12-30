// Network test devices (VM-3120): one run at a time, the owner's "in use" mark, release at the run's end, and a
// credential that reaches only the holder.
import { randomBytes } from 'node:crypto';
import { Redactor, type NetworkDeviceView, type Project, type Run } from '@vibem/shared';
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
import { NetworkDeviceService } from './network-devices.js';

const PASSWORD = 'device-login-4711'; // secret-scan: allow (fake)
const T0 = Date.parse('2026-12-30T10:00:00Z');

let db: MasterDatabase;
let shop: Project;
let nodeId: string;
let vault: SecretVault;
let net: NetworkDeviceService;
let devices: DeviceService;
let runs: RunService;
let dispatcher: NodeRunDispatcher;
let clock: number;
/** Whether the device's port answers. */
let up: boolean;
/** The node refuses the next start. */
let refuse: boolean;
let started: { id: string; prompt: string; network: { policy: string; allow: string[] } }[];

beforeEach(async () => {
  db = memoryDb();
  clock = T0;
  up = true;
  refuse = false;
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
  net = new NetworkDeviceService({
    repos: db.repos,
    runActive,
    vault,
    inline: new InlineSecrets(vault, events),
    events,
    now,
    check: () => Promise.resolve(up),
  });
  devices = new DeviceService({ repos: db.repos, runActive, network: net });
  runs = new RunService({ db, repos: db.repos, events, networkDevices: net });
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
      host: '192.0.2.20',
      port: 22,
      username: 'root',
      credential: 'SP_LOGIN',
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

describe('network test devices (VM-3120)', () => {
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
    expect(db.repos.networkDevices.list()[0]!.owner_use).toBeNull();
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
      VIBEM_NETWORK_DEVICES: 'Lab Board=root@192.0.2.20:22',
      VIBEM_DEVICE_LAB_BOARD_CREDENTIAL: PASSWORD,
    });
    expect(envOf(other)).toEqual({});
    expect(net.credential('Lab Board', holder.id)).toMatchObject({ username: 'root', secret: PASSWORD });
    expect(() => net.credential('Lab Board', other.id)).toThrow('only the run holding');
    exit(holder, 'completed');
    expect(() => net.credential('Lab Board', holder.id)).toThrow('only the run holding');
    expect(vault.redactor.redactString(`login ${PASSWORD}`)).not.toContain(PASSWORD);
    expect(JSON.stringify([net.list(), db.repos.events.list()])).not.toContain(PASSWORD);
    // The run is told what it holds and what the owner says about it.
    expect(started[0]!.prompt).toContain("root@192.0.2.20 port 22. Owner's notes: Do not flash it.");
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

  it('names are unique among network devices and labels of node devices, both ways', () => {
    devices.sync(nodeId, [{ kind: 'usb', match: { serial: 's1' }, name: 'Board', dev_path: '/dev/ttyUSB0' } as never]);
    const usb = db.repos.devices.list(nodeId)[0]!;
    expect(() => devices.patch(nodeId, usb.id, { label: 'lab board' }, 'owner')).toThrow('name of a network device');
    devices.patch(nodeId, usb.id, { label: 'esp32' }, 'owner');
    expect(() => net.patch('Lab Board', { name: 'ESP32' }, 'owner')).toThrow('taken by a device of node pi');
  });
});

describe('/network-devices routes', () => {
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
        url: `/api/v1/network-devices${url}`,
        headers: { authorization: `Bearer ${token}` },
        ...(payload ? { payload } : {}),
      });
      return { status: res.statusCode, body: res.json() as NetworkDeviceView & { items: NetworkDeviceView[] } };
    };
    const owner = tokens.create({ scope: 'owner' }).secret;
    const holder = newRun();
    const run = tokens.create({ scope: `run:${holder.id}` }).secret;
    const other = tokens.create({ scope: `run:${newRun().id}` }).secret;
    expect((await call('POST', '', run, { name: 'x', host: 'h' })).status).toBe(403);
    expect((await call('POST', '', owner, { name: 'x', host: '-oProxyCommand=sh' })).status).toBe(400);
    expect((await call('GET', '', run)).body.items.map((d) => d.name)).toEqual(['Lab Board']);
    const taken = await call('POST', '/lab%20board/take', run);
    expect([taken.status, taken.body.holder?.run_id]).toEqual([200, holder.id]);
    const refused = await call('POST', '/lab%20board/take', other);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ error: { details: { reason: 'device_locked', run_id: holder.id } } });
    expect((await call('GET', '/lab%20board/credential', other)).status).toBe(403);
    expect((await call('GET', '/lab%20board/credential', owner)).status).toBe(403);
    expect((await call('POST', '/lab%20board/use', run, { in_use: true })).status).toBe(403);
    expect((await call('POST', '/lab%20board/use', owner, { in_use: true })).body.owner_use?.until).toBeNull();
    expect((await call('POST', '/lab%20board/release', run)).body.holder).toBeNull();
    expect((await call('DELETE', '/lab%20board', owner)).status).toBe(200);
  });
});
