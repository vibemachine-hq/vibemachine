// VM-2477 (from the core bug hunt VM-2222): a sleeping session (chat, controller, run kept on a usage limit) is woken, and
// the node fails before the agent's container starts: Docker is restarting, a network folder is not mounted, or an account
// is being logged in again. The session stays asleep in its folder - the worktree with the commits that were never pushed
// and the CLI's conversation - and the node reports it so (`resume_failed`; SPEC 6.4, 10). Only a stop gives it up.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClaudeCodeAdapter } from '@vibem/agent-adapters';
import { FakeRuntime } from '@vibem/shared/testing';
import type { Runtime } from '@vibem/shared';
import { AccountLocks, NodeDataDir } from './data-dir.js';
import { RunExecutor, type RunChannel, type RunStart } from './runs.js';
import { WorkspaceManager, type WorkspaceRepo } from './workspace.js';

const RUN = '01M8A0000000000000000000R1';
let tmp: string;
let runtime: FakeRuntime;
let docker: { down: boolean };
let locks: AccountLocks;
let ex: RunExecutor;
let exits: { outcome: string; reason?: string | null; session_kept?: true; resume_failed?: true }[];
let session: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'vibem-salv-resume-'));
  const seed = join(tmp, 'remotes/ws');
  mkdirSync(seed, { recursive: true });
  git(seed, 'init', '-q', '-b', 'main');
  writeFileSync(join(seed, 'README.md'), 'ws\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-qm', 'seed');
  const data = new NodeDataDir(join(tmp, 'data'), { homes: [join(tmp, 'home')] });
  await data.init();
  locks = new AccountLocks(data.path('locks'));
  runtime = new FakeRuntime();
  docker = { down: false };
  exits = [];
  const engine = new Proxy(runtime, {
    get: (target, key) => {
      if (key === 'start' && docker.down)
        return () => Promise.reject(new Error('connect ECONNREFUSED /var/run/docker.sock'));
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
    },
  }) as unknown as Runtime;
  const workspace = new WorkspaceManager(join(tmp, 'work'), undefined, { protocols: ['file'] });
  session = join(tmp, 'work/alpha/sessions', RUN);
  ex = new RunExecutor({
    runtime: engine,
    workspace,
    dataDir: data,
    locks,
    adapters: { claude: new ClaudeCodeAdapter() } as never,
    image: 'vibemachine-run:dev',
    masterUrl: 'http://master:3100',
    accountWaitMs: 50,
    stopGraceMs: 10,
    inputQuietMs: 10,
    interactiveIdleMs: 30,
  });
  ex.attach({
    requestSecrets: () => Promise.resolve({ VIBEM_TOKEN: 'vbm_run_token' }), // secret-scan: allow (fake)
    runEvent: () => Promise.resolve(),
    closeRun: () => Promise.resolve(),
    reportRun: (msg: { type: string }) => msg.type === 'run.exit' && exits.push(msg as never),
  } as unknown as RunChannel);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

const chat = (extra: Partial<RunStart> = {}): RunStart =>
  ({
    id: RUN,
    project_id: '01M8A0000000000000000000P1',
    project_slug: 'alpha',
    mode: 'chat',
    provider: 'claude',
    model: 'claude-haiku-5-5',
    effort: 'low',
    as_root: false,
    prompt: 'hello',
    resume_session: null,
    branch: `vibem/run-${RUN}`,
    max_run_minutes: 5,
    resources: { mem_limit_mb: 1024, cpus: 1, pids: 256 },
    network: { policy: 'full', allow: [] },
    account: { id: 'claude-pi', node_login: true },
    interactive: { idle_minutes: 5 },
    repos: [
      {
        name: 'ws',
        role: 'workspace',
        remote: join(tmp, 'remotes/ws'),
        path: '.',
        default_branch: 'main',
        merge_to: 'main',
        readonly: false,
        push_allow: [],
        push_deny: [],
      } satisfies WorkspaceRepo,
    ],
    ...extra,
  }) as RunStart;

const answer = () =>
  runtime.script({
    hang: true,
    output: [JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'hi', session_id: 'S1' })],
    echo: () => [],
    exec: () => 'VIBEM_AUTOCOMMIT none\n',
  });

/** One turn; the session goes to sleep. Then a commit that no push took (the git server was away) is in its folder. */
async function asleep() {
  answer();
  await ex.start(chat());
  await vi.waitFor(() => expect(exits).toHaveLength(1), 4000);
  expect(exits[0]).toMatchObject({ outcome: 'idle' });
  const ws = join(session, 'ws');
  writeFileSync(join(ws, 'plan.md'), 'three days of notes\n');
  git(ws, 'add', '-A');
  git(ws, 'commit', '-qm', 'notes');
}
const wake = async () => {
  const n = exits.length;
  await ex.start(chat({ resume_session: 'S1', prompt: 'go on' }));
  await vi.waitFor(() => expect(exits).toHaveLength(n + 1), 4000);
  return exits[n]!.outcome;
};
const notes = () => {
  const file = join(session, 'ws/plan.md');
  return existsSync(file) ? readFileSync(file, 'utf8') : 'deleted';
};

it('control: a wake-up that works keeps the folder', async () => {
  await asleep();
  answer();
  expect(await wake()).toBe('idle');
  expect(notes()).toBe('three days of notes\n');
});

it('a message that arrives while Docker restarts does not cost the session its folder', async () => {
  await asleep();
  docker.down = true;
  expect(await wake()).toBe('idle');
  expect(exits.at(-1)).toMatchObject({
    resume_failed: true,
    reason: expect.stringContaining('ECONNREFUSED') as string,
  });
  expect(notes()).toBe('three days of notes\n');
  expect(ex.hasKeptSession(RUN)).toBe(true);
  // Docker is back: the next message goes on in the same folder.
  docker.down = false;
  answer();
  expect(await wake()).toBe('idle');
  expect(exits.at(-1)).not.toHaveProperty('resume_failed');
  expect(notes()).toBe('three days of notes\n');
});

it('a run kept on a usage limit stays kept when its wake-up fails', async () => {
  await asleep();
  docker.down = true;
  await ex.start(chat({ mode: 'dev', resume_session: 'S1', interactive: undefined, limit_keep: { after_s: 300 } }));
  await vi.waitFor(() => expect(exits).toHaveLength(2), 4000);
  expect(exits[1]).toMatchObject({ outcome: 'limited', session_kept: true, resume_failed: true });
  expect(notes()).toBe('three days of notes\n');
});

it('a session stopped while it wakes up is over: its folder goes', async () => {
  await asleep();
  const login = await locks.acquire('claude-pi', 'login', { timeoutMs: 1000 });
  await ex.start(chat({ resume_session: 'S1', prompt: 'go on' }));
  await ex.stop(RUN, 'stopped by owner');
  await vi.waitFor(() => expect(exits).toHaveLength(2), 4000);
  await login.release();
  expect(exits[1]).toMatchObject({ outcome: 'stopped', reason: 'stopped by owner' });
  expect(notes()).toBe('deleted');
});

it('a first start that fails is no kept session', async () => {
  docker.down = true;
  await ex.start(chat());
  await vi.waitFor(() => expect(exits).toHaveLength(1), 4000);
  expect(exits[0]).toMatchObject({ outcome: 'failed' });
  expect(existsSync(session)).toBe(false);
});

it('a message that arrives while the account is being logged in again does not cost the session its folder', async () => {
  await asleep();
  const login = await locks.acquire('claude-pi', 'login', { timeoutMs: 1000 });
  await wake();
  await login.release();
  expect(notes()).toBe('three days of notes\n');
});

it('a message that arrives while a required folder of the node is not mounted does not cost the session its folder', async () => {
  await asleep();
  const gone = { source: join(tmp, 'nas'), target: '/mnt/nas', readonly: true, required: true };
  const n = exits.length;
  await ex.start(chat({ resume_session: 'S1', prompt: 'go on', node_mounts: [gone] }));
  await vi.waitFor(() => expect(exits).toHaveLength(n + 1), 4000);
  expect(exits[n]!.reason).toContain('required mount');
  expect(notes()).toBe('three days of notes\n');
});
