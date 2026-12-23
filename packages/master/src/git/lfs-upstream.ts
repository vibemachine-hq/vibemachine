/**
 * The Git LFS server of a repo, as the master's git proxy uses it (task VM-2888): the batch API and the basic transfers
 * with the master's credential for the repo. SSH remotes name their LFS server and a short-lived credential through
 * `git-lfs-authenticate` over the SSH bridge. What the server answers (transfer addresses, headers, tokens) stays on
 * the master: some servers put the caller's own credential in it (Gitea returns the request's `Authorization`).
 *
 * Transfer addresses may name another host (object storage). They come from the server, so they never lead the master
 * to itself or to a link-local address (cloud metadata), unless that is the repo's own host.
 */
import { createHash } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns';
import { request as httpRequest, type ClientRequest, type IncomingMessage, type OutgoingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import type { Readable } from 'node:stream';
import type { ResolvedUpstream } from './read-proxy.js';
import { sshTarget, type SshUpstream } from './ssh-bridge.js';

export interface LfsPointer {
  /** SHA-256 of the contents. */
  oid: string;
  size: number;
}
export type LfsOperation = 'download' | 'upload';

/** git-lfs never takes a file of this size or more for a pointer. */
const POINTER_MAX_BYTES = 1024;
const POINTER =
  /^version https:\/\/(?:git-lfs|hawser)\.github\.com\/spec\/v1\r?\n(?:ext-\d+-[^\n]*\n)*oid sha256:([0-9a-f]{64})\r?\nsize (\d+)\s*$/;

/** The LFS pointer a blob consists of, or undefined for any other file (also one that merely contains a pointer). */
export function lfsPointer(data: Buffer): LfsPointer | undefined {
  if (data.length >= POINTER_MAX_BYTES) return undefined;
  const m = POINTER.exec(data.toString('latin1'));
  return m ? { oid: m[1]!, size: Number(m[2]) } : undefined;
}

export const LFS_MEDIA_TYPE = 'application/vnd.git-lfs+json';
/** Objects per batch request to the upstream (GitHub takes 100). */
const BATCH_OBJECTS = 100;
const ANSWER_MAX_BYTES = 16 << 20;
const TIMEOUT_MS = 120_000;
const MAX_REDIRECTS = 3;

/** The upstream refused or failed; `status` is what the client may be told. */
export class LfsError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The repo's server has no LFS API at all. */
    readonly unsupported = false,
  ) {
    super(message);
  }
}

interface Action {
  href: string;
  header?: Record<string, string>;
}
export interface LfsBatchObject extends LfsPointer {
  actions?: { download?: Action; upload?: Action; verify?: Action };
  error?: { code: number; message: string };
}

interface Endpoint {
  url: string;
  headers: Record<string, string>;
  /** The host of the repo's remote: always allowed. */
  host: string;
}

const LOCAL = new BlockList();
for (const [net, bits, family] of [
  ['0.0.0.0', 8, 'ipv4'],
  ['127.0.0.0', 8, 'ipv4'],
  ['169.254.0.0', 16, 'ipv4'],
  ['::', 128, 'ipv6'],
  ['::1', 128, 'ipv6'],
  ['fe80::', 10, 'ipv6'],
] as const)
  LOCAL.addSubnet(net, bits, family);

/** Whether an address is the master itself or link-local (IPv4 in IPv6 included). */
export function isLocalAddress(address: string): boolean {
  const family = isIP(address);
  return family !== 0 && LOCAL.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

/** `lookup` that refuses local addresses at connect time, so a name cannot change its address after a check. */
const guardedLookup: LookupFunction = (hostname, options, callback) =>
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, '', 0);
    if (!addresses.length || addresses.some((a) => isLocalAddress(a.address)))
      return callback(new Error(`the LFS transfer address ${hostname} is local to the master`), '', 0);
    if (options.all) return (callback as (e: null, a: typeof addresses) => void)(null, addresses);
    callback(null, addresses[0]!.address, addresses[0]!.family);
  });

const plainHost = (hostname: string) => hostname.replace(/^\[|\]$/g, '').toLowerCase();

export class LfsUpstream {
  private readonly authenticated = new Map<string, { endpoint: Endpoint; until: number }>();

  constructor(
    /** Runs a command on an SSH remote (`SshBridge.run`); absent = SSH remotes have no LFS. */
    private readonly ssh?: (up: SshUpstream, command: string) => Promise<{ code: number | null; out: string }>,
    private readonly now: () => number = Date.now,
  ) {}

  /** What the repo's server says about `objects`, in batches; throws {@link LfsError}. */
  async batch(
    up: ResolvedUpstream,
    operation: LfsOperation,
    objects: readonly LfsPointer[],
    ref?: { name: string },
  ): Promise<LfsBatchObject[]> {
    const endpoint = await this.endpoint(up, operation);
    const out: LfsBatchObject[] = [];
    for (let i = 0; i < objects.length; i += BATCH_OBJECTS) {
      const body = Buffer.from(
        JSON.stringify({
          operation,
          transfers: ['basic'],
          ...(ref ? { ref } : {}),
          objects: objects.slice(i, i + BATCH_OBJECTS).map(({ oid, size }) => ({ oid, size })),
          hash_algo: 'sha256',
        }),
      );
      const { req, answer } = this.open('POST', `${endpoint.url}/objects/batch`, endpoint, {
        ...endpoint.headers,
        accept: LFS_MEDIA_TYPE,
        'content-type': LFS_MEDIA_TYPE,
        'content-length': body.length,
      });
      req.end(body);
      const res = await answer;
      const text = await readText(res);
      const status = res.statusCode ?? 502;
      if (status !== 200) throw refusal(status, text, operation);
      let parsed: { transfer?: string; objects?: LfsBatchObject[] };
      try {
        parsed = JSON.parse(text) as typeof parsed;
      } catch {
        // A web page instead of the API.
        throw new LfsError(404, "the repo's server takes no Git LFS files", true);
      }
      if (!Array.isArray(parsed?.objects)) throw new LfsError(502, "the repo's LFS server sent no valid answer");
      if (parsed.transfer && parsed.transfer !== 'basic')
        throw new LfsError(502, `the repo's LFS server wants the transfer ${parsed.transfer.slice(0, 40)}`);
      out.push(...parsed.objects);
    }
    return out;
  }

  /** The pointers whose contents the repo's server lacks. */
  async missing(up: ResolvedUpstream, pointers: readonly LfsPointer[]): Promise<Set<string>> {
    const wanted = new Map(pointers.filter((p) => p.size > 0).map((p) => [p.oid, p]));
    if (!wanted.size) return new Set();
    const lacking = new Set(wanted.keys());
    for (const o of await this.batch(up, 'download', [...wanted.values()]))
      if (!o.error && o.actions?.download) lacking.delete(o.oid);
    return lacking;
  }

  /** Starts a download; `range` resumes one. The answer may carry any status. */
  async download(up: ResolvedUpstream, object: LfsPointer, range?: string): Promise<IncomingMessage> {
    const action = (await this.object(up, 'download', object)).actions?.download;
    if (!action) throw new LfsError(404, "the repo's LFS server lacks this file");
    const endpoint = await this.endpoint(up, 'download');
    let href = action.href;
    let headers: OutgoingHttpHeaders = { ...this.headersFor(action, endpoint), ...(range ? { range } : {}) };
    for (let hop = 0; ; hop++) {
      const { req, answer } = this.open('GET', href, endpoint, headers);
      req.end();
      const res = await answer;
      const location = res.headers.location;
      if (![301, 302, 303, 307, 308].includes(res.statusCode ?? 0) || !location) return res;
      res.resume();
      if (hop >= MAX_REDIRECTS) throw new LfsError(502, "the repo's LFS server redirects too often");
      const next = new URL(location, href);
      // Object storage: the server's credential is not for it.
      if (next.origin !== new URL(href).origin) headers = range ? { range } : {};
      href = next.href;
    }
  }

  /** Uploads `body` (exactly `size` bytes); false when the server had the file already (the body is not read). */
  async upload(
    up: ResolvedUpstream,
    object: LfsPointer,
    body: Readable,
    onBytes?: (n: number) => void,
  ): Promise<boolean> {
    const actions = (await this.object(up, 'upload', object)).actions;
    if (!actions?.upload) return false;
    const endpoint = await this.endpoint(up, 'upload');
    const { req, answer } = this.open('PUT', actions.upload.href, endpoint, {
      'content-type': 'application/octet-stream',
      ...this.headersFor(actions.upload, endpoint),
      'content-length': object.size,
    });
    const onError = (err: Error) => req.destroy(err);
    const onClose = () => {
      if (!body.readableEnded) req.destroy(new Error('the client went away'));
    };
    const onData = (chunk: Buffer) => onBytes?.(chunk.length);
    body.on('error', onError);
    body.on('close', onClose);
    body.on('data', onData);
    body.pipe(req);
    try {
      const res = await answer;
      const text = await readText(res);
      const status = res.statusCode ?? 502;
      if (status < 200 || status > 299) throw refusal(status, text, 'upload');
    } finally {
      body.off('error', onError);
      body.off('close', onClose);
      body.off('data', onData);
      body.unpipe(req);
    }
    if (actions.verify) {
      const data = Buffer.from(JSON.stringify({ oid: object.oid, size: object.size }));
      const verify = this.open('POST', actions.verify.href, endpoint, {
        accept: LFS_MEDIA_TYPE,
        'content-type': LFS_MEDIA_TYPE,
        ...this.headersFor(actions.verify, endpoint),
        'content-length': data.length,
      });
      verify.req.end(data);
      const res = await verify.answer;
      const text = await readText(res);
      const status = res.statusCode ?? 502;
      if (status < 200 || status > 299) throw refusal(status, text, 'upload');
    }
    return true;
  }

  private async object(up: ResolvedUpstream, operation: LfsOperation, object: LfsPointer): Promise<LfsBatchObject> {
    const found = (await this.batch(up, operation, [object])).find((o) => o.oid === object.oid);
    if (!found) throw new LfsError(502, "the repo's LFS server did not answer for this file");
    if (found.error) {
      const { code, message } = found.error;
      throw new LfsError(code >= 400 && code < 600 && code !== 401 ? code : 502, String(message).slice(0, 500));
    }
    return found;
  }

  /** An action's headers; the repo's credential too where the server left it out and the address is its own. */
  private headersFor(action: Action, endpoint: Endpoint): OutgoingHttpHeaders {
    const headers: OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(action.header ?? {}))
      if (!/^(host|content-length|transfer-encoding|connection)$/i.test(k)) headers[k.toLowerCase()] = String(v);
    const own = URL.canParse(action.href) && new URL(action.href).origin === new URL(endpoint.url).origin;
    return { ...(own ? endpoint.headers : {}), ...headers };
  }

  private async endpoint(up: ResolvedUpstream, operation: LfsOperation): Promise<Endpoint> {
    if (!up.ssh) {
      const url = up.url.trim().replace(/\/+$/, '');
      return {
        url: `${url.endsWith('.git') ? url : `${url}.git`}/info/lfs`,
        headers: up.authorization ? { authorization: up.authorization } : {},
        host: plainHost(new URL(url).hostname),
      };
    }
    const target = sshTarget(up.ssh.remote);
    const none = () => new LfsError(404, "the repo's SSH server takes no Git LFS files", true);
    if (!target || !this.ssh) throw none();
    const key = createHash('sha256').update(`${operation}\0${up.ssh.remote}\0${up.ssh.key}`).digest('hex');
    for (const [k, v] of this.authenticated) if (v.until <= this.now()) this.authenticated.delete(k);
    const known = this.authenticated.get(key);
    if (known) return known.endpoint;
    const quoted = `'${target.path.replace(/'/g, `'\\''`)}'`;
    const { code, out } = await this.ssh(up.ssh, `git-lfs-authenticate ${quoted} ${operation}`);
    let answer: { href?: unknown; header?: Record<string, unknown>; expires_in?: unknown } | undefined;
    try {
      answer = code === 0 ? (JSON.parse(out) as typeof answer) : undefined;
    } catch {
      answer = undefined;
    }
    // ssh itself exits 255: the server was not reached or refused the key, which says nothing about LFS.
    if (code === 255 || code === null) throw new LfsError(502, "the repo's SSH server could not be asked for Git LFS");
    if (typeof answer?.href !== 'string' || !/^https?:\/\//i.test(answer.href)) throw none();
    const endpoint: Endpoint = {
      url: answer.href.replace(/\/+$/, ''),
      headers: Object.fromEntries(Object.entries(answer.header ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)])),
      host: plainHost(target.host),
    };
    const seconds = Number(answer.expires_in);
    const ttl = seconds > 0 ? Math.min(seconds - 30, 300) : 60;
    if (ttl > 0) this.authenticated.set(key, { endpoint, until: this.now() + ttl * 1000 });
    return endpoint;
  }

  private open(
    method: string,
    href: string,
    endpoint: Endpoint,
    headers: OutgoingHttpHeaders,
  ): { req: ClientRequest; answer: Promise<IncomingMessage> } {
    const url = URL.canParse(href) ? new URL(href) : undefined;
    if (url?.protocol !== 'http:' && url?.protocol !== 'https:')
      throw new LfsError(502, "the repo's LFS server named no valid transfer address");
    const host = plainHost(url.hostname);
    const own = host === endpoint.host;
    if (!own && isLocalAddress(host))
      throw new LfsError(502, `the LFS transfer address ${host} is local to the master`);
    const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
      method,
      headers: { 'user-agent': 'git-lfs/vibem-proxy', ...headers },
      timeout: TIMEOUT_MS,
      ...(own ? {} : { lookup: guardedLookup }),
    });
    req.on('timeout', () => req.destroy(new Error('the LFS server timed out')));
    const answer = new Promise<IncomingMessage>((resolve, reject) => {
      req.once('response', resolve);
      // Stays on: an error after the answer started ends the answer's own stream.
      req.on('error', (err) => reject(new LfsError(502, `the repo's LFS server failed: ${err.message}`)));
    });
    answer.catch(() => undefined);
    return { req, answer };
  }
}

/** The client is never asked for other credentials (401), and hears the server's own words where it has some. */
function refusal(status: number, text: string, operation: LfsOperation): LfsError {
  if (status === 404 || status === 405 || status === 501)
    return new LfsError(404, "the repo's server takes no Git LFS files", true);
  let message = '';
  try {
    message = String((JSON.parse(text) as { message?: unknown }).message ?? '').slice(0, 500);
  } catch {
    // no JSON: the status says it
  }
  if (status === 401 || status === 403)
    return new LfsError(
      403,
      `the repo's LFS server refuses the ${operation} with VibeMachine's credential${message ? `: ${message}` : ''}`,
    );
  return new LfsError(
    status >= 400 && status < 600 ? status : 502,
    `the repo's LFS server answered HTTP ${status}${message ? `: ${message}` : ''}`,
  );
}

async function readText(res: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of res as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > ANSWER_MAX_BYTES) throw new Error('its answer is too long');
      parts.push(chunk);
    }
  } catch (err) {
    throw new LfsError(502, `the repo's LFS server failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return Buffer.concat(parts).toString('utf8');
}
