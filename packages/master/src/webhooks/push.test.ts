// Push webhooks (task VM-784): a branch push to a provider repo publishes repo.pushed like the generic-remote poller;
// run branches, tags, no-op pushes and VibeMachine's own merge commits do not.
import { createHmac } from 'node:crypto';
import { EXAMPLE_RUN_ID, type Repo } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import {
  BITBUCKET_WEBHOOK_EVENTS,
  branchPushOf,
  DELIVERY_TTL_MS,
  tagPushOf,
  GITEA_WEBHOOK_EVENTS,
  GITHUB_WEBHOOK_EVENTS,
  GITLAB_WEBHOOK_EVENTS,
  GitWebhooks,
  webhookSecretName,
  type WebhookKind,
} from './git.js';

let mdb: MasterDatabase;
let events: EventBus;
let projectId: string;
let repo: Repo;
const SECRET = 's3cret';
const sha = (c: string) => c.repeat(40);
const ZERO = '0'.repeat(40);

beforeEach(() => {
  mdb = memoryDb();
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  projectId = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
  const created = mdb.repos.repos.create({
    project_id: projectId,
    name: 'code',
    remote: 'http://gitea/o/shop-code.git',
  });
  repo = mdb.repos.repos.update(created.id, { provider_access: true } as never) ?? created;
});
afterEach(() => {
  vi.useRealTimers();
  mdb.close();
});

function hooks(pushSettleMs = 0) {
  return new GitWebhooks({
    repos: mdb.repos,
    vault: { get: (n) => (n === webhookSecretName(projectId) ? {} : undefined), reveal: () => SECRET },
    tasks: { create: vi.fn(), handoff: vi.fn() } as never,
    events,
    pushSettleMs,
    // memoryDb's clock starts 2026-11-24T10:00Z
    now: () => (vi.isFakeTimers() ? Date.now() : Date.parse('2026-11-24T12:00:00Z')),
  });
}

async function deliver(h: GitWebhooks, kind: WebhookKind, event: string, payload: object) {
  const raw = JSON.stringify(payload);
  const meta =
    kind === 'gitlab'
      ? { event, token: SECRET, delivery: null }
      : { event, signature: createHmac('sha256', SECRET).update(raw).digest('hex'), delivery: null };
  return h.receive('shop', raw, meta, kind);
}

const pushed = () =>
  mdb.repos.events
    .list({ type: 'repo.pushed', order: 'asc' })
    .map((e) => ({ summary: e.summary, ...(e.data as object) }));

describe('push webhooks (task VM-784)', () => {
  it('every kind subscribes its hooks to pushes', () => {
    expect(GITEA_WEBHOOK_EVENTS).toContain('push');
    expect(GITHUB_WEBHOOK_EVENTS).toContain('push');
    expect(GITLAB_WEBHOOK_EVENTS).toContain('push_events');
    expect(GITLAB_WEBHOOK_EVENTS).toContain('tag_push_events');
    expect(BITBUCKET_WEBHOOK_EVENTS).toContain('repo:push');
  });

  it('Gitea: moved, created and deleted branches publish repo.pushed; run branches and tags do not', async () => {
    const h = hooks();
    const push = (o: object) => deliver(h, 'gitea', 'push', { repository: { name: 'shop-code' }, ...o });
    expect(await push({ ref: 'refs/heads/main', before: sha('a'), after: sha('b') })).toMatchObject({
      status: 202,
      body: { accepted: true, action: 'push' },
    });
    await push({ ref: 'refs/heads/feature', before: ZERO, after: sha('c') });
    await push({ ref: 'refs/heads/feature', before: sha('c'), after: ZERO });
    expect(await push({ ref: `refs/heads/vibem/run-${EXAMPLE_RUN_ID}`, before: ZERO, after: sha('d') })).toMatchObject({
      body: { accepted: false, reason: 'run branch' },
    });
    // A tag is no branch push: it is reported as repo.tagged (pipeline tag triggers, VM-989).
    expect((await push({ ref: 'refs/tags/v1', before: ZERO, after: sha('e') })).body).toMatchObject({
      accepted: true,
      action: 'tag',
    });
    expect(pushed()).toEqual([
      expect.objectContaining({ repo_id: repo.id, repo: 'code', branch: 'main', before: sha('a'), after: sha('b') }),
      expect.objectContaining({ branch: 'feature', before: null, after: sha('c') }),
      expect.objectContaining({ branch: 'feature', before: sha('c'), after: null }),
    ]);
    expect(pushed()[0]!.summary).toBe(`code: main moved on the git server (${sha('b').slice(0, 12)})`);
    expect(pushed()[2]!.summary).toBe('branch feature of code was deleted on the git server');
  });

  it('run branches of a code repo are told by the workspace repo’s pattern (VM-2932)', async () => {
    mdb.repos.repos.create({
      project_id: projectId,
      name: 'ws',
      role: 'workspace',
      agent_branch_pattern: '{run}-team',
    });
    const h = hooks();
    const push = (branch: string) =>
      deliver(h, 'gitea', 'push', {
        repository: { name: 'shop-code' },
        ref: `refs/heads/${branch}`,
        before: ZERO,
        after: sha('d'),
      });
    expect((await push(`${EXAMPLE_RUN_ID}-team`)).body).toMatchObject({ accepted: false, reason: 'run branch' });
    expect((await push('my-team')).body).toMatchObject({ accepted: true, action: 'push' });
    expect(pushed().map((e) => (e as { branch?: string }).branch)).toEqual(['my-team']);
  });

  it('a push of one of our recent merge commits is not reported (after the settle wait)', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-24T12:00:00Z'), toFake: ['setTimeout', 'Date'] });
    const h = hooks(5_000);
    const res = await deliver(h, 'gitea', 'push', {
      ref: 'refs/heads/main',
      before: sha('a'),
      after: sha('f'),
      repository: { name: 'shop-code' },
    });
    expect(res.body).toMatchObject({ accepted: true, action: 'push' });
    // The merge's run.merged lands while the delivery waits.
    events.publish({
      type: 'run.merged',
      actor: 'system',
      project_id: projectId,
      summary: 'merged',
      data: {
        repo: 'code',
        branch: `vibem/run-${EXAMPLE_RUN_ID}`,
        base: 'main',
        result: { status: 'merged', sha: sha('f') },
      },
    });
    await deliver(h, 'gitea', 'push', {
      ref: 'refs/heads/main',
      before: sha('f'),
      after: sha('9'),
      repository: { name: 'shop-code' },
    });
    expect(pushed()).toEqual([]);
    vi.advanceTimersByTime(5_000);
    expect(pushed().map((p) => (p as unknown as { after: string }).after)).toEqual([sha('9')]);
  });

  it('commits the master made itself (config sync, memory export) are not reported', async () => {
    const h = hooks();
    events.publish({
      type: 'config.synced',
      actor: 'config-sync',
      project_id: projectId,
      summary: 'committed',
      data: { direction: 'to_git', repo: 'shop-code', branch: 'main', commit: sha('7') },
    });
    await deliver(h, 'gitea', 'push', {
      ref: 'refs/heads/main',
      before: sha('6'),
      after: sha('7'),
      repository: { name: 'shop-code' },
    });
    expect(pushed()).toEqual([]);
  });

  it('GitHub (created/deleted flags) and GitLab (object_kind push, project path) deliveries', async () => {
    const h = hooks();
    await deliver(h, 'github', 'push', {
      ref: 'refs/heads/topic',
      before: sha('1'),
      after: sha('2'),
      created: true,
      repository: { name: 'shop-code' },
    });
    await deliver(h, 'gitlab', 'Push Hook', {
      object_kind: 'push',
      ref: 'refs/heads/main',
      before: sha('3'),
      after: sha('4'),
      project: { path_with_namespace: 'group/sub/shop-code' },
    });
    expect(
      (
        await deliver(h, 'gitlab', 'Tag Push Hook', {
          object_kind: 'tag_push',
          ref: 'refs/tags/v1',
          before: ZERO,
          after: sha('5'),
          project: { path_with_namespace: 'group/sub/shop-code' },
        })
      ).body,
    ).toMatchObject({ accepted: true, action: 'tag' });
    expect(pushed()).toEqual([
      expect.objectContaining({ branch: 'topic', before: null, after: sha('2') }),
      expect.objectContaining({ branch: 'main', before: sha('3'), after: sha('4') }),
    ]);
  });

  it('tags: repo.tagged for new tags (Gitea/GitHub push of refs/tags, GitLab tag_push), not for deleted ones', async () => {
    const h = hooks();
    await deliver(h, 'gitea', 'push', { repository: { name: 'shop-code' }, ref: 'refs/tags/v2', after: sha('f') });
    await deliver(h, 'gitlab', 'Tag Push Hook', {
      object_kind: 'tag_push',
      project: { path_with_namespace: 'o/shop-code' },
      ref: 'refs/tags/v3',
      before: ZERO,
      after: sha('a'),
    });
    expect(mdb.repos.events.list({ type: 'repo.tagged', order: 'asc' }).map((e) => e.data)).toEqual([
      { repo_id: repo.id, repo: 'code', tag: 'v2', sha: sha('f') },
      { repo_id: repo.id, repo: 'code', tag: 'v3', sha: sha('a') },
    ]);
    expect(tagPushOf('github', 'push', { ref: 'refs/tags/v1', after: ZERO, deleted: true })).toBeNull();
    expect(tagPushOf('gitea', 'push', { ref: 'refs/heads/main', after: sha('a') })).toBeNull();
    expect(tagPushOf('gitlab', 'Push Hook', { object_kind: 'push', ref: 'refs/tags/v1', after: sha('a') })).toBeNull();
  });

  it('Bitbucket: one repo:push with several changes reports each branch and new tag (VM-1162)', async () => {
    const h = hooks();
    const ref = (type: string, name: string, hash: string) => ({ type, name, target: { hash } });
    const res = await deliver(h, 'bitbucket', 'repo:push', {
      repository: { name: 'Shop Code', full_name: 'acme/shop-code' },
      push: {
        changes: [
          { old: ref('branch', 'main', sha('1')), new: ref('branch', 'main', sha('2')) },
          { old: null, new: ref('branch', 'topic', sha('3')) },
          { old: ref('branch', 'gone', sha('4')), new: null },
          { old: null, new: ref('branch', `vibem/run-${EXAMPLE_RUN_ID}`, sha('5')) },
          { old: null, new: ref('tag', 'v4', sha('6')) },
          { old: ref('tag', 'v0', sha('7')), new: null },
        ],
      },
    });
    expect(res).toMatchObject({ status: 202, body: { accepted: true, action: 'push' } });
    expect(pushed()).toEqual([
      expect.objectContaining({ repo: 'code', branch: 'main', before: sha('1'), after: sha('2') }),
      expect.objectContaining({ branch: 'topic', before: null, after: sha('3') }),
      expect.objectContaining({ branch: 'gone', before: sha('4'), after: null }),
    ]);
    expect(mdb.repos.events.list({ type: 'repo.tagged' }).map((e) => e.data)).toEqual([
      { repo_id: repo.id, repo: 'code', tag: 'v4', sha: sha('6') },
    ]);
    const runOnly = await deliver(h, 'bitbucket', 'repo:push', {
      repository: { full_name: 'acme/shop-code' },
      push: { changes: [{ old: null, new: ref('branch', `vibem/run-${EXAMPLE_RUN_ID}`, sha('8')) }] },
    });
    expect(runOnly.body).toMatchObject({ accepted: false, reason: 'run branch' });
    const tagOnly = await deliver(h, 'bitbucket', 'repo:push', {
      repository: { full_name: 'acme/shop-code' },
      push: { changes: [{ old: null, new: ref('tag', 'v5', sha('9')) }] },
    });
    expect(tagOnly.body).toMatchObject({ accepted: true, action: 'tag' });
  });

  it('branchPushOf ignores other events, tags and no-op pushes', () => {
    expect(branchPushOf('gitea', 'issues', { ref: 'refs/heads/main', before: sha('a'), after: sha('b') })).toBeNull();
    expect(branchPushOf('gitea', 'push', { ref: 'refs/heads/main', before: sha('a'), after: sha('a') })).toBeNull();
    expect(branchPushOf('gitea', 'push', { ref: 'main', before: sha('a'), after: sha('b') })).toBeNull();
    expect(
      branchPushOf('gitlab', 'Push Hook', { object_kind: 'push', ref: 'refs/heads/a/b', after: sha('b') }),
    ).toEqual({
      branch: 'a/b',
      before: null,
      after: sha('b'),
    });
    expect(
      branchPushOf('github', 'push', { ref: 'refs/heads/x', before: sha('a'), after: sha('b'), deleted: true }),
    ).toEqual({ branch: 'x', before: sha('a'), after: null });
  });
});

describe('redeliveries (VM-1273)', () => {
  const tagPush = JSON.stringify({
    repository: { name: 'shop-code' },
    ref: 'refs/tags/v1.4.0',
    before: ZERO,
    after: sha('a'),
  });
  const signed = (raw: string, delivery: string | null) => ({
    event: 'push',
    signature: createHmac('sha256', SECRET).update(raw).digest('hex'),
    delivery,
  });
  const tagged = () => mdb.repos.events.list({ type: 'repo.tagged', order: 'asc' });

  // The bug hunt's repro: Gitea retries the same delivery (same id, same body, same signature).
  it('a redelivered tag push (same delivery id) publishes repo.tagged once and answers duplicate', async () => {
    const h = hooks();
    const meta = signed(tagPush, '3f1c2b7e-0000-4000-8000-000000000001');
    expect(await h.receive('shop', tagPush, meta, 'gitea')).toEqual({
      status: 202,
      body: { accepted: true, action: 'tag' },
    });
    expect(await h.receive('shop', tagPush, meta, 'gitea')).toEqual({
      status: 202,
      body: { accepted: false, reason: 'duplicate', duplicate: true },
    });
    expect(tagged()).toHaveLength(1);
    expect(tagged()[0]!.data).toMatchObject({ tag: 'v1.4.0', delivery: '3f1c2b7e-0000-4000-8000-000000000001' });
  });

  it('a branch push redelivered publishes repo.pushed once; other ids, no id and a forged one change nothing', async () => {
    const h = hooks();
    const raw = JSON.stringify({
      repository: { name: 'shop-code' },
      ref: 'refs/heads/main',
      before: sha('a'),
      after: sha('b'),
    });
    expect((await h.receive('shop', raw, signed(raw, 'd-1'), 'gitea')).body).toMatchObject({ accepted: true });
    expect((await h.receive('shop', raw, signed(raw, 'd-1'), 'gitea')).body).toMatchObject({ reason: 'duplicate' });
    expect(pushed()).toHaveLength(1);
    // A different delivery id (a real new delivery) and deliveries without an id are handled as before.
    expect((await h.receive('shop', raw, signed(raw, 'd-2'), 'gitea')).body).toMatchObject({ accepted: true });
    expect((await h.receive('shop', raw, signed(raw, null), 'gitea')).body).toMatchObject({ accepted: true });
    expect(pushed()).toHaveLength(3);
    // A delivery with a bad signature is refused and does not use up its id.
    const forged = { ...signed(raw, 'd-3'), signature: 'bad' };
    expect((await h.receive('shop', raw, forged, 'gitea')).status).toBe(401);
    expect((await h.receive('shop', raw, signed(raw, 'd-3'), 'gitea')).body).toMatchObject({ accepted: true });
  });

  it('a delivery id is remembered for a day', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-24T12:00:00Z') });
    const h = hooks();
    const meta = signed(tagPush, 'd-day');
    await h.receive('shop', tagPush, meta, 'gitea');
    vi.setSystemTime(Date.now() + DELIVERY_TTL_MS - 1000);
    expect((await h.receive('shop', tagPush, meta, 'gitea')).body).toMatchObject({ reason: 'duplicate' });
    vi.setSystemTime(Date.now() + 2000);
    expect((await h.receive('shop', tagPush, meta, 'gitea')).body).toMatchObject({ accepted: true });
    expect(tagged()).toHaveLength(2);
  });
});

describe('deliveries tell the integration poller that webhooks reach the master (VM-859)', () => {
  it('only authenticated deliveries count, whatever the event', async () => {
    const delivered: string[] = [];
    const repos: string[] = [];
    const h = new GitWebhooks({
      repos: mdb.repos,
      vault: { get: (n) => (n === webhookSecretName(projectId) ? {} : undefined), reveal: () => SECRET },
      tasks: { create: vi.fn(), handoff: vi.fn() } as never,
      events,
      pushSettleMs: 0,
      delivered: (id, repo) => (repo ? repos.push(repo) : delivered.push(id)),
    });
    await deliver(h, 'github', 'ping', { zen: 'hi' });
    expect(delivered).toEqual([projectId]);
    // The repo is told when the payload names one of the project (VM-2461).
    await deliver(h, 'github', 'ping', { repository: { name: 'elsewhere' } });
    expect(repos).toEqual([]);
    await deliver(h, 'github', 'ping', { repository: { name: 'shop-code' } });
    expect(repos).toEqual([repo.id]);
    delivered.length = 1;
    const raw = JSON.stringify({ zen: 'forged' });
    expect(
      await h.receive('shop', raw, { event: 'ping', signature: 'ab'.repeat(32), delivery: null }, 'github'),
    ).toMatchObject({
      status: 401,
    });
    expect(delivered).toEqual([projectId]);
  });
});
