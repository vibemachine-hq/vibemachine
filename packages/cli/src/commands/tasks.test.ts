// `vibem task show`'s pre-merge gate field (VM-1700): state, commands, counts, the run, the hold and how long it held.
import { describe, expect, it } from 'vitest';
import { preGateTaskText } from './tasks.js';

const RUN = '01M9P4CS3FW5VYYPTDT8Y5GCGM';

describe('preGateTaskText (VM-1700)', () => {
  it('a settled gate: result with the test count, who settled it and the hold time', () => {
    expect(
      preGateTaskText({
        state: 'passed',
        hold: 'VM-12',
        run_id: RUN,
        reasons: ['shared area e2e/ (2 files)'],
        commands: ['pnpm test', 'pnpm e2e --grep @smoke'],
        tests: { passed: 412, failed: 0 },
        held_at: '2026-12-12T10:00:00.000Z',
        settled_at: '2026-12-12T10:42:00.000Z',
        by: `run:${RUN}`,
      }),
    ).toBe(
      'pnpm test + pnpm e2e --grep @smoke — passed (412 tests)\n' +
        `run ${RUN}, hold VM-12, held 2026-12-12 10:00, settled 2026-12-12 10:42 by run:${RUN} (held 42 min)\n` +
        'why: shared area e2e/ (2 files)',
    );
  });

  it('a pending gate names the hold', () => {
    expect(
      preGateTaskText({
        state: 'pending',
        hold: 'VM-12',
        run_id: RUN,
        reasons: [],
        commands: ['pnpm test'],
        tests: null,
        held_at: '2026-12-12T10:00:00.000Z',
        settled_at: null,
        by: null,
      }),
    ).toBe(`pnpm test — pending (hold VM-12)\nrun ${RUN}, hold VM-12, held 2026-12-12 10:00`);
  });
});
