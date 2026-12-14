// scripts/nightly.mjs (VM-1360, VM-1386): the nightly gate tests the develop head once (a `Nightly gate` check on the
// commit), and the pre-release version of a main push sorts between the release before and the next one.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  decideFallback,
  decideGate,
  FALLBACK_CRON,
  GATE_CHECK,
  gateState,
  isFallback,
  NIGHTLY_CRON,
  NIGHTLY_VERSION,
  nightlyVersion,
  nightStart,
  sameDayNightly,
} from './nightly.mjs';

const B = 'b'.repeat(40);
const date = new Date('2026-12-09T02:00:07Z');

describe('nightly version', () => {
  it('the next patch between releases, the rc core during an rc phase, the UTC date', () => {
    // VM-1479: package.json's version as it is (the release moves develop to the next patch).
    expect(nightlyVersion('0.5.1', date)).toBe('0.5.1-nightly.20261209');
    expect(nightlyVersion('0.9.10', date)).toBe('0.9.10-nightly.20261209');
    expect(nightlyVersion('0.6.0-rc.1', date)).toBe('0.6.0-nightly.20261209');
    expect(nightlyVersion('1.0.1', new Date('2026-12-31T23:59:59Z'))).toBe('1.0.1-nightly.20261231');
    // v0.5.0 is tagged and develop's bump has not reached main yet: never below the release.
    expect(nightlyVersion('0.5.0', date, { released: true })).toBe('0.5.1-nightly.20261209');
    expect(nightlyVersion('0.6.0-rc.1', date, { released: true })).toBe('0.6.0-nightly.20261209');
    expect(() => nightlyVersion('next', date)).toThrow(/not X.Y.Z/);
  });

  it('a later pre-release of the same day is X.Y.Z-nightly.YYYYMMDD.N (VM-1949)', () => {
    expect(sameDayNightly('0.5.2-nightly.20261214', 0)).toBe('0.5.2-nightly.20261214');
    expect(sameDayNightly('0.5.2-nightly.20261214', 1)).toBe('0.5.2-nightly.20261214.1');
    for (const v of ['0.5.2-nightly.20261214', '0.5.2-nightly.20261214.1', '0.5.2-nightly.20261214.12'])
      expect(NIGHTLY_VERSION.test(v), v).toBe(true);
    for (const v of ['0.5.2-nightly.20261214.0', '0.5.2-nightly.20261214.01', '0.5.2-nightly.2026121', 'nightly'])
      expect(NIGHTLY_VERSION.test(v), v).toBe(false);
  });
});

describe('the nightly gate (VM-1386)', () => {
  it('runs on a develop head without a Nightly gate check', () => {
    expect(GATE_CHECK).toBe('Nightly gate');
    expect(decideGate({ head: B, tested: null })).toEqual({
      run: true,
      reason: 'develop bbbbbbbb has no Nightly gate yet',
      sha: B,
      short: 'bbbbbbbb',
      tested: '',
    });
  });

  it('skips a green develop unless forced, retests a red one, never runs twice at once, tests develop only', () => {
    expect(decideGate({ head: B, tested: 'success' })).toMatchObject({
      run: false,
      reason: 'develop bbbbbbbb passed the Nightly gate already',
      tested: 'success',
    });
    expect(decideGate({ head: B, tested: 'success', force: true })).toMatchObject({
      run: true,
      reason: 'forced: develop bbbbbbbb again',
    });
    // A red head (or a failed decision the gate job reported as red) is tested again the next night (VM-1388).
    expect(decideGate({ head: B, tested: 'failure' })).toMatchObject({
      run: true,
      reason: 'develop bbbbbbbb again (last Nightly gate: failure)',
    });
    expect(decideGate({ head: B, tested: 'pending' })).toMatchObject({ run: false, tested: 'pending' });
    expect(decideGate({ head: B, tested: 'pending', force: true }).reason).toContain('still running');
    expect(decideGate({ head: B, ref: 'refs/heads/main', tested: null })).toMatchObject({
      run: false,
      reason: 'the nightly gate tests develop, not refs/heads/main',
    });
    expect(() => decideGate({ head: 'develop', tested: null })).toThrow(/full commit sha/);
  });

  it("the commit's state is its newest Nightly gate run; skipped and cancelled ones tested nothing", () => {
    expect(gateState([])).toBeNull();
    expect(gateState(undefined)).toBeNull();
    expect(
      gateState([
        { status: 'completed', conclusion: 'failure', started_at: '2026-12-08T01:00:00Z' },
        { status: 'completed', conclusion: 'success', started_at: '2026-12-09T01:00:00Z' },
      ]),
    ).toBe('success');
    expect(gateState([{ status: 'in_progress', conclusion: null, started_at: '2026-12-09T01:00:00Z' }])).toBe(
      'pending',
    );
    expect(
      gateState([
        { status: 'completed', conclusion: 'skipped', started_at: '2026-12-09T01:00:00Z' },
        { status: 'completed', conclusion: 'cancelled', started_at: '2026-12-09T02:00:00Z' },
      ]),
    ).toBeNull();
    expect(
      gateState([
        { status: 'completed', conclusion: 'failure', started_at: '2026-12-08T01:00:00Z' },
        { status: 'completed', conclusion: 'skipped', started_at: '2026-12-09T01:00:00Z' },
      ]),
    ).toBe('failure');
  });
});

describe('the fallback Nightly (VM-1563)', () => {
  const since = nightStart(new Date('2026-12-11T02:47:09Z'));
  const run = (id, created_at, event = 'schedule', conclusion = 'success') => ({ id, created_at, event, conclusion });

  it('a night whose scheduled run GitHub dropped gets its gate from the fallback; a night with a run does not', () => {
    expect(since).toBe('2026-12-11T00:00:00Z');
    // 2026-12-11: no run since midnight (the 01:00 schedule never fired); yesterday's runs do not count.
    expect(
      decideFallback({ runs: [run(1, '2026-12-10T14:59:00Z'), run(2, '2026-12-11T02:47:10Z')], ownId: 2, since }),
    ).toEqual({ go: true });
    // The night's scheduled run started (whatever its result, also while it runs): no second gate.
    const ran = decideFallback({
      runs: [run(3, '2026-12-11T01:21:44Z', 'schedule', null), run(4, '2026-12-11T02:47:10Z')],
      ownId: 4,
      since,
    });
    expect(ran).toEqual({
      go: false,
      reason: "fallback: tonight's Nightly ran already (run 3, schedule, 2026-12-11T01:21:44Z)",
    });
    // A run started by hand tonight counts too; a cancelled one does not.
    expect(decideFallback({ runs: [run(5, '2026-12-11T00:30:00Z', 'workflow_dispatch')], since }).go).toBe(false);
    expect(decideFallback({ runs: [run(6, '2026-12-11T01:20:00Z', 'schedule', 'cancelled')], since }).go).toBe(true);
    expect(decideFallback({ runs: undefined, since }).go).toBe(true);
  });

  it('a run of the night on an older develop head does not count: the moved head is tested (VM-1837)', () => {
    const A = 'a'.repeat(40);
    // 2026-12-13: the delayed 01:17 schedule tested ced420c4 at 14:27, develop moved, the 02:47 fallback came at 16:42.
    const runs = [
      { ...run(7, '2026-12-11T01:21:44Z', 'schedule', 'failure'), head_sha: A },
      run(8, '2026-12-11T02:47:10Z'),
    ];
    expect(decideFallback({ runs, ownId: 8, since, head: B })).toEqual({ go: true });
    // The same head ran tonight already: no second gate, whatever that one's result.
    expect(decideFallback({ runs, ownId: 8, since, head: A })).toEqual({
      go: false,
      reason: "fallback: tonight's Nightly ran already on develop aaaaaaaa (run 7, schedule, 2026-12-11T01:21:44Z)",
    });
  });

  it('a fallback is the fallback schedule or the fallback input; nightly.yml has both crons and the input', () => {
    expect(isFallback({ fallback: 'true', event: 'workflow_dispatch', schedule: '' })).toBe(true);
    expect(isFallback({ fallback: 'false', event: 'schedule', schedule: FALLBACK_CRON })).toBe(true);
    expect(isFallback({ fallback: 'false', event: 'schedule', schedule: NIGHTLY_CRON })).toBe(false);
    expect(isFallback({ fallback: 'false', event: 'workflow_dispatch', schedule: '' })).toBe(false);
    const yml = readFileSync(new URL('../.github/workflows/nightly.yml', import.meta.url), 'utf8');
    expect(yml).toContain(`- cron: '${NIGHTLY_CRON}'`);
    expect(yml).toContain(`- cron: '${FALLBACK_CRON}'`);
    // Off the top of the hour, where GitHub delays and drops scheduled runs.
    for (const cron of [NIGHTLY_CRON, FALLBACK_CRON]) expect(cron.split(' ')[0]).not.toBe('0');
    expect(yml).toMatch(/FALLBACK: \$\{\{ inputs\.fallback && 'true' \|\| 'false' \}\}/);
    expect(yml).toMatch(/fallback:\n\s+description: [^\n]+\n\s+type: boolean/);
  });
});
