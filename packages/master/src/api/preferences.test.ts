import type { OwnerPreferences } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import { createMasterDatabase, type MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { migrateUiMode, uiModeMigrationNeeded } from '../preferences/service.js';
import { EventBus } from '../events/bus.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let bus: EventBus;
let owner: string;
let controller: string;

beforeEach(async () => {
  mdb = createMasterDatabase({ path: ':memory:', clock: () => Date.parse('2026-11-29T10:00:00.000Z') });
  bus = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  controller = tokens.create({ scope: 'controller:global' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    events: bus,
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

const call = async (method: 'GET' | 'PATCH', body?: unknown, bearer = owner, headers: Record<string, string> = {}) => {
  const res = await app.inject({
    method,
    url: '/api/v1/preferences',
    headers: { authorization: `Bearer ${bearer}`, ...headers },
    ...(body === undefined ? {} : { payload: body as Record<string, unknown> }),
  });
  return { status: res.statusCode, body: res.json() as OwnerPreferences & { error?: { message: string } } };
};

describe('/preferences (task 539)', () => {
  it('starts empty, stores pinned projects in order (ids or slugs, deduplicated) and publishes an event', async () => {
    const a = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    const b = mdb.repos.projects.create({ slug: 'beta', name: 'Beta' });
    const empty = await call('GET');
    expect(empty).toEqual({
      status: 200,
      body: { pinned_projects: [], ui_mode: 'simple', version: 0, updated_at: null },
    });

    const put = await call('PATCH', { pinned_projects: ['beta', a.id, b.id] });
    expect(put.status).toBe(200);
    expect(put.body.pinned_projects).toEqual([b.id, a.id]);
    expect(put.body.version).toBe(1);
    expect((await call('GET')).body.pinned_projects).toEqual([b.id, a.id]);
    const ev = mdb.repos.events.list({ types: ['preferences.changed'] });
    expect(ev).toHaveLength(1);
    expect(ev[0]!.data).toEqual({ pinned_projects: [b.id, a.id], ui_mode: 'simple' });
  });

  it('leaves archived and trashed projects out and refuses to pin them or unknown ones', async () => {
    const a = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    const b = mdb.repos.projects.create({ slug: 'beta', name: 'Beta' });
    await call('PATCH', { pinned_projects: [a.id, b.id] });
    mdb.repos.projects.update(a.id, { status: 'archived' });
    expect((await call('GET')).body.pinned_projects).toEqual([b.id]);
    // A write without the list drops the archived one from the stored list too.
    await call('PATCH', {});
    mdb.repos.projects.update(a.id, { status: 'active' });
    expect((await call('GET')).body.pinned_projects).toEqual([b.id]);

    mdb.repos.projects.update(b.id, { status: 'deleted' });
    expect((await call('GET')).body.pinned_projects).toEqual([]);
    expect((await call('PATCH', { pinned_projects: ['beta'] })).status).toBe(400);
    expect((await call('PATCH', { pinned_projects: ['nope'] })).status).toBe(400);
  });

  it('honours If-Match and is owner-only', async () => {
    mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    await call('PATCH', { pinned_projects: ['alpha'] });
    expect((await call('PATCH', { pinned_projects: [] }, owner, { 'if-match': '"7"' })).status).toBe(409);
    expect((await call('PATCH', { pinned_projects: [] }, owner, { 'if-match': '"1"' })).body.pinned_projects).toEqual(
      [],
    );
    expect((await call('GET', undefined, controller)).status).toBe(403);
  });

  it('switches the interface mode (VM-1779) without touching the pins and refuses unknown modes', async () => {
    const a = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    await call('PATCH', { pinned_projects: ['alpha'] });
    const put = await call('PATCH', { ui_mode: 'expert' });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ ui_mode: 'expert', pinned_projects: [a.id] });
    expect((await call('GET')).body.ui_mode).toBe('expert');
    const summaries = mdb.repos.events.list({ types: ['preferences.changed'] }).map((e) => e.summary);
    expect(summaries).toContain('Interface mode set to expert');
    expect((await call('PATCH', { ui_mode: 'wizard' })).status).toBe(400);
    expect((await call('PATCH', { ui_mode: 'simple' })).body.ui_mode).toBe('simple');
  });
});

describe('interface mode data migration (VM-1779)', () => {
  it('a new install (no project yet) stays simple', () => {
    expect(uiModeMigrationNeeded(mdb.repos)).toBe(false);
    expect(migrateUiMode(mdb.repos)).toBe(false);
    expect(mdb.repos.preferences.get()).toBeUndefined();
  });

  it('an install with projects keeps expert mode and its pins; a stored choice is left alone', async () => {
    const a = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    mdb.repos.preferences.put({ pinned_projects: [a.id] });
    expect(uiModeMigrationNeeded(mdb.repos)).toBe(true);
    expect(migrateUiMode(mdb.repos)).toBe(true);
    expect((await call('GET')).body).toMatchObject({ ui_mode: 'expert', pinned_projects: [a.id] });
    await call('PATCH', { ui_mode: 'simple' });
    expect(uiModeMigrationNeeded(mdb.repos)).toBe(false);
    expect(migrateUiMode(mdb.repos)).toBe(false);
    expect((await call('GET')).body.ui_mode).toBe('simple');
  });
});
