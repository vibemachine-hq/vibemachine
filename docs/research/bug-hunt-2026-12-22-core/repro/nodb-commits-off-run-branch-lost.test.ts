// VM-2222 (core bug hunt 2026-12-22): commits a run made on a branch of its own (or on a detached HEAD) are deleted
// without a word. Post-run git lists and pushes only `vibem/run-<id>`; when that branch got nothing it reports "nothing
// to push" as ok and releases the session folder, although the checked-out branch holds the run's commits. Expected: the
// work is kept or at least named: post-run git reports what it cannot push in `git_errors` (SPEC section 6.1, run.exit),
// and "agents lose nothing but the ability to push elsewhere" (DECISIONS, task 238).
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { WorkspaceManager } from '../../../../packages/node/src/workspace.js';
import { branch, Containers, init, recorder, repo, result, run, RUN, until, world, type World } from './node-harness.js';

let w: World;
beforeEach(async () => {
  w = await world();
});
afterEach(() => w.close());

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@a', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

/** A dev run that commits one file after `checkout`, then ends with an ok result. */
async function devRun(...checkout: string[]) {
  const origin = join(w.tmp, 'origin.git');
  const seed = join(w.tmp, 'seed');
  git(w.tmp, 'init', '--quiet', '--bare', '-b', 'main', origin);
  git(w.tmp, 'clone', '--quiet', origin, seed);
  git(seed, 'commit', '--quiet', '--allow-empty', '-m', 'seed');
  git(seed, 'push', '--quiet', 'origin', 'HEAD:refs/heads/main');
  const boxes = new Containers();
  const rec = recorder();
  const root = join(w.tmp, 'workspaces');
  const ex = w.executor(boxes, { workspace: new WorkspaceManager(root, undefined, { protocols: ['file'] }) });
  ex.attach(rec.channel);
  await ex.start(run({ repos: [{ ...repo, remote: origin }] as never }));
  await until(() => boxes.boxes.size === 1 || rec.exits.length > 0, 8000, 'session started');
  expect(rec.exits).toEqual([]);
  const ws = join(root, 'alpha', 'sessions', RUN, 'ws');
  if (checkout.length) git(ws, 'checkout', '--quiet', ...checkout);
  writeFileSync(join(ws, 'feature.ts'), 'export const done = true;\n');
  git(ws, 'add', '-A');
  git(ws, 'commit', '--quiet', '-m', 'feat: the work of the run');
  boxes.print('c1', init(), result('done'));
  boxes.finish('c1', 0);
  await until(() => rec.exits.length > 0, 8000, 'run ended');
  const exit = rec.exits[0]!;
  const remote = git(origin, 'log', '--all', '--format=%s').split('\n');
  return {
    outcome: exit.outcome,
    workKnown: remote.includes('feat: the work of the run') || !!exit.git_errors?.length,
  };
}

it(`control: work on the run branch (${branch.slice(0, 10)}…) is pushed`, async () => {
  expect(await devRun()).toEqual({ outcome: 'succeeded', workKnown: true });
});

it('work committed on a branch of the agent is pushed or reported', async () => {
  expect(await devRun('-b', 'feature/login')).toEqual({ outcome: 'succeeded', workKnown: true });
});

it('work committed on a detached HEAD is pushed or reported', async () => {
  expect(await devRun('--detach')).toEqual({ outcome: 'succeeded', workKnown: true });
});
