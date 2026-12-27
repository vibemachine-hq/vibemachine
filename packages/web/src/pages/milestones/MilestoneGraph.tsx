/**
 * Milestones · Graph (task VM-1023, `?view=graph`): the project's tasks that depend on others or have dependents, in
 * columns by dependency depth (left = nothing to wait for), arrows from a dependency to what waits on it. Blocked
 * chains — a blocked or waiting task and everything after it — have a dashed red border and dashed arrows; the critical
 * path (the longest chain of unfinished tasks) has a solid orange border and thick arrows (VM-1185: dashes, not only
 * the colour, tell them apart; a node on both is dashed orange). Each node links to the Board's task drawer. A milestone
 * select narrows it, "Show done" adds finished tasks. Wider than the page: scrolls sideways (phones).
 */
import type { BoardTask } from '../board/boardData.js';
import type { MilestoneView, Project, Task } from '@vibem/shared';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { EmptyState, Note, statusTone, toneVar } from '../../ui/kit.js';
import { Toggle } from '../controls.js';
import { dependencyGraph, nodeBorder } from './graph.js';

const W = 176;
const H = 56;
const GX = 56;
const GY = 14;
const PAD = 8;

export function MilestoneGraph({
  project,
  tasks,
  milestones,
}: {
  project: Project;
  tasks: readonly BoardTask[] | undefined;
  milestones: readonly MilestoneView[];
}) {
  const [milestoneId, setMilestoneId] = useState('');
  const [showDone, setShowDone] = useState(false);
  const g = useMemo(
    () => dependencyGraph(tasks ?? [], milestones, { milestoneId: milestoneId || null, showDone }),
    [tasks, milestones, milestoneId, showDone],
  );
  const msKey = new Map(milestones.map((m) => [m.id, m.key]));
  const pos = new Map(g.nodes.map((n) => [n.task.id, { x: PAD + n.layer * (W + GX), y: PAD + n.row * (H + GY) }]));
  const width = PAD * 2 + g.layers * W + Math.max(0, g.layers - 1) * GX;
  const height = PAD * 2 + g.rows * H + Math.max(0, g.rows - 1) * GY;
  const blocked = g.nodes.filter((n) => n.blocked).length;
  const href = (t: BoardTask) =>
    `/projects/${encodeURIComponent(project.slug)}/board?task=${encodeURIComponent(t.key)}`;

  return (
    <section aria-label="Dependency graph" className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[12px] text-tx2">
        <select
          aria-label="Milestone"
          value={milestoneId}
          onChange={(e) => setMilestoneId(e.target.value)}
          className="h-8 max-w-full rounded-md border border-bd bg-s2 px-2 text-[13px] text-tx max-md:h-10"
        >
          <option value="">All milestones</option>
          {milestones.map((m) => (
            <option key={m.id} value={m.id}>{`${m.key} ${m.title}`}</option>
          ))}
        </select>
        <label className="inline-flex cursor-pointer items-center gap-2">
          <Toggle on={showDone} label="Show done tasks" onChange={setShowDone} />
          Show done
        </label>
        <ul className="flex flex-wrap items-center gap-x-3 gap-y-1" aria-label="Graph legend">
          <li className="inline-flex items-center gap-1.5">
            <span className="h-3 w-4 rounded-sm border-2 border-ac bg-ac/10" aria-hidden="true" /> Critical path
          </li>
          <li className="inline-flex items-center gap-1.5">
            <span className="h-3 w-4 rounded-sm border-2 border-dashed border-red bg-red/10" aria-hidden="true" />{' '}
            Blocked chain
          </li>
        </ul>
      </div>
      {!tasks ? (
        <Note>Loading tasks…</Note>
      ) : g.nodes.length === 0 ? (
        <EmptyState title="No dependencies">
          {`No ${showDone ? '' : 'open '}task${milestoneId ? ' in this milestone' : ''} depends on another. Dependencies are set in a task's form (Depends on).`}
        </EmptyState>
      ) : (
        <>
          <p className="text-[12px] text-tx3" data-testid="graph-summary">
            {`${g.nodes.length} tasks · critical path ${g.critical.length || 'none'}${g.critical.length ? ' tasks' : ''}${blocked ? ` · ${blocked} in blocked chains` : ''}`}
          </p>
          <div className="max-w-full overflow-x-auto rounded-lg border border-bd bg-s1" data-testid="graph-scroll">
            <div className="relative" style={{ width, height }}>
              <svg width={width} height={height} className="absolute inset-0" aria-hidden="true">
                <defs>
                  {(['tx3', 'red', 'ac'] as const).map((c) => (
                    <marker
                      key={c}
                      id={`vm-arrow-${c}`}
                      viewBox="0 0 8 8"
                      refX="7"
                      refY="4"
                      markerWidth="7"
                      markerHeight="7"
                      orient="auto"
                    >
                      <path d="M0,0 L8,4 L0,8 z" fill={`var(--${c})`} />
                    </marker>
                  ))}
                </defs>
                {g.edges.map((e) => {
                  const a = pos.get(e.from)!;
                  const b = pos.get(e.to)!;
                  const x1 = a.x + W;
                  const y1 = a.y + H / 2;
                  const x2 = b.x - 2;
                  const y2 = b.y + H / 2;
                  const mid = (x1 + x2) / 2;
                  const c = e.critical ? 'ac' : e.blocked ? 'red' : 'tx3';
                  return (
                    <path
                      key={`${e.from}-${e.to}`}
                      data-edge={`${e.from}>${e.to}`}
                      d={`M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}`}
                      fill="none"
                      stroke={`var(--${c})`}
                      strokeWidth={e.critical ? 2.5 : 1.25}
                      strokeDasharray={e.blocked ? '5 3' : undefined}
                      markerEnd={`url(#vm-arrow-${c})`}
                    />
                  );
                })}
              </svg>
              {g.nodes.map((n) => {
                const p = pos.get(n.task.id)!;
                const ms = n.task.milestone_id ? msKey.get(n.task.milestone_id) : undefined;
                const flags = [n.critical ? 'critical path' : '', n.blocked ? 'blocked chain' : ''].filter(Boolean);
                return (
                  <Link
                    key={n.task.id}
                    to={href(n.task)}
                    aria-label={`${n.task.key} ${n.task.title}${flags.length ? ` (${flags.join(', ')})` : ''}`}
                    data-critical={n.critical || undefined}
                    data-blocked={n.blocked || undefined}
                    title={n.task.title}
                    className={`absolute flex flex-col justify-center gap-0.5 rounded-md px-2 text-[12px] hover:bg-s3 ${nodeBorder(
                      n,
                    )} ${n.task.status === 'done' ? 'opacity-60' : ''}`}
                    style={{ left: p.x, top: p.y, width: W, height: H }}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span
                        className="size-2 shrink-0 rounded-full"
                        style={{ background: toneVar(statusTone(n.task.status)) }}
                        aria-hidden="true"
                      />
                      <span className="font-mono text-[11px] text-tx2">{n.task.key}</span>
                      {ms ? <span className="ml-auto font-mono text-[11px] text-tx3">{ms}</span> : null}
                    </span>
                    <span className="truncate text-tx">{n.task.title}</span>
                  </Link>
                );
              })}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
