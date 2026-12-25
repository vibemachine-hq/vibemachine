/**
 * The desktop project header's one status line (VM-2756): the most important fact (`ui/headline.ts`) as a button that
 * opens the rest below the row — the scheduler line with its lanes, the work cycle phase, review notes, draining,
 * pause points and the limits. A project nothing can start in shows the blocker with its one next action instead.
 */
import { useQuery } from '@tanstack/react-query';
import type { Project } from '@vibem/shared';
import { AlertTriangle, CalendarClock, ChevronDown } from 'lucide-react';
import { Link } from 'react-router';
import { api } from '../lib/api.js';
import { headlineRun, projectHeadline, runText } from '../ui/headline.js';
import { phaseText, useNextMode } from '../ui/phase.js';
import { schedulerOff, useSchedulerStatus } from '../ui/scheduler.js';
import { isPutAway } from '../ui/projects.js';
import { useKitMode } from '../ui/simple.js';
import { useRunsOverview } from '../ui/slots.js';
import type { StatusItem } from '../ui/status.js';
import { ProjectBlockerLine, type ProjectBlocker } from './ProjectBlocker.js';

const TONE = { red: 'font-semibold text-red', yellow: 'text-yellow' } as const;

export function ProjectHeadline({
  project,
  blocker,
  items,
  limited,
  open,
  onToggle,
  controls,
}: {
  project: Project;
  blocker: ProjectBlocker | null;
  items: readonly StatusItem[];
  limited: string | null;
  open: boolean;
  onToggle: () => void;
  /** The id of the details the line opens. */
  controls: string;
}) {
  const simple = useKitMode() === 'simple';
  const scheduler = useSchedulerStatus().data;
  const phase = phaseText(useNextMode(project.id).data);
  const live = headlineRun(useRunsOverview().data ?? [], project.id);
  const taskId = live?.run.task_ids[0] ?? null;
  const task = useQuery({
    queryKey: ['tasks', 'by-id', taskId],
    queryFn: () => api.ops.getTask({ params: { id: taskId! } }),
    enabled: taskId !== null,
    staleTime: 30_000,
  }).data;
  const chevron = (
    <ChevronDown size={14} aria-hidden="true" className={`shrink-0 text-tx3 ${open ? 'rotate-180' : ''}`} />
  );
  if (blocker) {
    return (
      <>
        <ProjectBlockerLine project={project} blocker={blocker} oneLine />
        <button
          type="button"
          aria-label="Project status details"
          aria-expanded={open}
          aria-controls={controls}
          onClick={onToggle}
          className="flex size-8 shrink-0 items-center justify-center rounded-md hover:bg-s2"
        >
          {chevron}
        </button>
      </>
    );
  }
  const entry = scheduler?.projects.find((p) => p.project_id === project.id);
  const line = projectHeadline({
    slug: project.slug,
    mode: simple ? 'simple' : 'expert',
    items,
    entry,
    limited,
    running: live ? runText(live, task ?? null, simple) : null,
    phase: simple || isPutAway(project) ? null : (phase?.short ?? null),
    bannerSaysIt: schedulerOff(scheduler) && entry?.state === 'waiting' && entry.reason === scheduler?.reason,
  });
  const Icon = line.tone === 'red' ? AlertTriangle : CalendarClock;
  return (
    <>
      <button
        type="button"
        data-testid="project-headline"
        data-kind={line.kind}
        title={line.text}
        aria-expanded={open}
        aria-controls={controls}
        onClick={onToggle}
        className={`-ml-1.5 flex h-8 min-w-0 items-center gap-1.5 rounded-md px-1.5 text-start text-[13px] hover:bg-s2 ${line.tone ? TONE[line.tone] : 'text-tx2'}`}
      >
        <Icon size={14} className="shrink-0" aria-hidden="true" />
        <span className="min-w-0 truncate">{line.text}</span>
        {chevron}
      </button>
      {line.action ? (
        <Link to={line.action.to} className="shrink-0 text-[13px] font-semibold text-blue hover:underline">
          {line.action.label}
        </Link>
      ) : null}
    </>
  );
}
