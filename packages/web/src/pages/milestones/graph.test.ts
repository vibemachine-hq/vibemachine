// Dependency graph (task VM-1023): layers, blocked chains and the critical path on fixtures.
import type { Task, TaskStatus } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { dependencyGraph, nodeBorder } from './graph.js';

function task(n: number, status: TaskStatus, depends: number[] = [], milestone_id: string | null = 'M1'): Task {
  return {
    id: `T${n}`,
    key: `SH-${n}`,
    status,
    milestone_id,
    depends_on: depends.map((d) => `T${d}`),
  } as unknown as Task;
}

const MS = [
  { id: 'M1', order: 1 },
  { id: 'M2', order: 2 },
];

describe('dependency graph (VM-1023)', () => {
  //  1 ─▶ 2 ─▶ 4 ─▶ 5
  //  └──▶ 3 ──────▶ 5        6 blocked ─▶ 7          8 alone (not drawn)
  const tasks = [
    task(1, 'done'),
    task(2, 'in_progress', [1]),
    task(3, 'ready', [1]),
    task(4, 'ready', [2]),
    task(5, 'backlog', [4, 3]),
    task(6, 'blocked', [], 'M2'),
    task(7, 'ready', [6], 'M2'),
    task(8, 'ready'),
    task(9, 'cancelled', [7]),
  ];

  it('lays tasks out by the longest chain before them and draws only connected ones', () => {
    const g = dependencyGraph(tasks, MS, { showDone: true });
    const at = Object.fromEntries(g.nodes.map((n) => [n.task.key, [n.layer, n.row]]));
    expect(at).toEqual({
      'SH-1': [0, 0],
      'SH-6': [0, 1],
      'SH-2': [1, 0],
      'SH-3': [1, 1],
      'SH-7': [1, 2],
      'SH-4': [2, 0],
      'SH-5': [3, 0],
    });
    expect(g.layers).toBe(4);
    expect(g.rows).toBe(3);
    expect(g.edges).toHaveLength(6);
  });

  it('marks the blocked chain and the critical path of unfinished tasks', () => {
    const g = dependencyGraph(tasks, MS, { showDone: true });
    const by = Object.fromEntries(g.nodes.map((n) => [n.task.key, n]));
    expect(by['SH-6']!.blocked && by['SH-7']!.blocked).toBe(true);
    expect(by['SH-5']!.blocked).toBe(false);
    // The done SH-1 is not on the path: 2 → 4 → 5.
    expect(g.critical).toEqual(['T2', 'T4', 'T5']);
    expect(g.edges.filter((e) => e.critical).map((e) => `${e.from}>${e.to}`)).toEqual(['T2>T4', 'T4>T5']);
    expect(g.edges.find((e) => e.from === 'T6')!.blocked).toBe(true);
  });

  it('hides done tasks unless asked and filters by milestone', () => {
    const g = dependencyGraph(tasks, MS);
    expect(g.nodes.map((n) => n.task.key)).not.toContain('SH-1');
    expect(g.nodes.find((n) => n.task.key === 'SH-2')!.layer).toBe(0);
    const m2 = dependencyGraph(tasks, MS, { milestoneId: 'M2' });
    expect(m2.nodes.map((n) => n.task.key)).toEqual(['SH-6', 'SH-7']);
    expect(m2.critical).toEqual(['T6', 'T7']);
  });

  it('survives a dependency cycle and an empty board', () => {
    const g = dependencyGraph([task(1, 'ready', [2]), task(2, 'ready', [1])], MS);
    expect(g.nodes).toHaveLength(2);
    expect(dependencyGraph([], MS)).toEqual({ nodes: [], edges: [], layers: 0, rows: 0, critical: [] });
  });
});

describe('node outlines (VM-1185)', () => {
  it('critical path solid orange, blocked chain dashed red, both dashed orange', () => {
    expect(nodeBorder({ critical: false, blocked: false })).toBe('border border-bd bg-s2');
    expect(nodeBorder({ critical: true, blocked: false })).toBe('border-2 border-ac bg-ac/10');
    expect(nodeBorder({ critical: false, blocked: true })).toBe('border-2 border-dashed border-red bg-red/10');
    expect(nodeBorder({ critical: true, blocked: true })).toBe('border-2 border-dashed border-ac bg-red/10');
  });
});
