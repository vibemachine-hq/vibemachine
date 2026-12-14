// Automatic retries of setup failures (task VM-1744): the classification and plan, and the run lifecycle through the
// node dispatcher — re-queued with backoff, dispatched again by the tick, tasks keep their attempts, one failed run
// after the last retry, permanent causes fail at once, the run log and the run's reason show each retry.
import type { Project, Run, Task } from '@vibem/shared';
import { Redactor } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { NodeRunDispatcher } from './dispatch.js';
import { RunLogService } from './run-log.js';
import { RunService } from './service.js';
import {
  afterRetriesReason,
  isTransientSetupFailure,
  planSetupRetry,
  SETUP_RETRY_EVENT,
  SETUP_RETRY_MAX,
} from './setup-retry.js';

const STALL =
  'clone failed (workspace): git clone stalled: no progress for 120 s while receiving the pack (stage: pack); killed';
const T0 = Date.parse('2026-12-13T15:00:00.000Z');
const min = (n: number) => n * 60_000;

describe('isTransientSetupFailure / planSetupRetry', () => {
  it('retries clone stalls and cuts, 5xx, timeouts and outside stops; not missing repos, auth or config', () => {
    for (const reason of [
      STALL,
      'clone failed: the clone step exited with 143',
      'clone failed (workspace): error: RPC failed; HTTP 502 curl 22 The requested URL returned error: 502',
      'clone failed: the clone container was stopped from outside the clone step (exit 137, SIGKILL)',
      'image: pulling ghcr.io/x/run failed: net/http: TLS handshake timeout',
      'dispatch failed: node pi is not connected',
    ]) {
      expect(isTransientSetupFailure(reason), reason).toBe(true);
    }
    for (const reason of [
      "clone failed (workspace): remote: Repository not found. fatal: repository 'https://git/x.git/' not found",
      'clone failed: fatal: Authentication failed for https://git/x.git',
      'secrets: missing secret GITEA_TOKEN',
      'image: building .vibemachine/Dockerfile failed: exit 1',
      'oom: the run exceeded its memory limit',
      '',
    ]) {
      expect(isTransientSetupFailure(reason), reason).toBe(false);
    }
  });

  it('backs off 1, 5, 15 minutes; at most 3 per run and 3 per project and cause in an hour', () => {
    const run = (n: number) =>
      ({
        mode: 'dev',
        started_at: null,
        stamps: { setup_retry: { attempts: Array.from({ length: n }, () => ({})), next_at: null } },
      }) as unknown as Run;
    expect(planSetupRetry(run(0), STALL, [], T0)).toMatchObject({
      retry: true,
      attempt: 1,
      retryAt: new Date(T0 + min(1)).toISOString(),
    });
    expect(planSetupRetry(run(1), STALL, [], T0)).toMatchObject({
      attempt: 2,
      retryAt: new Date(T0 + min(5)).toISOString(),
    });
    expect(planSetupRetry(run(2), STALL, [], T0)).toMatchObject({
      attempt: 3,
      retryAt: new Date(T0 + min(15)).toISOString(),
    });
    expect(planSetupRetry(run(3), STALL, [], T0)).toMatchObject({ retry: false, why: '3 automatic retries used' });
    // Three retries of the cause in the project within the hour (other runs): no fourth; older ones do not count.
    const recent = [T0 - min(10), T0 - min(20), T0 - min(30)].map((t) => new Date(t).toISOString());
    expect(planSetupRetry(run(0), STALL, recent, T0)).toMatchObject({ retry: false });
    expect(
      planSetupRetry(
        run(0),
        STALL,
        recent.map((t) => new Date(Date.parse(t) - min(60)).toISOString()),
        T0,
      ),
    ).toMatchObject({ retry: true });
    // A run whose agent started, and controllers, are no setup failures.
    expect(planSetupRetry({ ...run(0), started_at: '2026-12-13T14:00:00Z' }, STALL, [], T0)).toMatchObject({
      retry: false,
    });
    expect(planSetupRetry({ ...run(0), mode: 'controller' }, STALL, [], T0)).toMatchObject({ retry: false });
    expect(afterRetriesReason(STALL, 0)).toBe(STALL);
    expect(afterRetriesReason(STALL, 3)).toBe(`${STALL} (after 3 automatic retries)`);
  });
});

describe('setup retries through the node dispatcher (VM-1744)', () => {
  let mdb: MasterDatabase;
  let clock: number;
  let project: Project;
  let nodeId: string;
  let sent: string[];
  let failStart: string | null;
  let runs: RunService;
  let dispatcher: NodeRunDispatcher;
  let log: RunLogService;

  beforeEach(() => {
    clock = T0;
    mdb = memoryDb(T0);
    const now = () => clock;
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction, now });
    project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    mdb.repos.repos.create({
      provider_access: true,
      project_id: project.id,
      name: 'workspace',
      role: 'workspace',
      remote: 'http://git/a.git',
    } as never);
    nodeId = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never).id;
    sent = [];
    failStart = null;
    log = new RunLogService({ repos: mdb.repos, now });
    runs = new RunService({ db: mdb, repos: mdb.repos, events, now, runLog: log });
    dispatcher = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: {
        startRun: (_node, run) => {
          if (failStart) return Promise.reject(new Error(failStart));
          sent.push(run.id);
          return Promise.resolve();
        },
        stopRun: () => Promise.resolve(true),
      },
      runs,
      tokens: new TokenService({ repos: mdb.repos }),
      events,
      redactor: new Redactor(),
      now,
      runLog: log,
    });
    runs.setDispatcher(dispatcher);
  });
  afterEach(() => mdb.close());

  // From the node the run is on (an exit of another node is ignored).
  const exit = (run: Run, reason: string) =>
    dispatcher.onExit(run.node_id ?? nodeId, {
      type: 'run.exit',
      run_id: run.id,
      outcome: 'failed',
      reason,
      exit_code: 1,
      oom: false,
      killed: false,
      at: new Date(clock).toISOString(),
    });

  async function startedRun(): Promise<{ run: Run; task: Task }> {
    const task = mdb.repos.tasks.create({ project_id: project.id, title: 'Add a README' } as never) as Task;
    mdb.repos.tasks.update(task.id, { status: 'in_progress' } as never);
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'claude-opus-5-5',
      effort: 'medium',
      node_id: nodeId,
      task_ids: [task.id],
    } as never) as Run;
    await dispatcher.start(run);
    return { run: mdb.repos.runs.get(run.id) as Run, task };
  }
  const get = (id: string) => mdb.repos.runs.get(id) as Run;

  it('re-queues a transient setup failure, dispatches it after the backoff, and its task keeps the run and its attempts', async () => {
    const { run, task } = await startedRun();
    expect(get(run.id).status).toBe('starting');
    exit(run, STALL);
    const queued = get(run.id);
    expect(queued.status).toBe('queued');
    expect(queued.ended_at).toBeNull();
    expect(queued.reason).toBe(`setup failed, retry 1 of 3 at 15:01 UTC: ${STALL}`);
    expect(queued.stamps.setup_retry).toEqual({
      attempts: [
        {
          at: new Date(T0).toISOString(),
          reason: STALL,
          node_id: nodeId,
          retry_at: new Date(T0 + min(1)).toISOString(),
        },
      ],
      next_at: new Date(T0 + min(1)).toISOString(),
    });
    const t = mdb.repos.tasks.get(task.id)!;
    expect(t.status).toBe('in_progress');
    expect(t.attempts ?? 0).toBe(0);
    expect(mdb.repos.events.list({ type: SETUP_RETRY_EVENT }).map((e) => e.data)).toEqual([
      expect.objectContaining({ attempt: 1, max: SETUP_RETRY_MAX, cause: STALL }),
    ]);
    expect(mdb.repos.events.list({ type: 'run.ended' })).toHaveLength(0);
    // A repeated exit of the failed attempt changes nothing.
    exit(run, STALL);
    expect(get(run.id).stamps.setup_retry?.attempts).toHaveLength(1);

    // Not due yet: nothing sent. Due: sent again to its node, the wait ends.
    expect(await runs.dispatchSetupRetries()).toEqual([]);
    expect(sent).toEqual([run.id]);
    clock = T0 + min(1);
    await runs.dispatchSetupRetries();
    expect(sent).toEqual([run.id, run.id]);
    expect(get(run.id)).toMatchObject({ status: 'starting', reason: null });
    expect(get(run.id).stamps.setup_retry?.next_at).toBeNull();

    // The run log shows the failure, the retry and the new dispatch.
    const lines = log.list(run.id).map((e) => `${e.step} ${e.state} ${e.detail ?? ''}`);
    expect(lines).toContainEqual(
      expect.stringMatching(/^queued warn setup failed \(clone failed.*\): automatic retry 1 of 3 at 15:01 UTC$/),
    );
    expect(lines).toContainEqual('dispatch started automatic retry 1 of 3 to node pi');
  });

  it('after the last retry the run fails once, with the retries in its reason; its task is released', async () => {
    const { run, task } = await startedRun();
    for (const wait of [1, 5, 15]) {
      exit(get(run.id), STALL);
      expect(get(run.id).status).toBe('queued');
      clock += min(wait);
      await runs.dispatchSetupRetries();
      expect(get(run.id).status).toBe('starting');
    }
    exit(get(run.id), STALL);
    const ended = get(run.id);
    expect(ended.status).toBe('failed');
    expect(ended.reason).toBe(`${STALL} (after 3 automatic retries)`);
    expect(ended.stamps.setup_retry?.attempts).toHaveLength(3);
    expect(mdb.repos.events.list({ type: 'run.ended' })).toHaveLength(1);
    expect(mdb.repos.tasks.get(task.id)!.status).toBe('ready');
    expect(log.list(run.id).map((e) => e.detail)).toContain(
      'setup failed, no automatic retry: 3 automatic retries used',
    );
  });

  it('a permanent cause fails at once, and a stop while it waits ends it without another dispatch', async () => {
    const a = await startedRun();
    exit(
      a.run,
      "clone failed (workspace): remote: Repository not found. fatal: repository 'http://git/a.git/' not found",
    );
    expect(get(a.run.id).status).toBe('failed');
    expect(get(a.run.id).stamps.setup_retry).toBeUndefined();

    const b = await startedRun();
    exit(b.run, STALL);
    expect(get(b.run.id).status).toBe('queued');
    await runs.stop(get(b.run.id), 'owner');
    expect(get(b.run.id).status).toBe('stopped');
    clock = T0 + min(2);
    sent = [];
    await runs.dispatchSetupRetries();
    expect(sent).toEqual([]);
  });

  it('a dispatch that fails on retry is retried in turn, then the run fails', async () => {
    const { run } = await startedRun();
    exit(run, STALL);
    failStart = 'node pi is not connected';
    clock = T0 + min(1);
    await runs.dispatchSetupRetries();
    expect(get(run.id)).toMatchObject({ status: 'queued' });
    expect(get(run.id).stamps.setup_retry?.attempts.map((a) => a.reason)).toEqual([
      STALL,
      'dispatch failed: node pi is not connected',
    ]);
    clock += min(5);
    await runs.dispatchSetupRetries();
    clock += min(15);
    await runs.dispatchSetupRetries();
    expect(get(run.id)).toMatchObject({
      status: 'failed',
      reason: 'dispatch failed: node pi is not connected (after 3 automatic retries)',
    });
  });

  describe('another node when one fits (VM-1813)', () => {
    const ready = (id: string) =>
      mdb.repos.nodes.update(id, {
        status: 'ready',
        last_heartbeat: {
          at: new Date(clock).toISOString(),
          cpus: 8,
          load: [0, 0, 0],
          ram: { total_mb: 32_000, free_mb: 30_000 },
        },
      } as never);
    let deckId: string;
    beforeEach(() => {
      deckId = mdb.repos.nodes.create({ name: 'deck', url: 'http://deck', arch: 'amd64' } as never).id;
      ready(nodeId);
      ready(deckId);
    });
    const placementLines = (id: string) =>
      log
        .list(id)
        .filter((e) => e.step === 'placement' || e.step === 'dispatch')
        .map((e) => e.detail ?? '');

    it('the retry is placed again on a node where its setup did not fail, with that node fresh', async () => {
      const { run } = await startedRun();
      exit(run, STALL);
      clock = T0 + min(1);
      ready(deckId);
      await runs.dispatchSetupRetries();
      const moved = get(run.id);
      expect(moved).toMatchObject({ status: 'starting', node_id: deckId });
      expect(moved.resources).not.toBeNull();
      expect(sent).toEqual([run.id, run.id]);
      expect(placementLines(run.id)).toEqual(
        expect.arrayContaining(['setup retry moves from pi to node deck', 'automatic retry 1 of 3 to node deck']),
      );
      // It failed on both: the next retry has no other node left and stays on deck.
      exit(get(run.id), STALL);
      expect(get(run.id).stamps.setup_retry?.attempts.map((a) => a.node_id)).toEqual([nodeId, deckId]);
      clock += min(5);
      await runs.dispatchSetupRetries();
      expect(get(run.id).node_id).toBe(deckId);
      expect(placementLines(run.id)).toContainEqual(
        expect.stringMatching(/^no other node fits the setup retry, it stays on deck: /),
      );
    });

    it('a node the start named is kept; without another fitting node the run stays', async () => {
      const a = await startedRun();
      mdb.repos.runs.update(a.run.id, { stamps: { node_pinned: true } });
      exit(get(a.run.id), STALL);
      clock = T0 + min(1);
      await runs.dispatchSetupRetries();
      expect(get(a.run.id).node_id).toBe(nodeId);

      mdb.repos.nodes.update(deckId, { status: 'offline' } as never);
      const b = await startedRun();
      exit(get(b.run.id), STALL);
      clock += min(1);
      await runs.dispatchSetupRetries();
      expect(get(b.run.id)).toMatchObject({ status: 'starting', node_id: nodeId });
      expect(placementLines(b.run.id)).toContainEqual(
        expect.stringMatching(/^no other node fits the setup retry, it stays on pi: .*deck/),
      );
    });
  });
});
