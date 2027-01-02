/**
 * Task 147 acceptance (SPEC §10 "controllers can change every setting"): a coverage matrix of the settings areas the
 * UI edits × the controller tools (generated vibem-mcp tools = the API routes a controller token may call), the
 * owner-only exceptions with the decision that keeps them so, and the owner confirmation of destructive calls
 * (409 `confirmation_required` → approval inbox item → the same call with `X-Vibem-Confirm`), audited in Activity.
 */
import { dangerModeOpens, mcpTools, routeList, type ActivityEvent, type InboxItem, type Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

/** Settings area → tools a project controller (`controller`) / the global controller (`global`) must have. */
const MATRIX: Record<string, { controller: string[]; global: string[] }> = {
  'config layers': {
    controller: ['get_project_config', 'patch_project_config'],
    global: ['get_config', 'patch_config', 'patch_project_config'],
  },
  'prompt builder': {
    controller: ['list_project_prompts', 'put_prompt', 'revert_prompt', 'preview_project_harness'],
    global: ['put_global_prompt', 'revert_global_prompt', 'put_prompt', 'preview_harness'],
  },
  // Per-project enablement is the config key `mcp` (patch_project_config); the catalog itself is global.
  mcp: {
    controller: ['get_project_mcp', 'patch_project_config'],
    global: ['list_mcp', 'create_mcp', 'patch_mcp', 'delete_mcp', 'check_mcp'],
  },
  skills: {
    controller: ['list_skills', 'create_skill', 'patch_skill', 'delete_skill'],
    global: ['list_skills', 'create_skill', 'patch_skill', 'delete_skill'],
  },
  repos: {
    controller: ['list_repos', 'create_repo', 'update_repo', 'delete_repo'],
    global: ['list_repos', 'create_repo', 'update_repo', 'delete_repo'],
  },
  // Schedules and work windows are config (`schedule.*`, `loop.*`).
  schedules: { controller: ['patch_project_config'], global: ['patch_config', 'patch_node'] },
  projects: {
    controller: ['update_project', 'pause_project', 'resume_project', 'archive_project'],
    // VM-1423: delete_project only for a workshop it created itself (403 owner_only otherwise), owner-confirmed.
    global: [
      'create_project',
      'update_project',
      'archive_project',
      'promote_project',
      'delete_project',
      'get_deletion_plan',
    ],
  },
  nodes: {
    controller: [],
    global: [
      'list_nodes',
      'patch_node',
      'get_node_tools',
      'get_tool_catalog',
      'check_node_tools',
      'update_node_tool',
      'rollback_node_tool',
      'prune_node',
      'node_disk_gc',
    ],
  },
  // Read-only for the global controller (task 427): registering, changing, logging in, deleting stay the owner's.
  accounts: { controller: [], global: ['list_accounts', 'get_account'] },
};

/** Settings the UI edits that stay owner-only, with the decision that says so. */
const OWNER_ONLY: Record<string, string> = {
  create_account: 'task 427',
  delete_account: 'task 427',
  login_account: 'task 427',
  // VM-346: the global controller edits account metadata, automations (no secret values) and git providers
  // (no URL/token changes); adding a provider binds a credential to a URL and stays the owner's.
  add_git_provider: 'decision 59',
  accept_known_host: 'decision 58 (repo credentials)',
  delete_known_host: 'decision 58 (repo credentials)',
  rotate_deploy_key: 'decision 58 (repo credentials)',
  create_repo_push_token: 'decision 58 (repo credentials)',
  restore_project: 'decision 65',
  purge_project: 'decision 65',
};

describe('controller settings coverage (task 147)', () => {
  const ctl = new Set(mcpTools({ caller: 'controller' }).map((t) => t.name));
  const global = new Set(mcpTools({ caller: 'global_controller' }).map((t) => t.name));

  for (const [area, want] of Object.entries(MATRIX)) {
    it(`${area}: controller tools exist in their scope`, () => {
      expect(want.controller.filter((t) => !ctl.has(t))).toEqual([]);
      expect(want.global.filter((t) => !global.has(t))).toEqual([]);
    });
  }

  it('owner-only settings stay out of every controller tool set, and so do secrets, tokens and logins', () => {
    const all = mcpTools().map((t) => t.name);
    for (const name of Object.keys(OWNER_ONLY)) {
      expect(all, name).toContain(name);
      expect(ctl.has(name) || global.has(name), name).toBe(false);
    }
    // Join and provisioning tokens (task VM-437): the global controller creates them, the value goes to the owner's
    // inbox only (packages/master/test/token-inbox.test.ts).
    const viaInbox = new Set(['create_node_join_token', 'create_provision_token']);
    expect([...ctl].filter((t) => viaInbox.has(t))).toEqual([]);
    // Names of missing secrets only, never a value (VM-1517).
    const namesOnly = new Set(['get_project_secret_needs']);
    for (const t of [...ctl, ...global].filter((n) => !viaInbox.has(n) && !namesOnly.has(n))) {
      expect(t).not.toMatch(/secret|token(?!s?_)|set_danger|password/);
    }
    expect(global.has('set_danger_switch')).toBe(false);
  });

  it('every destructive route is one a controller can call, and its tool takes `confirm`', () => {
    const destructive = routeList.filter((r) => r.destructive);
    expect(destructive.map((r) => r.operationId).sort()).toEqual(
      [
        'addNodeMount',
        'applyFix',
        'archiveProject',
        // Only visibility public (VM-3118).
        'changeRepoSettings',
        'cleanupRegistry',
        'createMcp',
        'createRepo',
        'deleteGitProvider',
        'deleteIntegration',
        'deleteMcp',
        'deleteNode',
        // VM-1423: the global controller's own workshops only.
        'deleteProject',
        'execNode',
        'gcPackages',
        'importMcp',
        'deleteRepo',
        'deleteTestDevice',
        // Drops the project's PR/issue links (VM-1355); owner, or a controller under allow_all.
        'moveProjectGitProvider',
        'nodeDiskGc',
        'nodeDockerLeftovers',
        'patchMcp',
        // A real delete (dry_run false) only (VM-1926).
        'pruneMemory',
        'pruneNode',
        'pruneProject',
        'removeProjectFiles',
        'removeVolume',
        // Danger mode only (task VM-461): a SQL write of the global controller.
        'runDbSql',
        'updateNode',
      ].sort(),
    );
    for (const r of destructive) {
      expect(r.scopes.some((s) => s === 'controller' || s === 'global_controller') || dangerModeOpens(r)).toBe(true);
      const tool = mcpTools().find((t) => t.operationId === r.operationId)!;
      expect((tool.inputSchema.properties as Record<string, unknown>).confirm).toBeDefined();
      expect(tool.description.length).toBeLessThanOrEqual(160);
    }
  });
});

describe('owner confirmation of destructive controller calls (task 147)', () => {
  let mdb: MasterDatabase;
  let app: FastifyInstance;
  let owner: string;
  let ctl: string;
  let globalCtl: string;
  let project: Project;
  let nowMs: number;

  beforeEach(async () => {
    nowMs = Date.parse('2026-11-27T12:00:00.000Z');
    mdb = memoryDb();
    const tokens = new TokenService({ repos: mdb.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    globalCtl = tokens.create({ scope: 'controller:global' }).secret;
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
      git: new FakeGitProvider(),
      now: () => nowMs,
    });
    for (const name of ['lib', 'docs']) {
      expect((await call('POST', '/projects/shop/repos', { name, path: name }, owner)).status).toBe(201);
    }
  });
  afterEach(async () => {
    await app.close();
    mdb.close();
  });

  async function call<T = { error: { code: string; message: string; details?: { inbox_item_id?: string } } }>(
    method: 'GET' | 'POST' | 'DELETE',
    url: string,
    payload: object | undefined,
    bearer: string,
    confirm?: string,
  ) {
    const res = await app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${bearer}`, ...(confirm ? { 'x-vibem-confirm': confirm } : {}) },
      ...(payload ? { payload } : {}),
    });
    return { status: res.statusCode, body: res.json() as T };
  }
  const item = (id: string) => mdb.repos.inbox.get(id) as InboxItem;
  const repoNames = () => mdb.repos.repos.list(project.id).map((r) => r.name);

  it('asks first, runs once after the owner approves exactly that call, and Activity shows it', async () => {
    const first = await call('DELETE', '/projects/shop/repos/lib', undefined, ctl);
    expect(first.status).toBe(409);
    expect(first.body.error.code).toBe('confirmation_required');
    const id = first.body.error.details!.inbox_item_id!;
    expect(item(id)).toMatchObject({
      type: 'approval',
      gate: 'confirm',
      status: 'open',
      project_id: project.id,
      created_by: `controller:${project.id}`,
    });
    expect(item(id).title).toMatch(/^Confirm: Remove a repo from a project \(shop \/ lib\)/);
    expect(item(id).context).toContain('DELETE /projects/:id/repos/:repo');
    expect(item(id).context).toMatch(/^The controller of Shop /);
    expect(repoNames()).toContain('lib');

    // Asking again reuses the open item; the controller cannot approve it; pending → 409.
    expect((await call('DELETE', '/projects/shop/repos/lib', undefined, ctl)).body.error.details!.inbox_item_id).toBe(
      id,
    );
    expect((await call('POST', `/inbox/${id}/answer`, { option: 'approve' }, ctl)).status).toBe(403);
    const pending = await call('DELETE', '/projects/shop/repos/lib', undefined, ctl, id);
    expect([pending.status, pending.body.error.code]).toEqual([409, 'confirmation_pending']);

    expect((await call('POST', `/inbox/${id}/answer`, { option: 'approve' }, owner)).status).toBe(200);
    // The approval covers exactly this call: another repo, or another controller, is refused.
    const other = await call('DELETE', '/projects/shop/repos/docs', undefined, ctl, id);
    expect([other.status, other.body.error.code]).toEqual([409, 'confirmation_invalid']);
    expect((await call('DELETE', '/projects/shop/repos/lib', undefined, globalCtl, id)).body.error.code).toBe(
      'confirmation_invalid',
    );

    expect((await call('DELETE', '/projects/shop/repos/lib', undefined, ctl, id)).status).toBe(200);
    expect(repoNames()).not.toContain('lib');
    expect(item(id).status).toBe('resolved');
    // One use (VM-1035: the master executed it on approval): a repeat answers the stored result, nothing runs again.
    const repeat = await call('DELETE', '/projects/shop/repos/lib', undefined, ctl, id);
    expect(repeat.status).toBe(200);
    expect(mdb.repos.events.list({ types: ['repo.deleted'], limit: 10 })).toHaveLength(1);

    const activity = await call<{ items: ActivityEvent[] }>(
      'GET',
      '/activity?project=shop&limit=100',
      undefined,
      owner,
    );
    const byCtl = activity.body.items.filter((e) => e.actor === `controller:${project.id}`).map((e) => e.type);
    expect(byCtl).toEqual(expect.arrayContaining(['inbox.created', 'repo.deleted']));
  });

  it('a rejected or expired approval refuses the call; owners never confirm', async () => {
    const id = (await call('DELETE', '/projects/shop/repos/lib', undefined, ctl)).body.error.details!.inbox_item_id!;
    await call('POST', `/inbox/${id}/answer`, { option: 'reject', text: 'keep it' }, owner);
    const rejected = await call('DELETE', '/projects/shop/repos/lib', undefined, ctl, id);
    expect([rejected.status, rejected.body.error.code]).toEqual([403, 'confirmation_rejected']);

    const id2 = (await call('DELETE', '/projects/shop/repos/lib', undefined, ctl)).body.error.details!.inbox_item_id!;
    expect(id2).not.toBe(id);
    await call('POST', `/inbox/${id2}/answer`, { option: 'approve' }, owner);
    nowMs += 25 * 60 * 60 * 1000;
    expect((await call('DELETE', '/projects/shop/repos/lib', undefined, ctl, id2)).body.error.code).toBe(
      'confirmation_invalid',
    );

    expect((await call('DELETE', '/projects/shop/repos/lib', undefined, owner)).status).toBe(200);
  });

  it('a dry-run prune needs no confirmation, applying one does; nobody can raise a confirm item by hand', async () => {
    const dry = await call('POST', '/projects/shop/prune', { dry_run: true }, ctl);
    expect(dry.body.error?.code).not.toBe('confirmation_required');
    const apply = await call('POST', '/projects/shop/prune', { dry_run: false }, ctl);
    expect([apply.status, apply.body.error.code]).toEqual([409, 'confirmation_required']);

    const forged = await call(
      'POST',
      '/inbox',
      { type: 'approval', title: 'x', gate: 'confirm', project_id: project.id },
      owner,
    );
    expect(forged.status).toBe(400);
  });

  it('the global controller confirms MCP catalog changes; the item is global', async () => {
    const res = await call(
      'POST',
      '/mcp',
      { name: 'probe', transport: 'stdio', command: 'probe-mcp', providers: ['claude'] },
      globalCtl,
    );
    expect(res.body.error.code).toBe('confirmation_required');
    const id = res.body.error.details!.inbox_item_id!;
    expect(item(id)).toMatchObject({ project_id: null, created_by: 'controller:global' });
    expect(item(id).title).toBe('Confirm: Add an owner-defined MCP server (probe)');
    expect(item(id).context).toMatch(/^The Controller \(`controller:global`\) wants to/);
    await call('POST', `/inbox/${id}/answer`, { option: 'approve' }, owner);
    const ok = await call(
      'POST',
      '/mcp',
      { name: 'probe', transport: 'stdio', command: 'probe-mcp', providers: ['claude'] },
      globalCtl,
      id,
    );
    expect(ok.status).toBe(200);
  });
});
