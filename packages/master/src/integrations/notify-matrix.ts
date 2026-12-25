/**
 * Matrix on the integration core (SPEC §17.44.2, task VM-840): the `matrix` notification adapter, auth `token` (the
 * access token of the account that posts, best a dedicated bot account), url = the homeserver's client-server API,
 * setting `room` (a room id `!id:server` or an alias `#name:server`, resolved through the room directory).
 *
 * The `notify` facet sends one `m.notice` per notification (plain `body` plus `org.matrix.custom.html`: bold title
 * linking to the item, body, emphasised notes; text escaped, so no HTML or mention pills get through) with a
 * fresh transaction id per send (tests inject a deterministic one). Matrix has no buttons: inbox
 * items list their options and are answered in VibeMachine. Test delivers nothing: `GET /versions` (version),
 * `whoami` (401 `M_UNKNOWN_TOKEN` = revoked) and `joined_rooms` (the room is joined, else `send` misses
 * `member:<room>`). Errors carry Matrix's `errcode`, never the token.
 */
import { randomBytes } from 'node:crypto';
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
const MAX_BODY = 8000;
const ROOM = /^[!#][^:\s]{1,200}:\S{1,250}$/;
const ROOM_HINT = 'Use a room id such as !id:example.com or an alias such as #name:example.com, without spaces';

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

export const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

interface Answer {
  status: number;
  body: { errcode?: unknown; error?: unknown; [k: string]: unknown };
}

async function call(
  fetchFn: FetchLike,
  url: string,
  init: { method: string; token?: string; body?: unknown },
  timeoutMs: number,
): Promise<Answer | { error: string }> {
  try {
    const res = await fetchFn(url, {
      method: init.method,
      headers: {
        accept: 'application/json',
        ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let body: Answer['body'] = {};
    try {
      const parsed: unknown = text ? JSON.parse(text) : {};
      if (parsed && typeof parsed === 'object') body = parsed as Answer['body'];
    } catch {
      // not JSON: the status speaks
    }
    return { status: res.status, body };
  } catch (err) {
    return { error: `the Matrix homeserver is unreachable (${fetchFailure(err, timeoutMs)})` };
  }
}

/** Matrix's `errcode: error`, never the token. */
function matrixError(a: Answer, token: string): string {
  const code = str(a.body.errcode);
  const msg = str(a.body.error);
  const out = code ? `${code}${msg ? `: ${msg}` : ''}` : (msg ?? `HTTP ${a.status}`);
  return (token ? out.replaceAll(token, '[token]') : out).replace(/\s+/g, ' ').slice(0, 200);
}

export type MatrixTarget = { base: string; token: string; room: string } | { error: string };

export function matrixTarget(cfg: Pick<IntegrationConfig, 'url' | 'auth' | 'settings'>): MatrixTarget {
  const token = cfg.auth.secret?.trim() ?? '';
  const room = str(cfg.settings.room) ?? str(cfg.settings.room_id);
  if (!cfg.url || !/^https?:\/\//.test(cfg.url)) return { error: 'Matrix is not set up: no homeserver URL' };
  if (!token) return { error: 'Matrix is not set up: no access token set' };
  if (!room) return { error: 'Matrix is not set up: no room set' };
  if (!ROOM.test(room)) return { error: 'settings.room is not a Matrix room id (!id:server) or alias (#name:server)' };
  return { base: cfg.url.replace(/\/+$/, ''), token, room };
}

const client = (base: string) => `${base}/_matrix/client/v3`;

/** The room id of a room id or alias (`GET /directory/room/<alias>`). */
async function roomId(
  fetchFn: FetchLike,
  t: { base: string; token: string; room: string },
  timeoutMs: number,
): Promise<{ id: string } | { error: string; missing?: boolean }> {
  if (t.room.startsWith('!')) return { id: t.room };
  const r = await call(
    fetchFn,
    `${client(t.base)}/directory/room/${encodeURIComponent(t.room)}`,
    { method: 'GET', token: t.token },
    timeoutMs,
  );
  if ('error' in r) return r;
  const id = str(r.body.room_id);
  if (r.status === 200 && id) return { id };
  return { error: `room ${t.room} was not found (${matrixError(r, t.token)})`, missing: r.status === 404 };
}

/** The `m.notice` content of a notification: plain body and the HTML form. */
export function matrixContent(m: NotificationMessage): Record<string, unknown> {
  const link = m.url && /^https?:\/\//.test(m.url) ? m.url : null;
  let body = m.body.trim();
  if (body.length > MAX_BODY) body = `${body.slice(0, MAX_BODY)}…`;
  const notes = (m.notes ?? []).filter((n) => n.trim());
  const options = (m.actions ?? []).map((a) => a.label);
  const plain = [
    m.title,
    ...(body ? [body] : []),
    ...notes,
    ...(options.length ? [`Options: ${options.join(' · ')}`] : []),
    ...(link ? [link] : []),
  ];
  const title = escapeHtml(m.title);
  const html = [
    `<b>${link ? `<a href="${escapeHtml(link)}">${title}</a>` : title}</b>`,
    ...(body ? [escapeHtml(body).replace(/\n/g, '<br>')] : []),
    ...notes.map((n) => `<i>${escapeHtml(n)}</i>`),
    ...(options.length ? [`Options: ${options.map(escapeHtml).join(' · ')}`] : []),
  ];
  return {
    msgtype: 'm.notice',
    body: plain.join('\n'),
    format: 'org.matrix.custom.html',
    formatted_body: html.join('<br>'),
  };
}

/** The `notify` facet: one `m.notice` per notification; `refs` = the event id. */
export function matrixChannel(
  cfg: IntegrationConfig,
  fetchFn: FetchLike,
  timeoutMs = 15_000,
  txnId: () => string = () => `vibem-${Date.now().toString(36)}-${randomBytes(6).toString('hex')}`,
): NotificationChannel {
  return {
    name: 'matrix',
    capabilities: { actions: false, urgentBypass: true, maxBodyChars: MAX_BODY },
    async send(m: NotificationMessage): Promise<NotificationResult> {
      const t = matrixTarget(cfg);
      if ('error' in t) throw new Error(t.error);
      const room = await roomId(fetchFn, t, timeoutMs);
      if ('error' in room) throw new Error(room.error);
      const content = matrixContent(m);
      const txn = encodeURIComponent(txnId());
      const res = await call(
        fetchFn,
        `${client(t.base)}/rooms/${encodeURIComponent(room.id)}/send/m.room.message/${txn}`,
        { method: 'PUT', token: t.token, body: content },
        timeoutMs,
      );
      if ('error' in res) throw new Error(res.error);
      if (res.status !== 200) throw new Error(`Matrix answered ${res.status}: ${matrixError(res, t.token)}`);
      const id = str(res.body.event_id);
      return { delivered: 1, failed: 0, ...(id ? { refs: [id] } : {}) };
    },
  };
}

export interface MatrixAdapterOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
  /** Transaction ids of sends (default: time + random; tests make them deterministic for fixtures). */
  txnId?: () => string;
}

type Probe =
  | { ok: true; identity: string | null; version: string | null; caps: IntegrationCapability[] }
  | { ok: false; reachable: boolean; revoked: boolean; error: string };

export class MatrixIntegrationAdapter implements IntegrationAdapter {
  readonly name = 'matrix';
  readonly kinds: readonly IntegrationKind[] = ['notify'];
  readonly authMethods = ['token'] as const;
  readonly capabilities = { dryRun: true };
  readonly needsUrl = true;
  readonly settingsSchema = z.object({ room: z.string(ROOM_HINT).regex(ROOM, ROOM_HINT).optional() }).passthrough();
  readonly facets = {
    notify: (cfg: IntegrationConfig): NotificationChannel =>
      matrixChannel(cfg, this.fetchFn, this.timeoutMs, this.opts.txnId),
  };
  private readonly fetchFn: FetchLike;

  constructor(private readonly opts: MatrixAdapterOptions = {}) {
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
  }

  private get timeoutMs(): number {
    return this.opts.timeoutMs ?? TIMEOUT_MS;
  }

  private async probe(cfg: IntegrationConfig): Promise<Probe> {
    const t = matrixTarget(cfg);
    if ('error' in t) return { ok: false, reachable: true, revoked: false, error: t.error };
    const fail = (error: string, reachable = true): Probe => ({ ok: false, reachable, revoked: false, error });
    const v = await call(this.fetchFn, `${t.base}/_matrix/client/versions`, { method: 'GET' }, this.timeoutMs);
    if ('error' in v) return fail(v.error, false);
    if (v.status !== 200 || !Array.isArray(v.body.versions)) {
      return fail(`${t.base} does not answer like a Matrix homeserver (${v.status})`);
    }
    const versions = (v.body.versions as unknown[]).filter((x): x is string => typeof x === 'string');
    const me = await call(
      this.fetchFn,
      `${client(t.base)}/account/whoami`,
      { method: 'GET', token: t.token },
      this.timeoutMs,
    );
    if ('error' in me) return fail(me.error, false);
    if (me.status === 401 || me.body.errcode === 'M_UNKNOWN_TOKEN') {
      return {
        ok: false,
        reachable: true,
        revoked: true,
        error: `Matrix rejected the access token (${matrixError(me, t.token)})`,
      };
    }
    if (me.status !== 200) return fail(`Matrix answered ${me.status}: ${matrixError(me, t.token)}`);
    const user = str(me.body.user_id);
    const room = await roomId(this.fetchFn, t, this.timeoutMs);
    let send: IntegrationCapability;
    if ('error' in room) {
      if (!room.missing) return fail(room.error);
      send = { name: 'send', ok: false, missing_scopes: [`member:${t.room}`], detail: room.error };
    } else {
      const joined = await call(
        this.fetchFn,
        `${client(t.base)}/joined_rooms`,
        { method: 'GET', token: t.token },
        this.timeoutMs,
      );
      if ('error' in joined) return fail(joined.error, false);
      if (joined.status !== 200) return fail(`Matrix answered ${joined.status}: ${matrixError(joined, t.token)}`);
      const rooms = Array.isArray(joined.body.joined_rooms) ? (joined.body.joined_rooms as unknown[]) : [];
      send = rooms.includes(room.id)
        ? { name: 'send', ok: true, missing_scopes: [], detail: null }
        : {
            name: 'send',
            ok: false,
            missing_scopes: [`member:${t.room}`],
            detail: `${user ?? 'the account'} has not joined ${t.room}: invite it and accept`,
          };
    }
    return {
      ok: true,
      identity: user,
      version: versions.at(-1) ?? null,
      caps: [
        send,
        { name: 'actions', ok: false, missing_scopes: [], detail: 'answers in VibeMachine (the message links there)' },
        { name: 'two_way', ok: false, missing_scopes: [], detail: 'Matrix only delivers' },
        { name: 'attachments', ok: false, missing_scopes: [], detail: 'not sent by VibeMachine' },
      ],
    };
  }

  async test(cfg: IntegrationConfig): Promise<IntegrationTestOutcome> {
    const r = await this.probe(cfg);
    if (!r.ok) return { ok: false, reachable: r.reachable, capabilities: [], error: r.error };
    return { ok: true, reachable: true, version: r.version, identity: r.identity, capabilities: r.caps, error: null };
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
