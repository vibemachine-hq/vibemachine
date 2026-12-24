// Moving a native install from root to the system user (`install.sh --user vibemachine`) hands it the settings file too
// (VM-2379, found by the core bug hunt VM-2222): `vibem self-update` runs `vibem-master backup` as that user, and on
// macOS the service itself reads the settings as it.
import { spawnSync } from 'node:child_process';
import { chmodSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { nativeMachine, type NativeMachine } from './native-machine.js';

describe('a native install moved from root to the system user (VM-2379)', () => {
  let m: NativeMachine;
  afterEach(() => m.remove());
  const group = (file: string) =>
    readFileSync(join(m.stub, 'calls'), 'utf8')
      .split('\n')
      .map((l) => new RegExp(`^chown \\S*:(\\S+) .*${file}$`).exec(l)?.[1])
      .filter(Boolean)
      .at(-1);
  const linux = (user: string) => {
    m = nativeMachine('linux');
    m.put('users', 'vibemachine');
    m.put('runs', 'started by systemd');
    const first = m.install(m.bundle('1.0.0'), ['--role', 'master', '--user', user, ...m.pathArgs]);
    expect(first.status, first.out).toBe(0);
  };
  const update = async () => {
    const { file, sha256 } = m.tarball('1.1.0');
    return m.selfUpdate({ to: file, sha256 }).then(
      (r) => r.result.status,
      (err: Error) => err.message,
    );
  };

  it('control: a new install as vibemachine can be updated', async () => {
    linux('vibemachine');
    expect(group('vibemachine.env')).toBe('vibemachine');
    expect(await update()).toBe('updated');
  });

  it('after the move it can be updated too', async () => {
    linux('root');
    const moved = m.install(m.bundle('1.0.0'), ['--user', 'vibemachine', ...m.pathArgs]);
    expect(moved.out).toContain('moved this install from user root to vibemachine');
    expect(await update()).toBe('updated');
  });

  it('an install moved before the fix is repaired by the next install.sh', () => {
    linux('vibemachine');
    m.put('calls', '');
    expect(m.install(m.bundle('1.1.0'), m.pathArgs).status).toBe(0);
    expect(group('vibemachine.env')).toBe('vibemachine');
  });

  it.skipIf(process.getuid?.() === 0)('a command that may not read the settings says so and stops', () => {
    linux('vibemachine');
    const env = join(m.paths.etc, 'vibemachine.env');
    chmodSync(env, 0o000);
    const r = spawnSync(join(m.paths.bin, 'vibem-master'), ['backup'], { encoding: 'utf8' });
    chmodSync(env, 0o640);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(
      /^vibem-master: cannot read the settings .*vibemachine\.env as .*service user vibemachine$/m,
    );
  });

  it('macOS: the service, which reads the settings as its user, may read them after the move', () => {
    m = nativeMachine('darwin', { uid: 0 });
    m.put('users', 'vibemachine');
    m.put('domain', 'system');
    expect(
      m.install(m.bundle('1.0.0'), ['--role', 'master', '--user', 'root', '--no-start', ...m.pathArgs]).status,
    ).toBe(0);
    const moved = m.install(m.bundle('1.0.0'), ['--user', 'vibemachine', '--no-start', ...m.pathArgs]);
    expect(moved.out).toContain('moved this install from user root to vibemachine');
    expect(readFileSync(join(m.paths.units, 'com.vibemachine.master.plist'), 'utf8')).toContain(
      '<key>UserName</key><string>vibemachine</string>',
    );
    expect(group('vibemachine.env')).toBe('vibemachine');
  });
});
