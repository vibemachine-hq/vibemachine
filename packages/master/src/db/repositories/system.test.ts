import { ActivityEvent, ApiToken, McpServer, Prompt, PushSubscription, Schedule, Secret } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryDb } from '../../../test/db.js';
import type { MasterDatabase, ProjectRecord } from '../index.js';

let mdb: MasterDatabase;
let project: ProjectRecord;
beforeEach(() => {
  mdb = memoryDb();
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
});
afterEach(() => mdb.close());

describe('prompts', () => {
  it('versions every put, separates global and project scope', () => {
    const { prompts } = mdb.repos;
    const g1 = prompts.put({ project_id: null, name: 'dev', body: 'v1', author: 'owner' });
    expect(Prompt.parse(g1)).toEqual(g1);
    expect(g1).toMatchObject({ scope: 'global', project_id: null, version: 1, agent_editable: false });
    const g2 = prompts.put({
      project_id: null,
      name: 'dev',
      body: 'v2',
      author: 'controller:global',
      diff: '-v1\n+v2',
    });
    expect(g2).toMatchObject({ id: g1.id, version: 2, body: 'v2' });
    const p1 = prompts.put({
      project_id: project.id,
      name: 'dev',
      body: 'local',
      author: 'owner',
      agent_editable: true,
    });
    expect(p1).toMatchObject({ scope: 'project', version: 1, agent_editable: true });
    expect(p1.id).not.toBe(g1.id);

    expect(prompts.getByName(null, 'dev')?.body).toBe('v2');
    expect(prompts.getByName(project.id, 'dev')?.body).toBe('local');
    expect(prompts.list(null).map((p) => p.id)).toEqual([g1.id]);
    expect(prompts.list(project.id).map((p) => p.id)).toEqual([p1.id]);
    expect(prompts.versions(g1.id).map((v) => [v.version, v.body, v.author, v.diff])).toEqual([
      [2, 'v2', 'controller:global', '-v1\n+v2'],
      [1, 'v1', 'owner', ''],
    ]);
    expect(prompts.getVersion(g1.id, 1)?.body).toBe('v1');
    expect(prompts.setAgentEditable(g1.id, true)?.agent_editable).toBe(true);
    // agent_editable is kept when a later put does not mention it
    expect(prompts.put({ project_id: null, name: 'dev', body: 'v3', author: 'owner' }).agent_editable).toBe(true);

    expect(prompts.delete(g1.id)).toBe(true);
    expect(prompts.versions(g1.id)).toEqual([]);
    expect(prompts.get(g1.id)).toBeUndefined();
  });
});

describe('config', () => {
  it('stores one global JSON document', () => {
    const { config } = mdb.repos;
    expect(config.get()).toBeUndefined();
    const doc = { modes: { dev: { provider: 'claude', effort: 'medium' } }, gates: ['deploy'], n: 1.5, f: false };
    expect(config.put(doc).data).toEqual(doc);
    expect(config.get()?.data).toEqual(doc);
    config.put({ other: true });
    expect(config.get()?.data).toEqual({ other: true });
    const { n } = mdb.sqlite.prepare('SELECT count(*) AS n FROM config').get() as { n: number };
    expect(n).toBe(1);
  });
});

describe('secrets', () => {
  it('never returns the value from metadata accessors', () => {
    const { secrets } = mdb.repos;
    const s = secrets.put({ name: 'GITHUB_TOKEN', value_enc: 'enc:abc', project_ids: [project.id] });
    expect(Secret.parse(s)).toEqual(s);
    expect(s).not.toHaveProperty('value_enc');
    expect(secrets.get('GITHUB_TOKEN')).toEqual(s);
    expect(secrets.getValue('GITHUB_TOKEN')).toBe('enc:abc');
    expect(secrets.list()).toEqual([s]);
    expect(secrets.listForProject(project.id)).toHaveLength(1);
    expect(secrets.listForProject('other')).toHaveLength(0);

    const replaced = secrets.put({ name: 'GITHUB_TOKEN', value_enc: 'enc:def' });
    expect(replaced.project_ids).toEqual([project.id]);
    expect(replaced.created_at).toBe(s.created_at);
    expect(secrets.getValue('GITHUB_TOKEN')).toBe('enc:def');
    expect(secrets.setProjects('GITHUB_TOKEN', [])?.project_ids).toEqual([]);
    expect(secrets.delete('GITHUB_TOKEN')).toBe(true);
    expect(secrets.getValue('GITHUB_TOKEN')).toBeUndefined();
  });
});

describe('events', () => {
  it('appends with increasing seq and filters', () => {
    const { events } = mdb.repos;
    const e1 = events.append({
      type: 'task.done',
      project_id: project.id,
      actor: 'run:1',
      data: { key: 'AL-1', n: [1] },
    });
    const e2 = events.append({ type: 'run.failed', actor: 'system', summary: 'oops' });
    const e3 = events.append({ type: 'task.done', project_id: project.id, actor: 'owner' });
    expect(ActivityEvent.parse(e1)).toEqual(e1);
    expect(e1.data).toEqual({ key: 'AL-1', n: [1] });
    expect(e2.seq).toBeGreaterThan(e1.seq);
    expect(events.list().map((e) => e.id)).toEqual([e3.id, e2.id, e1.id]);
    expect(events.list({ order: 'asc', after_seq: e1.seq }).map((e) => e.id)).toEqual([e2.id, e3.id]);
    expect(events.list({ project_id: project.id, type: 'task.done' })).toHaveLength(2);
    expect(events.list({ since: e2.ts, limit: 1 }).map((e) => e.id)).toEqual([e3.id]);
    expect(events.get(e2.id)).toEqual(e2);
    expect(events.deleteBefore(e3.ts)).toBe(2);
    // The audit log outlives deleted projects.
    mdb.repos.projects.delete(project.id);
    expect(events.list()).toHaveLength(1);
  });
});

describe('events: indexes and prefix filters (VM-1504)', () => {
  /** Runs `fn` and returns the query plan of the last statement it ran, with that statement's parameters. */
  function planOf(fn: () => unknown): string {
    let last: { sql: string; params: unknown[] } | undefined;
    const prepare = mdb.sqlite.prepare.bind(mdb.sqlite);
    const spy = vi.spyOn(mdb.sqlite, 'prepare').mockImplementation(((source: string) => {
      const stmt = prepare(source);
      const proxy: unknown = new Proxy(stmt, {
        get(target, prop) {
          if (prop === 'all' || prop === 'get' || prop === 'run' || prop === 'iterate') {
            return (...params: unknown[]) => {
              last = { sql: source, params };
              return (target[prop] as (...a: unknown[]) => unknown)(...params);
            };
          }
          if (prop === 'raw') {
            return (...a: unknown[]) => {
              target.raw(...(a as [boolean]));
              return proxy;
            };
          }
          const value = Reflect.get(target, prop) as unknown;
          return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        },
      });
      return proxy;
    }) as typeof mdb.sqlite.prepare);
    try {
      fn();
    } finally {
      spy.mockRestore();
    }
    if (!last) throw new Error('no statement ran');
    const rows = mdb.sqlite.prepare(`EXPLAIN QUERY PLAN ${last.sql}`).all(...last.params) as { detail: string }[];
    return rows.map((r) => r.detail).join('\n');
  }

  it('the run and task activity queries use the (run_id, seq) and (task_id, seq) indexes', () => {
    const { events } = mdb.repos;
    // The run page's query: run id, type prefixes, progress updates left out, newest first.
    const runPlan = planOf(() =>
      events.list({ run_id: 'r1', types: ['job', 'run'], without_progress: true, limit: 200 }),
    );
    expect(runPlan).toMatch(/USING INDEX events_run_idx \(run_id=\?\)/);
    expect(runPlan).not.toMatch(/TEMP B-TREE/);
    const taskPlan = planOf(() => events.list({ task_id: 't1', order: 'asc' }));
    expect(taskPlan).toMatch(/USING INDEX events_task_idx \(task_id=\?\)/);
    expect(taskPlan).not.toMatch(/TEMP B-TREE/);
  });

  it('a type prefix filter alone searches the type index instead of scanning the table', () => {
    const plan = planOf(() => mdb.repos.events.list({ types: ['job'] }));
    expect(plan).toMatch(/events_type_idx \(type=\?\)/);
    expect(plan).toMatch(/events_type_idx \(type>\? AND type<\?\)/);
    expect(plan).not.toMatch(/^SCAN events$/m);
  });

  it('type and actor prefixes match exactly the old substr results, also with % and _', () => {
    const { events } = mdb.repos;
    const types = [
      'job',
      'job.updated',
      'job.x.y',
      'jobs.updated',
      'Job.updated',
      'job_updated',
      'job/x',
      'jo',
      'a%b',
      'a%b.c',
      'axb.c',
      'a_b.c',
      'aXb.c',
      'a_b',
      '%.c',
      'x.c',
    ];
    const actors = ['run:1', 'run:1:2', 'run', 'run:', 'runs:1', 'RUN:1', 'r_n:1', 'r%n:1', 'run;1', 'owner'];
    for (const [i, type] of types.entries()) events.append({ type, actor: actors[i % actors.length]! });
    const all = events.list({ order: 'asc' });
    const ids = (list: { id: string }[]) => list.map((e) => e.id);
    for (const prefix of ['job', 'a%b', 'a_b', '%', '_', 'jo', 'x']) {
      const expected = all.filter((e) => e.type === prefix || e.type.startsWith(`${prefix}.`));
      expect(ids(events.list({ types: [prefix], order: 'asc' })), prefix).toEqual(ids(expected));
    }
    expect(ids(events.list({ types: ['a%b', 'a_b'], order: 'asc' }))).toEqual(
      ids(all.filter((e) => ['a%b', 'a%b.c', 'a_b.c', 'a_b'].includes(e.type))),
    );
    for (const actor of ['run', 'run:1', 'r_n', 'r%n', 'RUN', 'owner']) {
      const expected = all.filter((e) => e.actor === actor || e.actor.startsWith(`${actor}:`));
      expect(ids(events.list({ actor, order: 'asc' })), actor).toEqual(ids(expected));
    }
  });
});

describe('push subscriptions', () => {
  it('is idempotent per endpoint', () => {
    const { pushSubscriptions } = mdb.repos;
    const s = pushSubscriptions.create({ endpoint: 'https://push.example/a', keys: { p256dh: 'p', auth: 'a' } });
    const { keys: _keys, ...shown } = s;
    expect(PushSubscription.parse(shown)).toEqual(shown);
    const again = pushSubscriptions.create({ endpoint: 'https://push.example/a', keys: { p256dh: 'p2', auth: 'a2' } });
    expect(again.id).toBe(s.id);
    expect(again.keys).toEqual({ p256dh: 'p2', auth: 'a2' });
    expect(pushSubscriptions.list()).toHaveLength(1);
    expect(pushSubscriptions.get(s.id)).toEqual(again);
    expect(pushSubscriptions.deleteByEndpoint('https://push.example/a')).toBe(true);
    expect(pushSubscriptions.delete(s.id)).toBe(false);
  });
});

describe('api tokens', () => {
  it('stores the hash for lookup but never returns it', () => {
    const { apiTokens } = mdb.repos;
    const t = apiTokens.create({ name: 'cli', hash: 'h1', scope: 'owner' });
    expect(ApiToken.parse(t)).toEqual(t);
    expect(t).not.toHaveProperty('hash');
    expect(apiTokens.findByHash('h1')).toEqual(t);
    expect(apiTokens.findByHash('nope')).toBeUndefined();
    apiTokens.create({ hash: 'h2', scope: 'run:01ARZ3NDEKTSV4RRFFQ69G5FAV', expires_at: '2026-11-25T00:00:00.000Z' });
    expect(apiTokens.list()).toHaveLength(2);
    expect(apiTokens.list({ scope: 'owner' }).map((x) => x.id)).toEqual([t.id]);
    apiTokens.touch(t.id);
    expect(apiTokens.get(t.id)?.last_used_at).not.toBeNull();
    expect(apiTokens.update(t.id, { name: 'laptop' })?.name).toBe('laptop');
    expect(() => apiTokens.create({ hash: 'h1', scope: 'owner' })).toThrow(/UNIQUE/);
    expect(apiTokens.delete(t.id)).toBe(true);
    expect(apiTokens.findByHash('h1')).toBeUndefined();
  });
});

describe('schedules', () => {
  it('CRUD for global and project schedules', () => {
    const { schedules } = mdb.repos;
    const s = schedules.create({
      project_id: project.id,
      name: 'nightly',
      cron: '0 3 * * *',
      action: { kind: 'start_run', mode: 'test' },
    });
    expect(Schedule.parse(s)).toEqual(s);
    expect(s.enabled).toBe(true);
    const g = schedules.create({ name: 'backup', cron: '0 2 * * *', action: { kind: 'event' }, enabled: false });
    expect(schedules.list().map((x) => x.name)).toEqual(['backup', 'nightly']);
    expect(schedules.list(null).map((x) => x.id)).toEqual([g.id]);
    expect(schedules.list(project.id).map((x) => x.id)).toEqual([s.id]);
    expect(
      schedules.update(s.id, {
        enabled: false,
        last_run_at: '2026-11-24T03:00:00.000Z',
        action: { kind: 'inbox', title: 'x' },
      }),
    ).toMatchObject({ enabled: false, last_run_at: '2026-11-24T03:00:00.000Z', action: { kind: 'inbox', title: 'x' } });
    expect(schedules.delete(g.id)).toBe(true);
    expect(schedules.get(g.id)).toBeUndefined();
  });
});

describe('mcp catalog', () => {
  it('upserts by name', () => {
    const { mcpCatalog } = mdb.repos;
    const c = mcpCatalog.upsert({
      name: 'context7',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@upstash/context7-mcp'],
      default_modes: ['dev'],
    });
    expect(McpServer.parse(c)).toEqual(c);
    expect(c).toMatchObject({ url: null, needs_secret: null });
    mcpCatalog.upsert({ name: 'gitea', transport: 'http', url: 'http://gitea/mcp', needs_secret: 'GITEA_TOKEN' });
    expect(mcpCatalog.upsert({ ...c, default_modes: ['dev', 'test'] }).default_modes).toEqual(['dev', 'test']);
    expect(mcpCatalog.list().map((m) => m.name)).toEqual(['context7', 'gitea']);
    expect(mcpCatalog.update('gitea', { args: ['--x'] })?.args).toEqual(['--x']);
    expect(mcpCatalog.get('gitea')?.needs_secret).toBe('GITEA_TOKEN');
    expect(mcpCatalog.delete('gitea')).toBe(true);
    expect(mcpCatalog.get('gitea')).toBeUndefined();
  });
});
