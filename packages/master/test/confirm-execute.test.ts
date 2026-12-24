// Approving a confirmation executes the stored call (task VM-1035): a real master and a real NodeAgent with a fake
// executor. The controller's root command answers 409 with a card that shows the exact command, target and hash;
// the owner's approval makes the master run it once as the controller (no repeat by the controller), the card gets
// the result (HTTP status, then exit code and output tail of the job); a second approve or a repeat runs nothing; a
// waiting `GET /confirmations/:id?wait=` returns the result; otherwise the controller sees it as context with the
// owner's next message, once. Expired or changed requests are not executed and the card says why; a decline reaches
// the controller's context with the reason; the replay header is worthless from outside.
import { joinMaster, NodeAgent, nodeHello, type NodeExecInput, type NodeExecOutput } from '@vibem/node';
import type { Confirmation, InboxItem, JobAccepted, NodeExecResult } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { ConfirmationService } from '../src/confirmations/service.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';
import { listenOnTestPort } from './ports.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let port: number;
let owner: string;
let ctl: string;
const agents: NodeAgent[] = [];

beforeEach(async () => {
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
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

type Body<T> = T & { error?: { code: string; message: string; details?: Record<string, unknown> } };
async function api<T = unknown>(
  method: string,
  path: string,
  body?: unknown,
  token: string | null = owner,
  headers: Record<string, string> = {},
) {
  const res = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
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

const done = (r: Partial<NodeExecResult> = {}): NodeExecResult => ({
  exit_code: 0,
  signal: null,
  timed_out: false,
  cancelled: false,
  duration_ms: 12,
  stdout_bytes: 0,
  stderr_bytes: 0,
  truncated: false,
  user: 'root (host namespaces)',
  error: null,
  ...r,
});

type Exec = (input: NodeExecInput, out: NodeExecOutput, signal: AbortSignal) => Promise<NodeExecResult>;

async function connectNode(name: string, exec: Exec) {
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
    hello: () => nodeHello(),
    heartbeat: () => ({}),
    initialBackoffMs: 20,
    exec,
  });
  agents.push(agent);
  agent.start();
  await until(() => agent.state === 'connected');
  await api('PATCH', `/nodes/${name}`, { settings: { 'runtime.allow_host_exec': true } });
  return joined.node.id;
}

const confirmations = () => (app as unknown as { confirmations: ConfirmationService }).confirmations;
const item = (id: string) => mdb.repos.inbox.get(id) as InboxItem;
const view = async (id: string, token = ctl, wait = 0) =>
  (await api<Confirmation>('GET', `/confirmations/${id}${wait ? `?wait=${wait}` : ''}`, undefined, token)).body;

/** A controller's root command: the 409 and its item id. */
async function ask(command: string): Promise<string> {
  const res = await api('POST', '/nodes/pi/exec', { command, as: 'host' }, ctl);
  expect([res.status, res.body.error?.code]).toEqual([409, 'confirmation_required']);
  expect(res.body.error?.details).toMatchObject({ executes_on_approval: true, actor: 'controller:global' });
  return res.body.error!.details!.inbox_item_id as string;
}

describe('confirmations execute on approval (task VM-1035)', () => {
  it('approve runs the stored request once as the controller; the card shows the command, then the result', async () => {
    const asked: NodeExecInput[] = [];
    await connectNode('pi', (input, out) => {
      asked.push(input);
      out('stdout', ['Filesystem  Size  Used', '/dev/root    29G   11G']);
      return Promise.resolve(done({ exit_code: 3 }));
    });
    const id = await ask('df -h /');
    // Before approval: the exact command, the target (root on the host of pi), the request and its hash.
    const card = item(id);
    expect(card.context).toContain('- Command: `df -h /`');
    expect(card.context).toContain('**root on the host** of node `pi`');
    expect(card.context).toContain('- Request: `POST /api/v1/nodes/pi/exec`');
    const pending = await view(id);
    expect(pending).toMatchObject({ state: 'pending', method: 'POST', path: '/nodes/pi/exec', result: null });
    expect(card.context).toContain(`- Request hash: \`${pending.hash}\``);
    expect(asked).toHaveLength(0);

    // The owner approves; the controller does nothing more.
    expect((await api('POST', `/inbox/${id}/answer`, { option: 'approve' })).status).toBe(200);
    await until(async () => !!(await view(id, owner)).result?.job_status);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ command: 'df -h /', as: 'host' });
    const outcome = await view(id, owner);
    expect(outcome).toMatchObject({ state: 'done', result: { status: 202, exit_code: 3, job_status: 'failed' } });
    expect(outcome.result!.output_tail).toContain('/dev/root    29G   11G');
    // The job ran as the controller (audit), not as the owner.
    expect(mdb.repos.jobs.get(outcome.result!.job_id!)?.created_by).toBe('controller:global');
    // After approval: the result on the card (exit code, output tail), the item resolved.
    const after = item(id);
    expect(after.status).toBe('resolved');
    expect(after.context).toContain('**Result**');
    expect(after.context).toContain('exit code **3**');
    expect(after.context).toContain('/dev/root    29G   11G');
    expect(after.thread.map((m) => m.text).join('\n')).toMatch(/exit code 3/);

    // A second approve does nothing; a repeat by the controller answers the stored job and runs nothing.
    expect((await api('POST', `/inbox/${id}/answer`, { option: 'approve' })).status).toBe(409);
    const repeat = await api<JobAccepted>('POST', '/nodes/pi/exec', { command: 'df -h /', as: 'host' }, ctl, {
      'x-vibem-confirm': id,
    });
    expect([repeat.status, repeat.body.job_id]).toEqual([202, outcome.result!.job_id]);
    // Running the stored request again directly does nothing either.
    expect((await confirmations().settle(id))?.state).toBe('done');
    await new Promise((r) => setTimeout(r, 50));
    expect(asked).toHaveLength(1);
  });

  it("an approved call is not refused or counted by the session's guards (VM-2481)", async () => {
    let ran = 0;
    await connectNode('pi', () => {
      ran++;
      return Promise.resolve(done());
    });
    mdb.repos.config.put({ guards: { controller: { api_calls: 1 } } } as never);
    const internal = mdb.repos.projects.create({ slug: 'internal', name: 'Internal', internal: true } as never);
    const run = mdb.repos.runs.create({
      project_id: internal.id,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    });
    const tokens = new TokenService({ repos: mdb.repos });
    ctl = tokens.create({ scope: 'controller:global', name: `run ${run.id}` }).secret;
    const id = await ask('uptime'); // the session's only call
    expect((await api('POST', `/inbox/${id}/answer`, { option: 'approve' })).status).toBe(200);
    await until(async () => (await view(id, owner)).state === 'done');
    expect(ran).toBe(1);
    expect(app.guards!.counts(run.id)?.api_calls).toBe(1);
  });

  it('a waiting call gets the result; otherwise the controller sees it once with the next owner message', async () => {
    await connectNode('pi', () => Promise.resolve(done()));
    // A controller call still blocked in the wait returns the result as its answer (the CLI's --approval-wait).
    const waited = await ask('uptime');
    const blocked = view(waited, ctl, 10);
    await new Promise((r) => setTimeout(r, 100));
    expect((await api('POST', `/inbox/${waited}/answer`, { option: 'approve' })).status).toBe(200);
    expect(await blocked).toMatchObject({ state: 'done', result: { status: 202 } });
    // It was delivered by that answer: no context later.
    expect(confirmations().takeNotes('controller:global')).toBeNull();

    // Nobody waits: approval wakes no session (none is started), the outcome waits for the owner's next message.
    const quiet = await ask('df -h');
    expect((await api('POST', `/inbox/${quiet}/answer`, { option: 'approve' })).status).toBe(200);
    await until(async () => (await view(quiet, owner)).result?.job_status === 'succeeded');
    expect(mdb.repos.runs.list({})).toHaveLength(0);
    const notes = confirmations().takeNotes('controller:global');
    expect(notes).toContain(`inbox ${quiet} (POST /nodes/pi/exec): approved and executed, HTTP 202`);
    expect(notes).toContain('exit 0');
    expect(confirmations().takeNotes('controller:global')).toBeNull();
    // Still readable afterwards (vibem inbox show / GET /confirmations/:id).
    expect((await view(quiet)).state).toBe('done');
  });

  it('a decline is not executed and its reason reaches the controller', async () => {
    const asked: NodeExecInput[] = [];
    await connectNode('pi', (input) => {
      asked.push(input);
      return Promise.resolve(done());
    });
    const id = await ask('reboot');
    const res = await api('POST', `/inbox/${id}/answer`, { option: 'reject', text: 'not during the backup window' });
    expect(res.status).toBe(200);
    await until(async () => (await view(id, owner)).state === 'rejected');
    expect((await view(id, owner)).reason).toContain('not during the backup window');
    expect(confirmations().takeNotes('controller:global')).toContain('not during the backup window');
    expect(asked).toHaveLength(0);
  });

  it('expired or changed requests are not executed; the card says why', async () => {
    const asked: NodeExecInput[] = [];
    await connectNode('pi', (input) => {
      asked.push(input);
      return Promise.resolve(done());
    });
    const expired = await ask('apt-get upgrade -y');
    mdb.sqlite
      .prepare(`UPDATE confirmations SET request = json_set(request, '$.expires_at', ?) WHERE inbox_item_id = ?`)
      .run(new Date(Date.now() - 1000).toISOString(), expired);
    expect((await api('POST', `/inbox/${expired}/answer`, { option: 'approve' })).status).toBe(200);
    await until(async () => (await view(expired, owner)).state === 'expired');
    expect(item(expired).context).toMatch(/not executed\*\* \(expired\).*expired 30 min after it was made/);
    expect(item(expired).status).toBe('resolved');

    const changed = await ask('ls /root');
    mdb.sqlite
      .prepare(
        `UPDATE confirmations SET request = json_set(request, '$.body.command', 'rm -rf /') WHERE inbox_item_id = ?`,
      )
      .run(changed);
    expect((await api('POST', `/inbox/${changed}/answer`, { option: 'approve' })).status).toBe(200);
    await until(async () => (await view(changed, owner)).state === 'invalid');
    expect(item(changed).context).toMatch(/not executed\*\* \(invalid\).*no longer matches/);
    // A repeat by the controller is refused with the reason.
    const repeat = await api('POST', '/nodes/pi/exec', { command: 'ls /root', as: 'host' }, ctl, {
      'x-vibem-confirm': changed,
    });
    expect([repeat.status, repeat.body.error?.code]).toEqual([409, 'confirmation_invalid']);
    expect(asked).toHaveLength(0);
  });

  it('only the caller and the owner read a confirmation; the replay header is worthless from outside', async () => {
    await connectNode('pi', () => Promise.resolve(done()));
    const id = await ask('id');
    const tokens = new TokenService({ repos: mdb.repos });
    const project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const other = tokens.create({ scope: `controller:${project.id}` }).secret;
    // Another project's controller is stopped by the project confinement first, like `GET /inbox/:id`.
    expect((await api('GET', `/confirmations/${id}`, undefined, other)).status).toBe(403);
    const forged = await api('POST', '/nodes/pi/exec', { command: 'id', as: 'host' }, null, {
      'x-vibem-replay': 'guess',
      'x-vibem-confirm': id,
    });
    expect(forged.status).toBe(401);
  });
});
