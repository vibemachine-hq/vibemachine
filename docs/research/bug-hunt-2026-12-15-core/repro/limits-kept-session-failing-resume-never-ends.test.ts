// VM-1993: a kept limited session (VM-1677) whose resume keeps failing (the node refuses the run.start, e.g. its kept
// dir is gone or the node refuses starts) is retried every 5 min for ever: LimitedSessions.tick checks the 36 h end only
// when no account is usable, never after failed resumes, so the run holds its tasks indefinitely (needs the owner).
// Expected (SPEC "Kept sessions on a limit (VM-1677)"): "A failed resume is retried after 5 min; a run no account could
// resume within 36 h ends `limited` as before (its tasks back to the queue …)".
import type { Account, Run } from '@vibem/shared';
import { expect, it } from 'vitest';
import {
  LIMIT_KEEP_MAX_MS,
  LIMIT_RESUME_RETRY_MS,
  LimitedSessions,
} from '../../../../packages/master/src/runs/limit-resume.js';

it('a kept session whose every resume fails ends limited after 36 h instead of being retried for ever', async () => {
  let now = Date.parse('2026-12-15T10:00:00Z');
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
  } as unknown as Run;
  const account = { id: 'a', name: 'claude-a', state: 'ok', limited_until: null } as Account;
  const expired: string[] = [];
  let tries = 0;
  const sessions = new LimitedSessions({
    idle: () => (expired.length ? [] : [run]),
    account: () => account,
    usable: () => true,
    another: () => null,
    connected: () => true,
    resume: () => {
      tries++;
      return Promise.reject(new Error('node refused the start: no kept session dir for run r1'));
    },
    expire: (r) => void expired.push(r.id),
    now: () => now,
  });
  // 40 h of ticks every 5 minutes (the retry interval).
  for (let t = 0; t <= 40 * 3600_000; t += LIMIT_RESUME_RETRY_MS) {
    await sessions.tick();
    now += LIMIT_RESUME_RETRY_MS;
  }
  expect(tries).toBeGreaterThan(LIMIT_KEEP_MAX_MS / LIMIT_RESUME_RETRY_MS);
  expect(expired, `${tries} failed resumes over 40 h, never ended`).toEqual(['r1']);
});
