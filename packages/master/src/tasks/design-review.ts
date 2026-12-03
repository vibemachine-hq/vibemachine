/**
 * Design review (VM-218, SPEC §6.2.1): a design run's finished design waits in review for its approval item
 * (`gate: design`) — the owner's by default, the controller's with `modes.design.approval: controller`. While it waits
 * it is nobody's test work, and the tasks that depend on it wait for `done` (approval), not `review`. Once approved,
 * the dev runs of those tasks get the design (proposal folder + screenshot artifacts) in their prompt.
 */
import type { ApprovedDesign, Artifact, InboxItem, Task } from '@vibem/shared';
import type { Repositories } from '../db/index.js';

/** Gate of a design's review item (VM-523/VM-218). */
export const DESIGN_GATE = 'design';
export const DESIGN_APPROVE = 'approve';
export const DESIGN_CHANGES = 'changes';

/** Where a design run puts its proposal (the design harness and `modes.design.write_paths`). */
export const designFolder = (task: Pick<Task, 'key'>) => `docs/design/proposals/${task.key}/`;

/** Whether `item` is the open review item of a design. */
export const isDesignReview = (item: InboxItem) => item.type === 'approval' && item.gate === DESIGN_GATE;

/** Ids of the tasks whose design review item is open: they wait for the reviewer, not for a test run. */
export function awaitingDesignReview(repos: Partial<Pick<Repositories, 'inbox'>>, projectId: string): Set<string> {
  const out = new Set<string>();
  for (const item of repos.inbox?.list({ project_id: projectId, status: 'open', type: 'approval' }) ?? []) {
    // The first linked task is the design itself; the others are the tasks waiting for it.
    if (item.gate === DESIGN_GATE && item.task_ids[0]) out.add(item.task_ids[0]);
  }
  return out;
}

/** Tasks in review a test run may verify (VM-218): designs waiting for their review item do not count. */
export function reviewCount(
  repos: Pick<Repositories, 'tasks'> & Partial<Pick<Repositories, 'inbox'>>,
  projectId: string,
): number {
  const designs = awaitingDesignReview(repos, projectId);
  return repos.tasks.list(projectId, { status: 'review' }).filter((t) => !designs.has(t.id)).length;
}

/**
 * Whether dependency `dep` lets its dependant go on: a design only once it is done (approved), anything else at one of
 * `satisfied` (`review` already unblocks dev work, task 532 — a design in review is not approved yet).
 */
export function dependencySatisfied(dep: Task | undefined, satisfied: ReadonlySet<string>): boolean {
  if (!dep) return false;
  return dep.type === 'design' ? dep.status === 'done' : satisfied.has(dep.status);
}

/** The done design tasks `task` depends on, with their screenshots (VM-218). */
export function approvedDesigns(
  repos: Pick<Repositories, 'tasks'> & Partial<Pick<Repositories, 'artifacts'>>,
  task: Task,
): ApprovedDesign[] {
  const designs = task.depends_on
    .map((id) => repos.tasks.get(id))
    .filter((d): d is Task => !!d && d.type === 'design' && d.status === 'done');
  if (!designs.length) return [];
  const artifacts: Artifact[] = repos.artifacts?.list({ project_id: task.project_id }) ?? [];
  return designs.map((d) => ({
    key: d.key,
    title: d.title,
    folder: designFolder(d),
    screenshots: artifacts
      .filter((a) => a.kind === 'screenshot' && a.task_ids.includes(d.id))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
      .slice(0, 20)
      .map((a) => ({ id: a.id, name: a.name })),
  }));
}

/** Most characters of the previous handoff kept under the owner's feedback. */
const PREVIOUS_HANDOFF_CHARS = 4_000;

/** The handoff of a design sent back with changes requested: the feedback first, then how to continue. */
export function changesHandoff(task: Task, feedback: string | null, by: string, round: number): string {
  const previous = task.handoff?.trim();
  return [
    `Changes requested by ${by} (design review, round ${round}):`,
    feedback?.trim() || '(no text — see the thread of the design review item and the comments on the design)',
    `Start from the previous proposal in \`${designFolder(task)}\` (kept on the merge branch) and its screenshots: ` +
      'change what the feedback asks for, keep the rest, take new screenshots and send it to review again.',
    previous
      ? `Previous handoff:\n${previous.length > PREVIOUS_HANDOFF_CHARS ? `${previous.slice(0, PREVIOUS_HANDOFF_CHARS).trimEnd()}…` : previous}`
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}
