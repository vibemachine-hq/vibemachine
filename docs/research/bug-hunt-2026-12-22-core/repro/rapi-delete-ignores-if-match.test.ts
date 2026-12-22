// VM-2222: DELETE accepts `If-Match`: "a stale version -> 409 version_conflict with the current entity" (docs/API.md,
// Conventions). The DELETE routes of automations, schedules, pipelines, skills, MCP servers and runbooks (by reading also
// integrations, git providers and templates)
// never look at the header: they delete an entity somebody changed since the caller read it, and say nothing.
// Expected: 409 and the entity still there, as DELETE /tasks/:id answers.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

type App = Awaited<ReturnType<typeof buildApp>>;

describe('DELETE with a stale If-Match', () => {
  let mdb: MasterDatabase;
  let app: App;
  let owner: string;

  beforeEach(async () => {
    mdb = memoryDb(Date.now());
    const tokens = new TokenService({ repos: mdb.repos });
    mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    owner = tokens.create({ scope: 'owner' }).secret;
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
    });
  });
  afterEach(async () => {
    await app.close();
    mdb.close();
  });

  async function call(method: string, url: string, payload?: object, ifMatch?: string) {
    const res = await app.inject({
      method: method as never,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${owner}`, ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    });
    return { status: res.statusCode, body: res.json<Record<string, any>>() }; // eslint-disable-line @typescript-eslint/no-explicit-any
  }

  /** Creates it (version 1), lets somebody change it (version 2), then deletes it as version 1. */
  async function staleDelete(create: [string, object], path: (body: Record<string, any>) => string, change: object) { // eslint-disable-line @typescript-eslint/no-explicit-any
    const made = await call('POST', create[0], create[1]);
    expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
    const url = path(made.body);
    const changed = await call('PATCH', url, change);
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body.version).toBeGreaterThan(made.body.version);
    // Control: PATCH honours the header.
    expect((await call('PATCH', url, change, `"${made.body.version}"`)).body.error?.code).toBe('version_conflict');
    const gone = await call('DELETE', url, undefined, `"${made.body.version}"`);
    return { status: gone.status, still_there: (await call('GET', url)).status === 200 };
  }
  const kept = { status: 409, still_there: true };

  it('control: a task', async () => {
    expect(
      await staleDelete(['/projects/shop/tasks', { title: 'x' }], (t) => `/tasks/${t.id}`, { title: 'y' }),
    ).toEqual(kept);
  });
  it('a pipeline', async () => {
    const yaml = "name: deploy\nsteps: [{name: s, target: {node: {}}, run: 'true'}]";
    expect(
      await staleDelete(['/pipelines', { project: 'shop', yaml }], (p) => `/pipelines/${p.id}`, { description: 'y' }),
    ).toEqual(kept);
  });
  it('a skill', async () => {
    const text = (d: string) => `---\nname: deploy\ndescription: ${d}\n---\nSteps.`;
    expect(
      await staleDelete(['/skills', { project: 'shop', content: text('one') }], (s) => `/skills/${s.id}`, {
        content: text('two'),
      }),
    ).toEqual(kept);
  });
  it('an MCP server', async () => {
    const server = { name: 'tracker', transport: 'http', url: 'https://mcp.example.com/x' };
    expect(await staleDelete(['/mcp', server], () => '/mcp/tracker', { description: 'y' })).toEqual(kept);
  });
  it('a runbook', async () => {
    const book = { name: 'Rotate', prompt: 'Do it.' };
    expect(
      await staleDelete(['/projects/shop/runbooks', book], (r) => `/runbooks/${r.id}`, { prompt: 'Do it twice.' }),
    ).toEqual(kept);
  });
  it('a schedule', async () => {
    const schedule = { project: 'shop', name: 'Nightly', cron: '0 3 * * *', action: { kind: 'create_task', title: 'Check' } };
    expect(await staleDelete(['/schedules', schedule], (s) => `/schedules/${s.id}`, { cron: '0 4 * * *' })).toEqual(
      kept,
    );
  });
  it('an automation', async () => {
    const automation = { name: 'Tell me', when: { events: ['task.done'] }, then: { kind: 'inbox', title: 'Done' } };
    expect(
      await staleDelete(['/automations', automation], (a) => `/automations/${a.id}`, { enabled: false }),
    ).toEqual(kept);
  });
});
