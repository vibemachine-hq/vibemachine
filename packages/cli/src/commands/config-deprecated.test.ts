import { describe, expect, it } from 'vitest';
import { deprecatedLines } from './admin.js';

describe('vibem config set with a retired key (VM-1601)', () => {
  it('prints each deprecated key with what to use now; nothing without them', () => {
    expect(
      deprecatedLines({
        deprecated: [
          {
            key: 'schedule.mode_windows.dev',
            use: 'schedule.work_windows',
            note: '`schedule.mode_windows.dev` [] dropped: mode windows are gone',
          },
          {
            key: 'alternation.review_gate',
            use: null,
            note: '`alternation.review_gate` false dropped: dev runs always stop at a full review queue',
          },
        ],
      }),
    ).toEqual([
      'deprecated: `schedule.mode_windows.dev` [] dropped: mode windows are gone — use schedule.work_windows',
      'deprecated: `alternation.review_gate` false dropped: dev runs always stop at a full review queue',
    ]);
    expect(deprecatedLines({})).toEqual([]);
  });
});
