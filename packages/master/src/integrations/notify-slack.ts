/**
 * Slack on the integration core (SPEC §17.44.2, task VM-840): the `slack` notification adapter, auth `token`, in one of
 * two modes:
 *  - **webhook** (default): the secret is an incoming webhook URL (`https://hooks.slack.com/services/T…/B…/…`);
 *  - **bot**: setting `channel_id`; the secret is a bot token (`xoxb-…`, scope `chat:write`), posting with
 *    `chat.postMessage`.
 * An optional app-level token (`auth.extra.app_token`, `xapp-…`, scope `connections:write`) of the same app with Socket
 * Mode and Interactivity on brings answer buttons: presses arrive over Slack's WebSocket (`push/slack.ts`), so the
 * master needs no public address.
 *
 * The `notify` facet posts one Block Kit message (bold title linking to the item, body, emphasised notes, one button
 * per action whose `value` is the action id) with link unfurling off; text is escaped so no `<!channel>` or link
 * markup gets through. Test delivers nothing: bot — `auth.test` (granted scopes from `x-oauth-scopes`) and
 * `conversations.info` (the bot is a member); webhook — an empty post that Slack refuses with 400 `no_text` while the
 * webhook lives (403/404/410 = revoked); app token — `apps.connections.open` (a URL that is never connected).
 * No error ever carries the webhook URL or a token.
 */
import type {
  IntegrationAdapter,
  IntegrationCapability,
  IntegrationConfig,
  IntegrationHealthOutcome,
  IntegrationKind,
  IntegrationTestOutcome,
  NotificationChannel,
  NotificationMessage,
  NotificationResult,
} from '@vibem/shared';
import { z } from 'zod';
import { fetchFailure, type FetchLike } from '../git/fetch.js';

export const SLACK_API = 'https://slack.com/api';
const TIMEOUT_MS = 10_000;
/** A section's text may hold 3000 characters; the rest is for the escaping. */
const MAX_BODY = 2800;
const MAX_BUTTONS = 25;
const WEBHOOK_URL = /^https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]{4,20}\/B[A-Z0-9]{4,20}\/[A-Za-z0-9]{16,64}\/?$/;
/** Slack's answers that mean the token is dead (`auth.test`, any Web API call). */
const REVOKED = new Set(['invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive']);
/** `action_id` prefix of answer buttons; the button's `value` is the action id. */
export const SLACK_ACTION_PREFIX = 'vibem_answer_';

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

const CHANNEL_ID = /^[CDG][A-Z0-9]{6,20}$/;
const CHANNEL_HINT =
  'Use the channel id, not its name: C, D or G and then 6 to 20 capital letters and digits, such as C0123ABCDEF';

/** Where a config posts: a webhook URL or a bot channel; an error text otherwise. */
export type SlackTarget =
  { mode: 'webhook'; url: string } | { mode: 'bot'; token: string; channel: string } | { error: string };

export function slackTarget(cfg: Pick<IntegrationConfig, 'auth' | 'settings'>): SlackTarget {
  const secret = cfg.auth.secret?.trim() ?? '';
  const channel = str(cfg.settings.channel_id);
  if (!secret) return { error: 'Slack is not set up: no webhook URL or bot token set' };
  if (channel) {
    if (!CHANNEL_ID.test(channel)) return { error: 'settings.channel_id is not a Slack channel id' };
    return { mode: 'bot', token: secret, channel };
  }
  if (WEBHOOK_URL.test(secret)) return { mode: 'webhook', url: secret.replace(/\/+$/, '') };
  return {
    error:
      'Slack is not set up: the secret must be a webhook URL (https://hooks.slack.com/services/…) or a bot token with settings.channel_id',
  };
}

/** The Web API base (`cfg.url` for tests and proxies, else slack.com). */
export const slackApi = (cfg: Pick<IntegrationConfig, 'url'>) =>
  cfg.url ? `${cfg.url.replace(/\/+$/, '')}/api` : SLACK_API;

/** Slack's control characters in text (`&`, `<`, `>`): escaped, so no mention or link markup gets through. */
export function escapeSlack(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

interface Answer {
  status: number;
  headers: Headers;
  /** The JSON body, or `{text}` for webhook answers (plain text like `ok` / `no_text`). */
  body: { ok?: unknown; error?: unknown; text?: string; [k: string]: unknown };
}

/** One HTTP call; never puts the URL or a token into its error. */
export async function slackCall(
  fetchFn: FetchLike,
  url: string,
  init: { method: string; token?: string; body?: unknown; form?: Record<string, string> },
  timeoutMs: number,
): Promise<Answer | { error: string }> {
  try {
    const res = await fetchFn(url, {
      method: init.method,
      headers: {
        accept: 'application/json',
        ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
        ...(init.body !== undefined ? { 'content-type': 'application/json; charset=utf-8' } : {}),
        ...(init.form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      ...(init.form ? { body: new URLSearchParams(init.form).toString() } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let body: Answer['body'];
    try {
      const parsed: unknown = text ? JSON.parse(text) : {};
      body = parsed && typeof parsed === 'object' ? (parsed as Answer['body']) : { text };
    } catch {
      body = { text: text.trim().slice(0, 200) };
    }
    return { status: res.status, headers: res.headers, body };
  } catch (err) {
    return { error: `Slack is unreachable (${fetchFailure(err, timeoutMs)})` };
  }
}

/** Slack's own error code (or the webhook's text), never a URL or token. */
export function slackError(a: Answer, secrets: readonly string[]): string {
  const code = str(a.body.error) ?? str(a.body.text) ?? `HTTP ${a.status}`;
  const retry =
    a.status === 429 && a.headers.get('retry-after') ? ` (retry after ${a.headers.get('retry-after')}s)` : '';
  let out = `${code}${retry}`;
  for (const s of secrets) if (s) out = out.replaceAll(s, '[token]');
  return out.replace(/\s+/g, ' ').slice(0, 200);
}

/** The Block Kit message of a notification (also the fallback `text` for notifications and screen readers). */
export function slackMessage(m: NotificationMessage): { text: string; blocks: Record<string, unknown>[] } {
  const link = m.url && /^https?:\/\//.test(m.url) ? m.url : null;
  const mark = m.urgency === 'high' ? ':rotating_light: ' : '';
  const title = escapeSlack(m.title.slice(0, 250));
  const blocks: Record<string, unknown>[] = [
    {
      type: 'section',
      text: { type: 'mrkdwn', text: `${mark}*${link ? `<${link}|${title.replace(/\|/g, '¦')}>` : title}*` },
    },
  ];
  const body = m.body.trim();
  if (body) {
    let text = escapeSlack(body.slice(0, MAX_BODY));
    if (body.length > MAX_BODY) text = `${text.slice(0, MAX_BODY)}…`;
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text } });
  }
  const notes = (m.notes ?? []).filter((n) => n.trim());
  if (notes.length) {
    blocks.push({
      type: 'context',
      elements: notes.slice(0, 10).map((n) => ({ type: 'mrkdwn', text: `_${escapeSlack(n)}_` })),
    });
  }
  const actions = (m.actions ?? []).slice(0, MAX_BUTTONS);
  if (actions.length) {
    blocks.push({
      type: 'actions',
      block_id: 'vibem_answers',
      elements: actions.map((a, i) => ({
        type: 'button',
        action_id: `${SLACK_ACTION_PREFIX}${i}`,
        text: { type: 'plain_text', text: a.label.slice(0, 75) || '…', emoji: true },
        value: a.id.slice(0, 2000),
      })),
    });
  }
  return { text: m.title.slice(0, 250), blocks };
}

/** The `notify` facet: one message per notification; `refs` = the bot message's `ts` (webhooks answer none). */
export function slackChannel(cfg: IntegrationConfig, fetchFn: FetchLike, timeoutMs = 15_000): NotificationChannel {
  return {
    name: 'slack',
    capabilities: { actions: true, urgentBypass: true, maxBodyChars: MAX_BODY },
    async send(m: NotificationMessage): Promise<NotificationResult> {
      const t = slackTarget(cfg);
      if ('error' in t) throw new Error(t.error);
      const msg = { ...slackMessage(m), unfurl_links: false, unfurl_media: false };
      if (t.mode === 'webhook') {
        const res = await slackCall(fetchFn, t.url, { method: 'POST', body: msg }, timeoutMs);
        if ('error' in res) throw new Error(res.error);
        if (res.status !== 200) throw new Error(`Slack answered ${res.status}: ${slackError(res, [t.url])}`);
        return { delivered: 1, failed: 0 };
      }
      const res = await slackCall(
        fetchFn,
        `${slackApi(cfg)}/chat.postMessage`,
        { method: 'POST', token: t.token, body: { channel: t.channel, ...msg } },
        timeoutMs,
      );
      if ('error' in res) throw new Error(res.error);
      if (res.status !== 200 || res.body.ok !== true) {
        throw new Error(`Slack answered ${res.status}: ${slackError(res, [t.token])}`);
      }
      const ts = str(res.body.ts);
      return { delivered: 1, failed: 0, ...(ts ? { refs: [ts] } : {}) };
    },
  };
}

/** `apps.connections.open` with the app-level token: the Socket Mode WebSocket URL (single use). */
export async function openSlackSocket(
  fetchFn: FetchLike,
  appToken: string,
  api = SLACK_API,
  timeoutMs = TIMEOUT_MS,
): Promise<{ url: string } | { error: string; revoked: boolean }> {
  const r = await slackCall(
    fetchFn,
    `${api}/apps.connections.open`,
    { method: 'POST', token: appToken, form: {} },
    timeoutMs,
  );
  if ('error' in r) return { error: r.error, revoked: false };
  const url = str(r.body.url);
  if (r.status === 200 && r.body.ok === true && url) return { url };
  const code = slackError(r, [appToken]);
  return { error: `Slack refused the app token: ${code}`, revoked: REVOKED.has(code) };
}

export interface SlackAdapterOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
}

type Probe =
  | { ok: true; identity: string | null; caps: IntegrationCapability[] }
  | { ok: false; reachable: boolean; revoked: boolean; error: string };

const cap = (name: string, ok: boolean, detail: string | null, missing: string[] = []): IntegrationCapability => ({
  name,
  ok,
  missing_scopes: ok ? [] : missing,
  detail,
});

export class SlackIntegrationAdapter implements IntegrationAdapter {
  readonly name = 'slack';
  readonly kinds: readonly IntegrationKind[] = ['notify'];
  readonly authMethods = ['token'] as const;
  readonly capabilities = { dryRun: true };
  readonly needsUrl = false;
  readonly settingsSchema = z
    .object({
      channel_id: z.string(CHANNEL_HINT).regex(CHANNEL_ID, CHANNEL_HINT).optional(),
    })
    .passthrough();
  readonly facets = {
    notify: (cfg: IntegrationConfig): NotificationChannel => slackChannel(cfg, this.fetchFn, this.timeoutMs),
  };
  private readonly fetchFn: FetchLike;

  constructor(private readonly opts: SlackAdapterOptions = {}) {
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
  }

  private get timeoutMs(): number {
    return this.opts.timeoutMs ?? TIMEOUT_MS;
  }

  /** The answer-button capability: the app token opens a Socket Mode connection. */
  private async actions(cfg: IntegrationConfig): Promise<IntegrationCapability> {
    const appToken = cfg.auth.extra.app_token?.trim();
    if (!appToken) return cap('actions', false, 'no app token (auth.extra.app_token): answers in VibeMachine');
    const r = await openSlackSocket(this.fetchFn, appToken, slackApi(cfg), this.timeoutMs);
    if ('url' in r)
      return cap('actions', true, 'Socket Mode: button presses reach VibeMachine without a public address');
    return cap('actions', false, r.error, r.revoked ? [] : ['connections:write']);
  }

  private async probe(cfg: IntegrationConfig): Promise<Probe> {
    const t = slackTarget(cfg);
    if ('error' in t) return { ok: false, reachable: true, revoked: false, error: t.error };
    const fixed = [
      cap('two_way', false, 'Slack delivers and takes button presses; replies are not read'),
      cap('attachments', false, 'not sent by VibeMachine'),
    ];
    if (t.mode === 'webhook') {
      // An empty post: a live webhook refuses it with 400 no_text (nothing is delivered).
      const r = await slackCall(this.fetchFn, t.url, { method: 'POST', body: {} }, this.timeoutMs);
      if ('error' in r) return { ok: false, reachable: false, revoked: false, error: r.error };
      if (r.status === 403 || r.status === 404 || r.status === 410) {
        return {
          ok: false,
          reachable: true,
          revoked: true,
          error: `Slack rejected the webhook (${r.status} ${slackError(r, [t.url])}): deleted, revoked or its channel archived`,
        };
      }
      if (r.status !== 400 && r.status !== 200) {
        return {
          ok: false,
          reachable: true,
          revoked: false,
          error: `Slack answered ${r.status}: ${slackError(r, [t.url])}`,
        };
      }
      return { ok: true, identity: 'webhook', caps: [cap('send', true, null), await this.actions(cfg), ...fixed] };
    }
    const api = slackApi(cfg);
    const me = await slackCall(
      this.fetchFn,
      `${api}/auth.test`,
      { method: 'POST', token: t.token, form: {} },
      this.timeoutMs,
    );
    if ('error' in me) return { ok: false, reachable: false, revoked: false, error: me.error };
    if (me.body.ok !== true) {
      const code = slackError(me, [t.token]);
      return REVOKED.has(code)
        ? { ok: false, reachable: true, revoked: true, error: `Slack rejected the bot token (${code})` }
        : { ok: false, reachable: true, revoked: false, error: `Slack answered ${me.status}: ${code}` };
    }
    const user = str(me.body.user);
    const team = str(me.body.team);
    const identity = user ? `bot ${user}${team ? ` in ${team}` : ''}` : 'bot';
    const scopes = me.headers.get('x-oauth-scopes');
    const granted = scopes ? new Set(scopes.split(',').map((s) => s.trim())) : null;
    let send: IntegrationCapability;
    if (granted && !granted.has('chat:write')) {
      send = cap('send', false, 'the bot token lacks chat:write', ['chat:write']);
    } else {
      const info = await slackCall(
        this.fetchFn,
        `${api}/conversations.info?channel=${encodeURIComponent(t.channel)}`,
        { method: 'GET', token: t.token },
        this.timeoutMs,
      );
      if ('error' in info) return { ok: false, reachable: false, revoked: false, error: info.error };
      const channel = info.body.channel as { is_member?: unknown; is_archived?: unknown } | undefined;
      const code = info.body.ok === true ? null : slackError(info, [t.token]);
      if (code === 'missing_scope') {
        send = cap('send', true, 'assumed: membership not checked (no channels:read); the first message checks it');
      } else if (code) {
        send = cap('send', false, `the bot cannot see channel ${t.channel} (${code})`, [`member:${t.channel}`]);
      } else if (channel?.is_archived === true) {
        send = cap('send', false, `channel ${t.channel} is archived`, [`member:${t.channel}`]);
      } else if (channel?.is_member === false && !granted?.has('chat:write.public')) {
        send = cap('send', false, `the bot is not in channel ${t.channel}: invite it`, [`member:${t.channel}`]);
      } else {
        send = cap('send', true, null);
      }
    }
    return { ok: true, identity, caps: [send, await this.actions(cfg), ...fixed] };
  }

  async test(cfg: IntegrationConfig): Promise<IntegrationTestOutcome> {
    const r = await this.probe(cfg);
    if (!r.ok) return { ok: false, reachable: r.reachable, capabilities: [], error: r.error };
    return { ok: true, reachable: true, version: null, identity: r.identity, capabilities: r.caps, error: null };
  }

  async detect(cfg: IntegrationConfig): Promise<readonly IntegrationCapability[]> {
    const r = await this.probe(cfg);
    if (!r.ok) {
      if (!r.reachable) throw new Error(r.error);
      return [];
    }
    return r.caps;
  }

  async health(cfg: IntegrationConfig): Promise<IntegrationHealthOutcome> {
    const r = await this.probe(cfg);
    if (r.ok) return { ok: true };
    return { ok: false, error: r.error, ...(r.revoked ? { revoked: true } : {}) };
  }
}
