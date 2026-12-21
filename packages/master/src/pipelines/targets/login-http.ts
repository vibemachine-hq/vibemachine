/**
 * One HTTP(S) request of a pipeline dry-run login (VM-2192: Kubernetes' SelfSubjectAccessReview, Portainer's
 * environments) from the master. Never throws: the answer (status and the head of the body), or why there is none:
 * `unreachable` (no connection: the step may still reach it from a node) or `tls` (the certificate check failed).
 */
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';

export interface LoginRequest {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  /** PEM of the CA the server's certificate must chain to (else the system's). */
  ca?: string;
  /** Client certificate and key (PEM). */
  cert?: string;
  key?: string;
  /** `insecure-skip-tls-verify` of a kubeconfig. */
  insecure?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export type LoginAnswer = { status: number; body: string } | { kind: 'unreachable' | 'tls'; message: string };

export type LoginHttp = (url: string, req: LoginRequest) => Promise<LoginAnswer>;

const UNREACHABLE = [
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
];
const MAX_BODY = 64 * 1024;

export const loginHttp: LoginHttp = (url, req) =>
  new Promise((resolve) => {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      resolve({ kind: 'unreachable', message: `not a url: ${url}` });
      return;
    }
    const tls = u.protocol === 'https:';
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const headers: Record<string, string> = { ...req.headers };
    if (req.body !== undefined) headers['content-length'] = String(Buffer.byteLength(req.body));
    const options = {
      host,
      port: u.port ? Number(u.port) : tls ? 443 : 80,
      path: u.pathname + u.search,
      method: req.method ?? 'GET',
      headers,
      timeout: req.timeoutMs ?? 15_000,
      ...(req.signal ? { signal: req.signal } : {}),
    };
    const onAnswer = (res: IncomingMessage) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d: string) => {
        if (body.length < MAX_BODY) body += d;
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      res.on('error', (err) => resolve({ kind: 'unreachable', message: err.message }));
    };
    const r = tls
      ? httpsRequest(
          {
            ...options,
            ...(req.ca ? { ca: req.ca } : {}),
            ...(req.cert ? { cert: req.cert } : {}),
            ...(req.key ? { key: req.key } : {}),
            rejectUnauthorized: !req.insecure,
            servername: isIP(host) ? undefined : host,
          },
          onAnswer,
        )
      : httpRequest(options, onAnswer);
    r.on('timeout', () => r.destroy(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })));
    r.on('error', (err: NodeJS.ErrnoException) => {
      const unreachable = UNREACHABLE.includes(err.code ?? '') || err.name === 'AbortError';
      resolve({ kind: unreachable ? 'unreachable' : 'tls', message: err.message });
    });
    r.end(req.body);
  });

/** The `message` of a JSON error answer (Kubernetes Status, Portainer's `{message}`), else the body's head. */
export function answerMessage(body: string): string {
  try {
    const v = JSON.parse(body) as { message?: unknown; details?: unknown };
    if (typeof v.message === 'string' && v.message) return v.message;
  } catch {
    /* not JSON */
  }
  return body.trim().slice(0, 200) || 'no message';
}
