/**
 * Web push answer buttons (task 488): inbox items carry up to two actions whose URLs are signed one-time answer links
 * of the `webpush` channel; approvals only while `notifications.allow_approvals` allows web push.
 */
import { createECDH, randomBytes } from 'node:crypto';
import type { EventEnvelope, InboxItem } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { memoryDb } from '../../test/db.js';
import { AnswerLinks, type LinkChannel } from './answer-links.js';
import { PushService, type PushPayload } from './service.js';

let db: MasterDatabase;
const store = new Map<string, string>();
const vault = {
  get: (n: string) => (store.has(n) ? {} : undefined),
  reveal: (n: string) => store.get(n)!,
  put: ({ name, value }: { name: string; value: string }) => void store.set(name, value),
};

beforeEach(() => {
  db = memoryDb();
  store.clear();
  db.repos.config.put({ schedule: { quiet_hours: null }, notifications: { routes: { inbox_question: ['webpush'] } } });
  const e = createECDH('prime256v1');
  e.generateKeys();
  db.repos.pushSubscriptions.create({
    endpoint: 'https://push.example/1',
    keys: { p256dh: e.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
  });
});
afterEach(() => db.close());

function setup() {
  const answered: { id: string; option: string | undefined; channel: LinkChannel }[] = [];
  const push = new PushService({ repos: db.repos, vault });
  push.links = new AnswerLinks({
    repos: db.repos,
    vault,
    answer: (item, input, channel) => {
      answered.push({ id: item.id, option: input.option, channel });
      return item;
    },
  });
  const payloads: PushPayload[] = [];
  push.send = (_subs, payload) => {
    payloads.push(payload);
    return Promise.resolve({ sent: 1, failed: 0, removed: 0, results: [] });
  };
  return { push, payloads, answered };
}

const created = (type: 'question' | 'approval', options = ['Approve', 'Reject', 'Later']): EventEnvelope => {
  const item = db.repos.inbox.create({
    project_id: null,
    type,
    title: type === 'approval' ? 'Deploy to prod?' : 'Pick one',
    context: '',
    options: options.map((label) => ({ key: label.toLowerCase(), label })),
    urgency: 'normal',
    created_by: 'owner',
  } as never) as InboxItem;
  return { seq: 1, ts: new Date().toISOString(), type: 'inbox.created', data: item as never };
};

describe('web push answer buttons (task 488)', () => {
  it('approvals get Approve/Reject by default; a button answers once through the web push channel', async () => {
    const { push, payloads, answered } = setup();
    const ev = created('approval');
    await push.onEvent(ev);
    const actions = payloads[0]!.actions!;
    expect(actions.map((a) => [a.action, a.title])).toEqual([
      ['answer-0', 'Approve'],
      ['answer-1', 'Reject'],
    ]);
    expect(actions[0]!.url).toMatch(/^\/api\/v1\/notifications\/answer\/[0-9A-Z]{26}\.0\.w\./);
    const token = actions[0]!.url.split('/').pop()!;
    expect(push.links!.answerByToken(token)).toEqual({ ok: true, message: 'Answered: Approve' });
    expect(answered).toEqual([{ id: (ev.data as InboxItem).id, option: 'approve', channel: 'webpush' }]);
  });

  it('web push turned off for approvals: no buttons, and earlier buttons are refused; questions keep theirs', async () => {
    const { push, payloads } = setup();
    const ev = created('approval');
    await push.onEvent(ev);
    const token = payloads[0]!.actions![0]!.url.split('/').pop()!;
    db.repos.config.put({
      schedule: { quiet_hours: null },
      notifications: { routes: { inbox_question: ['webpush'] }, allow_approvals_channels: { webpush: false } },
    });
    await push.onEvent(created('approval'));
    expect(payloads[1]!.actions).toBeUndefined();
    expect(push.links!.answerByToken(token).message).toBe('Approvals are answered in VibeMachine.');
    await push.onEvent(created('question', ['Yes', 'No']));
    expect(payloads[2]!.actions!.map((a) => a.title)).toEqual(['Yes', 'No']);
  });

  it('items without options and other events carry no buttons', async () => {
    const { push, payloads } = setup();
    await push.onEvent(created('question', []));
    expect(payloads[0]!.actions).toBeUndefined();
  });
});
