import { routes } from '../../../../packages/shared/src/api/routes.js';
import type { FastifyInstance } from 'fastify';
import { writeFileSync } from 'node:fs';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { AuthService, type PasswordHasher } from '../../../../packages/master/src/auth/index.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const fakeHasher: PasswordHasher = { hash: async (p) => `fake:${p}`, verify: async (h, p) => h === `fake:${p}` };

it('fuzz', { timeout: 280_000 }, async () => {
  let clock = Date.parse('2026-12-08T12:00:00Z');
  const mdb = memoryDb();
  mdb.repos.owner.initialize('fake:pw-123456789');
  const tokens = new TokenService({ repos: mdb.repos });
  const A = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const env = loadEnv({ VIBEM_ROLE: 'master' });
  const app: FastifyInstance = await buildApp({
    env, logger: pino({ level: 'silent' }), db: mdb, tokens,
    auth: new AuthService({ repos: mdb.repos, hasher: fakeHasher, trustedCidrs: env.trustedCidrs }),
    git: new FakeGitProvider(), now: () => (clock += 50),
  });
  const owner = tokens.create({ scope: 'owner' }).secret;
  const run = mdb.repos.runs.create({ project_id: A.id, mode: 'dev', provider: 'claude', model: 'm', effort: 'low', status: 'running' } as never);
  const task = mdb.repos.tasks.create({ project_id: A.id, title: 't', created_by: 'owner' } as never);
  const ids: Record<string, string> = { projects: 'shop', tasks: task.id, runs: run.id };
  const out: string[] = [];
  const hist: Record<number, number> = {};
  const SKIP = new Set(['authLogout']);
  for (const [op, r] of Object.entries(routes) as [string, any][]) {
    if (SKIP.has(op) || r.path.includes('/ws')) continue;
    const head = r.path.split('/')[1];
    for (const pv of ['real', '%2e%2e', 'x'.repeat(300), '%00']) {
      const url = r.path.replace(/:([a-z_]+)/g, (_m: string, p: string) => (pv === 'real' && p === 'id' ? ids[head] ?? 'x' : pv === 'real' ? 'x' : pv));
      const variants: { q: string; payload?: unknown }[] = r.method === 'GET'
        ? [{ q: '' }, { q: '?limit=-1' }, { q: '?limit=99999999' }, { q: '?cursor=%%%' }, { q: '?since=garbage&until=1' }, { q: '?filter[x]=1&sort=-zz' }, { q: '?project=nope' }]
        : [{ q: '', payload: {} }, { q: '', payload: [] }, { q: '', payload: { name: 1, title: [], project: {}, text: null } }];
      for (const v of variants) {
        const res = await app.inject({
          method: r.method, url: `/api/v1${url}${v.q}`,
          headers: { authorization: `Bearer ${owner}`, ...(v.payload !== undefined ? { 'content-type': 'application/json' } : {}) },
          ...(v.payload !== undefined ? { payload: JSON.stringify(v.payload) } : {}),
        });
        hist[res.statusCode] = (hist[res.statusCode] ?? 0) + 1;
        if (res.statusCode === 429 && out.length < 3) out.push("429 " + r.method + " " + url + " " + res.body.slice(0,200));
        if (res.statusCode >= 500) out.push(`${res.statusCode} ${r.method} ${url.slice(0, 80)}${v.q} ${JSON.stringify(v.payload)} ${op} :: ${res.body.slice(0, 200)}`);
      }
      if (pv !== 'real' && !r.path.includes(':')) break;
    }
  }
  writeFileSync("/tmp/sec/fuzz.txt", out.join("\n") + "\n" + JSON.stringify(hist));
  await app.close();
  mdb.close();
});
