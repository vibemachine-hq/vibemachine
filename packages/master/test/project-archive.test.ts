// Project export / import (SPEC §17.16, task VM-23): a project with tasks, memory, prompts, config, skills, MCP,
// automations, environments, runbooks, schedules and transcripts goes from one master into a fresh one; counts and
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
import { remap } from '../src/projects/import.js';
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
  const git = new FakeGitProvider();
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
      depends_on: [parent.key],
    })
  ).body;
  expect(child.parent_id).toBe(parent.id);
  // Stored without the API's redaction: the export's own guard must catch it.
  src.db.repos.tasks.update(child.id, { handoff: `use ${SECRET_VALUE} to deploy` });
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
    (await call('PATCH', '/projects/sync-music/config', { modes: { dev: { effort: 'low' } } })).status,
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
  const env = await call('POST', '/projects/sync-music/environments', {
    name: 'prod',
    url: 'https://music.example',
    deploy: { kind: 'script', command: 'scripts/deploy.sh prod', timeout_minutes: 5 },
  });
  expect(env.status).toBe(201);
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
    expect(archive.secrets).toEqual([{ name: 'DEPLOY_TOKEN', used_as: ['project', 'reference'] }]);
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
      environments: 1,
      runs: 1,
      artifacts: 0,
    });
    expect(archive.counts.history).toBeGreaterThan(0);
    expect(archive.entities.runs[0]!.transcript).toHaveLength(2);

    // Dry run first: nothing created.
    const dry = await dst.call<ProjectImportResult>('POST', '/projects/import', { archive, dry_run: true });
    expect(dry.status).toBe(201);
    expect(dry.body).toMatchObject({ dry_run: true, project: null, missing_secrets: ['DEPLOY_TOKEN'] });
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
    expect(result.missing_secrets).toEqual(['DEPLOY_TOKEN']);

    // Counts match entity by entity.
    const back = (await dst.call<ProjectArchive>('GET', '/projects/sync-music/export?transcripts=1')).body;
    for (const [entity, n] of Object.entries(archive.counts)) {
      if (entity === 'history') expect(back.counts[entity]).toBeGreaterThanOrEqual(n);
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

    // Memory with the supersede link and task refs.
    const mem = dst.db.repos.memory.list(target.id);
    const rest = mem.find((m) => m.title === 'Use REST')!;
    const grpc = mem.find((m) => m.title === 'Use gRPC')!;
    expect(rest.superseded_by).toBe(grpc.id);
    expect(grpc.task_ids).toEqual([p2.id]);

    // Prompts with every version.
    const prompt = (await dst.call<{ body: string; version: number }>('GET', '/projects/sync-music/prompts/rules'))
      .body;
    expect(prompt).toMatchObject({ body: 'v2 rules\n', version: 2 });
    // Skills, MCP, environments, automations.
    expect(dst.db.repos.skills.byName(target.id, 'release-notes')?.content).toBe(
      src.db.repos.skills.byName(project.id, 'release-notes')?.content,
    );
    expect(dst.db.repos.mcpCatalog.get('music-docs')).toMatchObject({ scope: 'project', project_id: target.id });
    expect(back.entities.environments[0]).toMatchObject({ name: 'prod', url: 'https://music.example' });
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
    const archive = (await src.call<ProjectArchive>('GET', '/projects/ext/export')).body;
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
