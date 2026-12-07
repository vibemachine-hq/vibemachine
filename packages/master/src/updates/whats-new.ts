/**
 * "What's new" after a master update (task VM-1024, SPEC §17.20.1). At start the master compares its build with the
 * build it last started on (`master_updates`); another build is an update, and its entry lists the tasks that went in:
 *
 * - The new build's commit is a platform merge (`run.merged` with that `result.sha`; main changes only through the
 *   platform merge, so its merges are the repo's history in order): the tasks of the runs merged after the merge that
 *   produced the old build's commit, up to the one that produced the new one (`merges`). The old commit is no merge
 *   the master made: the merges into that repo since the old build was built (or first started) instead (`time`).
 *   The new commit is no platform merge (an install that does not build itself): no list (`none`).
 * - A merge run that resolved a conflict brings the tasks of the run whose merge conflicted (its merge task named in
 *   `run.merge_conflict`); merge tasks themselves are left out.
 * - Notable first: bugs, then by priority (0 first), then features and the rest.
 *
 * Each update gets one resolved inbox item of type `update` (nothing to answer; key `whats-new:<id>`) and an event
 * `master.updated`. The first recorded start is only the baseline: no list, no item.
 */
import type {
  ActivityEvent,
  JsonObject,
  MasterBuildRef,
  MasterUpdate,
  MasterUpdateSource,
  MasterUpdateTask,
  Task,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';

export const whatsNewKey = (id: string) => `whats-new:${id}`;
/** Tasks listed in the inbox item (the page lists all). */
const INBOX_TASKS = 40;

type Repos = Pick<Repositories, 'masterUpdates' | 'events' | 'runs' | 'tasks' | 'milestones' | 'projects' | 'inbox'>;

export interface WhatsNewDeps {
  repos: Repos;
  events?: Pick<EventBus, 'publish'> | undefined;
  /** Link base of the web UI for the inbox text (e.g. `https://vm.example.com`); relative links without it. */
  webUrl?: () => string | null;
}

/** Same commit: one is a prefix of the other (short and full shas), at least 7 hex digits. */
export function sameCommit(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return Math.min(x.length, y.length) >= 7 && (x.startsWith(y) || y.startsWith(x));
}

/** Same build: same version and commit (both null = the same build run from sources). */
export function sameBuild(a: MasterBuildRef, b: MasterBuildRef): boolean {
  if (a.version !== b.version) return false;
  if (!a.commit || !b.commit) return !a.commit && !b.commit;
  return sameCommit(a.commit, b.commit);
}

const TYPE_ORDER: Record<string, number> = {
  bug: 0,
  feature: 1,
  chore: 2,
  design: 3,
  research: 4,
  test: 5,
  request: 6,
};

/** Notable first: bugs, then by priority, then features and the rest; by key number last. */
export function notableFirst(a: MasterUpdateTask, b: MasterUpdateTask): number {
  const ta = TYPE_ORDER[a.type] ?? 9;
  const tb = TYPE_ORDER[b.type] ?? 9;
  if ((ta === 0) !== (tb === 0)) return ta === 0 ? -1 : 1;
  if (a.priority !== b.priority) return a.priority - b.priority;
  if (ta !== tb) return ta - tb;
  return keyNumber(a.key) - keyNumber(b.key) || a.key.localeCompare(b.key);
}

const keyNumber = (key: string) => Number(/(\d+)$/.exec(key)?.[1] ?? 0);

interface Merge {
  ts: string;
  project_id: string | null;
  run_id: string | null;
  repo: string;
  base: string;
  sha: string;
}

function landed(e: ActivityEvent): Merge | null {
  const d = e.data as { repo?: unknown; base?: unknown; result?: { status?: unknown; sha?: unknown } };
  const status = d.result?.status;
  if (status !== 'merged' && status !== 'fast_forward') return null;
  if (typeof d.result?.sha !== 'string' || !d.result.sha) return null;
  if (typeof d.repo !== 'string' || typeof d.base !== 'string') return null;
  return {
    ts: e.ts,
    project_id: e.project_id,
    run_id: e.run_id ?? null,
    repo: d.repo,
    base: d.base,
    sha: d.result.sha,
  };
}

export interface WhatsNewList {
  source: MasterUpdateSource;
  project: MasterUpdate['project'];
  repo: string | null;
  merges: number;
  tasks: MasterUpdateTask[];
}

export class WhatsNew {
  constructor(private readonly deps: WhatsNewDeps) {}

  list(limit = 50): MasterUpdate[] {
    return this.deps.repos.masterUpdates.list(limit).map(({ project_id, ...u }) => ({
      ...u,
      project: this.projectRef(project_id),
    }));
  }

  /**
   * Records the build the master starts on; returns the new entry when it is an update (or the first recorded
   * start), null when the master starts on the build it last ran. `since` = when the old build first started.
   */
  record(build: MasterBuildRef): MasterUpdate | null {
    const { repos } = this.deps;
    const last = repos.masterUpdates.latest();
    if (last && sameBuild(last.to, build)) return null;
    if (!last) {
      const { project_id: _p, ...first } = repos.masterUpdates.create({
        from: null,
        to: build,
        source: 'none',
        project: null,
        repo: null,
        merges: 0,
        tasks: [],
      });
      return first;
    }
    const list = this.between(last.to, build, last.at);
    const { project_id: _p, ...entry } = repos.masterUpdates.create({ from: last.to, to: build, ...list });
    const item = this.announce(entry);
    return { ...entry, inbox_id: item };
  }

  /** The tasks merged between two builds (`since` = the lower time bound when the old commit is no merge). */
  between(from: MasterBuildRef, to: MasterBuildRef, since: string): WhatsNewList {
    const none: WhatsNewList = { source: 'none', project: null, repo: null, merges: 0, tasks: [] };
    if (!to.commit) return none;
    const all = this.deps.repos.events
      .list({ type: 'run.merged', order: 'asc' })
      .map(landed)
      .filter((m): m is Merge => m !== null);
    const target = all.findLast((m) => sameCommit(m.sha, to.commit));
    if (!target) return none;
    const line = all.filter(
      (m) => m.project_id === target.project_id && m.repo === target.repo && m.base === target.base,
    );
    const end = line.lastIndexOf(target);
    const start = from.commit ? line.findLastIndex((m, i) => i <= end && sameCommit(m.sha, from.commit)) : -1;
    let source: MasterUpdateSource;
    let merges: Merge[];
    if (start >= 0) {
      source = 'merges';
      merges = line.slice(start + 1, end + 1);
    } else {
      source = 'time';
      const after = from.built_at ?? since;
      merges = line.slice(0, end + 1).filter((m) => m.ts > after);
    }
    return {
      source,
      project: this.projectRef(target.project_id),
      repo: target.repo,
      merges: merges.length,
      tasks: this.tasksOf(merges, target.project_id),
    };
  }

  private tasksOf(merges: readonly Merge[], projectId: string | null): MasterUpdateTask[] {
    const { repos } = this.deps;
    // Merge tasks → the runs whose merge conflicted into them (resolved by the merge run).
    const conflicted = new Map<string, string[]>();
    for (const e of repos.events.list({
      type: 'run.merge_conflict',
      ...(projectId ? { project_id: projectId } : {}),
    })) {
      const key = (e.data as { task?: unknown }).task;
      if (typeof key !== 'string' || !e.run_id) continue;
      conflicted.set(key, [...(conflicted.get(key) ?? []), e.run_id]);
    }
    const seen = new Set<string>();
    const out: MasterUpdateTask[] = [];
    const milestones = new Map<string, MasterUpdateTask['milestone']>();
    const add = (task: Task | undefined, depth: number) => {
      if (!task || seen.has(task.id)) return;
      seen.add(task.id);
      if (task.type === 'merge') {
        // The work the merge brought in, one level deep.
        if (depth > 0) return;
        for (const runId of conflicted.get(task.key) ?? []) {
          for (const id of repos.runs.get(runId)?.task_ids ?? []) add(repos.tasks.get(id), depth + 1);
        }
        return;
      }
      let milestone: MasterUpdateTask['milestone'] = null;
      if (task.milestone_id) {
        if (!milestones.has(task.milestone_id)) {
          const m = repos.milestones.get(task.milestone_id);
          milestones.set(task.milestone_id, m ? { id: m.id, key: m.key, title: m.title } : null);
        }
        milestone = milestones.get(task.milestone_id) ?? null;
      }
      out.push({
        id: task.id,
        key: task.key,
        title: task.title,
        type: task.type,
        priority: task.priority,
        status: task.status,
        milestone,
      });
    };
    for (const m of merges) {
      if (!m.run_id) continue;
      for (const id of repos.runs.get(m.run_id)?.task_ids ?? []) add(repos.tasks.get(id), 0);
    }
    return out.sort(notableFirst);
  }

  private projectRef(id: string | null): MasterUpdate['project'] {
    if (!id) return null;
    const p = this.deps.repos.projects.get(id);
    return p ? { id: p.id, slug: p.slug, name: p.name } : null;
  }

  /** The update's inbox item (resolved: nothing to answer) and event; returns the item id. */
  private announce(entry: MasterUpdate): string {
    const { repos } = this.deps;
    const text = whatsNewText(entry, this.deps.webUrl?.() ?? null);
    const created = repos.inbox.create({
      project_id: null,
      type: 'update',
      title: text.title,
      context: text.context,
      urgency: 'low',
      dedup_key: whatsNewKey(entry.id),
      created_by: 'system',
    });
    const item = repos.inbox.update(created.id, { status: 'resolved' }) ?? created;
    repos.masterUpdates.setInbox(entry.id, item.id);
    this.deps.events?.publish({
      type: 'master.updated',
      actor: 'system',
      summary: text.title,
      data: {
        update_id: entry.id,
        from: entry.from,
        to: entry.to,
        source: entry.source,
        merges: entry.merges,
        tasks: entry.tasks.map((t) => t.key),
        inbox_id: item.id,
      } as unknown as JsonObject,
    });
    return item.id;
  }
}

/** `0.4.0 (5ff28402)`. */
export function buildText(b: MasterBuildRef): string {
  return b.commit ? `${b.version} (${b.commit.slice(0, 8)})` : b.version;
}

const TYPE_LABEL: Record<string, string> = { bug: 'fix', feature: 'feature' };

/** Title and markdown of the inbox item: tasks grouped by milestone, notable first. */
export function whatsNewText(entry: MasterUpdate, webUrl: string | null): { title: string; context: string } {
  const n = entry.tasks.length;
  const fixes = entry.tasks.filter((t) => t.type === 'bug').length;
  const counts =
    entry.source === 'none'
      ? ''
      : `: ${n === 1 ? '1 task' : `${n} tasks`}${fixes ? ` (${fixes === 1 ? '1 fix' : `${fixes} fixes`})` : ''}`;
  const title = `What's new: master updated to ${buildText(entry.to)}${counts}`.slice(0, 200);
  const base = (webUrl ?? '').replace(/\/+$/, '');
  const lines = [
    `Master updated from ${entry.from ? buildText(entry.from) : 'an unknown build'} to ${buildText(entry.to)}.`,
  ];
  if (entry.source === 'none') {
    lines.push('', 'Its commit is no merge VibeMachine made, so there is no task list.');
  } else {
    const where = entry.project
      ? `${entry.project.name} · ${entry.repo ?? ''}`.replace(/ · $/, '')
      : (entry.repo ?? '');
    lines.push(
      '',
      `${entry.merges === 1 ? '1 merge' : `${entry.merges} merges`} into ${where}` +
        (entry.source === 'time'
          ? ' since the previous build (by time: its commit is no merge VibeMachine made)'
          : '') +
        '.',
    );
    const shown = entry.tasks.slice(0, INBOX_TASKS);
    const groups = new Map<string, MasterUpdateTask[]>();
    for (const t of shown) {
      const g = t.milestone ? `${t.milestone.key} · ${t.milestone.title}` : 'No milestone';
      groups.set(g, [...(groups.get(g) ?? []), t]);
    }
    for (const [g, tasks] of groups) {
      lines.push('', `**${g}**`);
      for (const t of tasks) {
        const label = TYPE_LABEL[t.type] ?? t.type;
        const link = entry.project ? `${base}/projects/${entry.project.slug}/board?task=${t.key}` : null;
        lines.push(`- ${link ? `[${t.key}](${link})` : t.key} ${label}: ${t.title}`);
      }
    }
    if (entry.tasks.length > shown.length) lines.push('', `…and ${entry.tasks.length - shown.length} more.`);
    if (n === 0) lines.push('', 'No tasks in these merges.');
  }
  lines.push('', `All updates: ${base}/settings?section=updates`);
  return { title, context: lines.join('\n').slice(0, 65_536) };
}
