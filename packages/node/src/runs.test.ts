// Node run sessions (task 268): workspace → account lease → session env → container → transcript → exit report.
import { RunPeaks } from './run-peaks.js';
import { execFileSync } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeCodeAdapter, CodexAdapter } from '@vibem/agent-adapters';
import {
  OOM_CHILD_NOTE,
  type AgentEvent,
  type NodeRunExitMessage,
  type NodeRunStatusMessage,
  type NodeRunSalvagedMessage,
  type NodeRunStepMessage,
} from '@vibem/shared';
import { FakeRuntime } from '@vibem/shared/testing';
import type { Runtime, RuntimeExit, RuntimeHandle, RuntimeInstance } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountLocks, NodeDataDir } from './data-dir.js';
import {
  autoCommitArgv,
  commandRuns,
  imageCliVersion,
  OutputTail,
  keepOnLimit,
  outcomeOf,
  stderrForReason,
  plainMasterUrl,
  readProxyPath,
  readProxyUrl,
  RUN_GIT_STATUS_CACHE_MS,
  RUN_MASTER_CA_PATH,
  RUN_STDIN_DIR,
  RunExecutor,
  runDockerSocketPath,
  type RunChannel,
  type RunExecutorOptions,
  type RunImageSource,
  resolveRunImage,
  type RunStart,
  workerEnv,
} from './runs.js';
import { claudeShellScript } from '../test/claude-shell.js';
import { ImageBuildError, type EnsuredImage, type EnsureImageInput } from './images.js';
import type { RunControl } from './docker/run-control.js';
import { registryAuthHeader } from './docker/deploy-proxy.js';
import { WorkspaceManager, type PrepareInput, type PreparedWorkspace } from './workspace.js';

const RUN = '01M8A0000000000000000000R1';
const PROJECT = '01M8A0000000000000000000P1';
const codexFixture = (name: string) =>
  readFileSync(
    join(import.meta.dirname, '..', '..', 'agent-adapters', 'test', 'fixtures', 'codex', `${name}.jsonl`),
    'utf8',
  )
    .split('\n')
    .filter(Boolean);

let tmp: string;
let data: NodeDataDir;
let locks: AccountLocks;
let runtime: FakeRuntime;
let prepared: PrepareInput[];
let events: { line: string; events: readonly AgentEvent[] }[];
let reports: (NodeRunStatusMessage | NodeRunExitMessage)[];
let steps: NodeRunStepMessage[];
let closed: string[];
let secretsAsked: string[];
let executor: RunExecutor;
/** Added to every session env (a test sets and clears it). */
let extraSecrets: Record<string, string> = {};

const channel: RunChannel = {
  requestSecrets: (runId) => {
    secretsAsked.push(runId);
    return Promise.resolve({
      VIBEM_TOKEN: 'vbm_run_token',
      CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x',
      ...extraSecrets,
    });
  },
  runEvent: (_runId, line, evs) => {
    events.push({ line, events: evs });
    return Promise.resolve();
  },
  closeRun: (runId) => {
    closed.push(runId);
    return Promise.resolve();
  },
  reportRun: (msg) =>
    msg.type === 'run.step' ? steps.push(msg) : msg.type === 'run.salvaged' ? undefined : reports.push(msg),
};

function run(extra: Partial<RunStart> = {}): RunStart {
  return {
    id: RUN,
    project_id: PROJECT,
    project_slug: 'alpha',
    mode: 'dev',
    provider: 'codex',
    model: 'gpt-6-luna',
    effort: 'low',
    as_root: false,
    prompt: 'Run cat note.txt and reply with the secret word.',
    resume_session: null,
    branch: `vibem/run-${RUN}`,
    max_run_minutes: 5,
    resources: { mem_limit_mb: 1024, cpus: 1, pids: 256 },
    network: { policy: 'full', allow: [] },
    account: null,
    repos: [],
    ...extra,
  };
}

const exitReport = () => reports.find((r): r is NodeRunExitMessage => r.type === 'run.exit');
const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
};

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-runs-'));
  data = new NodeDataDir(join(tmp, 'data'), { homes: [join(tmp, 'home')] });
  await data.init();
  locks = new AccountLocks(data.path('locks'));
  runtime = new FakeRuntime();
  prepared = [];
  events = [];
  reports = [];
  steps = [];
  wsWarnings = undefined;
  wsFetched = undefined;
  closed = [];
  secretsAsked = [];
  executor = new RunExecutor(executorOptions());
  executor.attach(channel);
});

/** The executor of the tests above (`extra` overrides options, e.g. shorter timers). */
function executorOptions(extra: Partial<RunExecutorOptions> = {}): RunExecutorOptions {
  return {
    runtime,
    workspace: {
      prepare: (input) => {
        prepared.push(input);
        const ws: PreparedWorkspace = {
          sessionId: input.sessionId,
          dir: `/work/${input.sessionId}`,
          metaDir: `/meta/${input.sessionId}`,
          mounts: [{ source: `/host/work/${input.sessionId}`, target: `/work/${input.sessionId}`, readonly: false }],
          user: '1000:1000',
          repos: [],
          env: { GIT_CONFIG_GLOBAL: '/meta/gitconfig' },
          ...(wsWarnings ? { warnings: wsWarnings } : {}),
          ...(wsFetched ? { fetched: wsFetched } : {}),
        };
        return Promise.resolve(ws);
      },
    },
    dataDir: data,
    locks,
    adapters: { claude: new ClaudeCodeAdapter(), codex: new CodexAdapter() },
    image: 'vibemachine-run:dev',
    masterUrl: 'http://master:3100',
    nodeId: 'NODE1',
    accountWaitMs: 200,
    stopGraceMs: 10,
    ...extra,
  };
}
afterEach(async () => {
  // A stopped run may still be creating its cache dirs (task VM-89): retry ENOTEMPTY instead of failing.
  await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

/** Notes the fake workspace reports (task VM-69). */
let wsWarnings: string[] | undefined;
let wsFetched: PreparedWorkspace['fetched'];

describe('RunExecutor', () => {
  it('runtime host (task 467): runs on the host runtime, reports image host, no manual control; refused without one', async () => {
    expect(executor.runtimes()).toEqual(['docker']);
    await expect(executor.start(run({ runtime: 'host' }))).rejects.toThrow(/no host runtime/);
    const host = new FakeRuntime();
    const ex = new RunExecutor({
      ...(executor as unknown as { opts: RunExecutorOptions }).opts,
      hostRuntime: host,
      hostRunUser: '995:995',
    });
    ex.attach(channel);
    expect(ex.runtimes()).toEqual(['docker', 'host']);
    host.script({ output: codexFixture('recorded-tool-call'), hang: true });
    await ex.start(run({ runtime: 'host' }));
    await until(() => host.started.length === 1 && reports.some((r) => r.type === 'run.status'));
    expect(runtime.started).toHaveLength(0);
    // The node's dedicated run user, not the session owner (task 468).
    expect(host.started[0]!.user).toBe('995:995');
    expect(reports.find((r) => r.type === 'run.status')).toMatchObject({ image: 'host' });
    await expect(ex.control(RUN, { action: 'pause' })).rejects.toThrow(/host runs/);
    await ex.stop(RUN, 'test over');
    await until(() => exitReport() !== undefined);
    expect(exitReport()).toMatchObject({ outcome: 'stopped' });
  });

  it('a host runtime with isolation gaps (VM-2167: macOS) stamps them on run.status and logs them', async () => {
    const host = Object.assign(new FakeRuntime(), {
      isolationGaps: (spec: { limits?: { memoryMb?: number } }) => [
        `memory limit ${spec.limits?.memoryMb} MB not enforced (no cgroups on macOS)`,
        'NoNewPrivileges not available on macOS',
      ],
    });
    const ex = new RunExecutor({ ...(executor as unknown as { opts: RunExecutorOptions }).opts, hostRuntime: host });
    ex.attach(channel);
    host.script({ output: codexFixture('recorded-tool-call'), exitCode: 0 });
    await ex.start(run({ runtime: 'host' }));
    await until(() => reports.some((r) => r.type === 'run.status'));
    const memory = host.started[0]!.limits?.memoryMb;
    expect(reports.find((r) => r.type === 'run.status')).toMatchObject({
      image: 'host',
      isolation_gaps: [
        `memory limit ${memory} MB not enforced (no cgroups on macOS)`,
        'NoNewPrivileges not available on macOS',
      ],
    });
    await until(() => exitReport() !== undefined);
    // A Docker run has none.
    reports.length = 0;
    runtime.script({ output: codexFixture('recorded-tool-call'), exitCode: 0 });
    await executor.start(run());
    await until(() => reports.some((r) => r.type === 'run.status'));
    expect(reports.find((r) => r.type === 'run.status')).not.toHaveProperty('isolation_gaps');
    await until(() => exitReport() !== undefined);
  });

  it('a macOS host tool set (VM-2169): host runs install and mount the darwin tools, container runs the Linux ones', async () => {
    const calls: string[] = [];
    const set = (tag: string) => ({
      ensureProvider: (p: string) => (calls.push(`${tag}:provider:${p}`), Promise.resolve(null)),
      ensureCurrent: (n: string) => (calls.push(`${tag}:current:${n}`), Promise.resolve(null)),
      ensureTool: (n: string, v: string) => (calls.push(`${tag}:pin:${n}@${v}`), Promise.resolve(false)),
      ensureMcp: () => Promise.resolve(null),
    });
    // The darwin set has codex 1.2.3 installed, the Linux one 9.9.9: each run's PATH names its own.
    await data.toolVersionDir('codex', '1.2.3', 'darwin-arm64');
    await data.activateTool('codex', '1.2.3', 'darwin-arm64');
    await data.toolVersionDir('lighthouse', '1.0.0', 'darwin-arm64'); // the project pin
    await data.toolVersionDir('codex', '9.9.9');
    await data.activateTool('codex', '9.9.9');
    const host = new FakeRuntime();
    const ex = new RunExecutor({
      ...(executor as unknown as { opts: RunExecutorOptions }).opts,
      ...set('linux'),
      hostRuntime: host,
      hostTools: { platform: 'darwin-arm64', ...set('darwin') },
    });
    ex.attach(channel);
    host.script({ output: codexFixture('recorded-tool-call'), hang: true });
    await ex.start(run({ runtime: 'host', needs: ['playwright'], tools: { lighthouse: '1.0.0' } }));
    await until(() => host.started.length === 1);
    expect(calls).toEqual(['darwin:provider:codex', 'darwin:current:playwright', 'darwin:pin:lighthouse@1.0.0']);
    const spec = host.started[0]!;
    expect(spec.mounts?.find((m) => m.target === '/vibem/tools')?.source).toBe(join(data.root, 'tools-darwin-arm64'));
    expect(spec.env?.PATH).toContain('/vibem/tools/codex/1.2.3/bin');
    expect(spec.env?.PATH).not.toContain('/usr/local/sbin');
    // Versions in use are per tool set: a Linux tool update never prunes what a darwin session runs, and vice versa.
    expect(ex.toolVersionsInUse('darwin-arm64')).toEqual({ codex: ['1.2.3'], lighthouse: ['1.0.0'] });
    expect(ex.toolVersionsInUse()).toEqual({});
    await ex.stop(RUN, 'test over');
    await until(() => exitReport() !== undefined);

    calls.length = 0;
    reports.length = 0;
    runtime.script({ output: codexFixture('recorded-tool-call'), hang: true });
    await ex.start(run({ needs: ['playwright'] }));
    await until(() => runtime.started.length === 1);
    expect(calls).toEqual(['linux:provider:codex', 'linux:current:playwright']);
    expect(runtime.started[0]!.mounts?.find((m) => m.target === '/vibem/tools')?.source).toBe(data.path('tools'));
    expect(runtime.started[0]!.env?.PATH).toContain('/vibem/tools/codex/9.9.9/bin');
    expect(ex.toolVersionsInUse()).toEqual({ codex: ['9.9.9'] });
    await ex.stop(RUN, 'test over');
    await until(() => exitReport() !== undefined);
  });

  it('GPUs (task VM-272): docker runs pass them to the runtime; the host runtime fails such a run', async () => {
    const devices = [
      {
        path: '/dev/dri/renderD128',
        kind: 'gpu' as const,
        label: 'gpu0',
        protect: 'none' as const,
        gpu: { vendor: 'nvidia' as const, index: 0 },
      },
    ];
    runtime.script({ output: codexFixture('recorded-tool-call'), exitCode: 0 });
    await executor.start(run({ devices }));
    await until(() => runtime.started.length === 1);
    expect(runtime.started[0]!.gpus).toEqual([{ vendor: 'nvidia', index: 0, path: '/dev/dri/renderD128' }]);
    expect(runtime.started[0]!.devices).toEqual([{ path: '/dev/dri/renderD128', readonly: false }]);
    await until(() => exitReport() !== undefined);

    reports.length = 0;
    const host = new FakeRuntime();
    const ex = new RunExecutor({ ...(executor as unknown as { opts: RunExecutorOptions }).opts, hostRuntime: host });
    ex.attach(channel);
    await ex.start(run({ runtime: 'host', devices }));
    await until(() => exitReport() !== undefined);
    expect(host.started).toHaveLength(0);
    expect(exitReport()).toMatchObject({ outcome: 'failed', reason: expect.stringMatching(/no GPU passthrough/) });
  });

  it('a Codex node-login run sends the account windows from its session rollout (task 540)', async () => {
    const day = join(data.accountDir('codex-pi'), 'codex', 'sessions', '2026', '11', '29');
    mkdirSync(day, { recursive: true });
    writeFileSync(
      join(day, 'rollout-2026-11-29T03-00-00-01a213c3-68c5-7af1-88d5-b9fc019e06c2.jsonl'),
      `${JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 42, window_minutes: 300, resets_at: 1795620871 } } } })}\n`,
    );
    runtime.script({ output: codexFixture('recorded-tool-call'), exitCode: 0 });
    await executor.start(run({ account: { id: 'codex-pi', node_login: true } }));
    await until(() => exitReport() !== undefined);
    const sent = events.flatMap((e) => e.events).find((e) => e.kind === 'rate_windows');
    expect(sent).toEqual({
      kind: 'rate_windows',
      windows: [
        { name: 'primary', utilization: 0.42, resetsAt: new Date(1795620871000).toISOString(), windowMinutes: 300 },
      ],
    });
  });

  it('a running Codex session sends live usage and rising account windows from its rollout (VM-1984)', async () => {
    const day = join(data.accountDir('codex-pi'), 'codex', 'sessions', '2026', '12', '14');
    mkdirSync(day, { recursive: true });
    const file = join(day, 'rollout-2026-12-14T17-29-55-01a213c3-68c5-7af1-88d5-b9fc019e06c2.jsonl');
    const count = (pct: number, total: number, input: number) =>
      `${JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { total_tokens: total },
            last_token_usage: {
              input_tokens: input,
              cached_input_tokens: 40,
              output_tokens: 5,
              total_tokens: input + 5,
            },
          },
          rate_limits: {
            primary: { used_percent: pct, window_minutes: 300, resets_at: 1797000000 },
            secondary: { used_percent: 3, window_minutes: 10080, resets_at: 1797500000 },
          },
        },
      })}\n`;
    writeFileSync(file, count(20, 105, 100));
    const ex = new RunExecutor({
      ...(executor as unknown as { opts: RunExecutorOptions }).opts,
      codexRolloutPollMs: 20,
    });
    ex.attach(channel);
    // One long turn: thread.started and turn.started, then no output while the agent works.
    runtime.script({ output: codexFixture('recorded-tool-call').slice(0, 2), hang: true });
    await ex.start(run({ account: { id: 'codex-pi', node_login: true } }));
    const sent = () => events.filter((e) => e.line === '{"type":"vibem.codex_rollout"}').flatMap((e) => e.events);
    const primary = () =>
      sent()
        .filter((e) => e.kind === 'rate_windows')
        .map((e) => (e as Extract<AgentEvent, { kind: 'rate_windows' }>).windows[0]!.utilization);
    await until(() => primary().length === 1);
    expect(primary()).toEqual([0.2]);
    writeFileSync(file, count(55, 300, 190), { flag: 'a' });
    await until(() => primary().length === 2);
    expect(primary()).toEqual([0.2, 0.55]);
    // Each model call of the turn once; the one written before turn.started belonged to an earlier turn.
    expect(sent().filter((e) => e.kind === 'usage_live')).toEqual([
      expect.objectContaining({ id: 'codex-300', usage: expect.objectContaining({ input: 150, cache_read: 40 }) }),
    ]);
    await ex.stop(RUN, 'test over');
    await until(() => exitReport() !== undefined);
  });

  it('runs the CLI in the run image with workspace, account lease, session env; streams events; reports exit', async () => {
    runtime.script({ output: codexFixture('recorded-tool-call'), exitCode: 0 });
    await executor.start(run({ account: { id: 'codex-pi', node_login: true } }));
    await until(() => exitReport() !== undefined);

    expect(prepared[0]).toMatchObject({
      projectSlug: 'alpha',
      sessionId: RUN,
      branch: `vibem/run-${RUN}`,
      asRoot: false,
    });
    expect(secretsAsked).toEqual([RUN]);
    const spec = runtime.started[0]!;
    expect(spec).toMatchObject({
      runId: RUN,
      image: 'vibemachine-run:dev',
      cwd: `/work/${RUN}`,
      user: '1000:1000',
      network: 'vibem-proj-01m8a0000000000000000000p1',
      limits: { memoryMb: 1024, cpus: 1, pids: 256 },
      labels: { 'vibem.run': RUN, 'vibem.project': PROJECT, 'vibem.mode': 'dev', 'vibem.node': 'NODE1' },
      stdin: 'Run cat note.txt and reply with the secret word.',
    });
    expect(spec.argv).toEqual(expect.arrayContaining(['codex', 'exec', '--json', '-m', 'gpt-6-luna']));
    expect(spec.env).toMatchObject({
      VIBEM_API: 'http://master:3100',
      GIT_CONFIG_GLOBAL: '/meta/gitconfig',
      CODEX_HOME: '/vibem/account/codex',
    });
    // Session secrets travel apart from the stored Env (task 252).
    expect(spec.secretEnv).toEqual({ VIBEM_TOKEN: 'vbm_run_token', CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x' });
    expect(spec.env.VIBEM_TOKEN).toBeUndefined();
    expect(JSON.stringify(spec.env)).not.toContain('sk-ant-oat01-x');
    // The account dir is mounted read-write under the lease; the workspace mount comes first.
    expect(spec.mounts?.[0]?.target).toBe(`/work/${RUN}`);
    expect(spec.mounts).toEqual(
      expect.arrayContaining([expect.objectContaining({ target: '/vibem/account', readonly: false })]),
    );

    expect(events.map((e) => e.events.map((x) => x.kind).join(','))).toEqual([
      'session',
      '',
      'tool',
      '',
      'text',
      'usage,result',
    ]);
    expect(reports.map((r) => r.type)).toEqual(['run.status', 'run.exit']);
    expect(exitReport()).toMatchObject({ outcome: 'succeeded', exit_code: 0, reason: 'agent finished' });
    // Nothing measured its memory here (no run stats): the peak is unknown, the limit is the run's (task VM-441).
    expect(exitReport()).toMatchObject({ peak_memory_mb: null, limit_mb: 1024 });
    expect(closed).toEqual([RUN]);
    expect(executor.activeRuns()).toEqual([]);
    // The lease was released: the account can be taken again right away.
    (await locks.acquire('codex-pi', 'next', { timeoutMs: 50 })).release();
  });

  it('reports the peak memory the run stats recorded, and the limit for an OOM kill (task VM-441)', async () => {
    const peaks = new RunPeaks();
    const ex = new RunExecutor(executorOptions({ runPeaks: peaks }));
    ex.attach(channel);
    peaks.observe(RUN, 777.5);
    runtime.script({ output: codexFixture('recorded-tool-call'), exitCode: 0 });
    await ex.start(run({ account: { id: 'codex-pi', node_login: true } }));
    await until(() => exitReport() !== undefined);
    expect(exitReport()).toMatchObject({ outcome: 'succeeded', peak_memory_mb: 777.5, limit_mb: 1024 });
    expect(peaks.peak(RUN)).toBeNull();
  });

  it('an https master with the internal CA (VM-34): sessions keep https and get the CA as a file and env', async () => {
    const ca = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';
    const ex = new RunExecutor(executorOptions({ masterUrl: 'https://master:3100', masterCa: ca }));
    ex.attach(channel);
    runtime.script({ output: codexFixture('recorded-tool-call'), exitCode: 0 });
    await ex.start(run({ account: { id: 'codex-pi', node_login: true } }));
    await until(() => exitReport() !== undefined);
    const spec = runtime.started.at(-1)!;
    expect(spec.env).toMatchObject({
      VIBEM_API: 'https://master:3100',
      VIBEM_CA_FILE: RUN_MASTER_CA_PATH,
      NODE_EXTRA_CA_CERTS: RUN_MASTER_CA_PATH,
    });
    expect(spec.files?.[RUN_MASTER_CA_PATH]).toBe(ca);
    // A plain-HTTP override (VIBEM_RUN_MASTER_URL) gets no CA.
    const plain = new RunExecutor(executorOptions({ masterUrl: 'http://master:3100', masterCa: ca }));
    plain.attach(channel);
    runtime.script({ output: codexFixture('recorded-tool-call'), exitCode: 0 });
    await plain.start(run({ id: '01M8A0000000000000000RUN02', account: { id: 'codex-pi', node_login: true } }));
    await until(() => runtime.started.length === 2);
    expect(runtime.started[1]!.env.VIBEM_CA_FILE).toBeUndefined();
    expect(runtime.started[1]!.files?.[RUN_MASTER_CA_PATH]).toBeUndefined();
    expect(plainMasterUrl('https://master:3100', ca)).toBe('http://master:3100');
    expect(plainMasterUrl('https://master:3100', undefined)).toBe('https://master:3100');
  });

  it('git reads the master proxy over TLS as vibem-master (VM-580): hosts entry when full, the sidecar when restricted', async () => {
    const ca = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';
    const proxySecrets = {
      ...channel,
      requestSecrets: () => Promise.resolve({ VIBEM_GIT_PROXY: '/git-proxy', VIBEM_GIT_TOKEN: 'vgr_x' }),
    };
    let names = ['localhost', 'vibem-master'];
    const logs: string[] = [];
    const ex = new RunExecutor(
      executorOptions({
        masterUrl: 'https://master.lan:3100',
        masterCa: ca,
        masterCertNames: () => Promise.resolve(names),
        resolveHost: (h) => Promise.resolve(h === 'master.lan' ? '10.0.1.5' : null),
        log: (m) => logs.push(m),
      }),
    );
    ex.attach(proxySecrets);
    const go = async (id: string, extra: Partial<RunStart>) => {
      const n = runtime.started.length;
      runtime.script({ output: codexFixture('recorded-tool-call'), exitCode: 0 });
      await ex.start(run({ id, account: { id: 'codex-pi', node_login: true }, ...extra }));
      await until(() => runtime.started.length === n + 1);
      return { input: prepared.at(-1)!, spec: runtime.started.at(-1)! };
    };
    const full = await go('01M8A0000000000000000RUNF1', { extra_hosts: ['db:10.0.1.9'] });
    expect(full.input.readProxy).toBe('https://vibem-master:3100/git-proxy');
    expect(full.input.readProxyCaFile).toBe(RUN_MASTER_CA_PATH);
    expect(full.spec.extraHosts).toEqual(['db:10.0.1.9', 'vibem-master:10.0.1.5']);
    expect(full.spec.files?.[RUN_MASTER_CA_PATH]).toBe(ca);
    const restricted = await go('01M8A0000000000000000RUNR1', { network: { policy: 'none', allow: [] } });
    expect(restricted.input.readProxy).toBe('https://vibem-master:3100/git-proxy');
    expect(restricted.spec.extraHosts).toBeUndefined();
    expect(restricted.spec.egress?.aliases).toEqual(['vibem-master']);
    // A master whose certificate lacks the name yet: the plain port of the same master, logged.
    names = ['localhost'];
    const old = await go('01M8A0000000000000000RUNO1', {});
    expect(old.input.readProxy).toBe('http://master.lan:3100/git-proxy');
    expect(old.input.readProxyCaFile).toBeUndefined();
    expect(old.spec.extraHosts).toBeUndefined();
    expect(logs.join('\n')).toMatch(/plain HTTP: the master's certificate lacks vibem-master/);
    // Host-runtime runs (VM-660): no /etc/hosts of their own; git pins the name with curloptResolve (git >= 2.37).
    names = ['localhost', 'vibem-master'];
    let gitVersion: string | null = '2.47.3';
    const host = new FakeRuntime();
    const hx = new RunExecutor(
      executorOptions({
        masterUrl: 'https://master.lan:3100',
        masterCa: ca,
        masterCertNames: () => Promise.resolve(names),
        resolveHost: (h) => Promise.resolve(h === 'master.lan' ? '10.0.1.5' : null),
        hostGitVersion: () => Promise.resolve(gitVersion),
        hostRuntime: host,
        log: (m) => logs.push(m),
      }),
    );
    hx.attach(proxySecrets);
    const goHost = async (id: string) => {
      const n = host.started.length;
      host.script({ output: codexFixture('recorded-tool-call'), exitCode: 0 });
      await hx.start(run({ id, runtime: 'host', account: { id: 'codex-pi', node_login: true } }));
      await until(() => host.started.length === n + 1);
      return { input: prepared.at(-1)!, spec: host.started.at(-1)! };
    };
    const onHost = await goHost('01M8A0000000000000000RUNH1');
    expect(onHost.input.readProxy).toBe('https://vibem-master:3100/git-proxy');
    expect(onHost.input.readProxyCaFile).toBe(RUN_MASTER_CA_PATH);
    expect(onHost.input.readProxyResolve).toBe('vibem-master:3100:10.0.1.5');
    expect(onHost.spec.files?.[RUN_MASTER_CA_PATH]).toBe(ca);
    gitVersion = '2.30.2';
    const oldGit = await goHost('01M8A0000000000000000RUNH2');
    expect(oldGit.input.readProxy).toBe('http://master.lan:3100/git-proxy');
    expect(oldGit.input.readProxyResolve).toBeUndefined();
    expect(logs.join('\n')).toMatch(/plain HTTP: git on the host \(2\.30\.2\) is older than 2\.37/);
  });

  it('MCP servers (task 292): claude gets --mcp-config with a reference-only file, resolved env in secrets', async () => {
    const gitChannel: RunChannel = {
      ...channel,
      requestSecrets: () =>
        Promise.resolve({
          VIBEM_TOKEN: 'vbm_run_token',
          VIBEM_GIT_TOKEN: 'git-read-tok',
          VIBEM_GIT_PUSH_TOKEN: 'git-push-tok',
          SENTRY_KEY: 'sentry-secret',
        }),
    };
    executor.attach(gitChannel);
    runtime.script({ output: [], exitCode: 0 });
    const logs: string[] = [];
    (executor as unknown as { opts: RunExecutorOptions }).opts.log = (m) => logs.push(m);
    const servers: NonNullable<RunStart['mcp_servers']> = [
      {
        name: 'gitea',
        transport: 'stdio',
        command: 'gitea-mcp',
        args: ['-t', 'stdio'],
        url: null,
        env: { GITEA_HOST: 'http://gitea:3000', GITEA_ACCESS_TOKEN: '${VIBEM_GIT_TOKEN}' },
        headers: {},
        tool_allowlist: [],
      },
      {
        name: 'sentry',
        transport: 'http',
        command: null,
        args: [],
        url: 'https://sentry.example/mcp',
        env: {},
        headers: { Authorization: 'Bearer {{secret:SENTRY_KEY}}' },
        tool_allowlist: ['list_issues'],
      },
      {
        name: 'pusher',
        transport: 'stdio',
        command: 'p',
        args: [],
        url: null,
        env: { T: '${VIBEM_GIT_PUSH_TOKEN}' },
        headers: {},
        tool_allowlist: [],
      },
    ];
    await executor.start(run({ provider: 'claude', model: 'claude-haiku-5-5', mcp_servers: servers }));
    await until(() => exitReport() !== undefined);
    const spec = runtime.started[0]!;
    expect(spec.argv).toEqual(
      expect.arrayContaining(['--mcp-config', '/tmp/vibem-mcp.json', '--allowedTools', 'mcp__sentry__list_issues']),
    );
    const file = spec.files?.['/tmp/vibem-mcp.json'];
    expect(Object.keys(JSON.parse(file!).mcpServers)).toEqual(['gitea', 'sentry']);
    expect(file).toContain('"GITEA_ACCESS_TOKEN": "${GITEA_ACCESS_TOKEN}"');
    expect(file).toContain('Bearer ${SENTRY_KEY}');
    expect(file).not.toMatch(/git-read-tok|sentry-secret|git-push-tok/);
    // The resolved MCP env travels with the secrets, never in the stored Env; the push token is not resolvable.
    expect(spec.secretEnv).toMatchObject({ GITEA_ACCESS_TOKEN: 'git-read-tok', SENTRY_KEY: 'sentry-secret' });
    expect(spec.secretEnv?.VIBEM_GIT_PUSH_TOKEN).toBeUndefined();
    expect(JSON.stringify(spec.env)).not.toMatch(/git-read-tok|sentry-secret|git-push-tok/);
    expect(logs).toContain(`run ${RUN}: MCP server pusher skipped: needs VIBEM_GIT_PUSH_TOKEN in the run env`);
    // …and in the run's own log as a warning (VM-2193).
    expect(steps).toContainEqual(
      expect.objectContaining({
        step: 'tools',
        state: 'warn',
        detail: expect.stringMatching(/^MCP server left out of this session: pusher \(needs VIBEM_GIT_PUSH_TOKEN/),
      }),
    );
  });

  it('MCP servers (task 292): codex gets -c mcp_servers overrides and no file in CODEX_HOME', async () => {
    runtime.script({ output: [], exitCode: 0 });
    await executor.start(
      run({
        mcp_servers: [
          {
            name: 'playwright',
            transport: 'stdio',
            command: 'playwright-mcp',
            args: [],
            url: null,
            env: {},
            headers: {},
            tool_allowlist: [],
          },
        ],
      }),
    );
    await until(() => exitReport() !== undefined);
    const spec = runtime.started[0]!;
    expect(spec.argv).toEqual(
      expect.arrayContaining(['-c', 'mcp_servers.playwright={ command = "playwright-mcp", args = [] }']),
    );
    expect(spec.files).toBeUndefined();
    expect(spec.argv).not.toContain('--mcp-config');
  });

  it('skills (task 145): Claude gets a session plugin via --plugin-dir, Codex $HOME/.agents/skills; no account dir', async () => {
    const skills = [
      {
        name: 'ui-testing',
        content: '---\nname: ui-testing\ndescription: d\n---\nbody',
        files: { 'scripts/shot.sh': 'echo', '../escape': 'x' },
      },
    ];
    runtime.script({ output: [], exitCode: 0 });
    await executor.start(run({ provider: 'claude', model: 'claude-haiku-5-5', skills }));
    await until(() => exitReport() !== undefined);
    const claude = runtime.started[0]!;
    expect(claude.argv).toEqual(expect.arrayContaining(['--plugin-dir', '/tmp/vibem-skills/vibem']));
    expect(Object.keys(claude.files ?? {}).sort()).toEqual([
      '/tmp/vibem-skills/vibem/.claude-plugin/plugin.json',
      '/tmp/vibem-skills/vibem/skills/ui-testing/SKILL.md',
      '/tmp/vibem-skills/vibem/skills/ui-testing/scripts/shot.sh',
    ]);
    expect(JSON.parse(claude.files!['/tmp/vibem-skills/vibem/.claude-plugin/plugin.json']!).name).toBe('vibem');
    expect(claude.files!['/tmp/vibem-skills/vibem/skills/ui-testing/SKILL.md']).toContain('name: ui-testing');
  });

  it('skills (task 145): Codex reads them from $HOME/.agents/skills with HOME set to the run home', async () => {
    runtime.script({ output: [], exitCode: 0 });
    await executor.start(
      run({
        skills: [{ name: 'vibem-protocol', content: '---\nname: vibem-protocol\ndescription: d\n---\n', files: {} }],
      }),
    );
    await until(() => exitReport() !== undefined);
    const codex = runtime.started[0]!;
    expect(Object.keys(codex.files ?? {})).toEqual(['/home/vibem/.agents/skills/vibem-protocol/SKILL.md']);
    expect(codex.env?.HOME).toBe('/home/vibem');
    expect(codex.argv).not.toContain('--plugin-dir');
    expect(JSON.stringify(Object.keys(codex.files ?? {}))).not.toMatch(/vibem\/account|CODEX_HOME/);
  });

  it('attaches the project’s open browser session (task 358): CDP env, secret header, Playwright MCP over CDP', async () => {
    const released: string[] = [];
    const asked: string[] = [];
    (executor as unknown as { opts: RunExecutorOptions }).opts.browsers = {
      attach: (projectId) => {
        asked.push(projectId);
        return Promise.resolve({
          id: 'B1',
          host: '172.17.0.9',
          port: 9222,
          header: 'x-vibem-browser-token: tok123',
          release: () => released.push('B1'),
        });
      },
    };
    const playwright = {
      name: 'playwright',
      transport: 'stdio' as const,
      command: 'playwright-mcp',
      args: ['--headless'],
      url: null,
      env: {},
      headers: {},
      tool_allowlist: [],
    };
    runtime.script({ output: [], exitCode: 0 });
    await executor.start(run({ provider: 'claude', model: 'claude-haiku-5-5', mcp_servers: [playwright] }));
    await until(() => exitReport() !== undefined);
    const full = runtime.started[0]!;
    expect(asked).toEqual([PROJECT]);
    expect(full.env.VIBEM_BROWSER_CDP).toBe('http://172.17.0.9:9222');
    // The token header is a secret (never in the stored Env); the MCP server gets the CDP endpoint and header.
    expect(full.secretEnv).toMatchObject({
      VIBEM_BROWSER_CDP_HEADER: 'x-vibem-browser-token: tok123',
      PLAYWRIGHT_MCP_CDP_HEADERS: 'x-vibem-browser-token: tok123',
      PLAYWRIGHT_MCP_CDP_ENDPOINT: 'http://172.17.0.9:9222',
    });
    expect(JSON.stringify(full.env)).not.toContain('tok123');
    expect(full.files?.['/tmp/vibem-mcp.json']).toContain(
      '"PLAYWRIGHT_MCP_CDP_ENDPOINT": "${PLAYWRIGHT_MCP_CDP_ENDPOINT}"',
    );
    expect(released).toEqual(['B1']);

    // A restricted run reaches it through the egress sidecar's forward.
    reports.length = 0;
    runtime.script({ output: [], exitCode: 0 });
    await executor.start(
      run({
        id: '01M8A0000000000000000000R2',
        provider: 'claude',
        model: 'claude-haiku-5-5',
        network: { policy: 'allowlist', allow: ['registry.npmjs.org'] },
        mcp_servers: [playwright],
      }),
    );
    await until(() => exitReport() !== undefined);
    const restricted = runtime.started[1]!;
    expect(restricted.egress?.forwards).toEqual(expect.arrayContaining([{ port: 9222, target: '172.17.0.9:9222' }]));
    expect(restricted.env.VIBEM_BROWSER_CDP).toBe('http://vibem-egress-01m8a0000000000000000000r2:9222');
    expect(restricted.env.NO_PROXY).toContain('vibem-egress-01m8a0000000000000000000r2');
    expect(released).toEqual(['B1', 'B1']);
  });

  it('without a browser session the Playwright MCP is unchanged (task 358)', async () => {
    (executor as unknown as { opts: RunExecutorOptions }).opts.browsers = { attach: () => Promise.resolve(null) };
    runtime.script({ output: [], exitCode: 0 });
    await executor.start(
      run({
        mcp_servers: [
          {
            name: 'playwright',
            transport: 'stdio',
            command: 'playwright-mcp',
            args: [],
            url: null,
            env: {},
            headers: {},
            tool_allowlist: [],
          },
        ],
      }),
    );
    await until(() => exitReport() !== undefined);
    const spec = runtime.started[0]!;
    expect(spec.env.VIBEM_BROWSER_CDP).toBeUndefined();
    expect(JSON.stringify(spec.argv)).not.toContain('PLAYWRIGHT_MCP_CDP');
  });

  it('worktree context (task 164): appended to the prompt after checkout, accounted in run.status', async () => {
    const asked: unknown[] = [];
    (executor as unknown as { opts: RunExecutorOptions }).opts.worktreeContext = {
      gather: (spec, repos) => {
        asked.push({ spec, repos });
        return Promise.resolve({
          text: '## Repository map (tracked files: top-level symbols)\n\nsrc/a.ts: a()',
          sections: [{ name: 'repo_map', tokens: 14, items: 1 }],
        });
      },
    };
    runtime.script({ output: codexFixture('recorded-tool-call'), exitCode: 0 });
    const context = { terms: ['cart'], repo_map_tokens: 500, code_search_tokens: 0 };
    await executor.start(run({ context }));
    await until(() => exitReport() !== undefined);
    expect(asked).toEqual([{ spec: context, repos: [] }]);
    expect(runtime.started[0]!.stdin).toBe(
      'Run cat note.txt and reply with the secret word.\n\n## Repository map (tracked files: top-level symbols)\n\nsrc/a.ts: a()\n',
    );
    expect(reports[0]).toMatchObject({ type: 'run.status', context: [{ name: 'repo_map', tokens: 14, items: 1 }] });
  });

  it('passes the run disk limit to the runtime as its hard quota (task 256)', async () => {
    runtime.script({ output: [], exitCode: 0 });
    await executor.start(run({ resources: { mem_limit_mb: 1024, cpus: 1, pids: 256, disk_gb: 20 } }));
    await until(() => exitReport() !== undefined);
    expect(runtime.started[0]!.limits).toMatchObject({ memoryMb: 1024, cpus: 1, pids: 256, diskGb: 20 });
  });

  it('tools in the run get worker counts from its CPU limit; node env values win (VM-1041)', async () => {
    runtime.script({ output: [], exitCode: 0 });
    await executor.start(
      run({
        resources: { mem_limit_mb: 2048, cpus: 2.5, pids: 512 },
        node_env: { MAKEFLAGS: '-j1' },
      } as Partial<RunStart>),
    );
    await until(() => exitReport() !== undefined);
    expect(runtime.started[0]!.env).toMatchObject({
      VIBEM_RUN_CPUS: '2',
      VITEST_MAX_WORKERS: '2',
      VITEST_MAX_THREADS: '2',
      VITEST_MIN_THREADS: '1',
      PLAYWRIGHT_WORKERS: '2',
      CARGO_BUILD_JOBS: '2',
      MAKEFLAGS: '-j1',
    });
    expect(workerEnv(0.5)).toMatchObject({ VIBEM_RUN_CPUS: '1', MAKEFLAGS: '-j1' });
    expect(workerEnv(Number.NaN)).toEqual({});
  });

  it('run containers die first and yield CPU under host pressure (task VM-130)', async () => {
    runtime.script({ output: [], exitCode: 0 });
    await executor.start(run({ resources: { mem_limit_mb: 7256, cpus: 4, pids: 1024 } }));
    await until(() => exitReport() !== undefined);
    const limits = runtime.started[0]!.limits!;
    expect(limits).toEqual({
      memoryMb: 7256,
      cpus: 4,
      pids: 1024,
      memoryHighMb: 6893,
      oomScoreAdj: 800,
      cpuShares: 256,
    });
    // memory.high a little below the hard limit; high OOM score (master/node: 0); weight below Docker's 1024.
    expect(limits.memoryHighMb!).toBeLessThan(limits.memoryMb!);
    expect(limits.oomScoreAdj!).toBeGreaterThan(0);
    expect(limits.cpuShares!).toBeLessThan(1024);
  });

  it('node settings (task VM-134): image, DNS, hosts, swap and pressure settings from run.start reach the spec', async () => {
    runtime.script({ output: [], exitCode: 0 });
    await executor.start(
      run({
        resources: {
          mem_limit_mb: 2000,
          cpus: 2,
          pids: 512,
          swap_mb: 256,
          memory_high_pct: 80,
          oom_score_adj: 500,
          cpu_shares: 128,
        },
        image: 'vibemachine-run:custom',
        dns: ['10.0.1.53'],
        extra_hosts: ['gitea.example.com:10.0.1.5'],
      }),
    );
    await until(() => exitReport() !== undefined);
    const spec = runtime.started[0]!;
    expect(spec.image).toBe('vibemachine-run:custom');
    expect(spec.dns).toEqual(['10.0.1.53']);
    expect(spec.extraHosts).toEqual(['gitea.example.com:10.0.1.5']);
    expect(spec.limits).toEqual({
      memoryMb: 2000,
      cpus: 2,
      pids: 512,
      memoryHighMb: 1600,
      oomScoreAdj: 500,
      cpuShares: 128,
      swapMb: 256,
    });
    expect(reports.find((r) => r.type === 'run.status')).toMatchObject({ image: 'vibemachine-run:custom' });
  });

  it('node mounts and env (task VM-135): checked sources and plain env reach the spec, ro by default', async () => {
    const shared = join(tmp, 'shared');
    const models = join(tmp, 'models');
    await mkdir(shared, { recursive: true });
    await mkdir(models, { recursive: true });
    runtime.script({ output: [], exitCode: 0 });
    await executor.start(
      run({
        node_mounts: [
          { source: shared, target: '/data/shared', readonly: true, required: true },
          { source: models, target: '/srv/models', readonly: false, required: false },
          { source: join(tmp, 'absent'), target: '/srv/absent', readonly: true, required: false },
        ],
        node_env: { HF_HOME: '/srv/models', VIBEM_API: 'http://evil' },
      }),
    );
    await until(() => exitReport() !== undefined);
    expect(exitReport()!.outcome).toBe('succeeded');
    const spec = runtime.started[0]!;
    expect(spec.mounts).toEqual(
      expect.arrayContaining([
        { source: shared, target: '/data/shared', readonly: true, keepOwner: true },
        { source: models, target: '/srv/models', readonly: false, keepOwner: true },
      ]),
    );
    expect(spec.mounts!.some((m) => m.target === '/srv/absent')).toBe(false);
    expect(spec.env.HF_HOME).toBe('/srv/models');
    // The node env is the lowest layer: the master's VIBEM_API wins.
    expect(spec.env.VIBEM_API).not.toBe('http://evil');
    const placement = steps.find((s) => s.step === 'placement');
    expect(placement).toMatchObject({ state: 'warn' });
    expect(placement!.detail).toContain('/srv/absent: source');
    expect(placement!.mounts_skipped).toEqual([
      { source: join(tmp, 'absent'), target: '/srv/absent', problem: expect.stringMatching(/missing/) },
    ]);
  });

  it('a missing required node mount refuses the run before the workspace (task VM-135)', async () => {
    await executor.start(
      run({ node_mounts: [{ source: join(tmp, 'nope'), target: '/data/x', readonly: true, required: true }] }),
    );
    await until(() => exitReport() !== undefined);
    expect(exitReport()).toMatchObject({ outcome: 'failed' });
    expect(exitReport()!.reason).toMatch(/placement refused on this node: required mount .*nope.* missing/);
    expect(runtime.started).toHaveLength(0);
    expect(steps.some((s) => s.step === 'workspace')).toBe(false);
  });

  it('a node mount of the data dir or a login dir is refused on the node (task VM-135)', async () => {
    const home = join(tmp, 'somehome');
    await mkdir(join(home, '.claude'), { recursive: true });
    await executor.start(
      run({
        node_mounts: [
          { source: join(tmp, 'data'), target: '/data/d', readonly: true, required: false },
          { source: home, target: '/data/h', readonly: true, required: true },
        ],
      }),
    );
    await until(() => exitReport() !== undefined);
    expect(exitReport()!.reason).toMatch(/holds \.claude/);
    expect(steps.find((s) => s.step === 'placement')).toMatchObject({ state: 'failed' });
  });

  it('memory.high at 100 % is off (task VM-134)', async () => {
    runtime.script({ output: [], exitCode: 0 });
    await executor.start(run({ resources: { mem_limit_mb: 2000, cpus: 2, pids: 512, memory_high_pct: 100 } }));
    await until(() => exitReport() !== undefined);
    expect(runtime.started[0]!.limits).not.toHaveProperty('memoryHighMb');
  });

  it('without MCP servers: claude gets only --strict-mcp-config and no file', async () => {
    runtime.script({ output: [], exitCode: 0 });
    await executor.start(run({ provider: 'claude', model: 'claude-haiku-5-5' }));
    await until(() => exitReport() !== undefined);
    const spec = runtime.started[0]!;
    expect(spec.argv).toContain('--strict-mcp-config');
    expect(spec.argv).not.toContain('--mcp-config');
    expect(spec.files).toBeUndefined();
  });

  it('a crash after the pids limit refused threads names the limit and its config key; the last stderr lines (VM-758)', () => {
    const crash = {
      exitCode: 134,
      killed: false,
      pids: { peak: 1024, limit: 1024, refused: 3 },
      stderrTail:
        'line 1\nline 2\n  #  node[57]: WorkerThreadsTaskRunner::DelayedTaskScheduler::Start()\n' +
        '  #  Assertion failed: (0) == (uv_thread_create(t.get(), start_thread, this))\n\nAborted\n',
    };
    const out = outcomeOf(crash, {}, undefined);
    expect(out.outcome).toBe('failed');
    expect(out.reason).toBe(
      'pids limit hit: the run reached its limit of 1024 processes/threads (3 refused) — raise resources.limits.pids; ' +
        'exit code 134 (SIGABRT); last stderr: line 1 ⏎ line 2 ⏎ #  node[57]: WorkerThreadsTaskRunner::DelayedTaskScheduler::Start() ⏎ ' +
        '#  Assertion failed: (0) == (uv_thread_create(t.get(), start_thread, this)) ⏎ Aborted',
    );
    // A crash without a refused thread: the signal and stderr only; the adapter's error wins over the exit code.
    expect(outcomeOf({ ...crash, pids: { peak: 300, limit: 4096, refused: 0 } }, {}, undefined).reason).toMatch(
      /^exit code 134 \(SIGABRT\); last stderr: line 1/,
    );
    expect(outcomeOf({ ...crash, pids: undefined, stderrTail: undefined }, { error: 'boom' }, undefined).reason).toBe(
      'boom',
    );
    // Killed by the node's stop: no signal text; a succeeded run stays succeeded even after a refused thread.
    expect(outcomeOf({ exitCode: 137, killed: true }, {}, undefined).reason).toBe('exit code 137');
    expect(outcomeOf({ ...crash, exitCode: 0 }, { result: true }, undefined).outcome).toBe('succeeded');
    expect(stderrForReason('x'.repeat(1000))).toHaveLength(600);
  });

  it('reports limits, auth failures, non-zero exits and OOM as outcomes', () => {
    const exit = (exitCode: number | null, oom = false) => ({ exitCode, killed: false, oom });
    expect(outcomeOf(exit(1), { limit: 'usage limit reached' }, undefined)).toMatchObject({ outcome: 'limited' });
    expect(outcomeOf(exit(1), { error: 'refresh token was already used', auth: true }, undefined)).toMatchObject({
      outcome: 'failed',
      reason: 'login failed: refresh token was already used',
    });
    expect(outcomeOf(exit(0), { result: false }, undefined)).toMatchObject({ outcome: 'failed' });
    expect(outcomeOf(exit(137, true), {}, undefined)).toMatchObject({ outcome: 'failed', oom: true });
    // A child killed for memory earlier while the agent finished with exit 0 and an ok result (VM-313): succeeded, the
    // OOM kept as a flag and a note — the run's work is merged.
    expect(outcomeOf(exit(0, true), { result: true }, undefined)).toEqual({
      exit_code: 0,
      oom: true,
      killed: false,
      outcome: 'succeeded',
      reason: OOM_CHILD_NOTE,
    });
    expect(outcomeOf(exit(0, true), {}, undefined)).toMatchObject({ outcome: 'succeeded', oom: true });
    // A non-zero exit (or a failed result) after an OOM kill still fails with reason oom.
    expect(outcomeOf(exit(1, true), { result: true }, undefined)).toMatchObject({
      outcome: 'failed',
      reason: 'oom: the run exceeded its memory limit',
    });
    expect(outcomeOf(exit(0, true), { result: false }, undefined)).toMatchObject({ outcome: 'failed', oom: true });
    expect(outcomeOf(exit(2), {}, undefined).reason).toBe('exit code 2');
    expect(outcomeOf(exit(130), { limit: 'x' }, 'stopped by owner')).toMatchObject({ outcome: 'stopped' });
  });

  it('stop: SIGINT to the running session, outcome stopped with the reason; unknown runs → false', async () => {
    runtime.script({ hang: true });
    await executor.start(run({ provider: 'claude', model: 'claude-haiku-5-5' }));
    await until(() => reports.some((r) => r.type === 'run.status'));
    expect(await executor.stop('01M8A0000000000000000000XX', 'x')).toBe(false);
    expect(await executor.stop(RUN, 'stopped by owner')).toBe(true);
    await until(() => exitReport() !== undefined);
    expect(exitReport()).toMatchObject({ outcome: 'stopped', reason: 'stopped by owner' });
  });

  it('takeover (task 81): a stop with keep interrupts the session but reports it idle with the stop reason', async () => {
    runtime.script({ hang: true });
    await executor.start(run({ provider: 'claude', model: 'claude-haiku-5-5' }));
    await until(() => reports.some((r) => r.type === 'run.status'));
    expect(await executor.stop(RUN, 'taken over by owner', false, true)).toBe(true);
    await until(() => exitReport() !== undefined);
    expect(exitReport()).toMatchObject({ outcome: 'idle', reason: 'taken over by owner' });
  });

  it("runs the master's run image when the node has it or pulls it; else its own with a warning (VM-298)", async () => {
    const local = new Set<string>();
    const calls: string[] = [];
    const runImages: RunImageSource = {
      imageExists: (ref) => Promise.resolve(local.has(ref)),
      imagePull: (ref, auth) => {
        calls.push(`pull ${ref} ${auth ? 'auth' : 'anon'}`);
        if (ref !== 'registry.example.com/team/vibemachine-run:prod-abc') return Promise.reject(new Error('not found'));
        local.add(ref);
        return Promise.resolve();
      },
      imageTag: (src, dst) => {
        calls.push(`tag ${src} ${dst}`);
        local.add(dst);
        return Promise.resolve();
      },
    };
    const opts = (executor as unknown as { opts: RunExecutorOptions }).opts;
    const resolved: string[] = [];
    // The provider install runs after the image is resolved (VM-298 owner check: it used vibemachine-run:latest).
    const installs: string[] = [];
    const ex = new RunExecutor({
      ...opts,
      runImages,
      onImageResolved: (image) => resolved.push(image),
      ensureProvider: () => {
        installs.push(resolved.at(-1) ?? 'none');
        return Promise.resolve(null);
      },
    });
    ex.attach(channel);
    const startOnce = async (extra: Record<string, unknown>) => {
      reports = [];
      steps = [];
      runtime.script({ output: [], exitCode: 0 });
      await ex.start(run({ ...extra }));
      await until(() => exitReport() !== undefined);
      return runtime.started.at(-1)!;
    };
    // No registry: the node's own image, and the run log says why.
    let spec = await startOnce({ master_image: 'vibemachine-run:prod-abc' });
    expect(spec.image).toBe('vibemachine-run:dev');
    // A fallback with a warning is not what helper containers should use (VM-314).
    expect(resolved).toEqual([]);
    const warn = steps.find((x) => x.step === 'container' && x.state === 'warn');
    expect(warn?.detail).toMatch(
      /^this node has no vibemachine-run:prod-abc \(the master's run image\) and no container registry is configured; running this node's vibemachine-run:dev instead/,
    );
    // With registry access (node-only) it pulls and tags the master's image.
    extraSecrets = {
      VIBEM_REGISTRY_AUTH: JSON.stringify({
        registry: 'registry.example.com',
        prefix: 'registry.example.com/team/alpha-',
        base_image: 'registry.example.com/team/vibemachine-run:0.9.0',
        username: 'ci',
        password: 'reg-s3cret',
      }),
    };
    try {
      spec = await startOnce({ master_image: 'vibemachine-run:prod-abc' });
    } finally {
      extraSecrets = {};
    }
    expect(spec.image).toBe('vibemachine-run:prod-abc');
    expect(resolved).toEqual(['vibemachine-run:prod-abc']);
    expect(installs).toEqual(['none', 'vibemachine-run:prod-abc']);
    expect(calls).toEqual([
      'pull registry.example.com/team/vibemachine-run:prod-abc auth',
      'tag registry.example.com/team/vibemachine-run:prod-abc vibemachine-run:prod-abc',
    ]);
    expect(
      steps.find((x) => x.step === 'container' && x.state === 'ok' && x.detail?.startsWith('pulled'))?.detail,
    ).toBe(
      "pulled the master's run image vibemachine-run:prod-abc from registry.example.com/team/vibemachine-run:prod-abc",
    );
    expect(spec.secretEnv?.VIBEM_REGISTRY_AUTH).toBeUndefined();
    // Present now: used without a pull. The node's settings' image still wins.
    spec = await startOnce({ master_image: 'vibemachine-run:prod-abc' });
    expect(spec.image).toBe('vibemachine-run:prod-abc');
    expect(calls).toHaveLength(2);
    spec = await startOnce({ master_image: 'vibemachine-run:prod-abc', image: 'my-run:1' });
    expect(spec.image).toBe('my-run:1');
  });

  it("builds the project's run image on the run image; a failed build warns and runs the base (VM-302)", async () => {
    const inputs: EnsureImageInput[] = [];
    let next: () => Promise<EnsuredImage> = () => Promise.resolve({ image: 'x', cacheKey: null, built: false });
    const opts = (executor as unknown as { opts: RunExecutorOptions }).opts;
    const ex = new RunExecutor({
      ...opts,
      projectImages: {
        ensure: (input) => {
          inputs.push(input);
          return next().then((r) => {
            if (r.cacheKey) input.onLine?.('#1 [internal] load build definition from Dockerfile');
            return r;
          });
        },
      },
    });
    ex.attach(channel);
    const startOnce = async (extra: Record<string, unknown> = {}) => {
      reports = [];
      steps = [];
      runtime.script({ output: [], exitCode: 0 });
      await ex.start(run({ ...extra }));
      await until(() => exitReport() !== undefined);
      return runtime.started.at(-1)!;
    };
    // Only the template: the base image, no image step.
    next = () => Promise.resolve({ image: 'vibemachine-run:dev', cacheKey: null, built: false });
    let spec = await startOnce();
    expect(spec.image).toBe('vibemachine-run:dev');
    expect(steps.filter((x) => x.step === 'image')).toEqual([]);
    expect(inputs[0]).toMatchObject({ baseImage: 'vibemachine-run:dev', skipTemplate: true, projectSlug: 'alpha' });
    // Built (and pushed): the project image runs; the step carries the build log.
    next = () =>
      Promise.resolve({ image: 'vibem-project-alpha:0123456789abcdef', cacheKey: '0123456789abcdef', built: true });
    spec = await startOnce({ image: 'my-run:1' });
    expect(spec.image).toBe('vibem-project-alpha:0123456789abcdef');
    expect(inputs[1]!.baseImage).toBe('my-run:1');
    const ok = steps.find((x) => x.step === 'image' && x.state === 'ok')!;
    expect(ok.detail).toBe('vibem-project-alpha:0123456789abcdef (built)');
    expect(ok.output).toContain('load build definition');
    // A failed build: a warning with the tail, the base image runs and the agent hears why.
    next = () => Promise.reject(new ImageBuildError('building vibem-project-alpha:1 failed: exit 1', ['E: no sox']));
    spec = await startOnce();
    expect(spec.image).toBe('vibemachine-run:dev');
    const warn = steps.find((x) => x.step === 'image' && x.state === 'warn')!;
    expect(warn.detail).toBe('building vibem-project-alpha:1 failed: exit 1; running on vibemachine-run:dev');
    expect(warn.output).toBe('E: no sox');
    expect(spec.stdin).toContain('## Workspace notes\n- The project run image (.vibemachine/Dockerfile) did not build');
    expect(exitReport()?.outcome).toBe('succeeded');
  });

  it('an idle run the master ended (task 493): a stop without keep drops its kept worktree and session shells', async () => {
    const released: string[] = [];
    const opts = (executor as unknown as { opts: RunExecutorOptions }).opts;
    const ex = new RunExecutor({
      ...opts,
      workspace: {
        ...opts.workspace,
        release: (_slug, id) => {
          released.push(id);
          return Promise.resolve();
        },
      },
    });
    ex.attach(channel);
    runtime.script({ hang: true });
    await ex.start(run({ provider: 'claude', model: 'claude-haiku-5-5' }));
    await until(() => reports.some((r) => r.type === 'run.status'));
    await ex.stop(RUN, 'taken over by owner', false, true);
    await until(() => exitReport() !== undefined);
    expect(ex.hasKeptSession(RUN)).toBe(true);
    expect(released).toEqual([]);
    runtime.script({ hang: true });
    await ex.sessionShell(RUN, '01M8T0000000000000000000T2');
    // A takeover-style stop (keep) of an idle run changes nothing.
    expect(await ex.stop(RUN, 'again', false, true)).toBe(false);
    expect(ex.hasKeptSession(RUN)).toBe(true);
    // The master ended it: the worktree goes now, with its session shell.
    expect(await ex.stop(RUN, 'stopped by owner')).toBe(false);
    expect(ex.hasKeptSession(RUN)).toBe(false);
    expect(released).toEqual([RUN]);
    expect((await runtime.list()).find((i) => i.runId === '01M8T0000000000000000000T2')?.state).toBe('exited');
    // Unknown runs: nothing.
    expect(await ex.stop('01M8A0000000000000000000ZZ', 'x')).toBe(false);
    expect(released).toEqual([RUN]);
  });

  it('takeover keeps a session shell possible (task 490): a container on the kept worktree, project network, stopped when the run ends', async () => {
    runtime.script({ hang: true });
    await executor.start(run({ provider: 'claude', model: 'claude-haiku-5-5' }));
    await until(() => reports.some((r) => r.type === 'run.status'));
    expect(executor.hasKeptSession(RUN)).toBe(false);
    await executor.stop(RUN, 'taken over by owner', false, true);
    await until(() => exitReport() !== undefined);
    expect(executor.hasKeptSession(RUN)).toBe(true);
    const agent = runtime.started[0]!;
    runtime.script({ hang: true });
    const TERM = '01M8T0000000000000000000TT';
    const shell = await executor.sessionShell(RUN, TERM);
    const spec = runtime.started[1]!;
    expect(spec).toMatchObject({
      runId: TERM,
      argv: ['sleep', 'infinity'],
      cwd: agent.cwd,
      mounts: (agent.mounts ?? []).slice(0, (spec.mounts ?? []).length),
      labels: expect.objectContaining({ 'vibem.kind': 'terminal' }),
      network: `vibem-proj-${run().project_id.toLowerCase()}`,
    });
    expect(spec.env).toMatchObject({ VIBEM_RUN_ID: RUN, VIBEM_TERMINAL_ID: TERM });
    expect(Object.keys(spec.secretEnv ?? {})).toEqual([]);
    expect(shell.dir).toBe(agent.cwd);
    // The run resumes and then ends for good: the session shell goes with its worktree.
    runtime.script({ output: [], exitCode: 0 });
    reports.length = 0;
    await executor.start(run({ provider: 'claude', model: 'claude-haiku-5-5' }));
    await until(() => exitReport() !== undefined);
    expect(executor.hasKeptSession(RUN)).toBe(false);
    expect((await runtime.list()).find((i) => i.runId === TERM)?.state).toBe('exited');
    await expect(executor.sessionShell(RUN, TERM)).rejects.toThrow(/no kept session/);
  });

  it('workspace terminal environment (task 494): data-dir tools/Nix/cache like a run, secrets only for the shell exec', async () => {
    const TERM = '01M8T0000000000000000000WS';
    runtime.script({ hang: true });
    const shell = await executor.workspaceShell({
      id: TERM,
      project_id: PROJECT,
      project_slug: 'alpha',
      branch: `vibem/term-${TERM.toLowerCase()}`,
      repos: [],
      memory_mb: 512,
    });
    const spec = runtime.started[0]!;
    // Tools, config, Nix store and the project cache mounted like a run's; PATH has the data-dir tools first.
    const targets = (spec.mounts ?? []).map((m) => m.target);
    expect(targets).toEqual(expect.arrayContaining(['/vibem/tools', '/nix', '/vibem/cache']));
    expect(spec.env.PATH).toMatch(/\/nix\//);
    // No secrets in the container config; the shell's exec gets them (the push token never).
    expect(JSON.stringify(spec.env)).not.toContain('sk-ant-oat01-x');
    expect(spec.secretEnv ?? {}).toEqual({});
    expect(shell.env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x' });
    expect(shell.env?.VIBEM_GIT_PUSH_TOKEN).toBeUndefined();
    await shell.close();
  });

  it('workspace terminal with node mounts and env (task VM-222): checked sources bound, plain env lowest', async () => {
    const TERM = '01M8T0000000000000000000NM';
    const shared = join(tmp, 'shared-t');
    await mkdir(shared, { recursive: true });
    runtime.script({ hang: true });
    const shell = await executor.workspaceShell({
      id: TERM,
      project_id: PROJECT,
      project_slug: 'alpha',
      branch: `vibem/term-${TERM.toLowerCase()}`,
      repos: [],
      memory_mb: 512,
      node_mounts: [
        { source: shared, target: '/data/shared', readonly: true, required: true },
        { source: join(tmp, 'absent-t'), target: '/srv/absent', readonly: true, required: false },
      ],
      node_env: { HF_HOME: '/data/shared', VIBEM_TERMINAL_ID: 'evil' },
    });
    const spec = runtime.started[0]!;
    expect(spec.mounts).toEqual(
      expect.arrayContaining([{ source: shared, target: '/data/shared', readonly: true, keepOwner: true }]),
    );
    expect(spec.mounts!.some((m) => m.target === '/srv/absent')).toBe(false);
    expect(spec.env.HF_HOME).toBe('/data/shared');
    expect(spec.env.VIBEM_TERMINAL_ID).toBe(TERM);
    await shell.close();
  });

  it('a missing required node mount refuses the workspace terminal before the checkout (task VM-222)', async () => {
    const TERM = '01M8T0000000000000000000NR';
    const prepared: string[] = [];
    const opts = (executor as unknown as { opts: RunExecutorOptions }).opts;
    const ex = new RunExecutor({
      ...opts,
      workspace: {
        ...opts.workspace,
        prepare: (input) => {
          prepared.push(input.sessionId);
          return opts.workspace.prepare(input);
        },
      },
    });
    ex.attach(channel);
    await expect(
      ex.workspaceShell({
        id: TERM,
        project_id: PROJECT,
        project_slug: 'alpha',
        branch: `vibem/term-${TERM.toLowerCase()}`,
        repos: [],
        memory_mb: 512,
        node_mounts: [{ source: join(tmp, 'nope-t'), target: '/data/x', readonly: true, required: true }],
      }),
    ).rejects.toThrow(/placement refused on this node: required mount .*nope-t.* missing/);
    expect(prepared).toEqual([]);
    expect(runtime.started).toHaveLength(0);
    // The id is free again: a terminal without the mount opens.
    runtime.script({ hang: true });
    const shell = await ex.workspaceShell({
      id: TERM,
      project_id: PROJECT,
      project_slug: 'alpha',
      branch: `vibem/term-${TERM.toLowerCase()}`,
      repos: [],
      memory_mb: 512,
    });
    await shell.close();
  });

  it('a closing workspace terminal commits leftovers in its container before the push (task 495)', async () => {
    const TERM = '01M8T0000000000000000000AC';
    const branch = `vibem/term-${TERM.toLowerCase()}`;
    const order: string[] = [];
    const repo = (name: string, role: 'workspace' | 'code' | 'reference') => ({
      name,
      role,
      remote: `http://git/${name}.git`,
      path: role === 'workspace' ? '.' : `libs/${name}`,
      default_branch: 'main',
      merge_to: 'main',
      readonly: false,
      push_allow: ['origin'],
      push_deny: [],
    });
    const repos = [repo('workspace', 'workspace'), repo('lib', 'code'), repo('docs', 'reference')];
    const opts = (executor as unknown as { opts: RunExecutorOptions }).opts;
    const ex = new RunExecutor({
      ...opts,
      workspace: {
        prepare: (input) =>
          Promise.resolve({
            sessionId: input.sessionId,
            dir: '/w',
            metaDir: '/m',
            mounts: [],
            user: '1000:1000',
            env: {},
            repos: [
              {
                name: 'workspace',
                role: 'workspace',
                dir: '/w',
                branch,
                base: 'b0',
                readonly: false,
                pushAllowed: true,
              },
              { name: 'lib', role: 'code', dir: '/w/libs/lib', branch, base: 'b1', readonly: false, pushAllowed: true },
              {
                name: 'docs',
                role: 'reference',
                dir: '/w/docs',
                branch: null,
                base: 'b2',
                readonly: true,
                pushAllowed: false,
              },
            ],
          } as PreparedWorkspace),
        commits: (_slug, _id, r) => {
          order.push(`commits ${r.name}`);
          return Promise.resolve(r.name === 'workspace' ? [{ sha: 'c1', message: 'WIP from terminal' }] : []);
        },
        push: (_slug, _id, r) => {
          order.push(`push ${r.name}`);
          return Promise.resolve();
        },
        release: () => Promise.resolve(),
      },
    });
    ex.attach(channel);
    runtime.script({
      hang: true,
      exec: (argv) => {
        order.push(`exec ${argv[4]}`);
        return 'VIBEM_AUTOCOMMIT abc123\n';
      },
    });
    const shell = await ex.workspaceShell({
      id: TERM,
      project_id: PROJECT,
      project_slug: 'alpha',
      branch,
      repos: repos as never,
      memory_mb: 512,
    });
    const end = await shell.close();
    expect(order).toEqual(['exec /w', 'exec /w/libs/lib', 'commits workspace', 'push workspace', 'commits lib']);
    // The workspace repo's commit excludes the nested repos; the subject names the terminal.
    const first = runtime.execs[0]!.argv;
    expect(first[5]).toBe(`WIP from terminal ${TERM.slice(-8).toLowerCase()}`);
    expect(first.slice(9)).toEqual([':(exclude)libs/lib', ':(exclude)docs']);
    expect(end).toEqual({ pushed: [{ repo: 'workspace', branch, commits: 1 }], errors: [] });
  });

  it('a workspace terminal with a node-login account leases and mounts it; sessions share it, a login keeps them out (tasks 496, 486)', async () => {
    const spec = (id: string) => ({
      id,
      project_id: PROJECT,
      project_slug: 'alpha',
      branch: `vibem/term-${id.toLowerCase()}`,
      repos: [],
      memory_mb: 512,
      account: { id: 'claude-max', provider: 'claude' as const, node_login: true },
    });
    runtime.script({ hang: true });
    const a = await executor.workspaceShell(spec('01M8T0000000000000000000A1'));
    const started = runtime.started.at(-1)!;
    expect((started.mounts ?? []).find((m) => m.target === '/vibem/account')).toMatchObject({ readonly: false });
    expect(started.env.CLAUDE_CONFIG_DIR).toMatch(/^\/vibem\/account\//);
    // Another session on this node shares the login (task 486).
    runtime.script({ hang: true });
    const shared = await executor.workspaceShell(spec('01M8T0000000000000000000A2'));
    await shared.close();
    await a.close();
    // A device login holds it exclusively: sessions are refused meanwhile.
    const login = await locks.acquire('claude-max', 'login-1');
    await expect(executor.workspaceShell(spec('01M8T0000000000000000000A4'))).rejects.toThrow(
      /account claude-max is in use by another session/,
    );
    await login.release();
    runtime.script({ hang: true });
    const b = await executor.workspaceShell(spec('01M8T0000000000000000000A3'));
    await b.close();
  });

  it('a failure before the container (account busy) ends the run failed without starting anything', async () => {
    const held = await locks.acquire('codex-pi', 'other-run');
    await executor.start(run({ account: { id: 'codex-pi', node_login: true } }));
    await until(() => exitReport() !== undefined);
    held.release();
    expect(runtime.started).toHaveLength(0);
    expect(exitReport()?.outcome).toBe('failed');
    expect(reports.map((r) => r.type)).toEqual(['run.exit']);
  });

  it('system log (task VM-54): each step with its duration; secret names only, never values', async () => {
    runtime.script({ output: codexFixture('recorded-tool-call'), exitCode: 0 });
    await executor.start(run());
    await until(() => exitReport() !== undefined);
    expect(steps.map((s) => `${s.step}:${s.state}`)).toEqual([
      'secrets:started',
      'secrets:ok',
      'workspace:started',
      'workspace:ok',
      'tools:started',
      'tools:ok',
      'container:started',
      'container:ok',
      'push:started',
      'push:ok',
    ]);
    for (const s of steps.filter((x) => x.state !== 'started')) expect(s.duration_ms).toBeGreaterThanOrEqual(0);
    expect(steps[1]!.detail).toBe('names: CLAUDE_CODE_OAUTH_TOKEN, VIBEM_TOKEN');
    expect(steps.find((s) => s.step === 'container')!.detail).toBe('image vibemachine-run:dev');
    expect(JSON.stringify(steps)).not.toContain('sk-ant-oat01-x');
    expect(JSON.stringify(steps)).not.toContain('vbm_run_token');
  });

  it('clone step (VM-951): the container clone is the workspace step with its duration; markers stay out of the transcript', async () => {
    runtime.script({
      output: [
        'vibem: clone: started 1 repo(s)',
        'vibem: clone: repo {"name":"code","base":"abc","ms":1800}',
        'vibem: clone: ok 2000',
        ...codexFixture('recorded-tool-call'),
      ],
      exitCode: 0,
    });
    await executor.start(run());
    await until(() => exitReport() !== undefined);
    const clone = steps.filter((s) => s.step === 'workspace').slice(-2);
    expect(clone.map((s) => s.state)).toEqual(['started', 'ok']);
    expect(clone[0]!.detail).toBe('cloning 1 repo(s) in the container');
    expect(clone[1]).toMatchObject({ detail: 'cloned code (1.8 s)', duration_ms: 2000 });
    expect(events.some((e) => e.line.includes('vibem: clone:'))).toBe(false);
    expect(exitReport()?.outcome).toBe('succeeded');
  });

  it('clone step (VM-951): a failed clone fails the run at start with the reason and a fix hint', async () => {
    runtime.script({
      output: [
        'vibem: clone: started 1 repo(s)',
        'vibem: clone: failed 900 {"repo":"code","error":"fatal: unable to access: The requested URL returned error: 403","hint":"The run\'s git read token was refused."}',
      ],
      exitCode: 86,
    });
    await executor.start(run());
    await until(() => exitReport() !== undefined);
    const failed = steps.find((s) => s.step === 'workspace' && s.state === 'failed')!;
    expect(failed).toMatchObject({ duration_ms: 900 });
    expect(failed.output).toContain("The run's git read token was refused.");
    expect(exitReport()).toMatchObject({
      outcome: 'failed',
      reason: 'clone failed (code): fatal: unable to access: The requested URL returned error: 403',
    });
  });

  it('workspace notes (VM-69): an empty remote is a warn step with the notes and reaches the prompt', async () => {
    wsWarnings = ['code: the remote has no main branch yet (empty repo); the merge creates main'];
    runtime.script({ output: codexFixture('recorded-tool-call'), exitCode: 0 });
    await executor.start(run());
    await until(() => exitReport() !== undefined);
    const ws = steps.find((s) => s.step === 'workspace' && s.state !== 'started')!;
    expect(ws.state).toBe('warn');
    expect(ws.output).toContain('the remote has no main branch yet');
    expect(runtime.started[0]!.stdin).toContain('## Workspace notes\n- code: the remote has no main branch yet');
    expect(exitReport()?.outcome).toBe('succeeded');
  });

  it('the workspace step carries what fetching the other repos brought (VM-772)', async () => {
    wsFetched = [{ repo: 'uad', branch: 'main', before: 'a'.repeat(40), after: 'b'.repeat(40), new_commits: 6 }];
    runtime.script({ output: codexFixture('recorded-tool-call'), exitCode: 0 });
    await executor.start(run());
    await until(() => exitReport() !== undefined);
    const ws = steps.find((s) => s.step === 'workspace' && s.state !== 'started')!;
    expect(ws).toMatchObject({ state: 'ok', fetched: wsFetched });
    expect(steps.find((s) => s.step === 'workspace' && s.state === 'started')).not.toHaveProperty('fetched');
  });

  it('system log (task VM-54): a workspace failure closes the step failed with the git error, secrets masked', async () => {
    const ex = new RunExecutor({
      runtime,
      workspace: {
        prepare: () =>
          Promise.reject(
            new Error(
              'workspace: git fetch failed: fatal: Authentication failed for http://x:vbm_run_token@git/o/r.git',
            ),
          ),
      },
      dataDir: data,
      locks,
      adapters: { claude: new ClaudeCodeAdapter(), codex: new CodexAdapter() },
      image: 'vibemachine-run:dev',
      masterUrl: 'http://master:3100',
      accountWaitMs: 200,
      stopGraceMs: 10,
    });
    ex.attach(channel);
    await ex.start(run());
    await until(() => exitReport() !== undefined);
    expect(runtime.started).toHaveLength(0);
    expect(steps.map((s) => `${s.step}:${s.state}`)).toEqual([
      'secrets:started',
      'secrets:ok',
      'workspace:started',
      'workspace:failed',
    ]);
    const failed = steps.at(-1)!;
    expect(failed.output).toContain('fatal: Authentication failed for http://x:***@git/o/r.git');
    expect(failed.output).not.toContain('vbm_run_token');
    expect(exitReport()).toMatchObject({ outcome: 'failed' });
  });

  it('a node stop (drain) abandons a run waiting for its account lease, so no lock is taken afterwards (task 471)', async () => {
    const held = await locks.acquire('codex-pi', 'other-run');
    await executor.start(run({ account: { id: 'codex-pi', node_login: true } }));
    await new Promise((r) => setTimeout(r, 30));
    const t0 = Date.now();
    const draining = executor.drain(5_000);
    await held.release(); // the account frees up while the node stops
    await draining;
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(exitReport()).toMatchObject({ outcome: 'failed', reason: expect.stringMatching(/aborted/) });
    expect(runtime.started).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 600)); // past the lock poll interval
    expect(await locks.holder('codex-pi')).toBeUndefined();
  });

  it('refuses duplicate runs, unknown providers and a missing channel', async () => {
    runtime.script({ hang: true });
    await executor.start(run());
    await expect(executor.start(run())).rejects.toThrow(/already active/);
    await expect(
      executor.start(run({ id: '01M8A0000000000000000000R2', provider: 'mistral' as never })),
    ).rejects.toThrow(/no mistral adapter/);
    await executor.stop(RUN, 'cleanup');
    const lonely = new RunExecutor({ adapters: {} } as unknown as RunExecutorOptions);
    await expect(lonely.start(run())).rejects.toThrow(/channel is not ready/);
  });
});

describe('RunExecutor manual control (task 184)', () => {
  let calls: string[];
  let ex: RunExecutor;
  let clock: number;
  beforeEach(() => {
    calls = [];
    clock = Date.parse('2026-11-26T10:00:00.000Z');
    const control: RunControl = {
      pause: (id) => (calls.push(`pause ${id}`), Promise.resolve()),
      resume: (id) => (calls.push(`resume ${id}`), Promise.resolve()),
      update: (id, l) => (calls.push(`update ${id} ${JSON.stringify(l)}`), Promise.resolve()),
      kill: (id, pid, o) => (calls.push(`kill ${id} ${pid} ${JSON.stringify(o)}`), Promise.resolve('exited' as const)),
      stopChild: (id, c) => (calls.push(`stopChild ${id} ${c}`), Promise.resolve(c)),
    };
    ex = new RunExecutor({
      runtime,
      workspace: {
        prepare: (input) =>
          Promise.resolve({
            sessionId: input.sessionId,
            dir: '/w',
            metaDir: '/m',
            mounts: [],
            user: '1000:1000',
            repos: [],
            env: {},
          }),
      },
      dataDir: data,
      locks,
      adapters: { claude: new ClaudeCodeAdapter(), codex: new CodexAdapter() },
      image: 'vibemachine-run:dev',
      masterUrl: 'http://master:3100',
      stopGraceMs: 10,
      control,
      now: () => clock,
    });
    ex.attach(channel);
  });

  const running = async () => {
    runtime.script({ hang: true });
    await ex.start(run({ provider: 'claude', model: 'claude-haiku-5-5' }));
    await until(() => reports.some((r) => r.type === 'run.status'));
  };

  it('pause/resume (idempotent), limits, kill and child containers go to the runtime control; state is returned', async () => {
    await running();
    expect(await ex.control(RUN, { action: 'pause' })).toMatchObject({ paused_at: '2026-11-26T10:00:00.000Z' });
    await ex.control(RUN, { action: 'pause' });
    expect(await ex.control(RUN, { action: 'resume' })).toMatchObject({ paused_at: null });
    expect(await ex.control(RUN, { action: 'limits', memory_mb: 2048 })).toEqual({
      paused_at: null,
      max_run_minutes: null,
      cpus: null,
      memory_mb: 2048,
    });
    await ex.control(RUN, { action: 'kill', pid: 42, group: true });
    await ex.control(RUN, { action: 'stop_container', container: 'vibem-test-db' });
    expect(calls).toEqual([
      `pause ${RUN}`,
      `resume ${RUN}`,
      `update ${RUN} {"memoryMb":2048}`,
      `kill ${RUN} 42 {"group":true,"graceMs":5000}`,
      `stopChild ${RUN} vibem-test-db`,
    ]);
    await expect(ex.control('01M8A0000000000000000000XX', { action: 'pause' })).rejects.toThrow(/not running/);
    await ex.stop(RUN, 'done');
    await until(() => exitReport() !== undefined);
  });

  it('load shedding lowers and restores the CPU limit, noted as the node; an owner limit pins the run (VM-1048)', async () => {
    runtime.script({ hang: true });
    await ex.start(
      run({
        provider: 'claude',
        model: 'claude-haiku-5-5',
        resources: { mem_limit_mb: 1024, cpus: 4, pids: 256, max_load_per_core: 2 },
      }),
    );
    await until(() => reports.some((r) => r.type === 'run.status'));
    expect(ex.sheddable()).toEqual([
      { runId: RUN, startedAt: clock, cpus: 4, shed: false, pinned: false, maxLoadPerCore: 2 },
    ]);
    await ex.shed(RUN, 2, 'CPU limit 4 → 2: the node is overloaded');
    expect(ex.sheddable()[0]).toMatchObject({ cpus: 2, shed: true, pinned: false });
    await ex.unshed(RUN, 'CPU limit restored: the load dropped');
    expect(ex.sheddable()[0]).toMatchObject({ cpus: 4, shed: false });
    await ex.shed(RUN, 2, 'shed again');
    // The owner's limit wins: the shed state is dropped and the run is pinned.
    await ex.control(RUN, { action: 'limits', cpus: 3 });
    expect(ex.sheddable()[0]).toMatchObject({ cpus: 3, shed: false, pinned: true });
    expect(calls).toEqual([
      `update ${RUN} {"cpus":2}`,
      `update ${RUN} {"cpus":4}`,
      `update ${RUN} {"cpus":2}`,
      `update ${RUN} {"cpus":3}`,
    ]);
    const owner = events.flatMap((e) => e.events).filter((e) => e.kind === 'owner');
    expect(owner.slice(0, 2)).toEqual([
      { kind: 'owner', action: 'limits', text: 'CPU limit 4 → 2: the node is overloaded', by: 'node' },
      { kind: 'owner', action: 'limits', text: 'CPU limit restored: the load dropped', by: 'node' },
    ]);
    await ex.stop(RUN, 'done');
    await until(() => exitReport() !== undefined);
    expect(ex.sheddable()).toEqual([]);
    await expect(ex.shed(RUN, 1, 'x')).rejects.toThrow(/not running/);
  });

  it('a shorter time limit already past stops the run at once with the timeout reason', async () => {
    await running();
    clock += 3 * 60_000;
    expect(await ex.control(RUN, { action: 'time_limit', max_run_minutes: 2 })).toMatchObject({ max_run_minutes: 2 });
    await until(() => exitReport() !== undefined);
    expect(exitReport()).toMatchObject({ outcome: 'stopped', reason: 'timed out after 2 min' });
  });

  it('controller/chat sessions (max_run_minutes null) are never stopped by time; work runs are (task VM-87)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      runtime.script({ hang: true });
      await ex.start(run({ provider: 'claude', model: 'claude-haiku-5-5', mode: 'controller', max_run_minutes: null }));
      await until(() => reports.some((r) => r.type === 'run.status'));
      // Five hours of an open session: no wall-clock timer fires.
      clock += 5 * 3_600_000;
      vi.advanceTimersByTime(5 * 3_600_000);
      await new Promise((r) => setImmediate(r));
      expect(exitReport()).toBeUndefined();
      await ex.stop(RUN, 'stopped by owner');
      await until(() => exitReport() !== undefined);
      expect(exitReport()).toMatchObject({ outcome: 'stopped', reason: 'stopped by owner' });

      // The same wait stops a work run with its limit.
      reports.length = 0;
      runtime.script({ hang: true });
      await ex.start(run({ provider: 'claude', model: 'claude-haiku-5-5', max_run_minutes: 5 }));
      await until(() => reports.some((r) => r.type === 'run.status'));
      vi.advanceTimersByTime(5 * 60_000 + 1);
      await until(() => exitReport() !== undefined);
      expect(exitReport()).toMatchObject({ outcome: 'stopped', reason: 'timed out after 5 min' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('stop of a paused run resumes it first; kill stops without the grace period', async () => {
    await running();
    await ex.control(RUN, { action: 'pause' });
    expect(await ex.stop(RUN, 'killed by owner', true)).toBe(true);
    expect(calls).toEqual([`pause ${RUN}`, `resume ${RUN}`]);
    await until(() => exitReport() !== undefined);
    expect(exitReport()).toMatchObject({ outcome: 'stopped', reason: 'killed by owner' });
  });
});

describe('RunExecutor time-left warning (task VM-169)', () => {
  const ownerEvents = () =>
    events.flatMap((e) => e.events).filter((e): e is Extract<AgentEvent, { kind: 'owner' }> => e.kind === 'owner');

  it('N minutes before the limit: a user message into the Claude session, a system event in the transcript, once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      runtime.script({ hang: true });
      await executor.start(
        run({ provider: 'claude', model: 'claude-haiku-5-5', max_run_minutes: 60, warn_before_minutes: 15 }),
      );
      await until(() => reports.some((r) => r.type === 'run.status'));
      const input = [...runtime.input.values()].at(-1)!;
      const before = input.data.length;
      vi.advanceTimersByTime(44 * 60_000);
      await new Promise((r) => setImmediate(r));
      expect(ownerEvents().filter((e) => e.action === 'time_left')).toEqual([]);
      vi.advanceTimersByTime(60_000 + 1);
      await until(() => ownerEvents().some((e) => e.action === 'time_left'));
      const text =
        '[VibeMachine] 15 minutes left in this run: update the handoffs of your tasks now, start no long steps, finish or hand over.';
      expect(ownerEvents().filter((e) => e.action === 'time_left')).toEqual([
        { kind: 'owner', action: 'time_left', text, by: 'system' },
      ]);
      expect(input.data).toHaveLength(before + 1);
      // A plain user message, not marked as the owner's.
      expect(JSON.parse(input.data.at(-1)!)).toMatchObject({ type: 'user', message: { role: 'user', content: text } });
      // A longer limit later re-arms nothing: the warning went out once.
      await executor.control(RUN, { action: 'time_limit', max_run_minutes: 120 });
      vi.advanceTimersByTime(60 * 60_000);
      await new Promise((r) => setImmediate(r));
      expect(ownerEvents().filter((e) => e.action === 'time_left')).toHaveLength(1);
      await executor.stop(RUN, 'done');
      await until(() => exitReport() !== undefined);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a lowered limit closer than N warns at once with the minutes left; none without warn_before_minutes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      runtime.script({ hang: true });
      await executor.start(
        run({ provider: 'claude', model: 'claude-haiku-5-5', max_run_minutes: 120, warn_before_minutes: 15 }),
      );
      await until(() => reports.some((r) => r.type === 'run.status'));
      await executor.control(RUN, { action: 'time_limit', max_run_minutes: 10 });
      await until(() => ownerEvents().some((e) => e.action === 'time_left'));
      expect(ownerEvents().find((e) => e.action === 'time_left')!.text).toMatch(/^\[VibeMachine\] 10 minutes left/);
      await executor.stop(RUN, 'done');
      await until(() => exitReport() !== undefined);

      events.length = 0;
      reports.length = 0;
      runtime.script({ hang: true });
      await executor.start(run({ provider: 'claude', model: 'claude-haiku-5-5', max_run_minutes: 20 }));
      await until(() => reports.some((r) => r.type === 'run.status'));
      vi.advanceTimersByTime(19 * 60_000);
      await new Promise((r) => setImmediate(r));
      expect(ownerEvents().filter((e) => e.action === 'time_left')).toEqual([]);
      await executor.stop(RUN, 'done');
      await until(() => exitReport() !== undefined);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a Codex session (no live input): the transcript says it was not delivered', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      runtime.script({ hang: true });
      await executor.start(run({ max_run_minutes: 20, warn_before_minutes: 5 }));
      await until(() => reports.some((r) => r.type === 'run.status'));
      vi.advanceTimersByTime(15 * 60_000 + 1);
      await until(() => ownerEvents().some((e) => e.action === 'time_left'));
      expect(ownerEvents().find((e) => e.action === 'time_left')).toMatchObject({
        by: 'system',
        text: expect.stringMatching(
          /5 minutes left in this run: .* \(not delivered: this session takes no live input; its prompt has the deadline\)$/,
        ),
      });
      await executor.stop(RUN, 'done');
      await until(() => exitReport() !== undefined);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('RunExecutor steer (task 316)', () => {
  it('claude sessions keep stdin open: a steer message is written as a user message and recorded as an owner event', async () => {
    runtime.script({ hang: true });
    await executor.start(run({ provider: 'claude', model: 'claude-haiku-5-5' }));
    await until(() => reports.some((r) => r.type === 'run.status'));
    expect(runtime.started.at(-1)!.stdinOpen).toBe(true);
    await executor.steer(RUN, 'skip the e2e suite', 'owner');
    const [input] = [...runtime.input.values()];
    expect(input!.data).toHaveLength(1);
    expect(JSON.parse(input!.data[0]!)).toMatchObject({ type: 'user', message: { role: 'user' } });
    expect(input!.data[0]).toContain('skip the e2e suite');
    expect(events.at(-1)!.events).toEqual([
      { kind: 'owner', action: 'steer', text: 'skip the e2e suite', by: 'owner' },
    ]);
    await executor.stop(RUN, 'done', true);
    await until(() => exitReport() !== undefined);
    await expect(executor.steer(RUN, 'late', 'owner')).rejects.toThrow(/not running/);
  });

  describe('waiting sessions (VM-213)', () => {
    const tool = (name: string, input: object) =>
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name, input }] } });
    const text = (t: string) =>
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: t }] } });
    const result = (t: string) =>
      JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: t, session_id: 'S' });
    const wake = tool('ScheduleWakeup', { delaySeconds: 1500, prompt: 'check the gate', reason: 'gate running' });
    const inputOf = () => [...runtime.input.values()].at(-1)!;
    // VM-338: the hold follows the background job's real state, not the fact that one was started.
    const bgCall = (id: string, command: string) =>
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command, run_in_background: true } }] },
      });
    const bgRunning = (id: string, taskId: string) =>
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              tool_use_id: id,
              type: 'tool_result',
              content: `Command running in background with ID: ${taskId}. Output is being written to: /tmp/${taskId}.output. You will be notified when it completes.`,
            },
          ],
        },
      });
    const bgDone = (id: string, taskId: string) =>
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'text',
              text: `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>${id}</tool-use-id>\n<status>completed</status>\n<summary>Background command completed (exit code 0)</summary>\n</task-notification>`,
            },
          ],
        },
      });
    const holdSteps = () => steps.filter((s) => s.step === 'session' && s.state === 'info').map((s) => s.detail);
    const claude = (extra: Partial<RunStart> = {}) => run({ provider: 'claude', model: 'claude-haiku-5-5', ...extra });

    it('a session that ended its turn with a pending wake-up keeps stdin: a steer starts the next turn at once', async () => {
      runtime.script({
        hang: true,
        output: [wake, result('waiting for the gate')],
        echo: () => [text('wrapping up'), result('done')],
      });
      await executor.start(claude());
      await until(() => events.some((e) => e.events.some((x) => x.kind === 'result')));
      expect(inputOf().closed).toBe(false);
      await executor.steer(RUN, 'wrap up, prod update coming', 'owner');
      expect(inputOf().data.at(-1)).toContain('wrap up, prod update coming');
      // The steered turn's result: nothing pending any more, stdin closes and the CLI ends.
      await until(() => exitReport() !== undefined);
      expect(inputOf().closed).toBe(true);
      expect(exitReport()).toMatchObject({ outcome: 'succeeded' });
    });

    it('steer reaches a turn that began with the wake-up; a background job holds the same way', async () => {
      runtime.script({
        hang: true,
        output: [
          tool('Bash', { command: 'scripts/gate.sh', run_in_background: true }),
          result('gate started'),
          bgDone('t', 'gate1'),
          text('woke up: gate green'),
        ],
        echo: () => [result('handed over')],
      });
      await executor.start(claude());
      await until(() =>
        events.some((e) => e.events.some((x) => x.kind === 'text' && x.text === 'woke up: gate green')),
      );
      await executor.steer(RUN, 'also update the handoff', 'owner');
      await until(() => exitReport() !== undefined);
      expect(inputOf().data).toHaveLength(1);
      expect(exitReport()).toMatchObject({ outcome: 'succeeded' });
    });

    it('a background job that completed before the final result does not hold the run (VM-338)', async () => {
      runtime.script({
        hang: true,
        output: [
          bgCall('bg1', 'scripts/gate.sh --fast'),
          bgRunning('bg1', 'bzr7'),
          bgDone('bg1', 'bzr7'),
          text('gate green'),
          result('I verified 21 tasks'),
        ],
        echo: () => [],
      });
      await executor.start(claude());
      await until(() => exitReport() !== undefined);
      expect(inputOf().closed).toBe(true);
      expect(exitReport()).toMatchObject({ outcome: 'succeeded' });
      expect(holdSteps()).toEqual([]);
    });

    it('a job still running at the result holds until its completion, then the run ends without a turn (VM-338)', async () => {
      executor = new RunExecutor(executorOptions({ inputQuietMs: 30 }));
      executor.attach(channel);
      runtime.script({
        hang: true,
        output: [bgCall('bg1', 'scripts/gate.sh --fast'), bgRunning('bg1', 'bzr7'), result('gate started')],
        echo: () => [],
      });
      await executor.start(claude());
      await until(() => holdSteps().length > 0);
      expect(inputOf().closed).toBe(false);
      expect(holdSteps()[0]).toMatch(/^holding for background job bzr7 \(scripts\/gate\.sh --fast\), at most 10 min/);
      expect(exitReport()).toBeUndefined();
      runtime.emit([bgDone('bg1', 'bzr7')]);
      await until(() => exitReport() !== undefined);
      expect(inputOf().closed).toBe(true);
      expect(exitReport()).toMatchObject({ outcome: 'succeeded' });
    });

    it('a completion notification that starts a turn keeps stdin until that turn’s result (VM-338)', async () => {
      runtime.script({
        hang: true,
        output: [bgCall('bg1', 'scripts/gate.sh'), bgRunning('bg1', 'bzr7'), result('gate started')],
        echo: () => [],
      });
      await executor.start(claude());
      await until(() => holdSteps().length > 0);
      runtime.emit([bgDone('bg1', 'bzr7'), text('gate green, writing the handoff')]);
      await until(() => events.some((e) => e.events.some((x) => x.kind === 'text' && x.text.startsWith('gate green'))));
      await executor.steer(RUN, 'also note the gate time', 'owner');
      expect(inputOf().data.at(-1)).toContain('also note the gate time');
      runtime.emit([result('handed over')]);
      await until(() => exitReport() !== undefined);
      expect(inputOf().closed).toBe(true);
    });

    it('a Monitor holds until it expires or ends; its events neither end the hold nor add a job (VM-387)', async () => {
      executor = new RunExecutor(executorOptions({ inputQuietMs: 30 }));
      executor.attach(channel);
      const user = (content: unknown[]) => JSON.stringify({ type: 'user', message: { role: 'user', content } });
      const notify = (body: string) =>
        user([{ type: 'text', text: `<task-notification>\n${body}\n</task-notification>` }]);
      runtime.script({
        hang: true,
        output: [
          JSON.stringify({
            type: 'assistant',
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: 'mon1',
                  name: 'Monitor',
                  input: { command: 'tail -f app.log', description: 'app errors' },
                },
              ],
            },
          }),
          user([
            {
              tool_use_id: 'mon1',
              type: 'tool_result',
              content:
                'Monitor started (task bwks1, expires in 30m unless the source ends first; you get one notice at expiry).',
            },
          ]),
          result('watching'),
        ],
        echo: () => [],
      });
      await executor.start(claude());
      await until(() => holdSteps().length > 0);
      expect(holdSteps()[0]).toMatch(/^holding for background job bwks1 \(tail -f app\.log\)/);
      // An event: still one job, still held.
      runtime.emit([
        notify('<task-id>bwks1</task-id>\n<summary>Monitor event: "app errors"</summary>\n<event>ERROR x</event>'),
      ]);
      await new Promise((r) => setTimeout(r, 100));
      expect(exitReport()).toBeUndefined();
      expect(inputOf().closed).toBe(false);
      // The expiry notice (task id only, no status) completes it: the run ends.
      runtime.emit([
        notify(
          '<task-id>bwks1</task-id>\n<summary>Monitor event: "app errors"</summary>\n<event>[Monitor expired after 30m with 1 event delivered. Re-arm it if you still need the watch.]</event>',
        ),
      ]);
      await until(() => exitReport() !== undefined);
      expect(inputOf().closed).toBe(true);
      expect(exitReport()).toMatchObject({ outcome: 'succeeded' });
    });

    it('a job whose completion never shows is held at most background_hold_minutes (VM-338)', async () => {
      executor = new RunExecutor(executorOptions({ backgroundHoldMs: 60 }));
      executor.attach(channel);
      runtime.script({ hang: true, output: [bgCall('bg1', 'pnpm e2e'), result('started')], echo: () => [] });
      await executor.start(claude());
      await until(() => holdSteps().length > 0);
      expect(inputOf().closed).toBe(false);
      await until(() => exitReport() !== undefined);
      expect(inputOf().closed).toBe(true);
      expect(holdSteps()).toContainEqual(
        expect.stringMatching(/stopped waiting: 1 background job\(s\) did not report completion/),
      );
    });

    it('after the hold gives up the node stops the session and its never-ending job; the run ends succeeded (VM-596)', async () => {
      executor = new RunExecutor(executorOptions({ backgroundHoldMs: 60 }));
      executor.attach(channel);
      // The CLI outlives its closed stdin while a background process runs (the case of test run 01M8XQD0).
      runtime.script({
        hang: true,
        liveAfterEof: true,
        output: [bgCall('bg1', 'timeout 3500 scripts/gate.sh'), bgRunning('bg1', 'bmk1'), result('gate started')],
        echo: () => [],
      });
      await executor.start(claude());
      await until(() => exitReport() !== undefined, 5_000);
      expect(inputOf().closed).toBe(true);
      const after = holdSteps().slice(-2);
      expect(after[0]).toMatch(/stopped waiting: 1 background job\(s\) did not report completion; ending the session/);
      expect(after[1]).toBe('stopping the session and its background processes');
      expect(exitReport()).toMatchObject({
        outcome: 'succeeded',
        reason: 'agent finished; background job(s) still running were stopped: timeout 3500 scripts/gate.sh',
      });
    });

    // VM-3090: what the session's processes do decides whether a job is waited for beyond the first hold.
    const activity = (cpu: () => number, extra: { listen?: boolean } = {}) =>
      vi.fn(() => {
        const stat = (pid: number, ppid: number, ticks: number) =>
          `${pid} (x) S ${ppid} 0 0 0 0 0 0 0 0 0 ${ticks} 0 0 0 0 0 1 0 ${pid}`;
        return [
          '--procs',
          `21\t${stat(21, 1, 5)}\t0\t\tclaude -p`,
          `30\t${stat(30, 21, 0)}\t0\t\t/bin/bash -c ${claudeShellScript('scripts/gate.sh --all')}`,
          `31\t${stat(31, 30, cpu())}\t0\t[77]\tnode vitest`,
          '--uptime',
          '100 100',
          '--tcp',
          ...(extra.listen ? ['0: 00000000:0BB8 00000000:0000 0A 0:0 0:0 0 1000 0 77'] : []),
          '--files',
          '--cgroups',
          '',
        ].join('\n');
      });
    const gateSession = (exec: (argv: readonly string[]) => string) =>
      runtime.script({
        hang: true,
        liveAfterEof: true,
        output: [bgCall('bg1', 'scripts/gate.sh --all'), bgRunning('bg1', 'g1'), result('gate started')],
        echo: () => [],
        exec,
      });

    it('a job that works is held for beyond the hold and its result reaches the agent (VM-3090)', async () => {
      executor = new RunExecutor(executorOptions({ backgroundHoldMs: 200 }));
      executor.attach(channel);
      let ticks = 0;
      gateSession(activity(() => (ticks += 1000)));
      await executor.start(claude());
      await until(() => holdSteps().some((s) => /still working: holding on/.test(s ?? '')));
      await new Promise((r) => setTimeout(r, 500));
      expect(exitReport()).toBeUndefined();
      expect(inputOf().closed).toBe(false);
      expect(holdSteps().filter((s) => /still working: holding on/.test(s ?? ''))).toHaveLength(1);
      runtime.emit([bgDone('bg1', 'g1'), text('gate green'), result('verified')]);
      await until(() => inputOf().closed);
      runtime.exit(0);
      await until(() => exitReport() !== undefined);
      expect(exitReport()).toMatchObject({ outcome: 'succeeded', reason: 'agent finished' });
    });

    it.each([
      ['idle', activity(() => 7)],
      [
        'a server',
        (() => {
          let ticks = 0;
          return activity(() => (ticks += 1000), { listen: true });
        })(),
      ],
    ])('a job that is %s ends with the first hold and the result names it (VM-3090)', async (_what, exec) => {
      executor = new RunExecutor(executorOptions({ backgroundHoldMs: 200 }));
      executor.attach(channel);
      gateSession(exec);
      await executor.start(claude());
      await until(() => exitReport() !== undefined);
      expect(exec.mock.calls.length).toBeGreaterThan(1);
      expect(holdSteps().some((s) => /still working: holding on/.test(s ?? ''))).toBe(false);
      expect(exitReport()).toMatchObject({
        outcome: 'succeeded',
        reason: 'agent finished; background job(s) still running were stopped: scripts/gate.sh --all',
      });
      const killed = events.flatMap((e) => e.events).filter((e) => e.kind === 'background_task');
      expect(killed.at(-1)).toMatchObject({ id: 'bg1', status: 'killed' });
    });

    it('a job that stops working is let go after half a hold without work (VM-3090)', async () => {
      executor = new RunExecutor(executorOptions({ backgroundHoldMs: 200 }));
      executor.attach(channel);
      let ticks = 0;
      gateSession(activity(() => (ticks < 12_000 ? (ticks += 1000) : ticks)));
      await executor.start(claude());
      await until(() => exitReport() !== undefined);
      expect(holdSteps().some((s) => /still working: holding on/.test(s ?? ''))).toBe(true);
      expect(exitReport()!.reason).toMatch(/still running were stopped: scripts\/gate\.sh --all$/);
    });

    // VM-966: a finished session whose CLI does not exit (a self-matching `pgrep -f` loop kept it alive 30+ min).
    const leftoverEvents = () =>
      events
        .flatMap((e) => e.events)
        .filter((x): x is Extract<AgentEvent, { kind: 'leftover' }> => x.kind === 'leftover');
    const jobEvents = () =>
      events
        .flatMap((e) => e.events)
        .filter((x): x is Extract<AgentEvent, { kind: 'background_task' }> => x.kind === 'background_task');
    const loop = 'until ! pgrep -f "tsc -b tsconfig.json" >/dev/null; do sleep 3; done; tail /tmp/tc.log';

    it('a finished session kept alive by a leftover process is stopped after the grace; the run ends succeeded (VM-966)', async () => {
      const asked: string[] = [];
      executor = new RunExecutor(
        executorOptions({
          leftoverGraceMs: 300,
          leftoverNoticeMs: 20,
          processes: async (id) => {
            asked.push(id);
            return [
              { cmd: 'claude -p --input-format stream-json', background: false },
              { cmd: `/bin/bash -c -l source /tmp/snap && eval '${loop}' < /dev/null`, background: true },
            ];
          },
        }),
      );
      executor.attach(channel);
      runtime.script({ hang: true, liveAfterEof: true, output: [text('all done'), result('done')], echo: () => [] });
      await executor.start(claude());
      await until(() => leftoverEvents().length > 0);
      expect(inputOf().closed).toBe(true);
      expect(exitReport()).toBeUndefined();
      const [waiting] = leftoverEvents();
      expect(waiting).toMatchObject({ state: 'waiting', commands: [expect.stringContaining('pgrep -f')] });
      expect(Date.parse(waiting!.until)).toBeGreaterThan(Date.now());
      expect(holdSteps()).toContainEqual(
        expect.stringMatching(
          /^finished, waiting for 1 leftover background command \(.*pgrep -f.*\) \(kills at \d\d:\d\d UTC/,
        ),
      );
      await until(() => exitReport() !== undefined, 5_000);
      expect(asked).toContain(RUN);
      expect(holdSteps()).toContainEqual(expect.stringMatching(/^killed leftover background: .*until ! pgrep -f/));
      expect(leftoverEvents().at(-1)).toMatchObject({ state: 'killed' });
      expect(exitReport()).toMatchObject({
        outcome: 'succeeded',
        reason: expect.stringMatching(/^agent finished; leftover background commands were stopped/),
      });
    });

    it('jobs without a process are marked finished; a job whose process runs is killed with the session (VM-966)', async () => {
      executor = new RunExecutor(
        executorOptions({
          leftoverGraceMs: 300,
          leftoverNoticeMs: 20,
          // Only the e2e job still has a process; the gate job ended without a notification.
          processes: async () => [{ cmd: `bash -c "eval 'pnpm e2e --workers 2' < /dev/null"`, background: false }],
        }),
      );
      executor.attach(channel);
      runtime.script({
        hang: true,
        liveAfterEof: true,
        output: [
          bgCall('bg1', 'scripts/gate.sh --fast'),
          bgRunning('bg1', 'gate1'),
          bgCall('bg2', 'pnpm e2e --workers 2'),
          bgRunning('bg2', 'e2e1'),
          // The summary ends the run at its result: no hold, stdin closes at once.
          tool('Bash', { command: 'vibem summary "done"' }),
          result('done'),
        ],
        echo: () => [],
      });
      await executor.start(claude());
      await until(() => leftoverEvents().length > 0);
      expect(jobEvents()).toContainEqual(
        expect.objectContaining({ id: 'bg1', status: 'completed', summary: expect.stringMatching(/^no process left/) }),
      );
      expect(leftoverEvents()[0]).toMatchObject({ state: 'waiting', commands: ['pnpm e2e --workers 2'] });
      await until(() => exitReport() !== undefined, 5_000);
      expect(jobEvents()).toContainEqual(expect.objectContaining({ id: 'bg2', status: 'killed', taskId: 'e2e1' }));
      expect(jobEvents().some((e) => e.id === 'bg1' && e.status === 'killed')).toBe(false);
      expect(exitReport()).toMatchObject({ outcome: 'succeeded' });
    });

    // VM-1501 (run 01M9GB0D): subagents run in the background by default (no run_in_background); the CLI reports them
    // as system task events (Claude Code 2.1.337) and starts a turn by itself when they finish.
    const agentCall = (id: string) =>
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id, name: 'Agent', input: { description: 'inventory', prompt: 'list x' } }],
        },
      });
    const taskStarted = (id: string, taskId: string) =>
      JSON.stringify({
        type: 'system',
        subtype: 'task_started',
        task_id: taskId,
        tool_use_id: id,
        description: 'inventory',
        subagent_type: 'general-purpose',
        is_backgrounded: true,
        task_type: 'local_agent',
      });
    const taskDone = (id: string, taskId: string) =>
      JSON.stringify({
        type: 'system',
        subtype: 'task_notification',
        task_id: taskId,
        tool_use_id: id,
        status: 'completed',
        output_file: '',
        summary: 'inventory done',
      });

    it('a turn after the final result disarms the exit timer; the run ends by its last result (VM-1501)', async () => {
      executor = new RunExecutor(executorOptions({ leftoverGraceMs: 300, leftoverNoticeMs: 20 }));
      executor.attach(channel);
      runtime.script({
        hang: true,
        liveAfterEof: true,
        // An untracked wake-up (a job the node never saw): stdin closes at the result, the exit timer runs.
        output: [text('waiting for the inventories'), result('waiting')],
        echo: () => [],
      });
      await executor.start(claude());
      await until(() => inputOf()?.closed === true);
      runtime.emit([text('both inventories are in, writing the proposal')]);
      await until(() => holdSteps().some((s) => /^working again after its final result/.test(s ?? '')));
      // Longer than the grace: still alive while it works.
      await new Promise((r) => setTimeout(r, 500));
      expect(exitReport()).toBeUndefined();
      expect(holdSteps().some((s) => /^killed/.test(s ?? ''))).toBe(false);
      runtime.emit([tool('Bash', { command: 'git push' }), result('proposal written')]);
      await until(() =>
        holdSteps().some((s) => s === 'the turn after the final result ended; waiting for the session to exit'),
      );
      runtime.exit(0);
      await until(() => exitReport() !== undefined);
      expect(exitReport()).toMatchObject({ outcome: 'succeeded' });
    });

    it('background subagents keep a finished session alive until they report; the turn they wake ends the run (VM-1501)', async () => {
      executor = new RunExecutor(
        executorOptions({ backgroundHoldMs: 100, leftoverGraceMs: 150, leftoverNoticeMs: 20 }),
      );
      executor.attach(channel);
      runtime.script({
        hang: true,
        liveAfterEof: true,
        output: [
          agentCall('ag1'),
          taskStarted('ag1', 'a1'),
          agentCall('ag2'),
          taskStarted('ag2', 'a2'),
          text('Both inventories are still running in the background.'),
          result('waiting for them'),
        ],
        echo: () => [],
      });
      await executor.start(claude());
      await until(() => holdSteps().some((s) => /^2 background subagent\(s\) still running: holding/.test(s ?? '')));
      expect(inputOf().closed).toBe(false);
      expect(exitReport()).toBeUndefined();
      // One reports; the other still runs: still held, never stopped.
      runtime.emit([taskDone('ag1', 'a1')]);
      await new Promise((r) => setTimeout(r, 250));
      expect(exitReport(), JSON.stringify(holdSteps())).toBeUndefined();
      expect(holdSteps().some((s) => /stopping the session/.test(s ?? ''))).toBe(false);
      runtime.emit([taskDone('ag2', 'a2'), text('both in, verifying'), result('proposal written')]);
      await until(() => inputOf().closed);
      runtime.exit(0);
      await until(() => exitReport() !== undefined);
      expect(exitReport()).toMatchObject({ outcome: 'succeeded' });
      expect(exitReport()!.reason ?? '').not.toMatch(/stopped/);
    });

    it('a background command left open does not end the hold for a subagent; alone it does (VM-2239)', async () => {
      executor = new RunExecutor(executorOptions({ backgroundHoldMs: 200 }));
      executor.attach(channel);
      runtime.script({
        hang: true,
        liveAfterEof: true,
        output: [
          agentCall('ag1'),
          taskStarted('ag1', 'a1'),
          bgCall('b1', 'pnpm dev'),
          bgRunning('b1', 'c1'),
          result('waiting for the reviewer'),
        ],
        echo: () => [],
      });
      const stopping = () => holdSteps().some((s) => /stopping the session/.test(s ?? ''));
      const holds = () => holdSteps().filter((s) => /^1 background subagent\(s\) still running: holding/.test(s ?? ''));
      await executor.start(claude());
      await until(() => holds().length >= 2);
      expect(stopping()).toBe(false);
      expect(inputOf().closed).toBe(false);
      // It reports: the command left gets its whole hold from now, then the session ends as before (VM-596).
      await new Promise((r) => setTimeout(r, 100));
      const reported = Date.now();
      runtime.emit([taskDone('ag1', 'a1')]);
      await until(stopping);
      expect(Date.now() - reported).toBeGreaterThanOrEqual(190);
      expect(holdSteps()).toContain(
        'stopped waiting: 1 background job(s) did not report completion; ending the session',
      );
    });

    it('a subagent hold ends with the session: no timer re-arms after the run ended (VM-1917)', async () => {
      // The hold re-armed itself every holdMs while only subagents were pending; when the session ended first (a crash,
      // a stop, the time limit) nothing cleared it, and its timer kept the run's whole state alive in the node.
      executor = new RunExecutor(executorOptions({ backgroundHoldMs: 30 }));
      executor.attach(channel);
      runtime.script({
        hang: true,
        output: [agentCall('ag1'), taskStarted('ag1', 'a1'), result('waiting for it')],
        echo: () => [],
      });
      await executor.start(claude());
      const rearmed = () =>
        holdSteps().filter((s) => /^1 background subagent\(s\) still running: holding/.test(s ?? ''));
      await until(() => rearmed().length >= 2);
      runtime.exit(1);
      await until(() => exitReport() !== undefined);
      const after = rearmed().length;
      await new Promise((r) => setTimeout(r, 200));
      expect(rearmed()).toHaveLength(after);
    });

    it('a session a subagent woke after its stdin closed is not killed while the subagent runs (VM-1501)', async () => {
      executor = new RunExecutor(executorOptions({ backgroundHoldMs: 0, leftoverGraceMs: 150, leftoverNoticeMs: 20 }));
      executor.attach(channel);
      runtime.script({
        hang: true,
        liveAfterEof: true,
        output: [agentCall('ag1'), taskStarted('ag1', 'a1'), result('waiting')],
        echo: () => [],
      });
      await executor.start(claude());
      await until(() => holdSteps().some((s) => /^1 background subagent\(s\) still running: waiting/.test(s ?? '')));
      expect(exitReport()).toBeUndefined();
      runtime.emit([taskDone('ag1', 'a1'), text('in, writing'), result('written')]);
      // Done: the next grace ends it like any finished session that does not exit.
      await until(() => exitReport() !== undefined, 5_000);
      expect(exitReport()).toMatchObject({ outcome: 'succeeded' });
    });

    // VM-1774: the four runs that failed with "[ede_diagnostic] … stop_reason=tool_use" (01M9GB0D, 01M9GJN6, 01M9BT1W,
    // 01M9BT1R): the CLI was ended in the turn a background subagent woke. The replay ends that way; the run resumes.
    const interrupted = readFileSync(
      join(import.meta.dirname, '..', '..', 'agent-adapters', 'test', 'fixtures', 'claude', 'interrupted.jsonl'),
      'utf8',
    )
      .split('\n')
      .filter(Boolean);
    const SID = '5b0f3c1e-8a2d-4f6b-9c71-0e4d2a9b7c33';
    const sid = (id: string) => JSON.stringify({ type: 'system', subtype: 'init', session_id: id });
    const warnSteps = () => steps.filter((s) => s.step === 'session' && s.state === 'warn').map((s) => s.detail);

    it('a session ended mid tool use (ede_diagnostic replay) resumes and the run ends by the resumed turn (VM-1774)', async () => {
      runtime.script({ output: interrupted, exitCode: 1 });
      runtime.script({ output: [sid(SID), text('proposal written'), result('done')], exitCode: 0 });
      await executor.start(claude());
      await until(() => exitReport() !== undefined, 5_000);
      expect(runtime.started).toHaveLength(2);
      const resumed = runtime.started[1]!;
      expect(resumed.argv).toEqual(expect.arrayContaining(['--resume', SID]));
      expect(resumed.stdinOpen).toBe(true);
      expect(resumed.stdin).toContain('interrupted in the middle of a tool call');
      expect(resumed.stdin).not.toContain('[Message from the owner');
      expect(resumed.mounts).toEqual(runtime.started[0]!.mounts);
      expect(warnSteps()).toContainEqual(
        expect.stringMatching(/^the session ended mid tool use \(\[ede_diagnostic\].*\): resuming it \(1 of 2\)$/),
      );
      expect(exitReport()).toMatchObject({ outcome: 'succeeded', reason: 'agent finished' });
    });

    it('an interrupted session resumes at most twice; then the run fails with the diagnostic (VM-1774)', async () => {
      for (let i = 0; i < 3; i++)
        runtime.script({ output: i ? [sid(SID), ...interrupted.slice(-2)] : interrupted, exitCode: 1 });
      await executor.start(claude());
      await until(() => exitReport() !== undefined, 5_000);
      expect(runtime.started).toHaveLength(3);
      expect(exitReport()).toMatchObject({ outcome: 'failed', reason: expect.stringMatching(/ede_diagnostic/) });
    });

    it('a session the owner stopped is not resumed, even when the CLI reports the interruption (VM-1774)', async () => {
      runtime.script({ hang: true, output: interrupted.slice(0, 5), echo: () => [] });
      await executor.start(claude());
      await until(() => events.some((e) => e.events.some((x) => x.kind === 'text')));
      runtime.emit(interrupted.slice(5));
      await executor.stop(RUN, 'owner stop');
      await until(() => exitReport() !== undefined, 5_000);
      expect(runtime.started).toHaveLength(1);
      expect(exitReport()).toMatchObject({ outcome: 'stopped' });
    });

    it('a session that exits by itself after its result never reports leftovers (VM-966)', async () => {
      executor = new RunExecutor(executorOptions({ leftoverGraceMs: 300, leftoverNoticeMs: 20 }));
      executor.attach(channel);
      runtime.script({ hang: true, output: [text('all done'), result('done')], echo: () => [] });
      await executor.start(claude());
      await until(() => exitReport() !== undefined);
      await new Promise((r) => setTimeout(r, 350));
      expect(leftoverEvents()).toEqual([]);
      expect(holdSteps().filter((s) => /leftover/.test(s ?? ''))).toEqual([]);
      expect(exitReport()).toMatchObject({ outcome: 'succeeded' });
    });

    it('a run that wrote its summary ends at its result even with a job running (VM-338)', async () => {
      runtime.script({
        hang: true,
        output: [
          bgCall('bg1', 'pnpm e2e'),
          bgRunning('bg1', 'e2e1'),
          tool('Bash', { command: 'vibem summary "verified 21 tasks"' }),
          result('done'),
        ],
        echo: () => [],
      });
      await executor.start(claude());
      await until(() => exitReport() !== undefined);
      expect(exitReport()).toMatchObject({ outcome: 'succeeded' });
      expect(holdSteps()).toEqual([]);
    });

    it('background_hold_minutes 0 never holds for a job', async () => {
      runtime.script({ hang: true, output: [bgCall('bg1', 'pnpm e2e'), result('started')], echo: () => [] });
      await executor.start(claude({ background_hold_minutes: 0 } as Partial<RunStart>));
      await until(() => exitReport() !== undefined);
      expect(holdSteps()).toEqual([]);
    });

    const init = (id: string) => JSON.stringify({ type: 'system', subtype: 'init', session_id: id });
    const ownerEvents = () => events.flatMap((e) => e.events).filter((x) => x.kind === 'owner');

    it('steer after stdin closed while the CLI keeps working is queued and resumes the session as its next input (VM-527)', async () => {
      executor = new RunExecutor(executorOptions({ backgroundHoldMs: 60 }));
      executor.attach(channel);
      // Stdin closes at the result (nothing pending), but the CLI keeps going (a notification of a job the node never
      // saw starts a turn). Since VM-596 a hold that runs out stops the session instead, so no job is held here.
      runtime.script({
        hang: true,
        liveAfterEof: true,
        output: [init('S1'), result('e2e started')],
        echo: () => [],
      });
      runtime.script({ output: [init('S1'), text('doing VM-515 now'), result('done VM-515')], exitCode: 0 });
      await executor.start(claude());
      await until(() => inputOf()?.closed === true);
      runtime.emit([bgDone('bg1', 'e2e1'), text('e2e green, taking the next task')]);
      await until(() => events.some((e) => e.events.some((x) => x.kind === 'text' && x.text.startsWith('e2e green'))));
      // Not refused: queued, and the transcript says so.
      expect(await executor.steer(RUN, 'do VM-515 then end', 'owner')).toEqual({ delivered: false, queued: true });
      expect(ownerEvents().at(-1)).toMatchObject({ action: 'steer', by: 'owner' });
      expect((ownerEvents().at(-1) as { text: string }).text).toMatch(/^do VM-515 then end\n\(queued: /);
      expect(runtime.started).toHaveLength(1);
      // The CLI ends its turn and exits: the session resumes with the steer instead of going to post-run.
      runtime.emit([result('took the next task')]);
      runtime.exit(0);
      await until(() => exitReport() !== undefined);
      expect(runtime.started).toHaveLength(2);
      const resumed = runtime.started[1]!;
      expect(resumed.argv).toEqual(expect.arrayContaining(['--resume', 'S1']));
      expect(resumed.stdinOpen).toBe(true);
      expect(resumed.stdin).toContain('do VM-515 then end');
      expect(resumed.stdin).toContain('[Message from the owner while you work');
      expect(resumed.stdin!.trim().split('\n')).toHaveLength(1);
      expect(resumed.mounts).toEqual(runtime.started[0]!.mounts);
      expect(events.some((e) => e.events.some((x) => x.kind === 'text' && x.text === 'doing VM-515 now'))).toBe(true);
      expect(holdSteps()).toContainEqual(expect.stringMatching(/resuming the session for 1 steer message/));
      expect(exitReport()).toMatchObject({ outcome: 'succeeded' });
      expect(ownerEvents().some((x) => x.action === 'steer_not_delivered')).toBe(false);
    });

    it('steer between the CLI exit and post-run is queued too and resumes the session (VM-527)', async () => {
      // The first process ends on its own; a steer arrives while the run still exits (a push on demand holds it).
      let thaw!: () => void;
      runtime.script({ hang: true, liveAfterEof: true, output: [init('S2'), result('all done')], echo: () => [] });
      runtime.script({ hang: true, output: [init('S2'), result('took it')], echo: () => [] });
      await executor.start(claude());
      await until(() => inputOf()?.closed === true);
      const entry = (executor as unknown as { active: Map<string, { frozen?: Promise<void> }> }).active.get(RUN)!;
      entry.frozen = new Promise<void>((r) => (thaw = r));
      runtime.exit(0);
      await new Promise((r) => setTimeout(r, 20));
      expect(await executor.steer(RUN, 'one more thing', 'owner')).toMatchObject({ queued: true });
      thaw();
      await until(() => exitReport() !== undefined);
      expect(runtime.started).toHaveLength(2);
      expect(runtime.started[1]!.stdin).toContain('one more thing');
      expect(exitReport()).toMatchObject({ outcome: 'succeeded' });
    });

    it('steer after post-run started is refused with post_run; the error says so (VM-527)', async () => {
      let release!: () => void;
      const opts = executorOptions();
      executor = new RunExecutor({
        ...opts,
        workspace: { ...opts.workspace, release: () => new Promise<void>((r) => (release = r)) },
      });
      executor.attach(channel);
      runtime.script({ output: [init('S3'), result('all done')], exitCode: 0 });
      await executor.start(claude());
      await until(() => steps.some((s) => s.step === 'push'));
      await until(() => release !== undefined);
      const err = await executor.steer(RUN, 'too late', 'owner').catch((e: Error & { code?: string }) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error & { code?: string }).code).toBe('post_run');
      expect((err as Error).message).toMatch(/post-run started \(commit, push, merge\)/);
      release();
      await until(() => exitReport() !== undefined);
      expect(runtime.started).toHaveLength(1);
    });

    it('a queued steer of a run that is stopped instead is reported as not delivered (VM-527)', async () => {
      executor = new RunExecutor(executorOptions({ backgroundHoldMs: 60 }));
      executor.attach(channel);
      runtime.script({
        hang: true,
        liveAfterEof: true,
        output: [init('S4'), result('e2e started')],
        echo: () => [],
      });
      await executor.start(claude());
      await until(() => inputOf()?.closed === true);
      expect(await executor.steer(RUN, 'note the timings', 'owner')).toMatchObject({ queued: true });
      await executor.stop(RUN, 'stopped by owner', true);
      await until(() => exitReport() !== undefined);
      expect(runtime.started).toHaveLength(1);
      expect(exitReport()).toMatchObject({ outcome: 'stopped' });
      expect(ownerEvents().at(-1)).toMatchObject({ action: 'steer_not_delivered', by: 'owner' });
      expect((ownerEvents().at(-1) as { text: string }).text).toContain('note the timings');
      expect(
        steps.some((s) => s.state === 'warn' && /1 steer message\(s\) were not delivered/.test(s.detail ?? '')),
      ).toBe(true);
    });

    it('a queued steer of a run whose CLI fails is not resumed and reported as not delivered (VM-527)', async () => {
      executor = new RunExecutor(executorOptions({ backgroundHoldMs: 60 }));
      executor.attach(channel);
      runtime.script({
        hang: true,
        liveAfterEof: true,
        output: [init('S5'), result('e2e started')],
        echo: () => [],
      });
      await executor.start(claude());
      await until(() => inputOf()?.closed === true);
      expect(await executor.steer(RUN, 'after the crash', 'owner')).toMatchObject({ queued: true });
      runtime.exit(3);
      await until(() => exitReport() !== undefined);
      expect(runtime.started).toHaveLength(1);
      expect(ownerEvents().at(-1)).toMatchObject({ action: 'steer_not_delivered', by: 'owner' });
    });

    it('a steer during the resumed session is delivered live (VM-527)', async () => {
      executor = new RunExecutor(executorOptions({ backgroundHoldMs: 60 }));
      executor.attach(channel);
      runtime.script({
        hang: true,
        liveAfterEof: true,
        output: [init('S6'), result('e2e started')],
        echo: () => [],
      });
      runtime.script({ hang: true, output: [init('S6'), text('resumed')], echo: () => [] });
      await executor.start(claude());
      await until(() => inputOf()?.closed === true);
      await executor.steer(RUN, 'first', 'owner');
      runtime.exit(0);
      await until(() => runtime.started.length === 2);
      await until(() => events.some((e) => e.events.some((x) => x.kind === 'text' && x.text === 'resumed')));
      expect(await executor.steer(RUN, 'second live', 'owner')).toEqual({ delivered: true, queued: false });
      expect(inputOf().data.at(-1)).toContain('second live');
      runtime.emit([result('did first'), result('did second')]);
      await until(() => exitReport() !== undefined);
      expect(exitReport()).toMatchObject({ outcome: 'succeeded' });
    });

    it('a graceful stop of a waiting session first gives it a turn to commit and hand off', async () => {
      runtime.script({
        hang: true,
        output: [wake, result('waiting')],
        echo: (d) => (d.includes('commit your work') ? [text('committed, handoff written'), result('ended')] : []),
      });
      await executor.start(claude());
      await until(() => events.some((e) => e.events.some((x) => x.kind === 'result')));
      expect(await executor.stop(RUN, 'stopped by owner')).toBe(true);
      await until(() => exitReport() !== undefined);
      expect(inputOf().data).toHaveLength(1);
      expect(inputOf().data[0]).toContain('The run is being stopped (stopped by owner)');
      expect(
        events.some((e) => e.events.some((x) => x.kind === 'text' && x.text === 'committed, handoff written')),
      ).toBe(true);
      expect(exitReport()).toMatchObject({ outcome: 'stopped', reason: 'stopped by owner' });
    });
  });

  it('codex sessions take no live input', async () => {
    runtime.script({ hang: true });
    await executor.start(run());
    await until(() => reports.some((r) => r.type === 'run.status'));
    expect(runtime.started.at(-1)!.stdinOpen).toBeUndefined();
    await expect(executor.steer(RUN, 'hello', 'owner')).rejects.toThrow(/codex sessions take no live input/);
    await executor.stop(RUN, 'done', true);
    await until(() => exitReport() !== undefined);
  });
});

describe('workshop auto-commit script (task 439)', () => {
  const sh = (argv: string[], cwd: string, env: NodeJS.ProcessEnv = {}) =>
    execFileSync(argv[0]!, argv.slice(1), {
      cwd,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', ...env },
    });

  it('commits changes with the changed paths, skips a clean tree and excluded repos, never runs hooks', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vibem-autocommit-'));
    try {
      sh(['git', 'init', '-q', '-b', 'main', '.'], dir);
      sh(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base'], dir);
      writeFileSync(join(dir, 'notes.md'), 'adb shell pm list packages\n');
      mkdirSync(join(dir, 'src', 'lib'), { recursive: true });
      writeFileSync(join(dir, 'src', 'lib', 'x.txt'), 'other repo');
      // A hook the run wrote: it must not run.
      writeFileSync(join(dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\ntouch hook-ran\nexit 1\n', { mode: 0o755 });
      const out = sh(autoCommitArgv(dir, 'Workshop chat turn', 1, [':(exclude)src/lib']), '/');
      const sha = /^VIBEM_AUTOCOMMIT ([0-9a-f]{40})$/m.exec(out)?.[1];
      expect(sha, out).toBeDefined();
      expect(sh(['git', 'log', '-1', '--format=%s%n%n%b%an'], dir)).toBe(
        'Workshop chat turn 1\n\nnotes.md\nVibeMachine agent\n',
      );
      expect(sh(['git', 'ls-files'], dir)).toBe('notes.md\n');
      expect(existsSync(join(dir, 'hook-ran'))).toBe(false);
      expect(sh(autoCommitArgv(dir, 'Workshop chat turn', 2, [':(exclude)src/lib']), '/')).toBe(
        'VIBEM_AUTOCOMMIT none\n',
      );
      // A resumed session counts from 1 again: the number continues the branch's auto-commits (task 448).
      writeFileSync(join(dir, 'driver.md'), 'cups ok\n');
      expect(sh(autoCommitArgv(dir, 'Workshop chat turn', 1, [':(exclude)src/lib']), '/')).toMatch(
        /^VIBEM_AUTOCOMMIT [0-9a-f]{40}$/m,
      );
      writeFileSync(join(dir, 'driver.md'), 'cups ok, tested\n');
      expect(sh(autoCommitArgv(dir, 'Workshop chat turn', 1, [':(exclude)src/lib']), '/')).toMatch(
        /^VIBEM_AUTOCOMMIT [0-9a-f]{40}$/m,
      );
      expect(sh(['git', 'log', '--format=%s'], dir)).toBe(
        'Workshop chat turn 3\nWorkshop chat turn 2\nWorkshop chat turn 1\nbase\n',
      );
      // The node's count wins when it is ahead (commits of turns that changed nothing are not on the branch).
      writeFileSync(join(dir, 'later.md'), 'x\n');
      sh(autoCommitArgv(dir, 'Workshop chat turn', 7, [':(exclude)src/lib']), '/');
      expect(sh(['git', 'log', '-1', '--format=%s'], dir)).toBe('Workshop chat turn 7\n');
      expect(sh(autoCommitArgv(join(dir, 'missing'), 'x', 1, []), '/')).toMatch(/^VIBEM_AUTOCOMMIT error no workspace/);
      // The run's identity (VM-1337) as author and committer, passed as arguments (never parsed by the shell).
      writeFileSync(join(dir, 'own.md'), 'x\n');
      const who = { name: 'Shop "$(touch pwned)" Bot', email: 'bot@shop.example' };
      sh(autoCommitArgv(dir, 'Workshop chat turn', 8, [], who), '/');
      expect(sh(['git', 'log', '-1', '--format=%an <%ae>|%cn'], dir)).toBe(
        'Shop "$(touch pwned)" Bot <bot@shop.example>|Shop "$(touch pwned)" Bot\n',
      );
      expect(existsSync(join(dir, 'pwned'))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('RunExecutor interactive sessions (task 359)', () => {
  const result = (text: string) =>
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: 'S1' });
  const make = (released: string[], repos: PreparedWorkspace['repos'] = []) => {
    const ex = new RunExecutor({
      runtime,
      workspace: {
        prepare: (input) =>
          Promise.resolve({
            sessionId: input.sessionId,
            dir: '/w',
            metaDir: join(tmp, 'sessions', input.sessionId, 'meta'),
            mounts: [],
            user: '1000:1000',
            repos,
            env: {},
          }),
        release: (_slug, id) => {
          released.push(id);
          return Promise.resolve();
        },
      },
      dataDir: data,
      locks,
      adapters: { claude: new ClaudeCodeAdapter(), codex: new CodexAdapter() },
      image: 'vibemachine-run:dev',
      masterUrl: 'http://master:3100',
      stopGraceMs: 10,
      inputQuietMs: 20,
      interactiveIdleMs: 80,
    });
    ex.attach(channel);
    return ex;
  };
  const claude = (extra: Partial<RunStart> = {}) =>
    run({ provider: 'claude', model: 'claude-haiku-5-5', mode: 'chat', ...extra });
  const results = () => events.flatMap((e) => e.events).filter((e) => e.kind === 'result').length;

  it('keeps stdin open across turns, takes user messages, goes idle and keeps the session dir', async () => {
    const released: string[] = [];
    const ex = make(released);
    runtime.script({
      hang: true,
      output: [result('hello')],
      echo: (line) => [result(`echo ${(JSON.parse(line) as { message: { content: string } }).message.content}`)],
    });
    await ex.start(claude({ interactive: { idle_minutes: 5 } }));
    await until(() => results() === 1);
    await new Promise((r) => setTimeout(r, 40)); // longer than inputQuietMs: one-shot runs would have closed stdin
    await ex.input(RUN, 'second question');
    await until(() => results() === 2);
    const [input] = [...runtime.input.values()];
    expect(JSON.parse(input!.data[0]!)).toEqual({
      type: 'user',
      message: { role: 'user', content: 'second question' },
    });
    expect(events.some((e) => e.line.includes('echo second question'))).toBe(true);
    // No input for the idle time: stdin closes, the CLI exits, outcome idle, the session dir stays.
    await until(() => exitReport() !== undefined, 2000);
    // The reason names the real wait (the test knob: 80 ms), not the configured minutes (task 501).
    expect(exitReport()).toMatchObject({ outcome: 'idle', reason: 'idle for 1 s' });
    expect(released).toEqual([]);
    await expect(ex.input(RUN, 'too late')).rejects.toThrow(/not running/);
    // Without a node login the CLI's history lives in the kept session dir, not the container (task 404).
    const configDir = join(tmp, 'sessions', RUN, 'claude-config');
    expect(runtime.started[0]!.env.CLAUDE_CONFIG_DIR).toBe(configDir);
    expect(runtime.started[0]!.mounts).toEqual(
      expect.arrayContaining([{ source: configDir, target: configDir, readonly: false }]),
    );
    expect((await stat(configDir)).isDirectory()).toBe(true);
  });

  it('a message folded into the running turn has no result of its own: it is reported read and the session sleeps (VM-3158)', async () => {
    const ex = make([]);
    const id = '0190a5b2-7c00-7000-8000-000000000001';
    runtime.script({
      hang: true,
      output: [result('hello')],
      echo: (line) => {
        const m = JSON.parse(line) as { uuid?: string };
        // The first message starts the turn; the second is taken in it and both get one result.
        return m.uuid ? [JSON.stringify({ ...m, isReplay: true }), result('both')] : [];
      },
    });
    await ex.start(claude({ interactive: { idle_minutes: 5 } }));
    await until(() => results() === 1);
    expect(runtime.started[0]!.argv).toContain('--replay-user-messages');
    await ex.input(RUN, 'a question');
    await ex.input(RUN, 'the answer', [], id);
    await until(() => exitReport() !== undefined, 2000);
    expect(exitReport()).toMatchObject({ outcome: 'idle' });
    const read = events.filter((e) => e.events.some((ev) => ev.kind === 'input_read'));
    // The transcript keeps the id, not the echoed message.
    expect(read.map((e) => JSON.parse(e.line) as object)).toEqual([{ type: 'vibem.input_read', id }]);
  });

  it('sleep (task VM-957): goes idle at once between turns, the session dir stays', async () => {
    const released: string[] = [];
    const ex = make(released);
    runtime.script({ hang: true, output: [result('hello')], echo: () => [result('again')] });
    await ex.start(claude({ interactive: { idle_minutes: 5 } }));
    await until(() => results() === 1);
    await ex.control(RUN, { action: 'sleep' });
    await until(() => exitReport() !== undefined, 2000);
    // Its own reason, not the idle timer's ("idle for 1 s").
    expect(exitReport()).toMatchObject({ outcome: 'idle', reason: 'put to sleep' });
    expect(released).toEqual([]);
    await expect(ex.control(RUN, { action: 'sleep' })).rejects.toThrow(/not running/);
  });

  it('sleep asked during a turn: the message is answered first, then the session sleeps', async () => {
    const ex = make([]);
    runtime.script({
      hang: true,
      output: [result('hello')],
      echo: (line) => [result(`echo ${(JSON.parse(line) as { message: { content: string } }).message.content}`)],
    });
    await ex.start(claude({ interactive: { idle_minutes: 5 } }));
    await until(() => results() === 1);
    await ex.input(RUN, 'one more thing');
    await ex.control(RUN, { action: 'sleep' });
    await until(() => exitReport() !== undefined, 2000);
    expect(results()).toBe(2);
    expect(events.some((e) => e.line.includes('echo one more thing'))).toBe(true);
    expect(exitReport()).toMatchObject({ outcome: 'idle', reason: 'put to sleep' });
  });

  it('background jobs keep a session awake past its idle time; sleep refuses while they run (VM-958)', async () => {
    const bgCall = (id: string, command: string) =>
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command, run_in_background: true } }] },
      });
    const bgRunning = (id: string, taskId: string) =>
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              tool_use_id: id,
              type: 'tool_result',
              content: `Command running in background with ID: ${taskId}. Output is being written to: /tmp/${taskId}.output.`,
            },
          ],
        },
      });
    const bgDone = (id: string, taskId: string) =>
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'text',
              text: `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>${id}</tool-use-id>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>`,
            },
          ],
        },
      });
    const ex = make([]);
    runtime.script({
      hang: true,
      output: [bgCall('b1', 'pnpm build'), bgRunning('b1', 'bash_1'), result('build started')],
      echo: () => [bgDone('b1', 'bash_1'), result('build finished')],
    });
    await ex.start(claude({ interactive: { idle_minutes: 5 } }));
    await until(() => results() === 1);
    // Far past the idle time (80 ms): still awake, and the system log says why.
    await new Promise((r) => setTimeout(r, 400));
    expect(exitReport()).toBeUndefined();
    expect(steps.map((x) => x.detail)).toContain(
      'staying awake: 1 background job running (pnpm build); it sleeps when they end',
    );
    await expect(ex.control(RUN, { action: 'sleep' })).rejects.toThrow(
      'cannot sleep yet: 1 background job running (pnpm build)',
    );
    // The job ends (its notification comes with the next turn): the idle time runs again and the session sleeps.
    await ex.input(RUN, 'how is the build?');
    await until(() => results() === 2);
    await until(() => exitReport() !== undefined, 2000);
    expect(exitReport()).toMatchObject({ outcome: 'idle', reason: 'idle for 1 s' });
  });

  it('a work run cannot sleep', async () => {
    const ex = make([]);
    runtime.script({ hang: true, output: [result('working')] });
    await ex.start(run({ provider: 'claude', model: 'claude-haiku-5-5', mode: 'dev' }));
    await until(() => results() === 1);
    await expect(ex.control(RUN, { action: 'sleep' })).rejects.toThrow(/only a live controller or chat session/);
  });

  it('workshop chats (task 439): every answered turn auto-commits inside the container, other repos excluded', async () => {
    const ex = make([]);
    runtime.script({
      hang: true,
      output: [result('hello')],
      echo: () => [result('done')],
      exec: (argv) => (argv.at(-2) === '1' ? 'VIBEM_AUTOCOMMIT none\n' : 'VIBEM_AUTOCOMMIT abc123\n'),
    });
    const repo = (name: string, role: 'workspace' | 'code', path: string) => ({
      name,
      role,
      remote: `http://git/${name}.git`,
      path,
      default_branch: 'main',
      merge_to: 'main',
      readonly: false,
      push_allow: [],
      push_deny: [],
    });
    await ex.start(
      claude({
        interactive: { idle_minutes: 5 },
        autocommit: true,
        // The project's commit identity (VM-1337) reaches the autocommit.
        git_identity: { name: 'Shop Bot', email: 'bot@shop.example' },
        repos: [repo('workspace', 'workspace', '.'), repo('lib', 'code', 'src/lib')],
      }),
    );
    await until(() => runtime.execs.length === 1);
    await ex.input(RUN, 'change a file');
    await until(() => runtime.execs.length === 2);
    expect(runtime.execs[1]!.argv.slice(0, 2)).toEqual(['sh', '-c']);
    expect(runtime.execs[1]!.argv.slice(3)).toEqual([
      'vibem-autocommit',
      '/w',
      'Workshop chat turn',
      '2',
      'Shop Bot',
      'bot@shop.example',
      ':(exclude)src/lib',
    ]);
    await until(() => exitReport() !== undefined, 2000);
    expect(exitReport()).toMatchObject({ outcome: 'idle' });
    expect(runtime.execs).toHaveLength(2);
  });

  describe('leftovers of a chat become a WIP commit (task 501)', () => {
    const repos: PreparedWorkspace['repos'] = [
      {
        name: 'workspace',
        role: 'workspace',
        dir: '/w',
        branch: 'vibem/chat-x',
        base: 'b0',
        readonly: false,
        pushAllowed: false,
      },
      {
        name: 'lib',
        role: 'code',
        dir: '/w/src/lib',
        branch: 'vibem/chat-x',
        base: 'b1',
        readonly: false,
        pushAllowed: false,
      },
      { name: 'ref', role: 'reference', dir: '/w/ref', branch: null, base: 'b2', readonly: true, pushAllowed: false },
    ];
    const wip = `WIP from chat ${RUN.slice(-8).toLowerCase()}`;
    const committed = () => runtime.execs.map((e) => e.argv.slice(3));

    it('on going idle: every writable repo, inside the container, before stdin closes', async () => {
      const ex = make([], repos);
      runtime.script({
        hang: true,
        output: [result('hello')],
        echo: () => [],
        exec: () => 'VIBEM_AUTOCOMMIT abc123\n',
      });
      await ex.start(claude({ interactive: { idle_minutes: 5 } }));
      await until(() => exitReport() !== undefined, 2000);
      expect(exitReport()).toMatchObject({ outcome: 'idle' });
      expect(committed()).toEqual([
        [
          'vibem-autocommit',
          '/w',
          wip,
          '1',
          'VibeMachine agent',
          'agent@vibemachine.invalid',
          ':(exclude)src/lib',
          ':(exclude)ref',
        ],
        ['vibem-autocommit', '/w/src/lib', wip, '1', 'VibeMachine agent', 'agent@vibemachine.invalid'],
      ]);
    });

    it('on a stop of a running chat: committed before the interrupt, once', async () => {
      const ex = make([], repos);
      runtime.script({ hang: true, echo: () => [], exec: () => 'VIBEM_AUTOCOMMIT none\n' });
      await ex.start(claude({ interactive: { idle_minutes: 5 } }));
      await until(() => reports.some((r) => r.type === 'run.status'));
      expect(await ex.stop(RUN, 'stopped by owner')).toBe(true);
      await ex.stop(RUN, 'stopped by owner');
      await until(() => exitReport() !== undefined, 2000);
      expect(exitReport()).toMatchObject({ outcome: 'stopped', reason: 'stopped by owner' });
      // The fake refuses exec once the instance exited: recorded commits ran before the stop.
      expect(committed()).toHaveLength(2);
    });

    it('not on a kill', async () => {
      const ex = make([], repos);
      runtime.script({ hang: true, echo: () => [], exec: () => 'VIBEM_AUTOCOMMIT none\n' });
      await ex.start(claude({ interactive: { idle_minutes: 5 } }));
      await until(() => reports.some((r) => r.type === 'run.status'));
      await ex.stop(RUN, 'killed by owner', true);
      await until(() => exitReport() !== undefined, 2000);
      expect(runtime.execs).toEqual([]);
    });

    it('a failing commit is logged and the stop still happens', async () => {
      const ex = make([], repos);
      runtime.script({ hang: true, echo: () => [], exec: () => 'VIBEM_AUTOCOMMIT error index.lock exists\n' });
      await ex.start(claude({ interactive: { idle_minutes: 5 } }));
      await until(() => reports.some((r) => r.type === 'run.status'));
      await ex.stop(RUN, 'stopped by owner');
      await until(() => exitReport() !== undefined, 2000);
      expect(exitReport()).toMatchObject({ outcome: 'stopped' });
    });
  });

  it('Codex (no live input, task 450): an answered message leaves the session idle and kept, not ended', async () => {
    const released: string[] = [];
    const ex = make(released);
    runtime.script({
      output: [
        JSON.stringify({ type: 'thread.started', thread_id: 'T1' }),
        JSON.stringify({ type: 'item.completed', item: { id: 'i0', type: 'agent_message', text: 'a proposal' } }),
        JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } }),
      ],
    });
    await ex.start(
      run({ provider: 'codex', model: 'gpt-6-luna', mode: 'controller', interactive: { idle_minutes: 5 } }),
    );
    await until(() => exitReport() !== undefined, 2000);
    expect(exitReport()).toMatchObject({ outcome: 'idle', reason: 'answered; the next message resumes the session' });
    expect(released).toEqual([]);
  });

  describe('Codex sessions commit what a turn left (task 523)', () => {
    const repos: PreparedWorkspace['repos'] = [
      {
        name: 'workspace',
        role: 'workspace',
        dir: '/w',
        branch: 'vibem/chat-x',
        base: 'b0',
        readonly: false,
        pushAllowed: false,
      },
      { name: 'ref', role: 'reference', dir: '/w/ref', branch: null, base: 'b2', readonly: true, pushAllowed: false },
    ];
    const codexTurn = [
      JSON.stringify({ type: 'thread.started', thread_id: 'T1' }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } }),
    ];
    const codexChat = (extra: Partial<RunStart> = {}) =>
      run({ provider: 'codex', model: 'gpt-6-luna', mode: 'chat', interactive: { idle_minutes: 5 }, ...extra });

    it('after the answer: a network-less helper on the worktree commits WIP, then the session is idle', async () => {
      const ex = make([], repos);
      runtime.script({ output: codexTurn });
      runtime.script({ hang: true, exec: () => 'VIBEM_AUTOCOMMIT abc123\n' });
      await ex.start(codexChat());
      await until(() => exitReport() !== undefined, 2000);
      expect(exitReport()).toMatchObject({ outcome: 'idle' });
      const helper = runtime.started[1]!;
      expect(helper).toMatchObject({ argv: ['sleep', 'infinity'], network: 'none', cwd: '/w', user: '1000:1000' });
      expect(helper.labels?.['vibem.kind']).toBe('job');
      expect(runtime.execs.map((e) => e.argv.slice(3))).toEqual([
        [
          'vibem-autocommit',
          '/w',
          `WIP from chat ${RUN.slice(-8).toLowerCase()}`,
          '1',
          'VibeMachine agent',
          'agent@vibemachine.invalid',
          ':(exclude)ref',
        ],
      ]);
    });

    it('workshop chats use the per-turn auto-commit subject', async () => {
      const ex = make([], repos);
      runtime.script({ output: codexTurn });
      runtime.script({ hang: true, exec: () => 'VIBEM_AUTOCOMMIT none\n' });
      await ex.start(codexChat({ autocommit: true }));
      await until(() => exitReport() !== undefined, 2000);
      expect(runtime.execs[0]!.argv.slice(3, 6)).toEqual(['vibem-autocommit', '/w', 'Workshop chat turn']);
    });

    it('a stop while the turn runs commits leftovers in its own container first', async () => {
      const ex = make([], repos);
      runtime.script({ hang: true, exec: () => 'VIBEM_AUTOCOMMIT none\n' });
      await ex.start(codexChat());
      await until(() => reports.some((r) => r.type === 'run.status'));
      await ex.stop(RUN, 'stopped by owner');
      await until(() => exitReport() !== undefined, 2000);
      expect(exitReport()).toMatchObject({ outcome: 'stopped' });
      expect(runtime.started).toHaveLength(1);
      expect(runtime.execs).toHaveLength(1);
    });

    it('a failing helper is logged; the session still goes idle', async () => {
      const ex = make([], repos);
      runtime.script({ output: codexTurn });
      runtime.script({ hang: true, exec: () => 'VIBEM_AUTOCOMMIT error index.lock exists\n' });
      await ex.start(codexChat());
      await until(() => exitReport() !== undefined, 2000);
      expect(exitReport()).toMatchObject({ outcome: 'idle' });
    });
  });

  it('Codex: a failed turn still ends the session', async () => {
    const ex = make([]);
    runtime.script({ exitCode: 1, output: [JSON.stringify({ type: 'error', message: 'boom' })] });
    await ex.start(run({ provider: 'codex', model: 'gpt-6-luna', mode: 'chat', interactive: { idle_minutes: 5 } }));
    await until(() => exitReport() !== undefined, 2000);
    expect(exitReport()).toMatchObject({ outcome: 'failed' });
  });

  it('chats of products do not auto-commit', async () => {
    const ex = make([]);
    runtime.script({ hang: true, output: [result('hello')], echo: () => [] });
    await ex.start(claude({ interactive: { idle_minutes: 5 } }));
    await until(() => exitReport() !== undefined, 2000);
    expect(runtime.execs).toEqual([]);
  });

  it('one-shot runs refuse input and end after their last answer; their session dir is released', async () => {
    const released: string[] = [];
    const ex = make(released);
    runtime.script({ hang: true, echo: () => [] });
    await ex.start(claude());
    await until(() => reports.some((r) => r.type === 'run.status'));
    await expect(ex.input(RUN, 'x')).rejects.toThrow(/not an interactive session/);
    await ex.stop(RUN, 'done');
    await until(() => exitReport() !== undefined, 2000);
    expect(exitReport()).toMatchObject({ outcome: 'stopped' });
    expect(released).toEqual([RUN]);
  });
});

describe('work runs keep their session on a usage limit (VM-1677)', () => {
  const SID = '3f1c2a9e-0b7d-4c55-9e1a-6d2f8b4c7a10';
  const init = JSON.stringify({
    type: 'system',
    subtype: 'init',
    session_id: SID,
    model: 'claude-haiku-5-5',
    tools: [],
  });
  const limited = JSON.stringify({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    result: 'Claude AI usage limit reached|1795609800',
    session_id: SID,
  });
  const make = (released: string[]) => {
    const ex = new RunExecutor(
      executorOptions({
        workspace: {
          prepare: (input) =>
            Promise.resolve({
              sessionId: input.sessionId,
              dir: '/w',
              metaDir: join(tmp, 'sessions', input.sessionId, 'meta'),
              mounts: [],
              user: '1000:1000',
              repos: [],
              env: {},
            }),
          release: (_slug, id) => {
            released.push(id);
            return Promise.resolve();
          },
        },
      }),
    );
    ex.attach(channel);
    return ex;
  };
  const claude = (extra: Partial<RunStart> = {}) =>
    run({ provider: 'claude', model: 'claude-haiku-5-5', mode: 'dev', ...extra });

  it('keepOnLimit: only asked-for, limited, unstopped, non-interactive docker runs with a session that worked', () => {
    const keep = { limit_keep: { after_s: 300 } };
    const ok = { stopped: false, sessionId: SID, workedMs: 300_000, host: false };
    expect(keepOnLimit(keep, 'limited', ok)).toBe(true);
    expect(keepOnLimit({}, 'limited', ok)).toBe(false);
    expect(keepOnLimit(keep, 'failed', ok)).toBe(false);
    expect(keepOnLimit(keep, 'limited', { ...ok, stopped: true })).toBe(false);
    expect(keepOnLimit(keep, 'limited', { ...ok, host: true })).toBe(false);
    expect(keepOnLimit(keep, 'limited', { ...ok, sessionId: undefined })).toBe(false);
    expect(keepOnLimit({ ...keep, interactive: { idle_minutes: 5 } }, 'limited', ok)).toBe(false);
    // A quick end (VM-1655) is not kept; a resumed session that hits the limit again is.
    expect(keepOnLimit(keep, 'limited', { ...ok, workedMs: 299_000 })).toBe(false);
    expect(keepOnLimit({ ...keep, resume_session: SID }, 'limited', { ...ok, workedMs: 1_000 })).toBe(true);
  });

  it('a run that worked long enough reports limited with session_kept and keeps its session dir', async () => {
    const released: string[] = [];
    const ex = make(released);
    runtime.script({ output: [init, limited], exitCode: 1 });
    await ex.start(claude({ limit_keep: { after_s: 0 } }));
    await until(() => exitReport() !== undefined);
    expect(exitReport()).toMatchObject({ outcome: 'limited', session_kept: true });
    expect(released).toEqual([]);
    expect(ex.hasKeptSession(RUN)).toBe(true);
    // Without a node login the conversation lives in the kept session dir, so a resume finds it (vault accounts).
    expect(runtime.started[0]!.env.CLAUDE_CONFIG_DIR).toBe(join(tmp, 'sessions', RUN, 'claude-config'));
  });

  it('a quick limit, or a master that did not ask, ends the run and releases its workspace as before', async () => {
    const released: string[] = [];
    const ex = make(released);
    runtime.script({ output: [init, limited], exitCode: 1 });
    await ex.start(claude({ limit_keep: { after_s: 3600 } }));
    await until(() => exitReport() !== undefined);
    expect(exitReport()).toMatchObject({ outcome: 'limited' });
    expect(exitReport()!.session_kept).toBeUndefined();
    expect(released).toEqual([RUN]);
    expect(ex.hasKeptSession(RUN)).toBe(false);
  });

  it("a resume moved to another node login copies the session's files there before the CLI starts (SPEC §17.30)", async () => {
    const released: string[] = [];
    const ex = make(released);
    const oldDir = join(data.accountDir('acc-a'), 'claude', 'projects', '-w');
    mkdirSync(oldDir, { recursive: true });
    writeFileSync(join(oldDir, `${SID}.jsonl`), 'the conversation so far\n');
    writeFileSync(join(data.accountDir('acc-a'), 'claude', '.credentials.json'), '{}');
    mkdirSync(join(data.accountDir('acc-b'), 'claude'), { recursive: true });
    runtime.script({
      output: [
        init,
        JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: SID }),
      ],
      exitCode: 0,
    });
    await ex.start(
      claude({
        account: { id: 'acc-b', name: 'acc-b', node_login: true },
        resume_session: SID,
        resume_from_account: { id: 'acc-a', name: 'acc-a' },
        prompt: 'The usage limit reset; continue.',
        limit_keep: { after_s: 300 },
      }),
    );
    await until(() => exitReport() !== undefined);
    expect(exitReport()).toMatchObject({ outcome: 'succeeded' });
    const copied = join(data.accountDir('acc-b'), 'claude', 'projects', '-w', `${SID}.jsonl`);
    expect(readFileSync(copied, 'utf8')).toBe('the conversation so far\n');
    // Only the session moved: the old account's login stays where it is, and the CLI resumes with the new account.
    expect(existsSync(join(data.accountDir('acc-b'), 'claude', '.credentials.json'))).toBe(false);
    expect(runtime.started[0]!.argv.join(' ')).toContain(`--resume ${SID}`);
    expect(runtime.started[0]!.mounts).toEqual(
      expect.arrayContaining([expect.objectContaining({ source: data.accountDir('acc-b'), readonly: false })]),
    );
    expect((runtime.started[0]!.mounts ?? []).some((m) => m.source === data.accountDir('acc-a'))).toBe(false);
  });
});

describe('idle sessions survive a node restart (VM-288)', () => {
  const result = (text: string) =>
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: 'S1' });
  const sessions = () => join(tmp, 'sessions');
  const keptFile = () => join(tmp, 'run-state', 'kept', `${RUN}.json`);
  let released: string[];
  let reaped: string[];
  /** One node process: a workspace on real session dirs, reaping like WorkspaceManager.reapSessions. */
  function nodeProcess(rt: FakeRuntime, extra: Partial<RunExecutorOptions> = {}): RunExecutor {
    const ex = new RunExecutor({
      runtime: rt,
      workspace: {
        prepare: async (input) => {
          const dir = join(sessions(), input.sessionId);
          await mkdir(join(dir, 'meta'), { recursive: true });
          return {
            sessionId: input.sessionId,
            dir: join(dir, 'ws'),
            metaDir: join(dir, 'meta'),
            mounts: [],
            user: '1000:1000',
            repos: [],
            env: {},
          };
        },
        release: async (_slug, id) => {
          released.push(id);
          await rm(join(sessions(), id), { recursive: true, force: true });
        },
        reapSessions: async (keep) => {
          const gone: string[] = [];
          for (const id of await readdir(sessions()).catch(() => [] as string[])) {
            if (keep.has(id)) continue;
            await rm(join(sessions(), id), { recursive: true, force: true });
            gone.push(id);
          }
          reaped.push(...gone);
          return gone;
        },
      },
      dataDir: data,
      locks,
      adapters: { claude: new ClaudeCodeAdapter(), codex: new CodexAdapter() },
      image: 'vibemachine-run:dev',
      masterUrl: 'http://master:3100',
      nodeId: 'NODE1',
      runStateDir: join(tmp, 'run-state'),
      stopGraceMs: 10,
      inputQuietMs: 20,
      interactiveIdleMs: 60,
      ...extra,
    });
    ex.attach(channel);
    return ex;
  }
  const chat = (extra: Partial<RunStart> = {}) =>
    run({ provider: 'claude', model: 'claude-haiku-5-5', mode: 'chat', interactive: { idle_minutes: 5 }, ...extra });
  const configDir = () => join(sessions(), RUN, 'claude-config');
  /** A chat that answered and went idle in the first node process, which then stops. */
  async function idleChat(): Promise<void> {
    const before = new FakeRuntime();
    before.script({ hang: true, output: [result('hello')], echo: () => [] });
    const first = nodeProcess(before);
    await first.start(chat());
    await until(() => exitReport() !== undefined, 2000);
    expect(exitReport()).toMatchObject({ outcome: 'idle' });
    expect(before.started[0]!.env.CLAUDE_CONFIG_DIR).toBe(configDir());
    // The CLI wrote its conversation into the per-session config dir.
    writeFileSync(join(configDir(), 'conversation.jsonl'), '{"session":"S1"}\n');
    await first.drain();
    expect(existsSync(keptFile())).toBe(true);
    reports = [];
  }
  beforeEach(() => {
    released = [];
    reaped = [];
  });

  it('a restarted node keeps the idle session dir and config: the resume uses the same ones', async () => {
    await idleChat();
    // A stale session of a run that died long ago still goes.
    await mkdir(join(sessions(), '01M8A0000000000000000000L1'), { recursive: true });
    const after = new FakeRuntime();
    after.script({ hang: true, output: [result('again')], echo: () => [] });
    const second = nodeProcess(after);
    await second.reapOrphans();
    expect(reaped).toEqual(['01M8A0000000000000000000L1']);
    expect(readFileSync(join(configDir(), 'conversation.jsonl'), 'utf8')).toContain('S1');
    // Session shells work on it again (task 490).
    expect(second.hasKeptSession(RUN)).toBe(true);
    // The next message resumes the CLI's session with the same config dir.
    await second.start(chat({ resume_session: 'S1' }));
    await until(() => after.started.length === 1);
    expect(after.started[0]!.env.CLAUDE_CONFIG_DIR).toBe(configDir());
    expect(after.started[0]!.mounts).toEqual(
      expect.arrayContaining([{ source: configDir(), target: configDir(), readonly: false }]),
    );
    expect(after.started[0]!.argv).toEqual(expect.arrayContaining(['--resume', 'S1']));
    await until(() => exitReport() !== undefined, 2000);
    expect(exitReport()).toMatchObject({ outcome: 'idle' });
    expect(existsSync(keptFile())).toBe(true);
    // The master ends the idle run: the kept session goes, on disk too.
    await second.stop(RUN, 'stopped by owner');
    expect(released).toEqual([RUN]);
    expect(existsSync(keptFile())).toBe(false);
    expect(second.hasKeptSession(RUN)).toBe(false);
  });

  it('a resumed session that ends (not idle) drops its kept state', async () => {
    await idleChat();
    const after = new FakeRuntime();
    after.script({ exitCode: 1, output: [JSON.stringify({ type: 'error', message: 'boom' })] });
    const second = nodeProcess(after);
    await second.reapOrphans();
    await second.start(chat({ resume_session: 'S1' }));
    await until(() => exitReport() !== undefined, 2000);
    expect(exitReport()).not.toMatchObject({ outcome: 'idle' });
    expect(existsSync(keptFile())).toBe(false);
    expect(released).toEqual([RUN]);
    // The next start has nothing to keep.
    await nodeProcess(new FakeRuntime()).reapOrphans();
    expect(existsSync(join(sessions(), RUN))).toBe(false);
  });

  /** A chat whose node process dies in the middle of a turn: run state on disk, no exit, no kept state. */
  async function dyingChat(): Promise<void> {
    const before = new FakeRuntime();
    before.script({ hang: true });
    await nodeProcess(before, { interactiveIdleMs: 60_000 }).start(chat());
    await until(() => before.started.length === 1 && existsSync(runState()));
    writeFileSync(join(configDir(), 'conversation.jsonl'), '{"session":"S1"}\n');
    reports = [];
  }
  const runState = () => join(tmp, 'run-state', `${RUN}.json`);
  const idleRefusal = () =>
    Promise.reject(
      Object.assign(new Error(`run ${RUN} is idle; secrets are only delivered to active runs`), { code: 'forbidden' }),
    );
  /** The next node process with its first secrets request (the salvage's) answered by `salvage`. */
  function restarted(rt: FakeRuntime, salvage: () => Promise<Record<string, string>>): RunExecutor {
    rt.script({ hang: true, output: [result('again')], echo: () => [] });
    const next = nodeProcess(rt, { salvageRetryMs: [10] });
    let asked = 0;
    next.attach({ ...channel, requestSecrets: (id) => (++asked === 1 ? salvage() : channel.requestSecrets(id)) });
    return next;
  }
  async function resumes(next: RunExecutor, rt: FakeRuntime): Promise<void> {
    await next.start(chat({ resume_session: 'S1' }));
    await until(() => rt.started.length === 1);
    expect(rt.started[0]!.argv).toEqual(expect.arrayContaining(['--resume', 'S1']));
    expect(readFileSync(join(configDir(), 'conversation.jsonl'), 'utf8')).toContain('S1');
    expect(existsSync(join(sessions(), RUN, 'meta'))).toBe(true);
    await until(() => exitReport() !== undefined, 2000);
    expect(exitReport()).toMatchObject({ outcome: 'idle' });
    expect(released).toEqual([]);
  }

  it('a session that died mid-turn and is idle on the master is kept, not salvaged away (VM-2220)', async () => {
    await dyingChat();
    const rt = new FakeRuntime();
    const next = restarted(rt, idleRefusal);
    await next.reapOrphans();
    await until(() => next.hasKeptSession(RUN) && !existsSync(runState()));
    expect(existsSync(keptFile())).toBe(true);
    expect(rt.started).toEqual([]);
    await resumes(next, rt);
  });

  it('a session the master is already resuming (whole env instead of salvage credentials) is kept (VM-2220)', async () => {
    await dyingChat();
    const rt = new FakeRuntime();
    const next = restarted(rt, () => Promise.resolve({ VIBEM_TOKEN: 'resumed-token' })); // secret-scan: allow (fake)
    await next.reapOrphans();
    await until(() => next.hasKeptSession(RUN) && !existsSync(runState()));
    await resumes(next, rt);
  });

  it('a resume while the salvage waits for the master takes the session dir over (VM-2220)', async () => {
    await dyingChat();
    const rt = new FakeRuntime();
    let refuse!: (err: Error) => void;
    const next = restarted(rt, () => new Promise((_, reject) => (refuse = reject)));
    await next.reapOrphans();
    await until(() => refuse !== undefined);
    const resumed = resumes(next, rt);
    // The late answer to the salvage would have removed the dir under the resumed session.
    refuse(Object.assign(new Error(`run ${RUN} is stopped`), { code: 'forbidden' }));
    await resumed;
  });

  it('kept sessions past their time to live and unreadable ones are reaped', async () => {
    await idleChat();
    mkdirSync(join(tmp, 'run-state', 'kept'), { recursive: true });
    const broken = '01M8A0000000000000000000B1';
    writeFileSync(join(tmp, 'run-state', 'kept', `${broken}.json`), '{oops');
    await mkdir(join(sessions(), broken), { recursive: true });
    const later = nodeProcess(new FakeRuntime(), { now: () => Date.now() + 15 * 24 * 3600_000 });
    await later.reapOrphans();
    expect(reaped.sort()).toEqual([broken, RUN].sort());
    expect(later.hasKeptSession(RUN)).toBe(false);
    expect(existsSync(keptFile())).toBe(false);
    expect(existsSync(join(tmp, 'run-state', 'kept', `${broken}.json`))).toBe(false);
  });
});

describe('RunExecutor docker-in-run (task 97)', () => {
  it('a run with docker_in_run gets its proxy socket (its directory too, VM-1661); it is gone when the run ends', async () => {
    const make = (dockerInRun?: { daemonSocket: string }) =>
      new RunExecutor({
        ...(executor as unknown as { opts: RunExecutorOptions }).opts,
        workspace: {
          prepare: (input) =>
            Promise.resolve({
              sessionId: input.sessionId,
              dir: join(tmp, 'sessions', input.sessionId, 'ws'),
              metaDir: join(tmp, 'sessions', input.sessionId, 'meta'),
              mounts: [],
              user: '1000:1000',
              repos: [],
              env: {},
            }),
        },
        ...(dockerInRun ? { dockerInRun } : {}),
      });
    const ex = make({ daemonSocket: join(tmp, 'no-daemon.sock') });
    ex.attach(channel);
    runtime.script({ output: codexFixture('recorded-tool-call'), hang: true });
    await ex.start(run({ docker_in_run: { mem_limit_mb: 512 } }));
    await until(() => runtime.started.length === 1);
    const socket = join(tmp, 'sessions', RUN, 'docker', 'docker.sock');
    const spec = runtime.started[0]!;
    expect(spec.mounts).toContainEqual({ source: socket, target: '/var/run/docker.sock', readonly: false });
    // The directory survives a node restart: a re-adopting node's proxy listens there again (VM-1661).
    expect(spec.mounts).toContainEqual({
      source: join(tmp, 'sessions', RUN, 'docker'),
      target: '/run/vibem-docker',
      readonly: false,
    });
    expect(spec.env).toMatchObject({
      DOCKER_HOST: 'unix:///run/vibem-docker/docker.sock',
      DOCKER_BUILDKIT: '0',
      // The siblings' budget for scripts/it-services.mjs (VM-860).
      VIBEM_DOCKER_MEM_MB: '512',
      VIBEM_DOCKER_MAX_PIDS: '1024',
    });
    expect(existsSync(socket)).toBe(true);
    await ex.stop(RUN, 'test over');
    await until(() => exitReport() !== undefined);
    expect(existsSync(socket)).toBe(false);
    // Without the option (or for runs without docker_in_run) no socket is offered.
    reports.length = 0;
    const plain = make();
    plain.attach(channel);
    runtime.script({ output: codexFixture('recorded-tool-call') });
    await plain.start(run({ docker_in_run: { mem_limit_mb: 512 } }));
    await until(() => exitReport() !== undefined);
    expect(runtime.started[1]!.mounts?.some((m) => m.target === '/var/run/docker.sock')).toBe(false);
    expect(runtime.started[1]!.env.DOCKER_HOST).toBeUndefined();
  });

  it('a session dir too deep for a unix socket uses <data dir>/sock/<run>/docker.sock instead of skipping (VM-109)', () => {
    const runId = '01M8Q5W7YTDX8S36AZC951VYXJ';
    const deep = `/home/vibem/.local/share/vibemachine/node-prod/workspaces/vibe-machine/sessions/${runId}/docker/docker.sock`;
    expect(Buffer.byteLength(deep)).toBeGreaterThan(107);
    const sockDir = '/home/vibem/.local/share/vibemachine/node-prod/sock';
    expect(runDockerSocketPath(deep, sockDir, runId, true)).toBe(`${sockDir}/${runId}/docker.sock`);
    // A pipeline step's deploy socket keeps the flat name.
    expect(runDockerSocketPath(deep, sockDir, runId)).toBe(`${sockDir}/${runId}.sock`);
    // A short session dir keeps its own socket; nothing fits → undefined (logged and skipped by the executor).
    expect(runDockerSocketPath('/data/sessions/x/docker.sock', sockDir, runId)).toBe('/data/sessions/x/docker.sock');
    expect(runDockerSocketPath(deep, undefined, runId)).toBeUndefined();
    expect(runDockerSocketPath(deep, `/${'x'.repeat(100)}`, runId)).toBeUndefined();
  });
});

describe('RunExecutor post-run git (task 269)', () => {
  it('clones with the session git credentials, lists commits, pushes changed repos after exit, releases the session', async () => {
    const calls: string[] = [];
    const repo = (name: string, role: 'workspace' | 'code' | 'reference', readonly = false) => ({
      name,
      role,
      remote: `http://git.example/${name}.git`,
      path: role === 'workspace' ? '.' : name,
      default_branch: 'main',
      merge_to: 'main',
      readonly,
      push_allow: [],
      push_deny: [],
    });
    const repos = [repo('workspace', 'workspace'), repo('lib', 'code'), repo('docs', 'reference', true)];
    const gen = { ...repo('gen', 'code'), remote: 'https://github.com/o/gen.git' };
    repos.push(gen);
    let prepareCreds: unknown;
    let prepareRemote: unknown;
    let prepareSsh: unknown;
    const ex = new RunExecutor({
      runtime,
      workspace: {
        prepare: (input) => {
          prepareCreds = input.credentials;
          prepareRemote = input.remoteCredentials;
          prepareSsh = input.ssh;
          return Promise.resolve({
            sessionId: input.sessionId,
            dir: '/w',
            metaDir: '/m',
            mounts: [],
            user: '1000:1000',
            repos: input.repos.map((r) => ({
              name: r.name,
              role: r.role,
              dir: `/w/${r.path}`,
              branch: r.role === 'reference' ? null : input.branch,
              base: 'a'.repeat(40),
              readonly: r.readonly,
              pushAllowed: false,
            })),
            env: {},
          });
        },
        commits: (_slug, _id, r) => {
          calls.push(`commits ${r.name}`);
          return Promise.resolve(
            r.name === 'workspace' || r.name === 'gen' ? [{ sha: 'b'.repeat(40), message: 'add README' }] : [],
          );
        },
        push: (_slug, _id, r, branch, creds) => {
          calls.push(`push ${r.name} ${branch} ${creds?.username ?? 'anon'}${creds ? `:${creds.token}` : ''}`);
          return Promise.resolve();
        },
        release: (_slug, id) => {
          calls.push(`release ${id}`);
          return Promise.resolve();
        },
      },
      dataDir: data,
      locks,
      adapters: { codex: new CodexAdapter() },
      image: 'img',
      masterUrl: 'http://m',
    });
    ex.attach({
      ...channel,
      requestSecrets: () =>
        Promise.resolve({
          VIBEM_GIT_USER: 'vibem-alpha',
          VIBEM_GIT_TOKEN: 'gt-read',
          VIBEM_GIT_PUSH_TOKEN: 'gt-1',
          VIBEM_GIT_ORIGIN: 'http://git.example',
          VIBEM_GIT_REMOTE_CREDS: JSON.stringify([
            { repo: 'gen', remote: 'https://github.com/o/gen.git', username: 'bot', password: 'gen-pw' },
            { repo: 'bad', remote: 'git@host:x.git', username: 'u', password: 'p' },
          ]),
          // The node's own git proxy token for SSH repos (VM-963; the deploy key stays on the master).
          VIBEM_GIT_NODE_PROXY_TOKEN: 'vgn_node-secret',
          VIBEM_GIT_NODE_PROXY: '/git-proxy',
        }),
    });
    runtime.script({ output: [], exitCode: 0 });
    await ex.start(run({ repos }));
    await until(() => exitReport() !== undefined);
    // The node clones and pushes with the push token; the container only sees the read-only one (task 238).
    expect(prepareCreds).toEqual({ username: 'vibem-alpha', token: 'gt-1', origin: 'http://git.example' });
    const { env, secretEnv = {} } = runtime.started.at(-1)!;
    expect(secretEnv.VIBEM_GIT_TOKEN).toBe('gt-read');
    expect(env.VIBEM_GIT_TOKEN).toBeUndefined();
    expect(secretEnv.VIBEM_GIT_PUSH_TOKEN).toBeUndefined();
    expect([...Object.values(env), ...Object.values(secretEnv)]).not.toContain('gt-1');
    // Generic remotes (task 332): their credential is the node's only, per repo, never in the container.
    expect(prepareRemote).toEqual({ gen: { username: 'bot', token: 'gen-pw', origin: 'https://github.com' } });
    expect(JSON.stringify({ env, secretEnv })).not.toContain('gen-pw');
    // SSH repos through the master's git proxy with the node token (VM-963): node-only too.
    expect(prepareSsh).toEqual({ url: 'http://m/git-proxy', token: 'vgn_node-secret' });
    expect(JSON.stringify({ env, secretEnv })).not.toContain('vgn_node-secret');
    expect(secretEnv.VIBEM_GIT_NODE_PROXY).toBeUndefined();
    expect(calls).toEqual([
      'commits workspace',
      `push workspace vibem/run-${RUN} vibem-alpha:gt-1`,
      'commits lib',
      'commits gen',
      `push gen vibem/run-${RUN} bot:gen-pw`,
      `release ${RUN}`,
    ]);
    expect(exitReport()).toMatchObject({
      outcome: 'succeeded',
      branches: { workspace: `vibem/run-${RUN}`, gen: `vibem/run-${RUN}` },
      commits: [
        { repo: 'workspace', sha: 'b'.repeat(40), message: 'add README' },
        { repo: 'gen', sha: 'b'.repeat(40), message: 'add README' },
      ],
    });
    expect(exitReport()?.git_errors).toBeUndefined();
  });
});

describe('RunExecutor provider CLI on first use (task 259)', () => {
  const withEnsure = (
    ensureProvider: (p: string) => Promise<string | null>,
    ensureCurrent?: (name: string) => Promise<string | null>,
    ensureMcp?: RunExecutorOptions['ensureMcp'],
  ) => {
    const ex = new RunExecutor({
      runtime,
      workspace: {
        prepare: (input) =>
          Promise.resolve({
            sessionId: input.sessionId,
            dir: '/w',
            metaDir: '/m',
            mounts: [],
            user: '1000:1000',
            repos: [],
            env: {},
          }),
      },
      dataDir: data,
      locks,
      adapters: { codex: new CodexAdapter() },
      image: 'img',
      masterUrl: 'http://m',
      ensureProvider,
      ...(ensureCurrent ? { ensureCurrent } : {}),
      ...(ensureMcp ? { ensureMcp } : {}),
    });
    ex.attach(channel);
    return ex;
  };

  it('installs the MCP servers of the run (task 257) and puts their pinned version on the session PATH', async () => {
    await mkdir(join(await data.toolVersionDir('mcp-context7', '4.8.0'), 'bin'), { recursive: true });
    const asked: string[] = [];
    runtime.script({ output: [], exitCode: 0 });
    const server = {
      name: 'context7',
      command: 'context7-mcp',
      install: { kind: 'npx', package: '@upstash/context7-mcp', version: '4.8.0' },
    };
    await withEnsure(
      () => Promise.resolve(null),
      undefined,
      (s) => (asked.push(s.name), Promise.resolve({ tool: 'mcp-context7', version: '4.8.0', installed: true })),
    ).start(run({ mcp_installs: [server] }));
    await until(() => exitReport() !== undefined);
    expect(asked).toEqual(['context7']);
    expect(runtime.started[0]!.env.PATH).toContain('/vibem/tools/mcp-context7/4.8.0/bin');

    reports.length = 0;
    await withEnsure(
      () => Promise.resolve(null),
      undefined,
      () => Promise.reject(new Error('installing @upstash/context7-mcp@4.8.0 failed: exit 1')),
    ).start(run({ mcp_installs: [server] }));
    await until(() => exitReport() !== undefined);
    expect(exitReport()).toMatchObject({
      outcome: 'failed',
      reason: 'installing MCP context7 failed: installing @upstash/context7-mcp@4.8.0 failed: exit 1',
      tool_failure: { tool: 'mcp-context7' },
    });
    expect(runtime.started).toHaveLength(1);
  });

  it('installs the tools the run needs (playwright, task 288); pinned ones and the provider are skipped', async () => {
    const asked: string[] = [];
    runtime.script({ output: [], exitCode: 0 });
    const ex = withEnsure(
      () => Promise.resolve(null),
      (t) => (asked.push(t), Promise.resolve(t === 'playwright' ? '1.65.1' : null)),
    );
    await ex.start(run({ needs: ['codex', 'playwright', 'chrome-devtools-mcp'] }));
    await until(() => exitReport() !== undefined);
    expect(asked).toEqual(['playwright', 'chrome-devtools-mcp']);
    expect(runtime.started).toHaveLength(1);

    reports.length = 0;
    await withEnsure(
      () => Promise.resolve(null),
      () => Promise.reject(new Error('installing playwright@1.65.1 failed: exit 1')),
    ).start(run({ needs: ['playwright'] }));
    await until(() => exitReport() !== undefined);
    expect(exitReport()).toMatchObject({
      outcome: 'failed',
      reason: 'installing playwright failed: installing playwright@1.65.1 failed: exit 1',
      tool_failure: { tool: 'playwright' },
    });
    expect(runtime.started).toHaveLength(1);

    // A node without the capability fails such a run readably.
    reports.length = 0;
    await withEnsure(() => Promise.resolve(null)).start(run({ needs: ['playwright'] }));
    await until(() => exitReport() !== undefined);
    expect(exitReport()?.reason).toBe('installing playwright failed: this node cannot install tools');
  });

  it('installs the provider before the session; a failed install fails the run with tool_failure, no container', async () => {
    const asked: string[] = [];
    runtime.script({ output: [], exitCode: 0 });
    await withEnsure((p) => (asked.push(p), Promise.resolve('0.172.0'))).start(run());
    await until(() => exitReport() !== undefined);
    expect(asked).toEqual(['codex']);
    expect(runtime.started).toHaveLength(1);
    expect(exitReport()?.tool_failure).toBeUndefined();

    reports.length = 0;
    await withEnsure(() => Promise.reject(new Error('installing @openai/codex@0.172.0 failed: npm ERR! 404'))).start(
      run(),
    );
    await until(() => exitReport() !== undefined);
    expect(exitReport()).toMatchObject({
      outcome: 'failed',
      reason: 'installing codex failed: installing @openai/codex@0.172.0 failed: npm ERR! 404',
      tool_failure: { tool: 'codex', error: 'installing @openai/codex@0.172.0 failed: npm ERR! 404' },
    });
    expect(runtime.started).toHaveLength(1);

    // A project pin of the provider is installed by the pin step instead.
    reports.length = 0;
    asked.length = 0;
    await withEnsure((p) => (asked.push(p), Promise.resolve(null))).start(run({ tools: { codex: '0.150.0' } }));
    await until(() => exitReport() !== undefined);
    expect(asked).toEqual([]);
  });
});

describe('RunExecutor.reapOrphans (task 269)', () => {
  it('asks the runtime to remove run containers without a live session here', async () => {
    const seen: string[][] = [];
    const reaping = Object.assign(new FakeRuntime(), {
      reapOrphans: (active: ReadonlySet<string>, nodeId?: string) => {
        seen.push([...active, `node=${nodeId}`]);
        return Promise.resolve([{ runId: '01M8A0000000000000000000ZZ' }]);
      },
    });
    const ex = new RunExecutor({
      runtime: reaping,
      workspace: {
        prepare: () => Promise.reject(new Error('unused')),
        reapSessions: (active) => {
          seen.push(['sessions', ...active]);
          return Promise.resolve(['LOST']);
        },
        removeLegacyMirrors: () => {
          seen.push(['mirrors']);
          return Promise.resolve(['/w/p/mirrors']);
        },
      },
      dataDir: data,
      locks,
      adapters: {},
      image: 'img',
      masterUrl: 'http://m',
      nodeId: 'NODE1',
    });
    expect(await ex.reapOrphans()).toEqual(['01M8A0000000000000000000ZZ']);
    // Leftover session dirs go too (task 274), then the old repo mirrors no session borrows from (VM-955);
    // containers scoped to this node (task 232).
    expect(seen).toEqual([['node=NODE1'], ['sessions'], ['mirrors']]);
    // A runtime without the capability is left alone.
    expect(await executor.reapOrphans()).toEqual([]);
  });
});

describe('workspace terminals left by a dead node process (task 498)', () => {
  const TERM = '01M8T0000000000000000000SV';
  const branch = `vibem/term-${TERM.toLowerCase()}`;
  const repo = {
    name: 'workspace',
    role: 'workspace' as const,
    remote: 'http://git/workspace.git',
    path: '.',
    default_branch: 'main',
    merge_to: 'main',
    readonly: false,
    push_allow: ['origin'],
    push_deny: [],
  };

  function executorWith(rt: FakeRuntime, order: string[], extra: Partial<RunExecutorOptions> = {}) {
    return new RunExecutor({
      runtime: rt,
      workspace: {
        prepare: (input) =>
          Promise.resolve({
            sessionId: input.sessionId,
            dir: '/w',
            metaDir: '/m',
            mounts: [{ source: '/host/w', target: '/w', readonly: false }],
            user: '1000:1000',
            env: { GIT_CONFIG_GLOBAL: '/m/gitconfig' },
            repos: [
              {
                name: 'workspace',
                role: 'workspace',
                dir: '/w',
                branch,
                base: 'b0',
                readonly: false,
                pushAllowed: true,
              },
            ],
          } as PreparedWorkspace),
        commits: () => {
          order.push('commits');
          return Promise.resolve([{ sha: 'c1', message: 'WIP from terminal' }]);
        },
        push: (_slug, _id, _r, _b, creds) => {
          order.push(`push ${creds?.token ?? 'none'}`);
          return Promise.resolve();
        },
        release: (_slug, id) => {
          order.push(`release ${id}`);
          return Promise.resolve();
        },
        reapSessions: (active) => {
          order.push(`keep ${[...active].join(',')}`);
          return Promise.resolve([]);
        },
      },
      dataDir: data,
      locks,
      adapters: {},
      image: 'img',
      masterUrl: 'http://m',
      nodeId: 'NODE1',
      terminalStateDir: join(tmp, 'terminals'),
      salvageRetryMs: [10],
      ...extra,
    });
  }
  const spec = () => ({
    id: TERM,
    project_id: PROJECT,
    project_slug: 'alpha',
    branch,
    repos: [repo] as never,
    memory_mb: 1024,
  });
  const stateFile = () => join(tmp, 'terminals', `${TERM}.json`);

  it('commits the leftovers in a network-less container, pushes once the master answers, reports the end', async () => {
    const order: string[] = [];
    const before = new FakeRuntime();
    before.script({ hang: true });
    const dead = executorWith(before, order);
    dead.attach(channel);
    await dead.workspaceShell(spec());
    // Bookkeeping on disk, without secrets.
    expect(existsSync(stateFile())).toBe(true);
    expect(readFileSync(stateFile(), 'utf8')).not.toContain('sk-ant-oat01-x');
    // The node process dies (no close). The next one starts:
    const rt = new FakeRuntime();
    rt.script({
      hang: true,
      exec: (argv) => {
        order.push(`exec ${argv[4]}`);
        return 'VIBEM_AUTOCOMMIT abc123\n';
      },
    });
    let asked = 0;
    const next = executorWith(rt, order);
    next.attach({
      ...channel,
      requestSecrets: (id) => {
        asked++;
        order.push(`secrets ${id}`);
        // The master is not reachable yet at the first try.
        if (asked === 1) return Promise.reject(Object.assign(new Error('not connected'), { code: 'disconnected' }));
        return Promise.resolve({
          VIBEM_GIT_TOKEN: 'read',
          VIBEM_GIT_PUSH_TOKEN: 'fresh-push',
          VIBEM_GIT_USER: 'u',
          VIBEM_GIT_ORIGIN: 'http://git',
        });
      },
    });
    const ended: unknown[] = [];
    next.onTerminalSalvaged((e) => ended.push(e));
    await next.reapOrphans();
    await until(() => ended.length > 0);
    expect(order[0]).toBe(`keep ${TERM}`);
    const started = rt.started[0]!;
    expect(started).toMatchObject({ runId: TERM, network: 'none', cwd: '/w', user: '1000:1000' });
    expect(started.labels?.['vibem.kind']).toBe('terminal');
    expect(started.mounts).toEqual([{ source: '/host/w', target: '/w', readonly: false }]);
    expect(order.slice(1)).toEqual([
      'exec /w',
      `secrets ${TERM}`,
      `secrets ${TERM}`,
      'commits',
      expect.stringMatching(/^push /),
      `release ${TERM}`,
    ]);
    expect(ended).toEqual([
      { id: TERM, project_id: PROJECT, pushed: [{ repo: 'workspace', branch, commits: 1 }], errors: [] },
    ]);
    expect(existsSync(stateFile())).toBe(false);
    expect((await rt.list()).find((i) => i.runId === TERM)?.state).toBe('exited');
  });

  it('a master that does not know the terminal: no push, the checkout stays, the reason is reported (VM-2482)', async () => {
    const order: string[] = [];
    const before = new FakeRuntime();
    before.script({ hang: true });
    const dead = executorWith(before, order);
    dead.attach(channel);
    await dead.workspaceShell(spec());
    const rt = new FakeRuntime();
    rt.script({ hang: true, exec: () => 'VIBEM_AUTOCOMMIT none\n' });
    const next = executorWith(rt, order);
    next.attach({
      ...channel,
      requestSecrets: () =>
        Promise.reject(Object.assign(new Error('run is not assigned to this node'), { code: 'not_found' })),
    });
    const ended: { kept?: boolean; errors: string[] }[] = [];
    next.onTerminalSalvaged((e) => ended.push(e));
    await next.reapOrphans();
    await until(() => ended.length > 0);
    expect(order.some((o) => o.startsWith('push'))).toBe(false);
    expect(order).not.toContain(`release ${TERM}`);
    expect(ended[0]).toMatchObject({ kept: true, errors: [expect.stringContaining('not assigned')] });
    expect(existsSync(stateFile())).toBe(true);
  });

  it.each(['commit', 'push'])(
    'a failed %s keeps the checkout and reports it as kept; the next start saves it, or 7 days later gives up (VM-2274)',
    async (fails) => {
      const order: string[] = [];
      const before = new FakeRuntime();
      before.script({ hang: true });
      const dead = executorWith(before, order);
      dead.attach(channel);
      await dead.workspaceShell(spec());
      let clock = Date.parse('2026-12-22T12:00:00.000Z');
      const salvageOnce = async (ok: boolean) => {
        order.length = 0;
        const rt = new FakeRuntime();
        const bad = !ok && fails === 'commit';
        rt.script({ hang: true, exec: () => `VIBEM_AUTOCOMMIT ${bad ? 'error index.lock exists' : 'abc123'}\n` });
        const next = executorWith(rt, order, { now: () => clock });
        if (!ok && fails === 'push')
          (next as unknown as { opts: RunExecutorOptions }).opts.workspace.push = () =>
            Promise.reject(new Error('connection refused'));
        next.attach({ ...channel, requestSecrets: () => Promise.resolve({ VIBEM_GIT_PUSH_TOKEN: 'p' }) });
        const ended: { kept?: boolean; errors: string[] }[] = [];
        next.onTerminalSalvaged((e) => ended.push(e));
        await next.reapOrphans();
        await until(() => ended.length > 0);
        return ended[0]!;
      };
      const first = await salvageOnce(false);
      expect(first).toMatchObject({ kept: true, errors: [expect.stringMatching(/index\.lock|connection refused/)] });
      expect(order).not.toContain(`release ${TERM}`);
      const kept = readFileSync(stateFile(), 'utf8');
      const saved = await salvageOnce(true);
      expect(saved).toMatchObject({ errors: [] });
      expect(saved.kept).toBeUndefined();
      expect(order).toContain(`release ${TERM}`);
      expect(existsSync(stateFile())).toBe(false);
      // Still failing more than 7 days after the first failure: it ends with its errors.
      writeFileSync(stateFile(), kept);
      clock += 7 * 86_400_000 + 1000;
      const last = await salvageOnce(false);
      expect(last.kept).toBeUndefined();
      expect(last.errors).toHaveLength(1);
      expect(order).toContain(`release ${TERM}`);
    },
  );

  it('a close whose commit or push fails keeps the checkout; the retry saves it without a restart (VM-2300)', async () => {
    const order: string[] = [];
    const rt = new FakeRuntime();
    rt.script({ hang: true, exec: () => 'VIBEM_AUTOCOMMIT error disk full\n' });
    const ex = executorWith(rt, order, { keptTerminalRetryMs: [10, 10] });
    const workspace = (ex as unknown as { opts: RunExecutorOptions }).opts.workspace;
    const push = workspace.push!;
    workspace.push = () => Promise.reject(new Error('connection refused'));
    ex.attach({ ...channel, requestSecrets: () => Promise.resolve({ VIBEM_GIT_PUSH_TOKEN: 'p' }) });
    const ended: { kept?: boolean; errors: string[] }[] = [];
    ex.onTerminalSalvaged((e) => ended.push(e));
    const shell = await ex.workspaceShell(spec());
    const end = await shell.close();
    expect(end).toMatchObject({
      kept: true,
      errors: ['auto-commit: workspace: disk full', 'workspace: connection refused'],
    });
    expect(existsSync(stateFile())).toBe(true);
    expect(order).not.toContain(`release ${TERM}`);
    // The first container is stopped; the retry uses its own.
    expect((await rt.list()).find((i) => i.runId === TERM)?.state).toBe('exited');
    rt.script({ hang: true, exec: () => 'VIBEM_AUTOCOMMIT abc123\n' });
    workspace.push = push;
    await until(() => ended.some((e) => !e.kept));
    expect(ended.at(-1)!.errors).toEqual([]);
    expect(order).toContain(`release ${TERM}`);
    expect(existsSync(stateFile())).toBe(false);
  });

  it('a closed terminal leaves no bookkeeping behind', async () => {
    const order: string[] = [];
    const rt = new FakeRuntime();
    rt.script({ hang: true, exec: () => 'VIBEM_AUTOCOMMIT none\n' });
    const ex = executorWith(rt, order);
    ex.attach(channel);
    const shell = await ex.workspaceShell(spec());
    await shell.close();
    expect(existsSync(stateFile())).toBe(false);
  });
});

describe('RunExecutor account dir by name (task 270)', () => {
  it('mounts accounts/<name>/ when the login dir is named by the account name, else accounts/<id>/', async () => {
    await data.providerDir('codex-pi', 'codex');
    runtime.script({ output: [], exitCode: 0 });
    await executor.start(run({ account: { id: '01M8A0000000000000000000AC', name: 'codex-pi', node_login: true } }));
    await until(() => exitReport() !== undefined);
    const mount = runtime.started[0]!.mounts!.find((m) => m.target === '/vibem/account');
    expect(mount?.source).toBe(data.accountDir('codex-pi'));
  });
});

describe('imageCliVersion (task 156)', () => {
  it('reads the provider CLI from the run image label', () => {
    const labels = { 'io.vibemachine.versions': 'claude-code=2.1.332 codex=0.172.0 playwright=1.65.1' };
    expect(imageCliVersion(labels, 'claude')).toBe('2.1.332');
    expect(imageCliVersion(labels, 'codex')).toBe('0.172.0');
    expect(imageCliVersion(labels, 'other')).toBeNull();
    expect(imageCliVersion({}, 'claude')).toBeNull();
  });
});

describe('splitSecretEnv (task 252)', () => {
  it('keeps secrets out of env with the old layering: below < secrets < above', async () => {
    const { splitSecretEnv } = await import('./runs.js');
    expect(splitSecretEnv({ A: 'env', S: 'below' }, { S: 'secret', T: 'token' }, { T: 'cli', B: 'net' })).toEqual({
      env: { A: 'env', T: 'cli', B: 'net' },
      secretEnv: { S: 'secret' },
    });
    expect(splitSecretEnv({ A: '1' }, {}, {})).toEqual({ env: { A: '1' } });
  });
});

describe('automation scripts (task 356)', () => {
  const SCRIPT = '01M8A0000000000000000000S1';
  const spec = (extra: Record<string, unknown> = {}) => ({
    id: SCRIPT,
    project_id: PROJECT,
    project_slug: 'alpha',
    command: 'scripts/deploy.sh --fast',
    branch: `vibem/script-${SCRIPT}`,
    timeout_s: 60,
    resources: { mem_limit_mb: 512, cpus: 1, pids: 256 },
    repos: [],
    ...extra,
  });

  it('checks the repos out, runs sh -c in the run image as a job container and returns the exit and output', async () => {
    runtime.script({ output: ['building…', 'deployed'], exitCode: 0 });
    const res = await executor.script(spec());
    expect(secretsAsked).toEqual([SCRIPT]);
    expect(prepared[0]).toMatchObject({ projectSlug: 'alpha', sessionId: SCRIPT, branch: `vibem/script-${SCRIPT}` });
    const started = runtime.started[0]!;
    expect(started.argv).toEqual(['sh', '-c', 'scripts/deploy.sh --fast']);
    expect(started.image).toBe('vibemachine-run:dev');
    expect(started.cwd).toBe(`/work/${SCRIPT}`);
    expect(started.user).toBe('1000:1000');
    expect(started.limits).toEqual({ memoryMb: 512, cpus: 1, pids: 256 });
    expect(started.labels).toMatchObject({
      'vibem.managed': 'true',
      'vibem.kind': 'job',
      'vibem.created_by': 'automation',
      'vibem.job': SCRIPT,
      'vibem.node': 'NODE1',
    });
    // The project's secrets travel apart from Env; no run token is minted for scripts by the node.
    expect(started.env).toMatchObject({ GIT_CONFIG_GLOBAL: '/meta/gitconfig', VIBEM_SCRIPT_ID: SCRIPT });
    expect(JSON.stringify(started.env)).not.toContain('vbm_run_token');
    expect(res).toMatchObject({ exit_code: 0, output: 'building…\ndeployed', truncated: false, timed_out: false });
  });

  it('a deployment learns the registry image prefix, never the registry credential (VM-208)', async () => {
    extraSecrets = {
      VIBEM_REGISTRY_AUTH: JSON.stringify({
        registry: 'registry.example.com',
        prefix: 'registry.example.com/team/alpha-',
        base_image: 'registry.example.com/team/vibemachine-run:0.9.0',
        username: 'ci',
        password: 'reg-s3cret',
      }),
    };
    try {
      runtime.script({ output: ['ok'], exitCode: 0 });
      await executor.script(spec());
      const started = runtime.started[0]!;
      expect(started.env).toMatchObject({
        VIBEM_REGISTRY: 'registry.example.com',
        VIBEM_IMAGE_PREFIX: 'registry.example.com/team/alpha-',
      });
      expect(JSON.stringify({ env: started.env, secrets: started.secretEnv })).not.toContain('reg-s3cret');
      expect(started.secretEnv?.VIBEM_REGISTRY_AUTH).toBeUndefined();
    } finally {
      extraSecrets = {};
    }
    // Without registry access nothing is added.
    runtime.script({ output: ['ok'], exitCode: 0 });
    await executor.script(spec());
    expect(runtime.started[1]!.env?.VIBEM_IMAGE_PREFIX).toBeUndefined();
  });

  it('a deployment source (VM-255): the checkout reaches the workspace; what it could not honour leads the output', async () => {
    runtime.script({ output: ['deployed'], exitCode: 0 });
    wsWarnings = ['code: no tag v1; it starts at main'];
    const res = await executor.script(spec({ checkout: { tag: 'v1' } }));
    expect(prepared[0]).toMatchObject({ start: { tag: 'v1' } });
    expect(res.output).toBe('vibem: code: no tag v1; it starts at main\ndeployed');
    runtime.script({ output: ['ok'], exitCode: 0 });
    wsWarnings = undefined;
    await executor.script(spec());
    expect(prepared[1]).not.toHaveProperty('start');
  });

  it('tools (protocol 40, VM-849): the project tools are mounted without any Docker socket; not without it', async () => {
    runtime.script({ output: [], exitCode: 0 });
    await executor.script(spec({ tools: true }));
    const withTools = runtime.started.at(-1)!;
    expect((withTools.mounts ?? []).map((m) => m.target)).toEqual(expect.arrayContaining(['/vibem/tools']));
    expect((withTools.mounts ?? []).some((m) => m.target === '/var/run/docker.sock')).toBe(false);
    expect(withTools.env).toMatchObject({ VIBEM_SCRIPT_ID: SCRIPT });
    runtime.script({ output: [], exitCode: 0 });
    await executor.script(spec());
    expect((runtime.started.at(-1)!.mounts ?? []).map((m) => m.target)).not.toContain('/vibem/tools');
  });

  it('a shared workspace (protocol 42, VM-1152): one checkout for the scripts of a key, removed by script.release', async () => {
    const released: string[] = [];
    const opts = (executor as unknown as { opts: RunExecutorOptions }).opts;
    const ex = new RunExecutor({
      ...opts,
      workspace: {
        ...opts.workspace,
        release: (_slug, id) => {
          released.push(id);
          return Promise.resolve();
        },
      },
    });
    ex.attach(channel);
    const KEY = 'pipe-run1-abc';
    runtime.script({ output: ['built'], exitCode: 0 });
    await ex.script(spec({ workspace_key: KEY, checkout: { tag: 'v1' } }));
    runtime.script({ output: ['deployed'], exitCode: 0 });
    const second = await ex.script(
      spec({ id: '01M8A0000000000000000000S2', workspace_key: KEY, checkout: { tag: 'v2' } }),
    );
    expect(second.exit_code).toBe(0);
    // Checked out once, in the key's directory; both containers ran there; nothing released yet.
    expect(prepared).toHaveLength(1);
    expect(prepared[0]).toMatchObject({ sessionId: KEY, start: { tag: 'v1' } });
    expect(runtime.started.map((s) => s.cwd)).toEqual([`/work/${KEY}`, `/work/${KEY}`]);
    expect(released).toEqual([]);
    expect(ex.sharedScriptWorkspaces()).toEqual([KEY]);
    // Another project cannot use the key.
    await expect(
      ex.script(spec({ id: '01M8A0000000000000000000S3', workspace_key: KEY, project_slug: 'beta' })),
    ).rejects.toThrow(/another project/);
    expect(await ex.releaseScriptWorkspace(KEY)).toEqual({ released: true });
    expect(released).toEqual([KEY]);
    expect(ex.sharedScriptWorkspaces()).toEqual([]);
    expect(await ex.releaseScriptWorkspace(KEY)).toEqual({ released: false });
    // Without a key: its own checkout, released after it.
    runtime.script({ output: [], exitCode: 0 });
    await ex.script(spec());
    expect(released).toEqual([KEY, SCRIPT]);
  });

  it('a shared workspace: a failed checkout is dropped; an unreleased one goes when idle (VM-1152)', async () => {
    const released: string[] = [];
    const opts = (executor as unknown as { opts: RunExecutorOptions }).opts;
    let fail = true;
    const ex = new RunExecutor({
      ...opts,
      sharedScriptIdleMs: 20,
      workspace: {
        ...opts.workspace,
        prepare: (input) => (fail ? Promise.reject(new Error('clone failed')) : opts.workspace.prepare(input)),
        release: (_slug, id) => {
          released.push(id);
          return Promise.resolve();
        },
      },
    });
    ex.attach(channel);
    await expect(ex.script(spec({ workspace_key: 'k1' }))).rejects.toThrow(/clone failed/);
    expect(released).toEqual(['k1']);
    expect(ex.sharedScriptWorkspaces()).toEqual([]);
    fail = false;
    runtime.script({ output: [], exitCode: 0 });
    await ex.script(spec({ workspace_key: 'k1' }));
    expect(ex.sharedScriptWorkspaces()).toEqual(['k1']);
    await until(() => ex.sharedScriptWorkspaces().length === 0);
    await until(() => released.length === 2);
    expect(released).toEqual(['k1', 'k1']);
  });

  it('script.stop (protocol 42, VM-1152): the container is stopped and the result says so; unknown ids: false', async () => {
    runtime.script({ hang: true });
    const running = executor.script(spec());
    await until(() => runtime.started.length === 1);
    expect(await executor.stopScript(SCRIPT)).toEqual({ stopped: true });
    const res = await running;
    expect(res).toMatchObject({ stopped: true, timed_out: false });
    expect(await executor.stopScript(SCRIPT)).toEqual({ stopped: false });
  });

  it('reports a failing exit and stops the container after its timeout', async () => {
    runtime.script({ output: ['boom'], exitCode: 3 });
    expect(await executor.script(spec())).toMatchObject({ exit_code: 3, output: 'boom', timed_out: false });
    runtime.script({ hang: true });
    const res = await executor.script(spec({ timeout_s: 1 }));
    expect(res.timed_out).toBe(true);
  });

  it('a deploy target (VM-231): the scoped proxy is the docker.sock of the container and is gone after it', async () => {
    const target = {
      name: 'dev',
      composeProject: 'vibem-dev',
      ports: [3100],
      binds: [],
      volumes: [],
      imageRepos: ['vibemachine'],
      env: { VIBEM_DEV_HEALTH_URL: 'http://10.0.1.5:3100/api/v1/health', DOCKER_HOST: 'tcp://elsewhere:2375' },
    };
    const asked: string[] = [];
    const sessionDir = join(tmp, 'sessions', SCRIPT);
    const deploying = new RunExecutor({
      ...(executor as unknown as { opts: RunExecutorOptions }).opts,
      workspace: {
        prepare: (input) =>
          Promise.resolve(void prepared.push(input)).then(() => ({
            sessionId: input.sessionId,
            dir: join(tmp, 'sessions', input.sessionId, 'ws'),
            metaDir: join(tmp, 'sessions', input.sessionId, 'meta'),
            mounts: [],
            user: '1000:1000',
            repos: [],
            env: {},
          })),
      },
      dockerInRun: { daemonSocket: join(tmp, 'no-daemon.sock') },
      deployTargets: {
        get: (name) => {
          asked.push(name);
          return Promise.resolve(name === 'dev' ? target : undefined);
        },
      },
    });
    deploying.attach(channel);
    const socket = join(sessionDir, 'docker.sock');
    let socketWhileRunning = false;
    const start = runtime.start.bind(runtime);
    runtime.start = (spec) => {
      socketWhileRunning = existsSync(socket);
      return start(spec);
    };
    runtime.script({ output: ['up'], exitCode: 0 });
    const res = await deploying.script(spec({ deploy_target: 'dev', command: 'docker compose up -d' }));
    expect(res).toMatchObject({ exit_code: 0, output: 'up' });
    expect(asked).toEqual(['dev']);
    const started = runtime.started[0]!;
    expect(started.mounts).toContainEqual({ source: socket, target: '/var/run/docker.sock', readonly: false });
    // The target's env, but the socket stays the proxy's.
    expect(started.env).toMatchObject({
      DOCKER_HOST: 'unix:///var/run/docker.sock',
      DOCKER_BUILDKIT: '0',
      COMPOSE_DOCKER_CLI_BUILD: '0',
      VIBEM_DEPLOY_TARGET: 'dev',
      VIBEM_DEV_HEALTH_URL: 'http://10.0.1.5:3100/api/v1/health',
      VIBEM_SCRIPT_ID: SCRIPT,
    });
    expect(socketWhileRunning).toBe(true);
    expect(existsSync(socket)).toBe(false);

    // A failing container start still closes the proxy.
    runtime.start = () => Promise.reject(new Error('no image'));
    await expect(deploying.script(spec({ deploy_target: 'dev' }))).rejects.toThrow('no image');
    expect(existsSync(socket)).toBe(false);

    // A target this node does not declare: refused before any checkout; a script without one gets no socket.
    runtime.start = start;
    const checkouts = prepared.length;
    await expect(deploying.script(spec({ deploy_target: 'prod' }))).rejects.toThrow(
      'this node has no deploy target prod',
    );
    expect(checkouts).toBe(2);
    expect(prepared.length).toBe(checkouts);
    runtime.script({ output: [], exitCode: 0 });
    await deploying.script(spec());
    const plain = runtime.started.at(-1)!;
    expect(plain.mounts?.some((m) => m.target === '/var/run/docker.sock')).toBe(false);
    expect(plain.env.DOCKER_HOST).toBeUndefined();
    // A node without a Docker socket (host runtime only) refuses deployments to a target.
    await expect(executor.script(spec({ deploy_target: 'dev' }))).rejects.toThrow('no Docker socket');
  });

  it("a deploy target's socket carries the project's registry access (VM-308): its pushes with the login, nothing else", async () => {
    const target = {
      name: 'dev',
      composeProject: 'vibem-dev',
      ports: [3100],
      binds: [],
      volumes: [],
      imageRepos: ['vibemachine'],
      env: {},
    };
    // A fake Docker daemon behind the deploy proxy: records what reaches it and the login header.
    const reached: { path: string; auth: string | undefined }[] = [];
    const daemonSocket = join(tmp, 'daemon.sock');
    const daemon = createServer((req, res) => {
      reached.push({
        path: `${req.method} ${new URL(req.url ?? '/', 'http://d').pathname.replace(/^\/v\d+\.\d+/, '')}`,
        auth: req.headers['x-registry-auth'] as string | undefined,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise<void>((resolve) => daemon.listen(daemonSocket, resolve));
    const call = (socketPath: string, path: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpRequest({ socketPath, method: 'POST', path }, (res) => {
          let body = '';
          res.on('data', (d: Buffer) => (body += d.toString('utf8')));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        });
        req.on('error', reject);
        req.end();
      });
    const deploying = new RunExecutor({
      ...(executor as unknown as { opts: RunExecutorOptions }).opts,
      workspace: {
        prepare: (input) =>
          Promise.resolve({
            sessionId: input.sessionId,
            dir: join(tmp, 'sessions', input.sessionId, 'ws'),
            metaDir: join(tmp, 'sessions', input.sessionId, 'meta'),
            mounts: [],
            user: '1000:1000',
            repos: [],
            env: {},
          }),
      },
      dockerInRun: { daemonSocket },
      deployTargets: { get: (name) => Promise.resolve(name === 'dev' ? target : undefined) },
    });
    deploying.attach(channel);
    const socket = join(tmp, 'sessions', SCRIPT, 'docker.sock');
    // What the deploy container does through its docker.sock while it runs.
    const pushes = ['registry.example.com/team/web-api', 'registry.example.com/team/other-api', 'docker.io/library/x'];
    let answers: { status: number; body: string }[] = [];
    const start = runtime.start.bind(runtime);
    runtime.start = async (spec) => {
      answers = [];
      for (const name of pushes) answers.push(await call(socket, `/v1.47/images/${name}/push?tag=abc`));
      return start(spec);
    };
    const access = {
      registry: 'registry.example.com',
      prefix: 'registry.example.com/team/web-',
      base_image: 'registry.example.com/team/vibemachine-run:0.9.0',
      username: 'ci',
      password: 's3cret',
    };
    try {
      extraSecrets = { VIBEM_REGISTRY_AUTH: JSON.stringify(access) };
      runtime.script({ output: ['pushed'], exitCode: 0 });
      expect(await deploying.script(spec({ deploy_target: 'dev' }))).toMatchObject({ exit_code: 0 });
      // The project's image is pushed with the node's login; a foreign one is refused before the daemon.
      expect(answers.map((a) => a.status)).toEqual([200, 403, 403]);
      expect(answers[1]!.body).toMatch(/not one of the project's registry images/);
      expect(reached).toEqual([
        { path: 'POST /images/registry.example.com/team/web-api/push', auth: registryAuthHeader(access) },
      ]);
      // The container learns the prefix, never the credential.
      const env = runtime.started.at(-1)!;
      expect(env.env).toMatchObject({ VIBEM_REGISTRY: 'registry.example.com', VIBEM_IMAGE_PREFIX: access.prefix });
      expect(JSON.stringify(env)).not.toContain('s3cret');

      // No registry configured: unchanged, every push refused.
      extraSecrets = {};
      reached.length = 0;
      runtime.script({ output: [], exitCode: 0 });
      await deploying.script(spec({ deploy_target: 'dev' }));
      expect(answers.map((a) => a.status)).toEqual([403, 403, 403]);
      expect(answers[0]!.body).toMatch(/no container registry is configured/);
      expect(reached).toEqual([]);
      expect(runtime.started.at(-1)!.env.VIBEM_IMAGE_PREFIX).toBeUndefined();
    } finally {
      extraSecrets = {};
      runtime.start = start;
      daemon.closeAllConnections();
      await new Promise<void>((resolve) => daemon.close(() => resolve()));
    }
  });

  it('refuses without a channel and keeps only the output tail', async () => {
    const bare = new RunExecutor({ ...({} as RunExecutorOptions), runtime, image: 'x' } as RunExecutorOptions);
    await expect(bare.script(spec())).rejects.toThrow('channel');
    const tail = new OutputTail(10);
    for (const l of ['aaaa', 'bbbb', 'cccc']) tail.push(l);
    expect(tail.text()).toBe('bbbb\ncccc');
    expect(tail.truncated).toBe(true);
  });
});

describe('RunExecutor cleanup (task 403)', () => {
  it('stops the container when its output stream fails, and releases a workspace whose checkout failed', async () => {
    const stopped: string[] = [];
    const released: string[] = [];
    const broken = {
      ...runtime,
      capabilities: runtime.capabilities,
      start: async () => ({
        id: 'c1',
        output: async function* () {
          yield '{}';
          throw new Error('stream broke');
        },
        wait: () => new Promise<never>(() => undefined),
        stop: async () => {
          stopped.push('c1');
          return { exitCode: null, killed: true };
        },
      }),
    } as unknown as RunExecutorOptions['runtime'];
    const mk = (prepare: RunExecutorOptions['workspace']['prepare']) => {
      const ex = new RunExecutor({
        runtime: broken,
        workspace: {
          prepare,
          release: (_slug, id) => {
            released.push(id);
            return Promise.resolve();
          },
        },
        dataDir: data,
        locks,
        adapters: { claude: new ClaudeCodeAdapter(), codex: new CodexAdapter() },
        image: 'vibemachine-run:dev',
        masterUrl: 'http://master:3100',
        stopGraceMs: 10,
      });
      ex.attach(channel);
      return ex;
    };
    const ok = mk((input) =>
      Promise.resolve({
        sessionId: input.sessionId,
        dir: '/w',
        metaDir: '/m',
        mounts: [],
        user: '1000:1000',
        repos: [],
        env: {},
      }),
    );
    await ok.start(run());
    await until(() => exitReport() !== undefined);
    expect(exitReport()).toMatchObject({ outcome: 'failed', reason: 'stream broke' });
    expect(stopped).toEqual(['c1']);
    expect(released).toEqual([RUN]);

    reports.length = 0;
    const failing = mk(() => Promise.reject(new Error('git fetch failed')));
    await failing.start(run({ id: '01M8A0000000000000000000R3' }));
    await until(() => exitReport() !== undefined);
    expect(exitReport()).toMatchObject({ outcome: 'failed', reason: 'git fetch failed' });
    expect(released).toEqual([RUN, '01M8A0000000000000000000R3']);
  });
});

describe('RunExecutor attachments (task 537)', () => {
  const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64');
  const LOG = Buffer.from('line 1\nline 2\n').toString('base64');
  const image = (name = 'shot.png') => ({
    path: `attachments/2026-11-29/${name}`,
    mime: 'image/png',
    kind: 'image' as const,
    data: PNG,
    artifact_id: '01M8A0000000000000000000A1',
  });
  const file = { path: 'attachments/2026-11-29/build.log', mime: 'text/plain', kind: 'file' as const, data: LOG };
  const result = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 'S' });
  let ws: string;
  const make = () => {
    const ex = new RunExecutor({
      runtime,
      workspace: {
        prepare: (input) =>
          Promise.resolve({
            sessionId: input.sessionId,
            dir: ws,
            metaDir: join(tmp, 'meta'),
            mounts: [],
            user: '1000:1000',
            repos: [],
            env: {},
          }),
        release: () => Promise.resolve(),
      },
      dataDir: data,
      locks,
      adapters: { claude: new ClaudeCodeAdapter(), codex: new CodexAdapter() },
      image: 'vibemachine-run:dev',
      masterUrl: 'http://master:3100',
      stopGraceMs: 10,
      inputQuietMs: 20,
      interactiveIdleMs: 5000,
    });
    ex.attach(channel);
    return ex;
  };
  beforeEach(async () => {
    ws = join(tmp, 'ws');
    await mkdir(ws);
  });
  const content = (line: string) => (JSON.parse(line) as { message: { content: unknown } }).message.content;

  it('a work run saves its task files under attachments/task-<KEY>/; images reach the CLI (task VM-150)', async () => {
    const ex = make();
    runtime.script({ output: [result] });
    await ex.start(
      run({
        provider: 'claude',
        model: 'claude-haiku-5-5',
        mode: 'dev',
        attachments: [
          { ...image(), path: 'attachments/task-VM-7/101500-badge.png' },
          { ...file, path: 'attachments/task-VM-7/101501-cart.log' },
        ],
      }),
    );
    await until(() => exitReport() !== undefined);
    expect(readFileSync(join(ws, 'attachments/task-VM-7/101501-cart.log'), 'utf8')).toBe('line 1\nline 2\n');
    expect(readFileSync(join(ws, 'attachments/task-VM-7/101500-badge.png')).toString('base64')).toBe(PNG);
    // The image goes to the CLI as image input (Claude: an image block in the stream-json opening message).
    const started = runtime.started.at(-1)!;
    expect(JSON.stringify(started)).toContain(PNG);
  });

  it('Claude: the opening message carries image blocks; every attachment is saved under attachments/<date>/', async () => {
    const ex = make();
    runtime.script({ hang: true, output: [result] });
    await ex.start(
      run({
        provider: 'claude',
        model: 'claude-haiku-5-5',
        mode: 'chat',
        interactive: { idle_minutes: 5 },
        attachments: [image(), file],
      }),
    );
    await until(() => reports.some((r) => r.type === 'run.status'));
    expect(content(runtime.started.at(-1)!.stdin!)).toEqual([
      { type: 'text', text: expect.stringContaining('Run cat note.txt') },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
    ]);
    expect(readFileSync(join(ws, 'attachments/2026-11-29/build.log'), 'utf8')).toBe('line 1\nline 2\n');
    expect(readFileSync(join(ws, 'attachments/2026-11-29/shot.png')).toString('base64')).toBe(PNG);

    // A later message with an image: the next stream-json user message; the file lands next to the others.
    await until(() => events.some((e) => e.events.some((x) => x.kind === 'result')));
    await ex.input(RUN, 'and this one', [image('second.png')]);
    const [input] = [...runtime.input.values()];
    expect(content(input!.data.at(-1)!)).toEqual([
      { type: 'text', text: 'and this one' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
    ]);
    expect(existsSync(join(ws, 'attachments/2026-11-29/second.png'))).toBe(true);
    // The same message again (resumed after a refused live delivery) finds its file already there: no error note.
    await ex.input(RUN, 'again', [image('second.png')]);
    expect(content(input!.data.at(-1)!)).toEqual([{ type: 'text', text: 'again' }, expect.anything()]);
    await ex.stop(RUN, 'done', true);
    await until(() => exitReport() !== undefined);
  });

  it('steer with an image: image block on stdin, the owner event lists the attachment (no bytes)', async () => {
    const ex = make();
    runtime.script({ hang: true });
    await ex.start(run({ provider: 'claude', model: 'claude-haiku-5-5' }));
    await until(() => reports.some((r) => r.type === 'run.status'));
    await ex.steer(RUN, 'like this', 'owner', [image()]);
    const [input] = [...runtime.input.values()];
    expect((content(input!.data[0]!) as { type: string }[]).map((c) => c.type)).toEqual(['text', 'image']);
    expect(events.at(-1)!.events).toEqual([
      {
        kind: 'owner',
        action: 'steer',
        text: 'like this',
        by: 'owner',
        attachments: [
          {
            artifact_id: '01M8A0000000000000000000A1',
            name: 'shot.png',
            mime: 'image/png',
            size: 16,
            kind: 'image',
            path: 'attachments/2026-11-29/shot.png',
          },
        ],
      },
    ]);
    await ex.stop(RUN, 'done', true);
    await until(() => exitReport() !== undefined);
  });

  it('Codex: images go as --image <saved path>; a symlinked attachments dir is refused and noted', async () => {
    const ex = make();
    runtime.script({ output: codexFixture('tool-call') });
    await ex.start(run({ attachments: [image()] }));
    await until(() => exitReport() !== undefined);
    const argv = runtime.started.at(-1)!.argv;
    expect(argv.slice(2, 4)).toEqual(['--image', join(ws, 'attachments/2026-11-29/shot.png')]);

    // The run replaced the directory with a symlink to somewhere else: nothing is written there.
    reports.length = 0;
    await rm(join(ws, 'attachments'), { recursive: true });
    const outside = join(tmp, 'outside');
    await mkdir(outside);
    execFileSync('ln', ['-s', outside, join(ws, 'attachments')]);
    runtime.script({ output: codexFixture('tool-call') });
    await ex.start(run({ attachments: [file] }));
    await until(() => exitReport() !== undefined);
    expect(existsSync(join(outside, '2026-11-29'))).toBe(false);
    expect(runtime.started.at(-1)!.stdin).toContain('(Not saved in the workspace: attachments/2026-11-29/build.log');
  });
});

describe('RunExecutor push on demand (VM-154)', () => {
  const repo = (name: string, role: 'workspace' | 'code' | 'reference', readonly = false) => ({
    name,
    role,
    remote: `http://git.example/${name}.git`,
    path: role === 'workspace' ? '.' : name,
    default_branch: 'main',
    merge_to: 'main',
    readonly,
    push_allow: [],
    push_deny: [],
  });
  const repos = [
    repo('workspace', 'workspace'),
    repo('lib', 'code'),
    repo('docs', 'reference', true),
    repo('app', 'code'),
  ];
  let calls: string[];
  let tips: Record<string, string[]>;
  let pushFails: Record<string, string>;
  let pauseFails: boolean;
  let gate: Promise<void> | undefined;
  let ex: RunExecutor;
  const make = (extra: Partial<RunExecutorOptions> = {}) => {
    const control: RunControl = {
      pause: (id) => {
        calls.push(`pause ${id}`);
        return pauseFails ? Promise.reject(new Error('cgroup freezer unavailable')) : Promise.resolve();
      },
      resume: (id) => (calls.push(`resume ${id}`), Promise.resolve()),
      update: () => Promise.resolve(),
      kill: () => Promise.resolve('exited' as const),
      stopChild: (_id, c) => Promise.resolve(c),
    };
    ex = new RunExecutor({
      runtime,
      workspace: {
        prepare: (input) =>
          Promise.resolve({
            sessionId: input.sessionId,
            dir: '/w',
            metaDir: '/m',
            mounts: [],
            user: '1000:1000',
            repos: input.repos.map((r) => ({
              name: r.name,
              role: r.role,
              dir: `/w/${r.path}`,
              branch: r.role === 'reference' ? null : input.branch,
              base: 'a'.repeat(40),
              readonly: r.readonly,
              pushAllowed: false,
            })),
            env: {},
          }),
        commits: async (_slug, _id, r, branch) => {
          calls.push(`commits ${r.name} ${branch}`);
          if (gate) await gate;
          if (r.name === 'app' && tips.app === undefined) throw new Error('session repo rejected: commondir is set');
          return (tips[r.name] ?? []).map((sha) => ({ sha, message: 'work' }));
        },
        push: (_slug, _id, r, branch, creds, _ssh, opts) => {
          calls.push(`push ${r.name} ${branch} ${creds?.token ?? 'anon'} ${JSON.stringify(opts)}`);
          const why = pushFails[r.name];
          return why ? Promise.reject(new Error(why)) : Promise.resolve();
        },
        release: () => Promise.resolve(),
      },
      dataDir: data,
      locks,
      adapters: { codex: new CodexAdapter(), claude: new ClaudeCodeAdapter() },
      image: 'img',
      masterUrl: 'http://m',
      stopGraceMs: 10,
      control,
      ...extra,
    });
    ex.attach({
      ...channel,
      requestSecrets: () =>
        Promise.resolve({
          VIBEM_GIT_USER: 'vibem-alpha',
          VIBEM_GIT_TOKEN: 'gt-read',
          VIBEM_GIT_PUSH_TOKEN: 'gt-push',
          VIBEM_GIT_ORIGIN: 'http://git.example',
        }),
    });
    return ex;
  };
  const running = async () => {
    runtime.script({ hang: true });
    await ex.start(run({ repos }));
    await until(() => reports.some((r) => r.type === 'run.status'));
  };
  const BRANCH = `vibem/run-${RUN}`;
  const SHA1 = '1'.repeat(40);
  const SHA2 = '2'.repeat(40);
  const PUSH_OPTS = JSON.stringify({ imported: true, timeoutMs: 45_000 });
  beforeEach(() => {
    calls = [];
    tips = { workspace: [SHA1], lib: [] };
    pushFails = {};
    pauseFails = false;
    gate = undefined;
    make();
  });
  afterEach(async () => {
    await ex.stop(RUN, 'test over', true).catch(() => undefined);
    await until(() => exitReport() !== undefined).catch(() => undefined);
  });

  it("freezes the run while importing, thaws, then pushes only the run's branch of writable repos with the node's token", async () => {
    await running();
    const res = await ex.pushNow(RUN);
    expect(res.repos).toEqual([
      { repo: 'workspace', branch: BRANCH, status: 'pushed', sha: SHA1, commits: 1, error: null },
      { repo: 'lib', branch: BRANCH, status: 'nothing', sha: null, commits: 0, error: null },
      {
        repo: 'app',
        branch: BRANCH,
        status: 'error',
        sha: null,
        commits: 0,
        error: 'session repo rejected: commondir is set',
      },
    ]);
    // Reference/read-only repos are never touched; every import happens between pause and resume, pushes after.
    expect(calls).toEqual([
      `pause ${RUN}`,
      `commits workspace ${BRANCH}`,
      `commits lib ${BRANCH}`,
      `commits app ${BRANCH}`,
      `resume ${RUN}`,
      `push workspace ${BRANCH} gt-push ${PUSH_OPTS}`,
    ]);
    // The push token stayed on the node (task 238).
    const { env, secretEnv = {} } = runtime.started.at(-1)!;
    expect(JSON.stringify({ env, secretEnv })).not.toContain('gt-push');
  });

  it('the same tip again is up_to_date without a network push; a new tip is pushed; push errors are per repo', async () => {
    await running();
    await ex.pushNow(RUN);
    calls = [];
    tips.app = [SHA2, SHA1];
    pushFails.app = 'git push failed: ! [rejected] vibem/run-x -> vibem/run-x (non-fast-forward)';
    const again = await ex.pushNow(RUN);
    expect(again.repos.map((r) => [r.repo, r.status, r.sha, r.commits])).toEqual([
      ['workspace', 'up_to_date', SHA1, 1],
      ['lib', 'nothing', null, 0],
      ['app', 'error', null, 2],
    ]);
    expect(again.repos[2]!.error).toMatch(/non-fast-forward/);
    expect(calls.filter((c) => c.startsWith('push'))).toEqual([`push app ${BRANCH} gt-push ${PUSH_OPTS}`]);
    tips.workspace = [SHA2, SHA1];
    delete pushFails.app;
    const third = await ex.pushNow(RUN);
    expect(third.repos.map((r) => r.status)).toEqual(['pushed', 'nothing', 'pushed']);
  });

  it('a run the owner paused stays paused; a failed freeze pushes nothing', async () => {
    await running();
    await ex.control(RUN, { action: 'pause' });
    calls = [];
    await ex.pushNow(RUN);
    expect(calls.some((c) => c.startsWith('pause') || c.startsWith('resume'))).toBe(false);
    await ex.control(RUN, { action: 'resume' });
    calls = [];
    pauseFails = true;
    await expect(ex.pushNow(RUN)).rejects.toThrow(/cgroup freezer unavailable/);
    expect(calls).toEqual([`pause ${RUN}`]);
  });

  it('one push at a time; stop waits for the freeze to end before it interrupts the run', async () => {
    await running();
    let open!: () => void;
    gate = new Promise((r) => (open = r));
    const first = ex.pushNow(RUN);
    await until(() => calls.includes(`commits workspace ${BRANCH}`));
    await expect(ex.pushNow(RUN)).rejects.toThrow(/already in progress/);
    const stopping = ex.stop(RUN, 'owner stop');
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).not.toContain(`resume ${RUN}`);
    open();
    gate = undefined;
    await first;
    await stopping;
    // Thawed before the stop went on; a stopping run refuses new pushes.
    expect(calls.indexOf(`resume ${RUN}`)).toBeGreaterThan(-1);
    await expect(ex.pushNow(RUN)).rejects.toThrow(/ending/);
  });

  it('refuses runs that are not running here, host runs and nodes without run control', async () => {
    await expect(ex.pushNow(RUN)).rejects.toThrow(/not running on this node/);
    make({ control: undefined } as Partial<RunExecutorOptions>);
    await running();
    await expect(ex.pushNow(RUN)).rejects.toThrow(/cannot push runs on demand/);
    await ex.stop(RUN, 'next', true);
    await until(() => exitReport() !== undefined);
    reports = [];
    const host = new FakeRuntime();
    make({ hostRuntime: host });
    host.script({ hang: true });
    await ex.start(run({ repos, runtime: 'host' }));
    await until(() => reports.some((r) => r.type === 'run.status'));
    await expect(ex.pushNow(RUN)).rejects.toThrow(/host runs/);
  });

  describe('run.git_status (VM-944)', () => {
    let clock: number;
    beforeEach(() => {
      clock = 1_000_000;
      make({ now: () => clock });
    });

    it('reads the local commits of writable repos frozen, thawed after, without pushing', async () => {
      await running();
      tips.workspace = [SHA2, SHA1];
      calls = [];
      const res = await ex.gitStatus(RUN);
      expect(res.repos).toEqual([
        { repo: 'workspace', branch: BRANCH, commits: 2, sha: SHA2, message: 'work', shas: [SHA2, SHA1], error: null },
        { repo: 'lib', branch: BRANCH, commits: 0, sha: null, message: null, shas: [], error: null },
        {
          repo: 'app',
          branch: BRANCH,
          commits: 0,
          sha: null,
          message: null,
          shas: [],
          error: 'session repo rejected: commondir is set',
        },
      ]);
      expect(calls).toEqual([
        `pause ${RUN}`,
        `commits workspace ${BRANCH}`,
        `commits lib ${BRANCH}`,
        `commits app ${BRANCH}`,
        `resume ${RUN}`,
      ]);
    });

    it('answers from the last read for a few seconds (the page polls), then reads again; a push refreshes it', async () => {
      await running();
      await ex.gitStatus(RUN);
      calls = [];
      tips.workspace = [SHA2, SHA1];
      clock += RUN_GIT_STATUS_CACHE_MS - 1;
      expect((await ex.gitStatus(RUN)).repos[0]!.sha).toBe(SHA1);
      expect(calls).toEqual([]);
      clock += 1;
      expect((await ex.gitStatus(RUN)).repos[0]!.sha).toBe(SHA2);
      expect(calls[0]).toBe(`pause ${RUN}`);
      tips.workspace = ['3'.repeat(40), SHA2, SHA1];
      await ex.pushNow(RUN);
      calls = [];
      expect((await ex.gitStatus(RUN)).repos[0]).toMatchObject({ commits: 3, sha: '3'.repeat(40) });
      expect(calls).toEqual([]);
    });

    it('while a push runs it answers the last read (or an error); refuses runs not running here and host runs', async () => {
      await expect(ex.gitStatus(RUN)).rejects.toThrow(/not running on this node/);
      await running();
      let open!: () => void;
      gate = new Promise((r) => (open = r));
      const push = ex.pushNow(RUN);
      await until(() => calls.includes(`commits workspace ${BRANCH}`));
      await expect(ex.gitStatus(RUN)).rejects.toThrow(/in progress/);
      open();
      gate = undefined;
      await push;
      clock += RUN_GIT_STATUS_CACHE_MS;
      gate = new Promise((r) => (open = r));
      const second = ex.pushNow(RUN);
      await until(() => calls.filter((c) => c === `commits workspace ${BRANCH}`).length === 2);
      expect((await ex.gitStatus(RUN)).repos[0]!.sha).toBe(SHA1);
      open();
      gate = undefined;
      await second;
      await ex.stop(RUN, 'next', true);
      await until(() => exitReport() !== undefined);
      reports = [];
      const host = new FakeRuntime();
      make({ hostRuntime: host, now: () => clock });
      host.script({ hang: true });
      await ex.start(run({ repos, runtime: 'host' }));
      await until(() => reports.some((r) => r.type === 'run.status'));
      await expect(ex.gitStatus(RUN)).rejects.toThrow(/host runs/);
    });
  });
});

describe('salvage of lost runs after a node restart (VM-155)', () => {
  const repo = {
    name: 'workspace',
    role: 'workspace' as const,
    remote: 'http://git/ws.git',
    path: '.',
    default_branch: 'main',
    merge_to: 'main',
    readonly: false,
    push_allow: [],
    push_deny: [],
  };
  const ref = { ...repo, name: 'docs', role: 'reference' as const, path: 'docs', readonly: true };
  const branch = `vibem/run-${RUN}`;
  const stateFile = () => join(tmp, 'run-state', `${RUN}.json`);
  let order: string[];
  let pushFails: boolean;
  function executorWith(rt: Runtime, extra: Partial<RunExecutorOptions> = {}): RunExecutor {
    return new RunExecutor({
      runtime: rt,
      workspace: {
        prepare: (input) =>
          Promise.resolve({
            sessionId: input.sessionId,
            dir: '/w',
            metaDir: '/m',
            mounts: [{ source: '/host/w', target: '/w', readonly: false }],
            user: '1000:1000',
            env: { GIT_CONFIG_GLOBAL: '/m/gitconfig' },
            repos: [
              {
                name: 'workspace',
                role: 'workspace',
                dir: '/w',
                branch,
                base: 'b0',
                readonly: false,
                pushAllowed: false,
              },
              {
                name: 'docs',
                role: 'reference',
                dir: '/w/docs',
                branch: null,
                base: 'r0',
                readonly: true,
                pushAllowed: false,
              },
            ],
          } as PreparedWorkspace),
        commits: (_slug, _id, r) => {
          order.push(`commits ${r.name}`);
          return Promise.resolve([
            { sha: 'c2', message: `WIP from lost run ${RUN} 1` },
            { sha: 'c1', message: 'feat: half done' },
          ]);
        },
        push: (_slug, id, r, b, creds) => {
          order.push(`push ${id} ${r.name} ${b} ${creds?.token ?? 'none'}`);
          return pushFails ? Promise.reject(new Error('git push failed: connection refused')) : Promise.resolve();
        },
        release: (_slug, id) => {
          order.push(`release ${id}`);
          return Promise.resolve();
        },
        reapSessions: (keep) => {
          order.push(`keep ${[...keep].join(',')}`);
          return Promise.resolve([]);
        },
      },
      dataDir: data,
      locks,
      adapters: { claude: new ClaudeCodeAdapter(), codex: new CodexAdapter() },
      image: 'img',
      masterUrl: 'http://m',
      nodeId: 'NODE1',
      runStateDir: join(tmp, 'run-state'),
      salvageRetryMs: [10],
      stopGraceMs: 10,
      ...extra,
    });
  }
  const freshCreds = {
    VIBEM_GIT_USER: 'u',
    VIBEM_GIT_TOKEN: 'read',
    VIBEM_GIT_PUSH_TOKEN: 'salvage-push',
    VIBEM_GIT_ORIGIN: 'http://git',
  };
  /** A node process that dies while the run's session lives (no exit, no release). */
  async function dyingRun(): Promise<void> {
    const before = new FakeRuntime();
    before.script({ hang: true });
    const dead = executorWith(before);
    dead.attach(channel);
    await dead.start(run({ repos: [repo, ref] }));
    await until(() => existsSync(stateFile()));
    // Bookkeeping on disk without secrets (the session env held the run token and the account credential).
    const text = readFileSync(stateFile(), 'utf8');
    expect(text).not.toContain('vbm_run_token');
    expect(text).not.toContain('sk-ant-oat01-x');
    order = [];
  }
  beforeEach(() => {
    order = [];
    pushFails = false;
  });

  it('commits leftovers in a network-less container, pushes the run branch with fresh credentials, removes the dir, reports', async () => {
    await dyingRun();
    const rt = new FakeRuntime();
    rt.script({
      hang: true,
      exec: (argv) => {
        order.push(`exec ${argv[4]} ${argv[5]}`);
        return 'VIBEM_AUTOCOMMIT c2\n';
      },
    });
    const next = executorWith(rt);
    const salvaged: unknown[] = [];
    let asked = 0;
    next.attach({
      ...channel,
      reportRun: (msg) => (msg.type === 'run.salvaged' ? salvaged.push(msg) : undefined),
      requestSecrets: (id) => {
        order.push(`secrets ${id}`);
        // The master is not reachable yet at the first try.
        if (++asked === 1) return Promise.reject(Object.assign(new Error('not connected'), { code: 'disconnected' }));
        return Promise.resolve(freshCreds);
      },
    });
    await next.reapOrphans();
    await until(() => salvaged.length > 0);
    expect(order[0]).toBe(`keep ${RUN}`);
    const started = rt.started[0]!;
    expect(started).toMatchObject({ runId: RUN, network: 'none', cwd: '/w', user: '1000:1000' });
    expect(started.labels?.['vibem.run']).toBe(RUN);
    expect(started.mounts).toEqual([{ source: '/host/w', target: '/w', readonly: false }]);
    // Only the writable repo; never the reference repo; the push uses the salvage token.
    expect(order.slice(1)).toEqual([
      `secrets ${RUN}`,
      `secrets ${RUN}`,
      `exec /w WIP from lost run ${RUN}`,
      'commits workspace',
      `push ${RUN} workspace ${branch} salvage-push`,
      `release ${RUN}`,
    ]);
    expect(salvaged).toEqual([
      {
        type: 'run.salvaged',
        run_id: RUN,
        at: expect.any(String),
        pushed: [
          {
            repo: 'workspace',
            branch,
            commits: [
              { sha: 'c2', message: `WIP from lost run ${RUN} 1` },
              { sha: 'c1', message: 'feat: half done' },
            ],
          },
        ],
        errors: [],
      },
    ]);
    expect(existsSync(stateFile())).toBe(false);
    expect((await rt.list()).find((i) => i.runId === RUN)?.state).toBe('exited');
  });

  it('a failed push keeps the dir and the bookkeeping; the next start tries again and succeeds', async () => {
    await dyingRun();
    pushFails = true;
    const rt = new FakeRuntime();
    rt.script({ hang: true, exec: () => 'VIBEM_AUTOCOMMIT none\n' });
    const second = executorWith(rt);
    const salvaged: unknown[] = [];
    second.attach({
      ...channel,
      reportRun: (msg) => (msg.type === 'run.salvaged' ? salvaged.push(msg) : undefined),
      requestSecrets: () => Promise.resolve(freshCreds),
    });
    await second.reapOrphans();
    await until(() => order.some((o) => o.startsWith('push')));
    await new Promise((r) => setTimeout(r, 30));
    expect(order).not.toContain(`release ${RUN}`);
    expect(existsSync(stateFile())).toBe(true);
    expect(salvaged).toEqual([]);
    // The next node start (same process or a new one) salvages it again.
    pushFails = false;
    order = [];
    const rt3 = new FakeRuntime();
    rt3.script({ hang: true, exec: () => 'VIBEM_AUTOCOMMIT none\n' });
    const third = executorWith(rt3);
    third.attach({
      ...channel,
      reportRun: (msg) => (msg.type === 'run.salvaged' ? salvaged.push(msg) : undefined),
      requestSecrets: () => Promise.resolve(freshCreds),
    });
    await third.reapOrphans();
    await until(() => salvaged.length > 0);
    expect(order).toContain(`release ${RUN}`);
    expect(existsSync(stateFile())).toBe(false);
  });

  describe('a WIP commit that fails (VM-2256)', () => {
    /** One node start; `exec` answers the auto-commit (null: the salvage container does not start). */
    async function salvageOnce(exec: string | null, commits: { sha: string; message: string }[]) {
      const rt = new FakeRuntime();
      rt.script({ hang: true, exec: () => exec ?? '' });
      if (exec === null) rt.start = () => Promise.reject(new Error('no such image'));
      const logs: string[] = [];
      const next = executorWith(rt, { log: (m) => logs.push(m) });
      const workspace = (next as unknown as { opts: RunExecutorOptions }).opts.workspace;
      workspace.commits = () => Promise.resolve(commits);
      const salvaged: NodeRunSalvagedMessage[] = [];
      next.attach({
        ...channel,
        reportRun: (msg) => (msg.type === 'run.salvaged' ? salvaged.push(msg) : undefined),
        requestSecrets: () => Promise.resolve(freshCreds),
      });
      await next.reapOrphans();
      await until(() => salvaged.length > 0);
      return { salvaged, logs };
    }

    it.each([
      ['the commit fails', 'VIBEM_AUTOCOMMIT error index.lock exists\n', 'index.lock exists'],
      ['its container does not start', null, 'no such image'],
    ])('%s: the dir is kept, the error logged and reported, the next start saves the work', async (_n, exec, why) => {
      await dyingRun();
      const { salvaged, logs } = await salvageOnce(exec, []);
      expect(salvaged).toEqual([
        expect.objectContaining({ run_id: RUN, pushed: [], kept: true, errors: [expect.stringContaining(why)] }),
      ]);
      expect(logs.join('\n')).toMatch(new RegExp(`${why}.*; the session dir is kept for another try`));
      expect(logs.join('\n')).not.toContain('nothing to salvage');
      expect(order).not.toContain(`release ${RUN}`);
      expect(existsSync(stateFile())).toBe(true);
      order = [];
      const again = await salvageOnce('VIBEM_AUTOCOMMIT c1\n', [{ sha: 'c1', message: 'WIP' }]);
      expect(again.salvaged[0]).toMatchObject({ errors: [], pushed: [{ repo: 'workspace' }] });
      expect(again.salvaged[0]!.kept).toBeUndefined();
      expect(order).toContain(`release ${RUN}`);
      expect(existsSync(stateFile())).toBe(false);
    });

    it('commits the run made are pushed and reported, the dir is still kept', async () => {
      await dyingRun();
      const { salvaged } = await salvageOnce('VIBEM_AUTOCOMMIT error disk full\n', [{ sha: 'c1', message: 'feat' }]);
      expect(order).toContain(`push ${RUN} workspace ${branch} salvage-push`);
      expect(salvaged[0]).toMatchObject({ kept: true, pushed: [{ repo: 'workspace', commits: [{ sha: 'c1' }] }] });
      expect(order).not.toContain(`release ${RUN}`);
      expect(existsSync(stateFile())).toBe(true);
    });
  });

  it('a master that refuses the salvage (not lost here, too old): no push, the dir goes, no report', async () => {
    await dyingRun();
    const rt = new FakeRuntime();
    rt.script({ hang: true, exec: () => 'VIBEM_AUTOCOMMIT none\n' });
    const next = executorWith(rt);
    const salvaged: unknown[] = [];
    next.attach({
      ...channel,
      reportRun: (msg) => (msg.type === 'run.salvaged' ? salvaged.push(msg) : undefined),
      requestSecrets: () =>
        Promise.reject(
          Object.assign(new Error('run is succeeded; secrets are only delivered to active runs'), {
            code: 'forbidden',
          }),
        ),
    });
    await next.reapOrphans();
    // The workspace release is recorded before the run state is dropped (VM-633): wait for both.
    await until(() => order.includes(`release ${RUN}`) && !existsSync(stateFile()));
    expect(order.some((o) => o.startsWith('push'))).toBe(false);
    expect(salvaged).toEqual([]);
  });

  it('real git: a restarted node pushes the run branch with its commits plus a WIP commit of the leftovers, then removes the dir', async () => {
    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv }).trim();
    const remotes = join(tmp, 'remotes');
    mkdirSync(remotes, { recursive: true });
    const bare = join(remotes, 'ws.git');
    git(remotes, 'init', '--quiet', '--bare', '-b', 'main', bare);
    const seed = join(remotes, 'seed');
    git(remotes, 'init', '--quiet', '-b', 'main', seed);
    writeFileSync(join(seed, 'README.md'), 'seed\n');
    git(seed, 'add', '-A');
    git(seed, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'seed');
    git(seed, 'push', '--quiet', bare, 'main');
    const mainBefore = git(bare, 'rev-parse', 'main');
    const wm = new WorkspaceManager(join(tmp, 'workspaces'), undefined, { protocols: ['file'] });
    const real = (rt: FakeRuntime) =>
      new RunExecutor({
        runtime: rt,
        workspace: wm,
        dataDir: data,
        locks,
        adapters: { codex: new CodexAdapter() },
        image: 'img',
        masterUrl: 'http://m',
        runStateDir: join(tmp, 'run-state'),
        salvageRetryMs: [10],
        stopGraceMs: 10,
      });
    const before = new FakeRuntime();
    before.script({ hang: true });
    const dead = real(before);
    dead.attach({ ...channel, requestSecrets: () => Promise.resolve({}) });
    await dead.start(run({ repos: [{ ...repo, remote: bare }] }));
    await until(() => existsSync(stateFile()));
    const dir = (JSON.parse(readFileSync(stateFile(), 'utf8')) as { ws: { dir: string } }).ws.dir;
    // The agent committed some work, left more uncommitted (a change and a new file), and the node process died.
    writeFileSync(join(dir, 'README.md'), 'committed\n');
    git(dir, '-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '--quiet', '-am', 'feat: half done');
    writeFileSync(join(dir, 'README.md'), 'committed\nand more\n');
    writeFileSync(join(dir, 'new.txt'), 'untracked\n');
    // Git was killed in the middle of a commit: its locks are still there (VM-2256).
    const staleLocks = ['index.lock', 'HEAD.lock', `refs/heads/${branch}.lock`].map((f) => join(dir, '.git', f));
    for (const f of staleLocks) writeFileSync(f, '');
    // The next node process: the WIP commit runs the real auto-commit script (here on the host, in tests only).
    const rt = new FakeRuntime();
    rt.script({
      hang: true,
      exec: (argv) => execFileSync(argv[0]!, argv.slice(1), { encoding: 'utf8', env: gitEnv }),
    });
    const next = real(rt);
    const salvaged: { pushed: { commits: { message: string }[] }[] }[] = [];
    next.attach({
      ...channel,
      reportRun: (msg) => (msg.type === 'run.salvaged' ? salvaged.push(msg) : undefined),
      requestSecrets: () => Promise.resolve({}),
    });
    await next.reapOrphans();
    await until(() => salvaged.length > 0, 20_000);
    expect(git(bare, 'log', '--format=%s', branch).split('\n')).toEqual([
      `WIP from lost run ${RUN} 1`,
      'feat: half done',
      'seed',
    ]);
    expect(git(bare, 'show', `${branch}:README.md`)).toBe('committed\nand more');
    expect(git(bare, 'show', `${branch}:new.txt`)).toBe('untracked');
    expect(git(bare, 'rev-parse', 'main')).toBe(mainBefore);
    expect(salvaged[0]!.pushed[0]!.commits.map((c) => c.message)).toEqual([
      `WIP from lost run ${RUN} 1`,
      'feat: half done',
    ]);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(stateFile())).toBe(false);
  });

  it('a run that ends normally leaves no bookkeeping behind', async () => {
    const rt = new FakeRuntime();
    rt.script({ output: [], exitCode: 0 });
    const ex = executorWith(rt);
    ex.attach(channel);
    await ex.start(run({ repos: [repo, ref] }));
    await until(() => exitReport() !== undefined);
    expect(existsSync(stateFile())).toBe(false);
  });

  describe('re-adoption of running Docker runs (VM-1661)', () => {
    /** Docker-like run containers that outlive the node process: a later executor adopts them by id. */
    class Containers implements Runtime {
      constructor(readonly name = 'docker') {}
      readonly capabilities = {
        isolation: 'container' as const,
        resourceLimits: true,
        networkPolicy: true,
        gpu: false,
        inspect: true,
      };
      readonly boxes = new Map<
        string,
        {
          runId: string;
          labels: Record<string, string>;
          log: string[];
          exit?: RuntimeExit;
          wake: Set<() => void>;
          /** Live input written to the session (VM-1673). */
          input: string[];
          stdinRelay?: RuntimeSpecLike['stdinRelay'];
        }
      >();
      /** What each adoption was asked for (VM-1673). */
      readonly adopted: { id: string; skipLines?: number; cursor?: string; stdinDir?: string }[] = [];
      private n = 0;
      /** Bumped when the node process "dies": its handles never see more output. */
      private generation = 0;
      start(spec: RuntimeSpecLike): Promise<RuntimeHandle> {
        const id = `c${++this.n}`;
        this.boxes.set(id, {
          runId: spec.runId,
          labels: { ...spec.labels },
          log: [],
          wake: new Set(),
          input: [],
          ...(spec.stdinRelay ? { stdinRelay: spec.stdinRelay } : {}),
        });
        return Promise.resolve(this.handle(id, 0, spec.stdinOpen === true));
      }
      print(id: string, ...lines: string[]): void {
        this.boxes.get(id)!.log.push(...lines);
        this.notify(id);
      }
      finish(id: string, exitCode: number): void {
        this.boxes.get(id)!.exit ??= { exitCode, killed: false };
        this.notify(id);
      }
      detachAll(): void {
        this.generation++;
      }
      list(): Promise<RuntimeInstance[]> {
        return Promise.resolve(
          [...this.boxes].map(([id, b]) => ({
            id,
            runId: b.runId,
            state: b.exit ? ('exited' as const) : ('running' as const),
            labels: b.labels,
          })),
        );
      }
      adopt(
        id: string,
        opts: { skipLines?: number; cursor?: string; stdinDir?: string } = {},
      ): Promise<RuntimeHandle & { running: boolean }> {
        if (!this.boxes.has(id)) return Promise.reject(new Error(`no such container: ${id}`));
        this.adopted.push({ id, ...opts });
        // A runtime with a cursor of its own (the host runtime's byte offsets): `at:<n>`.
        const at = /^at:(\d+)$/.exec(opts.cursor ?? '');
        return Promise.resolve(this.handle(id, at ? Number(at[1]) : (opts.skipLines ?? 0), !!opts.stdinDir));
      }
      private notify(id: string): void {
        const box = this.boxes.get(id)!;
        for (const w of box.wake) w();
        box.wake.clear();
      }
      private handle(id: string, skip: number, input = false): RuntimeHandle & { running: boolean } {
        const box = this.boxes.get(id)!;
        let i = skip;
        const host = this.name === 'host';
        const gen = this.generation;
        const alive = () => gen === this.generation;
        const next = () => new Promise<void>((r) => box.wake.add(r));
        const wait = async (): Promise<RuntimeExit> => {
          while (!box.exit) await next();
          return box.exit;
        };
        return {
          id,
          running: !box.exit,
          ...(host ? { cursor: () => `at:${i}` } : {}),
          ...(input
            ? {
                write: (data: string) => {
                  if (!alive()) return false;
                  box.input.push(data);
                  return true;
                },
                endInput: () => undefined,
              }
            : {}),
          async *output() {
            for (;;) {
              if (!alive()) await new Promise(() => undefined);
              if (i < box.log.length) {
                yield box.log[i++]!;
                continue;
              }
              if (box.exit) return;
              await next();
            }
          },
          wait,
          stop: (graceMs: number) => {
            box.exit ??= { exitCode: 130, killed: graceMs === 0, signal: 'SIGINT' };
            this.notify(id);
            return wait();
          },
          exec: () => Promise.resolve('VIBEM_AUTOCOMMIT none\n'),
        };
      }
    }
    type RuntimeSpecLike = Parameters<Runtime['start']>[0];
    const adoptState = () =>
      existsSync(stateFile())
        ? (JSON.parse(readFileSync(stateFile(), 'utf8')) as { adopt?: { lines: number; container: string } }).adopt
        : undefined;
    /** The first node process dies: no more output reaches it and it writes no more state. */
    const die = (ex: RunExecutor, boxes: Containers) => {
      boxes.detachAll();
      for (const e of (
        ex as unknown as { active: Map<string, { track?: { timer?: NodeJS.Timeout } }> }
      ).active.values()) {
        clearInterval(e.track?.timer);
        e.track = undefined;
      }
    };
    async function runningThenDead(boxes: Containers): Promise<void> {
      const first = executorWith(boxes, { adoptSaveMs: 5 });
      const seen: string[] = [];
      first.attach({
        ...channel,
        runEvent: (_id, line) => {
          seen.push(line);
          return Promise.resolve();
        },
      });
      await first.start(run({ repos: [repo, ref] }));
      await until(() => boxes.boxes.size === 1);
      boxes.print('c1', 'one', 'two');
      await until(() => seen.length === 2 && adoptState()?.lines === 2);
      expect(first.adoptableRuns()).toEqual([RUN]);
      // What a later process needs, never a secret of the session env.
      const text = readFileSync(stateFile(), 'utf8');
      expect(text).not.toContain('vbm_run_token');
      expect(text).not.toContain('sk-ant-oat01-x');
      expect(adoptState()?.container).toBe('c1');
      die(first, boxes);
    }

    it('a restarted node takes the container over: listed at once, output after the consumed lines, the run ends normally', async () => {
      const boxes = new Containers();
      await runningThenDead(boxes);
      // Written while no node watched the container.
      boxes.print('c1', 'three');
      const second = executorWith(boxes, { adoptSaveMs: 5, adoptRetryMs: 5 });
      const asked: string[] = [];
      const seen: string[] = [];
      const logged: NodeRunStepMessage[] = [];
      const reported: (NodeRunStatusMessage | NodeRunExitMessage)[] = [];
      const reopened: string[] = [];
      let connected = false;
      second.attach({
        ...channel,
        requestSecrets: (id, opts) => {
          asked.push(`${id} ${opts?.adopt ? 'adopt' : 'start'}`);
          return connected
            ? Promise.resolve(freshCreds)
            : Promise.reject(Object.assign(new Error('not connected'), { code: 'disconnected' }));
        },
        runEvent: (_id, line) => {
          seen.push(line);
          return Promise.resolve();
        },
        reportRun: (msg) =>
          msg.type === 'run.step' ? logged.push(msg) : msg.type === 'run.salvaged' ? undefined : reported.push(msg),
        adoptTranscript: (id) => reopened.push(id),
      });
      expect(await second.adoptRuns()).toEqual([RUN]);
      // Before the agent connects: `hello` lists it, its transcript continues.
      expect(second.activeRuns()).toEqual([RUN]);
      expect(reopened).toEqual([RUN]);
      // The orphan reaping that follows leaves it alone (no salvage of a live run).
      await second.reapOrphans();
      connected = true;
      await until(() => seen.length === 1);
      expect(seen).toEqual(['three']);
      boxes.print('c1', 'four');
      await until(() => seen.length === 2 && adoptState()?.lines === 4);
      boxes.finish('c1', 0);
      await until(() => reported.some((r) => r.type === 'run.exit'));
      expect(seen).toEqual(['three', 'four']);
      expect(new Set(asked)).toEqual(new Set([`${RUN} adopt`]));
      expect(logged.find((s) => s.step === 'session' && s.state === 'warn')?.detail).toMatch(
        /re-adopted .*after output line 2/,
      );
      expect(reported.find((r) => r.type === 'run.exit')).toMatchObject({ exit_code: 0 });
      // Post-run git as for any run, with the credentials the master handed again.
      expect(order).toContain(`push ${RUN} workspace ${branch} salvage-push`);
      expect(order).toContain(`release ${RUN}`);
      expect(order.some((o) => o.startsWith('exec'))).toBe(false);
      expect(existsSync(stateFile())).toBe(false);
      expect(second.activeRuns()).toEqual([]);
    });

    it('a master that ended the run meanwhile refuses it: the container is stopped and the work salvaged', async () => {
      const boxes = new Containers();
      await runningThenDead(boxes);
      const second = executorWith(boxes, { adoptSaveMs: 5 });
      const salvaged: unknown[] = [];
      second.attach({
        ...channel,
        requestSecrets: (_id, opts) =>
          opts?.adopt
            ? Promise.reject(
                Object.assign(new Error('run is lost; secrets are only delivered to active runs'), {
                  code: 'forbidden',
                }),
              )
            : Promise.resolve(freshCreds),
        reportRun: (msg) => (msg.type === 'run.salvaged' ? salvaged.push(msg) : undefined),
      });
      expect(await second.adoptRuns()).toEqual([RUN]);
      await until(() => salvaged.length > 0);
      expect(boxes.boxes.get('c1')!.exit).toMatchObject({ exitCode: 130 });
      expect(second.activeRuns()).toEqual([]);
      expect(order).toContain(`push ${RUN} workspace ${branch} salvage-push`);
      expect(existsSync(stateFile())).toBe(false);
    });

    it('Docker-in-run: the restarted node starts the socket proxy of the run again where the session mounted it', async () => {
      const boxes = new Containers();
      const sessions = join(tmp, 'dir-sessions');
      const withDocker = (extra: Partial<RunExecutorOptions> = {}) => {
        const ex = executorWith(boxes, { adoptSaveMs: 5, adoptRetryMs: 5, ...extra });
        const opts = (ex as unknown as { opts: RunExecutorOptions }).opts;
        const prepare = opts.workspace.prepare.bind(opts.workspace);
        return new RunExecutor({
          ...opts,
          dockerInRun: { daemonSocket: join(tmp, 'no-daemon.sock') },
          workspace: {
            ...opts.workspace,
            prepare: async (input) => ({ ...(await prepare(input)), dir: join(sessions, input.sessionId, 'ws') }),
          },
        });
      };
      const first = withDocker();
      first.attach(channel);
      await first.start(run({ repos: [repo, ref], docker_in_run: { mem_limit_mb: 512 } }));
      const socket = join(sessions, RUN, 'docker', 'docker.sock');
      await until(() => boxes.boxes.size === 1 && existsSync(socket));
      await until(() => adoptState() !== undefined);
      expect(JSON.parse(readFileSync(stateFile(), 'utf8')).adopt.docker).toMatchObject({
        socketPath: socket,
        memLimitMb: 512,
      });
      die(first, boxes);
      // The dead process's listener is gone; its socket file stays behind.
      await (first as unknown as { active: Map<string, { dockerProxy?: { close(): Promise<void> } }> }).active
        .get(RUN)!
        .dockerProxy!.close();
      expect(existsSync(socket)).toBe(false);
      const second = withDocker();
      const reported: (NodeRunStatusMessage | NodeRunExitMessage)[] = [];
      second.attach({
        ...channel,
        requestSecrets: () => Promise.resolve(freshCreds),
        reportRun: (msg) => (msg.type === 'run.exit' ? reported.push(msg) : undefined),
      });
      expect(await second.adoptRuns()).toEqual([RUN]);
      await until(() => existsSync(socket));
      // The proxy listens in readopt(); the run turns adoptable again a few awaits later, when its tracking starts
      // (VM-2213: asserting right after the socket appeared raced that).
      await until(() => second.adoptableRuns().length > 0);
      expect(second.adoptableRuns()).toEqual([RUN]);
      boxes.finish('c1', 0);
      await until(() => reported.length === 1);
      expect(existsSync(socket)).toBe(false);
    });

    it('host runs (VM-1673): a restarted node re-adopts the systemd unit through the host runtime, from its cursor', async () => {
      const boxes = new Containers();
      const units = new Containers('host');
      const first = executorWith(boxes, { adoptSaveMs: 5, hostRuntime: units });
      const seen: string[] = [];
      first.attach({
        ...channel,
        runEvent: (_id, line) => {
          seen.push(line);
          return Promise.resolve();
        },
      });
      await first.start(run({ repos: [repo, ref], runtime: 'host' }));
      await until(() => units.boxes.size === 1);
      expect(first.hostShellOf(RUN)).not.toBeNull();
      units.print('c1', 'one', 'two');
      await until(() => seen.length === 2 && adoptState()?.lines === 2);
      const saved = JSON.parse(readFileSync(stateFile(), 'utf8')).adopt as { cursor?: string; host?: unknown };
      expect(saved.cursor).toBe('at:2');
      expect(saved.host).toEqual(first.hostShellOf(RUN));
      expect(first.adoptableRuns()).toEqual([RUN]);
      die(first, units);
      units.print('c1', 'three');
      const second = executorWith(boxes, { adoptSaveMs: 5, adoptRetryMs: 5, hostRuntime: units });
      const after: string[] = [];
      const reported: NodeRunExitMessage[] = [];
      second.attach({
        ...channel,
        requestSecrets: () => Promise.resolve(freshCreds),
        runEvent: (_id, line) => {
          after.push(line);
          return Promise.resolve();
        },
        reportRun: (msg) => (msg.type === 'run.exit' ? reported.push(msg) : undefined),
      });
      expect(await second.adoptRuns()).toEqual([RUN]);
      // Through the host runtime, from where the dead process stood; Docker is not asked.
      await until(() => units.adopted.length === 1);
      expect(units.adopted).toEqual([{ id: 'c1', skipLines: 2, cursor: 'at:2' }]);
      expect(boxes.adopted).toEqual([]);
      expect(second.hostShellOf(RUN)).toEqual(saved.host);
      await until(() => after.length === 1);
      expect(after).toEqual(['three']);
      units.finish('c1', 0);
      await until(() => reported.length === 1);
      expect(reported[0]).toMatchObject({ exit_code: 0 });
      expect(existsSync(stateFile())).toBe(false);
    });

    it('live input (VM-1673): a session with a stdin relay takes steer again after the restart', async () => {
      const boxes = new Containers();
      const sessions = join(tmp, 'relay-sessions');
      const withRelay = (extra: Partial<RunExecutorOptions> = {}) => {
        const ex = executorWith(boxes, { adoptSaveMs: 5, adoptRetryMs: 5, stdinRelay: true, ...extra });
        const opts = (ex as unknown as { opts: RunExecutorOptions }).opts;
        const prepare = opts.workspace.prepare.bind(opts.workspace);
        return new RunExecutor({
          ...opts,
          workspace: {
            ...opts.workspace,
            prepare: async (input) => ({ ...(await prepare(input)), dir: join(sessions, input.sessionId, 'ws') }),
          },
        });
      };
      const first = withRelay();
      first.attach(channel);
      await first.start(run({ repos: [repo, ref], provider: 'claude', model: 'claude-haiku-5-5' }));
      await until(() => boxes.boxes.size === 1 && adoptState() !== undefined);
      const io = join(sessions, RUN, 'io');
      // The relay dir with its named pipe, mounted into the container; the state names it for the next process.
      expect(boxes.boxes.get('c1')!.stdinRelay).toEqual({ dir: io, target: RUN_STDIN_DIR });
      expect(statSync(join(io, 'stdin')).isFIFO()).toBe(true);
      expect((JSON.parse(readFileSync(stateFile(), 'utf8')).adopt as { stdinDir?: string }).stdinDir).toBe(io);
      // The state is on disk a moment before the session takes input.
      const begun = (first as unknown as { active: Map<string, { startedAt?: number }> }).active;
      await until(() => begun.get(RUN)?.startedAt !== undefined);
      await first.steer(RUN, 'before', 'owner');
      expect(boxes.boxes.get('c1')!.input.at(-1)).toContain('before');
      die(first, boxes);
      const second = withRelay();
      second.attach({ ...channel, requestSecrets: () => Promise.resolve(freshCreds) });
      expect(await second.adoptRuns()).toEqual([RUN]);
      await until(() => boxes.adopted.length === 1);
      expect(boxes.adopted).toEqual([{ id: 'c1', skipLines: 0, stdinDir: io }]);
      // Adoptable again comes a disk write before the session takes input.
      const live = (second as unknown as { active: Map<string, { startedAt?: number }> }).active;
      await until(() => live.get(RUN)?.startedAt !== undefined);
      expect(await second.steer(RUN, 'after the restart', 'owner')).toMatchObject({ delivered: true });
      expect(boxes.boxes.get('c1')!.input.at(-1)).toContain('after the restart');
      boxes.finish('c1', 0);
      await until(() => second.activeRuns().length === 0);
    });

    it('interactive sessions (VM-1673): adopted with a stdin relay and take chat messages after the restart', async () => {
      const boxes = new Containers();
      const sessions = join(tmp, 'chat-sessions');
      const withRelay = (relay: boolean) => {
        const ex = executorWith(boxes, { adoptSaveMs: 5, adoptRetryMs: 5, stdinRelay: relay });
        const opts = (ex as unknown as { opts: RunExecutorOptions }).opts;
        const prepare = opts.workspace.prepare.bind(opts.workspace);
        return new RunExecutor({
          ...opts,
          workspace: {
            ...opts.workspace,
            prepare: async (input) => ({
              ...(await prepare(input)),
              dir: join(sessions, input.sessionId, 'ws'),
              metaDir: join(sessions, input.sessionId, 'meta'),
            }),
          },
        });
      };
      const chat = run({
        repos: [repo, ref],
        provider: 'claude',
        model: 'claude-haiku-5-5',
        interactive: { idle_minutes: 30 },
      });
      const first = withRelay(true);
      first.attach(channel);
      await first.start(chat);
      await until(() => boxes.boxes.size === 1 && adoptState() !== undefined);
      expect(first.adoptableRuns()).toEqual([RUN]);
      die(first, boxes);
      const second = withRelay(true);
      second.attach({ ...channel, requestSecrets: () => Promise.resolve(freshCreds) });
      expect(await second.adoptRuns()).toEqual([RUN]);
      await until(() => second.adoptableRuns().length === 1);
      // Its record is written a moment before the session takes input.
      await vi.waitFor(() => second.input(RUN, 'hello again'), { timeout: 5000, interval: 5 });
      expect(boxes.boxes.get('c1')!.input.at(-1)).toContain('hello again');
      boxes.finish('c1', 0);
      await until(() => second.activeRuns().length === 0);

      // Without the relay an interactive session is not adoptable: it resumes from idle instead.
      await rm(join(tmp, 'run-state'), { recursive: true, force: true });
      const plain = withRelay(false);
      plain.attach(channel);
      await plain.start({ ...chat, id: '01M8A0000000000000000000R3' });
      await until(() => boxes.boxes.size === 2);
      expect(plain.adoptableRuns()).toEqual([]);
      await plain.stop('01M8A0000000000000000000R3', 'test', true);
    });

    it('a container that is gone is not adopted (salvaged by the reaping), and runtimes without adoption record none', async () => {
      const boxes = new Containers();
      await runningThenDead(boxes);
      boxes.boxes.delete('c1');
      const second = executorWith(boxes);
      second.attach(channel);
      expect(await second.adoptRuns()).toEqual([]);
      expect(second.activeRuns()).toEqual([]);
      // A runtime whose sessions die with the node process (the fake one, host units): nothing to adopt.
      await rm(join(tmp, 'run-state'), { recursive: true, force: true });
      const plain = new FakeRuntime();
      plain.script({ hang: true });
      const third = executorWith(plain);
      third.attach(channel);
      await third.start(run({ id: '01M8A0000000000000000000R2', repos: [repo] }));
      await until(() => plain.started.length === 1);
      expect(third.adoptableRuns()).toEqual([]);
      await third.stop('01M8A0000000000000000000R2', 'test', true);
    });
  });
});

describe('resolveRunImage (task VM-298)', () => {
  const access = {
    registry: 'registry.example.com',
    prefix: 'registry.example.com/team/alpha-',
    base_image: 'registry.example.com/team/vibemachine-run:0.9.0',
    username: 'ci',
    password: 'reg-s3cret',
  };
  const source = (over: Partial<RunImageSource> = {}): RunImageSource => ({
    imageExists: () => Promise.resolve(false),
    imagePull: () => Promise.resolve(),
    imageTag: () => Promise.resolve(),
    ...over,
  });

  it('no master image, the same image or no Docker source: the own image, silently', async () => {
    const own = 'vibemachine-run:latest';
    expect(await resolveRunImage({ own, images: source() })).toEqual({ image: own, state: 'ok', detail: null });
    expect(await resolveRunImage({ own, master: own, images: source() })).toMatchObject({ image: own, detail: null });
    expect(await resolveRunImage({ own, master: 'vibemachine-run:prod-1' })).toMatchObject({
      image: own,
      detail: null,
    });
  });

  it("pulls the multi-arch tag, else this architecture's own tag (before the manifest exists)", async () => {
    const pulls: string[] = [];
    const tags: string[] = [];
    const r = await resolveRunImage({
      own: 'vibemachine-run:latest',
      master: 'vibemachine-run:prod-1',
      access,
      arch: 'amd64',
      images: source({
        imagePull: (ref) => {
          pulls.push(ref);
          return ref.endsWith('-amd64') ? Promise.resolve() : Promise.reject(new Error('manifest unknown'));
        },
        imageTag: (a, b) => {
          tags.push(`${a} → ${b}`);
          return Promise.resolve();
        },
      }),
    });
    expect(pulls).toEqual([
      'registry.example.com/team/vibemachine-run:prod-1',
      'registry.example.com/team/vibemachine-run:prod-1-amd64',
    ]);
    expect(tags).toEqual(['registry.example.com/team/vibemachine-run:prod-1-amd64 → vibemachine-run:prod-1']);
    expect(r).toMatchObject({ image: 'vibemachine-run:prod-1', state: 'ok' });
  });

  it('a failed pull is a warning with the reason, the password scrubbed; a failed lookup too', async () => {
    const r = await resolveRunImage({
      own: 'vibemachine-run:latest',
      master: 'vibemachine-run:prod-1',
      access,
      images: source({ imagePull: () => Promise.reject(new Error('unauthorized for ci:reg-s3cret')) }),
    });
    expect(r.image).toBe('vibemachine-run:latest');
    expect(r.state).toBe('warn');
    expect(r.detail).toContain(
      'pulling registry.example.com/team/vibemachine-run:prod-1 failed: unauthorized for ci:***',
    );
    expect(r.detail).not.toContain('reg-s3cret');
    const broken = await resolveRunImage({
      own: 'a:1',
      master: 'b:2',
      images: source({ imageExists: () => Promise.reject(new Error('docker down')) }),
    });
    expect(broken).toMatchObject({ image: 'a:1', state: 'warn' });
    expect(broken.detail).toMatch(/could not look up the master's run image b:2 \(docker down\)/);
  });

  it('a published run image is pulled from where it is published, without credentials (VM-1333)', async () => {
    const pulls: string[] = [];
    const ghcr = 'ghcr.io/vibemachine-hq/vibemachine-run:v0.5.0';
    const r = await resolveRunImage({
      own: 'vibemachine-run:latest',
      master: ghcr,
      access,
      arch: 'arm64',
      images: source({
        imagePull: (ref, auth) => {
          pulls.push(`${ref} ${auth ? 'auth' : 'anonymous'}`);
          return Promise.resolve();
        },
      }),
    });
    expect(pulls).toEqual([`${ghcr} anonymous`]);
    expect(r).toEqual({ image: ghcr, state: 'ok', detail: `pulled the master's run image ${ghcr}` });
  });

  it('a node that cannot reach the published image falls back to the platform registry (VM-1333)', async () => {
    const pulls: string[] = [];
    const ghcr = 'ghcr.io/vibemachine-hq/vibemachine-run:v0.5.0';
    const r = await resolveRunImage({
      own: 'vibemachine-run:latest',
      master: ghcr,
      access,
      images: source({
        imagePull: (ref) => {
          pulls.push(ref);
          return ref === ghcr ? Promise.reject(new Error('dial tcp: lookup ghcr.io: no such host')) : Promise.resolve();
        },
      }),
    });
    expect(pulls).toEqual([ghcr, 'registry.example.com/team/vibemachine-run:v0.5.0']);
    expect(r).toMatchObject({ image: ghcr, state: 'ok' });
    const none = await resolveRunImage({
      own: 'vibemachine-run:latest',
      master: ghcr,
      images: source({ imagePull: () => Promise.reject(new Error('no such host')) }),
    });
    expect(none.state).toBe('warn');
    expect(none.detail).toContain(`pulling ${ghcr} failed: no such host`);
  });
});

describe('readProxyUrl (VM-237)', () => {
  it('builds the proxy URL from the run master URL; nothing without a path and a token', () => {
    const env = { VIBEM_GIT_PROXY: '/git-proxy', VIBEM_GIT_TOKEN: 'vgr_x' };
    expect(readProxyUrl('http://10.0.1.5:3200', env)).toBe('http://10.0.1.5:3200/git-proxy');
    expect(readProxyUrl('http://master:3200/base/', env)).toBe('http://master:3200/base/git-proxy');
    expect(readProxyUrl('http://master:3200', { VIBEM_GIT_PROXY: '/git-proxy' })).toBeUndefined();
    expect(readProxyUrl('http://master:3200', { VIBEM_GIT_TOKEN: 'vgr_x' })).toBeUndefined();
    expect(readProxyUrl('http://master:3200', { ...env, VIBEM_GIT_PROXY: '//evil.test/x' })).toBeUndefined();
    expect(readProxyUrl('not a url', env)).toBeUndefined();
  });

  it('every run type (VM-804): VIBEM_GIT_READ_PROXY + VIBEM_GIT_READ_TOKEN, next to a provider VIBEM_GIT_TOKEN', () => {
    const env = { VIBEM_GIT_READ_PROXY: '/git-proxy', VIBEM_GIT_READ_TOKEN: 'vgr_x', VIBEM_GIT_TOKEN: 'provider' };
    expect(readProxyUrl('https://master:3200', env)).toBe('https://master:3200/git-proxy');
    expect(readProxyPath({ VIBEM_GIT_READ_PROXY: '/git-proxy' })).toBeUndefined();
    // A provider token alone never pairs with the new path.
    expect(readProxyPath({ VIBEM_GIT_READ_PROXY: '/git-proxy', VIBEM_GIT_TOKEN: 'provider' })).toBeUndefined();
    expect(readProxyPath({ ...env, VIBEM_GIT_READ_PROXY: '//evil.test/x' })).toBeUndefined();
  });
});

describe('commandRuns (VM-966)', () => {
  it('finds a command inside the shell line that runs it, quoted again; not a different command', () => {
    const loop = 'until ! pgrep -f "tsc -b" >/dev/null; do sleep 3; done';
    expect(
      commandRuns(
        `/bin/bash -c -l source /tmp/s && eval 'until ! pgrep -f "tsc -b" >/dev/null; do sleep 3; done'`,
        loop,
      ),
    ).toBe(true);
    expect(commandRuns(`bash -c "eval 'pnpm   e2e' < /dev/null"`, 'pnpm e2e')).toBe(true);
    expect(commandRuns('node /usr/bin/claude -p', 'pnpm e2e')).toBe(false);
    expect(commandRuns('anything', '   ')).toBe(false);
  });
});
