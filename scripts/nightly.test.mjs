// scripts/nightly.mjs (VM-1360, VM-1386): the nightly gate tests the develop head once (a `Nightly gate` check on the
// commit), and the pre-release version of a main push sorts between the release before and the next one.
import { describe, expect, it } from 'vitest';
import { decideGate, GATE_CHECK, gateState, nightlyVersion } from './nightly.mjs';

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
