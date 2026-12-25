import type { InboxItem } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { isControllerRequest, itemTitle, reasonAction, reasonCount, whereItGoes, withChip } from './reasons.js';

type Item = Parameters<typeof reasonAction>[0] & Partial<Pick<InboxItem, 'project'>>;
const task = { key: 'SH-198', title: 'Mobile checkout layout', status: 'waiting' } as NonNullable<
  InboxItem['tasks']
>[0];
const check: Item = {
  type: 'owner_task',
  gate: null,
  title: 'Check the checkout on a real phone',
  options: [
    { key: 'done', label: 'Done — it works' },
    { key: 'failed', label: 'Failed' },
  ],
  tasks: [task],
  run_id: '01M95H4ABCDEFGHJKMNPQRSTVW',
  created_by: 'run:01M95H4ABCDEFGHJKMNPQRSTVW',
};
const deploy: Item = {
  type: 'approval',
  gate: 'deploy',
  title: 'Deploy shop 2.4.0 to prod',
  options: [
    { key: 'approve', label: 'Approve' },
    { key: 'reject', label: 'Reject' },
  ],
  tasks: [{ ...task, key: 'SH-220', title: 'Release 2.4' }],
  run_id: '01M95K8ABCDEFGHJKMNPQRSTVW',
  created_by: 'run:01M95K8ABCDEFGHJKMNPQRSTVW',
};
const request: Item = {
  type: 'question',
  gate: null,
  title: 'Cancel SH-180? It duplicates SH-214',
  options: [
    { key: 'done', label: 'Done' },
    { key: 'declined', label: 'Declined' },
  ],
  tasks: [],
  run_id: '01M95K8ABCDEFGHJKMNPQRSTVW',
  created_by: 'run:01M95K8ABCDEFGHJKMNPQRSTVW',
};

describe('ReasonDialog texts (VM-931)', () => {
  it('owner check Failed: label, red send, screenshots', () => {
    const a = reasonAction(check, 'failed');
    expect(a).toMatchObject({
      verb: 'Failed',
      title: 'Failed: Check the checkout on a real phone',
      subtitle: 'Owner check · SH-198 Mobile checkout layout',
      label: 'What you saw (required)',
      danger: true,
      attach: true,
      chips: [],
    });
  });

  it('a wait-owner check names its task once: the title is the task’s, the key stands beside it (VM-2813)', () => {
    const c = { ...check, title: 'Owner check needed: SH-198 Mobile checkout layout' };
    expect(itemTitle(c)).toBe('Mobile checkout layout');
    expect(reasonAction(c, 'failed')).toMatchObject({
      title: 'Failed: Mobile checkout layout',
      subtitle: 'Owner check · SH-198',
      send: 'Send as failed',
    });
    // Another task's key, a title written by hand, another type: as written.
    expect(itemTitle({ ...c, title: 'Owner check needed: SH-1 Other' })).toBe('Owner check needed: SH-1 Other');
    expect(itemTitle(check)).toBe(check.title);
    expect(itemTitle({ ...c, type: 'question' })).toBe(c.title);
    expect(reasonAction(deploy, 'reject').send).toBe('Reject');
    expect(reasonAction(check, 'change').send).toBe('Send change');
  });

  it('approval Reject and controller request Decline', () => {
    expect(reasonAction(deploy, 'reject')).toMatchObject({
      title: 'Reject: Deploy shop 2.4.0 to prod',
      subtitle: 'Approval · gate deploy · SH-220 Release 2.4',
      label: 'Why (required)',
      danger: true,
      attach: false,
    });
    expect(reasonAction(deploy, 'reject').chips).toContain('Wrong target');
    expect(isControllerRequest(request)).toBe(true);
    expect(reasonAction(request, 'declined')).toMatchObject({
      verb: 'Decline',
      subtitle: 'Controller request · from run 01M95K8',
      label: 'Why not (required)',
      danger: false,
      chips: ['Not a duplicate', 'Keep it for later', 'I will do it myself'],
    });
  });

  it('counter and chips', () => {
    expect(reasonCount('')).toEqual({ ok: false, text: '0 of at least 20 characters' });
    expect(reasonCount('  Not today  ')).toEqual({ ok: false, text: '9 of at least 20 characters' });
    expect(reasonCount('x'.repeat(142))).toEqual({ ok: true, text: '142 chars' });
    expect(withChip('', 'Not a duplicate')).toBe('Not a duplicate: ');
    expect(withChip('It covers refunds', 'Keep it for later')).toBe('It covers refunds\nKeep it for later: ');
    expect(withChip('Keep it for later: x', 'Keep it for later')).toBe('Keep it for later: x');
  });

  it('where it goes: thread, the waiting run, the task', () => {
    expect(whereItGoes(check, 'failed', { status: 'running' }, 2)).toEqual([
      'the item’s thread (the screenshots go to the task)',
      'run 01M95H4 is still waiting: it gets the reason as a steer note',
      'a note on SH-198; the task goes back to ready',
    ]);
    expect(whereItGoes(check, 'failed', { status: 'succeeded' })).toEqual([
      'the item’s thread',
      'a note on SH-198; the task goes back to ready',
    ]);
    expect(whereItGoes(deploy, 'reject', { status: 'running' })[1]).toBe(
      'run 01M95K8 (waiting in vibem approve-request): exit 1 with your reason',
    );
    expect(whereItGoes({ ...request, created_by: 'controller:p1' }, 'declined', null)).toEqual([
      'the item’s thread',
      'the controller that asked reads it at its next turn',
    ]);
  });
});
