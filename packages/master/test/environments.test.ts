// Environments and deployments (task 160, SPEC §17.12): an ungated deploy runs the action and records the commit per
// repo, a health check that never answers fails it with an inbox item, a gated environment waits for the owner's
// approval (reject ends it), one deployment per environment at a time; the API wires CRUD, deploy and the approval.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  Deployment,
  Environment,
  HealthCheckResult,
  InboxItem,
  Job,
  Node,
  NodeScriptRunMessage,
} from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { AutomationScripts } from '../src/automations/scripts.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { DEPLOY_GATE, DeploymentService } from '../src/environments/service.js';
import { loadEnv } from '../src/env.js';
import { EventBus } from '../src/events/bus.js';
import type { JobContext } from '../src/jobs/index.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
});
afterEach(() => db.close());

function harness(opts: { fail?: string; health?: number[] } = {}) {
  const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const queued: { deployment_id: string }[] = [];
  const asked: string[] = [];
  const failures: string[] = [];
  const keys: string[] = [];
  const resolved: string[] = [];
  const executed: string[] = [];
  const executedOpts: unknown[] = [];
  const statuses = [...(opts.health ?? [])];
  let t = Date.parse('2026-11-27T10:00:00.000Z');
  const service = new DeploymentService({
    repos: db.repos,
    transaction: db.transaction,
    events: new EventBus({ repos: db.repos, transaction: db.transaction }),
    jobs: {
      enqueue: (input) => {
        queued.push(input.params as { deployment_id: string });
        return { job: { id: `01JJOB00000000000000000${queued.length}`.padEnd(26, '0') } as Job, created: true };
      },
    },
    executor: {
      execute: (_ctx, params, _what, how) => {
        executed.push(params.command);
        // Deployments ask for the project's registry access (task VM-208).
        executedOpts.push(how);
        return opts.fail
          ? Promise.reject(new Error(opts.fail))
          : Promise.resolve({ exit_code: 0, commits: { app: 'abc123' } });
      },
    },
    askApproval: ({ title }) => {
      asked.push(title);
      return '01JITEM0000000000000000001';
    },
    reportFailure: ({ key, title, context }) => {
      keys.push(key);
      failures.push(`${title}: ${context.split('\n')[0]}`);
    },
    resolveFailure: (key) => resolved.push(key),
    fetch: (async () => new Response('', { status: statuses.shift() ?? 503 })) as typeof fetch,
    now: () => t,
    sleep: async (ms) => void (t += ms),
  });
  const logs: string[] = [];
  const ctx = (id: string) =>
    ({
      job: { id: 'J' } as Job,
      params: { deployment_id: id },
      attempt: 1,
      signal: new AbortController().signal,
      progress: () => undefined,
      log: (l: string) => logs.push(l),
    }) as unknown as JobContext;
  return { project, service, queued, asked, failures, keys, resolved, statuses, executed, executedOpts, ctx, logs };
}

describe('DeploymentService (task 160)', () => {
  it('an ungated deploy runs the action, records the commit per repo and passes its health check', async () => {
    const h = harness({ health: [502, 200] });
    const env = h.service.create(
      'shop',
      {
        name: 'dev',
        url: 'http://shop.lan',
        deploy: { kind: 'script', command: 'scripts/deploy.sh' },
        health: { url: 'http://shop.lan/health' },
      },
      'owner',
    );
    const d = h.service.deploy(env.id, 'owner');
    expect(d).toMatchObject({ status: 'queued', environment: 'dev', triggered_by: 'owner' });
    expect(h.queued).toEqual([{ deployment_id: d.id }]);
    // One at a time.
    expect(() => h.service.deploy(env.id, 'owner')).toThrow(/has a deployment queued/);
    await h.service.runner()(h.ctx(d.id));
    expect(h.executed).toEqual(['scripts/deploy.sh']);
    expect(h.executedOpts).toEqual([{ registry: true }]);
    expect(h.service.deployment(d.id)).toMatchObject({ status: 'succeeded', commits: { app: 'abc123' } });
    expect(h.logs).toContain('health check passed: HTTP 200');
    // Duplicate names are refused; a deploy by name works for automations.
    expect(() => h.service.create('shop', { name: 'dev', deploy: { kind: 'script', command: 'x' } }, 'owner')).toThrow(
      /already exists/,
    );
    expect(h.service.deployByName(h.project.id, 'dev', 'automation:A').status).toBe('queued');
  });

  it('a failing action or health check fails the deployment with an inbox item', async () => {
    const h = harness({ health: [] });
    const env = h.service.create(
      'shop',
      {
        name: 'staging',
        deploy: { kind: 'script', command: 'deploy' },
        health: { url: 'http://shop.lan/health', timeout_seconds: 5 },
      },
      'owner',
    );
    const d = h.service.deploy(env.id, 'owner');
    await expect(h.service.runner()(h.ctx(d.id))).rejects.toThrow(/health check of http:\/\/shop.lan\/health failed/);
    expect(h.service.deployment(d.id)).toMatchObject({ status: 'failed', commits: { app: 'abc123' } });
    expect(h.failures).toEqual([
      expect.stringMatching(/^Deployment of shop to staging failed: Deployment .* failed:$/),
    ]);
    // One health item per environment (VM-166); the next good deployment there resolves it.
    expect(h.keys).toEqual([`deploy:${env.id}`]);
    h.statuses.push(200);
    const again = h.service.deploy(env.id, 'owner');
    await h.service.runner()(h.ctx(again.id));
    expect(h.resolved).toEqual([`deploy:${env.id}`]);

    db.close();
    db = memoryDb();
    const broken = harness({ fail: 'the script exited with code 2' });
    const e2 = broken.service.create('shop', { name: 'dev', deploy: { kind: 'script', command: 'x' } }, 'owner');
    const d2 = broken.service.deploy(e2.id, 'owner');
    await expect(broken.service.runner()(broken.ctx(d2.id))).rejects.toThrow('exited with code 2');
    expect(broken.service.deployment(d2.id)).toMatchObject({
      status: 'failed',
      error: 'the script exited with code 2',
    });
  });

  it('a gated environment waits for the owner: approve queues it, reject ends it', () => {
    const h = harness();
    const env = h.service.create(
      'shop',
      { name: 'prod', gate: 'approval', deploy: { kind: 'script', command: 'deploy-prod' } },
      'owner',
    );
    const d = h.service.deploy(env.id, 'controller:shop');
    expect(d).toMatchObject({ status: 'pending_approval', inbox_item_id: '01JITEM0000000000000000001' });
    expect(h.asked).toEqual(['Deploy shop to prod?']);
    expect(h.queued).toEqual([]);
    const answer = (option: string, by = 'owner') =>
      h.service.onEvent({
        type: 'inbox.answered',
        data: {
          id: '01JITEM0000000000000000001',
          type: 'approval',
          gate: DEPLOY_GATE,
          project_id: h.project.id,
          answer: { option, by },
        } as unknown as InboxItem,
      });
    answer('approve', 'controller:shop'); // not the owner: rejected
    expect(h.service.deployment(d.id)).toMatchObject({ status: 'rejected' });
    const again = h.service.deploy(env.id, 'owner');
    answer('approve');
    expect(h.service.deployment(again.id).status).toBe('queued');
    expect(h.queued).toEqual([{ deployment_id: again.id }]);
  });
});

const node = (id: string, name: string) => ({ id, name, status: 'ready' }) as Node;
/** DeploymentService over the real script runner and fake connected nodes with their hello's deploy targets. */
function targetHarness(
  nodes: { node: Node; proto: number; targets: string[]; refused?: { name: string; reason: string }[] }[],
) {
  const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const sent: { nodeId: string; script: NodeScriptRunMessage['script'] }[] = [];
  const scripts = new AutomationScripts({
    repos: db.repos,
    nodes: {
      connectedNodes: () => nodes.map((n) => n.node),
      protocolOf: (id) => nodes.find((n) => n.node.id === id)?.proto ?? null,
      deployTargetsOf: (id) => nodes.find((n) => n.node.id === id)?.targets ?? [],
      deployTargetsInfo: (id) => {
        const n = nodes.find((x) => x.node.id === id);
        return n ? { names: n.targets, refused: n.refused ?? [] } : null;
      },
      runScript: (nodeId, script) => {
        sent.push({ nodeId, script });
        return Promise.resolve({
          exit_code: 0,
          output: 'deployed',
          truncated: false,
          timed_out: false,
          oom: false,
          duration_ms: 10,
          commits: { app: 'abc' },
        });
      },
    },
  });
  const failures: string[] = [];
  let jobs = 0;
  const service = new DeploymentService({
    repos: db.repos,
    jobs: {
      enqueue: () => ({ job: { id: `01JJOB${String(++jobs).padStart(20, '0')}` } as Job, created: true }),
    },
    executor: scripts,
    askApproval: () => 'item',
    reportFailure: ({ context }) => failures.push(context),
  });
  const logs: string[] = [];
  const run = (d: Deployment) =>
    service.runner()({
      job: { id: d.job_id } as Job,
      params: { deployment_id: d.id },
      attempt: 1,
      signal: new AbortController().signal,
      progress: () => undefined,
      log: (l: string) => logs.push(l),
    } as unknown as JobContext);
  return { project, service, sent, failures, logs, run };
}

describe('deploy targets (task VM-231)', () => {
  it('a deployment to an environment with a target runs on the node that declares it; script.run carries it', async () => {
    const h = targetHarness([
      { node: node('01JNODEA000000000000000000', 'alpha'), proto: 31, targets: [] },
      { node: node('01JNODEB000000000000000000', 'beta'), proto: 31, targets: ['staging', 'dev'] },
    ]);
    const env = h.service.create(
      'shop',
      { name: 'dev', deploy: { kind: 'script', command: 'docker compose up -d', target: 'dev' } },
      'owner',
    );
    expect(env.deploy.target).toBe('dev');
    const d = h.service.deploy(env.id, 'owner');
    await h.run(d);
    expect(h.service.deployment(d.id)).toMatchObject({ status: 'succeeded', commits: { app: 'abc' } });
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatchObject({ nodeId: '01JNODEB000000000000000000', script: { deploy_target: 'dev' } });
    expect(h.logs.some((l) => l.includes('node beta · deploy target dev'))).toBe(true);
    // Without a target: the first ready node by name, and script.run carries none.
    const plain = h.service.create('shop', { name: 'test', deploy: { kind: 'script', command: 'true' } }, 'owner');
    await h.run(h.service.deploy(plain.id, 'owner'));
    expect(h.sent[1]!.nodeId).toBe('01JNODEA000000000000000000');
    expect(h.sent[1]!.script).not.toHaveProperty('deploy_target');
  });

  it('no connected node has the target: the deployment fails with a clear error and nothing is sent', async () => {
    const h = targetHarness([
      { node: node('01JNODEA000000000000000000', 'alpha'), proto: 31, targets: ['staging'] },
      { node: node('01JNODEB000000000000000000', 'beta'), proto: 31, targets: [] },
    ]);
    const env = h.service.create(
      'shop',
      { name: 'dev', deploy: { kind: 'script', command: 'deploy', target: 'dev' } },
      'owner',
    );
    const d = h.service.deploy(env.id, 'owner');
    await expect(h.run(d)).rejects.toThrow(/no connected node has the deploy target dev/);
    const failed = h.service.deployment(d.id);
    expect(failed.status).toBe('failed');
    expect(failed.error).toBe(
      'no connected node has the deploy target dev (ready nodes: alpha: staging; beta: no targets): declare it in ' +
        "deploy-targets.json in the node's data dir (SPEC §17.12) and restart the node",
    );
    expect(h.sent).toEqual([]);
    expect(h.failures[0]).toContain('no connected node has the deploy target dev');
  });

  it('a node that refused the target says why (VM-257)', async () => {
    const h = targetHarness([
      {
        node: node('01JNODEA000000000000000000', 'master'),
        proto: 32,
        targets: ['dev'],
        refused: [{ name: 'prod', reason: 'compose_project vibem-prod is the instance this node runs in' }],
      },
    ]);
    const env = h.service.create(
      'shop',
      { name: 'prod', deploy: { kind: 'script', command: 'deploy', target: 'prod' } },
      'owner',
    );
    await expect(h.run(h.service.deploy(env.id, 'owner'))).rejects.toThrow(
      'no connected node has the deploy target prod (ready nodes: master: dev (refused prod: compose_project ' +
        'vibem-prod is the instance this node runs in))',
    );
  });

  it('no ready node at all says so', async () => {
    const h = targetHarness([]);
    const env = h.service.create(
      'shop',
      { name: 'dev', deploy: { kind: 'script', command: 'deploy', target: 'dev' } },
      'owner',
    );
    const d = h.service.deploy(env.id, 'owner');
    await expect(h.run(d)).rejects.toThrow('no connected node has the deploy target dev (no ready node is connected)');
  });

  it('an invalid target name is refused by the schema', async () => {
    const { DeployAction } = await import('@vibem/shared');
    expect(DeployAction.safeParse({ kind: 'script', command: 'x', target: 'Dev Box' }).success).toBe(false);
    expect(DeployAction.safeParse({ kind: 'script', command: 'x', target: 'dev-box' }).success).toBe(true);
  });
});

describe('deploy a chosen source (VM-255)', () => {
  const NODE = { node: node('01JNODEA000000000000000000', 'alpha'), proto: 32, targets: [] };
  const SHA = 'a'.repeat(40);
  function sourceHarness(nodes = [NODE]) {
    const h = targetHarness(nodes);
    for (const [name, role] of [
      ['app', 'workspace'],
      ['lib', 'code'],
    ] as const) {
      db.repos.repos.create({
        provider_access: true,
        project_id: h.project.id,
        name,
        role,
        remote: `http://git/${name}.git`,
      } as never);
    }
    const env = h.service.create('shop', { name: 'dev', deploy: { kind: 'script', command: 'deploy' } }, 'owner');
    return { ...h, env };
  }

  it('each source kind reaches the node as its checkout; the deployment keeps its source', async () => {
    const h = sourceHarness();
    const cases: [Parameters<DeploymentService['deploy']>[2], NodeScriptRunMessage['script']['checkout']][] = [
      [{ branch: 'release/1.2' }, { branch: 'release/1.2' }],
      [{ tag: 'v1.2.0' }, { tag: 'v1.2.0' }],
      [{ commit: { lib: SHA } }, { commits: { lib: SHA } }],
    ];
    for (const [source, checkout] of cases) {
      const d = h.service.deploy(h.env.id, 'owner', source);
      expect(d.source).toEqual(source);
      await h.run(d);
      expect(h.sent.at(-1)!.script.checkout).toEqual(checkout);
      expect(h.service.deployment(d.id)).toMatchObject({ status: 'succeeded', source, commits: { app: 'abc' } });
    }
    expect(h.logs).toContain('source: tag v1.2.0 (repos without it: their merge branch)');
    // A previous deployment: exactly the commits it recorded.
    const prev = h.service.deployments('shop').at(-1)!;
    const again = h.service.deploy(h.env.id, 'owner', { deployment: prev.id });
    await h.run(again);
    expect(h.sent.at(-1)!.script.checkout).toEqual({ commits: { app: 'abc' } });
    // Without a source: the merge branch heads, no checkout on the wire, source null.
    const plain = h.service.deploy(h.env.id, 'owner');
    expect(plain.source).toBeNull();
    await h.run(plain);
    expect(h.sent.at(-1)!.script).not.toHaveProperty('checkout');
  });

  it('a source that cannot be deployed is refused before anything is queued or asked', () => {
    const h = sourceHarness();
    expect(() => h.service.deploy(h.env.id, 'owner', { commit: { nope: SHA } })).toThrow(
      'the project has no repo nope (repos: app, lib)',
    );
    expect(() => h.service.deploy(h.env.id, 'owner', { deployment: '01JNOTADEPLOYMENT000000000' })).toThrow(
      /deployment 01JNOTADEPLOYMENT000000000 not found in this project/,
    );
    // A deployment that never checked out (rejected, failed before the node) has no commits to re-deploy.
    const gated = h.service.create(
      'shop',
      { name: 'prod', gate: 'approval', deploy: { kind: 'script', command: 'x' } },
      'owner',
    );
    const pending = h.service.deploy(gated.id, 'owner');
    expect(() => h.service.deploy(h.env.id, 'owner', { deployment: pending.id })).toThrow(
      /recorded no commits: it never checked out/,
    );
    expect(h.service.deployments('shop').filter((d) => d.environment === 'dev')).toEqual([]);
    expect(h.sent).toEqual([]);
  });

  it('a gated deployment says in the approval what it deploys', () => {
    const asked: string[] = [];
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    db.repos.repos.create({
      provider_access: true,
      project_id: project.id,
      name: 'app',
      role: 'workspace',
      remote: 'http://git/app.git',
    } as never);
    const service = new DeploymentService({
      repos: db.repos,
      jobs: { enqueue: () => ({ job: { id: '01JJOB00000000000000000001' } as Job, created: true }) },
      askApproval: ({ context }) => {
        asked.push(context);
        return '01JITEM0000000000000000001';
      },
      reportFailure: () => undefined,
    });
    const env = service.create(
      'shop',
      { name: 'prod', gate: 'approval', deploy: { kind: 'script', command: 'x' } },
      'owner',
    );
    service.deploy(env.id, 'owner', { commit: { app: SHA } });
    expect(asked[0]).toContain(`Approve to deploy app at ${SHA.slice(0, 12)} (other repos: their merge branch)`);
  });

  it('a source needs a node of protocol 32 (an older one would deploy the heads)', async () => {
    const h = sourceHarness([{ ...NODE, proto: 31 }]);
    const d = h.service.deploy(h.env.id, 'owner', { tag: 'v1' });
    await expect(h.run(d)).rejects.toThrow('no connected node can run deployments (needs a ready node of protocol 32)');
    // Without a source the old node still deploys.
    await h.run(h.service.deploy(h.env.id, 'owner'));
    expect(h.sent).toHaveLength(1);
  });

  it('the API takes the source; the schema refuses mixed or malformed ones', async () => {
    const { DeploySource } = await import('@vibem/shared');
    expect(DeploySource.safeParse({ tag: 'prod-20261201-1200' }).success).toBe(true);
    expect(DeploySource.safeParse({ tag: 'v1', branch: 'main' }).success).toBe(false);
    expect(DeploySource.safeParse({ branch: '-x' }).success).toBe(false);
    expect(DeploySource.safeParse({ branch: 'a/../b' }).success).toBe(false);
    expect(DeploySource.safeParse({ commit: { app: 'xyz' } }).success).toBe(false);
    expect(DeploySource.safeParse({ commit: {} }).success).toBe(false);
  });
});

describe('rollback (VM-256)', () => {
  function rollbackHarness() {
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const ran: { command: string; checkout?: unknown }[] = [];
    let n = 0;
    const asked: { title: string; context: string }[] = [];
    const service = new DeploymentService({
      repos: db.repos,
      jobs: { enqueue: () => ({ job: { id: `01JJOB${String(++n).padStart(20, '0')}` } as Job, created: true }) },
      executor: {
        execute: (_ctx, params) => {
          ran.push({ command: params.command, ...(params.checkout ? { checkout: params.checkout } : {}) });
          return Promise.resolve({ commits: { app: `${'c'.repeat(39)}${ran.length}` } });
        },
      },
      askApproval: (a) => {
        asked.push(a);
        return '01JITEM0000000000000000001';
      },
      reportFailure: () => undefined,
    });
    const logs: string[] = [];
    const run = (d: Deployment) =>
      service.runner()({
        job: { id: d.job_id } as Job,
        params: { deployment_id: d.id },
        attempt: 1,
        signal: new AbortController().signal,
        progress: () => undefined,
        log: (l: string) => logs.push(l),
      } as unknown as JobContext);
    const env = service.create('shop', { name: 'dev', deploy: { kind: 'script', command: 'deploy v1' } }, 'owner');
    return { project, service, ran, asked, logs, run, env };
  }

  it('restores the deployment before the current one: its commits with the environment version it ran with', async () => {
    const h = rollbackHarness();
    const first = h.service.deploy(h.env.id, 'owner');
    await h.run(first);
    h.service.patch(h.env.id, { deploy: { kind: 'script', command: 'deploy v2' } }, undefined, 'owner');
    const second = h.service.deploy(h.env.id, 'owner');
    await h.run(second);
    expect(h.service.deployment(first.id).environment_version).toBe(1);
    expect(h.service.deployment(second.id).environment_version).toBe(2);
    const back = h.service.rollback(h.env.id, 'owner');
    expect(back).toMatchObject({ rollback_of: first.id, source: { deployment: first.id }, environment_version: 1 });
    await h.run(back);
    expect(h.ran.at(-1)).toEqual({
      command: 'deploy v1',
      checkout: { commits: h.service.deployment(first.id).commits },
    });
    expect(h.service.deployment(back.id)).toMatchObject({ status: 'succeeded', environment_version: 1 });
    expect(h.logs).toContain(`rollback to deployment ${first.id} with environment version 1`);
    // The environment itself is unchanged; the history keeps both versions.
    expect(h.service.get(h.env.id).deploy.command).toBe('deploy v2');
    expect(db.repos.history.list('environment', h.env.id).map((r) => [r.version, r.op])).toEqual([
      [2, 'update'],
      [1, 'create'],
    ]);
    // Rolled back once, the default target is again the one before the newest succeeded (now: second).
    expect(h.service.rollback(h.env.id, 'owner').rollback_of).toBe(second.id);
  });

  it('--to a succeeded deployment of the environment; refused otherwise, and with nothing earlier', async () => {
    const h = rollbackHarness();
    expect(() => h.service.rollback(h.env.id, 'owner')).toThrow(
      'dev has no earlier succeeded deployment to roll back to (none)',
    );
    const first = h.service.deploy(h.env.id, 'owner');
    await h.run(first);
    expect(() => h.service.rollback(h.env.id, 'owner')).toThrow(/\(only the current one\)/);
    const again = h.service.rollback(h.env.id, 'owner', first.id);
    expect(again.rollback_of).toBe(first.id);
    await h.run(again);
    const other = h.service.create('shop', { name: 'prod', deploy: { kind: 'script', command: 'x' } }, 'owner');
    expect(() => h.service.rollback(other.id, 'owner', first.id)).toThrow(
      `deployment ${first.id} is not a deployment of prod`,
    );
    db.repos.environments.updateDeployment(again.id, { status: 'failed' });
    expect(() => h.service.rollback(h.env.id, 'owner', again.id)).toThrow(/did not succeed \(failed\)/);
  });

  it('a target from before environment versions runs with the current settings and says so', async () => {
    const h = rollbackHarness();
    const old = h.service.deploy(h.env.id, 'owner');
    await h.run(old);
    db.repos.environments.updateDeployment(old.id, { environment_version: null });
    await h.run(h.service.deploy(h.env.id, 'owner'));
    const back = h.service.rollback(h.env.id, 'owner');
    expect(back.environment_version).toBeNull();
    await h.run(back);
    expect(h.logs).toContain('the restored deployment recorded no environment version: current settings');
  });

  it('the gate applies: a gated environment asks first, naming what it restores', async () => {
    const h = rollbackHarness();
    const prod = h.service.create('shop', { name: 'prod', deploy: { kind: 'script', command: 'p' } }, 'owner');
    for (let i = 0; i < 2; i++) await h.run(h.service.deploy(prod.id, 'owner'));
    const target = h.service.deployments('shop').filter((d) => d.environment === 'prod')[1]!;
    h.service.patch(prod.id, { gate: 'approval' }, undefined, 'owner');
    const back = h.service.rollback(prod.id, 'controller:x');
    expect(back.status).toBe('pending_approval');
    expect(h.asked[0]!.title).toBe('Roll back shop in prod?');
    expect(h.asked[0]!.context).toContain(
      `Approve to roll back to deployment ${target.id}: its commits with environment version 1`,
    );
  });
});

describe('health checks on the node (VM-258)', () => {
  function healthHarness(nodeHealth: HealthCheckResult[] | undefined, statuses: number[] = []) {
    db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const sent: unknown[] = [];
    let t = 0;
    const service = new DeploymentService({
      repos: db.repos,
      jobs: { enqueue: () => ({ job: { id: '01JJOB00000000000000000001' } as Job, created: true }) },
      executor: {
        execute: (_ctx, params) => {
          sent.push(params.health_checks);
          return Promise.resolve({ commits: { app: 'abc' }, ...(nodeHealth ? { health: nodeHealth } : {}) });
        },
      },
      askApproval: () => 'item',
      reportFailure: () => undefined,
      fetch: (async () => new Response('', { status: statuses.shift() ?? 503 })) as typeof fetch,
      now: () => t,
      sleep: async (ms) => void (t += ms),
    });
    const logs: string[] = [];
    const run = (d: Deployment) =>
      service.runner()({
        job: { id: 'J' } as Job,
        params: { deployment_id: d.id },
        attempt: 1,
        signal: new AbortController().signal,
        progress: () => undefined,
        log: (l: string) => logs.push(l),
      } as unknown as JobContext);
    return { service, sent, logs, run };
  }
  const nodeCheck = (ok: boolean, detail: string): HealthCheckResult => ({
    by: 'node',
    kind: 'http',
    target: 'http://127.0.0.1:3100/api/v1/health',
    ok,
    detail,
    duration_ms: 12,
  });
  const checks = [{ kind: 'http' as const, url: 'http://127.0.0.1:3100/api/v1/health' }];

  it('node checks travel with the job; their results and the master URL check are stored in order', async () => {
    const h = healthHarness([nodeCheck(true, 'HTTP 200')], [200]);
    const env = h.service.create(
      'shop',
      { name: 'dev', deploy: { kind: 'script', command: 'x' }, health: { url: 'http://dev.lan/health', checks } },
      'owner',
    );
    const d = h.service.deploy(env.id, 'owner');
    await h.run(d);
    expect(h.sent).toEqual([checks]);
    const done = h.service.deployment(d.id);
    expect(done.status).toBe('succeeded');
    expect(done.health.map((r) => [r.by, r.kind, r.target, r.ok, r.detail])).toEqual([
      ['node', 'http', 'http://127.0.0.1:3100/api/v1/health', true, 'HTTP 200'],
      ['master', 'http', 'http://dev.lan/health', true, 'HTTP 200'],
    ]);
    expect(h.logs).toContain('health (node) http http://127.0.0.1:3100/api/v1/health: ok — HTTP 200');
  });

  it('a failed node check fails the deployment (the master check is not run)', async () => {
    const h = healthHarness([nodeCheck(false, 'no answer after 60 s')]);
    const env = h.service.create(
      'shop',
      { name: 'dev', deploy: { kind: 'script', command: 'x' }, health: { url: 'http://dev.lan/health', checks } },
      'owner',
    );
    const d = h.service.deploy(env.id, 'owner');
    await expect(h.run(d)).rejects.toThrow(
      'health check on the node failed: http http://127.0.0.1:3100/api/v1/health: no answer after 60 s',
    );
    expect(h.service.deployment(d.id)).toMatchObject({ status: 'failed', health: [{ by: 'node', ok: false }] });
  });

  it('master URL check timeout is a stored result; a node that does not report its checks fails the deployment', async () => {
    const m = healthHarness(undefined, [502]);
    const env = m.service.create(
      'shop',
      {
        name: 'web',
        deploy: { kind: 'script', command: 'x' },
        health: { url: 'http://web.lan/h', timeout_seconds: 4 },
      },
      'owner',
    );
    const d = m.service.deploy(env.id, 'owner');
    await expect(m.run(d)).rejects.toThrow(/health check of http:\/\/web.lan\/h failed/);
    expect(m.service.deployment(d.id).health).toEqual([
      expect.objectContaining({ by: 'master', ok: false, detail: 'HTTP 503 (expected HTTP 200)' }),
    ]);
    const node = m.service.create(
      'shop',
      { name: 'old', deploy: { kind: 'script', command: 'x' }, health: { checks } },
      'owner',
    );
    await expect(m.run(m.service.deploy(node.id, 'owner'))).rejects.toThrow(/did not report its health checks/);
  });

  it('a health check needs a url or node checks', async () => {
    const { HealthCheck } = await import('@vibem/shared');
    expect(HealthCheck.safeParse({}).success).toBe(false);
    expect(HealthCheck.safeParse({ checks: [] }).success).toBe(false);
    expect(HealthCheck.safeParse({ checks: [{ kind: 'command', command: 'curl -fs localhost' }] }).success).toBe(true);
    expect(HealthCheck.safeParse({ checks: [{ kind: 'command', command: '' }] }).success).toBe(false);
  });
});

describe('environment vars and secret scope (VM-259)', () => {
  it('the job gets the environment (id, gate) and its vars; a rollback the vars of then', async () => {
    db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const sent: unknown[] = [];
    let n = 0;
    const service = new DeploymentService({
      repos: db.repos,
      jobs: { enqueue: () => ({ job: { id: `01JJOB${String(++n).padStart(20, '0')}` } as Job, created: true }) },
      executor: {
        execute: (_ctx, params) => {
          sent.push(params.environment);
          return Promise.resolve({ commits: { app: `${'a'.repeat(39)}${n}` } });
        },
      },
      askApproval: () => 'item',
      reportFailure: () => undefined,
    });
    const run = (d: Deployment) =>
      service.runner()({
        job: { id: d.job_id } as Job,
        params: { deployment_id: d.id },
        attempt: 1,
        signal: new AbortController().signal,
        progress: () => undefined,
        log: () => undefined,
      } as unknown as JobContext);
    const env = service.create(
      'shop',
      { name: 'dev', deploy: { kind: 'script', command: 'x' }, vars: { APP_MODE: 'one' } },
      'owner',
    );
    expect(env.vars).toEqual({ APP_MODE: 'one' });
    await run(service.deploy(env.id, 'owner'));
    service.patch(env.id, { vars: { APP_MODE: 'two' } }, undefined, 'owner');
    await run(service.deploy(env.id, 'owner'));
    expect(sent).toEqual([
      { id: env.id, gated: false, vars: { APP_MODE: 'one' } },
      { id: env.id, gated: false, vars: { APP_MODE: 'two' } },
    ]);
    await run(service.rollback(env.id, 'owner'));
    expect(sent.at(-1)).toEqual({ id: env.id, gated: false, vars: { APP_MODE: 'one' } });
  });

  it('reserved and malformed variable names are refused', async () => {
    const { EnvironmentCreate } = await import('@vibem/shared');
    const body = (vars: Record<string, string>) => ({ name: 'dev', deploy: { kind: 'script', command: 'x' }, vars });
    expect(EnvironmentCreate.safeParse(body({ APP_MODE: 'x' })).success).toBe(true);
    for (const bad of ['DOCKER_HOST', 'VIBEM_API', 'GIT_DIR', 'lower', '1X']) {
      expect(EnvironmentCreate.safeParse(body({ [bad]: 'x' })).success, bad).toBe(false);
    }
  });
});

describe('runs deploy themselves (VM-260)', () => {
  it('a run deploys an ungated environment by default; off, or a gated one by default, is refused', () => {
    const h = harness();
    const dev = h.service.create('shop', { name: 'dev', deploy: { kind: 'script', command: 'd' } }, 'owner');
    expect(dev.runs_may_deploy).toBeNull();
    const d = h.service.deploy(dev.id, 'run:01JRUN00000000000000000001');
    expect(d).toMatchObject({ status: 'queued', triggered_by: 'run:01JRUN00000000000000000001' });
    expect(h.asked).toEqual([]);
    // Turned off by the owner: refused before anything is recorded.
    h.service.patch(dev.id, { runs_may_deploy: false }, undefined, 'owner');
    expect(() => h.service.deploy(dev.id, 'run:R')).toThrow(/runs may not deploy dev \(runs_may_deploy is off\)/);
    // A gated environment: runs may not by default, the owner and a controller still may.
    const prod = h.service.create(
      'shop',
      { name: 'prod', gate: 'approval', deploy: { kind: 'script', command: 'p' } },
      'owner',
    );
    let err: unknown;
    try {
      h.service.deploy(prod.id, 'run:R');
    } catch (e) {
      err = e;
    }
    expect(err).toMatchObject({ statusCode: 403, details: { reason: 'runs_may_not_deploy' } });
    expect((err as Error).message).toMatch(/gate approval: the owner turns runs_may_deploy on/);
    expect(h.service.deploy(prod.id, 'controller:x').status).toBe('pending_approval');
    expect(h.queued).toHaveLength(1);
  });

  it('a gated environment with runs_may_deploy on opens the approval item; the run waits for it', () => {
    const h = harness();
    const prod = h.service.create(
      'shop',
      { name: 'prod', gate: 'approval', runs_may_deploy: true, deploy: { kind: 'script', command: 'p' } },
      'owner',
    );
    const d = h.service.deploy(prod.id, 'run:R');
    expect(d).toMatchObject({ status: 'pending_approval', inbox_item_id: '01JITEM0000000000000000001' });
    expect(h.asked).toEqual(['Deploy shop to prod?']);
    expect(h.queued).toEqual([]);
    h.service.onEvent({
      type: 'inbox.answered',
      data: {
        id: d.inbox_item_id,
        type: 'approval',
        gate: DEPLOY_GATE,
        project_id: h.project.id,
        answer: { option: 'approve', by: 'owner' },
      },
    });
    expect(h.service.deployment(d.id).status).toBe('queued');
  });

  it("a run's deployment gets only the environment's own secrets (vault scope like a gated one)", async () => {
    db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const sent: unknown[] = [];
    let n = 0;
    const service = new DeploymentService({
      repos: db.repos,
      jobs: { enqueue: () => ({ job: { id: `01JJOB${String(++n).padStart(20, '0')}` } as Job, created: true }) },
      executor: {
        execute: (_ctx, params) => {
          sent.push(params.environment);
          return Promise.resolve({ commits: { app: 'a'.repeat(40) } });
        },
      },
      askApproval: () => 'item',
      reportFailure: () => undefined,
    });
    const run = (d: Deployment) =>
      service.runner()({
        job: { id: d.job_id } as Job,
        params: { deployment_id: d.id },
        attempt: 1,
        signal: new AbortController().signal,
        progress: () => undefined,
        log: () => undefined,
      } as unknown as JobContext);
    const env = service.create('shop', { name: 'dev', deploy: { kind: 'script', command: 'x' } }, 'owner');
    await run(service.deploy(env.id, 'owner'));
    await run(service.deploy(env.id, 'run:R'));
    expect(sent).toEqual([
      { id: env.id, gated: false, vars: {} },
      { id: env.id, gated: true, vars: {} },
    ]);
  });
});

describe('renaming an environment (task VM-103)', () => {
  it("moves the project's deploy rules and schedules along; the old name still deploys until it is taken", () => {
    const h = harness();
    const other = db.repos.projects.create({ slug: 'cafe', name: 'Cafe' });
    const deploy = { kind: 'script' as const, command: 'true' };
    const staging = h.service.create('shop', { name: 'staging', deploy }, 'owner');
    h.service.create('shop', { name: 'prod', deploy }, 'owner');
    h.service.create('cafe', { name: 'staging', deploy }, 'owner');
    const when = { events: ['run.ended'] };
    const rule = db.repos.automations.create({
      project_id: h.project.id,
      name: 'ship',
      when,
      then: { kind: 'deploy', environment: 'staging' },
    });
    const prodRule = db.repos.automations.create({
      project_id: h.project.id,
      name: 'ship prod',
      when,
      then: { kind: 'deploy', environment: 'prod' },
    });
    const cafeRule = db.repos.automations.create({
      project_id: other.id,
      name: 'ship',
      when,
      then: { kind: 'deploy', environment: 'staging' },
    });
    const nightly = db.repos.schedules.create({
      project_id: h.project.id,
      name: 'nightly',
      cron: '0 3 * * *',
      action: { kind: 'deploy', environment: 'staging' },
    });

    expect(() => h.service.patch(staging.id, { name: 'prod' }, undefined, 'owner')).toThrow(/already exists/);
    expect(() => h.service.patch(staging.id, { name: 'stage' }, [staging.version + 5], 'owner')).toThrow();
    const renamed = h.service.patch(staging.id, { name: 'stage', url: 'http://stage.lan' }, undefined, 'owner');
    expect(renamed).toMatchObject({ id: staging.id, name: 'stage', url: 'http://stage.lan' });

    // References in the project follow; other environments and other projects' rules stay.
    expect(db.repos.automations.get(rule.id)?.then).toEqual({ kind: 'deploy', environment: 'stage' });
    expect(db.repos.automations.get(prodRule.id)?.then).toEqual({ kind: 'deploy', environment: 'prod' });
    expect(db.repos.automations.get(cafeRule.id)?.then).toEqual({ kind: 'deploy', environment: 'staging' });
    expect(db.repos.schedules.get(nightly.id)?.action).toEqual({ kind: 'deploy', environment: 'stage' });

    const [event] = db.repos.events.list({ type: 'environment.renamed' });
    expect(event).toMatchObject({
      project_id: h.project.id,
      actor: 'owner',
      data: { environment_id: staging.id, from: 'staging', name: 'stage' },
    });

    // The old name (an automation written before the rename) still deploys the renamed environment.
    expect(h.service.deployByName(h.project.id, 'staging', 'automation:x')).toMatchObject({
      environment_id: staging.id,
      environment: 'stage',
    });
    expect(() => h.service.deployByName(h.project.id, 'nope', 'owner')).toThrow(/not found/);
    // Once another environment takes the name, it is that one's.
    const fresh = h.service.create('shop', { name: 'staging', deploy }, 'owner');
    expect(h.service.deployByName(h.project.id, 'staging', 'owner').environment_id).toBe(fresh.id);
    // Unchanged names publish no rename.
    h.service.patch(fresh.id, { name: 'staging' }, undefined, 'owner');
    expect(db.repos.events.list({ type: 'environment.renamed' })).toHaveLength(1);
  });
});

describe('environments API (task 160)', () => {
  let app: FastifyInstance;
  let dir: string;
  let owner: string;
  let ctl: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'vibem-envs-'));
    const tokens = new TokenService({ repos: db.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: dir }),
      logger: pino({ level: 'silent' }),
      db,
      tokens,
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const api = (method: string, url: string, payload?: unknown, token = owner) =>
    app.inject({
      method: method as never,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${token}` },
      ...(payload !== undefined ? { payload: payload as never } : {}),
    });
  const until = async (cond: () => boolean) => {
    const end = Date.now() + 5000;
    while (!cond()) {
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  it('CRUD (owner), deploy (owner or controller), gated approval through the inbox, failure without a node', async () => {
    const created = await api('POST', '/projects/shop/environments', {
      name: 'prod',
      gate: 'approval',
      url: 'https://shop.example',
      deploy: { kind: 'script', command: 'scripts/deploy.sh prod', timeout_minutes: 5 },
    });
    expect(created.statusCode, created.body).toBe(201);
    const env = created.json() as Environment;
    expect(
      (await api('POST', '/projects/shop/environments', { name: 'Bad Name', deploy: env.deploy })).statusCode,
    ).toBe(400);
    expect((await api('POST', '/projects/shop/environments', { name: 'x', deploy: env.deploy }, ctl)).statusCode).toBe(
      403,
    );
    expect((await api('GET', '/projects/shop/environments', undefined, ctl)).json().items).toHaveLength(1);
    expect((await api('PATCH', `/environments/${env.id}`, { url: null })).json()).toMatchObject({
      url: null,
      version: 2,
    });

    // Environments have entity history (VM-256): versions listed, a revert restores the URL as a new version.
    const versions = (await api('GET', `/history?entity=environment&id=${env.id}`)).json().items as {
      version: number;
    }[];
    expect(versions.map((v) => v.version)).toEqual([2, 1]);
    const reverted = await api('POST', '/history/revert', { entity: 'environment', id: env.id, version: 1 });
    expect(reverted.statusCode, reverted.body).toBe(200);
    expect((await api('GET', `/projects/shop/environments`)).json().items[0]).toMatchObject({
      url: 'https://shop.example',
      version: 3,
    });
    // A malformed source is a 400 before anything is created (VM-255).
    const bad = await api('POST', `/environments/${env.id}/deploy`, { source: { tag: 'v1', branch: 'main' } });
    expect(bad.statusCode, bad.body).toBe(400);
    // A controller asks; the owner approves in the inbox; with no node the deployment fails visibly.
    const asked = await api('POST', `/environments/${env.id}/deploy`, { source: { tag: 'v1.0' } }, ctl);
    expect(asked.statusCode, asked.body).toBe(202);
    const d = asked.json() as Deployment;
    expect(d.status).toBe('pending_approval');
    expect(d.source).toEqual({ tag: 'v1.0' });
    expect((await api('POST', `/environments/${env.id}/deploy`)).statusCode).toBe(409);
    const item = db.repos.inbox.get(d.inbox_item_id!)!;
    expect(item).toMatchObject({ type: 'approval', gate: DEPLOY_GATE, title: 'Deploy shop to prod?' });
    const answered = await api('POST', `/inbox/${item.id}/answer`, { option: 'approve' });
    expect(answered.statusCode, answered.body).toBe(200);
    await until(() => db.repos.environments.deployment(d.id)!.status === 'failed');
    expect(db.repos.environments.deployment(d.id)!.error).toMatch(/no connected node can run deployments/);
    expect(db.repos.inbox.list({ status: 'open' }).map((i) => i.title)).toContain('Deployment of shop to prod failed');
    const list = (await api('GET', '/projects/shop/deployments', undefined, ctl)).json().items as Deployment[];
    expect(list.map((x) => x.id)).toEqual([d.id]);
    expect((await api('GET', `/deployments/${d.id}`)).json()).toMatchObject({
      status: 'failed',
      triggered_by: expect.stringMatching(/^controller/),
    });
    expect((await api('DELETE', `/environments/${env.id}`)).statusCode).toBe(200);
    expect((await api('GET', `/deployments/${d.id}`)).statusCode).toBe(404);
  });

  it('records an external deployment without a job (VM-261); run and controller tokens are refused', async () => {
    const project = db.repos.projects.get(db.repos.projects.resolve('shop')!.id)!;
    db.repos.repos.create({
      provider_access: true,
      project_id: project.id,
      name: 'app',
      role: 'workspace',
      remote: 'http://git/app.git',
    } as never);
    const env = (
      await api('POST', '/projects/shop/environments', {
        name: 'prod',
        gate: 'approval',
        deploy: { kind: 'script', command: 'exit 1' },
      })
    ).json() as Environment;
    const sha = 'd'.repeat(40);
    const body = { commits: { app: sha }, status: 'succeeded', artifact: 'vibemachine:prod-dddddddddddd' };
    const run = db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
    } as never);
    const tokens = new TokenService({ repos: db.repos });
    const runToken = tokens.create({ scope: `run:${run.id}` }).secret;
    expect((await api('POST', `/environments/${env.id}/deployments/record`, body, runToken)).statusCode).toBe(403);
    expect((await api('POST', `/environments/${env.id}/deployments/record`, body, ctl)).statusCode).toBe(403);
    const unknown = await api('POST', `/environments/${env.id}/deployments/record`, { ...body, commits: { lib: sha } });
    expect(unknown.statusCode).toBe(400);
    const res = await api('POST', `/environments/${env.id}/deployments/record`, {
      ...body,
      started_at: '2026-12-01T12:00:00.000Z',
      ended_at: '2026-12-01T12:04:00.000Z',
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toMatchObject({
      status: 'succeeded',
      source: { external: { artifact: 'vibemachine:prod-dddddddddddd' } },
      commits: { app: sha },
      job_id: null,
      inbox_item_id: null,
      started_at: '2026-12-01T12:00:00.000Z',
      ended_at: '2026-12-01T12:04:00.000Z',
      environment_version: 1,
    });
    // Nothing queued, nothing asked: no job, no approval item; a gated environment does not matter for a record.
    expect(db.repos.jobs.list({ kind: 'deployment' })).toEqual([]);
    expect(db.repos.inbox.list({ status: 'open' }).filter((i) => i.type === 'approval')).toEqual([]);
    // A failed run is recorded with its error.
    const failed = await api('POST', `/environments/${env.id}/deployments/record`, {
      commits: { app: 'e'.repeat(40) },
      status: 'failed',
      error: 'smoke test failed',
    });
    expect(failed.json()).toMatchObject({ status: 'failed', error: 'smoke test failed' });
  });

  it('run tokens (VM-260): list, deploy where runs_may_deploy holds, read the deployment; 403 otherwise', async () => {
    const project = db.repos.projects.get(db.repos.projects.resolve('shop')!.id)!;
    const run = db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
    } as never);
    const runToken = new TokenService({ repos: db.repos }).create({ scope: `run:${run.id}` }).secret;
    const dev = (
      await api('POST', '/projects/shop/environments', { name: 'dev', deploy: { kind: 'script', command: 'd' } })
    ).json() as Environment;
    expect(dev.runs_may_deploy).toBeNull();
    const prod = (
      await api('POST', '/projects/shop/environments', {
        name: 'prod',
        gate: 'approval',
        deploy: { kind: 'script', command: 'p' },
      })
    ).json() as Environment;
    expect((await api('GET', '/projects/shop/environments', undefined, runToken)).json().items).toHaveLength(2);
    const refused = await api('POST', `/environments/${prod.id}/deploy`, {}, runToken);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error).toMatchObject({ details: { reason: 'runs_may_not_deploy' } });
    const ok = await api('POST', `/environments/${dev.id}/deploy`, {}, runToken);
    expect(ok.statusCode, ok.body).toBe(202);
    const d = ok.json() as Deployment;
    expect(d.triggered_by).toBe(`run:${run.id}`);
    const read = await api('GET', `/deployments/${d.id}`, undefined, runToken);
    expect(read.statusCode, read.body).toBe(200);
    expect((await api('GET', '/projects/shop/deployments', undefined, runToken)).json().items).toHaveLength(1);
    // The owner turns it on for the gated one: the run asks, the approval item waits; null = the default again.
    const on = await api('PATCH', `/environments/${prod.id}`, { runs_may_deploy: true });
    expect(on.json()).toMatchObject({ runs_may_deploy: true });
    const gated = await api('POST', `/environments/${prod.id}/deploy`, {}, runToken);
    expect(gated.json()).toMatchObject({ status: 'pending_approval' });
    expect((await api('PATCH', `/environments/${prod.id}`, { runs_may_deploy: null })).json().runs_may_deploy).toBe(
      null,
    );
    // Rollback and environment changes stay the owner's (and controllers').
    expect((await api('POST', `/environments/${dev.id}/rollback`, {}, runToken)).statusCode).toBe(403);
    expect((await api('PATCH', `/environments/${dev.id}`, { runs_may_deploy: false }, runToken)).statusCode).toBe(403);
    // Another project's environment is out of reach.
    db.repos.projects.create({ slug: 'other', name: 'Other' });
    const foreign = (
      await api('POST', '/projects/other/environments', { name: 'dev', deploy: { kind: 'script', command: 'd' } })
    ).json() as Environment;
    expect((await api('POST', `/environments/${foreign.id}/deploy`, {}, runToken)).statusCode).toBe(403);
  });

  it('removing an environment closes its pending approval; approving it afterwards is 409 (task 434)', async () => {
    const env = (
      await api('POST', '/projects/shop/environments', {
        name: 'staging',
        gate: 'approval',
        deploy: { kind: 'script', command: 'scripts/deploy.sh staging', timeout_minutes: 5 },
      })
    ).json() as Environment;
    const d = (await api('POST', `/environments/${env.id}/deploy`)).json() as Deployment;
    expect(d.status).toBe('pending_approval');
    expect((await api('DELETE', `/environments/${env.id}`)).statusCode).toBe(200);
    const item = db.repos.inbox.get(d.inbox_item_id!)!;
    expect(item.status).toBe('resolved');
    expect(item.thread.at(-1)?.text).toMatch(/environment staging was removed by owner/);
    const approve = await api('POST', `/inbox/${item.id}/answer`, { option: 'approve' });
    expect(approve.statusCode).toBe(409);
    expect(approve.json()).toMatchObject({ error: { code: 'invalid_transition' } });
    const types = db.repos.events.list({ order: 'asc' }).map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(['deployment.rejected', 'inbox.resolved', 'environment.deleted']));
    expect(db.repos.jobs.list({}).filter((j) => j.kind === 'deployment')).toEqual([]);
  });
});
