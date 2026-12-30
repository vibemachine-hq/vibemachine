// Node scripts (task 356, kept for pipelines by VM-991): `dispatch` runs `script.run` on a node with a read-only git
// token of the script principal and a read-proxy token, the node may fetch only that script's env while it runs, and
// both tokens are revoked at its end.
import { randomBytes } from 'node:crypto';
import type { Artifact, Node, NodeScriptRunMessage, ScriptRunResult } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitReadProxy } from '../src/git/read-proxy.js';
import type { MasterDatabase } from '../src/db/index.js';
import { NodeScripts } from '../src/pipelines/node-scripts.js';
import { SessionSecrets } from '../src/secrets/session.js';
import { SecretVault } from '../src/secrets/vault.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;

beforeEach(() => {
  db = memoryDb();
});
afterEach(() => db.close());

const node = (over: Partial<Node> = {}): Node => ({ id: 'N1', name: 'pi', status: 'ready', ...over }) as Node;
const ID = '01JJOB0000000000000000000B';
const ok: ScriptRunResult = {
  exit_code: 0,
  output: 'built\ndeployed',
  truncated: false,
  timed_out: false,
  oom: false,
  duration_ms: 4200,
};

function harness(opts: { nodes?: Node[]; proto?: number; readProxy?: GitReadProxy } = {}) {
  const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  db.repos.repos.create({
    provider_access: true,
    project_id: project.id,
    name: 'app',
    role: 'workspace',
    remote: 'http://git:3000/vibem/shop-app.git',
  });
  const sent: { nodeId: string; script: NodeScriptRunMessage['script'] }[] = [];
  const gitCalls: string[] = [];
  let hook = () => {};
  let during: ReturnType<NodeScripts['sessionTarget']> = null;
  let envDuring: Record<string, string> = {};
  const scripts: NodeScripts = new NodeScripts({
    repos: db.repos,
    git: {
      issue: (_projectId, slug, repos, tokenName) => {
        gitCalls.push(`issue ${slug} ${repos.map((r) => r.name).join(',')} ${tokenName}`);
        return Promise.resolve({ VIBEM_GIT_TOKEN: 'read-token', VIBEM_GIT_ORIGIN: 'http://git:3000' });
      },
      revoke: (slug, tokenName) => {
        gitCalls.push(`revoke ${slug} ${tokenName}`);
        return Promise.resolve();
      },
    },
    nodes: {
      connectedNodes: () => opts.nodes ?? [node()],
      protocolOf: () => opts.proto ?? 17,
      runScript: (nodeId, script) => {
        sent.push({ nodeId, script });
        hook();
        during = scripts.sessionTarget(script.id);
        envDuring = scripts.sessionEnv(script.id);
        return Promise.resolve(ok);
      },
    },
    ...(opts.readProxy ? { readProxy: opts.readProxy } : {}),
  });
  const logs: string[] = [];
  const ctx = { signal: new AbortController().signal, progress: () => undefined, log: (l: string) => logs.push(l) };
  const run = () =>
    scripts.dispatch(ctx, { id: ID, project_id: project.id, command: 'make deploy', timeout_s: 60, memory_mb: 512 });
  const whileRunning = (fn: () => void) => void (hook = fn);
  return {
    whileRunning,
    project,
    sent,
    logs,
    scripts,
    gitCalls,
    run,
    during: () => during,
    envDuring: () => envDuring,
  };
}

describe('NodeScripts.dispatch (task 356, VM-991)', () => {
  it('sends script.run with the repos and its own git token, revokes the token at the end', async () => {
    const h = harness();
    const { res, node: picked } = await h.run();
    expect(res.exit_code).toBe(0);
    expect(picked.id).toBe('N1');
    expect(h.sent[0]).toMatchObject({
      nodeId: 'N1',
      script: {
        id: ID,
        project_slug: 'shop',
        command: 'make deploy',
        branch: 'vibem/script-01jjob0000000000000000000b',
        timeout_s: 60,
        resources: { mem_limit_mb: 512, cpus: 1, pids: 512 },
        repos: [expect.objectContaining({ name: 'app', remote: 'http://git:3000/vibem/shop-app.git' })],
      },
    });
    expect(h.during()).toEqual({ id: ID, project_id: h.project.id, node_id: 'N1' });
    expect(h.envDuring()).toEqual({ VIBEM_GIT_TOKEN: 'read-token', VIBEM_GIT_ORIGIN: 'http://git:3000' });
    expect(h.scripts.sessionTarget(ID)).toBeNull();
    expect(h.gitCalls).toEqual([
      `issue shop app vibem-script-${ID.toLowerCase()}`,
      `revoke shop vibem-script-${ID.toLowerCase()}`,
    ]);
    expect(h.logs).toContain('$ make deploy');
  });

  it("a script gets a read-only proxy token for its project's repos while it runs (VM-971)", async () => {
    const readProxy = new GitReadProxy();
    const h = harness({ readProxy });
    await h.run();
    expect(h.envDuring()).toMatchObject({ VIBEM_GIT_TOKEN: 'read-token', VIBEM_GIT_READ_PROXY: '/git-proxy' });
    const token = h.envDuring().VIBEM_GIT_READ_TOKEN!;
    expect(token).toMatch(/^vgr_/);
    expect(readProxy.access(token)).toBeUndefined();
  });

  it('lets only its own node stream the files it was sent with, only while it runs (VM-3142)', async () => {
    const FILE = '01MB2J8Q13XYY2R5WF8PT0ECMZ';
    const h = harness({ proto: 52 });
    const seen: boolean[] = [];
    const may = (node: string, artifact: string) => h.scripts.mayFetch(node, ID, artifact);
    const log = () => undefined;
    const progress = () => undefined;
    const files = [{ env: 'VIBEM_BUILD_APP_FILE', name: 'a.apk', artifact_id: FILE, size: 1, sha256: 'b'.repeat(64) }];
    h.whileRunning(() => seen.push(may('N1', FILE), may('N2', FILE), may('N1', ID)));
    const params = { id: ID, project_id: h.project.id, command: 'x', timeout_s: 60, memory_mb: 512, files };
    await h.scripts.dispatch({ signal: new AbortController().signal, log, progress }, params);
    expect(seen).toEqual([true, false, false]);
    expect(may('N1', FILE)).toBe(false);
    expect(h.sent[0]!.script.files).toEqual(files);
  });

  it('takes one file from its own node, only while it runs and only when it leaves one (VM-3148)', async () => {
    const collect = { path: 'dist/*.zip', pipeline_run_id: 'P1', actor: 'pipeline:X' };
    const stored = { id: 'A1' } as Artifact;
    const params = { id: ID, command: 'x', timeout_s: 60, memory_mb: 512 };
    const ctx = { signal: new AbortController().signal, log: () => undefined, progress: () => undefined };
    const h = harness({ proto: 52 });
    const send = (nodeId: string, store = () => Promise.resolve(stored)) => h.scripts.collect(nodeId, ID, store);
    const run = (with_: object) => h.scripts.dispatch(ctx, { ...params, project_id: h.project.id, ...with_ });
    const taken: boolean[] = [];
    h.whileRunning(() => taken.push(...['N2', 'N1', 'N1'].map((n) => send(n) !== null)));
    expect((await run({ collect })).collected).toEqual({ artifact_id: 'A1' });
    expect(h.sent[0]!.script.collect).toEqual({ path: collect.path });
    expect((await run({})).collected).toBeUndefined();
    expect(taken).toEqual([false, true, false, false, false, false]);
    expect(send('N1')).toBeNull();

    h.whileRunning(() => void send('N1', () => Promise.reject(new Error('full')))?.catch(() => undefined));
    expect((await run({ collect })).collected).toEqual({ error: 'full' });
    h.whileRunning(() => undefined);
    expect((await run({ collect })).collected).toEqual({ error: 'node pi sent no file' });
  });

  it('needs a ready node of protocol 17', async () => {
    await expect(harness({ proto: 16 }).run()).rejects.toThrow('no connected node can run scripts');
    db.close();
    db = memoryDb();
    const cordoned = harness({ nodes: [node({ status: 'cordoned' } as never)] });
    expect(() => cordoned.scripts.pickNode()).toThrow('needs a ready node');
  });
});

describe('session secrets of a script (task 356)', () => {
  it('only the node the script runs on gets its env, only while it runs, without a run token', () => {
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
    const active = new Map([['S1', { id: 'S1', project_id: project.id, node_id: 'N1' }]]);
    const sessions = new SessionSecrets({
      repos: db.repos,
      vault,
      scripts: () => ({ sessionTarget: (id) => active.get(id) ?? null }),
      sources: [
        (r): Record<string, string> =>
          db.repos.runs.get(r.id) ? { VIBEM_TOKEN: 'run-token' } : { VIBEM_GIT_TOKEN: 'read' },
      ],
    });
    const secure = { secure: true };
    expect(sessions.forRun('N1', 'S1', secure)).toEqual({ VIBEM_GIT_TOKEN: 'read' });
    expect(() => sessions.forRun('N2', 'S1', secure)).toThrow('not assigned to this node');
    active.clear();
    expect(() => sessions.forRun('N1', 'S1', secure)).toThrow('not assigned to this node');
  });

  describe('no node connected yet after the master started (VM-2261)', () => {
    const start = (nodeReturnMs: number, over: { node?: string; signal?: AbortSignal } = {}) => {
      const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
      const connected: Node[] = [];
      const logs: string[] = [];
      let untimed = 0;
      const scripts = new NodeScripts({
        repos: db.repos,
        nodeReturnMs,
        nodes: { connectedNodes: () => connected, protocolOf: () => 17, runScript: () => Promise.resolve(ok) },
      });
      const result = scripts.dispatch(
        {
          signal: over.signal ?? new AbortController().signal,
          progress: () => undefined,
          log: (l) => logs.push(l),
          untimed: (wait) => {
            untimed++;
            return wait();
          },
        },
        {
          id: ID,
          project_id: project.id,
          command: 'true',
          timeout_s: 60,
          memory_mb: 512,
          ...(over.node ? { node: over.node } : {}),
        },
      );
      return { result, connected, logs, untimed: () => untimed };
    };

    it('waits for a node that is still away, outside the step timeout', async () => {
      const pi = db.repos.nodes.create({ name: 'pi', arch: 'arm64' });
      const h = start(60_000);
      h.connected.push(pi);
      expect((await h.result).node.id).toBe(pi.id);
      expect(h.untimed()).toBe(1);
      expect(h.logs.join('\n')).toContain('waiting for a node to reconnect');
    });

    it('fails at once when no node could come back: none, only a cordoned one, or not the named one', async () => {
      await expect(start(60_000).result).rejects.toThrow('no connected node can run');
      db.repos.projects.delete(db.repos.projects.list()[0]!.id);
      const pi = db.repos.nodes.create({ name: 'pi', arch: 'arm64' });
      db.repos.nodes.update(pi.id, { status: 'cordoned' });
      db.repos.nodes.create({ name: 'laptop', arch: 'amd64' });
      const h = start(60_000, { node: 'pi' });
      await expect(h.result).rejects.toThrow('node pi is not connected');
      expect(h.untimed()).toBe(0);
    });

    it('gives up when the time is over and when the run is cancelled', async () => {
      db.repos.nodes.create({ name: 'pi', arch: 'arm64' });
      await expect(start(300).result).rejects.toThrow('no connected node can run');
      db.repos.projects.delete(db.repos.projects.list()[0]!.id);
      const ac = new AbortController();
      const h = start(60_000, { signal: ac.signal });
      ac.abort('cancel');
      await expect(h.result).rejects.toThrow('the job was cancelled');
    });
  });
});
