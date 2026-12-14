/**
 * Project memory (SPEC §4.10, API.md "Memory"): decisions, facts, run summaries, notes and the compact project state
 * document; tags and task links; full-text search (FTS5, best match first); supersede chains. Every change is a
 * `memory.*` event.
 */
import type {
  GitProvider,
  Memory,
  MemoryExportResult,
  MemoryCreate,
  MemoryCreated,
  MemoryListQuery,
  MemoryPatch,
  MemorySource,
  Project,
  ProjectState,
} from '@vibem/shared';
import { STATE_MAX_CHARS, type GitIdentity } from '@vibem/shared';
import type { MasterDatabase, Repositories } from '../db/index.js';
import { ftsQuery } from '../db/repositories/memory.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import type { ProjectGit } from '../git/providers.js';
import type { TaskActor } from '../tasks/index.js';
import { renderMemoryExport } from './export.js';
import { similarDecisions } from './similar.js';
import {
  conditionTaskKeys,
  factReviewDays,
  REVIEW_WINDOW_DAYS,
  reviewDueAt,
  sweepStaleMemory,
  UNCONFIRMED_REASON,
} from './stale.js';

export interface MemoryServiceOptions {
  db: Pick<MasterDatabase, 'transaction'> & {
    repos: Pick<Repositories, 'memory' | 'tasks' | 'repos' | 'lanes'> &
      // The project's `memory.fact_review_days` (VM-1764); without them facts never age.
      Partial<Pick<Repositories, 'config' | 'projects'>>;
  };
  /** Clock for stale marks and expiries (VM-1595); `Date.now` when omitted. */
  now?: () => number;
  events?: EventBus;
  /** Git provider for the export into the workspace repo. */
  git?: GitProvider;
  /** Providers per project (task 411); preferred over `git`. */
  gitFor?: ProjectGit;
  /** The project's commit identity (task VM-1337, config `git.identity`); without it the provider's default. */
  identity?: (projectId: string) => GitIdentity;
}

/** A listed entry with its search rank (lower = better; only with `q`). */
export interface RankedMemory {
  memory: Memory;
  rank: number | null;
}

export class MemoryService {
  constructor(private readonly opts: MemoryServiceOptions) {}

  private get repos() {
    return this.opts.db.repos;
  }

  private atomic<T>(fn: () => T): T {
    return this.opts.events
      ? this.opts.events.atomic(() => this.opts.db.transaction(fn))
      : this.opts.db.transaction(fn);
  }

  private publish(
    type: string,
    m: Pick<Memory, 'id' | 'project_id' | 'title'>,
    actor: string,
    summary: string,
    data: object,
  ): void {
    this.opts.events?.publish({ type, project_id: m.project_id, actor, summary, data: data as never });
  }

  /** An entry of the project (404 otherwise; the route guard already confined tokens to their project). */
  load(id: string): Memory {
    const m = this.repos.memory.get(id);
    if (!m) throw HttpError.notFound('memory entry not found');
    return m;
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  /** Marks the project's entries whose subject is over as stale (VM-1595, {@link sweepStaleMemory}). */
  sweep(projectId: string, actor = 'system'): Memory[] {
    return sweepStaleMemory(
      { repos: this.repos, now: () => this.now(), ...(this.opts.events ? { events: this.opts.events } : {}) },
      projectId,
      actor,
    );
  }

  /**
   * Entries of a project: filtered by kind and tag, superseded and stale entries hidden unless asked for (`retired`:
   * only those); with `q` only full-text matches (stale ones included), ranked best first. Expired entries are marked
   * stale first.
   */
  list(
    project: Project,
    query: Pick<MemoryListQuery, 'kind' | 'tag' | 'q' | 'include_superseded' | 'include_stale' | 'retired' | 'review'>,
  ): RankedMemory[] {
    this.sweep(project.id);
    // The review queue keeps its order (soonest due first): the position is its rank.
    if (query.review) return this.dueForReview(project.id).map((memory, i) => ({ memory, rank: i }));
    const all = this.repos.memory.list(project.id, {
      ...(query.kind ? { kind: query.kind } : {}),
      ...(query.tag ? { tag: normTag(query.tag) } : {}),
      ...(query.retired
        ? { retired_only: true }
        : // A search finds stale entries too (marked as such): stale means out of prompts, not gone.
          { hide_superseded: !query.include_superseded, hide_stale: !query.include_stale && !query.q?.trim() }),
    });
    if (query.q === undefined || query.q.trim() === '') return all.map((memory) => ({ memory, rank: null }));
    const match = ftsQuery(query.q);
    if (match === null) return [];
    const ranks = new Map(this.repos.memory.search(project.id, match).map((r) => [r.id, r.rank]));
    return all
      .filter((m) => ranks.has(m.id))
      .map((memory) => ({ memory, rank: ranks.get(memory.id) ?? 0 }))
      .sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0) || a.memory.id.localeCompare(b.memory.id));
  }

  /**
   * A new entry. A decision's answer also names the current decisions most like it (VM-1765, `similar`), so the writer
   * can mark the ones it replaces superseded ({@link supersede}); the ones given in `supersedes` already are.
   */
  create(project: Project, input: MemoryCreate, who: TaskActor): MemoryCreated {
    const created = this.add(project, input, who);
    if (created.kind !== 'decision') return created;
    const current = this.repos.memory.list(project.id, { kind: 'decision', current_only: true });
    return { ...created, similar: similarDecisions(created, current) };
  }

  private add(project: Project, input: MemoryCreate, who: TaskActor): Memory {
    if (input.kind === 'state') {
      // Same rules as PUT /state: runs read the state, it never exceeds the cap (it goes into every prompt).
      if (who.kind === 'run') throw new HttpError(403, 'forbidden', 'runs cannot replace the project state');
      checkStateBody(input.body ?? '');
    }
    const source = sourceFor(who, input.source);
    const task_ids = this.taskIds(project.id, input.task_ids ?? []);
    const replaced = input.supersedes === undefined ? [] : [input.supersedes].flat();
    const olds = [...new Set(replaced)].map((id) => this.supersedable(project.id, id));
    const lane_id = input.lane !== undefined ? this.laneId(project.id, input.lane) : null;
    const expiry =
      input.until !== undefined
        ? this.expiry(project.id, input.until)
        : input.kind === 'fact' && !input.keep
          ? this.conditionExpiry(project.id, `${input.title}\n${input.body ?? ''}`)
          : { until: null, until_task_id: null };
    return this.atomic(() => {
      // The project state is one document: a new state entry supersedes the current one.
      const previous =
        input.kind === 'state' ? this.repos.memory.list(project.id, { kind: 'state', current_only: true }) : [];
      const created = this.repos.memory.create({
        project_id: project.id,
        kind: input.kind,
        title: input.title,
        body: input.body ?? '',
        tags: normTags(input.tags ?? []),
        task_ids,
        source,
        keep: input.keep ?? false,
        lane_id,
        ...expiry,
      });
      for (const p of [...previous, ...olds]) {
        if (p.id !== created.id && p.superseded_by === null)
          this.repos.memory.update(p.id, { superseded_by: created.id });
      }
      this.publish(
        'memory.created',
        created,
        who.actor,
        `${created.kind.replace(/_/g, ' ')}: ${created.title}`,
        created,
      );
      return created;
    });
  }

  /**
   * Marks entries as replaced by `memory` (VM-1765: the similar decisions a new one was offered). Each must be an entry
   * of the same project other than `memory` not superseded yet, and `memory` itself not superseded; all or none are
   * marked.
   */
  supersede(memory: Memory, ids: readonly string[], who: TaskActor): Memory[] {
    if (memory.superseded_by !== null) {
      throw HttpError.conflict('a superseded entry cannot supersede others: use the entry that replaced it');
    }
    const olds = [...new Set(ids)].map((id) => {
      if (id === memory.id) {
        throw new HttpError(400, 'validation_failed', 'an entry cannot supersede itself', { field: 'ids' });
      }
      return this.supersedable(memory.project_id, id, 'ids');
    });
    return this.atomic(() =>
      olds.map((old) => {
        const updated = this.repos.memory.update(old.id, { superseded_by: memory.id }) ?? old;
        this.publish('memory.updated', updated, who.actor, `${updated.title} superseded by ${memory.title}`, {
          memory: updated,
          fields: ['superseded_by'],
        });
        return updated;
      }),
    );
  }

  update(memory: Memory, patch: MemoryPatch, who: TaskActor): Memory {
    const values: Parameters<Repositories['memory']['update']>[1] = {};
    if (patch.title !== undefined) values.title = patch.title;
    if (patch.body !== undefined) {
      if (memory.kind === 'state') checkStateBody(patch.body);
      values.body = patch.body;
    }
    if (patch.tags !== undefined) values.tags = normTags(patch.tags);
    if (patch.task_ids !== undefined) values.task_ids = this.taskIds(memory.project_id, patch.task_ids);
    if (patch.lane !== undefined)
      values.lane_id = patch.lane === null ? null : this.laneId(memory.project_id, patch.lane);
    if (patch.until !== undefined) {
      Object.assign(
        values,
        patch.until === null ? { until: null, until_task_id: null } : this.expiry(memory.project_id, patch.until),
      );
    }
    if (patch.keep !== undefined) values.keep = patch.keep;
    if (patch.stale === true && memory.stale_at === null) {
      if (memory.kind === 'state') {
        throw new HttpError(400, 'validation_failed', 'the project state cannot go stale', { field: 'stale' });
      }
      Object.assign(values, { stale_at: new Date(this.now()).toISOString(), stale_reason: 'marked stale by hand' });
      if (patch.keep === undefined && memory.keep) values.keep = false;
    }
    if (patch.stale === false) {
      // Current again, and it stays so: the auto-stale rules skip it from now on (until someone clears `keep`).
      if (memory.stale_at !== null) Object.assign(values, { stale_at: null, stale_reason: null });
      if (patch.keep === undefined) values.keep = true;
    }
    if (patch.superseded_by !== undefined) {
      if (patch.superseded_by !== null) {
        if (patch.superseded_by === memory.id) {
          throw new HttpError(400, 'validation_failed', 'an entry cannot supersede itself', { field: 'superseded_by' });
        }
        const by = this.repos.memory.get(patch.superseded_by);
        if (!by || by.project_id !== memory.project_id) {
          throw new HttpError(400, 'validation_failed', 'superseded_by must be an entry of the same project', {
            field: 'superseded_by',
          });
        }
        if (this.chainReaches(by.id, memory.id)) {
          throw new HttpError(400, 'validation_failed', 'superseded_by would create a cycle', {
            field: 'superseded_by',
          });
        }
      }
      values.superseded_by = patch.superseded_by;
    }
    return this.atomic(() => {
      const updated = this.repos.memory.update(memory.id, values) ?? memory;
      const fields = Object.keys(values);
      this.publish('memory.updated', updated, who.actor, `${updated.title} updated (${fields.join(', ')})`, {
        memory: updated,
        fields,
      });
      return updated;
    });
  }

  /**
   * A run, controller or the owner confirms the entry is still true (VM-1764): its review clock restarts, and a fact
   * that went stale for want of review is current again. Superseded entries and other stale ones stay as they are.
   */
  confirm(memory: Memory, who: TaskActor): Memory {
    if (memory.superseded_by !== null) {
      throw HttpError.conflict('a superseded entry cannot be confirmed: confirm the entry that replaced it');
    }
    if (memory.stale_at !== null && !memory.stale_reason?.startsWith(UNCONFIRMED_REASON)) {
      throw HttpError.conflict(
        `the entry is stale (${memory.stale_reason ?? 'by hand'}): make it current with vibem memory set --current`,
      );
    }
    const values = {
      reviewed_at: new Date(this.now()).toISOString(),
      ...(memory.stale_at !== null ? { stale_at: null, stale_reason: null } : {}),
    };
    return this.atomic(() => {
      const updated = this.repos.memory.update(memory.id, values) ?? memory;
      this.publish('memory.updated', updated, who.actor, `${updated.title} confirmed`, {
        memory: updated,
        fields: Object.keys(values),
      });
      return updated;
    });
  }

  /**
   * Facts of the project that go stale within {@link REVIEW_WINDOW_DAYS} days unless confirmed (VM-1764), the soonest
   * first; empty while `memory.fact_review_days` is off.
   */
  dueForReview(projectId: string): Memory[] {
    return this.reviewQueue(projectId).map((e) => e.memory);
  }

  /** {@link dueForReview} with when each goes stale unless confirmed. */
  reviewQueue(projectId: string): { memory: Memory; due_at: string }[] {
    const days = factReviewDays(this.repos, projectId);
    if (days === null) return [];
    const horizon = this.now() + REVIEW_WINDOW_DAYS * 86_400_000;
    return this.repos.memory
      .list(projectId, { kind: 'fact', current_only: true })
      .map((memory) => ({ memory, due: reviewDueAt(memory, days) }))
      .filter((e): e is { memory: Memory; due: number } => e.due !== null && e.due <= horizon)
      .sort((a, b) => a.due - b.due || a.memory.id.localeCompare(b.memory.id))
      .map((e) => ({ memory: e.memory, due_at: new Date(e.due).toISOString() }));
  }

  delete(memory: Memory, who: TaskActor): void {
    this.atomic(() => {
      // Entries it superseded become current again only if they pointed at it: FK `set null` does that.
      this.repos.memory.delete(memory.id);
      this.publish('memory.deleted', memory, who.actor, `${memory.kind.replace(/_/g, ' ')} deleted: ${memory.title}`, {
        id: memory.id,
        kind: memory.kind,
      });
    });
  }

  /** The current project state document (empty before the first one). */
  state(project: Project): ProjectState {
    const current = this.repos.memory.list(project.id, { kind: 'state', current_only: true })[0];
    return { body: current?.body ?? '', updated_at: current?.created_at ?? null };
  }

  /** Replaces the project state: a new `state` entry that supersedes the previous one (history is kept). */
  putState(project: Project, body: string, who: TaskActor): ProjectState {
    this.create(project, { kind: 'state', title: 'Project state', body }, who);
    return this.state(project);
  }

  /**
   * Writes `docs/vibemachine/{state,decisions,changelog}.md` into the project's workspace repo in one commit (no
   * commit when nothing changed). 409 when the workspace repo has no remote in the git provider.
   */
  async export(project: Project, who: TaskActor): Promise<MemoryExportResult> {
    const workspace = this.repos.repos.list(project.id).find((r) => r.role === 'workspace');
    const git = this.opts.gitFor?.forProject(project.id) ?? this.opts.git;
    if (!workspace?.remote || !git?.capabilities.repos) {
      throw HttpError.conflict('memory export needs a workspace repo with a remote in the git provider');
    }
    const remoteName = /\/([^/]+?)(?:\.git)?\/?$/.exec(workspace.remote)?.[1];
    const remote = remoteName ? await git.getRepo(remoteName) : null; // provider errors → 503 (route)
    if (!remote || remote.cloneUrl !== workspace.remote) {
      throw HttpError.conflict(`the workspace remote ${workspace.remote} is not a repo of the git provider`);
    }
    const entries = this.repos.memory.list(project.id);
    const keys = new Map<string, string>();
    for (const id of new Set(entries.flatMap((m) => m.task_ids))) {
      const t = this.repos.tasks.get(id);
      if (t) keys.set(id, t.key);
    }
    const files = renderMemoryExport(project, entries, keys);
    const result = await git.commitFiles({
      repo: remote.name,
      branch: workspace.default_branch,
      files,
      message: `docs(vibemachine): export project memory (${entries.length} entries)`,
      ...(this.opts.identity ? { author: this.opts.identity(project.id) } : {}),
    });
    this.atomic(() =>
      this.opts.events?.publish({
        type: 'memory.exported',
        project_id: project.id,
        actor: who.actor,
        summary: result.commit
          ? `memory exported to ${remote.name} (${result.changed.length} files changed)`
          : `memory export: ${remote.name} already up to date`,
        data: { files: files.map((f) => f.path), changed: result.changed, commit: result.commit } as never,
      }),
    );
    return { files: files.map((f) => f.path), commit: result.commit };
  }

  /** A lane of the project by key or id (400 otherwise). */
  private laneId(projectId: string, ref: string): string {
    const lane = this.repos.lanes.getByKey(projectId, ref.toUpperCase()) ?? this.repos.lanes.get(ref);
    if (!lane || lane.project_id !== projectId) {
      throw new HttpError(400, 'validation_failed', `${ref.slice(0, 64)} is not a lane of this project`, {
        field: 'lane',
      });
    }
    return lane.id;
  }

  /**
   * A fact naming the task that ends its truth ("until VM-237 is deployed", "before VM-109's fix", "once VM-225 is on
   * prod"; VM-1764) expires with the first such task of the project that is still open. A task already done or
   * cancelled is skipped: the fact was written after it, so the review clock judges it instead.
   */
  private conditionExpiry(projectId: string, text: string): { until: null; until_task_id: string | null } {
    for (const key of conditionTaskKeys(text)) {
      const t = this.repos.tasks.resolve(key);
      if (t && t.project_id === projectId && t.status !== 'done' && t.status !== 'cancelled') {
        return { until: null, until_task_id: t.id };
      }
    }
    return { until: null, until_task_id: null };
  }

  /** `until`: a date (end of that day, UTC), a timestamp or a task of the project (VM-1595). */
  private expiry(projectId: string, raw: string): { until: string | null; until_task_id: string | null } {
    const v = raw.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
      const end = Date.parse(`${v}T23:59:59.999Z`);
      if (!Number.isNaN(end)) return { until: new Date(end).toISOString(), until_task_id: null };
    } else if (/^\d{4}-\d{2}-\d{2}T/.test(v)) {
      const at = Date.parse(v);
      if (!Number.isNaN(at)) return { until: new Date(at).toISOString(), until_task_id: null };
    } else {
      const t = this.repos.tasks.resolve(v);
      if (t && t.project_id === projectId) return { until: null, until_task_id: t.id };
    }
    throw new HttpError(
      400,
      'validation_failed',
      `until must be a date (YYYY-MM-DD), a timestamp or a task of this project: ${v.slice(0, 64)}`,
      { field: 'until' },
    );
  }

  private taskIds(projectId: string, refs: readonly string[]): string[] {
    const ids = refs.map((ref) => {
      const t = this.repos.tasks.resolve(ref);
      if (!t || t.project_id !== projectId) {
        throw new HttpError(400, 'validation_failed', `task ${ref.slice(0, 64)} is not a task of this project`, {
          field: 'task_ids',
        });
      }
      return t.id;
    });
    return [...new Set(ids)];
  }

  private supersedable(projectId: string, id: string, field = 'supersedes'): Memory {
    const old = this.repos.memory.get(id);
    if (!old || old.project_id !== projectId) {
      throw new HttpError(400, 'validation_failed', `${field} must name entries of the same project`, { field });
    }
    if (old.superseded_by !== null) {
      throw new HttpError(409, 'invalid_transition', 'that entry is already superseded', {
        superseded_by: old.superseded_by,
      });
    }
    return old;
  }

  /** Whether following `superseded_by` from `start` reaches `target`. */
  private chainReaches(start: string, target: string): boolean {
    const seen = new Set<string>();
    let cur: string | null = start;
    while (cur !== null && !seen.has(cur)) {
      if (cur === target) return true;
      seen.add(cur);
      cur = this.repos.memory.get(cur)?.superseded_by ?? null;
    }
    return false;
  }
}

/** Runs always write as `agent`; controllers may not claim `owner`; the owner may set any source. */
function sourceFor(who: TaskActor, requested: MemorySource | undefined): MemorySource {
  if (who.kind === 'run') return 'agent';
  // VibeMachine's own entries (generated run summaries; task 301).
  if (who.kind === 'controller' && who.actor === 'system') return 'system';
  if (who.kind === 'controller') {
    if (requested === 'owner' || requested === 'system') {
      throw new HttpError(
        400,
        'validation_failed',
        `only ${requested === 'owner' ? 'the owner' : 'VibeMachine'} can write entries with source "${requested}"`,
        {
          field: 'source',
        },
      );
    }
    return requested ?? 'controller';
  }
  return requested ?? 'owner';
}

function normTag(tag: string): string {
  return tag.trim().toLowerCase();
}

function normTags(tags: readonly string[]): string[] {
  return [...new Set(tags.map(normTag).filter((t) => t !== ''))];
}

/** The project state document is capped at STATE_MAX_CHARS (SPEC §6.3). */
function checkStateBody(body: string): void {
  if (body.length > STATE_MAX_CHARS) {
    throw new HttpError(400, 'validation_failed', `the project state is at most ${STATE_MAX_CHARS} characters`, {
      field: 'body',
    });
  }
}
