/**
 * Gated actions (SPEC §5 gates, §6.5, task 53). An agent asks with `vibem approve-request <gate> "<what>"` (an
 * `approval` inbox item; the gate must be in the effective config `gates`) and waits for the owner's answer. Only the
 * owner answers approvals (task 306). When the owner approves and the project's effective config has a
 * `gate_hooks.<gate>` entry, a privileged master job (`gate_action`) POSTs the approval to the hook's webhook (signed
 * with the hook's vault secret); the result is written to the item's thread and the job log. Rejected approvals and
 * gates without a hook only end the agent's wait.
 */
import { createHmac } from 'node:crypto';
import {
  resolveConfig,
  type ConfigOverrides,
  type EventEnvelope,
  type InboxItem,
  type JsonObject,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { JobRunner, JobService } from '../jobs/index.js';
import { redirectRefusal } from '../redirect.js';
import type { SecretVault } from '../secrets/vault.js';

export const GATE_ACTION_JOB = 'gate_action';
const DEFAULT_TIMEOUT_S = 30;

type Repos = Pick<Repositories, 'inbox' | 'projects' | 'config' | 'tasks'>;

/** The project's effective `gate_hooks.<gate>` entry, or null. */
export function hookOf(repos: Repos, projectId: string, gate: string) {
  const project = repos.projects.get(projectId);
  if (!project) return null;
  const config = resolveConfig({
    global: (repos.config.get()?.data ?? {}) as ConfigOverrides,
    project: project.config_overrides as ConfigOverrides,
  }).config;
  const hook = config.gate_hooks[gate];
  return hook ? { project, hook } : null;
}

/** Queues the gate's hook job when the owner approves a gated action that has one. */
export class GateHooks {
  constructor(
    private readonly opts: {
      repos: Repos;
      jobs: Pick<JobService, 'enqueue'>;
      log?: (msg: string) => void;
      /** Thread note on an item (system); used when the requesting run ended before the answer (task 314). */
      note?: (item: InboxItem, text: string) => void;
    },
  ) {}

  onEvent(event: Pick<EventEnvelope, 'type' | 'data'>): void {
    const runId = event.type === 'run.ended' ? (event.data as { run?: { id?: unknown } }).run?.id : undefined;
    if (typeof runId === 'string' && this.opts.note) {
      // `approve-request` waits only while its run lives: say so on approvals still open when the run ended.
      const open = this.opts.repos.inbox
        .list({ status: 'open', type: 'approval' })
        .filter((i) => i.run_id === runId && i.gate !== null);
      for (const item of open) {
        const hook = item.project_id && item.gate ? hookOf(this.opts.repos, item.project_id, item.gate) : null;
        this.opts.note(
          item,
          `The requesting run ${runId} ended; no agent waits for this answer any more.` +
            (hook
              ? ` Approving still calls the ${item.gate} hook.`
              : ' Approve or reject only to record the decision.'),
        );
      }
      return;
    }
    if (event.type !== 'inbox.answered') return;
    const item = event.data as Partial<InboxItem>;
    if (item.type !== 'approval' || typeof item.gate !== 'string' || typeof item.project_id !== 'string') return;
    if (item.answer?.option !== 'approve' || item.answer.by !== 'owner' || typeof item.id !== 'string') return;
    if (!hookOf(this.opts.repos, item.project_id, item.gate)) return;
    this.opts.jobs.enqueue({
      kind: GATE_ACTION_JOB,
      scope: 'project',
      project_id: item.project_id,
      runs_on: 'master',
      params: { item_id: item.id },
      // One delivery per approval; a failed one is not retried by itself (the owner re-runs the job).
      key: `gate_action:${item.id}`,
      max_attempts: 1,
      created_by: 'owner',
    });
  }
}

export interface GateActionOptions {
  repos: Repos;
  vault?: Pick<SecretVault, 'reveal'>;
  /** Writes the outcome into the item's thread (InboxService.message). */
  note?: (item: InboxItem, text: string) => void;
  fetch?: typeof fetch;
  now?: () => number;
}

/** The `gate_action` job: POST the approval to the gate's webhook; non-2xx (a redirect too) or no answer fails the job. */
export function gateActionRunner(opts: GateActionOptions): JobRunner {
  const doFetch = opts.fetch ?? fetch;
  const note = (item: InboxItem, text: string) => {
    try {
      opts.note?.(item, text);
    } catch {
      // The thread note is informational; the job result and log carry the outcome.
    }
  };
  return async ({ job, params, log, signal }) => {
    const item = opts.repos.inbox.get(String(params.item_id));
    if (!item || item.type !== 'approval' || !item.gate || !item.project_id) throw new Error('approval item not found');
    if (item.answer?.option !== 'approve' || item.answer.by !== 'owner') throw new Error('the item is not approved');
    const found = hookOf(opts.repos, item.project_id, item.gate);
    if (!found) {
      log(`no gate_hooks.${item.gate} configured any more; nothing to do`);
      return { skipped: true };
    }
    const { project, hook } = found;
    const body = JSON.stringify({
      event: 'gate.approved',
      gate: item.gate,
      delivery: job.id,
      project: { id: project.id, slug: project.slug, name: project.name },
      item: { id: item.id, title: item.title, context: item.context, created_by: item.created_by },
      approval: { option: item.answer.option, text: item.answer.text, at: item.answer.at },
      run_id: item.run_id,
      tasks: item.task_ids.map((id) => opts.repos.tasks.get(id)?.key ?? id),
      sent_at: new Date((opts.now ?? Date.now)()).toISOString(),
    });
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'user-agent': 'VibeMachine-gate-hook',
      'x-vibemachine-gate': item.gate,
      'x-vibemachine-delivery': job.id,
    };
    if (hook.secret) {
      if (!opts.vault) throw new Error('the secrets vault is not available to sign the hook');
      const key = opts.vault.reveal(hook.secret);
      headers['x-vibemachine-signature'] = `sha256=${createHmac('sha256', key).update(body).digest('hex')}`;
    }
    const url = new URL(hook.webhook);
    log(`POST ${url.origin}${url.pathname} (gate ${item.gate}, item ${item.id})`);
    const timeout = AbortSignal.timeout((hook.timeout_seconds ?? DEFAULT_TIMEOUT_S) * 1000);
    let outcome: string;
    try {
      const res = await doFetch(url, {
        method: 'POST',
        headers,
        body,
        redirect: 'manual',
        signal: AbortSignal.any([signal, timeout]),
      });
      const refusal = await redirectRefusal(hook.webhook, res);
      const text = refusal ?? (await res.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 200);
      outcome = `HTTP ${res.status}${text ? `: ${text}` : ''}`;
      log(outcome);
      if (!res.ok) throw new Error(`gate hook ${item.gate} answered ${outcome}`);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      note(item, `Gate action ${item.gate} failed: ${why}`);
      throw err;
    }
    note(item, `Gate action ${item.gate} done: ${outcome}`);
    return { gate: item.gate, item_id: item.id, response: outcome } as JsonObject;
  };
}
