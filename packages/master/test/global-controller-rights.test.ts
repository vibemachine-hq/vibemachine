// The global controller's standing rights (task VM-346, owner 2026-12-02): nodes and server settings like the owner,
// destructive node calls through the owner's confirmation, automations without deploys or secret values; root on
// nodes, secrets and approvals stay the owner's. Project controllers and runs keep their 403s; Activity names it.
import type { ActivityEvent, Node, Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let global: string;
let projectCtl: string;
let runToken: string;
let node: Node;
let project: Project;

beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  global = tokens.create({ scope: 'controller:global' }).secret;
  project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  projectCtl = tokens.create({ scope: `controller:${project.id}` }).secret;
  const run = db.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running', // a live run (VM-1277: queued runs end when the master starts)
  });
  runToken = tokens.create({ scope: `run:${run.id}` }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
  node = db.repos.nodes.create({ name: 'pi', arch: 'arm64' });
});
afterEach(async () => {
  await app.close();
  db.close();
});

type Body = Record<string, unknown> & { error?: { code: string; details?: { inbox_item_id?: string } } };
async function call(method: string, url: string, payload?: object, token = owner, confirm?: string) {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}`, ...(confirm ? { 'x-vibem-confirm': confirm } : {}) },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: (res.body ? res.json() : {}) as Body };
}

describe('global controller standing rights (task VM-346)', () => {
  it('nodes: PATCH incl. settings and env succeed, audited as the global controller; root on nodes stays the owner’s', async () => {
    const patched = await call(
      'PATCH',
      `/nodes/${node.id}`,
      { labels: { zone: 'desk' }, settings: { max_runs: 2 } },
      global,
    );
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(patched.body).toMatchObject({ labels: { zone: 'desk' } });
    const env = await call('PUT', `/nodes/${node.id}/env/HF_HOME`, { value: '/srv/models' }, global);
    expect(env.status, JSON.stringify(env.body)).toBe(200);
    const byGlobal = db.repos.events.list({}).filter((e) => e.actor === 'controller:global');
    expect(byGlobal.map((e) => e.type)).toEqual(expect.arrayContaining(['node.updated']));
    // Never without the owner: full access (root for runs on the node).
    const root = await call('PATCH', `/nodes/${node.id}`, { settings: { 'runtime.allow_full_access': true } }, global);
    expect(root.status).toBe(403);
    // Project controllers and runs: unchanged.
    expect((await call('PATCH', `/nodes/${node.id}`, { labels: { a: 'b' } }, projectCtl)).status).toBe(403);
    expect((await call('PATCH', `/nodes/${node.id}`, { labels: { a: 'b' } }, runToken)).status).toBe(403);
  });

  it('destructive node calls ask the owner first and run once approved', async () => {
    const first = await call('DELETE', `/nodes/${node.id}`, undefined, global);
    expect([first.status, first.body.error?.code]).toEqual([409, 'confirmation_required']);
    const id = first.body.error!.details!.inbox_item_id!;
    expect((await call('POST', `/inbox/${id}/answer`, { option: 'approve' }, global)).status).toBe(403);
    expect((await call('POST', `/inbox/${id}/answer`, { option: 'approve' }, owner)).status).toBe(200);
    const done = await call('DELETE', `/nodes/${node.id}`, undefined, global, id);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(db.repos.nodes.get(node.id)).toBeUndefined();
    const activity = await call('GET', '/activity?limit=50');
    const deleted = (activity.body.items as ActivityEvent[]).find((e) => e.type === 'node.removed');
    expect(deleted?.actor).toBe('controller:global');
  });

  it('tool catalog and package pins are the global controller’s; a project controller is refused', async () => {
    const entry = { name: 'cowsay', attr: 'cowsay', description: 'Talking cow' };
    const added = await call('POST', '/tools/catalog/custom', entry, global);
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    expect((await call('POST', '/tools/catalog/custom', entry, projectCtl)).status).toBe(403);
    expect((await call('DELETE', '/tools/catalog/custom/cowsay', undefined, global)).status).toBe(200);
  });

  it('automations: the global controller writes rules, never pasted secret values', async () => {
    const rule = {
      project: 'shop',
      name: 'follow up',
      when: { events: ['task.updated'], if: { 'data.to': 'done' } },
      then: { kind: 'create_task', title: 'Check {{data.task.key}}' },
    };
    const created = await call('POST', '/automations', rule, global);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(db.repos.events.list({ type: 'automation.created' })[0]?.actor).toBe('controller:global');
    const id = created.body.id as string;
    expect((await call('PATCH', `/automations/${id}`, { enabled: false }, global)).status).toBe(200);
    // Deploy actions are gone (VM-991: pipelines deploy): the kind is invalid for every caller.
    const deploy = { ...rule, name: 'redeploy', then: { kind: 'deploy', environment: 'dev' } };
    expect((await call('POST', '/automations', deploy, global)).status).toBe(400);
    expect((await call('PATCH', `/automations/${id}`, { then: deploy.then }, global)).status).toBe(400);
    const hook = { kind: 'webhook', url: 'https://hooks.example.com/x', secret: { value: 'pasted' } };
    expect((await call('POST', '/automations', { ...rule, name: 'hook', then: hook }, global)).status).toBe(403);
    expect((await call('DELETE', `/automations/${id}?delete_secret=true`, undefined, global)).status).toBe(403);
    expect((await call('DELETE', `/automations/${id}`, undefined, global)).status).toBe(200);
    // Project controllers and runs: still the owner's (decision 60).
    expect((await call('GET', '/automations', undefined, projectCtl)).status).toBe(403);
    expect((await call('POST', '/automations', rule, runToken)).status).toBe(403);
  });

  it('never: secrets, tokens, danger switches and approvals', async () => {
    expect((await call('GET', '/secrets', undefined, global)).status).toBe(403);
    expect((await call('POST', '/tokens', { scope: 'owner' }, global)).status).toBe(403);
    expect((await call('POST', '/config/danger', { switch: 'allow_all', on: true }, global)).status).toBe(403);
    const item = db.repos.inbox.create({
      project_id: project.id,
      type: 'approval',
      title: 'Deploy?',
      context: 'x',
      options: [
        { key: 'approve', label: 'Approve' },
        { key: 'reject', label: 'Reject' },
      ],
      gate: 'publish',
      created_by: 'owner',
    } as never);
    expect((await call('POST', `/inbox/${item.id}/answer`, { option: 'approve' }, global)).status).toBe(403);
  });
});

// Owner 2026-12-06 (VM-815, VM-801 Q4): project controllers read what their runs read — the node list and a node,
// and their project's images (`vibem image ls` falls back to the project view). Node logs, inventory and accounts stay
// with the global controller; every write stays refused.
describe('project controller node reads (task VM-815)', () => {
  it('node ls/show and the project inventory are readable; logs, inventory, accounts and writes are not', async () => {
    const list = await call('GET', '/nodes', undefined, projectCtl);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect((list.body.items as Node[]).map((n) => n.id)).toEqual([node.id]);
    const one = await call('GET', `/nodes/${node.id}`, undefined, projectCtl);
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({ id: node.id, name: 'pi', runs_resources: expect.any(Object) });
    const own = await call('GET', `/projects/${project.id}/containers`, undefined, projectCtl);
    expect(own.status).toBe(200);
    expect(own.body).toMatchObject({ images: [], containers: [], volumes: [] });
    // Runs read the same node data.
    expect((await call('GET', `/nodes/${node.id}`, undefined, runToken)).status).toBe(200);
    // Still the global controller's.
    for (const url of [`/nodes/${node.id}/logs`, `/nodes/${node.id}/inventory`, '/accounts']) {
      expect((await call('GET', url, undefined, projectCtl)).status, url).toBe(403);
      expect((await call('GET', url, undefined, global)).status, url).not.toBe(403);
    }
    // Writes stay refused.
    expect((await call('PATCH', `/nodes/${node.id}`, { labels: { a: 'b' } }, projectCtl)).status).toBe(403);
    expect((await call('POST', `/nodes/${node.id}/cordon`, {}, projectCtl)).status).toBe(403);
    expect((await call('POST', `/nodes/${node.id}/prune`, {}, projectCtl)).status).toBe(403);
    expect((await call('DELETE', `/nodes/${node.id}`, undefined, projectCtl)).status).toBe(403);
  });
});
