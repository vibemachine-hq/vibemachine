// The device dialog's form (VM-2633): saving sends what was edited, never what the dialog was opened with.
import { describe, expect, it } from 'vitest';
import { deviceForm, type DeviceFields, devicePatch, rebaseDeviceForm } from './deviceForm.js';

const usb: DeviceFields = {
  kind: 'usb',
  label: 'usb-disk',
  expose: true,
  exclusive: false,
  protect: 'none',
  all_projects: true,
  allowed_projects: [],
  share: 'exclusive',
  max_shared_runs: null,
};
const gpu: DeviceFields = { ...usb, kind: 'gpu', label: '', exclusive: true };

describe('rebaseDeviceForm: the device changed elsewhere', () => {
  it('a new label does not give back access withdrawn meanwhile, nor take away access given', () => {
    const closed: DeviceFields = { ...usb, expose: false, all_projects: false, protect: 'readonly' };
    for (const [before, now] of [
      [usb, closed],
      [closed, usb],
    ] as const) {
      const r = rebaseDeviceForm({ ...deviceForm(before), label: 'usb-disk-2' }, before, now);
      expect(r.newer).toEqual({});
      expect(r.form).toEqual({ ...deviceForm(now), label: 'usb-disk-2' });
      expect(devicePatch(now, r.form)).toEqual({ label: 'usb-disk-2' });
    }
  });

  it('projects merge one by one: picking one keeps another withdrawn', () => {
    const before = { ...usb, all_projects: false, allowed_projects: ['A', 'B', 'C'] };
    const now = { ...before, allowed_projects: ['B', 'C', 'E'] };
    // Here: C off, D on. Elsewhere: A withdrawn, E added.
    const r = rebaseDeviceForm({ ...deviceForm(before), allowed_projects: ['A', 'B', 'D'] }, before, now);
    expect(devicePatch(now, r.form)).toEqual({ allowed_projects: ['B', 'E', 'D'] });
  });

  it('a field changed on both sides keeps the edit and names the new value', () => {
    const now: DeviceFields = { ...usb, label: 'theirs', protect: 'readonly' };
    const r = rebaseDeviceForm({ ...deviceForm(usb), label: 'mine', protect: 'readonly' }, usb, now);
    expect(r.newer).toEqual({ label: 'theirs' });
    expect(devicePatch(now, r.form)).toEqual({ label: 'mine' });
  });
});

describe('devicePatch', () => {
  it('is null when nothing changed; spaces around the label and the order of projects do not count', () => {
    expect(devicePatch(usb, { ...deviceForm(usb), label: ' usb-disk ' })).toBeNull();
    const two = { ...usb, allowed_projects: ['A', 'B'] };
    expect(devicePatch(two, { ...deviceForm(two), allowed_projects: ['B', 'A'] })).toBeNull();
  });

  it('sends share for GPUs only, exclusive for the others only', () => {
    expect(devicePatch(usb, { ...deviceForm(usb), exclusive: true, share: 'shared' })).toEqual({ exclusive: true });
    const form = { ...deviceForm(gpu), exclusive: false, share: 'shared' as const, max_shared_runs: '3' };
    expect(devicePatch(gpu, form)).toEqual({ share: 'shared', max_shared_runs: 3 });
    expect(devicePatch(gpu, { ...form, share: 'exclusive' })).toBeNull();
    const shared: DeviceFields = { ...gpu, share: 'shared', max_shared_runs: 3 };
    expect(devicePatch(shared, { ...deviceForm(shared), max_shared_runs: '' })).toEqual({ max_shared_runs: null });
  });
});
