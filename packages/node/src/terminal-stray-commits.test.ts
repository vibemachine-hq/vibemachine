// VM-2891: what the owner of a workspace terminal commits on another branch or on a detached HEAD outlives the checkout,
// like the commits of a run (VM-2422), at a close and in a salvage. Real git and workspaces; only the containers are fakes.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SalvagedTerminal } from './runs.js';
import { WorkspaceManager } from './workspace.js';
import { gitSeeds } from '../test/git-seeds.js';
import { startHttpGit, type HttpGitServer } from '../test/http-git.js';
import { listenOnTestPort } from '../../master/test/ports.js';
import {
  Containers,
  freshCreds,
  recorder,
  repo,
  run,
  salvageCreds,
  until,
  world,
  type World,
} from '../test/run-harness.js';

const TERM = '01M8T0000000000000000000SV';
const branch = `vibem/term-${TERM.toLowerCase()}`;
const aside = (sha: string) => `${branch}-salvaged-${sha.slice(0, 8)}`;
const auth = { username: freshCreds.VIBEM_GIT_USER, password: freshCreds.VIBEM_GIT_PUSH_TOKEN };
const seeds = gitSeeds();
afterAll(() => seeds.cleanup());

let w: World;
let remotes: string;
let server: HttpGitServer;
let port: number;
beforeEach(async () => {
  w = await world();
  remotes = join(w.tmp, 'remotes');
  mkdirSync(remotes);
  seeds.copy(remotes, 'ws', { 'README.md': 'seed\n' });
  port = await listenOnTestPort(async (p) => {
    server = await startHttpGit(remotes, p, auth, { readOnly: { username: auth.username, password: 'read' } });
  });
});
afterEach(async () => {
  await server.close().catch(() => undefined);
  await w.close();
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();

/** A node process: its executor and what it reports of salvaged terminals. */
function nodeProcess() {
  const ex = w.executor(new Containers(), {
    workspace: new WorkspaceManager(join(w.tmp, 'nodes'), undefined, { protocols: ['http'] }) as never,
    terminalStateDir: join(w.tmp, 'terminals'),
    keptTerminalRetryMs: [20, 20],
  });
  const reports: SalvagedTerminal[] = [];
  ex.onTerminalSalvaged((e) => reports.push(e));
  ex.attach(
    recorder({ requestSecrets: () => Promise.resolve({ ...salvageCreds, VIBEM_GIT_ORIGIN: server.url }) }).channel,
  );
  return { ex, reports };
}

/** An open workspace terminal on real git. */
async function open() {
  const node = nodeProcess();
  const { project_id, project_slug } = run();
  const shell = await node.ex.workspaceShell({
    id: TERM,
    project_id,
    project_slug,
    branch,
    repos: [{ ...repo, remote: `${server.url}/ws.git` }],
    memory_mb: 1024,
  });
  const sessionDir = join(w.tmp, 'nodes', project_slug, 'sessions', TERM);
  const ws = join(sessionDir, 'ws');
  const commit = (file: string) => {
    writeFileSync(join(ws, file), 'a day of work\n');
    git(ws, 'add', '-A');
    git(ws, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', `feat: ${file}`);
    return git(ws, 'rev-parse', 'HEAD');
  };
  return { ...node, shell, sessionDir, ws, commit, bare: join(remotes, 'ws.git') };
}

/** One commit on the terminal branch and one beside it, on a branch from the same base. */
async function openWithBoth() {
  const t = await open();
  const base = git(t.ws, 'rev-parse', 'HEAD');
  const own = t.commit('own.txt');
  git(t.ws, 'checkout', '-q', '-b', 'try', base);
  const other = t.commit('other.txt');
  const pushed = [
    { repo: 'workspace', branch, commits: 1 },
    { repo: 'workspace', branch: aside(other), commits: 1 },
  ];
  const expectSaved = () => {
    expect(git(t.bare, 'rev-parse', branch)).toBe(own);
    expect(git(t.bare, 'rev-parse', aside(other))).toBe(other);
    expect(existsSync(t.sessionDir)).toBe(false);
  };
  return { ...t, pushed, expectSaved };
}

describe('commits made in a workspace terminal outside its branch (VM-2891)', () => {
  it.each([
    ['another branch', ['checkout', '-q', '-b', 'feature/x']],
    ['a detached HEAD', ['checkout', '-q', '--detach']],
  ])('on %s that continues the terminal branch: they are the terminal branch', async (_, args) => {
    const t = await open();
    git(t.ws, ...args);
    const sha = t.commit('feature.txt');
    expect(await t.shell.close()).toEqual({ pushed: [{ repo: 'workspace', branch, commits: 1 }], errors: [] });
    expect(git(t.bare, 'rev-parse', branch)).toBe(sha);
    expect(existsSync(t.sessionDir)).toBe(false);
  });

  it('beside the terminal branch: pushed to a branch of their own and named', async () => {
    const t = await openWithBoth();
    expect(await t.shell.close()).toEqual({ pushed: t.pushed, errors: [] });
    t.expectSaved();
  });

  it('nothing committed: nothing pushed', async () => {
    const t = await open();
    git(t.ws, 'checkout', '-q', '-b', 'feature/x');
    expect(await t.shell.close()).toEqual({ pushed: [], errors: [] });
    expect(existsSync(t.sessionDir)).toBe(false);
  });

  it('the git server is down at the close: the checkout stays until both are pushed', async () => {
    const t = await openWithBoth();
    await server.close();
    expect(await t.shell.close()).toMatchObject({ pushed: [], kept: true });
    expect(existsSync(t.sessionDir)).toBe(true);
    server = await startHttpGit(remotes, port, auth);
    await until(() => t.reports.some((r) => !r.kept), 8000, 'salvaged');
    expect(t.reports.at(-1)).toMatchObject({ id: TERM, pushed: t.pushed, errors: [] });
    t.expectSaved();
  });

  it('a node that died with the terminal open: the next one saves both', async () => {
    const t = await openWithBoth();
    const next = nodeProcess();
    await next.ex.reapOrphans();
    await until(() => next.reports.length > 0, 8000, 'salvaged');
    expect(next.reports).toMatchObject([{ id: TERM, pushed: t.pushed, errors: [] }]);
    t.expectSaved();
  });
});
