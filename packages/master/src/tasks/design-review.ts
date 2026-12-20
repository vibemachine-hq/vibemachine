/**
 * Design review (VM-218, SPEC §6.2.1): a design run's finished design waits in review for its approval item
 * (`gate: design`) — the owner's by default, the controller's with `task_types.design.approval: controller`. While it waits
 * it is nobody's test work, and the tasks that depend on it wait for `done` (approval), not `review`. Once approved,
 * the dev runs of those tasks get the design (proposal folder + screenshot artifacts) in their prompt.
 */
import type { ApprovedDesign, Artifact, InboxItem, Task } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { variantFolder, variantName } from './design-variants.js';

/** Gate of a design's review item (VM-523/VM-218). */
export const DESIGN_GATE = 'design';
export const DESIGN_APPROVE = 'approve';
export const DESIGN_CHANGES = 'changes';

/** Where a design run puts its proposal (the design harness and `task_types.design.write_paths`). */
export const designFolder = (task: Pick<Task, 'key'>) => `docs/design/proposals/${task.key}/`;

/** Option key prefixes of a variants review (VM-504): `pick:<name>`, `changes:<name>` (one variant back). */
export const VARIANT_PICK = 'pick:';
export const VARIANT_CHANGES = 'changes:';

/** Whether `item` is the open review item of a design. */
export const isDesignReview = (item: InboxItem) => item.type === 'approval' && item.gate === DESIGN_GATE;

/**
 * Whether `item` reviews a design's variants (VM-504): one `pick:<name>` option per variant; `task_ids` = the design,
 * its variant subtasks in option order, then the asking task.
 */
export const isVariantsReview = (item: InboxItem) =>
  isDesignReview(item) && item.options.some((o) => o.key.startsWith(VARIANT_PICK));

/** The variant subtask ids of a variants review item (VM-504). */
export const reviewedVariants = (item: InboxItem): string[] =>
  item.task_ids.slice(1, 1 + item.options.filter((o) => o.key.startsWith(VARIANT_PICK)).length);

/** Ids of the tasks whose design review item is open: they wait for the reviewer, not for a test run. */
export function awaitingDesignReview(repos: Partial<Pick<Repositories, 'inbox'>>, projectId: string): Set<string> {
  const out = new Set<string>();
  for (const item of repos.inbox?.list({ project_id: projectId, status: 'open', type: 'approval' }) ?? []) {
    // The first linked task is the design itself; the others are the tasks waiting for it — or, for variants
    // (VM-504), its variant subtasks first, which wait for the reviewer too.
    if (item.gate === DESIGN_GATE && item.task_ids[0]) out.add(item.task_ids[0]);
    if (isVariantsReview(item)) for (const id of reviewedVariants(item)) out.add(id);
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
 * What a test run's review task needs of its dependencies (VM-2175): done, in review (its work merged, VM-923) or
 * cancelled — a cancelled task never moves again, and the dependant's work is merged already, so waiting for it would
 * leave the dependant untested for good.
 */
export const TEST_DEPENDENCY_MET: ReadonlySet<string> = new Set(['done', 'review', 'cancelled']);

/**
 * Whether dependency `dep` lets its dependant go on: a design only once it is done (approved), anything else at one of
 * `satisfied` (`review` already unblocks dev work, task 532 — a design in review is not approved yet).
 */
export function dependencySatisfied(dep: Task | undefined, satisfied: ReadonlySet<string>): boolean {
  if (!dep) return false;
  // A cancelled dependency is met where `satisfied` says so (test runs, VM-2175) — never a merge task's: its branch
  // did not merge (a superseded one is handled by the callers).
  if (dep.status === 'cancelled') return dep.type !== 'merge' && satisfied.has('cancelled');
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
  return designs
    .map((d) => {
      // A design drawn in variants (VM-504): the picked variant (its done subtask) is the design.
      const chosen = repos.tasks.children(d.id).find((c) => c.status === 'done' && variantName(c) !== null);
      const name = chosen ? variantName(chosen) : null;
      return { d, chosen, folder: chosen && name ? variantFolder(d, name) : designFolder(d) };
    })
    .map(({ d, chosen, folder }) => ({
      key: d.key,
      title: d.title,
      folder,
      screenshots: artifacts
        .filter(
          (a) => a.kind === 'screenshot' && (a.task_ids.includes(d.id) || (!!chosen && a.task_ids.includes(chosen.id))),
        )
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
        .slice(0, 20)
        .map((a) => ({ id: a.id, name: a.name })),
    }));
}

/** Most characters of the previous handoff kept under the owner's feedback. */
const PREVIOUS_HANDOFF_CHARS = 4_000;

/** The handoff of a design sent back with changes requested: the feedback first, then how to continue. */
export function changesHandoff(
  task: Task,
  feedback: string | null,
  by: string,
  round: number,
  /** Where the previous proposal is (a variant's folder, VM-504); default the task's. */
  folder: string = designFolder(task),
): string {
  const previous = task.handoff?.trim();
  return [
    `Changes requested by ${by} (design review, round ${round}):`,
    feedback?.trim() || '(no text — see the thread of the design review item and the comments on the design)',
    `Start from the previous proposal in \`${folder}\` (kept on the merge branch) and its screenshots: ` +
      'change what the feedback asks for, keep the rest, take new screenshots and send it to review again.',
    previous
      ? `Previous handoff:\n${previous.length > PREVIOUS_HANDOFF_CHARS ? `${previous.slice(0, PREVIOUS_HANDOFF_CHARS).trimEnd()}…` : previous}`
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}
