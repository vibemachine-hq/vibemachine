// What a node's missing Docker means (VM-2705): broken, or simply a node of the host runtime.
import { describe, expect, it } from 'vitest';
import { nodeDockerState, nodeOfferedRuntimes } from './node-docker.js';

const n = (hb: object | null, settings: Record<string, unknown> = {}) =>
  ({ last_heartbeat: hb, settings }) as Parameters<typeof nodeDockerState>[0];
const both = { docker_ok: false, runtimes: ['docker', 'host'] };
const seen = { ...both, docker_last_ok_at: '2026-12-02T12:00:00.000Z' };

describe('nodeDockerState', () => {
  it.each([
    ['no heartbeat', n(null), 'unknown'],
    ['a heartbeat that does not say', n({}), 'unknown'],
    ['Docker answers', n({ ...both, docker_ok: true }), 'ok'],
    ['no host runtime', n({ docker_ok: false }), 'down'],
    ['never had Docker', n(both), 'host_only'],
    ['Docker answered before', n(seen), 'down'],
    ['Docker answered before, docker runs not allowed', n(seen, { 'runtime.allowed_runtimes': ['host'] }), 'host_only'],
    ['host runs not allowed', n(both, { 'runtime.allowed_runtimes': ['docker'] }), 'down'],
    ['a network ceiling host runs cannot keep', n(both, { 'runtime.network_ceiling': 'none' }), 'down'],
  ] as const)('%s → %s', (_name, node, state) => {
    expect(nodeDockerState(node)).toBe(state);
  });

  it('a node without Docker offers the host runtime alone', () => {
    expect(nodeOfferedRuntimes(n(both))).toEqual(['host']);
    expect(nodeOfferedRuntimes(n(seen))).toEqual(['docker', 'host']);
    expect(nodeOfferedRuntimes(n(null))).toEqual(['docker']);
  });
});
