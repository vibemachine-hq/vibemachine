// Real Docker check of runs cloning their repos themselves (task VM-952, VM-805):
//   VIBEM_IT_DOCKER=1 VIBEM_IT_RUN_IMAGE=<run image with the clone step> \
//     pnpm vitest run packages/node/test/clone-in-run.it.test.ts
// A git server (smart HTTP through `git http-backend`, in a run-image container on the project's network) holds the
// remote; the node's RunExecutor with the real DockerRuntime and WorkspaceManager starts runs whose first container (the
// run image's entrypoint clone step) clones the repo into the session directory; the agent's container is a stand-in
// that looks at the session. Session directories must be at the same path on the Docker host (bind mounts): by default
// under the current directory (a run's workspace is), `VIBEM_IT_CLONE_DIR` overrides. Everything is memory-capped,
// named `vibem-…` and removed; works in runs (containers reached by name, no published ports).
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ClaudeCodeAdapter, CodexAdapter } from '@vibem/agent-adapters';
import {
  projectNetworkName,
  type NodeRunExitMessage,
  type RuntimeExit,
  type RuntimeHandle,
  type RuntimeSpec,
} from '@vibem/shared';
import { FakeRuntime } from '@vibem/shared/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AccountLocks, NodeDataDir } from '../src/data-dir.js';
import { secretsLine } from '../src/docker/runtime.js';
import { RunExecutor, type RunStart } from '../src/runs.js';
import { WorkspaceManager } from '../src/workspace.js';

const enabled = process.env.VIBEM_IT_DOCKER === '1';
const image = process.env.VIBEM_IT_RUN_IMAGE ?? 'vibemachine-run:dev';
const tag = Math.random().toString(36).slice(2, 8).toLowerCase();
const project = `itcl${tag}`;
// The test's own network: a run's Docker proxy refuses networks with the runtime's labels, so the clone container
// joins this one instead of the project network the runtime would create (the plan is checked below).
const net = `vibem-test-clone-${tag}`;
const server = `vibem-test-clonegit-${tag}`;
const PORT = 8080;
const runId = (n: string) => `01ITCL${tag.toUpperCase()}${n}`.padEnd(26, '0');

// Smart HTTP over `git http-backend` (CGI) for /srv/*.git, pushes allowed (the test pushes with docker exec).
const SERVER = String.raw`
const http = require('node:http');
const { spawn } = require('node:child_process');
http.createServer((req, res) => {
  const [path, query = ''] = req.url.split('?');
  const cgi = spawn('git', ['http-backend'], { env: { ...process.env, GIT_PROJECT_ROOT: '/srv', GIT_HTTP_EXPORT_ALL: '1',
    PATH_INFO: path, QUERY_STRING: query, REQUEST_METHOD: req.method, CONTENT_TYPE: req.headers['content-type'] || '',
    REMOTE_ADDR: '127.0.0.1' } });
  req.pipe(cgi.stdin);
  let head = Buffer.alloc(0), sent = false;
  cgi.stdout.on('data', (d) => {
    if (sent) return res.write(d);
    head = Buffer.concat([head, d]);
    const end = head.indexOf('\r\n\r\n');
    if (end < 0) return;
    const lines = head.slice(0, end).toString().split('\r\n');
    let status = 200;
    for (const l of lines) { const i = l.indexOf(':'); const k = l.slice(0, i).trim(); const v = l.slice(i + 1).trim();
      if (k.toLowerCase() === 'status') status = parseInt(v, 10); else res.setHeader(k, v); }
    res.writeHead(status); sent = true; res.write(head.slice(end + 4));
  });
  cgi.stdout.on('end', () => res.end());
}).listen(${PORT}, () => console.log('ready'));
`;

const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
/** Runs a shell script in the git server (the remote's side). */
const onServer = (script: string) =>
  docker('exec', '-u', '0', '-e', 'HOME=/tmp', server, 'sh', '-ec', `cd /srv; ${script}`);
/** Commits a file on the remote's main; returns the commit. */
const pushToRemote = (file: string) =>
  onServer(
    `rm -rf /tmp/w && git clone -q /srv/ws.git /tmp/w && cd /tmp/w && echo ${file} > ${file} && git add -A && ` +
      `git -c user.name=t -c user.email=t@t commit -qm ${file} && git push -q origin HEAD:main && git rev-parse HEAD`,
  );

let dir: string;
let data: NodeDataDir;
let wm: WorkspaceManager;
const reports: NodeRunExitMessage[] = [];

/** What the agent's container found (the stand-in records it instead of starting a provider CLI). */
interface View {
  spec: RuntimeSpec;
  alternates: boolean;
  /** The project's mirror dir existed when the agent started. */
  mirrors: boolean;
  head: string;
  files: string[];
}
const views: View[] = [];
const cloneContainers: RuntimeSpec[] = [];
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', `safe.directory=${cwd}`, '-C', cwd, ...args], { encoding: 'utf8' }).trim();

/**
 * The session's bind mounts as named volumes (a run's Docker proxy refuses bind mounts; on a node they are binds at the
 * same path): each is filled from the local directory before the container and copied back after it.
 */
function asVolumes(spec: RuntimeSpec, n: number): { mounts: RuntimeSpec['mounts']; back: () => void } {
  const mounts = (spec.mounts ?? []).map((m, i) => ({ ...m, vol: `vibem-test-clonevol-${tag}-${n}-${i}` }));
  const [uid, gid] = (spec.user ?? '0:0').split(':');
  const helper = `vibem-test-clonecp-${tag}-${n}`;
  const withHelper = (fn: () => void) => {
    docker(
      'create',
      '--name',
      helper,
      '-m',
      '64m',
      '--label',
      `clone-it=${tag}`,
      ...mounts.flatMap((m) => ['-v', `${m.vol}:${m.target}`]),
      '-u',
      '0',
      '--entrypoint',
      'sh',
      image,
      '-c',
      `chown ${uid}:${gid} ${mounts.map((m) => `'${m.target}'`).join(' ')}`,
    );
    try {
      fn();
    } finally {
      docker('rm', '-f', helper);
    }
  };
  withHelper(() => {
    for (const m of mounts) docker('cp', `${m.source}/.`, `${helper}:${m.target}`);
    docker('start', '-a', helper);
  });
  return {
    mounts: mounts.map(({ vol, ...m }) => ({ ...m, source: vol })),
    back: () =>
      withHelper(() => {
        for (const m of mounts) if (!m.readonly) docker('cp', `${helper}:${m.target}/.`, m.source);
      }),
  };
}

/**
 * The clone container started with the docker CLI from the exact spec the executor built (image and its entrypoint,
 * argv, env, secrets as the first stdin line like the docker runtime sends them, user, cwd, mounts, memory). The docker
 * runtime itself cannot create containers through a run's Docker proxy (its `vibem.*` labels are refused); its
 * translation of a spec is covered by runtime.test.ts.
 */
function startWithCli(spec: RuntimeSpec, mounts: NonNullable<RuntimeSpec['mounts']>): RuntimeHandle {
  const name = `vibem-test-clonerun-${tag}-${cloneContainers.length}`;
  const secrets = spec.secretEnv && Object.keys(spec.secretEnv).length ? spec.secretEnv : undefined;
  const child = spawn(
    'docker',
    [
      'run',
      '--rm',
      '-i',
      '--name',
      name,
      '--label',
      `clone-it=${tag}`,
      '--network',
      net,
      '-m',
      `${spec.limits?.memoryMb ?? 256}m`,
      '-u',
      spec.user ?? '0:0',
      // No working dir: Docker hands a named volume that is the working dir to root (a node's bind mount keeps its
      // owner); the clone step does not depend on it.
      ...Object.entries({ ...spec.env, ...(secrets ? { VIBEM_SECRETS_STDIN: '1' } : {}) }).flatMap(([k, v]) => [
        '-e',
        `${k}=${v}`,
      ]),
      ...mounts.flatMap((m) => ['-v', `${m.source}:${m.target}${m.readonly ? ':ro' : ''}`]),
      spec.image!,
      ...spec.argv,
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );
  child.stdin.end(secrets ? secretsLine(secrets) : '');
  const lines: string[] = [];
  let wake: () => void = () => undefined;
  let closed = false;
  const take = (chunk: Buffer) => {
    lines.push(...chunk.toString().split('\n').filter(Boolean));
    wake();
  };
  child.stdout.on('data', take);
  child.stderr.on('data', take);
  const done = new Promise<RuntimeExit>((resolve) =>
    child.on('close', (code) => {
      closed = true;
      wake();
      resolve({ exitCode: code, killed: false });
    }),
  );
  return {
    id: name,
    async *output() {
      for (;;) {
        while (lines.length) yield lines.shift()!;
        if (closed) return;
        await new Promise<void>((r) => (wake = r));
      }
    },
    wait: () => done,
    stop: () => {
      child.kill('SIGINT');
      return done;
    },
  };
}

/** The clone container for real; a stand-in for the agent's container that looks at the session. */
class CloneRealRuntime extends FakeRuntime {
  constructor() {
    super('docker');
  }
  override async start(spec: RuntimeSpec) {
    if (spec.runId.endsWith('-clone')) {
      cloneContainers.push(spec);
      // What the executor asked for: the project's network, the run's labels, the plan, the token as a secret.
      expect(spec.network).toBe(projectNetworkName(project));
      expect(spec.labels?.['vibem.run']).toBe(spec.runId.replace(/-clone$/, ''));
      expect(spec.secretEnv?.VIBEM_GIT_READ_TOKEN).toBe('vgr_x');
      const vols = asVolumes(spec, cloneContainers.length);
      const handle = startWithCli(spec, vols.mounts ?? []);
      return {
        ...handle,
        wait: async () => {
          const exit = await handle.wait();
          vols.back();
          return exit;
        },
      };
    }
    views.push({
      spec,
      alternates: existsSync(join(spec.cwd, '.git', 'objects', 'info', 'alternates')),
      mirrors: existsSync(join(dir, 'workspaces', 'clone-it', 'mirrors')),
      head: git(spec.cwd, 'rev-parse', 'HEAD'),
      files: git(spec.cwd, 'ls-files').split('\n'),
    });
    // The agent's work: one commit on the run branch, which post-run git pushes (VM-953).
    execFileSync('sh', ['-c', 'echo work > "$1"', 'sh', join(spec.cwd, `work-${views.length}.md`)]);
    git(spec.cwd, 'add', '-A');
    git(spec.cwd, '-c', 'user.name=agent', '-c', 'user.email=a@a', 'commit', '-qm', `agent work ${views.length}`);
    this.script({ output: [], exitCode: 0 });
    return super.start(spec);
  }
}

function run(id: string, extra: Partial<RunStart> = {}): RunStart {
  return {
    id,
    project_id: project,
    project_slug: 'clone-it',
    mode: 'dev',
    provider: 'codex',
    model: 'gpt-6-luna',
    effort: 'low',
    as_root: false,
    prompt: 'Say hi.',
    resume_session: null,
    branch: `vibem/run-${id}`,
    max_run_minutes: 5,
    resources: { mem_limit_mb: 256, cpus: 1, pids: 256 },
    network: { policy: 'full', allow: [] },
    account: null,
    image,
    repos: [
      {
        name: 'workspace',
        role: 'workspace',
        remote: `http://${server}:${PORT}/ws.git`,
        path: '.',
        default_branch: 'main',
        merge_to: 'main',
        readonly: false,
        push_allow: [],
        push_deny: [],
      },
    ],
    ...extra,
  };
}

let executor: RunExecutor;
const until = async (cond: () => boolean, ms = 120_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 50));
  }
};
const exitOf = (id: string) => reports.find((r) => r.run_id === id);

beforeAll(async () => {
  if (!enabled) return;
  dir = mkdtempSync(join(process.env.VIBEM_IT_CLONE_DIR ?? process.cwd(), '.vibem-it-clone-'));
  docker('network', 'create', '--label', `clone-it=${tag}`, net);
  docker(
    'run',
    '-d',
    '--name',
    server,
    '--network',
    net,
    '-m',
    '128m',
    '--label',
    `clone-it=${tag}`,
    '-u',
    '0',
    '--entrypoint',
    'node',
    image,
    '-e',
    SERVER,
  );
  const end = Date.now() + 20_000;
  while (!docker('logs', server).includes('ready')) {
    if (Date.now() > end) throw new Error(`git server did not start: ${docker('logs', server)}`);
    execFileSync('sleep', ['0.2']);
  }
  onServer('git init -q --bare -b main ws.git && git -C ws.git config http.receivepack true');
  pushToRemote('seed.md');
  data = new NodeDataDir(join(dir, 'data'), { homes: [join(dir, 'home')] });
  await data.init();
  wm = new WorkspaceManager(join(dir, 'workspaces'));
  executor = new RunExecutor({
    runtime: new CloneRealRuntime(),
    workspace: {
      prepare: (i) => wm.prepare(i),
      afterClone: (i, w, r) => wm.afterClone(i, w, r),
      commits: (...a) => wm.commits(...a),
      changedPaths: (...a) => wm.changedPaths(...a),
      push: (...a) => wm.push(...a),
      // Interactive sessions stay between turns; here nothing is released until the end.
      release: () => Promise.resolve(),
    },
    dataDir: data,
    locks: new AccountLocks(data.path('locks')),
    adapters: { claude: new ClaudeCodeAdapter(), codex: new CodexAdapter() },
    image,
    masterUrl: 'http://vibem-master.invalid:3100',
    nodeId: 'NODEIT',
    stopGraceMs: 10,
  });
  executor.attach({
    requestSecrets: () =>
      Promise.resolve({ VIBEM_TOKEN: 'vbm_x', VIBEM_GIT_PROXY: '/git-proxy', VIBEM_GIT_READ_TOKEN: 'vgr_x' }),
    runEvent: () => Promise.resolve(),
    closeRun: () => Promise.resolve(),
    reportRun: (msg) => {
      if (msg.type === 'run.exit') reports.push(msg);
    },
  });
}, 120_000);

afterAll(() => {
  if (!enabled) return;
  const ids = docker('ps', '-aq', '--filter', `label=clone-it=${tag}`).split('\n').filter(Boolean);
  if (ids.length) docker('rm', '-f', ...ids);
  const vols = docker('volume', 'ls', '-q')
    .split('\n')
    .filter((v) => v.startsWith(`vibem-test-clonevol-${tag}-`));
  if (vols.length) docker('volume', 'rm', '-f', ...vols);
  try {
    docker('network', 'rm', net);
  } catch {
    // already gone
  }
  // The clones belong to this uid (the session user); the git server's root-owned files never left its container.
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!enabled)('runs clone their repos in a first container of the run (VM-952)', () => {
  it('fresh from the remote, no alternates, no mirror; a parallel update does not touch an earlier clone; resume keeps it', async () => {
    const before = pushToRemote('just-before-a.md');
    const a = runId('A');
    await executor.start(run(a));
    await until(() => !!exitOf(a));
    expect(exitOf(a)?.outcome, exitOf(a)?.reason ?? '').toBe('succeeded');
    expect(cloneContainers.map((c) => c.runId)).toEqual([`${a}-clone`]);
    expect(views[0]!.head).toBe(before);
    expect(views[0]!.files).toContain('just-before-a.md');
    expect(views[0]!.alternates).toBe(false);
    expect(views[0]!.spec.mounts?.some((m) => /mirrors/.test(m.source))).toBe(false);
    // No mirror when the agent started (post-run git stages the branch in one afterwards; VM-953 removes that).
    expect(views[0]!.mirrors).toBe(false);
    // The clone container is gone once it exited (only the git server is left).
    expect(docker('ps', '-aq', '--filter', `label=clone-it=${tag}`).split('\n')).toHaveLength(1);

    // Another run updates the remote; the next run sees it, the first run's clone stays as it was.
    const later = pushToRemote('pushed-by-another-run.md');
    const b = runId('B');
    await executor.start(run(b));
    await until(() => !!exitOf(b));
    expect(exitOf(b)?.outcome, exitOf(b)?.reason ?? '').toBe('succeeded');
    expect(views[1]!.head).toBe(later);
    expect(git(views[0]!.spec.cwd, 'rev-parse', 'HEAD~1')).toBe(before);
    expect(existsSync(join(views[0]!.spec.cwd, 'pushed-by-another-run.md'))).toBe(false);

    // The first session resumed (a later turn): no clone container, the same clone.
    reports.length = 0;
    await executor.start(run(a, { resume_session: 'thread-a' }));
    await until(() => !!exitOf(a));
    expect(cloneContainers.map((c) => c.runId)).toEqual([`${a}-clone`, `${b}-clone`]);
    expect(views[2]!.spec.cwd).toBe(views[0]!.spec.cwd);
    expect(views[2]!.head).toBe(git(views[0]!.spec.cwd, 'rev-parse', 'HEAD~1'));

    // Post-run git pushed each run branch from the run's clone through its session's staging repo (VM-953).
    expect(exitOf(a)?.branches).toEqual({ workspace: `vibem/run-${a}` });
    expect(onServer(`git -C ws.git log --format=%s vibem/run-${a}`).split('\n')).toEqual([
      'agent work 3',
      'agent work 1',
      'just-before-a.md',
      'seed.md',
    ]);
    expect(onServer(`git -C ws.git log --format=%s -1 vibem/run-${b}`)).toBe('agent work 2');
    expect(existsSync(join(dir, 'workspaces', 'clone-it', 'sessions', a, 'push', 'workspace.git'))).toBe(true);
  }, 300_000);
});
