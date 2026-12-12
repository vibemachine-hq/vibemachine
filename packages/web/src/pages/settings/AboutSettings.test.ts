// Settings › About: a node's build against the master's (task VM-533).
import { describe, expect, it } from 'vitest';
import type { Node, VersionInfo } from '@vibem/shared';
import {
  diagnostics,
  firstRunText,
  nodeBuildState,
  nodeConnected,
  nodeRuntimes,
  storageText,
} from './AboutSettings.js';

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

describe('node connection on About (VM-26)', () => {
  const NOW = Date.parse('2026-12-05T12:00:00Z');
  const live = {
    ...node('0.4.0', '0.4.0+b21eccb8'),
    role: 'master+node',
    protocol: 37,
    connected_at: '2026-12-02T08:00:00Z',
    last_heartbeat: { at: '2026-12-05T11:59:50Z', runtimes: ['docker', 'host'] },
  } as unknown as Node;
  const offline = {
    ...node('0.3.9', null),
    name: 'nuc',
    protocol: null,
    connected_at: null,
    last_heartbeat: { at: '2026-12-05T09:00:00Z' },
  } as unknown as Node;

  it('runtimes default to docker; connected shows the uptime of the connection, offline when it was seen', () => {
    expect(nodeRuntimes(live)).toBe('docker, host');
    expect(nodeRuntimes(offline)).toBe('docker');
    expect(nodeConnected(live, NOW)).toBe('3 d 4 h');
    expect(nodeConnected(offline, NOW)).toMatch(/^offline · seen /);
    expect(nodeConnected({ ...offline, last_heartbeat: null } as Node, NOW)).toBe('never connected');
  });

  it('the diagnostics name the in-process node, protocol and runtimes', () => {
    const text = diagnostics(info('0.4.0+3ecb144f'), [live, offline]);
    expect(text).toContain('node deck (in-process): 0.4.0+b21eccb8 · amd64 · protocol 37 · docker, host');
    expect(text).toContain('node nuc: 0.3.9 · amd64 · protocol – · docker');
  });
});

describe('data dir on About (VM-26)', () => {
  const base = {
    data_dir: '/var/lib/vibemachine',
    bytes: 18.4 * 1024 ** 3,
    files: 1200,
    truncated: false,
    measured_at: '2026-12-05T12:00:00Z',
    disk: { total_bytes: 400 * 1024 ** 3, free_bytes: 120 * 1024 ** 3 },
    error: null,
  };
  it('size, free space, a lower bound when truncated, the error when it could not measure', () => {
    expect(storageText(base)).toBe('18.4 GB · 120.0 GB free of 400.0 GB');
    expect(storageText({ ...base, truncated: true, disk: null })).toBe('≥ 18.4 GB');
    expect(storageText({ ...base, bytes: null, error: 'cannot read the data dir: EACCES' })).toBe(
      'cannot read the data dir: EACCES · 120.0 GB free of 400.0 GB',
    );
  });
});

describe('first run (VM-1657)', () => {
  it('shows the time from setup to the first succeeded run, or that there is none yet', () => {
    expect(firstRunText(undefined)).toBeNull();
    const setup_at = '2026-12-12T10:00:00.000Z';
    expect(firstRunText({ setup_at, run_id: null, run_at: null, seconds: null })).toBe('no succeeded run yet');
    expect(firstRunText({ setup_at, run_id: 'R1', run_at: '2026-12-12T10:42:00.000Z', seconds: 2520 })).toBe(
      '42 min after setup',
    );
  });
});
