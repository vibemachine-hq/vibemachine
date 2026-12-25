// Node updates on the owner's approval (task VM-196) end to end: a real master and the real probe client with a fake
// command runner. The global controller proposes an update plan → the owner's confirmation card shows the commands and
// the downtime → approved, it waits for the node's runs (cordoned meanwhile), runs the steps as root through the probe,
// reads the pending updates again, removes the probe and records every command in the node's activity.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProbeClient, type ProbeRunFn } from '@vibem/node';
import type {
  Confirmation,
  InboxItem,
  JobAccepted,
  Node,
  NodeUpdatePlanResult,
  Probe,
  ProbeExecResult,
} from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { NodeTls } from '../src/tls/node-tls.js';
import { probeWebSocket } from './probe-ws.js';
import { memoryDb } from './db.js';
import { listenOnTestPort } from './ports.js';

let dir: string;
let mdb: MasterDatabase;
let app: FastifyInstance;
let port: number;
let owner: string;
let ctl: string;
let tokens: TokenService;
let node: Node;
let probeClient: ProbeClient | undefined;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-node-update-'));
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  ctl = tokens.create({ scope: 'controller:global' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    nodeTls: new NodeTls({ dir: join(dir, 'tls'), local: () => ({ dns: ['localhost'], ips: ['127.0.0.1'] }) }),
  });
  port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
  node = mdb.repos.nodes.create({ name: 'gpu-box', arch: 'amd64' });
  heartbeat(false);
});
afterEach(async () => {
  probeClient?.stop();
  probeClient = undefined;
  await app.close();
  mdb.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The node's heartbeat as the master stores it (the node service reports `docker_ok`). */
function heartbeat(dockerOk: boolean): void {
  mdb.repos.nodes.update(node.id, {
    status: 'ready',
    last_heartbeat: { at: new Date().toISOString(), docker_ok: dockerOk },
  });
}

type Res<T> = {
  status: number;
  body: T & { error?: { code: string; message: string; details?: Record<string, unknown> } };
};
async function api<T = unknown>(method: string, path: string, body?: unknown, token = owner, confirm?: string) {
  const res = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(confirm ? { 'x-vibem-confirm': confirm } : {}),
      connection: 'close',
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as Res<T>['body'] };
}

async function until(cond: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const result = (stdout: string, code = 0): ProbeExecResult => ({
  ok: code === 0,
  exit_code: code,
  signal: null,
  timed_out: false,
  stdout,
  stderr: code === 0 ? '' : 'failed\n',
  truncated: false,
  error: null,
});

/** A probe on the node's machine (named like the machine: `gpu box` → node `gpu-box`). */
async function connectProbe(run: ProbeRunFn): Promise<Probe> {
  const created = (await api<{ token: string }>('POST', '/nodes/provision-tokens', { name: 'gpu box' })).body;
  const base = `http://127.0.0.1:${port}`;
  probeClient = new ProbeClient({
    master: base,
    token: created.token,
    statePath: join(dir, 'probe-state'),
    hello: () => ({ proto: 1, version: '0.4.0', hostname: 'gpu-box', arch: 'amd64', os: 'Debian GNU/Linux 12' }),
    host: {
      readFile: () => Promise.resolve(null),
      exists: () => Promise.resolve(false),
      run: () => Promise.resolve({ code: null, stdout: '' }),
      hostname: () => 'gpu-box',
      arch: () => 'x64',
      kernel: () => '6.1',
      cpus: () => [],
      networkInterfaces: () => ({}),
      now: () => Date.now(),
    },
    connect: probeWebSocket,
    register: async (master, body) => {
      const res = await fetch(`${master}/api/v1/probes/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', connection: 'close' },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() };
    },
    run,
    initialBackoffMs: 20,
  });
  expect(await probeClient.ensureRegistered()).toBe(true);
  probeClient.start();
  const probes = async () => (await api<{ items: Probe[] }>('GET', '/probes')).body.items;
  await until(async () => (await probes())[0]?.status === 'connected');
  return (await probes())[0]!;
}

const APT_BEFORE =
  '@reboot no\n@manager apt\nopenssl/stable-security 3.0.15-1~deb12u1 amd64 [upgradable from: 3.0.14-1~deb12u2]\n';
const APT_AFTER = '@reboot no\n@manager apt\n';

const plan = {
  reason: 'openssl security update pending (node update report)',
  downtime: 'none; Docker keeps running',
  steps: [
    { title: 'Refresh package lists', command: { argv: ['apt-get', 'update'] }, timeout_s: 600 },
    {
      title: 'Upgrade openssl',
      command: { argv: ['apt-get', 'install', '-y', '--only-upgrade', 'openssl'] },
      timeout_s: 900,
    },
  ],
  drain_wait_s: 0,
};

const activeRun = () => {
  const project = mdb.repos.projects.create({ slug: 'p', name: 'P' } as never);
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
  } as never);
  mdb.repos.runs.update(run.id, { node_id: node.id, status: 'running' } as never);
  return run;
};

describe("node updates on the owner's approval (task VM-196)", () => {
  it('plan → confirmation card → waits for runs → steps as root while cordoned → updates re-read → probe removed', async () => {
    const ran: string[] = [];
    const statusDuring: string[] = [];
    let upgraded = false;
    await connectProbe((command) => {
      const text = 'argv' in command ? command.argv.join(' ') : command.script;
      ran.push(text);
      if (text.startsWith('apt-get')) statusDuring.push(mdb.repos.nodes.get(node.id)!.status);
      if (text.includes('--only-upgrade')) upgraded = true;
      if (text.includes('@manager apt')) return Promise.resolve(result(upgraded ? APT_AFTER : APT_BEFORE));
      return Promise.resolve(result(text.startsWith('apt-get update') ? 'Hit:1 http://deb.debian.org stable\n' : ''));
    });
    const run = activeRun();

    // The controller's call raises the owner's card with the exact commands and the downtime; nothing runs.
    const asked = await api('POST', '/nodes/gpu-box/update', plan, ctl);
    expect([asked.status, asked.body.error?.code]).toEqual([409, 'confirmation_required']);
    const itemId = asked.body.error!.details!.inbox_item_id as string;
    const item = mdb.repos.inbox.get(itemId) as InboxItem;
    expect(item).toMatchObject({ type: 'approval', gate: 'confirm', status: 'open', created_by: 'controller:global' });
    expect(item.context).toContain('apt-get');
    expect(item.context).toContain('--only-upgrade');
    expect(item.context).toContain('Docker keeps running');
    expect(ran).toEqual([]);
    expect((await api('POST', `/inbox/${itemId}/answer`, { option: 'approve' })).status).toBe(200);

    // A run is active: refused without waiting; the node is ready again and the approval is still usable.
    const busy = await api('POST', '/nodes/gpu-box/update', plan, ctl, itemId);
    expect([busy.status, busy.body.error?.details?.reason]).toEqual([409, 'runs_active']);
    expect(busy.body.error!.details!.runs).toEqual([run.id]);
    expect(mdb.repos.nodes.get(node.id)!.status).toBe('ready');
    expect(ran.filter((c) => c.startsWith('apt-get'))).toEqual([]);
    // As a job (the Machine console) the refusal names no option of the API (VM-3039).
    const refused = await api<JobAccepted>('POST', '/nodes/gpu-box/update', { ...plan, wait: false });
    const refusal = () => mdb.repos.jobs.get(refused.body.job_id)!;
    await until(() => refusal().status === 'failed');
    expect(refusal().error).toMatch(new RegExp(`still active on gpu-box \\(${run.id}\\): run the plan again`));

    // The run ended: the same call runs the plan.
    mdb.repos.runs.update(run.id, { status: 'succeeded', ended_at: new Date().toISOString() } as never);
    const applied = await api<NodeUpdatePlanResult>('POST', '/nodes/gpu-box/update', plan, ctl, itemId);
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(applied.body).toMatchObject({
      node_name: 'gpu-box',
      ok: true,
      cordoned: true,
      probe_removed: true,
      updates_after: { manager: 'apt', count: 0, source: 'host' },
    });
    expect(applied.body.steps.map((s) => [s.title, s.status])).toEqual([
      ['Refresh package lists', 'ok'],
      ['Upgrade openssl', 'ok'],
    ]);
    // Cordoned while the steps ran, back to ready afterwards.
    expect(statusDuring).toEqual(['cordoned', 'cordoned']);
    expect(mdb.repos.nodes.get(node.id)!.status).toBe('ready');
    // The probe uninstalled itself and its record is gone: no root access from the master stays on the machine.
    expect(ran.at(-1)).toMatch(/^# remove the vibem provisioning probe/);
    expect((await api<{ items: Probe[] }>('GET', '/probes')).body.items).toEqual([]);
    // One use of the approval (VM-1035): a repeat answers the stored result of the successful repeat, nothing runs.
    const runs = ran.length;
    expect((await api('POST', '/nodes/gpu-box/update', plan, ctl, itemId)).status).toBe(200);
    expect(ran).toHaveLength(runs);
    // Every command and its output are in the node's activity.
    const steps = mdb.repos.events.list({ type: 'node.update.step', limit: 10 }).reverse();
    expect(steps.map((e) => [e.node_id, (e.data as { command: string }).command])).toEqual([
      [node.id, 'apt-get update'],
      [node.id, 'apt-get install -y --only-upgrade openssl'],
    ]);
    expect((steps[0]!.data as { stdout: string }).stdout).toContain('deb.debian.org');
    const finished = mdb.repos.events.list({ type: 'node.update.finished', limit: 1 })[0]!;
    expect(finished.summary).toMatch(/all steps ok; 0 updates pending now; probe removed/);

    // A next plan needs a new probe: the owner runs the bootstrap line again.
    const again = await api('POST', '/nodes/gpu-box/update', plan);
    expect([again.status, again.body.error?.details?.reason]).toEqual([409, 'no_probe']);
    expect(again.body.error!.message).toMatch(/bootstrap line/);
  });

  it('wait: false runs the plan as a job with the output of its steps (VM-3036)', async () => {
    await connectProbe((command, _t, onOutput) => {
      const text = 'argv' in command ? command.argv.join(' ') : command.script;
      if (text.includes('@manager apt')) return Promise.resolve(result(APT_AFTER));
      onOutput('stdout', `ran ${text}\n`);
      return Promise.resolve(result(''));
    });
    const started = await api<JobAccepted>('POST', '/nodes/gpu-box/update', { ...plan, wait: false });
    expect(started.body.job).toMatchObject({ kind: 'machine.update', node_id: node.id });
    const job = () => mdb.repos.jobs.get(started.body.job_id)!;
    await until(() => job().status !== 'running');
    expect(job()).toMatchObject({ status: 'succeeded', result: { ok: true, probe_removed: true, updates_after: 0 } });
    const log = mdb.repos.jobs.logs(job().id).map((l) => l.line);
    expect(log).toEqual(
      expect.arrayContaining(['Step 1/2: Refresh package lists', 'out| ran apt-get update', 'The probe is removed.']),
    );
    expect(mdb.repos.nodes.get(node.id)!.status).toBe('ready');
    const again = await api('POST', '/nodes/gpu-box/update', { ...plan, wait: false });
    expect([again.status, again.body.error?.details?.reason]).toEqual([409, 'no_probe']);
  });

  it('a failed step skips the rest; the probe is removed anyway; a disk step needs a plan of its own', async () => {
    const ran: string[] = [];
    await connectProbe((command) => {
      const text = 'argv' in command ? command.argv.join(' ') : command.script;
      ran.push(text);
      if (text.includes('@manager apt')) return Promise.resolve(result(APT_BEFORE));
      return Promise.resolve(result('', text.startsWith('apt-get update') ? 100 : 0));
    });
    const bundled = await api('POST', '/nodes/gpu-box/update', {
      ...plan,
      steps: [plan.steps[0], { title: 'Wipe', command: { argv: ['mkfs.ext4', '/dev/sdb1'] } }],
    });
    expect([bundled.status, bundled.body.error?.details?.reason]).toEqual([422, 'danger_needs_own_plan']);
    expect(ran).toEqual([]);
    expect((await api('POST', '/nodes/nope/update', plan)).status).toBe(404);

    // The owner's own call needs no card.
    const res = await api<NodeUpdatePlanResult>('POST', '/nodes/gpu-box/update', plan);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.ok).toBe(false);
    expect(res.body.steps.map((s) => s.status)).toEqual(['failed', 'skipped']);
    expect(res.body.updates_after?.count).toBe(1);
    expect(res.body.probe_removed).toBe(true);
    expect(ran.some((c) => c.includes('--only-upgrade'))).toBe(false);
    expect(mdb.repos.nodes.get(node.id)!.status).toBe('ready');
  });
});

describe('a plan called by a controller session at work on the same node (VM-2890)', () => {
  let ran: string[];
  /** What a step does to the machine besides succeeding. */
  let onStep: () => void;

  beforeEach(async () => {
    ran = [];
    onStep = () => {};
    await connectProbe((command) => {
      if ('argv' in command) {
        ran.push(command.argv.join(' '));
        onStep();
      }
      return Promise.resolve(result('script' in command && command.script.includes('@manager apt') ? APT_AFTER : ''));
    });
  });

  /** A session at work on the node. */
  const session = (mode: 'controller' | 'dev') => {
    const project = mdb.repos.projects.getBySlug('p') ?? mdb.repos.projects.create({ slug: 'p', name: 'P' } as never);
    return mdb.repos.runs.create({
      project_id: project.id,
      mode,
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      node_id: node.id,
    } as never).id;
  };
  /** The token of one turn, as dispatch creates it. */
  const turnToken = (run: string) => tokens.create({ scope: 'controller:global', name: `run ${run}` }).secret;
  const ask = async (token: string) => {
    const asked = await api('POST', '/nodes/gpu-box/update', plan, token);
    expect(asked.body.error?.code).toBe('confirmation_required');
    return asked.body.error!.details!.inbox_item_id as string;
  };
  /** The owner approves; the master runs the stored call. */
  const approve = async (id: string) => {
    expect((await api('POST', `/inbox/${id}/answer`, { option: 'approve' })).status).toBe(200);
    return (await api<Confirmation>('GET', `/confirmations/${id}?wait=10`)).body;
  };
  const STEPS = ['apt-get update', 'apt-get install -y --only-upgrade openssl'];

  it('runs with only the caller at work', async () => {
    const id = await ask(turnToken(session('controller')));
    expect(await approve(id)).toMatchObject({ state: 'done', result: { status: 200, body: { ok: true } } });
    expect(ran).toEqual(STEPS);
  });

  it('runs when the approval comes in a later turn of the caller', async () => {
    const caller = session('controller');
    const id = await ask(turnToken(caller));
    tokens.revokeRunTokens(caller);
    turnToken(caller);
    expect(await approve(id)).toMatchObject({ state: 'done', result: { status: 200 } });
    expect(ran).toEqual(STEPS);
  });

  it.each(['controller', 'dev'] as const)('is refused while another %s session is at work', async (mode) => {
    const token = turnToken(session('controller'));
    const other = session(mode);
    const id = await ask(token);
    expect(await approve(id)).toMatchObject({
      state: 'failed',
      result: { status: 409, body: { error: { details: { reason: 'runs_active', runs: [other] } } } },
    });
    expect(ran).toEqual([]);
    // It ended: the caller's own repeat runs the plan.
    mdb.repos.runs.update(other, { status: 'succeeded' } as never);
    expect((await api('POST', '/nodes/gpu-box/update', plan, token, id)).status).toBe(200);
    expect(ran).toEqual(STEPS);
  });

  it('goes on when a step ends the caller (a Docker restart); the result stays on the confirmation', async () => {
    const caller = session('controller');
    onStep = () => {
      mdb.repos.runs.update(caller, { status: 'lost' } as never);
      tokens.revokeRunTokens(caller);
    };
    const id = await ask(turnToken(caller));
    expect(await approve(id)).toMatchObject({ state: 'done', result: { status: 200, body: { ok: true } } });
    expect(ran).toEqual(STEPS);
    expect(mdb.repos.nodes.get(node.id)!.status).toBe('ready');
  });
});
