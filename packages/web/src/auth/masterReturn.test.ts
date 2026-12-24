// The app opened without a connection loads by itself when the master answers again (task VM-2681).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ASK_EVERY_MS, awaitMaster } from './masterReturn.js';

const down = () => Promise.reject(new Error('Failed to fetch'));

describe('waiting for the master (VM-2681)', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('asks at once when the browser comes online, and hands over the answer once', async () => {
    const net = new EventTarget();
    const ask = vi.fn(() => Promise.resolve('me'));
    const got = vi.fn();
    awaitMaster(ask, got, net);
    expect(ask).not.toHaveBeenCalled();
    net.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(got.mock.calls).toEqual([['me']]);
    net.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(ASK_EVERY_MS * 3);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('without an event (the master was down) it asks again until there is an answer', async () => {
    const ask = vi.fn<() => Promise<string>>().mockImplementationOnce(down).mockImplementationOnce(down);
    ask.mockResolvedValue('me');
    const got = vi.fn();
    awaitMaster(ask, got, new EventTarget());
    await vi.advanceTimersByTimeAsync(ASK_EVERY_MS * 2);
    expect(got).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(ASK_EVERY_MS * 3);
    expect(got).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledTimes(3);
  });

  it('a hanging request does not pile up, is given up, and does not hold up the online event', async () => {
    const net = new EventTarget();
    const signals: AbortSignal[] = [];
    const ask = vi.fn(
      (signal: AbortSignal) =>
        new Promise<string>((_, reject) => {
          signals.push(signal);
          signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    awaitMaster(ask, vi.fn(), net);
    await vi.advanceTimersByTimeAsync(ASK_EVERY_MS * 2);
    expect(ask).toHaveBeenCalledTimes(1);
    net.dispatchEvent(new Event('online'));
    expect(signals[0]!.aborted).toBe(true);
    expect(ask).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(signals[1]!.aborted).toBe(true);
    expect(ask).toHaveBeenCalledTimes(3);
  });

  it('stopped: no more requests, a late answer is dropped', async () => {
    const net = new EventTarget();
    let answer: (v: string) => void = () => undefined;
    const ask = vi.fn(() => new Promise<string>((r) => (answer = r)));
    const got = vi.fn();
    const stop = awaitMaster(ask, got, net);
    net.dispatchEvent(new Event('online'));
    stop();
    answer('me');
    await vi.advanceTimersByTimeAsync(ASK_EVERY_MS * 2);
    expect(got).not.toHaveBeenCalled();
    expect(ask).toHaveBeenCalledTimes(1);
  });
});
