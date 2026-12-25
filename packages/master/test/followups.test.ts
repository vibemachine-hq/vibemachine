// Deferred follow-ups (task VM-887, VM-803 T-followups, SPEC §4.3 "Follow-ups"): `vibem followup --when
// merged:|deployed:|answered:` files a backlog task nobody is asked about before its trigger; then it becomes ready,
// or a message to the project controller with --for controller. Event followup.fired.
import type { ActivityEvent, FollowupCreated, FollowupView, Project, Repo, RunMode, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { EventBus } from '../src/events/bus.js';
import type { BuildProbe } from '../src/git/merge-scan.js';
import { FollowupService } from '../src/tasks/followups.js';
import { TaskService, type TaskActor } from '../src/tasks/service.js';
import { memoryDb } from './db.js';

describe('follow-ups through the API', () => {
  let mdb: MasterDatabase;
  let app: FastifyInstance;
  let tokens: TokenService;
  let owner: string;
  let project: Project;

  beforeEach(async () => {
    mdb = memoryDb();
    tokens = new TokenService({ repos: mdb.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    mdb.close();
  });

  type Err = { error?: { code: string; message: string } };
  async function call<T = FollowupCreated>(method: string, url: string, payload?: object, bearer = owner) {
    const res = await app.inject({
      method: method as 'POST',
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${bearer}` },
      ...(payload ? { payload } : {}),
    });
    return { status: res.statusCode, body: res.json() as T & Err };
  }
  function runToken(mode: RunMode = 'dev') {
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode,
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    });
    return { id: run.id, token: tokens.create({ scope: `run:${run.id}` }).secret };
  }
  const events = (type: string) =>
    (mdb.repos.events.list({ order: 'asc' }) as ActivityEvent[]).filter((e) => e.type === type);

  it('merged: waits in the backlog, offered to nobody; when the task is done it becomes ready (followup.fired)', async () => {
    const base = mdb.repos.tasks.create({
      project_id: project.id,
      title: 'Schema change',
      created_by: 'owner',
      status: 'review',
    });
    const dev = runToken('dev');
    const res = await call(
      'POST',
      `/projects/${project.id}/followups`,
      { title: 'Drop the old column', description: 'after the schema change', when: `merged:${base.key}` },
      dev.token,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const { followup, task } = res.body;
    expect(followup).toMatchObject({
      kind: 'merged',
      ref_id: base.id,
      for: 'dev',
      status: 'waiting',
      when: `merged:${base.key}`,
    });
    expect(task).toMatchObject({ status: 'backlog', labels: ['followup'], created_by: `run:${dev.id}` });
    expect(task.description).toContain(`waits in the backlog until ${base.key} is merged (done)`);
    // Nobody gets it before the trigger: not a dev run's next task.
    const other = runToken('dev');
    const next = await call<{ task: Task | null }>(
      'GET',
      `/projects/${project.id}/tasks/next?mode=dev`,
      undefined,
      other.token,
    );
    expect(next.body.task?.id ?? null).not.toBe(task.id);
    expect(events('followup.fired')).toEqual([]);

    expect((await call<Task>('POST', `/tasks/${base.key}/done`, {})).body.status).toBe('done');
    const after = mdb.repos.tasks.get(task.id)!;
    expect(after.status).toBe('ready');
    expect(mdb.repos.followups.get(followup.id)!.status).toBe('fired');
    const fired = events('followup.fired');
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ task_id: task.id });
    expect(fired[0]!.summary).toContain(`${base.key} is merged (done)`);
  });

  it('a trigger that already holds fires at once; bad triggers are 400; answered: puts the answer in a note', async () => {
    const done = mdb.repos.tasks.create({ project_id: project.id, title: 'Done', created_by: 'owner', status: 'done' });
    mdb.repos.tasks.update(done.id, { done_at: new Date().toISOString() });
    const now = await call('POST', `/projects/${project.id}/followups`, { title: 'Now', when: `merged:${done.key}` });
    expect(now.status).toBe(201);
    expect(now.body.followup.status).toBe('fired');
    expect(now.body.task.status).toBe('ready');

    for (const when of [
      'merged:NOPE-1',
      'soon:SH-1',
      `answered:${done.id}`,
      `merged:${done.key}@prod`,
      `deployed:${done.key}@nowhere`,
    ]) {
      expect((await call('POST', `/projects/${project.id}/followups`, { title: 'x', when })).status, when).toBe(400);
    }

    const q = await call<{ id: string }>('POST', '/inbox', {
      type: 'question',
      project_id: project.id,
      title: 'Which region?',
      options: [
        { key: 'eu', label: 'EU' },
        { key: 'us', label: 'US' },
      ],
    });
    const fu = await call('POST', `/projects/${project.id}/followups`, {
      title: 'Set the region',
      when: `answered:${q.body.id}`,
    });
    expect(fu.body.followup.status).toBe('waiting');
    expect((await call('POST', `/inbox/${q.body.id}/answer`, { option: 'eu', text: 'closest to users' })).status).toBe(
      200,
    );
    expect(mdb.repos.followups.get(fu.body.followup.id)!.status).toBe('fired');
    expect(mdb.repos.tasks.get(fu.body.task.id)!.status).toBe('ready');
    const notes = mdb.repos.taskNotes!.list(fu.body.task.id).map((n) => n.text);
    expect(notes.some((t) => t.includes('eu: closest to users'))).toBe(true);
  });

  it('lists what waits by name; refuse_held answers 409 for an event that happened or never can (VM-2827)', async () => {
    const mk = (title: string, status: Task['status']) =>
      mdb.repos.tasks.create({ project_id: project.id, title, created_by: 'owner', status });
    const base = mk('Schema change', 'review');
    const url = `/projects/${project.id}/followups`;
    const fu = await call('POST', url, {
      title: 'Drop the old column',
      when: `merged:${base.key}`,
      for: 'controller',
      refuse_held: true,
      type: 'chore',
      priority: 1,
      acceptance: ['The column is gone'],
      labels: ['db'],
    });
    expect(fu.status, JSON.stringify(fu.body)).toBe(201);
    expect(fu.body.task).toMatchObject({
      status: 'backlog',
      type: 'chore',
      priority: 1,
      acceptance: ['The column is gone'],
      labels: ['followup', 'db'],
    });
    // A run names title and description only: the type gate of side runs does not apply to follow-ups.
    const run = runToken('dev');
    const refused = await call('POST', url, { title: 'x', when: `merged:${base.key}`, allow_tasks: true }, run.token);
    expect(refused.status).toBe(403);

    type List = { items: FollowupView[] };
    const waiting = await call<List>('GET', `${url}?status=waiting`, undefined, run.token);
    expect(waiting.body.items).toMatchObject([
      { task_id: fu.body.task.id, kind: 'merged', for: 'controller', ref: { key: base.key, title: 'Schema change' } },
    ]);

    // The event happened: nothing is created, the caller files a normal task instead.
    expect((await call<Task>('POST', `/tasks/${base.key}/done`, {})).body.status).toBe('done');
    const count = mdb.repos.tasks.list(project.id).length;
    const held = await call<{ error: { details: { reason: string } } }>('POST', url, {
      title: 'Too late',
      when: `merged:${base.key}`,
      refuse_held: true,
    });
    expect(held.status).toBe(409);
    expect(held.body.error).toMatchObject({ code: 'conflict', details: { reason: 'already_happened' } });
    const q = await call<{ id: string }>('POST', '/inbox', {
      type: 'question',
      project_id: project.id,
      title: 'Which region?',
      options: [{ key: 'eu', label: 'EU' }],
    });
    mdb.repos.inbox.update(q.body.id, { status: 'resolved' });
    const never = await call<{ error: { details: { reason: string } } }>('POST', url, {
      title: 'Never',
      when: `answered:${q.body.id}`,
      refuse_held: true,
    });
    expect(never.status).toBe(409);
    expect(never.body.error.details.reason).toBe('cannot_happen');
    expect(mdb.repos.tasks.list(project.id)).toHaveLength(count);
    expect((await call<List>('GET', `${url}?status=waiting`)).body.items).toEqual([]);
    expect((await call<List>('GET', url)).body.items).toHaveLength(1);
  });

  it('every role may file one; a config layer can deny followup.create', async () => {
    const base = mdb.repos.tasks.create({ project_id: project.id, title: 'B', created_by: 'owner', status: 'ready' });
    const research = runToken('research');
    // A research run files only its own types as tasks, but a follow-up (always backlog) of any type.
    const ok = await call(
      'POST',
      `/projects/${project.id}/followups`,
      { title: 'R', when: `merged:${base.key}` },
      research.token,
    );
    expect(ok.status).toBe(201);
    await call(
      'PATCH',
      `/projects/${project.id}/config`,
      // A run recorded as research uses the dev role (VM-1890).
      { permissions: { dev: { followup: { create: 'deny' } } } },
      owner,
    );
    const denied = await call(
      'POST',
      `/projects/${project.id}/followups`,
      { title: 'R', when: `merged:${base.key}` },
      research.token,
    );
    expect(denied.status).toBe(403);
  });
});

describe('FollowupService triggers', () => {
  let mdb: MasterDatabase;
  let tasks: TaskService;
  let projectId: string;
  let builtAt: string | null;
  let commit: string | null;
  /** The fake build probe (VM-1954): `<repo name>:<build commit>:<task sha>` → its answer; missing = foreign. */
  let probes: Map<string, BuildProbe | null>;
  let probed: string[];
  let sent: { project: string; text: string }[];
  let service: FollowupService;
  const who: TaskActor = { kind: 'controller', actor: 'controller:test' };

  beforeEach(() => {
    mdb = memoryDb();
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    tasks = new TaskService({ db: mdb, events });
    projectId = mdb.repos.projects.create({ slug: 'p', name: 'P' }).id;
    builtAt = null;
    commit = null;
    probes = new Map();
    probed = [];
    sent = [];
    service = new FollowupService({
      db: mdb,
      tasks,
      events,
      masterBuiltAt: () => builtAt,
      masterCommit: () => commit,
      buildProbe: (repo: Repo, c: string, sha: string | null) => {
        const key = `${repo.name}:${c}:${sha ?? ''}`;
        probed.push(key);
        return Promise.resolve(probes.has(key) ? probes.get(key)! : 'foreign');
      },
      sendController: (project, text) => {
        sent.push({ project: project.id, text });
        return Promise.resolve();
      },
    });
  });
  afterEach(() => {
    service.stop();
    mdb.close();
  });

  const doneTask = (doneAt: string) => {
    const t = mdb.repos.tasks.create({ project_id: projectId, title: 'Base', created_by: 'owner', status: 'done' });
    return mdb.repos.tasks.update(t.id, { done_at: doneAt })!;
  };

  const pipeline = (name: string) =>
    mdb.repos.pipelines.create({
      project_id: projectId,
      name,
      triggers: [{ type: 'manual' }],
      rules: {},
      vars: {},
      secrets: [],
      steps: [{ name: 's', target: { http: { url: 'https://example.com/' } } }],
      rollback_steps: [],
      created_by: 'owner',
    });
  const run = (p: { id: string; name: string }, startedAt: string, status: 'succeeded' | 'failed' = 'succeeded') =>
    mdb.repos.pipelineRuns.create({
      pipeline_id: p.id,
      pipeline_name: p.name,
      pipeline_version: 1,
      project_id: projectId,
      trigger: { type: 'manual', event_seq: null, ref: null, sha: null, data: {} },
      vars: {},
      status,
      steps: [],
      rerun_of: null,
      from_step: null,
      created_by: 'owner',
      started_at: startedAt,
    });
  const repo = (name: string, role: Repo['role'] = 'code') =>
    mdb.repos.repos.create({
      project_id: projectId,
      name,
      role,
      remote: `https://gitea.example.com/o/${name}.git`,
    } as never);
  /** Lets the background probes settle (they check the project again themselves). */
  const settle = () => vi.waitFor(() => expect(probed.length).toBeGreaterThan(0)).then(() => new Promise(setImmediate));
  const statusOf = (id: string) => mdb.repos.followups.get(id)!.status;

  it('deployed:<KEY>@<pipeline>: only a succeeded run of that pipeline started after the task was done (VM-991)', () => {
    const base = doneTask('2026-12-07T10:00:00.000Z');
    // The master's build does not matter for a named pipeline.
    commit = 'c0ffee0';
    builtAt = '2026-12-07T10:30:00.000Z';
    repo('workspace');
    const prod = pipeline('prod');
    const stage = pipeline('stage');
    const { followup } = service.create(
      projectId,
      { title: 'Turn the flag on', when: `deployed:${base.key}@prod` },
      who,
    );
    expect(followup.status).toBe('waiting');
    run(prod, '2026-12-07T09:00:00.000Z'); // before the task was done
    run(stage, '2026-12-07T11:00:00.000Z'); // another pipeline
    run(prod, '2026-12-07T11:00:00.000Z', 'failed');
    expect(service.check(projectId)).toEqual([]);
    run(prod, '2026-12-07T12:00:00.000Z');
    expect(service.check(projectId).map((f) => f.id)).toEqual([followup.id]);
    expect(mdb.repos.tasks.get(followup.task_id)!.status).toBe('ready');
    expect(() => service.create(projectId, { title: 'x', when: `deployed:${base.key}@nope` }, who)).toThrow(
      /no pipeline nope/,
    );
    expect(probed).toEqual([]);
  });

  describe('deployed:<KEY>@<pipeline> when the pipeline changes meanwhile (VM-2376)', () => {
    const waiting = () => {
      const base = doneTask('2026-12-07T10:00:00.000Z');
      const prod = pipeline('prod');
      const when = `deployed:${base.key}@prod`;
      const { followup } = service.create(projectId, { title: 'Announce it', when }, who);
      expect(followup).toMatchObject({ status: 'waiting', env: 'prod', pipeline_id: prod.id });
      return { prod, followup };
    };
    const summaries = () => mdb.repos.events.list({ type: 'followup.cancelled' }).map((e) => e.summary);

    it('renamed: it still fires, and another pipeline that took the name does not count', () => {
      const { prod, followup } = waiting();
      mdb.repos.pipelines.update(prod.id, { name: 'release-prod' });
      run(pipeline('prod'), '2026-12-07T11:00:00.000Z');
      expect(service.check(projectId)).toEqual([]);
      expect(statusOf(followup.id)).toBe('waiting');
      run({ id: prod.id, name: 'release-prod' }, '2026-12-07T12:00:00.000Z');
      expect(service.check(projectId).map((f) => f.id)).toEqual([followup.id]);
    });

    it('renamed: a waiting one names it by the new name, a fired one keeps what it fired on (VM-2950)', () => {
      const { prod, followup } = waiting();
      const key = followup.when.slice('deployed:'.length, -'@prod'.length);
      const other = pipeline('stage');
      const untouched = service.create(projectId, { title: 'Other', when: `deployed:${key}@stage` }, who).followup;
      mdb.repos.pipelines.update(prod.id, { name: 'release-prod' });
      pipeline('prod');
      const listed = () => service.list(projectId).find((f) => f.id === followup.id);
      expect(listed()).toMatchObject({ env: 'release-prod', when: `deployed:${key}@release-prod`, status: 'waiting' });
      expect(mdb.repos.followups.get(untouched.id)).toMatchObject({ env: 'stage', pipeline_id: other.id });
      run({ id: prod.id, name: 'release-prod' }, '2026-12-07T12:00:00.000Z');
      service.check(projectId);
      mdb.repos.pipelines.update(prod.id, { name: 'later' });
      expect(listed()).toMatchObject({ when: `deployed:${key}@release-prod`, status: 'fired' });
    });

    it('deleted: it is cancelled with a note on its task, which stays in the backlog', () => {
      const { prod, followup } = waiting();
      mdb.repos.pipelines.delete(prod.id);
      service.check(projectId);
      expect(statusOf(followup.id)).toBe('cancelled');
      const task = mdb.repos.tasks.get(followup.task_id)!;
      expect(task.status).toBe('backlog');
      expect(summaries()).toEqual([`follow-up ${task.key} cancelled: pipeline prod is gone`]);
      expect(JSON.stringify(mdb.repos.taskNotes.list(task.id))).toContain('Follow-up cancelled: pipeline prod is gone');
    });

    it('deleted after it deployed the task: it fires', () => {
      const { prod, followup } = waiting();
      run(prod, '2026-12-07T12:00:00.000Z');
      mdb.repos.pipelines.delete(prod.id);
      service.check(projectId);
      expect(statusOf(followup.id)).toBe('fired');
    });

    it('one without a stored pipeline goes by the name; @master keeps meaning the master build', () => {
      const base = doneTask('2026-12-07T10:00:00.000Z');
      const old = (env: string) =>
        mdb.repos.followups.create({
          project_id: projectId,
          task_id: mdb.repos.tasks.create({ project_id: projectId, title: env, created_by: 'owner' }).id,
          kind: 'deployed',
          ref_id: base.id,
          env,
          for: 'dev',
          when: `deployed:${base.key}@${env}`,
          created_by: 'owner',
        });
      const [stage, gone, master] = [old('stage'), old('nowhere'), old('master')];
      run(pipeline('stage'), '2026-12-07T12:00:00.000Z');
      service.check(projectId);
      expect([stage, gone, master].map((f) => statusOf(f.id))).toEqual(['fired', 'cancelled', 'waiting']);
    });
  });

  it('deployed:<KEY> waits for a master build that contains the task, not for a pipeline (VM-1954)', async () => {
    const base = doneTask('2026-12-07T10:00:00.000Z');
    mdb.repos.tasks.update(base.id, {
      merged: {
        workspace: { sha: 'aaa1111', at: '2026-12-07T09:00:00.000Z', run_id: null, base: 'develop', paths: [] },
      },
    });
    repo('workspace');
    repo('internal');
    repo('docs-ref', 'reference'); // never probed
    const promote = pipeline('nightly-promote');
    commit = 'b0ld000'; // a nightly built before the task was merged
    builtAt = '2026-12-07T11:00:00.000Z'; // …but the build time alone would say yes
    probes.set('workspace:b0ld000:aaa1111', 'lacks');
    probes.set('internal:b0ld000:', 'foreign');
    const { followup, task } = service.create(
      projectId,
      { title: 'Use the new flag', when: `deployed:${base.key}`, for: 'controller' },
      who,
    );
    expect(task.description).toContain(`until the running master contains ${base.key}`);
    run(promote, '2026-12-07T11:00:00.000Z'); // the promotion succeeded: not a deploy of the master
    service.check(projectId);
    await settle();
    expect(service.check(projectId)).toEqual([]);
    expect(statusOf(followup.id)).toBe('waiting');

    // The master restarted on a build whose history has the task's merge commit.
    commit = 'c0ffee1';
    probes.set('workspace:c0ffee1:aaa1111', 'contains');
    probes.set('internal:c0ffee1:', 'foreign');
    probed = [];
    expect(service.check(projectId)).toEqual([]); // the probe runs in the background…
    await settle();
    expect(statusOf(followup.id)).toBe('fired'); // …and fires it when it settles
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain(`${base.key} is in the running master (build c0ffee1)`);
    // Each probe ran once.
    expect(probed.sort()).toEqual(['internal:c0ffee1:', 'workspace:c0ffee1:aaa1111']);
  });

  it('deployed:<KEY> of a task merged at run end (no merge commit): a build of the repo built after it was done', async () => {
    const base = doneTask('2026-12-07T10:00:00.000Z');
    repo('workspace');
    commit = 'c0ffee2';
    probes.set('workspace:c0ffee2:', 'has_commit');
    builtAt = '2026-12-07T09:59:00.000Z';
    const { followup } = service.create(projectId, { title: 'x', when: `deployed:${base.key}` }, who);
    await settle();
    expect(service.check(projectId)).toEqual([]);
    builtAt = '2026-12-07T10:30:00.000Z';
    expect(service.check(projectId).map((f) => f.id)).toEqual([followup.id]);
  });

  it('deployed:<KEY> in a project the master is not built from: a succeeded pipeline run after it was done', async () => {
    const base = doneTask('2026-12-07T10:00:00.000Z');
    mdb.repos.tasks.update(base.id, {
      merged: { shop: { sha: 'aaa2222', at: '2026-12-07T09:00:00.000Z', run_id: null, base: 'main', paths: [] } },
    });
    repo('shop');
    commit = 'c0ffee3'; // not a commit of `shop`: the fake probe answers foreign
    builtAt = '2026-12-07T11:00:00.000Z';
    const { followup } = service.create(projectId, { title: 'x', when: `deployed:${base.key}` }, who);
    await settle();
    expect(statusOf(followup.id)).toBe('waiting');
    run(pipeline('deploy'), '2026-12-07T12:00:00.000Z');
    expect(service.check(projectId).map((f) => f.id)).toEqual([followup.id]);
  });

  it('deployed:<KEY> asks a probe that could not tell again only after a while', async () => {
    const base = doneTask('2026-12-07T10:00:00.000Z');
    repo('workspace');
    commit = 'c0ffee4';
    probes.set('workspace:c0ffee4:', null);
    builtAt = '2026-12-07T11:00:00.000Z';
    const { followup } = service.create(projectId, { title: 'x', when: `deployed:${base.key}` }, who);
    await settle();
    service.check(projectId);
    expect(probed).toEqual(['workspace:c0ffee4:']);
    expect(statusOf(followup.id)).toBe('waiting');
  });

  it('deployed:<KEY>@master waits for a master built after the task was done (the platform itself)', () => {
    const base = doneTask('2026-12-07T10:00:00.000Z');
    const { followup } = service.create(
      projectId,
      { title: 'Remove the override', when: `deployed:${base.key}@master` },
      who,
    );
    expect(service.check()).toEqual([]);
    builtAt = '2026-12-07T09:59:00.000Z';
    expect(service.check()).toEqual([]);
    builtAt = '2026-12-07T10:30:00.000Z';
    expect(service.check().map((f) => f.id)).toEqual([followup.id]);
  });

  it('--for controller: the project controller gets a message; the task stays in the backlog with a note', async () => {
    const base = mdb.repos.tasks.create({
      project_id: projectId,
      title: 'Base',
      created_by: 'owner',
      status: 'review',
    });
    const { followup, task } = service.create(
      projectId,
      {
        title: 'Remove the pids override',
        description: 'vibem config unset resources.limits.pids',
        when: `merged:${base.key}`,
        for: 'controller',
      },
      who,
    );
    expect(sent).toEqual([]);
    tasks.act(mdb.repos.tasks.get(base.id)!, 'done', who);
    service.start(); // the start check fires what holds
    await Promise.resolve();
    expect(mdb.repos.followups.get(followup.id)!.status).toBe('fired');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain(`Follow-up ${task.key} fired: ${base.key} is merged (done)`);
    expect(sent[0]!.text).toContain('vibem config unset resources.limits.pids');
    const after = mdb.repos.tasks.get(task.id)!;
    expect(after.status).toBe('backlog');
    expect(mdb.repos.taskNotes!.list(task.id).map((n) => n.text)).toContain(
      `Follow-up fired: ${base.key} is merged (done).`,
    );
    // Fired once: later checks change nothing.
    expect(service.check()).toEqual([]);
    expect(sent).toHaveLength(1);
  });

  it('fires from the event stream without a sweep', () => {
    const base = mdb.repos.tasks.create({
      project_id: projectId,
      title: 'Base',
      created_by: 'owner',
      status: 'review',
    });
    const { followup } = service.create(projectId, { title: 'Next', when: `merged:${base.key}` }, who);
    service.start();
    tasks.act(mdb.repos.tasks.get(base.id)!, 'done', who);
    expect(mdb.repos.followups.get(followup.id)!.status).toBe('fired');
  });
});
