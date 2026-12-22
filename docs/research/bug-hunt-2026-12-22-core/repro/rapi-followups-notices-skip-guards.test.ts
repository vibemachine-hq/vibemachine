// VM-2222: `guards.run.<mode>.tasks_created` and `inbox_items` limit what one run may create (SPEC §17.19). GuardService
// counts by operation id and knows createTask, createRequest, bulkTasks and createInboxItem only: follow-ups (a backlog
// task) and notices, risky assumptions and controller requests (inbox items) are not in the table, so a run at its limit
// goes on creating tasks and items through them.
// Expected: every call that creates a task or an inbox item counts, and answers 429 guard_exceeded over the limit.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

type App = Awaited<ReturnType<typeof buildApp>>;

const LIMIT = 2;

describe('the creating guards of a run', () => {
  let mdb: MasterDatabase;
  let app: App;
  let run: string;
  let runId: string;
  let anchor: { id: string; key: string };
  let shop: string;

  beforeEach(async () => {
    mdb = memoryDb(Date.now());
    const tokens = new TokenService({ repos: mdb.repos });
    shop = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
    const owner = tokens.create({ scope: 'owner' }).secret;
    const r = mdb.repos.runs.create({
      project_id: shop,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never);
    runId = r.id;
    run = tokens.create({ scope: `run:${runId}` }).secret;
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
    });
    await app.ready();
    const cfg = await call('PATCH', '/config', owner, {
      guards: { run: { dev: { tasks_created: LIMIT, inbox_items: LIMIT } } },
    });
    expect(cfg.status, JSON.stringify(cfg.body)).toBe(200);
    anchor = (await call('POST', '/projects/shop/tasks', owner, { title: 'Release 1.0' })).body as never;
  });
  afterEach(async () => {
    await app.close();
    mdb.close();
  });

  async function call(method: string, url: string, bearer: string, payload?: object) {
    const res = await app.inject({
      method: method as never,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${bearer}` },
      ...(payload ? { payload } : {}),
    });
    return { status: res.statusCode, body: res.json<Record<string, any>>() }; // eslint-disable-line @typescript-eslint/no-explicit-any
  }
  /** Statuses of `LIMIT + 3` equal calls of the run (200 and 201 both mean created). */
  async function repeat(url: string, body: (n: number) => object) {
    const out: number[] = [];
    for (let n = 1; n <= LIMIT + 3; n++) {
      const r = await call('POST', url, run, body(n));
      if (r.status > 201 && r.status !== 429) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
      out.push(r.status === 200 ? 201 : r.status);
    }
    return out;
  }
  const guarded = [201, 201, 429, 429, 429];

  it('control: tasks are refused over the limit', async () => {
    expect(await repeat('/projects/shop/tasks', (n) => ({ title: `Task number ${n}` }))).toEqual(guarded);
  });
  it('control: inbox items are refused over the limit', async () => {
    expect(
      await repeat('/inbox', (n) => ({ type: 'question', title: `Which colour for page ${n}?`, blocking: false })),
    ).toEqual(guarded);
  });

  it('follow-up tasks count like other tasks', async () => {
    expect(
      await repeat('/projects/shop/followups', (n) => ({
        title: `Look again at part ${n}`,
        when: `merged:${anchor.key}`,
      })),
    ).toEqual(guarded);
  });

  it('notices count like other inbox items', async () => {
    expect(await repeat('/projects/shop/notices', (n) => ({ text: `Heads-up number ${n}` }))).toEqual(guarded);
  });

  it('cards of risky assumptions count like other inbox items', async () => {
    expect(
      await repeat(`/tasks/${anchor.id}/assumptions`, (n) => ({ text: `Assumed thing number ${n}`, risky: true })),
    ).toEqual(guarded);
  });

  it('controller requests count like other inbox items', async () => {
    expect(
      await repeat(`/runs/${runId}/controller-request`, (n) => ({ summary: `Please change setting number ${n}` })),
    ).toEqual(guarded);
  });
});
