/**
 * Generic webhook on the integration core (SPEC §17.44.2, task VM-841): the `webhook` notification adapter. The
 * integration's url is the receiver (http or https), auth `token` = the signing secret (required: every delivery is
 * signed). Each notification is one `POST` of JSON:
 *
 *   {"event": "notification" | "ping", "delivery": "<id>", "sent_at": ISO, "key", "title", "body", "urgency",
 *    "url"?, "notes": [..], "options": [{"id", "label"}], "project_id"?}
 *
 * with `X-VibeMachine-Event`, `X-VibeMachine-Delivery`, `X-VibeMachine-Timestamp` (unix seconds) and
 * `X-VibeMachine-Signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<raw body>" with the secret>`. A receiver
 * recomputes the HMAC over the raw body, compares in constant time and refuses old timestamps (replays). Network
 * errors, timeouts, 408, 429 and 5xx are retried (3 attempts: after 1 s and 4 s, or the receiver's `Retry-After` up to
 * 30 s) with the same delivery id, so a receiver can drop duplicates; other answers are final. Redirects are not
 * followed. Test posts a signed `ping` (the receiver's 2xx = ok; 401/403 = the secret is rejected, 404/410 = gone:
 * revoked). Errors carry the status and at most a short text of the answer, never the URL's credentials or the secret.
 */
import { createHmac, randomBytes } from 'node:crypto';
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

const MAX_BODY = 20_000;
export const WEBHOOK_ATTEMPTS = 3;
const BACKOFF_MS = [1_000, 4_000];
const MAX_RETRY_AFTER_MS = 30_000;

/** `sha256=<hex>` over `<timestamp>.<body>`. */
export function webhookSignature(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

export type WebhookTarget = { url: string; secret: string } | { error: string };

export function webhookTarget(cfg: Pick<IntegrationConfig, 'url' | 'auth'>): WebhookTarget {
  let url: URL;
  try {
    url = new URL(cfg.url ?? '');
  } catch {
    return { error: 'The webhook is not set up: no receiver URL' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { error: 'The webhook URL must be http(s)' };
  const secret = cfg.auth.secret?.trim() ?? '';
  if (secret.length < 16)
    return { error: 'The webhook is not set up: the signing secret needs at least 16 characters' };
  return { url: url.toString(), secret };
}

/** The URL as errors may show it: origin and path, no credentials or query. */
const shown = (u: string) => {
  const url = new URL(u);
  return `${url.origin}${url.pathname}`;
};

export interface WebhookOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
  /** Waits between attempts (tests make it instant). */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

interface Delivery {
  status: number | null;
  attempts: number;
  error: string | null;
}

/** Posts one event with retries; resolves with the final answer (never throws). */
async function deliver(
  t: { url: string; secret: string },
  event: 'notification' | 'ping',
  payload: Record<string, unknown>,
  o: Required<Pick<WebhookOptions, 'fetch' | 'sleep' | 'now'>> & { timeoutMs: number },
): Promise<Delivery & { delivery: string }> {
  const delivery = `${Date.now().toString(36)}-${randomBytes(6).toString('hex')}`;
  const body = JSON.stringify({ event, delivery, sent_at: new Date(o.now()).toISOString(), ...payload });
  let last: Delivery = { status: null, attempts: 0, error: null };
  for (let attempt = 1; attempt <= WEBHOOK_ATTEMPTS; attempt++) {
    const timestamp = String(Math.floor(o.now() / 1000));
    let retryAfter: number | null = null;
    try {
      const res = await o.fetch(t.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'VibeMachine-Webhook/1',
          'x-vibemachine-event': event,
          'x-vibemachine-delivery': delivery,
          'x-vibemachine-timestamp': timestamp,
          'x-vibemachine-signature': webhookSignature(t.secret, timestamp, body),
        },
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(o.timeoutMs),
      });
      const text = (await res.text().catch(() => '')).replace(/\s+/g, ' ').trim();
      const snippet = /^\s*</.test(text) ? '' : text.replaceAll(t.secret, '[secret]').slice(0, 120);
      last = {
        status: res.status,
        attempts: attempt,
        error: res.ok ? null : `the receiver answered ${res.status}${snippet ? `: ${snippet}` : ''}`,
      };
      if (res.ok) return { ...last, delivery };
      if (!(res.status === 408 || res.status === 429 || res.status >= 500)) return { ...last, delivery };
      const header = res.headers.get('retry-after');
      const ra = header === null ? NaN : Number(header);
      if (Number.isFinite(ra) && ra >= 0) retryAfter = Math.min(ra * 1000, MAX_RETRY_AFTER_MS);
    } catch (err) {
      last = {
        status: null,
        attempts: attempt,
        error: `the receiver is unreachable (${fetchFailure(err, o.timeoutMs)})`,
      };
    }
    if (attempt < WEBHOOK_ATTEMPTS) await o.sleep(retryAfter ?? BACKOFF_MS[attempt - 1] ?? 4_000);
  }
  return { ...last, delivery };
}

const tail = (d: Delivery, url: string) =>
  `${d.error ?? 'failed'} (${shown(url)}, ${d.attempts} attempt${d.attempts === 1 ? '' : 's'})`;

/** The JSON fields of a notification. */
export function webhookPayload(m: NotificationMessage): Record<string, unknown> {
  let body = m.body;
  if (body.length > MAX_BODY) body = `${body.slice(0, MAX_BODY)}…`;
  return {
    key: m.key,
    title: m.title,
    body,
    urgency: m.urgency,
    ...(m.url ? { url: m.url } : {}),
    notes: [...(m.notes ?? [])],
    options: (m.actions ?? []).map((a) => ({ id: a.id, label: a.label })),
    ...(m.project_id ? { project_id: m.project_id } : {}),
  };
}

function resolved(o: WebhookOptions) {
  return {
    fetch: o.fetch ?? ((url: string, init: RequestInit) => fetch(url, init)),
    sleep: o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref())),
    now: o.now ?? Date.now,
    timeoutMs: o.timeoutMs ?? 10_000,
  };
}

/** The `notify` facet: one signed POST per notification; `refs` = the delivery id. */
export function webhookChannel(cfg: IntegrationConfig, o: WebhookOptions = {}): NotificationChannel {
  const r = resolved(o);
  return {
    name: 'webhook',
    capabilities: { actions: false, urgentBypass: true, maxBodyChars: MAX_BODY },
    async send(m: NotificationMessage): Promise<NotificationResult> {
      const t = webhookTarget(cfg);
      if ('error' in t) throw new Error(t.error);
      const d = await deliver(t, 'notification', webhookPayload(m), r);
      if (d.error) throw new Error(`Webhook delivery failed: ${tail(d, t.url)}`);
      return { delivered: 1, failed: 0, refs: [d.delivery] };
    },
  };
}

export class WebhookIntegrationAdapter implements IntegrationAdapter {
  readonly name = 'webhook';
  readonly kinds: readonly IntegrationKind[] = ['notify'];
  readonly authMethods = ['token'] as const;
  readonly capabilities = { dryRun: false };
  readonly needsUrl = true;
  readonly settingsSchema = z.object({}).passthrough();
  readonly facets = {
    notify: (cfg: IntegrationConfig): NotificationChannel => webhookChannel(cfg, this.opts),
  };

  constructor(private readonly opts: WebhookOptions = {}) {}

  private async probe(
    cfg: IntegrationConfig,
  ): Promise<
    { ok: true; caps: IntegrationCapability[] } | { ok: false; reachable: boolean; revoked: boolean; error: string }
  > {
    const t = webhookTarget(cfg);
    if ('error' in t) return { ok: false, reachable: true, revoked: false, error: t.error };
    // Retries without waiting: Test answers at once.
    const d = await deliver(
      t,
      'ping',
      { title: 'VibeMachine webhook test', body: '' },
      {
        ...resolved(this.opts),
        sleep: () => Promise.resolve(),
      },
    );
    if (!d.error) {
      return {
        ok: true,
        caps: [
          { name: 'send', ok: true, missing_scopes: [], detail: null },
          {
            name: 'actions',
            ok: false,
            missing_scopes: [],
            detail: 'the payload lists the options; answers in VibeMachine',
          },
          { name: 'two_way', ok: false, missing_scopes: [], detail: 'a webhook only delivers' },
          { name: 'attachments', ok: false, missing_scopes: [], detail: 'not sent by VibeMachine' },
        ],
      };
    }
    const status = d.status ?? 0;
    if (status === 401 || status === 403) {
      return {
        ok: false,
        reachable: true,
        revoked: true,
        error: `the receiver rejected the signature: ${tail(d, t.url)}`,
      };
    }
    if (status === 404 || status === 410) {
      return { ok: false, reachable: true, revoked: true, error: `the receiver is gone: ${tail(d, t.url)}` };
    }
    return { ok: false, reachable: d.status !== null, revoked: false, error: tail(d, t.url) };
  }

  async test(cfg: IntegrationConfig): Promise<IntegrationTestOutcome> {
    const r = await this.probe(cfg);
    if (!r.ok) return { ok: false, reachable: r.reachable, capabilities: [], error: r.error };
    return { ok: true, reachable: true, version: null, identity: null, capabilities: r.caps, error: null };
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
