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
import { normalArch } from './node-image.js';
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
  type ProvisionExecResult,
  type ProvisionJoin,
  type ProvisionJoinResult,
  type ProvisionFinish,
  type ProvisionJoinToken,
  type ProvisionPlan,
  type ProvisionPlanPropose,
  type ProvisionAgentState,
  type ProvisionSession,
  type ProvisionSessionDetail,
  type ProvisionSmoke,
  type ProvisionSmokeCheck,
  type ProvisionStatus,
  type ProvisionStep,
  type ProvisionStepUpdate,
  type ProbeRemoved,
} from '@vibem/shared';
import type { Grant } from '../auth/tokens.js';
import type { Repositories } from '../db/index.js';
import type { ProvisionSessionRecord } from '../db/repositories/system.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import type { InboxService } from '../inbox/service.js';
import { nodeServiceScript, NODE_SERVICE_MARK, PROBE_REMOVE_SCRIPT, recipePrompt } from './provision-agent.js';
import { commandDangers, commandText, mutatesMachine } from './provision-guard.js';
import { commandsSection, EVIDENCE_MAX_CHARS, unverifiedNote, unverifiedRefs } from './provision-evidence.js';
import type { ProbeService } from './probes.js';

export interface ProvisionSessionServiceOptions {
  repos: Pick<Repositories, 'provisionSessions' | 'probes' | 'nodes' | 'inbox'>;
  probes: Pick<ProbeService, 'openSession' | 'closeSession' | 'exec' | 'get' | 'remove'> &
    Partial<Pick<ProbeService, 'connected'>>;
  events?: EventBus;
  now?: () => number;
  /** Owner approval items for proposed plans (task 510). */
  inbox?: Pick<InboxService, 'raiseConfirmation' | 'closeConfirmation'>;
  /** Starts the provisioning agent for a session (a chat in the internal project); returns its run id (task 510). */
  startAgent?: (session: ProvisionSession, probe: Probe, node?: string, force?: boolean) => Promise<string>;
  /** Whether a run is still active (an agent that ended can be restarted). */
  agentRunning?: (runId: string) => boolean;
  /** What the agent run is doing (task VM-185), or null when the run is unknown. */
  agentState?: (runId: string) => ProvisionSession['agent'];
  /**
   * A message into the agent's session (task VM-180): delivered to a running one, resuming an idle one. The owner's
   * approvals and rejections go to the agent this way, so it never sits idle waiting for an answer it already got.
   */
  messageAgent?: (runId: string, text: string) => Promise<void>;
  /** Single-use node join tokens (task 510). */
  joinTokens?: {
    create(name: string): { id: string; secret: string; expires_at: string | null };
    caFingerprint(): string | null;
  };
  /** Image of the node service started on provisioned machines (task 510). */
  nodeImage?: string;
  /**
   * Saves (or replaces) the node recipe — a runbook of the global controller's internal project — and returns its id
   * (task 511).
   */
  saveRecipe?: (input: { name: string; prompt: string; actor: string }) => Promise<string>;
  /** Secrets kept out of transcripts and logs. */
  redact?: (secret: string) => void;
  /** Known secrets replaced in text the master keeps (recipe scripts, task 511). */
  redactText?: (text: string) => string;
  log?: (msg: string, data?: Record<string, unknown>) => void;
  /**
   * Whether a node is connected now (task VM-294): the step that starts the node service is `done` only once the node
   * it starts connected. Absent = not checked.
   */
  nodeConnected?: (nodeId: string) => boolean;
}

/** A node name from a probe name: lower-case slug (the name a provisioned node joins with by default). */
/**
 * The provisioning agent's state from its run (task VM-185): queued/starting → `starting`; running → `waiting` once its
 * turn ended (it asked something or waits for the plan's approval), else `working`; `idle` (let go, a message wakes
 * it); any other status → `ended`. `activity` is read only for running runs.
 */
export function provisionAgentState(
  status: string,
  activity: () => { turn_ended?: boolean | undefined } | undefined,
): ProvisionAgentState {
  if (status === 'queued' || status === 'starting') return 'starting';
  if (status === 'running') return activity()?.turn_ended ? 'waiting' : 'working';
  if (status === 'idle') return 'idle';
  return 'ended';
}

export function nodeNameOf(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);
  return slug || 'node';
}

/** Scripts kept per step for the node recipe, and the size of each (task 511). */
const MAX_STEP_SCRIPTS = 40;
const MAX_SCRIPT_CHARS = 16_000;
/** Output tail kept as a reported step's note (VM-867). */
const NOTE_TAIL_CHARS = 600;
/** How often `join` looks whether the node connected (VM-867). */
const JOIN_POLL_MS = 250;

const RECIPE_TOKEN_HINT = ' — issue a new one with `vibem provision join-token <id>` and run its script';

/** A script as the recipe keeps it: the node service script only as its first line (it carries the join token). */
export function recipeScript(script: string): string {
  if (script.startsWith(NODE_SERVICE_MARK)) {
    // A recipe re-applied as written runs this line again (a comment): keep the hint once (task VM-216).
    const first = script.split('\n')[0]!.split(RECIPE_TOKEN_HINT)[0]!;
    return `${first}${RECIPE_TOKEN_HINT}`;
  }
  return script.length > MAX_SCRIPT_CHARS ? `${script.slice(0, MAX_SCRIPT_CHARS)}\n# … (cut)` : script;
}

const ended = (s: { status: string }) => PROVISION_ENDED.includes(s.status as ProvisionStatus);

/** The revision of a stored plan; one from before revisions counts as the first. */
const revisionOf = (plan: ProvisionPlan): number => plan.revision ?? 1;

export class ProvisionSessionService {
  private readonly now: () => number;
  /** The after-join work (smoke test, recipe, probe removal) of sessions that ended `done` (task 511). */
  private readonly followUps = new Map<string, Promise<void>>();
  /**
   * What the session's successful commands showed (command text + output, task VM-295), newest last, capped. In
   * memory: after a master restart a session has none, and its claims are not checked (no false alarms).
   */
  private readonly evidence = new Map<string, string>();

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
      probe_name: probe?.name ?? r.node_name ?? '(removed probe)',
      probe_connected: probe?.status === 'connected',
      status: r.status as ProvisionStatus,
      run_id: r.run_id,
      agent: r.run_id ? (this.opts.agentState?.(r.run_id) ?? null) : null,
      plan: r.plan && { ...r.plan, revision: revisionOf(r.plan) },
      rejection: r.rejection,
      node_id: r.node_id ?? this.joinedNode(r),
      node_name: r.node_name,
      inbox_id: r.inbox_id,
      report: r.report,
      error: r.error,
      smoke: r.smoke,
      recipe_runbook_id: r.recipe_runbook_id,
      probe_removed_at: r.probe_removed_at,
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
      // A run's own test machine session (task VM-535) shows in the run's activity instead of the owner's inbox.
      ...(r.test_machine_id && r.run_id ? { run_id: r.run_id } : {}),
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
    // An ended session (done, failed, cancelled, expired) needs no more evidence (VM-688: cancel and failures kept it).
    if (patch.status && ended({ status: patch.status })) this.evidence.delete(r.id);
    return this.opts.repos.provisionSessions.update(r.id, patch) ?? r;
  }

  /** Re-opens the probe sessions of the sessions still active (probe sessions live in memory; master restart). */
  restore(): void {
    for (const r of this.opts.repos.provisionSessions.list()) {
      if (r.smoke?.status === 'running') {
        this.update(r, {
          smoke: {
            ...r.smoke,
            status: 'failed',
            checks: [...r.smoke.checks, { name: 'smoke', ok: false, detail: 'interrupted by a master restart' }],
            finished_at: this.iso(),
          },
        });
      }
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

  /**
   * Starts a session on a probe (one active session per probe) and opens the probe for its commands. A run token only
   * reaches a probe in its own test machine (task VM-535; others do not exist for it): the session is then the run's,
   * without an agent.
   */
  create(probeId: string, actor: string, grant?: Grant | null): ProvisionSession {
    const probe = this.probe(probeId);
    if (!probe) throw HttpError.notFound('probe not found');
    if (grant?.kind === 'run' && probe.test_machine?.run_id !== grant.run) throw HttpError.notFound('probe not found');
    const busy = this.opts.repos.provisionSessions.list().find((s) => s.probe_id === probeId && !ended(s));
    if (busy) {
      throw new HttpError(409, 'conflict', `probe "${probe.name}" already has provisioning session ${busy.id}`, {
        reason: 'busy',
        provision_id: busy.id,
      });
    }
    const r = this.opts.repos.provisionSessions.create({
      probe_id: probeId,
      created_by: actor,
      ...(probe.test_machine
        ? {
            test_machine_id: probe.test_machine.id,
            ...(grant?.kind === 'run' ? { run_id: grant.run } : {}),
          }
        : {}),
    });
    // Its claims are checked against what its commands show (task VM-295).
    this.evidence.set(r.id, '');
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
  async startAgent(id: string, actor: string, node?: string, soft = false, force = false): Promise<ProvisionSession> {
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
      const runId = await this.opts.startAgent(this.shown(r), probe, node, force);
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

  /**
   * The session's agent ended while the session is still open (task VM-179: e.g. `git clone failed` at its start):
   * the reason becomes the session's `error`, so the page and the Add node dialog show it with a retry instead of
   * waiting for an agent that is gone.
   */
  private agentEnded(data: { run?: { id?: string; status?: string }; reason?: string }): void {
    const runId = data.run?.id;
    if (!runId) return;
    const r = this.opts.repos.provisionSessions.list().find((s) => s.run_id === runId && !ended(s));
    if (!r) return;
    const why = `${data.run?.status ?? 'ended'}: ${data.reason ?? 'no reason given'}`;
    const next = this.update(r, { error: `the agent ended (${why})`.slice(0, 500) });
    this.publish('agent_ended', next, 'system', `provisioning agent ended (${why.slice(0, 200)})`, { run_id: runId });
  }

  /** Closes the plan's approval item (answered elsewhere, superseded or the session ended). */
  private closeItem(r: ProvisionSessionRecord, actor: string): void {
    if (!r.inbox_id) return;
    const item = this.opts.repos.inbox.get(r.inbox_id);
    if (item && item.status !== 'resolved') this.opts.inbox?.closeConfirmation(item, actor);
  }

  /** The owner's answer to a plan's approval item: approve (the plan, not its dangerous steps) or reject. */
  onEvent(event: Pick<EventEnvelope, 'type' | 'data'>): void {
    if (event.type === 'run.ended') {
      this.agentEnded(event.data as { run?: { id?: string; status?: string }; reason?: string });
      return;
    }
    if (event.type !== 'inbox.answered') return;
    const item = event.data as Partial<InboxItem>;
    if (!item.id || !item.answer) return;
    const r = this.opts.repos.provisionSessions.list().find((s) => s.inbox_id === item.id && !ended(s));
    if (!r || r.status !== 'awaiting_approval') return;
    try {
      // The item belongs to the plan it shows: a new proposal closes it and raises its own.
      if (item.answer.option === 'approve') {
        const plan_revision = r.plan ? revisionOf(r.plan) : undefined;
        this.approve(r.id, { steps: [], plan_revision }, item.answer.by ?? 'owner');
      } else if (item.answer.option === 'reject') {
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
    const { secret: _secret, ...issued } = this.mintJoinToken(id, name, actor, grant);
    return issued;
  }

  private mintJoinToken(
    id: string,
    name: string | undefined,
    actor: string,
    grant?: Grant | null,
  ): ProvisionJoinToken & { secret: string } {
    const r = this.active(id, grant);
    this.executing(r);
    if (!this.opts.joinTokens) throw new HttpError(503, 'unavailable', 'this master cannot issue node join tokens');
    const probe = this.probe(r.probe_id);
    const nodeName =
      name ?? (r.test_machine_id ? `tm-${r.test_machine_id}` : nodeNameOf(probe?.name ?? probe?.hostname ?? 'node'));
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
      secret: token.secret,
      node_name: nodeName,
      expires_at: token.expires_at ?? this.iso(),
      ca_fingerprint: ca,
      image,
      script: nodeServiceScript({
        image,
        token: token.secret,
        name: nodeName,
        caFingerprint: ca,
      }),
    };
  }

  /**
   * The agent proposes (or revises) the plan: the session waits for the owner; earlier approvals are dropped. A
   * revision while the plan executes (VM-204) keeps the steps already done or skipped as they are — the new steps
   * replace the rest and follow them (ids continue) — and needs the owner's approval again; not while a step runs.
   */
  propose(id: string, body: ProvisionPlanPropose, actor: string, grant?: Grant | null): ProvisionSession {
    const r = this.active(id, grant);
    if (r.status !== 'inspecting' && r.status !== 'awaiting_approval' && r.status !== 'executing') {
      throw new HttpError(409, 'conflict', `the plan cannot change while the session is ${r.status}`, {
        reason: r.status,
      });
    }
    const running = r.plan?.steps.find((s) => s.status === 'running');
    if (running) {
      throw new HttpError(
        409,
        'conflict',
        `step ${running.id} is running: report it done or failed before revising the plan`,
        { reason: 'step_running', step: running.id },
      );
    }
    // Steps the machine already went through stay part of the plan (VM-204).
    const kept = (r.plan?.steps ?? []).filter((s) => s.status === 'done' || s.status === 'skipped');
    const offset = kept.reduce((max, s) => Math.max(max, Number(/^s(\d+)$/.exec(s.id)?.[1] ?? 0)), 0);
    const fresh: ProvisionStep[] = body.steps.map((raw, i) => {
      const s = ProvisionStepInput.parse(raw);
      const danger = [...new Set(s.danger)];
      if (danger.includes('network') && !s.rollback) {
        throw new HttpError(400, 'bad_request', `step ${i + 1} ("${s.title}") changes network/SSH: give its rollback`);
      }
      return {
        id: `s${offset + i + 1}`,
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
    const steps = [...kept, ...fresh];
    // Claims about images the session never saw are marked for the owner (task VM-295).
    const claimed = this.unverified(
      r,
      [body.summary, ...fresh.map((s) => `${s.title}\n${s.why}\n${s.changes}`)].join('\n'),
    );
    const plan: ProvisionPlan = {
      revision: r.plan ? revisionOf(r.plan) + 1 : 1,
      summary: `${body.summary.trim()}${claimed.length ? unverifiedNote(claimed) : ''}`,
      steps,
      proposed_at: this.iso(),
      approved_at: null,
      approved_by: null,
    };
    this.closeItem(r, actor);
    const probeName = this.shown(r).probe_name;
    const dangerous = fresh.filter((s) => s.danger.length > 0).length;
    // The owner approves from the inbox (and notifications); dangerous steps are approved one by one in the UI/CLI.
    // A run's test machine approves itself (task VM-535): no owner item.
    const item = r.test_machine_id
      ? undefined
      : this.opts.inbox?.raiseConfirmation({
          projectId: null,
          title: `Approve the ${kept.length ? 'revised ' : ''}provisioning plan for "${probeName}"`,
          context: [
            plan.summary,
            '',
            ...(kept.length
              ? [
                  `Revised plan: ${kept.map((s) => s.id).join(', ')} stay ${kept.length === 1 ? 'as it is' : 'as they are'} (done or skipped); approve the new steps.`,
                  '',
                ]
              : []),
            ...fresh.map(
              (s) =>
                `${s.id}. ${s.title}${s.danger.length ? ` [${s.danger.join(', ')} — needs its own approval]` : ''}\n   why: ${s.why}\n   changes: ${s.changes}`,
            ),
            '',
            dangerous
              ? `Approve here approves the plan without its ${dangerous} dangerous step(s); approve those on the session page or with \`vibem provision approve ${r.id} --revision ${plan.revision} --step <id>\`. Reject with a note to have it revised.`
              : 'Approve to let the agent execute it; reject with a note to have it revised.',
            // Questions the agent asks are answered in its session (task VM-202).
            `Questions from the agent: answer them in the message box on its session page (Nodes › Machines being added › ${probeName})${r.run_id ? ` or with \`vibem run say ${r.run_id} "<answer>"\`` : ''}.`,
          ].join('\n'),
          actor,
        });
    const next = this.update(r, { plan, status: 'awaiting_approval', inbox_id: item?.id ?? null });
    this.publish(
      'plan',
      next,
      actor,
      `${kept.length ? 'revised ' : ''}provisioning plan for "${this.shown(next).probe_name}": ${fresh.length} ${kept.length ? 'new ' : ''}steps${dangerous ? `, ${dangerous} need their own approval` : ''}`,
      { steps: steps.length, dangerous, kept: kept.length },
    );
    return this.shown(next);
  }

  /**
   * The owner approves the plan (first call; the session starts executing) and, by id, dangerous steps — also later,
   * while it executes. Steps without danger are covered by the plan approval. It holds for the plan revision it names.
   */
  approve(id: string, body: ProvisionApprove, actor: string, grant?: Grant | null): ProvisionSession {
    const r = this.active(id, grant);
    const self = grant?.kind === 'run';
    if (self && !r.test_machine_id) {
      throw new HttpError(403, 'forbidden', 'only the owner approves a provisioning plan', { reason: 'owner_only' });
    }
    // A run approving its own test machine's plan approves every step, the dangerous ones too: a throwaway box.
    if (self)
      body = {
        ...body,
        steps: (r.plan?.steps ?? []).filter((x) => x.danger.length && x.status === 'pending').map((x) => x.id),
      };
    if (self) actor = `${actor} (test machine)`;
    const plan = r.plan;
    if (!plan || (r.status !== 'awaiting_approval' && r.status !== 'executing' && r.status !== 'joining')) {
      throw new HttpError(409, 'conflict', 'there is no plan waiting for approval', { reason: r.status });
    }
    const revision = revisionOf(plan);
    if (!self && body.plan_revision === undefined) {
      throw new HttpError(
        400,
        'bad_request',
        'name the plan revision you approve (`plan_revision`): read the plan first, `vibem provision show` prints its revision',
        { reason: 'revision_required' },
      );
    }
    if (body.plan_revision !== undefined && body.plan_revision !== revision) {
      throw new HttpError(
        409,
        'conflict',
        `the plan changed: this approval is for revision ${body.plan_revision}, the plan is now revision ${revision}. Read it again`,
        { reason: 'plan_changed', revision },
      );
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
    if ((first || dangerous.length) && !r.test_machine_id) {
      const pending = steps.filter((s) => s.status === 'pending').map((s) => s.id);
      this.wakeAgent(
        next,
        first
          ? `The owner approved the plan of provisioning session ${r.id}. Execute it now, step by step in order ` +
              `(\`vibem provision step ${r.id} <step> running\` → the commands → \`done\`/\`failed\`).` +
              (pending.length
                ? ` Dangerous steps not approved yet: ${pending.join(', ')} — do the others and wait for their approval.`
                : '')
          : `The owner approved the dangerous step(s) ${dangerous.join(', ')} of provisioning session ${r.id}; run them now.`,
      );
    }
    this.publish(
      'approved',
      next,
      actor,
      `${first ? 'provisioning plan approved' : 'provisioning steps approved'}${dangerous.length ? ` (dangerous steps: ${dangerous.join(', ')})` : ''}`,
      { steps: dangerous, plan: first },
    );
    return this.shown(next);
  }

  /**
   * The owner approves running a failed step again (VM-204) or reopens a done one (VM-294: it turned out not to work,
   * e.g. the node container crash-looped after the step was marked done): it goes back to `approved` (a dangerous
   * step's approval is this call) and the agent is told to run it again.
   */
  retryStep(id: string, stepId: string, actor: string, grant?: Grant | null): ProvisionSession {
    const r = this.active(id, grant);
    if (grant?.kind === 'run' && !r.test_machine_id) {
      throw new HttpError(403, 'forbidden', 'only the owner retries a provisioning step', { reason: 'owner_only' });
    }
    const plan = this.executing(r);
    const at = this.iso();
    let was: string = 'failed';
    const next = this.withStep(plan, stepId, (s) => {
      if (s.status !== 'failed' && s.status !== 'done') {
        throw new HttpError(409, 'conflict', `step ${s.id} is ${s.status}; only a failed or done step can be retried`, {
          reason: s.status,
        });
      }
      was = s.status;
      return { ...s, status: 'approved', approved_at: s.danger.length ? at : s.approved_at, finished_at: null };
    });
    const saved = this.update(r, { plan: next });
    const step = next.steps.find((s) => s.id === stepId)!;
    const reopened = was === 'done';
    this.publish('step', saved, actor, `step ${step.id} "${step.title}": ${reopened ? 'reopened' : 'retry approved'}`, {
      step: step.id,
      step_status: 'approved',
      retry: true,
      ...(reopened ? { reopened: true } : {}),
    });
    if (!r.test_machine_id)
      this.wakeAgent(
        saved,
        (reopened
          ? `The owner reopened step ${step.id} ("${step.title}") of provisioning session ${r.id}: it was done, but ` +
            'it does not work yet. Find out why'
          : `The owner approved retrying step ${step.id} ("${step.title}") of provisioning session ${r.id}` +
            `${step.note ? ` (it failed: ${step.note.slice(0, 300)})` : ''}. Fix what made it fail`) +
          `, then run it again (\`vibem provision step ${r.id} ${step.id} running\` → the commands → \`done\`/\`failed\`), ` +
          'and go on with the plan.',
      );
    return this.shown(saved);
  }

  /** Whether a step started the node service (its scripts hold the node service script, task VM-294). */
  private startsNodeService(step: ProvisionStep): boolean {
    return (step.scripts ?? []).some((x) => x.startsWith(NODE_SERVICE_MARK));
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
    this.wakeAgent(
      next,
      `The owner rejected the plan of provisioning session ${r.id}: "${note}". Revise the plan accordingly ` +
        `(inspect again if needed) and propose it again with \`vibem provision propose ${r.id}\`.`,
    );
    return this.shown(next);
  }

  /**
   * Tells the session's agent about the owner's answer (task VM-180), in the background: a running or idle agent gets
   * a message; one that ended is started again (its first message names the session, whose state says what is next).
   * Failures are kept as the session's `error`, like a failed agent start.
   */
  private wakeAgent(r: ProvisionSessionRecord, text: string): void {
    const runId = r.run_id;
    const fail = (err: unknown) => {
      const why = err instanceof Error ? err.message : String(err);
      this.opts.log?.('the provisioning agent could not be told', { provision_id: r.id, error: why });
      const cur = this.opts.repos.provisionSessions.get(r.id);
      if (cur && !ended(cur)) this.update(cur, { error: `the agent could not be told: ${why}`.slice(0, 500) });
    };
    const task =
      runId && this.opts.agentRunning?.(runId)
        ? this.opts.messageAgent
          ? this.opts.messageAgent(runId, text)
          : undefined
        : this.opts.startAgent
          ? this.startAgent(r.id, 'system', undefined, true).then(() => undefined)
          : undefined;
    this.pendingWake = (task ?? Promise.resolve()).catch(fail);
  }

  /** The last agent notification (tests). */
  pendingWake: Promise<void> = Promise.resolve();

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
      // A done step may still be reported failed (task VM-294: it stopped working afterwards); the owner then
      // retries it. Running it again needs the owner's retry/reopen.
      const allowed: Record<ProvisionStepUpdate['status'], readonly string[]> = {
        running: ['approved', 'running'],
        done: ['approved', 'running'],
        failed: ['approved', 'running', 'done'],
        skipped: ['pending', 'approved'],
      };
      if (!allowed[body.status].includes(s.status)) {
        throw new HttpError(
          409,
          'conflict',
          s.status === 'pending' && s.danger.length
            ? `step ${s.id} needs the owner's approval (${s.danger.join(', ')})`
            : s.status === 'done'
              ? `step ${s.id} is done; if it does not work after all, report it failed with a note ` +
                `(\`vibem provision step ${r.id} ${s.id} failed --note "<why>"\`) — the owner retries or reopens it`
              : `step ${s.id} is ${s.status}`,
          { reason: s.status },
        );
      }
      // The node service step is done when the node connected, not when its container started (task VM-294).
      if (body.status === 'done' && this.opts.nodeConnected && this.startsNodeService(s)) {
        const nodeId = r.node_id ?? this.joinedNode(r);
        if (!nodeId || !this.opts.nodeConnected(nodeId)) {
          throw new HttpError(
            409,
            'conflict',
            `step ${s.id} started the node service, but node ${r.node_name ?? '?'} has not connected ` +
              `${nodeId ? 'now' : 'yet'}: check the node's log (\`docker logs vibem-node\` or the service's journal), fix ` +
              'it and mark the step done once the node shows up — or report it failed',
            { reason: 'node_not_connected' },
          );
        }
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

  /**
   * A root command through the probe, behind the safety guard (see the module comment). With `report` (VM-867) the
   * step is also marked done (exit 0) or failed after it, the output tail as its note unless `note` says otherwise.
   */
  async exec(id: string, body: ProvisionExec, actor: string, grant?: Grant | null): Promise<ProvisionExecResult> {
    if (body.report && !body.step) throw HttpError.badRequest('report needs step', { field: 'report' });
    const result = await this.runCommand(id, body, actor, grant);
    if (!body.report || !body.step) return result;
    return { ...result, ...this.reportStep(id, body.step, result, body.note, actor, grant) };
  }

  /** The step's outcome after its command (VM-867); a node-service step whose node has not connected stays running. */
  private reportStep(
    id: string,
    stepId: string,
    result: ProbeExecResult,
    note: string | undefined,
    actor: string,
    grant?: Grant | null,
  ): { step_status: ProvisionStep['status']; step_note: string | null } {
    const passed = result.ok && result.exit_code === 0;
    const text = note ?? this.outcomeNote(result);
    try {
      const saved = this.updateStep(id, stepId, { status: passed ? 'done' : 'failed', note: text }, actor, grant);
      const step = saved.plan!.steps.find((s) => s.id === stepId)!;
      return { step_status: step.status, step_note: step.note };
    } catch (err) {
      if (passed && err instanceof HttpError && (err.details as { reason?: string })?.reason === 'node_not_connected') {
        return { step_status: 'running', step_note: err.message };
      }
      throw err;
    }
  }

  /** A step's note from its command's result: the exit and the output tail, secrets scrubbed (VM-867). */
  private outcomeNote(result: ProbeExecResult): string {
    const head = result.timed_out
      ? 'timed out'
      : result.error
        ? `did not run: ${result.error}`
        : result.exit_code === null
          ? `killed${result.signal ? ` by ${result.signal}` : ''}`
          : `exit ${result.exit_code}`;
    const out =
      `${result.stdout}${result.stdout && result.stderr && !result.stdout.endsWith('\n') ? '\n' : ''}${result.stderr}`
        .trim()
        .replace(/\r/g, '');
    const scrubbed = this.opts.redactText?.(out) ?? out;
    const tail = scrubbed.length > NOTE_TAIL_CHARS ? `…${scrubbed.slice(-NOTE_TAIL_CHARS)}` : scrubbed;
    return tail ? `${head}: ${tail}` : head;
  }

  /**
   * The node-service step in one call (VM-867): the master mints the join token and runs its script inside the step,
   * so neither passes through the agent; the token is scrubbed from the result. Failed script → step failed; else the
   * step is done once the node connected (up to `wait_s`), or stays running with a note saying what to check.
   */
  async join(id: string, body: ProvisionJoin, actor: string, grant?: Grant | null): Promise<ProvisionJoinResult> {
    const r = this.active(id, grant);
    const plan = this.executing(r);
    const step = plan.steps.find((s) => s.id === body.step);
    if (!step) throw HttpError.notFound(`the plan has no step ${body.step}`);
    // Checked before a token is minted (the command's own check runs again below).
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
    const issued = this.mintJoinToken(id, body.name, actor, grant);
    const scrub = (text: string) => {
      const plain = text.split(issued.secret).join('***');
      return this.opts.redactText?.(plain) ?? plain;
    };
    const raw = await this.runCommand(
      id,
      { step: step.id, command: { script: issued.script }, timeout_s: body.timeout_s ?? 3600 },
      actor,
      grant,
    );
    const result: ProbeExecResult = {
      ...raw,
      stdout: scrub(raw.stdout),
      stderr: scrub(raw.stderr),
      error: raw.error === null ? null : scrub(raw.error),
    };
    const out = (status: ProvisionStep['status'], note: string | null, nodeId: string | null, connected: boolean) => ({
      node_name: issued.node_name,
      node_id: nodeId,
      connected,
      step_status: status,
      step_note: note,
      result,
    });
    if (!(result.ok && result.exit_code === 0)) {
      const failed = this.reportStep(id, step.id, result, undefined, actor, grant);
      return out(failed.step_status, failed.step_note, null, false);
    }
    const deadline = this.now() + (body.wait_s ?? 180) * 1000;
    const look = () => {
      const fresh = this.opts.repos.provisionSessions.get(id);
      const node = fresh ? (fresh.node_id ?? this.joinedNode(fresh)) : null;
      return { nodeId: node, connected: node !== null && (this.opts.nodeConnected?.(node) ?? true) };
    };
    let { nodeId, connected } = look();
    while (!connected && this.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, JOIN_POLL_MS));
      ({ nodeId, connected } = look());
    }
    if (connected) {
      const done = this.reportStep(id, step.id, result, `node ${issued.node_name} connected`, actor, grant);
      return out(done.step_status, done.step_note, nodeId, true);
    }
    const note =
      `the node service started, but node ${issued.node_name} has not ${nodeId ? 'connected' : 'joined'} within ` +
      `${body.wait_s ?? 180} s: check \`docker logs vibem-node\` on the machine, then \`vibem provision step ${id} ` +
      `${step.id} done\` once it shows up — or report it failed`;
    const saved = this.updateStep(id, step.id, { status: 'running', note }, actor, grant);
    const now = saved.plan!.steps.find((s) => s.id === step.id)!;
    return out(now.status, now.note, nodeId, false);
  }

  private async runCommand(
    id: string,
    body: ProvisionExec,
    actor: string,
    grant?: Grant | null,
  ): Promise<ProbeExecResult> {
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
    const result = await this.opts.probes.exec(r.probe_id, r.id, command, {
      timeout_s: body.timeout_s ?? 300,
      actor: body.step ? `${actor} [${r.id}/${body.step}]` : actor,
    });
    if (result.ok && result.exit_code === 0) this.recordEvidence(r.id, command, result);
    // What a step ran successfully becomes the node recipe (task 511).
    const fresh = body.step ? this.opts.repos.provisionSessions.get(r.id) : undefined;
    if (fresh?.plan && result.ok && result.exit_code === 0) {
      const script = recipeScript(this.opts.redactText?.(commandText(command)) ?? commandText(command));
      this.update(fresh, {
        plan: this.withStep(fresh.plan, body.step!, (s) => ({
          ...s,
          scripts: [...(s.scripts ?? []), script].slice(-MAX_STEP_SCRIPTS),
        })),
      });
    }
    return result;
  }

  private recordEvidence(id: string, command: ProbeCommand, result: ProbeExecResult): void {
    const text = `${this.evidence.get(id) ?? ''}\n${commandText(command)}\n${result.stdout}\n${result.stderr}`;
    this.evidence.set(id, text.length > EVIDENCE_MAX_CHARS ? text.slice(-EVIDENCE_MAX_CHARS) : text);
  }

  /**
   * Image references of an agent's text that no successful command of the session showed (task VM-295); empty when
   * the session has no evidence in this process (a restarted master does not know what ran before).
   */
  private unverified(r: ProvisionSessionRecord, text: string): string[] {
    const seen = this.evidence.get(r.id);
    if (seen === undefined) return [];
    const inventory = JSON.stringify(this.probe(r.probe_id)?.inventory ?? {});
    // The master's own node image name is known without a command (the join script names it).
    return unverifiedRefs(text, `${seen}\n${inventory}\n${this.opts.nodeImage ?? 'vibemachine:dev'}`);
  }

  /** The agent marks the machine joining, or ends the session (done/failed) with its report. */
  finish(id: string, body: ProvisionFinish, actor: string, grant?: Grant | null): ProvisionSession {
    const r = this.active(id, grant);
    if (body.status !== 'failed') this.executing(r);
    const at = this.iso();
    const final = body.status !== 'joining';
    // A final report gets what each step really ran and a mark on claims no command showed (task VM-295).
    const report =
      body.report !== undefined && final
        ? ((refs) =>
            `${body.report!.trimEnd()}${refs.length ? unverifiedNote(refs) : ''}${commandsSection(r.plan?.steps ?? [])}`)(
            this.unverified(r, body.report),
          )
        : body.report;
    if (final) this.evidence.delete(r.id);
    const next = this.update(r, {
      status: body.status,
      ...(report !== undefined ? { report } : {}),
      ...(body.node_id || this.joinedNode(r) ? { node_id: body.node_id ?? this.joinedNode(r) } : {}),
      ...(body.status === 'failed' ? { error: body.report?.split('\n')[0]?.slice(0, 500) ?? 'failed' } : {}),
      ...(final ? { ended_at: at } : {}),
    });
    if (final) {
      this.closeItem(r, actor);
      // A machine that joined gets its smoke test, recipe and probe removal first (task 511); they close the session.
      if (body.status === 'done' && next.node_id) this.startFollowUp(next.id, actor);
      else this.opts.probes.closeSession(r.probe_id, r.id, actor);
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

  /** Resolves when the session's after-join work has ended (tests, shutdown). */
  settled(id: string): Promise<void> {
    return this.followUps.get(id) ?? Promise.resolve();
  }

  private startFollowUp(id: string, actor: string): void {
    const work = this.afterJoin(id, actor)
      .catch((err: unknown) =>
        this.opts.log?.('provisioning follow-up failed', {
          provision_id: id,
          error: err instanceof Error ? err.message : String(err),
        }),
      )
      .finally(() => this.followUps.delete(id));
    this.followUps.set(id, work);
  }

  /** A probe command of the master itself (smoke test, probe removal): never throws, a failure is a result. */
  private async run(
    r: ProvisionSessionRecord,
    script: string,
    timeout_s: number,
  ): Promise<{ ok: boolean; out: string }> {
    try {
      const res = await this.opts.probes.exec(r.probe_id, r.id, { script }, { timeout_s, actor: 'system' });
      const out = (res.error ?? `${res.stdout}${res.stderr}`).trim().slice(-300);
      return { ok: res.ok && res.exit_code === 0, out };
    } catch (err) {
      return { ok: false, out: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * The node smoke test (task 511): the node is connected with the machine's architecture, a throwaway container runs
   * on the machine's Docker, and GPU/KVM work when the inventory reported them.
   */
  private async smokeChecks(r: ProvisionSessionRecord, probe: Probe | undefined): Promise<ProvisionSmokeCheck[]> {
    const checks: ProvisionSmokeCheck[] = [];
    const node = r.node_id ? this.opts.repos.nodes.get(r.node_id) : undefined;
    checks.push(
      !node
        ? { name: 'node', ok: false, detail: 'the node is not registered' }
        : node.status !== 'ready'
          ? { name: 'node', ok: false, detail: `the node is ${node.status}` }
          : probe && normalArch(node.arch) !== normalArch(probe.arch)
            ? { name: 'node', ok: false, detail: `the node reports ${node.arch}, the machine is ${probe.arch}` }
            : { name: 'node', ok: true, detail: `${node.name} is ready (${node.arch}, vibem ${node.vibem_version})` },
    );
    const image = this.opts.nodeImage ?? 'vibemachine:dev';
    const q = `'${image.replace(/'/g, `'\\''`)}'`;
    const container = await this.run(
      r,
      `docker run --rm --memory 64m --network none --entrypoint true ${q} && echo container ok`,
      180,
    );
    checks.push({ name: 'container', ok: container.ok, detail: container.out || (container.ok ? 'ok' : 'failed') });
    const inv = probe?.inventory;
    if (inv?.gpus.some((g) => /nvidia/i.test(g.vendor))) {
      const gpu = await this.run(r, 'nvidia-smi -L', 60);
      checks.push({ name: 'gpu', ok: gpu.ok, detail: gpu.out || 'nvidia-smi failed' });
    } else if (inv?.gpus.length) {
      const gpu = await this.run(r, 'ls /dev/dri', 30);
      checks.push({ name: 'gpu', ok: gpu.ok, detail: gpu.ok ? `/dev/dri: ${gpu.out}` : 'no /dev/dri' });
    }
    if (inv?.kvm) {
      const kvm = await this.run(r, 'test -c /dev/kvm && test -r /dev/kvm && echo /dev/kvm ok', 30);
      checks.push({ name: 'kvm', ok: kvm.ok, detail: kvm.ok ? '/dev/kvm is usable' : 'no usable /dev/kvm' });
    }
    return checks;
  }

  /**
   * After a machine joined (task 511): smoke test, the executed plan saved as the node recipe, the probe removed from
   * the machine and the master (its one-time credentials deleted), then one inbox item with the result.
   */
  private async afterJoin(id: string, actor: string): Promise<void> {
    let r = this.opts.repos.provisionSessions.get(id)!;
    const probe = this.probe(r.probe_id);
    const name = r.node_name ?? probe?.name ?? 'node';
    r = this.update(r, { smoke: { status: 'running', checks: [], started_at: this.iso(), finished_at: null } });
    let smoke: ProvisionSmoke = r.smoke!;
    let recipeId: string | null = null;
    let removal: string | undefined;
    try {
      const checks = await this.smokeChecks(r, probe);
      smoke = { ...smoke, checks, status: checks.every((c) => c.ok) ? 'passed' : 'failed', finished_at: this.iso() };
      r = this.update(this.opts.repos.provisionSessions.get(id)!, { smoke });
      this.publish('smoke', r, 'system', `smoke test of node "${name}": ${smoke.status}`, { smoke: smoke.status });

      // Test machines leave no recipe (task VM-535): they are thrown away.
      if (this.opts.saveRecipe && r.plan && !r.test_machine_id) {
        try {
          recipeId = await this.opts.saveRecipe({
            name: `node-recipe-${nodeNameOf(name)}`,
            prompt: recipePrompt(name, r.plan, probe?.inventory ?? null),
            actor,
          });
          r = this.update(r, { recipe_runbook_id: recipeId });
        } catch (err) {
          this.opts.log?.('node recipe not saved', {
            provision_id: id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // The probe leaves the machine (a transient unit stops and deletes it after this command returns).
      const removed = await this.run(r, PROBE_REMOVE_SCRIPT, 60);
      removal = removed.ok
        ? 'The probe was removed from the machine.'
        : `Removing the probe on the machine failed (${removed.out || 'no answer'}); remove it by hand: ` +
          '`systemctl disable --now vibem-probe; rm -rf /etc/vibemachine /usr/local/lib/vibemachine ' +
          '/etc/systemd/system/vibem-probe.service`.';
    } finally {
      this.opts.probes.closeSession(r.probe_id, r.id, actor);
      this.opts.probes.remove(r.probe_id, actor);
      r = this.update(this.opts.repos.provisionSessions.get(id)!, { probe_removed_at: this.iso() });
    }
    const lines = smoke.checks.map((c) => `- ${c.ok ? 'ok' : 'FAILED'} ${c.name}: ${c.detail}`);
    const summary = [
      `Smoke test ${smoke.status}:`,
      ...lines,
      recipeId
        ? `Node recipe saved as runbook node-recipe-${nodeNameOf(name)} (re-apply it to a similar machine from a new provisioning session).`
        : '',
      removal,
    ]
      .filter(Boolean)
      .join('\n');
    r = this.update(r, { report: r.report ? `${r.report}\n\n${summary}` : summary });
    // A run's test machine: the run's activity has the result (events above), the owner gets no item (task VM-535).
    if (r.test_machine_id) return;
    const title = `Node "${name}" provisioned — smoke test ${smoke.status}`;
    // Linked to the node, so removing it resolves the item (task VM-326).
    const nodeId = r.node_id ?? this.joinedNode(r) ?? null;
    const item = this.opts.repos.inbox.create({
      project_id: null,
      node_id: nodeId,
      type: 'node',
      title,
      context: `${summary}\n\nSession: /nodes/provisions/${r.id}`,
      urgency: smoke.status === 'passed' ? 'low' : 'normal',
      created_by: 'system',
    });
    this.opts.events?.publish({
      type: 'inbox.created',
      actor: 'system',
      summary: title,
      data: item as unknown as Record<string, unknown>,
    } as Parameters<EventBus['publish']>[0]);
  }

  /** The owner cancels; the probe stops accepting the session's commands. */
  /** Deletes an ended session's record (task VM-182); 409 while it is active (cancel it first). */
  deleteSession(id: string, actor: string): void {
    const r = this.record(id);
    if (!ended(r)) {
      throw new HttpError(409, 'conflict', `the session is ${r.status}: cancel it first`, { reason: r.status });
    }
    this.closeItem(r, actor);
    this.opts.repos.provisionSessions.delete(r.id);
    this.publish('deleted', r, actor, `provisioning session of "${this.shown(r).probe_name}" deleted`);
  }

  /** Deletes every cancelled or failed session (task VM-182); done ones stay as the record of a node's setup. */
  clearEnded(actor: string): number {
    const gone = this.opts.repos.provisionSessions
      .list()
      .filter((s) => s.status === 'cancelled' || s.status === 'failed');
    for (const r of gone) this.opts.repos.provisionSessions.delete(r.id);
    if (gone.length) {
      this.opts.events?.publish({
        type: 'provision.cleared',
        actor,
        summary: `${gone.length} ended provisioning session${gone.length === 1 ? '' : 's'} deleted`,
        data: { ids: gone.map((r) => r.id) },
      });
    }
    return gone.length;
  }

  /**
   * Removes a machine being added (task VM-182): with `undo` (the probe must be online) the rollback of every executed
   * step that declares one runs on the machine, newest first, then the probe uninstalls itself; its sessions are
   * cancelled and deleted and the probe is revoked and deleted. Only an audit event remains.
   */
  async removeMachine(probeId: string, actor: string, undo = false): Promise<ProbeRemoved> {
    const probe = this.probe(probeId);
    if (!probe) throw HttpError.notFound('probe not found');
    const sessions = this.opts.repos.provisionSessions.list().filter((s) => s.probe_id === probeId);
    const rollback: ProbeRemoved['rollback'] = [];
    let uninstalled = false;
    if (undo) {
      if (this.opts.probes.connected && !this.opts.probes.connected(probeId)) {
        throw new HttpError(
          409,
          'conflict',
          `the probe "${probe.name}" is offline: undoing on the machine needs it online`,
          {
            reason: 'probe_offline',
          },
        );
      }
      const sid = `remove-${probeId}`;
      this.opts.probes.openSession(probeId, sid, actor);
      try {
        // Executed steps in the order they ran (sessions oldest first), undone newest first.
        const executed = [...sessions]
          .reverse()
          .flatMap((s) =>
            (s.plan?.steps ?? [])
              .filter((st) => ['done', 'failed', 'running'].includes(st.status) && st.rollback)
              .map((st) => ({ session: s.id, step: st })),
          )
          .reverse();
        for (const { session, step } of executed) {
          const res = await this.opts.probes.exec(probeId, sid, { script: step.rollback! }, { timeout_s: 600, actor });
          rollback.push({
            session_id: session,
            step_id: step.id,
            title: step.title,
            ok: res.ok,
            error: res.ok
              ? null
              : (res.error ?? `exit ${res.exit_code ?? res.signal ?? '?'}: ${res.stderr.slice(-300)}`),
          });
        }
        const removed = await this.opts.probes.exec(
          probeId,
          sid,
          { script: PROBE_REMOVE_SCRIPT },
          { timeout_s: 60, actor },
        );
        uninstalled = removed.ok;
      } finally {
        this.opts.probes.closeSession(probeId, sid, actor);
      }
    }
    for (const r of sessions) {
      if (!ended(r)) this.cancel(r.id, actor);
      else this.closeItem(r, actor);
      this.opts.repos.provisionSessions.delete(r.id);
    }
    this.opts.probes.remove(probeId, actor);
    this.opts.events?.publish({
      type: 'probe.deleted',
      actor,
      summary:
        `machine "${probe.name}" removed (${sessions.length} provisioning session${sessions.length === 1 ? '' : 's'} deleted` +
        `${undo ? `; ${rollback.filter((x) => x.ok).length}/${rollback.length} rollbacks ran, probe ${uninstalled ? 'uninstalled' : 'NOT uninstalled'}` : ''})`,
      data: {
        probe_id: probeId,
        name: probe.name,
        hostname: probe.hostname,
        sessions: sessions.length,
        undo,
        rollback,
        uninstalled,
      },
    });
    return { ok: true, sessions_deleted: sessions.length, rollback, uninstalled };
  }

  /**
   * A run's test machine was removed (task VM-535): its probes go (sessions cancelled and deleted, probe revoked and
   * deleted) and so do sessions left without a probe. Returns the node ids the sessions joined (the caller removes
   * them).
   */
  async removeTestMachine(tmId: string, actor: string): Promise<string[]> {
    const nodes = new Set<string>();
    for (const s of this.opts.repos.provisionSessions.list()) {
      if (s.test_machine_id !== tmId) continue;
      const node = s.node_id ?? this.joinedNode(s);
      if (node) nodes.add(node);
    }
    for (const p of this.opts.repos.probes.list()) {
      if (p.test_machine_id === tmId) await this.removeMachine(p.id, actor).catch(() => undefined);
    }
    for (const s of this.opts.repos.provisionSessions.list()) {
      if (s.test_machine_id !== tmId) continue;
      if (!ended(s)) this.cancel(s.id, actor);
      this.opts.repos.provisionSessions.delete(s.id);
    }
    return [...nodes];
  }

  /** Sessions with command evidence in memory (tests). */
  get evidenceCount(): number {
    return this.evidence.size;
  }

  cancel(id: string, actor: string, grant?: Grant | null): ProvisionSession {
    const r = this.active(id, grant);
    if (grant?.kind === 'run' && !r.test_machine_id) {
      throw new HttpError(403, 'forbidden', 'only the owner cancels a provisioning session', { reason: 'owner_only' });
    }
    this.closeItem(r, actor);
    const next = this.update(r, { status: 'cancelled', ended_at: this.iso() });
    this.opts.probes.closeSession(r.probe_id, r.id, actor);
    this.publish('finished', next, actor, `provisioning of "${this.shown(next).probe_name}" cancelled`);
    return this.shown(next);
  }
}
