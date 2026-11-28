import { Milestone, Repo, Task } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../../test/db.js';
import type { MasterDatabase, ProjectRecord } from '../index.js';

let mdb: MasterDatabase;
let project: ProjectRecord;
beforeEach(() => {
  mdb = memoryDb();
  project = mdb.repos.projects.create({ slug: 'sync-music', name: 'SyncMusic' });
});
afterEach(() => mdb.close());

describe('projects', () => {
  it('creates with defaults, gets by id/slug, lists, updates and deletes', () => {
    const { projects } = mdb.repos;
    expect(project).toMatchObject({
      slug: 'sync-music',
      name: 'SyncMusic',
      key_prefix: 'SM',
      status: 'active',
      priority: 0,
      description: '',
      config_overrides: {},
      definition_of_done: '',
    });
    expect(project.created_at).toMatch(/^2026-11-24T10:00:\d\d\.000Z$/);
    expect(projects.get(project.id)).toEqual(project);
    expect(projects.getBySlug('sync-music')).toEqual(project);
    expect(projects.resolve('sync-music')).toEqual(project);
    expect(projects.resolve(project.id)).toEqual(project);

    const b = projects.create({ slug: 'beta', name: 'Beta', priority: -1, status: 'paused' });
    expect(projects.list().map((p) => p.slug)).toEqual(['beta', 'sync-music']);
    expect(projects.list({ status: 'active' }).map((p) => p.slug)).toEqual(['sync-music']);

    const updated = projects.update(project.id, {
      name: 'Sync Music',
      config_overrides: { modes: { dev: { effort: 'high' } }, list: [1, 'two', null] },
    });
    expect(updated).toMatchObject({ name: 'Sync Music', slug: 'sync-music', key_prefix: 'SM' });
    expect(projects.get(project.id)?.config_overrides).toEqual({
      modes: { dev: { effort: 'high' } },
      list: [1, 'two', null],
    });
    expect(projects.update(project.id, {})).toEqual(updated);
    expect(projects.update('missing', { name: 'x' })).toBeUndefined();

    expect(projects.delete(b.id)).toBe(true);
    expect(projects.delete(b.id)).toBe(false);
    expect(projects.get(b.id)).toBeUndefined();
  });

  it('derives unique key prefixes and rejects duplicate slugs', () => {
    const { projects } = mdb.repos;
    expect(projects.create({ slug: 'sound-mixer', name: 'Sound Mixer' }).key_prefix).toBe('SM2');
    expect(projects.create({ slug: 'custom', name: 'Custom', key_prefix: 'CU' }).key_prefix).toBe('CU');
    expect(() => projects.create({ slug: 'bad', name: 'Bad', key_prefix: 'bad-1' })).toThrow(/invalid key prefix/);
    expect(() => projects.create({ slug: 'sync-music', name: 'Dup' })).toThrow(/UNIQUE/);
  });

  it('cascades a delete to everything that belongs to the project', () => {
    const r = mdb.repos;
    r.repos.create({ project_id: project.id, name: 'internal', role: 'workspace' });
    const m = r.milestones.create({ project_id: project.id, title: 'Core' });
    r.tasks.create({ project_id: project.id, title: 'T', milestone_id: m.id });
    r.runs.create({ project_id: project.id, mode: 'dev', provider: 'claude', model: 'm', effort: 'low' });
    r.inbox.create({ project_id: project.id, type: 'question', title: 'Q?' });
    r.memory.create({ project_id: project.id, kind: 'fact', title: 'F', source: 'agent' });
    r.prompts.put({ project_id: project.id, name: 'rules', body: 'b', author: 'owner' });
    r.schedules.create({ project_id: project.id, name: 'nightly', cron: '0 3 * * *', action: { kind: 'event' } });

    expect(r.projects.delete(project.id)).toBe(true);
    for (const table of [
      'repos',
      'milestones',
      'tasks',
      'runs',
      'inbox_items',
      'memories',
      'prompts',
      'prompt_versions',
      'schedules',
    ]) {
      const { n } = mdb.sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number };
      expect(n, table).toBe(0);
    }
  });
});

describe('repos', () => {
  it('applies defaults, enforces one workspace repo, round-trips arrays', () => {
    const { repos } = mdb.repos;
    const ws = repos.create({ project_id: project.id, name: 'internal', role: 'workspace' });
    expect(Repo.parse(ws)).toEqual(ws);
    expect(ws).toMatchObject({
      path: '.',
      default_branch: 'main',
      merge_to: 'main',
      readonly: false,
      agent_branch_pattern: 'vibem/run-{run}',
      push_allow: [],
    });
    const code = repos.create({
      project_id: project.id,
      name: 'repo',
      default_branch: 'develop',
      push_allow: ['gitea'],
      push_deny: ['github'],
    });
    expect(code).toMatchObject({ role: 'code', path: 'repo', merge_to: 'develop', push_deny: ['github'] });
    expect(repos.create({ project_id: project.id, name: 'lib', role: 'reference' }).readonly).toBe(true);
    expect(() => repos.create({ project_id: project.id, name: 'ws2', role: 'workspace' })).toThrow(/UNIQUE/);

    expect(repos.list(project.id).map((r) => r.name)).toEqual(['internal', 'lib', 'repo']);
    expect(repos.getByName(project.id, 'repo')).toEqual(code);
    expect(repos.update(code.id, { push_allow: ['gitea', 'mirror'], readonly: true })).toMatchObject({
      push_allow: ['gitea', 'mirror'],
      readonly: true,
    });
    expect(repos.delete(code.id)).toBe(true);
    expect(repos.get(code.id)).toBeUndefined();
  });

  it('rejects a repo of an unknown project (foreign key)', () => {
    expect(() => mdb.repos.repos.create({ project_id: 'nope', name: 'x' })).toThrow(/FOREIGN KEY/);
  });
});

describe('milestones', () => {
  it('derives keys M0, M1, … and orders them', () => {
    const { milestones } = mdb.repos;
    const m0 = milestones.create({ project_id: project.id, title: 'Foundation', acceptance: ['gate green'] });
    const m1 = milestones.create({ project_id: project.id, title: 'Core' });
    const m5 = milestones.create({ project_id: project.id, key: 'M5', title: 'Later', order: -1 });
    expect(Milestone.parse(m0)).toEqual(m0);
    expect([m0.key, m1.key, m5.key]).toEqual(['M0', 'M1', 'M5']);
    expect(m0).toMatchObject({ order: 0, status: 'open', acceptance: ['gate green'] });
    expect(milestones.create({ project_id: project.id, title: 'Next' }).key).toBe('M6');
    expect(milestones.list(project.id).map((m) => m.key)).toEqual(['M5', 'M0', 'M1', 'M6']);
    expect(milestones.getByKey(project.id, 'M1')).toEqual(m1);
    expect(milestones.update(m1.id, { status: 'done', acceptance: ['a', 'b'] })).toMatchObject({
      status: 'done',
      acceptance: ['a', 'b'],
    });
    expect(() => milestones.create({ project_id: project.id, key: 'M0', title: 'Dup' })).toThrow(/UNIQUE/);
  });

  it('deleting a milestone keeps its tasks', () => {
    const m = mdb.repos.milestones.create({ project_id: project.id, title: 'Core' });
    const t = mdb.repos.tasks.create({ project_id: project.id, title: 'T', milestone_id: m.id });
    expect(mdb.repos.milestones.delete(m.id)).toBe(true);
    expect(mdb.repos.tasks.get(t.id)?.milestone_id).toBeNull();
  });
});

describe('tasks', () => {
  it('creates with defaults and round-trips JSON fields', () => {
    const { tasks } = mdb.repos;
    const t = tasks.create({
      project_id: project.id,
      title: 'Play a song',
      acceptance: ['plays', 'stops'],
      labels: ['audio'],
      requirements: { labels: { arch: 'arm64' }, devices: ['speaker'] },
      model_override: { dev: 'claude-opus-5-5' },
      source: 'controller',
    });
    expect(Task.parse(t)).toEqual(t);
    expect(t).toMatchObject({
      key: 'SM-1',
      type: 'feature',
      status: 'ready',
      priority: 2,
      mode: 'any',
      attempts: 0,
      max_attempts: 3,
      owner_review: false,
      created_by: 'controller',
      milestone_id: null,
      handoff: null,
      assumptions: [],
      depends_on: [],
    });
    expect(tasks.get(t.id)).toEqual(t);
    expect(tasks.getByKey('SM-1')).toEqual(t);
    expect(tasks.resolve('SM-1')).toEqual(t);
    expect(tasks.resolve(t.id)).toEqual(t);

    const u = tasks.update(t.id, {
      status: 'in_progress',
      assumptions: ['uses mp3'],
      depends_on: ['01ARZ3NDEKTSV4RRFFQ69G5FAV'],
      handoff: 'half done',
      owner_review: true,
      started_at: '2026-11-24T11:00:00.000Z',
    });
    expect(u).toMatchObject({
      status: 'in_progress',
      assumptions: ['uses mp3'],
      depends_on: ['01ARZ3NDEKTSV4RRFFQ69G5FAV'],
      handoff: 'half done',
      owner_review: true,
      key: 'SM-1',
    });
    expect(u!.updated_at > t.updated_at).toBe(true);
    expect(tasks.get(t.id)).toEqual(u);
  });

  it('allocates keys per project, never reusing numbers', () => {
    const { tasks, projects } = mdb.repos;
    const other = projects.create({ slug: 'vibemachine', name: 'VibeMachine' });
    const a1 = tasks.create({ project_id: project.id, title: 'a1' });
    const a2 = tasks.create({ project_id: project.id, title: 'a2' });
    const b1 = tasks.create({ project_id: other.id, title: 'b1' });
    expect([a1.key, a2.key, b1.key]).toEqual(['SM-1', 'SM-2', 'VM-1']);
    tasks.delete(a2.id);
    expect(tasks.create({ project_id: project.id, title: 'a3' }).key).toBe('SM-3');
    expect(tasks.list(project.id).map((t) => t.key)).toEqual(['SM-1', 'SM-3']);
    expect(() => tasks.create({ project_id: 'missing', title: 'x' })).toThrow(/not found/);
  });

  it('allocates keys atomically inside an outer transaction (rolled back = not consumed)', () => {
    const { tasks } = mdb.repos;
    expect(() =>
      mdb.transaction(() => {
        tasks.create({ project_id: project.id, title: 'x' });
        throw new Error('abort');
      }),
    ).toThrow('abort');
    expect(tasks.list(project.id)).toEqual([]);
    expect(tasks.create({ project_id: project.id, title: 'y' }).key).toBe('SM-1');
    const many = mdb.transaction(() =>
      Array.from({ length: 20 }, (_, i) => tasks.create({ project_id: project.id, title: `t${i}` }).key),
    );
    expect(new Set(many).size).toBe(20);
    expect(many.at(-1)).toBe('SM-21');
  });

  it('filters lists and keeps subtasks when the parent is deleted', () => {
    const { tasks } = mdb.repos;
    const parent = tasks.create({ project_id: project.id, title: 'parent', mode: 'dev' });
    const child = tasks.create({ project_id: project.id, title: 'child', parent_id: parent.id, status: 'backlog' });
    tasks.create({ project_id: project.id, title: 'test', mode: 'test', source: 'test' });
    expect(tasks.list(project.id, { status: 'backlog' }).map((t) => t.title)).toEqual(['child']);
    expect(tasks.list(project.id, { status: ['ready', 'backlog'] })).toHaveLength(3);
    expect(tasks.list(project.id, { mode: 'test' }).map((t) => t.title)).toEqual(['test']);
    expect(tasks.list(project.id, { source: 'test' })).toHaveLength(1);
    expect(tasks.getMany([parent.id, child.id])).toHaveLength(2);
    expect(tasks.getMany([])).toEqual([]);
    tasks.delete(parent.id);
    expect(tasks.get(child.id)?.parent_id).toBeNull();
  });
});
