// A run's limit is fixed at its start (task VM-171): the start line, the deadline, and the drift line on a config change.
import type { Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { checkRunDeadline } from '../tasks/deadline.js';
import { LimitDrift, limitLine, runLimit, utcTime } from './limit-drift.js';
import { RunLogService } from './run-log.js';

let mdb: MasterDatabase;
let log: RunLogService;
let drift: LimitDrift;
let project: Project;
let now: number;
const START = '2026-11-29T15:33:00.000Z';

beforeEach(() => {
  mdb = memoryDb();
  now = Date.parse('2026-11-29T16:00:00.000Z');
  log = new RunLogService({ repos: mdb.repos, now: () => now });
  drift = new LimitDrift({ repos: mdb.repos, runLog: log, now: () => now });
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
});
afterEach(() => mdb.close());

function mkRun(extra: Record<string, unknown> = {}, projectId = project.id): Run {
  const r = mdb.repos.runs.create({
    project_id: projectId,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
  } as never) as Run;
  return mdb.repos.runs.update(r.id, {
    status: 'running',
    started_at: START,
    stamps: { max_run_minutes: 120 },
    ...extra,
  } as never) as Run;
}
const lines = (run: Run) => mdb.repos.runLog.list(run.id).map((e) => e.detail);
const changed = (paths: string[], layer = 'global', project_id?: string) =>
  drift.onEvent({ type: 'config.changed', ...(project_id ? { project_id } : {}), data: { layer, paths } });

describe('run limit fixed at start (task VM-171)', () => {
  it('the start line: limit, source and deadline; the owner’s live change wins', () => {
    const run = mkRun();
    expect(runLimit(run)).toEqual({ minutes: 120, source: 'config at start', ends_at: Date.parse(START) + 7_200_000 });
    expect(limitLine(run, now)).toBe('limit 120 min (config at start) · ends 17:33 UTC');
    const owner = { ...run, control: { ...run.control, max_run_minutes: 240 } } as Run;
    expect(limitLine(owner, now)).toBe('limit 240 min (set by the owner) · ends 19:33 UTC');
    expect(limitLine({ ...run, stamps: { ...run.stamps, max_run_minutes: null } }, now)).toBeNull();
    expect(utcTime(Date.parse('2026-11-30T01:10:00.000Z'), now)).toBe('2026-11-30 01:10 UTC');
  });

  it('a global change of the mode’s limit: a line on its running runs, deadline unchanged; other modes and ended runs not', () => {
    const dev = mkRun();
    const test = mkRun({ mode: 'test' });
    const ended = mkRun({ status: 'succeeded' });
    const older = mkRun({ stamps: { max_run_minutes: null } });
    mdb.repos.config.put({ modes: { dev: { max_run_minutes: 240 } } });
    changed(['modes.dev.max_run_minutes']);
    expect(lines(dev)).toEqual([
      'Config changed after this run started: modes.dev.max_run_minutes 120 → 240 min — applies to the next runs; this run ends at 17:33 UTC',
    ]);
    expect(lines(test)).toEqual([]);
    expect(lines(ended)).toEqual([]);
    expect(lines(older)).toEqual([]);
    // Unrelated paths do nothing; back to the start value says so.
    changed(['budget.daily_usd']);
    mdb.repos.config.put({});
    changed(['modes']);
    expect(lines(dev).at(-1)).toBe(
      'Config changed after this run started: modes.dev.max_run_minutes is 120 min again, as at its start — this run ends at 17:33 UTC',
    );
    expect(lines(dev)).toHaveLength(2);
  });

  it('a project change reaches only that project’s runs; the owner’s limit is named', () => {
    const other = mdb.repos.projects.create({ slug: 'beta', name: 'Beta' });
    const mine = mkRun({ control: { paused_at: null, max_run_minutes: 300, cpus: null, memory_mb: null } });
    const theirs = mkRun({}, other.id);
    mdb.repos.projects.update(project.id, { config_overrides: { modes: { dev: { max_run_minutes: 60 } } } });
    changed(['modes.dev.max_run_minutes'], 'project', project.id);
    expect(lines(mine)).toEqual([
      'Config changed after this run started: modes.dev.max_run_minutes 120 → 60 min — applies to the next runs; this run ends at 20:33 UTC (the owner set its limit to 300 min)',
    ]);
    expect(lines(theirs)).toEqual([]);
  });

  it('too_late_in_run counts the limit at start, not today’s config', () => {
    const run = mkRun();
    // 27 min in of 120: plenty left, although the config now says 30 min.
    mdb.repos.config.put({ modes: { dev: { max_run_minutes: 30 } } });
    expect(() => checkRunDeadline(mdb.repos, project, run, null, now)).not.toThrow();
    // 110 min in: 10 left of the 120 at start.
    expect(() => checkRunDeadline(mdb.repos, project, run, null, Date.parse(START) + 110 * 60_000)).toThrow(
      /10 min left in this run/,
    );
  });
});
