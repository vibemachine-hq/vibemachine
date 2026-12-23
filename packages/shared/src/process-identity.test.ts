import { describe, expect, it } from 'vitest';
import { pidReused, processIdentity, type ProcessIdentity } from './process-identity.js';

const NOW = Date.parse('2026-12-23T12:00:00.000Z');
const ago = (s: number) => new Date(NOW - s * 1000).toISOString();
/** A machine that booted an hour ago; the asked process has this identity. */
const system = (running: ProcessIdentity) => ({ identity: () => running, uptimeS: () => 3600, now: () => NOW });

describe('pidReused (VM-2383)', () => {
  it('names a process by its boot and start, whatever the clock says', () => {
    const now = system({ boot_id: 'b2', pid_start: '500' });
    // A board without a clock: the lock seems to come from the future, but from another boot.
    expect(pidReused(7, { boot_id: 'b1', pid_start: '500', at: ago(-9999) }, now)).toBe(true);
    expect(pidReused(7, { boot_id: 'b2', pid_start: '400', at: ago(10) }, now)).toBe(true);
    // The clock was set after the lock was written: still its writer.
    expect(pidReused(7, { boot_id: 'b2', pid_start: '500', at: ago(999_999) }, now)).toBe(false);
  });

  it('without them compares the start of the process, else the boot, with the time of the lock', () => {
    const started = system({ boot_id: 'b2', pid_start: '180000' }); // 30 min after the boot
    expect(pidReused(7, { at: ago(2400) }, started)).toBe(true);
    expect(pidReused(7, { at: ago(1820) }, started)).toBe(false); // within the margin
    expect(pidReused(7, { at: ago(60) }, started)).toBe(false);
    expect(pidReused(7, { at: ago(7200) }, system({}))).toBe(true);
    expect(pidReused(7, { at: ago(2400) }, system({}))).toBe(false);
    expect(pidReused(7, { at: 'garbage' }, system({}))).toBe(false);
  });

  it('this process is the one that writes now', () => {
    const at = new Date().toISOString();
    expect(pidReused(process.pid, { ...processIdentity(process.pid), at })).toBe(false);
    expect(pidReused(process.pid, { at })).toBe(false);
  });
});
