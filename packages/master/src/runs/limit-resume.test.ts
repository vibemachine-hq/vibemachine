import type { Account, Run } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import {
  isLimitKept,
  LIMIT_KEEP_MAX_MS,
  LIMIT_RESUME_RETRY_MS,
  LimitedSessions,
  limitResumeMessage,
  type LimitedSessionsOptions,
} from './limit-resume.js';

const acc = (id: string, extra: Partial<Account> = {}) =>
  ({
    id,
    name: `claude-${id}`,
    provider: 'claude',
    secret: null,
    state: 'ok',
    limited_until: null,
    ...extra,
  }) as Account;

const kept = (id: string, extra: Partial<Run> = {}) =>
  ({
    id,
    mode: 'dev',
    status: 'idle',
    takeover: false,
    provider: 'claude',
    project_id: 'P',
    node_id: 'N',
    session_ref: `S-${id}`,
    account_id: 'a',
    ...extra,
  }) as Run;

/** A world of kept runs and accounts; `usable` = the account ids that can serve now. */
function world(runs: Run[], accounts: Account[], usable: Set<string>, opts: Partial<LimitedSessionsOptions> = {}) {
  let now = Date.parse('2026-12-12T10:00:00Z');
  const resumed: { id: string; to: string | null; message: string }[] = [];
  const expired: { id: string; reason: string }[] = [];
  const sessions = new LimitedSessions({
    idle: () => runs,
    account: (id) => accounts.find((a) => a.id === id),
    usable: (a) => usable.has(a.id),
    another: (_run, current) => accounts.find((a) => a.id !== current?.id && usable.has(a.id)) ?? null,
    connected: () => true,
    resume: (run, message, moveTo) => {
      resumed.push({ id: run.id, to: moveTo?.id ?? null, message });
      return Promise.resolve();
    },
    expire: (run, reason) => {
      expired.push({ id: run.id, reason });
    },
    now: () => now,
    ...opts,
  });
  return { sessions, resumed, expired, advance: (ms: number) => (now += ms) };
}

describe('LimitedSessions (VM-1677)', () => {
  it('isLimitKept: idle work runs only — not controller/chat sessions, not taken-over runs', () => {
    expect(isLimitKept(kept('r'))).toBe(true);
    expect(isLimitKept(kept('r', { status: 'running' }))).toBe(false);
    expect(isLimitKept(kept('r', { mode: 'chat' }))).toBe(false);
    expect(isLimitKept(kept('r', { mode: 'controller' }))).toBe(false);
    expect(isLimitKept(kept('r', { takeover: true }))).toBe(false);
  });

  it('waits while every account is limited, resumes on its own account after the reset', async () => {
    const usable = new Set<string>();
    const w = world([kept('r1')], [acc('a', { state: 'limited' })], usable);
    expect(await w.sessions.tick()).toEqual([]);
    usable.add('a');
    expect(await w.sessions.tick()).toEqual(['r1']);
    expect(w.resumed).toEqual([{ id: 'r1', to: null, message: limitResumeMessage(null) }]);
    expect(w.resumed[0]!.message).toMatch(/limit reset.*Continue the task where you stopped; do not start it over/s);
  });

  it('moves to another usable account of the provider while its own is still limited', async () => {
    const w = world([kept('r1')], [acc('a', { state: 'limited' }), acc('b')], new Set(['b']));
    expect(await w.sessions.tick()).toEqual(['r1']);
    expect(w.resumed[0]).toMatchObject({ id: 'r1', to: 'b' });
    expect(w.resumed[0]!.message).toContain('moved to account claude-b');
  });

  it('ignores interactive idle sessions; skips runs whose node is gone or that have no session', async () => {
    const runs = [
      kept('chat', { mode: 'chat' }),
      kept('away', { node_id: 'gone' }),
      kept('blind', { session_ref: null }),
    ];
    const w = world(runs, [acc('a')], new Set(['a']), { connected: (id) => id !== 'gone' });
    expect(await w.sessions.tick()).toEqual([]);
    expect(w.resumed).toEqual([]);
  });

  it('a failed resume is retried after the retry time, not on every tick', async () => {
    let fail = true;
    const tries: string[] = [];
    const w = world([kept('r1')], [acc('a')], new Set(['a']), {
      resume: (run) => {
        tries.push(run.id);
        return fail ? Promise.reject(new Error('node busy')) : Promise.resolve();
      },
    });
    expect(await w.sessions.tick()).toEqual([]);
    expect(await w.sessions.tick()).toEqual([]);
    expect(tries).toEqual(['r1']);
    fail = false;
    w.advance(LIMIT_RESUME_RETRY_MS);
    expect(await w.sessions.tick()).toEqual(['r1']);
  });

  it('ends a session nobody could resume within the keep time `limited`, with the reset in the reason', async () => {
    const w = world([kept('r1')], [acc('a', { state: 'limited', limited_until: '2026-12-19T10:00:00Z' })], new Set());
    await w.sessions.tick();
    w.advance(LIMIT_KEEP_MAX_MS - 1);
    await w.sessions.tick();
    expect(w.expired).toEqual([]);
    w.advance(1);
    await w.sessions.tick();
    expect(w.expired).toEqual([
      {
        id: 'r1',
        reason:
          'usage limit: the kept session could not resume within 36 h: no claude account could resume it (claude-a limited until ' +
          '2026-12-19T10:00:00Z)',
      },
    ]);
  });
});
