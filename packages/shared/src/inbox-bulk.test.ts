import { describe, expect, it } from 'vitest';
import { bulkCount, bulkStep, bulkSummary, type BulkItem } from './inbox-bulk.js';

const YES_NO = [
  { key: 'a', label: 'Yes' },
  { key: 'b', label: 'No' },
];
const item = (over: Partial<BulkItem>): BulkItem => ({
  type: 'question',
  status: 'open',
  options: YES_NO,
  default_option: null,
  gate: null,
  ...over,
});
const OK = [
  { key: 'ok', label: 'OK' },
  { key: 'change', label: 'Change' },
];
const REASON = 'Superseded by the new plan, not needed';

describe('bulkStep', () => {
  it('acknowledges information only', () => {
    expect(bulkStep(item({ type: 'assumption', options: OK, default_option: 'ok' }), 'acknowledge')).toEqual({
      outcome: 'apply',
      how: 'answer',
      option: 'ok',
    });
    expect(bulkStep(item({ type: 'health', options: [] }), 'acknowledge')).toMatchObject({ how: 'acknowledge' });
    expect(bulkStep(item({ type: 'digest', options: [{ key: 'read', label: 'Read' }] }), 'acknowledge')).toMatchObject({
      option: 'read',
    });
    expect(bulkStep(item({ type: 'update', options: [] }), 'acknowledge')).toMatchObject({ how: 'resolve' });
    for (const type of ['question', 'approval', 'owner_task', 'node'] as const) {
      expect(bulkStep(item({ type }), 'acknowledge').outcome).toBe('skip');
    }
  });

  it('accepts the recommendation, else the default, never for approvals, owner checks, proposals or blocked', () => {
    expect(bulkStep(item({ default_option: 'a', recommended_option: 'b' }), 'accept_recommended')).toMatchObject({
      option: 'b',
    });
    expect(bulkStep(item({ default_option: 'a' }), 'accept_recommended')).toMatchObject({ option: 'a' });
    expect(bulkStep(item({}), 'accept_recommended')).toEqual({
      outcome: 'skip',
      why: 'no recommended or default option',
    });
    for (const type of ['approval', 'owner_task', 'proposal', 'blocked', 'health'] as const) {
      expect(bulkStep(item({ type, default_option: 'a' }), 'accept_recommended').outcome).toBe('skip');
    }
    const declined = [
      { key: 'approve', label: 'Approve' },
      { key: 'reject', label: 'Reject' },
    ];
    expect(bulkStep(item({ options: declined, default_option: 'reject' }), 'accept_recommended').outcome).toBe('skip');
    expect(bulkStep(item({ default_option: 'a', status: 'expired' }), 'accept_recommended').outcome).toBe('skip');
    expect(
      bulkStep(item({ default_option: 'a', account_id: '01M00000000000000000000000' }), 'accept_recommended'),
    ).toMatchObject({
      outcome: 'skip',
    });
  });

  it('resolves gated approvals and owner checks only with a reason', () => {
    const gated = item({ type: 'approval', gate: 'deploy' });
    const check = item({ type: 'owner_task' });
    expect(bulkStep(gated, 'resolve').outcome).toBe('skip');
    expect(bulkStep(check, 'resolve', 'too short').outcome).toBe('skip');
    expect(bulkStep(gated, 'resolve', REASON).outcome).toBe('apply');
    expect(bulkStep(check, 'resolve', REASON).outcome).toBe('apply');
    expect(bulkStep(item({ status: 'expired' }), 'resolve').outcome).toBe('apply');
    expect(bulkStep(item({ status: 'resolved' }), 'resolve')).toEqual({ outcome: 'skip', why: 'already resolved' });
  });
});

describe('bulkSummary', () => {
  it('counts per type with the options it picks and why it skips', () => {
    const items = [
      item({ type: 'assumption', options: OK, default_option: 'ok' }),
      item({ type: 'assumption', options: OK, default_option: 'ok' }),
      item({ default_option: 'a' }),
      item({ default_option: 'a', recommended_option: 'b' }),
      item({ default_option: 'b' }),
      item({ type: 'owner_task', options: [{ key: 'done', label: 'Done' }], default_option: 'done' }),
    ];
    const s = bulkSummary(items, 'accept_recommended');
    expect(s).toMatchObject({ apply: 5, skip: 1 });
    expect(s.rows).toEqual([
      { type: 'question', apply: 3, skip: 0, options: ['b', 'a'], why: [] },
      { type: 'assumption', apply: 2, skip: 0, options: ['ok'], why: [] },
      { type: 'owner_task', apply: 0, skip: 1, options: [], why: ['owner checks are never accepted in bulk'] },
    ]);
    expect(bulkCount(items, 'acknowledge')).toBe(2);
  });
});
