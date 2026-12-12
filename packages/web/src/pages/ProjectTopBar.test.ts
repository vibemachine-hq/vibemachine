import { describe, expect, it } from 'vitest';
import { keyboardUp } from '../ui/media.js';
import { projectTabs } from './ProjectPage.js';
import { backTarget, sectionCount, switchTarget } from './ProjectTopBar.js';

describe('phone top bar (VM-1625)', () => {
  it('counts: the bar says "39", the Section sheet "39 open"; runs say "live"; nothing at 0 or unknown', () => {
    const c = { openTasks: 39, liveRuns: 3, openInbox: 6 };
    expect(sectionCount('board', c)).toEqual({ short: '39', long: '39 open' });
    expect(sectionCount('runs', c)).toEqual({ short: '3 live', long: '3 live' });
    expect(sectionCount('memory', c)).toBeNull();
    expect(sectionCount('board', { openTasks: 0, liveRuns: null, openInbox: null })).toBeNull();
    expect(sectionCount('runs', { openTasks: null, liveRuns: null, openInbox: null })).toBeNull();
  });

  it('back: a run to Runs, a task page to the Board, a pipeline to Automation, a section to the projects', () => {
    expect(backTarget('shop', 'runs/01RUN')).toEqual({ to: '/projects/shop/runs', label: 'Back to Runs' });
    expect(backTarget('shop', 'tasks/SHO-2').to).toBe('/projects/shop/board');
    expect(backTarget('shop', 'automation/pipelines/deploy').to).toBe('/projects/shop/automation');
    expect(backTarget('tcl', 'chats/01CHAT').to).toBe('/projects/tcl/chats');
    for (const rest of ['', 'board', 'runs', 'controller', 'settings']) {
      expect(backTarget('shop', rest)).toEqual({ to: '/projects', label: 'Back to projects' });
    }
    expect(backTarget('a b', 'runs/x').to).toBe('/projects/a%20b/runs');
  });

  it('another project opens on the same section when it is of the same kind, else on its first', () => {
    const runs = projectTabs('product').find((t) => t.key === 'runs')!;
    expect(switchTarget({ slug: 'sync-music', kind: 'product' }, 'product', runs)).toBe('/projects/sync-music/runs');
    expect(switchTarget({ slug: 'tcl', kind: 'workshop' }, 'product', runs)).toBe('/projects/tcl');
    const terminal = projectTabs('workshop').find((t) => t.key === 'terminal')!;
    expect(switchTarget({ slug: 'w2', kind: 'workshop' }, 'workshop', terminal)).toBe(
      '/projects/w2/workbench/terminal',
    );
  });

  it('the keyboard is up only while a field is focused and the visual viewport lost ≥ 150 px', () => {
    expect(keyboardUp(844, 500, true)).toBe(true);
    expect(keyboardUp(844, 500, false)).toBe(false);
    // The URL bar sliding in and out is not a keyboard.
    expect(keyboardUp(844, 788, true)).toBe(false);
    expect(keyboardUp(844, 844, true)).toBe(false);
  });
});
