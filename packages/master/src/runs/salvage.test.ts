// Salvage of lost runs (task VM-155), master side: who may fetch git credentials for a lost run, what the node gets,
// and what a `run.salvaged` report leaves for the owner (inbox item) and the next run (task handoff note).
import { randomBytes } from 'node:crypto';
import type { InboxItem, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { SessionSecrets } from '../secrets/session.js';
import { SecretVault } from '../secrets/vault.js';
import { reopenUnmergedReview } from '../tasks/release.js';
import { TaskService } from '../tasks/service.js';
import { unmergedReview } from '../tasks/test-scope.js';
import { leftoverCommits, RunSalvage, SALVAGE_WINDOW_MS, salvageTokenName } from './salvage.js';

let mdb: MasterDatabase;
let events: EventBus;
let clock: number;
let calls: string[];
let salvage: RunSalvage;
let sessions: SessionSecrets;

const T0 = Date.parse('2026-12-01T08:00:00.000Z');

beforeEach(() => {
  mdb = memoryDb();
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  clock = T0;
  calls = [];
  salvage = new RunSalvage({
    repos: mdb.repos,
    events,
    now: () => clock,
    git: {
      issue: (_p, slug, repos, name) => {
        calls.push(`issue ${slug} ${name} ${repos.map((r) => r.name).join(',')}`);
        return Promise.resolve({
          VIBEM_GIT_USER: `vibem-${slug}`,
          VIBEM_GIT_TOKEN: 'read',
          VIBEM_GIT_PUSH_TOKEN: 'push',
          VIBEM_GIT_ORIGIN: 'http://git',
        });
      },
      revoke: (slug, name) => (calls.push(`revoke ${slug} ${name}`), Promise.resolve()),
    },
  });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  sessions = new SessionSecrets({
    repos: mdb.repos,
    vault,
    events,
    // A run's normal sources (the run token, the account) must not reach a salvage.
    sources: [() => ({ VIBEM_TOKEN: 'run-token', CLAUDE_CODE_OAUTH_TOKEN: 'oauth' })],
    salvage: () => salvage,
    salvageSources: [(r) => salvage.sessionEnv(r.id), () => ({ VIBEM_GIT_NODE_PROXY_TOKEN: 'vgn_salvage' })],
  });
});
afterEach(() => mdb.close());

function setup() {
  const node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  const other = mdb.repos.nodes.create({ name: 'x86', url: 'http://x86', arch: 'amd64' } as never);
  const project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  mdb.repos.repos.create({
    project_id: project.id,
    name: 'workspace',
    role: 'workspace',
    remote: 'http://git/a.git',
  } as never);
  const task = mdb.repos.tasks.create({ project_id: project.id, title: 'Build the thing' } as never);
  mdb.repos.tasks.update(task.id, { status: 'ready', handoff: 'Released from run X (lost).' } as never);
  const done = mdb.repos.tasks.create({ project_id: project.id, title: 'Finished already' } as never);
  mdb.repos.tasks.update(done.id, { status: 'done' } as never);
  const mk = (status: Run['status'], endedAt: string | null = new Date(T0).toISOString()) => {
    const r = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status,
      node_id: node.id,
      task_ids: [task.id, done.id],
    } as never) as Run;
    return mdb.repos.runs.update(r.id, { ended_at: endedAt } as never) as Run;
  };
  return { node, other, project, task, done, mk };
}

describe('RunSalvage (VM-155)', () => {
  it('revokes the salvage tokens on run.salvaged after a master restart (nothing pending; VM-2015)', async () => {
    const { node, other, mk } = setup();
    const lost = mk('lost');
    await salvage.adopt(lost.id, node.id);
    expect(calls).toEqual([`issue alpha ${salvageTokenName(lost.id)} workspace`]);
    // The master restarts: a new RunSalvage without the in-memory pending entry.
    const restarted = new RunSalvage({
      repos: mdb.repos,
      events,
      now: () => clock,
      git: {
        issue: () => Promise.resolve(null),
        revoke: (slug, name) => (calls.push(`revoke ${slug} ${name}`), Promise.resolve()),
      },
    });
    const report = (from: string) =>
      restarted.onSalvaged(from, {
        type: 'run.salvaged',
        run_id: lost.id,
        at: new Date(clock).toISOString(),
        pushed: [
          { repo: 'workspace', branch: `vibem/run-${lost.id}`, commits: [{ sha: 'c'.repeat(40), message: 'WIP' }] },
        ],
        errors: [],
      });
    // Another node's report for the run revokes nothing.
    report(other.id);
    await Promise.resolve();
    expect(calls).toHaveLength(1);
    report(node.id);
    await Promise.resolve();
    expect(calls.slice(1)).toEqual([`revoke alpha ${salvageTokenName(lost.id)}`]);
  });

  it('issues git credentials only for a lost run of the asking node within the window; secrets.request gets git only', async () => {
    const { node, other, mk } = setup();
    const lost = mk('lost');
    const running = mk('running', null);
    const succeeded = mk('succeeded');
    // Not a salvage: another node, an active run (normal session env), a run that ended normally.
    expect(salvage.adopt(lost.id, other.id)).toBeUndefined();
    expect(salvage.adopt(running.id, node.id)).toBeUndefined();
    expect(salvage.adopt(succeeded.id, node.id)).toBeUndefined();
    expect(() => sessions.forRun(node.id, succeeded.id, { secure: true })).toThrow(/only delivered to active runs/);
    // A lost run of this node: tokens under the salvage name, issued once for requests at the same time …
    await Promise.all([salvage.adopt(lost.id, node.id), salvage.adopt(lost.id, node.id)]);
    expect(calls).toEqual([`issue alpha ${salvageTokenName(lost.id)} workspace`]);
    // … and again for a later try: the first answer may be empty or expired (VM-2283).
    await salvage.adopt(lost.id, node.id);
    expect(calls).toHaveLength(2);
    const env = sessions.forRun(node.id, lost.id, { secure: true });
    expect(env).toEqual({
      VIBEM_GIT_USER: 'vibem-alpha',
      VIBEM_GIT_TOKEN: 'read',
      VIBEM_GIT_PUSH_TOKEN: 'push',
      VIBEM_GIT_ORIGIN: 'http://git',
      VIBEM_GIT_NODE_PROXY_TOKEN: 'vgn_salvage',
    });
    expect(() => sessions.forRun(other.id, lost.id, { secure: true })).toThrow(/not assigned to this node/);
    const [delivered] = mdb.repos.events.list({ type: 'secrets.delivered', run_id: lost.id });
    expect(delivered?.data).toMatchObject({ salvage: true });
    // Too long ago: no salvage.
    const old = mk('lost', new Date(T0 - SALVAGE_WINDOW_MS - 1000).toISOString());
    expect(salvage.adopt(old.id, node.id)).toBeUndefined();
  });

  describe('a run that ended with work its node could not push (VM-2283)', () => {
    const kept = (run: Run) =>
      mdb.repos.runs.update(run.id, { stamps: { work_kept: { at: new Date(T0).toISOString() } } } as never) as Run;
    const report = (run: Run, commits = [{ sha: 'c'.repeat(40), message: 'feat: work' }]) => ({
      type: 'run.salvaged' as const,
      run_id: run.id,
      at: new Date(T0).toISOString(),
      pushed: commits.length ? [{ repo: 'workspace', branch: `vibem/run-${run.id}-salvaged`, commits }] : [],
      errors: [],
    });
    const withTasks = () =>
      (salvage = new RunSalvage({ repos: mdb.repos, events, now: () => clock, tasks: new TaskService({ db: mdb }) }));
    const merges = (projectId: string) => mdb.repos.tasks.list(projectId).filter((t) => t.type === 'merge');

    it('gets credentials until the node reports it saved; its review task waits for the merge task', async () => {
      const { node, other, project, task, mk } = setup();
      withTasks();
      mdb.repos.tasks.update(task.id, { status: 'review' } as never);
      const run = kept(mk('succeeded'));
      expect(unmergedReview(mdb.repos, project.id, Date.parse(run.created_at)).get(task.id)).toContain(
        'not pushed yet',
      );
      expect(salvage.adopt(run.id, other.id)).toBeUndefined();
      await salvage.adopt(run.id, node.id);
      expect(Object.keys(sessions.forRun(node.id, run.id, { secure: true }))).not.toContain('VIBEM_TOKEN');
      salvage.onSalvaged(node.id, report(run));
      const [merge] = merges(project.id);
      expect(merge).toMatchObject({ status: 'ready', untrusted: false });
      expect(merge!.title).toContain(`vibem/run-${run.id}-salvaged`);
      expect(mdb.repos.tasks.get(task.id)!.depends_on).toContain(merge!.id);
      const [item] = mdb.repos.inbox.list({ project_id: project.id });
      expect(item!.title).not.toContain('lost');
      expect(item!.context).toContain('ended (succeeded) before all its work was pushed');
      expect(salvage.adopt(run.id, node.id)).toBeUndefined();
    });

    it('commits made outside the run branch are named, but get no merge task (VM-2422)', () => {
      const { node, project, mk } = setup();
      withTasks();
      const run = kept(mk('succeeded'));
      const aside = `vibem/run-${run.id}-salvaged-dddddddd`;
      const own = report(run);
      const stray = { repo: 'workspace', branch: aside, commits: [{ sha: 'd'.repeat(40), message: 'feat: a try' }] };
      salvage.onSalvaged(node.id, { ...own, pushed: [...own.pushed, stray] });
      expect(merges(project.id).map((t) => t.title)).toEqual([
        expect.stringContaining(`${own.pushed[0]!.branch} into`),
      ]);
      const [item] = mdb.repos.inbox.list({ project_id: project.id });
      expect(item!.context).toContain(`branch ${aside} (made outside the run branch; not merged automatically)`);
    });

    it('nothing left to push: no item and no task, the run is settled', () => {
      const { node, project, mk } = setup();
      withTasks();
      const run = kept(mk('failed'));
      salvage.onSalvaged(node.id, report(run, []));
      expect((mdb.repos.runs.get(run.id) as Run).stamps?.work_kept).toBeUndefined();
      expect(mdb.repos.inbox.list({ project_id: project.id })).toEqual([]);
      expect(merges(project.id)).toEqual([]);
    });

    it('a failed run gets the handoff note but no merge task, as when its push works', () => {
      const { node, project, task, mk } = setup();
      withTasks();
      const run = kept(mk('failed'));
      salvage.onSalvaged(node.id, report(run));
      expect(mdb.repos.tasks.get(task.id)!.handoff).toMatch(
        new RegExp(`^Salvaged from run ${run.id} \\(failed\\) .*-salvaged`),
      );
      expect(merges(project.id)).toEqual([]);
    });

    it('research work gets no merge task: nobody checked its changed paths', () => {
      const { node, project, task, mk } = setup();
      withTasks();
      mdb.repos.tasks.update(task.id, { type: 'research' } as never);
      const run = mdb.repos.runs.update(kept(mk('succeeded')).id, { task_ids: [task.id] } as never) as Run;
      salvage.onSalvaged(node.id, report(run));
      expect(merges(project.id)).toEqual([]);
    });

    it('the merge task of a run on untrusted input waits in the backlog for the owner', () => {
      const { node, project, task, mk } = setup();
      withTasks();
      mdb.repos.tasks.update(task.id, { untrusted: true } as never);
      const run = kept(mk('succeeded'));
      salvage.onSalvaged(node.id, report(run));
      const [merge] = merges(project.id);
      expect(merge).toMatchObject({ status: 'backlog', untrusted: true });
      expect(merge!.description).toContain('untrusted input');
    });
  });

  it('run.salvaged: revokes the tokens, notes the branch on open tasks, raises one inbox item, audits', async () => {
    const { node, other, project, task, done, mk } = setup();
    const lost = mk('lost');
    await salvage.adopt(lost.id, node.id);
    const branch = `vibem/run-${lost.id}`;
    const msg = {
      type: 'run.salvaged' as const,
      run_id: lost.id,
      at: new Date(T0).toISOString(),
      pushed: [
        {
          repo: 'workspace',
          branch,
          commits: [
            { sha: 'c'.repeat(40), message: `WIP from lost run ${lost.id} 1` },
            { sha: 'd'.repeat(40), message: 'feat: half done' },
          ],
        },
      ],
      errors: ['lib: WIP commit after a node restart: timed out after 60 s'],
    };
    // Another node's report is ignored.
    salvage.onSalvaged(other.id, msg);
    expect(mdb.repos.inbox.list({} as never)).toHaveLength(0);
    salvage.onSalvaged(node.id, msg);
    expect(calls.at(-1)).toBe(`revoke alpha ${salvageTokenName(lost.id)}`);
    const t = mdb.repos.tasks.get(task.id)!;
    expect(t.status).toBe('ready');
    expect(t.handoff).toMatch(new RegExp(`^Salvaged from lost run ${lost.id} .*workspace → ${branch} \\(2 commits\\)`));
    expect(t.handoff).toContain('Released from run X (lost).');
    expect(mdb.repos.tasks.get(done.id)!.handoff ?? '').not.toContain('Salvaged');
    const items = mdb.repos.inbox.list({} as never) as InboxItem[];
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ project_id: project.id, type: 'node', created_by: 'system' });
    expect(items[0]!.title).toContain(branch);
    expect(items[0]!.context).toContain(`- workspace: branch ${branch}`);
    expect(items[0]!.context).toContain('feat: half done');
    expect(items[0]!.context).toContain(`${task.key} Build the thing (ready)`);
    expect(items[0]!.context).toContain('lib: WIP commit after a node restart');
    const [audit] = mdb.repos.events.list({ type: 'run.salvaged' });
    expect(audit).toMatchObject({ actor: `node:${node.id}`, run_id: lost.id });
    // The salvage is over: no more credentials for it.
    expect(salvage.sessionTarget(lost.id)).toBeNull();
  });

  it('a kept report (uncommitted work still on the node) tells the owner once, also with nothing pushed (VM-2256)', async () => {
    const { node, task, mk } = setup();
    const lost = mk('lost');
    const branch = `vibem/run-${lost.id}`;
    const error = 'WIP commit after a node restart: workspace: index.lock exists';
    const kept = {
      type: 'run.salvaged' as const,
      run_id: lost.id,
      at: new Date(T0).toISOString(),
      pushed: [] as { repo: string; branch: string; commits: { sha: string; message: string }[] }[],
      errors: [error],
      kept: true,
    };
    await salvage.adopt(lost.id, node.id);
    salvage.onSalvaged(node.id, kept);
    expect(calls.at(-1)).toBe(`revoke alpha ${salvageTokenName(lost.id)}`);
    const items = () => mdb.repos.inbox.list({} as never) as InboxItem[];
    expect(items()).toHaveLength(1);
    expect(items()[0]!.title).toMatch(/^Work of lost .* not saved yet$/);
    expect(items()[0]!.context).toContain(error);
    expect(items()[0]!.context).toContain('7 days after the run ended');
    expect(items()[0]!.context).not.toContain('merge');
    expect(mdb.repos.tasks.get(task.id)!.handoff).toMatch(/^Lost run .* left work that is not saved yet/);
    // The next node start may try again, and the same outcome is no second item or note.
    await salvage.adopt(lost.id, node.id);
    expect(salvage.sessionTarget(lost.id)).not.toBeNull();
    const handoff = mdb.repos.tasks.get(task.id)!.handoff;
    salvage.onSalvaged(node.id, { ...kept, errors: ['WIP commit after a node restart: no such image'] });
    expect(items()).toHaveLength(1);
    expect(mdb.repos.tasks.get(task.id)!.handoff).toBe(handoff);
    // Commits were pushed, the uncommitted rest was not: no claim that a WIP commit has it.
    const pushed = [{ repo: 'workspace', branch, commits: [{ sha: 'd'.repeat(40), message: 'feat: half done' }] }];
    salvage.onSalvaged(node.id, { ...kept, pushed });
    expect(items()).toHaveLength(2);
    expect(items().some((i) => i.title.startsWith('Only committed work of lost'))).toBe(true);
    const top = mdb.repos.tasks.get(task.id)!.handoff!.split('\n')[0]!;
    expect(top).toContain(branch);
    expect(top).toContain('could not be committed');
    expect(top).not.toContain('WIP from lost run');
    // All of it saved: one more item, also when the node repeats a report it has no confirmation of (VM-2286).
    const { kept: _kept, ...done } = { ...kept, pushed, errors: [] };
    salvage.onSalvaged(node.id, done);
    expect(items()).toHaveLength(3);
    const noted = mdb.repos.tasks.get(task.id)!.handoff;
    salvage.onSalvaged(node.id, done);
    expect(items()).toHaveLength(3);
    expect(mdb.repos.tasks.get(task.id)!.handoff).toBe(noted);
  });

  it('a salvaged branch gets a merge task; the run’s tasks in review wait for it before a test run verifies them (VM-528)', async () => {
    const { node, project, task, mk } = setup();
    salvage = new RunSalvage({
      repos: mdb.repos,
      events,
      now: () => clock,
      tasks: new TaskService({ db: mdb, events }),
    });
    const tasks = new TaskService({ db: mdb, events });
    // The lost run had put a second task into review before the node restarted.
    const reviewed = mdb.repos.tasks.create({ project_id: project.id, title: 'Reviewed before the restart' } as never);
    mdb.repos.tasks.update(reviewed.id, { status: 'review' } as never);
    const lost = mk('lost');
    mdb.repos.runs.update(lost.id, { task_ids: [task.id, reviewed.id] } as never);
    const branch = `vibem/run-${lost.id}`;
    // Before the salvage a test run would verify the review task although its code is in no merge branch.
    expect(tasks.next(project.id, 'test').task?.id).toBe(reviewed.id);
    const msg = {
      type: 'run.salvaged' as const,
      run_id: lost.id,
      at: new Date(T0).toISOString(),
      pushed: [{ repo: 'workspace', branch, commits: [{ sha: 'e'.repeat(40), message: 'feat: reviewed work' }] }],
      errors: [],
    };
    salvage.onSalvaged(node.id, msg);
    const merge = mdb.repos.tasks.list(project.id).find((t) => t.type === 'merge')!;
    expect(merge).toMatchObject({ title: `Merge ${branch} into main (workspace)`, status: 'ready', priority: 0 });
    expect(merge.description).toContain(`git merge origin/${branch}`);
    expect(merge.description).toContain('feat: reviewed work');
    expect(merge.labels).toEqual(expect.arrayContaining(['merge', 'salvage']));
    // The review task waits for the merge; the ready one is untouched (its handoff points at the branch).
    expect(mdb.repos.tasks.get(reviewed.id)!.depends_on).toEqual([merge.id]);
    expect(mdb.repos.tasks.get(task.id)!.depends_on).toEqual([]);
    expect(tasks.next(project.id, 'test').task).toBeNull();
    expect(tasks.next(project.id, 'merge').task?.id).toBe(merge.id);
    const item = (mdb.repos.inbox.list({} as never) as InboxItem[])[0]!;
    expect(item.context).toContain(`Merge task ${merge.key} merges the salvaged branch`);
    expect(mdb.repos.events.list({ type: 'run.salvaged' })[0]!.data).toMatchObject({ merge_tasks: [merge.key] });
    // Once the merge run put it into review, the test run verifies both.
    mdb.repos.tasks.update(merge.id, { status: 'review' } as never);
    expect(tasks.next(project.id, 'test').task).not.toBeNull();
    // A second report of the same branch reuses the open merge task.
    mdb.repos.runs.update(lost.id, { status: 'lost' } as never);
    salvage.onSalvaged(node.id, msg);
    expect(mdb.repos.tasks.list(project.id).filter((t) => t.type === 'merge')).toHaveLength(1);
  });

  it('per-task merges (VM-1605): only commits after the last merged one become a merge task; merged tasks need none', () => {
    const { node, project, task, mk } = setup();
    salvage = new RunSalvage({
      repos: mdb.repos,
      events,
      now: () => clock,
      tasks: new TaskService({ db: mdb, events }),
    });
    const tasks = new TaskService({ db: mdb, events });
    const lost = mk('lost');
    const merged = mdb.repos.tasks.create({ project_id: project.id, title: 'Merged on review' } as never);
    const [c1, c2, c3] = ['1', '2', '3'].map((d) => d.repeat(40));
    mdb.repos.tasks.update(merged.id, {
      status: 'review',
      merged: { workspace: { sha: c2!, at: new Date(T0).toISOString(), run_id: lost.id, base: 'main', paths: [] } },
    } as never);
    mdb.repos.runs.update(lost.id, { task_ids: [merged.id, task.id] } as never);
    const branch = `vibem/run-${lost.id}`;
    // A merged review task of a lost run is test work at once (before and after the salvage).
    expect(tasks.next(project.id, 'test').task?.id).toBe(merged.id);
    const report = (commits: string[]) => ({
      type: 'run.salvaged' as const,
      run_id: lost.id,
      at: new Date(T0).toISOString(),
      pushed: [{ repo: 'workspace', branch, commits: commits.map((sha) => ({ sha, message: `c ${sha[0]}` })) }],
      errors: [],
    });
    // Nothing after the merged commit (newest first): no merge task.
    salvage.onSalvaged(node.id, report([c2!, c1!]));
    expect(mdb.repos.tasks.list(project.id).filter((t) => t.type === 'merge')).toEqual([]);
    expect((mdb.repos.inbox.list({} as never) as InboxItem[])[0]!.context).toContain('nothing is left to merge');
    // A leftover commit: a merge task for it alone; the merged task does not wait for it.
    mdb.repos.runs.update(lost.id, { status: 'lost' } as never);
    salvage.onSalvaged(node.id, report([c3!, c2!, c1!]));
    const merge = mdb.repos.tasks.list(project.id).find((t) => t.type === 'merge')!;
    expect(merge.description).toContain('1 commit,');
    expect(merge.description).toContain('c 3');
    expect(merge.description).not.toContain('c 1');
    expect(mdb.repos.tasks.get(merged.id)!.depends_on).toEqual([]);
    expect(tasks.next(project.id, 'test').task?.id).toBe(merged.id);
  });

  it('leftoverCommits keeps the commits newer than the newest merged one, all when none is listed', () => {
    const c = (sha: string) => ({ sha });
    expect(leftoverCommits([c('d'), c('c'), c('b'), c('a')], ['a', 'c'])).toEqual([c('d')]);
    expect(leftoverCommits([c('b'), c('a')], ['x'])).toEqual([c('b'), c('a')]);
    expect(leftoverCommits([c('b')], ['b'])).toEqual([]);
  });

  it('a dev task put back to ready when its run was lost returns to review behind the salvage merge task (VM-632)', () => {
    const { node, project, task, mk } = setup();
    salvage = new RunSalvage({
      repos: mdb.repos,
      events,
      now: () => clock,
      tasks: new TaskService({ db: mdb, events }),
    });
    const reviewed = mdb.repos.tasks.create({ project_id: project.id, title: 'Reviewed before the restart' } as never);
    mdb.repos.tasks.update(reviewed.id, { status: 'review', handoff: 'all done, tests green' } as never);
    const lost = mdb.repos.runs.update(mk('lost').id, { task_ids: [task.id, reviewed.id] } as never) as Run;
    // The run ended lost: its review task is back to ready (its work is in no merge branch).
    expect(reopenUnmergedReview({ repos: mdb.repos, events }, lost, 'the node restarted').map((t) => t.id)).toEqual([
      reviewed.id,
    ]);
    expect(mdb.repos.tasks.get(reviewed.id)!.status).toBe('ready');
    const branch = `vibem/run-${lost.id}`;
    salvage.onSalvaged(node.id, {
      type: 'run.salvaged',
      run_id: lost.id,
      at: new Date(T0).toISOString(),
      pushed: [{ repo: 'workspace', branch, commits: [{ sha: 'e'.repeat(40), message: 'feat: reviewed work' }] }],
      errors: [],
    });
    const merge = mdb.repos.tasks.list(project.id).find((t) => t.type === 'merge')!;
    const back = mdb.repos.tasks.get(reviewed.id)!;
    expect(back).toMatchObject({ status: 'review', depends_on: [merge.id] });
    expect(back.handoff).toMatch(new RegExp(`^Back in review: the salvaged branch \`${branch}\``));
    expect(back.handoff).toContain('all done, tests green');
    // The task that was ready before (never reviewed) stays ready, with the salvage note.
    expect(mdb.repos.tasks.get(task.id)).toMatchObject({ status: 'ready', depends_on: [] });
    expect(mdb.repos.tasks.get(task.id)!.handoff).toMatch(/^Salvaged from lost run/);
    const tasks = new TaskService({ db: mdb, events });
    expect(tasks.next(project.id, 'test').task).toBeNull();
    expect(tasks.next(project.id, 'merge').task?.id).toBe(merge.id);
  });

  it('a lost merge run’s salvaged branch goes to its own merge task, not a second one (VM-632)', () => {
    const { node, project, mk } = setup();
    salvage = new RunSalvage({
      repos: mdb.repos,
      events,
      now: () => clock,
      tasks: new TaskService({ db: mdb, events }),
    });
    const merge = mdb.repos.tasks.create({
      project_id: project.id,
      title: 'Merge vibem/run-OLD into main (workspace)',
      type: 'merge',
      description: 'Run OLD pushed `vibem/run-OLD`, which does not merge cleanly.',
    } as never);
    mdb.repos.tasks.update(merge.id, { status: 'review', handoff: 'conflicts resolved' } as never);
    const lost = mdb.repos.runs.update(mk('lost').id, { mode: 'merge', task_ids: [merge.id] } as never) as Run;
    reopenUnmergedReview({ repos: mdb.repos, events }, lost, 'the node restarted');
    expect(mdb.repos.tasks.get(merge.id)!.status).toBe('ready');
    const branch = `vibem/run-${lost.id}`;
    salvage.onSalvaged(node.id, {
      type: 'run.salvaged',
      run_id: lost.id,
      at: new Date(T0).toISOString(),
      pushed: [{ repo: 'workspace', branch, commits: [{ sha: 'f'.repeat(40), message: 'Merge vibem/run-OLD' }] }],
      errors: [],
    });
    const merges = mdb.repos.tasks.list(project.id).filter((t) => t.type === 'merge');
    expect(merges.map((t) => t.id)).toEqual([merge.id]);
    const after = mdb.repos.tasks.get(merge.id)!;
    expect(after.status).toBe('ready');
    expect(after.description).toContain(
      `salvaged its branch \`${branch}\` (workspace), which holds its conflict resolution`,
    );
    expect(after.handoff).toMatch(/^Salvaged from lost run/);
    const item = (mdb.repos.inbox.list({} as never) as InboxItem[])[0]!;
    expect(item.context).toContain(`Merge task ${merge.key} merges the salvaged branch`);
    expect(item.context).toContain('instead of resolving the conflicts again');
  });
});

it('a later run’s merged review stays independent of lost work and its salvage (VM-2021)', () => {
  const { node, project, task, mk } = setup();
  const lost = mk('lost');
  const current = mk('succeeded');
  const at = new Date(T0).toISOString();
  mdb.repos.tasks.update(task.id, {
    status: 'review',
    handoff: 'reworked',
    merged: { workspace: { sha: 'a'.repeat(40), at, run_id: current.id, base: 'main', paths: [] } },
  });
  expect(reopenUnmergedReview({ repos: mdb.repos, events }, lost, 'restart')).toEqual([]);
  const recovery = new RunSalvage({
    repos: mdb.repos,
    events,
    now: () => clock,
    tasks: new TaskService({ db: mdb, events }),
  });
  recovery.onSalvaged(node.id, {
    type: 'run.salvaged',
    run_id: lost.id,
    at,
    pushed: [
      { repo: 'workspace', branch: `vibem/run-${lost.id}`, commits: [{ sha: 'e'.repeat(40), message: 'leftover' }] },
    ],
    errors: [],
  });
  expect(mdb.repos.tasks.list(project.id).filter((t) => t.type === 'merge')).toHaveLength(1);
  expect(mdb.repos.tasks.get(task.id)).toMatchObject({ status: 'review', handoff: 'reworked', depends_on: [] });
});
