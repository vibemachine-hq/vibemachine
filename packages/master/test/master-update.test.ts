/**
 * The master update check (task VM-1334): a newer stable release on GHCR (a fake source) shows in `GET /system/update`
 * with its notes and as the one Updates inbox item, with the command that installs it (VM-1582: config
 * `updates.command`, else the install.sh --update line); nothing updates by itself and there is no apply route;
 * `updates.check: false` stops the scheduled check.
 */
import type { MasterUpdateStatus } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import type { ReleaseSource } from '../src/updates/release-check.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let global: string;
let tags: string[];

const DIGEST = `sha256:${'5'.repeat(64)}`;
const source: ReleaseSource = {
  tags: async () => tags,
  release: async (tag) => ({
    notes: `## What's new in ${tag}\n- the update check`,
    url: `https://github.com/vibemachine-hq/vibemachine/releases/tag/${tag}`,
    published_at: '2026-12-08T10:00:00Z',
    commit: null,
  }),
  commit: async () => null,
  compare: async () => null,
  digest: async (tag) => (tag === 'v0.5.0' ? DIGEST : null),
};

/** A master; `install` = installed with install.sh into that dir; `version` = its build; `keep` = the same database. */
async function boot(opts: { install?: string; version?: string; keep?: boolean } = {}): Promise<void> {
  await app?.close();
  if (!opts.keep) {
    db?.close();
    db = memoryDb();
  }
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  global = tokens.create({ scope: 'controller:global' }).secret;
  app = await buildApp({
    env: loadEnv({
      VIBEM_ROLE: 'master',
      ...(opts.install ? { VIBEM_INSTALL_METHOD: 'install.sh', VIBEM_INSTALL_DIR: opts.install } : {}),
    }),
    logger: pino({ level: process.env.DEBUG_LOG ? 'error' : 'silent' }),
    db,
    tokens,
    buildInfo: {
      version: opts.version ?? '0.4.0',
      commit: null,
      dirty: null,
      built_at: null,
      image: `ghcr.io/vibemachine-hq/vibemachine:v${opts.version ?? '0.4.0'}`,
      release: true,
    },
    releaseSource: source,
  });
  await app.ready();
}

beforeEach(async () => {
  tags = ['v0.4.0', 'v0.5.0', 'latest'];
  await boot();
});
afterEach(async () => {
  await app.close();
  db.close();
});

const call = async (method: string, url: string, token: string, payload?: object) => {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
};

const updateItems = () => db.repos.inbox.list({ status: 'open', type: 'update' });

describe('master update check (VM-1334)', () => {
  it('a newer stable release shows with its notes and one calm Updates item; nothing updates by itself', async () => {
    const before = (await call('GET', '/system/update', owner)).body as unknown as MasterUpdateStatus;
    expect(before).toMatchObject({
      check: true,
      channel: 'stable',
      available: false,
      latest: null,
      current: { version: '0.4.0', tag: 'v0.4.0' },
      how: { install: null, command: null, source: 'none' },
    });
    expect(before).not.toHaveProperty('auto_apply');

    const checked = await call('POST', '/system/update/check', global);
    expect(checked.status).toBe(200);
    const s = checked.body as unknown as MasterUpdateStatus;
    expect(s.available).toBe(true);
    expect(s.latest).toMatchObject({ tag: 'v0.5.0', version: '0.5.0', channel: 'stable', digest: DIGEST });
    expect(s.latest?.notes).toContain("What's new in v0.5.0");
    expect(s.checked_at).not.toBeNull();
    expect(s.next_check_at).not.toBeNull();
    // No command known (no install.sh, no updates.command): where to look instead.
    expect(s.how).toEqual({ install: null, command: null, source: 'none' });

    const items = updateItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ dedup_key: 'updates', urgency: 'low' });
    expect(items[0]!.title).toContain('VibeMachine v0.5.0');
    expect(items[0]!.context).toContain('Install it the way this master was deployed');
    expect(items[0]!.context).toContain('never updates itself');
    expect(items[0]!.context).not.toContain('Update now');
    // A second check changes nothing and opens no second item; nothing was started.
    await call('POST', '/system/update/check', owner);
    expect(updateItems()).toHaveLength(1);
    expect(db.repos.pipelines.list(null)).toHaveLength(0);
  });

  it('updates.command: the status and the Updates item carry it with the tag (VM-1582)', async () => {
    const patched = await call('PATCH', '/config', owner, {
      updates: { command: 'internal/deploy/deploy-prod.sh --tag {tag}' },
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    const s = (await call('POST', '/system/update/check', owner)).body as unknown as MasterUpdateStatus;
    expect(s.how).toEqual({ install: null, command: 'internal/deploy/deploy-prod.sh --tag v0.5.0', source: 'config' });
    expect(updateItems()[0]!.context).toContain(
      'Install it on the host with: `internal/deploy/deploy-prod.sh --tag v0.5.0`',
    );
  });

  it('an install.sh install: its --update line, with the install dir', async () => {
    await boot({ install: '/srv/vibem' });
    const s = (await call('POST', '/system/update/check', owner)).body as unknown as MasterUpdateStatus;
    expect(s.how).toEqual({
      install: { method: 'install.sh', dir: '/srv/vibem' },
      command:
        'curl -fsSL https://github.com/vibemachine-hq/vibemachine/releases/latest/download/install.sh | sudo sh -s -- ' +
        '--update --version v0.5.0 --dir /srv/vibem',
      source: 'install.sh',
    });
    expect(updateItems()[0]!.context).toContain('--update --version v0.5.0 --dir /srv/vibem');
    // No self-update pipeline is created for it any more (VM-1345 went with VM-1582).
    expect(db.repos.pipelines.list(null)).toHaveLength(0);
  });

  it('nothing newer: no item and no command; there is no apply route', async () => {
    tags = ['v0.3.0', 'v0.4.0'];
    const s = (await call('POST', '/system/update/check', owner)).body as unknown as MasterUpdateStatus;
    expect(s.available).toBe(false);
    expect(s.how.command).toBeNull();
    expect(updateItems()).toHaveLength(0);
    expect((await call('POST', '/system/update/apply', owner, {})).status).toBe(404);
  });

  it('the channel and the check are global config; a stored auto_apply is dropped', async () => {
    const patched = await call('PATCH', '/config', owner, { updates: { check: false, channel: 'prerelease' } });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    const s = (await call('GET', '/system/update', owner)).body as unknown as MasterUpdateStatus;
    expect(s).toMatchObject({ check: false, channel: 'prerelease', next_check_at: null });
    // The old name main is still accepted and reads as prerelease (VM-1360).
    const old = await call('PATCH', '/config', owner, { updates: { channel: 'main' } });
    expect(old.status, JSON.stringify(old.body)).toBe(200);
    expect(((await call('GET', '/system/update', owner)).body as unknown as MasterUpdateStatus).channel).toBe(
      'prerelease',
    );
    // A global layer written by an older build still holding updates.auto_apply keeps working (VM-1582).
    db.repos.config.put({ ...(db.repos.config.get()?.data ?? {}), updates: { check: true, auto_apply: true } });
    const after = await call('GET', '/system/update', owner);
    expect(after.status, JSON.stringify(after.body)).toBe(200);
    expect((await call('PATCH', '/config', owner, { updates: { interval_hours: 12 } })).status).toBe(200);
  });

  it('runs and project controllers may not check', async () => {
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const tokens = new TokenService({ repos: db.repos });
    const ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    expect((await call('GET', '/system/update', ctl)).status).toBe(200);
    expect((await call('POST', '/system/update/check', ctl)).status).toBe(403);
  });

  describe('skip this version (VM-2125)', () => {
    const status = async () => (await call('GET', '/system/update', owner)).body as unknown as MasterUpdateStatus;
    const skip = (version: string | null) => call('PATCH', '/config', owner, { updates: { skipped_version: version } });

    it('skipping the available release resolves its Updates item; Settings still shows it as skipped', async () => {
      await call('POST', '/system/update/check', owner);
      expect(updateItems()).toHaveLength(1);
      const patched = await skip('0.5.0');
      expect(patched.status, JSON.stringify(patched.body)).toBe(200);
      expect(updateItems()).toHaveLength(0);
      const s = await status();
      expect(s).toMatchObject({ available: true, skipped: true, skipped_version: '0.5.0' });
      expect(s.latest?.tag).toBe('v0.5.0');
      // The command to install it anyway stays.
      expect(s.how.source).toBe('none');
      // A later check of the same release brings nothing back.
      await call('POST', '/system/update/check', owner);
      expect(updateItems()).toHaveLength(0);
      // Undo skip: the item is back.
      expect((await skip(null)).status).toBe(200);
      expect(updateItems()).toHaveLength(1);
      expect(await status()).toMatchObject({ skipped: false, skipped_version: null });
    });

    it('a newer release than the skipped one notifies again', async () => {
      await call('POST', '/system/update/check', owner);
      await skip('0.5.0');
      expect(updateItems()).toHaveLength(0);
      tags = [...tags, 'v0.5.1'];
      await call('POST', '/system/update/check', owner);
      const items = updateItems();
      expect(items).toHaveLength(1);
      expect(items[0]!.title).toContain('VibeMachine v0.5.1');
      expect(await status()).toMatchObject({ available: true, skipped: false, skipped_version: '0.5.0' });
    });

    it('a master that runs the skipped release or a newer one clears the skip', async () => {
      await skip('0.5.0');
      // Still older: the skip stays.
      await boot({ version: '0.4.1', keep: true });
      expect((await status()).skipped_version).toBe('0.5.0');
      await boot({ version: '0.5.0', keep: true });
      expect((await status()).skipped_version).toBeNull();
      expect(
        (db.repos.config.get()?.data as { updates?: { skipped_version?: unknown } }).updates?.skipped_version,
      ).toBeUndefined();
    });

    it('a version that is no version is refused', async () => {
      expect((await skip('latest')).status).toBe(400);
    });
  });
});
