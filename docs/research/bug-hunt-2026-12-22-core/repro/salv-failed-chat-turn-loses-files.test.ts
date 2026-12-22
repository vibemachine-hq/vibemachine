// VM-2222: a chat or controller turn that ends with an error - a usage limit, a provider error, a CLI that is killed -
// ends the session. Its container is gone, and only an answered turn gets the helper that commits what is left in the
// worktree (commitAfterExit); post-run git pushes commits only, then the folder is deleted. So the files the agent had
// changed in that turn are lost, with no word to the owner.
// Expected: SPEC 10 (task 501): "Nothing an interactive session (chat, controller) leaves uncommitted is lost".
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClaudeCodeAdapter, CodexAdapter } from '../../../../packages/agent-adapters/src/index.js';
import { FakeRuntime } from '../../../../packages/shared/src/testing/index.js';
import type { Runtime, RuntimeSpec } from '../../../../packages/shared/src/index.js';
import { AccountLocks, NodeDataDir } from '../../../../packages/node/src/data-dir.js';
import { RunExecutor, type RunChannel, type RunStart } from '../../../../packages/node/src/runs.js';
import { WorkspaceManager, type WorkspaceRepo } from '../../../../packages/node/src/workspace.js';

const RUN = '01M8A0000000000000000000R1';
const BRANCH = `vibem/chat-${RUN.toLowerCase()}`;
const fixture = (name: string) =>
  readFileSync(join(import.meta.dirname, '../../../../packages/agent-adapters/test/fixtures/codex', name), 'utf8')
    .split('\n')
    .filter(Boolean);
let tmp: string;
let remote: string;
let runtime: FakeRuntime;
let ex: RunExecutor;
let exits: { outcome: string; reason?: string | null }[];
let session: string;

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
    env,
  }).trim();

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'vibem-salv-turn-'));
  remote = join(tmp, 'remotes/ws');
  mkdirSync(remote, { recursive: true });
  git(remote, 'init', '-q', '-b', 'main');
  writeFileSync(join(remote, 'README.md'), 'ws\n');
  git(remote, 'add', '-A');
  git(remote, 'commit', '-qm', 'seed');
  const data = new NodeDataDir(join(tmp, 'data'), { homes: [join(tmp, 'home')] });
  await data.init();
  runtime = new FakeRuntime();
  exits = [];
  const workspace = new WorkspaceManager(join(tmp, 'work'), undefined, { protocols: ['file'] });
  session = workspace.sessionDir('alpha', RUN);
  // The agent's container writes a file in the worktree; the node's helper (`sleep infinity`) does not.
  const engine = new Proxy(runtime, {
    get: (target, key) => {
      const value = Reflect.get(target, key, target) as unknown;
      if (key === 'start')
        return (spec: RuntimeSpec) => {
          if (spec.argv?.[0] !== 'sleep') writeFileSync(join(session, 'ws/report.md'), 'an hour of work\n');
          return target.start(spec);
        };
      return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
    },
  }) as unknown as Runtime;
  ex = new RunExecutor({
    runtime: engine,
    workspace,
    dataDir: data,
    locks: new AccountLocks(data.path('locks')),
    adapters: { claude: new ClaudeCodeAdapter(), codex: new CodexAdapter() },
    image: 'vibemachine-run:dev',
    masterUrl: 'http://master:3100',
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

/** One turn of a chat; then where the file it wrote is: on the git server, still on the node, or nowhere. */
async function turn(provider: 'codex' | 'claude', output: string[], exitCode: number) {
  runtime.script({ output, exitCode });
  // Any helper the node starts afterwards runs the real auto-commit script in the real worktree.
  for (let i = 0; i < 3; i++)
    runtime.script({
      hang: true,
      exec: (argv) => execFileSync(argv[0]!, argv.slice(1), { cwd: join(session, 'ws'), encoding: 'utf8', env }),
    });
  await ex.start({
    id: RUN,
    project_id: '01M8A0000000000000000000P1',
    project_slug: 'alpha',
    mode: 'chat',
    provider,
    model: provider === 'codex' ? 'gpt-6-luna' : 'claude-haiku-5-5',
    effort: 'low',
    as_root: false,
    prompt: 'write the report',
    resume_session: null,
    branch: BRANCH,
    max_run_minutes: 5,
    resources: { mem_limit_mb: 1024, cpus: 1, pids: 256 },
    network: { policy: 'full', allow: [] },
    account: null,
    interactive: { idle_minutes: 5 },
    repos: [
      {
        name: 'ws',
        role: 'workspace',
        remote,
        path: '.',
        default_branch: 'main',
        merge_to: 'main',
        readonly: false,
        push_allow: [],
        push_deny: [],
      } satisfies WorkspaceRepo,
    ],
  } as unknown as RunStart);
  await vi.waitFor(() => expect(exits).toHaveLength(1), 4000);
  const pushed = () => {
    try {
      return git(remote, 'show', `${BRANCH}:report.md`) === 'an hour of work';
    } catch {
      return false;
    }
  };
  const where = pushed() ? 'pushed' : existsSync(join(session, 'ws/report.md')) ? 'on the node' : 'lost';
  return { outcome: exits[0]!.outcome, where };
}

it('control: an answered Codex turn commits and pushes what it left', async () => {
  const answered = [
    JSON.stringify({ type: 'thread.started', thread_id: 'T1' }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } }),
  ];
  expect(await turn('codex', answered, 0)).toEqual({ outcome: 'idle', where: 'pushed' });
});

it('a Codex chat that hits its usage limit keeps the files of the turn', async () => {
  const end = await turn('codex', fixture('usage-limit.jsonl'), 1);
  expect(end.outcome).toBe('limited');
  expect(end.where).not.toBe('lost');
});

it('a Codex chat whose turn fails with a provider error keeps the files of the turn', async () => {
  const failed = [
    JSON.stringify({ type: 'thread.started', thread_id: 'T1' }),
    JSON.stringify({ type: 'turn.failed', error: { message: 'stream disconnected before completion' } }),
  ];
  const end = await turn('codex', failed, 1);
  expect(end.outcome).toBe('failed');
  expect(end.where).not.toBe('lost');
});

it('a Claude chat whose CLI is killed keeps the files of the turn', async () => {
  const end = await turn('claude', [JSON.stringify({ type: 'system', subtype: 'init', session_id: 'S1' })], 137);
  expect(end.outcome).toBe('failed');
  expect(end.where).not.toBe('lost');
});
