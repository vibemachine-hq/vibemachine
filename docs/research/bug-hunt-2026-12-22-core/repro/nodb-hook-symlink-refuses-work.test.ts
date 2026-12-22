// VM-2222 (core bug hunt 2026-12-22): one symlink in `.git/hooks` makes the node refuse all commits of a run at its end.
// Many projects install their hooks with `ln -s ../../scripts/pre-commit .git/hooks/pre-commit` (make setup, npm
// prepare). assertPlainGitDir() rejects any link below `.git`, so neither commits() nor push() work and the run's folder
// is removed with the work in it. Expected: the check protects what the host's git follows (objects, refs, config: SPEC
// "session repos", task 220); hooks are never read, the node sets core.hooksPath=/dev/null on every call (task 206).
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { WorkspaceManager, type WorkspaceRepo } from '../../../../packages/node/src/workspace.js';

let tmp: string;
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@a', ...args], { cwd, encoding: 'utf8', env }).trim();

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-nodb-'));
});
afterEach(() => rm(tmp, { recursive: true, force: true }));

/** A run on a project with a hook script; `install` = how its setup puts the hook into `.git/hooks`. */
async function runEnd(install: (hooks: string) => Promise<void>) {
  const origin = join(tmp, 'origin.git');
  git(tmp, 'init', '--quiet', '--bare', '-b', 'main', origin);
  const seed = join(tmp, 'seed');
  git(tmp, 'clone', '--quiet', origin, seed);
  await mkdir(join(seed, 'scripts'));
  await writeFile(join(seed, 'scripts', 'pre-commit'), '#!/bin/sh\nexit 0\n');
  await chmod(join(seed, 'scripts', 'pre-commit'), 0o755);
  git(seed, 'add', '-A');
  git(seed, 'commit', '--quiet', '-m', 'seed');
  git(seed, 'push', '--quiet', 'origin', 'HEAD:refs/heads/main');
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
  const branch = 'vibem/run-RUN1';
  const wm = new WorkspaceManager(join(tmp, 'nodes'), undefined, { protocols: ['file'] });
  const p = await wm.prepare({ projectSlug: 'demo', sessionId: 'RUN1', branch, repos: [repo] });
  await mkdir(join(p.dir, '.git', 'hooks'), { recursive: true });
  await install(join(p.dir, '.git', 'hooks'));
  git(p.dir, 'commit', '--quiet', '--allow-empty', '-m', 'the work of the run');
  // What RunExecutor.postRun() does.
  try {
    const found = await wm.commits('demo', 'RUN1', repo, branch, p.repos[0]!.base);
    await wm.push('demo', 'RUN1', repo, branch);
    return `pushed ${found.length}: ${git(origin, 'log', '-1', '--format=%s', branch)}`;
  } catch (err) {
    return (err as Error).message.replaceAll(tmp, '');
  }
}

it('control: a copied hook', async () => {
  expect(await runEnd((hooks) => writeFile(join(hooks, 'pre-commit'), '#!/bin/sh\nexit 0\n', { mode: 0o755 }))).toBe(
    'pushed 1: the work of the run',
  );
});

it('a linked hook does not keep the work of the run from being pushed', async () => {
  expect(await runEnd((hooks) => symlink('../../scripts/pre-commit', join(hooks, 'pre-commit')))).toBe(
    'pushed 1: the work of the run',
  );
});
