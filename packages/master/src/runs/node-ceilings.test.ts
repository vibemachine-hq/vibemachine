// Node settings as a ceiling on the run start message (task VM-134).
import type { NodeRunStartMessage } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { applyNodeCeilings, filterDevices } from './node-ceilings.js';

type Payload = NodeRunStartMessage['run'];
const payload = (extra: Partial<Payload> = {}): Payload =>
  ({
    resources: { mem_limit_mb: 2048, cpus: 2, pids: 1024 },
    network: { policy: 'full', allow: [] },
    ...extra,
  }) as Payload;
const gpu = { path: '/dev/dri/card0', kind: 'gpu', label: 'gpu', protect: 'none' } as const;
const usb = { path: '/dev/ttyUSB0', kind: 'serial', label: 'esp32', protect: 'none' } as const;

describe('applyNodeCeilings (task VM-134)', () => {
  it('defaults change nothing but pass the pressure settings', () => {
    const p = payload({ docker_in_run: { mem_limit_mb: 2048 }, devices: [usb] });
    expect(applyNodeCeilings({ name: 'pi', settings: {} }, p)).toEqual([]);
    expect(p).toMatchObject({
      network: { policy: 'full' },
      docker_in_run: { mem_limit_mb: 2048 },
      devices: [usb],
      resources: { swap_mb: 0, memory_high_pct: 95, oom_score_adj: 800, cpu_shares: 256, max_load_per_core: 1.5 },
    });
    expect(p.image).toBeUndefined();
    expect(p.dns).toBeUndefined();
  });

  it('narrows the network, drops or caps Docker-in-run and passes image, DNS and hosts', () => {
    const p = payload({
      network: { policy: 'allowlist', allow: ['registry.npmjs.org'] },
      docker_in_run: { mem_limit_mb: 4096, max_pids: 4096 },
    });
    const notes = applyNodeCeilings(
      {
        name: 'pi',
        settings: {
          'runtime.network_ceiling': 'none',
          'runtime.docker_in_run_max_mb': 1024,
          'runtime.run_image': 'vibemachine-run:gpu',
          'runtime.dns': ['10.0.1.53'],
          'runtime.extra_hosts': ['gitea.example.com:10.0.1.5'],
          'runs.cpu_shares': 64,
          max_load_per_core: 0,
        },
      },
      p,
    );
    expect(notes).toEqual([
      "network allowlist narrowed to none by pi's network ceiling",
      "docker_in_run memory 4096 MB capped at pi's 1024 MB",
    ]);
    expect(p).toMatchObject({
      network: { policy: 'none', allow: [] },
      // The pids cap of reserved test services (VM-860) survives the memory cap.
      docker_in_run: { mem_limit_mb: 1024, max_pids: 4096 },
      image: 'vibemachine-run:gpu',
      dns: ['10.0.1.53'],
      extra_hosts: ['gitea.example.com:10.0.1.5'],
      resources: { cpu_shares: 64, max_load_per_core: 0 },
    });
    const off = payload({ docker_in_run: { mem_limit_mb: 2048 } });
    expect(applyNodeCeilings({ name: 'pi', settings: { 'runtime.docker_in_run': false } }, off)).toEqual([
      'docker_in_run off: pi does not allow Docker in runs',
    ]);
    expect(off.docker_in_run).toBeUndefined();
  });

  it('device and GPU passthrough', () => {
    expect(filterDevices({ name: 'pi', settings: { 'runtime.devices': false } }, [usb, gpu])).toEqual({
      devices: undefined,
      notes: ['devices esp32, gpu not passed: pi allows no devices'],
    });
    expect(filterDevices({ name: 'pi', settings: { 'runtime.gpus': false } }, [usb, gpu])).toEqual({
      devices: [usb],
      notes: ['GPU gpu not passed: pi allows no GPUs'],
    });
    const p = payload({ devices: [gpu] });
    applyNodeCeilings({ name: 'pi', settings: { 'runtime.gpus': false } }, p);
    expect(p.devices).toBeUndefined();
  });
});

describe('full machine access at dispatch (task VM-36)', () => {
  it('a node that no longer allows it refuses the run; one that does passes it unchanged', () => {
    expect(() => applyNodeCeilings({ name: 'pi', settings: {} }, payload({ full_access: true }))).toThrow(
      /pi does not allow full machine access \(node setting runtime\.allow_full_access is off\)/,
    );
    const p = payload({ full_access: true });
    expect(applyNodeCeilings({ name: 'box', settings: { 'runtime.allow_full_access': true } }, p)).toEqual([]);
    expect(p.full_access).toBe(true);
    // Runs without the mode never care about the setting.
    expect(applyNodeCeilings({ name: 'pi', settings: {} }, payload())).toEqual([]);
  });
});
