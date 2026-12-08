// Node auto-update, part A (task VM-438): the target build per channel and whether the node runs it.
import type { Job, Node } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { autoUpdateState, nodeImageOfBuild, type MasterBuild } from './auto-update.js';

const C1 = '1111111111111111111111111111111111111111';
const C2 = '2222222222222222222222222222222222222222';

const job = (over: Partial<Job> & { result?: Record<string, unknown> | null; params?: Record<string, unknown> }) =>
  ({
    id: 'J',
    kind: 'node.image_build',
    status: 'succeeded',
    params: {},
    result: { pushed: true, arch: 'arm64', image: 'reg.example/vibemachine/vibemachine:0.4.0-arm64', commit: C1 },
    ...over,
  }) as unknown as Job;

const node = (channel: string | undefined, over: Partial<Node> = {}) =>
  ({
    arch: 'arm64',
    vibem_version: '0.4.0',
    settings: channel ? { 'maintenance.auto_update': channel } : {},
    ...over,
  }) as Pick<Node, 'arch' | 'vibem_version' | 'settings'>;

const master: MasterBuild = { version: '0.4.0', commit: C1, dirty: false, release: false };

describe('nodeImageOfBuild (VM-438)', () => {
  it('the newest pushed node image of the commit for the arch; run images, failures and other builds do not count', () => {
    const jobs = [
      job({ result: { pushed: true, arch: 'arm64', image: 'run-img', commit: C1 }, params: { target: 'run' } }),
      job({ status: 'failed' }),
      job({ result: { pushed: false, arch: 'arm64', image: 'local', commit: C1 } }),
      job({ result: { pushed: true, arch: 'x64', image: 'amd', commit: C1 } }),
      job({ result: { pushed: true, arch: 'arm64', image: 'old', commit: C2 } }),
      job({}),
    ];
    expect(nodeImageOfBuild(jobs, 'arm64', C1)).toBe('reg.example/vibemachine/vibemachine:0.4.0-arm64');
    expect(nodeImageOfBuild(jobs, 'amd64', C1)).toBe('amd');
    expect(nodeImageOfBuild(jobs, 'arm64', C2)).toBe('old');
    expect(nodeImageOfBuild([], 'arm64', C1)).toBeNull();
  });
});

describe('autoUpdateState (VM-438)', () => {
  const live = { commit: C2 };
  const jobs = [job({})];

  it('off by default; no target without a clean, stamped master build', () => {
    expect(autoUpdateState({ node: node(undefined), live, master, jobs })).toEqual({
      channel: 'off',
      current: { version: '0.4.0', commit: C2 },
      target: null,
      update_available: false,
      reason: 'auto-update is off (maintenance.auto_update)',
    });
    const reason = (m: MasterBuild) => autoUpdateState({ node: node('latest'), live, master: m, jobs }).reason;
    expect(reason({ ...master, commit: null })).toBe(
      'the master runs without a build stamp (from sources): nothing to update to',
    );
    expect(reason({ ...master, dirty: true })).toBe(
      'the master runs an uncommitted build of 11111111: nothing to update to',
    );
  });

  it('stable waits for a tagged release; latest takes the master build once its image is in the registry', () => {
    expect(autoUpdateState({ node: node('stable'), live, master, jobs })).toMatchObject({
      target: null,
      reason: "no stable release yet: the master's build 11111111 is not tagged v0.4.0",
    });
    expect(autoUpdateState({ node: node('latest'), live, master, jobs: [] })).toMatchObject({
      target: null,
      update_available: false,
      reason:
        "no node image of the master's build 11111111 for arm64 in the registry yet (Settings → Registry → Node images builds one)",
    });
    const target = { version: '0.4.0', commit: C1, image: 'reg.example/vibemachine/vibemachine:0.4.0-arm64' };
    expect(autoUpdateState({ node: node('latest'), live, master, jobs })).toEqual({
      channel: 'latest',
      current: { version: '0.4.0', commit: C2 },
      target,
      update_available: true,
      reason: 'runs 0.4.0 (22222222); 0.4.0 (11111111) is available',
    });
    expect(autoUpdateState({ node: node('stable'), live, master: { ...master, release: true }, jobs })).toMatchObject({
      target,
      update_available: true,
    });
  });

  it('a master on a published image is the target at once, on every arch, without a build job (VM-1333)', () => {
    const ghcr = 'ghcr.io/vibemachine-hq/vibemachine:v0.4.0';
    const published = { ...master, release: true, image: ghcr };
    expect(autoUpdateState({ node: node('stable'), live, master: published, jobs: [] })).toMatchObject({
      target: { version: '0.4.0', commit: C1, image: ghcr },
      update_available: true,
    });
    expect(
      autoUpdateState({ node: node('latest', { arch: 'x64' }), live, master: published, jobs }).target?.image,
    ).toBe(ghcr);
    // A local image name is no published one: the registry's build is still needed.
    expect(
      autoUpdateState({ node: node('latest'), live, master: { ...master, image: 'vibemachine:dev' }, jobs: [] }).target,
    ).toBeNull();
  });

  it('up to date on the target build; an unknown build or an offline node', () => {
    expect(autoUpdateState({ node: node('latest'), live: { commit: C1 }, master, jobs })).toMatchObject({
      update_available: false,
      reason: 'up to date',
    });
    expect(autoUpdateState({ node: node('latest'), live: { commit: null }, master, jobs })).toMatchObject({
      update_available: true,
      reason: 'runs 0.4.0 (build unknown); 0.4.0 (11111111) is available',
    });
    expect(autoUpdateState({ node: node('latest'), live: null, master, jobs })).toMatchObject({
      current: { commit: null },
      update_available: false,
      reason: 'not connected',
    });
    // An x64 node (Node's arch name) finds the amd64 image.
    expect(
      autoUpdateState({
        node: node('latest', { arch: 'x64' }),
        live,
        master,
        jobs: [job({ result: { pushed: true, arch: 'amd64', image: 'amd', commit: C1 } })],
      }).target?.image,
    ).toBe('amd');
  });
});
