// The SSH deploy key never leaves the master (task VM-963, VM-954 phase 4): a real master with its in-process node runs
// a session of a project with an SSH repo. Every message the master sends the node (run.start, the secrets answers of
// the run and of a salvage) is grepped for the key, the pinned host keys and their env names; the node gets its own
// git proxy token instead, which pushes the session branch through the proxy (agent permissions do not bind it, the push
// rules do). The run's post-run merge of the SSH repo runs on the master, never as a node `git.merge` (no such frame).
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodeDataDir, type SshCredentials } from '@vibem/node';
import type { Run } from '@vibem/shared';
import { FakeRuntime } from '@vibem/shared/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { loadEnv } from '../src/env.js';
import { deployKeySecret } from '../src/git/ssh.js';
import { createLogger } from '../src/logger.js';
import { startLocalNode } from '../src/nodes/local.js';
import { Redactor } from '../src/redact.js';
import { SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';
import { neutralProbe } from './neutral-probe.js';
import { listenOnTestPort } from './ports.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

// The run and the master-side merge (a git fetch that fails on the .invalid host) take ~1 s alone and ~8 s next to a
// busy CPU; a full gate with every worker busy needs more (VM-1098).
async function until(cond: () => boolean, ms = 45_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const SSH_REMOTE = 'git@ssh.example.invalid:acme/gh.git';
const PINNED = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPinnedHostKeyPinnedHostKeyPinnedHostKe';

describe('SSH deploy key stays on the master (VM-963)', () => {
  it('no node message carries the key; the node token pushes through the proxy; merges and salvage need no key on the node', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'vibem-ssh-master-only-'));
    const dataDir = new NodeDataDir(join(tmp, 'node'), { homes: [join(tmp, 'home')] });
    await dataDir.init();
    await mkdir(join(dataDir.path('accounts'), 'codex-pi', 'codex'), { recursive: true });
    await writeFile(join(dataDir.path('accounts'), 'codex-pi', 'codex', 'auth.json'), '{}');
    const db = memoryDb();
    const tokens = new TokenService({ repos: db.repos });
    const owner = tokens.create({ scope: 'owner' }).secret;
    const redactor = new Redactor();
    const vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 7), redactor });
    const app = await buildApp({
      vault,
      redactor,
      env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: join(tmp, 'master') }),
      logger: createLogger({ level: 'silent', redactor }),
      db,
      tokens,
    });
    const port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
    cleanups.push(async () => {
      await app.close();
      db.close();
      await rm(tmp, { recursive: true, force: true });
    });
    // Every message the master sends a node.
    const frames: string[] = [];
    const nodes = app.nodes as unknown as { send(socket: unknown, msg: unknown): void };
    const send = nodes.send.bind(nodes);
    nodes.send = (socket, msg) => {
      frames.push(JSON.stringify(msg));
      send(socket, msg);
    };

    const url = `http://127.0.0.1:${port}`;
    const runtime = new FakeRuntime();
    const prepared: { ssh: SshCredentials | undefined }[] = [];
    const pushes: { repo: string; ssh: SshCredentials | undefined }[] = [];
    const local = startLocalNode({
      probe: neutralProbe,
      nodes: app.nodes!,
      url,
      name: 'pi',
      dataDir,
      env: {},
      spoolDir: join(tmp, 'spool'),
      runtime,
      workspace: {
        prepare: (input) => {
          prepared.push({ ssh: input.ssh });
          return Promise.resolve({
            sessionId: input.sessionId,
            dir: `/work/${input.sessionId}`,
            metaDir: `/meta/${input.sessionId}`,
            mounts: [],
            user: '1000:1000',
            repos: [
              {
                name: 'gh',
                role: 'code',
                dir: `/work/${input.sessionId}/gh`,
                branch: input.branch,
                base: 'a'.repeat(40),
                readonly: false,
                pushAllowed: false,
              },
            ],
            env: {},
          });
        },
        commits: (_slug, _id, repo) =>
          Promise.resolve(repo.name === 'gh' ? [{ sha: 'b'.repeat(40), message: 'feat: over ssh' }] : []),
        push: (_slug, _id, repo, _branch, _creds, ssh) => {
          pushes.push({ repo: repo.name, ssh });
          return Promise.resolve();
        },
      },
      diskUsage: () =>
        Promise.resolve({
          measured_at: new Date().toISOString(),
          images_mb: 0,
          caches_mb: 0,
          workspaces_mb: 0,
          total_mb: 0,
          runs: {},
        }),
      inventory: () =>
        Promise.resolve({
          collected_at: new Date().toISOString(),
          containers: [],
          images: [],
          volumes: [],
          networks: [],
          truncated: false,
          error: null,
        }),
      dockerActions: () => Promise.resolve({ ok: false, error: { code: 'unsupported', message: 'test' } }) as never,
      imageInfo: () => Promise.reject(new Error('no docker in this test')),
      toolRegistry: { latest: () => Promise.resolve('0.172.0') },
      toolInstaller: {
        async install(pkg, version, dir, o) {
          await mkdir(join(dir, 'bin'), { recursive: true });
          await writeFile(join(dir, 'bin', o?.bin ?? pkg.split('/').pop()!), '#!/bin/sh\n');
          await writeFile(join(dir, 'bin', 'VERSION'), `codex-cli ${version}`);
        },
        smoke: () => Promise.resolve('codex-cli 0.172.0'),
      },
      initialBackoffMs: 20,
    });
    cleanups.push(() => local.stop());
    await until(() => local.agent.state === 'connected');
    await until(() => db.repos.nodes.get(local.node.id)?.last_heartbeat !== null);
    const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
    db.repos.projects.update(project.id, {
      config_overrides: { modes: { dev: { provider: 'codex', model: 'gpt-6-luna', effort: 'low' } } },
    } as never);
    const acc = db.repos.accounts.create({ provider: 'codex', name: 'codex-pi', kind: 'subscription' });
    db.repos.accounts.update(acc.id, { nodes: [local.node.id] });
    const call = async <T = Run>(method: string, path: string, body?: object) => {
      const res = await fetch(`${url}/api/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${owner}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: (await res.json()) as T };
    };
    // The project's SSH repo with its deploy key and a pinned host key.
    const added = await call('POST', `/projects/${project.id}/repos`, {
      name: 'gh',
      remote: SSH_REMOTE,
      path: 'gh',
    });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    const key = await call<{ public_key: string }>('GET', `/projects/${project.id}/deploy-key`);
    expect(key.status).toBe(200);
    db.repos.knownHosts.pin('ssh.example.invalid', [PINNED]);
    const privateKey = vault.reveal(deployKeySecret(project.id));
    expect(privateKey).toMatch(/PRIVATE KEY/);
    const keyBody = privateKey!.split('\n').find((l) => l.length > 40)!;

    runtime.script({ output: [], exitCode: 0 });
    const started = await call('POST', '/projects/demo/runs', { mode: 'dev' });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const id = started.body.id;
    await until(() => !['queued', 'starting', 'running'].includes(db.repos.runs.get(id)!.status));
    expect(db.repos.runs.get(id)?.status, db.repos.runs.get(id)?.reason ?? '').toBe('succeeded');
    expect(db.repos.runs.get(id)?.branches).toEqual({ gh: `vibem/run-${id}` });

    // The node got a proxy token for its own git, nothing of the deploy key.
    const ssh = prepared[0]!.ssh;
    expect(ssh?.token).toMatch(/^vgn_/);
    expect(ssh?.url).toBe(`${url}/git-proxy`);
    expect(pushes).toEqual([{ repo: 'gh', ssh }]);
    // The post-run merge of the SSH repo ran on the master (its ssh cannot resolve the test host), never on the node.
    await until(() => db.repos.events.list({ type: 'run.merge_failed', run_id: id }).length > 0);
    const [failed] = db.repos.events.list({ type: 'run.merge_failed', run_id: id });
    expect(JSON.stringify(failed?.data)).toMatch(/git fetch failed/);

    // The node token: the proxy takes it for the session branch (it gets to the SSH bridge: an upstream error, not an
    // auth refusal), but it never reaches a container.
    const auth = `Basic ${Buffer.from(`vibem-node:${ssh!.token}`).toString('base64')}`;
    const refs = await fetch(`${url}/git-proxy/gh.git/info/refs?service=git-receive-pack`, {
      headers: { authorization: auth },
    });
    expect(refs.status).toBe(502);
    for (const s of runtime.started) expect(JSON.stringify([s.env, s.secretEnv ?? {}])).not.toContain(ssh!.token);

    // A salvage of a lost run of this node (task VM-155): its secrets carry the node token, not the key.
    const lost = db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'codex',
      model: 'm',
      effort: 'low',
      status: 'lost',
    } as never);
    db.repos.runs.update(lost.id, { node_id: local.node.id, ended_at: new Date().toISOString() } as never);
    const salvage = await local.agent.requestSecrets(lost.id);
    expect(salvage.VIBEM_GIT_NODE_PROXY_TOKEN).toMatch(/^vgn_/);
    expect(salvage.VIBEM_GIT_NODE_PROXY).toBe('/git-proxy');

    // Not one message to the node carried the key, the host keys or their env names.
    const all = frames.join('\n');
    expect(frames.some((f) => f.includes('"run.start"'))).toBe(true);
    expect(frames.some((f) => f.includes('vgn_'))).toBe(true);
    expect(all).not.toContain('VIBEM_GIT_SSH_KEY');
    expect(all).not.toContain('VIBEM_GIT_KNOWN_HOSTS');
    expect(all).not.toContain('PRIVATE KEY');
    expect(all).not.toContain(keyBody);
    expect(all).not.toContain('PinnedHostKey');
    expect(all).not.toContain('"git.merge"');
  }, 120_000);
});
