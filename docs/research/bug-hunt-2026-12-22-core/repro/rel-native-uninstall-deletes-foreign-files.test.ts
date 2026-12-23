// VM-2222: the native installer creates `<prefix>/releases`, `<data>/master` and `<data>/node` inside the directories it is
// given, but `--uninstall` removes the whole `<prefix>` and `--purge` the whole `<data>` and `<etc>`. With a directory that
// holds other things (`--data /mnt/ssd`, `--prefix /usr/local`) everything else in it is deleted without a question.
// With the data below the prefix (`--prefix /srv/vibemachine --data /srv/vibemachine/data`) a plain --uninstall deletes the
// database and the vault key, and then says that the data was kept.
// Expected (images/native/install.sh header: "--uninstall … remove the app, units and commands; data and config stay unless
// --purge"; for `--bin` it removes "Only our own wrappers"): only what the installer made is removed.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nativeMachine, type NativeMachine } from './rel-native.js';

describe('install.sh --uninstall of a native install in directories with other files (VM-2222)', () => {
  let m: NativeMachine;
  let paths: string[];
  const foreign = (p: string) => join(p, 'photos/holiday.jpg');
  const at = (name: string) => join(m.dir, name);
  beforeEach(() => {
    m = nativeMachine('darwin', { uid: 501 });
    for (const p of ['usr-local', 'ssd', 'bin']) {
      mkdirSync(join(at(p), 'photos'), { recursive: true });
      writeFileSync(foreign(at(p)), 'not ours');
    }
    paths = ['--prefix', at('usr-local'), '--data', at('ssd'), '--bin', at('bin'), '--etc', at('etc'), '--systemd-dir', at('LaunchAgents')];
    const r = m.install(m.bundle('1.0.0'), ['--role', 'master', '--no-start', ...paths]);
    expect(r.status, r.out).toBe(0);
  });
  afterEach(() => m.remove());

  it('control: --bin keeps other files, and without --purge the data stays', () => {
    expect(existsSync(join(at('bin'), 'vibem'))).toBe(true);
    expect(m.install(m.bundle('1.0.0'), ['--uninstall', ...paths]).status).toBe(0);
    expect(existsSync(join(at('bin'), 'vibem'))).toBe(false);
    expect(existsSync(foreign(at('bin')))).toBe(true);
    expect(existsSync(foreign(at('ssd')))).toBe(true);
  });

  it('--uninstall removes the app from --prefix, not the other files there', () => {
    m.install(m.bundle('1.0.0'), ['--uninstall', ...paths]);
    expect(existsSync(join(at('usr-local'), 'releases'))).toBe(false);
    expect(existsSync(foreign(at('usr-local')))).toBe(true);
  });

  it('--purge removes the data from --data, not the other files there', () => {
    m.install(m.bundle('1.0.0'), ['--uninstall', '--purge', ...paths]);
    expect(existsSync(join(at('ssd'), 'master'))).toBe(false);
    expect(existsSync(foreign(at('ssd')))).toBe(true);
  });

  it('a plain --uninstall keeps data and settings that lie below --prefix, as it says', () => {
    const app = at('srv/vibemachine');
    const own = ['--prefix', app, '--data', join(app, 'data'), '--etc', join(app, 'etc'), '--bin', at('bin'), '--systemd-dir', at('LaunchAgents')];
    expect(m.install(m.bundle('1.0.0'), ['--role', 'master', '--no-start', ...own]).status).toBe(0);
    writeFileSync(join(app, 'data/master/vibem.db'), 'the database');
    const r = m.install(m.bundle('1.0.0'), ['--uninstall', ...own]);
    expect(r.out).toContain(`data in ${join(app, 'data')} and settings in ${join(app, 'etc')} were kept`);
    expect(existsSync(join(app, 'data/master/vibem.db'))).toBe(true);
  });
});
