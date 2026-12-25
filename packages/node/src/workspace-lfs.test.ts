// Files a run commits through Git LFS (VM-2410): the node's push brings their contents to the remote or is refused.
// Real git and git-lfs; tests that need git-lfs are skipped without it.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { freeTestPort } from '../../master/test/ports.js';
import { startHttpGit, type HttpGitServer } from '../test/http-git.js';
import { lfsObjectPath, parseCatFileBatch, parseLfsPointer } from './lfs.js';
import { GitError, hostGit, WorkspaceManager, type GitRunner, type WorkspaceRepo } from './workspace.js';

const hasLfs = spawnSync('git-lfs', ['version']).status === 0;
const branch = 'vibem/run-RUN1';
const contents = 'the contents of a large file\n';
const oidOf = (text: string) => createHash('sha256').update(text).digest('hex');
const pointerOf = (text: string) =>
  `version https://git-lfs.github.com/spec/v1\noid sha256:${oidOf(text)}\nsize ${text.length}\n`;

let tmp: string;
let origin: string;
let server: HttpGitServer | undefined;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, HOME: tmp, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-lfs-'));
  origin = join(tmp, 'remotes', 'ws.git');
  git(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
  const seed = join(tmp, 'seed');
  git(tmp, 'clone', '-q', origin, seed);
  await writeFile(join(seed, 'a.md'), 'a\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-qm', 'seed');
  git(seed, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
});
afterEach(async () => {
  await server?.close();
  server = undefined;
  await rm(tmp, { recursive: true, force: true });
});

const repoAt = (remote: string): WorkspaceRepo => ({
  name: 'workspace',
  role: 'workspace',
  remote,
  path: '.',
  default_branch: 'main',
  merge_to: 'main',
  readonly: false,
  push_allow: ['origin'],
  push_deny: [],
});

/** A session whose run committed `model.bin` as an LFS pointer (written by hand), with its contents in `.git/lfs`. */
async function session(opts: { runner?: GitRunner; lfsconfig?: string; keepContents?: boolean } = {}) {
  const repo = repoAt(origin);
  const wm = new WorkspaceManager(join(tmp, 'nodes'), opts.runner, { protocols: ['file'] });
  const { dir } = await wm.prepare({ projectSlug: 'p', sessionId: 'RUN1', branch, repos: [repo] });
  if (opts.lfsconfig) await writeFile(join(dir, '.lfsconfig'), opts.lfsconfig);
  await writeFile(join(dir, 'model.bin'), pointerOf(contents));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'add the model');
  const object = lfsObjectPath(join(dir, '.git'), oidOf(contents));
  if (opts.keepContents !== false) {
    await mkdir(join(object, '..'), { recursive: true });
    await writeFile(object, contents);
  }
  return { wm, dir, object, push: () => wm.push('p', 'RUN1', repo, branch) };
}
const pushed = () => git(origin, 'branch', '--list', branch) !== '';
const stored = (text = contents) => existsSync(lfsObjectPath(origin, oidOf(text)));

describe('files in Git LFS (VM-2410)', () => {
  it.skipIf(!hasLfs)('uploads the contents of a file the run committed with git-lfs, then the branch', async () => {
    const repo = repoAt(origin);
    const wm = new WorkspaceManager(join(tmp, 'nodes'), undefined, { protocols: ['file'] });
    const { dir } = await wm.prepare({ projectSlug: 'p', sessionId: 'RUN1', branch, repos: [repo] });
    git(dir, 'lfs', 'install', '--local');
    git(dir, 'lfs', 'track', '*.bin');
    await writeFile(join(dir, 'model.bin'), contents);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'add the model');
    // A push on demand: imported while the run is frozen, pushed from the staging repo alone.
    await wm.commits('p', 'RUN1', repo, branch, '');
    await rm(join(dir, '.git', 'lfs'), { recursive: true });
    await wm.push('p', 'RUN1', repo, branch, undefined, undefined, { imported: true });
    expect([pushed(), stored()]).toEqual([true, true]);
  });

  it.skipIf(!hasLfs)("uploads over http with the node's credentials; refuses on a server without LFS", async () => {
    const auth = { username: 'bot', password: 'secret-1' };
    git(origin, 'config', 'http.receivepack', 'true');
    await session();
    for (const lfs of [undefined, join(tmp, 'lfs-store')]) {
      server = await startHttpGit(join(tmp, 'remotes'), await freeTestPort(), auth, lfs ? { lfs } : {});
      const http = new WorkspaceManager(join(tmp, 'nodes'), undefined, { protocols: ['http'] });
      const push = http.push('p', 'RUN1', repoAt(`${server.url}/ws.git`), branch, {
        username: auth.username,
        token: auth.password,
        origin: server.url,
      });
      if (lfs) await push;
      else await expect(push).rejects.toThrow(/^push refused: the contents of model\.bin \(Git LFS\).*upload failed/);
      expect(pushed()).toBe(!!lfs);
      if (lfs) expect(existsSync(join(lfs, oidOf(contents)))).toBe(true);
      await server.close();
      server = undefined;
    }
  });

  it.skipIf(!hasLfs)('refuses when the session lacks the contents, or has others under their name', async () => {
    const s = await session({ keepContents: false });
    await expect(s.push()).rejects.toThrow(/^push refused: the contents of model\.bin \(Git LFS\)/);
    await mkdir(join(s.object, '..'), { recursive: true });
    // Same size, other contents; then a link out of the session.
    await writeFile(s.object, contents.toUpperCase());
    await expect(s.push()).rejects.toThrow(/^push refused/);
    await rm(s.object);
    await writeFile(join(tmp, 'outside'), contents);
    await symlink(join(tmp, 'outside'), s.object);
    await expect(s.push()).rejects.toThrow(/^push refused/);
    expect([pushed(), stored()]).toEqual([false, false]);
    await rm(s.object);
    await writeFile(s.object, contents);
    await s.push();
    expect([pushed(), stored()]).toEqual([true, true]);
  });

  it('refuses on a node without git-lfs; a file the remote already had is no reason', async () => {
    const real = hostGit();
    const runner: GitRunner = {
      run: (args, opts) =>
        args.includes('lfs') ? Promise.reject(new GitError("git: 'lfs' is not a git command")) : real.run(args, opts),
    };
    const s = await session({ runner });
    await expect(s.push()).rejects.toThrow(/model\.bin \(Git LFS\).*git-lfs is not installed on the node/);
    expect(pushed()).toBe(false);
    // The remote's history has the file: removed there, restored by the run.
    const seed = join(tmp, 'seed');
    await writeFile(join(seed, 'old.bin'), pointerOf(contents));
    git(seed, 'add', '-A');
    git(seed, 'commit', '-qm', 'model');
    git(seed, 'rm', '-q', 'old.bin');
    git(seed, 'commit', '-qm', 'drop it');
    git(seed, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
    await s.push();
    expect(pushed()).toBe(true);
  });

  it('refuses a repo whose .lfsconfig names another server', async () => {
    const s = await session({ lfsconfig: '[lfs]\n\turl = https://lfs.example.com/store\n' });
    await expect(s.push()).rejects.toThrow(/\.lfsconfig names another LFS server/);
    expect(pushed()).toBe(false);
  });

  it("uploads through the master's git proxy, without git-lfs; refuses what neither side has (VM-2888)", async () => {
    const real = hostGit();
    const runner: GitRunner = {
      run: (args, opts) =>
        args.includes('lfs') ? Promise.reject(new GitError("git: 'lfs' is not a git command")) : real.run(args, opts),
    };
    const s = await session({ keepContents: false });
    git(origin, 'config', 'http.receivepack', 'true');
    await symlink(origin, join(tmp, 'remotes', 'workspace.git'));
    const lfs = join(tmp, 'lfs-store');
    const port = await freeTestPort();
    server = await startHttpGit(join(tmp, 'remotes'), port, { username: 'vibem-node', password: 't' }, { lfs });
    const http = new WorkspaceManager(join(tmp, 'nodes'), runner, { protocols: ['http'] });
    // The name in the master's certificate, pinned to its address as for git.
    const ssh = {
      url: `http://vibem-master:${port}`,
      resolve: `vibem-master:${port}:127.0.0.1`,
      token: 't',
      repos: ['workspace'],
    };
    const push = () => http.push('p', 'RUN1', repoAt('http://git.example.com/ws.git'), branch, undefined, ssh);
    await expect(push()).rejects.toThrow(/^push refused: the contents of model\.bin \(Git LFS\).*neither the session/);
    expect(pushed()).toBe(false);
    await mkdir(join(s.object, '..'), { recursive: true });
    await writeFile(s.object, contents);
    await push();
    expect([pushed(), existsSync(join(lfs, oidOf(contents)))]).toEqual([true, true]);
  });

  it('leaves files that only contain a pointer alone', async () => {
    const s = await session({ keepContents: false });
    await writeFile(join(s.dir, 'model.bin'), `# an example\n${pointerOf(contents)}`);
    git(s.dir, 'commit', '-qa', '--amend', '-m', 'docs');
    await s.push();
    expect(pushed()).toBe(true);
  });

  it('reads pointers and cat-file output', () => {
    expect(parseLfsPointer(pointerOf('x'))).toEqual({ oid: oidOf('x'), size: 1 });
    expect(parseLfsPointer(`text\n${pointerOf('x')}`)).toBeNull();
    const out = 'aa blob 3\n\xff\n\n\nbb missing\ncc tree 2\nzz\ndd blob 0\n\n';
    expect([...parseCatFileBatch(out)]).toEqual([
      ['aa', '\xff\n\n'],
      ['dd', ''],
    ]);
  });
});
