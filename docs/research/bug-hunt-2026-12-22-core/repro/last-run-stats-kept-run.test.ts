// VM-2222: `GET /runs/stats` (runs/stamps.ts groupRuns) does not know sessions kept on a usage limit (VM-1677).
// A work run that waits as `idle` for the reset is counted in `other` = "other ended outcomes", so it lowers the success
// rate while it waits; a run that was resumed is timed from its last segment only, so hours of work count as a "quick
// end" and drop out of `duration_ms`. Expected: schemas/run.ts RunGroup and API.md /runs/stats ("ended within a minute
// of their start", "started to ended"), the first start in `stamps.first_started_at` (VM-2040), kept = not ended (VM-1794).
import { RunStats } from '../../../../packages/shared/src/index.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestMaster, type TestMaster } from '../../../../packages/cli/test/master.js';

let m: TestMaster;
beforeAll(async () => {
  m = await startTestMaster();
});
afterAll(async () => {
  await m.close();
});

let n = 0;
async function statsOf(over: { status: string; started_at: string; ended_at: string | null; first?: string }) {
  const project = m.db.repos.projects.create({ slug: `shop${++n}`, name: 'Shop' });
  const run = m.db.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'high',
    task_ids: [],
  } as never);
  m.db.repos.runs.update(run.id, {
    status: over.status,
    started_at: over.started_at,
    ended_at: over.ended_at,
    stamps: { first_started_at: over.first ?? over.started_at },
  } as never);
  const res = await m.app.inject({
    url: `/api/v1/runs/stats?group_by=mode&project=${project.slug}`,
    headers: { authorization: `Bearer ${m.owner}` },
  });
  expect(res.statusCode, res.body).toBe(200);
  return RunStats.parse(res.json()).groups[0]!;
}

describe('VM-2222 run statistics and runs kept on a usage limit', () => {
  it('control: an ended run of two hours is one succeeded run, no quick end', async () => {
    const g = await statsOf({
      status: 'succeeded',
      started_at: '2026-12-20T08:00:00.000Z',
      ended_at: '2026-12-20T10:00:00.000Z',
    });
    expect(g).toMatchObject({ succeeded: 1, other: 0, duration_ms: 7_200_000, quick_ends: { runs: 0, limited: 0 } });
  });

  it('a run that waits for the reset of its usage limit has not ended', async () => {
    const g = await statsOf({ status: 'idle', started_at: '2026-12-20T08:00:00.000Z', ended_at: null });
    expect(g.other, 'other ended outcomes').toBe(0);
  });

  it('a run of two hours that finished 40 s after its resume is no quick end', async () => {
    const g = await statsOf({
      status: 'succeeded',
      first: '2026-12-20T08:00:00.000Z',
      started_at: '2026-12-20T13:00:00.000Z',
      ended_at: '2026-12-20T13:00:40.000Z',
    });
    expect(g.succeeded).toBe(1);
    expect(g.quick_ends?.runs ?? 0, 'ended within a minute of their start').toBe(0);
  });
});
