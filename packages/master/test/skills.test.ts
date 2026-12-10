// Skills library (task 145, SPEC §13.2): built-ins, global and project skills, overrides (project > global >
// built-in), scopes for controllers, versions in the entity history, config skills.<mode> and the run payload.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectSkill, Skill } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { BUILTIN_SKILLS } from '../src/skills/builtin.js';
import { SkillService } from '../src/skills/service.js';
import { memoryDb } from './db.js';

const md = (name: string, description = `What ${name} does. Use when testing.`, body = 'Body.') =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;

const BUILTINS = [{ name: 'vibem-protocol', content: md('vibem-protocol', 'Built-in protocol.') }];

describe('SkillService (task 145)', () => {
  let db: MasterDatabase;
  let svc: SkillService;
  beforeEach(() => {
    db = memoryDb();
    svc = new SkillService({ repos: db.repos, builtins: BUILTINS });
  });
  afterEach(() => db.close());

  it('lists built-ins; a project override of a built-in wins for that project only', () => {
    const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const cafe = db.repos.projects.create({ slug: 'cafe', name: 'Cafe' });
    expect(svc.list({}, null).map((s) => s.id)).toEqual(['builtin:vibem-protocol']);
    const override = svc.create({ project: 'shop', content: md('vibem-protocol', 'Shop flavour.') }, null, 'owner');
    expect(override).toMatchObject({ scope: 'project', overrides_builtin: true, project_id: shop.id });
    const shopRun = svc.forRun(shop, 'dev');
    expect(shopRun.skills).toEqual([{ name: 'vibem-protocol', content: override.content, files: {} }]);
    expect(shopRun.stamps).toEqual([`vibem-protocol@${override.hash}`]);
    expect(svc.forRun(cafe, 'dev').skills[0]!.content).toContain('Built-in protocol.');
    const listed = svc.forProject('shop').find((s) => s.name === 'vibem-protocol')!;
    expect(listed).toMatchObject({
      scope: 'project',
      shadows: ['builtin'],
      modes: ['dev', 'test', 'merge', 'research', 'design'],
    });
    expect(listed.tokens_always).toBeGreaterThan(0);
    // Removing the override brings the built-in back.
    svc.delete(override.id, null, 'owner');
    expect(svc.forRun(shop, 'dev').skills[0]!.content).toContain('Built-in protocol.');
  });

  it('a global skill is used when a mode enables it; unknown names are reported as missing', () => {
    const shop = db.repos.projects.create({
      slug: 'shop',
      name: 'Shop',
      config_overrides: { skills: { dev: ['deploy-notes', 'nope'] } },
    });
    svc.create({ content: md('deploy-notes'), files: { 'ref/steps.md': '1. build' } }, null, 'owner');
    const run = svc.forRun(shop, 'dev');
    expect(run.skills.map((s) => s.name)).toEqual(['deploy-notes']);
    expect(run.skills[0]!.files).toEqual({ 'ref/steps.md': '1. build' });
    expect(run.missing).toEqual(['nope']);
    expect(svc.forRun(shop, 'test').skills.map((s) => s.name)).toEqual(['vibem-protocol']);
  });

  it('a global controller session also gets the global-only skills unless its project lists its own (task 146)', () => {
    const all = new SkillService({
      repos: db.repos,
      builtins: ['roadmap-planning', 'project-setup', 'node-and-accounts'].map((n) => ({ name: n, content: md(n) })),
    });
    const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const internal = { ...db.repos.projects.create({ slug: 'global-controller', name: 'Global controller' }) };
    const names = (p: Parameters<SkillService['forRun']>[0], mode: 'controller' | 'chat') =>
      all.forRun(p, mode).skills.map((s) => s.name);
    expect(names(shop, 'controller')).toEqual(['roadmap-planning']);
    expect(names({ ...internal, internal: true }, 'controller')).toEqual([
      'roadmap-planning',
      'project-setup',
      'node-and-accounts',
    ]);
    expect(names({ ...internal, internal: true }, 'chat')).toEqual([]);
    const own = { ...internal, internal: true, config_overrides: { skills: { controller: ['project-setup'] } } };
    expect(names(own, 'controller')).toEqual(['project-setup']);
  });

  it('the shipped file-bug skill reaches project controllers and the global controller, once (VM-890)', () => {
    const shipped = new SkillService({ repos: db.repos, builtins: BUILTIN_SKILLS });
    const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const internal = { ...db.repos.projects.create({ slug: 'global-controller', name: 'Global controller' }) };
    const project = shipped.forRun(shop, 'controller');
    const global = shipped.forRun({ ...internal, internal: true }, 'controller');
    expect(project.missing).toEqual([]);
    expect(global.missing).toEqual([]);
    expect(project.skills.map((s) => s.name)).toContain('file-bug');
    expect(global.skills.filter((s) => s.name === 'file-bug')).toHaveLength(1);
    const body = global.skills.find((s) => s.name === 'file-bug')!.content;
    for (const step of ['Reproduce', 'Evidence', 'Code', 'Duplicates', 'File', 'Tell the owner']) {
      expect(body).toMatch(new RegExp(`^## \\d\\. ${step}`, 'm'));
    }
    // VM-1427: the code step is optional, the run on the bug finds the code.
    expect(body).toMatch(/^## 3\. Code \(only when the evidence does not show the cause\)$/m);
    expect(body).not.toContain('read the code');
    expect(body).toContain('-d @<file>');
    expect(body).toContain('vibem task attach <KEY> <file> -p <project>');
    // Dev runs do not carry it.
    expect(shipped.forRun(shop, 'dev').skills.map((s) => s.name)).not.toContain('file-bug');
    // The global controller keeps it when the owner's global skills.controller list leaves it out.
    db.repos.config.put({ skills: { controller: ['roadmap-planning'] } });
    expect(shipped.forRun(shop, 'controller').skills.map((s) => s.name)).toEqual(['roadmap-planning']);
    expect(shipped.forRun({ ...internal, internal: true }, 'controller').skills.map((s) => s.name)).toContain(
      'file-bug',
    );
  });

  it('the shipped pipeline-planning skill reaches project controllers and the global controller (VM-992)', () => {
    const shipped = new SkillService({ repos: db.repos, builtins: BUILTIN_SKILLS });
    const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const internal = { ...db.repos.projects.create({ slug: 'global-controller', name: 'Global controller' }) };
    expect(shipped.forRun(shop, 'controller').skills.map((s) => s.name)).toContain('pipeline-planning');
    const global = shipped.forRun({ ...internal, internal: true }, 'controller');
    expect(global.missing).toEqual([]);
    expect(global.skills.filter((s) => s.name === 'pipeline-planning')).toHaveLength(1);
    for (const mode of ['dev', 'test', 'chat'] as const) {
      expect(
        shipped.forRun(shop, mode).skills.map((s) => s.name),
        mode,
      ).not.toContain('pipeline-planning');
    }
    // The global controller keeps it when the owner's global skills.controller list leaves it out.
    db.repos.config.put({ skills: { controller: ['roadmap-planning'] } });
    expect(shipped.forRun({ ...internal, internal: true }, 'controller').skills.map((s) => s.name)).toContain(
      'pipeline-planning',
    );
  });

  it('validates the SKILL.md frontmatter, names per scope and the rename rule', () => {
    db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    expect(() => svc.create({ content: 'no frontmatter' }, null, 'owner')).toThrow(/frontmatter/);
    expect(() => svc.create({ content: '---\nname: x\n---\n' }, null, 'owner')).toThrow(/description/);
    expect(() => svc.create({ content: md('Bad_Name') }, null, 'owner')).toThrow(/invalid skill name/);
    const s = svc.create({ content: md('notes') }, null, 'owner');
    expect(() => svc.create({ content: md('notes') }, null, 'owner')).toThrow(/already exists globally/);
    // The same name in a project is an override, not a clash.
    expect(svc.create({ project: 'shop', content: md('notes') }, null, 'owner').scope).toBe('project');
    // A different frontmatter name is a rename now (task VM-104); a taken one is 409.
    svc.create({ content: md('other') }, null, 'owner');
    expect(() => svc.patch(s.id, { content: md('other') }, undefined, null, 'owner')).toThrow(/already exists/);
    expect(() => svc.patch('builtin:vibem-protocol', { content: md('vibem-protocol') }, undefined, null, 'o')).toThrow(
      /read-only/,
    );
  });

  it('renames a skill: frontmatter rewritten, config lists follow, project overrides of the old name keep theirs (VM-104)', () => {
    const shop = db.repos.projects.create({
      slug: 'shop',
      name: 'Shop',
      config_overrides: { skills: { dev: ['notes', 'x'] } },
    });
    const cafe = db.repos.projects.create({
      slug: 'cafe',
      name: 'Cafe',
      config_overrides: { skills: { test: ['notes'] } },
    });
    db.repos.config.put({ skills: { controller: ['notes'] } });
    const g = svc.create({ content: md('notes', 'Global notes.') }, null, 'owner');
    // Cafe has its own `notes`: its list keeps naming that one.
    const own = svc.create({ project: 'cafe', content: md('notes', 'Cafe notes.') }, null, 'owner');
    const renamed = svc.patch(g.id, { name: 'release-notes' }, undefined, null, 'owner');
    expect(renamed.name).toBe('release-notes');
    expect(renamed.content).toContain('name: release-notes');
    expect(renamed.content).toContain('description: Global notes.');
    expect(db.repos.config.get()!.data).toEqual({ skills: { controller: ['release-notes'] } });
    expect(db.repos.projects.get(shop.id)!.config_overrides).toEqual({ skills: { dev: ['release-notes', 'x'] } });
    expect(db.repos.projects.get(cafe.id)!.config_overrides).toEqual({ skills: { test: ['notes'] } });
    expect(svc.forRun(db.repos.projects.get(shop.id)!, 'dev').skills.map((x) => x.name)).toEqual(['release-notes']);
    // A project skill rename touches its own project only.
    svc.patch(own.id, { content: md('cafe-notes', 'Cafe notes.') }, undefined, null, 'owner');
    expect(db.repos.projects.get(cafe.id)!.config_overrides).toEqual({ skills: { test: ['cafe-notes'] } });
    expect(db.repos.config.get()!.data).toEqual({ skills: { controller: ['release-notes'] } });
  });

  it('every change is a version in the entity history', () => {
    const s = svc.create({ content: md('notes', 'First.') }, null, 'owner');
    svc.patch(s.id, { content: md('notes', 'Second.') }, [1], null, 'owner');
    expect(() => svc.patch(s.id, { content: md('notes', 'Third.') }, [1], null, 'owner')).toThrow();
    const versions = db.repos.history.list('skill', s.id, 10);
    expect(versions.map((v) => [v.version, v.op])).toEqual([
      [2, 'update'],
      [1, 'create'],
    ]);
    expect((versions[0]!.data as { description: string }).description).toBe('Second.');
  });
});

describe('skills API (task 145)', () => {
  let db: MasterDatabase;
  let app: FastifyInstance;
  let dir: string;
  const tok: Record<string, string> = {};
  beforeEach(async () => {
    db = memoryDb();
    dir = await mkdtemp(join(tmpdir(), 'vibem-skills-'));
    const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const cafe = db.repos.projects.create({ slug: 'cafe', name: 'Cafe' });
    const tokens = new TokenService({ repos: db.repos });
    tok.owner = tokens.create({ scope: 'owner' }).secret;
    tok.shop = tokens.create({ scope: `controller:${shop.id}` }).secret;
    tok.cafe = tokens.create({ scope: `controller:${cafe.id}` }).secret;
    tok.global = tokens.create({ scope: 'controller:global' }).secret;
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: dir }),
      logger: pino({ level: 'silent' }),
      db,
      tokens,
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const api = (method: string, url: string, who: string, payload?: unknown) =>
    app.inject({
      method: method as never,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${tok[who]}` },
      ...(payload !== undefined ? { payload: payload as never } : {}),
    });

  it('owner CRUD, built-in read-only, project listing with modes and cost', async () => {
    const created = await api('POST', '/skills', 'owner', { content: md('notes') });
    expect(created.statusCode, created.body).toBe(201);
    const skill = created.json() as Skill;
    expect((await api('GET', '/skills', 'owner')).json().items.map((s: Skill) => s.name)).toEqual(
      ['notes', ...BUILTIN_SKILLS.map((b) => b.name)].sort(),
    );
    expect((await api('GET', '/skills/builtin:vibem-protocol', 'owner')).json().scope).toBe('builtin');
    expect((await api('DELETE', '/skills/builtin:vibem-protocol', 'owner')).statusCode).toBe(403);
    const patched = await api('PATCH', `/skills/${skill.id}`, 'owner', { content: md('notes', 'Better.') });
    expect(patched.json()).toMatchObject({ version: 2, description: 'Better.' });
    const history = await api('GET', `/history?entity=skill&id=${skill.id}`, 'owner');
    expect(history.json().items).toHaveLength(2);
    const project = (await api('GET', '/projects/shop/skills', 'owner')).json().items as ProjectSkill[];
    expect(project.find((s) => s.name === 'vibem-protocol')?.modes).toEqual([
      'dev',
      'test',
      'merge',
      'research',
      'design',
    ]);
    expect(project.find((s) => s.name === 'notes')?.modes).toEqual([]);
    expect((await api('DELETE', `/skills/${skill.id}`, 'owner')).statusCode).toBe(200);
    expect((await api('GET', `/skills/${skill.id}`, 'owner')).statusCode).toBe(404);
  });

  it('project controllers manage their project skills only; global skills need the owner or the global controller', async () => {
    const own = await api('POST', '/skills', 'shop', { project: 'shop', content: md('shop-notes') });
    expect(own.statusCode, own.body).toBe(201);
    const id = (own.json() as Skill).id;
    expect((await api('POST', '/skills', 'shop', { content: md('global-notes') })).statusCode).toBe(403);
    expect((await api('POST', '/skills', 'shop', { project: 'cafe', content: md('x') })).statusCode).toBe(403);
    expect((await api('GET', `/skills/${id}`, 'cafe')).statusCode).toBe(403);
    expect((await api('PATCH', `/skills/${id}`, 'cafe', { content: md('shop-notes') })).statusCode).toBe(403);
    expect((await api('GET', '/skills', 'cafe')).json().items.map((s: Skill) => s.name)).toEqual(
      BUILTIN_SKILLS.map((b) => b.name).sort(),
    );
    const global = await api('POST', '/skills', 'global', { content: md('global-notes') });
    expect(global.statusCode, global.body).toBe(201);
    // Project controllers read global skills but cannot change them.
    const gid = (global.json() as Skill).id;
    expect((await api('GET', `/skills/${gid}`, 'shop')).statusCode).toBe(200);
    expect((await api('DELETE', `/skills/${gid}`, 'shop')).statusCode).toBe(403);
  });
});
