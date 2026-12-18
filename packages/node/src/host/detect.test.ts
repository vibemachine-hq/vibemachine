import { describe, expect, it } from 'vitest';
import { describeHostRuntimeMode, hostRuntimeMode, type HostProbe } from './detect.js';

const probe = (uid: number, systemd = true, users: Record<string, string> = { vibem: '995:995' }): HostProbe => ({
  uid: () => uid,
  systemd: () => systemd,
  lookup: (name) => users[name] ?? null,
});

describe('hostRuntimeMode (tasks 467, 468)', () => {
  it('auto: as root on a systemd host with the vibem run user; sudo for development; off', () => {
    expect(hostRuntimeMode({}, probe(0))).toEqual({ enabled: true, sudo: false, user: '995:995' });
    expect(hostRuntimeMode({}, probe(1001))).toMatchObject({ enabled: false, why: expect.stringMatching(/root/) });
    expect(hostRuntimeMode({}, probe(0, false))).toMatchObject({
      enabled: false,
      why: expect.stringMatching(/systemd/),
    });
    expect(hostRuntimeMode({ VIBEM_HOST_RUNTIME: 'sudo' }, probe(1001))).toEqual({ enabled: true, sudo: true });
    expect(hostRuntimeMode({ VIBEM_HOST_RUNTIME: 'sudo' }, probe(0))).toEqual({
      enabled: true,
      sudo: false,
      user: '995:995',
    });
    expect(hostRuntimeMode({ VIBEM_HOST_RUNTIME: 'off' }, probe(0))).toMatchObject({ enabled: false });
  });

  it('run user: VIBEM_HOST_RUN_USER, root by choice, off with advice when the user is missing', () => {
    expect(hostRuntimeMode({ VIBEM_HOST_RUN_USER: 'builder' }, probe(0, true, { builder: '1500:1500' }))).toMatchObject(
      {
        user: '1500:1500',
      },
    );
    expect(hostRuntimeMode({ VIBEM_HOST_RUN_USER: 'root' }, probe(0, true, {}))).toMatchObject({ user: '0:0' });
    expect(hostRuntimeMode({}, probe(0, true, {}))).toMatchObject({
      enabled: false,
      why: expect.stringMatching(/run user vibem does not exist \(create it: useradd --system --create-home vibem/),
    });
  });

  it('macOS (VM-2167): no systemd needed; root runs as the run user, a user node as itself', () => {
    const mac = (uid: number, users: Record<string, string> = { vibem: '502:20' }): HostProbe => ({
      ...probe(uid, false, users),
      platform: () => 'darwin',
    });
    const root = hostRuntimeMode({}, mac(0));
    expect(root).toEqual({ enabled: true, sudo: false, user: '502:20', darwin: true });
    expect(describeHostRuntimeMode(root)).toBe('macOS process (runs as 502:20)');
    const self = hostRuntimeMode({}, mac(501));
    expect(self).toEqual({ enabled: true, sudo: false, darwin: true });
    expect(describeHostRuntimeMode(self)).toBe('macOS process (runs as the node user)');
    expect(hostRuntimeMode({}, mac(0, {}))).toMatchObject({
      enabled: false,
      why: expect.stringMatching(/run user vibem does not exist \(the macOS native install creates it/),
    });
    expect(hostRuntimeMode({ VIBEM_HOST_RUNTIME: 'off' }, mac(0))).toMatchObject({ enabled: false });
  });
});
