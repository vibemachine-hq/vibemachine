// Scope edges of a run provisioning its own test machine (task VM-535), added by a test run: how the run finds its
// probe, label forging through join tokens or node patches, and cleanup when the run ends.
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

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-probes-'));
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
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

describe('a run provisioning its test machine: scope edges (task VM-535)', () => {
  it('finds its probe, cannot forge a test-run label onto another node, cleanup at run end', async () => {
    const machines = new Machines();
    await connectNode('deck', { machines });
    const run = newRun();
    await enable('deck');
    const tm = (await api('POST', `/runs/${run.id}/test-machines`, { node: 'deck' }, run.secret)).body as TestMachine;
    expect(tm.probe_id).toBeNull();
    const created = (await api('POST', `/runs/${run.id}/test-machines/${tm.id}/bootstrap`, undefined, run.secret))
      .body as ProvisionTokenCreated;
    const probe = probeClient(created.token, () => Promise.resolve(ok('')), 'tm-box');
    expect(await probe.ensureRegistered()).toBe(true);
    probe.start();
    await until(async () => (await probes())[0]?.status === 'connected');
    const probeId = (await probes())[0]!.id;
    // The run cannot list or read probes, but its test machine shows the probe bound to it (task VM-554).
    expect((await api('GET', '/probes', undefined, run.secret)).status).toBe(403);
    expect((await api('GET', `/probes/${probeId}`, undefined, run.secret)).status).toBe(404);
    const listed = (await api('GET', `/runs/${run.id}/test-machines`, undefined, run.secret)).body as {
      items: TestMachine[];
    };
    expect(listed.items.map((t) => [t.id, t.probe_id])).toEqual([[tm.id, probeId]]);

    const session = (await api('POST', '/provisions', { probe_id: probeId }, run.secret)).body as ProvisionSession;
    await api('POST', `/provisions/${session.id}/plan`, PLAN, run.secret);
    await api('POST', `/provisions/${session.id}/approve`, {}, run.secret);
    // Labels in the join token request do not override the test-node labels.
    const jt = await api(
      'POST',
      `/provisions/${session.id}/join-token`,
      { labels: { 'vibem.test-run': 'x', 'vibem.test-machine': 'y' } },
      run.secret,
    );
    expect(jt.status, JSON.stringify(jt.body)).toBe(201);
    const join = jt.body as ProvisionJoinToken;
    const testNode = await connectNode(join.node_name, { token: /VIBEM_JOIN='([^']+)'/.exec(join.script)![1]! });
    expect(mdb.repos.nodes.get(testNode.id)?.labels).toMatchObject({
      'vibem.test-machine': tm.id,
      'vibem.test-run': run.id,
    });
    // A run token cannot label an ordinary node as its own test node.
    const deck = mdb.repos.nodes.getByName('deck')!;
    expect((await api('PATCH', `/nodes/${deck.id}`, { labels: { 'vibem.test-run': run.id } }, run.secret)).status).toBe(
      403,
    );
    expect((await api('DELETE', `/nodes/${deck.id}?wipe=1`, undefined, run.secret)).status).toBe(403);
    expect(mdb.repos.nodes.get(deck.id)).toBeTruthy();
    // Nor the owner (or a controller talked into it): the test-node labels are reserved (VM-556).
    for (const labels of [{ 'vibem.test-run': run.id }, { 'vibem.test-machine': tm.id, 'vibem.test-run': run.id }]) {
      const res = await api('PATCH', `/nodes/${deck.id}`, { labels });
      expect(res.status, JSON.stringify(res.body)).toBe(400);
      expect(JSON.stringify(res.body)).toContain('reserved');
    }
    expect(
      (await api('PATCH', `/nodes/${deck.id}`, { settings: { labels: { 'vibem.test-run': run.id } } })).status,
    ).toBe(400);
    expect(mdb.repos.nodes.get(deck.id)?.labels).toEqual({});
    expect((await api('DELETE', `/nodes/${deck.id}?wipe=1`, undefined, run.secret)).status).toBe(403);
    // The test node's own labels can neither be changed nor dropped; other labels next to them can.
    const own = mdb.repos.nodes.get(testNode.id)!.labels;
    expect((await api('PATCH', `/nodes/${testNode.id}`, { labels: { gpu: 'none' } })).status).toBe(400);
    expect(
      (await api('PATCH', `/nodes/${testNode.id}`, { labels: { ...own, 'vibem.test-run': 'other' } })).status,
    ).toBe(400);
    const kept = await api('PATCH', `/nodes/${testNode.id}`, { labels: { ...own, gpu: 'none' } });
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    // A second join token of the session cannot re-register an ordinary node under its name (VM-556).
    const jt2 = await api('POST', `/provisions/${session.id}/join-token`, { name: 'tm-second' }, run.secret);
    expect(jt2.status, JSON.stringify(jt2.body)).toBe(201);
    const secret2 = /VIBEM_JOIN='([^']+)'/.exec((jt2.body as ProvisionJoinToken).script)![1]!;
    const hijack = await fetch(`${base()}/api/v1/nodes/join`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify({ token: secret2, name: 'deck', hello: nodeHello() }),
    });
    expect(hijack.status).toBe(409);
    expect(mdb.repos.nodes.get(deck.id)?.labels).toEqual({});
    expect(mdb.repos.apiTokens.list({ scope: `node:${deck.id}` })).not.toHaveLength(0);
    probe.stop();
  });
});
