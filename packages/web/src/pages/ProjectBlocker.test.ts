import { describe, expect, it } from 'vitest';
import { projectBlocker } from './ProjectBlocker.js';

describe('projectBlocker (VM-416)', () => {
  it('names the first known blocker: no task, then no node, then no account', () => {
    expect(projectBlocker(0, [], [])?.kind).toBe('no_task');
    expect(projectBlocker(3, [], [])?.kind).toBe('no_node');
    expect(projectBlocker(3, [{}], [])?.kind).toBe('no_account');
    expect(projectBlocker(3, [{}], [{}])).toBeNull();
  });

  it('unknown parts (still loading) block nothing', () => {
    expect(projectBlocker(null, undefined, undefined)).toBeNull();
    expect(projectBlocker(null, [], undefined)?.kind).toBe('no_node');
  });
});
