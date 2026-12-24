/**
 * ntfy on the integration core (SPEC §17.44.2, task VM-838): the `ntfy` notification adapter — ntfy.sh or a
 * self-hosted server (`url`), setting `topic`, auth `none`, `token` (an access token, `Authorization: Bearer`) or
 * `basic` (user + password). Its `notify` facet publishes one message as ntfy's JSON (title, message, priority, tags,
 * click URL and, for answer buttons, `http` actions that POST the signed answer link); the push service's ntfy channel
 * (task 289) sends through it, so routing, quiet hours, digests and answer links are unchanged.
 *
 * Test delivers nothing: `/v1/health` (is it an ntfy server), `/v1/account` with the login (401 = rejected; the user
 * name), `/<topic>/auth` (read access) and a publish with an invalid priority — ntfy checks the login's write access
 * to the topic first (403 = not allowed) and then refuses the priority (400 = allowed), so nothing reaches a phone.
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

const TIMEOUT_MS = 10_000;
/** ntfy shows at most three action buttons. */
const MAX_ACTIONS = 3;
const MAX_BODY = 3500;
const PRIORITY = { high: 5, normal: 3, low: 2 } as const;

/** One HTTP publish (fetch in production, a fake in tests): the push service's ntfy transport (task 289). */
export interface NtfyTransport {
  publish(
    server: string,
    body: Record<string, unknown>,
    auth: string | null,
  ): Promise<{ status: number; body: string }>;
}

/** Where a redirect leads, without its query (a login page's may echo the request) or a login in the URL. */
function redirectTarget(from: string, location: string | null): string {
  const to = location && URL.canParse(location, from) ? new URL(location, from) : null;
  return to ? `${to.origin}${to.pathname}`.replace(/\/+$/, '') : 'another address';
}

/**
 * The real transport; `auth` is the full `Authorization` header (Bearer token or Basic). A redirect is not followed
 * (VM-2399): fetch would repeat a 301/302/303 as a GET without the message and take the web page's 200 for a delivery.
 */
export function fetchNtfyTransport(fetchFn: FetchLike = (url, init) => fetch(url, init)): NtfyTransport {
  return {
    async publish(server, body, auth) {
      const res = await fetchFn(server.replace(/\/+$/, ''), {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) },
        body: JSON.stringify(body),
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      });
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel();
        const to = redirectTarget(server, res.headers.get('location'));
        return { status: res.status, body: `it redirects to ${to}; set the server's final address as the URL` };
      }
      return { status: res.status, body: res.ok ? (await res.body?.cancel(), '') : (await res.text()).slice(0, 300) };
    },
  };
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** The `Authorization` header of a config: a token as Bearer, a user + password as Basic; null without one. */
export function ntfyAuth(cfg: Pick<IntegrationConfig, 'auth'>): string | null {
  const { method, secret, username } = cfg.auth;
  if (!secret || method === 'none') return null;
  if (method === 'basic') return `Basic ${Buffer.from(`${username ?? ''}:${secret}`).toString('base64')}`;
  return `Bearer ${secret}`;
}

/** The `notify` facet: one ntfy publish per message. */
export function ntfyChannel(cfg: IntegrationConfig, transport: NtfyTransport): NotificationChannel {
  const server = (cfg.url ?? '').replace(/\/+$/, '');
  const topic = str(cfg.settings.topic);
  return {
    name: 'ntfy',
    capabilities: { actions: true, urgentBypass: true, maxBodyChars: MAX_BODY },
    async send(m: NotificationMessage): Promise<NotificationResult> {
      if (!server || !topic) throw new Error('ntfy is not set up: the integration needs a server URL and a topic');
      const actions = (m.actions ?? [])
        .filter((a) => a.url)
        .slice(0, MAX_ACTIONS)
        .map((a) => ({ action: 'http', label: a.label.slice(0, 40), url: a.url, method: 'POST', clear: true }));
      let res: { status: number; body: string };
      try {
        res = await transport.publish(
          server,
          {
            topic,
            title: m.title.slice(0, 250),
            message: (m.body.trim() || m.title).slice(0, MAX_BODY),
            priority: PRIORITY[m.urgency],
            tags: m.hints?.length ? [...m.hints] : ['robot'],
            ...(m.url && /^https?:\/\//.test(m.url) ? { click: m.url } : {}),
            ...(actions.length ? { actions } : {}),
          },
          ntfyAuth(cfg),
        );
      } catch (err) {
        throw new Error(`ntfy is unreachable (${fetchFailure(err, 15_000)})`, { cause: err });
      }
      if (res.status < 200 || res.status >= 300) {
        throw new Error(
          `ntfy answered ${res.status}${res.body ? `: ${res.body.replace(/\s+/g, ' ').slice(0, 200)}` : ''}`,
        );
      }
      return { delivered: 1, failed: 0 };
    },
  };
}

export interface NtfyAdapterOptions {
  fetch?: FetchLike;
  /** The publish transport (default: over `fetch`); the push service's tests inject a fake. */
  transport?: NtfyTransport;
  timeoutMs?: number;
}

const REJECTED = 'ntfy rejected the login (401): revoked, expired or wrong';

type Answer = { status: number; body: unknown } | { error: string };

export class NtfyIntegrationAdapter implements IntegrationAdapter {
  readonly name = 'ntfy';
  readonly kinds: readonly IntegrationKind[] = ['notify'];
  readonly authMethods = ['none', 'token', 'basic'] as const;
  readonly capabilities = { dryRun: true };
  readonly needsUrl = true;
  readonly presets = [{ id: 'ntfy.sh', label: 'ntfy.sh', url: 'https://ntfy.sh' }] as const;
  readonly settingsSchema = z
    .object({
      topic: z
        .string()
        .regex(/^[-_A-Za-z0-9]{1,64}$/)
        .optional(),
    })
    .passthrough();
  readonly facets = {
    notify: (cfg: IntegrationConfig): NotificationChannel => ntfyChannel(cfg, this.transport),
  };
  private readonly transport: NtfyTransport;

  constructor(private readonly opts: NtfyAdapterOptions = {}) {
    this.transport = opts.transport ?? fetchNtfyTransport(opts.fetch);
  }

  private get timeoutMs(): number {
    return this.opts.timeoutMs ?? TIMEOUT_MS;
  }

  private async get(
    cfg: IntegrationConfig,
    path: string,
    auth: boolean,
    over: { method?: string; headers?: Record<string, string> } = {},
  ): Promise<Answer> {
    const header = auth ? ntfyAuth(cfg) : null;
    try {
      const res = await (this.opts.fetch ?? fetch)(`${(cfg.url ?? '').replace(/\/+$/, '')}${path}`, {
        method: over.method ?? 'GET',
        headers: { accept: 'application/json', ...over.headers, ...(header ? { authorization: header } : {}) },
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const text = await res.text();
      let body: unknown;
      try {
        body = text ? JSON.parse(text) : undefined;
      } catch {
        body = undefined;
      }
      return { status: res.status, body };
    } catch (err) {
      return { error: `ntfy is unreachable (${fetchFailure(err, this.timeoutMs)})` };
    }
  }

  private async probe(
    cfg: IntegrationConfig,
  ): Promise<
    | { ok: true; identity: string | null; caps: IntegrationCapability[] }
    | { ok: false; reachable: boolean; revoked: boolean; error: string }
  > {
    const health = await this.get(cfg, '/v1/health', false);
    if ('error' in health) return { ok: false, reachable: false, revoked: false, error: health.error };
    if (health.status !== 200 || (health.body as { healthy?: unknown } | undefined)?.healthy !== true) {
      return {
        ok: false,
        reachable: true,
        revoked: false,
        error: `the URL answered ${health.status} for /v1/health: not an ntfy server`,
      };
    }
    const topic = str(cfg.settings.topic);
    if (!topic) return { ok: false, reachable: true, revoked: false, error: 'settings.topic is not set' };
    let identity: string | null = null;
    if (ntfyAuth(cfg)) {
      const acc = await this.get(cfg, '/v1/account', true);
      if ('error' in acc) return { ok: false, reachable: false, revoked: false, error: acc.error };
      if (acc.status === 401) return { ok: false, reachable: true, revoked: true, error: REJECTED };
      const name = (acc.body as { username?: unknown } | undefined)?.username;
      if (acc.status === 200 && typeof name === 'string' && name !== '*') identity = name;
    }
    const read = await this.get(cfg, `/${encodeURIComponent(topic)}/auth`, true);
    if ('error' in read) return { ok: false, reachable: false, revoked: false, error: read.error };
    if (read.status === 401 && ntfyAuth(cfg)) return { ok: false, reachable: true, revoked: true, error: REJECTED };
    const probe = await this.get(cfg, `/${encodeURIComponent(topic)}`, true, {
      method: 'POST',
      headers: { 'x-priority': '9' },
    });
    if ('error' in probe) return { ok: false, reachable: false, revoked: false, error: probe.error };
    if (probe.status === 401) return { ok: false, reachable: true, revoked: true, error: REJECTED };
    const who = identity ? `the user ${identity}` : 'anonymous users';
    const write =
      probe.status === 400
        ? { ok: true, detail: null }
        : probe.status === 403
          ? { ok: false, detail: `${who} may not publish to ${topic}` }
          : { ok: true, detail: `assumed: the write check answered ${probe.status}` };
    const caps: IntegrationCapability[] = [
      write.ok
        ? { name: 'send', ok: true, missing_scopes: [], detail: write.detail }
        : { name: 'send', ok: false, missing_scopes: [`write:${topic}`], detail: write.detail },
      { name: 'actions', ok: true, missing_scopes: [], detail: 'answer buttons call the signed answer link' },
      { name: 'two_way', ok: false, missing_scopes: [], detail: 'ntfy only delivers; answers come through buttons' },
      { name: 'attachments', ok: false, missing_scopes: [], detail: 'not sent by VibeMachine' },
    ];
    return { ok: true, identity, caps };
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
