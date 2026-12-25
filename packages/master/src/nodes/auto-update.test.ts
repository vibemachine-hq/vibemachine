// Node auto-update, part A (task VM-438): the target build per channel and whether the node runs it.
import { PROTOCOL_VERSION, type Node } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { autoUpdateState, refusedForProtocol, type MasterBuild, sameVersion } from './auto-update.js';

const C1 = '1111111111111111111111111111111111111111';
const C2 = '2222222222222222222222222222222222222222';
const GHCR = `ghcr.io/vibemachine-hq/vibemachine:v0.4.0@sha256:${'a'.repeat(64)}`;

const node = (channel: string | undefined, over: Partial<Node> = {}) =>
  ({
    arch: 'arm64',
    vibem_version: '0.4.0',
    settings: channel ? { 'maintenance.auto_update': channel } : {},
    ...over,
  }) as Pick<Node, 'arch' | 'vibem_version' | 'settings'>;

const master: MasterBuild = { version: '0.4.0', commit: C1, dirty: false, release: false, image: GHCR };

describe('autoUpdateState (VM-438)', () => {
  const live = { commit: C2 };

  it('follow_master by default (VM-1593); off; no target without a clean, stamped master build', () => {
    expect(autoUpdateState({ node: node(undefined), live, master }).channel).toBe('follow_master');
    expect(autoUpdateState({ node: node('off'), live, master })).toEqual({
      channel: 'off',
      current: { version: '0.4.0', commit: C2 },
      target: null,
      update_available: false,
      reason: 'auto-update is off (maintenance.auto_update)',
    });
    const reason = (m: MasterBuild) => autoUpdateState({ node: node('latest'), live, master: m }).reason;
    expect(reason({ ...master, commit: null })).toBe(
      'the master runs without a build stamp (from sources): nothing to update to',
    );
    expect(reason({ ...master, dirty: true })).toBe(
      'the master runs an uncommitted build of 11111111: nothing to update to',
    );
  });

  it('stable waits for a tagged release; latest takes the master build at once', () => {
    expect(autoUpdateState({ node: node('stable'), live, master })).toMatchObject({
      target: null,
      reason: "no stable release yet: the master's build 11111111 is not tagged v0.4.0",
    });
    const target = { version: '0.4.0', commit: C1, image: GHCR };
    expect(autoUpdateState({ node: node('latest'), live, master })).toEqual({
      channel: 'latest',
      current: { version: '0.4.0', commit: C2 },
      target,
      update_available: true,
      reason: 'runs 0.4.0 (22222222); 0.4.0 (11111111) is available',
    });
    expect(autoUpdateState({ node: node('stable'), live, master: { ...master, release: true } })).toMatchObject({
      target,
      update_available: true,
    });
  });

  it('the published image the master runs is the target on every arch; a local build has none (VM-1333, VM-1581)', () => {
    expect(autoUpdateState({ node: node('latest', { arch: 'x64' }), live, master }).target?.image).toBe(GHCR);
    for (const image of ['vibemachine:dev', null, undefined]) {
      expect(autoUpdateState({ node: node('latest'), live, master: { ...master, image } })).toMatchObject({
        target: null,
        update_available: false,
        reason:
          'the master runs a local build of 11111111, not a published image: update nodes with the deploy scripts',
      });
    }
  });

  it('a nightly master (VM-1616): the node on its commit is up to date, though it reports X.Y.Z', () => {
    const nightly = { ...master, version: '0.4.0-nightly.20261211' };
    expect(autoUpdateState({ node: node('latest'), live: { commit: C1 }, master: nightly })).toMatchObject({
      update_available: false,
      reason: 'up to date',
    });
    expect(autoUpdateState({ node: node(undefined), live: { commit: C1.slice(0, 8) }, master: nightly })).toMatchObject(
      { update_available: false, reason: 'up to date' },
    );
    expect(autoUpdateState({ node: node('latest'), live: { commit: C2 }, master: nightly })).toMatchObject({
      update_available: true,
      reason: 'runs 0.4.0 (22222222); 0.4.0-nightly.20261211 (11111111) is available',
    });
    // A later pre-release of the day (VM-1949): its version without the suffix is the node's.
    expect(sameVersion('0.4.0', '0.4.0-nightly.20261211.2')).toBe(true);
    expect(sameVersion('0.4.0', '0.4.1-nightly.20261211.2')).toBe(false);
  });

  it('up to date on the target build; an unknown build or an offline node', () => {
    expect(autoUpdateState({ node: node('latest'), live: { commit: C1 }, master })).toMatchObject({
      update_available: false,
      reason: 'up to date',
    });
    expect(autoUpdateState({ node: node('latest'), live: { commit: null }, master })).toMatchObject({
      update_available: true,
      reason: 'runs 0.4.0 (build unknown); 0.4.0 (11111111) is available',
    });
    expect(autoUpdateState({ node: node('latest'), live: null, master })).toMatchObject({
      current: { commit: null },
      update_available: false,
      reason: 'not connected',
    });
  });

  it('a node refused for its protocol (VM-2320): available with follow_master, by hand on the other channels', () => {
    const refused = { proto: PROTOCOL_VERSION - 2, commit: C2 };
    expect(autoUpdateState({ node: node(undefined), live: null, refused, master })).toMatchObject({
      current: { commit: C2 },
      update_available: true,
      reason: 'runs 0.4.0 (22222222); 0.4.0 (11111111) is available',
    });
    const latest = autoUpdateState({ node: node('latest'), live: null, refused, master });
    expect(latest.update_available).toBe(false);
    expect(latest.reason).toMatch(/^refused for its protocol \d+ .*: update it by hand$/);
    const mismatch = { proto: 1 };
    expect(refusedForProtocol({ status: 'cordoned', cordon_reason: 'protocol_mismatch' }, mismatch)).toBe(mismatch);
    expect(refusedForProtocol({ status: 'cordoned', cordon_reason: 'owner' }, mismatch)).toBeNull();
  });
});
