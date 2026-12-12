// Context thresholds of work runs (VM-1679, `context_limits.<mode>`): past `warn` one steer "finish, hand over, end"
// and no new task; past `critical` a soft stop (kind `context`); a succeeded end after the warning says "context limit".
import { contextThresholds, DEFAULT_CONFIG, type Node, type Project, type Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import type { RunDispatcher, RunService } from '../src/runs/index.js';
import { checkRunDeadline } from '../src/tasks/deadline.js';
import type { HttpError } from '../src/errors.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let project: Project;
let node: Node;
let steered: { run: string; text: string }[];
let steerFails = false;

beforeAll(async () => {
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never) as Node;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
    now: () => Date.parse('2026-12-12T10:00:00.000Z'),
  });
  runs().setDispatcher({
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(true),
    steer: (run, text) => {
      if (steerFails) return Promise.reject(new Error('codex sessions take no live input'));
      steered.push({ run: run.id, text });
      return Promise.resolve();
    },
  } as RunDispatcher);
});
afterAll(async () => {
  await app.close();
  mdb.close();
});
beforeEach(() => {
  steered = [];
  steerFails = false;
});

const runs = () => (app as unknown as { runs: RunService }).runs;
const get = (id: string) => mdb.repos.runs.get(id) as Run;

function running(mode: Run['mode'], context_tokens: number | null, context_window: number | null): Run {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    node_id: node.id,
  } as never) as Run;
  return mdb.repos.runs.update(run.id, { context_tokens, context_window }) as Run;
}

describe('RunService.checkContext (VM-1679)', () => {
  it('past warn: one steer to hand over and end, stamped; no new task after it', async () => {
    const run = running('dev', 310_000, 1_000_000);
    expect(await runs().checkContext(run)).toBe('warn');
    expect(steered).toEqual([
      {
        run: run.id,
        text: expect.stringMatching(
          /Context 310k of 1000k tokens \(past the warning at 300k\): finish the current step/,
        ),
      },
    ]);
    expect(get(run.id).stamps.context_warn).toEqual({
      tokens: 310_000,
      threshold: 300_000,
      window: 1_000_000,
      at: '2026-12-12T10:00:00.000Z',
    });
    expect(mdb.repos.events.list({ type: 'run.steer', run_id: run.id } as never)[0]?.summary).toMatch(
      /context ~310000 of 1000000 tokens ≥ 300000; asked to hand over and end/,
    );
    // Once only.
    mdb.repos.runs.update(run.id, { context_tokens: 320_000 });
    expect(await runs().checkContext(get(run.id))).toBeNull();
    expect(steered).toHaveLength(1);
    // No new task: `tasks/next` and `start` of a task it has not claimed answer 409 context_limit; its own stay open.
    const refused = (() => {
      try {
        checkRunDeadline(mdb.repos, project, get(run.id), 'other-task');
        return null;
      } catch (err) {
        return err as HttpError;
      }
    })();
    expect(refused).toMatchObject({ statusCode: 409, code: 'context_limit' });
    const own = mdb.repos.runs.update(run.id, { task_ids: ['mine'] }) as Run;
    expect(() => checkRunDeadline(mdb.repos, project, own, 'mine')).not.toThrow();
  });

  it('past critical: a soft stop of kind context, not a failure', async () => {
    const run = running('dev', 650_000, 1_000_000);
    expect(await runs().checkContext(run)).toBe('critical');
    expect(steered[0]?.text).toContain('Stop now (context critical: ~650000 of 1000000 tokens ≥ 600000)');
    expect(get(run.id).stamps.soft_stop).toMatchObject({ kind: 'context', actor: 'system' });
    // Past the warning too: no new task, a succeeded end says "context limit".
    expect(get(run.id).stamps.context_warn).toMatchObject({ tokens: 650_000, threshold: 300_000 });
    expect(get(run.id).status).toBe('running');
  });

  it('caps absolute thresholds by a smaller window; below warn, controllers and chats change nothing', async () => {
    // 200k window: warn at 80 % = 160k.
    expect(await runs().checkContext(running('test', 165_000, 200_000))).toBe('warn');
    expect(await runs().checkContext(running('dev', 150_000, 200_000))).toBeNull();
    expect(await runs().checkContext(running('dev', null, 1_000_000))).toBeNull();
    expect(await runs().checkContext(running('controller', 900_000, 1_000_000))).toBeNull();
    expect(await runs().checkContext(running('chat', 900_000, 1_000_000))).toBeNull();
    expect(steered).toHaveLength(1);
    // The controllers refresh at their warning: 400k of a 1M window by default.
    expect(contextThresholds(DEFAULT_CONFIG.context_limits.controller, 1_000_000).warn).toBe(400_000);
    expect(contextThresholds(DEFAULT_CONFIG.context_limits.global_controller, 1_000_000).warn).toBe(400_000);
  });

  it("follows the project's context_limits and the transcript's context events", async () => {
    const other = mdb.repos.projects.create({ slug: 'beta', name: 'Beta' });
    mdb.repos.projects.update(other.id, {
      config_overrides: { context_limits: { dev: { warn: 0.5, critical: null } } },
    } as never);
    const run = mdb.repos.runs.create({
      project_id: other.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      node_id: node.id,
    } as never) as Run;
    app.transcripts!.ingest(node.id, run.id, [
      {
        seq: 1,
        at: '2026-12-12T10:00:00.000Z',
        line: '',
        events: [{ kind: 'context', tokens: 520_000, window: 1_000_000 }] as never,
      },
    ]);
    await expect.poll(() => get(run.id).stamps.context_warn?.threshold).toBe(500_000);
    expect(steered.map((s) => s.run)).toEqual([run.id]);
    expect(get(run.id).stamps.soft_stop).toBeUndefined();
  });

  it('a controller turn that ends past critical refreshes the session at once (VM-1681)', async () => {
    const p = mdb.repos.projects.create({ slug: 'gamma', name: 'Gamma' });
    const create = (context_tokens: number) => {
      const r = mdb.repos.runs.create({
        project_id: p.id,
        mode: 'controller',
        provider: 'claude',
        model: 'm',
        effort: 'low',
        status: 'running',
        node_id: node.id,
      } as never) as Run;
      return mdb.repos.runs.update(r.id, { context_tokens, context_window: 1_000_000 }) as Run;
    };
    // Past warn (400k) but below critical (700k): stays idle, refreshed when the next message comes.
    const warm = create(500_000);
    expect(runs().idle(warm, 'turn ended', 'system').status).toBe('idle');
    await new Promise((r) => setImmediate(r));
    expect(get(warm.id).status).toBe('idle');
    mdb.repos.runs.update(warm.id, { status: 'stopped' });
    // Past critical: refreshed right after the turn.
    const hot = create(750_000);
    runs().idle(hot, 'turn ended', 'system');
    await expect.poll(() => get(hot.id).status).toBe('stopped');
    expect(get(hot.id).reason).toBe('refreshed (automatic: context critical, ~750000 tokens ≥ 700000)');
    expect(mdb.repos.events.list({ type: 'run.refreshed', run_id: hot.id } as never)).toHaveLength(1);
  });

  it('a session without live input (Codex exec) is stamped all the same; the log says the steer was not delivered (VM-1681)', async () => {
    steerFails = true;
    const run = running('dev', 310_000, 1_000_000);
    expect(await runs().checkContext(run)).toBe('warn');
    expect(get(run.id).stamps.context_warn).toMatchObject({ tokens: 310_000, delivered: false });
    const [event] = mdb.repos.events.list({ type: 'run.steer', run_id: run.id } as never);
    expect(event?.summary).toMatch(/the steer was not delivered \(codex sessions take no live input\): no new task/);
    // Not retried on the next context report.
    expect(await runs().checkContext(get(run.id))).toBeNull();
    expect(() => checkRunDeadline(mdb.repos, project, get(run.id), 'other-task')).toThrow(/take no new task/);
  });
});
