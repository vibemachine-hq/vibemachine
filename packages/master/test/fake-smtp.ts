/**
 * An in-process SMTP server and a webhook receiver for the email and webhook adapter tests (task VM-841), on free test
 * ports (3101–3119).
 *
 * SMTP: greeting, EHLO (STARTTLS while plain and a certificate is given, AUTH PLAIN LOGIN), STARTTLS, implicit TLS
 * (`implicitTls`), AUTH PLAIN/LOGIN against one user (535 otherwise; 530 for MAIL without login when `user` is set),
 * MAIL FROM (only `sender` when given), RCPT TO (550 for addresses outside `domains`), DATA with dot-unstuffing, RSET,
 * QUIT. Received messages are decoded far enough for checks: subject (RFC 2047 B words), the text and HTML parts.
 *
 * Webhook receiver: checks `X-VibeMachine-Signature` itself (HMAC-SHA256 of `<timestamp>.<raw body>` with `secret`,
 * constant-time; a timestamp older than 5 minutes is refused) and answers 401 for a bad one; `failFirst` 503s
 * (with Retry-After 0) before accepting, to exercise retries.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer, type Server, type Socket } from 'node:net';
import { createSecureContext, TLSSocket, type SecureContext } from 'node:tls';
import { issueCert } from '../src/tls/x509.js';
import { listenServerOnTestPort } from './ports.js';

export interface ReceivedMail {
  from: string;
  to: string[];
  raw: string;
  subject: string;
  text: string;
  html: string;
  secure: boolean;
}

export interface FakeSmtp {
  port: number;
  /** The server's certificate (trust it with `ca`). */
  cert: string;
  mails: ReceivedMail[];
  /** Commands as received (AUTH lines masked). */
  log: string[];
  close(): Promise<void>;
}

const decodeWord = (s: string) =>
  s.replace(/=\?UTF-8\?B\?([^?]+)\?=/gi, (_, b: string) => Buffer.from(b, 'base64').toString('utf8'));

function part(raw: string, type: string): string {
  const m = new RegExp(
    `Content-Type: ${type}[^\\r\\n]*\\r\\nContent-Transfer-Encoding: base64\\r\\n\\r\\n([A-Za-z0-9+/=\\r\\n]+?)\\r\\n--`,
  ).exec(raw);
  return m ? Buffer.from(m[1]!.replace(/\r\n/g, ''), 'base64').toString('utf8') : '';
}

export async function fakeSmtp(
  opts: {
    user?: { name: string; password: string };
    domains?: readonly string[];
    sender?: string;
    implicitTls?: boolean;
    starttls?: boolean;
  } = {},
): Promise<FakeSmtp> {
  const issued = issueCert({ cn: 'localhost', dns: ['localhost'], ips: ['127.0.0.1'], serverAuth: true, days: 2 });
  const ctx: SecureContext = createSecureContext({ cert: issued.cert, key: issued.key });
  const mails: ReceivedMail[] = [];
  const log: string[] = [];
  const sockets = new Set<Socket>();
  const handle = (raw: Socket) => {
    sockets.add(raw);
    raw.on('close', () => sockets.delete(raw));
    let socket: Socket | TLSSocket = raw;
    let secure = false;
    if (opts.implicitTls) {
      socket = new TLSSocket(raw, { isServer: true, secureContext: ctx });
      secure = true;
    }
    let authed = false;
    let loginStep: 'user' | 'pass' | null = null;
    let loginUser = '';
    let from: string | null = null;
    let to: string[] = [];
    let data: string[] | null = null;
    let buf = '';
    const say = (line: string) => socket.write(`${line}\r\n`);
    const reset = () => {
      from = null;
      to = [];
    };
    const login = (user: string, pass: string) => {
      if (opts.user && user === opts.user.name && pass === opts.user.password) {
        authed = true;
        say('235 2.7.0 Authentication successful');
      } else say('535 5.7.8 Authentication credentials invalid');
    };
    const onLine = (line: string) => {
      if (data) {
        if (line === '.') {
          const rawMsg = data.join('\r\n');
          const subject = /^Subject: (.*)$/m.exec(rawMsg)?.[1] ?? '';
          mails.push({
            from: from!,
            to,
            raw: rawMsg,
            subject: decodeWord(subject.trim()),
            text: part(rawMsg, 'text/plain'),
            html: part(rawMsg, 'text/html'),
            secure,
          });
          data = null;
          reset();
          say('250 2.0.0 Ok: queued');
        } else data.push(line.startsWith('..') ? line.slice(1) : line);
        return;
      }
      if (loginStep) {
        const v = Buffer.from(line, 'base64').toString('utf8');
        log.push('AUTH LOGIN ***');
        if (loginStep === 'user') {
          loginUser = v;
          loginStep = 'pass';
          say('334 UGFzc3dvcmQ6');
        } else {
          loginStep = null;
          login(loginUser, v);
        }
        return;
      }
      const upper = line.toUpperCase();
      log.push(upper.startsWith('AUTH') ? 'AUTH ***' : line);
      if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
        const ext = [
          ...(opts.starttls !== false && !secure ? ['STARTTLS'] : []),
          ...(opts.user ? ['AUTH PLAIN LOGIN'] : []),
          'SIZE 10240000',
          '8BITMIME',
        ];
        socket.write(
          `250-fake.smtp.example.com\r\n${ext.map((e, i) => `250${i === ext.length - 1 ? ' ' : '-'}${e}`).join('\r\n')}\r\n`,
        );
      } else if (upper === 'STARTTLS') {
        if (secure || opts.starttls === false) return say('502 5.5.1 not available');
        say('220 2.0.0 Ready to start TLS');
        raw.removeAllListeners('data');
        socket = new TLSSocket(raw, { isServer: true, secureContext: ctx });
        secure = true;
        authed = false;
        socket.on('data', onData);
        socket.on('error', () => undefined);
      } else if (upper.startsWith('AUTH PLAIN ')) {
        const [, user = '', pass = ''] = Buffer.from(line.slice(11), 'base64').toString('utf8').split('\0');
        login(user, pass);
      } else if (upper === 'AUTH LOGIN') {
        loginStep = 'user';
        say('334 VXNlcm5hbWU6');
      } else if (upper.startsWith('MAIL FROM:')) {
        if (opts.user && !authed) return say('530 5.7.0 Authentication required');
        const addr = /<([^>]*)>/.exec(line)?.[1] ?? '';
        if (opts.sender && addr !== opts.sender) return say('553 5.7.1 Sender address rejected: not owned by user');
        from = addr;
        say('250 2.1.0 Ok');
      } else if (upper.startsWith('RCPT TO:')) {
        if (!from) return say('503 5.5.1 Need MAIL first');
        const addr = /<([^>]*)>/.exec(line)?.[1] ?? '';
        const domain = addr.split('@')[1] ?? '';
        if (opts.domains && !opts.domains.includes(domain)) return say('550 5.1.1 Recipient address rejected: unknown');
        to.push(addr);
        say('250 2.1.5 Ok');
      } else if (upper === 'DATA') {
        if (!to.length) return say('554 5.5.1 No valid recipients');
        data = [];
        say('354 End data with <CR><LF>.<CR><LF>');
      } else if (upper === 'RSET') {
        reset();
        say('250 2.0.0 Ok');
      } else if (upper === 'QUIT') {
        say('221 2.0.0 Bye');
        socket.end();
      } else say('502 5.5.2 Error: command not recognized');
    };
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      let i: number;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        onLine(line);
      }
    };
    socket.on('data', onData);
    socket.on('error', () => undefined);
    raw.on('error', () => undefined);
    say('220 fake.smtp.example.com ESMTP');
  };
  const server: Server = createServer(handle);
  const port = await listenServerOnTestPort(server as never);
  return {
    port,
    cert: issued.cert,
    mails,
    log,
    close: () =>
      new Promise((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

export interface WebhookDelivery {
  event: string;
  delivery: string;
  timestamp: string;
  body: Record<string, unknown>;
}

export interface FakeReceiver {
  url: string;
  received: WebhookDelivery[];
  /** Every request, also refused ones: status answered. */
  attempts: { delivery: string; status: number }[];
  close(): Promise<void>;
}

export async function webhookReceiver(opts: {
  secret: string;
  failFirst?: number;
  status?: number;
}): Promise<FakeReceiver> {
  const received: WebhookDelivery[] = [];
  const attempts: FakeReceiver['attempts'] = [];
  let failures = opts.failFirst ?? 0;
  const server: HttpServer = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const ts = String(req.headers['x-vibemachine-timestamp'] ?? '');
      const sig = String(req.headers['x-vibemachine-signature'] ?? '');
      const delivery = String(req.headers['x-vibemachine-delivery'] ?? '');
      const answer = (status: number, text: string, headers: Record<string, string> = {}) => {
        attempts.push({ delivery, status });
        res.writeHead(status, { 'content-type': 'text/plain', ...headers }).end(text);
      };
      const expected = Buffer.from(`sha256=${createHmac('sha256', opts.secret).update(`${ts}.${raw}`).digest('hex')}`);
      const fresh = Math.abs(Date.now() / 1000 - Number(ts)) < 300;
      if (
        req.method !== 'POST' ||
        !fresh ||
        expected.length !== sig.length ||
        !timingSafeEqual(expected, Buffer.from(sig))
      ) {
        return answer(401, 'bad signature');
      }
      if (opts.status) return answer(opts.status, 'configured answer');
      if (failures > 0) {
        failures--;
        return answer(503, 'try again', { 'retry-after': '0' });
      }
      received.push({
        event: String(req.headers['x-vibemachine-event']),
        delivery,
        timestamp: ts,
        body: JSON.parse(raw) as Record<string, unknown>,
      });
      answer(204, '');
    });
  });
  const port = await listenServerOnTestPort(server as never);
  return {
    url: `http://127.0.0.1:${port}/hooks/vibemachine`,
    received,
    attempts,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
