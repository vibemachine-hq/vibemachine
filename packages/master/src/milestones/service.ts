/**
 * Milestones (SPEC §4.4): CRUD per project, ordering, acceptance checks by test runs, and the derived status —
 * `done` when every non-cancelled task of the milestone is `done` and its acceptance was checked; otherwise `open`.
 * The status is recomputed whenever a task of the milestone changes (TaskService hook) or the check changes.
 */
import type { Milestone, MilestoneCheck, MilestoneCreate, MilestonePatch, MilestoneView, Project } from '@vibem/shared';
import type { MasterDatabase, Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';

export interface MilestoneServiceOptions {
  db: Pick<MasterDatabase, 'transaction'> & { repos: Pick<Repositories, 'milestones' | 'tasks'> };
  events?: EventBus;
  now?: () => number;
}

const noTasks = (): MilestoneView['progress'] => ({ total: 0, done: 0, cancelled: 0, open: 0 });

export class MilestoneService {
  private readonly now: () => number;

  constructor(private readonly opts: MilestoneServiceOptions) {
    this.now = opts.now ?? Date.now;
  }

  private get repos() {
    return this.opts.db.repos;
  }

  private atomic<T>(fn: () => T): T {
    return this.opts.events
      ? this.opts.events.atomic(() => this.opts.db.transaction(fn))
      : this.opts.db.transaction(fn);
  }

  /** Progress by milestone id, counted by the database: a list of milestones reads no task (VM-3078). */
  private progress(projectId: string, id?: string): Map<string, MilestoneView['progress']> {
    const out = new Map<string, MilestoneView['progress']>();
    for (const { milestone_id, status, n } of this.repos.tasks.milestoneCounts(projectId, id)) {
      const p = out.get(milestone_id) ?? noTasks();
      p.total += n;
      p[status === 'done' || status === 'cancelled' ? status : 'open'] += n;
      out.set(milestone_id, p);
    }
    return out;
  }

  private counts(m: Milestone): MilestoneView['progress'] {
    return this.progress(m.project_id, m.id).get(m.id) ?? noTasks();
  }

  view(m: Milestone): MilestoneView {
    return { ...m, progress: this.counts(m) };
  }

  list(project: Project): MilestoneView[] {
    const progress = this.progress(project.id);
    return this.repos.milestones.list(project.id).map((m) => ({ ...m, progress: progress.get(m.id) ?? noTasks() }));
  }

  /** By key (`M1`, case-insensitive) or ULID within the project. */
  load(project: Project, ref: string): Milestone {
    const m =
      this.repos.milestones.getByKey(project.id, ref.toUpperCase()) ??
      [this.repos.milestones.get(ref)].find((x) => x?.project_id === project.id);
    if (!m) throw HttpError.notFound('milestone not found');
    return m;
  }

  create(project: Project, input: MilestoneCreate, actor: string): MilestoneView {
    return this.atomic(() => {
      if (input.key && this.repos.milestones.getByKey(project.id, input.key)) {
        throw HttpError.conflict(`milestone ${input.key} already exists`);
      }
      const m = this.repos.milestones.create({
        project_id: project.id,
        title: input.title,
        ...(input.key ? { key: input.key } : {}),
        ...(input.acceptance ? { acceptance: input.acceptance } : {}),
        ...(input.order !== undefined ? { order: input.order } : {}),
      });
      this.opts.events?.publish({
        type: 'milestone.created',
        project_id: project.id,
        actor,
        summary: `milestone ${m.key} created: ${m.title}`,
        data: { milestone: m },
      });
      return this.view(m);
    });
  }

  update(m: Milestone, patch: MilestonePatch, actor: string): MilestoneView {
    const fields = (Object.keys(patch) as (keyof MilestonePatch)[]).filter(
      (k) => patch[k] !== undefined && JSON.stringify(patch[k]) !== JSON.stringify(m[k]),
    );
    if (fields.length === 0) return this.view(m);
    return this.atomic(() => {
      const updated = this.write(m, Object.fromEntries(fields.map((f) => [f, patch[f]])));
      this.opts.events?.publish({
        type: 'milestone.updated',
        project_id: m.project_id,
        actor,
        summary: `milestone ${m.key} updated (${fields.join(', ')})`,
        data: { id: m.id, fields },
      });
      return this.view(this.refresh(updated.id, actor) ?? updated);
    });
  }

  /** Stores changed fields; new acceptance criteria need a new check. */
  private write(m: Milestone, values: Partial<Pick<Milestone, 'title' | 'acceptance' | 'order'>>): Milestone {
    const recheck =
      (m.checked || m.failed_check) &&
      values.acceptance &&
      JSON.stringify(values.acceptance) !== JSON.stringify(m.acceptance);
    const cleared = recheck ? { checked: null, failed_check: null } : {};
    return this.repos.milestones.update(m.id, { ...values, ...cleared }) ?? m;
  }

  /**
   * Puts the fields of an earlier version back (history revert and undo) by the rules of an edit (VM-2408). `announced`
   * gets the event's seq before the status is derived again.
   */
  restore(
    m: Milestone,
    values: Partial<Pick<Milestone, 'title' | 'acceptance' | 'order'>>,
    actor: string,
    why: string,
    announced: (seq: number) => void,
  ): void {
    this.atomic(() => {
      this.write(m, values);
      const ev = this.opts.events?.publish({
        type: 'milestone.updated',
        project_id: m.project_id,
        actor,
        summary: `milestone ${m.key} ${why}`,
        data: { id: m.id, fields: Object.keys(values), reverted: true },
      });
      if (ev) announced(ev.seq);
      this.refresh(m.id, actor);
    });
  }

  delete(m: Milestone, actor: string): void {
    this.atomic(() => {
      this.repos.milestones.delete(m.id);
      this.opts.events?.publish({
        type: 'milestone.deleted',
        project_id: m.project_id,
        actor,
        summary: `milestone ${m.key} deleted (its tasks keep existing without a milestone)`,
        data: { id: m.id },
      });
    });
  }

  /** Records the result of an acceptance check: passed → `checked`, failed → `failed_check`; the other is cleared. */
  check(m: Milestone, input: MilestoneCheck, actor: string): MilestoneView {
    return this.atomic(() => {
      const result = { at: new Date(this.now()).toISOString(), by: actor, note: input.note ?? null };
      this.repos.milestones.update(m.id, {
        checked: input.passed ? result : null,
        failed_check: input.passed ? null : result,
      });
      this.opts.events?.publish({
        type: 'milestone.checked',
        project_id: m.project_id,
        actor,
        summary: `milestone ${m.key} acceptance ${input.passed ? 'passed' : 'failed'}${input.note ? `: ${input.note.slice(0, 200)}` : ''}`,
        data: { id: m.id, passed: input.passed, note: input.note ?? null },
      });
      const after = this.refresh(m.id, actor);
      return this.view(after ?? m);
    });
  }

  /**
   * Recomputes the derived status of milestones (after task changes); announces `milestone.done` /
   * `milestone.reopened` when it flips. Call inside the transaction of the change.
   */
  refresh(id: string | null | undefined, actor = 'system'): Milestone | undefined {
    if (!id) return undefined;
    const m = this.repos.milestones.get(id);
    if (!m) return undefined;
    const c = this.counts(m);
    const status = c.open === 0 && m.checked !== null ? 'done' : 'open';
    if (status === m.status) return m;
    const updated = this.repos.milestones.update(m.id, { status }) ?? m;
    this.opts.events?.publish({
      type: status === 'done' ? 'milestone.done' : 'milestone.reopened',
      project_id: m.project_id,
      actor,
      summary:
        status === 'done'
          ? `milestone ${m.key} done: ${m.title}`
          : `milestone ${m.key} reopened (${c.open} open task${c.open === 1 ? '' : 's'}${m.checked ? '' : m.failed_check ? ', acceptance check failed' : ', acceptance not checked'})`,
      data: { id: m.id, key: m.key, progress: c },
    });
    return updated;
  }
}
