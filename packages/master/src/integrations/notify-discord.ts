/**
 * Discord on the integration core (SPEC §17.44.2, task VM-839): the `discord` notification adapter, auth `token`, in
 * one of two modes:
 *  - **webhook** (default): the secret is the channel webhook's URL (`https://discord.com/api/webhooks/<id>/<token>`,
 *    "Copy Webhook URL" in Discord) — or just its token with setting `webhook_id`;
 *  - **bot**: setting `channel_id`; the secret is the bot token (`Authorization: Bot …`).
 * The `notify` facet posts one message with an embed (title, body, emphasised notes, the deep link as the embed URL,
 * a colour per urgency) and no mentions. Discord buttons cannot POST the signed answer links and interactive ones
 * need a public interactions endpoint, so answers stay in VibeMachine (the options are listed as a hint).
 *
 * Test delivers nothing: webhook — `GET` the webhook (404/401 = deleted or wrong token: revoked); bot — `GET
 * /users/@me` (401 = revoked) and `GET /channels/<id>` (403/404: `send` missing `view_channel:<id>`). The webhook token
 * is part of the URL, so no error ever carries the URL.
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

const API = 'https://discord.com';
const TIMEOUT_MS = 10_000;
const MAX_DESCRIPTION = 4000;
const COLOR = { high: 0xe03131, normal: 0x1c7ed6, low: 0x868e96 } as const;
const WEBHOOK_URL =
  /^https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/(\d{5,25})\/([\w-]{20,200})\/?$/;

const str = (v: unknown): string | null =>
  typeof v === 'number' ? String(v) : typeof v === 'string' && v.trim() ? v.trim() : null;

/** A Discord id. */
const SNOWFLAKE = /^\d{5,25}$/;
const snowflake = (hint: string) =>
  z.union([z.string().regex(SNOWFLAKE, hint), z.number().int(hint)], { error: hint }).optional();

/** Where a config posts: a webhook (id + token) or a bot channel (token + channel id); an error text otherwise. */
export type DiscordTarget =
  { mode: 'webhook'; id: string; token: string } | { mode: 'bot'; token: string; channel: string } | { error: string };

export function discordTarget(cfg: Pick<IntegrationConfig, 'auth' | 'settings'>): DiscordTarget {
  const secret = cfg.auth.secret?.trim() ?? '';
  const channel = str(cfg.settings.channel_id);
  if (!secret) return { error: 'Discord is not set up: no webhook URL or bot token set' };
  if (channel) {
    if (!SNOWFLAKE.test(channel)) return { error: 'settings.channel_id is not a Discord channel id' };
    return { mode: 'bot', token: secret, channel };
  }
  const m = WEBHOOK_URL.exec(secret);
  if (m) return { mode: 'webhook', id: m[1]!, token: m[2]! };
  const id = str(cfg.settings.webhook_id);
  if (id && SNOWFLAKE.test(id) && /^[\w-]{20,200}$/.test(secret)) return { mode: 'webhook', id, token: secret };
  return {
    error:
      'Discord is not set up: the secret must be a webhook URL (https://discord.com/api/webhooks/…) or a bot token with settings.channel_id',
  };
}

const base = (cfg: Pick<IntegrationConfig, 'url'>) => (cfg.url ?? API).replace(/\/+$/, '');

/** Markdown Discord would render from plain text (`*`, `_`, `~`, `|`, `` ` ``, `>` at a line start) is escaped. */
export function escapeDiscord(s: string): string {
  return s.replace(/([\\*_~|`])/g, '\\$1').replace(/^>/gm, '\\>');
}

interface Answer {
  status: number;
  body: { message?: unknown; code?: unknown; retry_after?: unknown; [k: string]: unknown } | undefined;
}

async function call(
  fetchFn: FetchLike,
  url: string,
  init: { method: string; headers?: Record<string, string>; body?: string },
  timeoutMs: number,
): Promise<Answer | { error: string }> {
  try {
    const res = await fetchFn(url, {
      method: init.method,
      headers: { accept: 'application/json', ...init.headers },
      ...(init.body ? { body: init.body } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let body: Answer['body'];
    try {
      body = text ? (JSON.parse(text) as Answer['body']) : undefined;
    } catch {
      body = undefined;
    }
    return { status: res.status, body };
  } catch (err) {
    // Never the URL (a webhook URL holds its token).
    return { error: `Discord is unreachable (${fetchFailure(err, timeoutMs)})` };
  }
}

/** Discord's own error sentence (`message`, code), never the URL or the token. */
function discordError(a: Answer, token: string): string {
  const msg = typeof a.body?.message === 'string' ? a.body.message : `HTTP ${a.status}`;
  const retry =
    a.status === 429 && typeof a.body?.retry_after === 'number' ? ` (retry after ${a.body.retry_after}s)` : '';
  return `${msg}${retry}`.replaceAll(token, '[token]').replace(/\s+/g, ' ').slice(0, 200);
}

/** The `notify` facet: one message per notification; `refs` = the Discord message id. */
export function discordChannel(cfg: IntegrationConfig, fetchFn: FetchLike, timeoutMs = 15_000): NotificationChannel {
  return {
    name: 'discord',
    capabilities: { actions: false, urgentBypass: true, maxBodyChars: MAX_DESCRIPTION },
    async send(m: NotificationMessage): Promise<NotificationResult> {
      const t = discordTarget(cfg);
      if ('error' in t) throw new Error(t.error);
      const lines: string[] = [];
      if (m.body.trim()) lines.push(escapeDiscord(m.body.trim()));
      for (const n of m.notes ?? []) lines.push(`*${escapeDiscord(n)}*`);
      const options = (m.actions ?? []).map((a) => a.label);
      if (options.length) lines.push(`Options: ${options.map(escapeDiscord).join(' · ')}`);
      const link = m.url && /^https?:\/\//.test(m.url) ? m.url : null;
      const payload = {
        embeds: [
          {
            title: m.title.slice(0, 256),
            description: lines.join('\n').slice(0, MAX_DESCRIPTION),
            color: COLOR[m.urgency],
            ...(link ? { url: link } : {}),
          },
        ],
        allowed_mentions: { parse: [] },
      };
      const url =
        t.mode === 'webhook'
          ? `${base(cfg)}/api/v10/webhooks/${t.id}/${t.token}?wait=true`
          : `${base(cfg)}/api/v10/channels/${t.channel}/messages`;
      const res = await call(
        fetchFn,
        url,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(t.mode === 'bot' ? { authorization: `Bot ${t.token}` } : {}),
          },
          body: JSON.stringify(payload),
        },
        timeoutMs,
      );
      if ('error' in res) throw new Error(res.error);
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`Discord answered ${res.status}: ${discordError(res, t.token)}`);
      }
      const id = str(res.body?.id);
      return { delivered: 1, failed: 0, ...(id ? { refs: [id] } : {}) };
    },
  };
}

export interface DiscordAdapterOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
}

type Probe =
  | { ok: true; identity: string | null; caps: IntegrationCapability[] }
  | { ok: false; reachable: boolean; revoked: boolean; error: string };

export class DiscordIntegrationAdapter implements IntegrationAdapter {
  readonly name = 'discord';
  readonly kinds: readonly IntegrationKind[] = ['notify'];
  readonly authMethods = ['token'] as const;
  readonly capabilities = { dryRun: true };
  readonly needsUrl = false;
  readonly settingsSchema = z
    .object({
      channel_id: snowflake('Use the channel id, not its name: 5 to 25 digits, such as 123456789012345678'),
      webhook_id: snowflake('Use the number in the webhook URL: 5 to 25 digits, such as 123456789012345678'),
    })
    .passthrough();
  readonly facets = {
    notify: (cfg: IntegrationConfig): NotificationChannel => discordChannel(cfg, this.fetchFn, this.timeoutMs),
  };
  private readonly fetchFn: FetchLike;

  constructor(private readonly opts: DiscordAdapterOptions = {}) {
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
  }

  private get timeoutMs(): number {
    return this.opts.timeoutMs ?? TIMEOUT_MS;
  }

  private caps(send: { ok: boolean; detail: string | null; missing?: string[] }): IntegrationCapability[] {
    return [
      { name: 'send', ok: send.ok, missing_scopes: send.ok ? [] : (send.missing ?? []), detail: send.detail },
      { name: 'actions', ok: false, missing_scopes: [], detail: 'answers in VibeMachine (the message links there)' },
      { name: 'two_way', ok: false, missing_scopes: [], detail: 'Discord only delivers' },
      { name: 'attachments', ok: false, missing_scopes: [], detail: 'not sent by VibeMachine' },
    ];
  }

  private async probe(cfg: IntegrationConfig): Promise<Probe> {
    const t = discordTarget(cfg);
    if ('error' in t) return { ok: false, reachable: true, revoked: false, error: t.error };
    const revoked = (what: string): Probe => ({
      ok: false,
      reachable: true,
      revoked: true,
      error: `Discord rejected the ${what}: deleted, revoked or wrong`,
    });
    if (t.mode === 'webhook') {
      const r = await call(
        this.fetchFn,
        `${base(cfg)}/api/v10/webhooks/${t.id}/${t.token}`,
        { method: 'GET' },
        this.timeoutMs,
      );
      if ('error' in r) return { ok: false, reachable: false, revoked: false, error: r.error };
      if (r.status === 401 || r.status === 404) return revoked(`webhook (${r.status})`);
      if (r.status !== 200) {
        return {
          ok: false,
          reachable: true,
          revoked: false,
          error: `Discord answered ${r.status}: ${discordError(r, t.token)}`,
        };
      }
      const name = str(r.body?.name);
      return { ok: true, identity: name ? `webhook ${name}` : 'webhook', caps: this.caps({ ok: true, detail: null }) };
    }
    const auth = { authorization: `Bot ${t.token}` };
    const me = await call(
      this.fetchFn,
      `${base(cfg)}/api/v10/users/@me`,
      { method: 'GET', headers: auth },
      this.timeoutMs,
    );
    if ('error' in me) return { ok: false, reachable: false, revoked: false, error: me.error };
    if (me.status === 401) return revoked('bot token (401)');
    if (me.status !== 200) {
      return {
        ok: false,
        reachable: true,
        revoked: false,
        error: `Discord answered ${me.status}: ${discordError(me, t.token)}`,
      };
    }
    const identity = str(me.body?.username);
    const ch = await call(
      this.fetchFn,
      `${base(cfg)}/api/v10/channels/${t.channel}`,
      { method: 'GET', headers: auth },
      this.timeoutMs,
    );
    if ('error' in ch) return { ok: false, reachable: false, revoked: false, error: ch.error };
    const send =
      ch.status === 200
        ? { ok: true, detail: 'assumed: the bot sees the channel (Send Messages is checked by the first message)' }
        : {
            ok: false,
            detail: `the bot cannot see channel ${t.channel} (${discordError(ch, t.token)})`,
            missing: [`view_channel:${t.channel}`],
          };
    return { ok: true, identity: identity ? `bot ${identity}` : 'bot', caps: this.caps(send) };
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
