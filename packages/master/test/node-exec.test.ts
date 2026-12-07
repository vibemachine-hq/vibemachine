// Commands on nodes end to end (task VM-347, SPEC §17.41): a real master and a real NodeAgent over the node channel
// with a fake executor. Output streams into the job log (redacted), the job ends with the exit code, every call is
// audited; root needs the owner's per-node switch and, for a controller, the owner's approval each time; project
// controllers and run tokens never get the route; an older node answers node_outdated.
import { joinMaster, NodeAgent, nodeHello, type NodeExecInput, type NodeExecOutput } from '@vibem/node';
import type { InboxItem, Job, JobAccepted, JobLogLine, NodeExecResult } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';
import { listenOnTestPort } from './ports.js';

// Built at runtime so the source holds no token-shaped literal (GitHub push protection, VM-59).
const FAKE_GH_TOKEN = `ghp_${'abcdefghijklmnopqrstuvwxyz0123456789'}`;

let mdb: MasterDatabase;
let app: FastifyInstance;
let port: number;
let owner: string;
let ctl: string;
let tokens: TokenService;
const agents: NodeAgent[] = [];

beforeEach(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  ctl = tokens.create({ scope: 'controller:global' }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db: mdb, tokens });
  port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
});
afterEach(async () => {
  for (const a of agents.splice(0)) a.stop();
  await app.close();
  mdb.close();
});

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

const done = (r: Partial<NodeExecResult> = {}): NodeExecResult => ({
  exit_code: 0,
  signal: null,
  timed_out: false,
  cancelled: false,
  duration_ms: 12,
  stdout_bytes: 0,
  stderr_bytes: 0,
  truncated: false,
  user: 'node (uid 1000)',
  error: null,
  ...r,
});

type Exec = (input: NodeExecInput, out: NodeExecOutput, signal: AbortSignal) => Promise<NodeExecResult>;

/** Joins node `name` and connects a NodeAgent with `exec`; `proto` overrides its protocol. */
async function connectNode(name: string, exec: Exec | undefined, proto?: number) {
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
    ...(exec ? { exec } : {}),
  });
  agents.push(agent);
  agent.start();
  await until(() => agent.state === 'connected');
  return { id: joined.node.id, token: joined.token };
}

async function finished(jobId: string): Promise<Job> {
  let job: Job | undefined;
  await until(async () => {
    job = (await api<Job>('GET', `/jobs/${jobId}`)).body;
    return ['succeeded', 'failed', 'cancelled'].includes(job.status);
  });
  return job!;
}

const logLines = async (jobId: string) =>
  (await api<{ items: JobLogLine[] }>('GET', `/jobs/${jobId}/logs?limit=500`)).body.items.map((l) => l.line);

describe('POST /nodes/:id/exec (task VM-347)', () => {
  it('runs as the node user for the owner and the global controller: streamed output, exit code, audit, redaction', async () => {
    const asked: NodeExecInput[] = [];
    let release: (() => void) | undefined;
    const node = await connectNode('pi', async (input, out) => {
      asked.push(input);
      out('stdout', ['Filesystem  Size  Used', '/dev/root    29G   11G']);
      out('stderr', [`warning: token ${FAKE_GH_TOKEN}`]);
      // Hold the command until the test saw its first lines: they stream while it runs.
      await new Promise<void>((resolve) => (release = resolve));
      out('stdout', ['done']);
      return done({ stdout_bytes: 60, stderr_bytes: 52 });
    });
    const res = await api<JobAccepted>('POST', '/nodes/pi/exec', { command: 'df -h /' });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(res.body.job).toMatchObject({ kind: 'node.exec', status: 'running', node_id: node.id, created_by: 'owner' });
    expect(res.body.job.params).toMatchObject({ as: 'node', command: 'df -h /', timeout_s: 60, memory_mb: 512 });
    await until(async () => (await logLines(res.body.job_id)).some((l) => l.includes('/dev/root')));
    expect((await api<Job>('GET', `/jobs/${res.body.job_id}`)).body.status).toBe('running');
    release!();
    const job = await finished(res.body.job_id);
    expect(job.status).toBe('succeeded');
    expect(job.result).toMatchObject({
      exit_code: 0,
      as: 'node',
      node_name: 'pi',
      stdout_tail: 'Filesystem  Size  Used\n/dev/root    29G   11G\ndone\n',
    });
    expect(asked).toEqual([{ command: 'df -h /', as: 'node', timeout_s: 60, memory_mb: 512 }]);
    const lines = await logLines(res.body.job_id);
    expect(lines).toContain('$ df -h /');
    expect(lines).toContain('out| /dev/root    29G   11G');
    // Known secret patterns never reach the job log or the result.
    expect(lines.join('\n')).not.toContain('ghp_abcdefghij');
    expect(lines.some((l) => l.startsWith('err| warning: token') && l.includes('[REDACTED]'))).toBe(true);
    expect(JSON.stringify(job.result)).not.toContain('ghp_abcdefghij');
    const audit = mdb.repos.events.list({ types: ['node.exec'], limit: 5 });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor: 'owner', node_id: node.id });
    expect(audit[0]!.data).toMatchObject({ as: 'node', command: 'df -h /', exit_code: 0, duration_ms: 12 });

    // The global controller too, with wait: the answer carries the finished job; a failing command fails the job
    // with its exit code and output tail kept.
    let boxToken = '';
    const failing = await connectNode('box', (input, out) => {
      // The node's own token never leaves the node in a command's output (it redacts it itself).
      out('stdout', [`token: ${boxToken}`]);
      out('stderr', [`${input.command}: not found`]);
      return Promise.resolve(done({ exit_code: 127 }));
    });
    boxToken = failing.token;
    const waited = await api<JobAccepted>(
      'POST',
      `/nodes/${failing.id}/exec`,
      { command: 'nosuch', timeout_s: 5, memory_mb: 64, cwd: '/tmp', wait: true },
      ctl,
    );
    expect(waited.status, JSON.stringify(waited.body)).toBe(202);
    expect(boxToken.length).toBeGreaterThan(8);
    expect((await logLines(waited.body.job_id)).join('\n')).not.toContain(boxToken);
    expect(await logLines(waited.body.job_id)).toContain('out| token: [REDACTED]');
    expect(waited.body.job).toMatchObject({ status: 'failed', created_by: 'controller:global' });
    expect(waited.body.job.error).toMatch(/exit 127: nosuch: not found/);
    expect(waited.body.job.result).toMatchObject({ exit_code: 127, stderr_tail: 'nosuch: not found\n' });
    const audit2 = mdb.repos.events.list({ types: ['node.exec'], limit: 5 }).map((e) => e.actor);
    expect(audit2.sort()).toEqual(['controller:global', 'owner']);
  });

  it('project controllers and run tokens get 403; an offline node answers node_unavailable', async () => {
    let calls = 0;
    await connectNode('pi', () => {
      calls++;
      return Promise.resolve(done());
    });
    const project = mdb.repos.projects.create({ slug: 'demo', name: 'Demo' });
    const pctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    });
    const runToken = tokens.create({ scope: `run:${run.id}` }).secret;
    for (const t of [pctl, runToken]) {
      expect((await api('POST', '/nodes/pi/exec', { command: 'id' }, t)).status).toBe(403);
      expect((await api('POST', '/nodes/pi/exec', { command: 'id', as: 'host' }, t)).status).toBe(403);
    }
    expect(calls).toBe(0);

    // No older node case: since protocol 36 (VM-470) every node the master accepts (N-1 = 36 since VM-534) has `node.exec`.
    mdb.repos.nodes.create({ name: 'gone', arch: 'arm64' });
    const gone = await api('POST', '/nodes/gone/exec', { command: 'id' });
    expect([gone.status, gone.body.error?.details?.reason]).toEqual([409, 'node_unavailable']);
    // Limits are validated: at most 600 s, 4096 MB.
    expect((await api('POST', '/nodes/pi/exec', { command: 'id', timeout_s: 601 })).status).toBe(400);
    expect((await api('POST', '/nodes/pi/exec', { command: 'id', memory_mb: 9000 })).status).toBe(400);
  });

  it('as host: refused unless the owner allowed it on the node; then the owner runs it, a controller per approval', async () => {
    const asked: NodeExecInput[] = [];
    const node = await connectNode('pi', (input) => {
      asked.push(input);
      return Promise.resolve(done({ user: 'root (host namespaces)' }));
    });
    const refused = await api('POST', '/nodes/pi/exec', { command: 'systemctl restart docker', as: 'host' });
    expect([refused.status, refused.body.error?.details?.reason]).toEqual([403, 'host_exec_not_allowed']);
    const refusedCtl = await api('POST', '/nodes/pi/exec', { command: 'reboot', as: 'host' }, ctl);
    // No approval is asked for a call that would be refused anyway.
    expect([refusedCtl.status, refusedCtl.body.error?.details?.reason]).toEqual([403, 'host_exec_not_allowed']);
    expect(mdb.repos.inbox.list({}).filter((i) => i.type === 'approval')).toHaveLength(0);

    // Only the owner turns the switch on.
    const patch = { settings: { 'runtime.allow_host_exec': true } };
    expect((await api('PATCH', '/nodes/pi', patch, ctl)).status).toBe(403);
    expect((await api('PATCH', '/nodes/pi', patch)).status).toBe(200);

    const ownerRun = await api<JobAccepted>('POST', '/nodes/pi/exec', {
      command: 'systemctl restart docker',
      as: 'host',
      wait: true,
    });
    expect(ownerRun.status, JSON.stringify(ownerRun.body)).toBe(202);
    expect(ownerRun.body.job).toMatchObject({
      status: 'succeeded',
      result: { as: 'host', user: 'root (host namespaces)' },
    });

    // A controller asks; the owner approves; the same call runs once with the approval.
    const body = { command: 'systemctl restart docker', as: 'host', wait: true };
    const ask = await api('POST', '/nodes/pi/exec', body, ctl);
    expect(ask.status).toBe(409);
    expect(ask.body.error?.code).toBe('confirmation_required');
    const itemId = ask.body.error!.details!.inbox_item_id as string;
    expect(asked).toHaveLength(1);
    const item = (await api<InboxItem>('GET', `/inbox/${itemId}`)).body;
    expect(item.title).toMatch(/Confirm/);
    expect((await api('POST', `/inbox/${itemId}/answer`, { option: 'approve' })).status).toBe(200);
    const confirmed = await api<JobAccepted>('POST', '/nodes/pi/exec', body, ctl, itemId);
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(202);
    expect(confirmed.body.job.status).toBe('succeeded');
    expect(asked.map((a) => a.as)).toEqual(['host', 'host']);
    // Used once (VM-1035: executed on approval): a repeat answers the stored job, the command does not run again.
    const repeat = await api<JobAccepted>('POST', '/nodes/pi/exec', body, ctl, itemId);
    expect(repeat.body.job.id).toBe(confirmed.body.job.id);
    expect(asked).toHaveLength(2);
    const audit = mdb.repos.events.list({ types: ['node.exec'], limit: 5 });
    expect(audit.map((e) => [e.actor, (e.data as { as: string }).as]).sort()).toEqual([
      ['controller:global', 'host'],
      ['owner', 'host'],
    ]);
    expect(audit.every((e) => e.summary.includes('as ROOT') && e.node_id === node.id)).toBe(true);

    // The owner turns it off again: refused at once.
    await api('PATCH', '/nodes/pi', { settings: { 'runtime.allow_host_exec': false } });
    expect((await api('POST', '/nodes/pi/exec', { command: 'id', as: 'host' })).status).toBe(403);
  });

  it('danger mode (VM-462): the global controller runs commands on nodes; root still needs the node opt-in, set by the owner only, and an approval per call', async () => {
    const asked: NodeExecInput[] = [];
    await connectNode('pi', (input) => {
      asked.push(input);
      return Promise.resolve(done({ user: input.as === 'host' ? 'root (host namespaces)' : 'vibem' }));
    });
    mdb.repos.config.put({
      controllers: { danger_mode: true, danger_mode_until: new Date(Date.now() + 3_600_000).toISOString() },
    } as never);
    const plain = await api<JobAccepted>('POST', '/nodes/pi/exec', { command: 'docker ps', wait: true }, ctl);
    expect(plain.status, JSON.stringify(plain.body)).toBe(202);
    expect(plain.body.job.status).toBe('succeeded');
    // The machine's opt-in stays the owner's even in danger mode.
    const optIn = await api('PATCH', '/nodes/pi', { settings: { 'runtime.allow_host_exec': true } }, ctl);
    expect(optIn.status).toBe(403);
    expect((await api('POST', '/nodes/pi/exec', { command: 'id', as: 'host' }, ctl)).body.error?.details?.reason).toBe(
      'host_exec_not_allowed',
    );
    expect((await api('PATCH', '/nodes/pi', { settings: { 'runtime.allow_host_exec': true } })).status).toBe(200);
    const ask = await api('POST', '/nodes/pi/exec', { command: 'id', as: 'host' }, ctl);
    expect(ask.body.error?.code).toBe('confirmation_required');
    expect(asked.map((a) => a.as ?? 'node')).toEqual(['node']);
    const audit = mdb.repos.events.list({ types: ['node.exec'], limit: 5 });
    expect(audit.map((e) => e.actor)).toEqual(['controller:global']);
  });

  it('a node that refuses root (VIBEM_HOST_EXEC=off) answers 409 host_exec_refused; cancel stops a running command', async () => {
    let cancelled = false;
    await connectNode('pi', (input, _out, signal) => {
      if (input.as === 'host') {
        const err = Object.assign(new Error('this machine refuses root commands (VIBEM_HOST_EXEC=off)'), {
          code: 'host_exec_refused',
        });
        return Promise.reject(err);
      }
      return new Promise((resolve) =>
        signal.addEventListener('abort', () => {
          cancelled = true;
          resolve(done({ exit_code: null, signal: 'SIGTERM', cancelled: true, error: 'cancelled' }));
        }),
      );
    });
    await api('PATCH', '/nodes/pi', { settings: { 'runtime.allow_host_exec': true } });
    const r = await api<JobAccepted>('POST', '/nodes/pi/exec', { command: 'id', as: 'host', wait: true });
    expect(r.body.job.status).toBe('failed');
    expect(r.body.job.error).toMatch(/refuses root commands/);

    const started = await api<JobAccepted>('POST', '/nodes/pi/exec', { command: 'sleep 500', timeout_s: 600 });
    expect(started.body.job.status).toBe('running');
    expect((await api('POST', `/jobs/${started.body.job_id}/cancel`)).status).toBe(200);
    const job = await finished(started.body.job_id);
    expect(job.status).toBe('cancelled');
    await until(() => cancelled);
  });
});
