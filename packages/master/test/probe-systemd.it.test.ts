// The autonomous bootstrap line end to end on a real systemd machine (tasks 420/503/504): a Debian container booting
// systemd runs `curl -fsSL http://<master>/bootstrap/<token> | sh`; the real probe build (SEA, from
// packages/node/build-probe.mjs) is installed as vibem-probe.service, registers (token used up and removed from its
// env file), connects over HTTPS pinned to the master's CA, reports its inventory and runs `id -u` as root inside an
// open session only; a scripted provisioning agent then drives a session through the API (tasks 509/510).
// Run through scripts/probe-it.sh (builds the probe and the vibem-test-systemd:dev image).
//   VIBEM_IT_PROBE_DIR=<dir with vibem-probe-<arch>.gz> pnpm vitest run packages/master/test/probe-systemd.it.test.ts
// Container: vibem-test-probe (256 MB, private cgroup namespace, default bridge network), removed afterwards.
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Probe, ProvisionJoinToken, ProvisionSession } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { NodeTls } from '../src/tls/node-tls.js';
import { memoryDb } from './db.js';
import { listenOnTestPort } from './ports.js';

const probeDir = process.env.VIBEM_IT_PROBE_DIR;
const NAME = 'vibem-test-probe';
const IMAGE = 'vibem-test-systemd:dev';
const run = promisify(execFile);

/** `docker exec` without blocking the event loop (the master answering the container runs in this process). */
async function inBox(script: string): Promise<{ code: number; out: string }> {
  try {
    const { stdout, stderr } = await run('docker', ['exec', NAME, 'sh', '-c', script], { timeout: 300_000 });
    return { code: 0, out: stdout + stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof e.code === 'number' ? e.code : -1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}

async function until(cond: () => Promise<boolean>, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

describe.skipIf(!probeDir)('bootstrap line on a systemd machine with the real probe (task 504)', () => {
  let dir: string;
  let mdb: MasterDatabase;
  let app: FastifyInstance;
  let master: string;
  let owner: string;
  let tokens: TokenService;

  beforeAll(async () => {
    execFileSync('docker', ['rm', '-f', NAME], { stdio: 'ignore' });
    const gateway = execFileSync(
      'docker',
      ['network', 'inspect', 'bridge', '-f', '{{(index .IPAM.Config 0).Gateway}}'],
      {
        encoding: 'utf8',
      },
    ).trim();
    dir = mkdtempSync(join(tmpdir(), 'vibem-probe-it-'));
    mdb = memoryDb();
    tokens = new TokenService({ repos: mdb.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    process.env.VIBEM_PROBE_DIR = probeDir;
    // The node image the master serves from the host's real Docker (task 514): a small one.
    execFileSync('sh', ['-c', 'docker image inspect busybox:latest >/dev/null 2>&1 || docker pull -q busybox:latest']);
    process.env.VIBEM_NODE_IMAGE = 'busybox:latest';
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
      nodeTls: new NodeTls({
        dir: join(dir, 'tls'),
        local: () => ({ dns: ['localhost'], ips: ['127.0.0.1', gateway] }),
      }),
    });
    delete process.env.VIBEM_PROBE_DIR;
    delete process.env.VIBEM_NODE_IMAGE;
    const port = await listenOnTestPort((p) => app.listen({ port: p, host: gateway }));
    master = `${gateway}:${port}`;
    // systemd as PID 1 needs a writable cgroup: its own namespace only (private), never the host's.
    execFileSync('docker', [
      'run',
      '-d',
      '--name',
      NAME,
      '--memory',
      '256m',
      '--memory-swap',
      '256m',
      '--pids-limit',
      '256',
      '--cgroupns=private',
      '--cap-add',
      'SYS_ADMIN',
      '--security-opt',
      'apparmor=unconfined',
      '--tmpfs',
      '/run',
      '--tmpfs',
      '/run/lock',
      '--entrypoint',
      'sh',
      IMAGE,
      '-c',
      'mount -o remount,rw /sys/fs/cgroup && exec /sbin/init',
    ]);
    await until(
      async () => /running|degraded/.test((await inBox('systemctl is-system-running || true')).out),
      60_000,
      'systemd',
    );
  }, 120_000);

  afterAll(async () => {
    execFileSync('docker', ['rm', '-f', NAME], { stdio: 'ignore' });
    await app?.close();
    mdb?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const call = async (method: string, path: string, body?: unknown, token = owner) => {
    const res = await fetch(`http://${master}/api/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        connection: 'close',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as unknown };
  };
  const api = async (method: string, path: string, body?: unknown) => (await call(method, path, body)).body;
  const probes = async () => ((await api('GET', '/probes')) as { items: Probe[] }).items;

  it(
    'installs, registers, connects, reports inventory and runs root commands only in a session',
    { timeout: 300_000 },
    async () => {
      const { token } = (await api('POST', '/nodes/provision-tokens', { name: 'test box' })) as { token: string };
      const line = `curl -fsSL http://${master}/bootstrap/${token} | sh`;
      const installed = await inBox(line);
      expect(installed.code, installed.out).toBe(0);
      expect(installed.out).toContain('master CA verified');
      await until(
        async () => (await probes())[0]?.status === 'connected' && !!(await probes())[0]?.inventory,
        60_000,
        'probe',
      );
      const [probe] = await probes();
      expect(probe).toMatchObject({ name: 'test box', os: 'Debian GNU/Linux 12 (bookworm)', status: 'connected' });
      expect(probe!.inventory).toMatchObject({ os: { id: 'debian', version: '12' }, ssh: false, desktop: false });
      expect(probe!.inventory!.memory_mb).toBeGreaterThan(0);
      const box = await inBox(
        'systemctl is-active vibem-probe.service; stat -c %a /etc/vibemachine/probe.state; ' +
          'grep -c VIBEM_PROVISION_TOKEN /etc/vibemachine/probe.env || true',
      );
      expect(box.out.split('\n').slice(0, 3)).toEqual(['active', '600', '0']);

      const probesSvc = app.probes!;
      await expect(
        probesSvc.exec(probe!.id, 'prov-it', { argv: ['id', '-u'] }, { timeout_s: 30, actor: 'owner' }),
      ).rejects.toThrow(/not open/);
      probesSvc.openSession(probe!.id, 'prov-it', 'owner');
      const id = await probesSvc.exec(probe!.id, 'prov-it', { argv: ['id', '-u'] }, { timeout_s: 30, actor: 'owner' });
      expect(id).toMatchObject({ ok: true, exit_code: 0, stdout: '0\n' });
      const script = await probesSvc.exec(
        probe!.id,
        'prov-it',
        { script: 'echo $HOME; exit 4' },
        { timeout_s: 30, actor: 'owner' },
      );
      expect(script).toMatchObject({ ok: false, exit_code: 4, stdout: '/root\n' });

      // The token is used up: the same line now only explains.
      const again = await inBox(line);
      expect(again.code).toBe(1);
      expect(again.out).toMatch(/invalid, used or expired/);
      // A restart reconnects with the stored probe secret (no token any more); sessions are announced again.
      await inBox('systemctl restart vibem-probe.service');
      await until(async () => (await probes())[0]?.status === 'disconnected', 30_000, 'disconnect').catch(
        () => undefined,
      );
      await until(async () => (await probes())[0]?.status === 'connected', 60_000, 'reconnect');
      await until(
        async () =>
          probesSvc
            .exec(probe!.id, 'prov-it', { argv: ['true'] }, { timeout_s: 30, actor: 'owner' })
            .then((r) => r.ok)
            .catch(() => false),
        30_000,
        'session after reconnect',
      );
    },
  );

  it(
    'a scripted provisioning agent: inspect, plan, approval, guarded root steps, node service, join (tasks 509/510)',
    { timeout: 300_000 },
    async () => {
      const [probe] = await probes();
      expect(probe?.status).toBe('connected');
      const project = mdb.repos.projects.create({ slug: 'internal-it', name: 'Internal' });
      const run = mdb.repos.runs.create({
        project_id: project.id,
        mode: 'chat',
        provider: 'claude',
        model: 'm',
        effort: 'low',
        status: 'running',
      });
      const agent = tokens.create({ scope: `run:${run.id}` }).secret;
      const created = await call('POST', '/provisions', { probe_id: probe!.id, agent: false });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const sid = (created.body as ProvisionSession).id;
      app.provisions!.attachRun(sid, run.id);
      const as = (method: string, path: string, body?: unknown) =>
        call(method, `/provisions/${sid}${path}`, body, agent);
      const exec = async (script: string, step?: string) =>
        as('POST', '/exec', { command: { script }, ...(step ? { step } : {}) });

      // Inspection (real commands as root in the box); changes are refused before approval.
      const os = await exec('. /etc/os-release && echo $ID $VERSION_ID; id -u');
      expect(os.body).toMatchObject({ ok: true, stdout: 'debian 12\n0\n' });
      expect((await exec('useradd --system vibem')).status).toBe(403);

      const plan = await as('POST', '/plan', {
        summary: 'vibem user, node data dir, node service; open the node port.',
        steps: [
          {
            title: 'vibem user and data dir',
            why: 'Runs use it.',
            changes: 'system user vibem, /var/lib/vibemachine/node',
          },
          {
            title: 'Open the node port',
            why: 'Master link.',
            changes: 'nft rule',
            danger: ['network'],
            rollback: 'nft flush ruleset',
          },
          { title: 'Node service', why: 'Joins the master.', changes: 'vibem-node container' },
        ],
      });
      expect(plan.body).toMatchObject({ status: 'awaiting_approval', inbox_id: expect.any(String) });
      const itemId = (plan.body as ProvisionSession).inbox_id!;
      expect((await call('POST', `/inbox/${itemId}/answer`, { option: 'approve' })).status).toBe(200);
      await until(async () => mdb.repos.provisionSessions.get(sid)?.status === 'executing', 10_000, 'approval');

      // Step 1 changes the machine for real; an SSH/firewall change inside it is refused.
      const s1 = await exec(
        'id -u vibem >/dev/null 2>&1 || useradd --system --create-home vibem; mkdir -p /var/lib/vibemachine/node && chown vibem: /var/lib/vibemachine/node',
        's1',
      );
      expect(s1.body, JSON.stringify(s1.body)).toMatchObject({ ok: true });
      expect((await inBox('id -u vibem >/dev/null && stat -c %U /var/lib/vibemachine/node')).out.trim()).toBe('vibem');
      for (const script of ['systemctl stop ssh', 'nft add rule inet filter input tcp dport 22 drop']) {
        const r = await exec(script, 's1');
        expect(r.status, script).toBe(403);
      }
      await as('POST', '/steps/s1', { status: 'done' });
      // Step 2 (network) was not approved with the plan: refused until the owner approves it.
      expect((await exec('nft add table inet vibem', 's2')).status).toBe(403);
      await as('POST', '/steps/s2', { status: 'skipped', note: 'no firewall on this box' });

      // Step 3: the node service script (a stub docker stands in: the box has no Docker); it reads the master URL
      // from the probe's env file and passes the single-use token to the node container.
      const stub = await exec(
        'printf \'#!/bin/sh\\necho \\"$@\\" >> /tmp/docker.log\\n\' > /usr/local/bin/docker && chmod +x /usr/local/bin/docker',
        's3',
      );
      expect(stub.body, JSON.stringify(stub.body)).toMatchObject({ ok: true });
      const issued = await as('POST', '/join-token', {});
      expect(issued.status, JSON.stringify(issued.body)).toBe(201);
      const join = issued.body as ProvisionJoinToken;
      expect(join.node_name).toBe('test-box');
      const started = await exec(join.script, 's3');
      expect(started.body, JSON.stringify(started.body)).toMatchObject({ ok: true });
      const log = (await inBox('cat /tmp/docker.log')).out;
      expect(log).toContain('run -d --name vibem-node');
      expect(log).toContain(`VIBEM_MASTER_URL=https://${master}`);
      expect(log).toContain('VIBEM_NODE_NAME=test-box');
      const secret = /VIBEM_JOIN_TOKEN=([A-Za-z0-9_-]+)/.exec(log)?.[1];
      expect(secret).toBeTruthy();
      // The node image over the pinned TLS with the join token (task 514; the stub docker had the image already).
      const image = await inBox(
        `. /etc/vibemachine/probe.env; curl -fsS --cacert "$VIBEM_CA_FILE" -H 'Authorization: Bearer ${secret}' ` +
          `"$VIBEM_MASTER/bootstrap/node-image/$(uname -m)" | tar -t | grep -c '^manifest.json$'`,
      );
      expect(image.out.trim(), image.out).toBe('1');
      const noToken = await inBox(
        '. /etc/vibemachine/probe.env; curl -sS -o /dev/null -w "%{http_code}" --cacert "$VIBEM_CA_FILE" "$VIBEM_MASTER/bootstrap/node-image/arm64"',
      );
      expect(noToken.out.trim()).toBe('401');
      // The audit shows the script's first line, never the token.
      expect(JSON.stringify(mdb.repos.events.list())).not.toContain(secret!);
      await as('POST', '/steps/s3', { status: 'done' });
      await as('POST', '/finish', { status: 'joining' });
      // The node container would join with the token: done here directly.
      const node = app.nodes!.join({
        token: secret!,
        name: 'test-box',
        hello: { proto: 7, vibem_version: '0.4.0', arch: 'arm64' },
      });
      const done = await as('POST', '/finish', { status: 'done', report: 'test-box joined' });
      expect(done.body).toMatchObject({ status: 'done', node_id: node.node.id });
      // After the join (task 511): smoke test (the stub docker runs the throwaway container), the recipe, and the
      // probe removed — its service, binary, env file and state (the secret) gone from the machine, its record from
      // the master.
      await app.provisions!.settled(sid);
      const after = mdb.repos.provisionSessions.get(sid)!;
      expect(after.smoke?.checks.find((c) => c.name === 'container')).toMatchObject({ ok: true });
      expect(after.probe_removed_at).toBeTruthy();
      expect(await probes()).toEqual([]);
      await until(
        async () => (await inBox('systemctl is-active vibem-probe.service || true')).out.trim() !== 'active',
        30_000,
        'probe service stopped',
      );
      await until(
        async () =>
          (
            await inBox('ls /etc/vibemachine /usr/local/lib/vibemachine 2>&1 | grep -c "No such" || true')
          ).out.trim() === '2',
        30_000,
        'probe files removed',
      );
      expect((await inBox('test -e /etc/systemd/system/vibem-probe.service; echo $?')).out.trim()).toBe('1');
      expect((await inBox('systemctl is-enabled vibem-probe.service 2>&1 || true')).out).not.toMatch(/^enabled/);
      expect((await exec('id -u')).status).toBe(409);
    },
  );
  it(
    'the node recipe re-applied from a new provisioning session changes nothing; the node stays joined (VM-216)',
    { timeout: 300_000 },
    async () => {
      // The first provisioning left a node, its recipe and a machine without the probe.
      const node = mdb.repos.nodes.getByName('test-box')!;
      expect(node).toBeTruthy();
      const firstSession = mdb.repos.provisionSessions.list().find((x) => x.node_id === node.id)!;
      expect(firstSession.recipe_runbook_id).toBeTruthy();
      const recipe = mdb.repos.runbooks.get(firstSession.recipe_runbook_id!)!.prompt;
      // What the machine looks like: users, the node data dir, the stub docker, units — not the stub's call log.
      const snapshot = async () =>
        (
          await inBox(
            'sha256sum /etc/passwd /etc/group /etc/shadow /usr/local/bin/docker; ' +
              "stat -c '%n %U:%G %a %Y' /var/lib/vibemachine/node /home/vibem; " +
              'ls -A /etc/systemd/system | sort; ls -A /etc/vibemachine /usr/local/lib/vibemachine 2>&1 | sort',
          )
        ).out;
      const before = await snapshot();
      expect(before).toContain('/var/lib/vibemachine/node vibem:vibem');
      // The stub's `echo \"$@\"` (dash printf keeps `\"`) logs every call in double quotes: compare the bare args.
      const dockerLog = async () =>
        (await inBox('cat /tmp/docker.log')).out
          .split('\n')
          .filter(Boolean)
          .map((l) => l.replace(/^"(.*)"$/, '$1'));
      const callsBefore = (await dockerLog()).length;

      // The recipe's steps as the provisioning agent reads them.
      const steps = [...recipe.matchAll(/^## (s\d+)\. (.+)\nwhy: (.+)\nchanges: (.+)\n```sh\n([\s\S]*?)\n```/gm)].map(
        (m) => ({ title: m[2]!, why: m[3]!, changes: m[4]!, script: m[5]! }),
      );
      expect(steps.map((x) => x.title)).toEqual(['vibem user and data dir', 'Node service']);
      // The node service script is only its first line in the recipe: a re-apply would need a new join token.
      const serviceLine = steps[1]!.script.split('\n').find((l) => l.startsWith('# vibem node service for'));
      expect(serviceLine).toMatch(/issue a new one with `vibem provision join-token <id>`/);

      // A new probe on the same machine (the first one removed itself) and a new session.
      const { token } = (await api('POST', '/nodes/provision-tokens', { name: 'test box' })) as { token: string };
      const installed = await inBox(`curl -fsSL http://${master}/bootstrap/${token} | sh`);
      expect(installed.code, installed.out).toBe(0);
      await until(async () => (await probes())[0]?.status === 'connected', 60_000, 'second probe');
      const [probe] = await probes();
      const project = mdb.repos.projects.getBySlug('internal-it')!;
      const run = mdb.repos.runs.create({
        project_id: project.id,
        mode: 'chat',
        provider: 'claude',
        model: 'm',
        effort: 'low',
        status: 'running',
      });
      const agent = tokens.create({ scope: `run:${run.id}` }).secret;
      const created = await call('POST', '/provisions', { probe_id: probe!.id, agent: false });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const sid = (created.body as ProvisionSession).id;
      app.provisions!.attachRun(sid, run.id);
      const as = (method: string, path: string, body?: unknown) =>
        call(method, `/provisions/${sid}${path}`, body, agent);
      const plan = await as('POST', '/plan', {
        summary: 'Re-apply node-recipe-test-box',
        steps: steps.map(({ title, why, changes }) => ({ title, why, changes })),
      });
      expect(plan.body).toMatchObject({ status: 'awaiting_approval' });
      expect(
        (await call('POST', `/inbox/${(plan.body as ProvisionSession).inbox_id!}/answer`, { option: 'approve' }))
          .status,
      ).toBe(200);
      await until(async () => mdb.repos.provisionSessions.get(sid)?.status === 'executing', 10_000, 'approval');

      // Every recipe script runs again as root and succeeds; the node service line is left out (its result holds).
      const scripts = [
        steps[0]!.script,
        steps[1]!.script
          .split('\n')
          .filter((l) => l !== serviceLine)
          .join('\n')
          .trim(),
      ];
      // The second probe's inventory may ask the (stub) docker for its version; the recipe steps call docker never.
      const callsBeforeSteps = (await dockerLog()).length;
      for (const [i, script] of scripts.entries()) {
        const r = await as('POST', '/exec', { command: { script }, step: `s${i + 1}` });
        expect(r.body, script).toMatchObject({ ok: true, exit_code: 0 });
        await as('POST', `/steps/s${i + 1}`, { status: 'done' });
      }
      // No new join token for a machine that is a node already.
      const again = await as('POST', '/join-token', {});
      expect(again.status).toBe(409);
      expect(JSON.stringify(again.body)).toContain('name_taken');
      expect((await dockerLog()).slice(callsBeforeSteps)).toEqual([]);
      const done = await as('POST', '/finish', { status: 'done', report: 'recipe re-applied', node_id: node.id });
      expect(done.body).toMatchObject({ status: 'done', node_id: node.id });
      await app.provisions!.settled(sid);
      await until(
        async () =>
          (
            await inBox('ls /etc/vibemachine /usr/local/lib/vibemachine 2>&1 | grep -c "No such" || true')
          ).out.trim() === '2',
        30_000,
        'second probe removed',
      );

      // Nothing changed: same users, data dir (owner, mode, mtime), stub docker, units. The only docker calls of the
      // whole re-apply are read-only or throwaway: the probe inventory's `--version` and the after-join smoke test's
      // `run --rm` — no node container started, removed or pulled again.
      expect(await snapshot()).toBe(before);
      const added = (await dockerLog()).slice(callsBefore);
      expect(
        added.filter(
          (l) => l !== '--version' && !l.startsWith('run --rm --memory 64m --network none --entrypoint true '),
        ),
        added.join('\n'),
      ).toEqual([]);
      expect(added.filter((l) => l.startsWith('run --rm '))).toHaveLength(1);
      expect(mdb.repos.nodes.list().map((n) => [n.id, n.name])).toEqual([[node.id, 'test-box']]);
      const after = mdb.repos.provisionSessions.get(sid)!;
      expect(after.smoke?.checks.find((c) => c.name === 'container')).toMatchObject({ ok: true });
      expect(after.probe_removed_at).toBeTruthy();
      expect(await probes()).toEqual([]);
    },
  );
});
