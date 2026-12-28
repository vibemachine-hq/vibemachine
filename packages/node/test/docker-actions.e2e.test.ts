// Docker actions over the node channel (task 233): a real master and node agent; the node's Docker side is a fake
// handler plus a fixed inventory, so the test covers routing, authorisation (owner, controllers, run tokens,
// unmanaged objects, node opt-in), error mapping, audit events and the protocol check.
import {
  managedLabels,
  PROTOCOL_VERSION,
  type DockerActionResult,
  type InventoryContainer,
  type NodeDockerActionMessage,
  type NodeGitMergeMessage,
  type NodeInventory,
} from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../master/src/app.js';
import { TokenService } from '../../master/src/auth/tokens.js';
import { loadEnv } from '../../master/src/env.js';
import { FakeGitProvider } from '../../master/src/git/index.js';
import { createLogger } from '../../master/src/logger.js';
import { Redactor } from '../../master/src/redact.js';
import { memoryDb } from '../../master/test/db.js';
import { listenOnTestPort } from '../../master/test/ports.js';
import { NodeAgent, joinMaster, nodeHello, type DockerActionOutcome } from '../src/index.js';

/** Each test takes the next free port: fetch keeps idle connections to a closed master's port in its pool. */
let lastPort = 3112; // other e2e files start lower; fewer clashes when files run in parallel
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(cond: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

function container(id: string, name: string, labels: Record<string, string>): InventoryContainer {
  return {
    id,
    name,
    image: 'alpine',
    state: 'running',
    status: 'Up',
    created_at: '2026-11-25T10:00:00.000Z',
    ports: [],
    labels,
    managed: labels['vibem.managed'] === 'true',
    project_id: labels['vibem.project'] ?? null,
    kind: labels['vibem.kind'] ?? null,
    run_id: labels['vibem.run'] ?? null,
  };
}

async function setup(opts: { proto?: number; gitMerge?: (m: NodeGitMergeMessage) => Promise<object> } = {}) {
  const db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens,
    git: new FakeGitProvider(),
  });
  // The whole 3101–3119 range, wrapping around (VM-644/658): another worker may hold any single port, 3119 too.
  const port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }), lastPort + 1);
  lastPort = port;
  cleanups.push(async () => {
    await app.close();
    db.close();
  });
  const url = `http://127.0.0.1:${port}`;
  const alpha = db.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  const beta = db.repos.projects.create({ slug: 'beta', name: 'Beta' });
  const runOf = (project: string) =>
    db.repos.runs.create({ project_id: project, mode: 'dev', provider: 'claude', model: 'haiku', effort: 'low' });
  const run1 = runOf(alpha.id);
  const run2 = runOf(alpha.id);
  // VM-884: an ended run of alpha, a chat of alpha and a run of beta, each with a test stack image and volume.
  const ended = runOf(alpha.id);
  db.repos.runs.update(ended.id, { status: 'succeeded' });
  const chat = db.repos.runs.create({
    project_id: alpha.id,
    mode: 'chat',
    provider: 'claude',
    model: 'haiku',
    effort: 'low',
  });
  const betaRun = runOf(beta.id);
  const label = (project: string, run?: string) =>
    managedLabels({ kind: run ? 'run' : 'test_stack', createdBy: 'system', project, run });
  const stack = (project: string, run: string) =>
    managedLabels({ kind: 'test_stack', createdBy: 'agent', project, run });
  const stackImage = (id: string, tag: string, project: string, run: string) => ({
    id,
    tags: [tag],
    size_bytes: 1,
    created_at: '2026-11-25T10:00:00.000Z',
    containers: 0,
    labels: stack(project, run),
    managed: true,
    project_id: project,
    kind: 'test_stack',
  });
  const stackVolume = (name: string, project: string, run: string) => ({
    name,
    driver: 'local',
    created_at: null,
    labels: stack(project, run),
    managed: true,
    project_id: project,
    kind: 'test_stack',
  });
  const inventory: NodeInventory = {
    collected_at: '2026-11-25T10:00:00.000Z',
    containers: [
      container('aaaa1111', 'vibem-run-1', label(alpha.id, run1.id)),
      container('bbbb2222', 'vibem-run-2', label(alpha.id, run2.id)),
      container('cccc3333', 'vibem-beta-db', label(beta.id)),
      container('dddd4444', 'someones-postgres', {}),
    ],
    images: [
      { ...stackImage('sha256:77770000', 'two:a', alpha.id, run2.id), tags: ['two:a', 'reg/two:a'] },
      {
        id: 'sha256:eeee5555',
        tags: ['vibem-project-alpha:v1'],
        size_bytes: 1,
        created_at: '2026-11-25T10:00:00.000Z',
        containers: 0,
        labels: label(alpha.id),
        managed: true,
        project_id: alpha.id,
        kind: 'image_build',
      },
      stackImage('sha256:1111aaaa', 'stack:run1', alpha.id, run1.id),
      stackImage('sha256:2222aaaa', 'stack:run2', alpha.id, run2.id),
      stackImage('sha256:3333aaaa', 'stack:ended', alpha.id, ended.id),
      stackImage('sha256:4444aaaa', 'stack:chat', alpha.id, chat.id),
      stackImage('sha256:5555aaaa', 'stack:beta', beta.id, betaRun.id),
    ],
    volumes: [
      stackVolume('vol-run1', alpha.id, run1.id),
      stackVolume('vol-run2', alpha.id, run2.id),
      stackVolume('vol-ended', alpha.id, ended.id),
      stackVolume('vol-beta', beta.id, betaRun.id),
    ],
    networks: [],
    truncated: false,
    error: null,
  };
  const seen: NodeDockerActionMessage[] = [];
  const outcome: { next?: DockerActionOutcome } = {};
  const jt = app.nodes!.createJoinToken({ name: 'pi' });
  const joined = await joinMaster({ master: url, joinToken: jt.secret, name: 'pi', hello: nodeHello() });
  // Managed containers this node created carry its id (task 232: only those can be its orphans).
  for (const c of inventory.containers) if (c.managed) c.labels['vibem.node'] = joined.node.id;
  let reports = 0;
  const agent = new NodeAgent({
    master: url,
    token: joined.token,
    hello: () => nodeHello(opts.proto !== undefined ? { proto: opts.proto } : {}),
    heartbeat: () => ({}),
    inventory: async () => {
      reports++;
      return inventory;
    },
    dockerActions: async (m) => {
      seen.push(m);
      const o = outcome.next ?? { ok: true, result: m.action === 'container.logs' ? { logs: 'hello\n' } : {} };
      outcome.next = undefined;
      return o;
    },
    ...(opts.gitMerge ? { gitMerge: opts.gitMerge } : {}),
    initialBackoffMs: 20,
  });
  cleanups.push(() => agent.stop());
  agent.start();
  await until(() => app.nodes!.inventory('pi').inventory !== null);
  const call = async (method: string, path: string, token = owner) => {
    const res = await fetch(`${url}/api/v1${path}`, { method, headers: { authorization: `Bearer ${token}` } });
    return { status: res.status, body: (await res.json()) as DockerActionResult & { error?: { code: string } } };
  };
  return {
    db,
    app,
    tokens,
    call,
    seen,
    outcome,
    agent,
    nodeId: joined.node.id,
    alpha,
    beta,
    run1,
    run2,
    ended,
    chat,
    reports: () => reports,
    token: (scope: string) => tokens.create({ scope }).secret,
  };
}

describe('docker actions over the node channel (task 233)', () => {
  it('owner: logs, inspect, stop, restart, rm of managed containers; audited; fresh inventory after changes', async () => {
    const t = await setup();
    const logs = await t.call('GET', '/nodes/pi/containers/vibem-run-1/logs?tail=50');
    expect(logs.status).toBe(200);
    expect(logs.body).toMatchObject({ node_name: 'pi', action: 'container.logs', target: 'aaaa1111' });
    expect(logs.body.result).toEqual({ logs: 'hello\n' });
    expect(t.seen.at(-1)).toMatchObject({ action: 'container.logs', target: 'aaaa1111', tail: 50 });

    const before = t.reports();
    expect((await t.call('POST', '/nodes/pi/containers/aaaa/stop')).status).toBe(200);
    expect((await t.call('POST', '/nodes/pi/containers/vibem-run-1/restart')).status).toBe(200);
    expect((await t.call('DELETE', '/nodes/pi/containers/vibem-run-1?force=true')).status).toBe(200);
    expect(t.seen.slice(-3).map((m) => [m.action, m.target, m.force ?? false, m.allow_unmanaged ?? false])).toEqual([
      ['container.stop', 'aaaa1111', false, false],
      ['container.restart', 'aaaa1111', false, false],
      ['container.rm', 'aaaa1111', true, false],
    ]);
    await until(() => t.reports() >= before + 3);
    const audit = t.db.repos.events.list({ limit: 50 }).filter((e) => JSON.stringify(e).includes('docker.action'));
    expect(audit).toHaveLength(3);
    expect(JSON.stringify(audit[0])).toContain(t.alpha.id);

    const img = await t.call('DELETE', `/nodes/pi/images/${encodeURIComponent('vibem-project-alpha:v1')}`);
    expect(img.status).toBe(200);
    expect(img.body.target).toBe('sha256:eeee5555');
    // Readable names for output and the activity (task 250).
    expect(img.body.name).toBe('vibem-project-alpha:v1');
    expect(logs.body.name).toBe('vibem-run-1');
    expect(JSON.stringify(audit[0])).toContain('"name":"vibem-run-1"');
  });

  it('unmanaged containers are read-only unless the node opts in', async () => {
    const t = await setup();
    expect((await t.call('GET', '/nodes/pi/containers/someones-postgres/logs')).status).toBe(200);
    expect(t.seen.at(-1)?.allow_unmanaged).toBe(true);
    const n = t.seen.length;
    const stop = await t.call('POST', '/nodes/pi/containers/someones-postgres/stop');
    expect(stop.status).toBe(403);
    expect(t.seen).toHaveLength(n);
    t.app.nodes!.patch('pi', { labels: { 'vibem.allow-unmanaged-control': 'true' } });
    expect((await t.call('POST', '/nodes/pi/containers/someones-postgres/stop')).status).toBe(200);
    expect(t.seen.at(-1)).toMatchObject({ action: 'container.stop', target: 'dddd4444', allow_unmanaged: true });
  });

  it('project controllers act only on their project; run tokens only on their own run containers', async () => {
    const t = await setup();
    const ctl = t.token(`controller:${t.alpha.id}`);
    expect((await t.call('POST', '/nodes/pi/containers/vibem-run-2/stop', ctl)).status).toBe(200);
    expect((await t.call('POST', '/nodes/pi/containers/vibem-beta-db/stop', ctl)).status).toBe(404);
    expect((await t.call('POST', '/nodes/pi/containers/someones-postgres/stop', ctl)).status).toBe(404);
    expect((await t.call('GET', '/nodes/pi/containers/unknown/logs', ctl)).status).toBe(404);

    const run = t.token(`run:${t.run1.id}`);
    const n = t.seen.length;
    expect((await t.call('GET', '/nodes/pi/containers/vibem-run-1/logs', run)).status).toBe(200);
    expect((await t.call('POST', '/nodes/pi/containers/vibem-run-1/stop', run)).status).toBe(200);
    expect((await t.call('POST', '/nodes/pi/containers/vibem-run-2/stop', run)).status).toBe(403);
    expect((await t.call('POST', '/nodes/pi/containers/vibem-beta-db/stop', run)).status).toBe(404);
    expect((await t.call('DELETE', '/nodes/pi/images/sha256:eeee5555', run)).status).toBe(403);
    expect(t.seen.length).toBe(n + 2);
    // Global controllers act like the owner.
    expect((await t.call('POST', '/nodes/pi/containers/vibem-beta-db/stop', t.token('controller:global'))).status).toBe(
      200,
    );
  });

  it('run tokens remove images and volumes of their own run and of ended runs of their project (VM-884)', async () => {
    const t = await setup();
    const run = t.token(`run:${t.run1.id}`);
    const rm = async (what: string, token: string) =>
      (
        await t.call(
          'DELETE',
          `/nodes/pi/${what.startsWith('vol-') ? 'volumes' : 'images'}/${encodeURIComponent(what)}`,
          token,
        )
      ).status;
    const n = t.seen.length;
    // Its own run's and an ended run's: removed and audited.
    expect(await rm('stack:run1', run)).toBe(200);
    expect(await rm('stack:ended', run)).toBe(200);
    expect(await rm('vol-run1', run)).toBe(200);
    expect(await rm('vol-ended', run)).toBe(200);
    // A running run's (403), another project's (404), unlabelled / not a test stack (403), unknown (404).
    expect(await rm('stack:run2', run)).toBe(403);
    expect(await rm('vol-run2', run)).toBe(403);
    expect(await rm('stack:beta', run)).toBe(404);
    expect(await rm('vol-beta', run)).toBe(404);
    expect(await rm('vibem-project-alpha:v1', run)).toBe(403);
    expect(await rm('nope:1', run)).toBe(404);
    expect(t.seen.slice(n).map((m) => [m.action, m.target])).toEqual([
      ['image.rm', 'sha256:1111aaaa'],
      ['image.rm', 'sha256:3333aaaa'],
      ['volume.rm', 'vol-run1'],
      ['volume.rm', 'vol-ended'],
    ]);
    const audit = t.db.repos.events
      .list({ limit: 50 })
      .filter((e) => e.type === 'docker.action' && e.actor === `run:${t.run1.id}`);
    expect(audit).toHaveLength(4);
    expect(audit.every((e) => e.project_id === t.alpha.id)).toBe(true);
    // A chat removes only its own run's.
    const chat = t.token(`run:${t.chat.id}`);
    expect(await rm('stack:chat', chat)).toBe(200);
    expect(await rm('stack:ended', chat)).toBe(403);
    // An explicit allow widens a run to the project's managed images; a deny closes even its own.
    t.db.repos.config.put({ permissions: { dev: { nodes: { images_rm: 'allow' } } } } as never);
    expect(await rm('vibem-project-alpha:v1', run)).toBe(200);
    expect(await rm('stack:beta', run)).toBe(404);
    t.db.repos.config.put({ permissions: { dev: { nodes: { images_rm: 'deny' } } } } as never);
    expect(await rm('stack:run1', run)).toBe(403);
  });

  it('one tag of an image with several is refused without force; its id takes the image (VM-3076)', async () => {
    const t = await setup();
    const rm = (what: string, q = '') => t.call('DELETE', `/nodes/pi/images/${encodeURIComponent(what)}${q}`);
    const n = t.seen.length;
    const refused = await rm('two:a');
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain('has 2 tags (two:a, reg/two:a)');
    expect(t.seen).toHaveLength(n);
    expect((await rm('sha256:77770000')).status).toBe(200);
    expect((await rm('two:a', '?force=true')).status).toBe(200);
  });

  it('maps node errors and refuses offline or outdated nodes', async () => {
    const t = await setup();
    t.outcome.next = {
      ok: false,
      error: { code: 'conflict', message: 'cannot remove container "aaaa1111": container is running: stop it first' },
    };
    const rm = await t.call('DELETE', '/nodes/pi/containers/vibem-run-1');
    expect(rm.status).toBe(409);
    expect(JSON.stringify(rm.body)).toContain('container vibem-run-1 is running (use --force)');
    t.outcome.next = { ok: false, error: { code: 'conflict', message: 'image "sha256:eeee5555" is in use' } };
    const img = await t.call('DELETE', '/nodes/pi/images/sha256:eeee5555');
    expect(JSON.stringify(img.body)).toContain('image \\"vibem-project-alpha:v1\\" is in use');
    // A node-side refusal (object not in the last report) carries the opt-in hint too.
    t.outcome.next = {
      ok: false,
      error: { code: 'forbidden', message: 'volume fresh-vol is not managed by VibeMachine' },
    };
    const vol = await t.call('DELETE', '/nodes/pi/volumes/fresh-vol');
    expect(vol.status).toBe(403);
    expect(JSON.stringify(vol.body)).toContain('vibem.allow-unmanaged-control=true');
    t.outcome.next = { ok: false, error: { code: 'not_found', message: 'gone' } };
    expect((await t.call('POST', '/nodes/pi/containers/vibem-run-1/stop')).status).toBe(404);
    t.outcome.next = { ok: false, error: { code: 'failed', message: 'docker down' } };
    expect((await t.call('POST', '/nodes/pi/containers/vibem-run-1/stop')).status).toBe(502);
    t.agent.stop();
    await until(() => !t.app.nodes!.connected(t.app.nodes!.load('pi').id));
    const off = await t.call('POST', '/nodes/pi/containers/vibem-run-1/stop');
    expect(off.status).toBe(409);
    expect(JSON.stringify(off.body)).toContain('node_unavailable');
  });

  it('inventory views flag orphans of ended runs (task 234)', async () => {
    const t = await setup();
    t.db.repos.runs.update(t.run1.id, { status: 'failed' });
    await t.app.orphans!.sweep();
    const inv = (await t.call('GET', '/nodes/pi/inventory')).body as unknown as {
      inventory: { containers: { id: string; orphan: { reason: string } | null }[] };
    };
    const flags = Object.fromEntries(inv.inventory.containers.map((c) => [c.id, c.orphan?.reason ?? null]));
    expect(flags).toEqual({ aaaa1111: 'run_ended', bbbb2222: null, cccc3333: null, dddd4444: null });
    const proj = (await t.call('GET', `/projects/${t.alpha.id}/containers`)).body as unknown as {
      containers: { id: string; orphan: { reason: string } | null }[];
    };
    expect(proj.containers.find((c) => c.id === 'aaaa1111')?.orphan?.reason).toBe('run_ended');
  });

  const mergeInput = {
    project_slug: 'shop',
    repo: {
      name: 'app',
      role: 'code' as const,
      remote: 'https://github.com/o/app.git',
      path: 'app',
      default_branch: 'main',
      merge_to: 'main',
      readonly: false,
      push_allow: [],
      push_deny: [],
    },
    head: 'vibem/run-1',
    base: 'main',
    title: 'Merge',
    delete_head: true,
    credentials: { username: 'bot', password: 'pw' },
  };

  it('a node of protocol N-1 keeps Docker actions (4) and browser sessions (15)', async () => {
    const t = await setup({ proto: PROTOCOL_VERSION - 1 });
    // Protocol 50 adds Docker leftovers (VM-3077): an N-1 node is never asked, as it would not know the message. A pinned
    // merge (48, git.merge.sha, VM-1995) reaches it (this fake node answers 502).
    expect(PROTOCOL_VERSION - 1).toBe(49);
    await expect(
      t.app.nodes!.dockerLeftovers(t.nodeId, { dry_run: false, kinds: ['images'] }, 'owner'),
    ).rejects.toMatchObject({ statusCode: 409, details: { reason: 'node_outdated' } });
    await expect(t.app.nodes!.gitMerge(t.nodeId, { ...mergeInput, sha: 'a'.repeat(40) })).rejects.toMatchObject({
      statusCode: 502,
    });
    await expect(t.app.nodes!.gitMerge(t.nodeId, mergeInput)).rejects.toMatchObject({ statusCode: 502 });
    expect((await t.call('POST', '/nodes/pi/containers/vibem-run-1/stop')).status).toBe(200);
    expect(t.app.nodes!.protocolOf(t.nodeId)).toBe(PROTOCOL_VERSION - 1);
    // Browser commands reach it (this fake node answers them `unsupported`: 502, not 409 node_outdated).
    await expect(t.app.nodes!.browser(t.nodeId, { type: 'browser.list' })).rejects.toMatchObject({ statusCode: 502 });
  });

  it('git.merge (task 333): the node answers with its merge result; failures and bad results are 502', async () => {
    const seen: NodeGitMergeMessage[] = [];
    let answer: () => Promise<object> = () => Promise.resolve({ status: 'fast_forward', sha: 'abc' });
    const t = await setup({
      gitMerge: (m) => {
        seen.push(m);
        return answer();
      },
    });
    expect(await t.app.nodes!.gitMerge(t.nodeId, mergeInput)).toEqual({ status: 'fast_forward', sha: 'abc' });
    expect(seen[0]).toMatchObject({ type: 'git.merge', ...mergeInput });
    const sha = 'a'.repeat(40);
    await t.app.nodes!.gitMerge(t.nodeId, { ...mergeInput, sha, delete_head: false });
    expect(seen[1]).toMatchObject({ sha, delete_head: false });
    answer = () => Promise.reject(new Error('push rejected'));
    await expect(t.app.nodes!.gitMerge(t.nodeId, mergeInput)).rejects.toMatchObject({
      statusCode: 502,
      message: 'push rejected',
    });
    answer = () => Promise.resolve({ status: 'weird' });
    await expect(t.app.nodes!.gitMerge(t.nodeId, mergeInput)).rejects.toMatchObject({ statusCode: 502 });
  });
});
