// VM-2222 (core bug hunt 2026-12-22): files a run commits through Git LFS are lost. The node pushes the run branch with
// hooks off and never runs `git lfs push`, so the remote gets the pointers only; the contents exist only in the session's
// `.git/lfs/objects`, which is deleted with the session. The run reports a clean push. Expected: post-run git brings the
// run's work to the remote, or refuses with a reason and keeps the branch, as checkPushedFiles() does ("the last guard
// before a run branch leaves the node", VM-675). git-lfs is a tool of VibeMachine's own catalog (catalog.ts).
// Needs git-lfs on PATH; a local remote takes LFS objects through git-lfs's own file transfer.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { WorkspaceManager, type WorkspaceRepo } from '../../../../packages/node/src/workspace.js';

const hasLfs = spawnSync('git-lfs', ['version']).status === 0;
let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-nodb-'));
});
afterEach(() => rm(tmp, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@a', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, HOME: tmp, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

const branch = 'vibem/run-RUN1';

/** A run that adds a file tracked by LFS; `push` = who brings the branch to the remote. Returns what a clone gets. */
async function lfsRun(push: 'the node after the run' | 'git with its hooks') {
  const origin = join(tmp, 'origin.git');
  git(tmp, 'init', '--quiet', '--bare', '-b', 'main', origin);
  const seed = join(tmp, 'seed');
  git(tmp, 'clone', '--quiet', origin, seed);
  await writeFile(join(seed, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '--quiet', '-m', 'seed');
  git(seed, 'push', '--quiet', 'origin', 'HEAD:refs/heads/main');
  const repo: WorkspaceRepo = {
    name: 'workspace',
    role: 'workspace',
    remote: `file://${origin}`,
    path: '.',
    default_branch: 'main',
    merge_to: 'main',
    readonly: false,
    push_allow: ['origin'],
    push_deny: [],
  };
  const wm = new WorkspaceManager(join(tmp, 'nodes'), undefined, { protocols: ['file'] });
  const p = await wm.prepare({ projectSlug: 'demo', sessionId: 'RUN1', branch, repos: [repo] });
  git(p.dir, 'lfs', 'install', '--local');
  await writeFile(join(p.dir, 'model.bin'), 'the contents of a large file\n');
  git(p.dir, 'add', '-A');
  git(p.dir, 'commit', '--quiet', '-m', 'add the model');
  const oid = /sha256:([0-9a-f]{64})/.exec(git(p.dir, 'show', 'HEAD:model.bin'))![1]!;
  let refused = '';
  if (push === 'git with its hooks') git(p.dir, 'push', '--quiet', 'origin', branch);
  else await wm.push('demo', 'RUN1', repo, branch).catch((err: Error) => (refused = err.message));
  if (refused) return 'refused with a reason';
  await wm.release('demo', 'RUN1', [repo]);
  expect(git(origin, 'log', '-1', '--format=%s', branch)).toBe('add the model');
  const stored = existsSync(join(origin, 'lfs', 'objects', oid.slice(0, 2), oid.slice(2, 4), oid));
  return stored ? 'the contents are on the remote' : 'only the pointer is on the remote, the contents are gone';
}

it.skipIf(!hasLfs)('control: git push with the hooks of git-lfs brings the contents', async () => {
  expect(await lfsRun('git with its hooks')).toBe('the contents are on the remote');
});

it.skipIf(!hasLfs)("the node's push after the run does not lose the contents", async () => {
  expect(['the contents are on the remote', 'refused with a reason']).toContain(await lfsRun('the node after the run'));
});
