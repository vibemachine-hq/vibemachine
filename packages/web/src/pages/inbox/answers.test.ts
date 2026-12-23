import type { InboxItem } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import {
  answerLabel,
  autoAnswerHint,
  cardControls,
  ignoresKey,
  isNegativeOption,
  needsDoubleKey,
  recommendedOf,
  type ControlsItem,
} from './answers.js';

const base: ControlsItem & Pick<InboxItem, 'auto_resolve_at'> = {
  status: 'open',
  type: 'question',
  options: [
    { key: 'a', label: 'Vault secret per environment' },
    { key: 'b', label: 'One shared secret', description: 'simpler' },
    { key: 'c', label: 'Ask me at deploy time' },
  ],
  default_option: 'a',
  recommended_option: null,
  has_owner_value: false,
  account_id: null,
  gate: null,
  auto_resolve_at: null,
};
const NOW = Date.parse('2026-12-06T12:00:00Z');

describe('one-click answers (VM-930)', () => {
  it('lettered options: the recommendation wins the star, the default keeps a badge', () => {
    const same = cardControls(base);
    expect(same.layout).toBe('options');
    expect(same.controls.map((c) => [c.letter, c.recommended, c.isDefault])).toEqual([
      ['A', true, false],
      ['B', false, false],
      ['C', false, false],
    ]);
    expect(same.controls[1]!.hint).toBe('simpler');
    const other = cardControls({ ...base, recommended_option: 'c' });
    expect(other.controls.map((c) => [c.recommended, c.isDefault])).toEqual([
      [false, true],
      [false, false],
      [true, false],
    ]);
    expect(recommendedOf({ ...base, recommended_option: 'zz' })).toBe('a');
    expect(recommendedOf({ ...base, default_option: null })).toBeNull();
    expect(answerLabel(same, 'b')).toBe('B · One shared secret');
  });

  it('two-way cards: Approve / Reject…, Done / Failed…, OK / Change…, Done / Declined…', () => {
    const approval = cardControls({
      ...base,
      type: 'approval',
      gate: 'deploy',
      options: [
        { key: 'approve', label: 'Approve' },
        { key: 'reject', label: 'Reject' },
      ],
      default_option: null,
    });
    expect(approval.layout).toBe('pair');
    expect(approval.controls.map((c) => [c.label, c.tone, c.recommended])).toEqual([
      ['Approve', 'positive', false],
      ['Reject…', 'negative', false],
    ]);
    expect(answerLabel(approval, 'approve')).toBe('Approve');
    const check = cardControls({
      ...base,
      type: 'owner_task',
      options: [
        { key: 'done', label: 'Done' },
        { key: 'failed', label: 'Failed' },
      ],
    });
    expect(check.controls.map((c) => c.label)).toEqual(['Done', 'Failed…']);
    const decision = cardControls({
      ...base,
      type: 'assumption',
      options: [
        { key: 'ok', label: 'OK' },
        { key: 'change', label: 'Change' },
      ],
      default_option: 'ok',
    });
    expect(decision.layout).toBe('pair');
    expect(isNegativeOption('changes:2')).toBe(true);
    expect(isNegativeOption('a')).toBe(false);
  });

  it('cards that answer elsewhere: closed, health/node/digest, secrets, re-logins, variants; no options = words', () => {
    expect(cardControls({ ...base, status: 'answered' }).layout).toBe('none');
    expect(cardControls({ ...base, type: 'health' }).layout).toBe('none');
    expect(cardControls({ ...base, type: 'node' }).layout).toBe('none');
    expect(cardControls({ ...base, has_owner_value: true }).layout).toBe('none');
    expect(cardControls({ ...base, account_id: 'acc' }).layout).toBe('none');
    expect(cardControls({ ...base, options: [{ key: 'pick:1', label: 'Pick 1' }] }).layout).toBe('none');
    expect(cardControls({ ...base, options: [] }).layout).toBe('words');
  });

  it('auto-answer hint: default letter and time, yellow under an hour', () => {
    const at = new Date(NOW + 38 * 60_000).toISOString();
    expect(autoAnswerHint({ ...base, auto_resolve_at: at }, NOW)).toEqual({
      text: 'A · auto-answers in 38 min',
      soon: true,
    });
    const later = new Date(NOW + 6 * 3_600_000).toISOString();
    expect(autoAnswerHint({ ...base, default_option: 'b', auto_resolve_at: later }, NOW)).toEqual({
      text: 'B · auto-answers in 6 h',
      soon: false,
    });
    // A lone option has no letter (VM-2759).
    const lone = { ...base, options: base.options.slice(0, 1), auto_resolve_at: later };
    expect(autoAnswerHint(lone, NOW)?.text).toBe('auto-answers in 6 h');
    expect(answerLabel(cardControls(lone), lone.options[0]!.key)).toBe(lone.options[0]!.label);
    expect(autoAnswerHint({ ...base, type: 'assumption', auto_resolve_at: later }, NOW)?.text).toBe(
      'confirms itself in 6 h',
    );
    expect(autoAnswerHint({ ...base, default_option: null }, NOW)?.text).toBe('No default · waits for you');
    expect(autoAnswerHint({ ...base, type: 'approval' }, NOW)?.text).toBe('Approvals never auto-answer');
    expect(autoAnswerHint({ ...base, status: 'answered', auto_resolve_at: at }, NOW)).toBeNull();
  });

  it('keyboard: gated approvals and owner checks need the key twice; text fields keep their keys', () => {
    expect(needsDoubleKey({ type: 'approval', gate: 'deploy' })).toBe(true);
    expect(needsDoubleKey({ type: 'approval', gate: null })).toBe(false);
    expect(needsDoubleKey({ type: 'owner_task', gate: null })).toBe(true);
    expect(needsDoubleKey({ type: 'question', gate: null })).toBe(false);
    const field = { closest: (s: string) => (s.includes('textarea') ? {} : null), isContentEditable: false };
    const plain = { closest: () => null, isContentEditable: false };
    const ev = (target: unknown, mod = false) =>
      ({ ctrlKey: mod, metaKey: false, altKey: false, target }) as unknown as KeyboardEvent;
    expect(ignoresKey(ev(field))).toBe(true);
    expect(ignoresKey(ev(plain))).toBe(false);
    expect(ignoresKey(ev(plain, true))).toBe(true);
  });
});
