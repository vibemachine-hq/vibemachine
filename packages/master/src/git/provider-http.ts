/**
 * Shared HTTP plumbing of the REST git providers (GitHub, GitLab; task VM-16): one JSON request with a timeout, no
 * redirects (a token must never follow one to another host), errors mapped to {@link GitProviderError} without the
 * token or request bodies in the message.
 */
import { maskUrlSecrets } from '../server-environment.js';
import { createHash } from 'node:crypto';
import { fetchFailure, maybeReceived, type FetchLike } from './fetch.js';
import { GitProviderError } from './provider.js';

export interface JsonRequest {
  /** Provider label in error messages (`GitHub`, `GitLab`). */
  label: string;
  fetch: FetchLike;
  timeoutMs: number;
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
  /** Statuses returned to the caller instead of thrown. */
  allow?: number[];
  /** Path for error messages (query stripped). */
  where: string;
}

export interface JsonResponse<T> {
  status: number;
  body: T | undefined;
  headers: Headers;
}

export async function jsonRequest<T>(req: JsonRequest): Promise<JsonResponse<T>> {
  const headers: Record<string, string> = { accept: 'application/json', ...req.headers };
  if (req.body !== undefined) headers['content-type'] = 'application/json';
  const where = `${req.method} ${stripQuery(req.where)}`;
  /** Whether the request changes something: then a failure may leave the change made (VM-3164). */
  const changes = req.method !== 'GET' && req.method !== 'HEAD';
  const unreachable = (err: unknown, maybeDone: boolean, status?: number) =>
    new GitProviderError(
      'unavailable',
      `${req.label} unreachable (${where}: ${fetchFailure(err, req.timeoutMs)})`,
      status,
      changes && maybeDone ? 'unknown' : undefined,
    );
  let res: Response;
  try {
    res = await req.fetch(req.url, {
      method: req.method,
      headers,
      body: req.body === undefined ? undefined : JSON.stringify(req.body),
      signal: AbortSignal.timeout(req.timeoutMs),
      redirect: 'error',
    });
  } catch (err) {
    throw unreachable(err, maybeReceived(err));
  }
  let text: string;
  try {
    text = await res.text();
  } catch (err) {
    // The answer broke off: its status still says whether the request was refused.
    throw unreachable(err, res.ok || res.status >= 500, res.status);
  }
  let body: T | undefined;
  if (text) {
    try {
      body = JSON.parse(text) as T;
    } catch {
      body = undefined;
    }
  }
  if (res.ok || req.allow?.includes(res.status)) return { status: res.status, body, headers: res.headers };
  const detail = serverMessage(body);
  const { label } = req;
  if (res.status === 401 || res.status === 403) {
    throw new GitProviderError('unauthorized', `${label} refused ${where} (${res.status})${detail}`, res.status);
  }
  if (res.status === 404) throw new GitProviderError('not_found', `${label}: ${where} not found${detail}`, 404);
  if (res.status === 409) throw new GitProviderError('exists', `${label}: ${where} conflict${detail}`, 409);
  if (res.status === 400 || res.status === 422) {
    throw new GitProviderError('invalid', `${label} rejected ${where} (${res.status})${detail}`, res.status);
  }
  throw new GitProviderError(
    'unavailable',
    `${label} error on ${where} (${res.status})${detail}`,
    res.status,
    changes && res.status >= 500 ? 'unknown' : undefined,
  );
}

/**
 * Short server message for errors: `{message}` (GitHub, Gitea, GitLab), Bitbucket's `{error: {message}}` or GitLab's `{error}`/`{message: {field:
 * [..]}}`; capped, never echoes request bodies.
 */
export function serverMessage(body: unknown): string {
  if (!body || typeof body !== 'object') return '';
  const b = body as { message?: unknown; error?: unknown; errors?: unknown };
  let msg = '';
  if (typeof b.message === 'string') msg = b.message;
  else if (Array.isArray(b.message)) msg = b.message.map(String).join('; ');
  else if (b.message && typeof b.message === 'object') {
    msg = Object.entries(b.message as Record<string, unknown>)
      .map(([k, v]) => `${k} ${Array.isArray(v) ? v.join(', ') : String(v)}`)
      .join('; ');
  } else if (typeof b.error === 'string') msg = b.error;
  // Bitbucket: {type: "error", error: {message, detail}}.
  else if (b.error && typeof b.error === 'object' && typeof (b.error as { message?: unknown }).message === 'string') {
    msg = (b.error as { message: string }).message;
  }
  if (Array.isArray(b.errors)) {
    const extra = b.errors
      .map((e) => (typeof e === 'string' ? e : e && typeof e === 'object' && 'message' in e ? String(e.message) : ''))
      .filter(Boolean)
      .join('; ');
    if (extra) msg = msg ? `${msg} (${extra})` : extra;
  }
  return msg ? `: ${msg.slice(0, 200)}` : '';
}

export function enc(s: string): string {
  return encodeURIComponent(s);
}

/** A repo-relative path for a URL path (each segment encoded, `/` kept). */
export function encPath(path: string): string {
  return path.split('/').map(enc).join('/');
}

export function stripQuery(path: string): string {
  return path.split('?')[0] ?? path;
}

/** Git's blob id of a file's content (`sha1("blob <len>\0" + data)`): compares files without downloading them. */
export function blobSha(content: string): string {
  const data = Buffer.from(content, 'utf8');
  return createHash('sha1')
    .update(Buffer.concat([Buffer.from(`blob ${data.length}\0`), data]))
    .digest('hex');
}

/** A base URL check shared by the providers: http(s), no credentials, no trailing slash. */
export function providerBaseUrl(label: string, url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new GitProviderError('invalid', `invalid ${label} URL "${maskUrlSecrets(url)}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new GitProviderError('invalid', `${label} URL must be http(s)`);
  }
  if (parsed.username || parsed.password) {
    throw new GitProviderError('invalid', `${label} URL must not contain credentials (the token lives in the vault)`);
  }
  return parsed;
}

export const DEFAULT_AUTHOR = { name: 'VibeMachine', email: 'vibemachine@vibemachine.invalid' };

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The temporary branch a provider whose pull/merge requests merge branches only puts at a given commit to merge it
 * (VM-1438, `MergeBranchInput.sha` on GitLab and Bitbucket); removed again after the merge.
 */
export const mergeBranchAt = (sha: string) => `vibem-merge-${sha.slice(0, 12)}`;

/**
 * The refusal of `mergeBranch` when `sha` is not a commit of `head` (VM-1788): the commit must be `head`'s tip or an
 * ancestor of it, so a per-task merge on review lands only work of the run's own branch, the branch its secret scan
 * and untrusted hold looked at.
 */
export const notOnHead = (sha: string, head: string, repo: string) =>
  `commit ${sha} is not on branch ${head} of ${repo}: only a commit of the branch is merged`;

/**
 * Deletes a merged `head`. The first branch pushed to an empty repo becomes the host's default branch, which no host
 * deletes: `base` takes its place first (VM-3177). False = `head` was gone already.
 */
export async function deleteMergedHead(
  head: string,
  base: string,
  host: {
    defaultBranch: () => Promise<string | null | undefined>;
    setDefaultBranch: (branch: string) => Promise<unknown>;
    remove: () => Promise<boolean>;
  },
): Promise<boolean> {
  if ((await host.defaultBranch()) === head) await host.setDefaultBranch(base);
  return host.remove();
}

/** Runs the branch cleanup of a merge that succeeded: a failure is the result's `cleanup` warning, never thrown. */
export async function mergeCleanup(remove: (() => Promise<unknown>) | false): Promise<{ cleanup?: string }> {
  if (!remove) return {};
  try {
    await remove();
    return {};
  } catch (err) {
    return { cleanup: err instanceof Error ? err.message : String(err) };
  }
}
