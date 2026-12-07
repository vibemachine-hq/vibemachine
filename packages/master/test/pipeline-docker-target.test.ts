/**
 * The docker pipeline target (task VM-849) on the real NodeScripts and NodeTarget with a fake node (its
 * `script.run` runs the command here with the session env) and a fake `docker` CLI (container state in a file:
 * `docker ps` lists it, `docker deploy <name> <image>` sets one). Covers TLS files and DOCKER_HOST, the ssh wrapper
 * with the pinned key, a changed host key, the replaced images as outputs and as VIBEM_PREVIOUS_IMAGE_* for a
 * rollback step after a failed deploy, and save-time checks. The real engines: test/pipeline-docker.it.test.ts.
 */
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Node, NodeScriptRunMessage, PipelineStep } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeScripts } from '../src/pipelines/node-scripts.js';
import type { MasterDatabase } from '../src/db/index.js';
import { keyFingerprint } from '../src/git/ssh.js';
import { DockerTarget, dockerEndpoint } from '../src/pipelines/targets/docker.js';
import { NodeTarget } from '../src/pipelines/targets/node.js';
import type { HostKeyPin, SshHostKeyPins } from '../src/pipelines/targets/ssh.js';
import { memoryDb } from './db.js';
import { stepContext } from './pipeline-step-context.js';

let db: MasterDatabase;
let dir: string;
let state: string;
let seen: string;
beforeEach(() => {
  db = memoryDb();
  dir = mkdtempSync(join(tmpdir(), 'vibem-docker-target-'));
  state = join(dir, 'state');
  seen = join(dir, 'seen');
  writeFileSync(state, 'web=app:v1\ndb=postgres:16\n');
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const hostKey = () =>
  `ssh-ed25519 ${generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64')}`;

function fakeDocker(): string {
  const bin = mkdtempSync(join(dir, 'bin-'));
  const docker = join(bin, 'docker');
  writeFileSync(
    docker,
    `#!/bin/sh
{
  echo "DOCKER_HOST=$DOCKER_HOST DOCKER_TLS_VERIFY=$DOCKER_TLS_VERIFY"
  [ -n "$DOCKER_CERT_PATH" ] && cat "$DOCKER_CERT_PATH/ca.pem" "$DOCKER_CERT_PATH/cert.pem" "$DOCKER_CERT_PATH/key.pem"
  case "$DOCKER_HOST" in ssh://*) cat "$(command -v ssh)";; esac
  env | grep '^VIBEM_DOCKER_' || true
} >> '${seen}'
case "$1" in
  ps) cat '${state}';;
  deploy) grep -v "^$2=" '${state}' > '${state}.n'; echo "$2=$3" >> '${state}.n'; mv '${state}.n' '${state}';;
  *) echo "fake docker: $*";;
esac
`,
  );
  chmodSync(docker, 0o755);
  return bin;
}

function harness(offered: string[] = [hostKey()]) {
  const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  db.repos.repos.create({
    provider_access: true,
    project_id: project.id,
    name: 'app',
    role: 'workspace',
    remote: 'http://git:3000/vibem/shop-app.git',
  } as never);
  const bin = fakeDocker();
  const sent: NodeScriptRunMessage['script'][] = [];
  const scripts: NodeScripts = new NodeScripts({
    repos: db.repos,
    nodes: {
      connectedNodes: () => [{ id: 'N1', name: 'pi', status: 'ready' } as Node],
      protocolOf: () => 40,
      runScript: (_nodeId, script) => {
        sent.push(script);
        const env = scripts.sessionEnv(script.id);
        return new Promise((resolve) => {
          execFile(
            'sh',
            ['-c', script.command],
            { env: { PATH: `${bin}:${process.env.PATH}`, ...env } },
            (err, stdout, stderr) =>
              resolve({
                exit_code: err ? ((err as { code?: number }).code ?? 1) : 0,
                output: stdout + stderr,
                truncated: false,
                timed_out: false,
                oom: false,
                duration_ms: 5,
                commits: { app: 'abcdef1234' },
              }),
          );
        });
      },
    },
  });
  const saved: Record<string, HostKeyPin> = {};
  const pins: SshHostKeyPins = {
    get: (_id, host, port) => saved[`${host}:${port}`] ?? null,
    pin: (_id, host, port, fingerprint, key) => void (saved[`${host}:${port}`] = { fingerprint, key }),
  };
  const keys = { offered, scans: 0 };
  const node = new NodeTarget({ scripts });
  const target = new DockerTarget({
    node,
    pins,
    keyscan: () => {
      keys.scans++;
      return Promise.resolve(keys.offered);
    },
  });
  return { project, target, sent, saved, keys };
}

const step = (docker: Record<string, unknown>, run: string, name = 'deploy'): PipelineStep =>
  ({ name, target: { docker }, run }) as PipelineStep;
const TLS = { url: 'tcp://192.0.2.20:2376', ca_secret: 'CA', cert_secret: 'CERT', key_secret: 'KEY' };
const tlsSecrets = { CA: 'ca-pem-text', CERT: 'cert-pem-text', KEY: 'key-pem-text' };

describe('DockerTarget', () => {
  it('TLS: certs as files, DOCKER_HOST, the tools; replaced images reach a rollback step after a failed deploy', async () => {
    const h = harness();
    const ctx = (s: PipelineStep) => stepContext(s, { secrets: tlsSecrets, run: { project_id: h.project.id } });
    const deploy = ctx(step(TLS, 'docker deploy web app:v2; docker deploy cache redis:7; exit 1'));
    const res = await h.target.run(deploy);
    expect(res.exit_code).toBe(1);
    expect(res.output).toContain('previous_image_web=app:v1\n');
    expect(res.output).toContain('replaced_images=web=app:v1\n');
    expect(h.sent[0]).toMatchObject({ tools: true, repos: [expect.objectContaining({ name: 'app' })] });
    expect(JSON.stringify(h.sent[0])).not.toContain('key-pem-text');
    const log = readFileSync(seen, 'utf8');
    expect(log).toContain('DOCKER_HOST=tcp://192.0.2.20:2376 DOCKER_TLS_VERIFY=1');
    expect(log).toContain('ca-pem-text\ncert-pem-text\nkey-pem-text');
    // The credentials are unset before the command runs.
    expect(log).not.toContain('VIBEM_DOCKER_TLS');
    expect(deploy.logged()).toContain('replaced web=app:v1');

    const rollback = ctx(
      step(
        TLS,
        'echo "back to $VIBEM_PREVIOUS_IMAGE_WEB ($VIBEM_REPLACED_IMAGES)"; docker deploy web "$VIBEM_PREVIOUS_IMAGE_WEB"',
        'restore',
      ),
    );
    expect((await h.target.run(rollback)).exit_code).toBe(0);
    expect(rollback.logged()).toContain('back to app:v1 (web=app:v1)');
    expect(readFileSync(state, 'utf8')).toContain('web=app:v1');
    // A new run (after cleanup) has no previous images.
    await h.target.cleanup(deploy.run.id);
    const later = ctx(step(TLS, 'echo "prev=${VIBEM_PREVIOUS_IMAGE_WEB:-none}"'));
    await h.target.run(later);
    expect(later.logged()).toContain('prev=none');
  });

  it('SSH: the ssh wrapper trusts only the pinned key; a changed key fails before the node is asked', async () => {
    const key = hostKey();
    const h = harness([key]);
    const s = step({ url: 'ssh://deploy@192.0.2.30:2222', key_secret: 'SSH_KEY' }, 'docker ps');
    const ctx = stepContext(s, { secrets: { SSH_KEY: 'fake key material' }, run: { project_id: h.project.id } });
    expect((await h.target.run(ctx)).exit_code).toBe(0);
    expect(h.saved['192.0.2.30:2222']).toEqual({ fingerprint: keyFingerprint(key.split(' ')[1]!), key });
    const log = readFileSync(seen, 'utf8');
    expect(log).toContain('DOCKER_HOST=ssh://deploy@192.0.2.30:2222');
    expect(log).toMatch(
      /exec "\/[^"]*ssh" -F \/dev\/null -i "[^"]+\/id" .*-o StrictHostKeyChecking=yes -o UserKnownHostsFile="[^"]+\/known_hosts"/,
    );

    // The pin holds the key itself: the next run sends it without a key exchange (VM-1203).
    const scans = h.keys.scans;
    const later = { id: '01JRUN0000000000000000000B', project_id: h.project.id };
    await h.target.run(stepContext(s, { secrets: { SSH_KEY: 'k' }, run: later }));
    expect(h.keys.scans).toBe(scans);

    // A fingerprint pin without the key: one key exchange, and a different key fails before the node is asked.
    h.saved['192.0.2.30:2222'] = { fingerprint: keyFingerprint(key.split(' ')[1]!), key: null };
    h.keys.offered = [hostKey()];
    const sent = h.sent.length;
    await expect(
      h.target.run(
        stepContext(s, {
          secrets: { SSH_KEY: 'k' },
          run: { id: '01JRUN0000000000000000000C', project_id: h.project.id },
        }),
      ),
    ).rejects.toThrow(/^host key of 192\.0\.2\.30 changed \(pinned SHA256:/);
    expect(h.sent.length).toBe(sent);
  });

  it('save-time checks and endpoints', () => {
    const h = harness();
    const p = { id: null, project_id: 'P', name: 'x' };
    expect(h.target.validate(step({ url: 'tcp://h:2375' }, 'x'), p)).toHaveLength(3);
    expect(h.target.validate(step({ url: 'ssh://h' }, 'x'), p)).toEqual([
      'url: ssh:// needs a user (ssh://deploy@host)',
    ]);
    expect(h.target.validate(step(TLS, 'x'), { ...p, project_id: null })[0]).toContain('needs a project');
    expect(h.target.validate(step({ integration: 'box' }, 'x'), p)[0]).toContain('VM-1157');
    expect(dockerEndpoint('ssh://deploy@[2001:db8::1]:2200')).toMatchObject({
      kind: 'ssh',
      host: '2001:db8::1',
      port: 2200,
      dockerHost: 'ssh://deploy@[2001:db8::1]:2200',
    });
    expect(dockerEndpoint('tcp://docker.example.com')).toMatchObject({ kind: 'tls', port: 2376 });
  });
});
