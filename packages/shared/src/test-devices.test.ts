// Test devices by connection type (VM-3120): addresses, and facts read by one script on every kind of device.
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { attachedElsewhere } from './node-fit.js';
import { adbSerial, connectionAddress, FACTS_SCRIPT, factsText, parseFacts } from './test-devices.js';

describe('test devices (VM-3120)', () => {
  it('addresses, also IPv6 and attached ones', () => {
    expect(connectionAddress({ type: 'ssh', host: '192.0.2.20', port: 22, username: 'root' })).toBe(
      'root@192.0.2.20:22',
    );
    expect(adbSerial({ type: 'adb_wifi', host: '2001:db8::7', port: 5555 })).toBe('[2001:db8::7]:5555');
    expect(connectionAddress({ type: 'node', device_id: 'D1' }, 'pi')).toBe('node pi');
    expect(adbSerial({ type: 'adb_usb', device_id: 'D1' }, 'PHONE1')).toBe('PHONE1');
  });

  it('the script runs in a plain sh and says at least the system and architecture', () => {
    const facts = parseFacts(execFileSync('sh', ['-c', FACTS_SCRIPT], { encoding: 'utf8' }));
    expect(facts?.os).toBe(process.platform);
    expect(facts?.arch).toMatch(/^(arm64|amd64)$/);
  });

  it('takes nothing from a device that is out of bounds', () => {
    expect(parseFacts('Welcome!\nPermission denied')).toBeNull();
    const facts = parseFacts(
      `motd\r\nvibem.os=android\r\nvibem.api_level=x\nvibem.battery=900\nvibem.screen=none\nvibem.model=${'a'.repeat(500)}\nvibem.free_kb=2097152`,
    )!;
    expect(facts).toMatchObject({ os: 'android', api_level: null, battery_percent: null, screen: null, free_mb: 2048 });
    expect(facts.model).toHaveLength(200);
    expect(factsText({ ...facts, model: null })).toBe('android · 2.0 GB free');
  });

  it('an attached device binds the run to its node, one on the network does not', () => {
    const phone = { name: 'Phone', connection: { type: 'adb_usb' as const, device_id: 'D1' } };
    const board = { name: 'Board', connection: { type: 'ssh' as const, host: 'h', port: 22, username: '' } };
    expect(attachedElsewhere([phone, board], [{ id: 'D1' }])).toBeNull();
    expect(attachedElsewhere([phone], [])).toContain('"Phone": it is attached to another node');
    expect(attachedElsewhere([board], [])).toBeNull();
  });
});
