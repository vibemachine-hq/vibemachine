/**
 * Recorded HTTP fixtures for integration adapters (SPEC §17.44.9 item 1, task VM-822): a `FetchLike` that records
 * real exchanges (against a self-hosted service from `scripts/it-services.mjs`, or a live test account) and one that
 * replays them in the normal gate, without a network.
 *
 * Scrubbing happens **at record time**, before anything is written: every credential value becomes a placeholder
 * (`{{secret:token}}`, in plain, URL-encoded and base64/Basic form), the service's base URL becomes `{{base}}`, e-mail
 * addresses become `user@example.invalid`, IPv4 addresses other than loopback become `192.0.2.1`, every known token
 * pattern is redacted (the shared `Redactor`), and only an allowlist of response headers is kept (no cookies, no
 * authorization, no request ids). The file is then checked again: a credential value still in it fails the
 * recording. Fixtures live in `fixtures/` directories, which the gate's secret scan covers.
 *
 * Replay scrubs each request the same way and answers with the first unused exchange of the same method, URL and
 * body; `done()` fails when an exchange was never used, so a fixture cannot silently go stale.
 *
 * Mode: `VIBEM_FIXTURES_RECORD=1` records (and needs a real upstream), otherwise replay — see {@link fixtureFetch}.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { Redactor } from '@vibem/shared';
import type { FetchLike } from '../src/git/fetch.js';

export const FIXTURE_VERSION = 1;

export interface FixtureExchange {
  request: { method: string; url: string; body: string | null };
  response: { status: number; headers: Record<string, string>; body: string; body_base64?: boolean };
}

export interface FixtureFile {
  $comment: string;
  version: number;
  /** What it was recorded against, e.g. `registry:2` or `gitea/gitea:1.22` (never a host name). */
  source: string;
  exchanges: FixtureExchange[];
}

export interface ScrubOptions {
  /** Placeholder name → credential value, e.g. `{token: 'abc…'}` → `{{secret:token}}`. */
  secrets: Readonly<Record<string, string>>;
  /** The service's base URL (`http://vibem-test-registry-1a2b:5000`), written as `{{base}}`. */
  baseUrl?: string;
}

/** Response headers kept in a fixture; everything else (cookies, dates, request ids) is dropped. */
export const KEPT_HEADERS = new Set([
  'content-type',
  'location',
  'link',
  'www-authenticate',
  'docker-distribution-api-version',
  'docker-content-digest',
  'x-oauth-scopes',
  'x-accepted-oauth-scopes',
  'x-gitlab-meta',
  'x-total-count',
  'x-total',
]);

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const IPV4 = /\b(?!127\.0\.0\.1\b)(?:\d{1,3}\.){3}\d{1,3}\b/g;

/** Every form a credential value travels in, longest first (so a base64 form is replaced before its parts). */
function secretForms(opts: ScrubOptions): [string, string][] {
  const out: [string, string][] = [];
  for (const [name, value] of Object.entries(opts.secrets)) {
    if (!value || value.length < 4) continue;
    const ph = `{{secret:${name}}}`;
    out.push(
      [value, ph],
      [encodeURIComponent(value), ph],
      [Buffer.from(value).toString('base64'), `{{base64:${name}}}`],
    );
  }
  // `user:secret` Basic credentials: the base64 of the pair, whatever the user name.
  return out.sort((a, b) => b[0].length - a[0].length);
}

/** Scrubs one text as described in the module comment. Deterministic, so replayed requests match recorded ones. */
export function scrubText(text: string, opts: ScrubOptions): string {
  let out = text;
  if (opts.baseUrl) out = out.split(opts.baseUrl.replace(/\/$/, '')).join('{{base}}');
  for (const [value, ph] of secretForms(opts)) out = out.split(value).join(ph);
  out = out.replace(/(Basic\s+)[A-Za-z0-9+/=]{8,}/g, '$1{{basic}}');
  out = out.replace(EMAIL, 'user@example.invalid');
  out = out.replace(IPV4, '192.0.2.1');
  return new Redactor().redactString(out);
}

/** Credential values that survived scrubbing (they must not: the recording fails). */
export function leftoverSecrets(text: string, opts: ScrubOptions): string[] {
  return Object.entries(opts.secrets)
    .filter(([, v]) => v && v.length >= 4 && text.includes(v))
    .map(([k]) => k);
}

function headersOf(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    if (KEPT_HEADERS.has(key.toLowerCase())) out[key.toLowerCase()] = value;
  });
  return out;
}

function bodyText(body: RequestInit['body']): string | null {
  if (body == null) return null;
  if (typeof body === 'string') return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof Uint8Array || body instanceof ArrayBuffer)
    return Buffer.from(body as Uint8Array).toString('base64');
  return '[stream body]';
}

function isText(buf: Buffer, contentType: string): boolean {
  if (/json|text|xml|javascript|x-www-form-urlencoded/i.test(contentType)) return true;
  return !buf.includes(0) && Buffer.from(buf.toString('utf8')).equals(buf);
}

/** A recording fetch: passes every call to `upstream` and keeps the scrubbed exchange. */
export function recordingFetch(upstream: FetchLike, opts: ScrubOptions & { source: string }) {
  const exchanges: FixtureExchange[] = [];
  const fetch: FetchLike = async (url, init) => {
    const res = await upstream(url, init);
    const buf = Buffer.from(await res.arrayBuffer());
    const headers = headersOf(res);
    const text = isText(buf, headers['content-type'] ?? '');
    exchanges.push({
      request: {
        method: (init.method ?? 'GET').toUpperCase(),
        url: scrubText(url, opts),
        body: (() => {
          const b = bodyText(init.body);
          return b === null ? null : scrubText(b, opts);
        })(),
      },
      response: {
        status: res.status,
        headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, scrubText(v, opts)])),
        body: text ? scrubText(buf.toString('utf8'), opts) : buf.toString('base64'),
        ...(text ? {} : { body_base64: true }),
      },
    });
    // The caller gets the real answer (with the real values): only the stored copy is scrubbed.
    return new Response(res.status === 204 || res.status === 304 ? null : buf, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  };
  const file = (): FixtureFile => ({
    $comment: `Recorded HTTP exchanges (VM-822, packages/master/test/http-fixtures.ts); scrubbed at record time. Re-record with VIBEM_FIXTURES_RECORD=1.`,
    version: FIXTURE_VERSION,
    source: opts.source,
    exchanges,
  });
  const save = (path: string): void => {
    const json = `${JSON.stringify(file(), null, 2)}\n`;
    const left = leftoverSecrets(json, opts);
    if (left.length) throw new Error(`fixture ${path} still holds credential(s) ${left.join(', ')}; not written`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, json);
  };
  return { fetch, exchanges, file, save };
}

/** A replaying fetch over a recorded file; `opts` scrubs the requests exactly as the recording did. */
export function replayFetch(fixture: FixtureFile | string, opts: ScrubOptions) {
  const data: FixtureFile =
    typeof fixture === 'string' ? (JSON.parse(readFileSync(fixture, 'utf8')) as FixtureFile) : fixture;
  if (data.version !== FIXTURE_VERSION) throw new Error(`fixture version ${data.version}, expected ${FIXTURE_VERSION}`);
  const used = new Set<number>();
  const fetch: FetchLike = (url, init) => {
    const method = (init.method ?? 'GET').toUpperCase();
    const want = scrubText(url, opts);
    const b = bodyText(init.body);
    const body = b === null ? null : scrubText(b, opts);
    const i = data.exchanges.findIndex(
      (e, n) => !used.has(n) && e.request.method === method && e.request.url === want && e.request.body === body,
    );
    if (i < 0) return Promise.reject(new Error(`no recorded exchange for ${method} ${want}`));
    used.add(i);
    const { status, headers, body: resBody, body_base64 } = data.exchanges[i]!.response;
    const unscrub = (s: string) => (opts.baseUrl ? s.split('{{base}}').join(opts.baseUrl.replace(/\/$/, '')) : s);
    const payload = body_base64 ? Buffer.from(resBody, 'base64') : unscrub(resBody);
    return Promise.resolve(
      new Response(status === 204 || status === 304 ? null : payload, {
        status,
        headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, unscrub(v)])),
      }),
    );
  };
  const done = (): void => {
    const unused = data.exchanges.filter((_, n) => !used.has(n)).map((e) => `${e.request.method} ${e.request.url}`);
    if (unused.length) throw new Error(`recorded exchanges never requested: ${unused.join('; ')}`);
  };
  return { fetch, done };
}

/** Whether this test process records (`VIBEM_FIXTURES_RECORD=1`) instead of replaying. */
export function recording(): boolean {
  return process.env.VIBEM_FIXTURES_RECORD === '1';
}
