// Real Docker + git check that workspace terminal work survives a node restart (task 498):
//   VIBEM_IT_DOCKER=1 pnpm vitest run packages/node/test/terminal-restart.it.test.ts
// Needs vibemachine-run:dev. A workspace terminal with staged + unstaged changes; (1) a graceful node stop closes it
// (WIP commit + push) and the next node process reports the end; (2) the node process dies without closing it and the
// next one commits the leftovers in a fresh container and pushes them once the master answers. Containers are
// memory-capped, labelled with this run's node id and removed.
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AccountLocks, NodeDataDir } from '../src/data-dir.js';
import { DockerEngine } from '../src/docker/engine.js';
import { DockerRuntime } from '../src/docker/runtime.js';
import { RunExecutor, type SalvagedTerminal, type WorkspaceShellSpec } from '../src/runs.js';
import { closeTerminals, TerminalManager } from '../src/terminals.js';
import { WorkspaceManager, type WorkspaceRepo } from '../src/workspace.js';

const enabled = process.env.VIBEM_IT_DOCKER === '1';
const tag = Math.random()
  .toString(36)
  .slice(2, 8)
  .toUpperCase()
  .replace(/[ILOU]/g, 'X');
const node = `NODERS${tag}`;
const rt = new DockerRuntime({ defaultLimits: { memoryMb: 256, cpus: 1, pids: 128 } });
let tmp: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();

function bareRemote(name: string): string {
  const bare = join(tmp, `${name}.git`);
  execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', bare]);
  const seed = join(tmp, `${name}-seed`);
  execFileSync('git', ['init', '--quiet', '-b', 'main', seed]);
  execFileSync('sh', ['-c', 'echo hi > "$1/README.md"', 'sh', seed]);
  git(seed, 'add', '-A');
  git(seed, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'seed');
  git(seed, 'push', '--quiet', bare, 'main');
  return bare;
}

async function until(cond: () => boolean, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 100));
  }
}

beforeAll(async () => {
  if (enabled) tmp = await mkdtemp(join(tmpdir(), 'vibem-term-restart-it-'));
});
afterAll(async () => {
  if (!enabled) return;
  const ids = execFileSync('docker', ['ps', '-aq', '--filter', `label=vibem.node=${node}`], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  if (ids.length) execFileSync('docker', ['rm', '-f', ...ids], { stdio: 'ignore' });
  await rm(tmp, { recursive: true, force: true });
});

describe.skipIf(!enabled)('workspace terminals across a node restart (task 498)', () => {
  let origin: string;
  let data: NodeDataDir;
  let wm: WorkspaceManager;

  beforeAll(async () => {
    origin = bareRemote('origin');
    wm = new WorkspaceManager(join(tmp, 'workspaces'), undefined, { protocols: ['file'] });
    data = new NodeDataDir(join(tmp, 'data'), { homes: [join(tmp, 'home')] });
    await data.init();
  });

  const repo = (): WorkspaceRepo => ({
    name: 'workspace',
    role: 'workspace',
    remote: origin,
    path: '.',
    default_branch: 'main',
    merge_to: 'main',
    readonly: false,
    push_allow: [],
    push_deny: [],
  });

  function executor(): RunExecutor {
    const ex = new RunExecutor({
      runtime: rt,
      workspace: wm,
      dataDir: data,
      locks: new AccountLocks(data.path('locks')),
      adapters: {},
      image: 'vibemachine-run:dev',
      masterUrl: 'http://127.0.0.1:1',
      nodeId: node,
      stopGraceMs: 1000,
      terminalStateDir: data.path('terminals'),
      salvageRetryMs: [200],
    });
    ex.attach({
      requestSecrets: () => Promise.resolve({}),
      runEvent: () => Promise.resolve(),
      closeRun: () => Promise.resolve(),
      reportRun: () => undefined,
    });
    return ex;
  }

  const spec = (id: string): WorkspaceShellSpec => ({
    id,
    project_id: '01M8A0000000000000000000P1',
    project_slug: 'demo',
    branch: `vibem/term-${id.toLowerCase()}`,
    repos: [repo()] as never,
    memory_mb: 256,
  });

  /** What the owner did in the shell: one staged and one unstaged file. */
  const work = (container: string, dir: string, user: string) =>
    execFileSync('docker', [
      'exec',
      '-u',
      user,
      '-w',
      dir,
      container,
      'sh',
      '-c',
      'echo precious > restart-wip.txt && git add restart-wip.txt && echo second > unstaged.txt',
    ]);

  const branchFiles = (branch: string) => git(origin, 'show', '--name-only', '--format=%s', branch).split('\n');

  it('a graceful node stop commits and pushes the terminal; the next node process reports it', async () => {
    const id = `01RSGR${tag}`.padEnd(26, '0');
    const endedFile = join(data.path('terminals'), 'ended.json');
    const ex = executor();
    const tm = new TerminalManager({
      engine: new DockerEngine({ timeoutMs: 30_000 }),
      reapEveryMs: 0,
      shells: (s) => ex.workspaceShell(s),
      endedFile,
    });
    const s = spec(id);
    await tm.open({
      id,
      kind: 'workspace',
      run_id: null,
      container: null,
      user: null,
      cols: 80,
      rows: 24,
      idle_minutes: 5,
      workspace: { ...s, repos: s.repos },
    } as never);
    const container = `vibem-run-${id.toLowerCase()}`;
    const dir = join(tmp, 'workspaces', 'demo', 'sessions', id, 'ws');
    work(container, dir, `${process.getuid!()}:${process.getgid!()}`);
    await closeTerminals(tm, () => undefined, 60_000);
    const next = new TerminalManager({ engine: new DockerEngine(), reapEveryMs: 0, endedFile });
    expect(next.takeReports().ended).toEqual([
      expect.objectContaining({ id, pushed: [{ repo: 'workspace', branch: s.branch, commits: 1 }], errors: [] }),
    ]);
    const files = branchFiles(s.branch);
    expect(files[0]).toMatch(/^WIP from terminal/);
    expect(files).toEqual(expect.arrayContaining(['restart-wip.txt', 'unstaged.txt']));
  }, 180_000);

  it('a node process that died: the next one commits the leftovers in a fresh container and pushes them', async () => {
    const id = `01RSKK${tag}`.padEnd(26, '0');
    const dead = executor();
    const s = spec(id);
    const shell = await dead.workspaceShell(s);
    work(shell.container, shell.dir, shell.user);
    // No close: the node process is gone, its container still runs.
    const next = executor();
    const ended: SalvagedTerminal[] = [];
    next.onTerminalSalvaged((e) => ended.push(e));
    await next.reapOrphans();
    await until(() => ended.length > 0);
    expect(ended).toEqual([
      { id, project_id: s.project_id, pushed: [{ repo: 'workspace', branch: s.branch, commits: 1 }], errors: [] },
    ]);
    const files = branchFiles(s.branch);
    expect(files[0]).toMatch(/^WIP from terminal/);
    expect(files).toEqual(expect.arrayContaining(['restart-wip.txt', 'unstaged.txt']));
    // Nothing left: no container, no checkout, no bookkeeping.
    const left = execFileSync('docker', ['ps', '-aq', '--filter', `label=vibem.node=${node}`], { encoding: 'utf8' });
    expect(left.trim()).toBe('');
    expect(execFileSync('ls', ['-A', join(tmp, 'workspaces', 'demo', 'sessions')], { encoding: 'utf8' }).trim()).toBe(
      '',
    );
    expect(execFileSync('ls', ['-A', data.path('terminals')], { encoding: 'utf8' }).trim()).toBe('');
  }, 180_000);
});
