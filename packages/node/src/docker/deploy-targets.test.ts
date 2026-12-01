import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEPLOY_TARGETS_FILE,
  DeployTargetSource,
  loadDeployTargets,
  ownComposeProject,
  parseDeployTargets,
} from './deploy-targets.js';

const dev = {
  compose_project: 'vibem-dev',
  ports: [3100],
  binds: ['/var/run/docker.sock', '/home/user/.local/share/vibemachine/node/'],
  volumes: ['vibem-dev-data'],
  image_repos: ['vibemachine'],
  env: { VIBEM_DEV_HEALTH_URL: 'http://10.0.1.5:3100/api/v1/health' },
};

describe('node deploy targets (VM-230)', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('parses a target; binds are normalised', () => {
    const { targets, refused } = parseDeployTargets({ targets: { dev } });
    expect(refused).toEqual([]);
    expect(targets.get('dev')).toEqual({
      name: 'dev',
      composeProject: 'vibem-dev',
      ports: [3100],
      binds: ['/var/run/docker.sock', '/home/user/.local/share/vibemachine/node'],
      volumes: ['vibem-dev-data'],
      imageRepos: ['vibemachine'],
      env: { VIBEM_DEV_HEALTH_URL: 'http://10.0.1.5:3100/api/v1/health' },
    });
  });

  it('refuses the compose project the node itself runs in (an instance never deploys itself)', () => {
    const { targets, refused } = parseDeployTargets(
      { targets: { dev, prod: { ...dev, compose_project: 'vibem-prod' } } },
      'vibem-prod',
    );
    expect([...targets.keys()]).toEqual(['dev']);
    expect(refused).toEqual([{ name: 'prod', reason: expect.stringContaining('never deploys itself') }]);
  });

  it('image_repos takes repositories and <repo>:<tag prefix>* (VM-232)', () => {
    const entry = { ...dev, image_repos: ['vibemachine:deploy-*', 'vibemachine-run:dev-*', 'registry:5000/app'] };
    const { targets } = parseDeployTargets({ targets: { dev: entry } });
    expect(targets.get('dev')?.imageRepos).toEqual(entry.image_repos);
  });

  it.each([
    ['bad name', 'Dev', dev, /name/],
    ['no project', 'x', { ...dev, compose_project: undefined }, /compose_project/],
    ['bad project', 'x', { ...dev, compose_project: 'Vibem Dev' }, /compose_project/],
    ['bad port', 'x', { ...dev, ports: [0] }, /ports/],
    ['relative bind', 'x', { ...dev, binds: ['data'] }, /absolute/],
    ['dotted bind', 'x', { ...dev, binds: ['/a/../etc'] }, /normalised/],
    ['root bind', 'x', { ...dev, binds: ['/'] }, /bind \/ is not allowed/],
    ['bad volume', 'x', { ...dev, volumes: ['../x'] }, /volumes/],
    ['bad env', 'x', { ...dev, env: { lower: 'x' } }, /env/],
    ['repo wildcard without a tag', 'x', { ...dev, image_repos: ['vibemachine*'] }, /image_repos/],
    ['wildcard inside a tag', 'x', { ...dev, image_repos: ['vibemachine:de*v'] }, /image_repos/],
  ])('refuses %s', (_why, name, entry, reason) => {
    const { targets, refused } = parseDeployTargets({ targets: { [name]: entry } });
    expect(targets.size).toBe(0);
    expect(refused[0]?.reason).toMatch(reason);
  });

  it('loads the file from the data dir; a missing file means no targets; broken JSON is reported', async () => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-targets-'));
    expect(await loadDeployTargets(dir)).toEqual({ targets: new Map(), refused: [] });
    writeFileSync(join(dir, DEPLOY_TARGETS_FILE), JSON.stringify({ targets: { dev } }));
    expect([...(await loadDeployTargets(dir)).targets.keys()]).toEqual(['dev']);
    writeFileSync(join(dir, DEPLOY_TARGETS_FILE), '{');
    expect((await loadDeployTargets(dir)).refused[0]?.reason).toMatch(/invalid JSON/);
  });

  it("finds the node's own compose project from its container", async () => {
    const inspect = async (id: string) => (id === 'abc123' ? { 'com.docker.compose.project': 'vibem-prod' } : null);
    expect(await ownComposeProject(inspect, 'abc123')).toBe('vibem-prod');
    expect(await ownComposeProject(inspect, 'other')).toBeUndefined();
    expect(await ownComposeProject(inspect, undefined)).toBeUndefined();
  });
});

describe('DeployTargetSource (VM-231)', () => {
  it('names the loaded targets for the hello, re-reads the file per deployment and logs refused entries', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vibem-dt-'));
    try {
      const logs: string[] = [];
      const source = new DeployTargetSource({
        dataDir: dir,
        ownProject: () => Promise.resolve('vibem-prod'),
        log: (m) => logs.push(m),
      });
      expect(source.names()).toEqual([]);
      const write = (targets: unknown) => writeFileSync(join(dir, DEPLOY_TARGETS_FILE), JSON.stringify({ targets }));
      write({ staging: { ...dev, compose_project: 'vibem-staging' }, dev, prod: { compose_project: 'vibem-prod' } });
      await source.load();
      expect(source.names()).toEqual(['dev', 'staging']);
      expect(source.refused()).toEqual([
        { name: 'prod', reason: expect.stringContaining('an instance never deploys itself') },
      ]);
      expect(logs).toEqual([
        'deploy target prod refused: compose_project vibem-prod is the instance this node runs in: an instance never deploys itself',
      ]);
      // An edit applies to the next deployment without a restart.
      write({ dev: { ...dev, ports: [3100, 3101] } });
      expect((await source.get('dev'))?.ports).toEqual([3100, 3101]);
      expect(await source.get('staging')).toBeUndefined();
      expect(source.names()).toEqual(['dev']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
