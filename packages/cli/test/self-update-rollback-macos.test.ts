// The rollback of `vibem self-update` on a Mac (VM-2380, found by the core bug hunt VM-2222): it finds the job in the
// launchd domain install.sh put it in (`gui/<uid>`; `user/<uid>` over SSH without a login), else the failed master keeps
// the lock of the data directory and the restore is refused; and it retries a start launchd refuses for a moment.
import { afterEach, describe, expect, it } from 'vitest';
import { nativeMachine, type NativeMachine } from './native-machine.js';

describe('vibem self-update on a Mac, rollback (VM-2380)', () => {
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
    expect((await failedUpdate('user/501')).events).toBe('restored');
  });

  it('over SSH without a login (user/501) the old release runs again too', async () => {
    const r = await failedUpdate('user/501');
    expect({ status: r.status, runs: r.runs }, r.log.join('\n')).toEqual({
      status: 'rolled_back',
      runs: 'releases/1.0.0',
    });
  });

  it('an install made over SSH stays in user/501 once somebody is logged in (VM-2951)', async () => {
    m = nativeMachine('darwin', { uid: 501 });
    m.put('domain', 'user/501\n');
    expect(m.install(m.bundle('1.0.0'), ['--role', 'master', ...m.pathArgs]).status).toBe(0);
    m.put('gui-session', 'gui/501');
    const up = m.install(m.bundle('1.1.0'), ['--role', 'master', ...m.pathArgs]);
    expect(up.status, up.out).toBe(0);
    m.put('broken', '1.2.0');
    const { file, sha256 } = m.tarball('1.2.0');
    const { result, log } = await m.selfUpdate({ to: file, sha256, healthTimeoutS: 30 });
    expect({ status: result.status, runs: m.read('runs').trim() }, log.join('\n')).toEqual({
      status: 'rolled_back',
      runs: 'releases/1.1.0',
    });
  });

  it('--no-restart names the domain of the job', async () => {
    m = nativeMachine('darwin', { uid: 501 });
    m.put('domain', 'user/501\n');
    expect(m.install(m.bundle('1.0.0'), ['--role', 'master', ...m.pathArgs]).status).toBe(0);
    const { file, sha256 } = m.tarball('1.1.0');
    const { log } = await m.selfUpdate({ to: file, sha256, noRestart: true });
    expect(log.at(-1)).toMatch(/launchctl kickstart -k user\/501\/com\.vibemachine\.master$/);
  });

  describe('launchd refuses the first bootstrap after a bootout (VM-2173)', () => {
    const update = async (refused: string, broken = '') => {
      m = nativeMachine('darwin', { uid: 501 });
      expect(m.install(m.bundle('1.0.0'), ['--role', 'master', ...m.pathArgs]).status).toBe(0);
      m.put('broken', broken);
      m.put('bootstrap-fails-once-for', refused);
      const { file, sha256 } = m.tarball('1.1.0');
      const { result, log } = await m.selfUpdate({ to: file, sha256, healthTimeoutS: 30 });
      return { got: { status: result.status, runs: m.read('runs').trim() }, log: log.join('\n') };
    };

    it('control: install.sh retries it, the update goes through', async () => {
      const r = await update('1.1.0');
      expect(r.got, r.log).toEqual({ status: 'updated', runs: 'releases/1.1.0' });
    });

    it('the rollback retries it too', async () => {
      const r = await update('1.0.0', '1.1.0');
      expect(r.got, r.log).toEqual({ status: 'rolled_back', runs: 'releases/1.0.0' });
    });
  });
});
