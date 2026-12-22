// Runs clone their repos themselves (task VM-952, part 2 of VM-805): for every run type the node hands the run a clone
// plan; the clone step (the run image's script — on the docker runtime in a first container of the run) clones fresh
// from the remote; the agent's container gets no mirror mount and its repos no alternates file; a kept session keeps
// its clone. Real git with local bare remotes; the clone step runs the real script on the host, the agent is a fake.
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeCodeAdapter, CodexAdapter } from '@vibem/agent-adapters';
import type { NodeRunExitMessage, NodeRunStepMessage, RuntimeSpec } from '@vibem/shared';
import { FakeRuntime } from '@vibem/shared/testing';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hostGitPath } from '../test/git-path.js';
import { gitSeeds } from '../test/git-seeds.js';
import { CLONE_FAILED_EXIT } from './clone-plan.js';
import { AccountLocks, NodeDataDir } from './data-dir.js';
import {
  hostCloneScript,
  RunExecutor,
  type CloneStepRequest,
  type RunChannel,
  type RunExecutorOptions,
  type RunStart,
} from './runs.js';
import { WorkspaceManager, type PreparedWorkspace, type PrepareInput } from './workspace.js';

const PROJECT = '01M8A0000000000000000000P1';
const codexOutput = readFileSync(
  join(import.meta.dirname, '..', '..', 'agent-adapters', 'test', 'fixtures', 'codex', 'recorded-tool-call.jsonl'),
  'utf8',
)
  .split('\n')
  .filter(Boolean);

let tmp: string;
let remotes: string;
let wsRemote: string;
let data: NodeDataDir;
let reports: NodeRunExitMessage[];
let steps: NodeRunStepMessage[];
let secrets: Record<string, string>;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();

function pushToRemote(files: Record<string, string>, message: string): string {
  const work = join(remotes, 'ws-seed');
  for (const [f, c] of Object.entries(files))
    execFileSync('sh', ['-c', 'printf %s "$2" > "$1"', 'sh', join(work, f), c]);
  git(work, 'add', '-A');
  git(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', message);
  git(work, 'push', '--quiet', wsRemote, 'main');
  return git(work, 'rev-parse', 'HEAD');
}

const channel = (): RunChannel => ({
  requestSecrets: () => Promise.resolve(secrets),
  runEvent: () => Promise.resolve(),
  closeRun: () => Promise.resolve(),
  reportRun: (msg) => {
    if (msg.type === 'run.step') steps.push(msg);
    else if (msg.type === 'run.exit') reports.push(msg);
  },
});

function run(id: string, extra: Partial<RunStart> = {}): RunStart {
  return {
    id,
    project_id: PROJECT,
    project_slug: 'alpha',
    mode: 'dev',
    provider: 'codex',
    model: 'gpt-6-luna',
    effort: 'low',
    as_root: false,
    prompt: 'Say hi.',
    resume_session: null,
    branch: `vibem/run-${id}`,
    max_run_minutes: 5,
    resources: { mem_limit_mb: 1024, cpus: 1, pids: 256 },
    network: { policy: 'full', allow: [] },
    account: null,
    repos: [
      {
        name: 'workspace',
        role: 'workspace',
        remote: wsRemote,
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

/** What the agent's container found when it started (the session as the agent sees it). */
interface AgentView {
  spec: RuntimeSpec;
  alternates: boolean;
  mirrors: boolean;
  /** The session's state says the run cloned it (else the node did). */
  cloned: boolean;
  head: string;
  files: string[];
}

/** A fake runtime that notes the session's state when the agent's container starts. */
class ViewingRuntime extends FakeRuntime {
  readonly views: AgentView[] = [];
  override start(spec: RuntimeSpec) {
    if (!spec.runId.endsWith('-clone') && existsSync(join(spec.cwd, '.git'))) {
      this.views.push({
        spec,
        alternates: existsSync(join(spec.cwd, '.git', 'objects', 'info', 'alternates')),
        // `<root>/<slug>/sessions/<id>/ws` → `<root>/<slug>/mirrors`
        mirrors: existsSync(join(spec.cwd, '..', '..', '..', 'mirrors')),
        cloned: /"cloned": true/.test(
          existsSync(join(spec.cwd, '..', 'state.json'))
            ? readFileSync(join(spec.cwd, '..', 'state.json'), 'utf8')
            : '',
        ),
        head: git(spec.cwd, 'rev-parse', 'HEAD'),
        files: git(spec.cwd, 'ls-files').split('\n'),
      });
    }
    return super.start(spec);
  }
}

/** The clone step as the run image's entrypoint runs it, here as a host process with only the session env. */
function hostCloneStep(calls: CloneStepRequest[]): RunExecutorOptions['cloneStep'] {
  return (req, line) => {
    calls.push(req);
    return new Promise((resolve) => {
      execFile(
        process.execPath,
        [hostCloneScript()!, req.ws.clone!.path],
        {
          env: {
            PATH: hostGitPath(),
            HOME: tmp,
            GIT_CONFIG_NOSYSTEM: '1',
            ...req.ws.env,
            VIBEM_GIT_READ_TOKEN: req.secrets.VIBEM_GIT_READ_TOKEN ?? '',
          },
        },
        (err, _out, stderr) => {
          for (const l of stderr.split('\n')) if (l) line(l);
          resolve(err ? CLONE_FAILED_EXIT : 0);
        },
      );
    });
  };
}

function executor(
  runtime: FakeRuntime,
  wm: WorkspaceManager,
  extra: Partial<RunExecutorOptions> = {},
  workspace: Partial<RunExecutorOptions['workspace']> = {},
): RunExecutor {
  const ex = new RunExecutor({
    runtime,
    workspace: {
      prepare: (input) => wm.prepare(input),
      afterClone: (input, ws, result) => wm.afterClone(input, ws, result),
      commits: (...a) => wm.commits(...a),
      changedPaths: (...a) => wm.changedPaths(...a),
      push: (...a) => wm.push(...a),
      release: (...a) => wm.release(...a),
      ...workspace,
    },
    dataDir: data,
    locks: new AccountLocks(data.path('locks')),
    adapters: { claude: new ClaudeCodeAdapter(), codex: new CodexAdapter() },
    image: 'vibemachine-run:dev',
    masterUrl: 'http://master:3100',
    nodeId: 'NODE1',
    accountWaitMs: 200,
    stopGraceMs: 10,
    ...extra,
  });
  ex.attach(channel());
  return ex;
}

const until = async (cond: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
};
const exitOf = (id: string) => reports.find((r) => r.run_id === id);

const seeds = gitSeeds();
afterAll(() => seeds.cleanup());

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-runclone-'));
  remotes = join(tmp, 'remotes');
  execFileSync('mkdir', ['-p', remotes]);
  // `ws.git` and its work clone `ws-seed` (one commit "seed" with a.md), built once per file and copied (VM-1496).
  wsRemote = seeds.copy(remotes, 'ws', { 'a.md': 'a\n' });
  data = new NodeDataDir(join(tmp, 'data'), { homes: [join(tmp, 'home')] });
  await data.init();
  reports = [];
  steps = [];
  // The master's git proxy and the run's read token (VM-804): the run can clone itself.
  secrets = { VIBEM_TOKEN: 'vbm_run_token', VIBEM_GIT_PROXY: '/git-proxy', VIBEM_GIT_READ_TOKEN: 'vgr_run' };
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

/** Every run type (SPEC §6): the node prepares them all the same way. */
const RUN_TYPES: { type: string; extra: Partial<RunStart> }[] = [
  { type: 'dev', extra: { mode: 'dev' } },
  { type: 'test', extra: { mode: 'test' } },
  { type: 'merge', extra: { mode: 'merge' } },
  { type: 'research', extra: { mode: 'research' } },
  { type: 'design', extra: { mode: 'design' } },
  { type: 'parallel test', extra: { mode: 'test' } },
  { type: 'chat', extra: { mode: 'chat' } },
  { type: 'project controller', extra: { mode: 'controller' } },
  { type: 'global controller', extra: { mode: 'controller', project_slug: 'vibem-global' } },
];

describe('runs clone their repos themselves (VM-952)', () => {
  it.each(RUN_TYPES)(
    '$type: a fresh clone, no alternates file, no mirror mount, no checkout of another run',
    async ({ extra }) => {
      const root = join(tmp, 'nodes');
      const wm = new WorkspaceManager(root, undefined, { protocols: ['file'] });
      const runtime = new ViewingRuntime('fake');
      const calls: CloneStepRequest[] = [];
      const ex = executor(runtime, wm, { cloneStep: hostCloneStep(calls) });
      const slug = extra.project_slug ?? 'alpha';
      const ids = ['01M8A00000000000000000CLA1', '01M8A00000000000000000CLA2'];
      const heads: string[] = [];
      for (const [i, id] of ids.entries()) {
        heads.push(pushToRemote({ [`f${i}.md`]: `${i}\n` }, `before ${id}`));
        runtime.script({ output: codexOutput, exitCode: 0 });
        await ex.start(run(id, { ...extra, ...(extra.mode === 'chat' ? { branch: `vibem/chat-${id}` } : {}) }));
        await until(() => !!exitOf(id));
        expect(exitOf(id)?.outcome, exitOf(id)?.reason ?? '').toBe('succeeded');
      }
      expect(calls.map((c) => c.run.id)).toEqual(ids);
      expect(runtime.views).toHaveLength(2);
      for (const [i, view] of runtime.views.entries()) {
        // The clone is the run's own, of the remote as it was at the start.
        expect(view.head).toBe(heads[i]);
        expect(view.alternates).toBe(false);
        expect(view.cloned).toBe(true);
        expect(view.spec.cwd).toBe(join(root, slug, 'sessions', ids[i]!, 'ws'));
        expect(view.spec.mounts?.some((m) => /mirrors/.test(m.source))).toBe(false);
        expect(view.spec.env.VIBEM_CLONE_PLAN).toBeUndefined();
      }
      // No node mirror at all (VM-955): post-run git stages in the session's own repo.
      expect(runtime.views[0]!.mirrors).toBe(false);
      // The second run's checkout is not the first's.
      expect(runtime.views[1]!.files).toContain('f1.md');
      expect(runtime.views[0]!.files).not.toContain('f1.md');
      // The clone is the run's workspace step.
      const ws = steps.filter((s) => s.run_id === ids[0] && s.step === 'workspace');
      expect(ws.map((s) => s.state)).toEqual(['started', 'ok']);
    },
  );

  it('docker: the clone step is a first container of the run with the session mounts, secrets and network; the agent container follows', async () => {
    const runtime = new FakeRuntime('docker');
    const prepared: PrepareInput[] = [];
    const finished: string[] = [];
    const ws = (id: string, clone: boolean): PreparedWorkspace => ({
      sessionId: id,
      dir: `/n/alpha/sessions/${id}/ws`,
      metaDir: `/n/alpha/sessions/${id}/meta`,
      mounts: [
        { source: `/n/alpha/sessions/${id}/ws`, target: `/n/alpha/sessions/${id}/ws`, readonly: false },
        { source: `/n/alpha/sessions/${id}/meta`, target: `/n/alpha/sessions/${id}/meta`, readonly: true },
      ],
      user: '1000:1000',
      repos: [
        {
          name: 'workspace',
          role: 'workspace',
          dir: `/n/alpha/sessions/${id}/ws`,
          branch: `vibem/run-${id}`,
          base: '',
          readonly: false,
          pushAllowed: false,
        },
      ],
      env: { GIT_CONFIG_GLOBAL: `/n/alpha/sessions/${id}/meta/gitconfig`, GIT_TERMINAL_PROMPT: '0' },
      ...(clone
        ? {
            clone: {
              path: `/n/alpha/sessions/${id}/meta/clone-plan.json`,
              plan: { version: 1 as const, branch: `vibem/run-${id}`, repos: [] },
            },
          }
        : {}),
    });
    const wm = new WorkspaceManager(join(tmp, 'nodes'));
    const ex = executor(
      runtime,
      wm,
      {},
      {
        prepare: (input) => {
          prepared.push(input);
          return Promise.resolve(ws(input.sessionId, input.clone === true));
        },
        afterClone: (_input, w, result) => {
          finished.push(result.repos.map((r) => `${r.name}@${r.base}`).join(','));
          const { clone: _c, ...rest } = w;
          return Promise.resolve({
            ...rest,
            repos: rest.repos.map((r) => ({ ...r, base: 'c'.repeat(40) })),
            fetched: [{ repo: 'lib', branch: 'main', before: null, after: 'd'.repeat(40), new_commits: null }],
          });
        },
        commits: () => Promise.resolve([]),
        release: () => Promise.resolve(),
      },
    );
    const id = '01M8A00000000000000000DCK1';
    // A master whose proxy serves SSH remotes (VM-960) and a project with an SSH repo: the node's proxy token
    // (VM-963) stays node-side; no deploy key reaches the node at all.
    secrets = {
      ...secrets,
      VIBEM_GIT_READ_PROXY_SSH: '1',
      VIBEM_GIT_NODE_PROXY_TOKEN: 'vgn_node-only-token',
      VIBEM_GIT_NODE_PROXY: '/git-proxy',
    };
    runtime.script({
      output: [
        'vibem: clone: started 1 repo(s)',
        `vibem: clone: repo {"name":"workspace","base":"${'c'.repeat(40)}","ms":120}`,
        'vibem: clone: ok 150',
      ],
      exitCode: 0,
    });
    runtime.script({ output: codexOutput, exitCode: 0 });
    await ex.start(run(id, { image: 'vibemachine-run:test' }));
    await until(() => !!exitOf(id));
    expect(exitOf(id)?.outcome, exitOf(id)?.reason ?? '').toBe('succeeded');
    expect(prepared[0]!.clone).toBe(true);
    expect(prepared[0]!.readProxySsh).toBe(true);
    // The node's own git (post-run push) reaches SSH repos through the proxy with it.
    expect(prepared[0]!.ssh?.token).toBe('vgn_node-only-token');
    expect(prepared[0]!.ssh?.url).toMatch(/\/git-proxy$/);
    expect(finished).toEqual([`workspace@${'c'.repeat(40)}`]);
    const [clone, agent] = runtime.started;
    expect(clone!.runId).toBe(`${id}-clone`);
    expect(clone!.image).toBe('vibemachine-run:test');
    expect(clone!.argv).toEqual(['true']);
    expect(clone!.env.VIBEM_CLONE_PLAN).toBe(`/n/alpha/sessions/${id}/meta/clone-plan.json`);
    expect(clone!.env.GIT_CONFIG_GLOBAL).toBe(`/n/alpha/sessions/${id}/meta/gitconfig`);
    // The read token travels as a secret (stdin), never in the container config.
    expect(clone!.secretEnv?.VIBEM_GIT_READ_TOKEN).toBe('vgr_run');
    expect(clone!.env.VIBEM_GIT_READ_TOKEN).toBeUndefined();
    expect(clone!.mounts).toEqual(ws(id, false).mounts);
    expect(clone!.user).toBe('1000:1000');
    expect(clone!.labels?.['vibem.run']).toBe(id);
    // The real run id plus the step (VM-1568): the master's orphan sweeper keeps it while the run is active.
    expect(clone!.labels?.['vibem.step']).toBe('clone');
    expect(agent!.runId).toBe(id);
    expect(agent!.env.VIBEM_CLONE_PLAN).toBeUndefined();
    expect(agent!.mounts?.some((m) => /mirrors/.test(m.source))).toBe(false);
    // The node token reaches no container of the run (VM-963).
    for (const c of [clone!, agent!])
      expect(JSON.stringify([c.env, c.secretEnv ?? {}])).not.toMatch(/vgn_node-only-token|VIBEM_GIT_NODE_PROXY/);
    // One workspace step: started, then ok with what the fetch brought (VM-772).
    const w = steps.filter((s) => s.step === 'workspace');
    expect(w.map((s) => s.state)).toEqual(['started', 'ok']);
    expect(w[1]!.fetched?.[0]?.repo).toBe('lib');
  });

  it('a failed clone fails the run at start with the reason and fix hint; the agent never starts', async () => {
    const runtime = new FakeRuntime('docker');
    const root = join(tmp, 'nodes');
    const ex = executor(runtime, new WorkspaceManager(root, undefined, { protocols: ['file'] }));
    const id = '01M8A00000000000000000FAL1';
    runtime.script({
      output: [
        'vibem: clone: started 1 repo(s)',
        'vibem: clone: failed 40 {"repo":"workspace","error":"fatal: Authentication failed","hint":"The run\'s git read token was refused."}',
      ],
      exitCode: CLONE_FAILED_EXIT,
    });
    await ex.start(run(id, { image: 'vibemachine-run:test' }));
    await until(() => !!exitOf(id));
    expect(exitOf(id)?.outcome).toBe('failed');
    expect(exitOf(id)?.reason).toBe('clone failed (workspace): fatal: Authentication failed');
    expect(runtime.started).toHaveLength(1);
    const failed = steps.find((s) => s.step === 'workspace' && s.state === 'failed');
    expect(failed?.output).toContain('git read token was refused');
  });

  it('without the git proxy (an older master) or a way to clone, the node prepares the repos as before', async () => {
    secrets = { VIBEM_TOKEN: 'vbm_run_token' };
    const root = join(tmp, 'nodes');
    const runtime = new ViewingRuntime('fake');
    const ex = executor(runtime, new WorkspaceManager(root, undefined, { protocols: ['file'] }));
    const id = '01M8A00000000000000000OLD1';
    runtime.script({ output: codexOutput, exitCode: 0 });
    await ex.start(run(id));
    await until(() => !!exitOf(id));
    // The node cloned the session itself (VM-955): no alternates, no mirror, nothing shared mounted.
    expect(runtime.views[0]!.cloned).toBe(false);
    expect(runtime.views[0]!.alternates).toBe(false);
    expect(runtime.views[0]!.mirrors).toBe(false);
    expect(runtime.views[0]!.spec.mounts?.some((m) => /mirrors/.test(m.source))).toBe(false);
  });

  it('sessions as node child processes (scripted replay, VM-1546): the clone step runs on the node, no container', async () => {
    const root = join(tmp, 'nodes');
    const runtime = new ViewingRuntime('scripted');
    const ex = executor(runtime, new WorkspaceManager(root, undefined, { protocols: ['file'] }), {
      sessionsInProcess: true,
    });
    const id = '01M8A00000000000000000PRC1';
    const head = pushToRemote({ 'p.md': 'p\n' }, 'before the scripted run');
    runtime.script({ output: codexOutput, exitCode: 0 });
    await ex.start(run(id));
    await until(() => !!exitOf(id));
    expect(exitOf(id)?.outcome, exitOf(id)?.reason ?? '').toBe('succeeded');
    // The run cloned its workspace itself (the host clone script), no `-clone` container started.
    expect(runtime.started.map((s) => s.runId)).not.toContain(`${id}-clone`);
    expect(runtime.views[0]!.cloned).toBe(true);
    expect(runtime.views[0]!.head).toBe(head);
  });

  it('a run image without the clone step (older than VM-951): the node prepares the repos itself', async () => {
    const root = join(tmp, 'nodes');
    const runtime = new ViewingRuntime('docker');
    const logs: string[] = [];
    const ex = executor(runtime, new WorkspaceManager(root, undefined, { protocols: ['file'] }), {
      log: (m) => logs.push(m),
    });
    const id = '01M8A00000000000000000IMG1';
    runtime.script({ output: [], exitCode: 0 });
    runtime.script({ output: codexOutput, exitCode: 0 });
    await ex.start(run(id, { image: 'vibemachine-run:old' }));
    await until(() => !!exitOf(id));
    expect(exitOf(id)?.outcome, exitOf(id)?.reason ?? '').toBe('succeeded');
    expect(runtime.started.map((s) => s.runId)).toEqual([`${id}-clone`, id]);
    // The node cloned the session itself (VM-955): no alternates, no mirror, nothing shared mounted.
    expect(runtime.views[0]!.cloned).toBe(false);
    expect(runtime.views[0]!.alternates).toBe(false);
    expect(runtime.views[0]!.mirrors).toBe(false);
    expect(runtime.views[0]!.spec.mounts?.some((m) => /mirrors/.test(m.source))).toBe(false);
    expect(logs.join('\n')).toMatch(/has no clone step; the node prepares the repos/);
  });

  it('VM-1560: two concurrent clones of the same repo both finish, and a third right after them', async () => {
    const root = join(tmp, 'nodes');
    const runtime = new ViewingRuntime('fake');
    const calls: CloneStepRequest[] = [];
    const ex = executor(runtime, new WorkspaceManager(root, undefined, { protocols: ['file'] }), {
      cloneStep: hostCloneStep(calls),
    });
    const head = pushToRemote({ 'c.md': 'c\n' }, 'before the concurrent runs');
    const [a, b, c] = ['01M8A00000000000000000CCR1', '01M8A00000000000000000CCR2', '01M8A00000000000000000CCR3'];
    runtime.script({ output: codexOutput, exitCode: 0 });
    runtime.script({ output: codexOutput, exitCode: 0 });
    runtime.script({ output: codexOutput, exitCode: 0 });
    // Half a second apart in production; here at once.
    await Promise.all([ex.start(run(a!)), ex.start(run(b!))]);
    await until(() => !!exitOf(a!) && !!exitOf(b!));
    await ex.start(run(c!));
    await until(() => !!exitOf(c!));
    for (const id of [a!, b!, c!]) expect(exitOf(id)?.outcome, exitOf(id)?.reason ?? '').toBe('succeeded');
    expect(calls.map((x) => x.run.id).sort()).toEqual([a, b, c]);
    expect(runtime.views.map((v) => v.head)).toEqual([head, head, head]);
    expect(runtime.views.every((v) => v.cloned)).toBe(true);
  });

  it('VM-1560: a clone step without progress fails fast with the stage; it does not block the next clone', async () => {
    const root = join(tmp, 'nodes');
    const runtime = new ViewingRuntime('fake');
    const calls: CloneStepRequest[] = [];
    const real = hostCloneStep(calls);
    const hung = '01M8A00000000000000000HNG1';
    const ex = executor(runtime, new WorkspaceManager(root, undefined, { protocols: ['file'] }), {
      // The first run's clone hangs in the pack (a dead connection): it prints a progress marker, then nothing.
      cloneStep: (req, line) => {
        if (req.run.id !== hung) return real!(req, line);
        line('vibem: clone: started 1 repo(s)');
        line('vibem: clone: progress {"repo":"workspace","stage":"pack"}');
        return new Promise((resolve) => req.signal.addEventListener('abort', () => resolve(143), { once: true }));
      },
      cloneWatch: { idleMs: 200 },
    });
    const next = '01M8A00000000000000000HNG2';
    runtime.script({ output: codexOutput, exitCode: 0 });
    const t0 = Date.now();
    await ex.start(run(hung));
    // The next run starts while the first one hangs.
    await ex.start(run(next));
    await until(() => !!exitOf(hung) && !!exitOf(next));
    expect(Date.now() - t0).toBeLessThan(8000);
    expect(exitOf(hung)?.outcome).toBe('failed');
    expect(exitOf(hung)?.reason).toMatch(
      /^clone failed \(workspace\): the clone step made no progress for 0 s \(workspace, stage: pack\); stopped/,
    );
    const failed = steps.find((s) => s.run_id === hung && s.step === 'workspace' && s.state === 'failed');
    expect(failed?.output).toContain('the run can be retried');
    expect(exitOf(next)?.outcome, exitOf(next)?.reason ?? '').toBe('succeeded');
    // The hung run's agent never started; the next one did.
    expect(runtime.views.map((v) => v.spec.runId)).toEqual([next]);
  });

  it('a kept session (resume) keeps its clone and does not clone again; a new session clones', async () => {
    const root = join(tmp, 'nodes');
    const wm = new WorkspaceManager(root, undefined, { protocols: ['file'] });
    const runtime = new ViewingRuntime('fake');
    const calls: CloneStepRequest[] = [];
    // Interactive sessions stay between turns: here the session is simply not released.
    const ex = executor(runtime, wm, { cloneStep: hostCloneStep(calls) }, { release: () => Promise.resolve() });
    const id = '01M8A00000000000000000KEP1';
    runtime.script({ output: codexOutput, exitCode: 0 });
    await ex.start(run(id, { mode: 'chat', branch: `vibem/chat-${id}` }));
    await until(() => !!exitOf(id));
    const dir = runtime.views[0]!.spec.cwd;
    await writeFile(join(dir, 'turn1.md'), 'turn 1\n');
    git(dir, 'add', 'turn1.md');
    git(dir, '-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '--quiet', '-m', 'turn 1');
    const local = git(dir, 'rev-parse', 'HEAD');
    pushToRemote({ 'later.md': 'x\n' }, 'the remote moves on');
    reports = [];
    runtime.script({ output: codexOutput, exitCode: 0 });
    await ex.start(run(id, { mode: 'chat', branch: `vibem/chat-${id}`, resume_session: 'thread-1' }));
    await until(() => !!exitOf(id));
    expect(calls.map((c) => c.run.id)).toEqual([id]);
    expect(runtime.views[1]!.head).toBe(local);
    expect(runtime.views[1]!.files).not.toContain('later.md');
    const other = '01M8A00000000000000000KEP2';
    runtime.script({ output: codexOutput, exitCode: 0 });
    await ex.start(run(other, { mode: 'chat', branch: `vibem/chat-${other}` }));
    await until(() => !!exitOf(other));
    expect(calls.map((c) => c.run.id)).toEqual([id, other]);
    expect(runtime.views[2]!.files).toContain('later.md');
  });
});

describe('workspace terminals and scripts clone their repos themselves (VM-971)', () => {
  const repos = () => run('01M8A00000000000000000XXXX').repos;

  it('a new terminal and a script clone fresh in a first container: no alternates, no mirror mount', async () => {
    const root = join(tmp, 'nodes');
    const wm = new WorkspaceManager(root, undefined, { protocols: ['file'] });
    const runtime = new ViewingRuntime('fake');
    const calls: CloneStepRequest[] = [];
    // Pass the manager directly so a wrapper cannot hide an unbound afterClone (VM-2335).
    const ex = executor(runtime, wm, { workspace: wm, cloneStep: hostCloneStep(calls) });
    const TERM = '01M8T00000000000000000CLT1';
    const forTerminal = pushToRemote({ 't.md': 't\n' }, 'for the terminal');
    runtime.script({ hang: true });
    const shell = await ex.workspaceShell({
      id: TERM,
      project_id: PROJECT,
      project_slug: 'alpha',
      branch: `vibem/term-${TERM.toLowerCase()}`,
      repos: repos(),
      memory_mb: 512,
    });
    expect(calls.map((c) => [c.run.id, c.run.mode, c.run.resources.mem_limit_mb])).toEqual([[TERM, 'terminal', 512]]);
    const term = runtime.views[0]!;
    expect(term.head).toBe(forTerminal);
    expect(term.alternates).toBe(false);
    expect(term.mirrors).toBe(false);
    expect(term.spec.mounts?.some((m) => /mirrors/.test(m.source))).toBe(false);
    expect(term.spec.env.GIT_CONFIG_GLOBAL).toMatch(/meta\/gitconfig$/);
    await shell.close();

    const SCRIPT = '01M8S00000000000000000CLS1';
    const forScript = pushToRemote({ 's.md': 's\n' }, 'for the script');
    runtime.script({ output: ['deployed'], exitCode: 0 });
    const result = await ex.script({
      id: SCRIPT,
      project_id: PROJECT,
      project_slug: 'alpha',
      command: 'make deploy',
      branch: `vibem/script-${SCRIPT.toLowerCase()}`,
      timeout_s: 60,
      resources: { mem_limit_mb: 256, cpus: 1, pids: 64 },
      repos: repos(),
    });
    expect(result.exit_code, result.output).toBe(0);
    expect(calls.map((c) => [c.run.id, c.run.mode])).toEqual([
      [TERM, 'terminal'],
      [SCRIPT, 'script'],
    ]);
    const script = runtime.views[1]!;
    expect(script.head).toBe(forScript);
    expect(script.alternates).toBe(false);
    expect(script.spec.mounts?.some((m) => /mirrors/.test(m.source))).toBe(false);
  });

  it('a failed clone refuses the terminal; without the proxy token the node prepares the repos as before', async () => {
    const root = join(tmp, 'nodes');
    const wm = new WorkspaceManager(root, undefined, { protocols: ['file'] });
    const runtime = new ViewingRuntime('fake');
    const calls: CloneStepRequest[] = [];
    const failing: RunExecutorOptions['cloneStep'] = (req, line) => {
      calls.push(req);
      line('vibem: clone: started 1 repo(s)');
      line(
        'vibem: clone: failed 40 {"repo":"workspace","error":"fatal: repository not found","hint":"Check the remote."}',
      );
      return Promise.resolve(CLONE_FAILED_EXIT);
    };
    const ex = executor(runtime, wm, { cloneStep: failing });
    const spec = (id: string) => ({
      id,
      project_id: PROJECT,
      project_slug: 'alpha',
      branch: `vibem/term-${id.toLowerCase()}`,
      repos: repos(),
      memory_mb: 512,
    });
    await expect(ex.workspaceShell(spec('01M8T00000000000000000CLT2'))).rejects.toThrow(/clone failed|not found/);
    expect(runtime.started).toHaveLength(0);
    // An older master (no proxy token): no clone step, the node's own checkout.
    secrets = { VIBEM_TOKEN: 'vbm_run_token' };
    runtime.script({ hang: true });
    const shell = await ex.workspaceShell(spec('01M8T00000000000000000CLT3'));
    expect(calls).toHaveLength(1);
    // The node cloned the session itself (VM-955): no alternates, no mirror, nothing shared mounted.
    expect(runtime.views[0]!.cloned).toBe(false);
    expect(runtime.views[0]!.alternates).toBe(false);
    expect(runtime.views[0]!.mirrors).toBe(false);
    expect(runtime.views[0]!.spec.mounts?.some((m) => /mirrors/.test(m.source))).toBe(false);
    await shell.close();
  });
});
