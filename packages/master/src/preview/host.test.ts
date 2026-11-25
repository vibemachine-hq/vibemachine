import { describe, expect, it } from 'vitest';
import { detectMasterIp, sslipSuffix } from './host.js';

const ifaces =
  (...addrs: [string, boolean][]) =>
  () =>
    ({ eth0: addrs.map(([address, internal]) => ({ address, family: 'IPv4', internal })) }) as never;

describe('preview host defaults (task 271)', () => {
  it('takes the master IP from VIBEM_PUBLIC_HOSTS, then VIBEM_RUN_MASTER_URL, then a LAN interface', () => {
    expect(detectMasterIp({ publicHosts: ['myagent.local', '10.0.1.140'], interfaces: ifaces() })).toBe(
      '10.0.1.140',
    );
    expect(detectMasterIp({ runMasterUrl: 'http://10.0.1.50:3100', interfaces: ifaces() })).toBe('10.0.1.50');
    expect(detectMasterIp({ runMasterUrl: 'http://127.0.0.1:3100', interfaces: ifaces(['10.0.0.4', false]) })).toBe(
      '10.0.0.4',
    );
    expect(
      detectMasterIp({ interfaces: ifaces(['127.0.0.1', true], ['172.17.0.2', false], ['10.0.1.9', false]) }),
    ).toBe('10.0.1.9');
    expect(detectMasterIp({ interfaces: ifaces(['172.17.0.2', false]) })).toBe('172.17.0.2');
    expect(detectMasterIp({ interfaces: ifaces(['127.0.0.1', true]) })).toBeNull();
    expect(sslipSuffix('10.0.1.140')).toBe('10-0-1-140.sslip.io');
  });
});
