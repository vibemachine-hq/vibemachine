// First-run checklist (VM-1657): steps, progress and when the first run can be started.
import { describe, expect, it } from 'vitest';
import type { Account } from '@vibem/shared';
import { loginConfirmed } from './AccountLogins.js';
import { checklistProject, checklistSteps, progressText } from './FirstRunChecklist.js';

describe('first-run checklist mirrors the wizard (VM-1657, VM-1750)', () => {
  const none = { accounts: 0, project: null, tasks: 0, running: false, firstRun: false };
  it('walks code and password → account → project → task → ready check and first run', () => {
    const empty = checklistSteps(none);
    expect(empty.map((s) => [s.key, s.done])).toEqual([
      ['setup', true],
      ['account', false],
      ['project', false],
      ['task', false],
      ['run', false],
    ]);
    expect(progressText(empty)).toBe('1 of 5 done');
    const ready = checklistSteps({ ...none, accounts: 1, project: { name: 'Sync Music' }, tasks: 1 });
    expect(progressText(ready)).toBe('4 of 5 done');
    expect(ready[2]!.note).toBe('Sync Music');
    expect(ready[3]!.note).toBe('1 in Sync Music');
    expect(checklistSteps({ ...none, running: true })[4]!.note).toBe('running…');
    expect(
      progressText(checklistSteps({ ...none, accounts: 1, project: { name: 'A' }, tasks: 1, firstRun: true })),
    ).toBe('5 of 5 done');
  });
});

describe('a failed read is unknown, never undone (VM-2086)', () => {
  const all = { accounts: 1, project: { name: 'A' }, tasks: 1, running: false, firstRun: false };
  it('accounts failed: the account step is unknown, the others keep their state', () => {
    const steps = checklistSteps({ ...all, accounts: null, failed: 'Permission denied.' });
    expect(steps[1]).toMatchObject({ key: 'account', done: false, unknown: true });
    expect(steps[1]!.note).toBe('Could not check: Permission denied.');
    expect(steps.filter((s) => s.done).map((s) => s.key)).toEqual(['setup', 'project', 'task']);
    expect(progressText(steps)).toBe('3 of 5 done · 1 unknown');
  });
  it('projects failed: project, task and run are unknown', () => {
    const steps = checklistSteps({ ...all, project: undefined });
    expect(steps.filter((s) => s.unknown).map((s) => s.key)).toEqual(['project', 'task', 'run']);
    expect(steps[2]!.note).toBe('Could not check: the read failed');
  });
  it('tasks or runs failed: their steps are unknown', () => {
    expect(checklistSteps({ ...all, tasks: null })[3]!.unknown).toBe(true);
    expect(checklistSteps({ ...all, firstRun: null })[4]!.unknown).toBe(true);
    expect(checklistSteps(all).some((s) => s.unknown)).toBe(false);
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
    const step = checklistSteps({ ...none, pending: 'codex-main' })[1]!;
    expect(step).toMatchObject({ done: false, note: 'Login not finished: codex-main' });
    expect(checklistSteps({ ...none, accounts: 1, pending: 'codex-main' })[1]!.note).not.toContain('Login');
  });
});

describe('the checklist keeps the project it works on (VM-2071)', () => {
  const old = { id: 'A', created_at: '2026-12-01T00:00:00Z' };
  const empty = { id: 'B', created_at: '2026-12-02T00:00:00Z' };
  const newer = { id: 'C', created_at: '2026-12-03T00:00:00Z' };
  it('a newer empty project does not replace the one with a task', () => {
    expect(checklistProject([old, empty], { A: [{ status: 'ready' }], B: [] })).toBe(old);
    expect(checklistProject([empty, old], { A: [{ status: 'backlog' }] })).toBe(old);
  });
  it('a project with a ready task comes first, then the newest with a task, else the newest', () => {
    expect(checklistProject([old, newer], { A: [{ status: 'ready' }], C: [{ status: 'backlog' }] })).toBe(old);
    expect(checklistProject([old, newer], { A: [{ status: 'backlog' }], C: [{ status: 'backlog' }] })).toBe(newer);
    expect(checklistProject([old, empty], {})).toBe(empty);
    expect(checklistProject([], {})).toBeNull();
  });
});
