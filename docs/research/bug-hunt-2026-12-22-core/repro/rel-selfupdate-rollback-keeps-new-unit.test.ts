// VM-2222: a rolled back `vibem self-update` puts back the release link, install.conf (VM-668) and the database, but not the
// unit that the failed release's install.sh wrote. The unit names that release's run image (VIBEM_RUN_IMAGE, VM-1848), so
// the restored release starts its runs, tool installs and logins in the run image of the release that was just rejected.
// Expected (docs/INSTALL-NATIVE.md: the units "restart on the old one"; install.sh: "The run image of this release"): after
// the rollback the unit is the restored release's.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nativeMachine, type NativeMachine } from './rel-native.js';

const me = process.env.USER || 'root';

describe('a rolled back vibem self-update (VM-2222)', () => {
  let m: NativeMachine;
  afterEach(() => m.remove());
  const update = async () => {
    const { file, sha256 } = m.tarball('1.1.0');
    return (await m.selfUpdate({ to: file, sha256, noBackup: true, healthTimeoutS: 5 })).result.status;
  };

  describe('Linux, systemd unit', () => {
    beforeEach(() => {
      m = nativeMachine('linux');
      m.put('users', me);
      const first = m.install(m.bundle('1.0.0'), ['--role', 'master', '--user', me, ...m.pathArgs]);
      expect(first.status, first.out).toBe(0);
    });
    const image = () =>
      /^Environment=VIBEM_RUN_IMAGE=.*:(.*)$/m.exec(readFileSync(join(m.paths.units, 'vibemachine-master.service'), 'utf8'))?.[1];
    const conf = () => /^VIBEM_INSTALL_VERSION=(.*)$/m.exec(readFileSync(join(m.paths.etc, 'install.conf'), 'utf8'))?.[1];

    it('control: an update that works moves the run image to the new release', async () => {
      expect(image()).toBe('v1.0.0');
      // systemd is a stand-in here: every start is healthy.
      m.put('runs', 'releases/1.1.0');
      expect(await update()).toBe('updated');
      expect({ image: image(), conf: conf() }).toEqual({ image: 'v1.1.0', conf: '1.1.0' });
    });

    it('the restored release gets its own run image back', async () => {
      // Never healthy, so the update is rolled back (the old release is not healthy either on this stand-in machine).
      m.put('runs', '');
      expect(await update()).toBe('rollback_failed');
      expect(existsSync(join(m.paths.prefix, 'releases/1.1.0'))).toBe(false);
      // While the bug is there: { image: 'v1.1.0', conf: '1.0.0' }.
      expect({ image: image(), conf: conf() }).toEqual({ image: 'v1.0.0', conf: '1.0.0' });
    });
  });

  describe('macOS, launchd job', () => {
    it('the restored release gets its own run image back', async () => {
      m = nativeMachine('darwin', { uid: 501 });
      expect(m.install(m.bundle('1.0.0'), ['--role', 'master', ...m.pathArgs]).status).toBe(0);
      const image = () =>
        /<key>VIBEM_RUN_IMAGE<\/key><string>.*:(.*)<\/string>/.exec(readFileSync(join(m.paths.units, 'com.vibemachine.master.plist'), 'utf8'))?.[1];
      expect(image()).toBe('v1.0.0');
      m.put('broken', '1.1.0');
      expect(await update()).toBe('rolled_back');
      expect({ runs: m.read('runs').trim(), image: image() }).toEqual({ runs: 'releases/1.0.0', image: 'v1.0.0' });
    });
  });
});
