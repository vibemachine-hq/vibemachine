// VM-2389: `install.sh --update` (Docker). A new version that never started (download, build or backup failed) leaves
// the running master and its data alone, and the same command works the next time; one that started and is unhealthy is
// rolled back with the backup, from local copies of the old files (no network: the old release may be gone from GitHub).
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dockerInstall } from './install-docker-fake.mjs';

const OLD = 'v1.0.0';
const NEW = 'v1.1.0';

describe('install.sh --update of a Docker install that fails (VM-2389)', () => {
  let m;
  let before;
  const files = () =>
    ['.env', 'docker-compose.yml', 'docker-compose.release.yml'].map((f) => readFileSync(join(m.vm, f), 'utf8'));
  const update = (...args) => m.install('--update', '--version', NEW, ...args);
  beforeEach(() => {
    m = dockerInstall([OLD, NEW]);
    const first = m.install('--version', OLD, '--host', '192.0.2.10');
    expect(first.status, first.stderr).toBe(0);
    before = files();
  });
  afterEach(() => m.remove());

  it('an update that works restores nothing; the images are there before the backup, the backup before the start', () => {
    const from = m.calls().length;
    const r = update();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(m.state()).toEqual({ runs: NEW, env: NEW, events: [] });
    const steps = m
      .calls()
      .slice(from)
      .map((c) => /compose pull|vibem-master backup|compose up/.exec(c)?.[0])
      .filter(Boolean);
    expect(steps).toEqual(['compose pull', 'vibem-master backup', 'compose pull', 'compose up']);
    expect(update().stdout).toContain(`Already on ${NEW}: nothing to do.`);
  });

  it('a failed image download does not stop the master, restores nothing and can be repeated', () => {
    m.flag(`pull-fails-${NEW}`);
    const r = update();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`The update to ${NEW} failed (exit 18).`);
    expect(r.stderr).toContain(`${NEW} never started: ${OLD} stays`);
    expect(m.state()).toEqual({ runs: OLD, env: OLD, events: [] });
    expect(files()).toEqual(before);
    m.clear(`pull-fails-${NEW}`);
    expect(update().status).toBe(0);
    expect(m.state()).toEqual({ runs: NEW, env: NEW, events: [] });
  });

  it('a network that is gone altogether changes nothing, and the same command updates once it is back', () => {
    m.flag(`pull-fails-${NEW}`);
    m.flag('offline-after-files');
    const lost = update();
    expect(lost.status, lost.stdout + lost.stderr).toBe(1);
    expect(m.state()).toEqual({ runs: OLD, env: OLD, events: [] });
    expect(files()).toEqual(before);
    for (const f of [`pull-fails-${NEW}`, 'offline-after-files', 'offline']) m.clear(f);
    const again = update();
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).not.toContain('Already on');
    expect(m.state()).toEqual({ runs: NEW, env: NEW, events: [] });
  });

  it('a failed backup leaves the old files and the old version', () => {
    m.flag('backup-fails');
    const r = update();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('nothing changed');
    expect(m.state()).toEqual({ runs: OLD, env: OLD, events: [] });
    expect(files()).toEqual(before);
  });

  it('an old master stopped for a switch that did not happen starts again with the data it has', () => {
    m.flag(`up-fails-${NEW}`);
    const r = update();
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(m.state()).toEqual({ runs: OLD, env: OLD, events: [] });
  });

  it('an unhealthy new version is rolled back with the backup, also when the old release is gone from GitHub', () => {
    rmSync(m.raw(OLD), { recursive: true });
    m.flag('broken', NEW);
    const r = update();
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain(`Rolled back: ${OLD} runs again with the backup`);
    expect(m.state()).toEqual({ runs: OLD, env: OLD, events: ['stop', 'restore'] });
    expect(files()).toEqual(before);
  });

  describe('built from source', () => {
    const compose = () => readFileSync(join(m.vm, 'src/docker-compose.yml'), 'utf8').split('\n')[0];
    beforeEach(() => {
      m.remove();
      m = dockerInstall([OLD, NEW]);
      m.gitReleases();
      const first = m.install('--version', OLD, '--host', '192.0.2.10', '--from-source');
      expect(first.status, first.stderr).toBe(0);
      expect(compose()).toBe(`# ${OLD}`);
    });

    it('a failed build leaves the running master and puts the checkout back', () => {
      m.flag('build-fails');
      const r = update();
      expect(r.status, r.stdout + r.stderr).toBe(1);
      expect(m.state()).toEqual({ runs: OLD, env: OLD, events: [] });
      expect(compose()).toBe(`# ${OLD}`);
    });

    it('the updated master gets the run image built with it, a rolled back one its old one', () => {
      expect(update().status).toBe(0);
      expect(m.state()).toEqual({ runs: NEW, env: NEW, events: [] });
      expect(m.runImage()).toBe(`vibemachine-run:${NEW}`);
      m.flag('broken', OLD);
      expect(m.install('--update', '--version', OLD).status).toBe(1);
      expect(m.state()).toEqual({ runs: NEW, env: NEW, events: ['stop', 'restore'] });
      expect(m.runImage()).toBe(`vibemachine-run:${NEW}`);
      expect(compose()).toBe(`# ${NEW}`);
    });
  });

  describe('after an update that was cut off half-way: .env names the new version, the old one runs', () => {
    beforeEach(() => {
      const env = before[0].replace(`VERSION=${OLD}`, `VERSION=${NEW}`).replace(`TAG=${OLD}`, `TAG=${NEW}`);
      writeFileSync(join(m.vm, '.env'), env);
      expect(m.state()).toMatchObject({ runs: OLD, env: NEW });
    });

    it('the same command updates', () => {
      const r = update();
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain(`${OLD} → ${NEW}`);
      expect(m.state()).toEqual({ runs: NEW, env: NEW, events: [] });
    });

    it('a failure goes back to the version that ran, not to the one .env named', () => {
      m.flag('broken', NEW);
      expect(update().status).toBe(1);
      expect(m.state()).toEqual({ runs: OLD, env: OLD, events: ['stop', 'restore'] });
      expect(files()[0]).toBe(before[0]);
    });
  });
});
