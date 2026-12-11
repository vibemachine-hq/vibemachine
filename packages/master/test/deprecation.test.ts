// Deprecated API routes (task VM-862, docs/COMPATIBILITY.md): `Deprecation`/`Sunset` headers on every answer, marked in
// OpenAPI and in the MCP tool description. No route is deprecated today, so the test marks one for its own run.
import { allMcpTools, buildOpenApi, resetMcpToolsCache, routes, type Deprecation } from '@vibem/shared';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

const DEP: Deprecation = {
  since_version: '0.4.0',
  since_date: '2026-12-06',
  removal_version: '0.6.0',
  removal_date: '2027-02-04',
  use: 'GET /projects/:id/tasks?filter[status]=…',
};
const route = routes.listTasks as { deprecated?: Deprecation };

// allMcpTools() caches its list per process; workers are reused across files (isolate: false, task VM-1490).
beforeAll(() => {
  route.deprecated = DEP;
  resetMcpToolsCache();
});
afterAll(() => {
  delete route.deprecated;
  resetMcpToolsCache();
});

describe('deprecated routes (task VM-862)', () => {
  it('answer with Deprecation and Sunset headers; other routes do not', async () => {
    const mdb = memoryDb();
    const tokens = new TokenService({ repos: mdb.repos });
    const owner = tokens.create({ scope: 'owner' }).secret;
    mdb.repos.projects.create({ slug: 'dep', name: 'Dep' });
    const app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
      git: new FakeGitProvider(),
    });
    try {
      const headers = { authorization: `Bearer ${owner}` };
      const res = await app.inject({ method: 'GET', url: '/api/v1/projects/dep/tasks', headers });
      expect(res.statusCode).toBe(200);
      expect(res.headers.deprecation).toBe(`@${Date.parse('2026-12-06T00:00:00Z') / 1000}`);
      expect(res.headers.sunset).toBe('Thu, 04 Feb 2027 00:00:00 GMT');
      // Errors carry them too: a client learns about it on any answer.
      const missing = await app.inject({ method: 'GET', url: '/api/v1/projects/nope/tasks', headers });
      expect(missing.statusCode).toBe(404);
      expect(missing.headers.sunset).toBe('Thu, 04 Feb 2027 00:00:00 GMT');
      const other = await app.inject({ method: 'GET', url: '/api/v1/projects/dep', headers });
      expect(other.headers.deprecation).toBeUndefined();
    } finally {
      await app.close();
      mdb.close();
    }
  });

  it('is marked in OpenAPI and in the MCP tool description', () => {
    const doc = buildOpenApi({ routes: [routes.listTasks as never, routes.getTask as never] });
    const list = doc.paths['/projects/{id}/tasks']!.get!;
    expect(list).toMatchObject({ deprecated: true, 'x-deprecation': DEP });
    expect(doc.paths['/tasks/{id}']!.get!.deprecated).toBeUndefined();
    const tool = allMcpTools().find((t) => t.operationId === 'listTasks')!;
    expect(tool.description).toMatch(/^DEPRECATED \(removed in v0\.6\.0, 2027-02-04; use GET \/projects/);
  });
});
