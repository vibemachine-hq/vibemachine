// Sessions whose repos the run clones itself (task VM-952, part 2 of VM-805): the workspace manager writes a clone
// plan instead of session repos borrowing a mirror, the run image's clone step (`images/vibemachine-run/vibem-clone.mjs`,
// run here as the container's entrypoint would, with only the session env) clones fresh from the remotes, and
// `afterClone` finishes the session. Real git, local bare repositories as remotes.
import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hostGitPath } from '../test/git-path.js';
import { CloneStepTracker } from './clone-plan.js';
import { hostCloneScript } from './runs.js';
import { WorkspaceManager, type PrepareInput, type PreparedWorkspace, type WorkspaceRepo } from './workspace.js';

const exec = promisify(execFile);
let tmp: string;
let remotes: string;
let wm: WorkspaceManager;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();

/** A bare "remote" with one commit on `main`; returns its path. */
function remote(name: string, files: Record<string, string>): string {
  const bare = join(remotes, `${name}.git`);
  execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', bare]);
  const work = join(remotes, `${name}-seed`);
  execFileSync('git', ['init', '--quiet', '-b', 'main', work]);
  commitTo(work, bare, files, 'seed');
  return bare;
}

/** Commits `files` in the seed checkout of a remote and pushes `main`; returns the commit. */
function commitTo(work: string, bare: string, files: Record<string, string>, message: string): string {
  for (const [f, c] of Object.entries(files))
    execFileSync('sh', ['-c', `mkdir -p "$(dirname "$1")"; printf %s "$2" > "$1"`, 'sh', join(work, f), c]);
  git(work, 'add', '-A');
  git(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', message);
  git(work, 'push', '--quiet', bare, 'main');
  return git(work, 'rev-parse', 'HEAD');
}
const push = (name: string, files: Record<string, string>, message = 'more') =>
  commitTo(join(remotes, `${name}-seed`), join(remotes, `${name}.git`), files, message);

const repo = (over: Partial<WorkspaceRepo> & Pick<WorkspaceRepo, 'name' | 'remote'>): WorkspaceRepo => ({
  role: 'code',
  path: over.name,
  default_branch: 'main',
  merge_to: 'main',
  readonly: false,
  push_allow: [],
  push_deny: [],
  ...over,
});

/** Runs the clone step like the run image's entrypoint: only the session env. */
async function cloneStep(ws: PreparedWorkspace) {
  const steps: string[] = [];
  const tracker = new CloneStepTracker((state, extra) => steps.push(`${state} ${extra.detail ?? ''}`));
  let code = 0;
  let stderr: string;
  try {
    stderr = (
      await exec(process.execPath, [hostCloneScript()!, ws.clone!.path], {
        env: { PATH: hostGitPath(), HOME: tmp, GIT_CONFIG_NOSYSTEM: '1', ...ws.env },
      })
    ).stderr;
  } catch (err) {
    const e = err as { code?: number; stderr?: string };
    code = e.code ?? 1;
    stderr = e.stderr ?? '';
  }
  for (const l of stderr.split('\n')) tracker.feed(l);
  return { code, tracker, steps };
}

/** prepare → clone step → afterClone, as the run executor does. */
async function session(input: PrepareInput): Promise<PreparedWorkspace> {
  const ws = await wm.prepare(input);
  if (!ws.clone) return ws;
  const { code, tracker } = await cloneStep(ws);
  if (code !== 0) throw new Error(tracker.failure ?? `clone step exited ${code}`);
  return wm.afterClone(input, ws, { repos: tracker.repos, warnings: tracker.warnings });
}

const input = (id: string, repos: WorkspaceRepo[], over: Partial<PrepareInput> = {}): PrepareInput => ({
  projectSlug: 'alpha',
  sessionId: id,
  branch: `vibem/run-${id}`,
  repos,
  clone: true,
  ...over,
});

/** Every `.git` under a session workspace: none borrows objects (no alternates file). */
function alternatesUnder(ws: PreparedWorkspace): string[] {
  return ws.repos.filter((r) => existsSync(join(r.dir, '.git', 'objects', 'info', 'alternates'))).map((r) => r.name);
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-wsc-'));
  remotes = join(tmp, 'remotes');
  execFileSync('mkdir', ['-p', remotes]);
  wm = new WorkspaceManager(join(tmp, 'nodes'), undefined, { protocols: ['file'] });
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe('sessions the run clones itself (VM-952)', () => {
  it('a fresh session gets a clone plan, no mirror and no alternates; the clone step and afterClone finish it', async () => {
    const wsRemote = remote('ws', {
      'a.md': 'a\n',
      '.vibemachine/rules.md': 'Be careful.\n',
    });
    const code = remote('code', { 'src/a.ts': 'export {}\n' });
    const lib = remote('lib', { 'lib.txt': 'v1\n' });
    const repos = [
      repo({ name: 'workspace', role: 'workspace', path: '.', remote: wsRemote, push_allow: ['origin'] }),
      repo({ name: 'code', remote: code, path: 'repo' }),
      repo({ name: 'lib', role: 'reference', remote: lib, path: 'ref/lib' }),
    ];
    const prepared = await wm.prepare(input('R1', repos));
    expect(prepared.clone?.plan.repos.map((r) => [r.name, r.track, r.pushurl ?? null])).toEqual([
      ['workspace', 'main', null],
      ['code', 'main', 'vibem-push-denied://code/not-in-push_allow'],
      ['lib', 'main', 'vibem-push-denied://lib/not-in-push_allow'],
    ]);
    // Only the session's own directories are mounted; no mirror exists or is fetched.
    expect(prepared.mounts.map((m) => [m.source, m.readonly])).toEqual([
      [prepared.dir, false],
      [prepared.metaDir, true],
    ]);
    expect(existsSync(join(tmp, 'nodes', 'alpha', 'mirrors'))).toBe(false);
    expect(prepared.env.GIT_CONFIG_GLOBAL).toBe(join(prepared.metaDir, 'gitconfig'));
    // Not kept until the clone finished.
    expect(existsSync(join(tmp, 'nodes', 'alpha', 'sessions', 'R1', 'state.json'))).toBe(false);

    const { code: exit, tracker } = await cloneStep(prepared);
    expect(exit).toBe(0);
    const done = await wm.afterClone(input('R1', repos), prepared, {
      repos: tracker.repos,
      warnings: tracker.warnings,
    });
    expect(done.clone).toBeUndefined();
    expect(alternatesUnder(done)).toEqual([]);
    expect(existsSync(join(tmp, 'nodes', 'alpha', 'mirrors'))).toBe(false);
    expect(done.repos.map((r) => [r.name, r.branch, /^[0-9a-f]{40}$/.test(r.base)])).toEqual([
      ['workspace', 'vibem/run-R1', true],
      ['code', 'vibem/run-R1', true],
      ['lib', null, true],
    ]);
    expect(git(done.dir, 'branch', '--show-current')).toBe('vibem/run-R1');
    expect(await readFile(join(done.dir, 'repo', 'src', 'a.ts'), 'utf8')).toBe('export {}\n');
    expect(await readFile(join(done.dir, 'ref', 'lib', 'lib.txt'), 'utf8')).toBe('v1\n');
    // Rule files generated from .vibemachine/rules.md, untracked and excluded; nested repos excluded too.
    expect(await readFile(join(done.dir, 'CLAUDE.md'), 'utf8')).toContain('Be careful.');
    expect(await readFile(join(done.dir, 'AGENTS.md'), 'utf8')).toContain('Be careful.');
    expect(git(done.dir, 'status', '--porcelain')).toBe('');
    // What the other repos brought (VM-772): unknown on the first session, then counted.
    expect(done.fetched?.map((f) => [f.repo, f.before, f.new_commits])).toEqual([
      ['code', null, null],
      ['lib', null, null],
    ]);
    push('code', { 'src/b.ts': 'b\n' });
    push('code', { 'src/c.ts': 'c\n' });
    const next = await session(input('R2', repos));
    expect(next.fetched?.map((f) => [f.repo, f.new_commits])).toEqual([
      ['code', 2],
      ['lib', 0],
    ]);
    expect(existsSync(join(tmp, 'nodes', 'alpha', 'mirrors'))).toBe(false);
  });

  it('a commit pushed just before the start is in the clone; a run updating the remote meanwhile does not touch it', async () => {
    const wsRemote = remote('ws', { 'a.md': 'a\n' });
    const repos = [repo({ name: 'workspace', role: 'workspace', path: '.', remote: wsRemote })];
    const first = await session(input('A1', repos));
    const latest = push('ws', { 'b.md': 'b\n' }, 'pushed just before B starts');
    const second = await session(input('B1', repos));
    expect(second.repos[0]!.base).toBe(latest);
    expect(await readFile(join(second.dir, 'b.md'), 'utf8')).toBe('b\n');
    // A started earlier: its clone is its own (no shared objects), unchanged by B and by the remote moving on.
    expect(first.repos[0]!.base).not.toBe(latest);
    push('ws', { 'c.md': 'c\n' }, 'another run updates the remote');
    expect(git(first.dir, 'rev-parse', 'HEAD')).toBe(first.repos[0]!.base);
    expect(git(first.dir, 'fsck', '--connectivity-only', '--no-progress')).toBe('');
    expect(existsSync(join(first.dir, 'b.md'))).toBe(false);
    expect(alternatesUnder(first)).toEqual([]);
    expect(alternatesUnder(second)).toEqual([]);
    // Fetch still works in the run's clone (the remote's new branches and commits).
    git(first.dir, 'fetch', '--quiet', 'origin');
    expect(git(first.dir, 'rev-list', '--count', 'HEAD..origin/main')).toBe('2');
  });

  it('a resumed session keeps its clone (local commits too); a new session clones fresh', async () => {
    const wsRemote = remote('ws', { 'a.md': 'a\n' });
    const repos = [repo({ name: 'workspace', role: 'workspace', path: '.', remote: wsRemote })];
    const first = await session(input('CHAT1', repos, { branch: 'vibem/chat-CHAT1' }));
    await writeFile(join(first.dir, 'work.md'), 'in progress\n');
    git(first.dir, 'add', 'work.md');
    git(first.dir, '-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '--quiet', '-m', 'turn 1');
    const head = git(first.dir, 'rev-parse', 'HEAD');
    push('ws', { 'z.md': 'z\n' });
    // The next turn: same session id, kept state → no plan, nothing cloned or fetched, the same repos and base.
    const resumed = await wm.prepare(input('CHAT1', repos, { branch: 'vibem/chat-CHAT1' }));
    expect(resumed.clone).toBeUndefined();
    expect(resumed.fetched).toBeUndefined();
    expect(resumed.repos[0]!.base).toBe(first.repos[0]!.base);
    expect(git(resumed.dir, 'rev-parse', 'HEAD')).toBe(head);
    expect(existsSync(join(resumed.dir, 'z.md'))).toBe(false);
    expect(resumed.mounts.map((m) => m.source)).toEqual([resumed.dir, resumed.metaDir]);
    // A new session clones again and sees the remote's latest.
    const fresh = await wm.prepare(input('CHAT2', repos, { branch: 'vibem/chat-CHAT2' }));
    expect(fresh.clone?.plan.repos).toHaveLength(1);
    // A session whose clone never finished (node died) is prepared again from scratch.
    const again = await wm.prepare(input('CHAT2', repos, { branch: 'vibem/chat-CHAT2' }));
    expect(again.clone?.plan.repos).toHaveLength(1);
  });

  it('post-run git works from the clone: commits, changed paths and the push through the node', async () => {
    const wsRemote = remote('ws', { 'a.md': 'a\n' });
    const repos = [repo({ name: 'workspace', role: 'workspace', path: '.', remote: wsRemote, push_allow: [] })];
    const ws = await session(input('P1', repos));
    await writeFile(join(ws.dir, 'new.md'), 'new\n');
    git(ws.dir, 'add', 'new.md');
    git(ws.dir, '-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '--quiet', '-m', 'feat: new');
    const commits = await wm.commits('alpha', 'P1', repos[0]!, 'vibem/run-P1', ws.repos[0]!.base);
    expect(commits.map((c) => c.message)).toEqual(['feat: new']);
    expect(await wm.changedPaths('alpha', 'P1', repos[0]!, 'vibem/run-P1', ws.repos[0]!.base)).toEqual(['new.md']);
    await wm.push('alpha', 'P1', repos[0]!, 'vibem/run-P1');
    expect(git(wsRemote, 'log', '--format=%s', '-1', 'vibem/run-P1')).toBe('feat: new');
  });

  it('start refs (VM-255), an empty remote and a missing reference branch', async () => {
    const wsRemote = remote('ws', { 'a.md': 'a\n' });
    const seed = join(remotes, 'ws-seed');
    git(seed, 'checkout', '--quiet', '-b', 'release');
    const rel = commitTo(seed, wsRemote, { 'r.md': 'r\n' }, 'release');
    git(seed, 'push', '--quiet', wsRemote, 'release');
    const empty = join(remotes, 'empty.git');
    execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', empty]);
    const lib = remote('lib', { 'l.md': 'l\n' });
    const repos = [
      repo({ name: 'workspace', role: 'workspace', path: '.', remote: wsRemote }),
      repo({ name: 'empty', remote: empty, path: 'empty' }),
      repo({ name: 'lib', role: 'reference', remote: lib, path: 'lib', default_branch: 'stable' }),
    ];
    const ws = await session(input('S1', repos, { start: { branch: 'release' } }));
    expect(ws.repos.map((r) => [r.name, r.base, r.missing ?? false])).toEqual([
      ['workspace', rel, false],
      ['empty', '', false],
      ['lib', '', true],
    ]);
    expect(ws.warnings?.join('\n')).toMatch(/empty: no branch release/);
    expect(ws.warnings?.join('\n')).toMatch(/lib: reference branch stable does not exist/);
    // A branch no repo has is refused, as on the mirror path.
    await expect(session(input('S2', repos, { start: { branch: 'nope' } }))).rejects.toThrow(
      /branch nope was not found in any of the project's repos/,
    );
  });

  it('SSH remotes stay on the mirror path until VM-961 (VM-954); without clone the node prepares as before', async () => {
    const wsRemote = remote('ws', { 'a.md': 'a\n' });
    const repos = [repo({ name: 'workspace', role: 'workspace', path: '.', remote: wsRemote })];
    const ssh = [...repos, repo({ name: 'gh', remote: 'git@github.example.com:acme/gh.git', path: 'gh' })];
    // An SSH repo without a deploy key is refused by the mirror path: proof that it was taken.
    await expect(wm.prepare(input('SSH1', ssh))).rejects.toThrow(/remote transport ssh is not allowed/);
    const plain = await wm.prepare(input('M1', repos, { clone: false }));
    expect(plain.clone).toBeUndefined();
    expect(alternatesUnder(plain)).toEqual(['workspace']);
    // Transports the node does not allow are refused before any plan is written.
    const strict = new WorkspaceManager(join(tmp, 'nodes'), undefined, {});
    await expect(strict.prepare(input('X1', repos))).rejects.toThrow(/remote transport file is not allowed/);
  });
});
