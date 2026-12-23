// The tool-list API (SPEC §17.32.1, task VM-872): GET/POST /tools/list and POST /tools/requests through the real
// routes — owner and global controller curate the global list, a project controller edits only its own project's
// list (also when it names no project), run tokens may only request. The legacy /packages lists confine project
// controllers the same way (task VM-895).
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

describe('legacy /packages lists (task VM-895)', () => {
  it('a project controller without project edits its own project list, never packages.shared', async () => {
    const add = await call('POST', '/packages', ctl, { attrs: ['jq'] });
    expect(add.statusCode).toBe(200);
    expect(add.json()).toEqual({ scope: 'project:shop', wanted: ['jq'] });
    expect(mdb.repos.config.get()?.data ?? {}).toEqual({});
    mdb.repos.config.put({ packages: { shared: ['ripgrep'] } });
    const rm = await call('POST', '/packages/remove', ctl, { attrs: ['ripgrep', 'jq'] });
    expect(rm.json()).toEqual({ scope: 'project:shop', wanted: [] });
    expect(mdb.repos.config.get()?.data).toEqual({ packages: { shared: ['ripgrep'] } });
    expect((await call('POST', '/packages', ctl, { attrs: ['jq'], project: other.slug })).statusCode).toBe(403);
  });

  it('refuses another project in the body whatever the query names (VM-2228)', async () => {
    const listOf = () =>
      (mdb.repos.projects.get(other.id)?.config_overrides as { packages?: { project?: string[] } }).packages?.project;
    await call('POST', '/packages', owner, { attrs: ['ripgrep'], project: other.slug });
    expect(listOf()).toEqual(['ripgrep']);
    for (const query of ['', `?project=${project.slug}`, `?project=${project.id}`]) {
      const add = await call('POST', `/packages${query}`, ctl, { attrs: ['jq'], project: other.slug });
      const rm = await call('POST', `/packages/remove${query}`, ctl, { attrs: ['ripgrep'], project: other.slug });
      expect([add.statusCode, rm.statusCode, listOf()]).toEqual([403, 403, ['ripgrep']]);
    }
    const own = await call('POST', `/packages?project=${project.slug}`, ctl, { attrs: ['jq'] });
    expect(own.json()).toEqual({ scope: 'project:shop', wanted: ['jq'] });
  });

  it('the owner and the global controller still edit the shared list', async () => {
    expect((await call('POST', '/packages', owner, { attrs: ['jq'] })).json()).toEqual({
      scope: 'shared',
      wanted: ['jq'],
    });
    expect((await call('POST', '/packages', globalCtl, { attrs: ['hello'] })).json()).toEqual({
      scope: 'shared',
      wanted: ['jq', 'hello'],
    });
  });
});

describe('POST /tools/migrate (task VM-873)', () => {
  it('owner only; a body without dry_run is a dry run', async () => {
    mdb.repos.config.put({ packages: { shared: ['hello'] } });
    expect((await call('POST', '/tools/migrate', globalCtl, {})).statusCode).toBe(403);
    expect((await call('POST', '/tools/migrate', ctl, {})).statusCode).toBe(403);
    const dry = await call('POST', '/tools/migrate', owner, {});
    expect(dry.statusCode).toBe(200);
    expect(dry.json()).toMatchObject({ dry_run: true, applied: false, custom_added: ['hello'] });
    expect(mdb.repos.config.get()?.data).toEqual({ packages: { shared: ['hello'] } });
    const applied = await call('POST', '/tools/migrate', owner, { dry_run: false });
    expect(applied.json()).toMatchObject({ applied: true });
    expect(mdb.repos.config.get()?.data).toMatchObject({ tools: { preinstall: ['hello'] } });
  });
});
