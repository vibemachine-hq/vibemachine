// Prompts with versions (task 25, SPEC §4.11): global and project prompts, versions with diff and author, revert as a
// new version, agent_editable (runs edit only those), seeded harness prompts, events, guards.
import type { Prompt, Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let ctl: string;
let globalCtl: string;
let project: Project;

async function start(): Promise<void> {
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
}
beforeEach(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'sync-music', name: 'Sync Music' });
  ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
  globalCtl = tokens.create({ scope: 'controller:global' }).secret;
  await start();
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

function runToken(mode: 'dev' | 'merge' = 'dev'): string {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  return tokens.create({ scope: `run:${run.id}` }).secret;
}
type ErrorBody = { error: { code: string; message: string } };
async function call<T = Prompt>(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  payload?: object,
  bearer = owner,
  headers: Record<string, string> = {},
) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}`, ...headers },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}

describe('harness prompts', () => {
  it('seeds dev/test/merge/research/design/controller/chat once, as global prompts by system; restarts keep edits', async () => {
    const list = (await call<{ items: Prompt[] }>('GET', '/prompts')).body.items;
    expect(list.map((p) => p.name)).toEqual(['chat', 'controller', 'design', 'dev', 'merge', 'research', 'test']);
    expect(list.every((p) => p.scope === 'global' && p.version === 1 && !p.agent_editable)).toBe(true);
    const dev = (await call('GET', '/prompts/dev?history=1')).body;
    expect(dev.body).toContain('vibem');
    expect(dev.versions?.[0]).toMatchObject({ version: 1, author: 'system', diff: '' });
    await call('PUT', '/prompts/dev', { body: 'custom dev harness' });
    await app.close();
    await start();
    expect((await call('GET', '/prompts/dev')).body).toMatchObject({ body: 'custom dev harness', version: 2 });
  });

  it('runs read the global prompt through the project; only the owner or a global controller writes globals', async () => {
    const dev = runToken();
    expect((await call('GET', '/projects/sync-music/prompts/dev', undefined, dev)).body.scope).toBe('global');
    expect((await call('PUT', '/prompts/dev', { body: 'x' }, ctl)).status).toBe(403);
    expect((await call('PUT', '/prompts/dev', { body: 'x' }, dev)).status).toBe(403);
    expect((await call('PUT', '/prompts/dev', { body: 'by global controller' }, globalCtl)).status).toBe(200);
    expect((await call<ErrorBody>('PUT', '/prompts/dev', { body: 'x', agent_editable: true })).status).toBe(400);
  });
});

describe('project prompts', () => {
  it('versions with diff and author; unchanged bodies add no version; ?version and ?history', async () => {
    const v1 = await call('PUT', '/projects/sync-music/prompts/rules', { body: 'line a\nline b\n' }, ctl);
    expect(v1.status).toBe(200);
    expect(v1.body).toMatchObject({ scope: 'project', project_id: project.id, name: 'rules', version: 1 });
    const v2 = (await call('PUT', '/projects/sync-music/prompts/rules', { body: 'line a\nline B\n' })).body;
    expect(v2.version).toBe(2);
    expect((await call('PUT', '/projects/sync-music/prompts/rules', { body: 'line a\nline B\n' })).body.version).toBe(
      2,
    );
    const full = (await call('GET', '/projects/sync-music/prompts/rules?history=1')).body;
    expect(full.versions?.map((v) => [v.version, v.author])).toEqual([
      [2, 'owner'],
      [1, expect.stringContaining('controller')],
    ]);
    expect(full.versions?.[0]?.diff).toContain('-line b\n+line B');
    const old = await call<Prompt>('GET', '/projects/sync-music/prompts/rules?version=1');
    expect(old.body.body).toBe('line a\nline b\n');
    // Bug 203: a historic read reports the requested version and that version's time, not the current ones.
    expect(old.body.version).toBe(1);
    expect(old.body.updated_at).toBe(full.versions?.at(-1)?.created_at);
    expect((await call('GET', '/projects/sync-music/prompts/rules?version=9')).status).toBe(404);
    expect((await call('GET', '/projects/sync-music/prompts/nope')).status).toBe(404);
    const names = (await call<{ items: Prompt[] }>('GET', '/projects/sync-music/prompts')).body.items;
    // Effective prompts: the project's own plus the inherited global ones (task 303).
    expect(names.map((p) => `${p.name}:${p.scope}`)).toEqual([
      'chat:global',
      'controller:global',
      'design:global',
      'dev:global',
      'merge:global',
      'research:global',
      'rules:project',
      'test:global',
    ]);
    expect((await call('PUT', '/projects/sync-music/prompts/Bad%20Name', { body: 'x' })).status).toBe(400);
    expect((await call('PUT', '/projects/sync-music/prompts/rules', { body: 'esc \u001b[2J' })).status).toBe(400);
  });

  it('a run edits only agent-editable prompts and never the flag; the edit is a version and an event', async () => {
    const dev = runToken();
    expect((await call('PUT', '/projects/sync-music/prompts/merge.md', { body: 'new' }, dev)).status).toBe(403);
    await call('PUT', '/projects/sync-music/prompts/merge.md', { body: 'how to merge\n' }, ctl);
    expect((await call('PUT', '/projects/sync-music/prompts/merge.md', { body: 'x' }, dev)).status).toBe(403);
    // Flag flip without a body change: no new version.
    const flagged = (
      await call('PUT', '/projects/sync-music/prompts/merge.md', { body: 'how to merge\n', agent_editable: true })
    ).body;
    expect(flagged).toMatchObject({ agent_editable: true, version: 1 });
    const edited = await call(
      'PUT',
      '/projects/sync-music/prompts/merge.md',
      { body: 'how to merge\nrebase first\n' },
      dev,
    );
    expect(edited.status).toBe(200);
    expect(edited.body).toMatchObject({ version: 2, agent_editable: true });
    const denied = await call<ErrorBody>(
      'PUT',
      '/projects/sync-music/prompts/merge.md',
      { body: 'y', agent_editable: false },
      dev,
    );
    expect(denied.status).toBe(403);
    expect((await call('POST', '/projects/sync-music/prompts/merge.md/revert', { version: 1 }, dev)).status).toBe(403);
    const events = mdb.repos.events.list({ type: 'prompt.changed' } as never) as unknown as {
      actor: string;
      run_id?: string;
      data: { version: number };
    }[];
    // Newest first: the run's edit (v2, with run_id), the flag flip, the creation.
    expect(events.map((e) => e.data.version)).toEqual([2, 1, 1]);
    expect(events[0]?.run_id).toBeDefined();
  });

  it('revert restores an earlier body as a new version; If-Match protects writes', async () => {
    await call('PUT', '/projects/sync-music/prompts/rules', { body: 'one\n' });
    await call('PUT', '/projects/sync-music/prompts/rules', { body: 'two\n' });
    const reverted = await call('POST', '/projects/sync-music/prompts/rules/revert', { version: 1 }, ctl);
    expect(reverted.status).toBe(200);
    expect(reverted.body).toMatchObject({ body: 'one\n', version: 3 });
    const history = (await call('GET', '/projects/sync-music/prompts/rules?history=1')).body.versions ?? [];
    expect(history[0]?.diff).toContain('-two\n+one');
    // Reverting to the current body changes nothing; unknown versions are 404.
    expect((await call('POST', '/projects/sync-music/prompts/rules/revert', { version: 1 })).body.version).toBe(3);
    expect((await call('POST', '/projects/sync-music/prompts/rules/revert', { version: 7 })).status).toBe(404);
    const stale = await call<ErrorBody>('PUT', '/projects/sync-music/prompts/rules', { body: 'three' }, owner, {
      'if-match': '"2"',
    });
    expect(stale.status).toBe(409);
    expect(
      (await call('PUT', '/projects/sync-music/prompts/rules', { body: 'three' }, owner, { 'if-match': '"3"' })).body
        .version,
    ).toBe(4);
    // Global revert too.
    await call('PUT', '/prompts/test', { body: 'changed' });
    expect((await call('POST', '/prompts/test/revert', { version: 1 })).body.body).toContain('Test run');
  });

  it('DELETE removes a project override: the project follows the global prompt again, history archived (VM-151)', async () => {
    await call('PUT', '/projects/sync-music/prompts/dev', { body: 'own dev one\n' }, ctl);
    await call('PUT', '/projects/sync-music/prompts/dev', { body: 'own dev two\n' });
    const harness = () =>
      call<{ base: { scope: string } | null; text: string }>('GET', '/projects/sync-music/harness?mode=dev');
    expect((await harness()).body.base?.scope).toBe('project');
    // Runs never delete; a stale If-Match is refused.
    expect((await call('DELETE', '/projects/sync-music/prompts/dev', undefined, runToken())).status).toBe(403);
    expect(
      (await call('DELETE', '/projects/sync-music/prompts/dev', undefined, owner, { 'if-match': '"1"' })).status,
    ).toBe(409);
    const del = await call<{ deleted: Prompt; effective: Prompt | null }>(
      'DELETE',
      '/projects/sync-music/prompts/dev',
      undefined,
      ctl,
    );
    expect(del.status).toBe(200);
    expect(del.body.deleted).toMatchObject({ scope: 'project', name: 'dev', version: 2 });
    expect(del.body.deleted.versions?.map((v) => v.version)).toEqual([2, 1]);
    expect(del.body.effective).toMatchObject({ scope: 'global', name: 'dev' });
    expect((await call('GET', '/projects/sync-music/prompts/dev')).body.scope).toBe('global');
    const listed = (await call<{ items: Prompt[] }>('GET', '/projects/sync-music/prompts')).body.items;
    expect(listed.find((p) => p.name === 'dev')?.scope).toBe('global');
    // Runs of the project get the global harness again (no edited project base).
    expect((await harness()).body.base?.scope ?? null).not.toBe('project');
    expect((await harness()).body.text).not.toContain('own dev two');
    // The event archives the deleted prompt with its history.
    const [ev] = mdb.repos.events.list({ type: 'prompt.changed' } as never) as unknown as {
      project_id?: string;
      summary: string;
      data: { deleted?: boolean; prompt: Prompt };
    }[];
    expect(ev?.data.deleted).toBe(true);
    expect(ev?.project_id).toBe(project.id);
    expect(ev?.data.prompt.versions).toHaveLength(2);
    expect(ev?.summary).toMatch(/^prompt dev deleted \(was v2\); follows the global prompt v1/);
    // Gone now; a project-only prompt leaves none in effect; re-creating starts at v1.
    expect((await call('DELETE', '/projects/sync-music/prompts/dev')).status).toBe(404);
    await call('PUT', '/projects/sync-music/prompts/rules', { body: 'r' });
    const rules = await call<{ effective: Prompt | null }>('DELETE', '/projects/sync-music/prompts/rules');
    expect(rules.body.effective).toBeNull();
    expect((await call('GET', '/projects/sync-music/prompts/rules')).status).toBe(404);
    expect((await call('PUT', '/projects/sync-music/prompts/rules', { body: 'again' })).body.version).toBe(1);
    // Another project's controller cannot delete it.
    const other = mdb.repos.projects.create({ slug: 'other', name: 'Other' });
    const otherCtl = tokens.create({ scope: `controller:${other.id}` }).secret;
    expect((await call('DELETE', '/projects/sync-music/prompts/rules', undefined, otherCtl)).status).toBe(403);
    expect((await call('DELETE', '/projects/sync-music/prompts/rules', undefined, globalCtl)).status).toBe(200);
  });

  it('prompt edits count against the run guard', async () => {
    const patched = await app.inject({
      method: 'PATCH',
      url: '/api/v1/config',
      headers: { authorization: `Bearer ${owner}` },
      payload: { guards: { run: { dev: { prompt_edits: 1 } } } },
    });
    expect(patched.statusCode).toBe(200);
    await call('PUT', '/projects/sync-music/prompts/notes', { body: 'a', agent_editable: true });
    const dev = runToken();
    expect((await call('PUT', '/projects/sync-music/prompts/notes', { body: 'b' }, dev)).status).toBe(200);
    expect((await call('PUT', '/projects/sync-music/prompts/notes', { body: 'c' }, dev)).status).toBe(429);
  });
});
