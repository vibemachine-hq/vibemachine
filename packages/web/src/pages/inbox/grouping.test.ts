import type { InboxItem } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import {
  isFyi,
  compareItems,
  fyiAck,
  groupInbox,
  inboxCounts,
  inText,
  loadCollapsed,
  matchesShow,
  typeMatchesShow,
  itemIsFyi,
  parseShow,
  parseSort,
  typesOf,
} from './grouping.js';

let n = 0;
function item(over: Partial<InboxItem> = {}): InboxItem {
  n++;
  return {
    id: `I${String(n).padStart(3, '0')}`,
    version: 1,
    project_id: 'P1',
    type: 'question',
    title: `item ${n}`,
    context: '',
    options: [],
    default_option: null,
    urgency: 'normal',
    blocking: false,
    task_ids: [],
    run_id: null,
    gate: null,
    status: 'open',
    auto_resolve_after: null,
    auto_resolve_at: null,
    answer: null,
    thread: [],
    created_by: 'run',
    created_at: `2026-12-06T10:${String(n % 60).padStart(2, '0')}:00.000Z`,
    project: { id: 'P1', slug: 'shop', name: 'Shop' },
    tasks: [],
    ...over,
  };
}
const task = (id: string, key = id) => ({ id, key, title: `Task ${key}`, status: 'waiting' });

describe('filters', () => {
  // VM-2080: an open item that waits for nobody (stale, muted, handled by the controller) is FYI, as the Needs me queue
  // leaves it out; closed items keep their type's side.
  it('an open item the Needs me queue leaves out is FYI', () => {
    const q = item({ type: 'question' });
    expect(itemIsFyi(q)).toBe(false);
    expect(itemIsFyi({ ...q, stale_reason: 'task SH-1 is done' })).toBe(true);
    expect(itemIsFyi({ ...q, handled_by: 'controller' })).toBe(true);
    const later = new Date(Date.now() + 3_600_000).toISOString();
    expect(itemIsFyi({ ...q, muted_until: later })).toBe(true);
    expect(itemIsFyi({ ...q, status: 'answered', stale_reason: 'x' })).toBe(false);
    expect(itemIsFyi(item({ type: 'assumption' }))).toBe(true);
    expect(matchesShow({ ...q, stale_reason: 'x' }, 'needs')).toBe(false);
    expect(matchesShow({ ...q, stale_reason: 'x' }, 'fyi')).toBe(true);
    expect(inboxCounts([q, { ...q, stale_reason: 'x' }, item({ type: 'digest' })])).toMatchObject({ needs: 1, fyi: 2 });
  });

  it('splits needs me and FYI', () => {
    expect(typeMatchesShow('question', 'needs')).toBe(true);
    expect(typeMatchesShow('owner_task', 'fyi')).toBe(false);
    expect(typeMatchesShow('assumption', 'fyi')).toBe(true);
    expect(typeMatchesShow('health', 'needs')).toBe(false);
    expect(typeMatchesShow('health', 'all')).toBe(true);
    expect(typesOf('all')).toHaveLength(2);
    expect(typesOf('fyi')[0]).toContain('digest');
    expect(parseShow('fyi')).toBe('fyi');
    expect(parseShow('archive')).toBe('all');
    expect(parseSort('oldest')).toBe('oldest');
    expect(parseSort('x')).toBe('urgent');
    expect(parseSort('status')).toBe('status');
    expect(parseSort('toString')).toBe('urgent');
  });
});

describe('order', () => {
  it('ranks urgent, then blocking, then the soonest auto-answer, then the oldest', () => {
    const old = item({ created_at: '2026-12-01T00:00:00.000Z' });
    const auto = item({ auto_resolve_at: '2026-12-06T12:00:00.000Z' });
    const autoLater = item({ auto_resolve_at: '2026-12-06T13:00:00.000Z' });
    const blocking = item({ blocking: true });
    const urgent = item({ urgency: 'urgent' });
    const fyiAuto = item({ type: 'assumption', auto_resolve_at: '2026-12-06T11:00:00.000Z' });
    const sorted = [old, autoLater, fyiAuto, auto, blocking, urgent].sort(compareItems('urgent'));
    expect(sorted.map((i) => i.id)).toEqual([urgent, blocking, auto, autoLater, old, fyiAuto].map((i) => i.id));
    expect([auto, old].sort(compareItems('oldest'))[0]).toBe(old);
    expect([old, auto].sort(compareItems('newest'))[0]).toBe(auto);
    // VM-1129: status by the VM-1015 order (open, expired, resolved), newest first within; type; title.
    const resolved = item({ status: 'resolved' });
    const expired = item({ status: 'expired' });
    expect([resolved, old, expired, auto].sort(compareItems('status'))).toEqual([auto, old, expired, resolved]);
    const notice = item({ type: 'notice', title: 'a' });
    const approval = item({ type: 'approval', title: 'B' });
    expect([notice, approval].sort(compareItems('type'))[0]).toBe(approval);
    expect([approval, notice].sort(compareItems('title'))[0]).toBe(notice);
  });
});

describe('groupInbox', () => {
  it('groups by project then task, no-task last, Platform last, FYI apart, with counts', () => {
    const a = task('T1', 'SH-1');
    const b = task('T2', 'SH-2');
    const q1 = item({ tasks: [a], task_ids: ['T1'] });
    const fyi = item({ type: 'assumption', tasks: [a], task_ids: ['T1'] });
    const urgentB = item({ urgency: 'urgent', tasks: [b, a], task_ids: ['T2', 'T1'] });
    const loose = item({ urgency: 'urgent', blocking: true, auto_resolve_at: '2026-12-06T12:00:00.000Z' });
    const global = item({ project_id: null, project: null, type: 'health', urgency: 'urgent' });
    const other = item({ project_id: 'P2', project: { id: 'P2', slug: 'tv', name: 'TV' } });
    const groups = groupInbox([q1, fyi, urgentB, loose, global, other], 'urgent');
    expect(groups.map((g) => g.key)).toEqual(['P1', 'P2', 'platform']);
    const shop = groups[0]!;
    expect(shop.tasks.map((t) => t.task?.key ?? null)).toEqual(['SH-2', 'SH-1', null]);
    expect(shop.tasks[1]!.needs).toEqual([q1]);
    expect(shop.tasks[1]!.fyi).toEqual([fyi]);
    expect(shop).toMatchObject({ needs: 3, fyi: 1, urgent: 2, blocking: 1, autoAt: '2026-12-06T12:00:00.000Z' });
    expect(groups[2]).toMatchObject({ projectId: null, fyi: 1, needs: 0 });
  });

  // VM-2072: items that are no longer open count by status, not as 'need you' or FYI.
  it('counts closed items by status, open ones as need you or FYI', () => {
    const byAuto = { option: 'ok', text: null, by: 'auto', at: '2026-12-06T12:00:00.000Z' };
    const groups = groupInbox(
      [
        item({ status: 'answered' }),
        item({ status: 'resolved', type: 'approval' }),
        item({ status: 'resolved', type: 'assumption' }),
        item({ status: 'expired', type: 'assumption', auto_resolve_at: '2026-12-06T12:00:00.000Z', answer: byAuto }),
        // Never a card (VM-3122): recorded, not expired.
        item({ status: 'expired', type: 'assumption', auto_resolve_at: null, answer: byAuto }),
        item({ status: 'open' }),
      ],
      'urgent',
    );
    expect(groups[0]).toMatchObject({ needs: 1, fyi: 0, answered: 1, resolved: 2, expired: 1, recorded: 1 });
  });

  it('keeps items of a gone task in Not tied to a task', () => {
    const gone = item({ task_ids: ['GONE'], tasks: [] });
    expect(groupInbox([gone], 'urgent')[0]!.tasks[0]!.task).toBeNull();
  });
});

describe('helpers', () => {
  it('counts, durations, collapsed memory, OK all actions', () => {
    expect(inboxCounts([item(), item({ type: 'health', urgency: 'urgent' })])).toEqual({
      needs: 1,
      fyi: 1,
      urgent: 1,
      all: 2,
    });
    const now = Date.parse('2026-12-06T10:00:00Z');
    expect(inText('2026-12-06T10:38:00Z', now)).toBe('38 min');
    expect(inText('2026-12-06T13:10:00Z', now)).toBe('3 h 10 min');
    expect(inText('2026-12-08T06:00:00Z', now)).toBe('1 d 20 h');
    expect(inText('2026-12-06T09:00:00Z', now)).toBe('0 min');
    expect([...loadCollapsed({ getItem: () => '["P1/none",3]' })]).toEqual(['P1/none']);
    expect(loadCollapsed({ getItem: () => '{' }).size).toBe(0);
    expect(fyiAck(item({ type: 'assumption', options: [{ key: 'ok', label: 'OK' }] }))).toEqual({
      kind: 'answer',
      option: 'ok',
    });
    expect(fyiAck(item({ type: 'health' }))).toEqual({ kind: 'acknowledge' });
    expect(fyiAck(item({ type: 'node' }))).toEqual({ kind: 'resolve' });
    expect(fyiAck(item({ type: 'question' }))).toBeNull();
    // Notices (VM-882): FYI, never "Needs you"; OK all reads them.
    expect(isFyi('notice')).toBe(true);
    expect(typeMatchesShow('notice', 'needs')).toBe(false);
    expect(fyiAck(item({ type: 'notice', options: [{ key: 'ok', label: 'OK' }] }))).toEqual({
      kind: 'answer',
      option: 'ok',
    });
    expect(fyiAck(item({ type: 'health', status: 'resolved' }))).toBeNull();
  });
});
