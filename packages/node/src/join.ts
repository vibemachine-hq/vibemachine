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
  init: { method?: string; body?: string; ca?: string; timeoutMs?: number } = {},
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
      },
    );
    req.on('timeout', () => req.destroy(new Error(`${url}: timed out`)));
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
          res.on('end', () => reject(new Error(`HTTP ${status}: ${body.split('\n')[0]?.trim() ?? ''}`)));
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
    throw new JoinError(0, 'ca_mismatch', `the master's certificate is not from the pinned CA: ${err.message}`);
  });
  return pem;
}

/** `POST /nodes/join`: trades the join token for the node and its node token (SPEC §3.3). */
export async function joinMaster(opts: JoinOptions & { ca?: string }): Promise<NodeJoined> {
  if (opts.ca) {
    const res = await masterHttps(`${opts.master.replace(/\/+$/, '')}${API_PREFIX}/nodes/join`, {
      method: 'POST',
      ca: opts.ca,
      body: JSON.stringify({ token: opts.joinToken, name: opts.name, hello: opts.hello }),
    });
    const body = JSON.parse(res.body || '{}') as NodeJoined & { error?: { code?: string; message?: string } };
    if (res.status < 200 || res.status >= 300) {
      throw new JoinError(
        res.status,
        body.error?.code ?? 'error',
        body.error?.message ?? `join failed (${res.status})`,
      );
    }
    return body;
  }
  const doFetch = opts.fetch ?? fetch;
  const res = await doFetch(`${opts.master.replace(/\/+$/, '')}${API_PREFIX}/nodes/join`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'vibem-node' },
    body: JSON.stringify({ token: opts.joinToken, name: opts.name, hello: opts.hello }),
  });
  const body = (await res.json().catch(() => ({}))) as NodeJoined & { error?: { code?: string; message?: string } };
  if (!res.ok) {
    throw new JoinError(res.status, body.error?.code ?? 'error', body.error?.message ?? `join failed (${res.status})`);
  }
  return body;
}

/** The node channel URL for a master base URL (`http` → `ws`, `https` → `wss`). */
export function nodeChannelUrl(master: string): string {
  const url = new URL(`${master.replace(/\/+$/, '')}${API_PREFIX}/nodes/ws`);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}
