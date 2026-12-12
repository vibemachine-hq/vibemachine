/**
 * ntfy against a real ntfy server (task 289; `scripts/ntfy-it.sh` starts a throwaway one): an urgent inbox item
 * arrives with title, priority and click URL; its answer action answers the item once; quiet hours hold a normal
 * item; the test button publishes. The channel reads its `ntfy` integration row (VM-1693).
 */
import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';
import { putConfig } from './notify-rows.js';

const url = process.env.VIBEM_IT_NTFY_URL;

interface NtfyMessage {
  event: string;
  title?: string;
  message?: string;
  priority?: number;
  click?: string;
  actions?: { action: string; label: string; url: string; method: string }[];
}

describe.skipIf(!url)('ntfy against a real ntfy server (task 289)', () => {
  let db: MasterDatabase;
  let app: FastifyInstance;
  let owner: string;
  const topic = `vibem-it-${randomBytes(6).toString('hex')}`;

  const call = async (method: string, path: string, payload?: object) => {
    const res = await app.inject({
      method: method as never,
      url: `/api/v1${path}`,
      headers: { authorization: `Bearer ${owner}` },
      ...(payload ? { payload } : {}),
    });
    return { status: res.statusCode, body: res.json() as Record<string, unknown> };
  };
  const messages = async (): Promise<NtfyMessage[]> => {
    const res = await fetch(`${url}/${topic}/json?poll=1`);
    return (await res.text())
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as NtfyMessage)
      .filter((m) => m.event === 'message');
  };
  const until = async (n: number) => {
    for (let i = 0; i < 50; i++) {
      const m = await messages();
      if (m.length >= n) return m;
      await new Promise((r) => setTimeout(r, 100));
    }
    return messages();
  };

  beforeAll(async () => {
    db = memoryDb();
    // The channel's server and topic live on its `ntfy` integration row (VM-1693), the routing in the config.
    putConfig(db.repos, {
      schedule: { timezone: 'UTC', quiet_hours: null },
      notifications: {
        channels: ['ntfy'],
        ntfy: { server: url!, topic },
        ui_url: 'http://vibem.test:3100',
        routes: { inbox_blocking: ['ntfy'], inbox_question: ['ntfy'] },
      },
    });
    const tokens = new TokenService({ repos: db.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    db.close();
  });

  it('an urgent item arrives with title, priority, click URL and an answer action that works once', async () => {
    const item = await call('POST', '/inbox', {
      type: 'question',
      title: 'Округлювати суми?',
      context: 'Up or down?',
      urgency: 'urgent',
      options: [
        { key: 'up', label: 'Up' },
        { key: 'down', label: 'Down' },
      ],
    });
    expect(item.status).toBe(201);
    const [m] = await until(1);
    expect(m).toMatchObject({
      title: 'Округлювати суми?',
      message: 'Up or down?',
      priority: 5,
      click: `http://vibem.test:3100/inbox?item=${item.body.id as string}`,
    });
    expect(m!.actions!.map((a) => [a.action, a.label, a.method])).toEqual([
      ['http', 'Up', 'POST'],
      ['http', 'Down', 'POST'],
    ]);
    const path = new URL(m!.actions![1]!.url).pathname;
    const tap = async () => (await app.inject({ method: 'POST', url: path })).json() as { ok: boolean };
    expect(await tap()).toMatchObject({ ok: true });
    expect(db.repos.inbox.get(item.body.id as string)).toMatchObject({
      status: 'answered',
      answer: { option: 'down' },
    });
    expect(await tap()).toMatchObject({ ok: false });
  });

  it('quiet hours hold a normal item; the test button publishes', async () => {
    const before = (await messages()).length;
    db.repos.config.put({
      ...(db.repos.config.get()!.data as object),
      schedule: { timezone: 'UTC', quiet_hours: '00:00-23:59' },
    });
    await call('POST', '/inbox', { type: 'question', title: 'Later', blocking: false });
    await new Promise((r) => setTimeout(r, 500));
    expect((await messages()).length).toBe(before);
    expect(db.repos.pushHeld.list()).toHaveLength(1);
    const test = await call('POST', '/notifications/ntfy/test');
    expect(test.body).toEqual({ ok: true, error: null });
    const after = await until(before + 1);
    expect(after.at(-1)).toMatchObject({ title: 'VibeMachine test notification' });
  });
});
