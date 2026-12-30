// Outages of outside services in the whole master (task VM-3123): with a probe the API refuses starts and shows why on
// the task and in the scheduler; without one (tests, VIBEM_SERVICE_CHECK=0) nothing is watched.
import type { InboxItem, Project, SchedulerStatus, Task } from '@vibem/shared';
import { pino } from 'pino';
import { expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

async function master(probe: boolean) {
  const db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  const make = (slug: string) => {
    const p = db.repos.projects.create({ slug, name: slug } as never) as Project;
    const remote = `https://${slug}.example.com/o/r.git`;
    db.repos.repos.create({ project_id: p.id, name: 'workspace', role: 'workspace', remote } as never);
    return { p, t: db.repos.tasks.create({ project_id: p.id, title: 'work' } as never) as Task };
  };
  const projects = { hung: make('hung'), fine: make('fine') };
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    git: Object.assign(new FakeGitProvider(), { name: 'builtin' }),
    ...(probe
      ? { serviceProbe: (url: string) => Promise.resolve({ error: url.includes('hung') ? 'no answer' : null }) }
      : {}),
  });
  await app.ready();
  const call = async <T>(method: 'GET' | 'POST', url: string, payload?: object) => {
    const headers = { authorization: `Bearer ${owner}` };
    const res = await app.inject({ method, url: `/api/v1${url}`, headers, ...(payload ? { payload } : {}) });
    return { status: res.statusCode, body: res.json() as T };
  };
  const close = async () => {
    await app.close();
    db.close();
  };
  return { db, call, close, ...projects };
}
type Refused = { error: { code: string; message: string } };

it('holds the project on the hung server only and says so everywhere', async () => {
  const m = await master(true);
  try {
    const title = 'Git server hung.example.com does not answer';
    const items = () => m.db.repos.inbox.list({ status: 'open' }) as InboxItem[];
    await expect.poll(() => items().map((i) => i.title)).toEqual([title]);
    const start = await m.call<Refused>('POST', `/projects/${m.hung.p.id}/runs`, { mode: 'dev' });
    expect(start).toMatchObject({ status: 409, body: { error: { code: 'service_unavailable' } } });
    expect(start.body.error.message).toContain(title);
    const other = await m.call<Refused>('POST', `/projects/${m.fine.p.id}/runs`, { mode: 'dev' });
    expect(other.body.error?.code).not.toBe('service_unavailable');
    expect((await m.call<Task>('GET', `/tasks/${m.hung.t.key}`)).body.run_wait?.reason).toContain(title);
    expect((await m.call<Task>('GET', `/tasks/${m.fine.t.key}`)).body.run_wait ?? null).toBeNull();
    expect((await m.call<SchedulerStatus>('GET', '/scheduler')).status).toBe(200);
  } finally {
    await m.close();
  }
});

it('watches nothing without a probe', async () => {
  const m = await master(false);
  try {
    const start = await m.call<Refused>('POST', `/projects/${m.hung.p.id}/runs`, { mode: 'dev' });
    expect(start.body.error?.code).not.toBe('service_unavailable');
  } finally {
    await m.close();
  }
});
