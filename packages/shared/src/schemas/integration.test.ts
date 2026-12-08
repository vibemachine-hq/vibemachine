import { describe, expect, it } from 'vitest';
import { notifyRouted } from './integration.js';

describe('notifyRouted (VM-1249)', () => {
  it('routes the built-in and settings-mirrored notify rows, not an added one; other kinds are not affected', () => {
    expect(notifyRouted({ kinds: ['notify'], source: 'builtin' })).toBe(true);
    expect(notifyRouted({ kinds: ['notify'], source: 'migrated' })).toBe(true);
    expect(notifyRouted({ kinds: ['notify'], source: 'owner' })).toBe(false);
    expect(notifyRouted({ kinds: ['notify'], source: 'env' })).toBe(false);
    expect(notifyRouted({ kinds: ['git'], source: 'owner' })).toBe(true);
  });
});
