// Provisioning sessions end to end (task 509): a real master and the real probe client — inspection before approval,
// the plan with per-step approval of dangerous steps, the safety guard (no firewall/SSH/disk/kernel command outside a
// step approved for it), step progress, the session's own agent run vs other run tokens, finish/cancel closing the
// probe session, and restore after a master restart.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProbeClient, type ProbeRunFn } from '@vibem/node';
import type { Probe, ProbeExecResult, ProvisionSession, ProvisionSessionDetail } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { provisionAgentMessage } from '../src/nodes/provision-agent.js';
import { provisionAgentState } from '../src/nodes/provision-sessions.js';
import { NodeTls } from '../src/tls/node-tls.js';
import { probeWebSocket } from './probe-ws.js';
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

/** The owner reads the plan and approves that revision. */
const approve = async (path: string, steps: string[] = []) => {
  const { plan } = (await api('GET', path)).body as ProvisionSession;
  return api('POST', `${path}/approve`, { steps, plan_revision: plan?.revision });
};

const probes = async () => ((await api('GET', '/probes')).body as { items: Probe[] }).items;

function client(token: string, run: ProbeRunFn) {
  return new ProbeClient({
    master: base(),
    token,
    statePath: join(dir, `state-${Math.random()}`),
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
    // Plain HTTP here (the real probe pins the CA over HTTPS: bootstrap.it / task 504).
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

async function connectedProbe(
  ran: string[],
  answer: (text: string) => ProbeExecResult = () => ok('done\n'),
): Promise<{ probe: ReturnType<typeof client>; id: string }> {
  const created = (await api('POST', '/nodes/provision-tokens', { name: 'gpu box' })).body as { token: string };
  const probe = client(created.token, (command) => {
    const text = 'argv' in command ? command.argv.join(' ') : command.script;
    ran.push(text);
    return Promise.resolve(answer(text));
  });
  expect(await probe.ensureRegistered()).toBe(true);
  probe.start();
  await until(async () => (await probes())[0]?.status === 'connected');
  return { probe, id: (await probes())[0]!.id };
}

function runToken(): { id: string; secret: string } {
  const project = mdb.repos.projects.list()[0] ?? mdb.repos.projects.create({ slug: 'internal', name: 'Internal' });
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'controller',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  return { id: run.id, secret: tokens.create({ scope: `run:${run.id}` }).secret };
}

const PLAN = {
  summary: 'Docker, a vibem user and the node service; open the node port in the firewall.',
  steps: [
    { title: 'Install Docker', why: 'Runs need a container runtime.', changes: 'docker.io package, docker service' },
    {
      title: 'Allow the node port',
      why: 'The master reaches the node on 3100.',
      changes: 'ufw rule for 3100/tcp',
      danger: ['network'],
      rollback: 'ufw delete allow 3100/tcp',
    },
    { title: 'Format the data disk', why: 'Room for images.', changes: 'ext4 on /dev/sdb1', danger: ['disk'] },
  ],
};

describe('provisioning sessions (task 509)', () => {
  it('inspect → plan → approve → guarded execution → done; only its own run reaches it', async () => {
    const ran: string[] = [];
    const { probe, id: probeId } = await connectedProbe(ran);
    const agent = runToken();
    const stranger = runToken();

    const created = await api('POST', '/provisions', { probe_id: probeId });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const session = created.body as ProvisionSession;
    expect(session).toMatchObject({ status: 'inspecting', probe_name: 'gpu box', probe_connected: true, plan: null });
    // One active session per probe.
    expect((await api('POST', '/provisions', { probe_id: probeId })).status).toBe(409);
    await until(async () => (await probes())[0]!.sessions.includes(session.id));
    app.provisions!.attachRun(session.id, agent.id);
    const sid = session.id;
    const path = `/provisions/${sid}`;

    // Run tokens: the session's own agent only; owner-only routes stay the owner's.
    const detail = await api('GET', path, undefined, agent.secret);
    expect(detail.status).toBe(200);
    expect((detail.body as ProvisionSessionDetail).inventory).toMatchObject({ hostname: 'gpu-box' });
    expect((await api('GET', path, undefined, stranger.secret)).status).toBe(404);
    expect((await api('POST', `${path}/exec`, { command: { argv: ['id'] } }, stranger.secret)).status).toBe(404);
    expect((await api('GET', '/provisions', undefined, agent.secret)).status).toBe(403);

    // Inspection runs before approval; changes do not.
    const looked = await api('POST', `${path}/exec`, { command: { script: 'lsblk; ufw status' } }, agent.secret);
    expect(looked.body).toMatchObject({ ok: true, stdout: 'done\n' });
    const early = await api(
      'POST',
      `${path}/exec`,
      { command: { script: 'apt-get install -y docker.io' } },
      agent.secret,
    );
    expect(early.status).toBe(403);
    expect(JSON.stringify(early.body)).toMatch(/only inspection runs before the owner approved/);
    expect((await api('POST', `${path}/exec`, { step: 's1', command: { argv: ['true'] } }, agent.secret)).status).toBe(
      409,
    );

    // A network step needs its rollback.
    const noRollback = structuredClone(PLAN);
    delete (noRollback.steps[1] as { rollback?: string }).rollback;
    expect((await api('POST', `${path}/plan`, noRollback, agent.secret)).status).toBe(400);
    const proposed = await api('POST', `${path}/plan`, PLAN, agent.secret);
    expect(proposed.status, JSON.stringify(proposed.body)).toBe(200);
    expect(proposed.body).toMatchObject({
      status: 'awaiting_approval',
      plan: {
        steps: [
          { id: 's1', status: 'pending' },
          { id: 's2', danger: ['network'] },
          { id: 's3', danger: ['disk'] },
        ],
      },
    });
    // The agent cannot approve its own plan; the owner can reject it and the agent revises.
    expect((await api('POST', `${path}/approve`, {}, agent.secret)).status).toBe(403);
    expect((await api('POST', `${path}/reject`, { note: 'no disk formatting' })).body).toMatchObject({
      status: 'inspecting',
      rejection: 'no disk formatting',
    });
    await api('POST', `${path}/plan`, PLAN, agent.secret);
    // The owner approves the plan and the firewall step, not the disk step.
    const approved = await approve(path, ['s2']);
    expect(approved.body).toMatchObject({
      status: 'executing',
      rejection: null,
      plan: {
        approved_by: 'owner',
        steps: [{ status: 'approved' }, { status: 'approved', approved_at: expect.any(String) }, { status: 'pending' }],
      },
    });

    // Step 1 runs ordinary installs; a firewall or SSH change inside it is refused (not approved for network).
    const install = await api(
      'POST',
      `${path}/exec`,
      { step: 's1', command: { script: 'apt-get install -y docker.io' } },
      agent.secret,
    );
    expect(install.body).toMatchObject({ ok: true });
    for (const script of [
      'ufw default deny incoming',
      'systemctl stop ssh',
      "echo 'Port 2222' >> /etc/ssh/sshd_config",
    ]) {
      const r = await api('POST', `${path}/exec`, { step: 's1', command: { script } }, agent.secret);
      expect(r.status, script).toBe(403);
      expect(JSON.stringify(r.body), script).toMatch(/touches network/);
    }
    // Outside a step, changes are refused after approval too.
    expect((await api('POST', `${path}/exec`, { command: { script: 'useradd vibem' } }, agent.secret)).status).toBe(
      403,
    );
    const s1 = (await api('POST', `${path}/steps/s1`, { status: 'done', note: 'docker 26' }, agent.secret))
      .body as ProvisionSession;
    expect(s1.plan!.steps[0]).toMatchObject({ status: 'done', commands: 1, note: 'docker 26' });
    // Step 2 is approved for network: the firewall rule runs; a disk command in it does not.
    expect(
      (await api('POST', `${path}/exec`, { step: 's2', command: { script: 'ufw allow 3100/tcp' } }, agent.secret)).body,
    ).toMatchObject({ ok: true });
    expect(
      (await api('POST', `${path}/exec`, { step: 's2', command: { script: 'mkfs.ext4 /dev/sdb1' } }, agent.secret))
        .status,
    ).toBe(403);
    await api('POST', `${path}/steps/s2`, { status: 'done' }, agent.secret);
    // Step 3 (disk) waits for its own approval.
    const waiting = await api(
      'POST',
      `${path}/exec`,
      { step: 's3', command: { script: 'mkfs.ext4 /dev/sdb1' } },
      agent.secret,
    );
    expect(waiting.status).toBe(403);
    expect(JSON.stringify(waiting.body)).toMatch(/needs the owner's approval \(disk\)/);
    expect((await api('POST', `${path}/steps/s3`, { status: 'running' }, agent.secret)).status).toBe(409);
    expect((await approve(path, ['s3'])).body).toMatchObject({ status: 'executing' });
    expect(
      (await api('POST', `${path}/exec`, { step: 's3', command: { script: 'mkfs.ext4 /dev/sdb1' } }, agent.secret))
        .body,
    ).toMatchObject({ ok: true });
    await api('POST', `${path}/steps/s3`, { status: 'done' }, agent.secret);
    expect(ran).toEqual([
      'lsblk; ufw status',
      'apt-get install -y docker.io',
      'ufw allow 3100/tcp',
      'mkfs.ext4 /dev/sdb1',
    ]);

    // Joining, then done with a report: the probe no longer accepts the session's commands.
    expect((await api('POST', `${path}/finish`, { status: 'joining' }, agent.secret)).body).toMatchObject({
      status: 'joining',
      ended_at: null,
    });
    // The report claims an image pull no command of the session ran (task VM-295): marked, and what ran is appended.
    const done = await api(
      'POST',
      `${path}/finish`,
      { status: 'done', report: 'gpu-box joined; pulled 10.0.1.5:8085/agent/vibemachine:0.4.0-amd64' },
      agent.secret,
    );
    expect(done.body).toMatchObject({ status: 'done', ended_at: expect.any(String) });
    expect((done.body as ProvisionSession).report).toBe(
      'gpu-box joined; pulled 10.0.1.5:8085/agent/vibemachine:0.4.0-amd64' +
        '\n\n⚠ Not seen in any successful command of this session (checked by VibeMachine): ' +
        '10.0.1.5:8085/agent/vibemachine:0.4.0-amd64. Treat these statements as unverified.' +
        '\n\n## What ran (recorded by VibeMachine)\n' +
        '- s1 Install Docker (done, 1 command):\n    apt-get install -y docker.io\n' +
        '- s2 Allow the node port (done, 1 command):\n    ufw allow 3100/tcp\n' +
        '- s3 Format the data disk (done, 1 command):\n    mkfs.ext4 /dev/sdb1',
    );
    await until(async () => (await probes())[0]!.sessions.length === 0);
    expect((await api('POST', `${path}/exec`, { command: { argv: ['id'] } })).status).toBe(409);
    const types = mdb.repos.events
      .list()
      .map((e) => e.type)
      .filter((t) => t.startsWith('provision.'));
    expect(new Set(types)).toEqual(
      new Set([
        'provision.created',
        'provision.plan',
        'provision.rejected',
        'provision.approved',
        'provision.step',
        'provision.joining',
        'provision.finished',
      ]),
    );
    const list = (await api('GET', '/provisions?filter[status]=done')).body as { items: ProvisionSession[] };
    expect(list.items.map((s) => s.id)).toEqual([sid]);
    probe.stop();
  });

  it('agent wiring: plan approval from the inbox, join token + node link, one agent at a time (task 510)', async () => {
    const ran: string[] = [];
    const { probe, id: probeId } = await connectedProbe(ran);
    const agent = runToken();
    // Without a usable node/account the agent cannot start: the session exists anyway, with the reason.
    const created = (await api('POST', '/provisions', { probe_id: probeId })).body as ProvisionSession;
    expect(created.status).toBe('inspecting');
    expect(created.error).toMatch(/the agent could not start/);
    app.provisions!.attachRun(created.id, agent.id);
    const path = `/provisions/${created.id}`;
    // The agent run is still running: no second agent.
    const again = await api('POST', `${path}/agent`, {});
    expect(again.status).toBe(409);
    expect(JSON.stringify(again.body)).toMatch(/agent_running/);
    // Before approval there is no join token.
    expect((await api('POST', `${path}/join-token`, {}, agent.secret)).status).toBe(409);

    // A proposed plan raises an owner approval in the inbox; a revision replaces it.
    const first = (await api('POST', `${path}/plan`, PLAN, agent.secret)).body as ProvisionSession;
    expect(first.inbox_id).toBeTruthy();
    const second = (await api('POST', `${path}/plan`, PLAN, agent.secret)).body as ProvisionSession;
    expect(second.inbox_id).not.toBe(first.inbox_id);
    expect(mdb.repos.inbox.get(first.inbox_id!)?.status).toBe('resolved');
    const item = mdb.repos.inbox.get(second.inbox_id!)!;
    expect(item).toMatchObject({ type: 'approval', gate: 'confirm', status: 'open', project_id: null });
    expect(item.title).toBe('Approve the provisioning plan for "gpu box"');
    expect(item.context).toMatch(/s2\. Allow the node port \[network — needs its own approval\]/);
    // Only the owner answers it; approving approves the plan, not its dangerous steps.
    expect((await api('POST', `/inbox/${item.id}/answer`, { option: 'approve' }, agent.secret)).status).toBe(403);
    expect((await api('POST', `/inbox/${item.id}/answer`, { option: 'approve' })).status).toBe(200);
    await until(() => mdb.repos.provisionSessions.get(created.id)?.status === 'executing');
    const approved = (await api('GET', path)).body as ProvisionSessionDetail;
    expect(approved.plan!.steps.map((x) => x.status)).toEqual(['approved', 'pending', 'pending']);

    // The join token: single use, redacted, only in the script; the node joining with it links the session.
    const issued = await api('POST', `${path}/join-token`, {}, agent.secret);
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);
    const join = issued.body as { node_name: string; image: string; script: string; ca_fingerprint: string | null };
    expect(join).toMatchObject({ node_name: 'gpu-box', image: 'vibemachine:dev' });
    const secret = /VIBEM_JOIN='([^']+)'/.exec(join.script)?.[1];
    expect(secret).toBeTruthy();
    expect(join.script.split('\n')[0]).not.toContain(secret!);
    expect(join.script).toContain('VIBEM_MASTER_URL="$VIBEM_MASTER"');
    expect(JSON.stringify(mdb.repos.events.list())).not.toContain(secret!);
    expect(((await api('GET', path)).body as ProvisionSession).node_id).toBeNull();
    // The agent's command carrying the token reaches the machine intact (request bodies are redacted elsewhere).
    const sent = await api('POST', `${path}/exec`, { step: 's1', command: { script: `echo ${secret}` } }, agent.secret);
    expect(sent.status).toBe(200);
    expect(ran.at(-1)).toBe(`echo ${secret}`);
    // Through the HTTP route, as the machine does (task VM-296): the redactor knows the token, the body must still
    // reach the join check intact.
    const joinRes = await api(
      'POST',
      '/nodes/join',
      // A real node sends Node's os.arch() (`x64`); the master keeps `amd64`, as the probe reports it (VM-198).
      { token: secret!, name: 'gpu-box', hello: { proto: 7, vibem_version: '0.4.0', arch: 'x64' } },
      '',
    );
    expect(joinRes.status, JSON.stringify(joinRes.body)).toBe(201);
    const joined = joinRes.body as { node: { id: string; arch: string } };
    expect(joined.node.arch).toBe('amd64');
    const linked = (await api('GET', path)).body as ProvisionSession;
    expect(linked).toMatchObject({ node_name: 'gpu-box', node_id: joined.node.id });
    // The name is taken now.
    expect((await api('POST', `${path}/join-token`, {}, agent.secret)).status).toBe(409);
    // A row from before the normalization (`x64`) still passes the smoke's arch check against the probe's `amd64`
    // (task VM-304).
    mdb.repos.nodes.update(joined.node.id, { arch: 'x64' });
    const done = (await api('POST', `${path}/finish`, { status: 'done', report: 'ok' }, agent.secret))
      .body as ProvisionSession;
    expect(done).toMatchObject({ status: 'done', node_id: joined.node.id });

    // After the join (task 511): smoke test through the probe, the node recipe, the probe removed, one inbox item.
    await app.provisions!.settled(created.id);
    const after = (await api('GET', path)).body as ProvisionSession;
    expect(after.smoke).toMatchObject({ status: 'passed', finished_at: expect.any(String) });
    expect(after.smoke!.checks.map((c) => [c.name, c.ok])).toEqual([
      ['node', true],
      ['container', true],
    ]);
    expect(ran.some((c) => c.startsWith('docker run --rm --memory 64m --network none'))).toBe(true);
    expect(ran.at(-1)).toMatch(
      /^# remove the vibem provisioning probe[\s\S]*systemd-run --unit=vibem-probe-remove --collect --no-block/,
    );
    expect(after.probe_removed_at).toEqual(expect.any(String));
    expect(after.probe_name).toBe('gpu-box');
    expect(await probes()).toEqual([]);
    expect(mdb.repos.probes.get(probeId)).toBeUndefined();
    expect(after.report).toMatch(
      /^ok\n\n## What ran \(recorded by VibeMachine\)\n[\s\S]*\n\nSmoke test passed:\n- ok node: gpu-box is ready/,
    );
    expect(after.report).toContain('The probe was removed from the machine.');
    // The recipe: a runbook of the global controller's project with the steps' scripts (the token redacted).
    expect(after.recipe_runbook_id).toBeTruthy();
    const recipe = mdb.repos.runbooks.get(after.recipe_runbook_id!)!;
    expect(recipe).toMatchObject({ name: 'node-recipe-gpu-box', policy: 'ask' });
    expect(recipe.inputs.map((i) => i.name)).toEqual(['session']);
    expect(recipe.prompt).toContain('provisioning session {{session}}');
    expect(recipe.prompt).toContain('## s1. Install Docker');
    expect(recipe.prompt).toContain('```sh\necho ');
    expect(recipe.prompt).not.toContain(secret!);
    expect(JSON.stringify(mdb.repos.provisionSessions.get(created.id)!.plan)).not.toContain(secret!);
    const notice = mdb.repos.inbox.list({ status: 'open' }).find((i) => i.type === 'node')!;
    // Linked to the node: removing it resolves the item (task VM-326).
    expect(notice).toMatchObject({
      title: 'Node "gpu-box" provisioned — smoke test passed',
      urgency: 'low',
      node_id: joined.node.id,
    });
    probe.stop();
  });

  it('after the join: a failing smoke check is reported; the probe is removed anyway (task 511)', async () => {
    const ran: string[] = [];
    const { probe, id: probeId } = await connectedProbe(ran, (text) =>
      text.startsWith('docker run --rm')
        ? { ...ok(''), ok: true, exit_code: 125, stderr: 'Unable to find image vibemachine:dev' }
        : ok('done\n'),
    );
    const agent = runToken();
    const created = (await api('POST', '/provisions', { probe_id: probeId, agent: false })).body as ProvisionSession;
    app.provisions!.attachRun(created.id, agent.id);
    const path = `/provisions/${created.id}`;
    await api('POST', `${path}/plan`, { summary: 'node service', steps: [PLAN.steps[0]] }, agent.secret);
    await approve(path);
    expect(
      (
        await api(
          'POST',
          `${path}/exec`,
          { step: 's1', command: { script: 'apt-get install -y docker.io' } },
          agent.secret,
        )
      ).status,
    ).toBe(200);
    // A failed command is not part of the recipe.
    const join = (await api('POST', `${path}/join-token`, {}, agent.secret)).body as { script: string };
    const secret = /VIBEM_JOIN='([^']+)'/.exec(join.script)![1]!;
    await api('POST', `${path}/exec`, { step: 's1', command: { script: join.script } }, agent.secret);
    await api('POST', `${path}/steps/s1`, { status: 'done' }, agent.secret);
    app.nodes!.join({ token: secret, name: 'gpu-box', hello: { proto: 7, vibem_version: '0.4.0', arch: 'amd64' } });
    await api('POST', `${path}/finish`, { status: 'done' }, agent.secret);
    await app.provisions!.settled(created.id);
    const after = (await api('GET', path)).body as ProvisionSession;
    expect(after.smoke?.status).toBe('failed');
    expect(after.smoke!.checks.find((c) => c.name === 'container')).toMatchObject({
      ok: false,
      detail: 'Unable to find image vibemachine:dev',
    });
    expect(after.report).toMatch(/^Smoke test failed:/);
    expect(after.probe_removed_at).toBeTruthy();
    expect(await probes()).toEqual([]);
    const steps = mdb.repos.provisionSessions.get(created.id)!.plan!.steps;
    expect(steps[0]!.scripts).toEqual([
      'apt-get install -y docker.io',
      expect.stringMatching(/^# vibem node service for gpu-box \(join token inside, single use\) — issue a new one/),
    ]);
    expect(mdb.repos.inbox.list({ status: 'open' }).find((i) => i.type === 'node')).toMatchObject({
      title: 'Node "gpu-box" provisioned — smoke test failed',
      urgency: 'normal',
    });
    probe.stop();
  });

  it('a plan naming an image no command showed is marked unverified for the owner (VM-295)', async () => {
    const ran: string[] = [];
    // The fixture: the registry is empty, the machine only holds the owner's local build.
    const { probe, id: probeId } = await connectedProbe(ran, (text) =>
      text.includes('_catalog') ? ok('{"repositories":[]}\n') : ok('vibemachine:dev 24f4e04e6af2\n'),
    );
    const agent = runToken();
    const session = (await api('POST', '/provisions', { probe_id: probeId })).body as ProvisionSession;
    await until(async () => (await probes())[0]!.sessions.includes(session.id));
    app.provisions!.attachRun(session.id, agent.id);
    const path = `/provisions/${session.id}`;
    await api('POST', `${path}/exec`, { command: { script: 'docker image ls' } }, agent.secret);
    await api(
      'POST',
      `${path}/exec`,
      { command: { script: 'curl -s http://10.0.1.5:8085/v2/_catalog' } },
      agent.secret,
    );
    const plan = await api(
      'POST',
      `${path}/plan`,
      {
        summary: 'An amd64 node image is now there (10.0.1.5:8085/agent/vibemachine:0.4.0-amd64 and vibemachine:dev).',
        steps: [{ title: 'Node service', why: 'Join.', changes: 'vibem-node container' }],
      },
      agent.secret,
    );
    expect(plan.status).toBe(200);
    expect((plan.body as ProvisionSession).plan!.summary).toBe(
      'An amd64 node image is now there (10.0.1.5:8085/agent/vibemachine:0.4.0-amd64 and vibemachine:dev).' +
        '\n\n⚠ Not seen in any successful command of this session (checked by VibeMachine): ' +
        '10.0.1.5:8085/agent/vibemachine:0.4.0-amd64. Treat these statements as unverified.',
    );
    // The owner's approval item carries the mark too.
    const item = mdb.repos.inbox.list({ status: 'open' }).find((i) => i.title.includes('provisioning plan'));
    expect(item?.context).toContain('Treat these statements as unverified.');
    probe.stop();
  });

  it('the node service step is done only once the node connected; a done step is reported failed or reopened (VM-294)', async () => {
    const ran: string[] = [];
    const { probe, id: probeId } = await connectedProbe(ran);
    const agent = runToken();
    const session = (await api('POST', '/provisions', { probe_id: probeId })).body as ProvisionSession;
    await until(async () => (await probes())[0]!.sessions.includes(session.id));
    app.provisions!.attachRun(session.id, agent.id);
    const path = `/provisions/${session.id}`;
    await api('POST', `${path}/plan`, PLAN, agent.secret);
    await approve(path, []);
    // s1 starts the node service: the join script runs inside it.
    const join = (await api('POST', `${path}/join-token`, {}, agent.secret)).body as { script: string };
    const secret = /VIBEM_JOIN='([^']+)'/.exec(join.script)![1]!;
    expect(
      (await api('POST', `${path}/exec`, { step: 's1', command: { script: join.script } }, agent.secret)).status,
    ).toBe(200);
    const early = await api('POST', `${path}/steps/s1`, { status: 'done' }, agent.secret);
    expect(early.status).toBe(409);
    expect(JSON.stringify(early.body)).toMatch(/started the node service, but node gpu-box has not connected yet/);
    // Registered but not connected (the container restarts): still not done.
    const joined = await api(
      'POST',
      '/nodes/join',
      { token: secret, name: 'gpu-box', hello: { proto: 7, vibem_version: '0.4.0', arch: 'amd64' } },
      '',
    );
    expect(joined.status).toBe(201);
    const nodeId = (joined.body as { node: { id: string } }).node.id;
    const connected = vi.spyOn(app.nodes!, 'connected').mockImplementation(() => false);
    expect(JSON.stringify((await api('POST', `${path}/steps/s1`, { status: 'done' }, agent.secret)).body)).toMatch(
      /has not connected now/,
    );
    connected.mockImplementation((id) => id === nodeId);
    expect((await api('POST', `${path}/steps/s1`, { status: 'done' }, agent.secret)).status).toBe(200);

    // It stops working later: the agent cannot run it again, but reports it failed; the owner retries it.
    const again = await api('POST', `${path}/steps/s1`, { status: 'running' }, agent.secret);
    expect(again.status).toBe(409);
    expect(JSON.stringify(again.body)).toMatch(/step s1 is done; if it does not work after all, report it failed/);
    // The hint names the option `provision step` has (`--note`; it has no `-m`, VM-855).
    expect(JSON.stringify(again.body)).toContain('failed --note');
    const failed = await api('POST', `${path}/steps/s1`, { status: 'failed', note: 'EACCES on /data' }, agent.secret);
    expect(failed.status).toBe(200);
    expect((failed.body as ProvisionSession).plan!.steps[0]).toMatchObject({
      status: 'failed',
      note: 'EACCES on /data',
    });
    expect((await api('POST', `${path}/steps/s1/retry`)).status).toBe(200);
    expect((await api('POST', `${path}/steps/s1`, { status: 'done' }, agent.secret)).status).toBe(200);

    // Or the owner reopens a done step directly; only the owner.
    expect((await api('POST', `${path}/steps/s1/retry`, undefined, agent.secret)).status).toBe(403);
    const reopened = await api('POST', `${path}/steps/s1/retry`);
    expect(reopened.status).toBe(200);
    expect((reopened.body as ProvisionSession).plan!.steps[0]).toMatchObject({ status: 'approved', finished_at: null });
    const ev = mdb.repos.events.list({ type: 'provision.step' }).find((e) => /reopened/.test(e.summary));
    expect(ev).toMatchObject({
      summary: 'step s1 "Install Docker": reopened',
      data: expect.objectContaining({ reopened: true }),
    });
    connected.mockRestore();
    probe.stop();
  });

  it('a failed step is retried after the owner approves it; a revised plan mid-run keeps the done steps (VM-204)', async () => {
    const ran: string[] = [];
    const { probe, id: probeId } = await connectedProbe(ran);
    const agent = runToken();
    const session = (await api('POST', '/provisions', { probe_id: probeId })).body as ProvisionSession;
    await until(async () => (await probes())[0]!.sessions.includes(session.id));
    app.provisions!.attachRun(session.id, agent.id);
    const path = `/provisions/${session.id}`;
    await api('POST', `${path}/plan`, PLAN, agent.secret);
    await approve(path, ['s2']);
    await api('POST', `${path}/steps/s1`, { status: 'done', note: 'docker 26' }, agent.secret);
    await api('POST', `${path}/steps/s2`, { status: 'running' }, agent.secret);
    // A running step is not retried.
    expect((await api('POST', `${path}/steps/s2/retry`)).status).toBe(409);
    await api('POST', `${path}/steps/s2`, { status: 'failed', note: 'ufw not installed' }, agent.secret);

    // The agent cannot reopen a failed step itself, nor retry it; the owner can.
    expect((await api('POST', `${path}/steps/s2`, { status: 'running' }, agent.secret)).status).toBe(409);
    expect((await api('POST', `${path}/steps/s2/retry`, undefined, agent.secret)).status).toBe(403);
    const retried = await api('POST', `${path}/steps/s2/retry`);
    expect(retried.status, JSON.stringify(retried.body)).toBe(200);
    expect((retried.body as ProvisionSession).plan!.steps[1]).toMatchObject({ status: 'approved', finished_at: null });
    const retry = mdb.repos.events.list({ type: 'provision.step' }).find((e) => /retry approved/.test(e.summary));
    expect(retry?.summary).toBe('step s2 "Allow the node port": retry approved');
    // The retried step runs again (its network approval stands: the firewall rule passes the guard).
    expect((await api('POST', `${path}/steps/s2`, { status: 'running' }, agent.secret)).status).toBe(200);
    expect(
      (await api('POST', `${path}/exec`, { step: 's2', command: { script: 'ufw allow 3100/tcp' } }, agent.secret)).body,
    ).toMatchObject({ ok: true });

    // No revision while a step runs.
    const busy = await api('POST', `${path}/plan`, PLAN, agent.secret);
    expect(busy.status).toBe(409);
    expect(JSON.stringify(busy.body)).toMatch(/step s2 is running/);
    await api('POST', `${path}/steps/s2`, { status: 'done' }, agent.secret);

    // A revision mid-run: s1 and s2 stay done, the new steps follow as s3, s4 and need the owner's approval.
    const revised = await api(
      'POST',
      `${path}/plan`,
      {
        summary: 'Use a loop file instead of formatting the disk.',
        steps: [
          { title: 'Create an image file', why: 'No disk formatting.', changes: '/var/lib/vibem.img' },
          { title: 'Start the node service', why: 'Join.', changes: 'vibem-node.service' },
        ],
      },
      agent.secret,
    );
    expect(revised.status, JSON.stringify(revised.body)).toBe(200);
    const plan = (revised.body as ProvisionSession).plan!;
    expect((revised.body as ProvisionSession).status).toBe('awaiting_approval');
    expect(plan.steps.map((st) => [st.id, st.status])).toEqual([
      ['s1', 'done'],
      ['s2', 'done'],
      ['s3', 'pending'],
      ['s4', 'pending'],
    ]);
    expect(plan.steps[0]).toMatchObject({ note: 'docker 26' });
    const item = mdb.repos.inbox.get((revised.body as ProvisionSession).inbox_id!);
    expect(item?.title).toBe('Approve the revised provisioning plan for "gpu box"');
    expect(item?.context).toContain('s1, s2 stay as they are');
    const approved = (await approve(path)).body as ProvisionSession;
    expect(approved.status).toBe('executing');
    expect(approved.plan!.steps.map((st) => st.status)).toEqual(['done', 'done', 'approved', 'approved']);
    probe.stop();
  });

  it('an approval holds for the plan revision it names, from the page and from the inbox (VM-2639)', async () => {
    const { probe, id: probeId } = await connectedProbe([]);
    const agent = runToken();
    const s = (await api('POST', '/provisions', { probe_id: probeId, agent: false })).body as ProvisionSession;
    app.provisions!.attachRun(s.id, agent.id);
    const path = `/provisions/${s.id}`;
    const first = (await api('POST', `${path}/plan`, PLAN, agent.secret)).body as ProvisionSession;
    expect(first.plan!.revision).toBe(1);
    const second = (await api('POST', `${path}/plan`, PLAN, agent.secret)).body as ProvisionSession;
    expect(second.plan!.revision).toBe(2);

    const stale = await api('POST', `${path}/approve`, { steps: ['s2'], plan_revision: 1 });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ error: { details: { reason: 'plan_changed', revision: 2 } } });
    const unnamed = await api('POST', `${path}/approve`, { steps: ['s2'] });
    expect(unnamed.status).toBe(400);
    expect(unnamed.body).toMatchObject({ error: { details: { reason: 'revision_required' } } });
    expect((await api('POST', `/inbox/${first.inbox_id}/answer`, { option: 'approve' })).status).toBe(409);
    const untouched = (await api('GET', path)).body as ProvisionSession;
    expect(untouched.status).toBe('awaiting_approval');
    expect(untouched.plan!.steps.map((x) => x.status)).toEqual(['pending', 'pending', 'pending']);

    // Progress of the steps is no new revision: a dangerous step is approved later for the same plan.
    expect((await api('POST', `${path}/approve`, { plan_revision: 2 })).status).toBe(200);
    await api('POST', `${path}/steps/s1`, { status: 'done' }, agent.secret);
    expect((await api('POST', `${path}/approve`, { steps: ['s2'], plan_revision: 2 })).status).toBe(200);
    // Revised while it executes: the ids go on, the old approval does not.
    await api('POST', `${path}/steps/s2`, { status: 'done' }, agent.secret);
    const third = (await api('POST', `${path}/plan`, PLAN, agent.secret)).body as ProvisionSession;
    expect(third.plan!.revision).toBe(3);
    expect((await api('POST', `${path}/approve`, { plan_revision: 2 })).status).toBe(409);
    expect((await api('POST', `${path}/approve`, { plan_revision: 3 })).status).toBe(200);
    probe.stop();
  });

  it('rejecting from the inbox sends the plan back with the note', async () => {
    const ran: string[] = [];
    const { probe, id: probeId } = await connectedProbe(ran);
    const s = (await api('POST', '/provisions', { probe_id: probeId, agent: false })).body as ProvisionSession;
    expect(s.error).toBeNull();
    expect(s.run_id).toBeNull();
    // The owner starts the agent later (here a stand-in for the chat start): its run is the session's agent.
    const stand = runToken();
    const opts = (app.provisions as unknown as { opts: { startAgent: (...a: unknown[]) => Promise<string> } }).opts;
    const calls: unknown[][] = [];
    opts.startAgent = (...a) => {
      calls.push(a);
      return Promise.resolve(stand.id);
    };
    // Started anyway on a node whose allocatable resources are taken (task VM-177): the flag reaches the chat start.
    const started = (await api('POST', `/provisions/${s.id}/agent`, { node: 'pi', force: true }))
      .body as ProvisionSession;
    expect(started).toMatchObject({ run_id: stand.id, error: null });
    // What the agent does (task VM-185): from its run's status (and transcript while it runs).
    const standRun = mdb.repos.runs.get(stand.id)!;
    expect(started.agent).toEqual({
      state: provisionAgentState(standRun.status, () => undefined),
      run_status: standRun.status,
    });
    expect(s.agent).toBeNull();
    expect(calls[0]![2]).toBe('pi');
    expect(calls[0]![3]).toBe(true);
    expect((calls[0]![1] as { name: string }).name).toBe('gpu box');
    expect((await api('GET', `/provisions/${s.id}`, undefined, stand.secret)).status).toBe(200);
    const proposed = (await api('POST', `/provisions/${s.id}/plan`, PLAN)).body as ProvisionSession;
    expect(
      (await api('POST', `/inbox/${proposed.inbox_id}/answer`, { option: 'reject', text: 'keep the disk' })).status,
    ).toBe(200);
    await until(() => mdb.repos.provisionSessions.get(s.id)?.status === 'inspecting');
    expect(((await api('GET', `/provisions/${s.id}`)).body as ProvisionSession).rejection).toBe('keep the disk');
    // Approving in the UI closes an open item; cancelling closes it too.
    const again = (await api('POST', `/provisions/${s.id}/plan`, PLAN)).body as ProvisionSession;
    await api('POST', `/provisions/${s.id}/cancel`);
    expect(mdb.repos.inbox.get(again.inbox_id!)?.status).toBe('resolved');
    probe.stop();
  });

  it("the owner's answers wake the agent: approve, dangerous step, reject; an ended agent restarts (task VM-180)", async () => {
    const ran: string[] = [];
    const { probe, id: probeId } = await connectedProbe(ran);
    const s = (await api('POST', '/provisions', { probe_id: probeId, agent: false })).body as ProvisionSession;
    const agent = runToken();
    app.provisions!.attachRun(s.id, agent.id);
    const service = app.provisions as unknown as {
      opts: {
        messageAgent: (runId: string, text: string) => Promise<void>;
        startAgent: (...a: unknown[]) => Promise<string>;
      };
      pendingWake: Promise<void>;
    };
    const told: { run: string; text: string }[] = [];
    service.opts.messageAgent = (run, text) => (told.push({ run, text }), Promise.resolve());
    const path = `/provisions/${s.id}`;

    // Reject with a note (inbox): the agent gets the note and is asked to revise.
    const proposed = (await api('POST', `${path}/plan`, PLAN, agent.secret)).body as ProvisionSession;
    expect(told).toEqual([]);
    expect(
      (await api('POST', `/inbox/${proposed.inbox_id}/answer`, { option: 'reject', text: 'keep the disk' })).status,
    ).toBe(200);
    await until(() => told.length === 1);
    expect(told[0]!.run).toBe(agent.id);
    expect(told[0]!.text).toContain('rejected');
    expect(told[0]!.text).toContain('keep the disk');
    expect(told[0]!.text).toContain(`vibem provision propose ${s.id}`);

    // Approve the revised plan (inbox): the agent is told to execute, and which dangerous steps still wait.
    const revised = (await api('POST', `${path}/plan`, PLAN, agent.secret)).body as ProvisionSession;
    expect((await api('POST', `/inbox/${revised.inbox_id}/answer`, { option: 'approve' })).status).toBe(200);
    await until(() => told.length === 2);
    expect(told[1]!.text).toContain(`approved the plan of provisioning session ${s.id}`);
    expect(told[1]!.text).toContain('Dangerous steps not approved yet: s2, s3');

    // A dangerous step approved later (UI/CLI): told again.
    expect((await approve(path, ['s2'])).status).toBe(200);
    await until(() => told.length === 3);
    expect(told[2]!.text).toContain('dangerous step(s) s2');

    // The agent ended meanwhile: the next approval starts it again, its first message continues the execution.
    mdb.repos.runs.update(agent.id, { status: 'succeeded' } as never);
    const restarted = runToken();
    const starts: unknown[][] = [];
    service.opts.startAgent = (...a) => (starts.push(a), Promise.resolve(restarted.id));
    expect((await approve(path, ['s3'])).status).toBe(200);
    await until(() => starts.length === 1);
    await service.pendingWake;
    expect(told).toHaveLength(3);
    expect(mdb.repos.provisionSessions.get(s.id)?.run_id).toBe(restarted.id);
    const session = starts[0]![0] as ProvisionSession;
    expect(provisionAgentMessage(session, { name: 'gpu box', hostname: 'gpu-box' })).toContain(
      'The owner already approved the plan',
    );

    await api('POST', `/provisions/${s.id}/cancel`);
    probe.stop();
  }, 20_000);

  it('an agent that ends while the session is open leaves its reason as the session error (task VM-179)', async () => {
    const ran: string[] = [];
    const { probe, id: probeId } = await connectedProbe(ran);
    const s = (await api('POST', '/provisions', { probe_id: probeId, agent: false })).body as ProvisionSession;
    const agent = runToken();
    app.provisions!.attachRun(s.id, agent.id);
    const run = mdb.repos.runs.get(agent.id)!;
    await app.runs!.stop(run, 'system', 'git clone failed: could not read Username');
    await until(() => (mdb.repos.provisionSessions.get(s.id)?.error ?? '') !== '');
    const shown = (await api('GET', `/provisions/${s.id}`)).body as ProvisionSession;
    expect(shown.error).toMatch(/^the agent ended \((stopped|failed): .*git clone failed: could not read Username/);
    expect(mdb.repos.events.list().some((e) => e.type === 'provision.agent_ended')).toBe(true);
    // Another run ending changes nothing.
    const other = runToken();
    mdb.repos.provisionSessions.update(s.id, { error: null } as never);
    await app.runs!.stop(mdb.repos.runs.get(other.id)!, 'system');
    await new Promise((r) => setTimeout(r, 50));
    expect(mdb.repos.provisionSessions.get(s.id)?.error).toBeNull();
    await api('POST', `/provisions/${s.id}/cancel`);
    probe.stop();
  });

  it('the agent state from its run: starting, working/waiting by the turn, idle, ended (VM-185)', () => {
    expect(provisionAgentState('queued', () => undefined)).toBe('starting');
    expect(provisionAgentState('starting', () => undefined)).toBe('starting');
    expect(provisionAgentState('running', () => ({ turn_ended: false }))).toBe('working');
    expect(provisionAgentState('running', () => undefined)).toBe('working');
    expect(provisionAgentState('running', () => ({ turn_ended: true }))).toBe('waiting');
    expect(provisionAgentState('idle', () => ({ turn_ended: true }))).toBe('idle');
    for (const st of ['succeeded', 'failed', 'stopped', 'lost', 'limited'])
      expect(provisionAgentState(st, () => undefined)).toBe('ended');
  });

  it("a restarted agent's first message fits the session state (task VM-180)", () => {
    const p = { name: 'm', hostname: 'h' };
    expect(provisionAgentMessage({ id: 'S' }, p)).toContain('Start by inspecting it');
    expect(provisionAgentMessage({ id: 'S', status: 'awaiting_approval' }, p)).toContain('waiting for the owner');
    expect(provisionAgentMessage({ id: 'S', status: 'inspecting', rejection: 'no ufw' }, p)).toContain(
      'rejected the previous plan: "no ufw"',
    );
    expect(provisionAgentMessage({ id: 'S', status: 'executing' }, p)).toContain('continue executing');
  });

  it("removing a machine: undo runs the executed steps' rollbacks newest first and uninstalls the probe; nothing stays (task VM-182)", async () => {
    const ran: string[] = [];
    const { probe, id: probeId } = await connectedProbe(ran);
    // An earlier cancelled session and the current one, whose steps s1 and s2 ran.
    const old = (await api('POST', '/provisions', { probe_id: probeId, agent: false })).body as ProvisionSession;
    await api('POST', `/provisions/${old.id}/cancel`);
    const s = (await api('POST', '/provisions', { probe_id: probeId, agent: false })).body as ProvisionSession;
    const agent = runToken();
    app.provisions!.attachRun(s.id, agent.id);
    const plan = {
      summary: 'Docker and the firewall rule.',
      steps: [
        { title: 'Install Docker', why: 'w', changes: 'c', rollback: 'apt-get remove -y docker.io' },
        {
          title: 'Allow the node port',
          why: 'w',
          changes: 'ufw',
          danger: ['network'],
          rollback: 'ufw delete allow 3100/tcp',
        },
        { title: 'Node service', why: 'w', changes: 'c', rollback: 'docker rm -f vibem-node' },
      ],
    };
    await api('POST', `/provisions/${s.id}/plan`, plan, agent.secret);
    await approve(`/provisions/${s.id}`, ['s2']);
    for (const step of ['s1', 's2'])
      await api('POST', `/provisions/${s.id}/steps/${step}`, { status: 'done' }, agent.secret);
    // A connected probe is needed for undo; deleting an active session is refused (cancel first).
    expect((await api('DELETE', `/provisions/${s.id}`)).status).toBe(409);
    ran.length = 0;
    const res = await api('DELETE', `/probes/${probeId}?undo=1`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      sessions_deleted: 2,
      uninstalled: true,
      rollback: [
        { session_id: s.id, step_id: 's2', title: 'Allow the node port', ok: true, error: null },
        { session_id: s.id, step_id: 's1', title: 'Install Docker', ok: true, error: null },
      ],
    });
    // s3 never ran: its rollback did not either; the probe removal came last.
    expect(ran).toEqual([
      'ufw delete allow 3100/tcp',
      'apt-get remove -y docker.io',
      expect.stringContaining('remove the vibem provisioning probe'),
    ]);
    expect(await probes()).toEqual([]);
    expect(mdb.repos.provisionSessions.list()).toEqual([]);
    expect(mdb.repos.inbox.list({} as never).filter((i) => i.status === 'open' && i.type === 'approval')).toEqual([]);
    const audit = mdb.repos.events.list().find((e) => e.type === 'probe.deleted')!;
    expect(audit.summary).toMatch(
      /machine "gpu box" removed \(2 provisioning sessions deleted; 2\/2 rollbacks ran, probe uninstalled\)/,
    );
    expect((await api('DELETE', `/probes/${probeId}`)).status).toBe(404);
    probe.stop();
  });

  it('removing an offline machine without undo; undo needs it online; clear deletes cancelled and failed sessions (task VM-182)', async () => {
    const ran: string[] = [];
    const { probe, id: probeId } = await connectedProbe(ran);
    const a = (await api('POST', '/provisions', { probe_id: probeId, agent: false })).body as ProvisionSession;
    await api('POST', `/provisions/${a.id}/cancel`);
    const b = (await api('POST', '/provisions', { probe_id: probeId, agent: false })).body as ProvisionSession;
    await api('POST', `/provisions/${b.id}/cancel`);
    const c = (await api('POST', '/provisions', { probe_id: probeId, agent: false })).body as ProvisionSession;
    expect((await api('POST', '/provisions/clear', {})).body).toEqual({ deleted: 2 });
    expect(mdb.repos.provisionSessions.list().map((x) => x.id)).toEqual([c.id]);
    // Only the owner.
    expect((await api('POST', '/provisions/clear', {}, runToken().secret)).status).toBe(403);
    probe.stop();
    await until(async () => (await probes())[0]?.status !== 'connected');
    const undo = await api('DELETE', `/probes/${probeId}?undo=1`);
    expect(undo.status).toBe(409);
    expect(JSON.stringify(undo.body)).toContain('probe_offline');
    const plain = await api('DELETE', `/probes/${probeId}`);
    expect(plain.body).toMatchObject({ ok: true, sessions_deleted: 1, rollback: [], uninstalled: false });
    expect(mdb.repos.provisionSessions.list()).toEqual([]);
    expect(await probes()).toEqual([]);
  });

  it('the node recipe re-applied on the joined machine: same scripts again, the node service held back, the same node (VM-216)', async () => {
    // A machine whose scripts only change what is missing (as the recipe asks): the second pass must find it all there.
    const state = new Set<string>();
    const changes: string[] = [];
    const machine = (text: string): ProbeExecResult => {
      for (const [mark, thing] of [
        ['useradd', 'user vibem'],
        ['mkdir -p /var/lib/vibemachine/node', 'data dir'],
        ['docker run -d --name vibem-node', 'node container'],
      ] as const) {
        if (text.includes(mark) && !state.has(thing)) {
          state.add(thing);
          changes.push(thing);
        }
      }
      return ok('done\n');
    };
    const steps = [
      { title: 'vibem user and data dir', why: 'Runs use it.', changes: 'system user vibem, the node data dir' },
      { title: 'Node service', why: 'Joins the master.', changes: 'vibem-node container' },
    ];
    const userScript =
      'id -u vibem >/dev/null 2>&1 || useradd --system --create-home vibem\n' +
      'mkdir -p /var/lib/vibemachine/node && chown vibem: /var/lib/vibemachine/node';

    // First provisioning: user and data dir, node service, join, done → recipe saved, probe removed.
    const ran1: string[] = [];
    const first = await connectedProbe(ran1, machine);
    const agent1 = runToken();
    const s1 = (await api('POST', '/provisions', { probe_id: first.id, agent: false })).body as ProvisionSession;
    app.provisions!.attachRun(s1.id, agent1.id);
    const p1 = `/provisions/${s1.id}`;
    expect((await api('POST', `${p1}/plan`, { summary: 'user, node service', steps }, agent1.secret)).status).toBe(200);
    expect((await approve(p1)).status).toBe(200);
    expect(
      (await api('POST', `${p1}/exec`, { step: 's1', command: { script: userScript } }, agent1.secret)).status,
    ).toBe(200);
    await api('POST', `${p1}/steps/s1`, { status: 'done' }, agent1.secret);
    const join = (await api('POST', `${p1}/join-token`, {}, agent1.secret)).body as { script: string };
    const secret = /VIBEM_JOIN='([^']+)'/.exec(join.script)![1]!;
    expect(
      (await api('POST', `${p1}/exec`, { step: 's2', command: { script: join.script } }, agent1.secret)).status,
    ).toBe(200);
    const joined = (
      await api(
        'POST',
        '/nodes/join',
        { token: secret, name: 'gpu-box', hello: { proto: 7, vibem_version: '0.4.0', arch: 'amd64' } },
        '',
      )
    ).body as { node: { id: string } };
    await api('POST', `${p1}/steps/s2`, { status: 'done' }, agent1.secret);
    await api('POST', `${p1}/finish`, { status: 'done', report: 'joined' }, agent1.secret);
    await app.provisions!.settled(s1.id);
    first.probe.stop();
    expect(changes).toEqual(['user vibem', 'data dir', 'node container']);
    const recipeId = mdb.repos.provisionSessions.get(s1.id)!.recipe_runbook_id!;
    const recipe = mdb.repos.runbooks.get(recipeId)!.prompt;
    expect(recipe).not.toContain(secret);

    // The recipe as a provisioning agent reads it: each step with its title, why, changes and scripts.
    const parsed = [...recipe.matchAll(/^## (s\d+)\. (.+)\nwhy: (.+)\nchanges: (.+)\n```sh\n([\s\S]*?)\n```/gm)].map(
      (m) => ({ id: m[1]!, title: m[2]!, why: m[3]!, changes: m[4]!, script: m[5]! }),
    );
    expect(parsed.map((p) => [p.id, p.title])).toEqual([
      ['s1', 'vibem user and data dir'],
      ['s2', 'Node service'],
    ]);
    expect(parsed[0]!.script).toBe(userScript);
    // The node service script is kept only as its first line: a re-apply must issue a new join token.
    expect(parsed[1]!.script).toMatch(
      /^# vibem node service for gpu-box .* issue a new one with `vibem provision join-token <id>`/,
    );

    // Second pass on the same machine: a new probe and session, the recipe's plan approved again.
    const changedBefore = changes.length;
    const ran2: string[] = [];
    const second = await connectedProbe(ran2, machine);
    const agent2 = runToken();
    const s2 = (await api('POST', '/provisions', { probe_id: second.id, agent: false })).body as ProvisionSession;
    app.provisions!.attachRun(s2.id, agent2.id);
    const p2 = `/provisions/${s2.id}`;
    const plan = await api(
      'POST',
      `${p2}/plan`,
      {
        summary: 'Re-apply node-recipe-gpu-box',
        steps: parsed.map(({ title, why, changes: c }) => ({ title, why, changes: c })),
      },
      agent2.secret,
    );
    expect(plan.status, JSON.stringify(plan.body)).toBe(200);
    expect((await approve(p2)).status).toBe(200);
    // The recipe's user step runs again as written.
    const r1 = await api('POST', `${p2}/exec`, { step: 's1', command: { script: parsed[0]!.script } }, agent2.secret);
    expect(r1.body).toMatchObject({ ok: true, exit_code: 0 });
    expect(ran2).toContain(userScript);
    // The node service step: its result holds (the node is joined under that name), so no new token is issued.
    const again = await api('POST', `${p2}/join-token`, {}, agent2.secret);
    expect(again.status).toBe(409);
    expect(JSON.stringify(again.body)).toContain('name_taken');
    await api('POST', `${p2}/steps/s1`, { status: 'done' }, agent2.secret);
    await api('POST', `${p2}/steps/s2`, { status: 'skipped', note: 'gpu-box is joined already' }, agent2.secret);
    const done = await api(
      'POST',
      `${p2}/finish`,
      { status: 'done', report: 'recipe re-applied, nothing changed', node_id: joined.node.id },
      agent2.secret,
    );
    expect(done.body).toMatchObject({ status: 'done', node_id: joined.node.id });
    await app.provisions!.settled(s2.id);
    second.probe.stop();

    // Nothing changed on the machine; the node is the same one; the recipe is replaced, not duplicated; probe gone.
    expect(changes.length).toBe(changedBefore);
    expect(ran2.some((c) => c.includes('docker run -d --name vibem-node'))).toBe(false);
    expect(mdb.repos.nodes.list().map((n) => [n.id, n.name])).toEqual([[joined.node.id, 'gpu-box']]);
    const after = mdb.repos.provisionSessions.get(s2.id)!;
    expect(after.smoke?.status).toBe('passed');
    expect(after.probe_removed_at).toEqual(expect.any(String));
    expect(await probes()).toEqual([]);
    const recipeProject = mdb.repos.runbooks.get(after.recipe_runbook_id!)!.project_id;
    const recipes = mdb.repos.runbooks.list(recipeProject).filter((r) => r.name === 'node-recipe-gpu-box');
    expect(recipes.map((r) => r.id)).toEqual([after.recipe_runbook_id]);
    // The re-applied recipe keeps the user step; the skipped node service step is left out.
    expect(recipes[0]!.prompt).toContain('## s1. vibem user and data dir');
    expect(recipes[0]!.prompt).not.toContain('## s2.');
  });

  it('exec --report: one call per step marks it done on exit 0, failed with the output tail, refused outside an approved step (VM-867)', async () => {
    const ran: string[] = [];
    const { probe, id: probeId } = await connectedProbe(ran, (text) =>
      /ufw allow/.test(text) && !ran.some((t) => /RETRIED/.test(t))
        ? { ...ok('opening\n'), exit_code: 1, stderr: 'ERROR: could not find a profile\n' }
        : ok('done\n'),
    );
    const agent = runToken();
    const session = (await api('POST', '/provisions', { probe_id: probeId })).body as ProvisionSession;
    await until(async () => (await probes())[0]!.sessions.includes(session.id));
    app.provisions!.attachRun(session.id, agent.id);
    const path = `/provisions/${session.id}`;
    await api('POST', `${path}/plan`, PLAN, agent.secret);
    await approve(path, ['s2']);
    const exec = (body: object) => api('POST', `${path}/exec`, body, agent.secret);

    // report needs a step; note needs report.
    expect((await exec({ command: { argv: ['true'] }, report: true })).status).toBe(400);
    expect((await exec({ step: 's1', command: { argv: ['true'] }, note: 'x' })).status).toBe(400);
    // Not approved (s3 is a disk step the owner has not approved): refused, nothing marked.
    const refused = await exec({ step: 's3', command: { script: 'mkfs.ext4 /dev/sdb1' }, report: true });
    expect(refused.status).toBe(403);

    const done = await exec({ step: 's1', command: { script: 'apt-get install -y docker.io' }, report: true });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body).toMatchObject({ ok: true, exit_code: 0, step_status: 'done', step_note: 'exit 0: done' });

    const failed = await exec({ step: 's2', command: { script: 'ufw allow 3100/tcp' }, report: true });
    expect(failed.status).toBe(200);
    expect(failed.body).toMatchObject({
      exit_code: 1,
      step_status: 'failed',
      step_note: 'exit 1: opening\nERROR: could not find a profile',
    });
    let shown = (await api('GET', path)).body as ProvisionSession;
    expect(shown.plan!.steps.map((s) => s.status)).toEqual(['done', 'failed', 'pending']);
    // The owner retries; the second try passes, its note is the agent's.
    expect((await api('POST', `${path}/steps/s2/retry`)).status).toBe(200);
    const again = await exec({
      step: 's2',
      command: { script: 'echo RETRIED; ufw allow 3100/tcp' },
      report: true,
      note: 'port 3100 open',
    });
    expect(again.body).toMatchObject({ step_status: 'done', step_note: 'port 3100 open' });
    shown = (await api('GET', path)).body as ProvisionSession;
    expect(shown.plan!.steps[1]).toMatchObject({ status: 'done', note: 'port 3100 open', commands: 2 });
    probe.stop();
  });

  it('provision join: the master runs the join script inside the step; the token never reaches the agent; done once the node connected (VM-867)', async () => {
    const ran: string[] = [];
    let joinOnRun = false;
    const { probe, id: probeId } = await connectedProbe(ran, (text) => {
      const secret = /VIBEM_JOIN='([^']+)'/.exec(text)?.[1];
      if (secret && joinOnRun) {
        void api(
          'POST',
          '/nodes/join',
          { token: secret, name: 'gpu-box', hello: { proto: 7, vibem_version: '0.4.0', arch: 'amd64' } },
          '',
        );
      }
      // A script that echoes the token: the result must not carry it.
      return ok(secret ? `started with ${secret}\n` : 'done\n');
    });
    const agent = runToken();
    const session = (await api('POST', '/provisions', { probe_id: probeId })).body as ProvisionSession;
    await until(async () => (await probes())[0]!.sessions.includes(session.id));
    app.provisions!.attachRun(session.id, agent.id);
    const path = `/provisions/${session.id}`;
    const join = (body: object) => api('POST', `${path}/join`, body, agent.secret);
    // Before approval: refused.
    expect((await join({ step: 's1' })).status).toBe(409);
    await api('POST', `${path}/plan`, PLAN, agent.secret);
    await approve(path, []);
    // A step the owner has not approved: refused before a token is minted.
    expect((await join({ step: 's3' })).status).toBe(403);
    expect(mdb.repos.events.list({ type: 'provision.join_token' })).toEqual([]);
    expect(ran.some((t) => t.includes('VIBEM_JOIN'))).toBe(false);

    // The script runs, the node never joins within the wait: the step stays running with what to check.
    const waiting = await join({ step: 's1', wait_s: 0 });
    expect(waiting.status, JSON.stringify(waiting.body)).toBe(200);
    expect(waiting.body).toMatchObject({
      node_name: 'gpu-box',
      node_id: null,
      connected: false,
      step_status: 'running',
    });
    expect((waiting.body as { step_note: string }).step_note).toMatch(/has not joined within 0 s: check `docker logs/);

    // Again, and this time the node joins and connects: the step is done.
    joinOnRun = true;
    const connected = vi.spyOn(app.nodes!, 'connected').mockImplementation(() => true);
    const joined = await join({ step: 's1', wait_s: 10 });
    expect(joined.status, JSON.stringify(joined.body)).toBe(200);
    const body = joined.body as { node_id: string | null; result: ProbeExecResult };
    expect(joined.body).toMatchObject({
      connected: true,
      step_status: 'done',
      step_note: 'node gpu-box connected',
    });
    expect(body.node_id).toBe(mdb.repos.nodes.getByName('gpu-box')!.id);
    // The token: in the scripts the machine ran, never in a response, the step's scripts or the events.
    const secrets = ran.map((t) => /VIBEM_JOIN='([^']+)'/.exec(t)?.[1]).filter((x): x is string => !!x);
    expect(secrets).toHaveLength(2);
    expect(body.result.stdout).toBe('started with ***\n');
    const seen = JSON.stringify([
      waiting.body,
      joined.body,
      (await api('GET', path, undefined, agent.secret)).body,
      mdb.repos.events.list({}),
    ]);
    for (const secret of secrets) expect(seen).not.toContain(secret);
    connected.mockRestore();
    probe.stop();
  });

  it('cancel closes the probe session; a master restart re-opens the active ones', async () => {
    const ran: string[] = [];
    const { probe, id: probeId } = await connectedProbe(ran);
    const a = (await api('POST', '/provisions', { probe_id: probeId })).body as ProvisionSession;
    await until(async () => (await probes())[0]!.sessions.includes(a.id));
    // Probe sessions live in memory: simulate the restart by dropping it, then restore.
    app.probes!.closeSession(probeId, a.id, 'test');
    await until(async () => (await probes())[0]!.sessions.length === 0);
    app.provisions!.restore();
    await until(async () => (await probes())[0]!.sessions.includes(a.id));
    expect((await api('POST', `/provisions/${a.id}/exec`, { command: { argv: ['uname'] } })).body).toMatchObject({
      ok: true,
    });
    expect(app.provisions!.evidenceCount).toBe(1);
    expect((await api('POST', `/provisions/${a.id}/cancel`)).body).toMatchObject({ status: 'cancelled' });
    // The cancelled session's command output is not kept (VM-688).
    expect(app.provisions!.evidenceCount).toBe(0);
    await until(async () => (await probes())[0]!.sessions.length === 0);
    expect((await api('POST', `/provisions/${a.id}/cancel`)).status).toBe(409);
    // The probe is free for a new session.
    expect((await api('POST', '/provisions', { probe_id: probeId })).status).toBe(201);
    probe.stop();
  });
});
