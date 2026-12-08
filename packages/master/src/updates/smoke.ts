/**
 * Smoke check after a master update (task VM-1132, follow-up of VM-1024; config `whats_new.smoke_check`, default off).
 * Once the master is up on a new build it loads what a user hits first: the pages `/`, `/inbox`, `/projects` and
 * `/settings` (the SPA entry, HTML), the scripts and styles that entry names (a page whose bundle is missing is blank),
 * `GET /api/v1/health` (and the web build id it reports) and `GET /api/v1/version` (the build the entry is about). The
 * result goes on the `master_updates` entry and is appended to the update's inbox item; a failure opens a `health`
 * item (`whats-new-smoke:<update id>`, one-shot: there is no recovery condition but the next update).
 *
 * Requests go through `SmokeFetch` (the app passes `app.inject`: no listening socket, TLS or proxy needed; tests a fake).
 */
import type { MasterBuildRef, MasterUpdate, MasterUpdateSmoke, MasterUpdateSmokeCheck } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { HealthItems } from '../inbox/health.js';
import { buildText, sameCommit } from './whats-new.js';

export interface SmokeResponse {
  status: number;
  contentType: string | null;
  body: string;
}

/** One GET of a path on this master (e.g. `/inbox`, `/api/v1/health`). */
export type SmokeFetch = (path: string) => Promise<SmokeResponse>;

export const SMOKE_PAGES = ['/', '/inbox', '/projects', '/settings'] as const;
/** Scripts and styles of the entry checked at most (a Vite build names one or two). */
const MAX_ASSETS = 6;
const TIMEOUT_MS = 15_000;
const ERROR_MAX = 300;

export const whatsNewSmokeKey = (updateId: string) => `whats-new-smoke:${updateId}`;

export interface SmokeCheckOptions {
  fetch: SmokeFetch;
  /** The build the update is to: `/version` must report it. */
  build: MasterBuildRef;
  /** API prefix (default `/api/v1`). */
  apiPrefix?: string;
  now?: () => number;
  timeoutMs?: number;
}

const clip = (s: string) => (s.length > ERROR_MAX ? `${s.slice(0, ERROR_MAX - 1)}…` : s);

/** The `src`/`href` of the entry's own scripts and stylesheets (same origin, absolute paths). */
export function entryAssets(html: string): string[] {
  const out = new Set<string>();
  const re = /<(script|link)\b[^>]*>/gi;
  for (const m of html.matchAll(re)) {
    const tag = m[0];
    if (m[1]!.toLowerCase() === 'link' && !/\brel=["']?(stylesheet|modulepreload)\b/i.test(tag)) continue;
    const url = /\b(?:src|href)=["']([^"']+)["']/i.exec(tag)?.[1];
    if (!url || !url.startsWith('/') || url.startsWith('//')) continue;
    out.add(url.split(/[?#]/)[0]!);
  }
  return [...out].slice(0, MAX_ASSETS);
}

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Runs the checks; never throws (a request that throws is a failed check). */
export async function smokeCheck(opts: SmokeCheckOptions): Promise<MasterUpdateSmoke> {
  const now = opts.now ?? Date.now;
  const api = opts.apiPrefix ?? '/api/v1';
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
  const checks: MasterUpdateSmokeCheck[] = [];

  const waited = timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)} s` : `${timeoutMs} ms`;
  const get = async (path: string): Promise<{ res: SmokeResponse | null; ms: number; error: string | null }> => {
    const start = now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const res = await Promise.race([
        opts.fetch(path),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`no answer within ${waited}`)), timeoutMs);
        }),
      ]);
      return { res, ms: Math.max(0, Math.round(now() - start)), error: null };
    } catch (err) {
      return {
        res: null,
        ms: Math.max(0, Math.round(now() - start)),
        error: clip(err instanceof Error ? err.message : String(err)),
      };
    } finally {
      clearTimeout(timer);
    }
  };
  const add = (name: string, path: string, r: { res: SmokeResponse | null; ms: number }, error: string | null) =>
    checks.push({ name, path, ok: error === null, status: r.res?.status ?? null, ms: r.ms, error });
  const statusError = (r: { res: SmokeResponse | null; error: string | null }) =>
    r.error ?? (r.res && (r.res.status < 200 || r.res.status >= 300) ? `HTTP ${r.res.status}` : null);

  // Pages: the SPA entry as HTML.
  let entry: string | null = null;
  for (const path of SMOKE_PAGES) {
    const r = await get(path);
    let error = statusError(r);
    if (!error && r.res) {
      if (!/text\/html/i.test(r.res.contentType ?? '')) error = `not HTML (${r.res.contentType ?? 'no content type'})`;
      else if (!/<script\b/i.test(r.res.body)) error = 'the page loads no script';
      else entry ??= r.res.body;
    }
    add(`page ${path}`, path, r, error);
  }
  // The entry's scripts and styles.
  const assets = entry ? entryAssets(entry) : [];
  if (entry && assets.length === 0) {
    checks.push({ name: 'assets', path: '/', ok: false, status: null, ms: 0, error: 'the entry names no script' });
  }
  for (const path of assets) {
    const r = await get(path);
    let error = statusError(r);
    if (!error && r.res && r.res.body.length === 0) error = 'empty file';
    add(`asset ${path}`, path, r, error);
  }
  // API health and the web build id.
  let webBuild: string | null = null;
  {
    const path = `${api}/health`;
    const r = await get(path);
    let error = statusError(r);
    const body = r.res && !error ? parseJson(r.res.body) : null;
    if (!error && r.res) {
      if (!body) error = 'not JSON';
      else if (body.status !== 'ok') error = `status ${JSON.stringify(body.status ?? null)}`;
    }
    add('api health', path, r, error);
    if (body && typeof body.web_build === 'string') webBuild = body.web_build;
    checks.push({
      name: 'web build',
      path,
      ok: webBuild !== null,
      status: r.res?.status ?? null,
      ms: 0,
      error: webBuild !== null ? null : r.res ? 'the UI has no build id (no build-id.json)' : 'no health answer',
    });
  }
  // API version = the build of the update.
  {
    const path = `${api}/version`;
    const r = await get(path);
    let error = statusError(r);
    if (!error && r.res) {
      const v = parseJson(r.res.body);
      if (!v) error = 'not JSON';
      else {
        const commit = typeof v.commit === 'string' ? v.commit : null;
        const same =
          v.version === opts.build.version &&
          (opts.build.commit ? sameCommit(commit, opts.build.commit) : commit === null);
        if (!same) {
          const got = buildText({ version: String(v.version), commit, built_at: null });
          error = `reports ${got}, expected ${buildText(opts.build)}`;
        }
      }
    }
    add('api version', path, r, error);
  }
  return {
    ok: checks.every((c) => c.ok),
    checks,
    web_build: webBuild,
    at: new Date(now()).toISOString(),
  };
}

/** `5/5 checks passed` or `2 of 9 checks failed: page /inbox (HTTP 500), …`. */
export function smokeSummary(s: MasterUpdateSmoke): string {
  const failed = s.checks.filter((c) => !c.ok);
  if (!failed.length) return `Smoke check passed: ${s.checks.length} of ${s.checks.length} checks.`;
  return (
    `Smoke check failed: ${failed.length} of ${s.checks.length} checks — ` +
    failed.map((c) => `${c.name} (${c.error ?? 'failed'})`).join(', ') +
    '.'
  );
}

/** The markdown appended to the update's inbox item. */
export function smokeText(s: MasterUpdateSmoke): string {
  const failed = s.checks.filter((c) => !c.ok).length;
  const head = failed
    ? `Smoke check failed: ${failed} of ${s.checks.length} checks`
    : `Smoke check passed: ${s.checks.length} of ${s.checks.length} checks`;
  const lines = ['', `**${head}** (${s.at})`];
  for (const c of s.checks) {
    const status = c.status === null ? '' : ` · ${c.status}`;
    lines.push(`- ${c.ok ? 'ok' : 'FAILED'} ${c.name}${status}${c.ok ? '' : `: ${c.error ?? 'failed'}`}`);
  }
  if (s.web_build) lines.push('', `Web build: ${s.web_build}`);
  return lines.join('\n');
}

export interface UpdateSmokeDeps {
  repos: Pick<Repositories, 'masterUpdates' | 'inbox'>;
  events?: Pick<EventBus, 'publish'> | undefined;
  fetch: SmokeFetch;
  apiPrefix?: string;
  now?: () => number;
  timeoutMs?: number;
}

/**
 * Runs the smoke check for an update entry, stores the result, appends it to the update's inbox item and opens a
 * `health` item when it failed. Returns the result.
 */
export async function runUpdateSmoke(deps: UpdateSmokeDeps, entry: MasterUpdate): Promise<MasterUpdateSmoke> {
  const smoke = await smokeCheck({
    fetch: deps.fetch,
    build: entry.to,
    ...(deps.apiPrefix ? { apiPrefix: deps.apiPrefix } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.timeoutMs ? { timeoutMs: deps.timeoutMs } : {}),
  });
  const { repos } = deps;
  repos.masterUpdates.setSmoke(entry.id, smoke);
  if (entry.inbox_id) {
    const item = repos.inbox.get(entry.inbox_id);
    if (item) repos.inbox.update(item.id, { context: `${item.context}\n${smokeText(smoke)}`.slice(0, 65_536) });
  }
  if (!smoke.ok) {
    new HealthItems({ repos, events: deps.events, ...(deps.now ? { now: deps.now } : {}) }).raise({
      key: whatsNewSmokeKey(entry.id),
      title: `Smoke check failed after the master update to ${buildText(entry.to)}`,
      context:
        `${smokeSummary(smoke)}\n${smokeText(smoke)}\n\n` +
        "Settings › Updates & backups › What's new shows the result. A page that fails here fails for every user: " +
        'check the master log, or roll back to the previous build.',
      urgency: 'urgent',
      oneShot: true,
    });
  }
  return smoke;
}
