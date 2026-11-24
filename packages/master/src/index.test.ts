import { describe, expect, it } from 'vitest';
import { masterBanner } from './index.js';

describe('master smoke', () => {
  it('builds a banner from shared constants', () => {
    expect(masterBanner()).toMatch(/^VibeMachine master \d+\.\d+\.\d+$/);
  });
});
