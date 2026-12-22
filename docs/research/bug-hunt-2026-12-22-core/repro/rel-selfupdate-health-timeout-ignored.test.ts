// VM-2222: `vibem self-update --health-timeout <s>` (default 120) says how long the new release may take to become healthy.
// The bundle's install.sh, which self-update runs first and which starts the service, gives up by itself after 60 tries of
// one second and exits 1. self-update takes that for a failed update and rolls back, before its own wait has begun. A
// master that needs 75 s for its first start (migrations of a large database) can never be updated, whatever is passed.
// Expected (docs/INSTALL-NATIVE.md: "then it waits up to `--health-timeout` seconds (default 120) for the services").
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nativeMachine, type NativeMachine } from './rel-native.js';

describe('vibem self-update of a master with a slow first start (VM-2222)', () => {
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
    const { result } = await m.selfUpdate({ to: file, sha256, noBackup: true, ...(healthTimeoutS ? { healthTimeoutS } : {}) });
    return { status: result.status, error: result.error, runs: m.read('runs').trim() };
  };

  it('control: a start of 20 s is updated', async () => {
    expect(await update(20)).toEqual({ status: 'updated', error: undefined, runs: 'releases/1.1.0' });
  });

  it('a start of 75 s is within the default of 120 s', async () => {
    // While the bug is there: { status: 'rolled_back', error: 'install.sh of 1.1.0 failed (exit 1)', runs: 'releases/1.0.0' }.
    expect(await update(75)).toEqual({ status: 'updated', error: undefined, runs: 'releases/1.1.0' });
  });

  it('--health-timeout 600 covers a start of 5 minutes', async () => {
    expect(await update(300, 600)).toEqual({ status: 'updated', error: undefined, runs: 'releases/1.1.0' });
  });
});
