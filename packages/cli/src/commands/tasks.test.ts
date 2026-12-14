// `vibem task show`'s pre-merge gate field (VM-1700): state, commands, counts, the run, the hold and how long it held.
import { describe, expect, it } from 'vitest';
import { preGateTaskText, requiredChecksLines } from './tasks.js';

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

describe('review answer: checks by touched path (VM-1745)', () => {
  it('warns about required commands the run log does not show and names the e2e specs', () => {
    expect(requiredChecksLines(undefined)).toEqual([]);
    expect(
      requiredChecksLines({
        commands: ['pnpm typecheck', 'pnpm vitest run x'],
        e2e: ['e2e/a.spec.ts'],
        missing: ['pnpm typecheck'],
      }),
    ).toEqual([
      'warning: checks by touched path (verification.paths) — your run log shows no run of: `pnpm typecheck`. Run ' +
        'them and name them in the handoff (the log can lag a few seconds).',
      'checks by touched path: the test run runs e2e e2e/a.spec.ts — name them in the handoff',
    ]);
    expect(requiredChecksLines({ commands: ['pnpm typecheck'], e2e: [], missing: [] })).toEqual([
      'checks by touched path: ran `pnpm typecheck`',
    ]);
  });
});
