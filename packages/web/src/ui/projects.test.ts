// Project helpers (VM-2099): which action turns a project active again.
import { describe, expect, it } from 'vitest';
import { reactivateLabel } from './projects.js';

describe('reactivateLabel (VM-2099)', () => {
  it('paused → Resume, archived → Unarchive, done → Reopen; active and deleted have none', () => {
    expect(reactivateLabel('paused')).toBe('Resume');
    expect(reactivateLabel('archived')).toBe('Unarchive');
    expect(reactivateLabel('done')).toBe('Reopen');
    expect(reactivateLabel('active')).toBeNull();
    expect(reactivateLabel('deleted')).toBeNull();
  });
});
