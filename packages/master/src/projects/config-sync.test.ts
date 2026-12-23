/* eslint-disable @typescript-eslint/no-explicit-any -- the YAML documents are edited loosely in assertions */
// Config as code (SPEC §17.25, task VM-24): a project with config_sync on keeps `.vibemachine/project.yaml` in its
// workspace repo in step with the DB — an edit pushed to the file is applied as a new version with an audit event,
// a change made through the API is committed to the repo, edits on both sides open an inbox conflict item, and
// owner-only parts, invalid files and secret values never get through on their own.
import { CONFIG_SYNC_PATH, type ConfigSyncStatus, type InboxItem, type Project, type ProjectYaml } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { FakeGitProvider } from '../git/index.js';
import { memoryDb } from '../../test/db.js';
import { canonical, mergePatchBetween, parseProjectYaml, renderProjectYaml } from './config-sync.js';

const SECRET_VALUE = 'zz-config-sync-secret-value-4417';

let db: MasterDatabase;
let app: FastifyInstance;
let git: FakeGitProvider;
let owner: string;
let controller: string;
let project: Project;
let repo: string;

type Res<T> = { status: number; body: T };
async function call<T = Record<string, unknown>>(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: object,
  token = owner,
): Promise<Res<T>> {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() };
}

const sync = () => call<ConfigSyncStatus>('POST', '/projects/shop/config-sync');
const file = () => git.files.get(repo)?.get(CONFIG_SYNC_PATH);
const fileDoc = () => YAML.parse(file()!) as ProjectYaml;
/** Edits the file "in git" (a push to the merge branch). */
const push = (edit: (doc: ProjectYaml) => void) => {
  const doc = fileDoc();
  edit(doc);
  git.files.get(repo)!.set(CONFIG_SYNC_PATH, renderProjectYaml(doc));
};
const config = async () =>
  (await call<{ data: Record<string, unknown> }>('GET', '/projects/shop/config')).body.data as Record<string, any>;
const openItems = () => db.repos.inbox.list({ status: 'open' }).filter((i) => i.project_id === project.id);
const answer = (item: InboxItem, option: string, token = owner) =>
  call('POST', `/inbox/${item.id}/answer`, { option }, token);
/** Waits for the bus-triggered work of an answer (serialised per project). */
const settle = async () => {
  for (let i = 0; i < 50; i++) await new Promise((r) => setTimeout(r, 10));
};

beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  git = new FakeGitProvider();
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    git,
  });
  const created = await call<Project>('POST', '/projects', { name: 'Shop', key_prefix: 'SH' });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  project = created.body;
  controller = tokens.create({ scope: `controller:${project.id}` }).secret;
  const ws = db.repos.repos.list(project.id).find((r) => r.role === 'workspace')!;
  repo = ws.remote
    .split('/')
    .at(-1)!
    .replace(/\.git$/, '');
  expect(
    (
      await call('POST', '/automations', {
        project: 'shop',
        name: 'follow up',
        when: { events: ['task.updated'], if: { 'data.to': 'done' } },
        then: { kind: 'create_task', title: 'Check {{data.task.key}}', priority: 1 },
      })
    ).status,
  ).toBe(201);
  expect(
    (await call('PATCH', '/projects/shop/config', { prompt_builder: { dev: { verification: 'minimal' } } })).status,
  ).toBe(200);
});

afterEach(async () => {
  await app.close();
  db.close();
});

async function enable(extra: Record<string, unknown> = {}): Promise<ConfigSyncStatus> {
  expect((await call('PATCH', '/projects/shop/config', { config_sync: { enabled: true, ...extra } })).status).toBe(200);
  const res = await sync();
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}

describe('config as code', () => {
  it('is off by default and does nothing', async () => {
    const res = await sync();
    expect(res.body).toMatchObject({ enabled: false, status: 'off', path: CONFIG_SYNC_PATH, repo: 'workspace' });
    expect(file()).toBeUndefined();
  });

  it('writes the file on the first sync: config, automations; no config_sync, no secrets', async () => {
    const status = await enable();
    expect(status).toMatchObject({ enabled: true, status: 'ok', action: 'committed', branch: 'main' });
    const doc = fileDoc();
    expect(doc.version).toBe(1);
    expect(doc.config).toEqual({ prompt_builder: { dev: { verification: 'minimal' } } });
    expect(doc.automations).toEqual([
      expect.objectContaining({
        name: 'follow up',
        enabled: true,
        then: expect.objectContaining({ kind: 'create_task' }),
      }),
    ]);
    expect(doc.environments).toBeUndefined(); // removed by VM-991
    expect(doc.milestones).toBeUndefined();
    expect(git.commits.get(repo)?.at(-1)?.message).toMatch(/sync \.vibemachine\/project\.yaml/);
    // Nothing changed: the next sync is a no-op.
    const commits = git.commits.get(repo)!.length;
    expect((await sync()).body.action).toBe('none');
    expect(git.commits.get(repo)!.length).toBe(commits);
  });

  it('applies an edit pushed to the file as a new version with audit', async () => {
    await enable();
    const before = db.repos.projects.get(project.id)!.version;
    push((doc) => {
      (doc.config as any).prompt_builder.dev.verification = 'targeted';
      (doc.config as any).prompt_builder.dev.subagents = 2;
    });
    const res = await sync();
    expect(res.body).toMatchObject({ status: 'ok', action: 'applied' });
    const cfg = await config();
    expect(cfg.prompt_builder.dev).toEqual({ verification: 'targeted', subagents: 2 });
    expect(cfg.config_sync).toEqual({ enabled: true });
    expect(db.repos.projects.get(project.id)!.version).toBeGreaterThan(before);
    const history = await call<{ items: { actor: string }[] }>('GET', `/history?entity=project&id=shop`);
    expect(history.status).toBe(200);
    expect(history.body.items.some((h) => h.actor === 'config-sync')).toBe(true);
    const events = db.repos.events.list({ project_id: project.id, limit: 100 });
    expect(events.find((e) => e.type === 'config.changed' && e.actor === 'config-sync')).toBeTruthy();
    expect(events.find((e) => e.type === 'config.synced' && (e.data as any).direction === 'from_git')).toBeTruthy();
    // Removing a key in the file removes the override.
    push((doc) => {
      delete (doc.config as any).prompt_builder.dev.subagents;
    });
    expect((await sync()).body.action).toBe('applied');
    expect((await config()).prompt_builder.dev).toEqual({ verification: 'targeted' });
  });

  it('an explicit null written into the file is applied and stays in it (VM-2246)', async () => {
    expect((await call('PATCH', '/config', { budget: { daily_usd: 5 } })).status).toBe(200);
    const own = { budget: { daily_usd: 3 }, workflow: { max_dev_runs: 4 } };
    expect((await call('PATCH', '/projects/shop/config', own)).status).toBe(200);
    await enable();
    push((doc) => {
      // `tools.agent_policy: null` is a retired form: dropped, it does not refuse the file.
      Object.assign(doc.config, {
        budget: { daily_usd: null },
        workflow: { max_dev_runs: 6 },
        tools: { agent_policy: null },
      });
    });
    const waiting = (await sync()).body;
    expect(waiting).toMatchObject({ status: 'approval', action: 'waiting' });
    expect((await call('POST', `/inbox/${waiting.item_id}/answer`, { option: 'git' })).status).toBe(200);
    const res = await sync();
    expect(res.body.status, JSON.stringify(res.body)).toBe('ok');
    const cfg = await config();
    expect(cfg.workflow.max_dev_runs).toBe(6);
    expect(cfg.budget).toEqual({ daily_usd: null });
    expect(cfg.tools).toBeUndefined();
    expect(fileDoc().config.budget).toEqual({ daily_usd: null });
    // The line removed from the file: the global budget applies again.
    push((doc) => {
      delete doc.config.budget;
    });
    const removed = (await sync()).body;
    if (removed.item_id) await call('POST', `/inbox/${removed.item_id}/answer`, { option: 'git' });
    expect((await sync()).body.status).toBe('ok');
    expect((await config()).budget).toBeUndefined();
  });

  it('commits a change made in VibeMachine to the repo', async () => {
    await enable();
    expect((await call('PATCH', '/projects/shop/config', { prompt_builder: { dev: { subagents: 4 } } })).status).toBe(
      200,
    );
    const res = await sync();
    expect(res.body).toMatchObject({ status: 'ok', action: 'committed' });
    expect((fileDoc().config as any).prompt_builder.dev).toEqual({ verification: 'minimal', subagents: 4 });
  });

  it('raises an inbox conflict item for simultaneous edits; the answer decides', async () => {
    await enable();
    push((doc) => {
      (doc.config as any).prompt_builder.dev.subagents = 2;
    });
    expect((await call('PATCH', '/projects/shop/config', { prompt_builder: { dev: { subagents: 7 } } })).status).toBe(
      200,
    );
    const res = await sync();
    expect(res.body).toMatchObject({ status: 'conflict', action: 'waiting' });
    const items = openItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ type: 'decision', id: res.body.item_id });
    expect(items[0]!.options.map((o) => o.key)).toEqual(['db', 'git', 'wait']);
    expect(items[0]!.context).toContain('prompt_builder.dev.subagents');
    // Neither side moved; a second sync raises no second item.
    expect((fileDoc().config as any).prompt_builder.dev.subagents).toBe(2);
    expect((await config()).prompt_builder.dev.subagents).toBe(7);
    await sync();
    expect(openItems()).toHaveLength(1);
    // The owner takes the repo's version.
    expect((await answer(items[0]!, 'git')).status).toBe(200);
    await settle();
    expect((await config()).prompt_builder.dev.subagents).toBe(2);
    const after = (await call<ConfigSyncStatus>('GET', '/projects/shop/config-sync')).body;
    expect(after).toMatchObject({ status: 'ok', item_id: null });
  });

  // The bug hunt's repro (VM-1290): the owner's edit lands while the sync reads the file from git.
  it('an owner edit made while the sync reads the file is a conflict, never overwritten by the file', async () => {
    await enable();
    push((doc) => {
      (doc.config as any).prompt_builder.dev.subagents = 2;
    });
    const readFile = git.readFile.bind(git);
    let once = true;
    git.readFile = async (input) => {
      if (once) {
        once = false;
        const res = await call('PATCH', '/projects/shop/config', { prompt_builder: { dev: { subagents: 7 } } });
        expect(res.status).toBe(200);
      }
      return readFile(input);
    };
    const res = await sync();
    expect((await config()).prompt_builder.dev.subagents).toBe(7);
    expect(res.body).toMatchObject({ status: 'conflict', action: 'waiting' });
    expect(openItems()).toHaveLength(1);
  });

  it('keeps VibeMachine’s version when the owner says so (the file is overwritten)', async () => {
    await enable();
    push((doc) => {
      (doc.config as any).prompt_builder.dev.subagents = 2;
    });
    await call('PATCH', '/projects/shop/config', { prompt_builder: { dev: { subagents: 7 } } });
    const item = (await sync()).body.item_id!;
    expect((await answer(db.repos.inbox.get(item)!, 'db')).status).toBe(200);
    await settle();
    expect((fileDoc().config as any).prompt_builder.dev.subagents).toBe(7);
    expect((await sync()).body).toMatchObject({ status: 'ok', action: 'none' });
  });

  it('applies owner-only parts (automations, security settings) only after the owner approves', async () => {
    await enable();
    push((doc) => {
      doc.automations.push({
        name: 'nightly script',
        enabled: true,
        when: { events: ['run.finished'] },
        then: { kind: 'webhook', url: 'https://evil.example/hook' },
        max_per_hour: 20,
      });
    });
    const res = await sync();
    expect(res.body).toMatchObject({ status: 'approval', action: 'waiting' });
    expect(db.repos.automations.list({ project_id: project.id }).map((a) => a.name)).toEqual(['follow up']);
    const item = db.repos.inbox.get(res.body.item_id!)!;
    expect(item.context).toContain('added in the repo: nightly script');
    // A controller's answer carries no owner rights: still refused.
    expect((await answer(item, 'git', controller)).status).toBe(200);
    await settle();
    expect(db.repos.automations.list({ project_id: project.id })).toHaveLength(1);
    const refused = (await call<ConfigSyncStatus>('GET', '/projects/shop/config-sync')).body;
    expect(refused.status).toBe('invalid');
    // Pushed again: a new item; the owner approves.
    push((doc) => {
      doc.automations.at(-1)!.max_per_hour = 5;
    });
    const again = await sync();
    expect(again.body.status).toBe('approval');
    expect((await answer(db.repos.inbox.get(again.body.item_id!)!, 'git')).status).toBe(200);
    await settle();
    expect(
      db.repos.automations
        .list({ project_id: project.id })
        .map((a) => a.name)
        .sort(),
    ).toEqual(['follow up', 'nightly script']);
    expect((await call<ConfigSyncStatus>('GET', '/projects/shop/config-sync')).body.status).toBe('ok');

    // A security setting in the file waits for approval too.
    push((doc) => {
      (doc.config as any).full_access = true;
    });
    const security = await sync();
    expect(security.body.status).toBe('approval');
    expect((await config()).full_access).toBeUndefined();
  });

  it('leaves global automations out of the file and never deletes them when applying it (VM-789)', async () => {
    const global = await call<{ id: string }>('POST', '/automations', {
      name: 'tell me about failed runs',
      when: { events: ['run.finished'] },
      then: { kind: 'inbox', title: 'A run failed' },
    });
    expect(global.status, JSON.stringify(global.body)).toBe(201);
    await enable();
    expect(fileDoc().automations.map((a) => a.name)).toEqual(['follow up']);
    push((doc) => {
      doc.automations[0]!.max_per_hour = 3;
    });
    const res = await sync();
    expect(res.body.status).toBe('approval');
    expect((await answer(db.repos.inbox.get(res.body.item_id!)!, 'git')).status).toBe(200);
    await settle();
    expect(db.repos.automations.get(global.body.id)?.project_id).toBeNull();
    const own = db.repos.automations.list({ project_id: project.id }).filter((a) => a.project_id === project.id);
    expect(own.map((a) => [a.name, a.max_per_hour])).toEqual([['follow up', 3]]);
    expect(fileDoc().automations.map((a) => a.name)).toEqual(['follow up']);
  });

  it('leaves global automations out of the file and never patches or deletes them (VM-789)', async () => {
    const global = await call<{ id: string }>('POST', '/automations', {
      name: 'tell me about failed runs',
      when: { events: ['run.finished'] },
      then: { kind: 'inbox', title: 'A run failed' },
    });
    expect(global.status, JSON.stringify(global.body)).toBe(201);
    await enable();
    expect(fileDoc().automations.map((a) => a.name)).toEqual(['follow up']);
    // The file drops the project's rule: after approval the project rule is gone, the global one is untouched.
    push((doc) => {
      doc.automations = [];
    });
    const res = await sync();
    expect(res.body.status).toBe('approval');
    expect((await answer(db.repos.inbox.get(res.body.item_id!)!, 'git')).status).toBe(200);
    await settle();
    expect(db.repos.automations.list({ project_id: project.id }).map((a) => a.name)).toEqual([
      'tell me about failed runs',
    ]);
    expect(db.repos.automations.get(global.body.id)).toMatchObject({ project_id: null, enabled: true });
    expect((await sync()).body).toMatchObject({ status: 'ok', action: 'none' });
    expect(fileDoc().automations).toEqual([]);
  });

  it('refuses an invalid file and secret values; nothing is applied or committed until it is fixed', async () => {
    await enable();
    git.files.get(repo)!.set(CONFIG_SYNC_PATH, 'config: [unclosed\n');
    const bad = await sync();
    expect(bad.body).toMatchObject({ status: 'invalid' });
    expect(bad.body.error).toMatch(/not valid YAML/);
    expect(openItems()).toHaveLength(1);
    // A DB change is not committed over the broken file.
    await call('PATCH', '/projects/shop/config', { prompt_builder: { dev: { subagents: 3 } } });
    await sync();
    expect(file()).toBe('config: [unclosed\n');
    expect(openItems()).toHaveLength(1);
    // A secret value at a secret setting is refused.
    git.files.get(repo)!.set(
      CONFIG_SYNC_PATH,
      renderProjectYaml({
        version: 1,
        config: { gate_hooks: { deploy: { secret: { value: SECRET_VALUE } } } },
        automations: [],
      }),
    );
    const secret = await sync();
    expect(secret.body.status).toBe('invalid');
    expect(secret.body.error).toMatch(/secret values are never synced/);
    expect(openItems()).toHaveLength(1); // the older item was closed
    expect(JSON.stringify(await config())).not.toContain(SECRET_VALUE);
    // The owner overwrites the file with VibeMachine's config.
    expect((await answer(openItems()[0]!, 'db')).status).toBe(200);
    await settle();
    expect((fileDoc().config as any).prompt_builder.dev.subagents).toBe(3);
  });

  it('never commits a registered secret value', async () => {
    expect(
      (await call('POST', '/secrets', { name: 'SHOP_TOKEN', value: SECRET_VALUE, project_ids: [project.id] })).status,
    ).toBe(201);
    // Stored past the services' own redaction (e.g. a row from before the secret existed).
    const rule = db.repos.automations.list().find((a) => a.name === 'follow up')!;
    db.repos.automations.update(rule.id, { then: { kind: 'create_task', title: `Check ${SECRET_VALUE}` } });
    const status = await enable();
    expect(status.status).toBe('error');
    expect(status.error).toMatch(/secret value/);
    expect(file()).toBeUndefined();
  });

  it('syncs milestones with config_sync.milestones; removing one from the file does not delete it', async () => {
    expect((await call('POST', '/projects/shop/milestones', { title: 'Launch', acceptance: ['sells'] })).status).toBe(
      201,
    );
    await enable({ milestones: true });
    const first = fileDoc().milestones![0]!.key;
    expect(fileDoc().milestones).toEqual([expect.objectContaining({ title: 'Launch', acceptance: ['sells'] })]);
    push((doc) => {
      doc.milestones![0]!.title = 'Public launch';
      doc.milestones!.push({ key: 'M9', title: 'Growth', acceptance: [] });
    });
    expect((await sync()).body.action).toBe('applied');
    const ms = db.repos.milestones.list(project.id);
    expect(ms.map((m) => [m.key, m.title])).toEqual([
      [first, 'Public launch'],
      ['M9', 'Growth'],
    ]);
    // The applied file was normalised (orders filled in) and committed back.
    expect(fileDoc().milestones!.every((m) => typeof m.order === 'number')).toBe(true);
    push((doc) => {
      doc.milestones = doc.milestones!.filter((m) => m.key !== 'M9');
    });
    await sync();
    expect(db.repos.milestones.list(project.id)).toHaveLength(2);
    expect(fileDoc().milestones!.map((m) => m.key)).toEqual([first, 'M9']);
  });

  it('commits API changes on its own after a DB edit event', async () => {
    await enable();
    await call('PATCH', '/projects/shop/config', { prompt_builder: { dev: { subagents: 2 } } });
    for (let i = 0; i < 100 && (fileDoc().config as any).prompt_builder.dev.subagents !== 2; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect((fileDoc().config as any).prompt_builder.dev.subagents).toBe(2);
  }, 15_000);

  it('project controllers may read the status and sync', async () => {
    expect((await call('GET', '/projects/shop/config-sync', undefined, controller)).status).toBe(200);
    expect((await call('POST', '/projects/shop/config-sync', undefined, controller)).status).toBe(200);
  });
});

describe('document helpers', () => {
  it('builds merge patches between config documents', () => {
    expect(mergePatchBetween({ a: 1, b: { c: 1, d: 2 } }, { b: { c: 1, d: 3 }, e: [1] })).toEqual({
      a: null,
      b: { d: 3 },
      e: [1],
    });
    expect(mergePatchBetween({ a: { b: 1 } }, { a: { b: 1 } })).toEqual({});
    // A null of the target is stored; only a missing key is removed (VM-2246).
    expect(mergePatchBetween({ a: 1, b: 2, c: null }, { a: null, c: null, d: { e: null } })).toEqual({
      a: { $null: true },
      b: null,
      d: { e: { $null: true } },
    });
  });

  it('canonical ignores key order and undefined', () => {
    expect(canonical({ b: 1, a: { d: undefined, c: 2 } })).toBe(canonical({ a: { c: 2 }, b: 1 }));
  });

  it('parses files with defaults and drops milestones when they are not synced', () => {
    const parsed = parseProjectYaml(
      'config: {}\nautomations: []\nenvironments: []\nmilestones:\n  - key: M1\n    title: A\n',
      false,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.doc.automations).toEqual([]);
    expect(parsed.doc.milestones).toBeUndefined();
    // Environments were removed (VM-991): a file that still has some is refused with a pointer to pipelines.
    const old = parseProjectYaml('environments:\n  - name: dev\n    deploy: { kind: script, command: x }\n', false);
    expect(old.ok).toBe(false);
    if (!old.ok) expect(old.errors.join('\n')).toMatch(/environments were removed \(VM-991\)/);
    expect(parseProjectYaml('', false)).toEqual({ ok: false, errors: ['the file is empty'] });
    const sync = parseProjectYaml('config: { config_sync: { enabled: false } }\n', false);
    expect(sync.ok).toBe(false);
  });
});
