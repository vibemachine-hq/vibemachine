// The tool-list API (SPEC §17.32.1, task VM-872): GET/POST /tools/list and POST /tools/requests through the real
// routes — owner and global controller curate the global list, a project controller edits only its own project's
// list (also when it names no project), run tokens may only request.
import type { Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let ctl: string;
let globalCtl: string;
let runSecret: string;
let project: Project;
let other: Project;

beforeEach(async () => {
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  other = mdb.repos.projects.create({ slug: 'blog', name: 'Blog' });
  ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
  globalCtl = tokens.create({ scope: 'controller:global' }).secret;
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  runSecret = tokens.create({ scope: `run:${run.id}` }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db: mdb, tokens });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

const call = (method: 'GET' | 'POST', url: string, token: string, payload?: object) =>
  app.inject({ method, url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` }, payload });

describe('tool-list routes (task VM-872)', () => {
  it('owner and global controller curate the global list; a non-catalog package becomes a custom entry', async () => {
    const r = await call('POST', '/tools/list', owner, { add: ['jq', 'hello'] });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ scope: 'global', custom_added: ['hello'] });
    const g = await call('POST', '/tools/list', globalCtl, { add: ['nix:cowsay'], remove: ['jq'] });
    expect(g.json()).toMatchObject({ custom_added: ['cowsay'] });
    const list = await call('GET', '/tools/list', owner);
    expect(list.json().entries.map((e: { entry: string }) => e.entry)).toEqual(['hello', 'cowsay']);
  });

  it('a project controller edits its own list, also without naming the project, and never the global one', async () => {
    const r = await call('POST', '/tools/list', ctl, { add: ['hello'] });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ scope: 'project', project_id: project.id, custom_added: [] });
    expect(mdb.repos.projects.get(project.id)?.config_overrides).toEqual({ tools: { project: ['nix:hello'] } });
    expect(mdb.repos.config.get()?.data ?? {}).toEqual({});
    expect((await call('POST', '/tools/list', ctl, { add: ['jq'], project: other.slug })).statusCode).toBe(403);
    expect((await call('GET', `/tools/list?project=${project.slug}`, ctl)).json().entries).toHaveLength(1);
  });

  it('run tokens may request tools but not edit lists', async () => {
    expect((await call('POST', '/tools/list', runSecret, { add: ['jq'] })).statusCode).toBe(403);
    mdb.repos.config.put({ packages: { catalog: ['jq'] } });
    const r = await call('POST', '/tools/requests', runSecret, { attrs: ['jq'] });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ status: 'installing', project: 'shop' });
    expect(mdb.repos.projects.get(project.id)?.config_overrides).toEqual({ tools: { project: ['jq'] } });
  });

  it('tools.agent_policy is an owner-only security key like packages.agent_policy', async () => {
    const r = await app.inject({
      method: 'PATCH',
      url: `/api/v1/projects/${project.id}/config`,
      headers: { authorization: `Bearer ${ctl}` },
      payload: { tools: { agent_policy: 'allow' } },
    });
    expect(r.statusCode).toBe(403);
  });
});
