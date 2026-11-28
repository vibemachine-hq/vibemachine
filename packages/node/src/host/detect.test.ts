import { describe, expect, it } from 'vitest';
import { hostRuntimeMode } from './detect.js';

const probe = (uid: number, systemd = true) => ({ uid: () => uid, systemd: () => systemd });

describe('hostRuntimeMode (task 467)', () => {
  it('auto: only as root on a systemd host; sudo for development; off', () => {
    expect(hostRuntimeMode({}, probe(0))).toEqual({ enabled: true, sudo: false });
    expect(hostRuntimeMode({}, probe(1001))).toMatchObject({ enabled: false, why: expect.stringMatching(/root/) });
    expect(hostRuntimeMode({}, probe(0, false))).toMatchObject({
      enabled: false,
      why: expect.stringMatching(/systemd/),
    });
    expect(hostRuntimeMode({ VIBEM_HOST_RUNTIME: 'sudo' }, probe(1001))).toEqual({ enabled: true, sudo: true });
    expect(hostRuntimeMode({ VIBEM_HOST_RUNTIME: 'sudo' }, probe(0))).toEqual({ enabled: true, sudo: false });
    expect(hostRuntimeMode({ VIBEM_HOST_RUNTIME: 'off' }, probe(0))).toMatchObject({ enabled: false });
  });
});
