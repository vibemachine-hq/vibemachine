// Node page System card (task VM-133): every section from the heartbeat's system facts; older nodes get a note.
import type { Node } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { agentMemoryText, NodeSystemCard, simulatorsText, uptimeText, xcodeText } from './NodeSystemCard.js';
import { gb } from '../lib/gb.js';

const system = {
  collected_at: new Date().toISOString(),
  hostname: 'pi5',
  os: { name: 'Debian GNU/Linux 13 (trixie)', kernel: '6.12.47', arch: 'arm64' },
  uptime_s: 90_061,
  cpu: { model: 'Cortex-A76', cores: 4 },
  swap: { total_mb: 2048, free_mb: 1024 },
  mounts: [{ path: '/', fs: 'ext4', total_mb: 480_000, free_mb: 300_000 }],
  docker: {
    version: '28.5.1',
    storage_driver: 'overlayfs',
    root_dir: '/var/lib/docker',
    cgroup_version: '2',
    cgroup_driver: 'systemd',
    rootless: false,
    runtimes: ['runc'],
  },
  host: { systemd: 'systemd 257', host_runtime: 'off: no systemd', in_container: true },
  network: { addresses: [{ iface: 'eth0', address: '10.0.1.20' }], master_url: 'https://10.0.1.20:3200' },
  vibem: { version: '0.4.0', protocol: 27, data_dir: '/var/lib/vibemachine' },
  updates: {
    checked_at: new Date().toISOString(),
    manager: 'apt' as const,
    source: 'container' as const,
    count: 3,
    security: 1,
    packages: [],
    reboot_required: true,
  },
};
const node = (hb: object | null) => ({ last_heartbeat: hb }) as unknown as Node;

describe('gb (VM-705)', () => {
  it('one precision per range and TB for TB-sized disks', () => {
    expect([512, 2048, 8062, 300_032, 480_051, 3_800_000].map(gb)).toEqual([
      '512 MB',
      '2.0 GB',
      '7.9 GB',
      '293 GB',
      '469 GB',
      '3.6 TB',
    ]);
  });
});

describe('NodeSystemCard (task VM-133)', () => {
  it('shows hardware, disks, OS, Docker, host, network and VibeMachine sections', () => {
    const html = renderToString(
      <NodeSystemCard
        node={node({ ram: { total_mb: 8062, free_mb: 4000 }, temperature: 61, clis: { codex: '0.172.0' }, system })}
      />,
    );
    for (const text of [
      '3 pending (1 security) · reboot required · apt, checked',
      'Cortex-A76 · 4 cores · arm64',
      '7.9 GB (3.9 GB free)',
      '2.0 GB (1.0 GB free)',
      '293 GB free of 469 GB',
      'Debian GNU/Linux 13 (trixie)',
      '1 d 1 h',
      'overlayfs · /var/lib/docker',
      'v2 · systemd',
      'off: no systemd',
      'in a container',
      '10.0.1.20 (eth0)',
      'https://10.0.1.20:3200',
      '0.4.0 · protocol 27',
      'codex 0.172.0',
    ]) {
      expect(html, text).toContain(text);
    }
    expect(html).not.toContain('undefined');
  });

  it('shows the container platforms: native, QEMU-emulated, none or not reported (task VM-509)', () => {
    const at = new Date().toISOString();
    const withQemu = renderToString(
      <NodeSystemCard
        node={node({
          system: {
            ...system,
            platforms: {
              checked_at: at,
              native: 'linux/arm64',
              emulated: ['linux/amd64'],
              source: 'host-inspect',
              note: null,
            },
          },
        })}
      />,
    );
    expect(withQemu).toContain('linux/arm64 (native), linux/amd64 (QEMU)');
    expect(withQemu).not.toContain('no emulation');
    const none = renderToString(
      <NodeSystemCard
        node={node({
          system: {
            ...system,
            platforms: {
              checked_at: at,
              native: 'linux/amd64',
              emulated: [],
              source: 'binfmt',
              note: 'no QEMU binfmt entries: foreign-architecture containers do not run',
            },
          },
        })}
      />,
    );
    expect(none).toContain('linux/amd64 (native) · no emulation');
    expect(none).toContain('no QEMU binfmt entries');
    expect(renderToString(<NodeSystemCard node={node({ system })} />)).toContain('not reported (older node)');
  });

  it("shows the node agent's own memory against its limit; nodes that do not report it show no row (VM-551)", () => {
    const html = renderToString(
      <NodeSystemCard
        node={node({
          ram: { total_mb: 8062, free_mb: 4000 },
          agent_memory: { rss_mb: 85, used_mb: 160, peak_mb: 230, limit_mb: 256 },
          system,
        })}
      />,
    );
    expect(html).toContain('Node agent');
    expect(html).toContain('85 MB RSS · 160 of 256 MB limit (63%) · peak 230 MB');
    expect(renderToString(<NodeSystemCard node={node({ system })} />)).not.toContain('Node agent');
    // The in-process node of master+node: the master's process and container (VM-600).
    const shared = renderToString(
      <NodeSystemCard
        node={node({
          agent_memory: { rss_mb: 300, used_mb: 400, peak_mb: 700, limit_mb: 768, with_master: true },
          system,
        })}
      />,
    );
    expect(shared).toContain('Master + node');
    expect(shared).not.toContain('Node agent');
    expect(agentMemoryText({ rss_mb: 40, used_mb: 50, peak_mb: null, limit_mb: null })).toBe('40 MB RSS · no limit');
    // The V8 heap against its own limit (VM-592).
    expect(
      agentMemoryText({ rss_mb: 90, used_mb: 100, peak_mb: 120, limit_mb: 256, heap_used_mb: 60, heap_limit_mb: 163 }),
    ).toBe('90 MB RSS · 100 of 256 MB limit (39%) · peak 120 MB · heap 60 of 163 MB (37%)');
    // What the last major GC left (VM-726).
    expect(
      agentMemoryText({
        rss_mb: 90,
        used_mb: 100,
        peak_mb: 120,
        limit_mb: 256,
        heap_used_mb: 60,
        heap_limit_mb: 163,
        heap_live_mb: 41,
      }),
    ).toBe('90 MB RSS · 100 of 256 MB limit (39%) · peak 120 MB · heap 60 of 163 MB (37%) · 41 MB live');
  });

  it("a Mac node shows macOS, Xcode, SDKs, simulators and the host runtime's isolation gaps; Linux nodes do not (VM-2170)", () => {
    const mac = {
      ...system,
      hostname: 'mac-mini',
      os: { name: 'macOS 15.2', kernel: '24.2.0', arch: 'arm64', platform: 'darwin' },
      docker: null,
      host: {
        systemd: null,
        host_runtime: 'on: process groups (macOS)',
        in_container: false,
        isolation_gaps: ['no cgroups: memory, CPU and process limits are not enforced', 'no device or GPU passthrough'],
      },
      macos: {
        version: '15.2',
        xcode: '16.2',
        xcode_build: '16C5032a',
        xcrun: true,
        sdks: ['iphoneos18.2', 'iphonesimulator18.2', 'macosx15.2'],
        simulators: 12,
      },
    };
    const html = renderToString(<NodeSystemCard node={node({ system: mac })} />);
    for (const text of [
      '>macOS<',
      '16.2 (build 16C5032a)',
      'iphoneos18.2, iphonesimulator18.2, macosx15.2',
      '12 available',
      'Not enforced',
      'no cgroups: memory, CPU and process limits are not enforced',
      'no device or GPU passthrough',
    ]) {
      expect(html, text).toContain(text);
    }
    expect(html).not.toContain('undefined');
    const linux = renderToString(<NodeSystemCard node={node({ system })} />);
    for (const text of ['>macOS<', 'Xcode', 'SDKs', 'Simulators', 'Not enforced'])
      expect(linux, text).not.toContain(text);
    const m = mac.macos;
    expect(xcodeText({ ...m, xcode: null, xcode_build: null })).toBe('not installed · Command Line Tools');
    expect(xcodeText({ ...m, xcode: null, xcode_build: null, xcrun: false })).toBe('not installed');
    expect(xcodeText({ ...m, xcode_build: null })).toBe('16.2');
    expect([0, null].map((simulators) => simulatorsText({ ...m, simulators }))).toEqual(['none', 'unknown']);
    expect(simulatorsText({ ...m, xcode: null, simulators: null })).toBe('—');
  });

  it('older nodes and nodes without a heartbeat get a note', () => {
    expect(renderToString(<NodeSystemCard node={node({ cpu: 3 })} />)).toContain('does not report system facts yet');
    expect(renderToString(<NodeSystemCard node={node(null)} />)).toContain('No heartbeat yet.');
    expect(uptimeText(420)).toBe('7 min');
    expect(uptimeText(3 * 3600 + 120)).toBe('3 h 2 min');
  });
});
