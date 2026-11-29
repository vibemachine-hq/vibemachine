/**
 * Runbooks (SPEC §17.34, task 456): repeatable procedures of a project. The owner or the project's controller saves one
 * (also from a chat: the agent runs `vibem runbook add`); running it opens a chat session whose first message is the
 * runbook prompt with its inputs filled in (`runbookMessage`). The runbook remembers its newest run; when that run
 * ends, its summary memory carries the tags `runbook` and `runbook:<name>` (RunSummaries.extraTags) and
 * `runbook.finished` is published. Scheduled runs with ask-first come with task 457.
 */
import {
  runbookMessage,
  runbookTag,
  undeclaredPlaceholders,
  type Project,
  type Run,
  type Runbook,
  type RunbookCreate,
  type RunbookPatch,
  type RunbookRunRequest,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { checkVersion, HttpError } from '../errors.js';
import type { EventBus } from '../events/bus.js';

export interface RunbookServiceDeps {
  repos: Pick<Repositories, 'runbooks' | 'projects' | 'runs'>;
  /** Opens the chat session of a run (RunService.startChat). */
  startChat?: (project: Project, body: { text: string; node?: string }, actor: string) => Promise<Run>;
  events?: EventBus;
  now?: () => number;
}

export class RunbookService {
  private readonly now: () => number;

  constructor(private readonly deps: RunbookServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  private get repos() {
    return this.deps.repos;
  }

  private project(ref: string): Project {
    const p = this.repos.projects.resolve(ref);
    if (!p) throw HttpError.notFound(`project ${ref} not found`);
    return p;
  }

  list(projectRef: string): Runbook[] {
    return this.repos.runbooks.list(this.project(projectRef).id);
  }

  get(id: string): Runbook {
    const rb = this.repos.runbooks.get(id);
    if (!rb) throw HttpError.notFound('runbook not found');
    return rb;
  }

  create(projectRef: string, body: RunbookCreate, actor: string): Runbook {
    const project = this.project(projectRef);
    if (this.repos.runbooks.getByName(project.id, body.name)) {
      throw HttpError.conflict(`the project already has a runbook named ${body.name}`, { reason: 'exists' });
    }
    checkPlaceholders(body.prompt, body.inputs ?? []);
    const rb = this.repos.runbooks.create({
      project_id: project.id,
      name: body.name,
      prompt: body.prompt,
      ...(body.inputs ? { inputs: body.inputs } : {}),
      requires: { tools: body.requires?.tools ?? [], devices: body.requires?.devices ?? [] },
      ...(body.expected_result !== undefined ? { expected_result: body.expected_result } : {}),
      ...(body.policy ? { policy: body.policy } : {}),
      created_by: actor,
    });
    this.publish('runbook.created', rb, actor, `runbook ${rb.name} saved`);
    return rb;
  }

  patch(id: string, body: RunbookPatch, ifMatch: number[] | undefined, actor: string): Runbook {
    const current = this.get(id);
    checkVersion(current, ifMatch);
    if (body.name !== undefined && body.name !== current.name) {
      const other = this.repos.runbooks.getByName(current.project_id, body.name);
      if (other) throw HttpError.conflict(`the project already has a runbook named ${body.name}`, { reason: 'exists' });
    }
    if (body.prompt !== undefined || body.inputs !== undefined) {
      checkPlaceholders(body.prompt ?? current.prompt, body.inputs ?? current.inputs);
    }
    const updated =
      this.repos.runbooks.update(id, {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.prompt !== undefined ? { prompt: body.prompt } : {}),
        ...(body.inputs !== undefined ? { inputs: body.inputs } : {}),
        ...(body.requires !== undefined
          ? { requires: { tools: body.requires.tools ?? [], devices: body.requires.devices ?? [] } }
          : {}),
        ...(body.expected_result !== undefined ? { expected_result: body.expected_result } : {}),
        ...(body.policy !== undefined ? { policy: body.policy } : {}),
      }) ?? current;
    this.publish('runbook.updated', updated, actor, `runbook ${updated.name} changed`);
    if (updated.name !== current.name) {
      // Old names resolve through this event for a while (task VM-103, DECISIONS 2026-11-29); schedules use the id.
      this.publish('runbook.renamed', updated, actor, `runbook renamed ${current.name} → ${updated.name}`, {
        runbook_id: updated.id,
        from: current.name,
        name: updated.name,
      });
    }
    return updated;
  }

  delete(id: string, actor: string): { ok: true } {
    const rb = this.get(id);
    this.repos.runbooks.delete(id);
    this.publish('runbook.deleted', rb, actor, `runbook ${rb.name} removed`);
    return { ok: true };
  }

  /** Runs it now: a chat session with the runbook prompt (400 for missing or unknown inputs). */
  async run(id: string, body: RunbookRunRequest, actor: string): Promise<Run> {
    const rb = this.get(id);
    if (!this.deps.startChat) throw new HttpError(503, 'unavailable', 'runs are not available on this master');
    const project = this.repos.projects.get(rb.project_id);
    if (!project) throw HttpError.notFound('the project no longer exists');
    let text: string;
    try {
      text = runbookMessage(rb, body.inputs ?? {});
    } catch (err) {
      throw new HttpError(400, 'validation_failed', (err as Error).message, [
        { path: 'body.inputs', message: (err as Error).message },
      ]);
    }
    const run = await this.deps.startChat(project, { text, ...(body.node ? { node: body.node } : {}) }, actor);
    const updated = this.repos.runbooks.update(rb.id, { last_run_id: run.id, last_run_at: null }) ?? rb;
    this.publish('runbook.started', updated, actor, `runbook ${rb.name} started (chat ${run.id.slice(-6)})`, {
      run_id: run.id,
    });
    return run;
  }

  /** Summary tags of a runbook's run (RunSummaries.extraTags). */
  tagsFor(run: Pick<Run, 'id'>): string[] {
    const rb = this.repos.runbooks.byRun(run.id);
    return rb ? ['runbook', runbookTagOf(rb)] : [];
  }

  /** `run.ended` of a runbook's newest run: records the end and publishes `runbook.finished`. */
  onRunEnded(run: Pick<Run, 'id' | 'status' | 'reason'>): void {
    const rb = this.repos.runbooks.byRun(run.id);
    if (!rb) return;
    const updated = this.repos.runbooks.update(rb.id, { last_run_at: new Date(this.now()).toISOString() }) ?? rb;
    this.publish(
      'runbook.finished',
      updated,
      'system',
      `runbook ${rb.name}: ${run.status}${run.reason ? ` (${run.reason})` : ''}`,
      { run_id: run.id, status: run.status },
    );
  }

  private publish(type: string, rb: Runbook, actor: string, summary: string, extra: Record<string, unknown> = {}) {
    this.deps.events?.publish({
      type,
      actor,
      project_id: rb.project_id,
      summary,
      data: { runbook: { id: rb.id, name: rb.name }, ...extra } as never,
    });
  }
}

/** 400 for a `{{name}}` placeholder that is no declared input: it would reach the agent literally (task 460). */
function checkPlaceholders(prompt: string, inputs: readonly { name: string }[]): void {
  const extra = undeclaredPlaceholders(prompt, inputs);
  if (!extra.length) return;
  const message = `the steps use ${extra.map((n) => `{{${n}}}`).join(', ')} but the runbook has no such input`;
  throw new HttpError(400, 'validation_failed', message, [
    { path: 'body.inputs', message: `declare ${extra.join(', ')} as input${extra.length > 1 ? 's' : ''}` },
  ]);
}

const runbookTagOf = (rb: Pick<Runbook, 'name'>) => runbookTag(rb.name);
