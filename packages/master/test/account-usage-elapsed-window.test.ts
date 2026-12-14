// VM-1282 (found by the VM-1223 backend bug hunt): GET /usage/accounts reported a window's `used_usd` from the stored
// usage_windows counter even after that window elapsed. The counter only restarts at the next usage, so an account
// that has been quiet since its 5-hour window reset shows "0% · $42 via VibeMachine" on the Usage page — the provider
// says the window is fresh, VibeMachine's cost in it is still the old window's. The Accounts page (windowUsage) and
// the Dashboard (liveWindow) already treat an elapsed window as empty; accountUsage() now does too (currentUsageWindow).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AccountHistory } from '../src/accounts/history.js';
import type { MasterDatabase } from '../src/db/index.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
const H = 3_600_000;
const T0 = Date.parse('2026-12-07T10:00:00Z');
let clock = T0;
beforeEach(() => {
  db = memoryDb();
  clock = T0;
});
afterEach(() => db.close());

const window = (start: number, cost: number) => ({
  window_start: new Date(start).toISOString(),
  input: 100,
  output: 1000,
  cache_read: 0,
  cache_write: 0,
  cost_usd: cost,
  runs: 3,
});

describe('/usage/accounts used_usd of an elapsed window (VM-1223 repro)', () => {
  it('a 5-hour window that reset and saw no usage since reports $0 used and an unknown share', () => {
    const a = db.repos.accounts.create({ provider: 'claude', name: 'cl-a', kind: 'subscription' });
    // At 10:00 the provider reported the 5 h window (start 10:00, reset 15:00) at 40 %; ours is aligned and holds $42.
    db.repos.accounts.update(a.id, {
      usage_windows: { five_hour: window(T0, 42), weekly: window(T0 - 24 * H, 300) },
      provider_limits: {
        updated_at: new Date(T0).toISOString(),
        windows: [
          {
            name: 'five_hour',
            utilization: 0.4,
            resets_at: new Date(T0 + 5 * H).toISOString(),
            status: 'allowed',
            window_minutes: null,
          },
          {
            name: 'seven_day',
            utilization: 0.3,
            resets_at: new Date(T0 + 6 * 24 * H).toISOString(),
            status: 'allowed',
            window_minutes: null,
          },
        ],
      },
    });
    // 18:00: the 5 h window reset at 15:00, nothing ran since.
    clock = T0 + 8 * H;
    const report = new AccountHistory({ repos: db.repos, now: () => clock }).report({ range: '24h' });
    const five = report.accounts[0]!.windows.find((w) => w.key === 'five_hour')!;
    // The provider's window restarted: its share is unknown until the next report (VM-1984), never the old 40 %.
    expect(five.utilization).toBeNull();
    expect(five.resets_at).toBeNull();
    expect(five.used_usd).toBe(0); // VibeMachine's cost in the current window
    // The weekly window still runs: its cost stays.
    expect(report.accounts[0]!.windows.find((w) => w.key === 'weekly')!.used_usd).toBe(300);
  });
});
