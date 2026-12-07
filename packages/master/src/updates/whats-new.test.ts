// What's new after a master update (task VM-1024): the build is recorded at start; an update lists the tasks of the
// platform merges between the two build commits (fake revisions), notable first, with a resolved inbox item.
import type { JsonObject, MasterBuildRef } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { notableFirst, sameBuild, sameCommit, WhatsNew, whatsNewKey } from './whats-new.js';

let db: MasterDatabase;
afterEach(() => db?.close());

const sha = (n: number) => `${String(n).padStart(2, '0')}`.repeat(20);
const build = (version: string, commit: string | null, built_at: string | null = null): MasterBuildRef => ({
  version,
  commit,
  built_at,
});

function setup() {
  db = memoryDb();
  const published: { type: string; data?: JsonObject }[] = [];
  const whatsNew = new WhatsNew({
    repos: db.repos,
    events: { publish: (e: { type: string; data?: JsonObject }) => void published.push(e) } as never,
  });
  const project = db.repos.projects.create({ slug: 'vibe-machine', name: 'VibeMachine', key_prefix: 'VM' });
  const m5 = db.repos.milestones.create({ project_id: project.id, key: 'M5', title: 'Web UI' });
  const task = (title: string, extra: Record<string, unknown> = {}) =>
    db.repos.tasks.create({ project_id: project.id, title, ...extra });
  const run = (taskIds: string[], mode = 'dev') =>
    db.repos.runs.create({
      project_id: project.id,
      mode: mode as never,
      provider: 'claude',
      model: 'm',
      effort: 'low',
      task_ids: taskIds,
    });
  /** A platform merge of `runId` into main producing `commit`. */
  const merged = (runId: string, commit: string, status = 'merged', repo = 'workspace') =>
    db.repos.events.append({
      type: 'run.merged',
      project_id: project.id,
      actor: 'system',
      run_id: runId,
      data: { repo, branch: `vibem/run-${runId}`, base: 'main', result: { status, sha: commit } },
    });
  return { whatsNew, project, m5, task, run, merged, published };
}

describe('sameCommit / sameBuild', () => {
  it('matches short and full shas, never below 7 digits, and builds by version and commit', () => {
    expect(sameCommit('0ca7c68f', '0ca7c68f1234567890')).toBe(true);
    expect(sameCommit('0ca7c6', '0ca7c68f')).toBe(false);
    expect(sameCommit(null, 'abc')).toBe(false);
    expect(sameBuild(build('0.4.0', null), build('0.4.0', null))).toBe(true);
    expect(sameBuild(build('0.4.0', 'aaaaaaaa'), build('0.4.0', 'aaaaaaaabbbb'))).toBe(true);
    expect(sameBuild(build('0.4.0', 'aaaaaaaa'), build('0.4.1', 'aaaaaaaa'))).toBe(false);
    expect(sameBuild(build('0.4.0', null), build('0.4.0', 'aaaaaaaa'))).toBe(false);
  });
});

describe("What's new (VM-1024)", () => {
  it('the first start is the baseline; the same build again records nothing', () => {
    const t = setup();
    const first = t.whatsNew.record(build('0.4.0', sha(1)));
    expect(first).toMatchObject({ from: null, source: 'none', tasks: [], inbox_id: null });
    expect(t.whatsNew.record(build('0.4.0', sha(1)))).toBeNull();
    expect(t.whatsNew.list()).toHaveLength(1);
    expect(db.repos.inbox.list({ type: 'update' })).toEqual([]);
  });

  it('an update lists the tasks merged after the old build commit up to the new one, notable first, in the inbox', () => {
    const t = setup();
    const old = t.task('Already deployed');
    const feature = t.task('Activity, Jobs and History as tabs', {
      type: 'feature',
      priority: 2,
      milestone_id: t.m5.id,
    });
    const p1bug = t.task('Inbox crashes on long titles', { type: 'bug', priority: 1 });
    const p2bug = t.task('Flaky e2e', { type: 'bug', priority: 2, milestone_id: t.m5.id });
    const chore = t.task('Bump deps', { type: 'chore', priority: 0 });
    const later = t.task('Merged after the build');
    t.merged(t.run([old.id]).id, sha(1));
    t.whatsNew.record(build('0.4.0', sha(1)));
    t.merged(t.run([feature.id, p2bug.id]).id, sha(2));
    // Not landed: neither a conflict nor an up-to-date branch counts.
    db.repos.events.append({
      type: 'run.merged',
      project_id: t.project.id,
      actor: 'system',
      run_id: t.run([later.id]).id,
      data: { repo: 'workspace', branch: 'x', base: 'main', result: { status: 'up_to_date' } },
    });
    t.merged(t.run([chore.id]).id, sha(3), 'fast_forward');
    t.merged(t.run([p1bug.id]).id, sha(4));
    t.merged(t.run([later.id]).id, sha(5));

    const entry = t.whatsNew.record(build('0.4.1', sha(4).slice(0, 8)))!;
    expect(entry).toMatchObject({
      from: { version: '0.4.0', commit: sha(1) },
      to: { version: '0.4.1', commit: sha(4).slice(0, 8) },
      source: 'merges',
      project: { slug: 'vibe-machine', name: 'VibeMachine' },
      repo: 'workspace',
      merges: 3,
    });
    expect(entry.tasks.map((x) => x.key)).toEqual([p1bug.key, p2bug.key, chore.key, feature.key]);
    expect(entry.tasks.find((x) => x.key === feature.key)?.milestone).toEqual({
      id: t.m5.id,
      key: 'M5',
      title: 'Web UI',
    });

    const item = db.repos.inbox.get(entry.inbox_id!)!;
    expect(item).toMatchObject({ type: 'update', status: 'resolved', dedup_key: whatsNewKey(entry.id) });
    expect(item.title).toBe(`What's new: master updated to 0.4.1 (${sha(4).slice(0, 8)}): 4 tasks (2 fixes)`);
    expect(item.context).toContain('3 merges into VibeMachine · workspace.');
    expect(item.context).toContain('**M5 · Web UI**');
    expect(item.context).toContain(
      `- [${p1bug.key}](/projects/vibe-machine/board?task=${p1bug.key}) fix: Inbox crashes`,
    );
    expect(item.context).toContain('**No milestone**');
    expect(t.published.map((e) => e.type)).toEqual(['master.updated']);
    expect(t.whatsNew.list().map((u) => u.id)[0]).toBe(entry.id);
    expect(t.whatsNew.list()[0]).toMatchObject({ project: { slug: 'vibe-machine' }, inbox_id: item.id });
  });

  it('a merge run brings the tasks of the run whose merge conflicted; the merge task itself is left out', () => {
    const t = setup();
    t.merged(t.run([]).id, sha(1));
    t.whatsNew.record(build('0.4.0', sha(1)));
    const work = t.task('Conflicting work', { type: 'feature' });
    const mergeTask = t.task('Merge vibem/run-x into main', { type: 'merge' });
    const devRun = t.run([work.id]);
    db.repos.events.append({
      type: 'run.merge_conflict',
      project_id: t.project.id,
      actor: 'system',
      run_id: devRun.id,
      data: { repo: 'workspace', branch: 'b', base: 'main', result: { status: 'conflict' }, task: mergeTask.key },
    });
    t.merged(t.run([mergeTask.id], 'merge').id, sha(2));
    const entry = t.whatsNew.record(build('0.4.0', sha(2)))!;
    expect(entry.tasks.map((x) => x.key)).toEqual([work.key]);
  });

  it('an old commit that is no platform merge falls back to the merges since the old build was built', () => {
    const t = setup();
    t.whatsNew.record(build('0.4.0', sha(9), '2000-01-01T00:00:00.000Z'));
    const a = t.task('Fix A', { type: 'bug' });
    t.merged(t.run([a.id]).id, sha(2));
    const entry = t.whatsNew.record(build('0.4.0', sha(2)))!;
    expect(entry).toMatchObject({ source: 'time', merges: 1 });
    expect(entry.tasks.map((x) => x.key)).toEqual([a.key]);
    expect(db.repos.inbox.get(entry.inbox_id!)?.context).toContain('by time');
  });

  it('a new commit that is no platform merge has no list, but is still an update with its item', () => {
    const t = setup();
    t.whatsNew.record(build('0.4.0', null));
    const entry = t.whatsNew.record(build('0.5.0', sha(7)))!;
    expect(entry).toMatchObject({ source: 'none', merges: 0, tasks: [], project: null });
    const item = db.repos.inbox.get(entry.inbox_id!)!;
    expect(item.title).toBe(`What's new: master updated to 0.5.0 (${sha(7).slice(0, 8)})`);
    expect(item.context).toContain('no merge VibeMachine made');
  });

  it('orders bugs first, then by priority, then features before chores, then by key number', () => {
    const base = { id: 'x', title: '', status: 'done', milestone: null } as const;
    const list = [
      { ...base, key: 'VM-10', type: 'chore', priority: 1 },
      { ...base, key: 'VM-9', type: 'feature', priority: 1 },
      { ...base, key: 'VM-2', type: 'bug', priority: 3 },
      { ...base, key: 'VM-11', type: 'feature', priority: 0 },
      { ...base, key: 'VM-3', type: 'bug', priority: 3 },
    ] as const;
    expect([...list].sort(notableFirst).map((x) => x.key)).toEqual(['VM-2', 'VM-3', 'VM-11', 'VM-9', 'VM-10']);
  });
});
