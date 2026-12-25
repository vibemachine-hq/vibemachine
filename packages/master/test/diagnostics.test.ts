// Diagnose with controller end to end (SPEC §17.37, task VM-30): a real master and the real probe client. The node's
// container runtime stops → the self-test fails → the diagnostic brief names it → the global controller reads the
// journal through the probe (read-only), proposes a restart → the owner approves the plan → the probe restarts Docker,
// the node recovers and the self-test re-run passes. A proposed SSH change cannot ride along: it needs a plan (and an
// approval) of its own.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { joinMaster, NodeAgent, nodeHello, ProbeClient, type ProbeRunFn } from '@vibem/node';
import type {
  JobAccepted,
  Job,
  JobLogLine,
  DiagnosticsInspectResult,
  DoctorState,
  FixPlanResult,
  InboxItem,
  Node,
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
let node: Node;
let probeClient: ProbeClient | undefined;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-diag-'));
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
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

const runtimeCheck = (s: DoctorState) => s.report?.checks.find((c) => c.id === 'node.runtime' && c.node_id === node.id);

describe('diagnose with controller (task VM-30)', () => {
  it('runtime stopped → doctor fails → brief → journal read → approved restart → node recovers, doctor passes', async () => {
    let dockerRunning = false;
    const ran: string[] = [];
    const probe = await connectProbe((command) => {
      const text = 'argv' in command ? command.argv.join(' ') : command.script;
      ran.push(text);
      if (text.startsWith('journalctl')) {
        return Promise.resolve(result('docker.service: Main process exited, code=killed, status=9/KILL\n'));
      }
      if (text === 'systemctl restart docker') {
        dockerRunning = true;
        heartbeat(true); // the node service reports Docker back with its next heartbeat
        return Promise.resolve(result(''));
      }
      return Promise.resolve(result(dockerRunning ? 'active\n' : 'inactive\n', dockerRunning ? 0 : 3));
    });

    // The self-test sees the stopped runtime.
    const failing = await api<DoctorState>('POST', '/doctor/run', {});
    expect(runtimeCheck(failing.body)).toMatchObject({ status: 'fail', node_name: 'gpu-box' });
    expect(runtimeCheck(failing.body)!.detail).toMatch(/Docker on gpu-box is not running/);

    // The owner's "Diagnose with controller" hands the brief to the global controller, whose session needs a connected
    // node; this master has none (the brief and the hand-off are unit-tested in diagnostics.test.ts next to the code).
    const diag = await api('POST', '/diagnose', { kind: 'check', id: 'node.runtime', node_id: node.id });
    expect([diag.status, diag.body.error?.details?.reason]).toEqual([409, 'no_placement']);
    expect((await api('POST', '/diagnose', { kind: 'check', id: 'no.such.check' })).status).toBe(404);
    // Controllers cannot start diagnoses (owner button); they diagnose inside their session.
    expect((await api('POST', '/diagnose', { kind: 'node', id: 'gpu-box' }, ctl)).status).toBe(403);

    // The controller reads the journal (read-only, no approval) …
    const journal = await api<DiagnosticsInspectResult>(
      'POST',
      '/diagnostics/inspect',
      { node: 'gpu-box', command: { argv: ['journalctl', '-u', 'docker', '-n', '50', '--no-pager'] } },
      ctl,
    );
    expect(journal.status, JSON.stringify(journal.body)).toBe(200);
    expect(journal.body).toMatchObject({ probe_id: probe.id, probe_name: 'gpu box' });
    expect(journal.body.result.stdout).toMatch(/Main process exited/);
    // … but cannot change anything through inspect.
    const sneaky = await api(
      'POST',
      '/diagnostics/inspect',
      { node: 'gpu-box', command: { argv: ['systemctl', 'restart', 'docker'] } },
      ctl,
    );
    expect([sneaky.status, sneaky.body.error?.details?.reason]).toEqual([422, 'not_inspection']);
    expect(ran).not.toContain('systemctl restart docker');

    // The fix plan needs the owner's approval of exactly this plan.
    const plan = {
      node: 'gpu-box',
      reason: 'dockerd was killed (journal: status=9/KILL); restarting it brings the runtime back.',
      steps: [
        { title: 'Restart Docker', command: { argv: ['systemctl', 'restart', 'docker'] } },
        { title: 'Check Docker', command: { argv: ['systemctl', 'is-active', 'docker'] } },
      ],
    };
    const asked = await api<FixPlanResult>('POST', '/diagnostics/fix', plan, ctl);
    expect([asked.status, asked.body.error?.code]).toEqual([409, 'confirmation_required']);
    const itemId = asked.body.error!.details!.inbox_item_id as string;
    const item = mdb.repos.inbox.get(itemId) as InboxItem;
    expect(item).toMatchObject({ type: 'approval', gate: 'confirm', status: 'open', created_by: 'controller:global' });
    expect(item.context).toContain('systemctl');
    expect(item.context).toContain('status=9/KILL');
    expect(ran).not.toContain('systemctl restart docker');
    // Only checking the plan needs no approval and runs nothing (VM-2841).
    const checked = await api<FixPlanResult>('POST', '/diagnostics/fix', { ...plan, dry_run: true }, ctl);
    expect([checked.status, checked.body.steps.map((s) => s.status)]).toEqual([200, ['planned', 'planned']]);
    expect(ran).not.toContain('systemctl restart docker');

    const pending = await api('POST', '/diagnostics/fix', plan, ctl, itemId);
    expect(pending.body.error?.code).toBe('confirmation_pending');
    expect((await api('POST', `/inbox/${itemId}/answer`, { option: 'approve' })).status).toBe(200);

    const applied = await api<FixPlanResult>('POST', '/diagnostics/fix', plan, ctl, itemId);
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(applied.body.ok).toBe(true);
    expect(applied.body.steps.map((s) => [s.title, s.status])).toEqual([
      ['Restart Docker', 'ok'],
      ['Check Docker', 'ok'],
    ]);
    expect(ran).toEqual(expect.arrayContaining(['systemctl restart docker', 'systemctl is-active docker']));
    // The self-test re-ran after the fix and passes for the node's runtime.
    expect(applied.body.doctor).toMatchObject({ trigger: 'fix' });
    expect(applied.body.doctor!.checks.find((c) => c.id === 'node.runtime')).toMatchObject({ status: 'ok' });
    expect(runtimeCheck((await api<DoctorState>('GET', '/doctor')).body)).toMatchObject({ status: 'ok' });
    // One use of the approval (VM-1035: executed on approval): a repeat answers the stored result, nothing runs again.
    const runs = ran.length;
    expect((await api('POST', '/diagnostics/fix', plan, ctl, itemId)).status).toBe(200);
    expect(ran).toHaveLength(runs);

    // Every command is audited, in a diagnostic probe session that is closed again.
    const audit = mdb.repos.events.list({ type: 'probe.exec', limit: 20 }).map((e) => e.summary);
    expect(audit.some((s) => s.includes('systemctl restart docker') && s.includes('exit 0'))).toBe(true);
    expect(audit.some((s) => s.includes('journalctl'))).toBe(true);
    // The node's page lists them with who ran them (VM-2841).
    const listed = (id: string) =>
      api<{ items: { actor: string }[] }>('GET', `/activity?type=probe.exec,node.inspect,node.exec&node=${id}`);
    const actors = (await listed(node.id)).body.items.map((e) => e.actor);
    expect(actors).toHaveLength(audit.length);
    expect(actors).toContain('controller:global');
    expect((await listed('01JQ0000000000000000000009')).body.items).toEqual([]);
    expect((await api<{ items: Probe[] }>('GET', '/probes')).body.items[0]!.sessions).toEqual([]);
  });

  it('a proposed SSH change needs a plan and an approval of its own', async () => {
    const ran: string[] = [];
    await connectProbe((command) => {
      ran.push('argv' in command ? command.argv.join(' ') : command.script);
      return Promise.resolve(result(''));
    });
    const ssh = {
      title: 'Disable SSH password logins',
      command: { script: "sed -i 's/^#\\?PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config" },
    };
    const restart = { title: 'Restart Docker', command: { argv: ['systemctl', 'restart', 'docker'] } };

    // Bundled with another step: refused, even for the owner, and nothing runs.
    for (const token of [ctl, owner]) {
      const bundled = await api(
        'POST',
        '/diagnostics/fix',
        { node: 'gpu-box', reason: 'harden ssh', steps: [restart, ssh], rerun_doctor: false },
        token,
      );
      expect([bundled.status, bundled.body.error?.details?.reason]).toEqual([422, 'danger_needs_own_plan']);
      expect(bundled.body.error!.details!.dangers).toEqual(['network']);
    }
    expect(ran).toEqual([]);

    // On its own: the controller still needs the owner's explicit approval of this step.
    const alone = { node: 'gpu-box', reason: 'harden ssh', steps: [ssh], rerun_doctor: false };
    const asked = await api('POST', '/diagnostics/fix', alone, ctl);
    expect(asked.body.error?.code).toBe('confirmation_required');
    const itemId = asked.body.error!.details!.inbox_item_id as string;
    expect(mdb.repos.inbox.get(itemId)!.context).toContain('sshd_config');
    expect(ran).toEqual([]);
    await api('POST', `/inbox/${itemId}/answer`, { option: 'reject' });
    const rejected = await api('POST', '/diagnostics/fix', alone, ctl, itemId);
    expect([rejected.status, rejected.body.error?.code]).toEqual([403, 'confirmation_rejected']);
    expect(ran).toEqual([]);
  });

  it('wait: false runs an inspection and a plan as jobs whose logs have the output while they run (VM-3036)', async () => {
    const release: Record<string, () => void> = {};
    await connectProbe((command, _t, onOutput) => {
      const text = 'argv' in command ? command.argv.join(' ') : command.script;
      // Cut inside a line, and the last line without its end.
      onOutput('stdout', `${text}: fir`);
      onOutput('stdout', 'st\nsecond');
      return new Promise((resolve) => {
        release[text] = () => resolve(result('', text.startsWith('false') ? 4 : 0));
      });
    });
    const logOf = async (id: string) =>
      (await api<{ items: JobLogLine[] }>('GET', `/jobs/${id}/logs`)).body.items.map((l) => l.line);
    const jobOf = async (id: string) => (await api<Job>('GET', `/jobs/${id}`)).body;

    // Refusals still come as the answer, without a job.
    const changing = { node: 'gpu-box', command: { script: 'reboot' }, wait: false };
    expect((await api('POST', '/diagnostics/inspect', changing)).body.error?.details?.reason).toBe('not_inspection');

    const inspect = { node: 'gpu-box', command: { script: 'uptime' }, wait: false };
    const started = await api<JobAccepted>('POST', '/diagnostics/inspect', inspect);
    expect(started.body.job).toMatchObject({ kind: 'machine.inspect', status: 'running', node_id: node.id });
    const id = started.body.job_id;
    await until(async () => (await logOf(id)).includes('out| uptime: first'));
    expect((await jobOf(id)).status).toBe('running');
    release['uptime']!();
    await until(async () => (await jobOf(id)).status === 'succeeded');
    const lines = await logOf(id);
    expect(lines).toEqual(expect.arrayContaining(['$ uptime', 'out| second', 'exit 0']));
    const audited = mdb.repos.events.list({ type: 'probe.exec', limit: 1 })[0]!;
    expect(audited.data).toMatchObject({ command: 'sh -c "uptime"', job_id: id });

    const step = (script: string) => ({ title: `do ${script}`, command: { script } });
    const plan = { node: 'gpu-box', reason: 'r', rerun_doctor: false, wait: false };
    const failing = { ...plan, steps: [step('true a'), step('false b'), step('true c')] };
    const fix = (await api<JobAccepted>('POST', '/diagnostics/fix', failing)).body.job_id;
    await until(() => !!release['true a']);
    release['true a']!();
    await until(() => !!release['false b']);
    expect(await logOf(fix)).toEqual(expect.arrayContaining(['Step 1/3: do true a', 'out| true a: first', 'exit 0']));
    release['false b']!();
    await until(async () => (await jobOf(fix)).status === 'failed');
    expect(await jobOf(fix)).toMatchObject({
      kind: 'machine.fix',
      error: 'step 2 "do false b": exit 4',
      result: { ok: false, exit_code: 4, steps: [{ status: 'ok' }, { status: 'failed' }, { status: 'skipped' }] },
    });
    expect(await logOf(fix)).toContain('Step 3/3: do true c (not run)');
    expect(release['true c']).toBeUndefined();

    // Cancelled: the running step ends, no further one starts.
    const two = (await api<JobAccepted>('POST', '/diagnostics/fix', { ...plan, steps: [step('d'), step('e')] })).body;
    await until(() => !!release['d']);
    expect((await api('POST', `/jobs/${two.job_id}/cancel`, {})).status).toBe(200);
    release['d']!();
    await until(async () => (await jobOf(two.job_id)).status === 'cancelled');
    expect(release['e']).toBeUndefined();
    expect((await api<{ items: Probe[] }>('GET', '/probes')).body.items[0]!.sessions).toEqual([]);
  });

  it('without a probe on the machine inspect and fix say how to get one', async () => {
    const res = await api(
      'POST',
      '/diagnostics/inspect',
      { node: 'gpu-box', command: { argv: ['systemctl', 'status', 'docker'] } },
      ctl,
    );
    expect([res.status, res.body.error?.details?.reason]).toEqual([409, 'no_probe']);
    expect(res.body.error!.message).toMatch(/bootstrap line/);
    expect((await api('POST', '/diagnostics/inspect', { command: { argv: ['id'] } }, ctl)).status).toBe(400);
  });

  it('a joined node without a probe is read through the node: read-only, audited, owner and global controller only (VM-136)', async () => {
    const nodes = (app as unknown as { nodes: { createJoinToken(i: { name: string }): { secret: string } } }).nodes;
    const joined = await joinMaster({
      master: `http://127.0.0.1:${port}`,
      joinToken: nodes.createJoinToken({ name: 'pi' }).secret,
      name: 'pi',
      hello: nodeHello(),
    });
    const asked: { command: unknown; timeout_s: number }[] = [];
    const agent = new NodeAgent({
      master: `http://127.0.0.1:${port}`,
      token: joined.token,
      hello: () => nodeHello(),
      heartbeat: () => ({}),
      initialBackoffMs: 20,
      inspectHost: (input) => {
        asked.push(input);
        return Promise.resolve(result('Dec 02 pi dockerd[812]: API listen on /run/docker.sock\n'));
      },
    });
    agent.start();
    try {
      await until(() => agent.state === 'connected');
      const res = await api<DiagnosticsInspectResult>(
        'POST',
        '/diagnostics/inspect',
        { node: 'pi', command: { argv: ['journalctl', '-D', '/host/var/log/journal', '-u', 'docker'] }, timeout_s: 20 },
        ctl,
      );
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject({ via: 'node', probe_id: null, node_id: joined.node.id, node_name: 'pi' });
      expect(res.body.result.stdout).toMatch(/API listen/);
      expect(asked).toEqual([
        { command: { argv: ['journalctl', '-D', '/host/var/log/journal', '-u', 'docker'] }, timeout_s: 20 },
      ]);
      const audit = mdb.repos.events.list({ types: ['node.inspect'], limit: 5 });
      expect(audit.map((e) => [e.actor, e.node_id])).toEqual([['controller:global', joined.node.id]]);
      // Still reading commands only; and a fix still needs a probe (root).
      const sneaky = await api('POST', '/diagnostics/inspect', { node: 'pi', command: { script: 'reboot' } }, ctl);
      expect([sneaky.status, sneaky.body.error?.details?.reason]).toEqual([422, 'not_inspection']);
      const fix = await api(
        'POST',
        '/diagnostics/fix',
        { node: 'pi', reason: 'r', steps: [{ title: 't', command: { argv: ['systemctl', 'restart', 'docker'] } }] },
        owner,
      );
      expect([fix.status, fix.body.error?.details?.reason]).toEqual([409, 'no_probe']);
      // Project controllers and run tokens do not get the route.
      const tokens = new TokenService({ repos: mdb.repos });
      const project = mdb.repos.projects.create({ slug: 'demo', name: 'Demo' });
      const pctl = tokens.create({ scope: `controller:${project.id}` }).secret;
      const body = { node: 'pi', command: { argv: ['uptime'] } };
      expect((await api('POST', '/diagnostics/inspect', body, pctl)).status).toBe(403);
      expect(asked).toHaveLength(1);
    } finally {
      agent.stop();
    }
  });
});
