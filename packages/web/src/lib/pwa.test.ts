import { describe, expect, it } from 'vitest';
import { installState } from './pwa.js';

const env = {
  isSecureContext: true,
  standalone: false,
  userAgent: 'Mozilla/5.0 (X11; Linux)',
  hasPrompt: false,
  installed: false,
};

describe('PWA install state (task 85)', () => {
  it('follows the environment', () => {
    expect(installState({ ...env, hasPrompt: true })).toBe('available');
    expect(installState(env)).toBe('unavailable');
    expect(installState({ ...env, isSecureContext: false, hasPrompt: true })).toBe('insecure');
    expect(installState({ ...env, standalone: true, isSecureContext: false })).toBe('installed');
    expect(installState({ ...env, installed: true })).toBe('installed');
    expect(installState({ ...env, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' })).toBe('ios');
  });
});
