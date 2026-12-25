/**
 * Email on the integration core (SPEC §17.44.2, task VM-841): the `smtp` notification adapter. The integration's url
 * is the server — `smtp://host[:port]` (STARTTLS, port 587 by default) or `smtps://host[:port]` (implicit TLS, 465);
 * setting `security` overrides (`starttls`, `tls`, `none` for local relays) — auth `basic` (user name + the password
 * secret) or `none`; settings `from` (sender address), `to` (recipients: an array or a comma list) and
 * `allow_self_signed` (own relays).
 *
 * The `notify` facet sends one multipart message (text and HTML: linked title, body, emphasised notes, the options
 * as a hint, an "Open in VibeMachine" link) per notification — digests too, which arrive as one message with every
 * held notification. Email has no answer buttons. Test delivers nothing: connect, TLS, login (535 = revoked), then
 * MAIL FROM and RCPT TO per recipient and RSET — a refused sender or recipient makes `send` miss `from:<addr>` /
 * `rcpt:<addr>`. Errors name the stage and the server's reply, never the password.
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
import {
  buildMessage,
  sendMail,
  smtpSession,
  SmtpError,
  type MailEnvelope,
  type MailResult,
  type SmtpOptions,
  type SmtpSecurity,
} from './smtp-client.js';

const EMAIL = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+$/;
const FROM_HINT = 'Use one email address without a name, such as vibemachine@example.com';
const TO_HINT = 'Use email addresses without names, separated by commas, such as me@example.com, team@example.com';
const MAX_BODY = 20_000;
const DEFAULT_PORT: Record<SmtpSecurity, number> = { starttls: 587, tls: 465, none: 25 };

/** How the adapter talks SMTP (the real client by default; tests may wrap it). */
export interface SmtpTransport {
  send(o: SmtpOptions, env: MailEnvelope, build: (messageId: string) => string): Promise<MailResult>;
  /** Opens a session and checks the envelope without DATA: the replies to MAIL FROM and each RCPT TO. */
  verify(
    o: SmtpOptions,
    env: MailEnvelope,
  ): Promise<{ from: string | null; rcpt: { to: string; reply: string | null }[] }>;
}

export const smtpTransport: SmtpTransport = {
  send: sendMail,
  verify: (o, env) =>
    smtpSession(o, async (s) => {
      let from: string | null = null;
      try {
        await s.mail(env.from);
      } catch (err) {
        if (!(err instanceof SmtpError) || err.stage !== 'mail') throw err;
        from = err.message;
        return { from, rcpt: [] };
      }
      const rcpt: { to: string; reply: string | null }[] = [];
      for (const to of env.to) {
        const r = await s.rcpt(to);
        rcpt.push({ to, reply: r.code >= 200 && r.code < 300 ? null : `${r.code} ${r.lines.join(' ')}`.slice(0, 200) });
      }
      await s.rset();
      return { from, rcpt };
    }),
};

export interface SmtpTarget {
  options: SmtpOptions;
  envelope: MailEnvelope;
}

const list = (v: unknown): string[] =>
  (Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,;\s]+/) : []).map((x) => String(x).trim()).filter(Boolean);

/** Server, login and envelope of a config; an error text when something is missing. */
export function smtpTarget(
  cfg: Pick<IntegrationConfig, 'url' | 'auth' | 'settings'>,
  timeoutMs?: number,
): SmtpTarget | { error: string } {
  let url: URL;
  try {
    url = new URL(cfg.url ?? '');
  } catch {
    return { error: 'Email is not set up: the url must be smtp://host[:port] or smtps://host[:port]' };
  }
  if (url.protocol !== 'smtp:' && url.protocol !== 'smtps:') {
    return { error: 'Email is not set up: the url must be smtp://host[:port] or smtps://host[:port]' };
  }
  const setting = cfg.settings.security;
  const security: SmtpSecurity =
    setting === 'starttls' || setting === 'tls' || setting === 'none'
      ? setting
      : url.protocol === 'smtps:'
        ? 'tls'
        : 'starttls';
  const from = typeof cfg.settings.from === 'string' ? cfg.settings.from.trim() : '';
  const to = list(cfg.settings.to);
  if (!EMAIL.test(from)) return { error: 'Email is not set up: settings.from is not an email address' };
  if (!to.length) return { error: 'Email is not set up: no recipient (settings.to)' };
  const bad = to.find((t) => !EMAIL.test(t));
  if (bad) return { error: `settings.to holds a value that is not an email address (${bad.slice(0, 80)})` };
  const user = cfg.auth.method === 'basic' ? cfg.auth.username?.trim() || null : null;
  if (cfg.auth.method === 'basic' && (!user || !cfg.auth.secret)) {
    return { error: 'Email is not set up: login needs a user name and the password secret' };
  }
  return {
    options: {
      host: url.hostname.replace(/^\[|\]$/g, ''),
      port: url.port ? Number(url.port) : DEFAULT_PORT[security],
      security,
      username: user,
      password: user ? cfg.auth.secret : null,
      allowSelfSigned: cfg.settings.allow_self_signed === true,
      ...(timeoutMs ? { timeoutMs } : {}),
    },
    envelope: { from, to },
  };
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Subject, text and HTML of a notification. */
export function emailContent(m: NotificationMessage): { subject: string; text: string; html: string } {
  const link = m.url && /^https?:\/\//.test(m.url) ? m.url : null;
  let body = m.body.trim();
  // Room for the title, notes and footer within maxBodyChars.
  if (body.length > MAX_BODY - 400) body = `${body.slice(0, MAX_BODY - 400)}…`;
  const notes = (m.notes ?? []).filter((n) => n.trim());
  const options = (m.actions ?? []).map((a) => a.label);
  const subject = `${m.urgency === 'high' ? '[urgent] ' : ''}${m.title}`.slice(0, 200);
  const text = [
    m.title,
    '',
    ...(body ? [body, ''] : []),
    ...notes,
    ...(options.length ? [`Options: ${options.join(' · ')}`] : []),
    ...(link ? ['', `Open in VibeMachine: ${link}`] : []),
    '',
    '-- ',
    'VibeMachine notification. Routing: Settings › Notifications.',
  ].join('\n');
  const title = escapeHtml(m.title);
  const html = [
    '<!doctype html><html><body style="font-family:system-ui,sans-serif;font-size:14px;color:#1f2328">',
    `<h2 style="font-size:16px;margin:0 0 12px">${link ? `<a href="${escapeHtml(link)}">${title}</a>` : title}</h2>`,
    ...(body ? [`<p style="white-space:pre-wrap;margin:0 0 12px">${escapeHtml(body)}</p>`] : []),
    ...notes.map((n) => `<p style="margin:0 0 8px"><i>${escapeHtml(n)}</i></p>`),
    ...(options.length ? [`<p style="margin:0 0 12px">Options: ${options.map(escapeHtml).join(' · ')}</p>`] : []),
    ...(link ? [`<p style="margin:0 0 12px"><a href="${escapeHtml(link)}">Open in VibeMachine</a></p>`] : []),
    '<p style="color:#6e7781;font-size:12px;margin:16px 0 0">VibeMachine notification. Routing: Settings › Notifications.</p>',
    '</body></html>',
  ].join('\n');
  return { subject, text, html };
}

const failure = (err: unknown) => (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').slice(0, 300);

/** The `notify` facet: one message per notification to every recipient; `refs` = the Message-ID. */
export function smtpChannel(cfg: IntegrationConfig, transport: SmtpTransport, timeoutMs?: number): NotificationChannel {
  return {
    name: 'smtp',
    capabilities: { actions: false, urgentBypass: true, maxBodyChars: MAX_BODY },
    async send(m: NotificationMessage): Promise<NotificationResult> {
      const t = smtpTarget(cfg, timeoutMs);
      if ('error' in t) throw new Error(t.error);
      const c = emailContent(m);
      const secret = t.options.password;
      try {
        const r = await transport.send(t.options, t.envelope, (messageId) =>
          buildMessage({ ...t.envelope, ...c, messageId, headers: { 'X-VibeMachine-Key': m.key.slice(0, 100) } }),
        );
        return { delivered: r.accepted.length, failed: r.rejected.length, refs: [r.messageId] };
      } catch (err) {
        const msg = failure(err);
        throw new Error(secret ? msg.replaceAll(secret, '[password]') : msg, { cause: err });
      }
    },
  };
}

export interface SmtpAdapterOptions {
  transport?: SmtpTransport;
  timeoutMs?: number;
}

type Probe =
  | { ok: true; identity: string; caps: IntegrationCapability[] }
  | { ok: false; reachable: boolean; revoked: boolean; error: string };

export class SmtpIntegrationAdapter implements IntegrationAdapter {
  readonly name = 'smtp';
  readonly kinds: readonly IntegrationKind[] = ['notify'];
  readonly authMethods = ['basic', 'none'] as const;
  readonly capabilities = { dryRun: true };
  readonly needsUrl = true;
  readonly settingsSchema = z
    .object({
      from: z.string(FROM_HINT).regex(EMAIL, FROM_HINT).optional(),
      to: z
        .union(
          [
            z.string().refine((v) => list(v).every((t) => EMAIL.test(t)), TO_HINT),
            z.array(z.string(TO_HINT).regex(EMAIL, TO_HINT)),
          ],
          {
            error: TO_HINT,
          },
        )
        .optional(),
      security: z.enum(['starttls', 'tls', 'none']).optional(),
      allow_self_signed: z.boolean().optional(),
    })
    .passthrough();
  readonly facets = {
    notify: (cfg: IntegrationConfig): NotificationChannel => smtpChannel(cfg, this.transport, this.opts.timeoutMs),
  };
  private readonly transport: SmtpTransport;

  constructor(private readonly opts: SmtpAdapterOptions = {}) {
    this.transport = opts.transport ?? smtpTransport;
  }

  private async probe(cfg: IntegrationConfig): Promise<Probe> {
    const t = smtpTarget(cfg, this.opts.timeoutMs ?? 10_000);
    if ('error' in t) return { ok: false, reachable: true, revoked: false, error: t.error };
    const secret = t.options.password;
    const clean = (s: string) => (secret ? s.replaceAll(secret, '[password]') : s);
    try {
      const v = await this.transport.verify(t.options, t.envelope);
      const missing = v.from ? [`from:${t.envelope.from}`] : v.rcpt.filter((r) => r.reply).map((r) => `rcpt:${r.to}`);
      const detail = v.from
        ? clean(v.from)
        : missing.length
          ? clean(
              v.rcpt
                .filter((r) => r.reply)
                .map((r) => `${r.to}: ${r.reply}`)
                .join('; '),
            )
          : null;
      return {
        ok: true,
        identity: `${t.options.username ?? 'no login'} at ${t.options.host}:${t.options.port} (${t.options.security})`,
        caps: [
          { name: 'send', ok: missing.length === 0, missing_scopes: missing, detail },
          {
            name: 'actions',
            ok: false,
            missing_scopes: [],
            detail: 'answers in VibeMachine (the message links there)',
          },
          { name: 'two_way', ok: false, missing_scopes: [], detail: 'email only delivers' },
          { name: 'attachments', ok: false, missing_scopes: [], detail: 'not sent by VibeMachine' },
        ],
      };
    } catch (err) {
      const msg = clean(failure(err));
      if (err instanceof SmtpError && err.stage === 'auth' && (err.code === 535 || err.code === 534)) {
        return { ok: false, reachable: true, revoked: true, error: `the SMTP server rejected the login (${msg})` };
      }
      const reachable = !(err instanceof SmtpError && err.stage === 'connect');
      return { ok: false, reachable, revoked: false, error: msg };
    }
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
