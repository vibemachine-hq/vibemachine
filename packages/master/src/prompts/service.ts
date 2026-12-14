/**
 * Prompts (SPEC §4.11, §6.3): global and per-project, versioned with diff and author, revert as a new version, an
 * `agent_editable` flag that lets runs edit a project prompt. Every change is a `prompt.changed` event.
 */
import {
  HARNESS_PROMPTS,
  ruleModeOf,
  RULES_MAX_CHARS,
  type Prompt,
  type PromptDeleted,
  type PromptGetQuery,
  type PromptPut,
} from '@vibem/shared';
import type { MasterDatabase, Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import type { TaskActor } from '../tasks/index.js';
import { unifiedDiff } from './diff.js';
import { HARNESS_DEFAULTS, HARNESS_PREVIOUS, harnessHash } from './harness.js';

export interface PromptServiceOptions {
  db: Pick<MasterDatabase, 'transaction'> & { repos: Pick<Repositories, 'prompts'> };
  events?: EventBus;
}

export class PromptService {
  constructor(private readonly opts: PromptServiceOptions) {}

  private get repo() {
    return this.opts.db.repos.prompts;
  }

  private atomic<T>(fn: () => T): T {
    return this.opts.events
      ? this.opts.events.atomic(() => this.opts.db.transaction(fn))
      : this.opts.db.transaction(fn);
  }

  /**
   * Seeds the default harness prompts that do not exist yet and upgrades global ones still equal to an earlier
   * default (a new version by `system`; owner edits are never touched). No event.
   */
  seedHarness(previous: Record<string, readonly string[]> = HARNESS_PREVIOUS): string[] {
    const seeded: string[] = [];
    for (const name of HARNESS_PROMPTS) {
      const current = this.repo.getByName(null, name);
      if (
        current &&
        (current.body === HARNESS_DEFAULTS[name] || !(previous[name] ?? []).includes(harnessHash(current.body)))
      ) {
        continue;
      }
      this.repo.put({
        project_id: null,
        name,
        body: HARNESS_DEFAULTS[name],
        author: 'system',
        ...(current ? { diff: unifiedDiff(current.body, HARNESS_DEFAULTS[name]) } : { agent_editable: false }),
      });
      seeded.push(name);
    }
    return seeded;
  }

  /** Current prompts of a project (`null` = global), by name. */
  list(projectId: string | null): Prompt[] {
    return this.repo.list(projectId);
  }

  /**
   * The prompts a project runs with (task 303): its own plus the global ones it does not override, by name; each
   * keeps its `scope` (`project` or `global`) so a listing shows where it comes from.
   */
  effective(projectId: string): Prompt[] {
    const own = this.repo.list(projectId);
    const names = new Set(own.map((p) => p.name));
    return [...own, ...this.repo.list(null).filter((p) => !names.has(p.name))].sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  }

  /**
   * One prompt: the project's, else (with `fallback`) the global one of that name; `version` returns that version's
   * body, `history` adds every version (newest first).
   */
  get(projectId: string | null, name: string, query: PromptGetQuery = {}, fallback = false): Prompt {
    const prompt = this.find(projectId, name) ?? (fallback && projectId !== null ? this.find(null, name) : undefined);
    if (!prompt) throw HttpError.notFound(`prompt ${name} not found`);
    return this.view(prompt, query);
  }

  /**
   * Creates the prompt or appends a version (only when the body changes). Runs may only edit an existing,
   * agent-editable project prompt and never change the flag; owners and controllers may do everything.
   */
  put(projectId: string | null, name: string, input: PromptPut, who: TaskActor): Prompt {
    const current = this.find(projectId, name);
    if (who.kind === 'run') {
      if (!current || !current.agent_editable) {
        throw new HttpError(403, 'forbidden', `prompt ${name} is not agent-editable`, { name });
      }
      if (input.agent_editable !== undefined && input.agent_editable !== current.agent_editable) {
        throw new HttpError(403, 'forbidden', 'a run cannot change agent_editable', { field: 'agent_editable' });
      }
    }
    if (ruleModeOf(name) !== undefined && input.body.length > RULES_MAX_CHARS) {
      throw new HttpError(400, 'validation_failed', `rules are at most ${RULES_MAX_CHARS} characters`, {
        field: 'body',
      });
    }
    if (projectId === null && input.agent_editable) {
      throw new HttpError(
        400,
        'validation_failed',
        'global prompts are never agent-editable (runs edit project prompts)',
        {
          field: 'agent_editable',
        },
      );
    }
    return this.atomic(() => {
      if (current && current.body === input.body) {
        if (input.agent_editable === undefined || input.agent_editable === current.agent_editable) return current;
        const flagged = this.repo.setAgentEditable(current.id, input.agent_editable) ?? current;
        this.publish(flagged, who, `prompt ${name}: agent_editable ${String(input.agent_editable)}`, {});
        return flagged;
      }
      const saved = this.repo.put({
        project_id: projectId,
        name,
        body: input.body,
        author: who.actor,
        diff: current ? unifiedDiff(current.body, input.body, name) : '',
        ...(input.agent_editable !== undefined ? { agent_editable: input.agent_editable } : {}),
      });
      this.publish(saved, who, `prompt ${name} v${saved.version}${current ? '' : ' created'}`, {});
      return saved;
    });
  }

  /** Appends a version with the body of `version` (owner/controller). Reverting to the current body is a no-op. */
  revert(projectId: string | null, name: string, version: number, who: TaskActor): Prompt {
    const current = this.find(projectId, name);
    if (!current) throw HttpError.notFound(`prompt ${name} not found`);
    const target = this.repo.getVersion(current.id, version);
    if (!target) throw HttpError.notFound(`prompt ${name} has no version ${version}`);
    if (target.body === current.body) return current;
    return this.atomic(() => {
      const saved = this.repo.put({
        project_id: projectId,
        name,
        body: target.body,
        author: who.actor,
        diff: unifiedDiff(current.body, target.body, name),
      });
      this.publish(saved, who, `prompt ${name} reverted to v${version} (now v${saved.version})`, {
        reverted_from: version,
      });
      return saved;
    });
  }

  /**
   * Deletes a project prompt (task VM-151) so the project follows the global prompt of that name again. Its version
   * history is archived in the `prompt.changed` event (`deleted: true`, `prompt.versions`). Global prompts are not
   * deleted (the harness prompts are seeded again on start); runs never delete.
   */
  remove(projectId: string, name: string, who: TaskActor): PromptDeleted {
    if (who.kind === 'run') throw new HttpError(403, 'forbidden', 'a run cannot delete a prompt', { name });
    const current = this.find(projectId, name);
    if (!current) throw HttpError.notFound(`project prompt ${name} not found`);
    const archived: Prompt = { ...current, versions: this.repo.versions(current.id) };
    return this.atomic(() => {
      this.repo.delete(current.id);
      const effective = this.find(null, name) ?? null;
      this.publish(
        archived,
        who,
        `prompt ${name} deleted (was v${current.version}); ${effective ? `follows the global prompt v${effective.version}` : 'no global prompt of that name'}`,
        { deleted: true },
      );
      return { deleted: archived, effective };
    });
  }

  private find(projectId: string | null, name: string): Prompt | undefined {
    return this.repo.getByName(projectId, name);
  }

  private view(prompt: Prompt, query: PromptGetQuery): Prompt {
    let out: Prompt = prompt;
    if (query.version !== undefined && query.version !== prompt.version) {
      const v = this.repo.getVersion(prompt.id, Number(query.version));
      if (!v) throw HttpError.notFound(`prompt ${prompt.name} has no version ${String(query.version)}`);
      // A historic read reports that version's number and time, so the reader knows which version it got.
      out = { ...out, body: v.body, version: v.version, updated_at: v.created_at };
    }
    if (query.history) out = { ...out, versions: this.repo.versions(prompt.id) };
    return out;
  }

  private publish(
    prompt: Prompt,
    who: TaskActor,
    summary: string,
    extra: { reverted_from?: number; deleted?: boolean },
  ): void {
    this.opts.events?.publish({
      type: 'prompt.changed',
      ...(prompt.project_id ? { project_id: prompt.project_id } : {}),
      actor: who.actor,
      summary,
      ...(who.kind === 'run' ? { run_id: who.runId } : {}),
      data: { prompt, version: prompt.version, author: who.actor, ...extra } as never,
    });
  }
}
