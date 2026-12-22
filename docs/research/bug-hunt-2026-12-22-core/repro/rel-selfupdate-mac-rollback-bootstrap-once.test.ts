// VM-2222: launchd refuses a job for a moment after its bootout ("Bootstrap failed: 5: Input/output error", VM-2173), so
// images/native/install.sh tries `launchctl bootstrap` up to 5 times. The rollback of `vibem self-update` boots the job out
// as well (to restore the backup) and then bootstraps it once: one refusal and the Mac has no master at all, the update
// ends as rollback_failed. Expected (docs/INSTALL-NATIVE.md › macOS: "health check and rollback as on Linux"; the fix of
// VM-2173 in install.sh, mac_bootstrap): the old release runs again.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nativeMachine, type NativeMachine } from './rel-native.js';

describe('vibem self-update on a Mac, launchd refuses the first bootstrap (VM-2222)', () => {
  let m: NativeMachine;
  beforeEach(() => {
    m = nativeMachine('darwin', { uid: 501 });
    const first = m.install(m.bundle('1.0.0'), ['--role', 'master', ...m.pathArgs]);
    expect(first.status, first.out).toBe(0);
  });
  afterEach(() => m.remove());

  it('control: install.sh retries a refused bootstrap, the update goes through', async () => {
    m.put('bootstrap-fails-once-for', '1.1.0');
    const { file, sha256 } = m.tarball('1.1.0');
    const { result } = await m.selfUpdate({ to: file, sha256, healthTimeoutS: 30 });
    expect({ status: result.status, runs: m.read('runs').trim() }).toEqual({ status: 'updated', runs: 'releases/1.1.0' });
  });

  it('the rollback retries it too', async () => {
    m.put('broken', '1.1.0');
    m.put('bootstrap-fails-once-for', '1.0.0');
    const { file, sha256 } = m.tarball('1.1.0');
    const { result, log } = await m.selfUpdate({ to: file, sha256, healthTimeoutS: 30 });
    // While the bug is there: { status: 'rollback_failed', runs: '' }, no master runs.
    expect({ status: result.status, runs: m.read('runs').trim() }, log.join('\n')).toEqual({ status: 'rolled_back', runs: 'releases/1.0.0' });
  });
});
