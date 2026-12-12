/**
 * ntfy channel (task 289) with a fake publisher: title/priority/click URL, answer buttons as signed one-time links,
 * expiry, tampering, approvals (task 488: buttons while `notifications.allow_approvals` allows them).
 */
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { putConfig } from '../../test/notify-rows.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/index.js';
import { InboxService } from '../inbox/service.js';
import { TaskService } from '../tasks/index.js';
import { memoryDb } from '../../test/db.js';
import { AnswerLinks } from './answer-links.js';
import { ANSWER_TTL_MS, NtfyChannel, type NtfyTransport } from './ntfy.js';

let db: MasterDatabase;
let published: { server: string; body: Record<string, unknown>; token: string | null }[];
let t: number;
const store = new Map<string, string>();
const vault = {
  get: (n: string) => (store.has(n) ? {} : undefined),
  reveal: (n: string) => store.get(n)!,
  put: ({ name, value }: { name: string; value: string }) => void store.set(name, value),
};

beforeEach(() => {
  db = memoryDb();
  published = [];
  store.clear();
  store.set('NTFY_TOKEN', 'tk_123');
  t = Date.parse('2026-11-28T10:00:00Z');
  putConfig(db.repos, {
    notifications: {
      channels: ['webpush', 'ntfy'],
      ntfy: { server: 'http://ntfy.lan:8090', topic: 'vibem-abc', token_secret: 'NTFY_TOKEN' },
      ui_url: 'http://10.0.1.140:3100/',
    },
  });
});
afterEach(() => db.close());

const activity: { type: string; actor: string; summary: string }[] = [];
function setup() {
  activity.length = 0;
  const events = new EventBus({ repos: db.repos, transaction: db.transaction });
  const publish = events.publish.bind(events);
  events.publish = (raw) => {
    activity.push(raw as (typeof activity)[number]);
    return publish(raw);
  };
  const inbox = new InboxService({ db, tasks: new TaskService({ db }), events });
  const transport: NtfyTransport = {
    publish: async (server, body, token) => {
      published.push({ server, body, token });
      return { status: 200, body: '' };
    },
  };
  const ntfy = new NtfyChannel({
    repos: db.repos,
    vault,
    transport,
    now: () => t,
    answer: (item, input) => inbox.answer(item, input, { kind: 'owner', actor: 'owner' }, 'ntfy'),
  });
  const ask = (type: 'question' | 'approval' = 'question', urgency: 'normal' | 'urgent' = 'urgent') =>
    inbox.create(
      {
        type,
        title: 'Pick a cache',
        urgency,
        options: [
          { key: 'redis', label: 'Redis' },
          { key: 'mem', label: 'In-memory' },
        ],
        ...(type === 'approval' ? { gate: 'publish' } : {}),
      } as never,
      null,
      { kind: 'owner', actor: 'owner' },
    );
  return { ntfy, ask };
}

describe('ntfy channel (task 289)', () => {
  it('publishes title, priority, click URL and signed answer buttons; a tap answers once', async () => {
    const { ntfy, ask } = setup();
    const item = ask();
    await ntfy.send(
      { title: 'Pick a cache', body: 'Redis or memory?', url: `/inbox?item=${item.id}`, urgency: 'high' },
      item,
    );
    const p = published[0]!;
    expect(p).toMatchObject({ server: 'http://ntfy.lan:8090', token: 'tk_123' });
    expect(p.body).toMatchObject({
      topic: 'vibem-abc',
      title: 'Pick a cache',
      message: 'Redis or memory?',
      priority: 5,
      tags: ['rotating_light'],
      click: `http://10.0.1.140:3100/inbox?item=${item.id}`,
    });
    const actions = p.body.actions as { label: string; url: string; method: string }[];
    expect(actions.map((a) => [a.label, a.method])).toEqual([
      ['Redis', 'POST'],
      ['In-memory', 'POST'],
    ]);
    expect(actions[1]!.url).toMatch(/^http:\/\/10\.0\.1\.140:3100\/api\/v1\/notifications\/answer\/[0-9A-Z]{26}\.1\./);
    expect(store.has('VIBEM_ANSWER_KEY')).toBe(true);
    const token = actions[1]!.url.split('/').pop()!;
    expect(ntfy.answerByToken(token)).toEqual({ ok: true, message: 'Answered: In-memory' });
    expect(db.repos.inbox.get(item.id)).toMatchObject({ status: 'answered', answer: { option: 'mem', by: 'owner' } });
    // The activity tells a phone tap from a UI click (task 464).
    expect(activity.find((e) => e.type === 'inbox.answered')).toMatchObject({
      actor: 'owner',
      summary: 'Pick a cache → In-memory (via ntfy)',
    });
    expect(ntfy.answerByToken(token)).toEqual({ ok: false, message: 'Already answered.' });
  });

  it('refuses tampered, expired and foreign tokens', async () => {
    const { ntfy, ask } = setup();
    const item = ask();
    const token = ntfy.answerToken(item.id, 0);
    const forged = token.replace(/\.0\./, '.1.');
    expect(ntfy.answerByToken(forged)).toEqual({ ok: false, message: 'Invalid link.' });
    // The channel is signed too: a web push token cannot pass as another channel's.
    expect(ntfy.answerByToken(token.replace('.n.', '.w.'))).toEqual({ ok: false, message: 'Invalid link.' });
    expect(ntfy.answerByToken('nonsense')).toEqual({ ok: false, message: 'Invalid link.' });
    t += ANSWER_TTL_MS + 1;
    expect(ntfy.answerByToken(token).message).toMatch(/expired/);
    expect(db.repos.inbox.get(item.id)!.status).toBe('open');
  });

  it('approvals get buttons by default (task 488); off for ntfy, no buttons and old buttons stop working', async () => {
    const { ntfy, ask } = setup();
    const approval = ask('approval', 'normal');
    await ntfy.send({ title: 'Deploy?', body: '', url: '/inbox', urgency: 'normal' }, approval);
    const actions = (published.at(-1)!.body as { actions: { label: string; url: string }[] }).actions;
    expect(actions.map((a) => a.label)).toEqual(['Redis', 'In-memory']);
    const token = actions[0]!.url.split('/').pop()!;
    putConfig(db.repos, {
      notifications: {
        channels: ['webpush', 'ntfy'],
        ntfy: { server: 'http://ntfy.lan:8090', topic: 'vibem-abc', token_secret: 'NTFY_TOKEN' },
        ui_url: 'http://10.0.1.140:3100/',
        allow_approvals_channels: { ntfy: false },
      },
    });
    await ntfy.send({ title: 'Deploy?', body: '', url: '/inbox', urgency: 'normal' }, approval);
    expect(published.at(-1)!.body).not.toHaveProperty('actions');
    expect(published.at(-1)!.body).toMatchObject({ priority: 3, tags: ['inbox_tray'] });
    expect(ntfy.answerByToken(token).message).toBe('Approvals are answered in VibeMachine.');
    expect(db.repos.inbox.get(approval.id)!.status).toBe('open');
    // Back on: the same button answers once, as the owner.
    putConfig(db.repos, {
      notifications: {
        channels: ['webpush', 'ntfy'],
        ntfy: { server: 'http://ntfy.lan:8090', topic: 'vibem-abc', token_secret: 'NTFY_TOKEN' },
        ui_url: 'http://10.0.1.140:3100/',
      },
    });
    expect(ntfy.answerByToken(token)).toEqual({ ok: true, message: 'Answered: Redis' });
    expect(ntfy.answerByToken(token)).toEqual({ ok: false, message: 'Already answered.' });
  });

  it('accepts tokens issued before task 488 (no channel segment)', () => {
    const { ntfy, ask } = setup();
    const item = ask();
    const legacy = new AnswerLinks({ repos: db.repos, vault, now: () => t, answer: () => item });
    const token = legacy.token(item.id, 1, 'ntfy');
    const [id, idx, , exp] = token.split('.');
    const payload = `${id}.${idx}.${exp}`;
    const key = Buffer.from(store.get('VIBEM_ANSWER_KEY')!, 'base64url');
    const sig = createHmac('sha256', key).update(payload).digest('base64url').slice(0, 32);
    expect(ntfy.answerByToken(`${payload}.${sig}`)).toEqual({ ok: true, message: 'Answered: In-memory' });
  });

  it('is off without a topic or with an unknown token secret; the test says why', async () => {
    putConfig(db.repos, { notifications: { channels: ['ntfy'], ntfy: { topic: null } } });
    const { ntfy } = setup();
    expect(ntfy.configured()).toBeNull();
    expect(await ntfy.test()).toMatchObject({ ok: false });
    putConfig(db.repos, { notifications: { channels: ['ntfy'], ntfy: { topic: 'x', token_secret: 'MISSING' } } });
    expect(ntfy.configured()).toBeNull();
    putConfig(db.repos, { notifications: { channels: ['ntfy'], ntfy: { topic: 'x' } } });
    expect(await ntfy.test()).toEqual({ ok: true, error: null });
    expect(published[0]!.body).not.toHaveProperty('click');
  });
});
