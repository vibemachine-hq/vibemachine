// Test machines end to end (task VM-534, SPEC §17.43): a real master and a real NodeAgent over the node channel with a
// fake test machine handler. Both owner-only opt-ins gate them (a controller can change neither), only the run's own
// token (and the owner) reach them, scripts stream into a job, every step is audited on the run and the node, and the
// machines go at run end and by orphan reaping when the node connects.
import { joinMaster, NodeAgent, nodeHello, type TestMachineHandler } from '@vibem/node';
import { PROTOCOL_VERSION, TEST_MACHINE_PROTOCOL } from '@vibem/shared';
import type {
  Job,
  JobAccepted,
  NodeExecResult,
  NodeTestMachine,
  Run,
  TestMachine,
  TestMachineExecLog,
  TestMachineList,
} from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';
import { listenOnTestPort } from './ports.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let port: number;
let owner: string;
let ctl: string;
let projectCtl: string;
let tokens: TokenService;
let projectId: string;
const agents: NodeAgent[] = [];

beforeEach(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  ctl = tokens.create({ scope: 'controller:global' }).secret;
  projectId = mdb.repos.projects.create({ slug: 'vm', name: 'VM' }).id;
  projectCtl = tokens.create({ scope: `controller:${projectId}` }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db: mdb, tokens });
  port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
});
afterEach(async () => {
  for (const a of agents.splice(0)) a.stop();
  await app.close();
  mdb.close();
});

type Body<T> = T & { error?: { code: string; message: string; details?: Record<string, unknown> } };
async function api<T = unknown>(method: string, path: string, body?: unknown, token = owner) {
  const res = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      connection: 'close',
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as Body<T> };
}

async function until(cond: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

function newRun(status: Run['status'] = 'running') {
  const r = mdb.repos.runs.create({
    project_id: projectId,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status,
  });
  if (status !== 'running') return { id: r.id, token: owner };
  mdb.repos.runs.update(r.id, { started_at: new Date().toISOString() });
  return { id: r.id, token: tokens.create({ scope: `run:${r.id}` }).secret };
}

/** An in-memory test machine node: records every call. */
/** 10000 characters that differ along the line, so a lost piece shows (VM-1398). */
const LONG = Array.from({ length: 10_000 }, (_, i) => String.fromCharCode(33 + ((i * 7) % 90))).join('');

class FakeMachines implements TestMachineHandler {
  machines: NodeTestMachine[] = [];
  archive = Buffer.alloc(0);
  calls: string[] = [];
  reaped: string[][] = [];
  /** Lets the `slow` script print and end (VM-1562). */
  release: (() => void) | undefined;
  async create(input: { id: string; run_id: string; memory_mb: number; expires_at: string }) {
    this.calls.push(`create ${input.id} ${input.memory_mb}`);
    const tm: NodeTestMachine = {
      id: input.id,
      run_id: input.run_id,
      container: `vibem-test-machine-${input.id}`,
      volume: `vibem-test-machine-${input.id}-docker`,
      image: 'vibem-test-machine:abc',
      arch: 'amd64',
      status: 'running',
      memory_mb: input.memory_mb,
      created_at: new Date().toISOString(),
      expires_at: input.expires_at,
    };
    this.machines.push(tm);
    return tm;
  }
  async list(runId?: string) {
    return this.machines.filter((m) => !runId || m.run_id === runId);
  }
  async exec(
    input: { run_id: string; id: string; script: string; timeout_s: number },
    out: (stream: 'stdout' | 'stderr', lines: string[]) => void,
  ): Promise<NodeExecResult> {
    this.calls.push(`exec ${input.id} ${input.script}`);
    if (input.script === 'slow') {
      // VM-1562: output only once the test lets it go.
      await new Promise<void>((resolve) => (this.release = resolve));
      out('stdout', ['late']);
    } else if (input.script === 'long') {
      // The node cuts a long output line into 4000-character pieces (LineSink); the master adds `out| ` (VM-1398).
      out('stdout', [LONG.slice(0, 4000), LONG.slice(4000, 8000), LONG.slice(8000)]);
    } else {
      out('stdout', ['active', 'Server Version: 20.10.24']);
      out('stderr', ['note']);
    }
    return {
      exit_code: input.script.includes('fail') ? 2 : 0,
      signal: null,
      timed_out: false,
      cancelled: false,
      duration_ms: 5,
      stdout_bytes: 30,
      stderr_bytes: 5,
      truncated: false,
      user: `root (test machine ${input.id})`,
      error: null,
    };
  }
  async copyIn(_input: { run_id: string; id: string; path: string }, tar: AsyncIterable<Uint8Array>) {
    const parts: Buffer[] = [];
    for await (const part of tar) parts.push(Buffer.from(part));
    this.archive = Buffer.concat(parts);
  }
  async copyOut() {
    return (await import('node:stream')).Readable.from([this.archive]);
  }
  async remove(runId: string, id?: string) {
    this.calls.push(`remove ${runId}${id ? ` ${id}` : ''}`);
    const gone = this.machines.filter((m) => m.run_id === runId && (!id || m.id === id));
    this.machines = this.machines.filter((m) => !gone.includes(m));
    return { removed: gone, errors: [] };
  }
  async reap(active: ReadonlySet<string> | null) {
    this.reaped.push([...(active ?? [])]);
    const gone = this.machines.filter((m) => active && !active.has(m.run_id));
    this.machines = this.machines.filter((m) => !gone.includes(m));
    return { removed: gone, errors: [] };
  }
}

async function connectNode(name: string, machines: TestMachineHandler | undefined, proto?: number) {
  const nodes = (app as unknown as { nodes: { createJoinToken(i: { name: string }): { secret: string } } }).nodes;
  const joined = await joinMaster({
    master: `http://127.0.0.1:${port}`,
    joinToken: nodes.createJoinToken({ name }).secret,
    name,
    hello: nodeHello(),
  });
  const agent = new NodeAgent({
    master: `http://127.0.0.1:${port}`,
    token: joined.token,
    hello: () => nodeHello(proto !== undefined ? { proto } : {}),
    heartbeat: () => ({}),
    initialBackoffMs: 20,
    ...(machines ? { testMachines: machines } : {}),
  });
  agents.push(agent);
  agent.start();
  await until(() => agent.state === 'connected');
  return { id: joined.node.id };
}

async function enable(node = 'deck') {
  expect((await api('PATCH', `/nodes/${node}`, { settings: { 'runtime.allow_test_machines': true } })).status).toBe(
    200,
  );
  expect((await api('PATCH', '/projects/vm/config', { test_machines: { enabled: true } })).status).toBe(200);
}

describe('test machines (task VM-534)', () => {
  it('streams archives for the owning run and refuses sibling-run access', async () => {
    const fake = new FakeMachines();
    await connectNode('deck', fake);
    await enable();
    const run = newRun();
    const sibling = newRun();
    const created = await api<TestMachine>('POST', `/runs/${run.id}/test-machines`, { node: 'deck' }, run.token);
    expect(created.status).toBe(201);
    const path = `/runs/${run.id}/test-machines/${created.body.id}/files?path=/tmp`;
    const data = Buffer.alloc(3 * 1024 * 1024 + 17, 0x5a);
    const upload = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${run.token}`, 'content-type': 'application/x-tar', connection: 'close' },
      body: data,
    });
    expect(upload.status).toBe(200);
    expect(fake.archive).toEqual(data);
    const denied = await fetch(`http://127.0.0.1:${port}/api/v1${path.replace(run.id, sibling.id)}`, {
      headers: { authorization: `Bearer ${run.token}`, connection: 'close' },
    });
    expect(denied.status).toBe(403);
    const download = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
      headers: { authorization: `Bearer ${run.token}`, connection: 'close' },
    });
    expect(download.status).toBe(200);
    expect(download.headers.get('content-type')).toContain('application/x-tar');
    expect(Buffer.from(await download.arrayBuffer())).toEqual(data);
  });
  it('both owner-only opt-ins gate them; a controller can change neither (danger switches: danger.test.ts)', async () => {
    const fake = new FakeMachines();
    await connectNode('deck', fake);
    const run = newRun();
    // Off by default: 403 test_machines_not_allowed (project first, then node).
    let res = await api('POST', `/runs/${run.id}/test-machines`, { node: 'deck' }, run.token);
    expect(res.status).toBe(403);
    expect(res.body.error?.details).toMatchObject({ reason: 'test_machines_not_allowed' });
    expect(res.body.error?.message).toMatch(/test_machines\.enabled/);
    // Controllers cannot turn either on.
    for (const t of [ctl, projectCtl]) {
      const p = await api('PATCH', '/nodes/deck', { settings: { 'runtime.allow_test_machines': true } }, t);
      expect(p.status).toBe(403);
      const c = await api('PATCH', '/projects/vm/config', { test_machines: { enabled: true } }, t);
      expect(c.status, JSON.stringify(c.body)).toBe(403);
    }
    // The project's switch alone is not enough: the node's too.
    expect((await api('PATCH', '/projects/vm/config', { test_machines: { enabled: true } })).status).toBe(200);
    res = await api('POST', `/runs/${run.id}/test-machines`, { node: 'deck' }, run.token);
    expect(res.status).toBe(403);
    expect(res.body.error?.details).toMatchObject({ reason: 'test_machines_not_allowed' });
    expect(res.body.error?.message).toMatch(/runtime\.allow_test_machines/);
    expect(fake.calls).toEqual([]);
  });

  it('create, list, exec, follow and remove for the run itself; audited on the run and the node', async () => {
    const fake = new FakeMachines();
    const node = await connectNode('deck', fake);
    await enable();
    const run = newRun();
    const other = newRun();

    const created = await api<TestMachine>('POST', `/runs/${run.id}/test-machines`, { node: 'deck' }, run.token);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = `${run.id.slice(-8).toLowerCase()}-1`;
    expect(created.body).toMatchObject({ id, run_id: run.id, node_id: node.id, node: 'deck', arch: 'amd64' });
    expect(fake.calls).toEqual([`create ${id} 3072`]);
    // Default life: the run's time left (here the dev mode's limit), at most 240 min.
    const ttl = (Date.parse(created.body.expires_at!) - Date.now()) / 60_000;
    expect(ttl).toBeGreaterThan(1);
    expect(ttl).toBeLessThanOrEqual(240);

    // One per run.
    const again = await api('POST', `/runs/${run.id}/test-machines`, { node: 'deck', memory_mb: 1024 }, run.token);
    expect(again.status).toBe(409);
    expect(again.body.error?.details).toMatchObject({ reason: 'limit' });
    // Limits of the body.
    expect(
      (await api('POST', `/runs/${run.id}/test-machines`, { node: 'deck', memory_mb: 8192 }, run.token)).status,
    ).toBe(400);

    const list = await api<TestMachineList>('GET', `/runs/${run.id}/test-machines`, undefined, run.token);
    expect(list.body.items.map((t) => t.id)).toEqual([id]);

    // Another run's token, a controller: refused.
    expect((await api('GET', `/runs/${run.id}/test-machines`, undefined, other.token)).status).toBe(403);
    expect((await api('POST', `/runs/${run.id}/test-machines/${id}/exec`, { script: 'id' }, other.token)).status).toBe(
      403,
    );
    expect((await api('DELETE', `/runs/${run.id}/test-machines/${id}`, undefined, other.token)).status).toBe(403);
    expect((await api('GET', `/runs/${run.id}/test-machines`, undefined, projectCtl)).status).toBe(403);
    expect((await api('GET', `/runs/${run.id}/test-machines`, undefined, ctl)).status).toBe(403);
    // The owner may look.
    expect((await api('GET', `/runs/${run.id}/test-machines`)).status).toBe(200);

    const exec = await api<JobAccepted>(
      'POST',
      `/runs/${run.id}/test-machines/${id}/exec`,
      { script: 'systemctl is-active docker; docker info | grep Server' },
      run.token,
    );
    expect(exec.status, JSON.stringify(exec.body)).toBe(202);
    let log: TestMachineExecLog | undefined;
    await until(async () => {
      log = (
        await api<TestMachineExecLog>(
          'GET',
          `/runs/${run.id}/test-machines/${id}/exec/${exec.body.job_id}`,
          undefined,
          run.token,
        )
      ).body;
      return log.job.status === 'succeeded';
    });
    expect(log!.lines.map((l) => l.line)).toEqual(
      expect.arrayContaining(['out| active', 'out| Server Version: 20.10.24', 'err| note']),
    );
    expect((log!.job.result as { exit_code: number }).exit_code).toBe(0);
    const after = log!.lines.at(-1)!.seq;
    const rest = await api<TestMachineExecLog>(
      'GET',
      `/runs/${run.id}/test-machines/${id}/exec/${exec.body.job_id}?after=${after}`,
      undefined,
      run.token,
    );
    expect(rest.body.lines).toEqual([]);
    // Another run cannot read the script's job through its own run either.
    expect(
      (await api('GET', `/runs/${other.id}/test-machines/${id}/exec/${exec.body.job_id}`, undefined, other.token))
        .status,
    ).toBe(404);

    // A failing script: the job fails with the exit code.
    const bad = await api<JobAccepted>(
      'POST',
      `/runs/${run.id}/test-machines/${id}/exec`,
      { script: 'fail' },
      run.token,
    );
    let job: Job | undefined;
    await until(async () => {
      job = (
        await api<TestMachineExecLog>(
          'GET',
          `/runs/${run.id}/test-machines/${id}/exec/${bad.body.job_id}`,
          undefined,
          run.token,
        )
      ).body.job;
      return job.status === 'failed';
    });
    expect(job!.error).toMatch(/exit 2/);

    // A 10000-character line arrives whole (VM-1398): split into log lines that each fit, nothing cut.
    const long = await api<JobAccepted>(
      'POST',
      `/runs/${run.id}/test-machines/${id}/exec`,
      { script: 'long' },
      run.token,
    );
    let longLog: TestMachineExecLog | undefined;
    await until(async () => {
      longLog = (
        await api<TestMachineExecLog>(
          'GET',
          `/runs/${run.id}/test-machines/${id}/exec/${long.body.job_id}`,
          undefined,
          run.token,
        )
      ).body;
      return longLog.job.status === 'succeeded';
    });
    const outLines = longLog!.lines.map((l) => l.line).filter((l) => l.startsWith('out| '));
    expect(outLines.every((l) => l.length <= 4000)).toBe(true);
    expect(outLines.map((l) => l.slice(5)).join('')).toBe(LONG);

    const removed = await api('DELETE', `/runs/${run.id}/test-machines/${id}`, undefined, run.token);
    expect(removed.status).toBe(200);
    expect(removed.body).toMatchObject({ id, node: 'deck', container: `vibem-test-machine-${id}` });
    expect(fake.calls).toContain(`remove ${run.id} ${id}`);
    expect((await api('DELETE', `/runs/${run.id}/test-machines/${id}`, undefined, run.token)).status).toBe(404);

    // A new one after the removal gets the next number.
    const next = await api<TestMachine>('POST', `/runs/${run.id}/test-machines`, { node: 'deck' }, run.token);
    expect(next.body.id).toBe(`${run.id.slice(-8).toLowerCase()}-2`);

    const events = mdb.repos.events.list({
      types: ['test_machine.created', 'test_machine.exec', 'test_machine.removed'],
      limit: 20,
    });
    const types = events.map((e) => e.type).sort();
    expect(types).toEqual(
      [
        'test_machine.created',
        'test_machine.created',
        'test_machine.exec',
        'test_machine.exec',
        'test_machine.exec',
        'test_machine.removed',
      ].sort(),
    );
    for (const e of events) {
      expect(e.run_id).toBe(run.id);
      expect(e.node_id).toBe(node.id);
      expect(e.actor).toBe(`run:${run.id}`);
    }
    const ex = events.find(
      (e) =>
        e.type === 'test_machine.exec' &&
        (e.data as { exit_code: number; command: string }).exit_code === 0 &&
        (e.data as { command: string }).command !== 'long',
    )!;
    expect(ex.data).toMatchObject({ id, command: 'systemctl is-active docker; docker info | grep Server' });
  });

  it('a node lists the machines of every run on it, for the owner and the global controller (VM-2829)', async () => {
    const deck = await connectNode('deck', new FakeMachines());
    const plain = await connectNode('plain', undefined);
    await enable();
    const runs = [newRun(), newRun()];
    for (const run of runs) {
      const made = await api('POST', `/runs/${run.id}/test-machines`, { node: 'deck' }, run.token);
      expect(made.status, JSON.stringify(made.body)).toBe(201);
    }
    const list = await api<TestMachineList>('GET', `/nodes/${deck.id}/test-machines`);
    expect(list.status).toBe(200);
    expect(list.body.errors).toEqual([]);
    expect(list.body.items.map((t) => t.run_id).sort()).toEqual(runs.map((r) => r.id).sort());
    expect(list.body.items[0]).toMatchObject({ node: 'deck', node_id: deck.id });
    // A node without the handler has none.
    expect((await api('GET', `/nodes/${plain.id}/test-machines`)).body).toEqual({ items: [], errors: [] });
    expect((await api('GET', `/nodes/${deck.id}/test-machines`, undefined, ctl)).status).toBe(200);
    for (const token of [runs[0]!.token, projectCtl]) {
      expect((await api('GET', `/nodes/${deck.id}/test-machines`, undefined, token)).status).toBe(403);
    }
    expect((await api('GET', '/nodes/nowhere/test-machines')).status).toBe(404);
    // A node that is away is named instead of answering "none".
    for (const agent of agents.splice(0)) await agent.stop();
    await until(async () => {
      const away = await api<TestMachineList>('GET', `/nodes/${deck.id}/test-machines`);
      return away.body.errors[0]?.message === 'the node is not connected' && away.body.items.length === 0;
    });
  });

  it('following a script long-polls: one request waits for output or the end, not a poll every half second (VM-1562)', async () => {
    const fake = new FakeMachines();
    await connectNode('deck', fake);
    await enable();
    const run = newRun();
    const id = `${run.id.slice(-8).toLowerCase()}-1`;
    expect((await api('POST', `/runs/${run.id}/test-machines`, { node: 'deck' }, run.token)).status).toBe(201);
    const exec = await api<JobAccepted>(
      'POST',
      `/runs/${run.id}/test-machines/${id}/exec`,
      { script: 'slow' },
      run.token,
    );
    expect(exec.status).toBe(202);
    const url = (q: string) => `/runs/${run.id}/test-machines/${id}/exec/${exec.body.job_id}?${q}`;
    await until(() => fake.release !== undefined);
    // Nothing new: the request is held for wait_s, then answers with the running job and no lines.
    const after =
      (await api<TestMachineExecLog>('GET', url('after=0'), undefined, run.token)).body.lines.at(-1)?.seq ?? 0;
    let t0 = Date.now();
    const quiet = await api<TestMachineExecLog>('GET', url(`after=${after}&wait_s=1`), undefined, run.token);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
    expect(quiet.body.lines).toEqual([]);
    expect(quiet.body.job.status).toBe('running');
    // Output while it waits: answered at once with it, long before wait_s.
    t0 = Date.now();
    const pending = api<TestMachineExecLog>('GET', url(`after=${after}&wait_s=20`), undefined, run.token);
    setTimeout(() => fake.release!(), 300);
    const woke = await pending;
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(woke.body.lines.map((l) => l.line)).toContain('out| late');
    // An ended job answers at once; wait_s is capped at 30.
    await until(
      async () =>
        (await api<TestMachineExecLog>('GET', url('after=0'), undefined, run.token)).body.job.status === 'succeeded',
    );
    t0 = Date.now();
    const last = woke.body.lines.at(-1)!.seq;
    const ended = await api<TestMachineExecLog>('GET', url(`after=${last + 1000}&wait_s=20`), undefined, run.token);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(ended.body.job.status).toBe('succeeded');
    expect((await api('GET', url('wait_s=31'), undefined, run.token)).status).toBe(400);
  });

  it('removes the run’s machines when the run ends and reaps inactive runs’ machines on connect', async () => {
    const fake = new FakeMachines();
    const run = newRun();
    const gone = newRun('succeeded');
    // Left from before a node restart: one of a finished run.
    fake.machines.push({
      id: 'deadbeef-1',
      run_id: gone.id,
      container: 'vibem-test-machine-deadbeef-1',
      volume: 'vibem-test-machine-deadbeef-1-docker',
      image: 'i',
      arch: 'amd64',
      status: 'running',
      memory_mb: 3072,
      created_at: null,
      expires_at: null,
    });
    const node = await connectNode('deck', fake);
    await until(() => fake.reaped.length > 0);
    expect(fake.reaped[0]).toContain(run.id);
    expect(fake.reaped[0]).not.toContain(gone.id);
    expect(fake.machines).toEqual([]);
    await until(() => mdb.repos.events.list({ types: ['test_machine.removed'], limit: 5 }).length > 0);
    const reaped = mdb.repos.events.list({ types: ['test_machine.removed'], limit: 5 })[0]!;
    expect(reaped).toMatchObject({ run_id: gone.id, node_id: node.id, actor: 'system' });

    await enable();
    expect((await api('POST', `/runs/${run.id}/test-machines`, { node: 'deck' }, run.token)).status).toBe(201);
    const runs = (app as unknown as { runs: { end(r: Run, s: Run['status'], reason: string, actor: string): Run } })
      .runs;
    runs.end(mdb.repos.runs.get(run.id)!, 'succeeded', 'done', 'owner');
    await until(() => fake.machines.length === 0);
    expect(fake.calls).toContain(`remove ${run.id}`);
  });

  it('refuses an ended run, a restricted run network, an older node and a node without the handler', async () => {
    const fake = new FakeMachines();
    await connectNode('deck', fake);
    // An older node can only be connected while the master still accepts its protocol (N-1, VM-975): once
    // PROTOCOL_VERSION moved past TEST_MACHINE_PROTOCOL, no connected node lacks test machines and the case is moot.
    const oldProto = TEST_MACHINE_PROTOCOL - 1;
    const withOld = oldProto >= PROTOCOL_VERSION - 1;
    if (withOld) await connectNode('old', fake, oldProto);
    await connectNode('bare', undefined);
    await enable('deck');
    if (withOld) await enable('old');
    await enable('bare');
    const ended = newRun('failed');
    let res = await api('POST', `/runs/${ended.id}/test-machines`, { node: 'deck' });
    expect(res.status).toBe(409);
    expect(res.body.error?.details).toMatchObject({ reason: 'run_not_active' });

    const run = newRun();
    if (withOld) {
      res = await api('POST', `/runs/${run.id}/test-machines`, { node: 'old' }, run.token);
      expect(res.status).toBe(409);
      expect(res.body.error?.details).toMatchObject({ reason: 'node_outdated' });
    }

    res = await api('POST', `/runs/${run.id}/test-machines`, { node: 'bare' }, run.token);
    expect(res.status).toBe(409);
    expect(res.body.error?.details).toMatchObject({ reason: 'node_unsupported' });

    expect((await api('PATCH', '/projects/vm/config', { network: { dev: { policy: 'allowlist' } } })).status).toBe(200);
    res = await api('POST', `/runs/${run.id}/test-machines`, { node: 'deck' }, run.token);
    expect(res.status).toBe(409);
    expect(res.body.error?.details).toMatchObject({ reason: 'egress_restricted' });
    expect(fake.calls).toEqual([]);
  });
});
