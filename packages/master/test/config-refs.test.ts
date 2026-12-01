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

async function call(method: 'GET' | 'PATCH', url: string, payload?: object) {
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
    const secret = await call('PATCH', '/config', {
      notifications: { telegram: { bot_token_secret: 'TELEGRAM_LATER' } },
    });
    expect(secret.status).toBe(200);
    expect(secret.body.warnings).toEqual([
      'notifications.telegram.bot_token_secret: unknown secret TELEGRAM_LATER (saved; it works once that secret exists)',
    ]);
  });

  it('GET /config/check lists dangling names of every layer', async () => {
    expect((await call('GET', '/config/check')).body).toEqual({ dangling: [] });
    // Stored before VM-124 (or by a history revert).
    mdb.repos.config.put({ mcp: { dev: ['context7', 'gone-mcp'] }, notifications: { ntfy: { token_secret: 'NOPE' } } });
    mdb.repos.projects.update(project.id, { config_overrides: { skills: { dev: ['vibem-protocol', 'gone-skill'] } } });
    expect((await call('GET', '/config/check')).body).toEqual({
      dangling: [
        { layer: 'global', project_id: null, path: 'notifications.ntfy.token_secret', kind: 'secret', names: ['NOPE'] },
        { layer: 'global', project_id: null, path: 'mcp.dev', kind: 'mcp', names: ['gone-mcp'] },
        { layer: 'alpha', project_id: project.id, path: 'skills.dev', kind: 'skill', names: ['gone-skill'] },
      ],
    });
  });
});
