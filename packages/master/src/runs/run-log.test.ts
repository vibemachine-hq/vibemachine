// Run system log (task VM-54): entries with durations, redaction, fix hints, text form; the master's own steps of a
// run (queued, placement, dispatch, end) through RunService.
import { randomBytes } from 'node:crypto';
import { OOM_CHILD_NOTE, type EventEnvelope, type Node, type Project, type Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { AccountService } from '../accounts/index.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { Redactor } from '../redact.js';
import { SecretVault } from '../secrets/vault.js';
import { formatDuration, RunLogService, runLogText } from './run-log.js';
import { cpusText, RunService } from './service.js';

let mdb: MasterDatabase;
let events: EventBus;
let redactor: Redactor;
let log: RunLogService;
let project: Project;
let now: number;

beforeEach(() => {
  mdb = memoryDb();
  redactor = new Redactor();
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction, redactor });
  now = Date.parse('2026-11-29T10:00:00.000Z');
  log = new RunLogService({ repos: mdb.repos, events, redact: (t) => redactor.redactString(t), now: () => now });
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
});
afterEach(() => mdb.close());

const mkRun = () =>
  mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
  } as never) as Run;

describe('RunLogService (task VM-54)', () => {
  it('a clone container stopped from outside gets no remotes hint (VM-1568)', () => {
    const run = mkRun();
    const stopped =
      'clone failed: the clone container was stopped from outside the clone step (exit 143, SIGTERM) — by a docker stop';
    const hint = log.record(run.id, { step: 'workspace', state: 'failed', detail: stopped })!.hint;
    expect(hint).toMatch(/Not a repo problem.*docker\.orphan_stopped/);
  });

  it('ends a started step with its duration, redacts output and detail, hints failed steps, streams live', () => {
    const run = mkRun();
    const live: EventEnvelope[] = [];
    events.subscribe((e) => void live.push(e));
    redactor.addSecret('s3cr3t-token-value');
    log.record(run.id, { step: 'workspace', state: 'started', source: 'node' });
    now += 2500;
    const failed = log.record(run.id, {
      step: 'workspace',
      state: 'failed',
      source: 'node',
      detail: 'clone of\n lib',
      output: 'fatal: could not read from remote repository (token s3cr3t-token-value)',
    })!;
    expect(failed).toMatchObject({
      step: 'workspace',
      state: 'failed',
      duration_ms: 2500,
      source: 'node',
      detail: 'clone of lib',
      hint: expect.stringMatching(/repo remotes/),
    });
    expect(failed.output).not.toContain('s3cr3t-token-value');
    // A step's own default hint when the error names nothing specific; explicit null keeps none.
    expect(log.record(run.id, { step: 'container', state: 'failed', output: 'exit 125' })!.hint).toMatch(/Docker/);
    expect(log.record(run.id, { step: 'end', state: 'failed', detail: 'agent exited 1', hint: null })!.hint).toBe(null);
    expect(log.record(run.id, { step: 'queued', state: 'info' })!.duration_ms).toBeNull();
    expect(log.list(run.id).map((e) => e.step)).toEqual(['workspace', 'workspace', 'container', 'end', 'queued']);
    expect(live.filter((e) => e.type === 'run.log')).toHaveLength(5);
    expect(live.find((e) => e.type === 'run.log')?.data).toMatchObject({
      run_id: run.id,
      entry: { step: 'workspace' },
    });
    // Live-only: not in the audit log.
    expect(mdb.repos.events.list({ type: 'run.log' })).toHaveLength(0);
    expect(log.record('01JNOTARUN000000000000000X', { step: 'queued', state: 'info' })).toBeNull();
  });

  it('keeps the tail of long output and renders the log as text', () => {
    const run = mkRun();
    const long = `${'x'.repeat(9000)}END`;
    const e = log.record(run.id, { step: 'image', state: 'warn', output: long })!;
    expect(e.output!.length).toBe(8000);
    expect(e.output!.endsWith('END')).toBe(true);
    const text = runLogText([
      { ...e, output: 'line 1\nline 2', at: '2026-11-29T10:00:00.000Z', duration_ms: 61_500, detail: 'pull' },
    ]);
    expect(text).toBe('2026-11-29T10:00:00.000Z  image warn (1 min 2 s)        pull\n    | line 1\n    | line 2\n');
    expect(formatDuration(450)).toBe('450 ms');
    expect(formatDuration(1500)).toBe('1.5 s');
  });

  it('the master records queued, placement, dispatch and end of a run (RunService)', async () => {
    const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
    vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' });
    const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events });
    accounts.create(
      { provider: 'claude', name: 'claude-main', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
      'owner',
    );
    const n = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
    const pi = mdb.repos.nodes.update(n.id, { status: 'ready' as Node['status'] })!;
    const svc = new RunService({
      db: mdb,
      repos: mdb.repos,
      accounts,
      events,
      runLog: log,
      connectedNodes: () => [pi],
    });
    svc.setDispatcher({
      start: () => Promise.reject(new Error('node pi is not connected')),
      stop: () => Promise.resolve(),
    } as never);
    const run = await svc.start(project, { mode: 'dev' }, 'owner');
    expect(run.status).toBe('failed');
    const entries = log.list(run.id);
    expect(entries.map((e) => `${e.step}:${e.state}`)).toEqual([
      'queued:info',
      'placement:ok',
      'placement:warn', // the node reports no per-run max yet: automatic limits use the fixed fallback (VM-130)
      'dispatch:started',
      'dispatch:failed',
      'end:failed',
    ]);
    expect(entries[1]!.detail).toMatch(/^node pi; claude .*; account claude-main/);
    // Fallback limits are 2 CPUs; the singular reads '1 CPU' (VM-623).
    expect(entries[2]!.detail).toMatch(/^limits 2 CPUs, 3072 MB .*; requests [\d.]+ CPUs?, /);
    expect(entries[4]).toMatchObject({ output: 'node pi is not connected', hint: expect.stringMatching(/node/) });
    expect(entries[5]!.detail).toMatch(/^failed: dispatch failed: node pi is not connected \(by system\)/);
  });

  it('CPU amounts read 1 CPU and 2 CPUs (VM-623)', () => {
    expect([cpusText(1), cpusText(0.1), cpusText(2)]).toEqual(['1 CPU', '0.1 CPUs', '2 CPUs']);
  });

  it('a succeeded run during which a process was killed for memory ends with a warning (VM-313)', () => {
    const svc = new RunService({ db: mdb, repos: mdb.repos, events, runLog: log });
    const oom = mkRun();
    svc.end(oom, 'succeeded', `${OOM_CHILD_NOTE}; git: none`, 'node:pi');
    expect(log.list(oom.id).at(-1)).toMatchObject({ step: 'end', state: 'warn' });
    expect(log.list(oom.id).at(-1)!.detail).toContain('killed for memory');
    const plain = mkRun();
    svc.end(plain, 'succeeded', 'agent finished', 'node:pi');
    expect(log.list(plain.id).at(-1)).toMatchObject({ step: 'end', state: 'ok' });
  });

  it('a lost run ends with a failed step, red like a failed run (VM-1238); a stopped one warns', () => {
    const svc = new RunService({ db: mdb, repos: mdb.repos, events, runLog: log });
    const lost = mkRun();
    svc.end(lost, 'lost', 'node pi unreachable for 10 min; the session is gone', 'system');
    expect(log.list(lost.id).at(-1)).toMatchObject({ step: 'end', state: 'failed' });
    const stopped = mkRun();
    svc.end(stopped, 'stopped', 'stopped by the owner', 'owner');
    expect(log.list(stopped.id).at(-1)).toMatchObject({ step: 'end', state: 'warn' });
  });
});
