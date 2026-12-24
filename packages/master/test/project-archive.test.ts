// Project export / import (SPEC §17.16, task VM-23): a project with tasks, memory, prompts, config, skills, MCP,
// automations, runbooks, schedules and transcripts goes from one master into a fresh one; counts and
// contents match, ids and keys are new, secret values never appear in the archive.
import type { Memory, Project, ProjectArchive, ProjectImportResult, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { configChanges, deepMerge, remap } from '../src/projects/import.js';
import { MemoryTranscriptStore } from '../src/transcripts/index.js';
import { memoryDb } from './db.js';

const SECRET_VALUE = 'xq-very-secret-deploy-value-8812';
const SKILL = `---\nname: release-notes\ndescription: Write release notes. Use when releasing.\n---\n\nBody.\n`;

interface Master {
  db: MasterDatabase;
  app: FastifyInstance;
  owner: string;
  git: FakeGitProvider;
  transcripts: MemoryTranscriptStore;
  call: <T = Record<string, unknown>>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH',
    url: string,
    payload?: object,
  ) => Promise<{ status: number; body: T; headers: Record<string, unknown> }>;
}

async function master(): Promise<Master> {
  const db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  // The built-in git (VM-1519: only its repos are provisioned anew on import).
  const git = Object.assign(new FakeGitProvider(), { name: 'builtin' });
  const transcripts = new MemoryTranscriptStore();
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    git,
    transcripts,
  });
  const call: Master['call'] = async (method, url, payload) => {
    const res = await app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${owner}` },
      ...(payload ? { payload } : {}),
    });
    return { status: res.statusCode, body: res.json(), headers: res.headers };
  };
  return { db, app, owner, git, transcripts, call };
}

let src: Master;
let dst: Master;
beforeEach(async () => {
  src = await master();
  dst = await master();
});
afterEach(async () => {
  for (const m of [src, dst]) {
    await m.app.close();
    m.db.close();
  }
});

/** A source project with an entity of every kind. */
async function seed(): Promise<{ project: Project; tasks: Task[]; memory: Memory[] }> {
  const { call } = src;
  const project = (await call<Project>('POST', '/projects', { name: 'Sync Music', key_prefix: 'SM' })).body;
  expect(project.key_prefix).toBe('SM');
  expect(
    (await call('POST', '/secrets', { name: 'DEPLOY_TOKEN', value: SECRET_VALUE, project_ids: [project.id] })).status,
  ).toBe(201);
  const m1 = (
    await call<{ id: string }>('POST', '/projects/sync-music/milestones', { title: 'M1', acceptance: ['plays'] })
  ).body;
  const parent = (
    await call<Task>('POST', '/projects/sync-music/tasks', {
      title: 'Sync engine',
      description: `Engine. The deploy token is ${SECRET_VALUE}.`,
      acceptance: ['syncs'],
      milestone_id: m1.id,
      labels: ['core'],
    })
  ).body;
  const child = (
    await call<Task>('POST', '/projects/sync-music/tasks', {
      title: 'Conflict resolution',
      parent_id: parent.key,
    })
  ).body;
  expect(child.parent_id).toBe(parent.id);
  // Stored without the API's redaction: the export's own guard must catch it.
  // The dependency too: the API refuses a wait for the own parent (VM-2305), but older projects can hold one.
  src.db.repos.tasks.update(child.id, { handoff: `use ${SECRET_VALUE} to deploy`, depends_on: [parent.id] });
  const d1 = (
    await call<Memory>('POST', '/projects/sync-music/memory', { kind: 'decision', title: 'Use REST', body: 'Simple.' })
  ).body;
  const d2 = (
    await call<Memory>('POST', '/projects/sync-music/memory', {
      kind: 'decision',
      title: 'Use gRPC',
      supersedes: d1.id,
      task_ids: [parent.key],
    })
  ).body;
  expect((await call('PUT', '/projects/sync-music/prompts/rules', { body: 'v1 rules\n' })).status).toBe(200);
  expect((await call('PUT', '/projects/sync-music/prompts/rules', { body: 'v2 rules\n' })).status).toBe(200);
  expect(
    (await call('PATCH', '/projects/sync-music/config', { models: { dev: { claude: { effort: 'low' } } } })).status,
  ).toBeLessThan(300);
  expect((await call('POST', '/skills', { project: 'sync-music', content: SKILL })).status).toBe(201);
  expect(
    (
      await call('POST', '/mcp', {
        name: 'music-docs',
        transport: 'http',
        url: 'https://docs.example.com/mcp',
        headers: { Authorization: 'Bearer {{secret:DEPLOY_TOKEN}}' },
        project: 'sync-music',
      })
    ).status,
  ).toBeLessThan(300);
  expect(
    (
      await call('POST', '/automations', {
        project: 'sync-music',
        name: 'follow up',
        when: { events: ['task.updated'], if: { 'data.to': 'done' } },
        then: { kind: 'create_task', title: 'Check {{data.task.key}}', priority: 1 },
      })
    ).status,
  ).toBe(201);
  // A finished run with a transcript.
  const run = src.db.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'test',
    effort: 'low',
    status: 'succeeded',
    task_ids: [parent.id],
  });
  // A note, a pipeline and follow-ups (VM-1541).
  src.db.repos.taskNotes.append({
    task_id: child.id,
    project_id: project.id,
    actor: 'owner',
    run_id: run.id,
    run_mode: 'dev',
    text: 'a note that must survive',
  });
  const deployWeb = src.db.repos.pipelines.create({
    project_id: project.id,
    name: 'deploy-web',
    description: 'Roll out',
    triggers: [{ type: 'manual' }, { type: 'webhook', secret: 'HOOK_KEY' }],
    rules: {},
    vars: { APP_URL: 'https://app.example.com' },
    secrets: [{ env: 'DEPLOY_KEY', secret: 'DEPLOY_TOKEN' }],
    steps: [
      {
        name: 'deploy',
        target: { ssh: { host: '192.0.2.10', user: 'deploy', key_secret: 'SSH_KEY' } },
        run: './up.sh',
      },
    ],
    rollback_steps: [],
    created_by: 'owner',
  } as never);
  src.db.repos.followups.create({
    project_id: project.id,
    task_id: child.id,
    kind: 'merged',
    ref_id: parent.id,
    env: null,
    for: 'dev',
    when: `merged:${parent.key}`,
    created_by: 'owner',
  });
  src.db.repos.followups.create({
    project_id: project.id,
    task_id: child.id,
    kind: 'deployed',
    ref_id: parent.id,
    env: 'deploy-web',
    pipeline_id: deployWeb.id,
    for: 'dev',
    when: `deployed:${parent.key}@deploy-web`,
    created_by: 'owner',
  });
  src.db.repos.followups.create({
    project_id: project.id,
    task_id: child.id,
    kind: 'answered',
    ref_id: '01M9HH2K5X92BSGVTNR4R9RYVQ',
    env: null,
    for: 'controller',
    when: 'answered:01M9HH2K5X92BSGVTNR4R9RYVQ',
    created_by: 'owner',
  });
  src.transcripts.append(run.id, [
    { seq: 1, at: '2026-12-05T10:00:00.000Z', line: 'hello', events: [{ kind: 'text', text: 'working on it' }] },
    { seq: 2, at: '2026-12-05T10:00:01.000Z', line: 'done', events: [{ kind: 'text', text: 'all done' }] },
  ]);
  return { project, tasks: [parent, child], memory: [d1, d2] };
}

describe('project export / import', () => {
  it('moves a project into a fresh master: counts and contents match, secrets stay out', async () => {
    const { project, tasks } = await seed();
    const res = await src.call<ProjectArchive>('GET', '/projects/sync-music/export?transcripts=1');
    expect(res.status).toBe(200);
    expect(String(res.headers['content-disposition'])).toContain('sync-music.vibem-project.json');
    const archive = res.body;
    const text = JSON.stringify(archive);
    // Secret values never in the archive, names only.
    expect(text).not.toContain(SECRET_VALUE);
    expect(text.toLowerCase()).toContain('[redacted]');
    expect(archive.secrets).toEqual([
      {
        name: 'DEPLOY_TOKEN',
        used_as: ['project', 'reference'],
        where: ['mcp_servers music-docs', 'pipeline deploy-web', 'run environment'],
      },
      { name: 'HOOK_KEY', used_as: ['reference'], where: ['pipeline deploy-web'] },
      { name: 'SSH_KEY', used_as: ['reference'], where: ['pipeline deploy-web'] },
    ]);
    expect(text).toContain('a note that must survive');
    expect(archive.counts).toMatchObject({
      repos: 1,
      milestones: 1,
      tasks: 2,
      memories: 2,
      prompts: 1,
      prompt_versions: 2,
      skills: 1,
      mcp_servers: 1,
      automations: 1,
      runs: 1,
      artifacts: 0,
      task_notes: 1,
      pipelines: 1,
      followups: 3,
      git_links: 0,
    });
    expect(archive.counts.history).toBeGreaterThan(0);
    expect(archive.entities.runs[0]!.transcript).toHaveLength(2);

    // Dry run first: nothing created.
    const dry = await dst.call<ProjectImportResult>('POST', '/projects/import', { archive, dry_run: true });
    expect(dry.status).toBe(201);
    expect(dry.body).toMatchObject({
      dry_run: true,
      project: null,
      missing_secrets: ['DEPLOY_TOKEN', 'HOOK_KEY', 'SSH_KEY'],
    });
    expect(dry.body.missing_secret_uses).toEqual(archive.secrets);
    // The answered follow-up waits for an inbox item of the source: not imported.
    expect(dry.body.counts).toMatchObject({ task_notes: 1, pipelines: 1, followups: 2 });
    expect(dst.db.repos.projects.list().filter((p) => !p.internal)).toHaveLength(0);

    const imp = await dst.call<ProjectImportResult>('POST', '/projects/import', { archive });
    expect(imp.status).toBe(201);
    const result = imp.body;
    const target = result.project!;
    expect(target).toMatchObject({ slug: 'sync-music', key_prefix: 'SM', name: 'Sync Music', status: 'paused' });
    expect(target.id).not.toBe(project.id);
    expect(target.config_overrides).toEqual(src.db.repos.projects.get(project.id)!.config_overrides);
    expect(Object.keys(target.config_overrides)).not.toHaveLength(0);
    expect(result.repos).toEqual([
      expect.objectContaining({ name: 'workspace', role: 'workspace', action: 'provisioned' }),
    ]);
    // The workspace was provisioned on the target's provider (and seeded).
    expect(result.repos[0]!.remote).toBeTruthy();
    expect(result.missing_secrets).toEqual(['DEPLOY_TOKEN', 'HOOK_KEY', 'SSH_KEY']);

    // Counts match entity by entity.
    const back = (await dst.call<ProjectArchive>('GET', '/projects/sync-music/export?transcripts=1')).body;
    for (const [entity, n] of Object.entries(archive.counts)) {
      if (entity === 'history') expect(back.counts[entity]).toBeGreaterThanOrEqual(n);
      else if (entity === 'followups') expect(back.counts[entity]).toBe(2);
      else expect(back.counts[entity], entity).toBe(n);
    }

    // Contents match: tasks with keys, links, statuses and text.
    const dstTasks = (await dst.call<{ items: Task[] }>('GET', '/projects/sync-music/tasks')).body.items;
    const byKey = new Map(dstTasks.map((t) => [t.key, t]));
    const [srcParent, srcChild] = [src.db.repos.tasks.get(tasks[0]!.id)!, src.db.repos.tasks.get(tasks[1]!.id)!];
    const p2 = byKey.get(srcParent.key)!;
    const c2 = byKey.get(srcChild.key)!;
    expect(p2.id).not.toBe(srcParent.id);
    expect(p2).toMatchObject({
      title: srcParent.title,
      acceptance: srcParent.acceptance,
      labels: srcParent.labels,
      status: srcParent.status,
      created_at: srcParent.created_at,
    });
    expect(p2.description).toBe(srcParent.description);
    expect(p2.description).not.toContain(SECRET_VALUE);
    expect(c2.parent_id).toBe(p2.id);
    expect(c2.depends_on).toEqual([p2.id]);
    const ms = dst.db.repos.milestones.list(target.id);
    expect(ms).toHaveLength(1);
    expect(p2.milestone_id).toBe(ms[0]!.id);

    // The note on its task (VM-1541), signed as before; the run it came from is imported too.
    const runs0 = dst.db.repos.runs.list({ project_id: target.id });
    expect(dst.db.repos.taskNotes.list(c2.id)).toEqual([
      expect.objectContaining({ text: 'a note that must survive', actor: 'owner', run_id: runs0[0]!.id }),
    ]);
    // The pipeline, disabled until the owner turns it on, with its secret names.
    const pipes = (
      await dst.call<{ items: { name: string; enabled: boolean; secrets: unknown }[] }>(
        'GET',
        '/pipelines?project=sync-music',
      )
    ).body.items;
    expect(pipes).toEqual([
      expect.objectContaining({
        name: 'deploy-web',
        enabled: false,
        secrets: [{ env: 'DEPLOY_KEY', secret: 'DEPLOY_TOKEN' }],
      }),
    ]);
    expect(result.notes.join('\n')).toContain('deploy-web arrive disabled');
    // The merged follow-up waits for the new parent key.
    expect(dst.db.repos.followups.list({ project_id: target.id })).toEqual([
      expect.objectContaining({
        task_id: c2.id,
        kind: 'merged',
        ref_id: p2.id,
        when: `merged:${p2.key}`,
        status: 'waiting',
      }),
      // On the pipeline created here (VM-2376).
      expect.objectContaining({
        when: `deployed:${p2.key}@deploy-web`,
        pipeline_id: dst.db.repos.pipelines.getByName(target.id, 'deploy-web')!.id,
      }),
    ]);
    expect(result.notes.join('\n')).toContain('1 follow-up(s) dropped');

    // Memory with the supersede link and task refs.
    const mem = dst.db.repos.memory.list(target.id);
    const rest = mem.find((m) => m.title === 'Use REST')!;
    const grpc = mem.find((m) => m.title === 'Use gRPC')!;
    expect(rest.superseded_by).toBe(grpc.id);
    const restBefore = src.db.repos.memory.list(project.id).find((m) => m.title === 'Use REST')!;
    expect(restBefore.superseded_at).not.toBeNull();
    expect(rest.superseded_at).toBe(restBefore.superseded_at);
    expect(grpc.task_ids).toEqual([p2.id]);

    // Prompts with every version.
    const prompt = (await dst.call<{ body: string; version: number }>('GET', '/projects/sync-music/prompts/rules'))
      .body;
    expect(prompt).toMatchObject({ body: 'v2 rules\n', version: 2 });
    // Skills, MCP, automations.
    expect(dst.db.repos.skills.byName(target.id, 'release-notes')?.content).toBe(
      src.db.repos.skills.byName(project.id, 'release-notes')?.content,
    );
    expect(dst.db.repos.mcpCatalog.get('music-docs')).toMatchObject({ scope: 'project', project_id: target.id });
    expect(back.entities.automations[0]).toMatchObject({ name: 'follow up', project_id: target.id });

    // The run and its transcript, findable by search.
    const runs = dst.db.repos.runs.list({ project_id: target.id });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: 'succeeded', node_id: null, task_ids: [p2.id] });
    expect(dst.transcripts.read(runs[0]!.id, 0, 10).map((e) => e.line)).toEqual(['hello', 'done']);

    // New tasks continue after the archived numbers.
    const next = (await dst.call<Task>('POST', '/projects/sync-music/tasks', { title: 'next' })).body;
    expect(next.key).toBe('SM-3');
  });

  it('imports twice into the same master with new ids, a new key prefix and a unique slug', async () => {
    await seed();
    const archive = (await src.call<ProjectArchive>('GET', '/projects/sync-music/export')).body;
    expect(archive.entities.runs).toEqual([]);
    const again = await src.call<ProjectImportResult>('POST', '/projects/import', { archive, name: 'Sync Music copy' });
    expect(again.status).toBe(201);
    const copy = again.body.project!;
    expect(copy.slug).toBe('sync-music-copy');
    expect(copy.key_prefix).not.toBe('SM');
    const keys = src.db.repos.tasks.list(copy.id).map((t) => t.key);
    expect(keys.sort()).toEqual([`${copy.key_prefix}-1`, `${copy.key_prefix}-2`]);
    // The project MCP server name is taken on this master.
    expect(again.body.counts.mcp_servers).toBe(0);
    expect(again.body.notes.join('\n')).toContain('MCP server music-docs exists');
    // The original is untouched.
    expect(src.db.repos.tasks.list(archive.source.project_id)).toHaveLength(2);
  });

  it('keeps external remotes, takes given remotes and refuses broken archives', async () => {
    const created = await src.call<Project>('POST', '/projects', {
      name: 'Ext',
      repos: [
        { name: 'lib', role: 'reference', remote: 'https://code.example.com/lib.git' },
        { name: 'app', role: 'code' },
      ],
    });
    expect(created.status).toBe(201);
    // Links of the external repo travel (the intake would take its issues again), the provisioned repo's do not.
    const ext = created.body;
    const repoId = (n: string) => src.db.repos.repos.getByName(ext.id, n)!.id;
    const linkTask = (await src.call<Task>('POST', '/projects/ext/tasks', { title: 'From issue 7' })).body;
    src.db.repos.gitLinks.create({
      project_id: ext.id,
      repo_id: repoId('lib'),
      kind: 'issue',
      number: 7,
      url: 'https://code.example.com/lib/issues/7',
      title: 'Crash',
      task_ids: [linkTask.id],
      intake: 'task',
    });
    src.db.repos.gitLinks.create({
      project_id: ext.id,
      repo_id: repoId('workspace'),
      kind: 'pull_request',
      number: 3,
      url: 'https://git.example.com/ext/workspace/pulls/3',
      title: 'PR',
    });
    const archive = (await src.call<ProjectArchive>('GET', '/projects/ext/export')).body;
    expect(archive.counts.git_links).toBe(2);
    const imported = await dst.call<ProjectImportResult>('POST', '/projects/import', { archive });
    expect(imported.status).toBe(201);
    expect(imported.body.counts.git_links).toBe(1);
    expect(imported.body.notes.join('\n')).toContain('1 pull request/issue link(s) dropped');
    const newProject = imported.body.project!;
    const newLib = dst.db.repos.repos.getByName(newProject.id, 'lib')!;
    const newTask = dst.db.repos.tasks.list(newProject.id)[0]!;
    expect(dst.db.repos.gitLinks.find(newLib.id, 'issue', 7)).toMatchObject({
      project_id: newProject.id,
      task_ids: [newTask.id],
      intake: 'task',
    });
    dst.db.repos.projects.delete(newProject.id);
    const res = await dst.call<ProjectImportResult>('POST', '/projects/import', {
      archive,
      dry_run: true,
      remotes: { app: 'https://code.example.com/app.git' },
    });
    expect(res.status).toBe(201);
    const actions = Object.fromEntries(res.body.repos.map((r) => [r.name, [r.action, r.remote]]));
    expect(actions).toEqual({
      workspace: ['provisioned', null],
      lib: ['kept', 'https://code.example.com/lib.git'],
      app: ['remote', 'https://code.example.com/app.git'],
    });
    expect(
      (await dst.call('POST', '/projects/import', { archive, remotes: { nope: 'https://x.example/y.git' } })).status,
    ).toBe(400);
    const broken = structuredClone(archive);
    broken.entities.tasks = [{ title: 'no key' }];
    expect((await dst.call('POST', '/projects/import', { archive: broken })).status).toBe(400);
    expect((await dst.call('POST', '/projects/import', { archive: { ...archive, format: 'zip' } })).status).toBe(400);
    expect(dst.db.repos.projects.list().filter((p) => !p.internal)).toHaveLength(0);
  });

  it('is owner only', async () => {
    await seed();
    const tokens = new TokenService({ repos: src.db.repos });
    const project = src.db.repos.projects.getBySlug('sync-music')!;
    const ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    const res = await src.app.inject({
      method: 'GET',
      url: '/api/v1/projects/sync-music/export',
      headers: { authorization: `Bearer ${ctl}` },
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('selective export and import into a project (VM-1487)', () => {
  /** An existing project on the target with its own config, a task and a memory entry. */
  async function target(): Promise<Project> {
    const p = (await dst.call<Project>('POST', '/projects', { name: 'Target', key_prefix: 'TG' })).body;
    expect(
      (
        await dst.call('PATCH', '/projects/target/config', {
          models: { dev: { claude: { effort: 'high' } }, test: { claude: { effort: 'low' } } },
        })
      ).status,
    ).toBeLessThan(300);
    expect((await dst.call('PUT', '/projects/target/prompts/rules', { body: 'target rules\n' })).status).toBe(200);
    await dst.call('POST', '/projects/target/tasks', { title: 'Sync engine' });
    return dst.db.repos.projects.get(p.id)!;
  }

  it('a settings-only archive changes only the settings of an existing project; merge or replace', async () => {
    await seed();
    const res = await src.call<ProjectArchive>('GET', '/projects/sync-music/export?only=settings');
    expect(res.status).toBe(200);
    const archive = res.body;
    expect(archive.parts).toEqual(['settings']);
    expect(archive.entities.tasks).toEqual([]);
    expect(archive.entities.memories).toEqual([]);
    expect(archive.entities.prompts).toEqual([]);
    expect(archive.entities.history.every((h) => h.entity_id === archive.source.project_id)).toBe(true);
    expect(archive.project.config_overrides).toEqual({ models: { dev: { claude: { effort: 'low' } } } });

    const before = await target();
    const tasksBefore = dst.db.repos.tasks.list(before.id).length;
    const dry = await dst.call<ProjectImportResult>('POST', '/projects/import', {
      archive,
      into: 'target',
      dry_run: true,
    });
    expect(dry.status).toBe(201);
    expect(dry.body.parts).toEqual(['settings']);
    expect(dry.body.changes?.config).toEqual(['models.dev.claude.effort: "high" → "low"']);
    expect(dst.db.repos.projects.get(before.id)!.config_overrides).toEqual(before.config_overrides);

    const done = await dst.call<ProjectImportResult>('POST', '/projects/import', { archive, into: 'target' });
    expect(done.status).toBe(201);
    expect(done.body.project?.id).toBe(before.id);
    const after = dst.db.repos.projects.get(before.id)!;
    expect(after.config_overrides).toEqual({
      models: { dev: { claude: { effort: 'low' } }, test: { claude: { effort: 'low' } } },
    });
    expect(after).toMatchObject({ name: 'Target', key_prefix: 'TG', status: before.status });
    expect(dst.db.repos.tasks.list(before.id)).toHaveLength(tasksBefore);
    expect((await dst.call<{ body: string }>('GET', '/projects/target/prompts/rules')).body.body).toBe(
      'target rules\n',
    );
    expect(dst.db.repos.repos.list(before.id).map((r) => r.name)).toEqual(['workspace']);

    const replaced = await dst.call<ProjectImportResult>('POST', '/projects/import', {
      archive,
      into: 'target',
      settings: 'replace',
    });
    expect(replaced.body.changes?.config).toEqual(['models.test.claude.effort: "low" → (unset)']);
    expect(dst.db.repos.projects.get(before.id)!.config_overrides).toEqual({
      models: { dev: { claude: { effort: 'low' } } },
    });
  });

  it('tasks only: milestones they use come along, titles already there are skipped, dependencies point at them', async () => {
    const { tasks } = await seed();
    src.db.repos.tasks.create({ project_id: tasks[0]!.project_id, title: 'Shipped', status: 'done' } as never);
    const all = (await src.call<ProjectArchive>('GET', '/projects/sync-music/export?only=tasks')).body;
    expect(all.parts).toEqual(['tasks']);
    expect(all.entities.tasks).toHaveLength(3);
    expect(all.entities.milestones).toHaveLength(1);
    expect(all.entities.memories).toEqual([]);
    expect(all.project.config_overrides).toEqual({});
    const open = (await src.call<ProjectArchive>('GET', '/projects/sync-music/export?only=tasks&open_tasks=1')).body;
    expect(open.options.open_tasks).toBe(true);
    expect(open.entities.tasks.map((r) => r.title).sort()).toEqual(['Conflict resolution', 'Sync engine']);

    const proj = await target();
    const existing = dst.db.repos.tasks.list(proj.id).find((x) => x.title === 'Sync engine')!;
    const dry = await dst.call<ProjectImportResult>('POST', '/projects/import', {
      archive: open,
      into: 'target',
      dry_run: true,
    });
    expect(dry.body.changes).toMatchObject({ config: [], skipped: { tasks: 1 } });
    expect(dry.body.counts).toMatchObject({ tasks: 1, milestones: 1 });
    const done = await dst.call<ProjectImportResult>('POST', '/projects/import', { archive: open, into: 'target' });
    expect(done.status).toBe(201);
    const list = dst.db.repos.tasks.list(proj.id);
    expect(list).toHaveLength(2);
    const child = list.find((x) => x.title === 'Conflict resolution')!;
    expect(child.key).toBe('TG-2');
    expect(child.parent_id).toBe(existing.id);
    expect(child.depends_on).toEqual([existing.id]);
    // The milestone came along for its task... which was skipped: it is still there for the next ones.
    expect(dst.db.repos.milestones.list(proj.id)).toHaveLength(1);
    expect(dst.db.repos.projects.get(proj.id)!.config_overrides).toEqual(proj.config_overrides);
    // Importing again adds nothing.
    const again = await dst.call<ProjectImportResult>('POST', '/projects/import', { archive: open, into: 'target' });
    expect(again.body.changes?.skipped).toMatchObject({ tasks: 2, milestones: 1 });
    expect(dst.db.repos.tasks.list(proj.id)).toHaveLength(2);
    // A tasks-only archive also makes a new project.
    const fresh = await dst.call<ProjectImportResult>('POST', '/projects/import', { archive: all, name: 'Only tasks' });
    expect(fresh.status).toBe(201);
    expect(dst.db.repos.tasks.list(fresh.body.project!.id)).toHaveLength(3);
  });

  it('refuses unknown parts, an empty choice and new-project options with into', async () => {
    await seed();
    expect((await src.call('GET', '/projects/sync-music/export?only=nope')).status).toBe(400);
    expect((await src.call('GET', '/projects/sync-music/export?only=tasks&skip=tasks')).status).toBe(400);
    const archive = (await src.call<ProjectArchive>('GET', '/projects/sync-music/export?skip=history')).body;
    expect(archive.parts).not.toContain('history');
    expect(archive.entities.history).toEqual([]);
    await target();
    expect((await dst.call('POST', '/projects/import', { archive, into: 'target', name: 'X' })).status).toBe(400);
    expect((await dst.call('POST', '/projects/import', { archive, into: 'nope' })).status).toBe(404);
  });
});

describe('remap', () => {
  it('replaces exact string values in nested JSON, nothing else', () => {
    const ids = new Map([
      ['A', 'B'],
      ['SM-1', 'XY-1'],
    ]);
    expect(remap({ a: 'A', list: ['A', 'AA', 'SM-1'], n: 1, nested: { k: 'SM-1 text' } }, ids)).toEqual({
      a: 'B',
      list: ['B', 'AA', 'XY-1'],
      n: 1,
      nested: { k: 'SM-1 text' },
    });
  });
});

describe('config merge and its preview (VM-1487)', () => {
  it('merges objects key by key, replaces values and arrays; lists leaf changes', () => {
    const before = { modes: { dev: { effort: 'high' } }, labels: ['a'] };
    const merged = deepMerge(before, { modes: { dev: { model: 'm' } }, labels: ['b'], workflow: { max_dev_runs: 3 } });
    expect(merged).toEqual({
      modes: { dev: { effort: 'high', model: 'm' } },
      labels: ['b'],
      workflow: { max_dev_runs: 3 },
    });
    expect(configChanges(before, merged)).toEqual([
      'labels: ["a"] → ["b"]',
      'modes.dev.model: (unset) → "m"',
      'workflow.max_dev_runs: (unset) → 3',
    ]);
    expect(configChanges(before, before)).toEqual([]);
  });
});
