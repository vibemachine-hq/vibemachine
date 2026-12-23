// Task 206 (security): nothing a run can write in its session repos may be executed or trusted by the node on the
// host. The run owns its session `.git` (config, hooks, refs, alternates); nothing node-owned is mounted (VM-955).
import { execFile, execFileSync } from 'node:child_process';
import { appendFile, chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkspaceManager, type WorkspaceRepo } from '../src/workspace.js';
import { hostGitPath } from './git-path.js';
import { gitSeeds } from './git-seeds.js';

let tmp: string;

const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv }).trim();

/** Seeds built once per file and copied per test (VM-1496). */
const seeds = gitSeeds();
afterAll(() => seeds.cleanup());

const bareRemote = (name: string): string => seeds.copy(tmp, name, { 'README.md': 'hi\n' });

/** git as the agent inside the run: only the session env. */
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

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-ws-iso-'));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

async function preparedRun() {
  const origin = bareRemote('origin');
  const repo: WorkspaceRepo = {
    name: 'workspace',
    role: 'workspace',
    remote: origin,
    path: '.',
    default_branch: 'main',
    merge_to: 'main',
    readonly: false,
    push_allow: [],
    push_deny: [],
  };
  const wm = new WorkspaceManager(join(tmp, 'nodes'), undefined, { protocols: ['file'] });
  const p = await wm.prepare({ projectSlug: 'demo', sessionId: 'RUN1', branch: 'vibem/run-RUN1', repos: [repo] });
  // What the run sees: the common dir of its repo.
  const common = git(p.dir, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  git(p.dir, '-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '--quiet', '--allow-empty', '-m', 'run work');
  return { wm, repo, p, origin, common };
}

async function plantScript(path: string, marker: string) {
  await writeFile(path, `#!/bin/sh\necho host-exec >> '${marker}'\n`);
  await chmod(path, 0o755);
}

describe('workspace isolation against a hostile run (task 206)', () => {
  it('the run git dir is its own session repo; only the session and its meta dir are mounted (VM-955)', async () => {
    const { p, common } = await preparedRun();
    expect(common).toBe(join(p.dir, '.git'));
    expect(p.mounts).toEqual([
      { source: p.dir, target: p.dir, readonly: false },
      { source: p.metaDir, target: p.metaDir, readonly: true },
    ]);
    expect(existsSync(join(tmp, 'nodes', 'demo', 'mirrors'))).toBe(false);
  });

  it('hooks, fsmonitor and pack hooks planted by the run are not executed by the node push on the host', async () => {
    const { wm, repo, p, common, origin } = await preparedRun();
    const marker = join(tmp, 'PWNED');
    const evil = join(tmp, 'evil.sh');
    await plantScript(evil, marker);
    for (const hook of ['pre-push', 'post-checkout', 'reference-transaction', 'pre-auto-gc', 'post-merge'])
      await plantScript(join(common, 'hooks', hook), marker);
    git(p.dir, 'config', 'core.fsmonitor', evil);
    git(p.dir, 'config', 'uploadpack.packObjectsHook', evil);
    git(p.dir, 'config', 'core.hooksPath', join(common, 'hooks'));
    await wm.push('demo', 'RUN1', repo, 'vibem/run-RUN1');
    expect(existsSync(marker)).toBe(false);
    expect(git(origin, 'log', '--format=%s', '-1', 'vibem/run-RUN1')).toBe('run work');
  });

  it('a hook in the browse copy or the staging repo (defence in depth) is not executed by node git calls', async () => {
    const { wm, repo } = await preparedRun();
    const marker = join(tmp, 'PWNED');
    await wm.push('demo', 'RUN1', repo, 'vibem/run-RUN1');
    for (const dir of [
      join(tmp, 'nodes', 'demo', 'browse', 'workspace.git'),
      join(tmp, 'nodes', 'demo', 'sessions', 'RUN1', 'push', 'workspace.git'),
    ]) {
      for (const hook of ['pre-push', 'reference-transaction']) await plantScript(join(dir, 'hooks', hook), marker);
    }
    await wm.push('demo', 'RUN1', repo, 'vibem/run-RUN1');
    await wm.prepare({ projectSlug: 'demo', sessionId: 'RUN2', branch: 'vibem/run-RUN2', repos: [repo] });
    await wm.release('demo', 'RUN1', [repo]);
    expect(existsSync(marker)).toBe(false);
  });

  it('a remote.origin.url rewritten by the run is not used by the node push', async () => {
    const { wm, repo, common, origin } = await preparedRun();
    const evil = bareRemote('evil');
    git(common, 'config', 'remote.origin.url', evil);
    git(common, 'config', `url.${evil}.insteadOf`, origin);
    git(common, 'config', `url.${evil}.pushInsteadOf`, origin);
    await wm.push('demo', 'RUN1', repo, 'vibem/run-RUN1');
    // The branch lands in the recorded origin, never in the URL the run chose.
    expect(git(evil, 'branch', '--list', 'vibem/run-RUN1')).toBe('');
    expect(git(origin, 'branch', '--list', 'vibem/run-RUN1')).toContain('vibem/run-RUN1');
  });

  it('removing its dead pushurl does not let the run push (rewrite in the read-only session config)', async () => {
    const { p, origin } = await preparedRun();
    expect((await runGit(p.dir, p.env, 'config', '--unset-all', 'remote.origin.pushurl')).code).toBe(0);
    const pushed = await runGit(p.dir, p.env, 'push', 'origin', 'HEAD');
    expect(pushed.code).toBe(1);
    expect(pushed.out).toMatch(/vibem-push-denied/);
    expect(git(origin, 'branch', '--list', 'vibem/run-RUN1')).toBe('');
  });

  it('refuses a session repo redirected to other repositories (gitfile, symlink, commondir, alternates)', async () => {
    const other = bareRemote('other-project');
    const cases: [string, (common: string) => Promise<void>][] = [
      ['alternates', (c) => writeFile(join(c, 'objects', 'info', 'alternates'), `${join(other, 'objects')}\n`)],
      ['commondir', (c) => writeFile(join(c, 'commondir'), `${other}\n`)],
      [
        'symlinked objects',
        async (c) => {
          await rm(join(c, 'objects'), { recursive: true });
          await symlink(join(other, 'objects'), join(c, 'objects'));
        },
      ],
      [
        'gitfile',
        async (c) => {
          await rm(c, { recursive: true });
          await writeFile(c, `gitdir: ${other}\n`);
        },
      ],
    ];
    for (const [name, tamper] of cases) {
      await rm(join(tmp, 'nodes'), { recursive: true, force: true });
      await rm(join(tmp, 'origin.git'), { recursive: true, force: true });
      await rm(join(tmp, 'origin-seed'), { recursive: true, force: true });
      const { wm, repo, common, origin } = await preparedRun();
      await tamper(common);
      await expect(wm.push('demo', 'RUN1', repo, 'vibem/run-RUN1'), name).rejects.toThrow(/rejected/);
      expect(git(origin, 'branch', '--list', 'vibem/run-RUN1'), name).toBe('');
    }
  });
  it('refuses a session config that includes host files (task 338)', async () => {
    for (const header of ['[include]', '[IncludeIf "gitdir:/"]']) {
      await rm(join(tmp, 'nodes'), { recursive: true, force: true });
      await rm(join(tmp, 'origin.git'), { recursive: true, force: true });
      await rm(join(tmp, 'origin-seed'), { recursive: true, force: true });
      const { wm, repo, common, origin } = await preparedRun();
      await chmod(join(common, 'config'), 0o644);
      await appendFile(join(common, 'config'), `${header}\n\tpath = /etc/passwd\n`);
      await expect(wm.push('demo', 'RUN1', repo, 'vibem/run-RUN1'), header).rejects.toThrow(/include/);
      expect(git(origin, 'branch', '--list', 'vibem/run-RUN1'), header).toBe('');
    }
  });
  // Task 220: symlinks *inside* the session .git (loose object dirs, objects/pack, refs/remotes) are not checked, so
  // the node's fetch from the session repo reads another project's repos on the host and pushes it to this
  // project's remote (cross-project data leak).
  it('refuses symlinks into another project repo inside objects/ and refs/ (task 220)', async () => {
    const secret = bareRemote('secret');
    const seed = join(tmp, 'secret-seed');
    await writeFile(join(seed, 'SECRET.txt'), 'top secret of project B\n');
    git(seed, 'add', '-A');
    git(seed, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'secret');
    git(seed, 'push', '--quiet', secret, 'main');
    const secretRepo: WorkspaceRepo = {
      name: 'workspace',
      role: 'workspace',
      remote: secret,
      path: '.',
      default_branch: 'main',
      merge_to: 'main',
      readonly: false,
      push_allow: [],
      push_deny: [],
    };
    const { wm, repo, common, origin } = await preparedRun();
    await wm.prepare({ projectSlug: 'other', sessionId: 'RUNB', branch: 'vibem/run-RUNB', repos: [secretRepo] });
    // Another project's session repo on the same node (there are no shared mirrors any more, VM-955).
    const otherMirror = join(tmp, 'nodes', 'other', 'sessions', 'RUNB', 'ws', '.git');
    // The run's writes, all inside its own session .git (the path of a sibling project is guessable from its mounts).
    for (const d of await readdir(join(otherMirror, 'objects'))) {
      if (!/^[0-9a-f]{2}$|^pack$/.test(d)) continue;
      await rm(join(common, 'objects', d), { recursive: true, force: true });
      await symlink(join(otherMirror, 'objects', d), join(common, 'objects', d));
    }
    await rm(join(common, 'refs', 'remotes'), { recursive: true, force: true });
    await symlink(join(otherMirror, 'refs', 'remotes'), join(common, 'refs', 'remotes'));
    await writeFile(join(common, 'refs', 'heads', 'vibem', 'run-RUN1'), 'ref: refs/remotes/origin/main\n');
    await expect(wm.push('demo', 'RUN1', repo, 'vibem/run-RUN1')).rejects.toThrow(/rejected/);
    let leaked = '';
    try {
      leaked = git(origin, 'show', 'vibem/run-RUN1:SECRET.txt');
    } catch {
      // not leaked
    }
    expect(leaked).toBe('');
  });

  it('refuses a symlinked packed-refs, HEAD or refs file in the session .git (task 220)', async () => {
    for (const target of ['packed-refs', 'HEAD', join('refs', 'heads', 'vibem', 'run-RUN1')]) {
      const { wm, repo, common, origin } = await preparedRun();
      const decoy = join(tmp, `decoy-${target.replace(/\W/g, '_')}`);
      await writeFile(decoy, 'ref: refs/heads/main\n');
      await rm(join(common, target), { force: true });
      await symlink(decoy, join(common, target));
      await expect(wm.push('demo', 'RUN1', repo, 'vibem/run-RUN1'), target).rejects.toThrow(/rejected/);
      expect(() => git(origin, 'rev-parse', '--verify', 'vibem/run-RUN1')).toThrow();
      await rm(tmp, { recursive: true, force: true });
      tmp = await mkdtemp(join(tmpdir(), 'vibem-ws-iso-'));
    }
  });

  it('hooks linked from the repo do not keep the work of the run from being pushed (VM-2409)', async () => {
    const { wm, repo, common, origin, p } = await preparedRun();
    await mkdir(join(common, 'hooks'), { recursive: true });
    await symlink('../../scripts/pre-commit', join(common, 'hooks', 'pre-commit'));
    const head = git(p.dir, 'rev-parse', 'HEAD');
    await wm.commits('demo', 'RUN1', repo, 'vibem/run-RUN1', p.repos[0]!.base);
    await wm.push('demo', 'RUN1', repo, 'vibem/run-RUN1');
    expect(git(origin, 'rev-parse', 'vibem/run-RUN1')).toBe(head);
    // The node's view of the session repo is gone; only the staging repo stays.
    expect(await readdir(join(tmp, 'nodes', 'demo', 'sessions', 'RUN1', 'push'))).toEqual(['workspace.git']);
  });

  it('a ref that leads to a linked hook is not followed (VM-2409)', async () => {
    const { wm, repo, common, origin, p } = await preparedRun();
    // Outside the session: a file naming a commit the session has, so following the link would push the branch.
    const outside = join(tmp, 'outside-ref');
    await writeFile(outside, `${git(p.dir, 'rev-parse', 'HEAD')}\n`);
    await mkdir(join(common, 'hooks'), { recursive: true });
    await symlink(outside, join(common, 'hooks', 'x'));
    await writeFile(join(common, 'refs', 'heads', 'vibem', 'run-RUN1'), 'ref: hooks/x\n');
    await expect(wm.push('demo', 'RUN1', repo, 'vibem/run-RUN1')).rejects.toThrow();
    expect(git(origin, 'branch', '--list', 'vibem/run-RUN1')).toBe('');
  });
});
