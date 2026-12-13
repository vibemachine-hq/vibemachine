// VM-1721: `vibem run wait <id>` (and POST /wait, `run --wait`) treats `idle` as ended for every run. Since VM-1677 a
// WORK run kept on a usage limit is `idle` too (SPEC "Kept sessions on a limit": its tasks stay with it, it resumes
// after the reset) — it has not ended. The master's own ENDED_RUN_STATUSES (runs/service.ts) leaves `idle` out.
import { describe, expect, it } from 'vitest';
import { checkWait } from '../../../../packages/shared/src/wait.js';
import { ENDED_RUN_STATUSES } from '../../../../packages/master/src/runs/service.js';
import { isLimitKept } from '../../../../packages/master/src/runs/limit-resume.js';

const keptDevRun = { id: 'run-1', status: 'idle', mode: 'dev', takeover: null, task_id: null };
const fetchRun = async () => keptDevRun;

describe('run wait on a dev run kept on a usage limit (VM-1677)', () => {
  it('the master itself counts it as not ended (sanity)', () => {
    expect(isLimitKept(keptDevRun as never)).toBe(true);
    expect(ENDED_RUN_STATUSES.has('idle')).toBe(false);
  });
  it('`run wait` (until ended) keeps waiting instead of answering reached', async () => {
    const r = await checkWait({ kind: 'run', id: 'run-1' }, fetchRun);
    expect(r.outcome).toBe('pending');
  });
  it('`run wait --until running` is not "never" for a session that will resume', async () => {
    const r = await checkWait({ kind: 'run', id: 'run-1', until: 'running' }, fetchRun);
    expect(r.outcome).toBe('pending');
  });
});
