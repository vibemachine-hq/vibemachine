import { describe, expect, it } from 'vitest';
import { nodeHello } from './index.js';

describe('node smoke', () => {
  it('builds a hello message', () => {
    expect(nodeHello()).toEqual({ proto: 1, product: 'VibeMachine', providers: ['claude', 'codex'] });
  });
});
