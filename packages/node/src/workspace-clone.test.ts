// Sessions whose repos the run clones itself (task VM-952, part 2 of VM-805): the workspace manager writes a clone
// plan instead of session repos the node clones, the run image's clone step (`images/vibemachine-run/vibem-clone.mjs`,
// run here as the container's entrypoint would, with only the session env) clones fresh from the remotes, and
// `afterClone` finishes the session. Real git, local bare repositories as remotes.
import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { standSshRemote, startReadProxyStand } from '../../master/test/read-proxy-stand.js';
import { hostGitPath } from '../test/git-path.js';
import { CloneStepTracker } from './clone-plan.js';
import { hostCloneScript } from './runs.js';
import {
  sshRemoteSpellings,
  WorkspaceManager,
  type PrepareInput,
  type PreparedWorkspace,
  type WorkspaceRepo,
} from './workspace.js';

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
async function cloneStep(ws: PreparedWorkspace, extraEnv: Record<string, string> = {}) {
  const steps: string[] = [];
  const tracker = new CloneStepTracker((state, extra) => steps.push(`${state} ${extra.detail ?? ''}`));
  let code = 0;
  let stderr: string;
  try {
    stderr = (
      await exec(process.execPath, [hostCloneScript()!, ws.clone!.path], {
        env: { PATH: hostGitPath(), HOME: tmp, GIT_CONFIG_NOSYSTEM: '1', ...ws.env, ...extraEnv },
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

  it('VM-953: push after the run, push on demand and salvage go from the clone through a per-session staging repo', async () => {
    const wsRemote = remote('ws', { 'a.md': 'a\n' });
    const repos = [repo({ name: 'workspace', role: 'workspace', path: '.', remote: wsRemote })];
    const ws = await session(input('Q1', repos));
    // The file browser's shared copy cannot even be written: post-run git does not need it.
    await writeFile(join(tmp, 'nodes', 'alpha', 'mirrors'), 'not a directory\n');
    const commit = (file: string, msg: string) => {
      execFileSync('sh', ['-c', 'printf %s "$2" > "$1"', 'sh', join(ws.dir, file), `${file}\n`]);
      git(ws.dir, 'add', file);
      git(ws.dir, '-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '--quiet', '-m', msg);
    };
    // Push on demand (VM-154): the branch is imported while the run is frozen, then pushed from the staging repo.
    commit('one.md', 'one');
    expect((await wm.commits('alpha', 'Q1', repos[0]!, 'vibem/run-Q1', ws.repos[0]!.base)).length).toBe(1);
    await wm.push('alpha', 'Q1', repos[0]!, 'vibem/run-Q1', undefined, undefined, { imported: true });
    expect(git(wsRemote, 'log', '--format=%s', '-1', 'vibem/run-Q1')).toBe('one');
    // After the run.
    commit('two.md', 'two');
    await wm.push('alpha', 'Q1', repos[0]!, 'vibem/run-Q1');
    expect(git(wsRemote, 'log', '--format=%s', '-1', 'vibem/run-Q1')).toBe('two');
    // Salvage (VM-155): a later node process finds the session dir and pushes from it.
    commit('three.md', 'WIP salvaged');
    const later = new WorkspaceManager(join(tmp, 'nodes'), undefined, { protocols: ['file'] });
    expect(
      (await later.commits('alpha', 'Q1', repos[0]!, 'vibem/run-Q1', ws.repos[0]!.base)).map((c) => c.message),
    ).toEqual(['WIP salvaged', 'two', 'one']);
    await later.push('alpha', 'Q1', repos[0]!, 'vibem/run-Q1');
    expect(git(wsRemote, 'log', '--format=%s', '-1', 'vibem/run-Q1')).toBe('WIP salvaged');
    // The staging repo lives in the session dir (never mounted) and goes with it.
    const staging = join(tmp, 'nodes', 'alpha', 'sessions', 'Q1', 'push', 'workspace.git');
    expect(existsSync(staging)).toBe(true);
    expect(ws.mounts.some((m) => m.source.includes('/push/'))).toBe(false);
    await wm.release('alpha', 'Q1', repos);
    expect(existsSync(staging)).toBe(false);
  });

  it('VM-953: the size and core-dump checks still apply to a clone; the agent cannot push to the remote itself', async () => {
    const wsRemote = remote('ws', { 'a.md': 'a\n' });
    const repos = [repo({ name: 'workspace', role: 'workspace', path: '.', remote: wsRemote })];
    const small = new WorkspaceManager(join(tmp, 'nodes'), undefined, {
      protocols: ['file'],
      pushFileLimitBytes: 4096,
    });
    const prepIn = input('Z1', repos);
    const prepared = await small.prepare(prepIn);
    const { tracker } = await cloneStep(prepared);
    const ws = await small.afterClone(prepIn, prepared, { repos: tracker.repos, warnings: tracker.warnings });
    execFileSync('sh', [
      '-c',
      'head -c 10000 /dev/zero > "$1"; printf x > "$2"',
      'sh',
      join(ws.dir, 'big.bin'),
      join(ws.dir, 'core.1234'),
    ]);
    git(ws.dir, 'add', '-A');
    git(ws.dir, '-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '--quiet', '-m', 'oops');
    await expect(small.push('alpha', 'Z1', repos[0]!, 'vibem/run-Z1')).rejects.toThrow(
      /big\.bin.*core\.1234|core\.1234.*big\.bin/,
    );
    expect(git(wsRemote, 'branch', '--list', 'vibem/run-Z1')).toBe('');
    // The agent's own push goes to the dead push URL of the plan (push_allow is empty).
    const pushed = await exec('git', ['-C', ws.dir, 'push', 'origin', 'HEAD'], {
      env: { PATH: hostGitPath(), HOME: tmp, GIT_CONFIG_NOSYSTEM: '1', ...ws.env },
    }).then(
      () => 'pushed',
      (err: { stderr?: string }) => err.stderr ?? '',
    );
    expect(pushed).toMatch(/vibem-push-denied/);
    expect(git(wsRemote, 'branch', '--list', 'vibem/run-Z1')).toBe('');
  });

  it('VM-953: a merge run merges a run branch pushed after it started with full merge-base history; node merges use a throwaway repo', async () => {
    const wsRemote = remote('ws', { 'a.md': 'a\n' });
    const repos = [repo({ name: 'workspace', role: 'workspace', path: '.', remote: wsRemote })];
    const merge = await session(input('M1', repos, { branch: 'vibem/run-M1' }));
    // A dev run's branch, pushed after the merge run cloned; main moves on too.
    const seed = join(remotes, 'ws-seed');
    git(seed, 'checkout', '--quiet', '-b', 'vibem/run-DEV');
    commitTo(seed, wsRemote, { 'feature.md': 'f\n' }, 'feature');
    git(seed, 'push', '--quiet', wsRemote, 'vibem/run-DEV');
    git(seed, 'checkout', '--quiet', 'main');
    push('ws', { 'main.md': 'm\n' }, 'main moves');
    git(merge.dir, 'fetch', '--quiet', 'origin');
    const mb = git(merge.dir, 'merge-base', 'origin/main', 'origin/vibem/run-DEV');
    expect(mb).toBe(git(wsRemote, 'rev-parse', 'main~1'));
    git(
      merge.dir,
      '-c',
      'user.name=m',
      '-c',
      'user.email=m@m',
      'merge',
      '--quiet',
      '--no-ff',
      '--no-edit',
      '-m',
      'merge',
      'origin/vibem/run-DEV',
    );
    expect(git(merge.dir, 'ls-files').split('\n')).toEqual(expect.arrayContaining(['feature.md', 'a.md']));
    // A node-side merge (generic remotes, task 333): fresh, full history, nothing left behind.
    const result = await wm.mergeBranch('alpha', repos[0]!, {
      head: 'vibem/run-DEV',
      base: 'main',
      title: 'Merge DEV',
    });
    expect(result.status).toBe('merged');
    expect(git(wsRemote, 'log', '--format=%s', '-1', 'main')).toBe('Merge DEV');
    expect(
      existsSync(join(tmp, 'nodes', 'alpha', 'merges')) ? readdirSync(join(tmp, 'nodes', 'alpha', 'merges')) : [],
    ).toEqual([]);
    expect(existsSync(join(tmp, 'nodes', 'alpha', 'mirrors'))).toBe(false);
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

  it('SSH remotes the proxy does not serve and sessions without clone are cloned by the node, no mirror (VM-955)', async () => {
    const wsRemote = remote('ws', { 'a.md': 'a\n' });
    const repos = [repo({ name: 'workspace', role: 'workspace', path: '.', remote: wsRemote })];
    const ssh = [...repos, repo({ name: 'gh', remote: 'git@github.example.com:acme/gh.git', path: 'gh' })];
    // An SSH repo without a deploy key is refused by the node's own clone: proof that it was taken.
    await expect(wm.prepare(input('SSH1', ssh))).rejects.toThrow(/remote transport ssh is not allowed/);
    const plain = await wm.prepare(input('M1', repos, { clone: false }));
    expect(plain.clone).toBeUndefined();
    expect(alternatesUnder(plain)).toEqual([]);
    expect(plain.mounts.map((m) => m.source)).toEqual([plain.dir, plain.metaDir]);
    expect(existsSync(join(tmp, 'nodes', 'alpha', 'mirrors'))).toBe(false);
    // Transports the node does not allow are refused before any plan is written.
    const strict = new WorkspaceManager(join(tmp, 'nodes'), undefined, {});
    await expect(strict.prepare(input('X1', repos))).rejects.toThrow(/remote transport file is not allowed/);
  });

  it('SSH repos clone in the run through the proxy (VM-961): every spelling resolves to it, no key reaches the run', async () => {
    const RUN = '01RUNSSHCLONE0000000000001';
    const stand = await startReadProxyStand(join(tmp, 'stand'), {}, { [RUN]: 'alpha' }, { alpha: { gh: 'gh-up' } });
    try {
      const token = stand.proxy.issue(RUN, 'project').token;
      const wsRemote = remote('ws', { 'a.md': 'a\n' });
      const remoteUrl = standSshRemote('gh-up');
      const repos = [
        repo({ name: 'workspace', role: 'workspace', path: '.', remote: wsRemote, push_allow: ['origin'] }),
        repo({ name: 'gh', remote: remoteUrl, path: 'gh' }),
      ];
      // The node's own proxy token (VM-963) stays node-side.
      const nodeToken = stand.proxy.issueNode(RUN, 'p-alpha', { branch: `vibem/run-${RUN}` }).token;
      const ssh = { url: stand.proxyUrl, token: nodeToken };
      const inp = input(RUN, repos, { readProxy: stand.proxyUrl, readProxySsh: true, ssh });
      const prepared = await wm.prepare(inp);
      expect(prepared.clone?.plan.repos.map((r) => r.remote)).toEqual([wsRemote, remoteUrl]);
      expect(prepared.mounts.map((m) => m.source).join(' ')).not.toMatch(/mirrors|\.ssh/);
      const gitconfig = await readFile(prepared.env.GIT_CONFIG_GLOBAL!, 'utf8');
      for (const spelling of sshRemoteSpellings(remoteUrl)!.spellings)
        expect(gitconfig).toContain(`insteadOf = "${spelling}"`);
      expect(gitconfig).not.toContain(nodeToken);
      expect(gitconfig).not.toMatch(/sshCommand|extraHeader/);
      expect(Object.keys(prepared.env).join(' ')).not.toMatch(/SSH/);
      expect(JSON.stringify(prepared.env)).not.toContain(nodeToken);
      const { code, tracker, steps } = await cloneStep(prepared, { VIBEM_GIT_READ_TOKEN: token });
      expect(code, steps.join('\n')).toBe(0);
      const ws = await wm.afterClone(inp, prepared, { repos: tracker.repos, warnings: tracker.warnings });
      const gh = ws.repos.find((r) => r.name === 'gh')!;
      const head = git(stand.seeder.repoDir('gh-up'), 'rev-parse', 'main');
      expect(gh.base).toBe(head);
      expect(await readFile(join(gh.dir, 'README.md'), 'utf8')).toBe('# gh-up\n');
      // The other spellings an agent or tool may write reach the proxy too (ls-remote over the session's config).
      const env = { ...process.env, ...prepared.env, VIBEM_GIT_READ_TOKEN: token, GIT_CONFIG_NOSYSTEM: '1' };
      for (const spelling of [
        'ssh://git@ssh.example.invalid/acme/gh-up.git',
        'git@ssh.example.invalid:/acme/gh-up.git',
      ]) {
        const { stdout } = await exec('git', ['ls-remote', spelling, 'refs/heads/main'], { env });
        expect(stdout.split('\t')[0]).toBe(head);
      }
    } finally {
      await stand.close();
    }
  });

  it('VM-963: the node pushes SSH repos through the proxy with its own token, no deploy key on the node', async () => {
    const RUN = '01RUNSSHPUSH00000000000001';
    const stand = await startReadProxyStand(join(tmp, 'stand'), {}, { [RUN]: 'alpha' }, { alpha: { gh: 'gh-up' } });
    try {
      const branch = `vibem/run-${RUN}`;
      const remoteUrl = standSshRemote('gh-up');
      const wsRemote = remote('ws', { 'a.md': 'a\n' });
      const repos = [
        repo({ name: 'workspace', role: 'workspace', path: '.', remote: wsRemote, push_allow: [] }),
        repo({ name: 'gh', remote: remoteUrl, path: 'gh' }),
      ];
      const nodeToken = stand.proxy.issueNode(RUN, 'p-alpha', { branch }).token;
      const ssh = { url: stand.proxyUrl, token: nodeToken };
      // The node clones the SSH repo itself through the proxy (a session without the clone step).
      const ws = await wm.prepare(input(RUN, repos, { clone: false, ssh }));
      const gh = ws.repos.find((r) => r.name === 'gh')!;
      expect(await readFile(join(gh.dir, 'README.md'), 'utf8')).toBe('# gh-up\n');
      await writeFile(join(gh.dir, 'new.md'), 'new\n');
      git(gh.dir, 'add', 'new.md');
      git(gh.dir, '-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '--quiet', '-m', 'feat: over the proxy');
      // Post-run push (also push on demand and salvage: the same call) with the node token; the agent's push_own is
      // denied on this proxy, the node token is not bound by it.
      await wm.push('alpha', RUN, repos[1]!, branch, undefined, ssh);
      expect(git(stand.seeder.repoDir('gh-up'), 'log', '--format=%s', '-1', branch)).toBe('feat: over the proxy');
      expect(stand.pushes.map((p) => [p.result, p.node, p.updates.map((u) => u.ref)])).toEqual([
        ['ok', true, [`refs/heads/${branch}`]],
      ]);
      // Nothing of the token or a key on disk outside git's env; no ssh dir without a CA.
      expect(existsSync(join(tmp, 'nodes', '.ssh', 'alpha', RUN))).toBe(false);
      // Another branch is refused by the proxy's push rules.
      git(gh.dir, 'branch', 'other');
      await expect(wm.push('alpha', RUN, repos[1]!, 'other', undefined, ssh)).rejects.toThrow();
      expect(stand.pushes.at(-1)?.result).toBe('refused');
      // Without the node token the SSH repo is refused before any transport (ssh is never allowed on the node).
      await expect(wm.push('alpha', RUN, repos[1]!, branch)).rejects.toThrow(/remote transport ssh is not allowed/);
      // A dead token: 401.
      stand.proxy.revokeNode(RUN);
      await expect(wm.push('alpha', RUN, repos[1]!, branch, undefined, ssh)).rejects.toThrow();
    } finally {
      await stand.close();
    }
  });

  it('VM-1355: https repos of a provider whose credential expires go through the proxy with the node token', async () => {
    const RUN = '01RUNHTTPPUSH0000000000001';
    // `gh` is an http(s) repo the provider serves (a GitHub App's repo): the upstream wants the provider credential,
    // which only the master has.
    const stand = await startReadProxyStand(join(tmp, 'stand'), { alpha: { gh: 'gh-app' } }, { [RUN]: 'alpha' });
    try {
      const branch = `vibem/run-${RUN}`;
      const upstream = stand.seeder.repoDir('gh-app');
      const wsRemote = remote('ws', { 'a.md': 'a\n' });
      // The record URL of the repo (what the provider's API calls it); the node never talks to it directly.
      const ghRemote = `${stand.proxyUrl.replace(/\/git-proxy$/, '')}/upstream/acme/gh-app.git`;
      const repos = [
        repo({ name: 'workspace', role: 'workspace', path: '.', remote: wsRemote, push_allow: [] }),
        repo({ name: 'gh', remote: ghRemote, path: 'gh' }),
      ];
      const nodeToken = stand.proxy.issueNode(RUN, 'p-alpha', { branch }).token;
      const ssh = { url: stand.proxyUrl, token: nodeToken, repos: ['gh'] };
      const ws = await wm.prepare(input(RUN, repos, { clone: false, ssh }));
      const gh = ws.repos.find((r) => r.name === 'gh')!;
      expect(await readFile(join(gh.dir, 'README.md'), 'utf8')).toBe('# gh-app\n');
      await writeFile(join(gh.dir, 'new.md'), 'new\n');
      git(gh.dir, 'add', 'new.md');
      git(gh.dir, '-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '--quiet', '-m', 'feat: app repo');
      const reads = stand.credentialReads();
      // The post-run push (hours later in a real run) needs no credential on the node: the proxy reads it now.
      await wm.push('alpha', RUN, repos[1]!, branch, undefined, ssh);
      expect(git(upstream, 'log', '--format=%s', '-1', branch)).toBe('feat: app repo');
      expect(stand.credentialReads()).toBeGreaterThan(reads);
      expect(stand.pushes.map((p) => [p.result, p.node])).toEqual([['ok', true]]);
      // A repo not named in the list is not rewritten: the node would talk to the record URL itself (404 here).
      await expect(wm.push('alpha', RUN, repos[1]!, branch, undefined, { ...ssh, repos: [] })).rejects.toThrow();
      expect(stand.pushes).toHaveLength(1);
    } finally {
      await stand.close();
    }
  });

  it('spellings of SSH remotes', () => {
    expect(sshRemoteSpellings('git@h.example:acme/r.git')).toEqual({
      name: 'r',
      spellings: [
        'git@h.example:acme/r.git',
        'ssh://git@h.example/acme/r.git',
        'ssh://git@h.example:22/acme/r.git',
        'git@h.example:/acme/r.git',
      ],
    });
    expect(sshRemoteSpellings('ssh://git@h.example:2222/srv/r.git')).toEqual({
      name: 'r',
      spellings: ['ssh://git@h.example:2222/srv/r.git'],
    });
    expect(sshRemoteSpellings('ssh://h.example/srv/r')?.spellings).toEqual([
      'ssh://h.example/srv/r',
      'ssh://h.example:22/srv/r',
    ]);
    expect(sshRemoteSpellings('git@h.example:-oProxyCommand=x')).toBeUndefined();
    expect(sshRemoteSpellings('https://h.example/r.git')).toBeUndefined();
    expect(sshRemoteSpellings('git@h.example:acme/')?.name).toBe('acme');
  });
});
