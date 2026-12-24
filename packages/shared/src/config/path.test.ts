// Dotted config paths (VM-2661): keys that hold dots themselves.
import { describe, expect, it } from 'vitest';
import { configPathKeys, overrideAtPath } from './path.js';

describe('configPathKeys', () => {
  it('splits at every dot, except inside a free key of a record', () => {
    expect(configPathKeys('modes.dev.max_run_minutes')).toEqual(['modes', 'dev', 'max_run_minutes']);
    expect(configPathKeys('tools.pins')).toEqual(['tools', 'pins']);
    expect(configPathKeys('tools.pins.claude')).toEqual(['tools', 'pins', 'claude']);
    expect(configPathKeys('tools.pins.python312Packages.requests')).toEqual([
      'tools',
      'pins',
      'python312Packages.requests',
    ]);
    expect(configPathKeys('tools.exclude.pi.example.com')).toEqual(['tools', 'exclude', 'pi.example.com']);
  });

  it('an override document (`vibem config set|unset`) keeps such a key whole', () => {
    expect(overrideAtPath('tools.pins.python312Packages.requests', null)).toEqual({
      tools: { pins: { 'python312Packages.requests': null } },
    });
  });
});
