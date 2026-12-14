// Permissions enforcement (task VM-898, part of VM-864): the API decides by permissions.<role>, not by the prompt.
// Per role an explicit deny closes a route the role reaches by default and an explicit allow opens one it does not;
// the finer service rules (task actions and fields, inbox visibility and approvals, other runs, other projects, config
// security keys, Docker images) follow the setting too. Shipped defaults keep today's rights: the route map test
// (src/auth/permission-routes.test.ts) and the rights test (test/rights.e2e.test.ts, VM-878) prove that.
import type { PermissionRole, PermissionRoleDoc, Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let project: Project;
let other: Project;
let parallel: Project;
let workshop: Project;
let globalConfig: Record<string, unknown>;
let projectNumber = 0;

beforeAll(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
  globalConfig = mdb.repos.config.get()?.data ?? {};
});
beforeEach(() => {
  const suffix = ++projectNumber;
  project = mdb.repos.projects.create({ slug: `demo-${suffix}`, name: 'Demo' });
  other = mdb.repos.projects.create({ slug: `other-${suffix}`, name: 'Other' });
  // One test session (the default is 2 since VM-1723): their test runs take the role test, not parallel_test.
  for (const p of [project, other]) {
    mdb.repos.projects.update(p.id, { config_overrides: { workflow: { max_merge_test_runs: 1 } } } as never);
  }
  parallel = mdb.repos.projects.create({ slug: `par-${suffix}`, name: 'Parallel' });
  mdb.repos.projects.update(parallel.id, { config_overrides: { workflow: { max_merge_test_runs: 2 } } } as never);
  workshop = mdb.repos.projects.create({ slug: `shop-${suffix}`, name: 'Workshop', kind: 'workshop' });
});
afterEach(() => {
  mdb.repos.config.put(globalConfig as never);
});
afterAll(async () => {
  await app.close();
  mdb.close();
});

type Res = { status: number; body: Record<string, unknown> & { error?: { message: string; details?: unknown } } };
async function call(method: string, url: string, bearer: string, payload?: object): Promise<Res> {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.body ? res.json() : {} };
}

function newRun(p: Project, mode: string): { id: string; token: string } {
  const run = mdb.repos.runs.create({
    project_id: p.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never);
  return { id: run.id, token: tokens.create({ scope: `run:${run.id}` }).secret };
}

/** A token of `role` in the demo project (parallel tests and workshop chats in their own projects). */
function tokenOf(role: PermissionRole): { token: string; project: Project } {
  switch (role) {
    case 'project_controller':
      return { token: tokens.create({ scope: `controller:${project.id}` }).secret, project };
    case 'global_controller':
      return { token: tokens.create({ scope: 'controller:global' }).secret, project };
    case 'parallel_test':
      return { token: newRun(parallel, 'test').token, project: parallel };
    case 'workshop_chat':
      return { token: newRun(workshop, 'chat').token, project: workshop };
    default:
      return { token: newRun(project, role).token, project };
  }
}

/** The owner sets a role's document in the global layer, or in a project's layer. */
async function setPermissions(role: PermissionRole, doc: PermissionRoleDoc | null, p?: Project) {
  // The owner confirms dangerous grants (VM-900) — these tests are about enforcement, not the warning.
  const url = `${p ? `/projects/${p.id}/config` : '/config'}?confirm_danger=1`;
  const res = await call('PATCH', url, owner, { permissions: { [role]: doc } });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

function newTask(p: Project, input: Partial<Task> = {}): Task {
  return mdb.repos.tasks.create({ project_id: p.id, title: 'T', created_by: 'owner', ...input } as never);
}

const RUN_ROLES: PermissionRole[] = [
  'dev',
  'test',
  'parallel_test',
  'merge',
  'research',
  'design',
  'chat',
  'workshop_chat',
];

describe('routes follow permissions.<role> for every role', () => {
  for (const role of RUN_ROLES) {
    it(`${role}: deny closes memory reads, allow opens other runs of the project`, async () => {
      const { token, project: p } = tokenOf(role);
      const sibling = newRun(p, 'dev');
      expect((await call('GET', `/projects/${p.id}/memory`, token)).status).toBe(200);
      // VM-883: every role lists runs; research, design and chat read any run of the project, the others related ones.
      expect((await call('GET', `/runs?project=${p.id}`, token)).status).toBe(200);
      const projectReader = ['research', 'design', 'chat', 'workshop_chat'].includes(role);
      expect((await call('GET', `/runs/${sibling.id}/log`, token)).status).toBe(projectReader ? 200 : 403);
      await setPermissions(role, { memory: { read: 'deny' }, runs: { read: 'allow' } });
      const denied = await call('GET', `/projects/${p.id}/memory`, token);
      expect(denied.status).toBe(403);
      expect(denied.body.error?.details).toMatchObject({
        reason: 'permission_denied',
        capability: 'memory.read',
        role,
        source: 'global',
      });
      const runs = await call('GET', `/runs?project=${p.id}`, token);
      expect(runs.status, JSON.stringify(runs.body)).toBe(200);
      // Still confined to its own project.
      expect((runs.body.items as { project_id: string }[]).every((r) => r.project_id === p.id)).toBe(true);
      expect((runs.body.items as { id: string }[]).map((r) => r.id)).toContain(sibling.id);
      expect((await call('GET', `/runs/${sibling.id}/log`, token)).status).toBe(200);
    });
  }

  it('project_controller: deny closes the run and node lists, allow opens the doctor', async () => {
    const { token } = tokenOf('project_controller');
    expect((await call('GET', `/runs?project=${project.id}`, token)).status).toBe(200);
    expect((await call('GET', '/nodes', token)).status).toBe(200); // VM-815: nodes.read is a default
    expect((await call('GET', '/doctor', token)).status).toBe(403);
    expect((await call('GET', '/accounts', token)).status).toBe(403);
    await setPermissions('project_controller', {
      runs: { read: 'deny' },
      nodes: { read: 'deny' },
      system: { read: 'allow' },
      accounts: { read: 'allow' },
    });
    expect((await call('GET', `/runs?project=${project.id}`, token)).status).toBe(403);
    expect((await call('GET', '/nodes', token)).status).toBe(403);
    expect((await call('GET', '/doctor', token)).status).not.toBe(403);
    // Owner-only capabilities (VM-1928): accounts stay the owner's (and the global controller's standing scope).
    expect((await call('GET', '/accounts', token)).status).toBe(403);
  });

  it('global_controller: deny closes the global config, allow opens known hosts (an owner-only route)', async () => {
    const { token } = tokenOf('global_controller');
    expect((await call('GET', '/config', token)).status).toBe(200);
    expect((await call('GET', '/known-hosts', token)).status).toBe(403);
    expect((await call('GET', '/secrets', token)).status).toBe(403);
    await setPermissions('global_controller', {
      config: { read_global: 'deny' },
      repos: { known_hosts: 'allow' },
      secrets: { write: 'allow' },
    });
    expect((await call('GET', '/config', token)).status).toBe(403);
    expect((await call('GET', '/known-hosts', token)).status).not.toBe(403);
    // Secrets are owner-only (VM-1928): no layer opens them.
    expect((await call('GET', '/secrets', token)).status).toBe(403);
  });

  it('a project layer narrows or widens only that project’s runs; the project layer beats the global one', async () => {
    const mine = newRun(project, 'dev');
    const theirs = newRun(other, 'dev');
    await setPermissions('dev', { memory: { read: 'deny' } }, project);
    expect((await call('GET', `/projects/${project.id}/memory`, mine.token)).status).toBe(403);
    expect((await call('GET', `/projects/${other.id}/memory`, theirs.token)).status).toBe(200);
    await setPermissions('dev', { memory: { '*': 'deny' } });
    await setPermissions('dev', { memory: { read: 'allow' } }, other);
    expect((await call('GET', `/projects/${other.id}/memory`, theirs.token)).status).toBe(200);
    expect(
      (await call('POST', `/projects/${other.id}/memory`, theirs.token, { title: 'x', kind: 'note' })).status,
    ).toBe(403);
  });

  it('the full preset (*: allow) opens everything mapped, ask asks the owner (VM-899)', async () => {
    const run = newRun(project, 'research');
    await setPermissions('research', { '*': 'allow' });
    expect((await call('GET', '/known-hosts', run.token)).status).not.toBe(403);
    expect((await call('GET', '/secrets', run.token)).status).toBe(403); // owner-only (VM-1928)
    expect((await call('GET', `/projects/${project.id}/repos`, run.token)).status).toBe(200);
    await setPermissions('research', { '*': 'ask' });
    const asked = await call('GET', `/projects/${project.id}/tasks`, run.token);
    expect(asked.status).toBe(409);
    expect(asked.body.error?.details).toMatchObject({ reason: 'permission_ask', capability: 'tasks.read' });
  });

  it('no grant lets a run or controller change permissions.* (no self-escalation)', async () => {
    const ctl = tokenOf('global_controller').token;
    await setPermissions('global_controller', { '*': 'allow' });
    const res = await call('PATCH', '/config', ctl, { permissions: { dev: { '*': 'allow' } } });
    expect(res.status).toBe(403);
    const pctl = tokenOf('project_controller').token;
    await setPermissions('project_controller', { '*': 'allow' });
    const res2 = await call('PATCH', `/projects/${project.id}/config`, pctl, {
      permissions: { project_controller: { '*': 'allow' } },
    });
    expect(res2.status).toBe(403);
  });
});

describe('service rules follow permissions.<role>', () => {
  it('task actions: test runs start only when allowed; a denied review is refused', async () => {
    const test = newRun(project, 'test');
    const ready = newTask(project, { status: 'ready' });
    expect((await call('POST', `/tasks/${ready.id}/start`, test.token)).status).toBe(403);
    await setPermissions('test', { tasks: { start: 'allow' } });
    const started = await call('POST', `/tasks/${ready.id}/start`, test.token);
    expect(started.status, JSON.stringify(started.body)).toBe(200);

    const dev = newRun(project, 'dev');
    const mine = newTask(project, { status: 'ready' });
    expect((await call('POST', `/tasks/${mine.id}/start`, dev.token)).status).toBe(200);
    await setPermissions('dev', { tasks: { review: 'deny' } });
    const review = await call('POST', `/tasks/${mine.id}/review`, dev.token, {});
    expect(review.status).toBe(403);
    expect(review.body.error?.details).toMatchObject({ capability: 'tasks.review' });
  });

  it('task status and allow_tasks: run-locked unless allowed; reopen opens with tasks.set_status', async () => {
    const dev = newRun(project, 'dev');
    const t = newTask(project, { status: 'ready' });
    const patch = { status: 'backlog', reason: 'not ready after all, needs design' };
    expect((await call('PATCH', `/tasks/${t.id}`, dev.token, patch)).status).toBe(403);
    expect((await call('POST', `/tasks/${t.id}/unready`, dev.token, {})).status).toBe(403);
    await setPermissions('dev', { tasks: { set_status: 'allow' } });
    const res = await call('PATCH', `/tasks/${t.id}`, dev.token, patch);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('backlog');
    // The other run-locked fields stay locked.
    expect((await call('PATCH', `/tasks/${t.id}`, dev.token, { max_attempts: 9 })).status).toBe(403);
    // A controller denied priority edits.
    const pctl = tokenOf('project_controller').token;
    expect((await call('PATCH', `/tasks/${t.id}`, pctl, { priority: 0 })).status).toBe(200);
    await setPermissions('project_controller', { tasks: { priority: 'deny' } });
    expect((await call('PATCH', `/tasks/${t.id}`, pctl, { priority: 1 })).status).toBe(403);
  });

  it('cancel: a run cancels a started task only with tasks.cancel; denied duplicates are refused', async () => {
    const dev = newRun(project, 'dev');
    // In progress: beyond tasks.cancel_duplicate (backlog/ready only since VM-885).
    const t = newTask(project, { status: 'in_progress' });
    const original = newTask(project, { status: 'ready' });
    const body = { note: 'same as the other one', duplicate_of: original.key };
    expect((await call('POST', `/tasks/${t.id}/cancel`, dev.token, body)).status).toBe(403);
    await setPermissions('dev', { tasks: { cancel: 'allow' } });
    const res = await call('POST', `/tasks/${t.id}/cancel`, dev.token, { note: 'no longer needed' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const filed = newTask(project, { status: 'ready', created_by: `run:${dev.id}` });
    const research = newRun(project, 'research');
    await setPermissions('research', { tasks: { cancel_duplicate: 'deny' } });
    const dup = await call('POST', `/tasks/${filed.id}/cancel`, research.token, body);
    expect(dup.status).toBe(403);
    expect(dup.body.error?.details).toMatchObject({ capability: 'tasks.cancel_duplicate' });
  });

  it('inbox: inbox.read_project shows a run every item of its project', async () => {
    const a = newRun(project, 'dev');
    const b = newRun(project, 'dev');
    const created = await call('POST', '/inbox', a.token, { type: 'question', title: 'Which port?' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.id as string;
    expect((await call('GET', `/inbox/${id}`, b.token)).status).toBe(404);
    await setPermissions('dev', { inbox: { read_project: 'allow' } });
    expect((await call('GET', `/inbox/${id}`, b.token)).status).toBe(200);
    const list = await call('GET', '/inbox', b.token);
    expect((list.body.items as { id: string }[]).map((i) => i.id)).toContain(id);
  });

  it('inbox: inbox.approve lets a controller answer a gated approval; confirmations stay the owner’s', async () => {
    const pctl = tokenOf('project_controller').token;
    const item = await call('POST', '/inbox', owner, {
      type: 'approval',
      title: 'Publish?',
      project_id: project.id,
      gate: 'publish',
      options: [
        { key: 'approve', label: 'Approve' },
        { key: 'reject', label: 'Reject' },
      ],
    });
    expect(item.status, JSON.stringify(item.body)).toBe(201);
    const id = item.body.id as string;
    expect((await call('POST', `/inbox/${id}/answer`, pctl, { option: 'approve' })).status).toBe(403);
    await setPermissions('project_controller', { inbox: { approve: 'allow' } });
    const res = await call('POST', `/inbox/${id}/answer`, pctl, { option: 'approve' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });

  it('other projects: projects.read_other opens reads, not writes', async () => {
    const dev = newRun(project, 'dev');
    expect((await call('GET', `/projects/${other.id}/tasks`, dev.token)).status).toBe(403);
    await setPermissions('dev', { projects: { read_other: 'allow' } });
    expect((await call('GET', `/projects/${other.id}/tasks`, dev.token)).status).toBe(200);
    expect((await call('POST', `/projects/${other.id}/tasks`, dev.token, { title: 'x' })).status).toBe(403);
  });

  it('config: config.write_security opens security keys to a project controller and closes them to the global one', async () => {
    const pctl = tokenOf('project_controller').token;
    const gctl = tokenOf('global_controller').token;
    expect(
      (await call('PATCH', `/projects/${project.id}/config`, pctl, { docker_in_run: { enabled: true } })).status,
    ).toBe(403);
    expect((await call('PATCH', '/config', gctl, { docker_in_run: { enabled: true } })).status).toBe(200);
    await setPermissions('project_controller', { config: { write_security: 'allow' } });
    await setPermissions('global_controller', { config: { write_security: 'deny' } });
    const opened = await call('PATCH', `/projects/${project.id}/config`, pctl, { docker_in_run: { enabled: true } });
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    expect((await call('PATCH', '/config', gctl, { docker_in_run: { enabled: false } })).status).toBe(403);
    // Gates are their own capability.
    expect((await call('PATCH', `/projects/${project.id}/config`, pctl, { gates: ['deploy'] })).status).toBe(403);
    await setPermissions('project_controller', {
      config: { write_security: 'allow' },
      safety: { gates_edit: 'allow' },
    });
    expect((await call('PATCH', `/projects/${project.id}/config`, pctl, { gates: ['deploy'] })).status).toBe(200);
  });
});
