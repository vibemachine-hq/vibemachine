import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchClock, type ClockDocument } from './pageClock.js';

describe('the clock of an open page (VM-2704)', () => {
  let doc: EventTarget & { visibilityState: DocumentVisibilityState };
  const show = (state: DocumentVisibilityState) => {
    doc.visibilityState = state;
    doc.dispatchEvent(new Event('visibilitychange'));
  };
  beforeEach(() => {
    vi.useFakeTimers();
    doc = Object.assign(new EventTarget(), { visibilityState: 'visible' as DocumentVisibilityState });
  });
  afterEach(() => vi.useRealTimers());

  it('ticks at its pace and at once when the page is shown again, until stopped', () => {
    const tick = vi.fn();
    const stop = watchClock(tick, 30_000, doc as ClockDocument);
    vi.advanceTimersByTime(29_000);
    expect(tick).not.toHaveBeenCalled();
    vi.advanceTimersByTime(61_000);
    expect(tick).toHaveBeenCalledTimes(3);
    show('hidden');
    expect(tick).toHaveBeenCalledTimes(3);
    show('visible');
    expect(tick).toHaveBeenCalledTimes(4);
    stop();
    show('visible');
    vi.advanceTimersByTime(120_000);
    expect(tick).toHaveBeenCalledTimes(4);
  });
});
