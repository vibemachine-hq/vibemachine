// First-run checklist (VM-1657): steps, progress and when the first run can be started.
import { describe, expect, it } from 'vitest';
import type { Account } from '@vibem/shared';
import { loginConfirmed } from './AccountLogins.js';
import { canStartFirstRun, checklistSteps, progressText } from './FirstRunChecklist.js';

describe('first-run checklist (VM-1657)', () => {
  const none = { accounts: 0, project: null, tasks: 0, running: false, firstRun: false };
  it('walks account → project → task → first run with a progress line', () => {
    const empty = checklistSteps(none);
    expect(empty.map((s) => [s.key, s.done])).toEqual([
      ['account', false],
      ['project', false],
      ['task', false],
      ['run', false],
    ]);
    expect(progressText(empty)).toBe('0 of 4 done');
    const ready = checklistSteps({ ...none, accounts: 1, project: { name: 'Sync Music' }, tasks: 1 });
    expect(progressText(ready)).toBe('3 of 4 done');
    expect(ready[1]!.note).toBe('Sync Music');
    expect(ready[2]!.note).toBe('1 in Sync Music');
  });
  it('offers Start the first run once account, project and task exist and nothing runs', () => {
    const ready = { ...none, accounts: 1, project: { name: 'A' }, tasks: 2 };
    expect(canStartFirstRun(checklistSteps(ready), false)).toBe(true);
    expect(canStartFirstRun(checklistSteps({ ...ready, running: true }), true)).toBe(false);
    expect(checklistSteps({ ...ready, running: true })[3]!.note).toBe('running…');
    expect(canStartFirstRun(checklistSteps({ ...ready, tasks: 0 }), false)).toBe(false);
    expect(canStartFirstRun(checklistSteps({ ...ready, firstRun: true }), false)).toBe(false);
  });
});

describe('only confirmed logins count (VM-1855)', () => {
  const a = (over: Partial<Account>) =>
    ({ secret: null, state: 'ok', nodes: [], node_states: {}, ...over }) as unknown as Account;
  it('a device login closed before the code was confirmed is not a login; vault and finished node logins are', () => {
    expect(loginConfirmed(a({}))).toBe(false);
    expect(loginConfirmed(a({ nodes: ['N1'] }))).toBe(true);
    expect(loginConfirmed(a({ nodes: ['N1'], node_states: { N1: { state: 'invalid' } as never } }))).toBe(false);
    expect(loginConfirmed(a({ secret: 'VIBEM_ACCOUNT_A' }))).toBe(true);
    expect(loginConfirmed(a({ secret: 'VIBEM_ACCOUNT_A', secret_missing: true }))).toBe(false);
    expect(loginConfirmed(a({ secret: 'VIBEM_ACCOUNT_A', state: 'invalid' }))).toBe(false);
  });
  it('the account step stays open with "Login not finished" for an unconfirmed account', () => {
    const none = { accounts: 0, project: null, tasks: 0, running: false, firstRun: false };
    const step = checklistSteps({ ...none, pending: 'codex-main' })[0]!;
    expect(step).toMatchObject({ done: false, note: 'Login not finished: codex-main' });
    expect(checklistSteps({ ...none, accounts: 1, pending: 'codex-main' })[0]!.note).not.toContain('Login');
  });
});
