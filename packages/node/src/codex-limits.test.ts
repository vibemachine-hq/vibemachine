// Codex account limits from the session rollout (task 540).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { codexRateWindows, lastRateLimits, rateWindowsOf } from './codex-limits.js';

// The shape of a real codex-cli rollout line (token_count with rate_limits).
const LINE = JSON.stringify({
  timestamp: '2026-11-25T10:40:00.000Z',
  type: 'event_msg',
  payload: {
    type: 'token_count',
    info: null,
    rate_limits: {
      limit_id: 'codex',
      limit_name: null,
      primary: { used_percent: 0.0, window_minutes: 300, resets_at: 1795620871 },
      secondary: { used_percent: 19.0, window_minutes: 10080, resets_at: 1795607388 },
      credits: { has_credits: false, unlimited: false, balance: '0' },
      plan_type: 'plus',
    },
  },
});

let tmp: string | undefined;
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

describe('codex rollout limits (task 540)', () => {
  it('parses the newest rate_limits into primary/secondary windows', () => {
    const older = LINE.replace('"used_percent":19', '"used_percent":5');
    const limits = lastRateLimits(`{"cut line\n${older}\n${LINE}\n{"partial`);
    expect(rateWindowsOf(limits!)).toEqual({
      kind: 'rate_windows',
      windows: [
        { name: 'primary', utilization: 0, resetsAt: new Date(1795620871000).toISOString(), windowMinutes: 300 },
        { name: 'secondary', utilization: 0.19, resetsAt: new Date(1795607388000).toISOString(), windowMinutes: 10080 },
      ],
    });
    expect(lastRateLimits('{"type":"turn.completed"}')).toBeNull();
    expect(rateWindowsOf({ primary: null })).toBeNull();
  });

  it('finds the thread rollout under CODEX_HOME/sessions; missing → null', async () => {
    tmp = mkdtempSync(join(tmpdir(), 'vibem-codex-home-'));
    const day = join(tmp, 'sessions', '2026', '11', '29');
    mkdirSync(day, { recursive: true });
    writeFileSync(join(day, 'rollout-2026-11-29T03-00-00-01aa-thread-x.jsonl'), `${LINE}\n`);
    expect((await codexRateWindows(tmp, '01aa-thread-x'))?.windows).toHaveLength(2);
    expect(await codexRateWindows(tmp, 'other')).toBeNull();
    expect(await codexRateWindows(join(tmp, 'nope'), '01aa-thread-x')).toBeNull();
  });
});
