// Node channel e2e (task 30, SPEC §3.3): join token → node token, hello/heartbeat over the real WS to a real master,
// visible in GET /nodes; master restart → the node reconnects; protocol mismatch → cordoned; join token single use.
import { VERSION } from '@vibem/shared';
import {
  managedLabels,
  NODE_UNREACHABLE_AFTER_MS,
  PROTOCOL_VERSION,
  RUN_STEP_PROTOCOL,
  type Node,
  type NodeInventory,
  type NodeInventoryView,
  type ProjectContainers,
} from '@vibem/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../master/src/app.js';
import { TokenService } from '../../master/src/auth/tokens.js';
import type { MasterDatabase } from '../../master/src/db/index.js';
import { loadEnv } from '../../master/src/env.js';
import { FakeGitProvider } from '../../master/src/git/index.js';
import { createLogger } from '../../master/src/logger.js';
import { Redactor } from '../../master/src/redact.js';
import { memoryDb } from '../../master/test/db.js';
import { freeTestPort, listenOnTestPort } from '../../master/test/ports.js';
import { NodeAgent, joinMaster, nodeHello, nodeMain, type AgentState } from '../src/index.js';

type App = Awaited<ReturnType<typeof buildApp>>;
/** Each test takes the next free port: fetch keeps idle connections to a closed master's port in its pool. */
let lastPort = 3100;
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function master(db: MasterDatabase, tokens: TokenService, port?: number): Promise<{ app: App; url: string }> {
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens,
    git: new FakeGitProvider(),
  });
  let p = port ?? (await freeTestPort(lastPort >= 3119 ? 3101 : lastPort + 1));
  // A restart must come back on the same port (the node reconnects to that URL), but while it was closed another
  // vitest worker may have taken the port for a short-lived server (gate flake EADDRINUSE 3103, test session 46):
  // wait for it to become free again instead of failing at once.
  const sameUntil = Date.now() + 15_000;
  for (;;) {
    try {
      await app.listen({ port: p, host: '127.0.0.1' });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err;
      if (port !== undefined) {
        if (Date.now() > sameUntil) throw err;
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }
      if (p >= 3119) throw err;
      p = await freeTestPort(p + 1);
    }
  }
  lastPort = p;
  return { app, url: `http://127.0.0.1:${p}` };
}

async function setup() {
  const db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  let m = await master(db, tokens);
  cleanups.push(async () => {
    await m.app.close();
    db.close();
  });
  const call = async <T>(method: string, path: string, body?: unknown, token: string | null = owner) => {
    const res = await fetch(`${m.url}/api/v1${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as T };
  };
  const restart = async () => {
    const port = Number(new URL(m.url).port);
    await m.app.close();
    m = await master(db, tokens, port);
  };
  return {
    db,
    tokens,
    owner,
    call,
    restart,
    get url() {
      return m.url;
    },
    get app() {
      return m.app;
    },
  };
}

async function until(cond: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('node join and channel (task 30)', () => {
  it('a renamed node keeps its id: the old name still finds it and a re-join under it re-registers it (VM-102)', async () => {
    const t = await setup();
    const join = async (name: string) =>
      joinMaster({
        master: t.url,
        joinToken: (await t.call<{ secret: string }>('POST', '/nodes/tokens', {})).body.secret,
        name,
        hello: nodeHello(),
      });
    const first = await join('pi-old');
    await join('pi-other');
    expect((await t.call('PATCH', '/nodes/pi-old', { name: 'pi-other' })).status).toBe(409);
    const renamed = await t.call<{ id: string; name: string }>('PATCH', '/nodes/pi-old', { name: 'pi-new' });
    expect(renamed.status).toBe(200);
    expect(renamed.body).toMatchObject({ id: first.node.id, name: 'pi-new' });
    expect(t.db.repos.events.list({ type: 'node.renamed' })[0]).toMatchObject({
      node_id: first.node.id,
      summary: 'node renamed pi-old → pi-new',
      data: { from: 'pi-old', name: 'pi-new' },
    });
    // The old name still addresses it (the CLI hints at the new one).
    expect((await t.call<{ id: string; name: string }>('GET', '/nodes/pi-old')).body).toMatchObject({
      id: first.node.id,
      name: 'pi-new',
    });
    // The machine's own config still says pi-old: re-joining re-registers the same node under its new name.
    const again = await join('pi-old');
    expect(again.node).toMatchObject({ id: first.node.id, name: 'pi-new' });
    expect(
      t.db.repos.nodes
        .list()
        .map((n) => n.name)
        .sort(),
    ).toEqual(['pi-new', 'pi-other']);
  });

  it('joins with a single-use join token, connects, heartbeats and reconnects after a master restart', async () => {
    const t = await setup();
    const jt = await t.call<{ secret: string; token: { scope: string; expires_at: string } }>('POST', '/nodes/tokens', {
      name: 'pi',
    });
    expect(jt.status).toBe(201);
    expect(jt.body.token.scope).toBe('join');
    expect(jt.body.token.expires_at).toBeTruthy();
    // The global controller creates one too, but only the owner sees the value: it goes to an owner inbox item (VM-437).
    const ctl = t.tokens.create({ scope: 'controller:global' }).secret;
    const sent = await t.call<Record<string, unknown>>('POST', '/nodes/tokens', { name: 'pi-ctl' }, ctl);
    expect(sent.status).toBe(201);
    expect(sent.body).toMatchObject({ name: 'pi-ctl', sent_to: 'owner_inbox' });
    expect(sent.body).not.toHaveProperty('secret');
    // A project controller still may not.
    const project = t.db.repos.projects.create({ slug: 'ctl-join', name: 'Ctl join' });
    const projectCtl = t.tokens.create({ scope: `controller:${project.id}` }).secret;
    expect((await t.call('POST', '/nodes/tokens', {}, projectCtl)).status).toBe(403);

    const joined = await joinMaster({
      master: t.url,
      joinToken: jt.body.secret,
      name: 'pi-1',
      hello: nodeHello({ arch: 'arm64' }),
    });
    expect(joined.node).toMatchObject({ name: 'pi-1', arch: 'arm64', status: 'ready', vibem_version: VERSION });
    expect(joined.heartbeat_interval_ms).toBe(10_000);
    // Single use.
    await expect(
      joinMaster({ master: t.url, joinToken: jt.body.secret, name: 'pi-2', hello: nodeHello() }),
    ).rejects.toMatchObject({ status: 401 });
    // The node token is not an API token for anything else.
    expect((await t.call('GET', '/projects', undefined, joined.token)).status).toBe(403);
    expect((await t.call('GET', '/nodes', undefined, null)).status).toBe(401);

    const states: AgentState[] = [];
    let beats = 0;
    const agent = new NodeAgent({
      master: t.url,
      token: joined.token,
      hello: () => nodeHello({ arch: 'arm64' }),
      heartbeat: () => {
        beats++;
        return { cpu: 12, load: [0.5, 0.4, 0.3], ram: { total_mb: 8000, free_mb: 5000 }, running_runs: [] };
      },
      initialBackoffMs: 50,
      maxBackoffMs: 200,
      onState: (s) => states.push(s),
    });
    cleanups.push(() => agent.stop());
    agent.start();
    await until(() => agent.state === 'connected' && beats > 0);
    expect(agent.nodeId).toBe(joined.node.id);
    await until(async () => (await t.call<Node>('GET', '/nodes/pi-1')).body.last_heartbeat?.cpu === 12);
    const shown = await t.call<Node>('GET', `/nodes/${joined.node.id}`);
    expect(shown.body.last_heartbeat).toMatchObject({ cpu: 12, ram: { total_mb: 8000, free_mb: 5000 } });
    expect(shown.body.last_heartbeat?.at).toBeTruthy();
    const listed = await t.call<{ items: Node[] }>('GET', '/nodes');
    expect(listed.body.items.map((n) => n.name)).toEqual(['pi-1']);
    // Heartbeats do not bump the concurrency version.
    const v = shown.body.version;
    expect((await t.call<Node>('GET', '/nodes/pi-1')).body.version).toBe(v);

    await t.restart();
    await until(() => agent.connections >= 2);
    expect(states).toContain('waiting');
    expect(agent.state).toBe('connected');
    expect(t.app.nodes?.connected(joined.node.id)).toBe(true);
  });

  it('reports the inventory after welcome; the master serves it per node and per project (task 180)', async () => {
    const t = await setup();
    const project = t.db.repos.projects.create({ slug: 'demo', name: 'Demo' });
    const other = t.db.repos.projects.create({ slug: 'other', name: 'Other' });
    const jt = await t.call<{ secret: string }>('POST', '/nodes/tokens', {});
    const joined = await joinMaster({ master: t.url, joinToken: jt.body.secret, name: 'pi-inv', hello: nodeHello() });
    expect((await t.call<NodeInventoryView>('GET', '/nodes/pi-inv/inventory')).body).toEqual({
      node_id: joined.node.id,
      node_name: 'pi-inv',
      received_at: null,
      inventory: null,
    });
    const labels = managedLabels({ kind: 'run', createdBy: 'automation', project: project.id, run: '01JRUN' });
    const container = (name: string, l: Record<string, string>, managed: boolean, projectId: string | null) => ({
      id: name,
      name,
      image: 'img',
      state: 'running',
      status: 'Up',
      created_at: '2026-11-25T10:00:00.000Z',
      ports: [],
      labels: l,
      managed,
      project_id: projectId,
      kind: managed ? 'run' : null,
      run_id: l['vibem.run'] ?? null,
    });
    const inventory: NodeInventory = {
      collected_at: '2026-11-25T12:00:00.000Z',
      containers: [container('vibem-run-01jrun', labels, true, project.id), container('postgres', {}, false, null)],
      images: [],
      volumes: [
        {
          name: 'vibem-cache-demo',
          driver: 'local',
          created_at: null,
          labels: { 'vibem.managed': 'true', 'vibem.project': project.id },
          managed: true,
          project_id: project.id,
          kind: null,
        },
      ],
      networks: [],
      truncated: false,
      error: null,
    };
    let reports = 0;
    const agent = new NodeAgent({
      master: t.url,
      token: joined.token,
      hello: () => nodeHello(),
      heartbeat: () => ({ cpu: 1 }),
      inventory: () => {
        reports++;
        return Promise.resolve(inventory);
      },
      inventoryIntervalMs: 60_000,
    });
    cleanups.push(() => agent.stop());
    agent.start();
    await until(
      async () => (await t.call<NodeInventoryView>('GET', '/nodes/pi-inv/inventory')).body.inventory !== null,
    );
    expect(reports).toBe(1);
    const view = (await t.call<NodeInventoryView>('GET', `/nodes/${joined.node.id}/inventory`)).body;
    // The master adds its own orphan flag (task 234) to every container.
    expect(view.inventory).toEqual({
      ...inventory,
      containers: inventory.containers.map((c) => ({ ...c, orphan: null })),
    });
    expect(view.received_at).toBeTruthy();

    const proj = await t.call<ProjectContainers>('GET', '/projects/demo/containers');
    expect(proj.status).toBe(200);
    expect(proj.body.containers.map((c) => [c.name, c.node_name])).toEqual([['vibem-run-01jrun', 'pi-inv']]);
    expect(proj.body.volumes.map((v) => v.name)).toEqual(['vibem-cache-demo']);
    expect((await t.call<ProjectContainers>('GET', '/projects/other/containers')).body.containers).toEqual([]);
    // Project controllers see their project only; node inventories are owner/global-controller only.
    const ctl = t.tokens.create({ scope: `controller:${project.id}` }).secret;
    expect((await t.call('GET', '/projects/demo/containers', undefined, ctl)).status).toBe(200);
    expect((await t.call('GET', `/projects/${other.id}/containers`, undefined, ctl)).status).toBe(403);
    expect((await t.call('GET', '/nodes/pi-inv/inventory', undefined, ctl)).status).toBe(403);
    expect((await t.call('GET', '/nodes/nope/inventory')).status).toBe(404);

    // A later report replaces the earlier one.
    await agent.reportInventory();
    await until(() => reports === 2);
  });

  it('marks silent nodes unreachable and back to ready on reconnect; re-joining replaces the node token', async () => {
    // Only Date is faked (and keeps running): the master's clock can jump past the unreachable limit (VM-744).
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    cleanups.push(() => void vi.useRealTimers());
    const t = await setup();
    const join = async (name: string) =>
      joinMaster({
        master: t.url,
        joinToken: (await t.call<{ secret: string }>('POST', '/nodes/tokens', {})).body.secret,
        name,
        hello: nodeHello(),
      });
    const first = await join('n1');
    // Just joined: not offline yet — the first hello takes a moment (VM-715).
    expect(t.app.nodes?.sweep()).toEqual([]);
    // Never connected and not seen past the limit: the sweep marks it unreachable.
    vi.setSystemTime(Date.now() + NODE_UNREACHABLE_AFTER_MS + 1000);
    expect(t.app.nodes?.sweep().map((n) => n.name)).toEqual(['n1']);
    expect((await t.call<Node>('GET', '/nodes/n1')).body.status).toBe('unreachable');
    const agent = new NodeAgent({ master: t.url, token: first.token, hello: () => nodeHello(), heartbeat: () => ({}) });
    cleanups.push(() => agent.stop());
    agent.start();
    await until(async () => (await t.call<Node>('GET', '/nodes/n1')).body.status === 'ready');
    agent.stop();

    const again = await join('n1');
    expect(again.node.id).toBe(first.node.id);
    expect((await t.call('GET', '/nodes', undefined, first.token)).status).toBe(401);
    expect((await t.call<{ items: Node[] }>('GET', '/nodes')).body.items).toHaveLength(1);
  });

  it('cordons a node with another protocol version and the agent stops reconnecting', async () => {
    const t = await setup();
    const jt = (await t.call<{ secret: string }>('POST', '/nodes/tokens', {})).body.secret;
    const joined = await joinMaster({ master: t.url, joinToken: jt, name: 'old', hello: nodeHello() });
    const agent = new NodeAgent({
      master: t.url,
      token: joined.token,
      hello: () => nodeHello({ proto: 99 }),
      heartbeat: () => ({}),
      initialBackoffMs: 20,
    });
    cleanups.push(() => agent.stop());
    agent.start();
    await until(() => agent.state === 'incompatible');
    expect((await t.call<Node>('GET', '/nodes/old')).body.status).toBe('cordoned');
  });

  it('keeps a node of the previous protocol (N-1) connected and ready (task 179)', async () => {
    const t = await setup();
    const jt = (await t.call<{ secret: string }>('POST', '/nodes/tokens', {})).body.secret;
    const joined = await joinMaster({ master: t.url, joinToken: jt, name: 'prev', hello: nodeHello() });
    let beats = 0;
    const agent = new NodeAgent({
      master: t.url,
      token: joined.token,
      hello: () => nodeHello({ proto: PROTOCOL_VERSION - 1 }),
      heartbeat: () => {
        beats++;
        return {};
      },
      initialBackoffMs: 20,
    });
    cleanups.push(() => agent.stop());
    agent.start();
    await until(() => agent.state === 'connected' && beats > 0);
    expect((await t.call<Node>('GET', '/nodes/prev')).body.status).toBe('ready');
  });

  it('run.step (task VM-54): stored in the run system log, redacted; withheld from a protocol 23 master', async () => {
    const t = await setup();
    expect((await t.call('POST', '/secrets', { name: 'GIT_PUSH_TOKEN', value: 'vault-secret-value-123' })).status).toBe(
      201,
    );
    const project = t.db.repos.projects.create({ slug: 'steps', name: 'Steps' });
    const connect = async (name: string, proto: number) => {
      const jt = (await t.call<{ secret: string }>('POST', '/nodes/tokens', {})).body.secret;
      const joined = await joinMaster({ master: t.url, joinToken: jt, name, hello: nodeHello() });
      const agent = new NodeAgent({
        master: t.url,
        token: joined.token,
        hello: () => nodeHello({ proto }),
        heartbeat: () => ({}),
        initialBackoffMs: 20,
      });
      cleanups.push(() => agent.stop());
      agent.start();
      await until(() => agent.state === 'connected');
      const run = t.db.repos.runs.create({
        project_id: project.id,
        node_id: joined.node.id,
        mode: 'dev',
        provider: 'claude',
        model: 'm',
        effort: 'low',
      } as never) as { id: string };
      return { agent, run };
    };
    const step = (runId: string) =>
      ({
        type: 'run.step',
        run_id: runId,
        step: 'workspace',
        state: 'failed',
        at: new Date().toISOString(),
        duration_ms: 1200,
        detail: 'workspace, lib on vibem/run-x',
        output: 'fatal: could not read from remote: token vault-secret-value-123 rejected',
      }) as const;
    const cur = await connect('steps-now', PROTOCOL_VERSION);
    cur.agent.reportRun(step(cur.run.id));
    type Log = {
      items: { step: string; state: string; source: string; output: string; hint: string | null }[];
      text?: string;
    };
    await until(async () => (await t.call<Log>('GET', `/runs/${cur.run.id}/log`)).body.items.length > 0);
    const log = (await t.call<Log>('GET', `/runs/${cur.run.id}/log?format=text`)).body;
    expect(log.items[0]).toMatchObject({ step: 'workspace', state: 'failed', source: 'node' });
    expect(log.items[0]!.output).not.toContain('vault-secret-value-123');
    expect(log.items[0]!.hint).toMatch(/repo remotes/);
    expect(log.text).toContain('workspace failed (1.2 s)');
    // A master that agreed on protocol 23 never gets the message (it would reject the unknown type).
    const old = await connect('steps-old', PROTOCOL_VERSION - 1);
    // This master (protocol 26) no longer accepts protocol 23: pretend the welcome agreed on it.
    (old.agent as unknown as { proto: number }).proto = RUN_STEP_PROTOCOL - 1;
    old.agent.reportRun(step(old.run.id));
    old.agent.reportRun({
      type: 'run.exit',
      run_id: old.run.id,
      outcome: 'failed',
      reason: 'x',
      exit_code: null,
      oom: false,
      killed: false,
      at: new Date().toISOString(),
    });
    await until(() => (t.db.repos.runs.get(old.run.id) as { status: string }).status === 'failed');
    expect((await t.call<Log>('GET', `/runs/${old.run.id}/log`)).body.items.map((e) => e.step)).toEqual(['end']);
    expect(old.agent.state).toBe('connected');
  });

  it('run.salvaged (VM-155, VM-528, VM-592): a lost run gets git-only secrets; the report raises an inbox item, notes the task and files a merge task', async () => {
    const t = await setup();
    const project = t.db.repos.projects.create({ slug: 'salv', name: 'Salvage' });
    t.db.repos.repos.create({
      project_id: project.id,
      name: 'workspace',
      role: 'workspace',
      remote: 'http://git.example.com/salv.git',
    } as never);
    const jt = (await t.call<{ secret: string }>('POST', '/nodes/tokens', {})).body.secret;
    const joined = await joinMaster({ master: t.url, joinToken: jt, name: 'salv', hello: nodeHello() });
    const agent = new NodeAgent({
      master: t.url,
      token: joined.token,
      hello: () => nodeHello(),
      heartbeat: () => ({}),
      initialBackoffMs: 20,
    });
    cleanups.push(() => agent.stop());
    agent.start();
    await until(() => agent.state === 'connected');
    const task = t.db.repos.tasks.create({ project_id: project.id, title: 'Half done work' } as never) as {
      id: string;
      key: string;
    };
    t.db.repos.tasks.update(task.id, { status: 'ready' } as never);
    const mk = (status: string) => {
      const r = t.db.repos.runs.create({
        project_id: project.id,
        node_id: joined.node.id,
        mode: 'dev',
        provider: 'claude',
        model: 'm',
        effort: 'low',
        status,
        task_ids: [task.id],
      } as never) as { id: string };
      t.db.repos.runs.update(r.id, { ended_at: new Date().toISOString() } as never);
      return r;
    };
    const lost = mk('lost');
    // A salvage gets git credentials only: no run token, no vault secrets.
    const env = await agent.requestSecrets(lost.id);
    expect(env.VIBEM_TOKEN).toBeUndefined();
    // A run that ended normally is not salvaged.
    await expect(agent.requestSecrets(mk('succeeded').id)).rejects.toMatchObject({ code: 'forbidden' });
    const branch = `vibem/run-${lost.id}`;
    agent.reportRun({
      type: 'run.salvaged',
      run_id: lost.id,
      at: new Date().toISOString(),
      pushed: [
        { repo: 'workspace', branch, commits: [{ sha: 'a'.repeat(40), message: `WIP from lost run ${lost.id} 1` }] },
      ],
      errors: [],
    });
    await until(() =>
      (t.db.repos.inbox.list({} as never) as { title: string }[]).some((i) => i.title.includes(branch)),
    );
    expect((t.db.repos.tasks.get(task.id) as { handoff: string }).handoff).toContain(
      `Salvaged from lost run ${lost.id}`,
    );
    // The salvaged branch is in no merge branch yet: the app's wiring files a merge task for it (VM-528; VM-592 found
    // prod without it).
    const merges = (t.db.repos.tasks.list(project.id) as { type: string; title: string; labels: string[] }[]).filter(
      (m) => m.type === 'merge',
    );
    expect(merges).toHaveLength(1);
    expect(merges[0]).toMatchObject({ title: `Merge ${branch} into main (workspace)` });
    expect(merges[0]!.labels).toEqual(expect.arrayContaining(['merge', 'salvage']));
    const item = (t.db.repos.inbox.list({} as never) as { title: string; context: string }[]).find((i) =>
      i.title.includes(branch),
    )!;
    expect(item.context).toMatch(/Merge task \S+ merges the salvaged branch/);
    // A master that agreed on protocol 27 never gets the report (it would reject the unknown type).
    (agent as unknown as { proto: number }).proto = 27;
    agent.reportRun({ type: 'run.salvaged', run_id: lost.id, at: new Date().toISOString(), pushed: [], errors: [] });
    await new Promise((r) => setTimeout(r, 100));
    expect(agent.state).toBe('connected');
  });

  it('hello after a restart (VM-528): previous_exit reaches the master and names the cause on the lost runs; a reconnect keeps live runs', async () => {
    const t = await setup();
    const project = t.db.repos.projects.create({ slug: 'rst', name: 'Restart' });
    const jt = (await t.call<{ secret: string }>('POST', '/nodes/tokens', {})).body.secret;
    const joined = await joinMaster({ master: t.url, joinToken: jt, name: 'rst', hello: nodeHello() });
    const mk = () =>
      t.db.repos.runs.create({
        project_id: project.id,
        node_id: joined.node.id,
        mode: 'dev',
        provider: 'claude',
        model: 'm',
        effort: 'low',
        status: 'running',
        task_ids: [],
      } as never) as { id: string };
    const live = mk();
    const gone = mk();
    let first = true;
    const agent = new NodeAgent({
      master: t.url,
      token: joined.token,
      hello: () => {
        const exit = first
          ? {
              previous_exit: {
                cause: 'killed' as const,
                at: null,
                detail: 'the previous node process was killed without a clean stop: an OOM kill of the node agent',
              },
            }
          : {};
        first = false;
        return nodeHello({ active_runs: [live.id], ...exit });
      },
      heartbeat: () => ({}),
      initialBackoffMs: 20,
    });
    cleanups.push(() => agent.stop());
    agent.start();
    await until(() => (t.db.repos.runs.get(gone.id) as { status: string }).status === 'lost');
    expect((t.db.repos.runs.get(gone.id) as { reason: string }).reason).toBe(
      'the node restarted (the previous node process was killed without a clean stop: an OOM kill of the node agent); the session is gone',
    );
    expect((t.db.repos.runs.get(live.id) as { status: string }).status).toBe('running');
    // The channel drops and comes back (same process): the live run stays.
    (agent as unknown as { ws: { close(): void } }).ws.close();
    await until(() => agent.state !== 'connected');
    await until(() => agent.state === 'connected');
    expect((t.db.repos.runs.get(live.id) as { status: string }).status).toBe('running');
  });

  it('rejects non-node tokens on the channel and bad join requests', async () => {
    const t = await setup();
    const ws = new WebSocket(`${t.url.replace('http', 'ws')}/api/v1/nodes/ws`, {
      headers: { authorization: `Bearer ${t.owner}` },
    } as never);
    const outcome = await new Promise<string>((resolve) => {
      ws.onerror = () => resolve('error');
      ws.onopen = () => resolve('open');
    });
    expect(outcome).toBe('error');
    expect(
      (await t.call('POST', '/nodes/join', { token: 'vm_nope', name: 'x', hello: nodeHello() }, null)).status,
    ).toBe(401);
    const jt = (await t.call<{ secret: string }>('POST', '/nodes/tokens', {})).body.secret;
    expect(
      (await t.call('POST', '/nodes/join', { token: jt, name: 'bad name', hello: nodeHello() }, null)).status,
    ).toBe(400);
    // A run/controller token is not a join token.
    const ctl = t.tokens.create({ scope: 'controller:global' }).secret;
    expect((await t.call('POST', '/nodes/join', { token: ctl, name: 'x', hello: nodeHello() }, null)).status).toBe(401);
  });

  it('vibem-node join stores the node token 0600 and run connects until stopped', async () => {
    const t = await setup();
    const jt = (await t.call<{ secret: string }>('POST', '/nodes/tokens', {})).body.secret;
    const { mkdtemp, readFile, stat, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const dir = await mkdtemp(`${tmpdir()}/vibem-node-`);
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const out: string[] = [];
    const err: string[] = [];
    const env = {
      VIBEM_NODE_CONFIG: `${dir}/node.json`,
      VIBEM_JOIN_TOKEN: jt,
      VIBEM_NODE_DATA: `${dir}/data`,
      VIBEM_NODE_SPOOL_DIR: `${dir}/spool`,
      // Never touch run containers of other VibeMachine instances on this host (task 269).
      VIBEM_NODE_REAP_ORPHANS: '0',
    };
    const io = { env, out: (l: string) => out.push(l), err: (l: string) => err.push(l) };
    expect(await nodeMain(['join', '--master', t.url, '--name', 'cli-node'], io)).toBe(0);
    expect(out[0]).toMatch(/^joined cli-node {2}[0-9A-Z]{26}/);
    expect((await stat(`${dir}/node.json`)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(`${dir}/node.json`, 'utf8'))).toMatchObject({ master: t.url, name: 'cli-node' });
    expect(await nodeMain(['join', '--master', t.url], { ...io, env: { VIBEM_NODE_CONFIG: `${dir}/x.json` } })).toBe(2);

    let stop!: () => void;
    const stopSignal = new Promise<void>((r) => (stop = r));
    let agent: NodeAgent | undefined;
    const running = nodeMain(['run'], {
      ...io,
      stopSignal,
      onAgent: (a) => (agent = a),
      dockerPing: () => Promise.resolve(),
    });
    await until(() => agent?.state === 'connected');
    // The health file for the image's HEALTHCHECK (task VM-454) follows the agent's state.
    let healthLine = '';
    await until(async () => {
      const code = await nodeMain(['health'], { ...io, out: (l) => (healthLine = l) });
      return code === 0 && healthLine.startsWith('healthy: connected to the master');
    });
    stop();
    expect(await running).toBe(0);
    expect((await stat(`${dir}/data/accounts`)).mode & 0o777).toBe(0o700); // data dir created (task 210)
    expect(await nodeMain(['run'], { ...io, env: { VIBEM_NODE_CONFIG: `${dir}/missing.json` } })).toBe(1);
    // A spool it cannot write fails the node loudly instead of losing transcript events (task VM-297).
    const { writeFile } = await import('node:fs/promises');
    await writeFile(`${dir}/not-a-dir`, '');
    err.length = 0;
    expect(await nodeMain(['run'], { ...io, env: { ...env, VIBEM_NODE_SPOOL_DIR: `${dir}/not-a-dir/spool` } })).toBe(1);
    expect(err[0]).toMatch(/cannot write the transcript spool .*not-a-dir\/spool: .*set HOME to a writable directory/);
  });

  it('a uid without a home keeps the spool next to the node config; a join fails before spending its token (VM-297)', async () => {
    const { nodeSpoolDir } = await import('../src/config.js');
    expect(nodeSpoolDir({ HOME: '/', VIBEM_NODE_CONFIG: '/data/node.json' })).toBe('/data/spool');
    expect(nodeSpoolDir({ HOME: '/home/vibem' })).toBe('/home/vibem/.local/state/vibemachine/spool');
    expect(nodeSpoolDir({ HOME: '/', VIBEM_NODE_SPOOL_DIR: '/x' })).toBe('/x');
    const t = await setup();
    const jt = (await t.call<{ secret: string }>('POST', '/nodes/tokens', {})).body.secret;
    const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const dir = await mkdtemp(`${tmpdir()}/vibem-node-`);
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await writeFile(`${dir}/blocker`, '');
    const err: string[] = [];
    const io = {
      env: { VIBEM_NODE_CONFIG: `${dir}/node.json`, VIBEM_NODE_SPOOL_DIR: `${dir}/blocker/spool` },
      out: () => {},
      err: (l: string) => err.push(l),
    };
    expect(await nodeMain(['join', '--master', t.url, '--token', jt], io)).toBe(1);
    expect(err[0]).toMatch(/cannot write the node transcript spool .*blocker\/spool/);
    // The token is still good.
    const ok = await joinMaster({ master: t.url, joinToken: jt, name: 'after-spool-fix', hello: nodeHello() });
    expect(ok.node.name).toBe('after-spool-fix');
  });

  it('a join whose config cannot be written fails first and keeps the join token (task 90)', async () => {
    const t = await setup();
    const jt = (await t.call<{ secret: string }>('POST', '/nodes/tokens', {})).body.secret;
    const err: string[] = [];
    // The config's directory is a file: nothing can be written there.
    const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const dir = await mkdtemp(`${tmpdir()}/vibem-node-`);
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await writeFile(`${dir}/blocker`, '');
    const io = {
      env: { VIBEM_NODE_CONFIG: `${dir}/blocker/node.json` },
      out: () => {},
      err: (l: string) => err.push(l),
    };
    expect(await nodeMain(['join', '--master', t.url, '--token', jt], io)).toBe(1);
    expect(err[0]).toMatch(/cannot write the node config/);
    const ok = await joinMaster({ master: t.url, joinToken: jt, name: 'after-fix', hello: nodeHello() });
    expect(ok.node.name).toBe('after-fix');
  });

  it('a join whose data dir or spool cannot be written fails first and keeps the join token (task VM-293)', async () => {
    const t = await setup();
    const jt = (await t.call<{ secret: string }>('POST', '/nodes/tokens', {})).body.secret;
    const { chmod, mkdir, mkdtemp, readdir, rm, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const dir = await mkdtemp(`${tmpdir()}/vibem-node-`);
    cleanups.push(async () => {
      await chmod(`${dir}/ro`, 0o700).catch(() => {});
      await rm(dir, { recursive: true, force: true });
    });
    await writeFile(`${dir}/blocker`, '');
    const env = {
      VIBEM_NODE_CONFIG: `${dir}/node.json`,
      VIBEM_NODE_DATA: `${dir}/blocker/data`,
      VIBEM_NODE_SPOOL_DIR: `${dir}/spool`,
    };
    const err: string[] = [];
    const io = { env, out: () => {}, err: (l: string) => err.push(l) };
    expect(await nodeMain(['join', '--master', t.url, '--token', jt], io)).toBe(1);
    expect(err[0]).toMatch(/cannot write the node data dir .*\/blocker\/data: .*the join token is not used yet/);
    // A spool in a directory the node's user may not write (a volume owned by another uid; root writes anyway).
    if (process.getuid?.() !== 0) {
      await mkdir(`${dir}/ro`, { mode: 0o500 });
      const spool = { ...env, VIBEM_NODE_DATA: `${dir}/data`, VIBEM_NODE_SPOOL_DIR: `${dir}/ro/spool` };
      expect(await nodeMain(['join', '--master', t.url, '--token', jt], { ...io, env: spool })).toBe(1);
      expect(err.at(-1)).toMatch(/cannot write the node transcript spool .*\/ro\/spool: EACCES/);
    }
    // Nothing was created by the checks, and the token still joins.
    expect((await readdir(dir)).sort()).toEqual(process.getuid?.() !== 0 ? ['blocker', 'ro'] : ['blocker']);
    const ok = await joinMaster({ master: t.url, joinToken: jt, name: 'after-chown', hello: nodeHello() });
    expect(ok.node.name).toBe('after-chown');
  });
});

describe('built-in registry trust (task VM-292)', () => {
  it('welcome names the built-in registry; the agent trusts the master CA for it', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { NodeTls } = await import('../../master/src/tls/node-tls.js');
    const dir = mkdtempSync(join(tmpdir(), 'vibem-trust-'));
    const db = memoryDb();
    const tokens = new TokenService({ repos: db.repos });
    const app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: dir, VIBEM_PUBLIC_HOSTS: 'vm.example.com' }),
      logger: createLogger({ level: 'silent', redactor: new Redactor() }),
      db,
      tokens,
      git: new FakeGitProvider(),
      nodeTls: new NodeTls({ dir: join(dir, 'tls'), local: () => ({ dns: ['localhost'], ips: ['127.0.0.1'] }) }),
    });
    const port = await listenOnTestPort(
      (p) => app.listen({ port: p, host: '127.0.0.1' }),
      lastPort >= 3119 ? 3101 : lastPort + 1,
    );
    lastPort = port;
    cleanups.push(async () => {
      await app.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const url = `http://127.0.0.1:${port}`;
    const join1 = tokens.create({ scope: 'join' }).secret;
    const joined = await joinMaster({
      master: url,
      joinToken: join1,
      name: 'amd',
      hello: nodeHello({ arch: 'amd64' }),
    });
    const trusted: string[] = [];
    const agent = new NodeAgent({
      master: url,
      token: joined.token,
      hello: () => nodeHello({ arch: 'amd64' }),
      heartbeat: () => ({ cpu: 1, load: [0, 0, 0], ram: { total_mb: 1, free_mb: 1 }, running_runs: [] }),
      trustRegistry: (host) => {
        trusted.push(host);
        return Promise.resolve();
      },
    });
    cleanups.push(() => agent.stop());
    agent.start();
    await until(() => trusted.length > 0);
    // The default registry host: the first public host on the master's port.
    expect(trusted).toEqual([`vm.example.com:${loadEnv({ VIBEM_ROLE: 'master' }).port}`]);
  });

  it('registry.test and image.build name the built-in registry: the node trusts the CA first (VM-451)', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { NodeTls } = await import('../../master/src/tls/node-tls.js');
    const dir = mkdtempSync(join(tmpdir(), 'vibem-trust-'));
    const db = memoryDb();
    const tokens = new TokenService({ repos: db.repos });
    const app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: dir, VIBEM_PUBLIC_HOSTS: 'vm.example.com' }),
      logger: createLogger({ level: 'silent', redactor: new Redactor() }),
      db,
      tokens,
      git: new FakeGitProvider(),
      nodeTls: new NodeTls({ dir: join(dir, 'tls'), local: () => ({ dns: ['localhost'], ips: ['127.0.0.1'] }) }),
    });
    const port = await listenOnTestPort(
      (p) => app.listen({ port: p, host: '127.0.0.1' }),
      lastPort >= 3119 ? 3101 : lastPort + 1,
    );
    lastPort = port;
    cleanups.push(async () => {
      await app.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const url = `http://127.0.0.1:${port}`;
    const joined = await joinMaster({
      master: url,
      joinToken: tokens.create({ scope: 'join' }).secret,
      name: 'amd',
      hello: nodeHello({ arch: 'amd64' }),
    });
    const host = `vm.example.com:${loadEnv({ VIBEM_ROLE: 'master' }).port}`;
    const events: string[] = [];
    const agent = new NodeAgent({
      master: url,
      token: joined.token,
      hello: () => nodeHello({ arch: 'amd64' }),
      heartbeat: () => ({ cpu: 1, load: [0, 0, 0], ram: { total_mb: 1, free_mb: 1 }, running_runs: [] }),
      trustRegistry: (h) => {
        events.push(`trust ${h}`);
        // A failing install does not stop the operation; it shows as a progress line.
        return events.length > 3 ? Promise.reject(new Error('no helper image')) : Promise.resolve();
      },
      registryTest: (input) => {
        events.push(`test ${input.registry} ${'registry_ca_host' in input}`);
        return Promise.resolve({ verdict: 'ok', steps: [] });
      },
      imageBuild: (input) => {
        events.push(`build ${input.registry} ${'registry_ca_host' in input}`);
        return Promise.resolve({
          image: `${input.image}:${input.version}-amd64`,
          arch: 'amd64',
          pushed: false,
          digest: null,
          manifest: { status: 'not_requested', image: null, reason: null },
          build_ms: 1,
          push_ms: null,
        });
      },
    });
    cleanups.push(() => agent.stop());
    agent.start();
    await until(() => events.length > 0);
    expect(events).toEqual([`trust ${host}`]);
    const nodes = app.nodes!;
    const nodeId = joined.node.id;
    const test = { image: 'x/y:1', username: 'u', password: 'p' };
    await nodes.registryTest(nodeId, { ...test, registry: host });
    // Another registry: nothing to trust.
    await nodes.registryTest(nodeId, { ...test, registry: 'registry.example.com' });
    const lines: string[] = [];
    await nodes.imageBuild(
      nodeId,
      {
        image: `${host}/vibemachine/vibemachine`,
        version: '1.0.0',
        commit: '',
        push: false,
        registry: host,
        username: null,
        password: null,
        manifest_arches: null,
      },
      { onProgress: (_p, l) => lines.push(...l) },
    );
    expect(events).toEqual([
      `trust ${host}`,
      `trust ${host}`,
      `test ${host} false`,
      'test registry.example.com false',
      `trust ${host}`,
      `build ${host} false`,
    ]);
    expect(lines.join('\n')).toMatch(/could not install the master's CA .*no helper image/);
  });
});
