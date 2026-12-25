/**
 * ntfy channel (task 289, decision 48): routed notifications are published to an ntfy topic — public ntfy.sh or a
 * self-hosted server (compose profile `ntfy`) — with title, priority, tags, a click URL into the UI and, for inbox
 * items, up to three answer buttons. A button is an ntfy `http` action that POSTs to the master's **signed answer
 * URL** `/api/v1/notifications/answer/<token>`: the token names the item and option, expires after 7 days and is
 * signed with an HMAC key the master keeps in the vault (`VIBEM_ANSWER_KEY`). It works once — the item is answered
 * afterwards, so a replay is refused (`AnswerLinks`). Approvals get buttons while `notifications.approvals.ntfy`
 * allows them (decision 66, task 488).
 */
import type { IntegrationAdapter, IntegrationConfig, InboxAnswerRequest, InboxItem } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { NtfyIntegrationAdapter, ntfyAuth } from '../integrations/notify-ntfy.js';
import { AnswerLinks, answerable, notificationSettings } from './answer-links.js';
import { channelConfig } from './channel-rows.js';
import { ChannelSecrets, type ChannelVault, type SecretReader } from './channel-secrets.js';
import type { PushUrgency } from './webpush.js';

export { ANSWER_KEY_SECRET, ANSWER_TTL_MS } from './answer-links.js';
/** ntfy shows at most three action buttons. */
const MAX_ACTIONS = 3;
/** The server of a row without a URL. */
const DEFAULT_SERVER = 'https://ntfy.sh';

/** One HTTP publish (a fake in tests); `token` = the bare access token, a Basic login stays the whole header. */
export interface NtfyTransport {
  publish(
    server: string,
    body: Record<string, unknown>,
    token: string | null,
  ): Promise<{ status: number; body: string }>;
}

export interface NtfyDeps {
  repos: Pick<Repositories, 'config' | 'inbox' | 'integrations'>;
  vault?: ChannelVault & { put(input: { name: string; value: string }): unknown };
  transport?: NtfyTransport;
  answer: (item: InboxItem, input: InboxAnswerRequest) => InboxItem;
  /** Shared signed links (the app passes one for ntfy and web push); default: its own over `answer`. */
  links?: AnswerLinks;
  now?: () => number;
  /**
   * The `ntfy` integration adapter (task VM-838) whose `notify` facet publishes; default one over `transport`. An
   * injected `transport` (tests) always wins.
   */
  adapter?: IntegrationAdapter;
}

/** ntfy has no "very low": the lowest priority it shows quietly is 2. */
const URGENCY: Record<PushUrgency, 'low' | 'normal' | 'high'> = {
  high: 'high',
  normal: 'normal',
  low: 'low',
  'very-low': 'low',
};

interface NtfyConfigured {
  cfg: IntegrationConfig;
  server: string;
  topic: string;
  authorization: string | null;
  uiUrl: string | null;
}

export class NtfyChannel {
  private readonly adapter: IntegrationAdapter;
  private readonly secrets: ChannelSecrets;
  readonly links: AnswerLinks;

  constructor(private readonly deps: NtfyDeps) {
    this.secrets = new ChannelSecrets(deps.vault);
    const legacy = deps.transport;
    this.adapter = legacy
      ? new NtfyIntegrationAdapter({
          transport: {
            publish: (server, body, auth) => legacy.publish(server, body, auth ? auth.replace(/^Bearer /, '') : null),
          },
        })
      : deps.adapter?.facets?.notify
        ? deps.adapter
        : new NtfyIntegrationAdapter();
    this.links =
      deps.links ??
      new AnswerLinks({
        repos: deps.repos,
        ...(deps.vault ? { vault: deps.vault } : {}),
        ...(deps.now ? { now: deps.now } : {}),
        answer: (item, input) => deps.answer(item, input),
      });
  }

  /**
   * The adapter config of the channel's row, with its server, topic and `Authorization` header (Bearer token or Basic
   * login), when the channel is set up (its integration enabled, a topic set), else null; the notification table
   * decides which events it gets (VM-1734).
   */
  configured(): NtfyConfigured | null {
    return this.build(this.secrets.value);
  }

  /** Whether the channel is set up; an external secret ref (VM-852) counts without being read (VM-2879). */
  setUp(): boolean {
    return this.build(this.secrets.present) !== null;
  }

  /** Reads the channel's external secret refs, so {@link configured} has them; rejects when one cannot be read. */
  async prepare(): Promise<void> {
    await this.secrets.load(this.build);
  }

  private readonly build = (read: SecretReader): NtfyConfigured | null => {
    const row = channelConfig(this.deps.repos, read, 'ntfy');
    const topic = row?.settings.topic;
    if (!row || typeof topic !== 'string' || !topic.trim()) return null;
    const server = row.url ?? DEFAULT_SERVER;
    return {
      cfg: { ...row, url: server },
      server,
      topic: topic.trim(),
      authorization: ntfyAuth(row),
      uiUrl: notificationSettings(this.deps.repos).ui_url?.replace(/\/+$/, '') ?? null,
    };
  };

  /** A signed answer token for an ntfy button. */
  answerToken(itemId: string, index: number): string {
    return this.links.token(itemId, index, 'ntfy');
  }

  /** `POST /notifications/answer/:token` (public): answers the item once, as the owner. */
  answerByToken(token: string): { ok: boolean; message: string } {
    return this.links.answerByToken(token);
  }

  /** Publishes a notification; inbox items get answer buttons. Throws on publish errors. */
  async send(
    n: { title: string; body: string; url: string; urgency: PushUrgency; tag?: string },
    item?: InboxItem,
  ): Promise<void> {
    const loaded = this.secrets.load(this.build);
    const c = loaded instanceof Promise ? await loaded : loaded;
    if (!c) return;
    const actions =
      c.uiUrl !== null && answerable(this.deps.repos, item, 'ntfy')
        ? item.options.slice(0, MAX_ACTIONS).map((o, i) => ({
            action: 'http',
            label: o.label.slice(0, 40),
            url: `${c.uiUrl}/api/v1/notifications/answer/${this.answerToken(item.id, i)}`,
            method: 'POST',
            clear: true,
          }))
        : [];
    const facet = this.adapter.facets!.notify!(c.cfg);
    await facet.send({
      key: item?.id ?? n.tag ?? n.url,
      title: n.title,
      body: n.body,
      urgency: URGENCY[n.urgency],
      ...(c.uiUrl ? { url: `${c.uiUrl}${n.url}` } : {}),
      hints: [item ? (item.urgency === 'urgent' ? 'rotating_light' : 'inbox_tray') : 'robot'],
      actions: actions.map((a, i) => ({ id: String(i), label: a.label, url: a.url })),
    });
  }

  async test(): Promise<{ ok: boolean; error: string | null }> {
    if (!this.setUp()) {
      return {
        ok: false,
        error: 'ntfy is not set up: pick a topic (and a token secret for a protected server) and enable the channel',
      };
    }
    try {
      await this.send({
        title: 'VibeMachine test notification',
        body: 'ntfy works.',
        url: '/settings?section=notifications',
        urgency: 'normal',
      });
      return { ok: true, error: null };
    } catch (err) {
      return { ok: false, error: (err as Error).message.slice(0, 300) };
    }
  }
}
