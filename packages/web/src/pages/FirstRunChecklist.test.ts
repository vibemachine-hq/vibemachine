// First-run checklist (VM-1657): steps, progress and when the first run can be started.
import { describe, expect, it } from 'vitest';
import { TEST_NODE_LABEL } from '@vibem/shared';
import type { Account, Node } from '@vibem/shared';
import { loginConfirmed } from './AccountLogins.js';
import {
  checklistMachines,
  checklistProject,
  checklistSteps,
  nextStep,
  noReadyTask,
  progressText,
} from './FirstRunChecklist.js';

const machines = { online: 1, offline: [] };

describe('first-run checklist mirrors the wizard (VM-1657, VM-1750)', () => {
  const none = { machines, accounts: 0, project: null, tasks: 0, running: false, firstRun: false };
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
  const all = { machines, accounts: 1, project: { name: 'A' }, tasks: 1, running: false, firstRun: false };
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

describe('a machine is a step while none is online (VM-2817)', () => {
  const input = { machines, accounts: 0, project: null, tasks: 0, running: false, firstRun: false };
  const at = new Date().toISOString();
  const node = (over: Partial<Node>) =>
    ({ name: 'pi5', status: 'ready', labels: {}, last_heartbeat: { at }, ...over }) as Node;

  it('none joined, one offline, one online, a failed read', () => {
    const fresh = checklistSteps({ ...input, machines: { online: 0, offline: [] } });
    expect(fresh.map((s) => s.key)).toEqual(['setup', 'machine', 'account', 'project', 'task', 'run']);
    expect(nextStep(fresh)).toMatchObject({ key: 'machine', note: 'Agents work on a machine you add.' });
    expect(progressText(fresh)).toBe('1 of 6 done');
    expect(nextStep(checklistSteps({ ...input, machines: { online: 0, offline: ['pi5'] } }))!.note).toContain(
      'Offline: pi5.',
    );
    expect(checklistSteps(input).some((s) => s.key === 'machine')).toBe(false);
    // Unknown is no blocker: the next step is the first one known to be open.
    const failed = checklistSteps({ ...input, machines: null });
    expect(failed[1]).toMatchObject({ key: 'machine', unknown: true });
    expect(nextStep(failed)!.key).toBe('account');
  });

  it('a node that stopped reporting is offline, a cordoned one is not; test machines do not count', () => {
    expect(
      checklistMachines([
        node({ name: 'old', last_heartbeat: { at: '2026-12-01T00:00:00Z' } as Node['last_heartbeat'] }),
        node({ name: 'cordoned', status: 'cordoned' }),
        node({ name: 'tm', labels: { [TEST_NODE_LABEL]: 'tm1' } }),
      ]),
    ).toEqual({ online: 1, offline: ['old'] });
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
    const none = { machines, accounts: 0, project: null, tasks: 0, running: false, firstRun: false };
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
  it('the newest project with a task, else the newest project', () => {
    expect(checklistProject([old, newer], { A: [{ status: 'ready' }], C: [{ status: 'backlog' }] })).toBe(newer);
    expect(checklistProject([old, empty, newer], { A: [{ status: 'done' }], B: [], C: [] })).toBe(old);
    expect(checklistProject([old, empty], {})).toBe(empty);
    expect(checklistProject([], {})).toBeNull();
  });
});

describe('no ready task (VM-2691)', () => {
  const t = (key: string, status: string) => ({ key, status }) as never;

  it('names the task closest to a run and why it is held; the last step says it', () => {
    expect(noReadyTask([])).toBeNull();
    expect(noReadyTask([t('A-1', 'backlog'), t('A-2', 'ready')])).toBeNull();
    const held = noReadyTask([t('A-1', 'cancelled'), t('A-2', 'blocked'), t('A-3', 'backlog')]);
    expect(held).toMatchObject({
      task: { key: 'A-3' },
      note: 'No task is ready: A-3 is in the backlog. Reopen it (⋯) to make it ready.',
    });
    expect(noReadyTask([t('A-2', 'blocked')])!.note).toContain('A-2 is blocked');
    expect(noReadyTask([t('A-1', 'cancelled')])).toEqual({
      task: null,
      note: 'No task is ready: add one on the board.',
    });
    const input = { machines, accounts: 1, project: { name: 'Alpha' }, tasks: 1, running: false, firstRun: false };
    expect(checklistSteps({ ...input, notReady: held!.note })[4]!.note).toBe(held!.note);
    expect(checklistSteps({ ...input, running: true, notReady: held!.note })[4]!.note).toBe('running…');
  });
});
