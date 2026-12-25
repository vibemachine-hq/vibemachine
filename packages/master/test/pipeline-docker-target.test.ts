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

type Row = NonNullable<ReturnType<NonNullable<ConstructorParameters<typeof DockerTarget>[0]['integration']>>>;

/** `killAfterMs`: the fake node kills the step then and reports it timed out (like a node at the step's timeout). */
function harness(offered: string[] = [hostKey()], integrations: Record<string, Row> = {}, killAfterMs = 0) {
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
            // HOME and cwd in the test's temp dir (VM-1327): the prelude's credentials dir goes to HOME, else $PWD; a
            // step killed at its timeout skips the EXIT trap, and in the repo root the dir got committed.
            {
              env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, ...env },
              cwd: dir,
              timeout: killAfterMs,
              killSignal: 'SIGKILL',
            },
            (err, stdout, stderr) =>
              resolve({
                exit_code: err ? ((err as { code?: number }).code ?? 1) : 0,
                output: stdout + stderr,
                truncated: false,
                timed_out: Boolean(err && (err as { killed?: boolean }).killed),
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
    integration: (ref) => integrations[ref],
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
    // A new run has no previous images.
    const later = stepContext(step(TLS, 'echo "prev=${VIBEM_PREVIOUS_IMAGE_WEB:-none}"'), {
      secrets: tlsSecrets,
      run: { id: '01JRUNOTHER000000000000000', project_id: h.project.id },
    });
    await h.target.run(later);
    expect(later.logged()).toContain('prev=none');
  });

  it('a step killed at its timeout still hands the images it may have replaced to the rollback (VM-1286)', async () => {
    const h = harness(undefined, {}, 1000);
    const ctx = (s: PipelineStep) => stepContext(s, { secrets: tlsSecrets, run: { project_id: h.project.id } });
    // The deploy replaces web, then hangs (compose up waiting for a health check) until the node kills it.
    const deploy = ctx(step(TLS, 'docker deploy web app:v2; exec sleep 3'));
    await expect(h.target.run(deploy)).rejects.toThrow(/timed out/);
    expect(readFileSync(state, 'utf8')).toContain('web=app:v2');
    expect(deploy.logged()).toContain('the images they had before are kept for a rollback');
    expect(deploy.logged()).not.toContain('images_before='); // the record line stays out of the log
    const rollback = ctx(step(TLS, 'echo "back to $VIBEM_PREVIOUS_IMAGE_WEB ($VIBEM_REPLACED_IMAGES)"', 'restore'));
    expect((await h.target.run(rollback)).exit_code).toBe(0);
    expect(rollback.logged()).toContain('back to app:v1 (web=app:v1 db=postgres:16)');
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
    // A missing integration is the pipeline service's message at save (it names the field).
    expect(h.target.validate(step({ integration: 'box' }, 'x'), p)).toEqual([]);
    expect(dockerEndpoint('ssh://deploy@[2001:db8::1]:2200')).toMatchObject({
      kind: 'ssh',
      host: '2001:db8::1',
      port: 2200,
      dockerHost: 'ssh://deploy@[2001:db8::1]:2200',
    });
    expect(dockerEndpoint('tcp://docker.example.com')).toMatchObject({ kind: 'tls', port: 2376 });
  });

  it('a Docker-host integration (VM-1157): TLS from its docker_host, key and extra ca/cert; SSH with its key, pinned on the step', async () => {
    const tlsRow: Row = {
      provider: 'docker',
      url: null,
      settings: { docker_host: 'tcp://192.0.2.21:2376' },
      secret: 'I_KEY',
      extra: { ca: 'I_CA', cert: 'I_CERT' },
      enabled: true,
    };
    const key = hostKey();
    const sshRow: Row = {
      provider: 'docker',
      url: null,
      settings: { docker_host: 'ssh://deploy@192.0.2.31' },
      secret: 'I_SSH',
      extra: {},
      enabled: true,
    };
    const h = harness([key], { dock: tlsRow, box: sshRow });
    const run = { project_id: h.project.id };
    const tls = stepContext(step({ integration: 'dock' }, 'docker ps'), {
      secrets: { I_CA: 'int-ca', I_CERT: 'int-cert', I_KEY: 'int-key' },
      run,
    });
    expect((await h.target.run(tls)).exit_code).toBe(0);
    let log = readFileSync(seen, 'utf8');
    expect(log).toContain('DOCKER_HOST=tcp://192.0.2.21:2376 DOCKER_TLS_VERIFY=1');
    expect(log).toContain('int-ca\nint-cert\nint-key');
    expect(tls.logged()).toContain('docker engine tcp://192.0.2.21:2376 (integration dock)');
    expect(tls.asked.sort()).toEqual(['I_CA', 'I_CERT', 'I_KEY']);
    expect(JSON.stringify(h.sent)).not.toContain('int-key');

    const ssh = stepContext(step({ integration: 'box' }, 'docker ps'), {
      secrets: { I_SSH: 'fake key material' },
      run,
    });
    expect((await h.target.run(ssh)).exit_code).toBe(0);
    log = readFileSync(seen, 'utf8');
    expect(log).toContain('DOCKER_HOST=ssh://deploy@192.0.2.31');
    expect(h.saved['192.0.2.31:22']).toEqual({ fingerprint: keyFingerprint(key.split(' ')[1]!), key });
    // The dry-run compares the pin from the integration's url.
    const plan = await h.target.dryRun(step({ integration: 'box' }, 'x'), {
      id: 'P1',
      project_id: h.project.id,
      name: 'x',
    });
    expect(plan[0]).toMatchObject({ check: 'host key', status: 'ok' });
  });

  it('a Docker-host integration that cannot serve the step is refused with why', async () => {
    const base: Row = {
      provider: 'docker',
      url: null,
      settings: { docker_host: 'tcp://192.0.2.21:2376' },
      secret: 'K',
      extra: {},
      enabled: true,
    };
    const h = harness([hostKey()], {
      notls: base,
      other: { ...base, provider: 'portainer' },
      off: { ...base, extra: { ca: 'C', cert: 'D' }, enabled: false },
      empty: { ...base, settings: {}, secret: null },
      sshbad: { ...base, settings: { docker_host: 'ssh://192.0.2.9' } },
    });
    const p = { id: null, project_id: h.project.id, name: 'x' };
    const v = (ref: string, extra: Record<string, unknown> = {}) =>
      h.target.validate(step({ integration: ref, ...extra }, 'x'), p);
    expect(v('notls')).toEqual([
      'integration notls: tcp:// needs TLS: the CA and client certificate as auth.extra.ca and auth.extra.cert, ' +
        'the client key as auth.secret; plain tcp is refused',
    ]);
    expect(v('other')).toEqual(['integration: other is a portainer integration, not docker']);
    expect(v('off')).toEqual(['integration: off is disabled']);
    expect(v('empty')).toEqual([
      'integration: empty has no settings.docker_host (tcp://host:2376 or ssh://user@host)',
      'integration: empty has no key (auth.secret)',
    ]);
    expect(v('sshbad')).toEqual(['url: ssh:// needs a user (ssh://deploy@host) (integration sshbad)']);
    expect(v('notls', { url: 'tcp://h:2376' })[0]).toBe(
      'integration: give either an integration or url and secrets, not both',
    );
    // At run time a missing (or not allowed) integration fails the step with that.
    await expect(
      h.target.run(stepContext(step({ integration: 'gone' }, 'x'), { run: { project_id: h.project.id } })),
    ).rejects.toThrow('docker: integration gone not found (or not allowed here)');
  });
});

describe('DockerTarget dry-run login (VM-2192)', () => {
  /** A fake ssh: answers `docker version` like the host named in `user@host` would. */
  function fakeSsh(): string {
    const bin = join(dir, 'fake-ssh');
    writeFileSync(
      bin,
      `#!/bin/sh
printf '%s\\n' "$@" > '${join(dir, 'ssh-args')}'
prev=""; who=""
for a; do who="$prev"; prev="$a"; done
case "$who" in
  *@refused) echo "deploy@refused: Permission denied (publickey)." >&2; exit 255;;
  *@nodocker) echo "sh: 1: docker: not found" >&2; exit 127;;
  *@nosock) echo "permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock" >&2; exit 1;;
  *@unreachable) echo "ssh: connect to host unreachable port 22: Connection refused" >&2; exit 255;;
esac
echo 27.3.1
`,
    );
    chmodSync(bin, 0o755);
    return bin;
  }
  const pipeline = { id: 'P1', project_id: null, name: 'x' };
  const signal = () => new AbortController().signal;
  const secrets: Record<string, string> = { SSH_KEY: 'fake key material', ...tlsSecrets }; // secret-scan: allow (fake)
  const read = (name: string) => {
    if (!(name in secrets)) throw new Error(`secret ${name} not found`);
    return secrets[name]!;
  };
  const target = (tlsVersion?: ConstructorParameters<typeof DockerTarget>[0]['tlsVersion']) =>
    new DockerTarget({
      node: { runOnNode: () => Promise.reject(new Error('the dry-run runs nothing')) },
      pins: { get: () => null, pin: () => undefined },
      keyscan: () => Promise.resolve([hostKey()]),
      sshBin: fakeSsh(),
      ...(tlsVersion ? { tlsVersion } : {}),
    });
  const ssh = (host: string) => step({ url: `ssh://deploy@${host}`, key_secret: 'SSH_KEY' }, 'x');

  it('ssh://: logs in and asks only the version; refused, no docker, no socket access and unreachable', async () => {
    const ok = await target().dryRun(ssh('box'), pipeline, signal(), read);
    expect(ok[0]).toMatchObject({ check: 'host key', status: 'ok' });
    expect(ok[1]).toEqual({ check: 'login', status: 'ok', detail: 'logged in as deploy@box; Docker engine 27.3.1' });
    const args = readFileSync(join(dir, 'ssh-args'), 'utf8').trim().split('\n');
    expect(args.slice(-3)).toEqual(['--', 'deploy@box', "docker version --format '{{.Server.Version}}'"]);

    const refused = await target().dryRun(ssh('refused'), pipeline, signal(), read);
    expect(refused[1]).toMatchObject({ check: 'login', status: 'error' });
    expect(refused[1]!.detail).toContain('refused refused the login of deploy with key SSH_KEY');
    expect(refused[1]!.detail).toContain('Fix: add the key');

    const noDocker = await target().dryRun(ssh('nodocker'), pipeline, signal(), read);
    expect(noDocker[1]).toMatchObject({ status: 'error', detail: expect.stringContaining('no docker CLI') });
    const noSock = await target().dryRun(ssh('nosock'), pipeline, signal(), read);
    expect(noSock[1]).toMatchObject({ status: 'error', detail: expect.stringContaining('the docker group') });
    const away = await target().dryRun(ssh('unreachable'), pipeline, signal(), read);
    expect(away[1]).toMatchObject({ status: 'warn', detail: expect.stringContaining('the master cannot reach') });

    const missing = await target().dryRun(
      step({ url: 'ssh://deploy@box', key_secret: 'NOPE' }, 'x'),
      pipeline,
      signal(),
      read,
    );
    expect(missing[1]).toEqual({ check: 'login', status: 'error', detail: 'secret NOPE not found' });
    const external = await target().dryRun(ssh('box'), pipeline, signal(), () => null);
    expect(external[1]).toMatchObject({ status: 'warn', detail: expect.stringContaining('external ref') });
    // Without a secret reader only the host key is checked.
    expect(await target().dryRun(ssh('box'), pipeline, signal())).toHaveLength(1);
  });

  it('tcp://: GET /version with the client certificate; refused and unreachable', async () => {
    const calls: unknown[] = [];
    const ok = await target((host, port, creds) => {
      calls.push({ host, port, creds });
      return Promise.resolve({ version: '27.3.1 (API 1.47)' });
    }).dryRun(step(TLS, 'x'), pipeline, signal(), read);
    expect(ok).toEqual([
      {
        check: 'login',
        status: 'ok',
        detail: 'tcp://192.0.2.20:2376 accepts the client certificate; Docker engine 27.3.1 (API 1.47)',
      },
    ]);
    expect(calls).toEqual([
      { host: '192.0.2.20', port: 2376, creds: { ca: 'ca-pem-text', cert: 'cert-pem-text', key: 'key-pem-text' } },
    ]);
    const refused = await target(() =>
      Promise.resolve({ kind: 'refused' as const, message: 'certificate signed by unknown authority' }),
    ).dryRun(step(TLS, 'x'), pipeline, signal(), read);
    expect(refused[0]).toMatchObject({ status: 'error', detail: expect.stringContaining('Fix: check ca_secret') });
    const away = await target(() =>
      Promise.resolve({ kind: 'unreachable' as const, message: 'connect ECONNREFUSED' }),
    ).dryRun(step(TLS, 'x'), pipeline, signal(), read);
    expect(away[0]).toMatchObject({ status: 'warn', detail: expect.stringContaining('the step connects from a node') });
    const external = await target().dryRun(step(TLS, 'x'), pipeline, signal(), () => null);
    expect(external[0]).toMatchObject({ status: 'warn', detail: expect.stringContaining('external ref') });
  });
});
