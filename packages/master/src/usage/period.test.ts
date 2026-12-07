import { describe, expect, it } from 'vitest';
import { historyStep, historyWindow } from './period.js';

const H = 3_600_000;
const D = 24 * H;
const RANGES = { '24h': { span: D, step: H / 4 }, '7d': { span: 7 * D, step: H } };
const now = Date.parse('2026-12-07T12:34:00Z');

describe('historyWindow (VM-1012)', () => {
  it('takes the range back from now without a since', () => {
    const w = historyWindow({ range: '7d' }, RANGES, '24h', now);
    expect(w).toMatchObject({ range: '7d', untilMs: now, step: H });
    expect(w.sinceMs).toBe(Math.floor((now - 7 * D) / H) * H);
    expect(historyWindow({}, RANGES, '24h', now).range).toBe('24h');
  });

  it('a since wins over the range and picks the step from the span', () => {
    const w = historyWindow(
      { range: '7d', since: '2026-11-01T00:00:00Z', until: '2026-11-21T00:00:00Z' },
      RANGES,
      '24h',
      now,
    );
    expect(w).toEqual({
      range: 'custom',
      sinceMs: Date.parse('2026-11-01T00:00:00Z'),
      untilMs: Date.parse('2026-11-21T00:00:00Z'),
      step: 4 * H,
    });
  });

  it('caps until at now and refuses an empty period', () => {
    expect(
      historyWindow({ since: '2026-12-07T00:00:00Z', until: '2027-01-01T00:00:00Z' }, RANGES, '24h', now).untilMs,
    ).toBe(now);
    expect(() => historyWindow({ since: '2026-12-08T00:00:00Z' }, RANGES, '24h', now)).toThrow(/before until/);
  });

  it('steps', () => {
    expect(historyStep(D)).toBe(15 * 60_000);
    expect(historyStep(7 * D)).toBe(H);
    expect(historyStep(30 * D)).toBe(4 * H);
    expect(historyStep(90 * D)).toBe(D);
  });
});
