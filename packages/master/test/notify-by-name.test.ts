/**
 * Notifications routed by integration name (task VM-1352, SPEC §17.44.5): an owner-added notify integration (a second
 * ntfy server) delivers when a row of the notification table names it (VM-1734), with the ntfy answer buttons; unknown
 * names are refused; a rename and a removal of the integration follow in the config. The ntfy adapter publishes
 * through a fake transport: nothing leaves the test.
 */
import { ExtensionRegistry } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { NtfyIntegrationAdapter } from '../src/integrations/notify-ntfy.js';
import { memoryDb } from './db.js';

describe('notifications by integration name (VM-1352)', () => {
  let db: MasterDatabase;
  let app: FastifyInstance;
  let owner: string;
  let published: { server: string; body: Record<string, unknown> }[];
  let legacy: Record<string, unknown>[];

  beforeEach(async () => {
    db = memoryDb();
    published = [];
    legacy = [];
    db.repos.config.put({ schedule: { quiet_hours: null } });
    const tokens = new TokenService({ repos: db.repos });
    db.repos.projects.create({ slug: 'shop', name: 'Shop' });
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
      // The built-in ntfy channel keeps its own sender.
      ntfyTransport: {
        publish: async (_server, body) => {
          legacy.push(body);
          return { status: 200, body: '' };
        },
      },
    });
    await app.ready();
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
  const channels = () =>
    (db.repos.config.get()?.data as { notifications: { channels?: string[]; routes: Record<string, string[]> } })
      .notifications;

  async function addPhone(): Promise<void> {
    const res = await call('POST', '/integrations', {
      name: 'ntfy-phone',
      provider: 'ntfy',
      kinds: ['notify'],
      url: 'https://ntfy.example.com',
      settings: { topic: 'phone-alerts' },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  }

  it('an added ntfy integration routed by name gets the event with answer buttons; the built-in ntfy does not', async () => {
    await addPhone();
    const patch = await call('PATCH', '/config', {
      notifications: {
        ui_url: 'http://vibem.example.com:3100',
        routes: { inbox_question: ['ntfy-phone'] },
      },
    });
    expect(patch.status, JSON.stringify(patch.body)).toBe(200);
    await call('POST', '/inbox', { type: 'question', title: 'Deploy now?', options: [{ key: 'a', label: 'Yes' }] });
    await settle();
    expect(published).toHaveLength(1);
    expect(published[0]!.server).toBe('https://ntfy.example.com');
    expect(published[0]!.body).toMatchObject({ topic: 'phone-alerts', title: expect.stringContaining('Deploy now?') });
    const action = (published[0]!.body.actions as { url: string }[])[0]!;
    expect(action.url).toMatch(/^http:\/\/vibem\.example\.com:3100\/api\/v1\/notifications\/answer\//);
    expect((await app.inject({ method: 'POST', url: new URL(action.url).pathname })).json()).toEqual({
      ok: true,
      message: 'Answered: Yes',
    });
    expect(legacy).toEqual([]);

    // Not routed for that event: nothing. Disabled: nothing.
    await call('POST', '/inbox', { type: 'assumption', title: 'Picked a', options: [] });
    await settle();
    expect(published).toHaveLength(1);
    expect((await call('PATCH', '/integrations/ntfy-phone', { enabled: false })).status).toBe(200);
    await call('POST', '/inbox', { type: 'question', title: 'Again?', options: [{ key: 'a', label: 'Yes' }] });
    await settle();
    expect(published).toHaveLength(1);
  });

  it('sends one real test message through an added integration by name or id (VM-2194)', async () => {
    await addPhone();
    const id = (await call('GET', '/integrations/ntfy-phone')).body.id as string;
    expect(await call('POST', '/integrations/NTFY-PHONE/notify-test')).toEqual({
      status: 200,
      body: { ok: true, error: null },
    });
    expect((await call('POST', `/integrations/${id}/notify-test`)).body).toEqual({ ok: true, error: null });
    expect(published).toHaveLength(2);
    expect(published[0]!.body).toMatchObject({ topic: 'phone-alerts', title: 'VibeMachine test notification' });
    expect(legacy).toEqual([]);
    // Unknown names and the built-in channels (their own test) are not this route's.
    expect((await call('POST', '/integrations/nope/notify-test')).status).toBe(404);
    expect((await call('POST', '/integrations/ntfy/notify-test')).status).toBe(404);
    // Disabled: refused with a reason, nothing sent.
    expect((await call('PATCH', '/integrations/ntfy-phone', { enabled: false })).status).toBe(200);
    expect((await call('POST', '/integrations/ntfy-phone/notify-test')).body).toEqual({
      ok: false,
      error: 'ntfy-phone cannot send: enable it first',
    });
    expect(published).toHaveLength(2);
  });

  it('refuses unknown names; a rename follows in the routes and a removal leaves them', async () => {
    const unknown = await call('PATCH', '/config', {
      notifications: { routes: { inbox_blocking: ['webpush', 'ntfy-phone'] } },
    });
    expect(unknown.status).toBe(400);
    expect(JSON.stringify(unknown.body)).toContain('ntfy-phone');
    await addPhone();
    const ok = await call('PATCH', '/config', {
      notifications: { routes: { inbox_blocking: ['webpush', 'ntfy-phone'] } },
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await call('PATCH', '/integrations/ntfy-phone', { name: 'ntfy-pocket' })).status).toBe(200);
    expect(channels().channels).toBeUndefined();
    expect(channels().routes.inbox_blocking).toEqual(['webpush', 'ntfy-pocket']);
    expect((await call('DELETE', '/integrations/ntfy-pocket')).status).toBe(200);
    expect(channels().routes.inbox_blocking).toEqual(['webpush']);
  });
});
