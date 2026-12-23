/**
 * VM-2222 (repo-imported-schedule-fires-at-once): a project import and a settings import copy the schedules' stored
 * `next_run_at`. From an archive older than that time, the next tick makes a "catch-up" fire for a time this master
 * never missed: an extra task (which the source created already), a question outside the schedule.
 * Expected: an imported schedule waits for its next time after the import (SPEC 17.38: catch-up is for fires "missed
 * while [the master] was down"; SPEC 17.16: "Live state does not travel").
 */
import type { ProjectArchive, SettingsArchive } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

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
  for (const r of rows) r.next_run_at = new Date(Date.now() - ms).toISOString();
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

async function importProject(ageMs: number): Promise<string[]> {
  await src.call('POST', '/projects', { name: 'Shop', slug: 'shop' });
  const action = { kind: 'create_task', title: 'Yearly licence check' };
  await src.call('POST', '/schedules', { project: 'shop', name: 'licences', cron: '0 3 1 1 *', action });
  const archive = await src.call<ProjectArchive>('GET', '/projects/shop/export');
  expect(archive.entities.schedules).toHaveLength(1);
  aged(archive.entities.schedules, ageMs);
  await dst.call('POST', '/projects/import', { archive });
  await tick();
  const project = dst.db.repos.projects.getBySlug('shop')!;
  return dst.db.repos.tasks.list(project.id).map((t) => t.title);
}

describe('VM-2222 imported schedules', () => {
  it('a project import does not fire a schedule for a time before the import', async () => {
    expect(await importProject(3 * 86_400_000)).toEqual([]);
  });

  it('a settings import does not fire a schedule for a time before the import', async () => {
    const action = { kind: 'inbox', title: 'Yearly review' };
    await src.call('POST', '/schedules', { name: 'review', cron: '0 9 1 1 *', action });
    const archive = await src.call<SettingsArchive>('GET', '/settings/export');
    expect(archive.entities.schedules).toHaveLength(1);
    aged(archive.entities.schedules, 3 * 86_400_000);
    await dst.call('POST', '/settings/import', { archive });
    await tick();
    expect(dst.db.repos.inbox.list({}).map((i) => i.title)).not.toContain('Yearly review');
  });

  it('control: a schedule whose next time is still ahead waits', async () => {
    expect(await importProject(-86_400_000)).toEqual([]);
  });
});
