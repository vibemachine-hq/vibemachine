// VM-1993: the 36 h end of a kept limited session (VM-1677) is timed from when *this master process* first saw the run
// (LimitedSessions.since, in memory), so every master restart (self-update, nightly image) starts it again: with a
// restart every < 36 h a session kept on a weekly limit holds its tasks until the reset, days later.
// Expected (SPEC "Kept sessions on a limit (VM-1677)"): "a run no account could resume within 36 h ends `limited` as
// before (its tasks back to the queue)"; VM-1677: "so a long (weekly) limit does not hold them for days". The run's
// own `run.idle` time is stored and survives a restart.
import type { Account, Run } from '@vibem/shared';
import { expect, it } from 'vitest';
import { LIMIT_KEEP_MAX_MS, LimitedSessions } from '../../../../packages/master/src/runs/limit-resume.js';

it('a session kept for more than 36 h ends limited even when the master restarted meanwhile', async () => {
  const keptAt = Date.parse('2026-12-15T10:00:00Z');
  let now = keptAt;
  const run = {
    id: 'r1',
    mode: 'dev',
    status: 'idle',
    takeover: false,
    provider: 'claude',
    project_id: 'P',
    node_id: 'N',
    session_ref: 'S1',
    account_id: 'a',
    // The run went idle (kept) at keptAt: stored on the run and in its `run.idle` event.
    updated_at: new Date(keptAt).toISOString(),
  } as unknown as Run;
  const weekly = { id: 'a', name: 'claude-a', state: 'limited', limited_until: '2026-12-20T10:00:00Z' } as Account;
  const expired: string[] = [];
  const master = () =>
    new LimitedSessions({
      idle: () => [run],
      account: () => weekly,
      usable: () => false,
      another: () => null,
      connected: () => true,
      resume: () => Promise.resolve(),
      expire: (r) => void expired.push(r.id),
      now: () => now,
    });

  let m = master();
  await m.tick();
  // The master restarts 30 h later (an update), and again 30 h after that.
  now += 30 * 3600_000;
  m = master();
  await m.tick();
  now += 30 * 3600_000;
  m = master();
  await m.tick();

  // 60 h kept, far past the 36 h end.
  expect(now - keptAt).toBeGreaterThan(LIMIT_KEEP_MAX_MS);
  expect(expired, 'kept 60 h across two restarts and never ended').toEqual(['r1']);
});
