// VM-2222: on a Mac without a login session (reached over SSH) the native install's job lives in the launchd domain
// `user/<uid>`. `vibem self-update` always talks to `gui/<uid>`: when an update fails, its rollback cannot stop the failed
// release's master, so the restore of the backup is refused (that master holds the lock of the data directory), and it
// cannot start the old release. The failed release goes on running from its deleted directory.
// Expected (docs/INSTALL-NATIVE.md › macOS: the jobs run in "`gui/<uid>`; `user/<uid>` over SSH without a login"; "health
// check and rollback as on Linux"): the backup is restored and the old release runs again.
import { afterEach, describe, expect, it } from 'vitest';
import { nativeMachine, type NativeMachine } from './rel-native.js';

describe('vibem self-update on a Mac, rollback (VM-2222)', () => {
  let m: NativeMachine;
  afterEach(() => m.remove());

  const failedUpdate = async (domain: string) => {
    m = nativeMachine('darwin', { uid: 501 });
    m.put('domain', `${domain}\n`);
    const first = m.install(m.bundle('1.0.0'), ['--role', 'master', ...m.pathArgs]);
    expect(first.out).toContain('VibeMachine 1.0.0 (master) installed and running.');
    expect(first.status).toBe(0);
    m.put('broken', '1.1.0');
    const { file, sha256 } = m.tarball('1.1.0');
    const { result, log } = await m.selfUpdate({ to: file, sha256, healthTimeoutS: 30 });
    return { status: result.status, runs: m.read('runs').trim(), events: m.read('events').trim(), log };
  };

  it('control: with a login session (gui/501) the old release runs again', async () => {
    expect(await failedUpdate('gui/501')).toMatchObject({
      status: 'rolled_back',
      runs: 'releases/1.0.0',
      events: 'restored',
    });
  });

  it('over SSH without a login (user/501) the failed master is stopped, so the backup can be restored', async () => {
    // While the bug is there: "restore refused".
    expect((await failedUpdate('user/501')).events).toBe('restored');
  });

  it('over SSH without a login (user/501) the old release runs again too', async () => {
    const r = await failedUpdate('user/501');
    // While the bug is there: { status: 'rollback_failed', runs: 'releases/1.1.0' } — the failed release, its files deleted.
    expect({ status: r.status, runs: r.runs }, r.log.join('\n')).toEqual({ status: 'rolled_back', runs: 'releases/1.0.0' });
  });
});
