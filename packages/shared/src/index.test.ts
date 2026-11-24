import { describe, expect, it } from 'vitest';
import { API_PREFIX, DEFAULT_PORT, isRole, PRODUCT_NAME } from './index.js';

describe('shared smoke', () => {
  it('exposes product constants', () => {
    expect(PRODUCT_NAME).toBe('VibeMachine');
    expect(DEFAULT_PORT).toBe(3100);
    expect(API_PREFIX).toBe('/api/v1');
  });

  it('validates roles', () => {
    expect(isRole('master+node')).toBe(true);
    expect(isRole('worker')).toBe(false);
    expect(isRole(1)).toBe(false);
  });
});
