/**
 * Slack channel (task VM-840): routed notifications are posted to a Slack channel through an incoming webhook or a bot
 * (its `slack` integration row, VM-1693: the vault secret holding the webhook URL or the bot token, the channel id for a bot). It
 * sends through the `slack` integration adapter's `notify` facet.
 *
 * Answer buttons come with the app-level token (the row's extra secret `app_token`, `xapp-…`): the master keeps a
 * Socket Mode WebSocket open (`apps.connections.open`) and button presses arrive over it — no public interactions
 * endpoint, like Telegram's long poll. A press answers the item as the owner (approvals only while
 * `notifications.approvals.slack` allows them, checked again on the press), acknowledges the envelope and
 * replaces the message through the payload's `response_url` without its buttons, with who answered what. With a bot,
 * presses from another channel are refused. Without the app token inbox items list their options and are answered in
 * VibeMachine.
 */
import WebSocket from 'ws';
import {
  approvalsAllowed,
  type InboxAnswerRequest,
  type InboxItem,
  type IntegrationAdapter,
  type IntegrationConfig,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { FetchLike } from '../git/fetch.js';
import {
  openSlackSocket,
  SLACK_ACTION_PREFIX,
  slackCall,
  SlackIntegrationAdapter,
  escapeSlack,
} from '../integrations/notify-slack.js';
import { answerable, notificationSettings } from './answer-links.js';
import { channelSettings } from './channel-rows.js';
import { ChannelSecrets, type ChannelVault, type SecretReader } from './channel-secrets.js';
import type { PushUrgency } from './webpush.js';

/** One Socket Mode connection. */
export interface SlackSocket {
  send(data: string): void;
  close(): void;
}
/** Opens a Socket Mode WebSocket (`ws` by default, a fake in tests). */
export type SlackConnect = (url: string, on: { message(data: string): void; close(): void }) => SlackSocket;

export const wsConnect: SlackConnect = (url, on) => {
  const ws = new WebSocket(url, { handshakeTimeout: 15_000 });
  ws.on('message', (d: WebSocket.RawData) => on.message(Buffer.isBuffer(d) ? d.toString('utf8') : String(d)));
  ws.on('close', () => on.close());
  ws.on('error', () => ws.terminate()); // 'close' follows
  return {
    send: (data) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(data);
    },
    close: () => ws.close(),
  };
};

export interface SlackDeps {
  repos: Pick<Repositories, 'config' | 'inbox' | 'integrations'>;
  vault?: ChannelVault;
  /** The `slack` integration adapter (default: one over `fetch`). */
  adapter?: IntegrationAdapter;
  /** HTTP for Socket Mode and `response_url` (and the default adapter); global fetch by default. */
  fetch?: FetchLike;
  connect?: SlackConnect;
  /** InboxService.answer as the owner. */
  answer: (item: InboxItem, input: InboxAnswerRequest) => InboxItem;
}

const URGENCY: Record<PushUrgency, 'low' | 'normal' | 'high'> = {
  high: 'high',
  normal: 'normal',
  low: 'low',
  'very-low': 'low',
};

/** `a:<item id>:<option index>` — the button value of an answer. */
export const slackAnswerValue = (itemId: string, index: number) => `a:${itemId}:${index}`;

interface SlackConfigured {
  secret: string;
  channelId: string | null;
  appToken: string | null;
  uiUrl: string | null;
}

interface BlockActions {
  type?: string;
  user?: { id?: string; username?: string; name?: string };
  channel?: { id?: string };
  response_url?: string;
  message?: { blocks?: { type?: string }[] };
  actions?: { action_id?: string; value?: string }[];
}

export class SlackChannel {
  private readonly adapter: IntegrationAdapter;
  private readonly fetchFn: FetchLike;
  private readonly connect: SlackConnect;
  private readonly secrets: ChannelSecrets;

  constructor(private readonly deps: SlackDeps) {
    this.secrets = new ChannelSecrets(deps.vault);
    this.fetchFn = deps.fetch ?? ((url, init) => fetch(url, init));
    this.adapter = deps.adapter?.facets?.notify ? deps.adapter : new SlackIntegrationAdapter({ fetch: this.fetchFn });
    this.connect = deps.connect ?? wsConnect;
  }

  /** The secrets and settings while the channel is set up (its integration enabled, the secret readable). */
  configured(): SlackConfigured | null {
    return this.build(this.secrets.value);
  }

  /** Whether the channel is set up; an external secret ref (VM-852) counts without being read (VM-2879). */
  setUp(): boolean {
    return this.build(this.secrets.present) !== null;
  }

  private readonly build = (read: SecretReader): SlackConfigured | null => {
    const n = notificationSettings(this.deps.repos);
    const slack = channelSettings(this.deps.repos, 'slack');
    const secret = read(slack.secret);
    if (!secret) return null;
    return {
      secret,
      channelId: slack.channel_id,
      // Without it the message lists its options instead of buttons: not worth losing the message.
      appToken: read(slack.app_token_secret, { optional: true }),
      uiUrl: n.ui_url?.replace(/\/+$/, '') ?? null,
    };
  };

  /** The app token of Socket Mode, null while there is none; rejects when its backend cannot be read. */
  private async appToken(): Promise<string | null> {
    if (!this.setUp()) return null;
    return this.secrets.load((read) => read(channelSettings(this.deps.repos, 'slack').app_token_secret));
  }

  private config(c: SlackConfigured): IntegrationConfig {
    return {
      id: 'notifications.slack',
      name: 'slack',
      provider: 'slack',
      kinds: ['notify'],
      url: null,
      settings: c.channelId ? { channel_id: c.channelId } : {},
      auth: { method: 'token', username: null, secret: c.secret, extra: c.appToken ? { app_token: c.appToken } : {} },
    };
  }

  /** Posts a notification; an inbox item gets answer buttons with the app token, else lists its options. */
  async send(
    n: { title: string; body: string; url: string; urgency: PushUrgency; tag?: string },
    item?: InboxItem,
  ): Promise<void> {
    const loaded = this.secrets.load(this.build);
    const c = loaded instanceof Promise ? await loaded : loaded;
    if (!c) return;
    const buttons = c.appToken != null && answerable(this.deps.repos, item, 'slack');
    const open = item && item.status === 'open' && item.options.length > 0;
    const notes: string[] = [];
    if (buttons) notes.push('Tap an option to answer.');
    else if (open) {
      notes.push(`Options: ${item.options.map((o) => o.label).join(' · ')}`);
      notes.push(c.uiUrl ? 'Answer in VibeMachine (open the title).' : 'Answer in VibeMachine.');
    }
    await this.adapter.facets!.notify!(this.config(c)).send({
      key: item?.id ?? n.tag ?? n.url,
      title: n.title,
      body: n.body,
      urgency: URGENCY[n.urgency],
      ...(c.uiUrl ? { url: `${c.uiUrl}${n.url}` } : {}),
      notes,
      ...(buttons
        ? { actions: item.options.map((o, i) => ({ id: slackAnswerValue(item.id, i), label: o.label })) }
        : {}),
    });
  }

  /** `POST /notifications/slack/test`. */
  async test(): Promise<{ ok: boolean; error: string | null }> {
    if (!this.setUp()) {
      return {
        ok: false,
        error: 'Slack is not set up: store the webhook URL (or a bot token and the channel id) and enable the channel',
      };
    }
    try {
      await this.send({
        title: 'VibeMachine test notification',
        body: 'Slack works.',
        url: '/settings?section=notifications',
        urgency: 'normal',
      });
      return { ok: true, error: null };
    } catch (err) {
      return { ok: false, error: (err as Error).message.slice(0, 300) };
    }
  }

  /**
   * Handles one Socket Mode frame: acknowledges every envelope at once, answers `block_actions` of answer buttons and
   * closes on `disconnect` (Slack asks for a reconnect). Returns what it did (tests).
   */
  async handleFrame(
    raw: string,
    socket: SlackSocket,
  ): Promise<'ack' | 'answered' | 'refused' | 'disconnect' | 'ignored'> {
    let frame: { type?: string; envelope_id?: string; payload?: BlockActions };
    try {
      frame = JSON.parse(raw) as typeof frame;
    } catch {
      return 'ignored';
    }
    if (frame.type === 'disconnect') {
      socket.close();
      return 'disconnect';
    }
    if (frame.envelope_id) socket.send(JSON.stringify({ envelope_id: frame.envelope_id }));
    if (frame.type !== 'interactive' || frame.payload?.type !== 'block_actions')
      return frame.envelope_id ? 'ack' : 'ignored';
    return this.press(frame.payload);
  }

  private async press(p: BlockActions): Promise<'answered' | 'refused' | 'ignored'> {
    const action = p.actions?.find((a) => a.action_id?.startsWith(SLACK_ACTION_PREFIX));
    if (!action) return 'ignored';
    const c = this.build(this.secrets.present);
    const respond = (body: Record<string, unknown>) => this.respond(p.response_url, body);
    const refuse = async (text: string) => {
      await respond({ response_type: 'ephemeral', replace_original: false, text });
      return 'refused' as const;
    };
    if (!c) return refuse('Slack is off in VibeMachine: answer there.');
    if (c.channelId && p.channel?.id !== c.channelId) return refuse('Not this channel.');
    const m = /^a:([0-9A-Z]{26}):(\d{1,2})$/.exec(action.value ?? '');
    const item = m ? this.deps.repos.inbox.get(m[1]!) : undefined;
    const option = item?.options[Number(m?.[2])];
    if (!item || !option) return refuse('Unknown item.');
    const why = this.tryAnswer(item, { option: option.key });
    if (why) return refuse(why);
    const who = p.user?.id ? `<@${p.user.id}>` : 'Slack';
    await respond({
      replace_original: true,
      text: `Answered: ${option.label}`,
      blocks: [
        ...(p.message?.blocks ?? []).filter((b) => b.type !== 'actions'),
        { type: 'context', elements: [{ type: 'mrkdwn', text: `✓ ${escapeSlack(option.label)} — ${who}` }] },
      ],
    });
    return 'answered';
  }

  /** Answers as the owner; returns why it did not (null = answered). */
  private tryAnswer(item: InboxItem, input: InboxAnswerRequest): string | null {
    if (item.type === 'approval' && !approvalsAllowed(notificationSettings(this.deps.repos), 'slack')) {
      return 'Approvals are answered in VibeMachine.';
    }
    if (item.status !== 'open') return `Already ${item.status}.`;
    try {
      this.deps.answer(item, input);
      return null;
    } catch (err) {
      return (err as Error).message.slice(0, 180);
    }
  }

  /** Posts to an interaction's `response_url` (Slack's hooks host only). Failures are ignored: the answer stands. */
  private async respond(url: string | undefined, body: Record<string, unknown>): Promise<void> {
    if (!url || !/^https:\/\/hooks\.slack\.com\//.test(url)) return;
    await slackCall(this.fetchFn, url, { method: 'POST', body }, 10_000).catch(() => undefined);
  }

  /**
   * One Socket Mode session: opens a connection with the app token and handles frames until Slack closes it, the
   * channel or its app token goes away (checked every 30 s) or `signal` aborts.
   */
  async session(signal: AbortSignal, appToken: string): Promise<void> {
    const open = await openSlackSocket(this.fetchFn, appToken);
    if ('error' in open) throw new Error(open.error);
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearInterval(check);
        signal.removeEventListener('abort', stop);
        resolve();
      };
      const socket = this.connect(open.url, {
        message: (data) => void this.handleFrame(data, socket).catch(() => undefined),
        close: finish,
      });
      const stop = () => (socket.close(), finish());
      const check = setInterval(() => {
        // An unreadable token (its backend is down) does not end a connection that works.
        void this.appToken().then(
          (now) => {
            if (now !== appToken) stop();
          },
          () => undefined,
        );
      }, 30_000);
      check.unref?.();
      signal.addEventListener('abort', stop, { once: true });
    });
  }

  /**
   * The Socket Mode loop (app start → close): connected while the channel has an app token, checks every 30 s while
   * it has none, reconnects after Slack's `disconnect`, backs off 15 s after an error.
   */
  run(signal: AbortSignal, onError: (err: unknown) => void): void {
    const wait = (ms: number) =>
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, ms);
        t.unref?.();
        signal.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
      });
    void (async () => {
      while (!signal.aborted) {
        try {
          const appToken = await this.appToken();
          if (!appToken) {
            await wait(30_000);
            continue;
          }
          const started = Date.now();
          await this.session(signal, appToken);
          // A connection that ended at once (refused upgrade) must not spin.
          if (Date.now() - started < 5_000) await wait(5_000);
        } catch (err) {
          if (signal.aborted) break;
          onError(err);
          await wait(15_000);
        }
      }
    })();
  }
}
