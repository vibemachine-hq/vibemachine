// VM-2222: `install.sh --update` (Docker) writes the new version into .env before it downloads the images. When the network
// goes away during that download, the rollback fails too: it wants the old install.sh and compose files from the network.
// .env keeps naming the new version while the old one runs, and the next `--update` reads "current" from .env: "Already
// on v1.1.0: nothing to do", exit 0. The machine stays on the old version and every further update says it is up to date.
// The same cause leaves no way back from a nightly whose git tag was pruned (scripts/prune-nightlies.sh keeps 14): its
// install.sh is a 404, so an update that breaks the master is not rolled back at all.
// Expected (docs/INSTALL.md › Updating: "already on the target, it does nothing"; exit 1 = "the previous version runs"):
// once the network is back the same command updates the machine.
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dockerInstall, type DockerInstall } from './rel-docker-update.js';

describe('install.sh --update after an update that lost the network (VM-2222)', () => {
  let m: DockerInstall;
  beforeEach(() => {
    m = dockerInstall(['v1.0.0', 'v1.1.0']);
    const first = m.install('--version', 'v1.0.0', '--host', '192.0.2.10');
    expect(first.status, first.stderr).toBe(0);
  });
  afterEach(() => m.remove());

  it('control: when only the image download fails, the same command works the next time', () => {
    m.flag('pull-fails-v1.1.0');
    expect(m.install('--update', '--version', 'v1.1.0').status).toBe(1);
    m.clear('pull-fails-v1.1.0');
    const again = m.install('--update', '--version', 'v1.1.0');
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(m.state()).toMatchObject({ runs: 'v1.1.0', env: 'v1.1.0' });
  });

  it('when the network was gone altogether, the same command updates once it is back', () => {
    m.flag('pull-fails-v1.1.0');
    m.flag('offline-after-files');
    const lost = m.install('--update', '--version', 'v1.1.0');
    expect(lost.status).toBe(2);
    expect(lost.stderr).toContain('the rollback failed');
    for (const f of ['pull-fails-v1.1.0', 'offline-after-files', 'offline-next', 'offline']) m.clear(f);

    const again = m.install('--update', '--version', 'v1.1.0');
    expect(again.status, again.stderr).toBe(0);
    // While the bug is there: "Already on v1.1.0: nothing to do." and { runs: 'v1.0.0', env: 'v1.1.0' }.
    expect(again.stdout).not.toContain('Already on v1.1.0');
    expect(m.state()).toMatchObject({ runs: 'v1.1.0', env: 'v1.1.0' });
  });

  it('a broken release is rolled back when the old release is no longer on GitHub (a pruned nightly)', () => {
    rmSync(join(m.stub, '../raw/v1.0.0'), { recursive: true });
    m.flag('broken', 'v1.1.0');
    const r = m.install('--update', '--version', 'v1.1.0');
    // While the bug is there: exit 2, "could not download install.sh of v1.0.0", and the broken v1.1.0 stays.
    expect({ status: r.status, runs: m.state().runs }, r.stdout + r.stderr).toEqual({ status: 1, runs: 'v1.0.0' });
  });
});
