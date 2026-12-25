/* eslint-disable @typescript-eslint/no-explicit-any -- config documents are inspected loosely in assertions */
// Project templates (SPEC §17.14, task VM-777): built-ins, creating a project from one, save-as-template round trip,
// custom template CRUD.
import type { Project, ProjectTemplate } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { FakeGitProvider } from '../git/index.js';
import { memoryDb } from '../../test/db.js';

const SKILL = `---\nname: release-notes\ndescription: Write release notes. Use when releasing.\n---\n\nBody.\n`;
const SECRET_VALUE = 'zz-template-secret-value-9931';

let db: MasterDatabase;
let app: FastifyInstance;
let git: FakeGitProvider;
let owner: string;
let controller: string;

async function call<T = Record<string, any>>(
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  url: string,
  payload?: object,
  token = owner,
): Promise<{ status: number; body: T }> {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() };
}

/** Files of a project's workspace repo in the fake provider. */
function workspaceFiles(project: Project): Map<string, string> {
  const ws = db.repos.repos.list(project.id).find((r) => r.role === 'workspace')!;
  const name = ws.remote
    .split('/')
    .at(-1)!
    .replace(/\.git$/, '');
  return git.files.get(name) ?? new Map();
}

const config = async (slug: string) =>
  (await call<{ data: Record<string, any> }>('GET', `/projects/${slug}/config`)).body.data;

beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  git = new FakeGitProvider();
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens, git });
  const seed = await call<Project>('POST', '/projects', { name: 'Seed' });
  controller = tokens.create({ scope: `controller:${seed.body.id}` }).secret;
});

afterEach(async () => {
  await app.close();
  db.close();
});

describe('changing a custom template (VM-2843)', () => {
  const patch = async (name: string, body: object, ifMatch?: string) => {
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/templates/${name}`,
      headers: { authorization: `Bearer ${owner}`, ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      payload: body,
    });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };

  it('a copy of a built-in is changed; a project made from it has the change', async () => {
    const source = (await call<ProjectTemplate>('GET', '/templates/python-uv')).body;
    expect(source.version).toBeNull();
    const copy = await call<ProjectTemplate>('POST', '/templates', { name: 'team', bundle: source.bundle });
    expect(copy.body.version).toBe(1);
    const bundle = {
      ...source.bundle,
      files: [...source.bundle.files, { path: 'docs/TEAM.md', content: '# Team\n' }],
      milestones: [{ title: 'Kick-off', acceptance: [] }],
    };
    const changed = await patch('team', { title: 'Team start', bundle }, '"1"');
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body).toMatchObject({ name: 'team', title: 'Team start', version: 2 });
    const made = await call<Project>('POST', '/projects', { name: 'Made', template: 'team' });
    expect(workspaceFiles(made.body).get('docs/TEAM.md')).toBe('# Team\n');
    expect(db.repos.milestones.list(made.body.id).map((m) => m.title)).toEqual(['Kick-off']);
    // The title alone leaves the bundle as it is.
    const renamed = await patch('team', { title: 'Renamed' });
    expect(renamed.body).toMatchObject({ title: 'Renamed', version: 3, bundle: changed.body.bundle });
  });

  it('refuses a stale version, a built-in, an unknown name and an invalid bundle, whose field it names', async () => {
    await call('POST', '/templates', { name: 'team', bundle: {} });
    const stale = await patch('team', { title: 'X' }, '"7"');
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatchObject({ code: 'version_conflict', details: { current: { version: 1 } } });
    expect((await patch('generic', { title: 'X' })).body.error.details.reason).toBe('builtin');
    expect((await patch('nope', { title: 'X' })).status).toBe(404);
    const bad = await patch('team', { bundle: { milestones: [{ title: '' }] } });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details[0].path).toBe('body.bundle.milestones.0.title');
    expect((await patch('team', { bundle: { config: { nope: 1 } } })).body.error.message).toContain('nope');
    expect((await call<ProjectTemplate>('GET', '/templates/team')).body.version).toBe(1);
    expect((await call('PATCH', '/templates/team', { title: 'X' }, controller)).status).toBe(403);
  });

  it('save as template takes files on top of the workspace files; the same path replaces one', async () => {
    const saved = await call<ProjectTemplate>('POST', '/projects/seed/template', {
      name: 'seeded',
      add_files: [
        { path: '.vibemachine/setup.sh', content: 'echo hi\n' },
        { path: '.gitignore', content: 'mine\n' },
      ],
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    const files = new Map(saved.body.bundle.files.map((f) => [f.path, f.content]));
    expect(files.get('.vibemachine/rules.md')).toContain('# Seed');
    expect(files.get('.vibemachine/setup.sh')).toBe('echo hi\n');
    expect(files.get('.gitignore')).toBe('mine\n');
    expect(saved.body.bundle.files.filter((f) => f.path === '.gitignore')).toHaveLength(1);
  });
});

describe('project templates', () => {
  it('lists the built-ins; controllers may read them', async () => {
    const list = await call<{ items: ProjectTemplate[] }>('GET', '/templates', undefined, controller);
    expect(list.status).toBe(200);
    expect(list.body.items.map((t) => t.name)).toEqual([
      'android',
      'docs-only',
      'generic',
      'node-ts',
      'python-uv',
      'rust',
    ]);
    expect(list.body.items.every((t) => t.builtin)).toBe(true);
    const py = await call<ProjectTemplate>('GET', '/templates/python-uv');
    expect(py.body.bundle.files.map((f) => f.path)).toContain('.vibemachine/setup.sh');
    expect((await call('GET', '/templates/nope')).status).toBe(404);
    // Writing templates is the owner's.
    expect((await call('POST', '/templates', { name: 'x', bundle: {} }, controller)).status).toBe(403);
  });

  it('creates a project from python-uv: its Dockerfile, setup script, options and milestones', async () => {
    const res = await call<Project>('POST', '/projects', { name: 'Py App', template: 'python-uv' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const files = workspaceFiles(res.body);
    expect(files.get('.vibemachine/Dockerfile')).toContain('FROM vibemachine-run:latest');
    expect(files.get('.vibemachine/Dockerfile')).toContain('uv');
    expect(files.get('.vibemachine/setup.sh')).toBe('set -e\nuv sync\n');
    expect(files.get('.gitignore')).toContain('.venv/');
    expect(files.get('.vibemachine/rules.md')).toContain('# Py App — agent rules');
    const cfg = await config('py-app');
    expect(cfg.verification.level).toBe('standard');
    // The template's run instructions are the project's dev rules (VM-1735).
    expect(db.repos.prompts.getByName(res.body.id, 'rules.dev')?.body).toMatch(/uv run pytest/);
    expect(cfg.prompt_builder?.dev).toBeUndefined();
    expect(db.repos.milestones.list(res.body.id).map((m) => m.title)).toEqual(['Skeleton', 'First feature']);
    const events = db.repos.events.list({ project_id: res.body.id, limit: 50 });
    expect(events.find((e) => e.type === 'project.template_applied')?.data).toMatchObject({
      template: 'python-uv',
      notes: [],
    });
  });

  it('every built-in applies cleanly', async () => {
    for (const name of ['generic', 'node-ts', 'python-uv', 'rust', 'android', 'docs-only']) {
      const res = await call<Project>('POST', '/projects', { name: `T ${name}`, template: name });
      expect(res.status, `${name}: ${JSON.stringify(res.body)}`).toBe(201);
      const applied = db.repos.events
        .list({ project_id: res.body.id, limit: 50 })
        .find((e) => e.type === 'project.template_applied');
      if (name === 'generic') expect(applied).toBeUndefined();
      else expect((applied?.data as { notes: string[] }).notes, name).toEqual([]);
    }
    // The old name of the generic template still works; an unknown one is refused before anything is created.
    expect((await call('POST', '/projects', { name: 'Old', template: 'default' })).status).toBe(201);
    const bad = await call('POST', '/projects', { name: 'Bad', template: 'cobol' });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).toContain('python-uv');
    expect(db.repos.projects.getBySlug('bad')).toBeUndefined();
  });

  it('save-as-template round-trips config, milestones, skills, MCP selection, automations, prompts, files', async () => {
    const src = (await call<Project>('POST', '/projects', { name: 'Source', repos: [{ name: 'app', role: 'code' }] }))
      .body;
    expect((await call('POST', '/skills', { project: 'source', content: SKILL })).status).toBe(201);
    expect(
      (await call('POST', '/mcp', { name: 'team-docs', transport: 'http', url: 'https://docs.example.com/mcp' }))
        .status,
    ).toBeLessThan(300);
    expect(
      (
        await call('PATCH', '/projects/source/config', {
          modes: { dev: { effort: 'low' } },
          prompt_builder: { dev: { max_tasks: 3 } },
          mcp: { dev: ['team-docs'] },
          skills: { dev: ['release-notes'] },
          full_access: true,
        })
      ).status,
      'config patch',
    ).toBeLessThan(300);
    expect((await call('POST', '/projects/source/milestones', { title: 'Beta', acceptance: ['works'] })).status).toBe(
      201,
    );
    expect(
      (
        await call('POST', '/automations', {
          project: 'source',
          name: 'deploy after merge',
          when: { events: ['run.merged'] },
          then: { kind: 'start_run', mode: 'test' },
        })
      ).status,
    ).toBe(201);
    // A global rule belongs to no project: never part of a template (VM-789).
    expect(
      (
        await call('POST', '/automations', {
          name: 'tell me about failed runs',
          when: { events: ['run.finished'] },
          then: { kind: 'inbox', title: 'A run failed' },
        })
      ).status,
    ).toBe(201);
    expect((await call('PUT', '/projects/source/prompts/rules', { body: 'Be brief.\n' })).status).toBe(200);
    // A workspace file edited in git is taken from the repo.
    workspaceFiles(src).set('.vibemachine/setup.sh', 'set -e\nmake deps\n');

    const saved = await call<ProjectTemplate>('POST', '/projects/source/template', {
      name: 'mine',
      description: 'Our stack',
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    expect(saved.body).toMatchObject({ name: 'mine', title: 'Source', builtin: false, description: 'Our stack' });
    expect(saved.body.bundle.config.full_access).toBeUndefined(); // never copied
    expect(saved.body.bundle.repos).toEqual([{ name: 'app', role: 'code', path: 'app' }]);
    expect(saved.body.bundle.files.map((f) => f.path).sort()).toEqual([
      '.gitignore',
      '.vibemachine/Dockerfile',
      '.vibemachine/README.md',
      '.vibemachine/rules.md',
      '.vibemachine/setup.sh',
    ]);
    expect(saved.body.bundle.automations.map((a) => a.name)).toEqual(['deploy after merge']);
    expect((await call('POST', '/projects/source/template', { name: 'mine' })).status).toBe(409);
    expect((await call('POST', '/projects/source/template', { name: 'mine', replace: true })).status).toBe(201);

    const dst = await call<Project>('POST', '/projects', { name: 'Copy', template: 'mine' });
    expect(dst.status, JSON.stringify(dst.body)).toBe(201);
    const srcCfg = await config('source');
    const dstCfg = await config('copy');
    const { full_access: _fa, ...expected } = srcCfg;
    expect(dstCfg).toEqual(expected);
    expect(db.repos.milestones.list(dst.body.id).map((m) => [m.title, m.acceptance])).toEqual([['Beta', ['works']]]);
    expect(db.repos.skills.list({ project_id: dst.body.id }).map((s) => s.name)).toEqual(['release-notes']);
    expect(
      db.repos.automations
        .list({ project_id: dst.body.id })
        .filter((a) => a.project_id === dst.body.id)
        .map((a) => [a.name, a.then]),
    ).toEqual([['deploy after merge', { kind: 'start_run', mode: 'test' }]]);
    expect(db.repos.prompts.list(dst.body.id).map((p) => [p.name, p.body])).toEqual([['rules', 'Be brief.\n']]);
    expect(
      db.repos.repos
        .list(dst.body.id)
        .map((r) => r.name)
        .sort(),
    ).toEqual(['app', 'workspace']);
    const srcFiles = workspaceFiles(src);
    const dstFiles = workspaceFiles(dst.body);
    for (const path of ['.vibemachine/setup.sh', '.vibemachine/Dockerfile', '.vibemachine/rules.md', '.gitignore']) {
      expect(dstFiles.get(path), path).toBe(srcFiles.get(path));
    }
    // Saved again from the copy: the same bundle (nothing grows per round trip).
    const again = await call<ProjectTemplate>('POST', '/projects/copy/template', { name: 'mine-again' });
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body.bundle).toEqual(saved.body.bundle);
  });

  it('keeps settings the source project switched off (VM-2246)', async () => {
    expect((await call('PATCH', '/config', { budget: { daily_usd: 5 } })).status).toBe(200);
    const own = { budget: { daily_usd: { $null: true } }, workflow: { max_dev_runs: 4 } };
    expect((await call('PATCH', '/projects/seed/config', own)).status).toBe(200);
    expect((await call('POST', '/projects/seed/template', { name: 'base' })).status).toBe(201);
    const made = await call<Project>('POST', '/projects', { name: 'Second', template: 'base' });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(await config('second')).toMatchObject({ budget: { daily_usd: null }, workflow: { max_dev_runs: 4 } });
    // Skills this master lacks: the config is applied again without them, the null still kept. A retired null
    // (`tools.agent_policy`, VM-1732) is dropped and does not refuse the rest.
    const bundle = { config: { ...own, budget: { daily_usd: null }, tools: { agent_policy: null } } };
    const lacking = { config: { ...bundle.config, skills: { dev: ['not-here'] } } };
    for (const [name, b] of Object.entries({ bundle, lacking })) {
      const saved = await call('POST', '/templates', { name, bundle: b });
      expect(saved.status, JSON.stringify(saved.body)).toBe(201);
      expect((await call('POST', '/projects', { name: `From ${name}`, template: name })).status).toBe(201);
      const got = await config(`from-${name}`);
      expect(got).toMatchObject({ budget: { daily_usd: null }, workflow: { max_dev_runs: 4 } });
      expect(got.tools?.agent_policy).toBeUndefined();
    }
  });

  it('custom templates: create from a bundle, validation, no secret values, delete', async () => {
    const created = await call<ProjectTemplate>('POST', '/templates', {
      name: 'tiny',
      title: 'Tiny',
      bundle: {
        files: [{ path: 'NOTES.md', content: '# Notes\n' }],
        // A template saved before VM-1735 keeps run instructions in its config: they become the project's rules.
        config: { prompt_builder: { dev: { subagents: 1, extra: 'Old dev rule.' } } },
        milestones: [{ title: 'One' }],
      },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.bundle.milestones).toEqual([{ title: 'One', acceptance: [] }]);
    const p = await call<Project>('POST', '/projects', { name: 'Tiny One', template: 'tiny' });
    expect(db.repos.prompts.getByName(p.body.id, 'rules.dev')?.body).toBe('Old dev rule.');
    expect((await config('tiny-one')).prompt_builder.dev).toMatchObject({ subagents: 1 });
    expect(workspaceFiles(p.body).get('NOTES.md')).toBe('# Notes\n');
    expect(workspaceFiles(p.body).get('.vibemachine/rules.md')).toContain('Tiny One');

    expect((await call('POST', '/templates', { name: 'python-uv', bundle: {} })).status).toBe(409);
    expect((await call('POST', '/templates', { name: 'Bad Name', bundle: {} })).status).toBe(400);
    expect(
      (await call('POST', '/templates', { name: 'evil', bundle: { files: [{ path: '../x', content: '' }] } })).status,
    ).toBe(400);
    const secret = await call('POST', '/templates', {
      name: 'leaky',
      bundle: { config: { gate_hooks: { deploy: { secret: { value: SECRET_VALUE } } } } },
    });
    expect(secret.status).toBe(400);
    expect(JSON.stringify(secret.body)).toContain('secret values are never synced');
    const orphan = await call('POST', '/templates', {
      name: 'orphan',
      bundle: {
        // Environments were removed (VM-991): a bundle that still carries some is refused.
        environments: [{ name: 'prod', deploy: { kind: 'script', command: 'x' } }],
      },
    });
    expect(orphan.status).toBe(400);

    expect((await call('DELETE', '/templates/python-uv')).status).toBe(409);
    expect((await call('DELETE', '/templates/tiny')).status).toBe(200);
    expect((await call('DELETE', '/templates/tiny')).status).toBe(404);
    expect((await call('POST', '/projects', { name: 'After', template: 'tiny' })).status).toBe(400);
  });

  it('a registered secret value never gets into a saved template', async () => {
    const src = (await call<Project>('POST', '/projects', { name: 'Vault' })).body;
    expect((await call('POST', '/secrets', { name: 'TOK', value: SECRET_VALUE, project_ids: [src.id] })).status).toBe(
      201,
    );
    const saved = await call<ProjectTemplate>('POST', '/projects/vault/template', {
      name: 'vaulty',
      files: [{ path: 'notes.md', content: `token ${SECRET_VALUE}` }],
    });
    expect(saved.status).toBe(201);
    expect(JSON.stringify(saved.body)).not.toContain(SECRET_VALUE);
  });
});
