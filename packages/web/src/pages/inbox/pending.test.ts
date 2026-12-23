// Held single answers (VM-930): sent after the undo window, or at once when the page is hidden (VM-2706).
import type { InboxItem } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNDO_MS } from './answers.js';
import { AnswerHolder, type HeldAnswer } from './pending.js';

let sent: string[];
let leaving: string[];
let refreshed: string[];
let fail: boolean;

beforeEach(() => {
  vi.useFakeTimers();
  sent = [];
  leaving = [];
  refreshed = [];
  fail = false;
});
afterEach(() => vi.useRealTimers());

const sendTo = (log: () => string[]) => async (a: HeldAnswer) => {
  log().push(`${a.id}:${a.option}`);
  if (fail) throw new Error('master unreachable');
  return { id: a.id } as InboxItem;
};
const holder = () =>
  new AnswerHolder({
    send: sendTo(() => sent),
    sendLeaving: sendTo(() => leaving),
    onChange: () => {},
    onSent: async (item) => refreshed.push(item.id),
  });
const ship = { id: 'Q1', option: 'a', label: 'A · Ship it', where: null };

describe('AnswerHolder', () => {
  it('sends once after the undo window; Undo within it sends nothing', async () => {
    const h = holder();
    h.hold(ship);
    h.hold({ ...ship, id: 'Q2' });
    h.undo('Q2');
    await vi.advanceTimersByTimeAsync(UNDO_MS - 1);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual(['Q1:a']);
    expect(refreshed).toEqual(['Q1']);
    expect(h.held.size).toBe(0);
  });

  it('a hidden page sends what waits at once, and only once', async () => {
    const h = holder();
    h.hold(ship);
    h.hold({ ...ship, id: 'Q2', option: 'b' });
    h.leave();
    h.leave();
    expect(leaving).toEqual(['Q1:a', 'Q2:b']);
    // On its way: Undo cannot take it back any more.
    expect(h.held.get('Q1')?.state).toBe('sending');
    h.undo('Q1');
    expect(h.held.has('Q1')).toBe(true);
    await vi.advanceTimersByTimeAsync(UNDO_MS);
    h.unmount();
    expect(sent).toEqual([]);
    expect(refreshed).toEqual(['Q1', 'Q2']);
    expect(h.held.size).toBe(0);
  });

  it('a send of the hidden page that failed offers Retry when the page is back', async () => {
    fail = true;
    const h = holder();
    h.hold(ship);
    h.leave();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.held.get('Q1')).toMatchObject({ state: 'failed', error: 'Master unreachable.' });
    fail = false;
    h.retry('Q1');
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual(['Q1:a']);
    expect(h.held.size).toBe(0);
  });

  it('unmount sends what waits with a plain request', async () => {
    const h = holder();
    h.hold(ship);
    h.unmount();
    await vi.advanceTimersByTimeAsync(UNDO_MS);
    expect(sent).toEqual(['Q1:a']);
    expect(leaving).toEqual([]);
  });
});
