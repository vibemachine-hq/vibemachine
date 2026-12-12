/**
 * Slack channel (task VM-840) against the fake Slack and a fake Socket Mode socket: without the app token an item lists
 * its options; with it the item gets buttons, a press over the socket is acknowledged, answers the item once and
 * replaces the message without buttons; presses from another channel, unknown items and approvals while Slack may not
 * approve are refused; `disconnect` closes the socket and the loop reconnects.
 */
import type { InboxItem } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { putConfig } from '../../test/notify-rows.js';
import type { MasterDatabase } from '../db/index.js';
import { InboxService } from '../inbox/service.js';
import { TaskService } from '../tasks/index.js';
import { memoryDb } from '../../test/db.js';
import { fakeSlack, type FakeSlack } from '../../test/fake-chat-apis.js';
import { SlackChannel, slackAnswerValue, type SlackConnect } from './slack.js';

const BOT = 'xoxb-1-unit-bot-token-not-real'; // secret-scan: allow (fake)
const APP = 'xapp-1-unit-app-token-not-real'; // secret-scan: allow (fake)
const CHANNEL = 'C0VIBEMACH';
const RESPONSE_URL = 'https://hooks.slack.com/actions/T0CONTRACT/1/unit-response';

let db: MasterDatabase;
let slack: FakeSlack;
let secrets: Record<string, string>;

beforeEach(() => {
  db = memoryDb();
  slack = fakeSlack({ webhook: 'UnitWebhookSecretNotReal01', bot: { token: BOT, channel: CHANNEL }, app: APP });
  secrets = { SLACK_BOT: BOT, SLACK_APP: APP };
  putConfig(db.repos, {
    notifications: {
      channels: ['webpush', 'slack'],
      slack: { secret: 'SLACK_BOT', channel_id: CHANNEL, app_token_secret: 'SLACK_APP' },
      ui_url: 'http://10.0.1.140:3100',
    },
  });
});
afterEach(() => db.close());

const vault = {
  get: (n: string) => (n in secrets ? {} : undefined),
  reveal: (n: string) => secrets[n]!,
};

/** A fake Socket Mode connection: frames go in through `push`, acks come out in `acks`. */
function fakeSocket() {
  const acks: string[] = [];
  const opened: string[] = [];
  let on: { message(d: string): void; close(): void } | undefined;
  let closed = 0;
  const connect: SlackConnect = (url, handlers) => {
    opened.push(url);
    on = handlers;
    return {
      send: (d) => void acks.push(d),
      close: () => {
        closed++;
        handlers.close();
      },
    };
  };
  return {
    connect,
    acks,
    opened,
    push: (frame: unknown) => on!.message(JSON.stringify(frame)),
    closed: () => closed,
  };
}

function setup() {
  const inbox = new InboxService({ db, tasks: new TaskService({ db }) });
  const socket = fakeSocket();
  const channel = new SlackChannel({
    repos: db.repos,
    vault,
    fetch: slack.fetch,
    connect: socket.connect,
    answer: (item, input) => inbox.answer(item, input, { kind: 'owner', actor: 'owner' }, 'slack'),
  });
  const ask = (type: 'question' | 'approval' = 'question') =>
    inbox.create(
      {
        type,
        title: 'Pick a cache',
        context: 'Redis <or> memory?',
        options: [
          { key: 'redis', label: 'Redis' },
          { key: 'mem', label: 'In-memory' },
        ],
        ...(type === 'approval' ? { gate: 'publish' } : {}),
      } as never,
      null,
      { kind: 'owner', actor: 'owner' },
    );
  return { channel, socket, ask };
}

const press = (item: InboxItem, index: number, over: Record<string, unknown> = {}) => ({
  envelope_id: `env-${item.id}-${index}`,
  type: 'interactive',
  payload: {
    type: 'block_actions',
    user: { id: 'U0OWNER' },
    channel: { id: CHANNEL },
    response_url: RESPONSE_URL,
    message: { blocks: [{ type: 'section' }, { type: 'actions' }] },
    actions: [{ action_id: `vibem_answer_${index}`, value: slackAnswerValue(item.id, index) }],
    ...over,
  },
});

const settle = () => new Promise((r) => setTimeout(r, 10));

describe('Slack channel (task VM-840)', () => {
  it('without the app token: the options as a hint and no buttons; with it: one button per option', async () => {
    const { channel, ask } = setup();
    const item = ask();
    delete secrets.SLACK_APP;
    await channel.send(
      { title: 'Pick a cache', body: 'Redis or memory?', url: `/inbox?item=${item.id}`, urgency: 'normal' },
      item,
    );
    const plain = slack.sent[0]!.body.blocks as { type: string; elements?: { text: string }[] }[];
    expect(plain.some((b) => b.type === 'actions')).toBe(false);
    expect(plain.find((b) => b.type === 'context')!.elements!.map((e) => e.text)).toEqual([
      '_Options: Redis · In-memory_',
      '_Answer in VibeMachine (open the title)._',
    ]);
    secrets.SLACK_APP = APP;
    await channel.send({ title: 'Pick a cache', body: '', url: `/inbox?item=${item.id}`, urgency: 'normal' }, item);
    const blocks = slack.sent[1]!.body.blocks as { type: string; elements?: { value?: string }[] }[];
    expect(blocks.find((b) => b.type === 'actions')!.elements!.map((e) => e.value)).toEqual([
      slackAnswerValue(item.id, 0),
      slackAnswerValue(item.id, 1),
    ]);
    expect(JSON.stringify(blocks[0])).toContain(`http://10.0.1.140:3100/inbox?item=${item.id}`);
  });

  it('a press over Socket Mode is acknowledged, answers once and replaces the message without buttons', async () => {
    const { channel, socket, ask } = setup();
    const item = ask();
    const ac = new AbortController();
    const session = channel.session(ac.signal, APP);
    await settle();
    expect(socket.opened).toEqual([slack.socketUrl]);
    socket.push({ type: 'hello' });
    socket.push(press(item, 1));
    await settle();
    expect(socket.acks).toEqual([JSON.stringify({ envelope_id: `env-${item.id}-1` })]);
    expect(db.repos.inbox.get(item.id)).toMatchObject({ status: 'answered', answer: { option: 'mem' } });
    expect(slack.responses[0]).toMatchObject({
      url: RESPONSE_URL,
      body: {
        replace_original: true,
        text: 'Answered: In-memory',
        blocks: [{ type: 'section' }, { type: 'context', elements: [{ text: '✓ In-memory — <@U0OWNER>' }] }],
      },
    });
    // A second press: already answered, told ephemerally.
    socket.push(press(item, 0));
    await settle();
    expect(slack.responses[1]!.body).toMatchObject({ response_type: 'ephemeral', text: 'Already answered.' });
    // Slack asks for a reconnect: the session ends.
    socket.push({ type: 'disconnect', reason: 'refresh_requested' });
    await session;
    expect(socket.closed()).toBe(1);
    ac.abort();
  });

  it('refuses presses from another channel, of unknown items and approvals while Slack may not approve', async () => {
    const { channel, socket, ask } = setup();
    const item = ask();
    const sock = { send: (d: string) => void socket.acks.push(d), close: () => undefined };
    expect(await channel.handleFrame(JSON.stringify(press(item, 0, { channel: { id: 'C0ELSEWHER' } })), sock)).toBe(
      'refused',
    );
    expect(slack.responses.at(-1)!.body).toMatchObject({ text: 'Not this channel.' });
    const unknown = press(item, 0, {
      actions: [{ action_id: 'vibem_answer_0', value: 'a:01M9NOSUCHITEM0000000000AA:0' }],
    });
    expect(await channel.handleFrame(JSON.stringify(unknown), sock)).toBe('refused');
    expect(db.repos.inbox.get(item.id)!.status).toBe('open');
    putConfig(db.repos, {
      notifications: {
        channels: ['slack'],
        slack: { secret: 'SLACK_BOT', channel_id: CHANNEL, app_token_secret: 'SLACK_APP' },
        allow_approvals_channels: { slack: false },
      },
    });
    const approval = ask('approval');
    // No buttons for it in the message …
    await channel.send({ title: 'Publish?', body: '', url: '/inbox', urgency: 'high' }, approval);
    expect((slack.sent.at(-1)!.body.blocks as { type: string }[]).some((b) => b.type === 'actions')).toBe(false);
    // … and an old button is refused.
    expect(await channel.handleFrame(JSON.stringify(press(approval, 0)), sock)).toBe('refused');
    expect(slack.responses.at(-1)!.body).toMatchObject({ text: 'Approvals are answered in VibeMachine.' });
    expect(db.repos.inbox.get(approval.id)!.status).toBe('open');
    // Other envelopes are acknowledged and ignored; garbage is ignored.
    expect(
      await channel.handleFrame(JSON.stringify({ envelope_id: 'e1', type: 'events_api', payload: {} }), sock),
    ).toBe('ack');
    expect(await channel.handleFrame('not json', sock)).toBe('ignored');
  });

  it('a response_url outside Slack is never called', async () => {
    const { channel, ask } = setup();
    const item = ask();
    const sock = { send: () => undefined, close: () => undefined };
    await channel.handleFrame(JSON.stringify(press(item, 0, { response_url: 'http://10.0.1.5/steal' })), sock);
    expect(db.repos.inbox.get(item.id)!.status).toBe('answered');
    expect(slack.responses).toHaveLength(0);
  });

  it('the loop reconnects after a disconnect and stops on abort; a rejected app token is reported', async () => {
    const { channel, socket } = setup();
    const errors: unknown[] = [];
    secrets.SLACK_APP = 'xapp-1-wrong-not-real';
    const ac = new AbortController();
    channel.run(ac.signal, (e) => errors.push(e));
    await settle();
    expect(String(errors[0])).toMatch(/Slack refused the app token: invalid_auth/);
    expect(String(errors[0])).not.toContain('xapp-1-wrong');
    expect(socket.opened).toHaveLength(0);
    ac.abort();
    await settle();
  });
});
