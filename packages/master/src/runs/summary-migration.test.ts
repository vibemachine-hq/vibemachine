// Worker run summaries leave memory (VM-1925): the data migration moves them onto their runs with one notice, and the
// next worker run's "Last <mode> run summary" comes from the runs.
import type { Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { migrateRunSummaries, runSummariesNeeded } from './summary-migration.js';
import { lastRunSummary, runSummaryText, runTag } from './summary.js';

let mdb: MasterDatabase;
let projectId: string;
beforeEach(() => {
  mdb = memoryDb();
  projectId = mdb.repos.projects.create({ slug: 'p', name: 'P' }).id;
});
afterEach(() => mdb.close());

const mkRun = (mode: Run['mode'], extra: object = {}) =>
  mdb.repos.runs.create({
    project_id: projectId,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'succeeded',
    ...extra,
  } as never) as Run;
const summary = (run: Pick<Run, 'id' | 'mode'>, body: string) =>
  mdb.repos.memory.create({
    project_id: projectId,
    kind: 'run_summary',
    title: `${run.mode} run: ${body}`,
    body,
    tags: [runTag(run.id), run.mode],
    source: 'agent',
  } as never);

describe('worker run summaries move from memory onto their runs (VM-1925)', () => {
  it('the current summary moves, every entry of a worker run is deleted, controller ones stay, one notice', () => {
    const dev = mkRun('dev');
    const old = summary(dev, 'first');
    const cur = summary(dev, 'second');
    mdb.repos.memory.update(old.id, { superseded_by: cur.id } as never);
    const test = mkRun('test');
    summary(test, 'verified VM-1');
    const ctrl = mkRun('controller');
    const kept = summary(ctrl, 'lanes planned');
    const decision = mdb.repos.memory.create({
      project_id: projectId,
      kind: 'decision',
      title: 'D',
      body: 'b',
      tags: [],
      source: 'owner',
    } as never);
    expect(runSummariesNeeded(mdb)).toBe(true);

    const report = migrateRunSummaries(mdb, () => Date.parse('2026-12-14T08:00:00Z'));
    expect(report).toMatchObject({ moved: 2, deleted: 3 });
    expect(mdb.repos.runs.summary(dev.id)).toBe('second');
    expect(mdb.repos.runs.summary(test.id)).toBe('verified VM-1');
    expect(
      mdb.repos.memory
        .list(projectId, {})
        .map((m) => m.id)
        .sort(),
    ).toEqual([kept.id, decision.id].sort());
    const notice = mdb.repos.inbox.get(report.notice_id!)!;
    expect(notice).toMatchObject({ type: 'notice', title: 'Run summaries moved out of memory: 3 entries' });
    expect(notice.context).toContain('- p: 3');
    // Idempotent.
    expect(runSummariesNeeded(mdb)).toBe(false);
    expect(migrateRunSummaries(mdb)).toEqual({ moved: 0, deleted: 0, notice_id: null });
  });

  it('a summary already on the run is kept; nothing to do means no notice', () => {
    expect(migrateRunSummaries(mdb).notice_id).toBeNull();
    const dev = mkRun('dev');
    mdb.repos.runs.setSummary(dev.id, 'on the run');
    summary(dev, 'in memory');
    expect(migrateRunSummaries(mdb)).toMatchObject({ moved: 0, deleted: 1 });
    expect(runSummaryText(mdb.repos, dev)).toBe('on the run');
  });
});

describe('the last run summary of a worker run comes from the runs (VM-1925)', () => {
  it('the newest earlier run of the mode with a summary; pipeline steps and other modes do not count', () => {
    const older = mkRun('dev', { created_at: '2026-12-14T06:00:00.000Z' });
    mdb.repos.runs.setSummary(older.id, 'older dev');
    const step = mkRun('dev', {
      created_at: '2026-12-14T06:30:00.000Z',
      pipeline_step: { pipeline_id: 'x', run_id: 'y', step: 's' },
    });
    mdb.repos.runs.setSummary(step.id, 'pipeline step');
    const test = mkRun('test', { created_at: '2026-12-14T06:40:00.000Z' });
    mdb.repos.runs.setSummary(test.id, 'a test run');
    mkRun('dev', { created_at: '2026-12-14T06:50:00.000Z' }); // no summary
    const now = mkRun('dev', { created_at: '2026-12-14T07:00:00.000Z', status: 'running' });
    expect(lastRunSummary(mdb.repos, now)).toMatchObject({ id: older.id, body: 'older dev', on: 'run' });
    expect(lastRunSummary(mdb.repos, test)).toBeNull();
  });
});
