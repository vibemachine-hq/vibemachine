// VM-1993 (bug hunt 2026-12-15, git): the per-task merge on review (VM-1603) of a generic remote (SSH remote or own
// vault credential) merges the run branch's TIP, not the commit the review named: SshMerger and the node's git.merge
// have no `sha`, so commits pushed after the review (the next task's partial work) land on merge_to, while
// task.merged records the reviewed sha. Expected (SPEC §6.5 "Per-task merge on review"): the master "merges that commit
// into merge_to"; hosts that cannot merge a given commit never merge the untested head (VM-1405 principle).
import { execFileSync } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Project, Run, Task } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/fake.js';
import { generateDeployKey } from '../../../../packages/master/src/git/ssh.js';
import { SshMerger } from '../../../../packages/master/src/git/ssh-merge.js';
import { MergeService } from '../../../../packages/master/src/runs/merge.js';
import { TaskService } from '../../../../packages/master/src/tasks/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env }).trim();

let tmp: string;
let bare: string;
let seed: string;
let fakeSsh: string;
let mdb: MasterDatabase;
let project: Project;

const commit = (file: string, text: string, msg: string) => {
  writeFileSync(join(seed, file), text);
  git(seed, 'add', '.');
  git(seed, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', msg);
  return git(seed, 'rev-parse', 'HEAD');
};

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-hunt-git-generic-'));
  bare = join(tmp, 'r.git');
  seed = join(tmp, 'seed');
  git(tmp, 'init', '-q', '--bare', '-b', 'main', bare);
  git(tmp, 'init', '-q', '-b', 'main', seed);
  git(seed, 'remote', 'add', 'origin', bare);
  commit('a.txt', 'a\n', 'init');
  git(seed, 'push', '-q', 'origin', 'main');
  // The "ssh" git runs (as in ssh-merge.test.ts): runs the remote command (the last arg) locally.
  fakeSsh = join(tmp, 'fake-ssh');
  writeFileSync(fakeSsh, ['#!/bin/sh', 'for last; do :; done', 'exec sh -c "$last"', ''].join('\n'));
  chmodSync(fakeSsh, 0o755);
  mdb = memoryDb();
  project = mdb.repos.projects.create({ slug: 'p', name: 'P' });
  mdb.repos.repos.create({
    project_id: project.id,
    name: 'workspace',
    role: 'workspace',
    remote: `ssh://git@ssh.example.invalid:2222${bare}`,
    merge_to: 'main',
  } as never);
});

afterEach(async () => {
  mdb.close();
  await rm(tmp, { recursive: true, force: true });
});

describe('per-task merge on review of an SSH remote', () => {
  it('merges the reviewed commit, not commits the run pushed after it', async () => {
    const key = generateDeployKey();
    const merger = new SshMerger({ dir: join(tmp, 'data', 'ssh-merge'), sshProgram: fakeSsh });
    const up = { remote: `ssh://git@ssh.example.invalid:2222${bare}`, key, knownHosts: 'pinned-line\n' };
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    const merges = new MergeService({
      repos: mdb.repos,
      git: new FakeGitProvider(),
      tasks: new TaskService({ db: mdb, events }),
      events,
      // As app.ts wires it: SSH remotes merge on the master with the deploy key (masterSshMerge(repo, input)).
      nodeMerge: (_run, _repo, input) => merger.merge(up, input),
    });
    const t = mdb.repos.tasks.create({ project_id: project.id, title: 'Task A' } as never);
    const task = mdb.repos.tasks.update(t.id, { status: 'in_progress' }) as Task;
    const r = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      task_ids: [task.id],
    } as never);
    const branch = `vibem/run-${r.id}`;
    const run = mdb.repos.runs.update(r.id, { status: 'running', branches: { workspace: branch } } as never) as Run;

    // Task A is done at S1 (what `vibem task review` pushed and names); the run then pushes task B's partial work.
    git(seed, 'checkout', '-qb', branch);
    const reviewed = commit('task-a.txt', 'A\n', 'task A');
    git(seed, 'push', '-q', 'origin', branch);
    const later = commit('task-b.txt', 'B, half done\n', 'task B (partial, not reviewed)');
    git(seed, 'push', '-q', 'origin', branch);

    const res = await merges.integrateTask(run, task, [{ repo: 'workspace', sha: reviewed }]);

    const main = git(bare, 'rev-parse', 'main');
    // Correct: the reviewed commit lands (or nothing does); task B's unreviewed commit stays off main.
    expect({ status: res[0]?.status, main_is_reviewed: main === reviewed, main_is_later: main === later }).toMatchObject(
      { main_is_later: false },
    );
    // When something landed, the task's merge record names what actually landed.
    const record = mdb.repos.tasks.get(task.id)?.merged?.workspace;
    if (record) expect(main).toBe(record.sha);
  });
});

describe('per-task merge on review on a host without mergeCommit (Gitea)', () => {
  it('does not merge the branch head when the review named an older commit of it', async () => {
    const provider = new FakeGitProvider();
    provider.capabilities.mergeCommit = false; // GiteaProvider: merges branch heads only (gitea.ts mergeBranch)
    await provider.createRepo({ name: 'p-workspace' });
    const gitea = mdb.repos.projects.create({ slug: 'g', name: 'G' });
    mdb.repos.repos.create({
      project_id: gitea.id,
      name: 'web',
      role: 'workspace',
      provider_access: true,
      remote: 'https://gitea.example.com/shop/p-workspace.git',
      merge_to: 'main',
    } as never);
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    const merges = new MergeService({
      repos: mdb.repos,
      git: provider,
      tasks: new TaskService({ db: mdb, events }),
      events,
    });
    const t = mdb.repos.tasks.create({ project_id: gitea.id, title: 'Task A' } as never);
    const task = mdb.repos.tasks.update(t.id, { status: 'in_progress' }) as Task;
    const r = mdb.repos.runs.create({
      project_id: gitea.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      task_ids: [task.id],
    } as never);
    const branch = `vibem/run-${r.id}`;
    const run = mdb.repos.runs.update(r.id, { status: 'running', branches: { web: branch } } as never) as Run;
    const reviewed = 'a'.repeat(40);
    const later = 'b'.repeat(40);
    // The run branch moved on past the reviewed commit (task B's partial work pushed after the review's push).
    provider.heads.set(`p-workspace:${branch}`, later);
    provider.history.set(`p-workspace:${branch}`, [later, reviewed]);

    await merges.integrateTask(run, task, [{ repo: 'web', sha: reviewed }]);

    // Correct: either exactly the reviewed commit is merged, or nothing is (never the unreviewed head).
    const landed = provider.merges.map((m) => m.sha ?? `head of ${m.head}`);
    expect(landed.filter((s) => s !== reviewed)).toEqual([]);
  });
});
