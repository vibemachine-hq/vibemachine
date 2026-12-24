// VM-2414 (found by VM-2222): an import copied the schedules' stored next_run_at, so an archive older than that time
// made the next tick fire them at once. An imported schedule waits for its next time after the import (SPEC §17.16).
import type { ProjectArchive, Schedule, SettingsArchive } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pino } from 'pino';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { FakeGitProvider } from '../git/index.js';
import { memoryDb } from '../../test/db.js';

interface Master {
  db: MasterDatabase;
  app: FastifyInstance;
  call: <T>(method: 'GET' | 'POST', url: string, payload?: object) => Promise<T>;
}

async function master(): Promise<Master> {
  const db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    git: new FakeGitProvider(),
  });
  const call: Master['call'] = async (method, url, payload) => {
    const headers = { authorization: `Bearer ${owner}` };
    const res = await app.inject({ method, url: `/api/v1${url}`, headers, ...(payload ? { payload } : {}) });
    if (res.statusCode >= 300) throw new Error(`${url}: ${res.statusCode} ${res.body}`);
    return res.json();
  };
  return { db, app, call };
}

/** The archive was taken a while ago: the schedule's next time then has passed meanwhile. */
const aged = (rows: Record<string, unknown>[], ms: number) => {
  const next_run_at = new Date(Date.now() - ms).toISOString();
  for (const r of rows)
    Object.assign(r, { next_run_at, last_run_at: next_run_at, last_status: 'failed', last_error: 'x' });
};
/** What the import left: no fire of the source's, the next time ahead. */
const expectWaiting = (rows: Schedule[]) => {
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ enabled: true, last_run_at: null, last_status: null, last_error: null });
  expect(Date.parse(rows[0]!.next_run_at!)).toBeGreaterThan(Date.now());
};
const tick = () => vi.advanceTimersByTimeAsync(30_000);

let src: Master;
let dst: Master;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  src = await master();
  dst = await master();
});
afterEach(async () => {
  for (const m of [src, dst]) {
    await m.app.close();
    m.db.close();
  }
  vi.useRealTimers();
});

async function importProject(ageMs: number, into?: string): Promise<string[]> {
  await src.call('POST', '/projects', { name: 'Shop', slug: 'shop' });
  const action = { kind: 'create_task', title: 'Yearly licence check' };
  await src.call('POST', '/schedules', { project: 'shop', name: 'licences', cron: '0 3 1 1 *', action });
  const archive = await src.call<ProjectArchive>('GET', '/projects/shop/export');
  expect(archive.entities.schedules).toHaveLength(1);
  aged(archive.entities.schedules, ageMs);
  await dst.call('POST', '/projects/import', { archive, ...(into ? { into } : {}) });
  const project = dst.db.repos.projects.getBySlug(into ?? 'shop')!;
  expectWaiting(dst.db.repos.schedules.list(project.id));
  await tick();
  return dst.db.repos.tasks.list(project.id).map((t) => t.title);
}

describe('imported schedules', () => {
  it('a project import does not fire a schedule for a time before the import', async () => {
    expect(await importProject(3 * 86_400_000)).toEqual([]);
  });

  it('nor does an import into an existing project', async () => {
    await dst.call('POST', '/projects', { name: 'Mine', slug: 'mine' });
    expect(await importProject(3 * 86_400_000, 'mine')).toEqual([]);
  });

  it('a settings import does not fire a schedule for a time before the import', async () => {
    const action = { kind: 'inbox', title: 'Yearly review' };
    await src.call('POST', '/schedules', { name: 'review', cron: '0 9 1 1 *', action });
    const archive = await src.call<SettingsArchive>('GET', '/settings/export');
    expect(archive.entities.schedules).toHaveLength(1);
    aged(archive.entities.schedules, 3 * 86_400_000);
    await dst.call('POST', '/settings/import', { archive });
    expectWaiting(dst.db.repos.schedules.list());
    await tick();
    expect(dst.db.repos.inbox.list({}).map((i) => i.title)).not.toContain('Yearly review');
  });

  it('control: a schedule whose next time is still ahead waits', async () => {
    expect(await importProject(-86_400_000)).toEqual([]);
  });
});
