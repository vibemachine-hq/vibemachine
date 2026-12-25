// `vibem self-update` with the real install.sh (VM-2378, found by the core bug hunt VM-2222): `--health-timeout <s>`
// (default 120) says how long the new release may take to become healthy. install.sh used to give up by itself after a
// minute, which self-update took for a broken release.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nativeMachine, type NativeMachine } from './native-machine.js';

describe('vibem self-update of a master with a slow first start (VM-2378)', () => {
  let m: NativeMachine;
  beforeEach(() => {
    m = nativeMachine('darwin', { uid: 501 });
    const first = m.install(m.bundle('1.0.0'), ['--role', 'master', ...m.pathArgs]);
    expect(first.out).toContain('VibeMachine 1.0.0 (master) installed and running.');
  });
  afterEach(() => m.remove());

  const update = async (slow: number, healthTimeoutS?: number) => {
    m.put('slow', `${slow}\n`);
    const { file, sha256 } = m.tarball('1.1.0');
    const { result } = await m.selfUpdate({
      to: file,
      sha256,
      noBackup: true,
      ...(healthTimeoutS ? { healthTimeoutS } : {}),
    });
    return { status: result.status, error: result.error, runs: m.read('runs').trim() };
  };

  it('control: a start of 20 s is updated', async () => {
    expect(await update(20)).toEqual({ status: 'updated', error: undefined, runs: 'releases/1.1.0' });
  });

  it('a start of 75 s is within the default of 120 s', async () => {
    expect(await update(75)).toEqual({ status: 'updated', error: undefined, runs: 'releases/1.1.0' });
  });

  it('--health-timeout 600 covers a start of 5 minutes', async () => {
    expect(await update(300, 600)).toEqual({ status: 'updated', error: undefined, runs: 'releases/1.1.0' });
  });

  it('a start longer than --health-timeout is rolled back, with the wait as the reason', async () => {
    m.put('broken', '1.1.0\n');
    expect(await update(0, 20)).toEqual({
      status: 'rolled_back',
      error: expect.stringMatching(/^not healthy after 20 s \(the master does not answer/),
      runs: 'releases/1.0.0',
    });
  });

  it('install.sh by hand waits 3 minutes, or VIBEM_INSTALL_HEALTH_TIMEOUT seconds', () => {
    m.put('slow', '150\n');
    const next = m.bundle('1.1.0');
    expect(m.install(next, m.pathArgs)).toMatchObject({
      status: 0,
      out: expect.stringContaining('VibeMachine 1.1.0 (master) installed and running.'),
    });
    const short = m.install(m.bundle('1.2.0'), m.pathArgs, { VIBEM_INSTALL_HEALTH_TIMEOUT: '30' });
    expect(short.status).toBe(1);
    expect(short.out).toContain('the master did not become healthy in 30 s');
    const bad = m.install(next, m.pathArgs, { VIBEM_INSTALL_HEALTH_TIMEOUT: 'soon' });
    expect(bad.status).toBe(1);
    expect(bad.out).toContain('VIBEM_INSTALL_HEALTH_TIMEOUT');
    expect(m.read('runs').trim()).toBe('releases/1.2.0'); // refused before anything changed
  });
});
