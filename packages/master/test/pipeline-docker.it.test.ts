/**
 * Pipeline docker steps against a real Docker engine over TLS and over SSH (task VM-849). Needs a run's test machine
 * (SPEC §17.43; `VIBEM_IT_TEST_MACHINE=<id>`, see scripts/docker-target-it.sh): inside it a `docker:dind` engine
 * listens with TLS on 127.0.0.1:2376 (its generated client certificates) and has sshd on 127.0.0.1:2222. The test
 * machine is not reachable from a run's network, so the "node" of this test is the test machine itself: the fake
 * node's `script.run` executes the command the real docker target built there (`vibem test-machine exec`) with the
 * session env the real node would deliver; the key scan for the pin goes there too. Everything else is real: the
 * NodeScripts dispatch, the node and docker targets, the docker CLI, TLS verification and `ssh://`.
 * Scenario per transport: deploy app:v1, deploy app:v2 which fails after replacing the container, the rollback step
 * redeploys the recorded previous image; over SSH also a changed host key.
 */
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import type { Node, PipelineStep } from '@vibem/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeScripts } from '../src/pipelines/node-scripts.js';
import type { MasterDatabase } from '../src/db/index.js';
import { publicKeyOf } from '../src/git/ssh.js';
import { DockerTarget } from '../src/pipelines/targets/docker.js';
import { NodeTarget } from '../src/pipelines/targets/node.js';
import { exportPreamble, shellQuote } from '../src/pipelines/targets/shell.js';
import type { HostKeyPin, SshHostKeyPins } from '../src/pipelines/targets/ssh.js';
import { memoryDb } from './db.js';
import { stepContext } from './pipeline-step-context.js';

const machine = process.env.VIBEM_IT_TEST_MACHINE;

/** Runs a script as root in the test machine: exit code and output (the CLI's own `vibem:` lines dropped). */
function inMachine(script: string): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      'vibem',
      ['test-machine', 'exec', machine!],
      { maxBuffer: 16 * 1024 * 1024, timeout: 300_000 },
      (err, stdout, stderr) => {
        const out = `${stdout}${stderr}`
          .split('\n')
          .filter((l) => !/^vibem: (\$ |\(in test machine|exit \d|failed: exit)/.test(l))
          .join('\n');
        resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out });
      },
    );
    child.stdin!.end(script);
  });
}

const dind = (cmd: string) => `docker exec vibem-dind sh -c ${shellQuote(cmd)}`;

let db: MasterDatabase;
let target: DockerTarget;
let projectId: string;
const saved: Record<string, HostKeyPin> = {};
const secrets: Record<string, string> = {};

describe.skipIf(!machine)('pipeline docker steps against docker-in-docker (VM-849)', () => {
  beforeAll(async () => {
    db = memoryDb();
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    projectId = project.id;
    db.repos.repos.create({
      provider_access: true,
      project_id: project.id,
      name: 'app',
      role: 'workspace',
      remote: 'http://git:3000/vibem/shop-app.git',
    } as never);
    // The engine's client certificates and an SSH key for root in the dind container.
    for (const f of ['ca', 'cert', 'key']) {
      const r = await inMachine(dind(`cat /certs/client/${f}.pem`));
      expect(r.code, r.out).toBe(0);
      secrets[`DIND_${f.toUpperCase()}`] = r.out.trim();
    }
    const key = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    secrets.DIND_SSH_KEY = key;
    const pub = publicKeyOf(key, 'vibem-docker-it').public_key;
    const added = await inMachine(
      dind(`echo ${shellQuote(pub)} > /root/.ssh/authorized_keys && chmod 600 /root/.ssh/authorized_keys`),
    );
    expect(added.code, added.out).toBe(0);

    const scripts: NodeScripts = new NodeScripts({
      repos: db.repos,
      nodes: {
        connectedNodes: () => [{ id: 'TM', name: 'test-machine', status: 'ready' } as Node],
        protocolOf: () => 40,
        runScript: async (_nodeId, script) => {
          // What the real node does: the session env as the process env (exported), then `sh -c <command>`.
          const env = scripts.sessionEnv(script.id);
          const started = Date.now();
          const r = await inMachine(`${exportPreamble(env)}cd /tmp && sh -c ${shellQuote(script.command)}`);
          return {
            exit_code: r.code,
            output: r.out,
            truncated: false,
            timed_out: false,
            oom: false,
            duration_ms: Date.now() - started,
          };
        },
      },
    });
    const pins: SshHostKeyPins = {
      get: (_id, host, port) => saved[`${host}:${port}`] ?? null,
      pin: (_id, host, port, fingerprint, key) => void (saved[`${host}:${port}`] = { fingerprint, key }),
    };
    target = new DockerTarget({
      node: new NodeTarget({ scripts }),
      pins,
      // The pin's key exchange from where the engine is reachable.
      keyscan: async (host, port) => {
        const r = await inMachine(`ssh-keyscan -T 10 -p ${port} ${host} 2>/dev/null`);
        return r.out
          .split('\n')
          .filter((l) => l.trim() && !l.startsWith('#'))
          .map((l) => l.trim().split(/\s+/).slice(1, 3).join(' '))
          .filter((l) => /^\S+ [A-Za-z0-9+/=]+$/.test(l));
      },
    });
  }, 300_000);
  afterAll(async () => {
    db?.close();
    if (machine) await inMachine(dind('docker rm -f web >/dev/null 2>&1; true'));
  });

  const run = async (docker: Record<string, unknown>, name: string, command: string, runId: string) => {
    const ctx = stepContext({ name, target: { docker }, run: command } as PipelineStep, {
      secrets,
      run: { id: runId, project_id: projectId },
    });
    const res = await target.run(ctx);
    return { ...res, log: ctx.logged() };
  };
  const DEPLOY = (tag: string, fail = false) =>
    `docker rm -f web >/dev/null 2>&1; docker run -d --name web app:${tag} sleep 3600 >/dev/null && echo "deployed app:${tag}"${fail ? '; echo "health check failed"; exit 1' : ''}`;
  const ROLLBACK =
    'echo "restoring $VIBEM_PREVIOUS_IMAGE_WEB"; docker rm -f web >/dev/null; docker run -d --name web "$VIBEM_PREVIOUS_IMAGE_WEB" sleep 3600 >/dev/null; docker ps --format "{{.Names}} {{.Image}}"';

  for (const transport of ['tls', 'ssh'] as const) {
    it(`deploys and rolls back over ${transport}`, async () => {
      const docker =
        transport === 'tls'
          ? { url: 'tcp://localhost:2376', ca_secret: 'DIND_CA', cert_secret: 'DIND_CERT', key_secret: 'DIND_KEY' }
          : { url: 'ssh://root@127.0.0.1:2222', key_secret: 'DIND_SSH_KEY' };
      const first = await run(
        docker,
        'deploy',
        DEPLOY('v1'),
        `01JRUNA${transport.toUpperCase()}0000000000000000`.slice(0, 26),
      );
      expect(first.exit_code, first.log).toBe(0);
      expect(first.log).toContain('deployed app:v1');

      const runId = `01JRUNB${transport.toUpperCase()}0000000000000000`.slice(0, 26);
      const failed = await run(docker, 'deploy', DEPLOY('v2', true), runId);
      expect(failed.exit_code, failed.log).toBe(1);
      expect(failed.output).toContain('replaced_images=web=app:v1');
      const back = await run(docker, 'restore', ROLLBACK, runId);
      expect(back.exit_code, back.log).toBe(0);
      expect(back.log).toContain('restoring app:v1');
      expect(back.log).toContain('web app:v1');
      await target.cleanup(runId);
    }, 300_000);
  }

  it('a changed host key of the engine fails the ssh step without connecting', async () => {
    expect(saved['127.0.0.1:2222']?.fingerprint).toMatch(/^SHA256:/);
    const old = saved['127.0.0.1:2222']!;
    // A fingerprint pin without its key: the key exchange finds another key and nothing connects.
    saved['127.0.0.1:2222'] = { fingerprint: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', key: null };
    await expect(
      run(
        { url: 'ssh://root@127.0.0.1:2222', key_secret: 'DIND_SSH_KEY' },
        'deploy',
        'docker ps',
        '01JRUNC0000000000000000000',
      ),
    ).rejects.toThrow(/^host key of 127\.0\.0\.1 changed \(pinned SHA256:A+, got SHA256:/);
    saved['127.0.0.1:2222'] = old;
  }, 120_000);
});
