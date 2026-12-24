// A rolled back `vibem self-update` also puts back the unit that the failed release's install.sh wrote (VM-2380, found by
// the core bug hunt VM-2222): it names that release's run image (VIBEM_RUN_IMAGE, VM-1848).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nativeMachine, type NativeMachine } from './native-machine.js';

const me = process.env.USER || 'root';

describe('a rolled back vibem self-update (VM-2380)', () => {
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
      /^Environment=VIBEM_RUN_IMAGE=.*:(.*)$/m.exec(
        readFileSync(join(m.paths.units, 'vibemachine-master.service'), 'utf8'),
      )?.[1];
    const conf = () =>
      /^VIBEM_INSTALL_VERSION=(.*)$/m.exec(readFileSync(join(m.paths.etc, 'install.conf'), 'utf8'))?.[1];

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
      expect({ image: image(), conf: conf() }).toEqual({ image: 'v1.0.0', conf: '1.0.0' });
      // systemd reads the restored unit before the restart.
      expect(m.read('calls').trim().split('\n').slice(-2)).toEqual([
        'systemctl daemon-reload',
        'systemctl restart vibemachine-master.service',
      ]);
    });
  });

  describe('macOS, launchd job', () => {
    it('the restored release gets its own run image back', async () => {
      m = nativeMachine('darwin', { uid: 501 });
      expect(m.install(m.bundle('1.0.0'), ['--role', 'master', ...m.pathArgs]).status).toBe(0);
      const image = () =>
        /<key>VIBEM_RUN_IMAGE<\/key><string>.*:(.*)<\/string>/.exec(
          readFileSync(join(m.paths.units, 'com.vibemachine.master.plist'), 'utf8'),
        )?.[1];
      expect(image()).toBe('v1.0.0');
      m.put('broken', '1.1.0');
      expect(await update()).toBe('rolled_back');
      expect({ runs: m.read('runs').trim(), image: image() }).toEqual({ runs: 'releases/1.0.0', image: 'v1.0.0' });
      // Loaded again from the restored plist: a kickstart would keep the definition launchd has in memory.
      expect(m.read('calls').trim().split('\n').at(-1)).toMatch(
        /^launchctl bootstrap gui\/501 .*com\.vibemachine\.master\.plist$/,
      );
    });
  });
});
