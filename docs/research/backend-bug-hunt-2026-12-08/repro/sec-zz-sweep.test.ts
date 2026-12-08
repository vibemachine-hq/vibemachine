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

it('sweep', { timeout: 200_000 }, async () => {
  const mdb = memoryDb();
  mdb.repos.owner.initialize('fake:pw-123456789');
  const tokens = new TokenService({ repos: mdb.repos });
  const A = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const B = mdb.repos.projects.create({ slug: 'blog', name: 'Blog' });
  const env = loadEnv({ VIBEM_ROLE: 'master' });
  const app: FastifyInstance = await buildApp({
    env, logger: pino({ level: 'silent' }), db: mdb, tokens,
    auth: new AuthService({ repos: mdb.repos, hasher: fakeHasher, trustedCidrs: env.trustedCidrs }),
    git: new FakeGitProvider(), now: () => Date.parse('2026-12-08T12:00:00Z'),
  });
  const owner = tokens.create({ scope: 'owner' }).secret;
  const mkRun = (p: string, mode: string) => mdb.repos.runs.create({ project_id: p, mode: mode as never, provider: 'claude', model: 'm', effort: 'low', status: 'running' });
  const runA = mkRun(A.id, 'dev');
  const ownerCall = async (method: string, url: string, payload?: object) => {
    const r = await app.inject({ method: method as never, url: `/api/v1${url}`, headers: { authorization: `Bearer ${owner}` }, ...(payload ? { payload } : {}) });
    return r.json() as any;
  };
  const taskA = await ownerCall('POST', '/projects/shop/tasks', { title: 'secret task A', type: 'feature' });
  const memA = await ownerCall('POST', '/projects/shop/memory', { kind: 'fact', title: 'secret mem A', body: 'x' });
  const inboxA = mdb.repos.inbox.create({ project_id: A.id, type: 'question', title: 'secret inbox A', options: [{ key: 'ok', label: 'OK' }] } as never);
  const msA = mdb.repos.milestones.create({ project_id: A.id, key: 'M1', title: 'one', order: 1 } as never);
  const ids: Record<string, string> = {
    projects: A.id, tasks: taskA.id ?? taskA.key, runs: runA.id, memory: memA.id, inbox: inboxA.id, confirmations: inboxA.id,
  };
  const subjects: Record<string, string> = {
    ctlB: tokens.create({ scope: `controller:${B.id}` }).secret,
    devB: tokens.create({ scope: `run:${mkRun(B.id, 'dev').id}` }).secret,
    researchB: tokens.create({ scope: `run:${mkRun(B.id, 'research').id}` }).secret,
    researchA: tokens.create({ scope: `run:${mkRun(A.id, 'research').id}` }).secret,
  };
  const out: string[] = [];
  const all: string[] = [JSON.stringify({ taskA, memA })];
  for (const [op, r] of Object.entries(routes) as [string, any][]) {
    if (!r.scopes.some((s: string) => s === 'run' || s === 'controller')) continue;
    const head = r.path.split('/')[1];
    const url = r.path.replace(/:([a-z_]+)/g, (_m: string, p: string) => {
      if (p === 'id') return ids[head] ?? A.id;
      if (p === 'mid') return msA.id;
      return 'x';
    });
    for (const [who, tok] of Object.entries(subjects)) {
     for (const extra of ['', '?q=secret', '?q=secret&type=task', '?since=30d', '?entity=task&id='+ids.tasks]) {
      if (extra && r.method !== 'GET') continue;
      if (who === 'researchA') continue;
      const q = extra;
      const res = await app.inject({ method: r.method, url: `/api/v1${url}${q}`, headers: { authorization: `Bearer ${tok}` }, ...(r.method !== 'GET' && r.method !== 'DELETE' ? { payload: {} } : {}) });
      const body = res.body.slice(0, 300);
      all.push(`${res.statusCode} ${who} ${r.method} ${url} ${body.slice(0,120)}`);
      const leak = res.statusCode < 300 && (res.body.includes(A.id) || res.body.includes('SHO-') || res.body.includes('secret '));
      if (leak || res.statusCode >= 500) out.push(`${res.statusCode} ${who} ${r.method} ${url}${q} ${op} :: ${body}`);
     }
    }
  }
  writeFileSync('/tmp/sec/sweep.txt', out.join('\n'));
  writeFileSync('/tmp/sec/all.txt', all.join('\n'));
  await app.close();
  mdb.close();
});
