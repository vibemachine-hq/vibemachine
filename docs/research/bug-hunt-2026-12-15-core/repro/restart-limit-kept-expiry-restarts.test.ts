// VM-1993: LimitedSessions measures the 36 h keep limit of a session kept on a usage limit (VM-1677) from when *this
// master process* first saw it (`since`, in memory). Every master restart starts the clock again, so on a master that
// restarts more often than every 36 h (each update/deploy) a run whose accounts stay limited (a weekly limit) is never
// expired and holds its tasks for days. Expected (SPEC §6.4 VM-1677): "a run no account could resume within 36 h ends
// `limited` as before (its tasks back to the queue …)"; limit-resume.ts: "so a long (weekly) limit does not hold them
// for days".
import type { Account, Run } from '@vibem/shared';
import { expect, it } from 'vitest';
import { LIMIT_KEEP_MAX_MS, LimitedSessions } from '../../../../packages/master/src/runs/limit-resume.js';

it('a kept session no account can resume ends after 36 h although the master restarted in between', async () => {
  const keptAt = Date.parse('2026-12-12T10:00:00Z');
  let now = keptAt;
  // Kept on its limit at keptAt (the idle transition is on the run row).
  const run = {
    id: 'r1',
    mode: 'dev',
    status: 'idle',
    takeover: false,
    provider: 'claude',
    project_id: 'P',
    node_id: 'N',
    session_ref: 'S-r1',
    account_id: 'a',
    updated_at: new Date(keptAt).toISOString(),
    ended_at: null,
  } as unknown as Run;
  const account = { id: 'a', name: 'claude-a', provider: 'claude', state: 'limited', limited_until: '2026-12-18T00:00:00Z' } as Account;
  const expired: string[] = [];
  const master = () =>
    new LimitedSessions({
      idle: () => (expired.length ? [] : [run]),
      account: () => account,
      usable: () => false,
      another: () => null,
      connected: () => true,
      resume: () => Promise.resolve(),
      expire: (r) => void expired.push(r.id),
      now: () => now,
    });

  const first = master();
  await first.tick(); // the kept run is seen
  now += 20 * 3600_000;
  await first.tick();
  // A master update 20 h after the keep; the new process ticks every minute.
  const second = master();
  await second.tick();
  now = keptAt + LIMIT_KEEP_MAX_MS + 60 * 60_000; // 37 h after the keep
  await second.tick();
  expect(expired).toEqual(['r1']);
});
