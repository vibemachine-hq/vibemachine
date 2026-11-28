/**
 * Provisioning sessions (SPEC §17.36, task 509): the master side of "inspect → plan → approve → execute → join". A
 * session opens the probe for its commands (the probe session id is the provisioning session id), keeps the agent's
 * plan, the owner's approvals and every step's progress, and runs the agent's root commands through the probe behind
 * the safety guard (`provision-guard.ts`):
 * - before the owner approved the plan only inspection runs;
 * - after it, a changing command names an approved step, and a command carrying a danger (network/disk/kernel) runs
 *   only in a step the owner approved for that danger (a step's dangers are declared in the plan; each dangerous step
 *   needs its own approval, the plan approval covers the rest).
 * The agent is the session's run (`run_id`, task 510); everyone else with a run token sees no session.
 */
import {
  PROVISION_ENDED,
  ProvisionStepInput,
  type Probe,
  type ProbeCommand,
  type ProbeExecResult,
  type ProvisionApprove,
  type ProvisionDanger,
  type EventEnvelope,
  type InboxItem,
  type ProvisionExec,
  type ProvisionFinish,
  type ProvisionJoinToken,
  type ProvisionPlan,
  type ProvisionPlanPropose,
  type ProvisionSession,
  type ProvisionSessionDetail,
  type ProvisionStatus,
  type ProvisionStep,
  type ProvisionStepUpdate,
} from '@vibem/shared';
import type { Grant } from '../auth/tokens.js';
import type { Repositories } from '../db/index.js';
import type { ProvisionSessionRecord } from '../db/repositories/system.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import type { InboxService } from '../inbox/service.js';
import { nodeServiceScript } from './provision-agent.js';
import { commandDangers, mutatesMachine } from './provision-guard.js';
import type { ProbeService } from './probes.js';

export interface ProvisionSessionServiceOptions {
  repos: Pick<Repositories, 'provisionSessions' | 'probes' | 'nodes' | 'inbox'>;
  probes: Pick<ProbeService, 'openSession' | 'closeSession' | 'exec' | 'get'>;
  events?: EventBus;
  now?: () => number;
  /** Owner approval items for proposed plans (task 510). */
  inbox?: Pick<InboxService, 'raiseConfirmation' | 'closeConfirmation'>;
  /** Starts the provisioning agent for a session (a chat in the internal project); returns its run id (task 510). */
  startAgent?: (session: ProvisionSession, probe: Probe, node?: string) => Promise<string>;
  /** Whether a run is still active (an agent that ended can be restarted). */
  agentRunning?: (runId: string) => boolean;
  /** Single-use node join tokens (task 510). */
  joinTokens?: {
    create(name: string): { id: string; secret: string; expires_at: string | null };
    caFingerprint(): string | null;
  };
  /** Image of the node service started on provisioned machines (task 510). */
  nodeImage?: string;
  /** Secrets kept out of transcripts and logs. */
  redact?: (secret: string) => void;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

/** A node name from a probe name: lower-case slug (the name a provisioned node joins with by default). */
export function nodeNameOf(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);
  return slug || 'node';
}

const ended = (s: { status: string }) => PROVISION_ENDED.includes(s.status as ProvisionStatus);

export class ProvisionSessionService {
  private readonly now: () => number;

  constructor(private readonly opts: ProvisionSessionServiceOptions) {
    this.now = opts.now ?? Date.now;
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  private probe(id: string): Probe | undefined {
    try {
      return this.opts.probes.get(id);
    } catch {
      return undefined;
    }
  }

  private shown(r: ProvisionSessionRecord): ProvisionSession {
    const probe = this.probe(r.probe_id);
    return {
      id: r.id,
      probe_id: r.probe_id,
      probe_name: probe?.name ?? '(removed probe)',
      probe_connected: probe?.status === 'connected',
      status: r.status as ProvisionStatus,
      run_id: r.run_id,
      plan: r.plan,
      rejection: r.rejection,
      node_id: r.node_id ?? this.joinedNode(r),
      node_name: r.node_name,
      inbox_id: r.inbox_id,
      report: r.report,
      error: r.error,
      created_by: r.created_by,
      created_at: r.created_at,
      updated_at: r.updated_at,
      ended_at: r.ended_at,
    };
  }

  private publish(type: string, r: ProvisionSessionRecord, actor: string, summary: string, data = {}): void {
    this.opts.events?.publish({
      type: `provision.${type}`,
      actor,
      summary,
      data: { provision_id: r.id, probe_id: r.probe_id, status: r.status, ...data },
    });
  }

  private record(id: string, grant?: Grant | null): ProvisionSessionRecord {
    const r = this.opts.repos.provisionSessions.get(id);
    // A run token only reaches the session it works on; others do not exist for it.
    if (!r || (grant?.kind === 'run' && r.run_id !== grant.run)) {
      throw HttpError.notFound('provisioning session not found');
    }
    if (grant && grant.kind !== 'owner' && grant.kind !== 'run')
      throw HttpError.notFound('provisioning session not found');
    return r;
  }

  private active(id: string, grant?: Grant | null): ProvisionSessionRecord {
    const r = this.record(id, grant);
    if (ended(r)) throw new HttpError(409, 'conflict', `the provisioning session is ${r.status}`, { reason: r.status });
    return r;
  }

  private update(r: ProvisionSessionRecord, patch: Parameters<Repositories['provisionSessions']['update']>[1]) {
    return this.opts.repos.provisionSessions.update(r.id, patch) ?? r;
  }

  /** Re-opens the probe sessions of the sessions still active (probe sessions live in memory; master restart). */
  restore(): void {
    for (const r of this.opts.repos.provisionSessions.list()) {
      if (ended(r)) continue;
      try {
        this.opts.probes.openSession(r.probe_id, r.id, 'system');
      } catch {
        this.update(r, { status: 'failed', error: 'the probe is gone', ended_at: this.iso() });
      }
    }
  }

  list(): ProvisionSession[] {
    return this.opts.repos.provisionSessions.list().map((r) => this.shown(r));
  }

  get(id: string, grant?: Grant | null): ProvisionSessionDetail {
    const r = this.record(id, grant);
    return { ...this.shown(r), inventory: this.probe(r.probe_id)?.inventory ?? null };
  }

  /** The node a session's join token created (by the name it joined with), once it exists. */
  private joinedNode(r: ProvisionSessionRecord): string | null {
    if (!r.node_name || !r.join_token_id) return null;
    return this.opts.repos.nodes.getByName(r.node_name)?.id ?? null;
  }

  /** Starts a session on a probe (one active session per probe) and opens the probe for its commands. */
  create(probeId: string, actor: string): ProvisionSession {
    const probe = this.probe(probeId);
    if (!probe) throw HttpError.notFound('probe not found');
    const busy = this.opts.repos.provisionSessions.list().find((s) => s.probe_id === probeId && !ended(s));
    if (busy) {
      throw new HttpError(409, 'conflict', `probe "${probe.name}" already has provisioning session ${busy.id}`, {
        reason: 'busy',
        provision_id: busy.id,
      });
    }
    const r = this.opts.repos.provisionSessions.create({ probe_id: probeId, created_by: actor });
    this.opts.probes.openSession(probeId, r.id, actor);
    this.publish('created', r, actor, `provisioning of "${probe.name}" started`);
    return this.shown(r);
  }

  /** The run that works on the session (task 510). */
  attachRun(id: string, runId: string): ProvisionSession {
    return this.shown(this.update(this.active(id), { run_id: runId }));
  }

  /** Whether this master can start provisioning agents. */
  get canStartAgent(): boolean {
    return this.opts.startAgent !== undefined;
  }

  /**
   * Starts the session's provisioning agent (task 510): a chat whose run is the session's agent. A failure (no
   * account, no node) is kept as the session's `error`; the owner retries with `POST /provisions/:id/agent`.
   */
  async startAgent(id: string, actor: string, node?: string, soft = false): Promise<ProvisionSession> {
    const r = this.active(id);
    if (!this.opts.startAgent) throw new HttpError(503, 'unavailable', 'this master cannot start agent sessions');
    if (r.run_id && this.opts.agentRunning?.(r.run_id)) {
      throw new HttpError(409, 'conflict', `the session's agent ${r.run_id} is still running`, {
        reason: 'agent_running',
      });
    }
    const probe = this.probe(r.probe_id);
    if (!probe) throw HttpError.notFound('probe not found');
    try {
      const runId = await this.opts.startAgent(this.shown(r), probe, node);
      const next = this.update(r, { run_id: runId, error: null });
      this.publish('agent', next, actor, `provisioning agent started (run ${runId})`, { run_id: runId });
      return this.shown(next);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      const next = this.update(r, { error: `the agent could not start: ${why}`.slice(0, 500) });
      this.opts.log?.('provisioning agent could not start', { provision_id: r.id, error: why });
      if (err instanceof HttpError && !soft) throw err;
      return this.shown(next);
    }
  }

  /** Closes the plan's approval item (answered elsewhere, superseded or the session ended). */
  private closeItem(r: ProvisionSessionRecord, actor: string): void {
    if (!r.inbox_id) return;
    const item = this.opts.repos.inbox.get(r.inbox_id);
    if (item && item.status !== 'resolved') this.opts.inbox?.closeConfirmation(item, actor);
  }

  /** The owner's answer to a plan's approval item: approve (the plan, not its dangerous steps) or reject. */
  onEvent(event: Pick<EventEnvelope, 'type' | 'data'>): void {
    if (event.type !== 'inbox.answered') return;
    const item = event.data as Partial<InboxItem>;
    if (!item.id || !item.answer) return;
    const r = this.opts.repos.provisionSessions.list().find((s) => s.inbox_id === item.id && !ended(s));
    if (!r || r.status !== 'awaiting_approval') return;
    try {
      if (item.answer.option === 'approve') this.approve(r.id, { steps: [] }, item.answer.by ?? 'owner');
      else if (item.answer.option === 'reject') {
        this.reject(r.id, item.answer.text?.trim() || 'rejected in the inbox', item.answer.by ?? 'owner');
      }
    } catch (err) {
      this.opts.log?.('provisioning approval from the inbox failed', {
        provision_id: r.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * A single-use node join token for the machine and the script that starts the node service (task 510). Only after
   * the plan is approved; the token goes to the redactor and only into the script.
   */
  joinToken(id: string, name: string | undefined, actor: string, grant?: Grant | null): ProvisionJoinToken {
    const r = this.active(id, grant);
    this.executing(r);
    if (!this.opts.joinTokens) throw new HttpError(503, 'unavailable', 'this master cannot issue node join tokens');
    const probe = this.probe(r.probe_id);
    const nodeName = name ?? nodeNameOf(probe?.name ?? probe?.hostname ?? 'node');
    const taken = this.opts.repos.nodes.getByName(nodeName);
    if (taken) {
      throw new HttpError(409, 'conflict', `a node named ${nodeName} exists already: pick another name`, {
        reason: 'name_taken',
      });
    }
    const token = this.opts.joinTokens.create(`provision ${r.id} ${nodeName}`);
    this.opts.redact?.(token.secret);
    const image = this.opts.nodeImage ?? 'vibemachine:dev';
    const ca = this.opts.joinTokens.caFingerprint();
    const next = this.update(r, { join_token_id: token.id, node_name: nodeName });
    this.publish('join_token', next, actor, `node join token for "${nodeName}" issued to the provisioning session`, {
      node_name: nodeName,
    });
    return {
      node_name: nodeName,
      expires_at: token.expires_at ?? this.iso(),
      ca_fingerprint: ca,
      image,
      script: nodeServiceScript({ image, token: token.secret, name: nodeName, caFingerprint: ca }),
    };
  }

  /** The agent proposes (or revises) the plan: the session waits for the owner; earlier approvals are dropped. */
  propose(id: string, body: ProvisionPlanPropose, actor: string, grant?: Grant | null): ProvisionSession {
    const r = this.active(id, grant);
    if (r.status !== 'inspecting' && r.status !== 'awaiting_approval') {
      throw new HttpError(409, 'conflict', `the plan cannot change while the session is ${r.status}`, {
        reason: r.status,
      });
    }
    const steps: ProvisionStep[] = body.steps.map((raw, i) => {
      const s = ProvisionStepInput.parse(raw);
      const danger = [...new Set(s.danger)];
      if (danger.includes('network') && !s.rollback) {
        throw new HttpError(400, 'bad_request', `step ${i + 1} ("${s.title}") changes network/SSH: give its rollback`);
      }
      return {
        id: `s${i + 1}`,
        title: s.title,
        why: s.why,
        changes: s.changes,
        danger,
        rollback: s.rollback,
        status: 'pending',
        approved_at: null,
        started_at: null,
        finished_at: null,
        note: null,
        commands: 0,
      };
    });
    const plan: ProvisionPlan = {
      summary: body.summary.trim(),
      steps,
      proposed_at: this.iso(),
      approved_at: null,
      approved_by: null,
    };
    this.closeItem(r, actor);
    const probeName = this.shown(r).probe_name;
    const dangerous = steps.filter((s) => s.danger.length > 0).length;
    // The owner approves from the inbox (and notifications); dangerous steps are approved one by one in the UI/CLI.
    const item = this.opts.inbox?.raiseConfirmation({
      projectId: null,
      title: `Approve the provisioning plan for "${probeName}"`,
      context: [
        plan.summary,
        '',
        ...steps.map(
          (s) =>
            `${s.id}. ${s.title}${s.danger.length ? ` [${s.danger.join(', ')} — needs its own approval]` : ''}\n   why: ${s.why}\n   changes: ${s.changes}`,
        ),
        '',
        dangerous
          ? `Approve here approves the plan without its ${dangerous} dangerous step(s); approve those on the session page or with \`vibem provision approve ${r.id} --step <id>\`. Reject with a note to have it revised.`
          : 'Approve to let the agent execute it; reject with a note to have it revised.',
      ].join('\n'),
      actor,
    });
    const next = this.update(r, { plan, status: 'awaiting_approval', inbox_id: item?.id ?? null });
    this.publish(
      'plan',
      next,
      actor,
      `provisioning plan for "${this.shown(next).probe_name}": ${steps.length} steps${dangerous ? `, ${dangerous} need their own approval` : ''}`,
      { steps: steps.length, dangerous },
    );
    return this.shown(next);
  }

  /**
   * The owner approves the plan (first call; the session starts executing) and, by id, dangerous steps — also later,
   * while it executes. Steps without danger are covered by the plan approval.
   */
  approve(id: string, body: ProvisionApprove, actor: string): ProvisionSession {
    const r = this.active(id);
    const plan = r.plan;
    if (!plan || (r.status !== 'awaiting_approval' && r.status !== 'executing' && r.status !== 'joining')) {
      throw new HttpError(409, 'conflict', 'there is no plan waiting for approval', { reason: r.status });
    }
    const at = this.iso();
    const listed = new Set(body.steps ?? []);
    for (const sid of listed) {
      const step = plan.steps.find((s) => s.id === sid);
      if (!step) throw new HttpError(400, 'bad_request', `the plan has no step ${sid}`);
      if (step.danger.length === 0) continue;
      if (step.status !== 'pending') throw new HttpError(409, 'conflict', `step ${sid} is ${step.status}`);
    }
    const first = !plan.approved_at;
    const steps = plan.steps.map((s) => {
      if (s.status !== 'pending') return s;
      if (s.danger.length === 0) return first ? { ...s, status: 'approved' as const } : s;
      return listed.has(s.id) ? { ...s, status: 'approved' as const, approved_at: at } : s;
    });
    if (first) this.closeItem(r, actor);
    const next = this.update(r, {
      plan: { ...plan, steps, approved_at: plan.approved_at ?? at, approved_by: plan.approved_by ?? actor },
      status: r.status === 'awaiting_approval' ? 'executing' : r.status,
      rejection: null,
    });
    const dangerous = [...listed].filter((sid) => plan.steps.find((s) => s.id === sid)?.danger.length);
    this.publish(
      'approved',
      next,
      actor,
      `${first ? 'provisioning plan approved' : 'provisioning steps approved'}${dangerous.length ? ` (dangerous steps: ${dangerous.join(', ')})` : ''}`,
      { steps: dangerous, plan: first },
    );
    return this.shown(next);
  }

  /** The owner rejects the proposed plan; the agent revises it from the note. */
  reject(id: string, note: string, actor: string): ProvisionSession {
    const r = this.active(id);
    if (r.status !== 'awaiting_approval') {
      throw new HttpError(409, 'conflict', 'there is no plan waiting for approval', { reason: r.status });
    }
    this.closeItem(r, actor);
    const next = this.update(r, { status: 'inspecting', rejection: note, inbox_id: null });
    this.publish('rejected', next, actor, `provisioning plan rejected: ${note.slice(0, 200)}`);
    return this.shown(next);
  }

  private executing(r: ProvisionSessionRecord): ProvisionPlan {
    if (!r.plan?.approved_at || (r.status !== 'executing' && r.status !== 'joining')) {
      throw new HttpError(409, 'conflict', 'the plan is not approved yet', { reason: 'not_approved' });
    }
    return r.plan;
  }

  private withStep(plan: ProvisionPlan, stepId: string, fn: (s: ProvisionStep) => ProvisionStep): ProvisionPlan {
    if (!plan.steps.some((s) => s.id === stepId)) throw HttpError.notFound(`the plan has no step ${stepId}`);
    return { ...plan, steps: plan.steps.map((s) => (s.id === stepId ? fn(s) : s)) };
  }

  /** The agent reports a step's progress. A step runs only once approved (dangerous ones: approved for them). */
  updateStep(
    id: string,
    stepId: string,
    body: ProvisionStepUpdate,
    actor: string,
    grant?: Grant | null,
  ): ProvisionSession {
    const r = this.active(id, grant);
    const plan = this.executing(r);
    const at = this.iso();
    const next = this.withStep(plan, stepId, (s) => {
      const allowed: Record<ProvisionStepUpdate['status'], readonly string[]> = {
        running: ['approved', 'running'],
        done: ['approved', 'running'],
        failed: ['approved', 'running'],
        skipped: ['pending', 'approved'],
      };
      if (!allowed[body.status].includes(s.status)) {
        throw new HttpError(
          409,
          'conflict',
          s.status === 'pending' && s.danger.length
            ? `step ${s.id} needs the owner's approval (${s.danger.join(', ')})`
            : `step ${s.id} is ${s.status}`,
          { reason: s.status },
        );
      }
      return {
        ...s,
        status: body.status,
        started_at: s.started_at ?? (body.status === 'running' || body.status === 'done' ? at : null),
        finished_at: body.status === 'running' ? null : at,
        note: body.note ?? s.note,
      };
    });
    const saved = this.update(r, { plan: next });
    const step = next.steps.find((s) => s.id === stepId)!;
    this.publish('step', saved, actor, `step ${step.id} "${step.title}": ${step.status}`, {
      step: step.id,
      step_status: step.status,
    });
    return this.shown(saved);
  }

  /** A root command through the probe, behind the safety guard (see the module comment). */
  async exec(id: string, body: ProvisionExec, actor: string, grant?: Grant | null): Promise<ProbeExecResult> {
    const r = this.active(id, grant);
    const command = body.command as ProbeCommand;
    const dangers = commandDangers(command);
    if (!body.step) {
      if (mutatesMachine(command)) {
        throw new HttpError(
          403,
          'forbidden',
          r.plan?.approved_at
            ? 'this command changes the machine: run it inside an approved step (`step`)'
            : 'this command changes the machine: only inspection runs before the owner approved the plan',
          { reason: 'needs_step', dangers },
        );
      }
    } else {
      const plan = this.executing(r);
      const step = plan.steps.find((s) => s.id === body.step);
      if (!step) throw HttpError.notFound(`the plan has no step ${body.step}`);
      if (step.status !== 'approved' && step.status !== 'running') {
        throw new HttpError(
          403,
          'forbidden',
          step.status === 'pending'
            ? `step ${step.id} needs the owner's approval (${step.danger.join(', ')})`
            : `step ${step.id} is ${step.status}`,
          { reason: 'step_not_approved' },
        );
      }
      const outside = dangers.filter((d: ProvisionDanger) => !step.danger.includes(d));
      if (outside.length) {
        throw new HttpError(
          403,
          'forbidden',
          `this command touches ${outside.join(', ')} — step ${step.id} is not approved for that; propose a step with that danger for the owner to approve`,
          { reason: 'danger', dangers: outside },
        );
      }
      const at = this.iso();
      this.update(r, {
        plan: this.withStep(plan, step.id, (s) => ({
          ...s,
          status: 'running',
          started_at: s.started_at ?? at,
          commands: s.commands + 1,
        })),
      });
    }
    return this.opts.probes.exec(r.probe_id, r.id, command, {
      timeout_s: body.timeout_s ?? 300,
      actor: body.step ? `${actor} [${r.id}/${body.step}]` : actor,
    });
  }

  /** The agent marks the machine joining, or ends the session (done/failed) with its report. */
  finish(id: string, body: ProvisionFinish, actor: string, grant?: Grant | null): ProvisionSession {
    const r = this.active(id, grant);
    if (body.status !== 'failed') this.executing(r);
    const at = this.iso();
    const final = body.status !== 'joining';
    const next = this.update(r, {
      status: body.status,
      ...(body.report !== undefined ? { report: body.report } : {}),
      ...(body.node_id || this.joinedNode(r) ? { node_id: body.node_id ?? this.joinedNode(r) } : {}),
      ...(body.status === 'failed' ? { error: body.report?.split('\n')[0]?.slice(0, 500) ?? 'failed' } : {}),
      ...(final ? { ended_at: at } : {}),
    });
    if (final) {
      this.closeItem(r, actor);
      this.opts.probes.closeSession(r.probe_id, r.id, actor);
    }
    this.publish(
      body.status === 'joining' ? 'joining' : 'finished',
      next,
      actor,
      body.status === 'joining'
        ? `"${this.shown(next).probe_name}" is joining as a node`
        : `provisioning of "${this.shown(next).probe_name}" ${body.status}`,
    );
    return this.shown(next);
  }

  /** The owner cancels; the probe stops accepting the session's commands. */
  cancel(id: string, actor: string): ProvisionSession {
    const r = this.active(id);
    this.closeItem(r, actor);
    const next = this.update(r, { status: 'cancelled', ended_at: this.iso() });
    this.opts.probes.closeSession(r.probe_id, r.id, actor);
    this.publish('finished', next, actor, `provisioning of "${this.shown(next).probe_name}" cancelled`);
    return this.shown(next);
  }
}
