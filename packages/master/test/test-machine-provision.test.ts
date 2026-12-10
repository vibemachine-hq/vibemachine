// A run provisions its own test machine (task VM-535, SPEC §17.43): a real master with internal TLS, a node with a fake
// test machine handler and the real probe client in the "machine". The run's token gets a bootstrap line bound to its
// own machine, drives the provisioning session itself (no agent, self-approval of every step, join token, finish) and
// removes the node it joined as; nothing else. The joined node is tainted (no runs) and goes with the machine.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  defaultWebSocketFactory,
  joinMaster,
  NodeAgent,
  nodeHello,
  ProbeClient,
  type ProbeRunFn,
  type TestMachineHandler,
} from '@vibem/node';
import type {
  Node,
  NodeTestMachine,
  Probe,
  ProbeExecResult,
  ProvisionJoinToken,
  ProvisionSession,
  ProvisionTokenCreated,
  TestMachine,
} from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { EventBus } from '../src/events/index.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { NodeTls } from '../src/tls/node-tls.js';
import { memoryDb } from './db.js';
import { listenOnTestPort } from './ports.js';

let dir: string;
let mdb: MasterDatabase;
let app: FastifyInstance;
let port: number;
let owner: string;
let tokens: TokenService;
let bus: EventBus;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-probes-'));
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  bus = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  app = await buildApp({
    events: bus,
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    nodeTls: new NodeTls({ dir: join(dir, 'tls'), local: () => ({ dns: ['localhost'], ips: ['127.0.0.1'] }) }),
  });
  port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
});
afterEach(async () => {
  await app.close();
  mdb.close();
  rmSync(dir, { recursive: true, force: true });
});

const base = () => `http://127.0.0.1:${port}`;
const api = async (method: string, path: string, body?: unknown, token = owner) => {
  const res = await fetch(`${base()}/api/v1${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      connection: 'close',
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as unknown };
};

async function until(cond: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const probes = async () => ((await api('GET', '/probes')).body as { items: Probe[] }).items;

const agents: NodeAgent[] = [];
afterEach(() => {
  for (const a of agents.splice(0)) a.stop();
});

class Machines implements TestMachineHandler {
  machines: NodeTestMachine[] = [];
  async create(input: { id: string; run_id: string; memory_mb: number; expires_at: string }) {
    const tm: NodeTestMachine = {
      ...input,
      container: `vibem-test-machine-${input.id}`,
      volume: `vibem-test-machine-${input.id}-docker`,
      image: 'vibem-test-machine:abc',
      arch: 'amd64',
      status: 'running',
      created_at: null,
    };
    this.machines.push(tm);
    return tm;
  }
  async list(runId?: string) {
    return this.machines.filter((t) => !runId || t.run_id === runId);
  }
  async exec(): Promise<never> {
    throw new Error('not used');
  }
  async copyIn() {
    return;
  }
  async copyOut() {
    return (await import('node:stream')).Readable.from([]);
  }
  async remove(runId: string, id?: string) {
    const gone = this.machines.filter((t) => t.run_id === runId && (!id || t.id === id));
    this.machines = this.machines.filter((t) => !gone.includes(t));
    return { removed: gone, errors: [] };
  }
  async reap() {
    return { removed: [], errors: [] };
  }
}

async function connectNode(name: string, opts: { machines?: TestMachineHandler; token?: string } = {}) {
  const nodes = (app as unknown as { nodes: { createJoinToken(i: { name: string }): { secret: string } } }).nodes;
  const joined = await joinMaster({
    master: base(),
    joinToken: opts.token ?? nodes.createJoinToken({ name }).secret,
    name,
    hello: nodeHello(),
  });
  const agent = new NodeAgent({
    master: base(),
    token: joined.token,
    hello: () => nodeHello(),
    heartbeat: () => ({}),
    initialBackoffMs: 20,
    ...(opts.machines ? { testMachines: opts.machines } : {}),
  });
  agents.push(agent);
  agent.start();
  await until(() => agent.state === 'connected');
  return joined.node;
}

function newRun() {
  const project = mdb.repos.projects.getBySlug('vm') ?? mdb.repos.projects.create({ slug: 'vm', name: 'VM' });
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  mdb.repos.runs.update(run.id, { started_at: new Date().toISOString() });
  return { id: run.id, secret: tokens.create({ scope: `run:${run.id}` }).secret };
}

function probeClient(token: string, run: ProbeRunFn, hostname: string) {
  return new ProbeClient({
    master: base(),
    token,
    statePath: join(dir, `state-${Math.random()}`),
    hello: () => ({ proto: 1, version: '0.4.0', hostname, arch: 'amd64', os: 'Debian GNU/Linux 12' }),
    host: {
      readFile: () => Promise.resolve(null),
      exists: () => Promise.resolve(false),
      run: () => Promise.resolve({ code: null, stdout: '' }),
      hostname: () => hostname,
      arch: () => 'x64',
      kernel: () => '6.1',
      cpus: () => [],
      networkInterfaces: () => ({}),
      now: () => Date.now(),
    },
    connect: defaultWebSocketFactory,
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
}

const ok = (stdout: string): ProbeExecResult => ({
  ok: true,
  exit_code: 0,
  signal: null,
  timed_out: false,
  stdout,
  stderr: '',
  truncated: false,
  error: null,
});

const PLAN = {
  summary: 'Docker and the node service.',
  steps: [
    { title: 'Install Docker', why: 'Runs need it.', changes: 'docker.io' },
    {
      title: 'Open 3100',
      why: 'Node port.',
      changes: 'ufw rule',
      danger: ['network'],
      rollback: 'ufw delete allow 3100',
    },
    { title: 'Start the node', why: 'Join.', changes: 'vibem-node container' },
  ],
};

async function enable(node: string) {
  expect((await api('PATCH', `/nodes/${node}`, { settings: { 'runtime.allow_test_machines': true } })).status).toBe(
    200,
  );
  expect((await api('PATCH', '/projects/vm/config', { test_machines: { enabled: true } })).status).toBe(200);
}

describe('a run provisions its own test machine (task VM-535)', () => {
  it('bootstrap → probe → self-approved session → join (tainted node) → rm; cleanup with the machine', async () => {
    const machines = new Machines();
    await connectNode('deck', { machines });
    const run = newRun();
    const other = newRun();
    await enable('deck');
    const tm = (await api('POST', `/runs/${run.id}/test-machines`, { node: 'deck' }, run.secret)).body as TestMachine;
    expect(tm.id).toBeTruthy();

    // Only the run itself gets a bootstrap line for its machine.
    expect(
      (await api('POST', `/runs/${run.id}/test-machines/${tm.id}/bootstrap`, undefined, other.secret)).status,
    ).toBe(403);
    const boot = await api('POST', `/runs/${run.id}/test-machines/${tm.id}/bootstrap`, undefined, run.secret);
    expect(boot.status, JSON.stringify(boot.body)).toBe(201);
    const created = boot.body as ProvisionTokenCreated;
    expect(created.bootstrap_path).toMatch(/^\/bootstrap\/vbm_prov_|^\/bootstrap\//);

    // The machine's probe registers with it; an ordinary machine's probe with an owner token.
    const ran: string[] = [];
    const probe = probeClient(
      created.token,
      (c) => {
        ran.push('argv' in c ? c.argv.join(' ') : c.script);
        return Promise.resolve(ok('done\n'));
      },
      'tm-box',
    );
    expect(await probe.ensureRegistered()).toBe(true);
    probe.start();
    const ownerToken = (await api('POST', '/nodes/provision-tokens', { name: 'real box' })).body as { token: string };
    const realProbe = probeClient(ownerToken.token, () => Promise.resolve(ok('')), 'real-box');
    expect(await realProbe.ensureRegistered()).toBe(true);
    realProbe.start();
    await until(async () => (await probes()).filter((p) => p.status === 'connected').length === 2);
    const all = await probes();
    const mine = all.find((p) => p.hostname === 'tm-box')!;
    const real = all.find((p) => p.hostname === 'real-box')!;
    expect(mine.test_machine).toEqual({ run_id: run.id, id: tm.id });
    expect(real.test_machine).toBeNull();

    // Another probe, another run: not found.
    expect((await api('POST', '/provisions', { probe_id: real.id, agent: false }, run.secret)).status).toBe(404);
    expect((await api('POST', '/provisions', { probe_id: mine.id, agent: false }, other.secret)).status).toBe(404);
    // The run's own: a session without an agent, owned by the run.
    const s = await api('POST', '/provisions', { probe_id: mine.id }, run.secret);
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    const session = s.body as ProvisionSession;
    expect(session).toMatchObject({ run_id: run.id, status: 'inspecting' });
    expect((await api('GET', `/provisions/${session.id}`, undefined, other.secret)).status).toBe(404);

    expect((await api('POST', `/provisions/${session.id}/plan`, PLAN, run.secret)).status).toBe(200);
    // No owner approval item for a test machine's plan.
    expect(mdb.repos.inbox.list({}).filter((i) => i.title.includes('provisioning plan'))).toEqual([]);
    expect((await api('POST', `/provisions/${session.id}/approve`, {}, other.secret)).status).toBe(404);
    const approved = await api('POST', `/provisions/${session.id}/approve`, {}, run.secret);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const plan = (approved.body as ProvisionSession).plan!;
    expect(plan.steps.map((x) => x.status)).toEqual(['approved', 'approved', 'approved']);
    expect(plan.approved_by).toBe(`run:${run.id} (test machine)`);
    // A dangerous command runs in its self-approved step.
    const ex = await api(
      'POST',
      `/provisions/${session.id}/exec`,
      { step: 's2', command: { script: 'ufw allow 3100/tcp' } },
      run.secret,
    );
    expect(ex.status, JSON.stringify(ex.body)).toBe(200);
    expect(ran).toContain('ufw allow 3100/tcp');
    // The session's events are in the run's activity.
    const activity = (await api('GET', `/activity?run=${run.id}`)).body as { items: { type: string }[] };
    expect(activity.items.map((e) => e.type)).toEqual(
      expect.arrayContaining(['provision.created', 'provision.approved']),
    );

    const jt = await api('POST', `/provisions/${session.id}/join-token`, {}, run.secret);
    expect(jt.status, JSON.stringify(jt.body)).toBe(201);
    const join = jt.body as ProvisionJoinToken;
    expect(join.node_name).toBe(`tm-${tm.id}`);
    const secret = /VIBEM_JOIN='([^']+)'/.exec(join.script)![1]!;
    const testNode = await connectNode(join.node_name, { token: secret });
    const shown = (await api('GET', `/nodes/${testNode.id}`, undefined, run.secret)).body as Node;
    expect(shown.labels).toMatchObject({ 'vibem.test-machine': tm.id, 'vibem.test-run': run.id });
    expect(shown.taints).toContain('vibem.test-machine:NoSchedule');

    // Placement refuses it: placement.test.ts.
    expect(
      (await api('POST', `/provisions/${session.id}/finish`, { status: 'done', report: 'ok' }, run.secret)).status,
    ).toBe(200);
    await until(() => mdb.repos.provisionSessions.get(session.id)?.probe_removed_at != null);
    // No owner items for the session (plan, joined node, smoke).
    expect(mdb.repos.inbox.list({}).filter((i) => i.type === 'node' || i.title.includes('provision'))).toEqual([]);

    // The run removes only its own test node.
    const deck = mdb.repos.nodes.getByName('deck')!;
    expect((await api('DELETE', `/nodes/${deck.id}`, undefined, run.secret)).status).toBe(403);
    expect((await api('DELETE', `/nodes/${testNode.id}`, undefined, other.secret)).status).toBe(403);
    expect(mdb.repos.nodes.get(deck.id)).toBeTruthy();
    const rm = await api('DELETE', `/nodes/${testNode.id}?wipe=1`, undefined, run.secret);
    expect(rm.status, JSON.stringify(rm.body)).toBe(200);
    expect(mdb.repos.nodes.get(testNode.id)).toBeUndefined();
    realProbe.stop();
  });

  it('removing the test machine removes its probe, sessions and test node', async () => {
    const machines = new Machines();
    await connectNode('deck', { machines });
    const run = newRun();
    await enable('deck');
    const tm = (await api('POST', `/runs/${run.id}/test-machines`, { node: 'deck' }, run.secret)).body as TestMachine;
    const created = (await api('POST', `/runs/${run.id}/test-machines/${tm.id}/bootstrap`, undefined, run.secret))
      .body as ProvisionTokenCreated;
    const probe = probeClient(created.token, () => Promise.resolve(ok('')), 'tm-box');
    expect(await probe.ensureRegistered()).toBe(true);
    probe.start();
    await until(async () => (await probes())[0]?.status === 'connected');
    const probeId = (await probes())[0]!.id;
    const session = (await api('POST', '/provisions', { probe_id: probeId }, run.secret)).body as ProvisionSession;
    await api('POST', `/provisions/${session.id}/plan`, PLAN, run.secret);
    await api('POST', `/provisions/${session.id}/approve`, {}, run.secret);
    const join = (await api('POST', `/provisions/${session.id}/join-token`, {}, run.secret)).body as ProvisionJoinToken;
    const testNode = await connectNode(join.node_name, { token: /VIBEM_JOIN='([^']+)'/.exec(join.script)![1]! });
    expect(mdb.repos.nodes.get(testNode.id)).toBeTruthy();

    expect((await api('DELETE', `/runs/${run.id}/test-machines/${tm.id}`, undefined, run.secret)).status).toBe(200);
    await until(() => mdb.repos.nodes.get(testNode.id) === undefined);
    expect(mdb.repos.probes.list()).toEqual([]);
    expect(mdb.repos.provisionSessions.list()).toEqual([]);
    expect(mdb.repos.nodes.getByName('deck')).toBeTruthy();
    probe.stop();
  });

  it("a run that ends while the machine's node is offline still loses its probe, sessions and test node (VM-555)", async () => {
    const machines = new Machines();
    await connectNode('deck', { machines });
    const deckAgent = agents[agents.length - 1]!;
    const run = newRun();
    await enable('deck');
    const tm = (await api('POST', `/runs/${run.id}/test-machines`, { node: 'deck' }, run.secret)).body as TestMachine;
    const created = (await api('POST', `/runs/${run.id}/test-machines/${tm.id}/bootstrap`, undefined, run.secret))
      .body as ProvisionTokenCreated;
    const probe = probeClient(created.token, () => Promise.resolve(ok('')), 'tm-box');
    expect(await probe.ensureRegistered()).toBe(true);
    probe.start();
    await until(async () => (await probes())[0]?.status === 'connected');
    const probeId = (await probes())[0]!.id;
    const session = (await api('POST', '/provisions', { probe_id: probeId }, run.secret)).body as ProvisionSession;
    await api('POST', `/provisions/${session.id}/plan`, PLAN, run.secret);
    await api('POST', `/provisions/${session.id}/approve`, {}, run.secret);
    const join = (await api('POST', `/provisions/${session.id}/join-token`, {}, run.secret)).body as ProvisionJoinToken;
    const testNode = await connectNode(join.node_name, { token: /VIBEM_JOIN='([^']+)'/.exec(join.script)![1]! });

    // Another run ends: the sweep keeps everything of the active run.
    const other = newRun();
    const otherRun = mdb.repos.runs.update(other.id, { status: 'succeeded' });
    bus.publish({ type: 'run.ended', actor: 'system', run_id: other.id, data: { run: otherRun } as never });
    await new Promise((r) => setTimeout(r, 300));
    expect(mdb.repos.nodes.get(testNode.id)).toBeTruthy();
    expect(mdb.repos.probes.list()).toHaveLength(1);

    // The hosting node goes offline, the machine goes with its host (no node reports it), then the run ends.
    deckAgent.stop();
    machines.machines = [];
    const ended = mdb.repos.runs.update(run.id, { status: 'succeeded' });
    bus.publish({ type: 'run.ended', actor: 'system', run_id: run.id, data: { run: ended } as never });
    await until(() => mdb.repos.nodes.get(testNode.id) === undefined);
    await until(() => mdb.repos.probes.list().length === 0 && mdb.repos.provisionSessions.list().length === 0);
    expect(mdb.repos.nodes.getByName('deck')).toBeTruthy();
    probe.stop();
  });
});
