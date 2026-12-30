// Approving a confirmation executes the stored call (task VM-1035): a real master and a real NodeAgent with a fake
// executor. The controller's root command answers 409 with a card that shows the exact command, target and hash;
// the owner's approval makes the master run it once as the controller (no repeat by the controller), the card gets
// the result (HTTP status, then exit code and output tail of the job); a second approve or a repeat runs nothing; a
// waiting `GET /confirmations/:id?wait=` returns the result; otherwise the controller sees it as context with the
// owner's next message, once. Expired or changed requests are not executed and the card says why; a decline reaches
// the controller's context with the reason; the replay header is worthless from outside.
import { execFileSync } from 'node:child_process';
import { joinMaster, NodeAgent, nodeHello, type NodeExecInput, type NodeExecOutput } from '@vibem/node';
import {
  CALL_CONTEXT_HEADER,
  encodeCallContext,
  type Confirmation,
  type ConfirmationCard,
  type InboxItem,
  type JobAccepted,
  type NodeExecResult,
  type Run,
} from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { batchable, type ConfirmationService } from '../src/confirmations/service.js';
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

// The same item as a card in the chat of the session that asked, and its outcome as a message to it (task VM-3111).
describe('a confirmation in the chat of the session that asked (task VM-3111)', () => {
  let session: Run;
  let told: { run: string; text: string }[];

  const newSession = (over: Partial<Run> = {}): Run => {
    const internal =
      mdb.repos.projects.resolve('internal') ??
      mdb.repos.projects.create({ slug: 'internal', name: 'Internal', internal: true } as never);
    return mdb.repos.runs.create({
      project_id: internal.id,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      ...over,
    } as never) as Run;
  };
  const tokenOf = (run: Run) =>
    new TokenService({ repos: mdb.repos }).create({ scope: 'controller:global', name: `run ${run.id}` }).secret;
  const cards = async (run = session) =>
    (await api<{ items: ConfirmationCard[] }>('GET', `/runs/${run.id}/confirmations`)).body.items;
  const askFor = async (command: string, why = 'the disk is full', options: object = {}): Promise<string> => {
    const res = await api('POST', '/nodes/pi/exec', { command, as: 'host', ...options }, ctl, {
      [CALL_CONTEXT_HEADER]: encodeCallContext({ why })!,
    });
    expect(res.body.error).toMatchObject({ code: 'confirmation_required', details: { in_chat: true } });
    return res.body.error!.details!.inbox_item_id as string;
  };
  const expire = (id: string) =>
    mdb.sqlite
      .prepare(`UPDATE confirmations SET request = json_set(request, '$.expires_at', ?) WHERE inbox_item_id = ?`)
      .run(new Date(Date.now() - 1000).toISOString(), id);

  beforeEach(() => {
    session = newSession();
    ctl = tokenOf(session);
    told = [];
    confirmations().tell = (run, text) => Promise.resolve(void told.push({ run: run.id, text }));
    (confirmations() as unknown as { opts: { tellGraceMs: number } }).opts.tellGraceMs = 5;
  });

  it('shows the call at once; the owner approves, it runs once and the session is told the result', async () => {
    const asked: NodeExecInput[] = [];
    await connectNode('pi', (input, out) => {
      asked.push(input);
      out('stdout', ['freed 2 GB']);
      return Promise.resolve(done({ exit_code: 3 }));
    });
    const long = `journalctl --vacuum-size=200M && ${'echo x; '.repeat(300)}true`;
    const id = await askFor(long);
    const [card] = await cards();
    expect(card).toMatchObject({
      id,
      run_id: session.id,
      state: 'pending',
      item_status: 'open',
      why: 'the disk is full',
      exec: { command: long, node: 'pi', as: 'host' },
      answer: null,
    });
    // A request in a chat waits inbox.confirmation_minutes (2 h), not 30 minutes.
    expect(Math.round((Date.parse(card!.expires_at) - Date.now()) / 60_000)).toBe(120);
    // The inbox shows the same item, with the same request hash.
    expect(item(id).context).toContain(`- Request hash: \`${card!.hash}\``);

    // Never the caller itself: not the item, not the card's list, not Ask again.
    expect((await api('POST', `/inbox/${id}/answer`, { option: 'approve' }, ctl)).status).toBe(403);
    expect((await api('GET', `/runs/${session.id}/confirmations`, undefined, ctl)).status).toBe(403);
    expect((await api('POST', `/confirmations/${id}/ask-again`, undefined, ctl)).status).toBe(403);
    expect(asked).toHaveLength(0);

    expect((await api('POST', `/inbox/${id}/answer`, { option: 'approve' })).status).toBe(200);
    await until(() => told.length > 0);
    expect((await api('POST', `/inbox/${id}/answer`, { option: 'approve' })).status).toBe(409);
    expect(asked).toHaveLength(1);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ run: session.id });
    expect(told[0]!.text).toMatch(/approved and executed.*exit 3[\s\S]*freed 2 GB[\s\S]*do not repeat/);
    expect((await cards())[0]).toMatchObject({
      state: 'done',
      answer: { option: 'approve' },
      result: { job_status: 'failed', exit_code: 3, body: null },
    });
    // Told: not again with the owner's next message, nor by the sweep.
    expect(confirmations().takeNotes('controller:global')).toBeNull();
    await confirmations().tellDue();
    expect(told).toHaveLength(1);
  });

  it('names the target of a call by id: project slug, repo and node name; an unknown id stays (VM-3114)', async () => {
    const shop = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const blog = mdb.repos.projects.create({ slug: 'blog', name: 'Blog' });
    const lib = mdb.repos.repos.create({ project_id: shop.id, name: 'lib', role: 'code' } as never);
    const nodeId = await connectNode('pi', () => Promise.resolve(done()));
    const unknown = '01M86ZZZZZZZZZZZZZZZZZZZZZ';
    const titleOf = async (method: string, path: string, body?: unknown) => {
      const res = await api(method, path, body, ctl);
      expect(res.body.error?.code).toBe('confirmation_required');
      return item(res.body.error!.details!.inbox_item_id as string).title;
    };
    expect(await titleOf('POST', `/projects/${shop.id}/archive`)).toBe('Confirm: Archive a project (shop)');
    expect(await titleOf('POST', `/projects/${blog.id}/archive`)).toBe('Confirm: Archive a project (blog)');
    expect(await titleOf('DELETE', `/projects/${shop.id}/repos/${lib.id}`)).toMatch(/ \(shop \/ lib\)$/);
    // A long slug does not cut the repo's name after it (VM-3115).
    const long = mdb.repos.projects.create({ slug: `customer-portal-${'x'.repeat(24)}`, name: 'Portal' });
    const repo = mdb.repos.repos.create({ project_id: long.id, name: `${'y'.repeat(50)}-api`, role: 'code' } as never);
    const title = await titleOf('DELETE', `/projects/${long.id}/repos/${repo.id}`);
    expect(title.endsWith(` (${long.slug} / ${repo.name})`)).toBe(true);
    expect(await titleOf('POST', `/nodes/${nodeId}/exec`, { command: 'id', as: 'host' })).toMatch(/ \(pi\)$/);
    expect(await titleOf('DELETE', `/nodes/${unknown}`)).toContain(`(${unknown})`);
    // The exact id stays in the card's details.
    expect((await cards())[0]!.context).toContain(shop.id);
  });

  it('an outcome its waiting call took is not sent again; one whose caller hung up is', async () => {
    await connectNode('pi', () => Promise.resolve(done()));
    const waited = await askFor('uptime');
    const blocked = view(waited, ctl, 10);
    await new Promise((r) => setTimeout(r, 50));
    await api('POST', `/inbox/${waited}/answer`, { option: 'reject', text: 'later' });
    expect(await blocked).toMatchObject({ state: 'rejected' });
    await new Promise((r) => setTimeout(r, 50));
    expect(told).toHaveLength(0);

    const killed = await askFor('df -h');
    const abort = new AbortController();
    const call = fetch(`http://127.0.0.1:${port}/api/v1/confirmations/${killed}?wait=10`, {
      headers: { authorization: `Bearer ${ctl}` },
      signal: abort.signal,
    }).catch(() => null);
    await new Promise((r) => setTimeout(r, 50));
    abort.abort();
    await call;
    await new Promise((r) => setTimeout(r, 50));
    await api('POST', `/inbox/${killed}/answer`, { option: 'reject', text: 'not now' });
    await until(() => told.length > 0);
    expect(told[0]!.text).toMatch(/not executed \(rejected\).*not now[\s\S]*Do not make this call again/);
  });

  it('an expired card tells the session; Ask again asks it once and runs nothing', async () => {
    const asked: NodeExecInput[] = [];
    await connectNode('pi', (input) => {
      asked.push(input);
      return Promise.resolve(done());
    });
    const id = await askFor('apt-get upgrade -y');
    const early = await api('POST', `/confirmations/${id}/ask-again`);
    expect([early.status, early.body.error?.details?.reason]).toEqual([409, 'not_expired']);
    expire(id);
    confirmations().expireDue();
    await until(() => told.length > 0);
    expect(told[0]!.text).toMatch(/expired[\s\S]*Do not ask again on your own/);
    expect((await cards())[0]).toMatchObject({ state: 'expired', item_status: 'resolved', asked_again_at: null });
    // The answer comes too late in either place.
    expect((await api('POST', `/inbox/${id}/answer`, { option: 'approve' })).status).toBe(409);

    const again = await api<ConfirmationCard>('POST', `/confirmations/${id}/ask-again`);
    expect(again.status).toBe(200);
    expect(again.body.asked_again_at).not.toBeNull();
    expect(told[1]!.text).toContain("vibem node exec pi --as host -- 'apt-get upgrade -y'");
    expect(told[1]!.text).toContain('the disk is full');
    expect((await api('POST', `/confirmations/${id}/ask-again`)).status).toBe(409);
    expect(told).toHaveLength(2);
    expect(asked).toHaveLength(0);
    // The session's new call is a new card.
    expect(await askFor('apt-get upgrade -y')).not.toBe(id);
    expect((await cards()).map((c) => c.state)).toEqual(['expired', 'pending']);
  });

  it('Ask again gives the call in a form that repeats exactly it, or says that it is cut (task VM-3112)', async () => {
    await connectNode('pi', () => Promise.resolve(done()));
    const askedAgain = async (command: string, options: object = {}): Promise<string> => {
      const id = await askFor(command, 'why '.repeat(400), options);
      expire(id);
      expect((await api('POST', `/confirmations/${id}/ask-again`)).status).toBe(200);
      const { text } = told.findLast((t) => t.text.includes('asks you to make this call again'))!;
      // What a message to a running session may hold (`run.steer`).
      expect(text.length).toBeLessThanOrEqual(8000);
      return text;
    };
    // What a shell makes of the line in the message: the arguments `vibem` gets, and nothing else runs.
    const argv = (text: string): string[] => {
      const line = /^(`{3,})sh\n([\s\S]*?)\n\1$/m.exec(text)![2]!;
      const out = execFileSync('sh', ['-c', `vibem() { printf '%s\\0' "$@"; }\n${line}`], { encoding: 'utf8' });
      return out.split('\0').slice(0, -1);
    };
    for (const command of [
      `cd /var/log && rm -f old.log; echo "$HOME" | tail -1`,
      "printf '%s\\n' 'it'\\''s' `id -u` $(id)\ncat <<'EOF' > /tmp/x\n```\nEOF\n",
      `echo ${'x'.repeat(5000)}`,
    ]) {
      expect(argv(await askedAgain(command))).toEqual(['node', 'exec', 'pi', '--as', 'host', '--', command]);
    }
    const options = { timeout_s: 300, memory_mb: 1024, cwd: "/srv/it's here" };
    expect(argv(await askedAgain('make && make install', options))).toEqual(
      ['node', 'exec', 'pi', '--as', 'host', '--timeout', '300', '--memory', '1024', '--cwd', options.cwd].concat(
        '--',
        'make && make install',
      ),
    );
    // Too long for a message, also when only the quoting makes it so.
    for (const command of [`echo ${'x'.repeat(20_000)}`, `echo ${"'".repeat(3000)}`]) {
      const text = await askedAgain(command);
      expect(text).toContain('only the start of the call');
      expect(text).not.toMatch(/^`{3,}sh$/m);
    }
  });

  it('an open call of an ended session is listed in the next one and moves there when it asks again', async () => {
    await connectNode('pi', () => Promise.resolve(done()));
    const id = await askFor('reboot');
    mdb.repos.runs.update(session.id, { status: 'succeeded' } as never);
    const next = newSession();
    expect((await cards(next)).map((c) => [c.id, c.run_id])).toEqual([[id, session.id]]);
    // Another chat of the global controller does not show it.
    const chat = mdb.repos.controllerChats.create({
      project_id: next.project_id,
      title: 'other',
      created_by: 'owner',
    } as never);
    expect(await cards(newSession({ chat_id: chat.id } as never))).toEqual([]);
    ctl = tokenOf(next);
    expect(await askFor('reboot')).toBe(id);
    expect((await cards(next)).map((c) => c.run_id)).toEqual([next.id]);
    expect(await cards(session)).toEqual([]);
  });

  it('a session that cannot take the outcome gets it later; the setting decides how long a card waits', async () => {
    await connectNode('pi', () => Promise.resolve(done()));
    expect((await api('PATCH', '/config', { inbox: { confirmation_minutes: 10 } })).status).toBe(200);
    const id = await askFor('reboot');
    const [card] = await cards();
    expect(Math.round((Date.parse(card!.expires_at) - Date.now()) / 60_000)).toBe(10);
    let tries = 0;
    const tell = confirmations().tell!;
    confirmations().tell = () => Promise.reject(new Error(`node away ${++tries}`));
    await api('POST', `/inbox/${id}/answer`, { option: 'reject' });
    await until(() => tries === 1);
    confirmations().tell = tell;
    await new Promise((r) => setTimeout(r, 20));
    await confirmations().tellDue();
    expect(told).toHaveLength(1);
  });

  describe('calls of one kind share a card (task VM-3125)', () => {
    const mcp = async (name: string, token = ctl): Promise<string> => {
      const res = await api('POST', '/mcp', { name, transport: 'stdio', command: `${name}-mcp` }, token);
      expect([res.status, res.body.error?.code]).toEqual([409, 'confirmation_required']);
      return res.body.error!.details!.inbox_item_id as string;
    };
    const groups = (ids: string[]) => ids.map((id) => item(id).group_key ?? null);
    const age = (id: string, min: number) =>
      mdb.sqlite
        .prepare(
          `UPDATE confirmations SET request = json_set(request, '$.ttl_minutes', request ->> '$.ttl_minutes' + ?)
           WHERE inbox_item_id = ?`,
        )
        .run(min, id);
    const names = async () => (await api<{ items: { name: string }[] }>('GET', '/mcp')).body.items.map((m) => m.name);

    it('four additions are one batch; one is declined, the others run once each', async () => {
      const first = await mcp('radare2');
      expect(groups([first])).toEqual([null]);
      const ids = [first, await mcp('ghidra'), await mcp('reva'), await mcp('jadx')];
      expect(new Set(ids).size).toBe(4);
      expect(groups(ids)).toEqual(ids.map(() => `confirm-${first}`));
      expect((await cards()).map((c) => c.group)).toEqual(groups(ids));
      // Asked again while open: the same item, nothing new.
      expect(await mcp('ghidra')).toBe(ids[1]);
      expect(await mcp('radare2')).toBe(first);
      expect(mdb.repos.inbox.list({ group_key: `confirm-${first}` })).toHaveLength(4);

      await api('POST', `/inbox/${ids[2]}/answer`, { option: 'reject', text: 'not this one' });
      for (const id of [ids[0]!, ids[1]!]) await api('POST', `/inbox/${id}/answer`, { option: 'approve' });
      await until(
        async () => (await view(ids[0]!, owner)).state === 'done' && (await view(ids[1]!, owner)).state === 'done',
      );
      // The unanswered call of the batch did not run with the others.
      expect((await view(ids[3]!, owner)).state).toBe('pending');
      expect((await view(ids[2]!, owner)).state).toBe('rejected');
      expect(await names()).toEqual(expect.arrayContaining(['radare2', 'ghidra']));
      expect(await names()).not.toContain('reva');
      expect(await names()).not.toContain('jadx');
      await api('POST', `/inbox/${ids[3]}/answer`, { option: 'approve' });
      await until(async () => (await view(ids[3]!, owner)).state === 'done');
      expect((await names()).filter((n) => ['radare2', 'ghidra', 'jadx'].includes(n))).toHaveLength(3);
    });

    it('another operation, another session, a late call and an answered one start a card of their own', async () => {
      const a = await mcp('one');
      const other = await api('DELETE', '/mcp/one', undefined, ctl);
      expect(groups([a, other.body.error!.details!.inbox_item_id as string])).toEqual([null, null]);
      const elsewhere = await mcp('two', tokenOf(newSession()));
      expect(groups([a, elsewhere])).toEqual([null, null]);
      age(a, 11);
      const late = await mcp('three');
      expect(groups([a, late])).toEqual([null, null]);
      age(late, 9);
      expect(groups([await mcp('near'), late])).toEqual([`confirm-${late}`, `confirm-${late}`]);
      await api(
        'POST',
        `/inbox/${mdb.repos.inbox.list({ group_key: `confirm-${late}` }).find((i) => i.id !== late)!.id}/answer`,
        {
          option: 'reject',
        },
      );
      await api('POST', `/inbox/${late}/answer`, { option: 'reject' });
      expect(groups([await mcp('four')])).toEqual([null]);
    });

    it('commands on a machine are never batched', async () => {
      await connectNode('pi', () => Promise.resolve(done()));
      const ids = [await askFor('reboot'), await askFor('df -h'), await askFor('id')];
      expect(groups(ids)).toEqual([null, null, null]);
      expect(
        ['/nodes/:id/prune', '/diagnostics/fix', '/provisions/:id/exec', '/runs/:id/test-machines/:tm/exec'].map(
          (path) => batchable({ path }),
        ),
      ).toEqual([false, false, false, false]);
    });
  });
});
