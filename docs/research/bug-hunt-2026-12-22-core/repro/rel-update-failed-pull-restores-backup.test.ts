// VM-2222: `install.sh --update` (Docker) takes the master backup first and then downloads the new release's images. When
// that download fails, the new version never started and the old master went on working all the time. The rollback still
// stops it and restores the backup, so everything since the backup is gone (reports of runs, tasks, answers, merges).
// Expected (docs/INSTALL.md › Updating: "When the new version does not start, it … restores the backup"; vibem self-update
// restores only after the switch, else "<old> still runs"): a failed download leaves the running master and its data alone.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dockerInstall, type DockerInstall } from './rel-docker-update.js';

describe('install.sh --update when the new version never started (VM-2222)', () => {
  let m: DockerInstall;
  beforeEach(() => {
    m = dockerInstall(['v1.0.0', 'v1.1.0']);
    const first = m.install('--version', 'v1.0.0', '--host', '192.0.2.10');
    expect(first.status, first.stderr).toBe(0);
    expect(m.state()).toEqual({ runs: 'v1.0.0', env: 'v1.0.0', events: [] });
  });
  afterEach(() => m.remove());

  it('control: an update that works restores nothing', () => {
    const r = m.install('--update', '--version', 'v1.1.0');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(m.state()).toEqual({ runs: 'v1.1.0', env: 'v1.1.0', events: [] });
  });

  it('control: a new version that started and is not healthy is rolled back with the backup', () => {
    m.flag('broken', 'v1.1.0');
    const r = m.install('--update', '--version', 'v1.1.0');
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(m.state()).toEqual({ runs: 'v1.0.0', env: 'v1.0.0', events: ['stop', 'restore'] });
  });

  it('a failed image download does not stop the running master and does not restore the backup over it', () => {
    m.flag('pull-fails-v1.1.0');
    const r = m.install('--update', '--version', 'v1.1.0');
    expect(r.stderr).toContain('The update to v1.1.0 failed (exit 18).');
    // While the bug is there: ['stop', 'restore'], and the output ends with "Rolled back: … with the backup … restored".
    expect(m.state()).toEqual({ runs: 'v1.0.0', env: 'v1.0.0', events: [] });
  });
});
