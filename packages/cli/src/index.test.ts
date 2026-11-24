import { describe, expect, it } from 'vitest';
import { main } from './index.js';

describe('cli smoke', () => {
  it('prints the version', () => {
    const lines: string[] = [];
    expect(main(['--version'], (l) => lines.push(l))).toBe(0);
    expect(lines).toEqual(['0.0.0']);
  });

  it('prints usage and fails on unknown input', () => {
    const lines: string[] = [];
    expect(main(['bogus'], (l) => lines.push(l))).toBe(1);
    expect(lines[0]).toContain('usage: vibem');
  });
});
