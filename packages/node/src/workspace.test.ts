// Workspace manager (tasks 35, 154) against real git with local bare repositories as remotes (no network).
import { execFile, execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generatedRules } from '@vibem/shared';
import { listenOnTestPort } from '../../master/test/ports.js';
import { hostGitPath } from '../test/git-path.js';
import { gitSeeds } from '../test/git-seeds.js';
import { startHttpGit, type HttpGitServer } from '../test/http-git.js';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  credentialHelperScript,
  hostGit,
  nodeCredentials,
  gitFailure,
  remoteProtocol,
  sessionGitConfig,
  WorkspaceManager,
  type WorkspaceRepo,
} from './workspace.js';

let tmp: string;
let remotes: string;
let wm: WorkspaceManager;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();

/** Seeds built once per file and copied per test (VM-1496). */
const seeds = gitSeeds();
afterAll(() => seeds.cleanup());

/** A bare "remote" with one commit on `main` holding the given files (its work clone beside it, `<name>-seed`). */
function remote(name: string, files: Record<string, string>): string {
  return seeds.copy(remotes, name, files);
}

const repo = (over: Partial<WorkspaceRepo> & Pick<WorkspaceRepo, 'name' | 'remote'>): WorkspaceRepo => ({
  role: 'code',
  path: over.name,
  default_branch: 'main',
  merge_to: 'main',
  readonly: false,
  push_allow: ['origin'],
  push_deny: [],
  ...over,
});

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-ws-'));
  remotes = join(tmp, 'remotes');
  execFileSync('mkdir', ['-p', remotes]);
  wm = new WorkspaceManager(join(tmp, 'nodes'), undefined, { protocols: ['file'] });
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

/** Runs git like the agent inside the run: only the session env (no host config). */
function runGit(cwd: string, env: Record<string, string>, ...args: string[]) {
  return new Promise<{ code: number; out: string }>((resolve) => {
    execFile(
      'git',
      args,
      { cwd, env: { PATH: hostGitPath(), HOME: tmp, GIT_CONFIG_NOSYSTEM: '1', ...env } },
      (err, stdout, stderr) => resolve({ code: err ? 1 : 0, out: `${stdout}${stderr}` }),
    );
  });
}

describe('WorkspaceManager (tasks 35, 154)', () => {
  it.each([false, true])('reports only run edits after review sync (merge_to moved: %s, VM-2002)', async (moved) => {
    const origin = remote('ws', { 'src/app.ts': 'seed' });
    const r = repo({ name: 'workspace', role: 'workspace', path: '.', remote: origin });
    const branch = 'vibem/run-A';
    const ws = await wm.prepare({ projectSlug: 'p', sessionId: 'A', branch, repos: [r] });
    const base = ws.repos[0]!.base;
    const commit = (dir: string, ...args: string[]) => git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args);
    await mkdir(join(ws.dir, 'docs/research'), { recursive: true });
    const proposal = 'docs/research/cache.md';
    await writeFile(join(ws.dir, proposal), 'Proposal');
    git(ws.dir, 'add', proposal);
    commit(ws.dir, 'commit', '-qm', 'Research');
    if (moved) {
      const other = join(remotes, 'ws-seed');
      await writeFile(join(other, 'src/app.ts'), 'upstream');
      commit(other, 'commit', '-qam', 'Product change');
      git(other, 'push', '-q', origin, 'main');
      git(ws.dir, 'fetch', '-q', 'origin', 'main');
      commit(ws.dir, 'merge', '--no-edit', 'origin/main');
    }
    const paths = (pushed: boolean) => wm.changedPaths('p', 'A', r, branch, base, pushed);
    expect(await paths(false)).toEqual([proposal]);
    await wm.push('p', 'A', r, branch);
    expect(await paths(true)).toEqual([proposal]);
    // A run's own edit to that same file must still trip the guard, even if its local tracking ref lies.
    await writeFile(join(ws.dir, 'src/app.ts'), 'run edit');
    commit(ws.dir, 'commit', '-qam', 'Outside write_paths');
    git(ws.dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    await wm.push('p', 'A', r, branch);
    expect(await paths(true)).toEqual([proposal, 'src/app.ts']);
    // Names git would quote are given as they are (VM-2282).
    await writeFile(join(ws.dir, 'grüße "neu".md'), 'x');
    git(ws.dir, 'add', '-A');
    commit(ws.dir, 'commit', '-qm', 'Odd name');
    expect(await paths(false)).toContain('grüße "neu".md');
  });

  it('prepares a session: workspace + code worktrees on the run branch, reference detached, nested repos excluded', async () => {
    const ws = remote('ws', { 'CLAUDE.md': 'rules\n' });
    const code = remote('code', { 'src/a.ts': 'export {}\n' });
    const lib = remote('lib', { 'lib.txt': 'v1\n' });
    const repos = [
      repo({ name: 'workspace', role: 'workspace', path: '.', remote: ws }),
      repo({ name: 'code', remote: code, path: 'repo' }),
      repo({ name: 'lib', role: 'reference', remote: lib, path: 'ref/lib', push_allow: [] }),
    ];
    const p = await wm.prepare({ projectSlug: 'sync-music', sessionId: 'RUN1', branch: 'vibem/run-RUN1', repos });
    expect(p.dir).toBe(join(tmp, 'nodes', 'sync-music', 'sessions', 'RUN1', 'ws'));
    expect(await readFile(join(p.dir, 'CLAUDE.md'), 'utf8')).toBe('rules\n');
    expect(await readFile(join(p.dir, 'repo', 'src', 'a.ts'), 'utf8')).toBe('export {}\n');
    expect(await readFile(join(p.dir, 'ref', 'lib', 'lib.txt'), 'utf8')).toBe('v1\n');
    expect(git(p.dir, 'branch', '--show-current')).toBe('vibem/run-RUN1');
    expect(git(join(p.dir, 'repo'), 'branch', '--show-current')).toBe('vibem/run-RUN1');
    expect(git(join(p.dir, 'ref', 'lib'), 'branch', '--show-current')).toBe('');
    expect(p.repos.map((r) => [r.name, r.branch, r.readonly, r.pushAllowed])).toEqual([
      ['workspace', 'vibem/run-RUN1', false, true],
      ['code', 'vibem/run-RUN1', false, true],
      ['lib', null, true, false],
    ]);
    expect(p.repos[0]!.base).toMatch(/^[0-9a-f]{40}$/);
    // The workspace repo does not see the nested worktrees as untracked embedded repos.
    expect(git(p.dir, 'status', '--porcelain')).toBe('');
  });

  it('root support (task 139): root runs get 0:0; a root node hands user sessions to the session owner', async () => {
    const ws = remote('ws', { 'a.md': 'a\n' });
    const repos = [repo({ name: 'workspace', role: 'workspace', path: '.', remote: ws })];
    const root = await wm.prepare({ projectSlug: 'p', sessionId: 'R0', branch: 'vibem/run-R0', repos, asRoot: true });
    expect(root.user).toBe('0:0');
    const chowned: [string, number, number][] = [];
    const asRootNode = new WorkspaceManager(join(tmp, 'nodes'), undefined, {
      protocols: ['file'],
      processUid: 0,
      sessionOwner: '1001:1002',
      chown: (path, uid, gid) => {
        chowned.push([path, uid, gid]);
        return Promise.resolve();
      },
    });
    const user = await asRootNode.prepare({ projectSlug: 'p', sessionId: 'R1', branch: 'vibem/run-R1', repos });
    expect(user.user).toBe('1001:1002');
    expect(chowned).toEqual([[user.dir, 1001, 1002]]);
    // A root node never runs a user session as root.
    const bad = new WorkspaceManager(join(tmp, 'nodes'), undefined, {
      protocols: ['file'],
      processUid: 0,
      sessionOwner: '0:0',
      chown: () => Promise.resolve(),
    });
    await expect(bad.prepare({ projectSlug: 'p', sessionId: 'R3', branch: 'vibem/run-R3', repos })).rejects.toThrow(
      /non-root/,
    );
  });

  it('a run cannot push to a repo outside push_allow; allowed pushes work; the node pushes the run branch', async () => {
    const ws = remote('ws', { 'a.md': 'a\n' });
    const code = remote('code', { 'b.md': 'b\n' });
    const repos = [
      repo({ name: 'workspace', role: 'workspace', path: '.', remote: ws, push_allow: [] }),
      repo({ name: 'code', remote: code, path: 'repo' }),
    ];
    const p = await wm.prepare({ projectSlug: 'p', sessionId: 'R2', branch: 'vibem/run-R2', repos });
    await writeFile(join(p.dir, 'a.md'), 'changed\n');
    await writeFile(join(p.dir, 'repo', 'b.md'), 'changed\n');
    for (const dir of [p.dir, join(p.dir, 'repo')]) {
      expect((await runGit(dir, p.env, 'commit', '-qam', 'work')).code).toBe(0);
    }
    const denied = await runGit(p.dir, p.env, 'push');
    expect(denied.code).toBe(1);
    expect(denied.out).toMatch(/vibem-push-denied/);
    // With the run image's remote helper on PATH the agent gets a readable reason (task 207).
    const helperDir = join(import.meta.dirname, '..', '..', '..', 'images', 'vibemachine-run');
    const readable = await runGit(p.dir, { ...p.env, PATH: `${helperDir}:${process.env.PATH}` }, 'push');
    expect(readable.code).toBe(1);
    expect(readable.out).toContain("vibem: pushing 'workspace' is not allowed in this run");
    // …and the right next step: commit on the branch, the platform merges it (task VM-153).
    expect(readable.out).toContain("commit on this run's branch; the platform pushes and merges it after the run");
    // …and how to save work early without a push token (task VM-154).
    expect(readable.out).toContain("run 'vibem run push' (the node pushes this run's branch now)");
    // In a workspace terminal it names the terminal (task 499).
    const fromTerminal = await runGit(
      p.dir,
      { ...p.env, PATH: `${helperDir}:${process.env.PATH}`, VIBEM_TERMINAL_ID: '01M8T0000000000000000000TT' },
      'push',
    );
    expect(fromTerminal.out).toContain("vibem: pushing 'workspace' is not allowed from this terminal");
    const allowed = await runGit(join(p.dir, 'repo'), p.env, 'push');
    expect(allowed.code, allowed.out).toBe(0);
    expect(git(code, 'log', '--format=%s', '-1', 'vibem/run-R2')).toBe('work');
    expect(git(p.dir, 'log', '--format=%an', '-1')).toBe('VibeMachine agent');
    // The node pushes the workspace branch itself after the run.
    await wm.push('p', 'R2', repos[0]!, 'vibem/run-R2');
    expect(git(ws, 'log', '--format=%s', '-1', 'vibem/run-R2')).toBe('work');
  });

  it('push on demand (VM-154): the imported run branch alone is pushed from the staging repo, never forced', async () => {
    const code = remote('code', { 'b.md': 'b\n' });
    const mainBefore = git(code, 'rev-parse', 'main');
    const r = repo({ name: 'workspace', role: 'workspace', remote: code, path: '.', push_allow: [] });
    const p = await wm.prepare({ projectSlug: 'p', sessionId: 'R7', branch: 'vibem/run-R7', repos: [r] });
    const dir = p.dir;
    const base = p.repos[0]!.base;
    await writeFile(join(dir, 'b.md'), 'work\n');
    expect((await runGit(dir, p.env, 'commit', '-qam', 'work')).code).toBe(0);
    // The run also moves its local main and makes another branch: neither may reach the remote.
    expect((await runGit(dir, p.env, 'branch', '-f', 'main', 'HEAD')).code).toBe(0);
    expect((await runGit(dir, p.env, 'branch', 'side', 'HEAD')).code).toBe(0);
    // Frozen phase: commits() imports the branch into the staging repo; then the push reads only that repo.
    const found = await wm.commits('p', 'R7', r, 'vibem/run-R7', base);
    expect(found.map((c) => c.message)).toEqual(['work']);
    await rm(join(dir, '.git', 'refs', 'heads', 'vibem'), { recursive: true, force: true }); // the run deletes it now
    await wm.push('p', 'R7', r, 'vibem/run-R7', undefined, undefined, { imported: true, timeoutMs: 30_000 });
    expect(git(code, 'rev-parse', 'vibem/run-R7')).toBe(found[0]!.sha);
    expect(git(code, 'rev-parse', 'main')).toBe(mainBefore);
    expect(git(code, 'branch', '--format=%(refname:short)').split('\n').sort()).toEqual(['main', 'vibem/run-R7']);
    // A rewritten run branch (amend) is refused by the remote: the node never forces.
    expect((await runGit(dir, p.env, 'checkout', '-q', '-B', 'vibem/run-R7', 'side')).code).toBe(0);
    expect((await runGit(dir, p.env, 'commit', '-q', '--amend', '-m', 'rewritten')).code).toBe(0);
    await wm.commits('p', 'R7', r, 'vibem/run-R7', base);
    await expect(
      wm.push('p', 'R7', r, 'vibem/run-R7', undefined, undefined, { imported: true, timeoutMs: 30_000 }),
    ).rejects.toThrow(/rejected|non-fast-forward|fetch first/);
    expect(git(code, 'rev-parse', 'vibem/run-R7')).toBe(found[0]!.sha);
  });

  it('refuses to push new commits adding a file over the limit or a core dump; a normal branch is pushed (VM-675)', async () => {
    const strict = new WorkspaceManager(join(tmp, 'nodes'), undefined, {
      protocols: ['file'],
      pushFileLimitBytes: 4096,
    });
    const code = remote('code', { 'b.md': 'b\n', 'big-on-main.bin': 'x'.repeat(8192) });
    const r = repo({ name: 'workspace', role: 'workspace', remote: code, path: '.', push_allow: [] });
    const session = async (id: string, files: Record<string, string>) => {
      const p = await strict.prepare({ projectSlug: 'p', sessionId: id, branch: `vibem/run-${id}`, repos: [r] });
      for (const [f, c] of Object.entries(files)) {
        await mkdir(join(p.dir, f, '..'), { recursive: true });
        await writeFile(join(p.dir, f), c);
      }
      expect((await runGit(p.dir, p.env, 'add', '-A')).code).toBe(0);
      expect((await runGit(p.dir, p.env, 'commit', '-qm', `work ${id}`)).code).toBe(0);
      return git(p.dir, 'rev-parse', 'HEAD');
    };
    const branches = () => git(code, 'branch', '--format=%(refname:short)').split('\n').sort();

    // A normal branch (small files; a big file already on the remote does not count) is pushed.
    await session('N1', { 'b.md': 'work\n', 'big-on-main.bin': 'y'.repeat(8192).slice(0, 100) + 'x'.repeat(10) });
    await strict.push('p', 'N1', r, 'vibem/run-N1');
    expect(branches()).toEqual(['main', 'vibem/run-N1']);

    // A file over the limit: refused, nothing pushed, the commit and the file named.
    const big = await session('B1', { 'dist/bundle.bin': 'z'.repeat(6000), 'ok.md': 'fine\n' });
    const refused = strict.push('p', 'B1', r, 'vibem/run-B1');
    await expect(refused).rejects.toThrow(/^push refused: commit [0-9a-f]{12} adds dist\/bundle\.bin \(0\.0 MB\)/);
    await expect(strict.push('p', 'B1', r, 'vibem/run-B1')).rejects.toThrow(big.slice(0, 12));
    expect(branches()).toEqual(['main', 'vibem/run-N1']);

    // A core dump name, however small, in a later commit of the branch: refused too (core, core.<n>, *.core).
    for (const [id, name] of [
      ['C1', 'core.123'],
      ['C2', 'packages/x/core'],
      ['C3', 'tsc.core'],
      ['C4', 'küche/"x"/core'], // a name git would quote (VM-2282)
    ] as const) {
      await session(id, { [name]: 'ELF' });
      await expect(strict.push('p', id, r, `vibem/run-${id}`)).rejects.toThrow(
        new RegExp(`^push refused: commit [0-9a-f]{12} adds ${name.replace(/\./g, '\\.')} \\(core dump name`),
      );
    }
    expect(branches()).toEqual(['main', 'vibem/run-N1']);
    // Look-alikes are fine.
    await session('L1', { 'src/core/index.ts': 'export {};\n', 'core.ts': 'x\n', 'score.txt': '1\n' });
    await strict.push('p', 'L1', r, 'vibem/run-L1');
    expect(branches()).toEqual(['main', 'vibem/run-L1', 'vibem/run-N1']);
  });

  it.each([
    ['core.123', 'ELF', /^push refused: commit [0-9a-f]{12} adds core\.123 \(core dump name/],
    ['dump.sql', 'x'.repeat(8192), /^push refused: commit [0-9a-f]{12} adds dump\.sql \(0\.0 MB\)/],
    ['ok.md', 'fine\n', null],
  ])('checks the files of a merge commit too: %s (VM-2277)', async (name, content, refused) => {
    const strict = new WorkspaceManager(join(tmp, 'nodes'), undefined, {
      protocols: ['file'],
      pushFileLimitBytes: 4096,
    });
    const origin = remote('code', { 'a.md': 'a\n' });
    const r = repo({ name: 'workspace', role: 'workspace', remote: origin, path: '.', push_allow: [] });
    const { dir } = await strict.prepare({ projectSlug: 'p', sessionId: 'A', branch: 'vibem/run-A', repos: [r] });
    const commit = async (at: string, file: string, text: string) => {
      await writeFile(join(at, file), text);
      git(at, 'add', '-A');
      git(at, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', `add ${file}`);
    };
    await commit(dir, 'work.md', 'work\n');
    // main moves on; its own large file and core name are on the remote already and do not count.
    const other = join(remotes, 'code-seed');
    await commit(other, 'big.bin', 'y'.repeat(8192));
    await commit(other, 'core.9', 'ELF');
    git(other, 'push', '-q', origin, 'main');
    git(dir, 'fetch', '-q', origin, 'main');
    git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '-q', '--no-commit', '--no-ff', 'FETCH_HEAD');
    await commit(dir, name, content);
    expect(git(dir, 'rev-list', '--merges', '--count', 'HEAD')).toBe('1');

    const push = strict.push('p', 'A', r, 'vibem/run-A');
    if (refused) await expect(push).rejects.toThrow(refused);
    else await push;
    expect(git(origin, 'branch', '--list', 'vibem/run-A') !== '').toBe(!refused);
  });

  it('the session credential helper answers for every session repo, push-allowed or not (task 300)', async () => {
    const bare = remote('ws', { 'a.md': 'a\n' });
    const ref = remote('lib', { 'l.md': 'l\n' });
    const url = (n: string) => `http://gitea.test/org/${n}.git`;
    // The node's git reaches the "http" remotes through insteadOf rewrites to the local bare repos.
    const base = hostGit();
    const rewrites = {
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: `url.${bare}.insteadOf`,
      GIT_CONFIG_VALUE_0: url('ws'),
    };
    Object.assign(rewrites, { GIT_CONFIG_KEY_1: `url.${ref}.insteadOf`, GIT_CONFIG_VALUE_1: url('lib') });
    const rewriting = new WorkspaceManager(
      join(tmp, 'nodes-http'),
      {
        run: (args, opts = {}) => base.run(args, { ...opts, env: { ...opts.env, ...rewrites } }),
      },
      { protocols: ['http', 'file'] },
    );
    const repos = [
      repo({ name: 'workspace', role: 'workspace', path: '.', remote: url('ws'), push_allow: [] }),
      repo({ name: 'lib', role: 'reference', path: 'ref/lib', remote: url('lib'), push_allow: [] }),
    ];
    const p = await rewriting.prepare({
      projectSlug: 'p',
      sessionId: 'H1',
      branch: 'vibem/run-H1',
      repos,
      gitOrigin: 'http://gitea.test',
    });
    expect(p.repos.map((r) => r.pushAllowed)).toEqual([false, false]);
    const helper = join(p.metaDir, 'git-credential-vibem');
    for (const path of ['org/ws.git', 'org/lib.git']) {
      const out = execFileSync(helper, ['get'], {
        input: `protocol=http\nhost=gitea.test\npath=${path}\n\n`,
        env: { PATH: process.env.PATH, VIBEM_GIT_TOKEN: 'ro-token' },
      }).toString();
      expect(out, path).toContain('password=ro-token');
    }
    // Pushes stay denied by the session config, whatever credentials the helper hands out.
    expect(await readFile(join(p.metaDir, 'gitconfig'), 'utf8')).toContain(`pushInsteadOf = "${url('ws')}"`);
  });

  it('two sessions of one project get separate repos of their own, no shared mirror (VM-955); release removes the session', async () => {
    const ws = remote('ws', { 'a.md': 'a\n' });
    const repos = [repo({ name: 'workspace', role: 'workspace', path: '.', remote: ws })];
    const a = await wm.prepare({ projectSlug: 'p', sessionId: 'A', branch: 'vibem/run-A', repos });
    const b = await wm.prepare({ projectSlug: 'p', sessionId: 'B', branch: 'vibem/chat-B', repos });
    expect(a.dir).not.toBe(b.dir);
    await writeFile(join(a.dir, 'a.md'), 'from A\n');
    expect(await readFile(join(b.dir, 'a.md'), 'utf8')).toBe('a\n');
    // Each session is a clone of its own: no alternates, nothing but its own directories mounted, no node mirror.
    expect(existsSync(join(tmp, 'nodes', 'p', 'mirrors'))).toBe(false);
    for (const s of [a, b]) {
      expect(existsSync(join(s.dir, '.git', 'objects', 'info', 'alternates'))).toBe(false);
      expect(git(s.dir, 'count-objects', '-v')).toMatch(/^count: \d+$/m);
      expect(s.mounts).toEqual([
        { source: s.dir, target: s.dir, readonly: false },
        { source: s.metaDir, target: s.metaDir, readonly: true },
      ]);
      expect(s.user).toBe(`${process.getuid!()}:${process.getgid!()}`);
    }
    expect(git(a.dir, 'rev-parse', 'origin/main')).toBe(git(ws, 'rev-parse', 'main'));
    git(a.dir, '-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '-qam', 'A work');
    await wm.push('p', 'A', repos[0]!, 'vibem/run-A');
    // Pushed from the session's own staging repo (VM-953), not through the shared mirror.
    expect(git(ws, 'log', '--format=%s', '-1', 'vibem/run-A')).toBe('A work');
    expect(git(join(tmp, 'nodes', 'p', 'sessions', 'A', 'push', 'workspace.git'), 'branch', '--list')).toContain(
      'vibem/run-A',
    );
    // The file browser's copy (VM-955) is refreshed after the push; it is not a session's repo.
    const browse = join(tmp, 'nodes', 'p', 'browse', 'workspace.git');
    expect(git(browse, 'rev-parse', 'refs/remotes/origin/vibem/run-A')).toBe(git(a.dir, 'rev-parse', 'HEAD'));
    expect(git(browse, 'branch', '--list')).toBe('');
    // The run's commits since the session base (task 269); B has none; a bad base is refused.
    const commits = await wm.commits('p', 'A', repos[0]!, 'vibem/run-A', a.repos[0]!.base);
    expect(commits).toEqual([{ sha: git(a.dir, 'rev-parse', 'HEAD'), message: 'A work' }]);
    expect(await wm.commits('p', 'B', repos[0]!, 'vibem/chat-B', b.repos[0]!.base)).toEqual([]);
    await expect(wm.commits('p', 'A', repos[0]!, 'vibem/run-A', 'HEAD~1; rm -rf /')).rejects.toThrow(/invalid base/);
    // Changed paths since the base (task 475: out-of-lane warnings).
    const changed = git(a.dir, 'diff', '--name-only', 'HEAD~1', 'HEAD').split('\n').filter(Boolean);
    expect(await wm.changedPaths('p', 'A', repos[0]!, 'vibem/run-A', a.repos[0]!.base)).toEqual(changed);
    expect(changed.length).toBeGreaterThan(0);
    await expect(wm.changedPaths('p', 'A', repos[0]!, 'vibem/run-A', 'nope')).rejects.toThrow(/invalid base/);

    // After the merge the provider deletes the run branch; release removes the session with its staging repo.
    git(ws, 'branch', '-D', 'vibem/run-A');
    await wm.release('p', 'A', repos);
    await expect(stat(join(tmp, 'nodes', 'p', 'sessions', 'A'))).rejects.toThrow();
    expect(git(b.dir, 'status', '--porcelain')).toBe('');
    // A later session on an existing branch continues it.
    git(b.dir, '-c', 'user.name=b', '-c', 'user.email=b@b', 'commit', '-q', '--allow-empty', '-m', 'B work');
    await wm.push('p', 'B', repos[0]!, 'vibem/chat-B');
    await wm.release('p', 'B', repos);
    const c = await wm.prepare({ projectSlug: 'p', sessionId: 'C', branch: 'vibem/run-A', repos });
    expect(git(c.dir, 'log', '--format=%s', '-1')).toBe('seed');
    const d = await wm.prepare({ projectSlug: 'p', sessionId: 'D', branch: 'vibem/chat-B', repos });
    expect(d.repos[0]!.base).toBe(git(ws, 'rev-parse', 'vibem/chat-B'));
    expect(git(d.dir, 'log', '--format=%s', '-1')).toBe('B work');
  });

  it('the next session clones fresh and starts from the latest merge_to', async () => {
    const ws = remote('ws', { 'a.md': 'v1\n' });
    const repos = [repo({ name: 'workspace', role: 'workspace', path: '.', remote: ws })];
    const first = await wm.prepare({ projectSlug: 'p', sessionId: 'R1', branch: 'vibem/run-R1', repos });
    await wm.release('p', 'R1', repos);
    // Someone merges into main meanwhile.
    const seed = join(remotes, 'ws-seed');
    await writeFile(join(seed, 'a.md'), 'v2\n');
    git(seed, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'v2');
    git(seed, 'push', '--quiet', ws, 'main');
    const second = await wm.prepare({ projectSlug: 'p', sessionId: 'R2', branch: 'vibem/run-R2', repos });
    expect(await readFile(join(second.dir, 'a.md'), 'utf8')).toBe('v2\n');
    expect(second.repos[0]!.base).not.toBe(first.repos[0]!.base);
    // Re-preparing a live session keeps its repo (e.g. after a node restart) and its recorded base.
    await writeFile(join(second.dir, 'wip.txt'), 'wip\n');
    const again = await wm.prepare({ projectSlug: 'p', sessionId: 'R2', branch: 'vibem/run-R2', repos });
    expect(await readFile(join(again.dir, 'wip.txt'), 'utf8')).toBe('wip\n');
    expect(again.repos[0]!.base).toBe(second.repos[0]!.base);
    // A half-prepared session (no state file: the node died during prepare) is rebuilt.
    await rm(join(tmp, 'nodes', 'p', 'sessions', 'R2', 'state.json'));
    const rebuilt = await wm.prepare({ projectSlug: 'p', sessionId: 'R2', branch: 'vibem/run-R2', repos });
    await expect(stat(join(rebuilt.dir, 'wip.txt'))).rejects.toThrow();
  });

  it('parallel sessions of one project prepare, push and release safely (tasks 477, VM-955)', async () => {
    const ws = remote('ws', { 'a.md': 'a\n' });
    const repos = [repo({ name: 'workspace', role: 'workspace', path: '.', remote: ws })];
    const ids = ['L1', 'L2', 'L3', 'L4'];
    // Fresh node: every session clones at once.
    const fresh = await Promise.all(
      ids.map((id) => wm.prepare({ projectSlug: 'p', sessionId: id, branch: `vibem/run-${id}`, repos })),
    );
    const mirrors = join(tmp, 'nodes', 'p', 'mirrors');
    expect(existsSync(mirrors)).toBe(false);
    for (const s of fresh) expect(await readFile(join(s.dir, 'a.md'), 'utf8')).toBe('a\n');
    // Session ends at once: import + push (+ the browse copy refresh) + commits + changed paths + release.
    await Promise.all(
      fresh.map(async (s, i) => {
        const id = ids[i]!;
        await writeFile(join(s.dir, `${id}.md`), `${id}\n`);
        git(s.dir, 'add', '-A');
        git(s.dir, '-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '-qm', id);
        await wm.push('p', id, repos[0]!, `vibem/run-${id}`);
        expect(await wm.commits('p', id, repos[0]!, `vibem/run-${id}`, s.repos[0]!.base)).toHaveLength(1);
        expect(await wm.changedPaths('p', id, repos[0]!, `vibem/run-${id}`, s.repos[0]!.base)).toEqual([`${id}.md`]);
        await wm.release('p', id, repos);
      }),
    );
    for (const id of ids) expect(git(ws, 'rev-parse', '--verify', `vibem/run-${id}`)).toMatch(/^[0-9a-f]{40}$/);
    expect(await readdir(join(tmp, 'nodes', 'p', 'browse'))).toEqual(['workspace.git']);
    // While main moves: several rounds of concurrent session clones.
    const seed = join(remotes, 'ws-seed');
    for (let round = 0; round < 3; round++) {
      await writeFile(join(seed, 'a.md'), `v${round}\n`);
      git(seed, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', `v${round}`);
      git(seed, 'push', '--quiet', ws, 'main');
      const warm = await Promise.all(
        ids.map((id) =>
          wm.prepare({ projectSlug: 'p', sessionId: `${id}-${round}`, branch: `w/${id}-${round}`, repos }),
        ),
      );
      for (const s of warm) expect(await readFile(join(s.dir, 'a.md'), 'utf8')).toBe(`v${round}\n`);
    }
    expect(existsSync(mirrors)).toBe(false);
  });

  it('a failed clone fails the prepare; the next prepare clones again (task 477)', async () => {
    const missing = join(remotes, 'later.git');
    const repos = [repo({ name: 'workspace', role: 'workspace', path: '.', remote: missing })];
    await expect(wm.prepare({ projectSlug: 'p', sessionId: 'F1', branch: 'vibem/run-F1', repos })).rejects.toThrow();
    expect(existsSync(join(tmp, 'nodes', 'p', 'mirrors'))).toBe(false);
    remote('later', { 'b.md': 'b\n' });
    const ok = await wm.prepare({ projectSlug: 'p', sessionId: 'F2', branch: 'vibem/run-F2', repos });
    expect(await readFile(join(ok.dir, 'b.md'), 'utf8')).toBe('b\n');
  });

  it('attached upstream repos (workshops, task 442): the next chat session starts at the upstream head', async () => {
    const ws = remote('ws442', { 'notes.md': 'tv\n' });
    const tool = remote('debloat', { 'list.txt': 'com.tcl.ads\n' });
    const repos = [
      repo({ name: 'workspace', role: 'workspace', path: '.', remote: ws }),
      repo({ name: 'debloat', role: 'reference', path: 'tools/debloat', remote: tool, readonly: true }),
    ];
    const first = await wm.prepare({ projectSlug: 'tv', sessionId: 'C1', branch: 'vibem/chat-C1', repos });
    expect(await readFile(join(first.dir, 'tools/debloat/list.txt'), 'utf8')).toBe('com.tcl.ads\n');
    // Upstream moves on while the first chat is idle or over.
    const seed = join(remotes, 'debloat-seed');
    await writeFile(join(seed, 'list.txt'), 'com.tcl.ads\ncom.tcl.tracker\n');
    git(seed, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'more');
    git(seed, 'push', '--quiet', tool, 'main');
    const second = await wm.prepare({ projectSlug: 'tv', sessionId: 'C2', branch: 'vibem/chat-C2', repos });
    expect(await readFile(join(second.dir, 'tools/debloat/list.txt'), 'utf8')).toBe('com.tcl.ads\ncom.tcl.tracker\n');
    expect(second.repos[1]).toMatchObject({ readonly: true, branch: null });
    expect(second.repos[1]!.base).not.toBe(first.repos[1]!.base);
    // What the fetch brought (task VM-772): the first session cloned (no "before"), the second got one new commit;
    // the workspace repo is not reported.
    expect(first.fetched).toEqual([
      { repo: 'debloat', branch: 'main', before: null, after: first.repos[1]!.base, new_commits: null },
    ]);
    expect(second.fetched).toEqual([
      { repo: 'debloat', branch: 'main', before: first.repos[1]!.base, after: second.repos[1]!.base, new_commits: 1 },
    ]);
    const third = await wm.prepare({ projectSlug: 'tv', sessionId: 'C3', branch: 'vibem/chat-C3', repos });
    expect(third.fetched).toEqual([
      { repo: 'debloat', branch: 'main', before: second.repos[1]!.base, after: second.repos[1]!.base, new_commits: 0 },
    ]);
  });

  it('rejects unsafe names and paths', async () => {
    const ws = remote('ws', { 'a.md': 'a\n' });
    const base = repo({ name: 'workspace', role: 'workspace', path: '.', remote: ws });
    await expect(wm.prepare({ projectSlug: '../x', sessionId: 'S', branch: 'b', repos: [base] })).rejects.toThrow(
      /invalid project slug/,
    );
    await expect(
      wm.prepare({
        projectSlug: 'p',
        sessionId: 'S',
        branch: 'b',
        repos: [base, repo({ name: 'c', remote: ws, path: '../out' })],
      }),
    ).rejects.toThrow(/invalid repo path/);
    await expect(
      wm.prepare({ projectSlug: 'p', sessionId: 'S', branch: 'b', repos: [repo({ name: 'c', remote: ws })] }),
    ).rejects.toThrow(/exactly one workspace repo/);
  });

  it('prepares a local scratch workspace for a project without repos and reuses it on resume (task 428)', async () => {
    const input = { projectSlug: 'global-controller', sessionId: 'G1', branch: 'vibem/run-g1', repos: [] };
    const first = await wm.prepare(input);
    expect(first.repos).toEqual([]);
    expect(first.mounts.map((m) => m.source)).toEqual([first.dir, first.metaDir]);
    expect(execFileSync('git', ['-C', first.dir, 'symbolic-ref', '--short', 'HEAD'], { encoding: 'utf8' }).trim()).toBe(
      'vibem/run-g1',
    );
    expect(execFileSync('git', ['-C', first.dir, 'remote'], { encoding: 'utf8' }).trim()).toBe('');
    expect(first.env.GIT_CONFIG_GLOBAL).toBe(join(first.metaDir, 'gitconfig'));
    writeFileSync(join(first.dir, 'notes.md'), 'kept\n');
    const again = await wm.prepare(input);
    expect(again.dir).toBe(first.dir);
    expect(readFileSync(join(again.dir, 'notes.md'), 'utf8')).toBe('kept\n');
    await wm.release('global-controller', 'G1', []);
    expect(existsSync(first.dir)).toBe(false);
  });

  it('a resume creates every directory it mounts again; without its worktree the session is recreated (VM-2220)', async () => {
    const ws = remote('ws', { 'a.md': 'a\n' });
    const repos = [repo({ name: 'workspace', role: 'workspace', path: '.', remote: ws })];
    for (const input of [
      { projectSlug: 'p', sessionId: 'INC1', branch: 'vibem/run-inc1', repos },
      { projectSlug: 'p', sessionId: 'INC2', branch: 'vibem/run-inc2', repos: [] },
    ]) {
      const first = await wm.prepare(input);
      writeFileSync(join(first.dir, 'notes.md'), 'kept\n');
      await rm(first.metaDir, { recursive: true });
      const again = await wm.prepare(input);
      for (const m of again.mounts) expect(existsSync(m.source)).toBe(true);
      expect(existsSync(again.env.GIT_CONFIG_GLOBAL!)).toBe(true);
      expect(readFileSync(join(again.dir, 'notes.md'), 'utf8')).toBe('kept\n');
      expect(again.warnings ?? []).toEqual([]);

      await rm(first.dir, { recursive: true });
      const fresh = await wm.prepare(input);
      for (const m of fresh.mounts) expect(existsSync(m.source)).toBe(true);
      expect(existsSync(join(fresh.dir, 'a.md'))).toBe(input.repos.length > 0);
      expect(fresh.warnings?.[0]).toMatch(/session directory incomplete/);
    }
  });
});

describe('WorkspaceManager.reapSessions (task 274)', () => {
  it('removes session dirs of inactive sessions in every project, keeps active ones and mirrors', async () => {
    const root = join(tmp, 'reap');
    const reaper = new WorkspaceManager(root);
    for (const d of ['a/sessions/LOST1/ws', 'a/sessions/LIVE1/ws', 'b/sessions/LOST2/meta', 'a/mirrors/ws.git']) {
      await mkdir(join(root, d), { recursive: true });
    }
    expect((await reaper.reapSessions(new Set(['LIVE1']))).sort()).toEqual(['LOST1', 'LOST2']);
    expect(await readdir(join(root, 'a', 'sessions'))).toEqual(['LIVE1']);
    expect(await readdir(join(root, 'b', 'sessions'))).toEqual([]);
    expect(await readdir(join(root, 'a', 'mirrors'))).toEqual(['ws.git']);
    expect(await new WorkspaceManager(join(tmp, 'missing')).reapSessions(new Set())).toEqual([]);
  });
});

describe('old shared mirrors (VM-955)', () => {
  /** A session as nodes before VM-955 prepared it: a bare mirror and a session repo borrowing its objects. */
  function legacySession(slug: string, id: string, ws: string): { mirror: string; dir: string } {
    const mirror = join(tmp, 'nodes', slug, 'mirrors', 'workspace.git');
    if (!existsSync(mirror)) {
      execFileSync('git', ['clone', '--quiet', '--bare', ws, mirror]);
      git(mirror, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
      git(mirror, 'fetch', '--quiet', 'origin');
    }
    const dir = join(tmp, 'nodes', slug, 'sessions', id, 'ws');
    execFileSync('mkdir', ['-p', dir, join(tmp, 'nodes', slug, 'sessions', id, 'meta')]);
    git(dir, 'init', '--quiet', '-b', `vibem/run-${id}`);
    writeFileSync(join(dir, '.git', 'objects', 'info', 'alternates'), `${join(mirror, 'objects')}\n`);
    git(dir, 'fetch', '--quiet', '--no-tags', mirror, '+refs/remotes/origin/*:refs/remotes/origin/*');
    git(dir, 'remote', 'add', 'origin', ws);
    git(dir, 'reset', '--quiet', '--hard', 'origin/main');
    const base = git(dir, 'rev-parse', 'HEAD');
    writeFileSync(
      join(tmp, 'nodes', slug, 'sessions', id, 'state.json'),
      JSON.stringify({ branch: `vibem/run-${id}`, repos: [{ name: 'workspace', base }] }),
    );
    return { mirror, dir };
  }

  it('are removed once no session borrows from them; a resumed old session gets its own objects first', async () => {
    const ws = remote('ws', { 'a.md': 'a\n' });
    const repos = [repo({ name: 'workspace', role: 'workspace', path: '.', remote: ws })];
    const old = legacySession('p', 'OLD', ws);
    legacySession('q', 'Q1', ws);
    await rm(join(tmp, 'nodes', 'q', 'sessions'), { recursive: true });
    // Node start: q's mirror has no session left; p's is still borrowed by the kept session OLD.
    expect(await wm.removeLegacyMirrors()).toEqual([join(tmp, 'nodes', 'q', 'mirrors')]);
    expect(existsSync(old.mirror)).toBe(true);

    // The next turn of OLD: dissociated from the mirror, nothing shared mounted, its work kept.
    await writeFile(join(old.dir, 'wip.md'), 'wip\n');
    const p = await wm.prepare({ projectSlug: 'p', sessionId: 'OLD', branch: 'vibem/run-OLD', repos });
    expect(p.dir).toBe(old.dir);
    expect(existsSync(join(old.dir, '.git', 'objects', 'info', 'alternates'))).toBe(false);
    expect(p.mounts.map((m) => m.source)).toEqual([p.dir, p.metaDir]);
    expect(readFileSync(join(old.dir, 'wip.md'), 'utf8')).toBe('wip\n');
    expect(await wm.removeLegacyMirrors()).toEqual([join(tmp, 'nodes', 'p', 'mirrors')]);
    // Without the mirror the session repo is complete and the run branch still pushes.
    git(old.dir, 'fsck', '--no-dangling');
    git(old.dir, 'add', '-A');
    git(old.dir, '-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '-qm', 'old work');
    await wm.push('p', 'OLD', repos[0]!, 'vibem/run-OLD');
    expect(git(ws, 'log', '--format=%s', '-1', 'vibem/run-OLD')).toBe('old work');
  });

  it('a release removes the mirror with the last session that borrowed from it', async () => {
    const ws = remote('ws', { 'a.md': 'a\n' });
    const repos = [repo({ name: 'workspace', role: 'workspace', path: '.', remote: ws })];
    legacySession('p', 'A', ws);
    legacySession('p', 'B', ws);
    await wm.release('p', 'A', repos);
    expect(existsSync(join(tmp, 'nodes', 'p', 'mirrors'))).toBe(true);
    await wm.release('p', 'B', repos);
    expect(existsSync(join(tmp, 'nodes', 'p', 'mirrors'))).toBe(false);
    expect(await wm.removeLegacyMirrors()).toEqual([]);
  });
});

describe('credential helper script', () => {
  const ask = (script: string, input: string, token = 'tok') =>
    new Promise<string>((resolve) => {
      const child = execFile(
        'sh',
        ['-c', script, 'git-credential-vibem', 'get'],
        {
          env: { PATH: process.env.PATH, VIBEM_GIT_TOKEN: token, VIBEM_GIT_USER: 'vibem-proj' },
        },
        (_e, stdout) => resolve(stdout),
      );
      child.stdin!.end(input);
    });

  it('answers only for the allowed repo URLs, with the token from the env', async () => {
    const script = credentialHelperScript(
      ['http://gitea:3000/org/proj-code.git', 'http://evil.test/org/proj-code.git', 'file:///x', 'not a url'],
      'http://gitea:3000/',
    );
    expect(script).not.toContain('tok');
    expect(await ask(script, 'protocol=http\nhost=gitea:3000\npath=org/proj-code.git\n\n')).toBe(
      'username=vibem-proj\npassword=tok\n',
    );
    expect(await ask(script, 'protocol=http\nhost=gitea:3000\npath=org/proj-code\n\n')).toContain('password=tok');
    expect(await ask(script, 'protocol=http\nhost=gitea:3000\npath=org/other.git\n\n')).toBe('');
    expect(await ask(script, 'protocol=https\nhost=gitea:3000\npath=org/proj-code.git\n\n')).toBe('');
    expect(await ask(script, 'protocol=http\nhost=gitea:3000\npath=org/proj-code.git\n\n', '')).toBe('');
    expect(
      await ask(
        credentialHelperScript([], 'http://gitea:3000'),
        'protocol=http\nhost=gitea:3000\npath=org/proj-code.git\n\n',
      ),
    ).toBe('');
    // Remotes outside the provider origin get nothing, and without an origin the helper answers nothing (task 235).
    expect(await ask(script, 'protocol=http\nhost=evil.test\npath=org/proj-code.git\n\n')).toBe('');
    const noOrigin = credentialHelperScript(['http://gitea:3000/org/proj-code.git'], undefined);
    expect(await ask(noOrigin, 'protocol=http\nhost=gitea:3000\npath=org/proj-code.git\n\n')).toBe('');
  });

  it('answers for any repo under the read proxy with the proxy read token, the provider remotes with theirs (VM-804)', async () => {
    const script = credentialHelperScript(
      ['http://gitea:3000/org/proj-code.git'],
      'http://gitea:3000',
      'https://vibem-master:3100/git-proxy',
    );
    const askEnv = (input: string, env: Record<string, string>) =>
      new Promise<string>((resolve) => {
        const child = execFile(
          'sh',
          ['-c', script, 'git-credential-vibem', 'get'],
          { env: { PATH: process.env.PATH, ...env } },
          (_e, stdout) => resolve(stdout),
        );
        child.stdin!.end(input);
      });
    const both = { VIBEM_GIT_TOKEN: 'prov', VIBEM_GIT_USER: 'vibem-proj', VIBEM_GIT_READ_TOKEN: 'vgr_x' };
    const proxied = (path: string) => `protocol=https\nhost=vibem-master:3100\npath=${path}\n\n`;
    expect(await askEnv(proxied('git-proxy/other/workspace.git'), both)).toBe('username=vibem-run\npassword=vgr_x\n');
    expect(await askEnv(proxied('git-proxy/proj-code.git'), both)).toContain('password=vgr_x');
    // Outside the proxy path, another scheme or host: nothing.
    expect(await askEnv(proxied('api/v1/x'), both)).toBe('');
    expect(await askEnv('protocol=http\nhost=vibem-master:3100\npath=git-proxy/x.git\n\n', both)).toBe('');
    // The provider remote keeps the provider token.
    expect(await askEnv('protocol=http\nhost=gitea:3000\npath=org/proj-code.git\n\n', both)).toBe(
      'username=vibem-proj\npassword=prov\n',
    );
    // An older master sends the proxy token as VIBEM_GIT_TOKEN only.
    expect(await askEnv(proxied('git-proxy/proj-code.git'), { VIBEM_GIT_TOKEN: 'vgr_old' })).toContain(
      'password=vgr_old',
    );
    expect(await askEnv(proxied('git-proxy/proj-code.git'), {})).toBe('');
    expect(script).not.toContain('vgr_');
  });
});

describe('remote transports and node credentials (task 235)', () => {
  it('classifies remotes; the default node refuses local paths, file:// and remote helpers before git runs', async () => {
    expect(remoteProtocol('https://gitea:3000/o/r.git')).toBe('https');
    expect(remoteProtocol('ssh://git@host/o/r.git')).toBe('ssh');
    expect(remoteProtocol('git@host:o/r.git')).toBe('ssh');
    expect(remoteProtocol('/srv/r.git')).toBe('file');
    expect(remoteProtocol('file:///srv/r.git')).toBe('file');
    expect(remoteProtocol('ext::sh -c touch% /tmp/x')).toBeUndefined();
    expect(remoteProtocol('gopher://x/y')).toBeUndefined();

    const calls: string[][] = [];
    const strict = new WorkspaceManager(join(tmp, 'strict'), {
      run: (args) => {
        calls.push([...args]);
        return Promise.resolve('');
      },
    });
    for (const remote of ['ext::sh -c touch% /tmp/pwned', '/srv/other.git', 'file:///srv/other.git']) {
      await expect(
        strict.prepare({
          projectSlug: 'p',
          sessionId: 's1',
          branch: 'vibem/run-1',
          repos: [repo({ name: 'workspace', role: 'workspace', path: '.', remote })],
        }),
      ).rejects.toThrow(/is not allowed on this node/);
    }
    // A repo planned without a git provider: a clear reason instead of "transport file" (task 276).
    await expect(
      strict.prepare({
        projectSlug: 'p',
        sessionId: 's1',
        branch: 'vibem/run-1',
        repos: [repo({ name: 'workspace', role: 'workspace', path: '.', remote: '' })],
      }),
    ).rejects.toThrow('workspace: the repo has no remote (no git provider configured)');
    expect(calls.some((c) => c.includes('clone') || c.includes('fetch'))).toBe(false);
  });

  it('git hands the token only to URLs of the provider origin', async () => {
    const creds = nodeCredentials({ username: 'vibem', token: 'tok-235', origin: 'http://gitea.lan:3000/' });
    const fill = (url: string) =>
      new Promise<string>((resolve) => {
        const child = spawn('git', [...creds.args, 'credential', 'fill'], {
          env: { ...process.env, ...creds.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '' },
        });
        let out = '';
        child.stdout.on('data', (c: Buffer) => (out += c.toString()));
        child.on('close', () => resolve(out));
        child.stdin.end(`url=${url}\n\n`);
      });
    expect(await fill('http://gitea.lan:3000/org/repo.git')).toContain('password=tok-235');
    expect(await fill('http://evil.test/org/repo.git')).not.toContain('tok-235');
    expect(await fill('http://gitea.lan:3001/org/repo.git')).not.toContain('tok-235');
    expect(await fill('https://gitea.lan:3000/org/repo.git')).not.toContain('tok-235');
    expect(creds.args.join(' ')).not.toContain('tok-235');
  });
});

describe('generic remotes with their own credential (task 332)', () => {
  it('clones and pushes a smart-HTTP remote with its per-repo credential; the provider token never reaches it', async () => {
    const ws = remote('ws', { 'README.md': 'ws\n' });
    remote('code', { 'a.txt': 'v1\n' });
    let server: HttpGitServer | undefined;
    await listenOnTestPort(async (port) => {
      server = await startHttpGit(remotes, port, { username: 'bot', password: 'gen-332' });
    });
    try {
      const codeUrl = `${server!.url}/code.git`;
      const http = new WorkspaceManager(join(tmp, 'http-node'), undefined, { protocols: ['file', 'http'] });
      const repos = [
        repo({ name: 'workspace', role: 'workspace', path: '.', remote: ws }),
        repo({ name: 'code', remote: codeUrl }),
      ];
      const provider = { username: 'machine', token: 'provider-tok', origin: 'http://gitea.lan:3000' };
      const generic = { username: 'bot', token: 'gen-332', origin: server!.url };
      // Without its credential the private remote cannot be cloned.
      await expect(
        http.prepare({ projectSlug: 'p', sessionId: 'G0', branch: 'vibem/run-G0', repos, credentials: provider }),
      ).rejects.toThrow();
      const p = await http.prepare({
        projectSlug: 'p',
        sessionId: 'G1',
        branch: 'vibem/run-G1',
        repos,
        credentials: provider,
        remoteCredentials: { code: generic },
      });
      const code = p.repos.find((r) => r.name === 'code')!;
      expect(await readFile(join(code.dir, 'a.txt'), 'utf8')).toBe('v1\n');
      // The session repo carries no credential (the helper only knows the provider origin).
      expect(await readFile(join(p.metaDir, 'git-credential-vibem'), 'utf8')).not.toContain('gen-332');

      await writeFile(join(code.dir, 'a.txt'), 'v2\n');
      git(code.dir, '-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '--quiet', '-am', 'change');
      await http.push('p', 'G1', repos[1]!, 'vibem/run-G1', generic);
      expect(git(join(remotes, 'code.git'), 'log', '-1', '--format=%s', 'vibem/run-G1')).toBe('change');
      // The agent already pushed the branch itself (VM-806): post-run git pushes it again as a no-op, and its commits
      // are still the session's (counted from the session base, not the remote), so the merge still happens.
      await expect(http.push('p', 'G1', repos[1]!, 'vibem/run-G1', generic)).resolves.toBeUndefined();
      expect((await http.commits('p', 'G1', repos[1]!, 'vibem/run-G1', code.base)).map((c) => c.message)).toEqual([
        'change',
      ]);
      expect(server!.seen.every((c) => c === 'bot:gen-332')).toBe(true);
      expect(server!.seen.length).toBeGreaterThan(0);
    } finally {
      await server?.close();
    }
  });
});

describe('fetch through the master read proxy (VM-237)', () => {
  it('inside the run provider repos fetch from the proxy with the run token; the provider credential stays on the node', async () => {
    const ws = remote('ws', { 'README.md': 'ws\n' });
    remote('code', { 'a.txt': 'v1\n' });
    let provider: HttpGitServer | undefined;
    let proxy: HttpGitServer | undefined;
    await listenOnTestPort(async (port) => {
      provider = await startHttpGit(remotes, port, { username: 'machine', password: 'regular-tok' });
    });
    await listenOnTestPort(async (port) => {
      // The proxy stand-in serves the same repos under its own credential (the run's proxy read token).
      proxy = await startHttpGit(remotes, port, { username: 'vibem-run', password: 'vgr_run1' });
    });
    try {
      const codeUrl = `${provider!.url}/code.git`;
      const http = new WorkspaceManager(join(tmp, 'proxy-node'), undefined, { protocols: ['file', 'http'] });
      const repos = [
        repo({ name: 'workspace', role: 'workspace', path: '.', remote: ws }),
        repo({ name: 'code', remote: codeUrl, push_allow: [] }),
      ];
      const node = { username: 'machine', token: 'regular-tok', origin: provider!.url };
      const p = await http.prepare({
        projectSlug: 'p',
        sessionId: 'P1',
        branch: 'vibem/run-P1',
        repos,
        remoteCredentials: { code: node },
        readProxy: `${proxy!.url}/`,
      });
      const code = p.repos.find((r) => r.name === 'code')!;
      const config = await readFile(join(p.metaDir, 'gitconfig'), 'utf8');
      expect(config).toContain(`[url "${proxy!.url}/code.git"]\n\tinsteadOf = "${codeUrl}"`);
      expect(await readFile(join(p.metaDir, 'git-credential-vibem'), 'utf8')).not.toContain('regular-tok');
      // A new commit upstream; the run fetches it like the agent would (session env + the run's token only).
      const work = join(remotes, 'code-seed');
      await writeFile(join(work, 'a.txt'), 'v2\n');
      git(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-am', 'upstream');
      git(work, 'push', '--quiet', join(remotes, 'code.git'), 'main');
      const providerCalls = provider!.seen.length;
      const runEnv = { ...p.env, VIBEM_GIT_USER: 'vibem-run', VIBEM_GIT_TOKEN: 'vgr_run1' };
      const fetched = await runGit(code.dir, runEnv, 'fetch', 'origin', 'main');
      expect(fetched.code, fetched.out).toBe(0);
      expect(git(code.dir, 'log', '-1', '--format=%s', 'FETCH_HEAD')).toBe('upstream');
      expect(proxy!.seen).toContain('vibem-run:vgr_run1');
      expect(provider!.seen.length).toBe(providerCalls);
      // VM-804: the proxy token in VIBEM_GIT_READ_TOKEN works as well, and a branch another run pushed after the
      // session started is fetched with plain `git fetch origin` (all branches, no artifact detour).
      expect(p.env.VIBEM_GIT_PROXY_URL).toBe(proxy!.url);
      git(work, 'push', '--quiet', join(remotes, 'code.git'), 'main:refs/heads/vibem/run-later');
      const readEnv = { ...p.env, VIBEM_GIT_READ_TOKEN: 'vgr_run1' };
      const later = await runGit(code.dir, readEnv, 'fetch', 'origin');
      expect(later.code, later.out).toBe(0);
      expect(git(code.dir, 'log', '-1', '--format=%s', 'origin/vibem/run-later')).toBe('upstream');
      // Another token fails; a push from the run still goes nowhere.
      expect(
        (await runGit(code.dir, { ...runEnv, VIBEM_GIT_TOKEN: 'vgr_other' }, 'fetch', 'origin', 'main')).code,
      ).toBe(1);
      expect((await runGit(code.dir, runEnv, 'push', 'origin', 'HEAD:refs/heads/x')).code).toBe(1);
      expect(provider!.seen.length).toBe(providerCalls);
      // Without the push grant the push URL stays dead; with it (VM-806) the session branch goes to the proxy.
      expect(git(code.dir, 'config', 'remote.origin.pushurl')).toMatch(/^vibem-push-denied:/);
      const pushing = await http.prepare({
        projectSlug: 'p',
        sessionId: 'P2',
        branch: 'vibem/run-P2',
        repos,
        remoteCredentials: { code: node },
        readProxy: `${proxy!.url}/`,
        pushProxy: true,
      });
      const pushDir = pushing.repos.find((r) => r.name === 'code')!.dir;
      expect(git(pushDir, 'config', 'remote.origin.pushurl')).toBe(`${proxy!.url}/code.git`);
      // Small pushes after the remote moved on (VM-2959), only in the repo that pushes through the proxy (VM-3080).
      expect(git(pushDir, 'config', '--local', 'push.negotiate')).toBe('true');
    } finally {
      await provider?.close();
      await proxy?.close();
    }
  });
});

describe('the session commit identity (VM-1337)', () => {
  it("writes the project's identity as [user], quoted, and the default without one", async () => {
    const file = join(tmp, 'gitconfig-identity');
    const get = (key: string) =>
      execFileSync('git', ['config', '--file', file, '--get', key], { encoding: 'utf8' }).trim();
    await writeFile(file, sessionGitConfig('/h', [], []));
    expect(get('user.name')).toBe('VibeMachine agent');
    expect(get('user.email')).toBe('agent@vibemachine.invalid');
    await writeFile(
      file,
      sessionGitConfig('/h', [], [], [], undefined, { name: "Shop Bot; O'Neil #1", email: 'bot@shop.example' }),
    );
    expect(get('user.name')).toBe("Shop Bot; O'Neil #1");
    expect(get('user.email')).toBe('bot@shop.example');
  });
});

describe('pushes to other remotes with the session git config (VM-3080)', () => {
  it('a push that only deletes prints no error', async () => {
    const file = join(tmp, 'gitconfig-delete');
    await writeFile(file, sessionGitConfig('/h', [], []));
    const bare = join(tmp, 'delete-only.git');
    const work = join(tmp, 'delete-only');
    execFileSync('git', ['init', '--quiet', '--bare', bare]);
    execFileSync('git', ['init', '--quiet', work]);
    const env = { GIT_CONFIG_GLOBAL: file };
    expect((await runGit(work, env, 'commit', '--quiet', '--allow-empty', '-m', 'one')).code).toBe(0);
    const first = await runGit(work, env, 'push', bare, 'HEAD:refs/heads/x', 'HEAD:refs/tags/t');
    expect(first.code, first.out).toBe(0);
    expect(first.out).not.toMatch(/fatal|warning/);
    const deleted = await runGit(work, env, 'push', bare, ':refs/tags/t', ':refs/heads/x');
    expect(deleted.code, deleted.out).toBe(0);
    expect(deleted.out).toContain('[deleted]');
    expect(deleted.out).not.toMatch(/fatal|warning/);
  });
});

describe('the read proxy over TLS (VM-580)', () => {
  it("git trusts the master's CA for the master only", async () => {
    const proxy = 'https://vibem-master:3100/git-proxy';
    const config = sessionGitConfig(
      '/h',
      [],
      [],
      [{ remote: 'https://git.example/o/code.git', proxy: `${proxy}/code.git` }],
      {
        url: `${proxy}/`,
        caFile: '/tmp/vibem-master-ca.pem',
      },
    );
    const file = join(tmp, 'gitconfig');
    await writeFile(file, config);
    const get = (url: string, key = 'http.sslCAInfo') => {
      try {
        return execFileSync('git', ['config', '--file', file, '--get-urlmatch', key, url], {
          encoding: 'utf8',
        }).trim();
      } catch {
        return null;
      }
    };
    expect(get(`${proxy}/code.git`)).toBe('/tmp/vibem-master-ca.pem');
    expect(get('https://git.example/o/code.git')).toBeNull();
    // By host too: git-lfs finds no CA under a URL with a path (VM-2902). Another port is another server.
    expect(get('https://vibem-master:3100/')).toBe('/tmp/vibem-master-ca.pem');
    expect(get('https://vibem-master:3101/')).toBeNull();
    expect(get(`${proxy}/code.git`, 'http.curloptResolve')).toBeNull();
    // Host-runtime runs (VM-660): the name pinned to the master's address, for the proxy URL only.
    await writeFile(
      file,
      sessionGitConfig('/h', [], [], [{ remote: 'https://git.example/o/code.git', proxy: `${proxy}/code.git` }], {
        url: `${proxy}/`,
        caFile: '/tmp/vibem-master-ca.pem',
        resolve: 'vibem-master:3100:10.0.1.5',
      }),
    );
    expect(get(`${proxy}/code.git`, 'http.curloptResolve')).toBe('vibem-master:3100:10.0.1.5');
    expect(get('https://git.example/o/code.git', 'http.curloptResolve')).toBeNull();
    // No proxied session repo still trusts the CA for the proxy (VM-804: vibem repo clone reads through it); no CA:
    // nothing about TLS.
    expect(sessionGitConfig('/h', [], [], [], { url: `${proxy}/`, caFile: '/x' })).toContain('sslCAInfo');
    expect(sessionGitConfig('/h', [], [], [{ remote: 'https://g/x.git', proxy: `${proxy}/x.git` }])).not.toContain(
      'sslCAInfo',
    );
  });
});

describe('node-side merges (task 333)', () => {
  /** Commits `files` on `branch` of the bare remote, starting from `from` (default: the branch itself or main). */
  function commitOn(bare: string, branch: string, files: Record<string, string>, from = branch, msg = 'change') {
    const work = join(remotes, `w-${Math.random().toString(36).slice(2)}`);
    execFileSync('git', ['clone', '--quiet', bare, work]);
    git(work, 'checkout', '--quiet', '-B', branch, `origin/${from}`);
    for (const [f, c] of Object.entries(files))
      execFileSync('sh', ['-c', 'printf %s "$2" > "$1"', 'sh', join(work, f), c]);
    git(work, 'add', '-A');
    git(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', msg);
    git(work, 'push', '--quiet', 'origin', `${branch}:${branch}`);
    return git(work, 'rev-parse', 'HEAD');
  }
  const head = (bare: string, ref: string) => git(bare, 'rev-parse', ref);
  const branches = (bare: string) => git(bare, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/').split('\n');

  it('an empty remote starts an unborn session; the first commit is the root and the merge creates main (VM-69)', async () => {
    const ws = remote('ws', { 'a.md': 'a\n' });
    const empty = join(remotes, 'empty.git');
    execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', empty]);
    const lib = remote('lib', { 'lib.txt': 'v1\n' });
    const repos = [
      repo({ name: 'workspace', role: 'workspace', path: '.', remote: ws }),
      repo({ name: 'code', remote: empty, path: 'repo' }),
      repo({ name: 'lib', role: 'reference', remote: lib, path: 'ref/lib', default_branch: 'stable', push_allow: [] }),
    ];
    const p = await wm.prepare({ projectSlug: 'p', sessionId: 'RE', branch: 'vibem/run-RE', repos });
    const code = p.repos.find((r) => r.name === 'code')!;
    expect(code).toMatchObject({ base: '', branch: 'vibem/run-RE' });
    expect(p.repos.find((r) => r.name === 'lib')).toMatchObject({ missing: true, base: '' });
    expect(await readdir(join(p.dir, 'ref', 'lib'))).toEqual([]);
    expect(p.warnings).toEqual([
      expect.stringMatching(/^code: the remote has no main branch yet \(empty repo\)/),
      expect.stringMatching(/^lib: reference branch stable does not exist on the remote; ref\/lib is empty/),
    ]);
    expect(git(join(p.dir, 'repo'), 'branch', '--show-current')).toBe('vibem/run-RE');

    // The agent's first commit is a root commit; the node lists it, its paths, and pushes it.
    await writeFile(join(p.dir, 'repo', 'README.md'), 'hello\n');
    expect((await runGit(join(p.dir, 'repo'), p.env, 'add', '-A')).code).toBe(0);
    expect((await runGit(join(p.dir, 'repo'), p.env, 'commit', '-qm', 'first')).code).toBe(0);
    const found = await wm.commits('p', 'RE', repos[1]!, 'vibem/run-RE', '');
    expect(found.map((c) => c.message)).toEqual(['first']);
    expect(await wm.changedPaths('p', 'RE', repos[1]!, 'vibem/run-RE', '')).toEqual(['README.md']);
    await wm.push('p', 'RE', repos[1]!, 'vibem/run-RE');
    // The merge creates main on the remote at that commit.
    const merged = await wm.mergeBranch('p', repos[1]!, {
      head: 'vibem/run-RE',
      base: 'main',
      title: 'Merge',
      deleteHead: true,
    });
    expect(merged).toEqual({ status: 'fast_forward', sha: found[0]!.sha });
    expect(git(empty, 'log', '--format=%s', 'main')).toBe('first');
    expect(git(empty, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/')).toBe('main');

    // A resumed session keeps the unborn base and the warnings.
    const again = await wm.prepare({ projectSlug: 'p', sessionId: 'RE', branch: 'vibem/run-RE', repos });
    expect(again.repos.find((r) => r.name === 'code')!.base).toBe('');
    expect(again.warnings).toHaveLength(2);
    // The next session starts from the new main.
    const next = await wm.prepare({ projectSlug: 'p', sessionId: 'RF', branch: 'vibem/run-RF', repos });
    expect(next.repos.find((r) => r.name === 'code')!.base).toBe(found[0]!.sha);
    expect(await readFile(join(next.dir, 'repo', 'README.md'), 'utf8')).toBe('hello\n');
  });

  it('merges only the reviewed ancestor and refuses other branches before creating a base (VM-1995)', async () => {
    const bare = remote('review', { 'a.txt': 'a' });
    const r = repo({ name: 'code', remote: bare });
    const input = { head: 'vibem/run-1', base: 'new-base', title: 'Review' };
    const sha = commitOn(bare, input.head, { 'a.txt': 'reviewed' }, 'main');
    const later = commitOn(bare, input.head, { 'b.txt': 'partial' });
    const other = commitOn(bare, 'other', { 'c.txt': 'other' }, 'main');
    for (const invalid of [other, 'HEAD', 'f'.repeat(40)]) {
      expect(await wm.mergeBranch('p', r, { ...input, sha: invalid })).toMatchObject({ status: 'missing' });
      expect(branches(bare)).not.toContain(input.base);
    }
    expect(await wm.mergeBranch('p', r, { ...input, sha: sha.slice(0, 12) })).toEqual({ status: 'fast_forward', sha });
    expect(head(bare, input.base)).toBe(sha);
    expect(head(bare, input.head)).toBe(later);
  });

  it('a remote that refuses to delete its default branch gives a warning, the merge counts (VM-3177)', async () => {
    const bare = remote('first', { 'a.txt': 'a\n' });
    const sha = commitOn(bare, 'vibem/run-1', { 'a.txt': 'a1\n' }, 'main');
    git(bare, 'symbolic-ref', 'HEAD', 'refs/heads/vibem/run-1');
    const input = { head: 'vibem/run-1', base: 'main', title: 'Merge 1', deleteHead: true };
    expect(await wm.mergeBranch('p', repo({ name: 'code', remote: bare }), input)).toEqual({
      status: 'fast_forward',
      sha,
      cleanup: expect.stringContaining('vibem/run-1'),
    });
    expect(head(bare, 'main')).toBe(sha);
  });

  it('fast-forwards, merges with a merge commit, reports conflicts, up to date and missing branches', async () => {
    const bare = remote('m', { 'a.txt': 'a\n', 'b.txt': 'b\n' });
    const r = repo({ name: 'code', remote: bare });
    const ff = commitOn(bare, 'vibem/run-1', { 'a.txt': 'a1\n' }, 'main');
    expect(
      await wm.mergeBranch('p', r, { head: 'vibem/run-1', base: 'main', title: 'Merge 1', deleteHead: true }),
    ).toEqual({
      status: 'fast_forward',
      sha: ff,
    });
    expect(head(bare, 'main')).toBe(ff);
    expect(branches(bare)).toEqual(['main']);
    // The same merge again, its first answer lost (VM-2265): the commit tells that it is done.
    const lost = { head: 'vibem/run-1', base: 'main', title: 'Merge 1', deleteHead: true };
    expect(await wm.mergeBranch('p', r, { ...lost, sha: ff })).toEqual({ status: 'up_to_date' });
    expect(await wm.mergeBranch('p', r, { ...lost, sha: 'f'.repeat(40) })).toMatchObject({ status: 'missing' });
    expect(await wm.mergeBranch('p', r, lost)).toMatchObject({ status: 'missing' });

    // Diverged without conflicts → merge commit by VibeMachine with both parents.
    const side = commitOn(bare, 'vibem/run-2', { 'b.txt': 'b2\n' }, 'main');
    const moved = commitOn(bare, 'main', { 'c.txt': 'c\n' });
    const merged = await wm.mergeBranch('p', r, { head: 'vibem/run-2', base: 'main', title: 'Merge run 2' });
    expect(merged.status).toBe('merged');
    const sha = (merged as { sha: string }).sha;
    expect(head(bare, 'main')).toBe(sha);
    expect(git(bare, 'log', '-1', '--format=%P|%s|%an', sha)).toBe(`${moved} ${side}|Merge run 2|VibeMachine agent`);
    expect(git(bare, 'show', `${sha}:b.txt`)).toBe('b2');
    expect(branches(bare)).toContain('vibem/run-2'); // no deleteHead

    // The project's identity (VM-1337) as author and committer of the merge commit.
    const side2 = commitOn(bare, 'vibem/run-4', { 'e.txt': 'e\n' }, 'main');
    commitOn(bare, 'main', { 'f.txt': 'f\n' });
    const own = await wm.mergeBranch('p', r, {
      head: 'vibem/run-4',
      base: 'main',
      title: 'Merge run 4',
      deleteHead: true,
      identity: { name: 'Shop Bot', email: 'bot@shop.example' },
    });
    expect(own.status).toBe('merged');
    expect(git(bare, 'log', '-1', '--format=%an <%ae>|%cn <%ce>', (own as { sha: string }).sha)).toBe(
      'Shop Bot <bot@shop.example>|Shop Bot <bot@shop.example>',
    );
    expect(side2).toBeTruthy();

    // Already contained.
    expect(await wm.mergeBranch('p', r, { head: 'vibem/run-2', base: 'main', title: 'x', deleteHead: true })).toEqual({
      status: 'up_to_date',
    });
    expect(branches(bare)).toEqual(['main']);

    // Conflict: main unchanged, files = what the branch changes.
    commitOn(bare, 'vibem/run-3', { 'a.txt': 'run3\n', 'd.txt': 'd\n' }, 'main');
    const before = head(bare, 'main');
    commitOn(bare, 'main', { 'a.txt': 'main\n' });
    const mainNow = head(bare, 'main');
    expect(before).not.toBe(mainNow);
    const conflict = await wm.mergeBranch('p', r, { head: 'vibem/run-3', base: 'main', title: 'x', deleteHead: true });
    expect(conflict).toEqual({ status: 'conflict', files: ['a.txt', 'd.txt'] });
    expect(head(bare, 'main')).toBe(mainNow);
    expect(branches(bare)).toContain('vibem/run-3');

    expect(await wm.mergeBranch('p', r, { head: 'nope', base: 'main', title: 'x' })).toMatchObject({
      status: 'missing',
    });
    await expect(wm.mergeBranch('p', r, { head: '--upload-pack=x', base: 'main', title: 'x' })).rejects.toThrow(
      /invalid branch/,
    );
  });

  it('merges and pushes over smart HTTP with the remote credential', async () => {
    const bare = remote('hm', { 'a.txt': 'a\n' });
    const ff = commitOn(bare, 'vibem/run-9', { 'a.txt': 'a9\n' }, 'main');
    let server: HttpGitServer | undefined;
    await listenOnTestPort(async (port) => {
      server = await startHttpGit(remotes, port, { username: 'bot', password: 'merge-333' });
    });
    try {
      const http = new WorkspaceManager(join(tmp, 'http-merge'), undefined, { protocols: ['http'] });
      const r = repo({ name: 'code', remote: `${server!.url}/hm.git` });
      const credentials = { username: 'bot', token: 'merge-333', origin: server!.url };
      await expect(http.mergeBranch('p', r, { head: 'vibem/run-9', base: 'main', title: 'x' })).rejects.toThrow();
      expect(
        await http.mergeBranch('p', r, {
          head: 'vibem/run-9',
          base: 'main',
          title: 'x',
          deleteHead: true,
          credentials,
        }),
      ).toEqual({ status: 'fast_forward', sha: ff });
      expect(head(bare, 'main')).toBe(ff);
      expect(branches(bare)).toEqual(['main']);
    } finally {
      await server?.close();
    }
  });
});

describe('rule files (task 45)', () => {
  const prepare = (remoteUrl: string, id: string) =>
    wm.prepare({
      projectSlug: 'p',
      sessionId: id,
      branch: `vibem/run-${id}`,
      repos: [repo({ name: 'workspace', role: 'workspace', path: '.', remote: remoteUrl })],
    });
  const read = (dir: string, f: string) => readFile(join(dir, f), 'utf8');

  it('claude and codex runs see identical rules generated from .vibemachine/rules.md; untracked copies stay out of git', async () => {
    const p = await prepare(remote('ws', { '.vibemachine/rules.md': '# Rules\n- be brief\n' }), 'R1');
    expect(await read(p.dir, 'CLAUDE.md')).toBe(generatedRules('# Rules\n- be brief\n'));
    expect(await read(p.dir, 'AGENTS.md')).toBe(await read(p.dir, 'CLAUDE.md'));
    expect(git(p.dir, 'status', '--porcelain')).toBe('');
    git(p.dir, 'add', '-A');
    expect(git(p.dir, 'diff', '--cached', '--name-only')).toBe('');
  });

  it('tracked generated copies are refreshed in place; hand-written files are kept; no rules source, no files', async () => {
    const stale = generatedRules('old\n');
    const p = await prepare(
      remote('ws', { '.vibemachine/rules.md': 'new\n', 'CLAUDE.md': stale, 'AGENTS.md': '# My own agents file\n' }),
      'R2',
    );
    expect(await read(p.dir, 'CLAUDE.md')).toBe(generatedRules('new\n'));
    expect(await read(p.dir, 'AGENTS.md')).toBe('# My own agents file\n');
    expect(git(p.dir, 'status', '--porcelain')).toBe('M CLAUDE.md');

    const bare = await prepare(remote('bare', { 'README.md': 'x\n' }), 'R3');
    expect(await readdir(bare.dir)).not.toContain('CLAUDE.md');
  });

  it('never follows symlinks a repo commits (rules source or rule files)', async () => {
    const outside = join(tmp, 'outside.txt');
    await writeFile(outside, 'node secret\n');
    const bare = join(remotes, 'links.git');
    execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', bare]);
    const work = join(remotes, 'links-seed');
    await mkdir(join(work, '.vibemachine'), { recursive: true });
    execFileSync('git', ['init', '--quiet', '-b', 'main', work]);
    execFileSync('ln', ['-s', outside, join(work, 'CLAUDE.md')]);
    await writeFile(join(work, '.vibemachine', 'rules.md'), 'rules\n');
    git(work, 'add', '-A');
    git(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'seed');
    git(work, 'push', '--quiet', bare, 'main');
    const p = await prepare(bare, 'R4');
    expect(await readFile(outside, 'utf8')).toBe('node secret\n');
    expect(await read(p.dir, 'AGENTS.md')).toBe(generatedRules('rules\n'));

    // A symlinked rules source is not read.
    git(work, 'rm', '-q', '.vibemachine/rules.md');
    await mkdir(join(work, '.vibemachine'), { recursive: true });
    execFileSync('ln', ['-s', outside, join(work, '.vibemachine', 'rules.md')]);
    git(work, 'add', '-A');
    git(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'link');
    git(work, 'push', '--quiet', bare, 'main');
    const q = await prepare(bare, 'R5');
    expect(await readdir(q.dir)).not.toContain('AGENTS.md');
  });
});

describe('git failure messages (task 327)', () => {
  it('name the subcommand after -c options and shorten host key failures', () => {
    expect(gitFailure(['-c', 'core.hooksPath=/dev/null', 'fetch', 'origin'], 'fatal: nope\n')).toBe(
      'git fetch failed: fatal: nope',
    );
    const banner = [
      '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@',
      '@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @',
      '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@',
      'IT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!',
      'Host key for [172.17.0.1]:3117 has changed and you have requested strict checking.',
      'Host key verification failed.',
      'fatal: Could not read from remote repository.',
    ].join('\n');
    expect(gitFailure(['-c', 'x=y', 'push', 'origin'], banner)).toBe(
      'git push failed: Host key verification failed for [172.17.0.1]:3117',
    );
  });
});

describe('session start: a deployment source (VM-255)', () => {
  const commit = (work: string, file: string, text: string) => {
    writeFileSync(join(work, file), text);
    git(work, 'add', '-A');
    git(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', text.trim());
    return git(work, 'rev-parse', 'HEAD');
  };

  /** ws: main (A), branch release (B on A); code: main only. */
  function setup() {
    const ws = remote('ws', { 'v.txt': 'A\n' });
    const code = remote('code', { 'c.txt': 'main\n' });
    const work = join(remotes, 'ws-seed');
    const a = git(work, 'rev-parse', 'HEAD');
    git(work, 'checkout', '--quiet', '-b', 'release');
    const b = commit(work, 'v.txt', 'B\n');
    git(work, 'push', '--quiet', ws, 'release');
    git(work, 'checkout', '--quiet', 'main');
    const repos = [
      repo({ name: 'workspace', role: 'workspace', path: '.', remote: ws }),
      repo({ name: 'code', remote: code, path: 'code' }),
    ];
    return { ws, work, a, b, repos, codeHead: git(join(remotes, 'code-seed'), 'rev-parse', 'HEAD') };
  }
  const prepare = (id: string, repos: WorkspaceRepo[], start?: Parameters<WorkspaceManager['prepare']>[0]['start']) =>
    wm.prepare({ projectSlug: 'shop', sessionId: id, branch: `vibem/script-${id.toLowerCase()}`, repos, start });

  it('a branch: repos that have it start at its head, the others at their merge branch with a warning', async () => {
    const s = setup();
    const p = await prepare('S1', s.repos, { branch: 'release' });
    expect(p.repos.map((r) => [r.name, r.base])).toEqual([
      ['workspace', s.b],
      ['code', s.codeHead],
    ]);
    expect(readFileSync(join(p.dir, 'v.txt'), 'utf8')).toBe('B\n');
    expect(git(p.dir, 'branch', '--show-current')).toBe('vibem/script-s1');
    expect(p.warnings).toEqual(['code: no branch release; it starts at main']);
  });

  it('a tag, also one pushed after the session repo was cloned and on no branch', async () => {
    const s = setup();
    await prepare('S0', s.repos);
    git(s.work, 'checkout', '--quiet', '--detach');
    const c = commit(s.work, 'v.txt', 'C\n');
    git(s.work, 'tag', 'v1');
    git(s.work, 'push', '--quiet', s.ws, 'v1');
    const p = await prepare('S2', s.repos, { tag: 'v1' });
    expect(p.repos[0]!.base).toBe(c);
    expect(readFileSync(join(p.dir, 'v.txt'), 'utf8')).toBe('C\n');
    expect(p.warnings).toEqual(['code: no tag v1; it starts at main']);
  });

  it('commits: the named repos at their commit (abbreviated works), the others at their merge branch', async () => {
    const s = setup();
    const p = await prepare('S3', s.repos, { commits: { workspace: s.b.slice(0, 10) } });
    expect(p.repos.map((r) => r.base)).toEqual([s.b, s.codeHead]);
    expect(p.warnings).toEqual([]);
    const back = await prepare('S4', s.repos, { commits: { workspace: s.a, code: s.codeHead } });
    expect(back.repos.map((r) => r.base)).toEqual([s.a, s.codeHead]);
    expect(readFileSync(join(back.dir, 'v.txt'), 'utf8')).toBe('A\n');
  });

  it('refuses what cannot be checked out, naming it', async () => {
    const s = setup();
    await expect(prepare('S5', s.repos, { branch: 'nope' })).rejects.toThrow(
      "branch nope was not found in any of the project's repos (workspace, code)",
    );
    await expect(prepare('S6', s.repos, { tag: 'v9' })).rejects.toThrow(/tag v9 was not found in any/);
    const sha = 'f'.repeat(40);
    await expect(prepare('S7', s.repos, { commits: { code: sha } })).rejects.toThrow(
      `code: commit ${sha} was not found (fetched ${s.repos[1]!.remote})`,
    );
    await expect(prepare('S8', s.repos, { commits: { other: sha } })).rejects.toThrow('commit for unknown repo other');
    await expect(prepare('S9', s.repos, { branch: '--upload-pack=x' })).rejects.toThrow('invalid ref');
  });
});
