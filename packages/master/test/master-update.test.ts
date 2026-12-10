/**
 * The master update check and Update now (task VM-1334): a newer stable release on GHCR (a fake source) shows in
 * `GET /system/update` with its notes and as the one Updates inbox item; nothing updates by itself; Update now starts
 * the global self-update pipeline with TAG (the owner's click is the approval, a controller's waits for the owner's
 * card); `updates.check: false` stops the scheduled check.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MasterUpdateApplyResult, MasterUpdateStatus, PipelineRun } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { randomBytes } from 'node:crypto';
import { TokenService } from '../src/auth/tokens.js';
import { SecretVault } from '../src/secrets/index.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import type { PipelineStepContext, PipelineTargets } from '../src/pipelines/targets.js';
import type { ReleaseSource } from '../src/updates/release-check.js';
import { memoryDb } from './db.js';
import { shellTarget, type ShellTarget } from './pipeline-targets.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let global: string;
let dir: string;
let target: ShellTarget;
let tags: string[];

const DIGEST = `sha256:${'5'.repeat(64)}`;
const source: ReleaseSource = {
  tags: async () => tags,
  release: async (tag) => ({
    notes: `## What's new in ${tag}\n- the update check`,
    url: `https://github.com/vibemachine-hq/vibemachine/releases/tag/${tag}`,
    published_at: '2026-12-08T10:00:00Z',
    commit: null,
  }),
  commit: async () => null,
  compare: async () => null,
  // The manifest digest of the found release (VM-62); other tags are not known.
  digest: async (tag) => (tag === 'v0.5.0' ? DIGEST : null),
};

/** A master; `install` = installed with install.sh (its self-update pipeline is created at start, VM-1345). */
async function boot(opts: { install?: boolean; targets?: PipelineTargets } = {}): Promise<void> {
  await app?.close();
  db?.close();
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  global = tokens.create({ scope: 'controller:global' }).secret;
  const vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
  vault.put({ name: 'SELF_UPDATE_PASSWORD', value: 'fake-password-0001' }); // secret-scan: allow (fake)
  app = await buildApp({
    env: loadEnv({
      VIBEM_ROLE: 'master',
      ...(opts.install ? { VIBEM_INSTALL_METHOD: 'install.sh', VIBEM_INSTALL_DIR: '/opt/vibemachine' } : {}),
    }),
    logger: pino({ level: process.env.DEBUG_LOG ? 'error' : 'silent' }),
    db,
    tokens,
    vault,
    buildInfo: {
      version: '0.4.0',
      commit: null,
      dirty: null,
      built_at: null,
      image: 'ghcr.io/vibemachine-hq/vibemachine:v0.4.0',
      release: true,
    },
    releaseSource: source,
    pipelineTargets: { ssh: target, ...opts.targets },
    // Retry waits are 1 ms per second (the health step retries 5 × 10 s).
    pipelineTiming: {
      sleep: (ms, signal) =>
        new Promise((resolve) => {
          const t = setTimeout(resolve, ms / 1000);
          signal.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
        }),
    },
  });
  await app.ready();
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-master-update-'));
  target = shellTarget(dir);
  tags = ['v0.4.0', 'v0.5.0', 'latest'];
  await boot();
});
afterEach(async () => {
  await app.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const call = async (method: string, url: string, token: string, payload?: object) => {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
};

const updateItems = () => db.repos.inbox.list({ status: 'open', type: 'update' });

async function addSelfUpdate(): Promise<void> {
  const res = await call('POST', '/pipelines', owner, {
    yaml: [
      'name: self-update',
      'approval: true',
      'triggers: [{ type: manual }]',
      'rules: { concurrency: skip }',
      "vars: { TAG: '' }",
      'steps:',
      '  - name: update',
      '    target: { ssh: { host: 192.0.2.10, user: vibem, password_secret: SELF_UPDATE_PASSWORD } }',
      '    run: echo "updating to $TAG"',
    ].join('\n'),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
}

async function settled(id: string): Promise<PipelineRun> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const r = db.repos.pipelineRuns.get(id)!;
    const job = r.job_id ? db.repos.jobs.get(r.job_id) : undefined;
    if (['succeeded', 'failed'].includes(r.status) && job?.status !== 'running') return r;
    if (Date.now() > deadline) throw new Error(`run still ${r.status}`);
    await new Promise((res) => setTimeout(res, 20));
  }
}

describe('master update check (VM-1334)', () => {
  it('a newer stable release shows with its notes and one calm Updates item; nothing updates by itself', async () => {
    const before = (await call('GET', '/system/update', owner)).body as unknown as MasterUpdateStatus;
    expect(before).toMatchObject({
      check: true,
      channel: 'stable',
      auto_apply: false,
      available: false,
      latest: null,
      current: { version: '0.4.0', tag: 'v0.4.0' },
      apply: { configured: false, pipeline: 'self-update', install: null },
    });
    expect(before.apply.reason).toContain('no global pipeline "self-update"');

    const checked = await call('POST', '/system/update/check', global);
    expect(checked.status).toBe(200);
    const s = checked.body as unknown as MasterUpdateStatus;
    expect(s.available).toBe(true);
    expect(s.latest).toMatchObject({ tag: 'v0.5.0', version: '0.5.0', channel: 'stable' });
    expect(s.latest?.notes).toContain("What's new in v0.5.0");
    expect(s.checked_at).not.toBeNull();
    expect(s.next_check_at).not.toBeNull();

    const items = updateItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ dedup_key: 'updates', urgency: 'low' });
    expect(items[0]!.title).toContain('VibeMachine v0.5.0');
    expect(items[0]!.context).toContain('Update now');
    // A second check changes nothing and opens no second item.
    await call('POST', '/system/update/check', owner);
    expect(updateItems()).toHaveLength(1);
    expect(db.repos.pipelines.list(null)).toHaveLength(0);
  });

  it('Update now without a self-update pipeline is a 409 with the reason', async () => {
    await call('POST', '/system/update/check', owner);
    const res = await call('POST', '/system/update/apply', owner, {});
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).toContain('no global pipeline');
  });

  it("Update now (owner) starts the self-update pipeline with TAG; a controller's waits for the owner's card", async () => {
    await addSelfUpdate();
    await call('POST', '/system/update/check', owner);
    const started = await call('POST', '/system/update/apply', owner, {});
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    const r = started.body as unknown as MasterUpdateApplyResult;
    // The digest the check found goes with the tag (VM-62): the pipeline deploys exactly that image.
    expect(r).toMatchObject({
      tag: 'v0.5.0',
      approval_needed: false,
      run: { vars: { TAG: 'v0.5.0', DIGEST } },
    });
    const done = await settled(r.run.id);
    expect(target.calls.map((c) => [c.step, c.env.TAG, c.env.DIGEST])).toEqual([['update', 'v0.5.0', DIGEST]]);
    expect(done.created_by).toBe('owner');
    const status = (await call('GET', '/system/update', owner)).body as unknown as MasterUpdateStatus;
    expect(status.apply).toMatchObject({ configured: true, run: { id: r.run.id, tag: 'v0.5.0' } });

    const asked = await call('POST', '/system/update/apply', global, { tag: 'v0.5.0' });
    expect(asked.status, JSON.stringify(asked.body)).toBe(202);
    const a = asked.body as unknown as MasterUpdateApplyResult;
    expect(a.approval_needed).toBe(true);
    expect(a.run.vars).toEqual({ TAG: 'v0.5.0', DIGEST });
    expect(a.run.status).toBe('waiting_approval');
    expect(db.repos.inbox.list({ status: 'open', type: 'approval' }).map((i) => i.title)).toContain(
      'Run pipeline self-update?',
    );
    // One update at a time.
    const again = await call('POST', '/system/update/apply', owner, {});
    expect(again.status).toBe(409);
    expect(JSON.stringify(again.body)).toContain('already under way');
  });

  it('nothing newer: no item, apply needs a tag; a bad tag is refused', async () => {
    tags = ['v0.3.0', 'v0.4.0'];
    const s = (await call('POST', '/system/update/check', owner)).body as unknown as MasterUpdateStatus;
    expect(s.available).toBe(false);
    expect(updateItems()).toHaveLength(0);
    expect((await call('POST', '/system/update/apply', owner, {})).status).toBe(409);
    expect((await call('POST', '/system/update/apply', owner, { tag: 'v1; rm -rf /' })).status).toBe(400);
  });

  it('the channel and the check are global config', async () => {
    const patched = await call('PATCH', '/config', owner, { updates: { check: false, channel: 'prerelease' } });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    const s = (await call('GET', '/system/update', owner)).body as unknown as MasterUpdateStatus;
    expect(s).toMatchObject({ check: false, channel: 'prerelease', next_check_at: null });
    // The old name main is still accepted and reads as prerelease (VM-1360).
    const old = await call('PATCH', '/config', owner, { updates: { channel: 'main' } });
    expect(old.status, JSON.stringify(old.body)).toBe(200);
    expect(((await call('GET', '/system/update', owner)).body as unknown as MasterUpdateStatus).channel).toBe(
      'prerelease',
    );
  });

  it('runs and project controllers may not check or apply', async () => {
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const tokens = new TokenService({ repos: db.repos });
    const ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    expect((await call('GET', '/system/update', ctl)).status).toBe(200);
    expect((await call('POST', '/system/update/check', ctl)).status).toBe(403);
    expect((await call('POST', '/system/update/apply', ctl, {})).status).toBe(403);
  });

  describe('an install.sh install (VM-1345)', () => {
    /** A fake `self` target: records the actions, answers the outputs the real one writes. */
    const selfFake = (actions: string[]) => ({
      run: async (ctx: PipelineStepContext) => {
        const action = ctx.step.target.self!.action;
        actions.push(`${action}${ctx.env.TAG ? ` ${ctx.env.TAG}` : ''}`);
        if (action === 'backup') return { exit_code: 0, output: 'backup=/data/backups/b\n' };
        if (action === 'update') return { exit_code: 0, output: 'previous=v0.4.0\n' };
        return { exit_code: 0 };
      },
    });
    const httpFake = (status: number) => ({
      run: async () => ({ exit_code: status === 200 ? 0 : 1 }),
    });

    it('gets its self-update pipeline at start: Update now runs backup, update, wait and health', async () => {
      const actions: string[] = [];
      await boot({ install: true, targets: { self: selfFake(actions), http: httpFake(200) } });
      const p = db.repos.pipelines.getByName(null, 'self-update')!;
      expect(p).toMatchObject({ approval: true, created_by: 'system', project_id: null });
      expect(p.steps.map((s) => Object.keys(s.target)[0])).toEqual(['self', 'self', 'self', 'http']);
      const s = (await call('POST', '/system/update/check', owner)).body as unknown as MasterUpdateStatus;
      expect(s.apply).toMatchObject({ configured: true, install: { method: 'install.sh', dir: '/opt/vibemachine' } });
      const r = (await call('POST', '/system/update/apply', owner, {})).body as unknown as MasterUpdateApplyResult;
      const done = await settled(r.run.id);
      expect(done.status).toBe('succeeded');
      expect(actions).toEqual(['backup v0.5.0', 'update v0.5.0', 'wait v0.5.0']);
      // Deleted by the owner: not created again at the next start.
      expect((await call('DELETE', '/pipelines/self-update', owner)).status).toBe(200);
    });

    it('a failed health check after the update runs the rollback step', async () => {
      const actions: string[] = [];
      await boot({ install: true, targets: { self: selfFake(actions), http: httpFake(503) } });
      await call('POST', '/system/update/check', owner);
      const r = (await call('POST', '/system/update/apply', owner, {})).body as unknown as MasterUpdateApplyResult;
      const done = await settled(r.run.id);
      expect(done.status).toBe('failed');
      expect(actions).toEqual(['backup v0.5.0', 'update v0.5.0', 'wait v0.5.0', 'rollback v0.5.0']);
      expect(done.steps.map((x) => `${x.phase}:${x.name}:${x.status}`)).toEqual([
        'main:backup:succeeded',
        'main:update:succeeded',
        'main:wait:succeeded',
        'main:health:failed',
        'rollback:restore:succeeded',
      ]);
    });
  });
});
