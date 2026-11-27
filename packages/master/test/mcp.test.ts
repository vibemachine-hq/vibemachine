// MCP catalog (task 40): built-ins seeded once (owner edits kept), list/show, servers a project's mode gets.
import type { McpServer, ProjectMcp } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { BUILTIN_MCP, seedMcpCatalog } from '../src/mcp/index.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;

beforeEach(async () => {
  db = memoryDb();
  tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
});
afterEach(async () => {
  await app.close();
  db.close();
});

const get = async <T>(url: string, token = owner) => {
  const res = await app.inject({ method: 'GET', url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` } });
  return { status: res.statusCode, body: res.json() as T };
};

describe('MCP catalog (task 40)', () => {
  it('seeds the run image servers once and keeps owner edits', async () => {
    const list = await get<{ items: McpServer[] }>('/mcp');
    expect(list.status).toBe(200);
    expect(list.body.items.map((m) => m.name)).toEqual([
      'chrome-devtools',
      'context7',
      'deepwiki',
      'fetch',
      'gitea',
      'playwright',
      'vibem',
    ]);
    expect(list.body.items.every((m) => m.builtin)).toBe(true);
    const gitea = await get<McpServer>('/mcp/gitea');
    expect(gitea.body).toMatchObject({
      transport: 'stdio',
      command: 'gitea-mcp',
      env: { GITEA_HOST: '${VIBEM_GITEA_URL}', GITEA_ACCESS_TOKEN: '${VIBEM_GIT_TOKEN}' },
      providers: ['claude', 'codex'],
    });
    expect((await get<McpServer>('/mcp/fetch')).body.providers).toEqual(['codex']);
    expect((await get('/mcp/nope')).status).toBe(404);
    // An owner edit survives the next seeding (master restart).
    db.repos.mcpCatalog.update('context7', { args: ['--api-key-free'] });
    expect(seedMcpCatalog(db.repos)).toEqual([]);
    expect(db.repos.mcpCatalog.get('context7')!.args).toEqual(['--api-key-free']);
    db.repos.mcpCatalog.delete('deepwiki');
    expect(seedMcpCatalog(db.repos)).toEqual(['deepwiki']);
    expect(BUILTIN_MCP.every((m) => !JSON.stringify(m).match(/token["']?\s*:\s*["'][^$]/i))).toBe(true);
  });

  it('a project mode gets exactly the servers of its effective config, in order, filtered by provider', async () => {
    const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
    // Global defaults (SPEC §5): dev [context7, gitea], test [playwright, gitea], merge [].
    const dev = await get<ProjectMcp>('/projects/demo/mcp?mode=dev');
    expect(dev.status, JSON.stringify(dev.body)).toBe(200);
    expect(dev.body.servers.map((s) => s.name)).toEqual(['context7', 'gitea']);
    expect((await get<ProjectMcp>('/projects/demo/mcp?mode=merge')).body.servers).toEqual([]);
    // Project override: test gets fetch + a server that is not in the catalog.
    db.repos.projects.update(project.id, {
      config_overrides: { mcp: { test: ['playwright', 'fetch', 'custom-thing'] } },
    } as never);
    const claude = await get<ProjectMcp>('/projects/demo/mcp?mode=test&provider=claude');
    expect(claude.body).toMatchObject({ missing: ['custom-thing'], not_for_provider: ['fetch'] });
    expect(claude.body.servers.map((s) => s.name)).toEqual(['playwright']);
    const codex = await get<ProjectMcp>('/projects/demo/mcp?mode=test&provider=codex');
    expect(codex.body.servers.map((s) => s.name)).toEqual(['playwright', 'fetch']);
    expect((await get('/projects/demo/mcp?mode=nightly')).status).toBe(400);
    expect((await get('/projects/nope/mcp?mode=dev')).status).toBe(404);
    // Scopes: project controller of the project yes, of another project no; /mcp is owner/global controller.
    const other = db.repos.projects.create({ slug: 'other', name: 'Other' });
    expect(
      (await get('/projects/demo/mcp?mode=dev', tokens.create({ scope: `controller:${project.id}` }).secret)).status,
    ).toBe(200);
    expect(
      (await get('/projects/demo/mcp?mode=dev', tokens.create({ scope: `controller:${other.id}` }).secret)).status,
    ).toBe(403);
    expect((await get('/mcp', tokens.create({ scope: `controller:${project.id}` }).secret)).status).toBe(403);
  });
});
