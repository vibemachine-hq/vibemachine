import { createHash, X509Certificate } from 'node:crypto';
import type { NodeHelloInfo, NodeJoined } from '@vibem/shared';
import { API_PREFIX } from '@vibem/shared/node';

export interface JoinOptions {
  /** Master base URL, e.g. `http://192.0.2.10:3100`. */
  master: string;
  /** Single-use join token from `vibem node token create`. */
  joinToken: string;
  name: string;
  hello: NodeHelloInfo;
  fetch?: typeof fetch;
  /**
   * `sha256:<hex>` of the master's internal CA (task 260, printed with the join token). Required for an `https://`
   * master: the node fetches the CA, checks it against this fingerprint and trusts only it from then on.
   */
  caSha256?: string;
  /** How long the join request may take (default 30 s). */
  timeoutMs?: number;
}

/** Thrown when the master refuses the join (status + API error code). */
export class JoinError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'JoinError';
  }
}

/**
 * The connection broke after the master began to answer (VM-2486): it restarted, or the network dropped. `status` = the
 * status it had sent; `joining` = the lost answer was the join's own, so the token may be used up.
 */
export class AnswerLostError extends Error {
  readonly code = 'ECONNRESET';
  constructor(
    readonly url: string,
    readonly status: number,
    cause?: unknown,
    readonly joining = false,
  ) {
    super(`${url}: the connection broke off in the middle of the answer`, { cause });
    this.name = 'AnswerLostError';
  }
}

/** `sha256:<hex>` normalised: lower case, no colons, with the prefix. */
export function normalizeFingerprint(fp: string): string {
  return `sha256:${fp
    .trim()
    .replace(/^sha256:/i, '')
    .replace(/:/g, '')
    .toLowerCase()}`;
}

/** `sha256:<hex>` of a PEM certificate's DER. */
export function pemFingerprint(pem: string): string {
  return `sha256:${createHash('sha256').update(new X509Certificate(pem).raw).digest('hex')}`;
}

interface HttpsResult {
  status: number;
  body: string;
}

/**
 * HTTPS to the master. With `ca` only that CA is trusted and the host name is not checked (the CA is the master's own,
 * pinned by fingerprint, and issues nothing else); without `ca` nothing is verified — only for fetching the CA, which
 * is then checked against the fingerprint.
 */
export async function masterHttps(
  url: string,
  init: { method?: string; body?: string; timeoutMs?: number } & ({ ca?: string } | { ca: string; token: string }) = {},
): Promise<HttpsResult> {
  // Loaded on demand: the running node never needs it (perf budget of its idle RSS).
  const { request: httpsRequest } = await import('node:https');
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      url,
      {
        method: init.method ?? 'GET',
        headers: {
          'user-agent': 'vibem-node',
          ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...('token' in init ? { authorization: `Bearer ${init.token}` } : {}),
        },
        ...(init.ca ? { ca: init.ca, checkServerIdentity: () => undefined } : { rejectUnauthorized: false }),
        timeout: init.timeoutMs ?? 30_000,
        agent: false,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d: string) => (body += d));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        // Cut in the middle: no `end` comes, and the request reports nothing once it has its response (VM-2486).
        const lost = (err?: Error) => reject(new AnswerLostError(url, res.statusCode ?? 0, err));
        res.on('error', lost);
        res.on('close', lost); // after `end` it is settled already
      },
    );
    req.on('timeout', () => req.destroy(Object.assign(new Error(`${url}: timed out`), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    req.end(init.body);
  });
}

/**
 * Downloads `url` from the master to `dest` with the node token (task VM-277: the build context of the node image).
 * `https://` trusts only the pinned internal CA when given (host name not checked, as for the node channel), else the
 * system CAs; `http://` is plain. Non-2xx answers fail with the status and the first line of the body.
 */
export async function masterDownload(
  url: string,
  dest: string,
  opts: { token: string; ca?: string; signal?: AbortSignal; timeoutMs?: number },
): Promise<{ bytes: number }> {
  const https = url.startsWith('https:');
  const { request } = https ? await import('node:https') : await import('node:http');
  const { createWriteStream } = await import('node:fs');
  const { pipeline } = await import('node:stream/promises');
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: 'GET',
        headers: { 'user-agent': 'vibem-node', authorization: `Bearer ${opts.token}` },
        ...(https && opts.ca ? { ca: opts.ca, checkServerIdentity: () => undefined } : {}),
        timeout: opts.timeoutMs ?? 60_000,
        agent: false,
        ...(opts.signal ? { signal: opts.signal } : {}),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (d: string) => (body = (body + d).slice(0, 500)));
          // `close` comes after a whole answer and after a cut one (VM-2486).
          res.on('error', () => undefined);
          res.on('close', () => reject(new Error(`HTTP ${status}: ${body.split('\n')[0]?.trim() ?? ''}`)));
          return;
        }
        let bytes = 0;
        res.on('data', (c: Buffer) => (bytes += c.length));
        pipeline(res, createWriteStream(dest)).then(() => resolve({ bytes }), reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error(`${url}: timed out`)));
    req.on('error', reject);
    req.end();
  });
}

/**
 * A `GET` to the master with the node token whose body is read as it comes (project files, VM-3075); `from` asks for
 * the rest of a file. Trusts like {@link masterDownload}. Any status resolves; a broken body throws while it is read.
 */
export async function masterStream(
  url: string,
  opts: { token: string; ca?: string; from?: number; signal?: AbortSignal; timeoutMs?: number },
): Promise<{ status: number; contentRange?: string | undefined; body: AsyncIterable<Uint8Array> }> {
  const https = url.startsWith('https:');
  const { request } = https ? await import('node:https') : await import('node:http');
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: 'GET',
        headers: {
          'user-agent': 'vibem-node',
          authorization: `Bearer ${opts.token}`,
          ...(opts.from ? { range: `bytes=${opts.from}-` } : {}),
        },
        ...(https && opts.ca ? { ca: opts.ca, checkServerIdentity: () => undefined } : {}),
        // Idle time: a connection that sends nothing for this long is dead.
        timeout: opts.timeoutMs ?? 60_000,
        agent: false,
        ...(opts.signal ? { signal: opts.signal } : {}),
      },
      (res) => resolve({ status: res.statusCode ?? 0, contentRange: res.headers['content-range'], body: res }),
    );
    req.on('timeout', () => req.destroy(new Error(`${url}: timed out`)));
    req.on('error', reject);
    req.end();
  });
}

/**
 * Sends `body` (`size` bytes) to the master with the node token; the answer's status and text. Trusts like
 * {@link masterDownload}. An answer that comes before the whole body was sent ends the upload.
 */
export async function masterUpload(
  url: string,
  body: AsyncIterable<Uint8Array>,
  opts: { token: string; size: number; mime: string; ca?: string; signal?: AbortSignal; timeoutMs?: number },
): Promise<{ status: number; body: string }> {
  const https = url.startsWith('https:');
  const { request } = https ? await import('node:https') : await import('node:http');
  const { pipeline } = await import('node:stream/promises');
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: 'POST',
        headers: {
          'user-agent': 'vibem-node',
          authorization: `Bearer ${opts.token}`,
          'content-type': opts.mime,
          'content-length': opts.size,
        },
        ...(https && opts.ca ? { ca: opts.ca, checkServerIdentity: () => undefined } : {}),
        // Idle time: a connection that moves nothing for this long is dead.
        timeout: opts.timeoutMs ?? 60_000,
        agent: false,
        ...(opts.signal ? { signal: opts.signal } : {}),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (d: string) => (text = (text + d).slice(0, 10_000)));
        res.on('error', () => undefined);
        res.on('close', () => {
          if (res.complete) resolve({ status, body: text });
          else reject(new AnswerLostError(url, status));
          req.destroy();
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`${url}: timed out`)));
    req.on('error', reject);
    pipeline(body, req).catch(reject);
  });
}

/**
 * The master's internal CA (task 260): fetched from `GET /nodes/ca` and accepted only when its fingerprint matches the
 * one of the join token, and when the master's own certificate is issued by it. Returns the PEM.
 */
export async function pinMasterCa(master: string, caSha256: string): Promise<string> {
  const base = master.replace(/\/+$/, '');
  const res = await masterHttps(`${base}${API_PREFIX}/nodes/ca`);
  if (res.status !== 200) throw new JoinError(res.status, 'no_ca', `the master serves no node CA (${res.status})`);
  const pem = (JSON.parse(res.body) as { pem?: string }).pem ?? '';
  const want = normalizeFingerprint(caSha256);
  const got = (() => {
    try {
      return pemFingerprint(pem);
    } catch {
      return 'unreadable';
    }
  })();
  if (got !== want) {
    throw new JoinError(
      0,
      'ca_mismatch',
      `the master's CA fingerprint is ${got}, but you gave ${want} (--ca-sha256 / VIBEM_JOIN_CA_SHA256); copy the ` +
        'join line printed by `vibem node token create` again — or the address is not your master',
    );
  }
  // The server we talk to must hold a certificate from that CA (checked by TLS itself).
  await masterHttps(`${base}${API_PREFIX}/health`, { ca: pem }).catch((err: Error) => {
    // It had begun to answer, so its certificate was accepted (VM-2486).
    if (err instanceof AnswerLostError) throw err;
    throw new JoinError(0, 'ca_mismatch', `the master's certificate is not from the pinned CA: ${err.message}`);
  });
  return pem;
}

/** `POST /nodes/join`: trades the join token for the node and its node token (SPEC §3.3). */
export async function joinMaster(opts: JoinOptions & { ca?: string }): Promise<NodeJoined> {
  const url = `${opts.master.replace(/\/+$/, '')}${API_PREFIX}/nodes/join`;
  const request = JSON.stringify({ token: opts.joinToken, name: opts.name, hello: opts.hello });
  let status: number;
  let text: string;
  try {
    if (opts.ca) ({ status, body: text } = await masterHttps(url, { method: 'POST', ca: opts.ca, body: request }));
    else {
      const res = await (opts.fetch ?? fetch)(url, {
        method: 'POST',
        // A black-holed address otherwise waits for the OS (VM-2196: the error names it a timeout instead).
        signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
        headers: { 'content-type': 'application/json', 'user-agent': 'vibem-node' },
        body: request,
      });
      status = res.status;
      text = await res.text().catch((err: unknown) => {
        throw new AnswerLostError(url, status, err);
      });
    }
  } catch (err) {
    if (!(err instanceof AnswerLostError)) throw err;
    if (err.status >= 200 && err.status < 300) throw new AnswerLostError(url, err.status, err.cause, true);
    // The status says that the master refused; only its reason is lost.
    throw new JoinError(err.status, 'error', `join failed (${err.status})`);
  }
  type Answer = Partial<NodeJoined> & { error?: { code?: string; message?: string } };
  let body: Answer | null = null;
  try {
    body = JSON.parse(text) as Answer | null;
  } catch {
    // Not the master's JSON: judged below.
  }
  if (status < 200 || status >= 300) {
    throw new JoinError(status, body?.error?.code ?? 'error', body?.error?.message ?? `join failed (${status})`);
  }
  if (!body?.token || !body.node?.id) {
    throw new JoinError(status, 'bad_answer', 'the answer to the join holds no node and token');
  }
  return body as NodeJoined;
}

/**
 * Whether the master runs and refuses this node's token (VM-2457): the node was removed, or joined again elsewhere. The
 * WebSocket hides the status of a refused handshake, so the channel's URL is asked with a plain GET: 401 in the
 * master's error format means that it looked the token up in its database and does not know it. Anything else (no
 * answer, a proxy's own 401 or 502, a failing database) is false.
 */
export async function masterRefusesToken(opts: {
  master: string;
  token: string;
  ca?: string;
  timeoutMs?: number;
}): Promise<boolean> {
  const url = nodeChannelUrl(opts.master).replace(/^ws/, 'http');
  const timeoutMs = opts.timeoutMs ?? 10_000;
  try {
    let res: { status: number; body: string };
    if (opts.ca) res = await masterHttps(url, { ca: opts.ca, token: opts.token, timeoutMs });
    else {
      const r = await fetch(url, {
        headers: { authorization: `Bearer ${opts.token}`, 'user-agent': 'vibem-node' },
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      res = { status: r.status, body: await r.text() };
    }
    if (res.status !== 401) return false;
    return (JSON.parse(res.body) as { error?: { code?: string } } | null)?.error?.code === 'unauthorized';
  } catch {
    return false;
  }
}

/** Why a join failed, as the owner can act on it (task VM-2196). */
export type JoinFailureCause =
  'refused' | 'timeout' | 'dns' | 'unreachable' | 'reset' | 'tls' | 'ca_pin' | 'token' | 'master';

export interface JoinFailure {
  cause: JoinFailureCause;
  /** One line: what happened, with the address. */
  what: string;
  /** One line: what to check next. */
  next: string;
}

const TLS_CODE = /^(ERR_TLS_|ERR_SSL_|EPROTO$|CERT_|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_(GET|VERIFY)_)/;

/** Every `code` on an error, its `cause` chain and an AggregateError's errors (fetch nests the socket error). */
function errorCodes(err: unknown, seen = new Set<unknown>()): string[] {
  if (!err || typeof err !== 'object' || seen.has(err)) return [];
  seen.add(err);
  const e = err as { code?: unknown; name?: unknown; cause?: unknown; errors?: unknown };
  const own = [...(typeof e.code === 'string' ? [e.code] : []), ...(e.name === 'TimeoutError' ? ['ETIMEDOUT'] : [])];
  const nested = [e.cause, ...(Array.isArray(e.errors) ? e.errors : [])].flatMap((c) => errorCodes(c, seen));
  return [...own, ...nested];
}

/**
 * Turns a failed `vibem-node join` into the address, the cause (refused, timeout, DNS, TLS / CA pin, token) and the
 * next step (task VM-2196) — fetch alone says only "fetch failed".
 */
export function describeJoinFailure(err: unknown, master: string): JoinFailure {
  const base = master.replace(/\/+$/, '');
  let host = base;
  try {
    const u = new URL(base);
    host = `${u.hostname}:${u.port || (u.protocol === 'https:' ? '443' : '80')}`;
  } catch {
    // An unparsable URL is named as given.
  }
  // -k: reachability only; the internal CA is not in the machine's trust store (the join pins it itself).
  const health = `curl -sS${/^https:/i.test(base) ? 'k' : ''} ${base}${API_PREFIX}/health`;
  const address =
    `if ${base} is not an address this machine can use, set VIBEM_PUBLIC_HOSTS (or VIBEM_RUN_MASTER_URL) on the ` +
    'master to one it can, restart the master and copy a new join line';
  if (err instanceof JoinError) {
    if (err.code === 'ca_mismatch' || err.code === 'no_ca') {
      return {
        cause: 'ca_pin',
        what: `${base}: ${err.code}: ${err.message}`,
        next:
          'check the CA pin: copy VIBEM_JOIN_CA_SHA256 (the fingerprint) from the join line of Nodes › Add node again, ' +
          `whole; ${address}`,
      };
    }
    if (err.status === 401) {
      return {
        cause: 'token',
        what: `${base} refused the join token: ${err.code}: ${err.message}`,
        next: 'a join token works once and expires: create a new one with Nodes › Add node › Manual and use its line',
      };
    }
    return {
      cause: 'master',
      what: `${base} answered ${err.status || 'an error'}: ${err.code}: ${err.message}`,
      next: `check the address is your VibeMachine master (${health} answers {"status":"ok"…})`,
    };
  }
  if (err instanceof AnswerLostError) {
    return {
      cause: 'reset',
      what: `the connection to ${host} broke off in the middle of the master's answer (${base})`,
      next: `the master may have restarted, or the network (Wi-Fi, VPN) dropped: wait until ${health} answers`,
    };
  }
  const codes = errorCodes(err);
  const message = (err as Error | undefined)?.message ?? String(err);
  const has = (...want: string[]) => codes.some((c) => want.includes(c));
  if (has('ECONNREFUSED')) {
    return {
      cause: 'refused',
      what: `${host} refused the connection (${base})`,
      next:
        'nothing listens there: check the master runs, the port is the master’s (default 3100) and no firewall ' +
        `rejects it — ${health} must answer on this machine; ${address}`,
    };
  }
  if (has('ENOTFOUND', 'EAI_AGAIN', 'EAI_NONAME', 'EAI_FAIL')) {
    return {
      cause: 'dns',
      what: `the name in ${base} does not resolve on this machine`,
      next: `use the master’s IP address or a name this machine’s DNS knows; ${address}`,
    };
  }
  if (has('EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL')) {
    return {
      cause: 'unreachable',
      what: `no route from this machine to ${host} (${base})`,
      next: `check the machine is on the master’s network (LAN, VPN) — ${health} must answer; ${address}`,
    };
  }
  if (
    has('ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'ABORT_ERR') ||
    /timed out/i.test(message)
  ) {
    return {
      cause: 'timeout',
      what: `${host} did not answer in time (${base})`,
      next:
        'check this machine reaches the master (routing, firewall, VPN; the address may be on another network or ' +
        `behind NAT) — ${health} must answer; ${address}`,
    };
  }
  if (codes.some((c) => TLS_CODE.test(c)) || /\b(TLS|SSL|certificate)\b/i.test(message)) {
    return {
      cause: 'tls',
      what: `the TLS handshake with ${base} failed: ${
        /wrong version number/i.test(message)
          ? 'the server there speaks plain http, not TLS'
          : (message.split('\n')[0]?.trim() ?? message)
      }`,
      next:
        'use the join line’s URL as printed: https:// with its VIBEM_JOIN_CA_SHA256 (the CA pin, fingerprint) for a ' +
        `master with internal TLS, http:// for one without; ${address}`,
    };
  }
  if (has('ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED')) {
    return {
      cause: 'reset',
      what: `${host} closed the connection (${base})`,
      next:
        'something other than the master may answer there (a proxy, or http:// to an https master): check the ' +
        `URL and ${health}; ${address}`,
    };
  }
  return {
    cause: 'unreachable',
    what: `${base}: ${message}${codes.length ? ` (${codes.join(', ')})` : ''}`,
    next: `check this machine reaches the master — ${health} must answer; ${address}`,
  };
}

/** The lines `vibem-node join` prints for a failure: the first keeps the `join failed: <code>` of older nodes. */
export function joinFailureText(err: unknown, master: string): string {
  const f = describeJoinFailure(err, master);
  const head = err instanceof JoinError ? `${err.code}: ${err.message}` : `${f.cause}: ${f.what}`;
  return [
    `vibem-node: join failed: ${head}`,
    ...(err instanceof JoinError ? [`  master: ${master.replace(/\/+$/, '')}`] : []),
    `  next: ${f.next}`,
    // Nothing reached the master's join (network, TLS, CA pin): the single-use token still works.
    ...(f.cause === 'token' || f.cause === 'master'
      ? []
      : err instanceof AnswerLostError && err.joining
        ? [
            '  the join token is probably used up and the node listed on the master already: create a new token with ' +
              'Nodes › Add node › Manual and join again under the same name (it stays the same node)',
          ]
        : ['  the join token is not used up: run the join again once this is fixed']),
  ].join('\n');
}

/** The node channel URL for a master base URL (`http` → `ws`, `https` → `wss`). */
export function nodeChannelUrl(master: string): string {
  const url = new URL(`${master.replace(/\/+$/, '')}${API_PREFIX}/nodes/ws`);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}
