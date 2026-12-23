// Cluster integration test (task VM-265, part 1 of VM-197): run by scripts/cluster-it.sh, which starts a throwaway
// master from this tree and passes its URL, an owner token and how to start node containers (base image, overlay of
// this tree's build, network, label). Skipped unless VIBEM_IT_CLUSTER=1. Node containers are memory-capped, labelled
// and removed by the script's EXIT trap (and here after each test).
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

const env = process.env;
const enabled = env.VIBEM_IT_CLUSTER === '1';
const url = env.VIBEM_IT_CLUSTER_URL ?? '';
const token = env.VIBEM_IT_CLUSTER_TOKEN ?? '';
const CLI = join(import.meta.dirname, '..', '..', 'cli', 'dist', 'bundle', 'vibem.mjs');
const started: string[] = [];
/**
 * Nodes a single scenario started (all but the shared `1` and `2`): removed when it ends (VM-674). The run's Docker
 * proxy counts every container it created against docker_in_run.mem_limit_mb, stopped ones too, so a scenario's node
 * kept until afterAll left the later ones without memory (drain refused: 128 MB left).
 */
const scenarioNodes: string[] = [];

function removeContainer(name: string): void {
  try {
    execFileSync('docker', ['rm', '-f', '-v', name], { stdio: 'ignore' });
  } catch {
    // Already gone; the script's trap removes the rest.
  }
}

afterEach(() => {
  for (const name of scenarioNodes.splice(0)) removeContainer(name);
});

afterAll(() => {
  for (const name of started) removeContainer(name);
});

async function api<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(`${url}/api/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      // No keep-alive: `vibem()` blocks the event loop for seconds, so a pooled socket the master closed meanwhile
      // would be reused unnoticed (`other side closed`).
      connection: 'close',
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

/**
 * The foreign-arch node (VM-198): a plain `<arch>` Node image (no VibeMachine image of that arch) with the base image's
 * /app/master and this tree's overlay copied in; on an arm64 host it runs under QEMU user emulation.
 */
const FOREIGN = env.VIBEM_IT_CLUSTER_FOREIGN_ARCH ?? '';
const foreignNode = {
  platform: `linux/${FOREIGN}`,
  image: env.VIBEM_IT_CLUSTER_FOREIGN_IMAGE ?? '',
  overlay: env.VIBEM_IT_CLUSTER_FOREIGN_OVERLAY ?? '',
};

/** A node container from the base image with this tree's build copied over it (create → cp → start). */
function startNode(
  n: string,
  join: { token: string; ca: string },
  foreign?: { platform: string; image: string; overlay: string },
  /** More `KEY=value` env of the node (test knobs). */
  extraEnv: string[] = [],
  /** Memory of the container (default 256m, a foreign node 768m). */
  memory?: string,
): string {
  const name = `${env.VIBEM_IT_CLUSTER_NODE_PREFIX}-${n}${env.VIBEM_IT_CLUSTER_SUFFIX ?? ''}`;
  const master = `https://${env.VIBEM_IT_CLUSTER_MASTER}:3100`;
  // The foreign node has no tini and none of the VibeMachine image's ENV; QEMU and an unwarmed JIT need more memory.
  const mem = memory ?? (foreign ? '768m' : '256m');
  const extra = foreign
    ? [
        '--platform',
        foreign.platform,
        '--user',
        'node',
        '--entrypoint',
        '/usr/local/bin/vibem-entrypoint',
        '-e',
        'NODE_ENV=production',
        '-e',
        'VIBEM_DATA_DIR=/data',
      ]
    : [];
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
      mem,
      '--memory-swap',
      mem,
      '--pids-limit',
      '256',
      // The image's role-aware healthcheck (task VM-454) from the overlay, polled every 2 s instead of 30 s.
      '--health-cmd',
      'vibem-healthcheck',
      '--health-interval',
      '2s',
      '--health-start-period',
      '5s',
      '--health-retries',
      '3',
      ...extra,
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
      ...extraEnv.flatMap((e) => ['-e', e]),
      foreign ? foreign.image : env.VIBEM_IT_CLUSTER_IMAGE!,
    ],
    { encoding: 'utf8' },
  ).trim();
  started.push(name);
  if (n !== '1' && n !== '2') scenarioNodes.push(name);
  // -a: keep the tar's owners (the foreign tree is the node user's, uid 1000, so it can write /data).
  execFileSync('docker', ['cp', ...(foreign ? ['-a'] : []), '-', `${id}:/`], {
    input: readFileSync(foreign ? foreign.overlay : env.VIBEM_IT_CLUSTER_OVERLAY!),
    maxBuffer: 1 << 30,
  });
  execFileSync('docker', ['start', id], { stdio: 'ignore' });
  return name;
}

/** `docker inspect` health of a container (task VM-454), or undefined without one. */
function inspectHealth(name: string): { Status: string; Log: { ExitCode: number; Output: string }[] } | undefined {
  try {
    const out = execFileSync('docker', ['inspect', '-f', '{{json .State.Health}}', name], { encoding: 'utf8' });
    return (JSON.parse(out) as { Status: string; Log: { ExitCode: number; Output: string }[] } | null) ?? undefined;
  } catch {
    return undefined;
  }
}

/** stdout and stderr of a container (the node logs to stderr). */
const logs = (name: string) => {
  try {
    return execFileSync('sh', ['-c', `docker logs --tail 50 ${name} 2>&1`], { encoding: 'utf8' });
  } catch (err) {
    return String((err as Error).message);
  }
};

/**
 * The test nodes report the host's temperature and 1-minute load. A busy (or just warm) host reaches the default 80 °C
 * limit and, with parallel suites, cores × max_load_per_core (VM-1042): every run here is a replay, so neither may
 * refuse placement (they failed whole scenarios with `too hot` and `overloaded`, VM-1070).
 */
async function ignoreHostLoad(nodeId: string): Promise<void> {
  const r = await api('PATCH', `/nodes/${nodeId}`, {
    capacity: { max_temp_c: 120 },
    settings: { max_load_per_core: 0 },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}

async function until<T>(
  fn: () => Promise<T | undefined> | T | undefined,
  why: () => string | Promise<string> = () => '',
  ms = 90_000,
): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown;
  for (;;) {
    // A poll that hits a transient connection error (ECONNRESET from the master's port while it is busy, seen once
    // during the join of two nodes) is retried like a not-yet answer; the last error is reported on timeout.
    let v: T | undefined;
    try {
      v = await fn();
    } catch (err) {
      if (!(err instanceof TypeError && /fetch failed/.test(err.message))) throw err;
      last = err;
    }
    if (v !== undefined) return v;
    if (Date.now() > end) {
      const cause = last instanceof Error ? ` (last error: ${String(last.cause ?? last.message)})` : '';
      throw new Error(`timed out ${await why()}${cause}`);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/**
 * The master's job queue for timeout messages (VM-976): the main queue runs one master job at a time, so a job that
 * waits (a node.update for its offer, a long check) holds every later one — the list says which.
 */
interface QueueJob {
  kind: string;
  status: string;
  node_id: string | null;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
  progress: { percent: number; message: string };
}
async function jobQueue(): Promise<string> {
  try {
    const r = await api<{ items: QueueJob[] }>('GET', '/jobs?limit=50');
    const line = (j: QueueJob) =>
      `  ${j.kind} ${j.status} ${j.progress.percent}% "${j.progress.message}" node=${j.node_id ?? '-'} ` +
      `created=${j.created_at} started=${j.started_at ?? '-'} ended=${j.ended_at ?? '-'}`;
    return `master jobs (newest first):\n${r.body.items.map(line).join('\n')}`;
  } catch (err) {
    return `master jobs: ${String(err)}`;
  }
}

interface Created {
  token: { id: string };
  secret: string;
  ca_fingerprint: string | null;
}
interface RunRow {
  id: string;
  mode: string;
  status: string;
  reason: string | null;
  node_id: string;
}

interface NodeRow {
  id: string;
  name: string;
  status: string;
  arch: string;
  last_heartbeat?: unknown;
}

/** The self-test may report at any time that these nodes have no Docker. */
const selfTest = (i: { title: string }) => i.title.startsWith('Self-test: ');

describe.skipIf(!enabled)('cluster: master + 2 nodes from this tree (VM-265)', () => {
  // The master runs one job at a time: a scenario's node.update that is still waiting (up to 30 min for
  // an offer and the reconnect) would hold the queue and fail every later scenario that needs a job (VM-976).
  afterEach(async () => {
    const left = (await api<{ items: { id: string; kind: string; status: string }[] }>('GET', '/jobs?limit=100')).body
      .items;
    for (const j of left.filter((j) => j.status === 'queued' || j.status === 'running')) {
      if (j.kind === 'node.update') await api('POST', `/jobs/${j.id}/cancel`);
    }
  });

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
      // Node 1 reads a fixture binfmt_misc with QEMU entries (task VM-509: the platforms report); node 2 has none.
      startNode('1', { token: t1.secret, ca: t1.ca_fingerprint! }, undefined, [
        'VIBEM_BINFMT_DIR=/app/test-fixtures/binfmt',
      ]);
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
      for (const n of nodes) await ignoreHostLoad(n.id);
      // Docker health in the node role (task VM-454): the node agent's own check, not the master's HTTP port.
      for (const n of ['1', '2']) {
        const name = `${env.VIBEM_IT_CLUSTER_NODE_PREFIX}-${n}${env.VIBEM_IT_CLUSTER_SUFFIX ?? ''}`;
        const health = await until(
          () => {
            const h = inspectHealth(name);
            return h?.Status === 'healthy' ? h : undefined;
          },
          () => `${name}: ${JSON.stringify(inspectHealth(name))}\n${logs(name)}`,
        );
        expect(health.Log.at(-1)?.Output).toMatch(/^healthy: connected to the master/);
      }
      // git in a node container reaches the master's read proxy over TLS as vibem-master with only the CA, the host
      // name checked (task VM-580; runs map the name like curloptResolve does here). The proxy refuses a fetch without
      // a token: a 401, not a certificate error.
      const ca = ((await (await fetch(`${url}/api/v1/nodes/ca`)).json()) as { pem: string }).pem;
      const node1 = `${env.VIBEM_IT_CLUSTER_NODE_PREFIX}-1${env.VIBEM_IT_CLUSTER_SUFFIX ?? ''}`;
      const git = spawnSync(
        'docker',
        [
          'exec',
          '-e',
          `CA=${ca}`,
          '-e',
          `M=${env.VIBEM_IT_CLUSTER_MASTER}`,
          node1,
          'sh',
          '-c',
          'ip=$(getent hosts "$M" | cut -d" " -f1); printf "%s" "$CA" > /tmp/vm580-ca.pem; ' +
            'GIT_TERMINAL_PROMPT=0 GIT_CONFIG_GLOBAL=/dev/null git -c http.https://vibem-master:3100/.sslCAInfo=/tmp/vm580-ca.pem ' +
            '-c "http.curloptResolve=vibem-master:3100:$ip" ls-remote https://vibem-master:3100/git-proxy/none.git 2>&1; true',
        ],
        { encoding: 'utf8', timeout: 60_000 },
      );
      expect(git.stdout).not.toMatch(/SSL|certificate|subject name/i);
      expect(git.stdout).toMatch(
        /401|terminal prompts disabled|could not read Username|Authentication failed|not found/i,
      );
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
    'nodes report their container platforms: native + QEMU-emulated, or why none (VM-509)',
    { timeout: 180_000 },
    async () => {
      interface Platforms {
        native: string;
        emulated: string[];
        source: string;
        note: string | null;
      }
      const platformsOf = async (name: string) => {
        const r = await api<{ items: NodeRow[] }>('GET', '/nodes');
        const row = r.body.items.find((n) => n.name === name);
        if (!row) return undefined;
        const one = await api<{ last_heartbeat?: { system?: { platforms?: Platforms } } | null }>(
          'GET',
          `/nodes/${row.id}`,
        );
        const p = one.body.last_heartbeat?.system?.platforms;
        return p ? { arch: row.arch, p } : undefined;
      };
      const one = await until(
        () => platformsOf('it-1'),
        () => started.map((n) => `${n}:\n${logs(n)}`).join('\n'),
      );
      // The fixture registers both qemu-x86_64 and qemu-aarch64 (F flag): the foreign one is emulated, the native skipped.
      expect(one.p.native).toBe(`linux/${one.arch}`);
      expect(one.p.source).toBe('binfmt');
      expect(one.p.emulated).toEqual([one.arch === 'amd64' ? 'linux/arm64' : 'linux/amd64']);
      expect(one.p.note).toBeNull();
      // Node 2: no binfmt_misc in its container and no Docker for a host inspection — unknown, and it says why.
      const two = await until(() => platformsOf('it-2'));
      expect(two.p.native).toBe(`linux/${two.arch}`);
      expect(two.p.emulated).toEqual([]);
      expect(two.p.note).toBeTruthy();
      const show = vibem('node', 'show', 'it-1');
      expect(show).toMatch(new RegExp(`platforms: linux/${one.arch} \\(native\\), linux/\\w+ \\(QEMU\\)`));
      expect(vibem('node', 'show', 'it-2')).toMatch(
        /platforms: linux\/\w+ \(native\) · (emulation unknown|no emulation)/,
      );
    },
  );

  it(
    "the node agent's own log (VM-470): stored from hello/heartbeats, redacted, and followed live with vibem node logs -f",
    { timeout: 120_000 },
    async () => {
      // What the node wrote since `run` started reached the master with its hello.
      const stored = await until(
        () => {
          const out = vibem('node', 'logs', 'it-1', '--tail', '500');
          return /state connected/.test(out) ? out : undefined;
        },
        () => logs(`${started.find((n) => n.endsWith('-1')) ?? ''}`),
        30_000,
      );
      expect(stored).toMatch(/^\S+Z {2}INFO {3}data dir /m);
      expect(stored).not.toMatch(/vbm_[A-Za-z0-9_-]{16,}/);
      const json = JSON.parse(vibem('node', 'logs', 'it-1', '--tail', '1', '--json')) as {
        connected: boolean;
        live: boolean;
        lines: unknown[];
      };
      expect(json).toMatchObject({ connected: true, live: true });
      expect(json.lines).toHaveLength(1);

      // -f: the node's last lines arrive over the node channel; Ctrl-C (kill) ends it.
      const follow = spawn(process.execPath, [CLI, 'node', 'logs', 'it-1', '-f', '--tail', '3'], {
        env: { ...env, VIBEM_API: url, VIBEM_TOKEN: token },
      });
      let out = '';
      follow.stdout.on('data', (c: Buffer) => (out += String(c)));
      await until(
        () => (out.split('\n').filter(Boolean).length >= 3 ? true : undefined),
        () => out,
        30_000,
      );
      follow.kill('SIGINT');
      expect(out.split('\n').filter(Boolean)[0]).toMatch(/^\S+Z {2}(INFO|WARN|ERROR) +\S/);
    },
  );

  it(
    'commands on nodes (VM-347): vibem node exec runs as the node container user; root needs the owner switch',
    { timeout: 120_000 },
    async () => {
      // As the node's own user in its container: not root, a clean env, the memory cap applied.
      const out = vibem(
        'node',
        'exec',
        'it-1',
        '--memory',
        '128',
        '--',
        'id -un; id -u; echo "env=${VIBEM_JOIN_TOKEN:-}${VIBEM_TESTING:-}"; ulimit -d',
      );
      const lines = out.trim().split('\n');
      expect(lines[0]).not.toBe('root');
      expect(lines[1]).not.toBe('0');
      expect(lines.slice(2)).toEqual(['env=', String((128 + 1024) * 1024)]);
      // Node.js starts under the default limit; real use past the limit stops the command (VM-2235).
      expect(vibem('node', 'exec', 'it-1', '--', 'node', '-e', 'console.log(1)').trim()).toBe('1');
      const hog = spawnSync(
        process.execPath,
        [
          CLI,
          'node',
          'exec',
          'it-1',
          '--memory',
          '64',
          '--',
          'node',
          '-e',
          'b=Buffer.alloc(1e8,1);setTimeout(()=>{},3e4)',
        ],
        { encoding: 'utf8', env: { ...env, VIBEM_API: url, VIBEM_TOKEN: token }, timeout: 60_000 },
      );
      expect(hog.status).toBe(1);
      expect(hog.stderr).toMatch(/failed: stopped at its memory limit of 64 MB .*--memory/);
      const failing = spawnSync(process.execPath, [CLI, 'node', 'exec', 'it-1', '--', 'echo oops >&2; exit 3'], {
        encoding: 'utf8',
        env: { ...env, VIBEM_API: url, VIBEM_TOKEN: token },
        timeout: 30_000,
      });
      expect(failing.status).toBe(3);
      expect(failing.stderr).toContain('oops');
      // Root: refused until the owner turns runtime.allow_host_exec on; these nodes have no Docker socket, so the
      // root helper cannot start and the job fails (on a real node it enters the host's namespaces).
      const refused = await api<{ error: { details: { reason: string } } }>('POST', '/nodes/it-1/exec', {
        command: 'id',
        as: 'host',
      });
      expect([refused.status, refused.body.error.details.reason]).toEqual([403, 'host_exec_not_allowed']);
      expect((await api('PATCH', '/nodes/it-1', { settings: { 'runtime.allow_host_exec': true } })).status).toBe(200);
      const root = await api<{ job: { status: string; error: string } }>('POST', '/nodes/it-1/exec', {
        command: 'id',
        as: 'host',
        wait: true,
      });
      expect(root.status).toBe(202);
      expect(root.body.job.status).toBe('failed');
      expect(root.body.job.error).toMatch(/root helper was not created|no Docker access/);
      await api('PATCH', '/nodes/it-1', { settings: { 'runtime.allow_host_exec': false } });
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
      for (const n of nodes) await ignoreHostLoad(n.id);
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
        modes: { dev: { model: 'gpt-6-luna', effort: 'low', max_run_minutes: 5 } },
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
      // The run branch status (VM-944): the master asks a running run's node over the real channel (protocol 39
      // run.git_status) and always answers 200 — never node_outdated from a node of this tree. The replay workspace
      // has no repo to list (and these nodes no run control), so the node's answer may be an error text or empty.
      const git = await api<{ source: string; error: string | null; repos: unknown[] }>(
        'GET',
        `/runs/${chosen.id}/git`,
      );
      expect(git.status, JSON.stringify(git.body)).toBe(200);
      expect(git.body.error ?? '').not.toMatch(/speaks protocol|update it for/);
      appendFileSync(
        join(tmpdir(), 'vibem-cluster-git-status.log'),
        `${new Date().toISOString()} ${JSON.stringify(git.body)}\n`,
      );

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
      // The node agent's own memory (VM-551): reported against the container's 256 MB limit; the peak of a join, a
      // replayed run and its log streaming is printed (the measurement behind the default limit, INSTALL-NODE.md).
      for (const n of nodes) {
        const mem = await until(
          async () => {
            const hb = (
              await api<{ last_heartbeat: { agent_memory?: Record<string, number | null> } | null }>(
                'GET',
                `/nodes/${n.id}`,
              )
            ).body.last_heartbeat;
            return hb?.agent_memory ?? undefined;
          },
          () => started.map((x) => `${x}:\n${logs(x)}`).join('\n'),
        );
        expect(mem.limit_mb).toBe(256);
        expect(mem.rss_mb).toBeGreaterThan(0);
        expect(mem.used_mb).toBeLessThan(256);
        // Passed tests' console output is hidden: the numbers go to a file next to the test's temp files.
        appendFileSync(
          join(tmpdir(), 'vibem-cluster-agent-memory.log'),
          `${new Date().toISOString()} ${n.name} ${JSON.stringify(mem)}\n`,
        );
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
      // By its full name: a run id suffix may contain '-1' too (-1f818map).
      const node1 = `${env.VIBEM_IT_CLUSTER_NODE_PREFIX}-1${env.VIBEM_IT_CLUSTER_SUFFIX ?? ''}`;
      expect(started).toContain(node1);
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
      // The dead node's container keeps its memory in the run's Docker budget until removed (VM-674).
      removeContainer(node1);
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

  it(
    'poison transcript: a vault secret right after a JSON escape neither kills the node channel nor loses the run (VM-630)',
    { timeout: 300_000 },
    async () => {
      // Synthetic secret (never a real value): the replayed agent message reads `word:\nVm630PoisonValue`, so its
      // serialized JSON holds `\nVm630PoisonValue` — redacting that text broke the JSON and closed the channel (4400).
      const value = 'nVm630PoisonValue';
      const secret = await api('POST', '/secrets', { name: 'VM630_POISON', value });
      expect(secret.status, JSON.stringify(secret.body)).toBeLessThan(300);
      const created = await api<Created>('POST', '/nodes/tokens', { name: 'it-node-poison' });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const container = startNode(
        'poison',
        { token: created.body.secret, ca: created.body.ca_fingerprint! },
        undefined,
        ['VIBEM_TEST_FAKE_RUNTIME=/app/test-fixtures/codex-poison.jsonl', 'VIBEM_TEST_FAKE_RUNTIME_DELAY_MS=0'],
      );
      const node = await until(
        async () => {
          const r = await api<{ items: NodeRow[] }>('GET', '/nodes');
          const n = r.body.items.find((i) => i.name === 'it-poison');
          return n?.status === 'ready' ? n : undefined;
        },
        () => logs(container),
      );
      await ignoreHostLoad(node.id);
      // Ready in the list right after the join; the channel is up once the node's healthcheck says so.
      await until(
        () => (inspectHealth(container)?.Status === 'healthy' ? true : undefined),
        () => `${JSON.stringify(inspectHealth(container))}\n${logs(container)}`,
      );
      const project = await api<{ slug: string }>('POST', '/projects', { name: 'Poison', key_prefix: 'PSN' });
      expect(project.status, JSON.stringify(project.body)).toBe(201);
      const slug = project.body.slug;
      expect(
        (await api('PATCH', `/projects/${slug}/repos/workspace`, { remote: 'http://git.example.invalid/poison.git' }))
          .status,
      ).toBe(200);
      const cfg = await api('PATCH', `/projects/${slug}/config`, {
        modes: { dev: { model: 'gpt-6-luna', effort: 'low', max_run_minutes: 10 } },
        mcp: { dev: [] },
        resources: { requests: { cpus: 0.1, memory_mb: 64 }, limits: { cpus: 1, memory_mb: 256 } },
      });
      expect(cfg.status, JSON.stringify(cfg.body)).toBe(200);
      const accounts = await api<{ items: { name: string }[] }>('GET', '/accounts');
      if (!accounts.body.items?.some((a) => a.name === 'codex-replay')) {
        const account = await api('POST', '/accounts', {
          provider: 'codex',
          name: 'codex-replay',
          kind: 'api_key',
          credential: 'replay-not-a-real-key',
        });
        expect(account.status, JSON.stringify(account.body)).toBe(201);
      }
      const run = await api<{ id: string; node_id: string }>('POST', `/projects/${slug}/runs`, {
        mode: 'dev',
        node: 'it-poison',
      });
      expect(run.status, JSON.stringify(run.body)).toBe(201);
      expect(run.body.node_id).toBe(node.id);
      const ended = await until(
        async () => {
          const r = (await api<{ status: string; reason: string | null }>('GET', `/runs/${run.body.id}`)).body;
          return ['queued', 'starting', 'running'].includes(r.status) ? undefined : r;
        },
        () => logs(container),
        180_000,
      );
      expect(ended.status, ended.reason ?? '').toBe('succeeded');
      // The whole transcript is stored and acknowledged: the poison entry with its text intact (the string holds no
      // secret: `\n` then `Vm630…`).
      const transcript = await api<{ items: { events?: { kind: string; text?: string; output?: string }[] }[] }>(
        'GET',
        `/runs/${run.body.id}/transcript`,
      );
      const events = transcript.body.items.flatMap((i) => i.events ?? []);
      expect(events.some((e) => e.kind === 'text' && e.text === 'word:\nVm630PoisonValue')).toBe(true);
      expect(events.some((e) => e.kind === 'error')).toBe(false);
      for (const e of events)
        for (const v of Object.values(e)) if (typeof v === 'string') expect(v).not.toContain(value);
      // The raw lines (the provider's JSON text, redacted as one string each): the tool output's value is gone.
      const raw = await api<{ items: { line?: string }[] }>('GET', `/runs/${run.body.id}/transcript?format=raw`);
      const lines = raw.body.items.map((i) => i.line ?? '');
      expect(lines.some((l) => l.includes('the secret word is [REDACTED]'))).toBe(true);
      for (const l of lines) expect(l).not.toContain(value);
      // The channel never dropped: no 4400 on the node, no channel error on the master.
      expect(execFileSync('sh', ['-c', `docker logs ${container} 2>&1`], { encoding: 'utf8' })).not.toMatch(
        /disconnected \(4400/,
      );
      const masterLog = execFileSync('sh', ['-c', `docker logs ${env.VIBEM_IT_CLUSTER_MASTER} 2>&1`], {
        encoding: 'utf8',
      });
      expect(masterLog).not.toContain('node channel error');
      expect(masterLog).not.toContain(value);
      execFileSync('docker', ['rm', '-f', '-v', container], { stdio: 'ignore' });
    },
  );

  it(
    'scripted replay: a dev run on a joined node commits, pushes through the git proxy and sends its task to review; the branch merges and a test run verifies it (VM-1546); concurrent clones of one repo (VM-1560)',
    { timeout: 720_000 },
    async () => {
      const created = await api<Created>('POST', '/nodes/tokens', { name: 'it-node-scripted' });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      // Sessions are node child processes of the mock CLIs in real, cloned workspaces (no provider, no Docker).
      const container = startNode(
        'scripted',
        { token: created.body.secret, ca: created.body.ca_fingerprint! },
        undefined,
        ['VIBEM_TEST_FAKE_RUNTIME=scripted'],
        '512m',
      );
      const node = await until(
        async () => {
          const r = await api<{ items: NodeRow[] }>('GET', '/nodes');
          const n = r.body.items.find((i) => i.name === 'it-scripted');
          return n?.status === 'ready' ? n : undefined;
        },
        () => logs(container),
      );
      await ignoreHostLoad(node.id);
      expect((await api('PATCH', `/nodes/${node.id}`, { labels: { scripted: '1' } })).status).toBe(200);
      await until(
        () => (inspectHealth(container)?.Status === 'healthy' ? true : undefined),
        () => `${JSON.stringify(inspectHealth(container))}\n${logs(container)}`,
      );
      // A project on the master's built-in git (the images' default provider); its runs only on the scripted node.
      const project = await api<{ slug: string }>('POST', '/projects', { name: 'Scripted', key_prefix: 'SCR' });
      expect(project.status, JSON.stringify(project.body)).toBe(201);
      const slug = project.body.slug;
      const profile = { provider: 'codex', model: 'gpt-6-luna', effort: 'low', max_run_minutes: 10 };
      const onScripted = { require: { scripted: '1' }, prefer: {} };
      const cfg = await api('PATCH', `/projects/${slug}/config`, {
        modes: { dev: profile, test: profile, merge: profile },
        mcp: { dev: [], test: [], merge: [] },
        placement: { dev: onScripted, test: onScripted, merge: onScripted },
        resources: { requests: { cpus: 0.1, memory_mb: 64 }, limits: { cpus: 1, memory_mb: 256 } },
      });
      expect(cfg.status, JSON.stringify(cfg.body)).toBe(200);
      const accounts = await api<{ items: { name: string }[] }>('GET', '/accounts');
      if (!accounts.body.items?.some((a) => a.name === 'codex-replay')) {
        const account = await api('POST', '/accounts', {
          provider: 'codex',
          name: 'codex-replay',
          kind: 'api_key',
          credential: 'replay-not-a-real-key',
        });
        expect(account.status, JSON.stringify(account.body)).toBe(201);
      }
      const task = await api<{ key: string; id: string }>('POST', `/projects/${slug}/tasks`, {
        title: 'Scripted replay change',
      });
      expect(task.status, JSON.stringify(task.body)).toBe(201);
      const ended = async (id: string) =>
        until(
          async () => {
            const r = (await api<RunRow>('GET', `/runs/${id}`)).body;
            return ['queued', 'starting', 'running'].includes(r.status) ? undefined : r;
          },
          () => logs(container),
          180_000,
        );

      // Dev: the session commits on the run branch, pushes it through the proxy and sends the task to review.
      const dev = await api<RunRow>('POST', `/projects/${slug}/runs`, {
        mode: 'dev',
        task: task.body.key,
        node: 'it-scripted',
      });
      expect(dev.status, JSON.stringify(dev.body)).toBe(201);
      const devEnd = await ended(dev.body.id);
      const transcript = async (id: string) =>
        JSON.stringify((await api('GET', `/runs/${id}/transcript?format=raw`)).body).slice(-4000);
      expect(devEnd.status, `${devEnd.reason}\n${await transcript(dev.body.id)}`).toBe('succeeded');
      expect(devEnd.node_id).toBe(node.id);
      // The session's own `git push` exited 0. The run may not push to the remote itself (no push_allow `origin`): its
      // pushurl is the master's git proxy (VM-806), else a dead URL.
      const repo = await api<{ push_allow: string[] }>('GET', `/projects/${slug}/repos/workspace`);
      expect(repo.body.push_allow ?? []).not.toContain('origin');
      const raw = await api<{ items: { line?: string }[] }>('GET', `/runs/${dev.body.id}/transcript?format=raw`);
      const push = raw.body.items
        .map((i) => {
          try {
            return JSON.parse(i.line ?? '') as {
              type?: string;
              item?: { type?: string; command?: string; exit_code?: number | null; aggregated_output?: string };
            };
          } catch {
            return {};
          }
        })
        .find((e) => e.type === 'item.completed' && e.item?.command?.includes('git push'));
      expect(push?.item, await transcript(dev.body.id)).toMatchObject({ exit_code: 0, aggregated_output: 'pushed\n' });
      // The task went to review; the master merges the branch into main (its built-in git).
      await until(
        async () => {
          const t = (await api<{ status: string }>('GET', `/tasks/${task.body.key}`)).body;
          return ['review', 'done'].includes(t.status) ? t : undefined;
        },
        async () => `task never reached review: ${JSON.stringify((await api('GET', `/tasks/${task.body.key}`)).body)}`,
      );
      // The built-in git's main holds the session's file (owner token over smart HTTP).
      const repoUrl = new URL(`/git/${slug}-workspace.git`, url);
      repoUrl.username = 'x';
      repoUrl.password = token;
      const onMain = () => {
        const r = spawnSync('git', ['ls-remote', repoUrl.href, 'refs/heads/main'], { encoding: 'utf8' });
        const sha = r.status === 0 ? r.stdout.split('\t')[0] : '';
        if (!sha) return undefined;
        const dir = join(tmpdir(), `vibem-scripted-${process.pid}`);
        execFileSync('rm', ['-rf', dir]);
        execFileSync('git', ['clone', '-q', '--depth', '1', repoUrl.href, dir]);
        const files = execFileSync('git', ['-C', dir, 'ls-files'], { encoding: 'utf8' });
        execFileSync('rm', ['-rf', dir]);
        return files.includes(`.vibem-replay/${dev.body.id}.md`) ? true : undefined;
      };
      await until(
        onMain,
        async () => `never merged: ${JSON.stringify((await api('GET', `/runs/${dev.body.id}/log`)).body).slice(-3000)}`,
        120_000,
      );

      // Test: the scheduler's test run or one started here; it verifies the task on the merged workspace.
      const testRun = await until(
        async () => {
          const runs = (await api<{ items: RunRow[] }>('GET', `/projects/${slug}/runs?limit=20`)).body.items ?? [];
          const own = runs.find((r) => r.mode === 'test');
          if (own) return own;
          const started = await api<RunRow>('POST', `/projects/${slug}/runs`, {
            mode: 'test',
            task: task.body.key,
            node: 'it-scripted',
          });
          return started.status === 201 ? started.body : undefined;
        },
        () => logs(container),
      );
      const testEnd = await ended(testRun.id);
      expect(testEnd.status, `${testEnd.reason}\n${await transcript(testRun.id)}`).toBe('succeeded');
      expect(testEnd.node_id).toBe(node.id);
      const done = (await api<{ status: string }>('GET', `/tasks/${task.body.key}`)).body;
      expect(done.status, await transcript(testRun.id)).toBe('done');

      // VM-1560: two runs cloning the same repo on the node at once both get their workspace, and a third right after.
      const cloneRun = async (title: string) => {
        const t = await api<{ key: string }>('POST', `/projects/${slug}/tasks`, { title, allow_duplicate: true });
        expect(t.status, JSON.stringify(t.body)).toBe(201);
        const r = await api<RunRow>('POST', `/projects/${slug}/runs`, {
          mode: 'dev',
          task: t.body.key,
          node: 'it-scripted',
        });
        expect(r.status, JSON.stringify(r.body)).toBe(201);
        return r.body.id;
      };
      const clonedOk = async (id: string) => {
        const end = await ended(id);
        const log = JSON.stringify((await api('GET', `/runs/${id}/log?format=text`)).body);
        expect(end.reason ?? '', log.slice(-3000)).not.toMatch(/clone/);
        expect(log).toMatch(/workspace (ok|warn)/);
        expect(end.status, `${end.reason}\n${await transcript(id)}`).toBe('succeeded');
      };
      const pair = await Promise.all([cloneRun('Concurrent clone A'), cloneRun('Concurrent clone B')]);
      for (const id of pair) await clonedOk(id);
      await clonedOk(await cloneRun('Clone after the pair'));
      removeContainer(container);
    },
  );

  it(
    'kept limited session (VM-1677): a dev run limited mid-task resumes its session after the reset on its account, then one moves to the next node login of the provider with its session copied',
    { timeout: 720_000 },
    async () => {
      const created = await api<Created>('POST', '/nodes/tokens', { name: 'it-node-limit' });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      // Scripted sessions (VM-1546) of the scenario that hits its usage limit after a commit and finishes once resumed.
      const container = startNode(
        'limit',
        { token: created.body.secret, ca: created.body.ca_fingerprint! },
        undefined,
        ['VIBEM_TEST_FAKE_RUNTIME=scripted', 'VIBEM_TEST_SCRIPTED_DEV=replay-dev-limit'],
        '512m',
      );
      const node = await until(
        async () => {
          const r = await api<{ items: NodeRow[] }>('GET', '/nodes');
          const n = r.body.items.find((i) => i.name === 'it-limit');
          return n?.status === 'ready' ? n : undefined;
        },
        () => logs(container),
      );
      await ignoreHostLoad(node.id);
      expect((await api('PATCH', `/nodes/${node.id}`, { labels: { limited: '1' } })).status).toBe(200);
      // Two Codex node logins on this node (their credential file is all the node checks; the mock CLI needs no more).
      execFileSync('docker', [
        'exec',
        container,
        'sh',
        '-c',
        'for a in codex-limit-a codex-limit-b; do mkdir -p "$HOME/.local/share/vibemachine/node/accounts/$a/codex" && echo "{}" > "$HOME/.local/share/vibemachine/node/accounts/$a/codex/auth.json"; done',
      ]);
      // The node scans its logins every 5 min: a restart reports them in its first heartbeat.
      execFileSync('docker', ['restart', '-t', '5', container], { stdio: 'ignore' });
      const ids: Record<string, string> = {};
      for (const name of ['codex-limit-a', 'codex-limit-b']) {
        const acc = await api<{ id: string }>('POST', '/accounts', { provider: 'codex', name, kind: 'subscription' });
        expect(acc.status, JSON.stringify(acc.body)).toBe(201);
        ids[name] = acc.body.id;
      }
      await until(
        async () => {
          const r = await api<{ items: { name: string; nodes: string[] }[] }>('GET', '/accounts');
          const on = r.body.items.filter((a) => a.name.startsWith('codex-limit-') && a.nodes.includes(node.id));
          return on.length === 2 ? true : undefined;
        },
        async () =>
          `node logins never reported: ${JSON.stringify((await api('GET', '/accounts')).body)}\n${logs(container)}`,
      );
      const project = await api<{ slug: string }>('POST', '/projects', { name: 'Limited', key_prefix: 'LIM' });
      expect(project.status, JSON.stringify(project.body)).toBe(201);
      const slug = project.body.slug;
      const profile = { provider: 'codex', model: 'gpt-6-luna', effort: 'low', max_run_minutes: 10 };
      const onNode = { require: { limited: '1' }, prefer: {} };
      // The accounts dev runs may use (VM-1728: by priority): the named ones switched on, a before b, both only for
      // this project (another scenario's account never decides the provider here); the others switched off.
      const config = async (accounts: string[]) => {
        for (const [i, name] of ['codex-limit-a', 'codex-limit-b'].entries()) {
          const acc = await api('PATCH', `/accounts/${name}`, {
            enabled: accounts.includes(name),
            // Ahead of any account another scenario left (priority 0), which would decide the provider.
            priority: i - 10,
            allowed_projects: [slug],
          });
          expect(acc.status, JSON.stringify(acc.body)).toBe(200);
        }
        return api('PATCH', `/projects/${slug}/config`, {
          modes: { dev: profile },
          mcp: { dev: [] },
          placement: { dev: onNode },
          resources: { requests: { cpus: 0.1, memory_mb: 64 }, limits: { cpus: 1, memory_mb: 256 } },
        });
      };
      const runOf = async (title: string) => {
        const task = await api<{ key: string }>('POST', `/projects/${slug}/tasks`, { title });
        expect(task.status, JSON.stringify(task.body)).toBe(201);
        const run = await api<RunRow & { account_id: string }>('POST', `/projects/${slug}/runs`, {
          mode: 'dev',
          task: task.body.key,
          node: 'it-limit',
        });
        expect(run.status, JSON.stringify(run.body)).toBe(201);
        return { task: task.body.key, run: run.body };
      };
      const get = async (id: string) => (await api<RunRow & { account_id: string }>('GET', `/runs/${id}`)).body;
      const transcript = async (id: string) =>
        JSON.stringify((await api('GET', `/runs/${id}/transcript?format=raw`)).body);
      // `waits`: the session waits idle for the reset (seen by polling); a move to another account resumes it within a
      // tick, too fast to poll — the one transcript with both turns shows it was kept.
      const keptThenEnded = async (id: string, waits: boolean) => {
        if (waits) {
          const kept = await until(
            async () => {
              const r = await get(id);
              if (['succeeded', 'failed', 'stopped', 'lost', 'limited'].includes(r.status)) {
                throw new Error(`ended without being kept: ${r.status} ${r.reason}\n${logs(container)}`);
              }
              return r.status === 'idle' ? r : undefined;
            },
            () => logs(container),
            180_000,
          );
          expect(kept.reason).toMatch(/^usage limit .*the session is kept and resumes/);
        }
        const ended = await until(
          async () => {
            const r = await get(id);
            return ['queued', 'starting', 'running', 'idle'].includes(r.status) ? undefined : r;
          },
          async () => `${JSON.stringify(await get(id))}\n${logs(container)}`,
          300_000,
        );
        expect(ended.status, `${ended.reason}\n${(await transcript(id)).slice(-4000)}`).toBe('succeeded');
        // One transcript: the turn before the limit and the resumed one, no new run re-reading the task.
        const text = await transcript(id);
        expect(text).toContain('limited mid-task');
        expect(text).toContain('Resumed after the usage limit');
        return ended;
      };

      // 1. Only codex-limit-a may run dev: the session waits for its reset and resumes there.
      expect((await config(['codex-limit-a'])).status).toBe(200);
      const first = await runOf('Limited mid-task, same account');
      const firstEnd = await keptThenEnded(first.run.id, true);
      expect(firstEnd.account_id).toBe(ids['codex-limit-a']);
      const devRuns = (
        (await api<{ items: RunRow[] }>('GET', `/runs?project=${slug}&mode=dev`)).body.items ?? []
      ).filter((r) => r.mode === 'dev');
      expect(devRuns.map((r) => r.id)).toEqual([first.run.id]);
      await until(async () => {
        const t = (await api<{ status: string }>('GET', `/tasks/${first.task}`)).body;
        return ['review', 'done'].includes(t.status) ? t : undefined;
      });

      // 2. With codex-limit-b too: the limited session moves there at once; the node copies its CLI state from a's login
      // (the mock CLI refuses an unknown session, so a finished run proves the copy).
      expect((await config(['codex-limit-a', 'codex-limit-b'])).status).toBe(200);
      const second = await runOf('Limited mid-task, next account');
      expect(second.run.account_id).toBe(ids['codex-limit-a']);
      const secondEnd = await keptThenEnded(second.run.id, false);
      expect(secondEnd.account_id).toBe(ids['codex-limit-b']);
      // The session's Codex rollout from before the limit was copied into b's login under its own name (and stays in
      // a's: read there, never moved or shared). The scripted mode keeps the mock CLI's resume state in one shared dir,
      // so the rollout is what proves the copy.
      const thread = (await api<{ session_ref: string | null }>('GET', `/runs/${second.run.id}`)).body.session_ref;
      expect(thread).toBeTruthy();
      const rollouts = (account: string) =>
        execFileSync(
          'docker',
          [
            'exec',
            container,
            'sh',
            '-c',
            `find "$HOME/.local/share/vibemachine/node/accounts/${account}/codex/sessions" -name "rollout-*-${thread}.jsonl" -printf '%P\\n'`,
          ],
          { encoding: 'utf8' },
        )
          .split('\n')
          .filter(Boolean)
          .sort();
      const before = rollouts('codex-limit-a');
      expect(before.length, logs(container)).toBe(1);
      expect(rollouts('codex-limit-b')).toContain(before[0]);
      removeContainer(container);
    },
  );

  it(
    'interrupted session (VM-1774): a Claude dev run ended mid tool use ("[ede_diagnostic] … stop_reason=tool_use") resumes its session and succeeds',
    { timeout: 600_000 },
    async () => {
      const created = await api<Created>('POST', '/nodes/tokens', { name: 'it-node-interrupted' });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      // Scripted sessions (VM-1546) of the scenario whose first process ends with the CLI's ede_diagnostic result.
      const container = startNode(
        'interrupted',
        { token: created.body.secret, ca: created.body.ca_fingerprint! },
        undefined,
        ['VIBEM_TEST_FAKE_RUNTIME=scripted', 'VIBEM_TEST_SCRIPTED_DEV=replay-dev-interrupted'],
        '512m',
      );
      const node = await until(
        async () => {
          const r = await api<{ items: NodeRow[] }>('GET', '/nodes');
          const n = r.body.items.find((i) => i.name === 'it-interrupted');
          return n?.status === 'ready' ? n : undefined;
        },
        () => logs(container),
      );
      await ignoreHostLoad(node.id);
      expect((await api('PATCH', `/nodes/${node.id}`, { labels: { interrupted: '1' } })).status).toBe(200);
      // A Claude node login (its credential file is all the node checks; the mock CLI needs no more).
      execFileSync('docker', [
        'exec',
        container,
        'sh',
        '-c',
        'mkdir -p "$HOME/.local/share/vibemachine/node/accounts/claude-int/claude" && echo "{}" > "$HOME/.local/share/vibemachine/node/accounts/claude-int/claude/.credentials.json"',
      ]);
      // The node scans its logins every 5 min: a restart reports them in its first heartbeat.
      execFileSync('docker', ['restart', '-t', '5', container], { stdio: 'ignore' });
      const acc = await api<{ id: string }>('POST', '/accounts', {
        provider: 'claude',
        name: 'claude-int',
        kind: 'subscription',
      });
      expect(acc.status, JSON.stringify(acc.body)).toBe(201);
      await until(
        async () => {
          const r = await api<{ items: { name: string; nodes: string[] }[] }>('GET', '/accounts');
          return r.body.items.some((a) => a.name === 'claude-int' && a.nodes.includes(node.id)) ? true : undefined;
        },
        async () =>
          `node login never reported: ${JSON.stringify((await api('GET', '/accounts')).body)}\n${logs(container)}`,
      );
      const project = await api<{ slug: string }>('POST', '/projects', { name: 'Interrupted', key_prefix: 'INT' });
      expect(project.status, JSON.stringify(project.body)).toBe(201);
      const slug = project.body.slug;
      const config = await api('PATCH', `/projects/${slug}/config`, {
        modes: { dev: { model: 'claude-haiku-5-5', effort: 'low', max_run_minutes: 10 } },
        mcp: { dev: [] },
        placement: { dev: { require: { interrupted: '1' }, prefer: {} } },
        resources: { requests: { cpus: 0.1, memory_mb: 64 }, limits: { cpus: 1, memory_mb: 256 } },
      });
      // Only this project's runs use claude-int, and it goes first (VM-1728: account priority).
      const pin = await api('PATCH', '/accounts/claude-int', { priority: -1, allowed_projects: [slug] });
      expect(pin.status, JSON.stringify(pin.body)).toBe(200);
      expect(config.status, JSON.stringify(config.body)).toBe(200);
      const task = await api<{ key: string }>('POST', `/projects/${slug}/tasks`, { title: 'Interrupted mid tool use' });
      expect(task.status, JSON.stringify(task.body)).toBe(201);
      const run = await api<RunRow>('POST', `/projects/${slug}/runs`, {
        mode: 'dev',
        task: task.body.key,
        node: 'it-interrupted',
      });
      expect(run.status, JSON.stringify(run.body)).toBe(201);
      const get = async () => (await api<RunRow>('GET', `/runs/${run.body.id}`)).body;
      const transcript = async () =>
        JSON.stringify((await api('GET', `/runs/${run.body.id}/transcript?format=raw`)).body);
      const ended = await until(
        async () => {
          const r = await get();
          return ['queued', 'starting', 'running', 'idle'].includes(r.status) ? undefined : r;
        },
        async () => `${JSON.stringify(await get())}\n${logs(container)}`,
        300_000,
      );
      const text = await transcript();
      expect(ended.status, `${ended.reason}\n${text.slice(-4000)}`).toBe('succeeded');
      expect(ended.reason ?? '').not.toMatch(/ede_diagnostic/);
      // One run, one transcript: the interrupted turn, the diagnostic, the resumed turn.
      expect(text).toContain('Writing the proposal now.');
      expect(text).toContain('stop_reason=tool_use');
      expect(text).toContain('Resumed after the interruption');
      await until(async () => {
        const t = (await api<{ status: string }>('GET', `/tasks/${task.body.key}`)).body;
        return ['review', 'done'].includes(t.status) ? t : undefined;
      });
      removeContainer(container);
    },
  );

  it.skipIf(!FOREIGN)(
    `foreign arch: a ${FOREIGN || 'foreign'} node joins with the CA pin, shows its arch and finishes a replayed run (VM-198)`,
    { timeout: 900_000 },
    async () => {
      const t0 = Date.now();
      const nodeName = `it-${FOREIGN}`;
      const created = await api<Created>('POST', '/nodes/tokens', { name: `it-node-${FOREIGN}` });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      expect(vibem('node', 'token', 'ls')).toContain(`it-node-${FOREIGN}`);
      const container = startNode(
        FOREIGN,
        { token: created.body.secret, ca: created.body.ca_fingerprint! },
        foreignNode,
      );
      // Emulated: the join and the first hello take longer.
      const node = await until(
        async () => {
          const r = await api<{ items: NodeRow[] }>('GET', '/nodes');
          const n = r.body.items.find((i) => i.name === nodeName);
          // `ready` once its agent connected (VM-2375); the first heartbeat follows (emulated: seconds later).
          return n?.status === 'ready' && n.last_heartbeat ? n : undefined;
        },
        () => logs(container),
        480_000,
      );
      const joined = Date.now();
      expect(node.arch).toBe(FOREIGN);
      await ignoreHostLoad(node.id);
      const row = vibem('node', 'ls')
        .split('\n')
        .find((l) => l.includes(nodeName));
      expect(row).toMatch(new RegExp(`\\b${FOREIGN}\\b`));
      // The used join token is gone from the list.
      expect(vibem('node', 'token', 'ls')).not.toContain(`it-node-${FOREIGN}`);

      // A project of its own, so the scenario does not depend on the tests above (it runs alone with -t foreign).
      const project = await api<{ slug: string }>('POST', '/projects', { name: 'Foreign', key_prefix: 'FOR' });
      expect(project.status, JSON.stringify(project.body)).toBe(201);
      const slug = project.body.slug;
      expect(
        (await api('PATCH', `/projects/${slug}/repos/workspace`, { remote: 'http://git.example.invalid/foreign.git' }))
          .status,
      ).toBe(200);
      const cfg = await api('PATCH', `/projects/${slug}/config`, {
        modes: { dev: { model: 'gpt-6-luna', effort: 'low', max_run_minutes: 10 } },
        mcp: { dev: [] },
        resources: { requests: { cpus: 0.1, memory_mb: 64 }, limits: { cpus: 1, memory_mb: 256 } },
      });
      expect(cfg.status, JSON.stringify(cfg.body)).toBe(200);
      const accounts = await api<{ items: { name: string }[] }>('GET', '/accounts');
      if (!accounts.body.items?.some((a) => a.name === 'codex-replay')) {
        const account = await api('POST', '/accounts', {
          provider: 'codex',
          name: 'codex-replay',
          kind: 'api_key',
          credential: 'replay-not-a-real-key',
        });
        expect(account.status, JSON.stringify(account.body)).toBe(201);
      }
      const run = await api<{ id: string; node_id: string }>('POST', `/projects/${slug}/runs`, {
        mode: 'dev',
        node: nodeName,
      });
      expect(run.status, JSON.stringify(run.body)).toBe(201);
      expect(run.body.node_id).toBe(node.id);
      const ended = await until(
        async () => {
          const r = (await api<{ status: string; reason: string | null }>('GET', `/runs/${run.body.id}`)).body;
          return ['queued', 'starting', 'running'].includes(r.status) ? undefined : r;
        },
        () => logs(container),
        480_000,
      );
      // Ended by the agent (the replayed session exits 0), not by placement, image or runtime errors.
      expect(ended.status, ended.reason ?? '').toBe('succeeded');
      const log = await api<{ text?: string }>('GET', `/runs/${run.body.id}/log?format=text`);
      const logText = JSON.stringify(log.body);
      expect(logText).toContain(`to node ${nodeName}`);
      const transcript = await api(`GET`, `/runs/${run.body.id}/transcript`);
      // No join or API token in what the run and the node print.
      const nodeLog = execFileSync('sh', ['-c', `docker logs ${container} 2>&1`], { encoding: 'utf8' });
      for (const text of [logText, JSON.stringify(transcript.body), nodeLog]) {
        expect(text).not.toMatch(/vbm_[A-Za-z0-9_-]{8,}/);
        expect(text).not.toContain(created.body.secret);
      }
      // Cost on this host (documented in docs/INSTALL-NODE.md): the node container's peak memory and the times.
      let peak = 'n/a';
      try {
        const bytes = execFileSync('docker', ['exec', container, 'cat', '/sys/fs/cgroup/memory.peak'], {
          encoding: 'utf8',
        }).trim();
        peak = `${Math.round(Number(bytes) / 2 ** 20)} MB`;
      } catch {
        // cgroup v1 or an older kernel: no memory.peak.
      }
      const report =
        `foreign node ${FOREIGN}: ready after ${Math.round((joined - t0) / 1000)} s, run done after ` +
        `${Math.round((Date.now() - joined) / 1000)} s, container memory peak ${peak}\n`;
      // The script prints it after the suite (vitest hides the output of passing tests).
      if (env.VIBEM_IT_CLUSTER_REPORT) appendFileSync(env.VIBEM_IT_CLUSTER_REPORT, report);
    },
  );

  it(
    'remove --wipe: the node answers its plan, then deletes its data and config and exits (VM-275)',
    { timeout: 300_000 },
    async () => {
      const created = await api<Created>('POST', '/nodes/tokens', { name: 'it-wipe' });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const container = startNode('wipe', { token: created.body.secret, ca: created.body.ca_fingerprint! });
      await until(
        async () => {
          const r = await api<{ items: (NodeRow & { last_heartbeat: unknown })[] }>('GET', '/nodes');
          // A joined node's row is `ready` before its hello: wait for its first heartbeat (= connected), or the
          // removal finds it offline and keeps its data.
          return r.body.items.find((n) => n.name === 'it-wipe' && n.status === 'ready' && n.last_heartbeat);
        },
        () => logs(container),
      );
      // `ready` comes with the join; the wipe needs the node channel (its hello), else the master removes it offline.
      await until(
        async () =>
          (await api<{ connected: boolean }>('GET', '/nodes/it-wipe/logs')).body.connected ? true : undefined,
        () => logs(container),
      );
      const res = JSON.parse(vibem('node', 'rm', 'it-wipe', '--confirm-name', 'it-wipe', '--wipe', '--json')) as {
        wiped: boolean;
        wipe: { container: string | null; data_dir: string; volumes: string[] };
        notes: string[];
      };
      expect(res.wiped, JSON.stringify(res)).toBe(true);
      // The cluster's nodes have no Docker socket: the node cannot inspect or remove its container, says so and exits.
      expect(res.wipe.container).toBeNull();
      expect(res.notes.join('\n')).toMatch(/its own container was not found/);
      const state = await until(
        () => {
          const s = execFileSync('docker', ['inspect', '-f', '{{.State.Status}} {{.State.ExitCode}}', container], {
            encoding: 'utf8',
          }).trim();
          return s.startsWith('exited') ? s : undefined;
        },
        () => logs(container),
        60_000,
      );
      expect(state).toBe('exited 0');
      const log = logs(container);
      expect(log).toMatch(/node removed by the master with a wipe/);
      expect(log).toMatch(/node removal: data wiped/);
      // Its config (the node token) is gone; the data dir is empty.
      expect(() => execFileSync('docker', ['cp', `${container}:/data/node.json`, '-'], { stdio: 'ignore' })).toThrow();
      // The health file (task VM-454) goes with it.
      expect(() =>
        execFileSync('docker', ['cp', `${container}:/data/node-health.json`, '-'], { stdio: 'ignore' }),
      ).toThrow();
      const listing = execFileSync('sh', ['-c', `docker cp ${container}:${res.wipe.data_dir} - | tar -t`], {
        encoding: 'utf8',
      })
        .split('\n')
        .filter((l) => l.trim() && l.replace(/\/$/, '').split('/').length > 1);
      expect(listing).toEqual([]);
      expect((await api<{ items: NodeRow[] }>('GET', '/nodes')).body.items.map((n) => n.name)).not.toContain('it-wipe');
    },
  );

  it(
    'node update: an old-protocol node is cordoned; the automatic update reaches it through the update offer, it comes back and the smoke passes (VM-466, VM-2320)',
    { timeout: 400_000 },
    async () => {
      const created = await api<Created>('POST', '/nodes/tokens', { name: 'it-old' });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      // An "old" node: protocol 30 in its hello (test knob) and a fake container swap that records what it pulled.
      const container = startNode('old', { token: created.body.secret, ca: created.body.ca_fingerprint! }, undefined, [
        'VIBEM_TEST_PROTOCOL=30',
        `VIBEM_TEST_BUILD_COMMIT=${'0'.repeat(40)}`,
        'VIBEM_TEST_FAKE_SELF_UPDATE=1',
        'VIBEM_NODE_DATA=/data/node',
      ]);
      const state = (c: string) =>
        execFileSync('docker', ['inspect', '-f', '{{.State.Status}}', c], { encoding: 'utf8' }).trim();
      interface UpdateRow extends NodeRow {
        update?: { available: boolean; reason: string; protocol_mismatch: { proto: number } | null };
      }
      const nodeRow = async () =>
        (await api<{ items: UpdateRow[] }>('GET', '/nodes')).body.items.find((n) => n.name === 'it-old');
      // The master cordons it and closes with 4426; the node stops (no restart policy here: the test restarts it).
      const refused = await until(
        async () => {
          const n = await nodeRow();
          return n?.status === 'cordoned' && n.update?.protocol_mismatch && state(container) === 'exited'
            ? n
            : undefined;
        },
        () => logs(container),
      );
      expect(refused.update).toMatchObject({ protocol_mismatch: { proto: 30 } });
      expect(logs(container)).toMatch(/master refused the node/);

      // The default channel follows the master (VM-2320): the next tick queues the job, nobody starts it.
      const auto = await until(
        async () =>
          (
            await api<{ items: { id: string; kind: string; node_id: string | null; params: object }[] }>(
              'GET',
              '/jobs?limit=100',
            )
          ).body.items.find((j) => j.kind === 'node.update' && j.node_id === refused.id),
        async () => `${JSON.stringify(await nodeRow())}\n${await jobQueue()}`,
      );
      expect(auto.params).toMatchObject({ auto: true, force: false });
      const accepted = { job_id: auto.id };
      const jobLines = async () =>
        (await api<{ items: { line: string }[] }>('GET', `/jobs/${accepted.job_id}/logs?limit=200`)).body.items
          .map((l) => l.line)
          .join('\n');
      // The offer is pending once the job runs (VM-976): a node that connects before that is refused without it and,
      // with no restart policy here, never comes back — the job then waits 20 min for it and holds the master's queue.
      await until(
        async () => (/the update offer goes out when it connects again/.test(await jobLines()) ? true : undefined),
        async () => `job:\n${await jobLines()}\n${await jobQueue()}`,
      );
      // Its restart policy would bring it back: it connects with protocol 30 again and gets the update offer.
      execFileSync('docker', ['start', container], { stdio: 'ignore' });
      await until(
        () => (state(container) === 'exited' && /update offer: helper/.test(logs(container)) ? true : undefined),
        async () => `${logs(container)}\njob:\n${await jobLines()}\n${await jobQueue()}`,
      );
      const asked = JSON.parse(
        execFileSync('sh', ['-c', `docker cp ${container}:/data/node/test-self-update.json - | tar -xO`], {
          encoding: 'utf8',
        }),
      ) as { image: string; registry: string; password_set: boolean };
      // The published ref the master runs (VM-1581), anonymously: nothing was looked up or built in a registry.
      expect(asked.image).toBe(env.VIBEM_IT_CLUSTER_PUBLISHED);
      expect(asked.image).toMatch(/^ghcr\.io\/vibemachine-hq\/vibemachine:[^:@]+@sha256:[0-9a-f]{64}$/);
      expect(asked).toMatchObject({ registry: 'ghcr.io', password_set: false });
      expect(await jobLines()).toMatch(/published images: the node pulls them from ghcr\.io/);
      // The update helper would start the new container now; the updated node speaks the master's protocol.
      execFileSync('docker', ['start', container], { stdio: 'ignore' });
      interface JobRow {
        status: string;
        error: string | null;
        result: { result: string; from: { proto: number }; smoke: { name: string; ok: boolean }[] } | null;
      }
      let jobLog = '';
      const job = await until(
        async () => {
          const j = (await api<JobRow>('GET', `/jobs/${accepted.job_id}`)).body;
          const lines = (await api<{ items: { line: string }[] }>('GET', `/jobs/${accepted.job_id}/logs?limit=200`))
            .body;
          jobLog = `${JSON.stringify({ ...j, result: undefined })}\n${lines.items.map((l) => l.line).join('\n')}`;
          return ['succeeded', 'failed', 'cancelled'].includes(j.status) ? j : undefined;
        },
        async () => `job:\n${jobLog}\nnode:\n${logs(container)}\n${await jobQueue()}`,
        240_000,
      );
      expect(job.status, `${job.error ?? ''}\n${logs(container)}`).toBe('succeeded');
      expect(job.result!.result).toBe('updated');
      expect(job.result!.from.proto).toBe(30);
      expect(job.result!.smoke.length).toBeGreaterThan(0);
      expect(job.result!.smoke.every((c) => c.ok)).toBe(true);
      // The tiny hello run (VM-468): the node's replay runtime in this test mode.
      expect(job.result!.smoke).toContainEqual(expect.objectContaining({ name: 'hello run', ok: true }));
      const back = await nodeRow();
      expect(back?.status).toBe('ready');
      expect(back?.update).toMatchObject({ available: false, protocol_mismatch: null });
      // An automatic success is a line of the updates digest, not an item to look at.
      const inbox = await api<{ items: { title: string; context: string; status: string }[] }>(
        'GET',
        '/inbox?limit=50',
      );
      expect(inbox.body.items.map((i) => i.context)).toContainEqual(
        expect.stringMatching(/\(follows the master\) on (.+, )?it-old(,|$)/m),
      );
      expect(inbox.body.items.filter((i) => i.status === 'open' && i.title.includes('it-old') && !selfTest(i))).toEqual(
        [],
      );
    },
  );

  it(
    'cordon/drain: a cordoned node takes no new runs; a drained one lets its run finish, then stays cordoned (VM-5)',
    { timeout: 300_000 },
    async () => {
      // Its own node, project and account: runnable alone (VIBEM_IT_CLUSTER_FILTER=drain).
      const created = await api<Created>('POST', '/nodes/tokens', { name: 'it-drain' });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const container = startNode('drain', { token: created.body.secret, ca: created.body.ca_fingerprint! });
      // A joined node's row is `ready` before its hello: wait for its first heartbeat (= connected), or uncordon finds
      // it offline and leaves it `unreachable` (VM-557) — what the full suite hit under load (VM-685).
      const node = await until(
        async () =>
          (await api<{ items: (NodeRow & { last_heartbeat: unknown })[] }>('GET', '/nodes')).body.items.find(
            (n) => n.name === 'it-drain' && n.status === 'ready' && n.last_heartbeat,
          ),
        () => logs(container),
      );
      await ignoreHostLoad(node.id);
      const project = await api<{ slug: string }>('POST', '/projects', { name: 'Drain', key_prefix: 'DRN' });
      expect(project.status, JSON.stringify(project.body)).toBe(201);
      const slug = project.body.slug;
      expect(
        (await api('PATCH', `/projects/${slug}/repos/workspace`, { remote: 'http://git.example.invalid/drain.git' }))
          .status,
      ).toBe(200);
      const cfg = await api('PATCH', `/projects/${slug}/config`, {
        modes: { dev: { model: 'gpt-6-luna', effort: 'low', max_run_minutes: 5 } },
        mcp: { dev: [] },
        resources: { requests: { cpus: 0.1, memory_mb: 64 }, limits: { cpus: 1, memory_mb: 256 } },
      });
      expect(cfg.status, JSON.stringify(cfg.body)).toBe(200);
      const account = await api('POST', '/accounts', {
        provider: 'codex',
        name: 'codex-drain',
        kind: 'api_key',
        credential: 'replay-not-a-real-key',
      });
      expect(account.status, JSON.stringify(account.body)).toBe(201);
      type Placed = { id: string; node_id: string; error?: { details?: { reason?: string; nodes?: string[] } } };
      const start = () => api<Placed>('POST', `/projects/${slug}/runs`, { mode: 'dev', node: 'it-drain' });
      const nodeStatus = async () =>
        (await api<NodeRow & { cordon_reason: string | null }>('GET', `/nodes/${node.id}`)).body;

      // Cordoned (CLI): the chosen node refuses the run and says why.
      expect(vibem('node', 'cordon', 'it-drain').trim()).toBe('it-drain: cordoned (owner)');
      const refused = await start();
      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(refused.body.error?.details?.reason).toBe('no_placement');
      expect(JSON.stringify(refused.body.error?.details?.nodes)).toMatch(/it-drain[^"]*cordoned/);

      // Uncordoned: it takes the run again (each replayed session holds the node 20 s).
      expect(vibem('node', 'uncordon', 'it-drain').trim()).toBe('it-drain: ready');
      const run = await start();
      expect(run.status, JSON.stringify(run.body)).toBe(201);
      expect(run.body.node_id).toBe(node.id);
      await until(
        async () =>
          (await api<{ status: string }>('GET', `/runs/${run.body.id}`)).body.status === 'running' ? true : undefined,
        () => logs(container),
      );

      // Drain (CLI): draining while the run is active, no new run placed, the run finishes normally.
      expect(vibem('node', 'drain', 'it-drain').trim()).toBe('it-drain: draining — 1 active run(s) left');
      expect(await nodeStatus()).toMatchObject({ status: 'draining', cordon_reason: null });
      const duringDrain = await start();
      expect(duringDrain.status, JSON.stringify(duringDrain.body)).toBe(409);
      expect(JSON.stringify(duringDrain.body.error?.details?.nodes)).toMatch(/it-drain[^"]*draining/);
      // --wait returns once the run ended and the master cordoned the node (its sweep runs every 10 s; the CLI exits 1
      // when still draining after the wait, which fails here).
      // Async: a spawnSync would block this process's event loop for the whole wait, and the master closes the idle
      // keep-alive socket that the next fetch would then reuse ("other side closed").
      const waited = await new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
        execFile(
          process.execPath,
          [CLI, 'node', 'drain', 'it-drain', '--wait', '90'],
          { encoding: 'utf8', env: { ...env, VIBEM_API: url, VIBEM_TOKEN: token }, timeout: 120_000 },
          (error, out, err) => resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, out, err }),
        );
      });
      expect([waited.code, waited.out.trim()], waited.err).toEqual([0, 'it-drain: cordoned (drain)']);
      const ended = await until(async () => {
        const r = (await api<{ status: string; reason: string | null }>('GET', `/runs/${run.body.id}`)).body;
        return ['queued', 'starting', 'running'].includes(r.status) ? undefined : r;
      });
      expect(ended.status, ended.reason ?? '').toBe('succeeded');
      expect(await nodeStatus()).toMatchObject({ status: 'cordoned', cordon_reason: 'drain' });
      expect(vibem('node', 'show', 'it-drain')).toMatch(/status: cordoned \(drain\)/);
      expect((await start()).status).toBe(409);

      // Uncordon restores it: a new run is placed on it again.
      expect(vibem('node', 'uncordon', 'it-drain').trim()).toBe('it-drain: ready');
      const again = await start();
      expect(again.status, JSON.stringify(again.body)).toBe(201);
      expect(again.body.node_id).toBe(node.id);
      await api('POST', `/runs/${again.body.id}/stop`, {});
    },
  );
  it(
    'node agent restart: a running run is re-adopted, its transcript continues after the restart and it ends normally (VM-1661)',
    { timeout: 300_000 },
    async () => {
      // Its own node, project and account: runnable alone (VIBEM_IT_CLUSTER_FILTER=re-adopted). The replayed session
      // prints a line every 4 s and lives in the node's data dir, like a run container beside the node process.
      const created = await api<Created>('POST', '/nodes/tokens', { name: 'it-adopt' });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const container = startNode(
        'adopt',
        { token: created.body.secret, ca: created.body.ca_fingerprint! },
        undefined,
        ['VIBEM_TEST_FAKE_RUNTIME_DELAY_MS=2000', 'VIBEM_TEST_FAKE_RUNTIME_LINE_MS=4000'],
      );
      const node = await until(
        async () =>
          (await api<{ items: (NodeRow & { last_heartbeat: unknown })[] }>('GET', '/nodes')).body.items.find(
            (n) => n.name === 'it-adopt' && n.status === 'ready' && n.last_heartbeat,
          ),
        () => logs(container),
      );
      await ignoreHostLoad(node.id);
      const project = await api<{ slug: string }>('POST', '/projects', { name: 'Adopt', key_prefix: 'ADP' });
      expect(project.status, JSON.stringify(project.body)).toBe(201);
      const slug = project.body.slug;
      expect(
        (await api('PATCH', `/projects/${slug}/repos/workspace`, { remote: 'http://git.example.invalid/adopt.git' }))
          .status,
      ).toBe(200);
      const cfg = await api('PATCH', `/projects/${slug}/config`, {
        modes: { dev: { model: 'gpt-6-luna', effort: 'low', max_run_minutes: 5 } },
        mcp: { dev: [] },
        resources: { requests: { cpus: 0.1, memory_mb: 64 }, limits: { cpus: 1, memory_mb: 256 } },
      });
      expect(cfg.status, JSON.stringify(cfg.body)).toBe(200);
      const account = await api('POST', '/accounts', {
        provider: 'codex',
        name: 'codex-adopt',
        kind: 'api_key',
        credential: 'replay-not-a-real-key',
      });
      expect(account.status, JSON.stringify(account.body)).toBe(201);
      const run = await api<{ id: string; node_id: string }>('POST', `/projects/${slug}/runs`, {
        mode: 'dev',
        node: 'it-adopt',
      });
      expect(run.status, JSON.stringify(run.body)).toBe(201);
      expect(run.body.node_id).toBe(node.id);
      const raw = async () =>
        (await api<{ items: { seq: number; line?: string }[] }>('GET', `/runs/${run.body.id}/transcript?format=raw`))
          .body.items;
      // Two lines in: the session is mid-way when the node agent restarts (SIGTERM, then a fresh process).
      await until(
        async () => ((await raw()).length >= 2 ? true : undefined),
        () => logs(container),
        60_000,
      );
      execFileSync('docker', ['restart', '-t', '5', container], { stdio: 'ignore' });
      const ended = await until(
        async () => {
          const r = (await api<RunRow>('GET', `/runs/${run.body.id}`)).body;
          return ['queued', 'starting', 'running'].includes(r.status) ? undefined : r;
        },
        () => logs(container),
        120_000,
      );
      expect(ended.status, `${ended.reason ?? ''}\n${logs(container)}`).toBe('succeeded');
      expect(logs(container)).toMatch(/re-adopted 1 run\(s\) of the previous node process/);
      // The transcript has every line of the recording once, in order: the node saved where it stood on its way down.
      const fixture = readFileSync(
        join(import.meta.dirname, '../../agent-adapters/test/fixtures/codex/recorded-tool-call.jsonl'),
        'utf8',
      )
        .split('\n')
        .filter((l) => l.trim());
      const items = await raw();
      expect(items.map((i) => i.seq)).toEqual(fixture.map((_l, i) => i + 1));
      expect(items.map((i) => i.line)).toEqual(fixture);
      // The run log says so.
      const log = await api<{ items: { step: string; state: string; detail: string | null }[] }>(
        'GET',
        `/runs/${run.body.id}/log`,
      );
      expect(log.body.items.some((e) => e.step === 'session' && /re-adopted/.test(e.detail ?? ''))).toBe(true);
    },
  );

  it(
    'follow_master: an outdated idle node updates itself, a busy one waits for its run, a failing smoke rolls back with one item and no retry (VM-1593)',
    { timeout: 600_000 },
    async () => {
      // The nodes claim an older build (VIBEM_TEST_BUILD_COMMIT) until updated; the fake swap writes the marker and the
      // test restarts the container as the update helper would. The master ticks auto-update every 5 s here.
      const OLD = '0'.repeat(40);
      const marker = '/data/node/test-self-update.json';
      const knobs = [
        `VIBEM_TEST_BUILD_COMMIT=${OLD}`,
        'VIBEM_TEST_FAKE_SELF_UPDATE=1',
        'VIBEM_NODE_DATA=/data/node',
        'VIBEM_TEST_FAKE_RUNTIME_DELAY_MS=40000',
        // Runs the node does not re-adopt (like host runs, VM-1661): an update waits for them.
        'VIBEM_TEST_FAKE_RUNTIME_ADOPT=0',
      ];
      interface FollowRow extends NodeRow {
        build: string | null;
        auto_update?: { channel: string; update_available: boolean; reason: string };
      }
      interface JobRow {
        id: string;
        kind: string;
        status: string;
        node_id: string | null;
        params: Record<string, unknown>;
        error: string | null;
        created_by: string;
      }
      const row = async (name: string) =>
        (await api<{ items: FollowRow[] }>('GET', '/nodes')).body.items.find((n) => n.name === name);
      const updateJobs = async (nodeId: string) =>
        (await api<{ items: JobRow[] }>('GET', '/jobs?limit=100')).body.items.filter(
          (j) => j.kind === 'node.update' && j.node_id === nodeId,
        );
      const jobLines = async (id: string) =>
        (await api<{ items: { line: string }[] }>('GET', `/jobs/${id}/logs?limit=300`)).body.items
          .map((l) => l.line)
          .join('\n');
      const swapped = (c: string) => spawnSync('docker', ['exec', c, 'test', '-f', marker]).status === 0;
      const restart = (c: string) => execFileSync('docker', ['restart', '-t', '2', c], { stdio: 'ignore' });
      const ended = (id: string, c: string) =>
        until(
          async () => {
            const j = (await api<JobRow>('GET', `/jobs/${id}`)).body;
            return ['succeeded', 'failed', 'cancelled'].includes(j.status) ? j : undefined;
          },
          async () => `job ${id}:\n${await jobLines(id)}\nnode:\n${logs(c)}\n${await jobQueue()}`,
          240_000,
        );
      const openItems = async () =>
        (await api<{ items: { title: string; context: string; status: string }[] }>('GET', '/inbox?limit=100')).body
          .items;

      // 1. Idle: joined behind the master, the default channel queues the update job at once; no item on success.
      const t1 = await api<Created>('POST', '/nodes/tokens', { name: 'it-follow' });
      expect(t1.status, JSON.stringify(t1.body)).toBe(201);
      const c = startNode('follow', { token: t1.body.secret, ca: t1.body.ca_fingerprint! }, undefined, knobs);
      const node = await until(
        () => row('it-follow'),
        () => logs(c),
      );
      const job1 = await until(
        async () => (await updateJobs(node.id))[0],
        async () => `${JSON.stringify(await row('it-follow'))}\n${logs(c)}\n${await jobQueue()}`,
      );
      expect(job1.params).toMatchObject({ auto: true, force: false });
      expect(job1.created_by).toBe('system');
      await until(
        () => (swapped(c) ? true : undefined),
        async () => `${await jobLines(job1.id)}\n${logs(c)}`,
      );
      restart(c);
      const done1 = await ended(job1.id, c);
      expect(done1.status, `${done1.error ?? ''}\n${await jobLines(job1.id)}`).toBe('succeeded');
      // A success is a line of the updates digest (an item resolved from the start), no open item.
      const all1 = await openItems();
      const items1 = all1.filter((i) => i.title.includes('it-follow'));
      expect(items1.filter((i) => i.status === 'open' && !selfTest(i))).toEqual([]);
      // The day's summary may name other nodes too (its title is cut): the line is in the text.
      expect(all1.map((i) => i.context)).toContainEqual(
        expect.stringMatching(/\(follows the master\) on (.+, )?it-follow$/m),
      );
      const after1 = await row('it-follow');
      expect(after1?.status).toBe('ready');
      expect(after1?.auto_update).toMatchObject({ channel: 'follow_master', update_available: false });

      // 2. Busy: back on the old build with auto-update off, a run on it, then follow_master again: the job cordons
      // the node, waits for the run and swaps only after it ended.
      vibem('node', 'set', 'it-follow', '--set', 'maintenance.auto_update=off');
      execFileSync('docker', ['exec', c, 'rm', '-f', marker]);
      restart(c);
      await until(
        async () => {
          const n = await row('it-follow');
          return n?.status === 'ready' && n.build?.includes(OLD.slice(0, 8)) ? n : undefined;
        },
        () => logs(c),
      );
      await ignoreHostLoad(node.id);
      const project = await api<{ slug: string }>('POST', '/projects', { name: 'Follow', key_prefix: 'FLW' });
      expect(project.status, JSON.stringify(project.body)).toBe(201);
      const slug = project.body.slug;
      expect(
        (await api('PATCH', `/projects/${slug}/repos/workspace`, { remote: 'http://git.example.invalid/follow.git' }))
          .status,
      ).toBe(200);
      const cfg = await api('PATCH', `/projects/${slug}/config`, {
        modes: { dev: { model: 'gpt-6-luna', effort: 'low', max_run_minutes: 5 } },
        mcp: { dev: [] },
        resources: { requests: { cpus: 0.1, memory_mb: 64 }, limits: { cpus: 1, memory_mb: 256 } },
      });
      expect(cfg.status, JSON.stringify(cfg.body)).toBe(200);
      const account = await api('POST', '/accounts', {
        provider: 'codex',
        name: 'codex-follow',
        kind: 'api_key',
        credential: 'replay-not-a-real-key',
      });
      expect(account.status, JSON.stringify(account.body)).toBe(201);
      const run = await api<{ id: string; node_id: string }>('POST', `/projects/${slug}/runs`, {
        mode: 'dev',
        node: 'it-follow',
      });
      expect(run.status, JSON.stringify(run.body)).toBe(201);
      await until(
        async () =>
          (await api<{ status: string }>('GET', `/runs/${run.body.id}`)).body.status === 'running' ? true : undefined,
        () => logs(c),
      );
      vibem('node', 'set', 'it-follow', '--set', 'maintenance.auto_update=follow_master');
      const job2 = await until(async () => (await updateJobs(node.id)).find((j) => j.id !== job1.id), jobQueue);
      await until(
        async () => (/waiting for 1 active run\(s\) to end/.test(await jobLines(job2.id)) ? true : undefined),
        async () => `${await jobLines(job2.id)}\n${await jobQueue()}`,
      );
      expect((await api<NodeRow & { cordon_reason: string }>('GET', `/nodes/${node.id}`)).body).toMatchObject({
        status: 'cordoned',
        cordon_reason: 'image_update',
      });
      expect(swapped(c)).toBe(false);
      const runEnd = await until(async () => {
        const r = (await api<{ status: string; reason: string | null }>('GET', `/runs/${run.body.id}`)).body;
        return ['queued', 'starting', 'running'].includes(r.status) ? undefined : r;
      });
      expect(runEnd.status, runEnd.reason ?? '').toBe('succeeded');
      await until(
        () => (swapped(c) ? true : undefined),
        async () => `${await jobLines(job2.id)}\n${logs(c)}`,
      );
      restart(c);
      const done2 = await ended(job2.id, c);
      expect(done2.status, `${done2.error ?? ''}\n${await jobLines(job2.id)}`).toBe('succeeded');
      expect((await row('it-follow'))?.status).toBe('ready');

      // 3. A failing smoke: the old container is restored (back on the old build), exactly one item, not retried.
      const t3 = await api<Created>('POST', '/nodes/tokens', { name: 'it-follow-bad' });
      const bad = startNode('follow-bad', { token: t3.body.secret, ca: t3.body.ca_fingerprint! }, undefined, [
        ...knobs,
        'VIBEM_TEST_FAIL_SMOKE=1',
      ]);
      const badNode = await until(
        () => row('it-follow-bad'),
        () => logs(bad),
      );
      const job3 = await until(async () => (await updateJobs(badNode.id))[0], jobQueue);
      await until(
        () => (swapped(bad) ? true : undefined),
        async () => `${await jobLines(job3.id)}\n${logs(bad)}`,
      );
      restart(bad);
      await until(
        async () => (/restoring the old container/.test(await jobLines(job3.id)) ? true : undefined),
        async () => `${await jobLines(job3.id)}\n${logs(bad)}`,
      );
      // The update helper would bring the old container back now: the node claims its old build again.
      restart(bad);
      const done3 = await ended(job3.id, bad);
      expect(done3.status).toBe('failed');
      expect(done3.error).toMatch(/smoke failed: hello run/);
      const failures = (await openItems()).filter(
        (i) => i.status === 'open' && /^Automatic update of it-follow-bad to .+ failed$/.test(i.title),
      );
      expect(failures).toHaveLength(1);
      // Several ticks later: no second job for the same build, the node view says why.
      await new Promise((r) => setTimeout(r, 20_000));
      expect(await updateJobs(badNode.id)).toHaveLength(1);
      const badRow = await row('it-follow-bad');
      expect(badRow?.auto_update?.update_available).toBe(false);
      expect(badRow?.auto_update?.reason).toMatch(/^the automatic update to .+ failed \(job /);
    },
  );
});
