// Docker-in-run policy (tasks 97/181): endpoints, scoping, and the rewrites that keep a run inside its sandbox.
import { describe, expect, it } from 'vitest';
import {
  classify,
  ProxyDenied,
  rewriteBuildQuery,
  rewriteContainerCreate,
  rewriteNetworkCreate,
  rewriteVolumeCreate,
  isOwned,
  normalizeImageRef,
  scopedFilters,
  tagTarget,
  withRunLabels,
  type ProxyRun,
} from './proxy-policy.js';

const RUN: ProxyRun = {
  runId: '01M8RUN0000000000000000000',
  projectId: '01M8PRJ0000000000000000000',
  nodeId: '01M8NOD0000000000000000000',
  network: 'vibem-proj-shop',
  restricted: false,
  memLimitMb: 2048,
};
const MB = 1024 * 1024;
const ctx = (over: Partial<Parameters<typeof rewriteContainerCreate>[2]> = {}) => ({
  ownNetwork: (n: string) => n === 'vibem-proj-shop' || n === 'stack_default',
  ownVolume: (v: string) => v !== 'someone-elses',
  usedMemory: 0,
  ...over,
});
const denied = (fn: () => unknown) => {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ProxyDenied);
    return (err as Error).message;
  }
  throw new Error('not denied');
};

describe('docker-in-run endpoints (task 97)', () => {
  it('allows the stack lifecycle and refuses the rest', () => {
    expect(classify('GET', '/_ping')).toEqual({ kind: 'pass' });
    expect(classify('GET', '/containers/json')).toEqual({ kind: 'list', resource: 'containers' });
    expect(classify('POST', '/containers/create')).toEqual({ kind: 'create', resource: 'container' });
    expect(classify('POST', '/containers/web-1/start')).toEqual({ kind: 'container', id: 'web-1', action: 'start' });
    expect(classify('DELETE', '/containers/abc')).toEqual({ kind: 'container', id: 'abc', action: 'remove' });
    expect(classify('POST', '/exec/e1/start')).toEqual({ kind: 'exec', id: 'e1' });
    expect(classify('POST', '/images/create')).toEqual({ kind: 'pass' });
    expect(classify('GET', '/images/library/redis:7/json')).toEqual({ kind: 'pass' });
    expect(classify('POST', '/networks/n1/connect')).toEqual({ kind: 'network', id: 'n1', action: 'connect' });
    expect(classify('GET', '/events')).toEqual({ kind: 'events' });
    expect(classify('POST', '/build')).toEqual({ kind: 'build' });
    for (const [m, p] of [
      ['POST', '/containers/prune'],
      ['POST', '/containers/abc/update'],
      ['POST', '/images/prune'],
      ['DELETE', '/images/prune'],
      ['POST', '/images/redis/push'],
      ['POST', '/session'],
      ['GET', '/swarm'],
      ['POST', '/plugins/pull'],
      ['POST', '/volumes/prune'],
      ['GET', '/secrets'],
    ] as const) {
      expect(() => classify(m, p)).toThrow(ProxyDenied);
    }
  });

  it('routes image removes and tags to the ownership checks (VM-884)', () => {
    expect(classify('DELETE', '/images/redis')).toEqual({ kind: 'image_remove', ref: 'redis' });
    expect(classify('DELETE', '/images/localhost:5000/app:1')).toEqual({
      kind: 'image_remove',
      ref: 'localhost:5000/app:1',
    });
    expect(classify('POST', '/images/library/redis:7/tag')).toEqual({ kind: 'image_tag', ref: 'library/redis:7' });
    expect(normalizeImageRef('redis')).toBe('redis:latest');
    expect(normalizeImageRef('docker.io/library/redis:7')).toBe('redis:7');
    expect(normalizeImageRef('localhost:5000/app')).toBe('localhost:5000/app:latest');
    expect(normalizeImageRef('sha256:0123456789abcdef')).toBe('sha256:0123456789abcdef');
    expect(normalizeImageRef('app@sha256:abc')).toBe('app@sha256:abc');
    expect(tagTarget(new URLSearchParams('repo=app'))).toBe('app:latest');
    expect(tagTarget(new URLSearchParams('repo=reg:5000/app&tag=2'))).toBe('reg:5000/app:2');
    expect(tagTarget(new URLSearchParams(''))).toBeNull();
  });

  it('lets a run set vibem.keep and nothing else of vibem.* (VM-884)', () => {
    expect(withRunLabels({ 'vibem.keep': 'true' }, RUN)).toMatchObject({
      'vibem.keep': 'true',
      'vibem.run': RUN.runId,
    });
    expect(() => withRunLabels({ 'vibem.keep': 'yes' }, RUN)).toThrow(ProxyDenied);
    expect(() => withRunLabels({ 'vibem.run': 'other' }, RUN)).toThrow(ProxyDenied);
    const q = rewriteBuildQuery(new URLSearchParams({ labels: JSON.stringify({ 'vibem.keep': 'true' }) }), RUN);
    expect(JSON.parse(q.get('labels')!)).toMatchObject({ 'vibem.keep': 'true', 'vibem.kind': 'test_stack' });
  });

  it('scopes listings to the run label, keeping the caller’s filters', () => {
    expect(JSON.parse(scopedFilters(null, RUN.runId))).toEqual({
      label: [`vibem.run=${RUN.runId}`, 'vibem.kind=test_stack'],
    });
    expect(
      JSON.parse(scopedFilters('{"label":{"com.docker.compose.project=s":true},"status":["running"]}', 'r')),
    ).toEqual({
      label: ['com.docker.compose.project=s', 'vibem.run=r', 'vibem.kind=test_stack'],
      status: ['running'],
    });
    expect(() => scopedFilters('{bad', 'r')).toThrow(/invalid filters/);
  });

  it('owns only the stack it created: not the run container, its browsers or terminals (tasks 506/507)', () => {
    expect(isOwned({ 'vibem.run': 'r', 'vibem.kind': 'test_stack' }, 'r')).toBe(true);
    expect(isOwned({ 'vibem.run': 'r', 'vibem.kind': 'run' }, 'r')).toBe(false);
    expect(isOwned({ 'vibem.run': 'r', 'vibem.kind': 'browser' }, 'r')).toBe(false);
    expect(isOwned({ 'vibem.run': 'r' }, 'r')).toBe(false);
    expect(isOwned({ 'vibem.run': 'other', 'vibem.kind': 'test_stack' }, 'r')).toBe(false);
  });
});

describe('docker-in-run creates (tasks 97/181)', () => {
  it('labels, the run network by default, memory within the budget, loopback ports', () => {
    const { body, volumes } = rewriteContainerCreate(
      {
        Image: 'redis:7',
        Labels: { 'com.docker.compose.service': 'cache' },
        HostConfig: {
          Binds: ['cache-data:/data'],
          Mounts: [{ Type: 'tmpfs', Target: '/tmp' }],
          PortBindings: { '6379/tcp': [{ HostIp: '0.0.0.0', HostPort: '6379' }] },
          PublishAllPorts: true,
          Memory: 256 * MB,
        },
      },
      RUN,
      ctx({ usedMemory: 1024 * MB }),
    );
    expect(body.Labels).toEqual({
      'com.docker.compose.service': 'cache',
      'vibem.managed': 'true',
      'vibem.project': RUN.projectId,
      'vibem.run': RUN.runId,
      'vibem.kind': 'test_stack',
      'vibem.created_by': 'agent',
      'vibem.node': RUN.nodeId,
      'vibem.container': 'true',
    });
    expect(body.HostConfig).toMatchObject({
      NetworkMode: 'vibem-proj-shop',
      Memory: 256 * MB,
      MemorySwap: 256 * MB,
      PidsLimit: 512,
      PublishAllPorts: false,
      PortBindings: { '6379/tcp': [{ HostIp: '127.0.0.1', HostPort: '6379' }] },
      RestartPolicy: { Name: 'no' },
    });
    expect(volumes).toEqual(['cache-data']);
    // Unspecified memory = what is left of the budget; above it = refused; budget used up = refused.
    const rest = rewriteContainerCreate({ Image: 'x' }, RUN, ctx({ usedMemory: 1536 * MB }));
    expect((rest.body.HostConfig as { Memory: number }).Memory).toBe(512 * MB);
    expect(
      denied(() => rewriteContainerCreate({ HostConfig: { Memory: 600 * MB } }, RUN, ctx({ usedMemory: 1536 * MB }))),
    ).toMatch(/above what is left/);
    expect(denied(() => rewriteContainerCreate({}, RUN, ctx({ usedMemory: 2048 * MB })))).toMatch(/used up/);
    // pids: capped at 1024, or at the run's reserved per-container cap (VM-860).
    const pidsOf = (b: { body: Record<string, unknown> }) => (b.body.HostConfig as { PidsLimit: number }).PidsLimit;
    expect(pidsOf(rewriteContainerCreate({ HostConfig: { PidsLimit: 4096 } }, RUN, ctx()))).toBe(1024);
    expect(pidsOf(rewriteContainerCreate({ HostConfig: { PidsLimit: 4096 } }, { ...RUN, maxPids: 4096 }, ctx()))).toBe(
      4096,
    );
    expect(pidsOf(rewriteContainerCreate({ HostConfig: { PidsLimit: 9000 } }, { ...RUN, maxPids: 4096 }, ctx()))).toBe(
      4096,
    );
    // A compose network of the run is fine.
    expect(
      (
        rewriteContainerCreate({ HostConfig: { NetworkMode: 'stack_default' } }, RUN, ctx()).body.HostConfig as {
          NetworkMode: string;
        }
      ).NetworkMode,
    ).toBe('stack_default');
  });

  it('refuses every way out of the sandbox and any vibem.* label override', () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ HostConfig: { Privileged: true } }, /privileged/],
      [{ HostConfig: { CapAdd: ['SYS_ADMIN'] } }, /CapAdd/],
      [{ HostConfig: { Devices: [{ PathOnHost: '/dev/sda' }] } }, /Devices/],
      [{ HostConfig: { DeviceRequests: [{ Driver: 'nvidia' }] } }, /DeviceRequests/],
      [{ HostConfig: { PidMode: 'host' } }, /PidMode=host/],
      [{ HostConfig: { IpcMode: 'container:x' } }, /IpcMode/],
      [{ HostConfig: { UsernsMode: 'host' } }, /UsernsMode/],
      [{ HostConfig: { CgroupnsMode: 'host' } }, /CgroupnsMode/],
      [{ HostConfig: { NetworkMode: 'host' } }, /network host/],
      [{ HostConfig: { NetworkMode: 'container:vibem-run-x' } }, /network container/],
      [{ HostConfig: { Binds: ['/:/host'] } }, /host path/],
      [{ HostConfig: { Binds: ['/var/run/docker.sock:/var/run/docker.sock'] } }, /host path/],
      [{ HostConfig: { Binds: ['someone-elses:/d'] } }, /someone else/],
      [{ HostConfig: { Mounts: [{ Type: 'bind', Source: '/etc', Target: '/x' }] } }, /bind mounts/],
      [
        {
          HostConfig: { Mounts: [{ Type: 'volume', Source: 'v', VolumeOptions: { DriverConfig: { Name: 'local' } } }] },
        },
        /driver options/,
      ],
      [{ HostConfig: { VolumesFrom: ['vibem-run-x'] } }, /VolumesFrom/],
      [{ HostConfig: { SecurityOpt: ['seccomp=unconfined'] } }, /SecurityOpt/],
      [{ HostConfig: { SecurityOpt: ['apparmor=unconfined'] } }, /SecurityOpt/],
      [{ HostConfig: { Sysctls: { 'net.ipv4.ip_forward': '1' } } }, /Sysctls/],
      [{ HostConfig: { CgroupParent: '/' } }, /CgroupParent/],
      [{ HostConfig: { Runtime: 'runc-privileged' } }, /Runtime/],
      [{ NetworkingConfig: { EndpointsConfig: { 'vibem-proj-other': {} } } }, /vibem-proj-other/],
      [{ Labels: { 'vibem.run': 'another-run' } }, /label vibem.run/],
      [{ Labels: { 'vibem.kind': 'run' } }, /label vibem.kind/],
    ];
    for (const [body, why] of cases)
      expect(
        denied(() => rewriteContainerCreate(body, RUN, ctx())),
        JSON.stringify(body),
      ).toMatch(why);
    // Setting a vibem.* label to the value it gets anyway is fine.
    expect(() => rewriteContainerCreate({ Labels: { 'vibem.run': RUN.runId } }, RUN, ctx())).not.toThrow();
    expect(() =>
      rewriteContainerCreate({ HostConfig: { SecurityOpt: ['no-new-privileges'] } }, RUN, ctx()),
    ).not.toThrow();
  });

  it('networks: bridge, labelled, internal under restricted egress; volumes: local without options', () => {
    expect(rewriteNetworkCreate({ Name: 'stack_default' }, RUN)).toMatchObject({
      Driver: 'bridge',
      Labels: { 'vibem.run': RUN.runId },
    });
    expect(rewriteNetworkCreate({ Name: 'n' }, RUN)).not.toHaveProperty('Internal');
    expect(rewriteNetworkCreate({ Name: 'n' }, { ...RUN, restricted: true })).toMatchObject({ Internal: true });
    expect(denied(() => rewriteNetworkCreate({ Name: 'n', Driver: 'macvlan' }, RUN))).toMatch(/bridge only/);
    expect(denied(() => rewriteNetworkCreate({ Name: 'n', ConfigFrom: { Network: 'x' } }, RUN))).toMatch(
      /config sources/,
    );
    expect(rewriteVolumeCreate({ Name: 'data' }, RUN)).toMatchObject({
      Driver: 'local',
      Labels: { 'vibem.kind': 'test_stack' },
    });
    expect(
      denied(() => rewriteVolumeCreate({ Name: 'x', DriverOpts: { type: 'none', o: 'bind', device: '/' } }, RUN)),
    ).toMatch(/host paths/);
    expect(denied(() => rewriteVolumeCreate({ Name: 'x', Driver: 'nfs' }, RUN))).toMatch(/not allowed/);
  });

  it('legacy builds: labelled, no host network, memory within the budget', () => {
    const q = rewriteBuildQuery(new URLSearchParams('t=app&memory=99999999999'), RUN);
    expect(JSON.parse(q.get('labels')!)).toMatchObject({ 'vibem.run': RUN.runId });
    expect(q.get('memory')).toBe(String(2048 * MB));
    expect(denied(() => rewriteBuildQuery(new URLSearchParams('networkmode=host'), RUN))).toMatch(/networkmode host/);
  });
});
