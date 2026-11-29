import { describe, expect, it } from 'vitest';
import { movePinned, recentProjects, recordRecentProject, togglePinned, RECENT_MAX } from './pins.js';

describe('pins (task 539)', () => {
  it('toggles and moves pinned ids', () => {
    expect(togglePinned(['a', 'b'], 'c')).toEqual(['a', 'b', 'c']);
    expect(togglePinned(['a', 'b'], 'a')).toEqual(['b']);
    expect(movePinned(['a', 'b', 'c'], 'c', 0)).toEqual(['c', 'a', 'b']);
    expect(movePinned(['a', 'b', 'c'], 'a', 1)).toEqual(['b', 'a', 'c']);
    expect(movePinned(['a', 'b', 'c'], 'a', 99)).toEqual(['b', 'c', 'a']);
    expect(movePinned(['a', 'b'], 'x', 0)).toEqual(['a', 'b']);
  });

  it('remembers recently opened projects, newest first, capped', () => {
    const data = new Map<string, string>();
    const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => data.set(k, v) };
    expect(recentProjects(storage)).toEqual([]);
    recordRecentProject('a', storage);
    recordRecentProject('b', storage);
    recordRecentProject('a', storage);
    expect(recentProjects(storage)).toEqual(['a', 'b']);
    for (let i = 0; i < 20; i++) recordRecentProject(`p${i}`, storage);
    expect(recentProjects(storage)).toHaveLength(RECENT_MAX);
    data.set('vm-recent-projects', 'not json');
    expect(recentProjects(storage)).toEqual([]);
  });
});
