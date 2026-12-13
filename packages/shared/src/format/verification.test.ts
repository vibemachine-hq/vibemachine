import { describe, expect, it } from 'vitest';
import { unreportedChecks, verificationChecks } from './verification.js';

describe('task verification checks (VM-1746)', () => {
  it('one check per non-empty line; bullets and numbering dropped', () => {
    expect(
      verificationChecks('- run `scripts/cluster-it.sh`\n\n2. check on a 390 px phone\n* e2e/screens-settings.spec.ts'),
    ).toEqual(['run `scripts/cluster-it.sh`', 'check on a 390 px phone', 'e2e/screens-settings.spec.ts']);
    expect(verificationChecks(null)).toEqual([]);
    expect(verificationChecks('  \n ')).toEqual([]);
  });

  it('a check is reported when the report repeats it or names all its anchors', () => {
    const checks = '- run `scripts/cluster-it.sh`\n- check on a 390 px phone\n- ask the designer';
    expect(unreportedChecks(checks, '')).toEqual([
      'run `scripts/cluster-it.sh`',
      'check on a 390 px phone',
      'ask the designer',
    ]);
    const report = [
      'Verification:',
      '- scripts/cluster-it.sh: done, 6 scenarios green',
      '- Check on a 390 px phone: done (screenshot attached)',
    ].join('\n');
    expect(unreportedChecks(checks, report)).toEqual(['ask the designer']);
    // A check without anchors needs its words.
    expect(unreportedChecks(checks, `${report}\n- ask the designer: not possible, no designer in runs`)).toEqual([]);
    // A partial anchor set is not enough.
    expect(unreportedChecks('run scripts/a.sh and scripts/b.sh', 'scripts/a.sh done')).toEqual([
      'run scripts/a.sh and scripts/b.sh',
    ]);
  });
});
