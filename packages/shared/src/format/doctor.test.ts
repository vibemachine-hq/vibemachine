import { describe, expect, it } from 'vitest';
import { doctorSummary } from './doctor.js';

describe('doctorSummary (VM-415)', () => {
  const at = '2026-12-05T08:00:00.000Z';
  it('names the first start and counts one warning in the singular', () => {
    expect(
      doctorSummary({ status: 'warn', counts: { ok: 10, warn: 1, fail: 0 }, finished_at: at, trigger: 'first' }),
    ).toBe(`self-test passed with warnings: 0 failing, 1 warning, 10 ok (first start, ${at})`);
  });
  it('plural warnings for other counts', () => {
    expect(
      doctorSummary({ status: 'ok', counts: { ok: 3, warn: 0, fail: 0 }, finished_at: at, trigger: 'daily' }),
    ).toBe(`self-test passed: 0 failing, 0 warnings, 3 ok (daily, ${at})`);
  });
});
