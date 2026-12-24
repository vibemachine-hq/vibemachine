// Which nodes can meet a task's requirements (VM-2826): the task form's warning.
import { describe, expect, it } from 'vitest';
import { requirementsShort, unmetRequirements } from './node-fit.js';
import type { Device } from './schemas/device.js';
import type { Node } from './schemas/node.js';

const P = 'P1';
const device = (over: Partial<Device>) =>
  ({
    kind: 'usb',
    label: 'usb-serial',
    connected: true,
    dev_path: '/dev/ttyUSB0',
    expose: true,
    all_projects: true,
    allowed_projects: [],
    shared_run_ids: [],
    ...over,
  }) as unknown as Device;
const node = (name: string, over: Partial<Node> = {}) =>
  ({
    name,
    arch: 'amd64',
    labels: {},
    taints: [],
    devices: [],
    last_heartbeat: null,
    status: 'ready',
    ...over,
  }) as Node;

describe('requirementsShort', () => {
  it('labels: the node’s own ones, arch and name', () => {
    expect(requirementsShort({ labels: { arch: 'amd64', name: 'deck' } }, node('deck'), P)).toBeNull();
    expect(requirementsShort({ labels: { gpu: 'yes' } }, node('deck'), P)).toBe('no label gpu=yes');
  });

  it('a taint keeps the node for tasks that ask for its key', () => {
    const tainted = node('ci', { taints: ['ci=only:NoSchedule'], labels: { ci: 'only' } });
    expect(requirementsShort({ labels: { arch: 'amd64' } }, tainted, P)).toContain('ci=only');
    expect(requirementsShort({ labels: { ci: 'only' } }, tainted, P)).toBeNull();
  });

  it('devices and GPUs: what another run holds still counts, what the project may not use does not', () => {
    const held = node('deck', { devices: [device({ exclusive: true, lock_run_id: 'R1' })] });
    expect(requirementsShort({ devices: ['USB-serial'] }, held, P)).toBeNull();
    const other = node('deck', { devices: [device({ all_projects: false })] });
    expect(requirementsShort({ devices: ['usb-serial'] }, other, P)).toContain('not allowed for this project');
    const gpu = node('box', {
      devices: [
        device({
          kind: 'gpu',
          gpu: { vendor: 'nvidia', vram_mb: 8192 } as never,
          share: 'exclusive',
          lock_run_id: 'R1',
        }),
      ],
    });
    expect(requirementsShort({ gpu: { count: 1, vendor: 'nvidia' } }, gpu, P)).toBeNull();
    expect(requirementsShort({ gpu: { count: 1, min_vram_mb: 16_000 } }, gpu, P)).toContain('too little VRAM');
  });
});

describe('unmetRequirements', () => {
  it('one node has to meet all of it; offline nodes count, test machines do not', () => {
    const arm = node('pi', { arch: 'arm64', status: 'unreachable' });
    const usb = node('deck', { devices: [device({})] });
    expect(unmetRequirements({ labels: { arch: 'arm64' } }, [arm, usb], P)).toBeNull();
    const both = { labels: { arch: 'arm64' }, devices: ['usb-serial'] };
    expect(unmetRequirements(both, [arm, usb], P)?.map((u) => u.node)).toEqual(['pi', 'deck']);
    const machine = node('vm', { arch: 'arm64', labels: { 'vibem.test-machine': 'x' }, devices: [device({})] });
    expect(unmetRequirements(both, [arm, usb, machine], P)).toHaveLength(2);
  });

  it('says nothing without requirements or before a node joined', () => {
    expect(unmetRequirements({}, [node('deck')], P)).toBeNull();
    expect(unmetRequirements({ labels: { a: 'b' } }, [], P)).toBeNull();
  });
});
