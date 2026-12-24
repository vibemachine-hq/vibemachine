// Polling fallback of cloud git integrations (task VM-859): conditional requests (ETag → 304), branch moves as
// repo.pushed, activity → a provider sync pass, the rate-limit budget with its health item, backoff, and the switch
// between webhooks and polling through settings alone. A fake GitHub API stands in for the provider.
import { EXAMPLE_RUN_ID, ExtensionRegistry } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import type { IntegrationRow } from '../db/repositories/integrations.js';
import { EventBus } from '../events/index.js';
import { Redactor } from '../redact.js';
import { InlineSecrets, SecretVault } from '../secrets/index.js';
import {
  budgetHealthKey,
  budgetLow,
  eventSettings,
  IntegrationPoller,
  linkNext,
  rateLimitOf,
  retryAfterMs,
  WEBHOOK_FRESH_MS,
  WEBHOOK_SILENT_AFTER_MS,
  webhookHealthKey,
} from './git-poll.js';
import { WEBHOOK_PING_WAIT_MS } from '@vibem/shared';
import { remotePath } from '../git/remote-path.js';
import { IntegrationService } from './service.js';

const sha = (c: string) => c.repeat(40);
const TOKEN = 'ghp_fakepolltoken000000000000000000000';

interface Call {
  url: string;
  headers: Record<string, string>;
}

/** A fake GitHub REST API: branches and issues with ETags, rate-limit headers on every answer. */
class FakeGitHub {
  branches: Record<string, string> = { main: sha('a') };
  issue = { id: 1, updated_at: '2026-12-07T10:00:00Z' };
  limit = 5000;
  remaining = 4990;
  resetEpoch = 0;
  /** Answer this status (with a body) instead, once per entry. */
  fail: number[] = [];
  calls: Call[] = [];

  fetch = (url: string, init: RequestInit): Promise<Response> => {
    const headers = init.headers as Record<string, string>;
    this.calls.push({ url, headers });
    const rate = {
      'x-ratelimit-limit': String(this.limit),
      'x-ratelimit-remaining': String(this.remaining),
      'x-ratelimit-reset': String(this.resetEpoch),
    };
    const status = this.fail.shift();
    if (status) return Promise.resolve(new Response('{"message":"nope"}', { status, headers: rate }));
    const path = new URL(url).pathname;
    let body: unknown;
    if (path.endsWith('/branches')) {
      body = Object.entries(this.branches).map(([name, s]) => ({ name, commit: { sha: s } }));
    } else if (path.endsWith('/issues')) {
      body = [this.issue];
    } else {
      return Promise.resolve(new Response('{}', { status: 404, headers: rate }));
    }
    const etag = `"${Buffer.from(JSON.stringify(body)).toString('base64').slice(-20)}"`;
    // A 304 costs no budget on GitHub; a 200 costs one request.
    if (headers['if-none-match'] === etag)
      return Promise.resolve(new Response(null, { status: 304, headers: { ...rate, etag } }));
    this.remaining = Math.max(0, this.remaining - 1);
    rate['x-ratelimit-remaining'] = String(this.remaining);
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { ...rate, etag, 'content-type': 'application/json' },
      }),
    );
  };
}

describe('IntegrationPoller (VM-859)', () => {
  let mdb: MasterDatabase;
  let events: EventBus;
  let integrations: IntegrationService;
  let gh: FakeGitHub;
  let clock: number;
  let projectId: string;
  let repoId: string;
  let syncs: string[];
  let defaultSeconds: number;

  beforeEach(() => {
    mdb = memoryDb();
    events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    const vault = new SecretVault({ repos: mdb.repos, key: Buffer.alloc(32, 7), redactor: new Redactor() });
    integrations = new IntegrationService({
      repos: mdb.repos,
      registry: new ExtensionRegistry(),
      vault,
      inline: new InlineSecrets(vault, events),
      events,
    });
    integrations.create(
      {
        name: 'gh',
        provider: 'github',
        url: 'https://github.com',
        auth: { method: 'token', secret: { value: TOKEN } },
        settings: { owner: 'acme' },
      },
      'owner',
    );
    projectId = mdb.repos.projects.create({ slug: 'shop', name: 'Shop', git_provider: 'gh' }).id;
    mdb.repos.projects.create({ slug: 'other', name: 'Other', git_provider: 'builtin' });
    repoId = mdb.repos.repos.create({
      provider_access: true,
      project_id: projectId,
      name: 'app',
      role: 'code',
      remote: 'https://github.com/acme/shop-app.git',
    }).id;
    gh = new FakeGitHub();
    clock = Date.parse('2026-11-24T12:00:00Z'); // memoryDb's clock starts 2026-11-24T10:00Z
    gh.resetEpoch = clock / 1000 + 3600;
    syncs = [];
    defaultSeconds = 300;
  });
  afterEach(() => mdb.close());

  const poller = () => {
    const p = new IntegrationPoller({
      repos: mdb.repos,
      integrations,
      sync: { soon: (id) => (syncs.push(id), Promise.resolve({} as never)) },
      events,
      fetch: gh.fetch,
      now: () => clock,
      defaultSeconds: () => defaultSeconds,
    });
    integrations.setEventsView((row) => p.view(row));
    return p;
  };
  const row = (): IntegrationRow => mdb.repos.integrations.byName('gh')!;
  const pushed = () =>
    mdb.repos.events
      .list({ type: 'repo.pushed', order: 'asc' })
      .map((e) => e.data as { branch: string; before: string | null; after: string | null; via?: string });
  const budgetItem = () =>
    mdb.repos.inbox.list({ type: 'health' }).find((i) => i.dedup_key === budgetHealthKey(row().id));

  it('baseline first, then conditional requests: 304s report nothing, moves become repo.pushed, activity a sync', async () => {
    const p = poller();
    await p.tick();
    expect(pushed()).toEqual([]); // baseline only
    expect(gh.calls.map((c) => new URL(c.url).pathname)).toEqual([
      '/repos/acme/shop-app/branches',
      '/repos/acme/shop-app/issues',
    ]);
    expect(gh.calls[0]!.url.startsWith('https://api.github.com/')).toBe(true);
    expect(gh.calls[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(gh.calls[0]!.headers['if-none-match']).toBeUndefined();

    // Not due yet: nothing is called.
    gh.calls = [];
    clock += 60_000;
    await p.tick();
    expect(gh.calls).toEqual([]);

    // Due, nothing changed: both requests conditional, both 304, the budget unchanged.
    clock += 300_000;
    const before = gh.remaining;
    await p.tick();
    expect(gh.calls.every((c) => c.headers['if-none-match'])).toBe(true);
    expect(gh.remaining).toBe(before);
    expect(pushed()).toEqual([]);
    expect(syncs).toEqual([]);

    // An outside push, a new branch, a run branch and a new comment.
    gh.branches = { main: sha('b'), feature: sha('c'), [`vibem/run-${EXAMPLE_RUN_ID}`]: sha('d') };
    gh.issue = { id: 1, updated_at: '2026-12-07T12:07:00Z' };
    clock += 300_000;
    expect(await p.pollIntegration(row())).toBe(2);
    expect(pushed()).toEqual([
      { repo_id: repoId, repo: 'app', branch: 'main', before: sha('a'), after: sha('b'), via: 'poll' },
      { repo_id: repoId, repo: 'app', branch: 'feature', before: null, after: sha('c'), via: 'poll' },
    ]);
    expect(syncs).toEqual([projectId]);
    // The token never shows up in the view.
    expect(JSON.stringify(integrations.get('gh'))).not.toContain(TOKEN);
  });

  it('run branches of a code repo are told by the workspace repo’s pattern (VM-2932)', async () => {
    mdb.repos.repos.create({
      project_id: projectId,
      name: 'ws',
      role: 'workspace',
      agent_branch_pattern: '{run}-team',
    });
    const p = poller();
    await p.tick();
    gh.branches = { ...gh.branches, [`${EXAMPLE_RUN_ID}-team`]: sha('b'), 'my-team': sha('c') };
    clock += 300_000;
    expect(await p.pollIntegration(row())).toBe(1);
    expect(pushed().map((e) => e.branch)).toEqual(['my-team']);
  });

  it('skips heads a webhook already reported and VibeMachine’s own merges', async () => {
    const p = poller();
    await p.tick();
    events.publish({
      type: 'repo.pushed',
      actor: 'system',
      project_id: projectId,
      summary: 'webhook',
      data: { repo_id: repoId, repo: 'app', branch: 'main', before: sha('a'), after: sha('b') },
    });
    events.publish({
      type: 'run.merged',
      actor: 'system',
      project_id: projectId,
      summary: 'merged',
      data: { repo: 'app', result: { sha: sha('e') } },
    });
    gh.branches = { main: sha('b'), release: sha('e') };
    clock += 300_000;
    expect(await p.pollIntegration(row())).toBe(0);
  });

  it('a webhook that reported two pushes between passes (a→b→c, the poll sees a→c) is not reported again', async () => {
    const p = poller();
    await p.tick();
    for (const [before, after] of [
      ['a', 'b'],
      ['b', 'c'],
    ] as const)
      events.publish({
        type: 'repo.pushed',
        actor: 'system',
        project_id: projectId,
        summary: 'webhook',
        data: { repo_id: repoId, repo: 'app', branch: 'main', before: sha(before), after: sha(after) },
      });
    gh.branches = { main: sha('c') };
    clock += 300_000;
    expect(await p.pollIntegration(row())).toBe(0);
  });

  // The bug hunt's repro (VM-1288): only the branch's latest reported head counts, not any head of the last day.
  it('reports main a → b → c → b (a force-push back) and a second deletion of a re-created branch', async () => {
    const p = poller();
    const pass = async (branches: Record<string, string>) => {
      gh.branches = branches;
      clock += 300_000;
      await p.pollIntegration(row());
    };
    await p.pollIntegration(row()); // baseline: main = a
    await pass({ main: sha('b'), feature: sha('f') }); // main a→b, feature created
    await pass({ main: sha('c') }); // main b→c (a bad push), feature deleted
    await pass({ main: sha('b'), feature: sha('f') }); // revert: force-push main back to b; feature re-created
    await pass({ main: sha('b') }); // feature deleted again
    expect(pushed().map((e) => `${e.branch} ${e.before?.[0] ?? '-'}→${e.after?.[0] ?? '-'}`)).toEqual([
      'main a→b',
      'feature -→f',
      'main b→c',
      'feature f→-',
      'main c→b',
      'feature -→f',
      'feature f→-',
    ]);
  });

  it('the interval comes from settings.poll_seconds, else integrations.poll_seconds; 0 turns polling off', async () => {
    const p = poller();
    integrations.patch('gh', { settings: { owner: 'acme', poll_seconds: 60 } }, undefined, 'owner');
    await p.tick();
    gh.calls = [];
    clock += 61_000;
    await p.tick();
    expect(gh.calls.length).toBe(2);
    expect(integrations.get('gh').events).toMatchObject({ mode: 'auto', active: 'poll', interval_s: 60 });

    integrations.patch('gh', { settings: { owner: 'acme' } }, undefined, 'owner');
    defaultSeconds = 0;
    gh.calls = [];
    clock += 3600_000;
    await p.tick();
    expect(gh.calls).toEqual([]);
    expect(integrations.get('gh').events).toMatchObject({ active: 'off', interval_s: 0, next_poll_at: null });

    expect(() => integrations.patch('gh', { settings: { poll_seconds: 5 } }, undefined, 'owner')).toThrow(
      /poll_seconds/,
    );
    expect(() => integrations.patch('gh', { settings: { events: 'sometimes' } }, undefined, 'owner')).toThrow(/events/);
  });

  it('switching between webhooks and polling is one setting; auto follows the deliveries', async () => {
    const p = poller();
    integrations.patch('gh', { settings: { owner: 'acme', events: 'webhook' } }, undefined, 'owner');
    await p.tick();
    expect(gh.calls).toEqual([]);
    expect(integrations.get('gh').events).toMatchObject({ mode: 'webhook', active: 'webhook' });

    integrations.patch('gh', { settings: { owner: 'acme', events: 'poll' } }, undefined, 'owner');
    await p.tick();
    expect(gh.calls.length).toBe(2);
    // A delivery does not stop a forced poll.
    p.noteWebhook(projectId, repoId);
    expect(integrations.get('gh').events).toMatchObject({ mode: 'poll', active: 'poll' });

    // Auto: a fresh delivery means webhooks reach the master, so nothing is polled …
    integrations.patch('gh', { settings: { owner: 'acme', events: 'auto' } }, undefined, 'owner');
    gh.calls = [];
    clock += 600_000;
    await p.tick();
    expect(gh.calls).toEqual([]);
    expect(integrations.get('gh').events).toMatchObject({
      mode: 'auto',
      active: 'webhook',
      last_webhook_at: new Date(clock - 600_000).toISOString(),
    });
    // … until deliveries stop for a day.
    clock += WEBHOOK_FRESH_MS;
    await p.tick();
    expect(gh.calls.length).toBe(2);
    expect(integrations.get('gh').events?.active).toBe('poll');
  });

  it('webhooks (VM-2195): install time, no delivery since install, rejected deliveries on the view', () => {
    integrations.patch('gh', { settings: { owner: 'acme', events: 'webhook' } }, undefined, 'owner');
    const p = poller();
    p.noteInstalled(projectId);
    const installedAt = new Date(clock).toISOString();
    expect(integrations.get('gh').events).toMatchObject({
      webhook_installed_at: installedAt,
      no_delivery_since_install: false,
      webhooks_rejected: 0,
      last_rejected_at: null,
    });
    p.noteRejected(projectId);
    clock += WEBHOOK_PING_WAIT_MS;
    p.noteRejected(projectId);
    expect(integrations.get('gh').events).toMatchObject({
      no_delivery_since_install: true,
      webhooks_rejected: 2,
      last_rejected_at: new Date(clock).toISOString(),
    });
    p.noteWebhook(projectId);
    expect(p.lastWebhook(projectId)).toBe(clock);
    expect(integrations.get('gh').events?.no_delivery_since_install).toBe(false);
  });

  it('webhook mode (VM-2195): a merge VibeMachine pushed that brought no delivery opens a health item', async () => {
    integrations.patch('gh', { settings: { owner: 'acme', events: 'webhook' } }, undefined, 'owner');
    const item = () => mdb.repos.inbox.list({ type: 'health' }).find((i) => i.dedup_key === webhookHealthKey(row().id));
    const merge = () =>
      events.publish({
        type: 'run.merged',
        actor: 'system',
        project_id: projectId,
        summary: 'merged',
        data: { repo: 'app', result: { sha: sha('e') } },
      });
    // A merge before the poller started is not counted (deliveries are counted from its start).
    clock = Date.parse(merge().ts) + 500;
    const p = poller();
    const at = Date.parse(merge().ts);
    clock = at + WEBHOOK_SILENT_AFTER_MS - 1000;
    await p.tick();
    expect(item()).toBeUndefined(); // within the grace
    clock = at + WEBHOOK_SILENT_AFTER_MS + 1000;
    p.noteRejected(projectId);
    await p.tick();
    expect(item()).toMatchObject({ status: 'open', title: 'Webhooks of integration gh deliver nothing' });
    expect(item()!.context).toContain('pushed to app (project shop)');
    expect(item()!.context).toContain('1 delivery was refused for a bad signature');
    await p.tick();
    expect(
      mdb.repos.inbox.list({ type: 'health' }).filter((i) => i.dedup_key === webhookHealthKey(row().id)),
    ).toHaveLength(1);
    // A delivery resolves it.
    p.noteWebhook(projectId);
    await p.tick();
    expect(item()!.status).toBe('resolved');
    // Not in webhook mode: never raised (polling takes over).
    integrations.patch('gh', { settings: { owner: 'acme', events: 'auto' } }, undefined, 'owner');
    const q = poller();
    await q.tick();
    expect(
      mdb.repos.inbox
        .list({ type: 'health', status: 'open' } as never)
        .some((i) => i.dedup_key === webhookHealthKey(row().id)),
    ).toBe(false);
  });

  it('a low budget shows on the view, raises one health item and stops polls until the reset', async () => {
    const p = poller();
    await p.tick();
    expect(integrations.get('gh').events?.rate_limit).toMatchObject({ limit: 5000, remaining: 4988, low: false });
    expect(budgetItem()).toBeUndefined();

    gh.remaining = 400; // 8 % left
    gh.branches = { main: sha('f') };
    clock += 300_000;
    await p.tick();
    const view = integrations.get('gh').events!;
    expect(view.rate_limit).toMatchObject({ limit: 5000, remaining: 399, low: true });
    expect(view.rate_limit!.reset_at).toBe(new Date(gh.resetEpoch * 1000).toISOString());
    expect(budgetItem()).toMatchObject({ status: 'open', title: 'Integration gh is low on API rate limit' });
    expect(budgetItem()!.context).toContain('399 of 5000 requests left');
    expect(view.next_poll_at).toBe(new Date(gh.resetEpoch * 1000).toISOString());

    // Due by the interval, but the budget has not reset: nothing is spent.
    gh.calls = [];
    clock += 600_000;
    await p.tick();
    expect(gh.calls).toEqual([]);

    // After the reset the budget is back: polls resume and the item resolves.
    gh.remaining = 5000;
    gh.resetEpoch += 3600;
    clock += 3600_000;
    await p.tick();
    expect(gh.calls.length).toBeGreaterThan(0);
    expect(integrations.get('gh').events?.rate_limit?.low).toBe(false);
    expect(budgetItem()!.status).toBe('resolved');
  });

  it('disabling an integration with a low budget resolves its item', async () => {
    const p = poller();
    gh.remaining = 100;
    await p.tick();
    expect(budgetItem()).toMatchObject({ status: 'open' });
    integrations.patch('gh', { enabled: false }, undefined, 'owner');
    await p.tick();
    expect(budgetItem()!.status).toBe('resolved');
    expect(integrations.get('gh').events).toMatchObject({ active: 'off' });
  });

  it('a 429 waits for Retry-After or the reset; errors double the interval up to an hour', async () => {
    const p = poller();
    await p.tick();
    gh.fail = [429];
    clock += 300_000;
    await p.tick();
    let view = integrations.get('gh').events!;
    expect(view.last_error).toMatch(/rate limit reached/);
    expect(view.next_poll_at).toBe(new Date(gh.resetEpoch * 1000).toISOString());

    // A 403 while budget is left is an error, not a rate limit: backoff 2×, 4×, … capped at 1 h.
    clock = gh.resetEpoch * 1000;
    gh.fail = [500];
    await p.tick();
    view = integrations.get('gh').events!;
    expect(view).toMatchObject({
      failures: 1,
      last_error: 'shop/app: github answered 500 on GET /repos/acme/shop-app/branches',
    });
    expect(Date.parse(view.next_poll_at!) - clock).toBe(600_000);
    for (let i = 0; i < 5; i++) {
      clock = Date.parse(integrations.get('gh').events!.next_poll_at!);
      gh.fail = [403];
      await p.tick();
    }
    view = integrations.get('gh').events!;
    expect(view.failures).toBe(6);
    expect(Date.parse(view.next_poll_at!) - clock).toBe(3600_000);
    // One success resets the backoff.
    clock = Date.parse(view.next_poll_at!);
    await p.tick();
    expect(integrations.get('gh').events).toMatchObject({ failures: 0, last_error: null });
  });

  it('only integrations that can be polled have a view', () => {
    const p = poller();
    expect(integrations.get('gh').events).toMatchObject({ mode: 'auto', active: 'poll', rate_limit: null });
    integrations.create(
      { name: 'n', provider: 'ntfy', url: 'https://ntfy.example.com', auth: { method: 'none' } },
      'owner',
    );
    expect(integrations.get('n').events).toBeNull();
    expect(p).toBeDefined();
  });
});

describe('poll helpers (VM-859)', () => {
  it('reads GitHub, GitLab and Bitbucket rate-limit headers and Retry-After', () => {
    const now = Date.parse('2026-12-07T12:00:00Z');
    expect(
      rateLimitOf(
        new Headers({ 'x-ratelimit-limit': '60', 'x-ratelimit-remaining': '5', 'x-ratelimit-reset': '1796644800' }),
        now,
      ),
    ).toEqual({ limit: 60, remaining: 5, resetMs: 1796644800_000, near: false });
    // GitLab / IETF draft: the reset may be seconds from now.
    expect(
      rateLimitOf(
        new Headers({ 'ratelimit-limit': '2000', 'ratelimit-remaining': '1999', 'ratelimit-reset': '30' }),
        now,
      ),
    ).toEqual({ limit: 2000, remaining: 1999, resetMs: now + 30_000, near: false });
    expect(rateLimitOf(new Headers({ 'x-ratelimit-nearlimit': 'true', 'x-ratelimit-limit': '1000' }), now)).toEqual({
      limit: 1000,
      remaining: null,
      resetMs: null,
      near: true,
    });
    expect(rateLimitOf(new Headers({}), now)).toBeNull();
    expect(budgetLow({ limit: 60, remaining: 5, near: false })).toBe(true);
    expect(budgetLow({ limit: 60, remaining: 6, near: false })).toBe(false);
    expect(budgetLow({ limit: 1000, remaining: null, near: true })).toBe(true);
    expect(retryAfterMs(new Headers({ 'retry-after': '120' }), now)).toBe(120_000);
    expect(retryAfterMs(new Headers({ 'retry-after': new Date(now + 5000).toUTCString() }), now)).toBe(5000);
  });

  it('settings, paths and Link pagination', () => {
    expect(eventSettings({}, 300)).toEqual({ mode: 'auto', intervalS: 300 });
    expect(eventSettings({ events: 'poll', poll_seconds: 90 }, 300)).toEqual({ mode: 'poll', intervalS: 90 });
    expect(remotePath({ remote: 'https://gitlab.com/group/sub/app.git' })).toBe('group/sub/app');
    expect(remotePath({ remote: 'https://github.com/app' })).toBeNull();
    // Below a path (VM-2461): Gitea is always owner/name; GitLab loses the path of its address, never a group.
    const git = { remote: 'https://host.example.com/git/acme/app.git' };
    expect(remotePath(git, { provider: 'gitea' })).toBe('acme/app');
    expect(remotePath(git, { provider: 'gitlab', url: 'https://host.example.com/git/' })).toBe('acme/app');
    expect(remotePath(git, { provider: 'gitlab', url: 'https://host.example.com' })).toBe('git/acme/app');
    expect(
      remotePath({ remote: 'https://host.example.com/git/app.git' }, { provider: 'gitlab', url: 'http://git:80/git' }),
    ).toBe('git/app');
    expect(
      linkNext(
        new Headers({
          link: '<https://api.github.com/x?page=2>; rel="next", <https://api.github.com/x?page=5>; rel="last"',
        }),
      ),
    ).toBe('https://api.github.com/x?page=2');
  });
});
