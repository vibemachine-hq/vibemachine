// VM-2222: `--uninstall --purge` of a native install whose data was put elsewhere with `--data` (or whose app, settings or
// commands were moved) says "VibeMachine removed with its data and settings", but it only looks at the default paths: the
// data directory with the database, the vault key and the provider logins stays. install.conf, which names the real paths
// (self-update and the user removal read it), is deleted, so nothing on the machine tells where they are.
// Expected (docs/INSTALL-NATIVE.md › Uninstall: "--uninstall --purge # also /var/lib/vibemachine, …"; "`--prefix`, `--data`, …
// to move the paths below"): the paths of this install are removed.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nativeMachine, type NativeMachine } from './rel-native.js';

// A LaunchAgent install, because all of its default paths are below $HOME (the test never touches /opt or /var/lib).
describe('install.sh --uninstall --purge of a native install with its data elsewhere (VM-2222)', () => {
  let m: NativeMachine;
  let base: string;
  let data: string;
  beforeEach(() => {
    m = nativeMachine('darwin', { uid: 501 });
    base = join(m.dir, 'home/Library/VibeMachine-native');
    data = join(m.dir, 'big-disk/vibemachine');
  });
  afterEach(() => m.remove());

  it('control: with the default paths everything goes', () => {
    expect(m.install(m.bundle('1.0.0'), ['--role', 'master', '--no-start']).status).toBe(0);
    expect(existsSync(join(base, 'data/master'))).toBe(true);
    const r = m.install(join(base, 'app/current'), ['--uninstall', '--purge']);
    expect(r.out).toContain('VibeMachine removed with its data and settings.');
    expect(existsSync(base)).toBe(false);
  });

  it('data moved with --data goes too', () => {
    expect(m.install(m.bundle('1.0.0'), ['--role', 'master', '--no-start', '--data', data]).status).toBe(0);
    expect(existsSync(join(data, 'master'))).toBe(true);
    const r = m.install(join(base, 'app/current'), ['--uninstall', '--purge']);
    expect(r.out).toContain('VibeMachine removed with its data and settings.');
    // While the bug is there the directory is still complete.
    expect(existsSync(join(data, 'master'))).toBe(false);
  });

  it('the app moved with --prefix goes too', () => {
    const app = join(m.dir, 'big-disk/app');
    expect(m.install(m.bundle('1.0.0'), ['--role', 'master', '--no-start', '--prefix', app]).status).toBe(0);
    const r = m.install(join(app, 'current'), ['--uninstall']);
    expect(r.out).toContain('VibeMachine removed; data in');
    // While the bug is there: only the commands, the service file and install.conf are gone.
    expect(existsSync(join(app, 'releases'))).toBe(false);
  });
});
