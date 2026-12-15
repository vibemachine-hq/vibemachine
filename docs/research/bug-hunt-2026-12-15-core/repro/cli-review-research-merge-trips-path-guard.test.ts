// VM-1993: `vibem task review` in a dev run of research work (VM-1839) still merges the moved merge_to into the run
// branch (tasks.ts reviewWithMerge checks only run.mode === 'dev'; review-sync.ts syncRepo), although the master skips
// that kind's per-task merge. The node lists changed paths as `git diff <session base> <branch>` (workspace.ts
// changedPaths), so other tasks' files count as the run's and the path guard (dispatch.ts pathGuard) refuses the run:
// nothing is merged. Expected: the guard judges the run's own changes (VM-112/VM-1839, SIDE_MODE_HARNESS research).
import { execFile, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reviewInRun, type GitRun, type ReviewCall } from '../../../../packages/cli/src/review-sync.js';
import { WorkspaceManager, type WorkspaceRepo } from '../../../../packages/node/src/workspace.js';
import { outsideWritePaths } from '../../../../packages/master/src/runs/side-modes.js';
import { DEFAULT_CONFIG } from '../../../../packages/shared/src/config/schema.js';

const ID = { name: 'Test', email: 'test@example.invalid' };
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const sh = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-c', `user.name=${ID.name}`, '-c', `user.email=${ID.email}`, '-C', dir, ...args], {
    encoding: 'utf8',
    env,
  }).trim();
// The agent's git inside the run (review-sync's GitRun), with an identity for the merge commit.
const git: GitRun = (dir, args) =>
  new Promise((resolve) => {
    execFile(
      'git',
      ['-c', `user.name=${ID.name}`, '-c', `user.email=${ID.email}`, '-C', dir, ...args],
      { env },
      (err, stdout, stderr) =>
        resolve({
          code: err ? Number((err as { code?: number }).code ?? 1) : 0,
          stdout: String(stdout),
          stderr: String(stderr),
        }),
    );
  });
const put = async (dir: string, file: string, text: string) => {
  await mkdir(dirname(join(dir, file)), { recursive: true });
  await writeFile(join(dir, file), text);
};

const SESSION = '01M8A0000000000000000000R1';
const BRANCH = `vibem/run-${SESSION}`;
const WRITE_PATHS = DEFAULT_CONFIG.task_types.research.write_paths;

let root: string;
let origin: string;
let other: string;
let wm: WorkspaceManager;
let repo: WorkspaceRepo;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'vibem-hunt-research-guard-'));
  origin = join(root, 'origin.git');
  other = join(root, 'other');
  execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', origin], { env });
  // merge_to with product code and the research folder.
  execFileSync('git', ['init', '--quiet', '-b', 'main', other], { env });
  await put(other, 'packages/app/src/index.ts', 'export const a = 1;\n');
  await put(other, 'docs/research/README.md', '# Research\n');
  sh(other, 'add', '-A');
  sh(other, 'commit', '--quiet', '-m', 'seed');
  sh(other, 'push', '--quiet', origin, 'main');
  wm = new WorkspaceManager(join(root, 'nodes'), undefined, { protocols: ['file'] });
  repo = {
    name: 'workspace',
    role: 'workspace',
    remote: origin,
    path: '.',
    default_branch: 'main',
    merge_to: 'main',
    readonly: false,
    push_allow: ['origin'],
    push_deny: [],
  };
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A research task in a dev run: the run writes its proposal, commits, and calls `vibem task review`. */
async function researchRun(otherTaskLandsMeanwhile: boolean): Promise<{ code: number; outside: string[] }> {
  const ws = await wm.prepare({ projectSlug: 'p', sessionId: SESSION, branch: BRANCH, repos: [repo] });
  const base = ws.repos[0]!.base;
  await put(ws.dir, 'docs/research/VM-7-caching.md', '# Caching options\n');
  sh(ws.dir, 'add', '-A');
  sh(ws.dir, 'commit', '--quiet', '-m', 'docs(research): caching options (VM-7)');
  if (otherTaskLandsMeanwhile) {
    // Another run's task merged on its review (VM-1603): merge_to moved on in product code.
    await put(other, 'packages/app/src/index.ts', 'export const a = 2;\n');
    sh(other, 'commit', '--quiet', '-am', 'feat(app): a = 2 (VM-8)');
    sh(other, 'push', '--quiet', origin, 'main');
  }
  // The master answers research work with `skipped` (api/tasks.ts: it merges when the run ends, after its guard).
  const review: ReviewCall = () =>
    Promise.resolve({
      conflict: null,
      integration: [{ repo: 'workspace', status: 'skipped', message: 'research work merges when the run ends' }],
    });
  const store = new Map<string, number>();
  const code = await reviewInRun({
    git,
    repos: [{ name: 'workspace', role: 'workspace', dir: ws.dir, track: 'main' }],
    branch: BRANCH,
    key: 'VM-7',
    review,
    attempts: { get: (k) => Promise.resolve(store.get(k) ?? 0), set: (k, n) => Promise.resolve(void store.set(k, n)) },
    out: () => undefined,
    err: () => undefined,
  });
  // Run end: the node's post-run git lists the changed paths since the session base, the master's guard checks them.
  const changed = await wm.changedPaths('p', SESSION, repo, BRANCH, base);
  return { code, outside: outsideWritePaths({ workspace: changed }, WRITE_PATHS) };
}

describe('VM-1993 research work in a dev run: task review and the path guard', () => {
  it('control (passes): merge_to did not move, the guard passes the proposal', async () => {
    const { code, outside } = await researchRun(false);
    expect(code).toBe(0);
    expect(outside).toEqual([]);
  });

  it('merge_to moved before the review: the guard still sees only the research files', async () => {
    const { code, outside } = await researchRun(true);
    expect(code).toBe(0);
    // The run wrote only docs/research/VM-7-caching.md; another task's product change is not the run's.
    expect(outside).toEqual([]);
  });
});
