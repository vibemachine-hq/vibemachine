/**
 * A project's items in the phone status strip (task VM-1626): its runs on nodes that stopped reporting, what blocks
 * it, missing secrets, draining, waiting or running, pending pause points. The Status sheet shows each with the
 * component the header used to show (the scheduler line with its lane lines, the draining line with Cancel…).
 */
import type { Project } from '@vibem/shared';
import { limitedText, limitsStatusItem, ProjectPaceLine, useProjectSubscriptions } from '../ui/limitPace.js';
import { usePageStatus } from '../ui/StatusStrip.js';
import { runsOnDownNodes, useNodesQuery } from '../ui/nodeDown.js';
import { ProjectSchedulerLine, useSchedulerStatus } from '../ui/scheduler.js';
import { phaseText, reviewQueueText, reviewSkippedText, useNextMode } from '../ui/phase.js';
import { isPutAway } from '../ui/projects.js';
import { useKitMode } from '../ui/simple.js';
import { useRunsOverview } from '../ui/slots.js';
import { projectStatusItems, schedulerIsOff, type StatusItem } from '../ui/status.js';
import { ProjectBlockerLine, type ProjectBlocker } from './ProjectBlocker.js';
import { heldLine, SecretNeedsBanner, useSecretNeeds } from './ProjectSecretNeeds.js';
import { DrainingLine, PendingPausePoints, isDraining, isPending, usePausePoints } from './pause-points/PausePoints.js';

/**
 * Registers the project's items while the phone frame shows the strip (`inStrip`: the page leaves its lines out), and
 * hands them to the desktop header's one status line (VM-2756).
 */
export function useProjectStatusStrip(
  project: Project,
  opts: { blocker: ProjectBlocker | null; liveRuns: number | null; draining: boolean },
): { inStrip: boolean; items: StatusItem[]; limited: string | null } {
  const workshop = project.kind === 'workshop';
  const scheduler = useSchedulerStatus();
  const runs = useRunsOverview();
  const nodes = useNodesQuery();
  const needs = useSecretNeeds(project.id);
  const points = usePausePoints(project.id);
  const missing = needs.data?.missing ?? [];
  // VM-1834: an account of the project limited or near its limit (the page leaves its pace line out in the strip).
  // Called for a workshop too: promoting it turns this same page into the product's (VM-2601).
  const subscriptions = useProjectSubscriptions(project.id);
  const limits = workshop ? null : limitsStatusItem(subscriptions);
  // The master keeps the cycle of an archived or done project, but nothing of it goes on (VM-2716).
  const cycle = useNextMode(project.id).data;
  const nextMode = isPutAway(project) ? undefined : cycle;
  // Simple mode (VM-2198): no phase item; the running item says what happens.
  const mode = useKitMode();
  const phase = mode === 'simple' ? null : phaseText(nextMode);
  const items = projectStatusItems({
    mode,
    slug: project.slug,
    entry: workshop ? undefined : scheduler.data?.projects.find((p) => p.project_id === project.id),
    schedulerOff: schedulerIsOff(scheduler.data),
    schedulerReason: scheduler.data?.reason ?? null,
    down: runsOnDownNodes(runs.data ?? [], nodes.data ?? [], project.id),
    liveRuns: opts.liveRuns,
    draining: opts.draining,
    blocker: opts.blocker?.reason ?? null,
    held: missing.length ? heldLine({ missing }) : null,
    pausePoints: (points.data ?? []).filter((p) => isPending(p) && !isDraining(p)).length,
    phase: workshop ? null : phase,
    reviewQueue: workshop ? null : reviewQueueText(nextMode),
    reviewSkipped: workshop ? null : (reviewSkippedText(nextMode)?.text ?? null),
  });
  if (limits) items.push(limits);
  const inStrip = usePageStatus(`project:${project.id}`, items, {
    scheduler: <ProjectSchedulerLine projectId={project.id} />,
    draining: <DrainingLine projectId={project.id} />,
    blocker: opts.blocker ? <ProjectBlockerLine project={project} blocker={opts.blocker} /> : null,
    secrets: <SecretNeedsBanner project={project} />,
    'pause-points': <PendingPausePoints projectId={project.id} />,
    limits: <ProjectPaceLine projectId={project.id} />,
  });
  return { inStrip, items, limited: workshop ? null : limitedText(subscriptions) };
}
