/**
 * A small SMTP client for the `smtp` notification adapter (task VM-841): RFC 5321 over `node:net`/`node:tls` with
 * implicit TLS (`tls`, port 465), STARTTLS (`starttls`, port 587; refused when the server does not offer it) or plain
 * (`none`, local relays and test servers), AUTH PLAIN or LOGIN, the envelope (MAIL FROM, RCPT TO per recipient) and
 * DATA with dot-stuffing. No dependency: the usual library is MIT-0, outside the licence policy.
 *
 * Errors are {@link SmtpError}s naming the stage and the server's reply code; they never carry the password. Every
 * read has a timeout, and the connection is always closed.
 */
import { randomBytes } from 'node:crypto';
import { connect as netConnect, type Socket } from 'node:net';
import { hostname } from 'node:os';
import { connect as tlsConnect, type ConnectionOptions, type TLSSocket } from 'node:tls';

export type SmtpSecurity = 'starttls' | 'tls' | 'none';

export interface SmtpOptions {
  host: string;
  port: number;
  security: SmtpSecurity;
  username?: string | null;
  password?: string | null;
  /** Accept a self-signed or otherwise unverifiable server certificate (own relays); default false. */
  allowSelfSigned?: boolean;
  /** Extra trust anchors (tests). */
  ca?: string;
  timeoutMs?: number;
  /** EHLO name (default: this host's name). */
  heloName?: string;
}

export type SmtpStage = 'connect' | 'greeting' | 'ehlo' | 'starttls' | 'auth' | 'mail' | 'rcpt' | 'data' | 'quit';

export class SmtpError extends Error {
  constructor(
    readonly stage: SmtpStage,
    readonly code: number | null,
    message: string,
  ) {
    super(message);
    this.name = 'SmtpError';
  }
}

export interface SmtpReply {
  code: number;
  lines: string[];
}

const short = (r: SmtpReply) => `${r.code} ${r.lines.join(' ').replace(/\s+/g, ' ')}`.slice(0, 200);

/** The reply reader of one connection: complete multi-line replies in order. */
class Replies {
  private buf = '';
  private queue: SmtpReply[] = [];
  private waiting: { resolve(r: SmtpReply): void; reject(e: Error): void; timer: NodeJS.Timeout } | null = null;
  private failed: Error | null = null;
  private lines: string[] = [];

  constructor(private readonly timeoutMs: number) {}

  attach(socket: Socket | TLSSocket): void {
    // No setEncoding: the plain socket may be handed to TLS (STARTTLS) afterwards.
    socket.on('data', (chunk: Buffer) => this.feed(chunk.toString('latin1')));
    socket.on('error', (err) => this.fail(new SmtpError('connect', null, `SMTP connection failed (${err.message})`)));
    socket.on('close', () => this.fail(new SmtpError('connect', null, 'the SMTP server closed the connection')));
  }

  detach(socket: Socket | TLSSocket): void {
    socket.removeAllListeners('data');
    socket.removeAllListeners('error');
    socket.removeAllListeners('close');
    socket.on('error', () => undefined);
  }

  private feed(chunk: string): void {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, '');
      this.buf = this.buf.slice(i + 1);
      const m = /^(\d{3})([ -])?(.*)$/.exec(line);
      if (!m) continue;
      this.lines.push(m[3] ?? '');
      if (m[2] === '-') continue;
      const reply = { code: Number(m[1]), lines: this.lines };
      this.lines = [];
      if (this.waiting) {
        const w = this.waiting;
        this.waiting = null;
        clearTimeout(w.timer);
        w.resolve(reply);
      } else this.queue.push(reply);
    }
  }

  private fail(err: Error): void {
    if (this.failed) return;
    this.failed = err;
    if (this.waiting) {
      const w = this.waiting;
      this.waiting = null;
      clearTimeout(w.timer);
      w.reject(err);
    }
  }

  next(stage: SmtpStage): Promise<SmtpReply> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    if (this.failed) return Promise.reject(this.failed);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting = null;
        reject(
          new SmtpError(stage, null, `the SMTP server did not answer within ${this.timeoutMs / 1000}s (${stage})`),
        );
      }, this.timeoutMs);
      this.waiting = { resolve, reject, timer };
    });
  }
}

/** One open SMTP session (after greeting, EHLO, TLS and AUTH). */
export interface SmtpSession {
  /** EHLO keywords the server offered (upper case), e.g. `AUTH PLAIN LOGIN`, `SIZE 10240000`. */
  readonly extensions: readonly string[];
  /** True when the connection is encrypted. */
  readonly secure: boolean;
  command(line: string, stage: SmtpStage): Promise<SmtpReply>;
  mail(from: string): Promise<void>;
  /** RCPT TO; the reply (2xx = accepted) instead of a throw, so one bad address does not stop the others. */
  rcpt(to: string): Promise<SmtpReply>;
  data(message: string): Promise<void>;
  rset(): Promise<void>;
}

function openSocket(o: SmtpOptions, timeoutMs: number): Promise<Socket | TLSSocket> {
  return new Promise((resolve, reject) => {
    const tlsOpts: ConnectionOptions = {
      host: o.host,
      port: o.port,
      servername: /^[\d.]+$|:/.test(o.host) ? undefined : o.host,
      rejectUnauthorized: !o.allowSelfSigned,
      ...(o.ca ? { ca: o.ca } : {}),
    };
    const s = o.security === 'tls' ? tlsConnect(tlsOpts) : netConnect({ host: o.host, port: o.port });
    const timer = setTimeout(() => {
      s.destroy();
      reject(new SmtpError('connect', null, `the SMTP server did not answer within ${timeoutMs / 1000}s (connect)`));
    }, timeoutMs);
    s.once(o.security === 'tls' ? 'secureConnect' : 'connect', () => {
      clearTimeout(timer);
      s.removeAllListeners('error');
      resolve(s);
    });
    s.once('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(new SmtpError('connect', null, `SMTP connection failed (${err.code ?? err.message})`));
    });
  });
}

function upgrade(socket: Socket, o: SmtpOptions, timeoutMs: number): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const s = tlsConnect({
      socket,
      servername: /^[\d.]+$|:/.test(o.host) ? undefined : o.host,
      rejectUnauthorized: !o.allowSelfSigned,
      ...(o.ca ? { ca: o.ca } : {}),
    });
    const timer = setTimeout(() => {
      s.destroy();
      reject(new SmtpError('starttls', null, 'the TLS handshake timed out'));
    }, timeoutMs);
    s.once('secureConnect', () => {
      clearTimeout(timer);
      s.removeAllListeners('error');
      resolve(s);
    });
    s.once('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(new SmtpError('starttls', null, `TLS failed (${err.code ?? err.message})`));
    });
  });
}

/** Opens a session, runs `fn` and always QUITs and closes. */
export async function smtpSession<T>(o: SmtpOptions, fn: (s: SmtpSession) => Promise<T>): Promise<T> {
  const timeoutMs = o.timeoutMs ?? 15_000;
  let socket: Socket | TLSSocket = await openSocket(o, timeoutMs);
  let replies = new Replies(timeoutMs);
  replies.attach(socket);
  const write = (line: string) => socket.write(`${line}\r\n`);
  const expect = async (stage: SmtpStage, ok: (code: number) => boolean, what?: string): Promise<SmtpReply> => {
    const r = await replies.next(stage);
    if (!ok(r.code)) throw new SmtpError(stage, r.code, `SMTP ${what ?? stage} refused: ${short(r)}`);
    return r;
  };
  const cmd = async (line: string, stage: SmtpStage, ok = (c: number) => c >= 200 && c < 400, what?: string) => {
    write(line);
    return expect(stage, ok, what);
  };
  try {
    await expect('greeting', (c) => c === 220, 'greeting');
    const helo = (o.heloName ?? hostname()).replace(/[^\w.-]/g, '') || 'vibemachine';
    let ehlo = await cmd(`EHLO ${helo}`, 'ehlo');
    let secure = o.security === 'tls';
    if (o.security === 'starttls') {
      const offers = ehlo.lines.slice(1).some((l) => l.toUpperCase().startsWith('STARTTLS'));
      if (!offers) throw new SmtpError('starttls', null, 'the SMTP server does not offer STARTTLS (security starttls)');
      await cmd('STARTTLS', 'starttls', (c) => c === 220);
      replies.detach(socket);
      socket = await upgrade(socket as Socket, o, timeoutMs);
      replies = new Replies(timeoutMs);
      replies.attach(socket);
      secure = true;
      ehlo = await cmd(`EHLO ${helo}`, 'ehlo');
    }
    const extensions = ehlo.lines.slice(1).map((l) => l.trim().toUpperCase());
    if (o.username) {
      const auth = extensions.find((e) => e.startsWith('AUTH ') || e.startsWith('AUTH='));
      const methods = auth ? auth.slice(5).split(/\s+/) : [];
      const password = o.password ?? '';
      const authOk = (c: number) => c === 235;
      if (methods.includes('PLAIN') || !methods.includes('LOGIN')) {
        const token = Buffer.from(`\0${o.username}\0${password}`).toString('base64');
        await cmd(`AUTH PLAIN ${token}`, 'auth', authOk, 'login');
      } else {
        await cmd('AUTH LOGIN', 'auth', (c) => c === 334, 'login');
        await cmd(Buffer.from(o.username).toString('base64'), 'auth', (c) => c === 334, 'login');
        await cmd(Buffer.from(password).toString('base64'), 'auth', authOk, 'login');
      }
    }
    const session: SmtpSession = {
      extensions,
      secure,
      command: (line, stage) => cmd(line, stage),
      async mail(from) {
        await cmd(`MAIL FROM:<${from}>`, 'mail', (c) => c >= 200 && c < 300, 'sender');
      },
      async rcpt(to) {
        write(`RCPT TO:<${to}>`);
        return replies.next('rcpt');
      },
      async data(message) {
        await cmd('DATA', 'data', (c) => c === 354);
        const body = message
          .replace(/\r?\n/g, '\r\n')
          .split('\r\n')
          .map((l) => (l.startsWith('.') ? `.${l}` : l))
          .join('\r\n');
        socket.write(`${body}\r\n.\r\n`);
        await expect('data', (c) => c >= 200 && c < 300, 'message');
      },
      async rset() {
        await cmd('RSET', 'mail');
      },
    };
    return await fn(session);
  } finally {
    try {
      write('QUIT');
    } catch {
      // closing anyway
    }
    replies.detach(socket);
    socket.end();
    setTimeout(() => socket.destroy(), 1000).unref();
  }
}

export interface MailEnvelope {
  from: string;
  to: readonly string[];
}

export interface MailResult {
  accepted: string[];
  rejected: { to: string; reply: string }[];
  messageId: string;
}

/** Sends one message to every recipient the server accepts; throws when none is accepted or a stage fails. */
export async function sendMail(
  o: SmtpOptions,
  env: MailEnvelope,
  build: (messageId: string) => string,
): Promise<MailResult> {
  const domain = env.from.split('@')[1] ?? 'vibemachine.invalid';
  const messageId = `<${Date.now().toString(36)}.${randomBytes(8).toString('hex')}@${domain}>`;
  return smtpSession(o, async (s) => {
    await s.mail(env.from);
    const accepted: string[] = [];
    const rejected: MailResult['rejected'] = [];
    for (const to of env.to) {
      const r = await s.rcpt(to);
      if (r.code >= 200 && r.code < 300) accepted.push(to);
      else rejected.push({ to, reply: short(r) });
    }
    if (!accepted.length) {
      throw new SmtpError(
        'rcpt',
        null,
        `SMTP refused every recipient: ${rejected.map((r) => `${r.to} (${r.reply})`).join('; ')}`.slice(0, 300),
      );
    }
    await s.data(build(messageId));
    return { accepted, rejected, messageId };
  });
}

// ── Message ──────────────────────────────────────────────────────────────────

/** An RFC 2047 encoded word when the text is not plain ASCII. */
export function encodeHeader(text: string): string {
  const clean = text.replace(/[\r\n]+/g, ' ');
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

const b64lines = (s: string) =>
  Buffer.from(s, 'utf8')
    .toString('base64')
    .replace(/.{1,76}/g, '$&\r\n')
    .trimEnd();

/** A multipart/alternative message (text and HTML, both base64) with the given headers. */
export function buildMessage(m: {
  from: string;
  to: readonly string[];
  subject: string;
  text: string;
  html: string;
  messageId: string;
  date?: Date;
  headers?: Readonly<Record<string, string>>;
}): string {
  const boundary = `vibem-${randomBytes(12).toString('hex')}`;
  const head = [
    `From: VibeMachine <${m.from}>`,
    `To: ${m.to.join(', ')}`,
    `Subject: ${encodeHeader(m.subject)}`,
    `Date: ${(m.date ?? new Date()).toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: ${m.messageId}`,
    'MIME-Version: 1.0',
    'Auto-Submitted: auto-generated',
    ...Object.entries(m.headers ?? {}).map(([k, v]) => `${k}: ${encodeHeader(v)}`),
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  return [
    ...head,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    b64lines(m.text),
    `--${boundary}`,
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    b64lines(m.html),
    `--${boundary}--`,
    '',
  ].join('\r\n');
}
