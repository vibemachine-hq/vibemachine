// Settings that name entities (task VM-124): unknown MCP servers/skills refused on save, unknown secrets saved with a
// warning, GET /config/check lists dangling names of every layer, defaults name only built-ins.
import { CONFIG_REFS, DEFAULT_CONFIG, refNamesAt, refPathMatches, refPathsIn, type Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { BUILTIN_MCP } from '../src/mcp/index.js';
import { SECRET_SETTING_PATHS } from '../src/secrets/inline.js';
import { BUILTIN_SKILLS } from '../src/skills/builtin.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let project: Project;

beforeEach(async () => {
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db: mdb, tokens });
  await app.ready();
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function call(method: 'GET' | 'PATCH' | 'POST' | 'DELETE', url: string, payload?: object) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
}

describe('config references (task VM-124)', () => {
  it('every secret setting path is in the registry; defaults name only built-in MCP servers and skills', () => {
    for (const path of SECRET_SETTING_PATHS) {
      expect(
        CONFIG_REFS.some((r) => r.kind === 'secret' && refPathMatches(r.path, path)),
        path,
      ).toBe(true);
    }
    const builtin = {
      mcp: new Set(BUILTIN_MCP.map((m) => m.name)),
      skill: new Set(BUILTIN_SKILLS.map((s) => s.name)),
    };
    for (const ref of CONFIG_REFS.filter((r) => r.kind === 'mcp' || r.kind === 'skill')) {
      for (const path of refPathsIn(DEFAULT_CONFIG, ref.path)) {
        for (const name of refNamesAt(DEFAULT_CONFIG, path)) {
          expect(builtin[ref.kind as 'mcp' | 'skill'].has(name), `${path}: ${name}`).toBe(true);
        }
      }
    }
  });

  it('refuses unknown MCP servers and skills with the paths; saves an unknown secret with a warning', async () => {
    const mcp = await call('PATCH', '/config', { mcp: { dev: ['context7', 'no-such-mcp'] } });
    expect(mcp.status).toBe(400);
    expect(JSON.stringify(mcp.body)).toContain('mcp.dev: unknown mcp no-such-mcp');
    const skill = await call('PATCH', `/projects/${project.id}/config`, { skills: { test: ['ghost-skill'] } });
    expect(skill.status).toBe(400);
    expect(JSON.stringify(skill.body)).toContain('skills.test: unknown skill ghost-skill');
    expect((await call('PATCH', '/config', { mcp: { dev: ['context7', 'fetch'] } })).status).toBe(200);
    expect((await call('PATCH', '/config', { skills: { dev: ['vibem-protocol', 'ui-testing'] } })).status).toBe(200);
    const secret = await call('PATCH', '/config', { controllers: { danger_companion_credential: 'COMPANION_LATER' } });
    expect(secret.status).toBe(200);
    expect(secret.body.warnings).toEqual([
      'controllers.danger_companion_credential: unknown secret COMPANION_LATER (saved; it works once that secret exists)',
    ]);
  });

  it('danger repos name projects: a known slug saves cleanly, an unknown one with a warning (VM-561)', async () => {
    const ok = await call('PATCH', '/config', { controllers: { danger_repos: ['alpha'] } });
    expect(ok.status).toBe(200);
    expect(ok.body.warnings ?? []).toEqual([]);
    const gone = await call('PATCH', '/config', { controllers: { danger_repos: ['alpha', 'ghost'] } });
    expect(gone.status).toBe(200);
    expect(gone.body.warnings).toEqual([
      'controllers.danger_repos: unknown project ghost (saved; it works once that project exists)',
    ]);
  });

  it('GET /config/check lists dangling names of every layer', async () => {
    expect((await call('GET', '/config/check')).body).toEqual({ dangling: [] });
    // Stored before VM-124 (or by a history revert).
    mdb.repos.config.put({
      mcp: { dev: ['context7', 'gone-mcp'] },
      controllers: { danger_companion_credential: 'NOPE' },
    });
    // VM-1733: an explicit list still naming the retired built-in file-bug (no custom skill of that name) is dangling.
    mdb.repos.projects.update(project.id, {
      config_overrides: {
        skills: { dev: ['vibem-protocol', 'gone-skill'], controller: ['roadmap-planning', 'file-bug'] },
      },
    });
    expect((await call('GET', '/config/check')).body).toEqual({
      dangling: [
        {
          layer: 'global',
          project_id: null,
          path: 'controllers.danger_companion_credential',
          kind: 'secret',
          names: ['NOPE'],
        },
        { layer: 'global', project_id: null, path: 'mcp.dev', kind: 'mcp', names: ['gone-mcp'] },
        { layer: 'alpha', project_id: project.id, path: 'skills.dev', kind: 'skill', names: ['gone-skill'] },
        { layer: 'alpha', project_id: project.id, path: 'skills.controller', kind: 'skill', names: ['file-bug'] },
      ],
    });
  });
});

describe('deleting an entity clears it from every layer (task VM-234)', () => {
  const md = (name: string) => `---\nname: ${name}\ndescription: What ${name} does. Use when testing.\n---\n\nBody.\n`;
  const health = () => mdb.repos.inbox.list({ status: 'open', type: 'health' });

  it('an MCP server leaves every mcp list; the event lists the layers; an emptied list raises one item', async () => {
    expect(
      (await call('POST', '/mcp', { name: 'docs-search', transport: 'http', url: 'https://docs.example.com/mcp' }))
        .status,
    ).toBe(200);
    expect((await call('PATCH', '/config', { mcp: { dev: ['context7', 'docs-search'] } })).status).toBe(200);
    expect((await call('PATCH', `/projects/${project.id}/config`, { mcp: { test: ['docs-search'] } })).status).toBe(
      200,
    );
    expect((await call('DELETE', '/mcp/docs-search')).status).toBe(200);
    expect(mdb.repos.config.get()?.data).toMatchObject({ mcp: { dev: ['context7'] } });
    expect(mdb.repos.projects.get(project.id)?.config_overrides).toEqual({ mcp: { test: [] } });
    expect(mdb.repos.events.list({ type: 'mcp.deleted' })[0]).toMatchObject({
      summary: 'MCP server deleted docs-search (removed from mcp lists in global, alpha)',
      data: { name: 'docs-search', config: ['global', 'alpha'] },
    });
    expect(health().map((i) => i.title)).toEqual(['Settings lost mcp docs-search in alpha']);
    expect((await call('GET', '/config/check')).body).toEqual({ dangling: [] });
  });

  it('a skill leaves the lists where nothing else answers to its name', async () => {
    const global = (await call('POST', '/skills', { content: md('release-notes') })).body as { id: string };
    const own = (await call('POST', '/skills', { project: 'alpha', content: md('release-notes') })).body as {
      id: string;
    };
    const beta = mdb.repos.projects.create({ slug: 'beta', name: 'Beta' });
    mdb.repos.config.put({ skills: { dev: ['vibem-protocol', 'release-notes'] } });
    mdb.repos.projects.update(project.id, { config_overrides: { skills: { dev: ['release-notes'] } } });
    mdb.repos.projects.update(beta.id, { config_overrides: { skills: { test: ['release-notes'] } } });
    // The project's own copy goes: the global skill still answers there.
    expect((await call('DELETE', `/skills/${own.id}`)).status).toBe(200);
    expect(mdb.repos.projects.get(project.id)?.config_overrides).toEqual({ skills: { dev: ['release-notes'] } });
    // The global one goes: every layer loses the name.
    expect((await call('DELETE', `/skills/${global.id}`)).status).toBe(200);
    expect(mdb.repos.config.get()?.data).toEqual({ skills: { dev: ['vibem-protocol'] } });
    expect(mdb.repos.projects.get(project.id)?.config_overrides).toEqual({ skills: { dev: [] } });
    expect(mdb.repos.projects.get(beta.id)?.config_overrides).toEqual({ skills: { test: [] } });
    expect(mdb.repos.events.list({ type: 'skill.deleted' })[0]).toMatchObject({
      data: { name: 'release-notes', config: ['global', 'alpha', 'beta'] },
    });
  });

  it('a secret is cleared from the settings naming it (the default applies again)', async () => {
    expect(
      (await call('POST', '/secrets', { name: 'NTFY_TOKEN', value: 'tk_abcdefghijklmnopqrstuvwxyz' })).status,
    ).toBe(201);
    expect(
      (await call('PATCH', '/config', { controllers: { danger_companion_credential: 'NTFY_TOKEN' } })).body.warnings,
    ).toBeUndefined();
    expect((await call('DELETE', '/secrets/NTFY_TOKEN')).status).toBe(200);
    expect(mdb.repos.config.get()?.data).toEqual({ controllers: {} });
    expect(mdb.repos.events.list({ type: 'secret.deleted' })[0]).toMatchObject({
      summary: 'secret NTFY_TOKEN deleted (cleared in the settings of global)',
      data: { name: 'NTFY_TOKEN', config: ['global'] },
    });
    expect(health().map((i) => i.title)).toEqual(['Settings lost secret NTFY_TOKEN']);
  });
});
