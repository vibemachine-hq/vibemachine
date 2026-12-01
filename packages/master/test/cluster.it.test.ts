// Cluster integration test (task VM-265, part 1 of VM-197): run by scripts/cluster-it.sh, which starts a throwaway
// master from this tree and passes its URL, an owner token and how to start node containers (base image, overlay of
// this tree's build, network, label). Skipped unless VIBEM_IT_CLUSTER=1. Node containers are memory-capped, labelled
// and removed by the script's EXIT trap (and here after each test).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const env = process.env;
const enabled = env.VIBEM_IT_CLUSTER === '1';
const url = env.VIBEM_IT_CLUSTER_URL ?? '';
const token = env.VIBEM_IT_CLUSTER_TOKEN ?? '';
const CLI = join(import.meta.dirname, '..', '..', 'cli', 'dist', 'bundle', 'vibem.mjs');
const started: string[] = [];

afterAll(() => {
  for (const name of started) {
    try {
      execFileSync('docker', ['rm', '-f', '-v', name], { stdio: 'ignore' });
    } catch {
      // Already gone; the script's trap removes the rest.
    }
  }
});

async function api<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(`${url}/api/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as T };
}

/** The `vibem` CLI of this tree against the cluster's master. */
function vibem(...args: string[]): string {
  return execFileSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: { ...env, VIBEM_API: url, VIBEM_TOKEN: token },
    timeout: 30_000,
  });
}

/** A node container from the base image with this tree's build copied over it (create → cp → start). */
function startNode(n: string, join: { token: string; ca: string }): string {
  const name = `${env.VIBEM_IT_CLUSTER_NODE_PREFIX}-${n}${env.VIBEM_IT_CLUSTER_SUFFIX ?? ''}`;
  const master = `https://${env.VIBEM_IT_CLUSTER_MASTER}:3100`;
  const id = execFileSync(
    'docker',
    [
      'create',
      '--name',
      name,
      '--network',
      env.VIBEM_IT_CLUSTER_NET!,
      '--label',
      env.VIBEM_IT_CLUSTER_LABEL!,
      '--memory',
      '256m',
      '--memory-swap',
      '256m',
      '--pids-limit',
      '256',
      '-e',
      'VIBEM_ROLE=node',
      '-e',
      `VIBEM_MASTER_URL=${master}`,
      '-e',
      `VIBEM_JOIN_TOKEN=${join.token}`,
      '-e',
      `VIBEM_JOIN_CA_SHA256=${join.ca}`,
      '-e',
      `VIBEM_NODE_NAME=it-${n}`,
      '-e',
      'HOME=/data',
      // No Docker socket in the cluster's nodes: they must not touch the host's containers.
      '-e',
      'VIBEM_NODE_REAP_ORPHANS=0',
      // Runs replay a recorded Codex transcript (test-only replay mode, task VM-266); each holds its node 20 s.
      '-e',
      'VIBEM_TESTING=1',
      '-e',
      'VIBEM_TEST_FAKE_RUNTIME=/app/test-fixtures/codex.jsonl',
      '-e',
      'VIBEM_TEST_FAKE_RUNTIME_DELAY_MS=20000',
      env.VIBEM_IT_CLUSTER_IMAGE!,
    ],
    { encoding: 'utf8' },
  ).trim();
  started.push(name);
  execFileSync('docker', ['cp', '-', `${id}:/`], { input: readFileSync(env.VIBEM_IT_CLUSTER_OVERLAY!) });
  execFileSync('docker', ['start', id], { stdio: 'ignore' });
  return name;
}

/** stdout and stderr of a container (the node logs to stderr). */
const logs = (name: string) => {
  try {
    return execFileSync('sh', ['-c', `docker logs --tail 50 ${name} 2>&1`], { encoding: 'utf8' });
  } catch (err) {
    return String((err as Error).message);
  }
};

async function until<T>(
  fn: () => Promise<T | undefined> | T | undefined,
  why: () => string = () => '',
  ms = 90_000,
): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out ${why()}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

interface Created {
  token: { id: string };
  secret: string;
  ca_fingerprint: string | null;
}
interface NodeRow {
  id: string;
  name: string;
  status: string;
  arch: string;
}

describe.skipIf(!enabled)('cluster: master + 2 nodes from this tree (VM-265)', () => {
  it(
    'nodes join with the CA pin and show ready; a wrong pin is refused; join tokens are listed and revoked',
    { timeout: 300_000 },
    async () => {
      const create = async (name: string) => {
        const r = await api<Created>('POST', '/nodes/tokens', { name });
        expect(r.status, JSON.stringify(r.body)).toBe(201);
        expect(r.body.ca_fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
        return r.body;
      };
      const t1 = await create('it-node-1');
      const t2 = await create('it-node-2');

      // vibem node token ls lists both unused tokens; rm revokes one that is never used (VM-181 part 4).
      const spare = await create('it-spare');
      const listed = vibem('node', 'token', 'ls');
      expect(listed).toContain('it-node-1');
      expect(listed).toContain('it-spare');
      vibem('node', 'token', 'rm', spare.token.id);
      expect(vibem('node', 'token', 'ls')).not.toContain('it-spare');

      // A wrong pin: the node refuses the master's certificate and never joins (its token stays unused).
      const wrong = `sha256:${'0'.repeat(64)}`;
      const bad = startNode('bad', { token: t2.secret, ca: wrong });
      const badLog = await until(
        () => {
          const l = logs(bad);
          return /ca_mismatch/.test(l) ? l : undefined;
        },
        () => logs(bad),
      );
      expect(badLog).toMatch(/join failed: ca_mismatch/);
      execFileSync('docker', ['rm', '-f', '-v', bad], { stdio: 'ignore' });
      expect(vibem('node', 'token', 'ls')).toContain('it-node-2');

      // The right pin: both join over https and show ready.
      startNode('1', { token: t1.secret, ca: t1.ca_fingerprint! });
      startNode('2', { token: t2.secret, ca: t2.ca_fingerprint! });
      const nodes = await until(
        async () => {
          const r = await api<{ items: NodeRow[] }>('GET', '/nodes');
          const mine = r.body.items.filter((n) => n.name.startsWith('it-'));
          return mine.length === 2 && mine.every((n) => n.status === 'ready') ? mine : undefined;
        },
        () => started.map((n) => `${n}:\n${logs(n)}`).join('\n'),
      );
      expect(nodes.map((n) => n.name).sort()).toEqual(['it-1', 'it-2']);
      const ls = vibem('node', 'ls');
      expect(ls).toMatch(/it-1/);
      expect(ls).toMatch(/it-2/);
      // Used tokens are gone from the list.
      const after = vibem('node', 'token', 'ls');
      expect(after).not.toContain('it-node-1');
      expect(after).not.toContain('it-node-2');
    },
  );

  it(
    'runs replay on the nodes: one placed on a chosen node, the next on the free one (VM-266)',
    { timeout: 300_000 },
    async () => {
      const nodes = (await api<{ items: NodeRow[] }>('GET', '/nodes')).body.items.filter((n) =>
        n.name.startsWith('it-'),
      );
      expect(nodes.map((n) => n.name).sort()).toEqual(['it-1', 'it-2']);
      // One dev run per node at a time (node setting; capacity.max_runs is the scheduler's), so a busy node sends the
      // next run elsewhere.
      for (const n of nodes) {
        expect((await api('PATCH', `/nodes/${n.id}`, { settings: { 'max_runs_per_mode.dev': 1 } })).status).toBe(200);
      }
      const created = await api<{ slug: string }>('POST', '/projects', { name: 'Cluster', key_prefix: 'CLU' });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const slug = created.body.slug;
      // The replay workspace never clones; the remote only has to exist.
      expect(
        (await api('PATCH', `/projects/${slug}/repos/workspace`, { remote: 'http://git.example.invalid/cluster.git' }))
          .status,
      ).toBe(200);
      const cfg = await api('PATCH', `/projects/${slug}/config`, {
        modes: { dev: { provider: 'codex', model: 'gpt-6-luna', effort: 'low', max_run_minutes: 5 } },
        mcp: { dev: [] },
        resources: { requests: { cpus: 0.1, memory_mb: 64 }, limits: { cpus: 1, memory_mb: 256 } },
      });
      expect(cfg.status, JSON.stringify(cfg.body)).toBe(200);

      // A Codex account the replayed sessions "use" (an API key that is never sent anywhere: nothing really runs).
      const account = await api('POST', '/accounts', {
        provider: 'codex',
        name: 'codex-replay',
        kind: 'api_key',
        credential: 'replay-not-a-real-key',
      });
      expect(account.status, JSON.stringify(account.body)).toBe(201);

      const start = async (body: object) => {
        const r = await api<{ id: string; node_id: string }>('POST', `/projects/${slug}/runs`, body);
        expect(r.status, JSON.stringify(r.body)).toBe(201);
        return r.body;
      };
      const chosen = await start({ mode: 'dev', node: 'it-1' });
      const free = await start({ mode: 'dev' });
      const byId = new Map(nodes.map((n) => [n.id, n.name]));
      expect(byId.get(chosen.node_id)).toBe('it-1');
      expect(byId.get(free.node_id)).toBe('it-2');

      for (const [run, node] of [
        [chosen, 'it-1'],
        [free, 'it-2'],
      ] as const) {
        const ended = await until(
          async () => {
            const r = (await api<{ status: string; reason: string | null }>('GET', `/runs/${run.id}`)).body;
            return ['queued', 'starting', 'running'].includes(r.status) ? undefined : r;
          },
          () => started.map((n) => `${n}:\n${logs(n)}`).join('\n'),
        );
        expect(ended.status, ended.reason ?? '').toBe('succeeded');
        const log = await api<{ text?: string }>('GET', `/runs/${run.id}/log?format=text`);
        expect(JSON.stringify(log.body)).toContain(`to node ${node}`);
      }
    },
  );

  it(
    'node failure: a killed node is lost after the grace, its task goes back to ready and continues on the other node (VM-4)',
    { timeout: 400_000 },
    async () => {
      const slug = 'cluster';
      const nodes = (await api<{ items: NodeRow[] }>('GET', '/nodes')).body.items;
      const byId = new Map(nodes.map((n) => [n.id, n.name]));
      const task = await api<{ key: string; id: string }>('POST', `/projects/${slug}/tasks`, {
        title: 'Survive a dead node',
      });
      expect(task.status, JSON.stringify(task.body)).toBe(201);
      const first = await api<{ id: string; node_id: string }>('POST', `/projects/${slug}/runs`, {
        mode: 'dev',
        task: task.body.key,
        node: 'it-1',
      });
      expect(first.status, JSON.stringify(first.body)).toBe(201);
      await until(async () =>
        (await api<{ status: string }>('GET', `/runs/${first.body.id}`)).body.status === 'running' ? true : undefined,
      );
      // Pull the plug: the node container dies with its replayed session.
      const node1 = started.find((n) => n.includes('-1'))!;
      execFileSync('docker', ['kill', node1], { stdio: 'ignore' });
      const lost = await until(
        async () => {
          const r = (await api<{ status: string; reason: string | null }>('GET', `/runs/${first.body.id}`)).body;
          return r.status === 'lost' ? r : undefined;
        },
        () => 'run never lost',
        240_000,
      );
      expect(lost.reason).toMatch(/^node it-1 unreachable for \d+ min; the session is gone/);
      const released = (await api<{ status: string }>('GET', `/tasks/${task.body.key}`)).body;
      expect(released.status).toBe('ready');
      // The task continues on the node that is up.
      const second = await api<{ id: string; node_id: string }>('POST', `/projects/${slug}/runs`, {
        mode: 'dev',
        task: task.body.key,
      });
      expect(second.status, JSON.stringify(second.body)).toBe(201);
      expect(byId.get(second.body.node_id)).toBe('it-2');
      const ended = await until(async () => {
        const r = (await api<{ status: string; reason: string | null }>('GET', `/runs/${second.body.id}`)).body;
        return ['queued', 'starting', 'running'].includes(r.status) ? undefined : r;
      });
      expect(ended.status, ended.reason ?? '').toBe('succeeded');
    },
  );

  // Cordon/drain (VM-5): the node actions (POST /nodes/:id/cordon|uncordon|drain) are not served yet.
  it.todo('cordon/drain: a cordoned node takes no new runs; a drained one empties (VM-5)');
});
