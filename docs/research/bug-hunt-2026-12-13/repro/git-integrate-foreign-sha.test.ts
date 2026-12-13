// Bug hunt 2026-12-13 (git): the per-task merge on review (VM-1603) merges whatever commit the run names in
// `integrate: [{repo, sha}]`, with no check that the commit is on the run's own branch. SPEC §6.5: "merges that commit
// [of the run branch] into merge_to"; the secret scan and the untrusted hold look at the run's own branch only, so a
// commit of another run's branch (e.g. an untrusted run held for the owner) lands on merge_to without that hold/scan.
// Real git (BuiltinGitProvider, bare repo in a temp dir).
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Project, Run, Task } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { BuiltinGitProvider } from '../../../../packages/master/src/git/builtin.js';
import { MergeService } from '../../../../packages/master/src/runs/merge.js';
import { TaskService } from '../../../../packages/master/src/tasks/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const gitEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
};
const g = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: gitEnv }).trim();

/** A commit on `branch` (created from `from`) adding `path` with `content`, written straight into the bare repo. */
function commitOn(dir: string, from: string, branch: string, path: string, content: string): string {
  const blob = execFileSync('git', ['-C', dir, 'hash-object', '-w', '--stdin'], {
    input: content,
    encoding: 'utf8',
    env: gitEnv,
  }).trim();
  const base = g(dir, 'rev-parse', `${from}^{tree}`);
  const idx = join(dir, `idx-${branch.replace(/\W/g, '_')}`);
  const env = { ...gitEnv, GIT_INDEX_FILE: idx };
  execFileSync('git', ['-C', dir, 'read-tree', base], { env });
  execFileSync('git', ['-C', dir, 'update-index', '--add', '--cacheinfo', `100644,${blob},${path}`], { env });
  const tree = execFileSync('git', ['-C', dir, 'write-tree'], { env, encoding: 'utf8' }).trim();
  const sha = g(dir, 'commit-tree', tree, '-p', g(dir, 'rev-parse', from), '-m', `add ${path}`);
  g(dir, 'update-ref', `refs/heads/${branch}`, sha);
  return sha;
}

let tmp: string;
let mdb: MasterDatabase;
let project: Project;
let provider: BuiltinGitProvider;

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-hunt-git-'));
  mdb = memoryDb();
  provider = new BuiltinGitProvider({ root: join(tmp, 'git'), baseUrl: 'http://master:3100/' });
  await provider.createRepo({ name: 'p-workspace' });
  await provider.seedFiles({ repo: 'p-workspace', files: [{ path: 'README.md', content: '# P\n' }], message: 'seed' });
  project = mdb.repos.projects.create({ slug: 'p', name: 'P' });
  mdb.repos.repos.create({
    provider_access: true,
    project_id: project.id,
    name: 'workspace',
    role: 'workspace',
    remote: 'http://master:3100/git/p-workspace.git',
  } as never);
});
afterEach(async () => {
  mdb.close();
  await rm(tmp, { recursive: true, force: true });
});

function run(taskIds: string[]): Run {
  const r = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: taskIds,
  } as never);
  return mdb.repos.runs.update(r.id, {
    status: 'running',
    branches: { workspace: `vibem/run-${r.id}` },
  } as never) as Run;
}

describe('per-task merge: the named sha must be a commit of the run branch', () => {
  it("refuses a commit that is only on another run's branch", async () => {
    const dir = provider.repoDir('p-workspace');
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    const scanned: string[] = [];
    const merges = new MergeService({
      repos: mdb.repos,
      git: provider,
      tasks: new TaskService({ db: mdb, events }),
      events,
      // The scan sees the run's branch (as the real one does); it passes because the run's own branch is clean.
      secretScan: async (_run, _repo, branch) => {
        scanned.push(g(dir, 'rev-parse', `refs/heads/${branch}`));
        return { merge: true };
      },
    });
    const t = mdb.repos.tasks.create({ project_id: project.id, title: 'Feature' } as never);
    const task = mdb.repos.tasks.update(t.id, { status: 'in_progress' }) as Task;
    const a = run([task.id]);
    // Run A's own branch: a harmless commit.
    commitOn(dir, 'main', `vibem/run-${a.id}`, 'a.txt', 'a\n');
    // Another run's branch (say an untrusted run held for the owner): work that never went through A's checks.
    const foreign = commitOn(dir, 'main', 'vibem/run-OTHER', 'other.txt', 'from another run\n');
    const mainBefore = g(dir, 'rev-parse', 'main');

    const res = await merges.integrateTask(a, task, [{ repo: 'workspace', sha: foreign }]);

    // Correct: not merged (the commit is not on the run's branch), main unchanged.
    expect(g(dir, 'rev-parse', 'main')).toBe(mainBefore);
    expect(res[0]?.status).not.toMatch(/fast_forward|merged/);
    expect(scanned).not.toContain(foreign);
  });
});
