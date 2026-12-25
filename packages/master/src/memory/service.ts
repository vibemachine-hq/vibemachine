/**
 * Project memory (SPEC §4.10, API.md "Memory"): decisions, facts, run summaries, notes and the compact project state
 * document; tags and task links; full-text search (FTS5, best match first); supersede chains. Every change is a
 * `memory.*` event.
 */
import { createHash } from 'node:crypto';
import type {
  GitProvider,
  Memory,
  MemoryCreated,
  MemoryExportResult,
  MemoryCreate,
  MemoryListQuery,
  MemoryPatch,
  MemoryPruneRequest,
  MemoryPruneResult,
  MemorySource,
  Project,
  ProjectState,
  SimilarDecision,
} from '@vibem/shared';
import { MEMORY_PRUNE_LISTED, SIMILAR_DECISIONS_MAX, STATE_MAX_CHARS, type GitIdentity } from '@vibem/shared';
import type { MasterDatabase, Repositories } from '../db/index.js';
import { ftsTerms, searchQuery } from '../db/repositories/memory.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import type { ProjectGit } from '../git/providers.js';
import type { TaskActor } from '../tasks/index.js';
import { renderMemoryExport } from './export.js';
import { deleteEntries, isControllerSummary, pruneCandidates, retireControllerSummaries } from './retention.js';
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

/**
 * The version of the state document (VM-2576). Every write is a new entry with a version of its own, and entries can be
 * pruned, so neither that version nor a count tells two states apart: a 48-bit hash of the entry and its version does
 * (`If-Match` takes at most 15 digits).
 */
function stateVersion(entry: Pick<Memory, 'id' | 'version'>): number {
  return createHash('sha256').update(`${entry.id}:${entry.version}`).digest().readUIntBE(0, 6) + 2;
}

/** A listed entry with its search rank (lower = better; only with `q`) or its place in the review queue. */
export interface RankedMemory {
  memory: Memory;
  rank: number | null;
  /** When it goes stale unless confirmed (only in the review queue). */
  due_at?: string;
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
    return [
      ...sweepStaleMemory(this.retentionDeps(), projectId, actor),
      // VM-1926: only the newest `memory.controller_summaries` controller summaries stay current.
      ...retireControllerSummaries(this.retentionDeps(), projectId, undefined, actor),
    ];
  }

  private retentionDeps() {
    return { repos: this.repos, now: () => this.now(), ...(this.opts.events ? { events: this.opts.events } : {}) };
  }

  /**
   * One-shot cleanup (VM-1926, `POST /projects/:id/memory/prune`): the entries of one kind, optionally only older ones
   * and only retired ones (never the current project state); a dry run lists them, otherwise they are deleted in one
   * transaction with one `memory.pruned` event.
   */
  prune(project: Project, req: MemoryPruneRequest, who: TaskActor): MemoryPruneResult {
    const dryRun = req.dry_run !== false;
    const sel = {
      kind: req.kind,
      ...(req.older_than_days !== undefined ? { older_than_days: req.older_than_days } : {}),
      ...(req.stale ? { stale: true } : {}),
    };
    const run = () => {
      const doomed = pruneCandidates(this.retentionDeps(), project.id, sel);
      if (!dryRun) {
        const why = [
          `prune of ${req.kind.replace(/_/g, ' ')} entries`,
          ...(req.stale ? ['retired only'] : []),
          ...(req.older_than_days !== undefined ? [`older than ${req.older_than_days} days`] : []),
        ].join(', ');
        deleteEntries(this.retentionDeps(), project.id, doomed, who.actor, why);
      }
      return doomed;
    };
    const doomed = dryRun ? run() : this.opts.db.transaction(run);
    return {
      dry_run: dryRun,
      count: doomed.length,
      items: doomed.slice(0, MEMORY_PRUNE_LISTED).map((m) => ({
        id: m.id,
        kind: m.kind,
        title: m.title,
        created_at: m.created_at,
        retired: m.superseded_by !== null || m.stale_at !== null,
      })),
    };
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
    if (query.review) return this.reviewQueue(project.id).map((e, i) => ({ ...e, rank: i }));
    const all = this.repos.memory.list(project.id, {
      ...(query.kind ? { kind: query.kind } : {}),
      ...(query.tag ? { tag: normTag(query.tag) } : {}),
      ...(query.retired
        ? { retired_only: true }
        : // A search finds stale entries too (marked as such): stale means out of prompts, not gone.
          { hide_superseded: !query.include_superseded, hide_stale: !query.include_stale && !query.q?.trim() }),
    });
    if (query.q === undefined || query.q.trim() === '') return all.map((memory) => ({ memory, rank: null }));
    const match = searchQuery(query.q);
    if (match === null) return [];
    const ranks = new Map(this.repos.memory.search(project.id, match).map((r) => [r.id, r.rank]));
    return all
      .filter((m) => ranks.has(m.id))
      .map((memory) => ({ memory, rank: ranks.get(memory.id) ?? 0 }))
      .sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0) || a.memory.id.localeCompare(b.memory.id));
  }

  /**
   * Current decisions of the project most like a draft (VM-1765), best first, at most {@link SIMILAR_DECISIONS_MAX}:
   * any of the draft's meaningful words (title and the start of the body) in their title, tags or body, ranked by
   * bm25 (the title weighs most). Superseded and stale decisions and `exclude` are left out.
   */
  similarDecisions(
    projectId: string,
    draft: { title: string; body?: string },
    exclude: readonly string[] = [],
  ): SimilarDecision[] {
    const terms = ftsTerms(`${draft.title}\n${(draft.body ?? '').slice(0, 2000)}`);
    if (terms.length === 0) return [];
    const ranked = this.repos.memory.search(projectId, terms.join(' OR '), {
      kind: 'decision',
      current: true,
      limit: SIMILAR_DECISIONS_MAX + exclude.length,
    });
    const skip = new Set(exclude);
    const out: SimilarDecision[] = [];
    for (const { id } of ranked) {
      const m = skip.has(id) ? undefined : this.repos.memory.get(id);
      if (m) out.push({ id: m.id, title: m.title, source: m.source, created_at: m.created_at });
    }
    return out.slice(0, SIMILAR_DECISIONS_MAX);
  }

  /**
   * Adds an entry; `supersedes` (one id or a list) marks those entries superseded by it. A decision's answer carries
   * `similar` (VM-1765): the current decisions most like it that it did not supersede, to offer superseding them.
   */
  create(project: Project, input: MemoryCreate, who: TaskActor): MemoryCreated {
    if (input.kind === 'state') {
      // Same rules as PUT /state: runs read the state, it never exceeds the cap (it goes into every prompt).
      if (who.kind === 'run') throw new HttpError(403, 'forbidden', 'runs cannot replace the project state');
      checkStateBody(input.body ?? '');
    }
    const source = sourceFor(who, input.source);
    const task_ids = this.taskIds(project.id, input.task_ids ?? []);
    const replaced = [
      ...new Set(
        input.supersedes === undefined ? [] : Array.isArray(input.supersedes) ? input.supersedes : [input.supersedes],
      ),
    ].map((id) => this.supersedable(project.id, id, 'supersedes', input.kind === 'state'));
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
      for (const p of [...previous, ...replaced]) {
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
      // VM-1926: a new controller summary retires the ones past the newest N.
      if (isControllerSummary(created))
        retireControllerSummaries(this.retentionDeps(), project.id, undefined, who.actor);
      if (created.kind !== 'decision') return created;
      const similar = this.similarDecisions(project.id, created, [created.id, ...replaced.map((r) => r.id)]);
      return { ...created, similar };
    });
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
        if (memory.kind === 'state' && by.kind !== 'state') throw stateNotSupersedable('superseded_by');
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
   * Marks entries as replaced by `memory` after it was added (VM-1938: the similar decisions a new one was offered;
   * the same right as `supersedes` on create, so runs may). Each must be an entry of the same project other than
   * `memory` and not superseded yet, and `memory` itself current: all or none are marked. Never the project state.
   */
  supersede(memory: Memory, ids: readonly string[], who: TaskActor): Memory[] {
    if (memory.superseded_by !== null) {
      throw HttpError.conflict('a superseded entry cannot supersede others: use the entry that replaced it');
    }
    const olds = [...new Set(ids)].map((id) => {
      if (id === memory.id) {
        throw new HttpError(400, 'validation_failed', 'an entry cannot supersede itself', { field: 'ids' });
      }
      return this.supersedable(memory.project_id, id, 'ids', false);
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
    return {
      body: current?.body ?? '',
      updated_at: current?.created_at ?? null,
      version: current ? stateVersion(current) : 1,
    };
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

  /** An entry another may supersede; the project state only when `state` (a new state takes its place). */
  private supersedable(projectId: string, id: string, field: string, state: boolean): Memory {
    const old = this.repos.memory.get(id);
    if (!old || old.project_id !== projectId) {
      throw new HttpError(400, 'validation_failed', `${field} must name entries of the same project`, { field });
    }
    if (old.superseded_by !== null) {
      throw new HttpError(409, 'invalid_transition', 'that entry is already superseded', {
        superseded_by: old.superseded_by,
      });
    }
    if (old.kind === 'state' && !state) throw stateNotSupersedable(field);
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

/** VM-2340: the project state is one document; an entry of another kind cannot take its place. */
function stateNotSupersedable(field: string): HttpError {
  return new HttpError(
    400,
    'validation_failed',
    'the project state is replaced only by a new state (PUT /projects/:id/state, the owner and controllers); a run ' +
      'that finds it outdated says so in its handoff',
    { field },
  );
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
