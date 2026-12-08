// Smoke check after a master update (task VM-1132): key pages, their scripts, API health/version and the web build id
// through a fake fetch; the result on the update entry and its inbox item, a failure as a health item.
import type { MasterBuildRef } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import {
  entryAssets,
  runUpdateSmoke,
  smokeCheck,
  smokeSummary,
  whatsNewSmokeKey,
  type SmokeResponse,
} from './smoke.js';
import { WhatsNew } from './whats-new.js';

let db: MasterDatabase;
afterEach(() => db?.close());

const build: MasterBuildRef = { version: '0.4.1', commit: 'b2'.repeat(20), built_at: null };
const INDEX =
  '<!doctype html><html><head><script type="module" crossorigin src="/assets/index-abc.js"></script>' +
  '<link rel="stylesheet" crossorigin href="/assets/index-abc.css"><link rel="icon" href="/favicon.svg">' +
  '</head><body><div id="root"></div></body></html>';

/** A healthy master; `over` replaces answers by path (a function may throw). */
function fakeFetch(over: Record<string, SmokeResponse | (() => SmokeResponse)> = {}) {
  const asked: string[] = [];
  const html = (body: string): SmokeResponse => ({ status: 200, contentType: 'text/html; charset=utf-8', body });
  const json = (v: unknown): SmokeResponse => ({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(v),
  });
  const fetch = async (path: string): Promise<SmokeResponse> => {
    asked.push(path);
    const o = over[path];
    if (o) return typeof o === 'function' ? o() : o;
    if (path === '/api/v1/health') return json({ status: 'ok', role: 'master', uptime_s: 3, web_build: 'web-123' });
    if (path === '/api/v1/version') return json({ version: '0.4.1', commit: 'b2'.repeat(4), build: '0.4.1+b2b2b2b2' });
    if (path.startsWith('/assets/')) return { status: 200, contentType: 'text/javascript', body: 'export {}' };
    return html(INDEX);
  };
  return { fetch, asked };
}

describe('smoke check (VM-1132)', () => {
  it('passes on a healthy master: four pages, the entry scripts and styles, health, the web build and version', async () => {
    const f = fakeFetch();
    const s = await smokeCheck({ fetch: f.fetch, build, now: () => Date.parse('2026-12-08T00:00:00Z') });
    expect(s.ok).toBe(true);
    expect(s.web_build).toBe('web-123');
    expect(s.at).toBe('2026-12-08T00:00:00.000Z');
    expect(s.checks.map((c) => c.name)).toEqual([
      'page /',
      'page /inbox',
      'page /projects',
      'page /settings',
      'asset /assets/index-abc.js',
      'asset /assets/index-abc.css',
      'api health',
      'web build',
      'api version',
    ]);
    expect(f.asked).not.toContain('/favicon.svg');
    expect(smokeSummary(s)).toBe('Smoke check passed: 9 of 9 checks.');
  });

  it('fails a page that errors, is not HTML or throws, a missing asset, a wrong version and a missing build id', async () => {
    const f = fakeFetch({
      '/inbox': { status: 500, contentType: 'application/json', body: '{}' },
      '/projects': { status: 200, contentType: 'application/json', body: '{}' },
      '/settings': () => {
        throw new Error('socket hang up');
      },
      '/assets/index-abc.css': { status: 404, contentType: 'application/json', body: '{}' },
      '/api/v1/health': { status: 200, contentType: 'application/json', body: '{"status":"ok","web_build":null}' },
      '/api/v1/version': {
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ version: '0.4.0', commit: 'a1'.repeat(20) }),
      },
    });
    const s = await smokeCheck({ fetch: f.fetch, build });
    expect(s.ok).toBe(false);
    const byName = Object.fromEntries(s.checks.map((c) => [c.name, c]));
    expect(byName['page /']).toMatchObject({ ok: true, status: 200, error: null });
    expect(byName['page /inbox']).toMatchObject({ ok: false, status: 500, error: 'HTTP 500' });
    expect(byName['page /projects']).toMatchObject({ ok: false, error: 'not HTML (application/json)' });
    expect(byName['page /settings']).toMatchObject({ ok: false, status: null, error: 'socket hang up' });
    expect(byName['asset /assets/index-abc.js']?.ok).toBe(true);
    expect(byName['asset /assets/index-abc.css']).toMatchObject({ ok: false, error: 'HTTP 404' });
    expect(byName['api health']?.ok).toBe(true);
    expect(byName['web build']).toMatchObject({ ok: false, error: 'the UI has no build id (no build-id.json)' });
    expect(byName['api version']).toMatchObject({
      ok: false,
      error: 'reports 0.4.0 (a1a1a1a1), expected 0.4.1 (b2b2b2b2)',
    });
    expect(smokeSummary(s)).toMatch(/^Smoke check failed: 6 of 9 checks — page \/inbox \(HTTP 500\), /);
  });

  it('times out a request that never answers and fails a master without a UI', async () => {
    const hang = fakeFetch();
    const s = await smokeCheck({
      fetch: (p) => (p === '/api/v1/health' ? new Promise(() => {}) : hang.fetch(p)),
      build,
      timeoutMs: 20,
    });
    expect(s.checks.find((c) => c.name === 'api health')).toMatchObject({ ok: false, error: 'no answer within 20 ms' });
    expect(s.checks.find((c) => c.name === 'web build')).toMatchObject({ ok: false, error: 'no health answer' });

    const noUi = fakeFetch({ '/': { status: 404, contentType: 'application/json', body: '{}' } });
    const all404 = await smokeCheck({
      fetch: (p) => (p.startsWith('/api/') ? noUi.fetch(p) : noUi.fetch('/')),
      build,
    });
    expect(all404.checks.filter((c) => c.name.startsWith('page ')).every((c) => !c.ok)).toBe(true);
    expect(all404.checks.some((c) => c.name.startsWith('asset'))).toBe(false);
  });

  it('reads the scripts and styles of a Vite entry, same origin only', () => {
    expect(
      entryAssets(
        '<script src="/assets/a.js?v=1"></script><script src="https://cdn.example.com/x.js"></script>' +
          '<link rel="modulepreload" href="/assets/b.js"><link rel="manifest" href="/site.webmanifest">' +
          '<script>inline()</script><link href="//cdn.example.com/c.css" rel="stylesheet">',
      ),
    ).toEqual(['/assets/a.js', '/assets/b.js']);
  });
});

describe('smoke check on the update entry (VM-1132)', () => {
  function update() {
    db = memoryDb();
    const whatsNew = new WhatsNew({ repos: db.repos });
    whatsNew.record({ version: '0.4.0', commit: 'a1'.repeat(20), built_at: null });
    const entry = whatsNew.record(build)!;
    return { whatsNew, entry };
  }

  it('stores a passed result on the entry and appends it to the update inbox item; no health item', async () => {
    const { whatsNew, entry } = update();
    expect(whatsNew.list()[0]?.smoke).toBeNull();
    const smoke = await runUpdateSmoke({ repos: db.repos, fetch: fakeFetch().fetch }, entry);
    expect(smoke.ok).toBe(true);
    expect(whatsNew.list()[0]?.smoke).toEqual(smoke);
    const item = db.repos.inbox.get(entry.inbox_id!)!;
    expect(item.status).toBe('resolved');
    expect(item.context).toContain('Master updated from 0.4.0 (a1a1a1a1) to 0.4.1 (b2b2b2b2).');
    expect(item.context).toContain('**Smoke check passed: 9 of 9 checks**');
    expect(item.context).toContain('- ok page /inbox · 200');
    expect(item.context).toContain('Web build: web-123');
    expect(db.repos.inbox.list({ type: 'health' })).toEqual([]);
  });

  it('a failure is on the entry, in the update item and opens one health item', async () => {
    const { whatsNew, entry } = update();
    const f = fakeFetch({ '/inbox': { status: 502, contentType: 'text/html', body: 'bad gateway' } });
    const smoke = await runUpdateSmoke({ repos: db.repos, fetch: f.fetch }, entry);
    expect(smoke.ok).toBe(false);
    expect(whatsNew.list()[0]?.smoke?.ok).toBe(false);
    expect(db.repos.inbox.get(entry.inbox_id!)!.context).toContain('- FAILED page /inbox · 502: HTTP 502');
    const health = db.repos.inbox.list({ type: 'health' });
    expect(health).toHaveLength(1);
    expect(health[0]).toMatchObject({
      status: 'open',
      urgency: 'urgent',
      dedup_key: whatsNewSmokeKey(entry.id),
      title: 'Smoke check failed after the master update to 0.4.1 (b2b2b2b2)',
    });
    expect(health[0]?.context).toContain('page /inbox (HTTP 502)');
    // Run again (a restart before it finished): still one item.
    await runUpdateSmoke({ repos: db.repos, fetch: f.fetch }, entry);
    expect(db.repos.inbox.list({ type: 'health' })).toHaveLength(1);
  });
});
