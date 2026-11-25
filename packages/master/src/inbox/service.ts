/**
 * Inbox (SPEC §4.5, API.md "Inbox, activity"): questions, proposals, approvals and runtime items that need the
 * owner. Blocking items block their linked tasks until answered; a non-blocking question with a default records the
 * default as an assumption on its tasks, and the answer later confirms it (auto-resolve) or creates a follow-up task.
 * Answering an owner-review approval completes or rejects its verified task.
 */
import type { InboxAnswerRequest, InboxCreate, InboxItem, InboxListQuery, InboxType } from '@vibem/shared';
import { projectRestriction } from '../auth/authorize.js';
import type { Grant } from '../auth/tokens.js';
import type { MasterDatabase, Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import type { TaskActor, TaskService } from '../tasks/index.js';

export interface InboxServiceOptions {
  db: Pick<MasterDatabase, 'transaction'> & { repos: Pick<Repositories, 'inbox' | 'tasks' | 'projects'> };
  tasks: TaskService;
  events?: EventBus;
  now?: () => number;
}

/** Item types each caller may create; `limit`/`node` items come from the runtime only. */
const CREATABLE: Record<'owner' | 'controller' | 'run', readonly InboxType[]> = {
  owner: ['question', 'decision', 'approval', 'blocked', 'owner_task', 'proposal'],
  controller: ['question', 'decision', 'approval', 'blocked', 'owner_task', 'proposal'],
  run: ['question', 'decision', 'approval', 'proposal', 'blocked'],
};

const TEXT_MAX = 65_536;

export class InboxService {
  private readonly now: () => number;

  constructor(private readonly opts: InboxServiceOptions) {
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

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  private publish(type: string, item: InboxItem, actor: string, summary: string, data?: object): void {
    this.opts.events?.publish({
      type,
      project_id: item.project_id,
      actor,
      summary,
      ...(item.run_id ? { run_id: item.run_id } : {}),
      data: (data ?? item) as never,
    });
  }

  /** Loads an item the caller may see (runs: only their own items). */
  load(id: string, grant: Grant | null): InboxItem {
    const item = this.repos.inbox.get(id);
    if (!item || (grant?.kind === 'run' && item.run_id !== grant.run)) throw HttpError.notFound('inbox item not found');
    return item;
  }

  list(
    query: Pick<InboxListQuery, 'project' | 'status' | 'type' | 'urgency'> & { mine?: boolean | undefined },
    grant: Grant | null,
    actor: string,
  ): InboxItem[] {
    let projectId: string | null | undefined;
    if (query.project === 'global') projectId = null;
    else if (query.project) {
      const p = this.repos.projects.resolve(query.project);
      if (!p) throw HttpError.notFound('project not found');
      projectId = p.id;
    }
    const own = grant ? projectRestriction(grant) : null;
    if (own !== null) projectId = own;
    let items = this.repos.inbox.list({
      ...(projectId !== undefined ? { project_id: projectId } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.type ? { type: query.type } : {}),
      ...(query.urgency ? { urgency: query.urgency } : {}),
    });
    if (grant?.kind === 'run') items = items.filter((i) => i.run_id === grant.run);
    if (query.mine) items = items.filter((i) => i.created_by === actor);
    return items;
  }

  create(input: InboxCreate, grant: Grant | null, who: TaskActor): InboxItem {
    const kind = who.kind;
    if (!CREATABLE[kind].includes(input.type)) {
      throw new HttpError(403, 'forbidden', `${kind} tokens cannot create ${input.type} items`, { type: input.type });
    }
    const own = grant ? projectRestriction(grant) : null;
    const projectId = own ?? input.project_id ?? null;
    if (input.project_id && own !== null && input.project_id !== own) {
      throw new HttpError(403, 'forbidden', 'this token is confined to another project');
    }
    if (projectId && !this.repos.projects.get(projectId)) throw HttpError.notFound('project not found');
    const tasks = (input.task_ids ?? []).map((ref) => {
      const t = this.repos.tasks.resolve(ref);
      if (!t || t.project_id !== projectId) {
        throw new HttpError(400, 'validation_failed', `task ${ref.slice(0, 64)} is not a task of this item's project`);
      }
      return t;
    });
    const options = input.options ?? [];
    if (new Set(options.map((o) => o.key)).size !== options.length) {
      throw new HttpError(400, 'validation_failed', 'option keys must be unique');
    }
    const blocking = input.blocking ?? input.type === 'blocked';

    return this.atomic(() => {
      const item = this.repos.inbox.create({
        project_id: projectId,
        type: input.type,
        title: input.title,
        context: input.context ?? '',
        options,
        default_option: input.default ?? null,
        urgency: input.urgency ?? 'normal',
        blocking,
        task_ids: [...new Set(tasks.map((t) => t.id))],
        run_id: who.kind === 'run' ? who.runId : null,
        gate: input.gate ?? null,
        created_by: who.actor,
      });
      this.publish('inbox.created', item, who.actor, item.title);
      // Blocking items block their tasks (with this item as the reason, no second `blocked` item).
      const system: TaskActor = { kind: 'controller', actor: who.actor };
      for (const t of tasks) {
        const current = this.repos.tasks.get(t.id) ?? t;
        if (blocking && current.status !== 'blocked' && this.opts.tasks.canAct(current, 'block', system)) {
          this.opts.tasks.act(current, 'block', system, `blocked by inbox item: ${item.title}`, { blockedBy: item });
        } else if (!blocking && item.type === 'question' && item.default_option) {
          const label = options.find((o) => o.key === item.default_option)?.label ?? item.default_option;
          this.opts.tasks.addAssumption(
            current,
            `Assumed "${label}" for: ${item.title} (inbox ${item.id}; open until answered)`.slice(0, TEXT_MAX),
            system,
          );
        }
      }
      return this.repos.inbox.get(item.id) ?? item;
    });
  }

  answer(item: InboxItem, input: InboxAnswerRequest, who: TaskActor): InboxItem {
    if (item.status !== 'open') {
      throw new HttpError(409, 'invalid_transition', `cannot answer an item that is ${item.status}`, {
        from: item.status,
      });
    }
    if (input.option !== undefined && !item.options.some((o) => o.key === input.option)) {
      throw new HttpError(400, 'validation_failed', `unknown option ${input.option.slice(0, 64)}`, {
        options: item.options.map((o) => o.key),
      });
    }
    const text = input.text?.trim() ? input.text : null;
    return this.atomic(() => {
      const answer = { option: input.option ?? null, text, by: who.actor, at: this.iso() };
      let updated = this.repos.inbox.update(item.id, { status: 'answered', answer }) ?? item;
      const shown = [answer.option, answer.text].filter(Boolean).join(': ');
      this.publish('inbox.answered', updated, who.actor, `${item.title} → ${shown.slice(0, 200)}`);
      const system: TaskActor = { kind: 'controller', actor: who.actor };
      const linked = item.task_ids.map((id) => this.repos.tasks.get(id)).filter((t) => t !== undefined);

      if (item.type === 'approval' && item.gate === null) {
        // Owner review of a verified task (task verify flow): approve → done, anything else → back to ready.
        for (const t of linked.filter((x) => x.status === 'verified')) {
          const approve = answer.option === 'approve' || (answer.option === null && item.default_option === 'approve');
          this.opts.tasks.act(t, approve ? 'done' : 'reject', system, text ?? undefined);
        }
        updated = this.resolveSilently(updated, who.actor, 'approval decided');
      } else if (item.blocking || item.type === 'blocked') {
        for (const t of linked.filter((x) => x.status === 'blocked')) {
          if (!this.otherBlockers(t.id, item.id)) this.opts.tasks.act(t, 'reopen', system, `answered: ${shown}`);
        }
      } else if (item.type === 'question' && item.default_option) {
        if (answer.option === item.default_option && !text) {
          // The answer confirms the assumption the agent made: nothing left to do.
          updated = this.resolveSilently(updated, who.actor, 'answer confirms the default');
        } else if (item.project_id) {
          const label = item.options.find((o) => o.key === answer.option)?.label ?? answer.option ?? '';
          this.opts.tasks.create(
            item.project_id,
            {
              title: `Revisit assumption: ${item.title}`.slice(0, 200),
              description: [
                `The owner answered inbox item ${item.id} differently from the assumed default "${item.default_option}".`,
                '',
                `Answer: ${[label, text].filter(Boolean).join(' — ')}`,
                linked.length ? `Affected tasks: ${linked.map((t) => t.key).join(', ')}` : '',
              ]
                .filter((l) => l !== '')
                .join('\n')
                .slice(0, TEXT_MAX),
              type: 'chore',
              priority: 1,
              labels: ['assumption'],
            },
            system,
          );
        }
      }
      return this.repos.inbox.get(item.id) ?? updated;
    });
  }

  /** Resolves an item without (further) answer; tasks it alone blocked go back to `ready`. */
  resolve(item: InboxItem, who: TaskActor): InboxItem {
    if (item.status === 'resolved' || item.status === 'expired') {
      throw new HttpError(409, 'invalid_transition', `cannot resolve an item that is ${item.status}`, {
        from: item.status,
      });
    }
    return this.atomic(() => {
      const updated = this.resolveSilently(item, who.actor, 'resolved');
      if (item.blocking || item.type === 'blocked') {
        const system: TaskActor = { kind: 'controller', actor: who.actor };
        for (const id of item.task_ids) {
          const t = this.repos.tasks.get(id);
          if (t?.status === 'blocked' && !this.otherBlockers(t.id, item.id)) {
            this.opts.tasks.act(t, 'reopen', system, `inbox item resolved: ${item.title}`);
          }
        }
      }
      return this.repos.inbox.get(item.id) ?? updated;
    });
  }

  /** Appends a message to the item's thread. */
  message(item: InboxItem, text: string, actor: string): InboxItem {
    if (!text.trim()) throw new HttpError(400, 'validation_failed', 'text is required');
    return this.atomic(() => {
      const msg = { by: actor, text, at: this.iso() };
      const updated = this.repos.inbox.update(item.id, { thread: [...item.thread, msg] }) ?? item;
      this.publish('inbox.message', updated, actor, `${item.title}: ${text.slice(0, 200)}`, {
        id: item.id,
        message: msg,
      });
      return updated;
    });
  }

  /**
   * "Discuss": records the request in the thread and announces `inbox.discuss`; the project controller (M5) picks it
   * up with the item in context.
   */
  discuss(item: InboxItem, actor: string): void {
    this.atomic(() => {
      const msg = { by: actor, text: 'Discussion requested with the project controller.', at: this.iso() };
      const updated = this.repos.inbox.update(item.id, { thread: [...item.thread, msg] }) ?? item;
      this.publish('inbox.discuss', updated, actor, `discuss: ${item.title}`, { id: item.id });
    });
  }

  private resolveSilently(item: InboxItem, actor: string, why: string): InboxItem {
    const updated = this.repos.inbox.update(item.id, { status: 'resolved' }) ?? item;
    this.publish('inbox.resolved', updated, actor, `${item.title} (${why})`);
    return updated;
  }

  /** Whether another open blocking item (or `blocked` item) still holds the task. */
  private otherBlockers(taskId: string, exceptId: string): boolean {
    return this.repos.inbox
      .list({ status: 'open' })
      .some((i) => i.id !== exceptId && i.task_ids.includes(taskId) && (i.blocking || i.type === 'blocked'));
  }
}
