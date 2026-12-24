import { describe, expect, it } from 'vitest';
import { ALL_PROJECTS_LIMIT, allSidebarProjects, linkAfterMove, sidebarView } from './SidebarProjects.js';

const project = (i: number, status = 'active', created = '2026-12-01T00:00:00Z') => ({
  id: `P${i}`,
  slug: `p${i}`,
  name: `Project ${String(i).padStart(2, '0')}`,
  status: status as 'active',
  created_at: created,
});
const run = (i: number, at: string, ended: string | null = null) => ({
  project_id: `P${i}`,
  created_at: at,
  started_at: at,
  ended_at: ended,
});

describe('allSidebarProjects (VM-2155)', () => {
  it('lists at most 10 active and paused projects, most recently active first, and counts the rest', () => {
    const projects = Array.from({ length: 14 }, (_, i) => project(i));
    projects.push(project(20, 'archived'), project(21, 'done'), project(22, 'paused'));
    const runs = [
      run(3, '2026-12-17T08:00:00Z', '2026-12-17T09:00:00Z'),
      run(7, '2026-12-17T10:00:00Z'),
      run(22, '2026-12-16T00:00:00Z'),
      run(20, '2026-12-18T00:00:00Z'),
      // Older run of project 3: its newest time wins.
      run(3, '2026-12-02T00:00:00Z'),
    ];
    const r = allSidebarProjects(projects, runs);
    expect(r.items).toHaveLength(ALL_PROJECTS_LIMIT);
    // Archived and done are left out; no run → when it was created, ties by name.
    expect(r.items.map((p) => p.slug)).toEqual(['p7', 'p3', 'p22', 'p0', 'p1', 'p2', 'p4', 'p5', 'p6', 'p8']);
    expect(r.more).toBe(15 - 10);
  });

  it('a project created after the last run elsewhere ranks by its creation; no More when all fit', () => {
    const r = allSidebarProjects(
      [project(1), project(2, 'active', '2026-12-18T00:00:00Z')],
      [run(1, '2026-12-10T00:00:00Z')],
    );
    expect(r.items.map((p) => p.slug)).toEqual(['p2', 'p1']);
    expect(r.more).toBe(0);
  });
});

describe('sidebarView', () => {
  it('takes the dot and mode from the live run', () => {
    const p = project(1);
    expect(sidebarView(p, [{ project_id: 'P1', status: 'running', mode: 'test' }] as never)).toMatchObject({
      dot: 'green',
      meta: 'test',
    });
    expect(sidebarView({ ...p, status: 'paused' as 'active' }, [])).toMatchObject({ dot: 'yellow', meta: 'paused' });
  });
});

describe('linkAfterMove (VM-2734)', () => {
  const links = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];

  it('is the project itself wherever its row went, else the link now in its place', () => {
    expect(linkAfterMove(links, { id: 'c', index: 0 })?.id).toBe('c');
    expect(linkAfterMove(links, { id: 'gone', index: 1 })?.id).toBe('b');
    expect(linkAfterMove(links, { id: 'gone', index: 3 })?.id).toBe('c');
    expect(linkAfterMove(links, { id: 'gone', index: -1 })?.id).toBe('a');
    expect(linkAfterMove([], { id: 'gone', index: 0 })).toBeUndefined();
  });
});
