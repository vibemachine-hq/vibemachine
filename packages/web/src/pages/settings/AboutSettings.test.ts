// Settings › About: a node's build against the master's (task VM-533).
import { describe, expect, it } from 'vitest';
import type { Node, VersionInfo } from '@vibem/shared';
import { diagnostics, nodeBuildState } from './AboutSettings.js';

const info = (build: string | undefined, version = '0.4.0') =>
  ({
    version,
    build,
    protocol: 37,
    api: 'v1',
    commit: null,
    dirty: null,
    built_at: null,
    image: null,
    uptime_s: 5,
  }) as VersionInfo;
const node = (vibem_version: string, build: string | null) =>
  ({ id: 'n1', name: 'deck', arch: 'amd64', status: 'ready', vibem_version, build }) as unknown as Node;

describe('nodeBuildState (VM-533)', () => {
  it('calls a node current only when it runs the master commit', () => {
    expect(nodeBuildState(node('0.4.0', '0.4.0+3ecb144f'), info('0.4.0+3ecb144f'))).toBe('current');
    expect(nodeBuildState(node('0.4.0', '0.4.0+3ecb144f'), info('0.4.0+3ecb144f-dirty'))).toBe('current');
    expect(nodeBuildState(node('0.4.0', '0.4.0+b21eccb8'), info('0.4.0+3ecb144f'))).toBe('differs');
    expect(nodeBuildState(node('0.3.9', '0.3.9+3ecb144f'), info('0.4.0+3ecb144f'))).toBe('differs');
  });

  it('never calls an unknown build current', () => {
    expect(nodeBuildState(node('0.4.0', '0.4.0+unknown'), info('0.4.0+3ecb144f'))).toBe('unknown');
    expect(nodeBuildState(node('0.4.0', '0.4.0+3ecb144f'), info('0.4.0+unknown'))).toBe('unknown');
    // Not connected: no build to compare, the version decides.
    expect(nodeBuildState(node('0.4.0', null), info('0.4.0+3ecb144f'))).toBe('current');
  });

  it('puts the build identities into the diagnostics', () => {
    const text = diagnostics(info('0.4.0+3ecb144f'), [node('0.4.0', '0.4.0+b21eccb8')]);
    expect(text).toContain('VibeMachine 0.4.0+3ecb144f');
    expect(text).toContain('node deck: 0.4.0+b21eccb8');
  });
});
