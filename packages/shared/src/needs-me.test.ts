import { describe, expect, it } from 'vitest';
import {
  acceptAllIds,
  chatRequestNeedsMe,
  compareNeedsMe,
  inboxAccept,
  inboxNeedsMe,
  inboxRecommended,
} from './needs-me.js';

const YES_NO = [
  { key: 'a', label: 'Yes' },
  { key: 'b', label: 'No' },
];
const item = (over: object = {}) => ({
  type: 'question' as const,
  status: 'open' as const,
  options: YES_NO,
  default_option: 'a',
  gate: null,
  ...over,
});

describe("'Needs me' rules (VM-1752)", () => {
  it('takes open owner actions only: no notices, digests, updates, stale or muted items', () => {
    expect(inboxNeedsMe(item())).toBe(true);
    expect(inboxNeedsMe(item({ type: 'owner_task' }))).toBe(true);
    for (const type of ['notice', 'digest', 'update']) expect(inboxNeedsMe(item({ type })), type).toBe(false);
    expect(inboxNeedsMe(item({ status: 'answered' }))).toBe(false);
    expect(inboxNeedsMe(item({ stale_reason: 'task done' }))).toBe(false);
    const now = Date.parse('2026-12-13T12:00:00Z');
    expect(inboxNeedsMe(item({ type: 'health', muted_until: '2026-12-13T13:00:00Z' }), now)).toBe(false);
    expect(inboxNeedsMe(item({ type: 'health', muted_until: '2026-12-13T11:00:00Z' }), now)).toBe(true);
  });

  it('takes pending chat requests the owner answers, not progress cards, follow-ups or tables', () => {
    expect(chatRequestNeedsMe({ state: 'pending', kind: 'plan' })).toBe(true);
    expect(chatRequestNeedsMe({ state: 'pending', kind: 'owner_action' })).toBe(true);
    expect(chatRequestNeedsMe({ state: 'answered', kind: 'plan' })).toBe(false);
    for (const kind of ['progress', 'follow_up', 'table', 'chart', 'files'] as const) {
      expect(chatRequestNeedsMe({ state: 'pending', kind }), kind).toBe(false);
    }
  });

  it('accept-all never takes approvals (gated or not), owner checks or a recommendation that says no', () => {
    expect(inboxAccept(item())).toEqual({ accept: true, skip: null });
    expect(
      inboxAccept(item({ type: 'assumption', options: [{ key: 'ok', label: 'OK' }], default_option: 'ok' })).accept,
    ).toBe(true);
    const approve = [
      { key: 'approve', label: 'Approve' },
      { key: 'reject', label: 'Reject' },
    ];
    expect(
      inboxAccept(item({ type: 'approval', gate: 'deploy', options: approve, default_option: 'approve' })).accept,
    ).toBe(false);
    expect(inboxAccept(item({ type: 'approval', options: approve, default_option: 'approve' })).accept).toBe(false);
    const done = [
      { key: 'done', label: 'Done' },
      { key: 'failed', label: 'Failed' },
    ];
    expect(inboxAccept(item({ type: 'owner_task', options: done, default_option: 'done' }))).toEqual({
      accept: false,
      skip: 'owner checks are never accepted in bulk',
    });
    expect(inboxAccept(item({ default_option: null })).accept).toBe(false);
    expect(
      inboxAccept(item({ options: [{ key: 'reject', label: 'Reject' }, ...YES_NO], recommended_option: 'reject' }))
        .accept,
    ).toBe(false);
    expect(
      acceptAllIds([
        { source: 'inbox', accept: true, id: 'A' },
        { source: 'inbox', accept: false, id: 'B' },
        { source: 'chat_request', accept: true, id: 'C' },
      ]),
    ).toEqual(['A']);
  });

  it('shows the recommendation, else the default, with its label', () => {
    expect(inboxRecommended(item({ recommended_option: 'b' }))).toEqual({ key: 'b', label: 'No' });
    expect(inboxRecommended(item())).toEqual({ key: 'a', label: 'Yes' });
    expect(inboxRecommended(item({ default_option: null }))).toBeNull();
  });

  it('orders blocking first, then urgent, then newest', () => {
    const rows = [
      { id: '1', blocking: false, urgency: 'normal' as const, created_at: '2026-12-13T10:00:00Z' },
      { id: '2', blocking: false, urgency: 'normal' as const, created_at: '2026-12-13T11:00:00Z' },
      { id: '3', blocking: false, urgency: 'urgent' as const, created_at: '2026-12-13T09:00:00Z' },
      { id: '4', blocking: true, urgency: 'low' as const, created_at: '2026-12-13T08:00:00Z' },
    ];
    expect([...rows].sort(compareNeedsMe).map((r) => r.id)).toEqual(['4', '3', '2', '1']);
  });
});
