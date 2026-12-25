import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  armedSide,
  CLICK_WAIT_MS,
  clickEater,
  gestureAxis,
  swipeActions,
  swipeOffset,
  type SwipeItem,
} from './swipe.js';
import { inOverlay, inTextField } from './SwipeRow.js';

const base: SwipeItem = {
  id: '01JITEM0000000000000000001',
  status: 'open',
  type: 'question',
  options: [
    { key: 'a', label: 'Vault secret per environment' },
    { key: 'b', label: 'One shared secret' },
  ],
  default_option: 'a',
  recommended_option: null,
  has_owner_value: false,
  account_id: null,
  gate: null,
};

describe('swipe actions on inbox cards (task VM-935)', () => {
  it('swipes right to the recommended option, else the default; no left side without a negative option', () => {
    expect(swipeActions(base)).toEqual({
      right: { kind: 'answer', option: 'a', label: 'A · Vault secret per environment' },
      left: null,
    });
    expect(swipeActions({ ...base, recommended_option: 'b' }).right).toEqual({
      kind: 'answer',
      option: 'b',
      label: 'B · One shared secret',
    });
  });

  it('opens a question without a recommendation or default instead of guessing', () => {
    expect(swipeActions({ ...base, default_option: null }).right).toEqual({ kind: 'open', label: 'Open' });
  });

  it('two-way cards: right = the positive option, left = the reason sheet of the negative one', () => {
    const decision: SwipeItem = {
      ...base,
      type: 'assumption',
      options: [
        { key: 'ok', label: 'OK' },
        { key: 'change', label: 'Change' },
      ],
      default_option: 'ok',
    };
    expect(swipeActions(decision)).toEqual({
      right: { kind: 'answer', option: 'ok', label: 'OK' },
      left: { kind: 'reason', option: 'change', label: 'Change…' },
    });
    const request: SwipeItem = {
      ...base,
      options: [
        { key: 'done', label: 'Done' },
        { key: 'declined', label: 'Declined' },
      ],
      default_option: null,
    };
    expect(swipeActions(request).right).toMatchObject({ kind: 'answer', option: 'done' });
    expect(swipeActions(request).left).toMatchObject({ kind: 'reason', option: 'declined' });
  });

  it('never answers gated approvals or owner checks by a swipe: right only opens, left still asks for a reason', () => {
    const approve = [
      { key: 'approve', label: 'Approve' },
      { key: 'reject', label: 'Reject' },
    ];
    const gated = swipeActions({ ...base, type: 'approval', gate: 'deploy', options: approve, default_option: null });
    expect(gated.right).toEqual({ kind: 'open', label: 'Open' });
    expect(gated.left).toMatchObject({ kind: 'reason', option: 'reject' });
    const check = swipeActions({
      ...base,
      type: 'owner_task',
      options: [
        { key: 'done', label: 'Done' },
        { key: 'failed', label: 'Failed' },
      ],
      default_option: null,
    });
    expect(check.right).toEqual({ kind: 'open', label: 'Open' });
    expect(check.left).toMatchObject({ kind: 'reason', option: 'failed' });
    // An approval without a gate is a plain two-way card.
    expect(swipeActions({ ...base, type: 'approval', options: approve, default_option: null }).right).toMatchObject({
      kind: 'answer',
      option: 'approve',
    });
  });

  it('health: Got it; digest: Mark read; nodes, secrets and re-logins open; answered cards do nothing', () => {
    expect(swipeActions({ ...base, type: 'health', options: [] })).toEqual({
      right: { kind: 'acknowledge', label: 'Got it' },
      left: null,
    });
    expect(swipeActions({ ...base, type: 'digest', options: [{ key: 'read', label: 'Mark read' }] }).right).toEqual({
      kind: 'answer',
      option: 'read',
      label: 'Mark read',
    });
    expect(swipeActions({ ...base, type: 'node', options: [{ key: 'update', label: 'Update all' }] }).right).toEqual({
      kind: 'open',
      label: 'Open',
    });
    expect(swipeActions({ ...base, has_owner_value: true }).right).toMatchObject({ kind: 'open' });
    expect(swipeActions({ ...base, account_id: 'acc' }).right).toMatchObject({ kind: 'open' });
    expect(swipeActions({ ...base, options: [] }).right).toMatchObject({ kind: 'open' });
    expect(swipeActions({ ...base, status: 'answered' })).toEqual({ right: null, left: null });
  });

  it('a negative recommendation is never taken by a swipe right', () => {
    const item: SwipeItem = {
      ...base,
      options: [
        { key: 'a', label: 'Ship' },
        { key: 'reject', label: 'Reject' },
        { key: 'b', label: 'Wait' },
        { key: 'c', label: 'Split' },
      ],
      default_option: 'reject',
    };
    expect(swipeActions(item).right).toEqual({ kind: 'open', label: 'Open' });
    expect(swipeActions(item).left).toMatchObject({ kind: 'reason', option: 'reject' });
  });
});

describe('swipe geometry (task VM-935)', () => {
  const both = swipeActions({
    ...base,
    type: 'assumption',
    options: [
      { key: 'ok', label: 'OK' },
      { key: 'change', label: 'Change' },
    ],
  });
  const rightOnly = swipeActions(base);

  it('arms at 40 % of the width, only towards a side with an action', () => {
    expect(armedSide(155, 390, both)).toBeNull();
    expect(armedSide(156, 390, both)).toBe('right');
    expect(armedSide(-156, 390, both)).toBe('left');
    expect(armedSide(-300, 390, rightOnly)).toBeNull();
    expect(armedSide(200, 0, both)).toBeNull();
  });

  it('follows the finger towards an action, resists the other way, stays inside the card', () => {
    expect(swipeOffset(100, 390, rightOnly)).toBe(100);
    expect(swipeOffset(-100, 390, rightOnly)).toBe(-25);
    expect(swipeOffset(900, 390, rightOnly)).toBe(390);
  });

  it('picks an axis only past the slop', () => {
    expect(gestureAxis(4, 6)).toBeNull();
    expect(gestureAxis(30, 8)).toBe('x');
    expect(gestureAxis(-12, 40)).toBe('y');
  });
});

describe('swipe row overlays (VM-1075)', () => {
  // A fake element: `closest` answers for the selectors of the given ancestors.
  const el = (...attrs: string[]) => ({
    closest: (s: string) => (s.split(',').some((part) => attrs.includes(part.trim())) ? {} : null),
  });
  it('taps and clicks inside the reason sheet are never a swipe nor swallowed', () => {
    expect(inOverlay(el('[data-no-swipe]') as unknown as EventTarget)).toBe(true);
    expect(inOverlay(el('[aria-modal="true"]') as unknown as EventTarget)).toBe(true);
    expect(inOverlay(el() as unknown as EventTarget)).toBe(false);
    expect(inOverlay(null)).toBe(false);
    expect(inOverlay({} as EventTarget)).toBe(false);
  });
  it('a press or drag in a text field is the field’s own: no selection mode, no swipe (VM-2658)', () => {
    expect(inTextField(el('textarea') as unknown as EventTarget)).toBe(true);
    expect(inTextField(el('[contenteditable="true"]') as unknown as EventTarget)).toBe(true);
    expect(inTextField(el('button') as unknown as EventTarget)).toBe(false);
    expect(inTextField(null)).toBe(false);
  });
});

describe('the click that ends a gesture (VM-3030)', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const setup = (skip = false) => {
    const win = new EventTarget();
    const eater = clickEater(
      () => win,
      () => skip,
    );
    /** True: the event was swallowed. */
    const fire = (type: string) => !win.dispatchEvent(new Event(type, { cancelable: true }));
    return { eater, fire };
  };

  it('swallows one click wherever it lands, however long the finger was held', () => {
    const { eater, fire } = setup();
    expect(fire('click')).toBe(false);
    eater.hold();
    vi.advanceTimersByTime(CLICK_WAIT_MS * 5);
    expect(fire('contextmenu')).toBe(true);
    eater.release();
    expect(fire('click')).toBe(true);
    expect(fire('click')).toBe(false);
    expect(fire('contextmenu')).toBe(false);
  });

  it('leaves later clicks alone: after the wait, after a new press, after the card is gone', () => {
    const { eater, fire } = setup();
    eater.release();
    vi.advanceTimersByTime(CLICK_WAIT_MS);
    expect(fire('click')).toBe(false);
    eater.release();
    expect(fire('pointerdown')).toBe(false);
    expect(fire('click')).toBe(false);
    eater.hold();
    eater.disarm();
    expect(fire('click')).toBe(false);
  });

  it('never swallows a click in a dialog the gesture opened', () => {
    const { eater, fire } = setup(true);
    eater.release();
    expect(fire('click')).toBe(false);
  });
});
