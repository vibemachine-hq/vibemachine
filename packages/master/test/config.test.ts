// Config API (task 17, SPEC §5): global and project layers, merge patch, validation with paths, effective +
// explain, If-Match, audit events, history, retention in the gc job.
import {
  DEFAULT_CONFIG,
  CALL_CONTEXT_HEADER,
  encodeCallContext,
  type ConfigDocument,
  type HistoryEntry,
  type JobAccepted,
  type Job,
  type Project,
} from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let ctl: string;
let globalCtl: string;
let runSecret: string;
let project: Project;

beforeEach(async () => {
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'sync-music', name: 'Sync Music' });
  ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
  globalCtl = tokens.create({ scope: 'controller:global' }).secret;
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  runSecret = tokens.create({ scope: `run:${run.id}` }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
    // The app clock (gc retention) runs ahead of the database clock (2026-11-24, memoryDb).
    now: () => Date.parse('2027-01-01T00:00:00.000Z'),
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function call<T = ConfigDocument>(
  method: 'GET' | 'PATCH' | 'POST',
  url: string,
  payload?: object,
  bearer = owner,
  headers: Record<string, string> = {},
) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}`, ...headers },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T, headers: res.headers };
}
type ErrorBody = { error: { code: string; details: { path: string; message: string }[] } };

describe('global config', () => {
  it('starts empty; ?effective=1 is the defaults, ?explain=1 says where each leaf comes from', async () => {
    const plain = await call('GET', '/config');
    expect(plain.body).toEqual({ layer: 'global', project_id: null, data: {}, version: 0, updated_at: null });
    const eff = await call('GET', '/config?effective=1');
    expect(eff.body.effective).toEqual(DEFAULT_CONFIG);
    expect(eff.body.explain).toBeUndefined();
    const explained = await call('GET', '/config?explain=1');
    expect(explained.body.explain?.find((e) => e.path === 'models.dev.claude.effort')).toMatchObject({
      source: 'default',
      overridden: [],
    });
  });

  it('PATCH accepts the JSON Merge Patch media type (RFC 7396, task 473)', async () => {
    const merge = await call('PATCH', '/config', { schedule: { quiet_hours: '22:00-07:00' } }, owner, {
      'content-type': 'application/merge-patch+json',
    });
    expect(merge.status, JSON.stringify(merge.body)).toBe(200);
    expect(merge.body).toMatchObject({ data: { schedule: { quiet_hours: '22:00-07:00' } } });
  });

  it('PATCH merges, validates, versions, records history and announces the changed paths', async () => {
    const res = await call(
      'PATCH',
      '/config',
      { models: { dev: { claude: { effort: 'high' } } }, gates: ['push'] },
      owner,
      {
        'if-match': '"0"',
        [CALL_CONTEXT_HEADER]: encodeCallContext({ why: 'Use high effort for this difficult work.' })!,
      },
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      data: { models: { dev: { claude: { effort: 'high' } } }, gates: ['push'] },
      version: 1,
    });
    expect(res.headers.etag).toBe('"1"');
    const second = await call('PATCH', '/config', { models: { test: { claude: { model: 'cheap' } } } });
    expect(second.body.data).toEqual({
      models: { dev: { claude: { effort: 'high' } }, test: { claude: { model: 'cheap' } } },
      gates: ['push'],
    });
    const explained = await call('GET', '/config?explain=1');
    expect(explained.body.explain?.find((e) => e.path === 'models.dev.claude.effort')).toMatchObject({
      value: 'high',
      source: 'global',
      overridden: [{ source: 'default', value: DEFAULT_CONFIG.models.dev.claude.effort }],
    });
    const events = mdb.repos.events.list({ types: ['config.changed'], limit: 10 }).reverse();
    expect(events.map((e) => (e.data as { paths: string[] }).paths)).toEqual([
      ['models.dev.claude.effort', 'gates'],
      ['models.test.claude.model'],
    ]);
    expect(events[0]?.actor).toBe('owner');
    const history = await call<{ items: HistoryEntry[] }>('GET', '/history?entity=config&id=global');
    expect(history.body.items.map((h) => h.version)).toEqual([2, 1]);
    expect(history.body.items[1]?.reason).toBe('Use high effort for this difficult work.');
  });

  it('null removes a key (back to the default) and empty objects are pruned; a no-op changes nothing', async () => {
    await call('PATCH', '/config', { models: { dev: { claude: { effort: 'high' } } }, budget: { daily_usd: 5 } });
    const res = await call('PATCH', '/config', { models: { dev: { claude: { effort: null } } } });
    expect(res.body.data).toEqual({ budget: { daily_usd: 5 } });
    expect(res.body.version).toBe(2);
    const noop = await call('PATCH', '/config', { budget: { daily_usd: 5 } });
    expect(noop.body.version).toBe(2);
    // Label maps keep an explicit empty override.
    const labels = await call('PATCH', '/config', { placement: { dev: { require: {} } } });
    expect(labels.body.data).toMatchObject({ placement: { dev: { require: {} } } });
  });

  it('rejects unknown keys and bad values with dotted paths; a stale If-Match → 409', async () => {
    const typo = await call<ErrorBody>('PATCH', '/config', { modes: { dev: { efort: 'high' } } });
    expect(typo.status).toBe(400);
    expect(typo.body.error.details).toEqual([{ path: 'body.modes.dev.efort', message: 'unknown key' }]);
    const bad = await call<ErrorBody>('PATCH', '/config', { resources: { limits: { memory_mb: 10 } } });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details[0]?.path).toBe('body.resources.limits.memory_mb');
    // The pre-task-212 key still works and is reported at its new place.
    const legacy = await call<ErrorBody>('PATCH', '/config', { resources: { mem_limit_mb: 10 } });
    expect(legacy.body.error.details[0]?.path).toBe('body.resources.limits.memory_mb');
    await call('PATCH', '/config', { gates: ['a'] });
    const stale = await call<ErrorBody>('PATCH', '/config', { gates: ['b'] }, owner, { 'if-match': '"0"' });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('version_conflict');
    expect((await call('GET', '/config')).body.data).toEqual({ gates: ['a'] });
  });

  it('a per-mode group takes a default plus exceptions; stored as written, effective flat (VM-1664)', async () => {
    const res = await call('PATCH', '/config', { run_as: { default: 'root', merge: 'user' } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toEqual({ run_as: { default: 'root', merge: 'user' } });
    const eff = await call('GET', '/config?effective=1');
    expect((eff.body.effective as { run_as: unknown }).run_as).toEqual({
      dev: 'root',
      test: 'root',
      merge: 'user',
    });
    // ?form=flat (VM-1683, for one release): the stored layer with its defaults expanded.
    const flat = await call('GET', '/config?form=flat');
    expect(flat.body.data).toEqual({
      run_as: { dev: 'root', test: 'root', merge: 'user' },
    });
    expect((await call('GET', '/config')).body.data).toEqual({ run_as: { default: 'root', merge: 'user' } });
    expect((await call('GET', '/projects/sync-music/config?form=flat', undefined, owner)).status).toBe(200);
    // A bad default is named through the modes it fills.
    const bad = await call<ErrorBody>('PATCH', '/config', { runtime: { default: 'vm' } });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details.map((d) => d.path)).toContain('body.runtime.dev');
  });

  it('owner and global controllers only', async () => {
    expect((await call('GET', '/config', undefined, globalCtl)).status).toBe(200);
    expect((await call('PATCH', '/config', { stall: { limit: 4 } }, globalCtl)).status).toBe(200);
    expect((await call('GET', '/config', undefined, ctl)).status).toBe(403);
    expect((await call('PATCH', '/config', { gates: [] }, runSecret)).status).toBe(403);
  });
});

describe('project config', () => {
  it('layers defaults → global → project with provenance', async () => {
    await call('PATCH', '/config', { models: { dev: { claude: { effort: 'high', model: 'big' } } } });
    const res = await call(
      'PATCH',
      '/projects/sync-music/config',
      { models: { dev: { claude: { effort: 'low' } } } },
      ctl,
      {
        [CALL_CONTEXT_HEADER]: encodeCallContext({ why: 'Use the project-specific run policy.' })!,
      },
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      layer: 'project',
      project_id: project.id,
      data: { models: { dev: { claude: { effort: 'low' } } } },
    });
    const view = await call('GET', '/projects/sync-music/config?explain=1', undefined, ctl);
    const leaf = (p: string) => view.body.explain?.find((e) => e.path === p);
    expect(leaf('models.dev.claude.effort')).toMatchObject({
      value: 'low',
      source: 'project',
      overridden: [
        { source: 'default', value: DEFAULT_CONFIG.models.dev.claude.effort },
        { source: 'global', value: 'high' },
      ],
    });
    expect(leaf('models.dev.claude.model')).toMatchObject({ value: 'big', source: 'global' });
    expect((view.body.effective as { models: { dev: { claude: { effort: string } } } }).models.dev.claude.effort).toBe(
      'low',
    );
    const ev = mdb.repos.events.list({ types: ['config.changed'], limit: 1 })[0];
    expect(ev).toMatchObject({ project_id: project.id, actor: `controller:${project.id}` });
    const history = await call<{ items: HistoryEntry[] }>(
      'GET',
      `/history?entity=project&id=${project.id}`,
      undefined,
      ctl,
    );
    expect(history.body.items[0]?.reason).toBe('Use the project-specific run policy.');
  });

  it('If-Match uses the project version; runs read but cannot write; invalid overrides → 400', async () => {
    const before = (await call<Project>('GET', '/projects/sync-music')).body.version;
    const stale = await call('PATCH', '/projects/sync-music/config', { gates: [] }, owner, {
      'if-match': `"${before + 1}"`,
    });
    expect(stale.status).toBe(409);
    const ok = await call(
      'PATCH',
      '/projects/sync-music/config',
      { guards: { run: { dev: { tasks_created: 5 } } } },
      owner,
      {
        'if-match': `"${before}"`,
      },
    );
    expect(ok.body.version).toBe(before + 1);
    expect((await call('GET', '/projects/sync-music/config?effective=1', undefined, runSecret)).status).toBe(200);
    expect((await call('PATCH', '/projects/sync-music/config', { gates: [] }, runSecret)).status).toBe(403);
    const bad = await call<ErrorBody>('PATCH', '/projects/sync-music/config', {
      guards: { run: { dev: { tasks_created: 0 } } },
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details[0]?.path).toBe('body.guards.run.dev.tasks_created');
  });
});

describe('whole-master keys in a project (VM-2840)', () => {
  const url = '/projects/sync-music/config';

  it('refused with the reason and the paths, nothing of the patch is saved; a project key is saved', async () => {
    const res = await call<{ error: { code: string; message: string; details: { path: string }[] } }>('PATCH', url, {
      db_health: { wal_mb: 64 },
      tools: { policy: { claude: 'auto' } },
      context: { repo_map_tokens: 4000 },
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_failed');
    expect(res.body.error.message).toContain('works only for the whole master');
    expect(res.body.error.details.map((d) => d.path).sort()).toEqual([
      'body.db_health.wal_mb',
      'body.tools.policy.claude',
    ]);
    expect(mdb.repos.projects.get(project.id)!.config_overrides).toEqual({});
    expect((await call('PATCH', url, { context: { repo_map_tokens: 4000 } })).status).toBe(200);
    expect((await call('PATCH', '/config', { db_health: { wal_mb: 64 } })).status).toBe(200);
  });

  it('a value stored before stays through other changes, cannot be changed, and can be removed', async () => {
    mdb.repos.projects.update(project.id, { config_overrides: { git: { poll_minutes: 9 } } });
    const other = await call('PATCH', url, { preview: { ports: [4321] } });
    expect(other.status).toBe(200);
    expect(other.body.data).toEqual({ git: { poll_minutes: 9 }, preview: { ports: [4321] } });
    expect((await call('PATCH', url, { git: { poll_minutes: 10 } })).status).toBe(400);
    const gone = await call('PATCH', url, { git: { poll_minutes: null } });
    expect(gone.status).toBe(200);
    expect(gone.body.data).toEqual({ preview: { ports: [4321] } });
  });

  it('the internal project holds the keys of the Controller', async () => {
    const own = mdb.repos.projects.create({ slug: 'internal-ctl', name: 'Controller', internal: true });
    const res = await call('PATCH', `/projects/${own.id}/config`, {
      context_limits: { global_controller: { warn: 200000 } },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });
});

describe('history retention (gc job)', () => {
  it('purges task history older than history.retention_days.task but the current version (VM-1289)', async () => {
    const t = (await call<{ key: string }>('POST', '/projects/sync-music/tasks', { title: 'old' })).body;
    await call('PATCH', `/tasks/${t.key}`, { title: 'older' });
    expect((await call<{ items: unknown[] }>('GET', `/history?entity=task&id=${t.key}`)).body.items).toHaveLength(2);
    // The record is stamped by the database clock (2026-11-24); the gc job runs with the app clock (2027-01-01).
    await call('PATCH', '/config', { history: { retention_days: { task: 1 } } });
    const gc = await call<JobAccepted>('POST', '/system/gc', {});
    await app.jobs?.drain();
    const job = (await call<Job>('GET', `/jobs/${gc.body.job_id}`)).body;
    expect(job.status).toBe('succeeded');
    expect(job.result).toMatchObject({ history_purged: { task: 1 } });
    // The newest record is the current version: revert and undo-by-actor of the next write need it.
    const left = (await call<{ items: { version: number }[] }>('GET', `/history?entity=task&id=${t.key}`)).body.items;
    expect(left.map((r) => r.version)).toEqual([2]);
  });
});
