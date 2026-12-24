/**
 * The notify role switches delivery (task VM-1354, SPEC §17.44.5; the notification table since VM-1734): setting
 * `integrations.roles.notify` on a layer rewrites that layer's table rows to what it names — built-in rows by channel
 * name, added notify integrations by their own name, which join every event already routed somewhere — so an added
 * ntfy server really gets the events; taking it out of the role takes it out of every row; null leaves the table. The
 * ntfy adapter publishes through a fake transport: nothing leaves the test.
 */
import { ExtensionRegistry } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { applyDataMigrations, DATA_MIGRATIONS } from '../src/db/data-migrations.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { NtfyIntegrationAdapter } from '../src/integrations/notify-ntfy.js';
import { memoryDb } from './db.js';

type Notifications = { channels?: string[]; routes?: Record<string, string[]> };

describe('notify role switches delivery (VM-1354)', () => {
  let db: MasterDatabase;
  let app: FastifyInstance;
  let owner: string;
  let shopId: string;
  let published: { server: string; body: Record<string, unknown> }[];

  beforeEach(async () => {
    db = memoryDb();
    published = [];
    // The integrations migration (VM-819) on the fresh install: the built-in web push row the role names.
    await applyDataMigrations(db, DATA_MIGRATIONS, {});
    db.repos.config.put({ schedule: { quiet_hours: null } });
    const tokens = new TokenService({ repos: db.repos });
    shopId = db.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
    owner = tokens.create({ scope: 'owner' }).secret;
    const registry = new ExtensionRegistry().register(
      'adapter',
      new NtfyIntegrationAdapter({
        transport: {
          publish: async (server, body) => {
            published.push({ server, body });
            return { status: 200, body: '' };
          },
        },
      }),
    );
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db,
      tokens,
      extensions: registry,
    });
    await app.ready();
    const res = await call('POST', '/integrations', {
      name: 'ntfy-phone',
      provider: 'ntfy',
      kinds: ['notify'],
      url: 'https://ntfy.example.com',
      settings: { topic: 'phone-alerts' },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  });
  afterEach(async () => {
    await app.close();
    db.close();
  });

  const call = async (method: string, url: string, payload?: object) => {
    const res = await app.inject({
      method: method as never,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${owner}` },
      ...(payload ? { payload } : {}),
    });
    return { status: res.statusCode, body: res.json() as Record<string, unknown> };
  };
  const settle = () => new Promise((r) => setTimeout(r, 50));
  const global = () =>
    ((db.repos.config.get()?.data ?? {}) as { notifications?: Notifications }).notifications ?? ({} as Notifications);
  const project = () =>
    ((db.repos.projects.get(shopId)!.config_overrides ?? {}) as { notifications?: Notifications }).notifications;
  const setNotify = (value: string[] | null) =>
    call('PATCH', '/config', { integrations: { roles: { notify: value } } });
  const ask = (title: string) =>
    call('POST', '/inbox', { type: 'question', title, urgency: 'urgent', options: [{ key: 'a', label: 'Go' }] });

  it('role on: the added integration joins the routed events and gets them; role off takes it out of every row', async () => {
    const on = await setNotify(['webpush', 'ntfy-phone']);
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    expect(global().channels).toBeUndefined();
    // Every event routed somewhere (the default: webpush) now names it too; unrouted events stay empty.
    expect(global().routes?.inbox_blocking).toEqual(['webpush', 'ntfy-phone']);
    expect(global().routes?.digest).toEqual(['webpush', 'ntfy-phone']);
    expect(global().routes?.inbox_question).toBeUndefined();
    // The role still reads what the owner set (the legacy mirror does not rewrite it).
    await settle();
    const roles = await call('GET', '/projects/shop/integrations');
    const notify = (roles.body.roles as { role: string; value: string[]; warnings: string[] }[]).find(
      (r) => r.role === 'notify',
    )!;
    expect(notify.value).toEqual(['webpush', 'ntfy-phone']);
    expect(notify.warnings).toEqual([]); // no "not routed" warning any more

    await ask('Blocked on the key');
    await settle();
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({ server: 'https://ntfy.example.com', body: { topic: 'phone-alerts' } });

    // Off: out of every row, nothing delivered.
    expect((await setNotify(['webpush'])).status).toBe(200);
    expect(global().routes?.inbox_blocking).toEqual(['webpush']);
    expect(global().routes?.digest).toEqual(['webpush']);
    await ask('Blocked again');
    await settle();
    expect(published).toHaveLength(1);

    // A row the owner set keeps its order; the target only leaves the rows of channels out of the role.
    await call('PATCH', '/config', { notifications: { routes: { inbox_blocking: ['ntfy-phone', 'webpush'] } } });
    expect((await setNotify(['ntfy-phone'])).status).toBe(200);
    expect(global().routes?.inbox_blocking).toEqual(['ntfy-phone']);
    // Web push left every row; the rows that named only it are empty now.
    expect(global().routes?.digest).toEqual([]);
  });

  it('a patch that sets the routes itself wins; null leaves the table as it is', async () => {
    const res = await call('PATCH', '/config', {
      integrations: { roles: { notify: ['ntfy-phone'] } },
      notifications: { routes: { health: ['webpush'] } },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(global().routes).toEqual({ health: ['webpush'] });
    expect((await setNotify(['ntfy-phone'])).status).toBe(200);
    expect(global().routes?.health).toEqual(['ntfy-phone']);
    expect((await setNotify(null)).status).toBe(200);
    expect(global().routes?.health).toEqual(['ntfy-phone']);
  });

  it('a project role leaves the notification table, which only the whole master has (VM-2840); an unknown name is refused by the role check', async () => {
    const res = await call('PATCH', '/projects/shop/config', { integrations: { roles: { notify: ['ntfy-phone'] } } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(project()).toBeUndefined();
    expect(global().routes).toBeUndefined();
    const bad = await call('PATCH', '/config', { integrations: { roles: { notify: ['nope'] } } });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).toContain('unknown integration nope');
  });
});
