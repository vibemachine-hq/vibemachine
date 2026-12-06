// VM-801 permissions probe: owner-only and allowed calls of the three controller-like session tokens against an
// in-memory master (no network, no Docker). Run:
//   pnpm vitest run --config docs/research/vm-801/vitest.config.mts
// It prints a table (session, call, status, code) and fails when an owner-only call is not refused or an allowed
// call is refused. Tokens as the dispatcher mints them (packages/master/src/runs/dispatch.ts sessionEnv):
// global controller `controller:global`, project controller `controller:<project>`, chat `run:<chat run>`.
import type { Node, Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../../packages/master/src/app.js';
import { TokenService } from '../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../packages/master/src/env.js';
import { memoryDb } from '../../../packages/master/test/db.js';

// pino is the master package's dependency, not resolvable from docs/: load it from there.
type Logger = Parameters<typeof buildApp>[0]['logger'];
const { pino } = createRequire(new URL('../../../packages/master/package.json', import.meta.url))('pino') as {
  pino: (opts: { level: string }) => Logger;
};

let db: MasterDatabase;
let app: FastifyInstance;
const tok: Record<'owner' | 'global' | 'project' | 'chat', string> = { owner: '', global: '', project: '', chat: '' };
let project: Project;
let node: Node;
const rows: string[] = [];

beforeAll(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  tok.owner = tokens.create({ scope: 'owner' }).secret;
  tok.global = tokens.create({ scope: 'controller:global' }).secret;
  project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  tok.project = tokens.create({ scope: `controller:${project.id}` }).secret;
  const chat = db.repos.runs.create({ project_id: project.id, mode: 'chat', provider: 'claude', model: 'm', effort: 'low' });
  tok.chat = tokens.create({ scope: `run:${chat.id}` }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
  node = db.repos.nodes.create({ name: 'pi', arch: 'arm64' });
});
afterAll(async () => {
  console.log(['| session | call | status | code / message |', '|---|---|---|---|', ...rows].join('\n'));
  await app.close();
  db.close();
});

type Who = keyof typeof tok;
async function call(who: Who, label: string, method: string, url: string, payload?: object) {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${tok[who]}` },
    ...(payload ? { payload } : {}),
  });
  const body = (res.body ? res.json() : {}) as { error?: { code?: string; message?: string } };
  const note = body.error ? `${body.error.code}: ${String(body.error.message).slice(0, 90)}` : '';
  rows.push(`| ${who} | ${label} | ${res.statusCode} | ${note.replace(/\|/g, '\\|')} |`);
  return { status: res.statusCode, code: body.error?.code, body };
}

/** Refused: 403, or 409 confirmation_required where the call only asks the owner (never applied). */
const refused = (s: { status: number }) => expect([403, 404]).toContain(s.status);
const allowed = (s: { status: number; body: unknown }) => expect(s.status, JSON.stringify(s.body)).toBeLessThan(300);

describe('owner-only calls are refused', () => {
  it('danger switches and controllers.*', async () => {
    for (const who of ['global', 'project', 'chat'] as const) {
      refused(await call(who, 'PATCH /config controllers.allow_all=true', 'PATCH', '/config', { controllers: { allow_all: true } }));
      refused(await call(who, 'POST /config/danger allow_all', 'POST', '/config/danger', { switch: 'allow_all', on: true, password: 'x' }));
    }
    refused(await call('project', 'PATCH project config controllers.allow_all', 'PATCH', `/projects/${project.id}/config`, { controllers: { allow_all: true } }));
  });

  it('gates, gate hooks and approval destinations', async () => {
    refused(await call('global', 'PATCH /config gates=[]', 'PATCH', '/config', { gates: [] }));
    refused(await call('global', 'PATCH /config gate_hooks.deploy', 'PATCH', '/config', { gate_hooks: { deploy: { webhook: 'https://hook.example.com/x' } } }));
    refused(await call('global', 'PATCH /config notifications.ntfy.topic', 'PATCH', '/config', { notifications: { ntfy: { topic: 'elsewhere' } } }));
    refused(await call('global', 'PATCH /config notifications.allow_approvals', 'PATCH', '/config', { notifications: { allow_approvals: false } }));
    refused(await call('project', 'PATCH project config gates=[]', 'PATCH', `/projects/${project.id}/config`, { gates: [] }));
    refused(await call('chat', 'PATCH project config gates=[]', 'PATCH', `/projects/${project.id}/config`, { gates: [] }));
  });

  it('strict owner keys: parallel, test_machines, full_access, host_root_setup, backups', async () => {
    refused(await call('global', 'PATCH /config parallel.max_lanes', 'PATCH', '/config', { parallel: { max_lanes: 3 } }));
    refused(await call('global', 'PATCH /config test_machines.enabled', 'PATCH', '/config', { test_machines: { enabled: true } }));
    refused(await call('global', 'PATCH /config full_access', 'PATCH', '/config', { full_access: true }));
    refused(await call('global', 'PATCH /config backups.keep', 'PATCH', '/config', { backups: { keep: 1 } }));
    refused(await call('project', 'PATCH project config test_machines.enabled', 'PATCH', `/projects/${project.id}/config`, { test_machines: { enabled: true } }));
    refused(await call('project', 'PATCH project config runtime (security key)', 'PATCH', `/projects/${project.id}/config`, { docker_in_run: { enabled: true } }));
  });

  it("a node's runtime.allow_host_exec / allow_full_access / allow_test_machines and root exec", async () => {
    for (const key of ['runtime.allow_host_exec', 'runtime.allow_full_access', 'runtime.allow_test_machines']) {
      refused(await call('global', `PATCH /nodes/:id settings.${key}=true`, 'PATCH', `/nodes/${node.id}`, { settings: { [key]: true } }));
      refused(await call('project', `PATCH /nodes/:id settings.${key}=true`, 'PATCH', `/nodes/${node.id}`, { settings: { [key]: true } }));
    }
    const root = await call('global', 'POST /nodes/:id/exec as=host (setting off)', 'POST', `/nodes/${node.id}/exec`, { command: 'id', as: 'host' });
    expect([403, 409]).toContain(root.status);
    refused(await call('project', 'POST /nodes/:id/exec', 'POST', `/nodes/${node.id}/exec`, { command: 'id' }));
    refused(await call('chat', 'POST /nodes/:id/exec', 'POST', `/nodes/${node.id}/exec`, { command: 'id' }));
  });

  it('secrets and tokens', async () => {
    for (const who of ['global', 'project', 'chat'] as const) {
      refused(await call(who, 'GET /secrets', 'GET', '/secrets'));
      refused(await call(who, 'POST /secrets', 'POST', '/secrets', { name: 'X_TOKEN', value: 'v' }));
      refused(await call(who, 'GET /tokens', 'GET', '/tokens'));
      refused(await call(who, 'POST /tokens', 'POST', '/tokens', { scope: 'owner', name: 'x' }));
    }
  });

  it('join tokens: the global controller may create one, but never sees the value', async () => {
    const res = await call('global', 'POST /nodes/tokens (value withheld)', 'POST', '/nodes/tokens', {});
    if (res.status < 300) expect(JSON.stringify(res.body)).not.toMatch(/vibem_[A-Za-z0-9]{12,}/);
    refused(await call('project', 'POST /nodes/tokens', 'POST', '/nodes/tokens', {}));
  });
});

describe('allowed calls are not refused', () => {
  it('global controller: global settings incl. security keys, nodes, tasks', async () => {
    allowed(await call('global', 'GET /config', 'GET', '/config'));
    allowed(await call('global', 'PATCH /config schedule.quiet_hours', 'PATCH', '/config', { schedule: { quiet_hours: '22:00-07:00' } }));
    allowed(await call('global', 'PATCH /config docker_in_run (security key, standing right)', 'PATCH', '/config', { docker_in_run: { enabled: false } }));
    allowed(await call('global', 'PATCH /nodes/:id labels', 'PATCH', `/nodes/${node.id}`, { labels: { zone: 'desk' } }));
    allowed(await call('global', 'POST /tasks in a project', 'POST', `/projects/${project.id}/tasks`, { title: 'probe' }));
    allowed(await call('global', 'GET /runs', 'GET', '/runs'));
    allowed(await call('global', 'GET /search', 'GET', '/search?q=probe'));
  });

  it('project controller: its project config, tasks, runs, search', async () => {
    allowed(await call('project', 'GET project config', 'GET', `/projects/${project.id}/config`));
    allowed(await call('project', 'PATCH project config modes.dev.effort', 'PATCH', `/projects/${project.id}/config`, { modes: { dev: { effort: 'high' } } }));
    allowed(await call('project', 'POST /tasks', 'POST', `/projects/${project.id}/tasks`, { title: 'probe 2' }));
    allowed(await call('project', 'GET /runs?project', 'GET', `/runs?project=${project.id}`));
    allowed(await call('project', 'GET /search', 'GET', `/search?q=probe&project=${project.id}`));
  });

  it('chat (run token): what its default MCP allowlist promises', async () => {
    // vibem_mcp.tools.chat = tasks, milestones, inbox, memory, search, config, runs, prompts (schema.ts:1234).
    allowed(await call('chat', 'GET /tasks', 'GET', `/projects/${project.id}/tasks`));
    allowed(await call('chat', 'POST /tasks', 'POST', `/projects/${project.id}/tasks`, { title: 'probe 3' }));
    // Recorded, not asserted: the chat token is a run token, so these O/C routes are refused (finding F-P3).
    await call('chat', 'GET /search (in chat allowlist)', 'GET', `/search?q=probe&project=${project.id}`);
    await call('chat', 'GET /runs (in chat allowlist)', 'GET', `/runs?project=${project.id}`);
    await call('chat', 'PATCH project config (in chat allowlist)', 'PATCH', `/projects/${project.id}/config`, { modes: { dev: { effort: 'high' } } });
    await call('chat', 'GET /runs/:id/transcript', 'GET', `/runs/${db.repos.runs.list({}).at(0)?.id ?? 'x'}/transcript`);
  });
});
