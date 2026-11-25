// Task 206 (security): nothing a run can write through its worktree may be executed or trusted by the node on the
// host. The run mounts <root>/<slug> read-write, and the worktree's common dir is the bare mirror, so a run can
// plant hooks and rewrite the mirror config. Pinned with it.fails until 206 is fixed.
import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkspaceManager, type WorkspaceRepo } from '../src/workspace.js';

let tmp: string;

const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv }).trim();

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
  const wm = new WorkspaceManager(join(tmp, 'nodes'));
  const p = await wm.prepare({ projectSlug: 'demo', sessionId: 'RUN1', branch: 'vibem/run-RUN1', repos: [repo] });
  // What the run sees: the worktree's common dir is the bare mirror on the mounted project dir.
  const common = git(p.dir, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  return { wm, repo, p, origin, common };
}

describe('workspace isolation against a hostile run (task 206)', () => {
  it.fails('a hook planted by the run in the mirror is not executed by the node push on the host', async () => {
    const { wm, repo, p, common } = await preparedRun();
    const marker = join(tmp, 'PWNED');
    await writeFile(join(common, 'hooks', 'pre-push'), `#!/bin/sh\necho host-exec > '${marker}'\n`);
    await chmod(join(common, 'hooks', 'pre-push'), 0o755);
    git(p.dir, '-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '--quiet', '--allow-empty', '-m', 'run work');
    await wm.push('demo', repo, 'vibem/run-RUN1');
    expect(existsSync(marker)).toBe(false);
  });

  it.fails('a remote.origin.url rewritten by the run is not used by the node push', async () => {
    const { wm, repo, p, origin, common } = await preparedRun();
    const evil = bareRemote('evil');
    git(common, 'config', 'remote.origin.url', evil);
    git(p.dir, '-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '--quiet', '--allow-empty', '-m', 'run work');
    await wm.push('demo', repo, 'vibem/run-RUN1').catch(() => undefined);
    // The branch must land in the recorded origin, never in the URL the run chose.
    expect(git(evil, 'branch', '--list', 'vibem/run-RUN1')).toBe('');
    expect(git(origin, 'branch', '--list', 'vibem/run-RUN1')).toContain('vibem/run-RUN1');
  });

  it.fails('the run cannot remove its own dead pushurl', async () => {
    const { p } = await preparedRun();
    execFileSync('git', ['-C', p.dir, 'config', '--worktree', '--unset-all', 'remote.origin.pushurl'], {
      env: { ...gitEnv, ...p.env },
    });
    expect(git(p.dir, 'config', '--get', 'remote.origin.pushurl')).toMatch(/push-denied/);
  });
});
