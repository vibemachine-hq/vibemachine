// VM-2222: moving a native install to the system user (`install.sh --user vibemachine`, the documented way for installs made
// as root) chowns the data but leaves the settings file as root:root 0640. The new service user cannot read it, and the
// command wrapper skips a file it cannot read: `vibem self-update` runs `vibem-master backup` as that user, which finds
// no database, so every later update is refused. On macOS the service itself starts through the wrapper.
// Expected (images/native/install.sh writes the file with `chown root:<group>` for a new install; docs/INSTALL-NATIVE.md ›
// Service user describes the move and › Upgrade the self-update after it): the update works as for a new install.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { nativeMachine, type NativeMachine } from './rel-native.js';

describe('a native install moved from root to the system user (VM-2222)', () => {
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
    // While the bug is there: "the master backup failed (exit 1); --no-backup skips it".
    expect(await update()).toBe('updated');
  });

  it('macOS: the service, which reads the settings as its user, may read them after the move', () => {
    m = nativeMachine('darwin', { uid: 0 });
    m.put('users', 'vibemachine');
    m.put('domain', 'system');
    expect(m.install(m.bundle('1.0.0'), ['--role', 'master', '--user', 'root', '--no-start', ...m.pathArgs]).status).toBe(0);
    const moved = m.install(m.bundle('1.0.0'), ['--user', 'vibemachine', '--no-start', ...m.pathArgs]);
    expect(moved.out).toContain('moved this install from user root to vibemachine');
    expect(readFileSync(join(m.paths.units, 'com.vibemachine.master.plist'), 'utf8')).toContain('<key>UserName</key><string>vibemachine</string>');
    expect(group('vibemachine.env')).toBe('vibemachine');
  });
});
