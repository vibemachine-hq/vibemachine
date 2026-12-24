/**
 * Terminals (SPEC §14.1, task 480), master side: terminals live on nodes (the node is the source of truth:
 * `terminal.list`); the master routes opens, closes and attaches, decides whether input is accepted, and audits.
 * A run's terminal accepts input only while the run is taken over (§6.6) — checked for every input frame, so a
 * release turns an attached terminal read-only at once. Plain container terminals are writable.
 * A workspace terminal (task 481) gets a fresh checkout on its own branch `vibem/term-<id>` in a run-image container on
 * a node: the master issues read + push tokens named after the terminal (fetched by the node with `secrets.request`),
 * the node pushes the branch where it got commits when the terminal ends, and the master revokes the tokens then.
 * Such a terminal ends only by a result of the node (VM-2479): the answer to the close, or the report the node repeats
 * with every `terminal.list` until the master confirmed it. That it is missing from a list says nothing: the node takes
 * it off before it commits and pushes.
 */
import {
  isStrayBranch,
  API_PREFIX,
  nodeSetting,
  resolveConfig,
  TERMINAL_IDLE_MINUTES,
  type ConfigOverrides,
  type JsonObject,
  type Node,
  type NodeTerminal,
  type NodeTerminalOpenMessage,
  type Provider,
  type Terminal,
  type TerminalOpenRequest,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { sessionReadProxyEnv, type GitReadProxy } from '../git/read-proxy.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import { ALLOW_UNMANAGED_LABEL } from '../nodes/docker-actions.js';
import type { NodeService } from '../nodes/index.js';
import { requiredMountRefusal, runNodeMounts } from '../nodes/mounts.js';
import { TERMINAL_PROTOCOL } from '../nodes/service.js';
import type { TunnelTerminal, TunnelTerminalHandlers } from '../nodes/tunnel.js';
import { runStartRepo } from '../runs/dispatch.js';
import type { TerminalPush } from '../runs/merge.js';

/** Git tokens of workspace terminals (the run dispatcher in app.ts). */
export interface TerminalGit {
  issue(
    projectId: string,
    slug: string,
    repos: ReturnType<typeof runStartRepo>[],
    tokenName: string,
  ): Promise<Record<string, string> | null>;
  revoke(slug: string, tokenName: string): Promise<void>;
}

export interface TerminalServiceDeps {
  repos: Pick<Repositories, 'nodes' | 'runs' | 'projects' | 'repos'> &
    Partial<Pick<Repositories, 'config' | 'accounts' | 'events' | 'inbox'>>;
  /**
   * Values of the node env vars backed by vault secrets (task VM-222): only secrets scoped to the project; one that
   * cannot be revealed is left out.
   */
  nodeSecretEnv?: (vars: { name: string; secret: string }[], projectId: string) => Record<string, string>;
  /**
   * The provider a project's dev runs get (VM-1906: the first serviceable account by priority, VM-1728;
   * AccountService.providerFor): its endpoints join a terminal's egress like the project's dev runs. Default `claude`.
   */
  devProvider?: (projectId: string) => Provider;
  /** Auth env of a vault-backed account for a project (task 496; AccountService.sessionEnv). */
  accountEnv?: (accountId: string, projectId: string) => Record<string, string>;
  nodes: Pick<NodeService, 'terminal' | 'connectedNodes' | 'protocolOf' | 'tunnel'>;
  events?: Pick<EventBus, 'publish'>;
  git?: TerminalGit;
  /** The master's git proxy (task VM-971): workspace terminals clone their repos in their container through it. */
  readProxy?: Pick<GitReadProxy, 'issue' | 'revoke'>;
  /** Merges what a workspace terminal pushed (task 495; `terminal.merge: auto`). */
  merge?: (t: TerminalPush) => void;
  newId: () => string;
  now?: () => number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

/** What node mounts and env scopes match for a project's workspace terminal (scope mode `terminal`, task VM-222). */
const terminalScope = (project: { id: string; slug: string }) => ({
  projectId: project.id,
  projectSlug: project.slug,
  mode: 'terminal' as const,
});

/** Network of a terminal's container (task 491; `terminal.open` `network`). */
type TerminalNetwork = NonNullable<NodeTerminalOpenMessage['terminal']['network']>;

/** Default memory cap of a workspace terminal's container. */
export const WORKSPACE_TERMINAL_MEMORY_MB = 1024;

interface WorkspaceSession {
  id: string;
  project_id: string;
  node_id: string;
  slug: string;
  tokenName: string;
  /** Git env for the node's `secrets.request`; dropped once the terminal is open. */
  env: Record<string, string> | null;
  /** Who asked to open it and as which user, while nothing said that it did open (VM-2482). */
  opening?: { actor: string; user: string | null };
  /** Who asked to close it: named in the audit when only a later report brings the result. */
  closer?: string;
  /** Since when the node's lists miss it, without a report of its end. */
  missingSince?: number;
}

/** The end of a workspace terminal as its node reports it (`ended` and `kept` of `terminal.list`). */
interface TerminalReport {
  id: string;
  /** Id to confirm the report with; older nodes send none and report once. */
  report?: string;
  pushed?: TerminalPush['pushed'];
  errors?: string[];
}

const terminalToken = (id: string) => `vibem-term-${id.toLowerCase()}`;

/** The node was asked to open a terminal and did not say how it went: it may open all the same. */
const unanswered = (err: unknown) =>
  err instanceof HttpError &&
  ['node_disconnected', 'node_timeout'].includes(String((err.details as { reason?: unknown } | undefined)?.reason));

export const attachPath = (id: string) => `${API_PREFIX}/terminals/${id}/attach`;

const ACTIVE = new Set(['queued', 'starting', 'running', 'idle']);

/** How often the master asks nodes for their terminals (ended ones are reported then, task 498). */
export const TERMINAL_SWEEP_MS = 30_000;
/** Audit events searched for a terminal the master no longer knows (task 498). */
const RECOVER_EVENTS = 2000;
/**
 * A workspace terminal its node neither lists nor reports as ended for this long is forgotten and its tokens revoked: the
 * node lost its data. Longer than any commit and push; a report that comes later still merges ({@link recover}).
 */
export const TERMINAL_MISSING_MS = 15 * 60_000;
/** Handled reports remembered, so one answered twice is handled once. */
const SEEN_REPORTS = 1000;

export class TerminalService {
  private readonly where = new Map<string, string>();
  private readonly workspaces = new Map<string, WorkspaceSession>();
  /** Terminals the nodes list that the audit trail does not know as open: not searched for again. */
  private readonly unknown = new Set<string>();
  /** Reports this process handled, and per node those not confirmed to it yet. */
  private readonly seen = new Set<string>();
  private readonly unconfirmed = new Map<string, Set<string>>();
  private sweepTimer: NodeJS.Timeout | undefined;
  private sweeping = false;

  constructor(private readonly deps: TerminalServiceDeps) {}

  /**
   * Lists the nodes' terminals every `everyMs` (task 498): workspace terminals that ended on a node by themselves (shell
   * exit, idle, node stop, salvaged after a restart) are audited and merged without anyone opening the list.
   */
  startSweeper(everyMs = TERMINAL_SWEEP_MS): void {
    if (this.sweepTimer || everyMs <= 0) return;
    this.sweepTimer = setInterval(() => {
      if (this.sweeping || this.capable().length === 0) return;
      this.sweeping = true;
      void this.list()
        .catch(() => undefined)
        .finally(() => (this.sweeping = false));
    }, everyMs);
    this.sweepTimer.unref?.();
  }

  stopSweeper(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
  }

  /**
   * A workspace terminal this master process does not know (it restarted) but whose audit trail shows that `nodeId`
   * was asked to open it and that it is not closed (task 498): its session is rebuilt from the `terminal.opening` event
   * (VM-2482; `terminal.opened` for terminals of older masters). Null otherwise.
   */
  private recover(id: string, nodeId: string): WorkspaceSession | null {
    const known = this.workspaces.get(id);
    if (known) return known.node_id === nodeId ? known : null;
    const events = this.deps.repos.events;
    if (!events) return null;
    const ofTerminal = (type: string) =>
      events
        .list({ type, limit: RECOVER_EVENTS })
        .find((e) => (e.data as { terminal_id?: unknown } | null)?.terminal_id === id);
    const opened = ofTerminal('terminal.opened');
    const event = opened ?? ofTerminal('terminal.opening');
    if (!event || event.node_id !== nodeId || !event.project_id) return null;
    const data = event.data as { kind?: unknown; user?: string | null };
    if (data.kind !== 'workspace' || ofTerminal('terminal.closed')) return null;
    const project = this.deps.repos.projects.get(event.project_id);
    if (!project) return null;
    const session: WorkspaceSession = {
      id,
      project_id: project.id,
      node_id: nodeId,
      slug: project.slug,
      tokenName: terminalToken(id),
      env: null,
      ...(opened ? {} : { opening: { actor: event.actor, user: data.user ?? null } }),
    };
    this.workspaces.set(id, session);
    return session;
  }

  /**
   * A node asks for the git credentials of a workspace terminal a previous node process left (task 498: it commits and
   * pushes the leftovers after a restart). A terminal the master still prepares or no longer knows as open is left
   * alone; otherwise fresh read + push tokens are issued under the terminal's token names (revoked when it ends).
   */
  async adopt(id: string, nodeId: string): Promise<void> {
    if (this.workspaces.get(id)?.env || this.deps.repos.runs.get(id)) return;
    const session = this.recover(id, nodeId);
    if (!session) return;
    const repos = this.deps.repos.repos.list(session.project_id).map(runStartRepo);
    let env: Record<string, string> = {};
    // Its absence from the lists counts anew: the credentials may take a while.
    delete session.missingSince;
    try {
      env = (await this.deps.git?.issue(session.project_id, session.slug, repos, session.tokenName)) ?? {};
    } catch (err) {
      this.deps.log?.('terminal git credentials could not be issued', {
        terminal_id: id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (this.deps.readProxy) env = { ...env, ...sessionReadProxyEnv(this.deps.readProxy, id, session.project_id) };
    // Still the same session and still open (no end reported meanwhile).
    if (this.workspaces.get(id) === session) session.env = env;
    else this.deps.readProxy?.revoke(id);
  }

  /** Whether input is accepted now (a run's terminal only while the run is taken over). */
  writable(t: Pick<NodeTerminal, 'run_id'>): boolean {
    if (!t.run_id) return true;
    const run = this.deps.repos.runs.get(t.run_id);
    return run?.takeover === true && ACTIVE.has(run.status);
  }

  private view(node: Pick<Node, 'id' | 'name'>, t: NodeTerminal): Terminal {
    return { ...t, node_id: node.id, node_name: node.name, writable: this.writable(t), attach_path: attachPath(t.id) };
  }

  private capable(): Node[] {
    return this.deps.nodes.connectedNodes().filter((n) => (this.deps.nodes.protocolOf(n.id) ?? 0) >= TERMINAL_PROTOCOL);
  }

  private node(ref: string): Node {
    const node = this.deps.repos.nodes.get(ref) ?? this.deps.repos.nodes.getByName(ref);
    if (!node) throw HttpError.notFound(`node ${ref} not found`);
    return node;
  }

  /** A workspace terminal the node may fetch the session env for (`secrets.request`), or null. */
  sessionTarget(id: string): { id: string; project_id: string; node_id: string } | null {
    const s = this.workspaces.get(id);
    return s?.env ? { id: s.id, project_id: s.project_id, node_id: s.node_id } : null;
  }

  /** Git credentials of a workspace terminal that is being prepared. */
  sessionEnv(id: string): Record<string, string> {
    return { ...this.workspaces.get(id)?.env };
  }

  async open(req: TerminalOpenRequest, actor: string): Promise<Terminal> {
    if (req.kind === 'workspace') return this.openWorkspace(req, actor);
    if (req.kind === 'node' && req.user) {
      throw HttpError.badRequest('a node shell runs as the node user; `user` is not accepted');
    }
    let node: Node;
    let runId: string | null = null;
    let session = false;
    let network: TerminalNetwork | undefined;
    if (req.kind === 'run') {
      const run = this.deps.repos.runs.get(req.run!.toUpperCase());
      if (!run) throw HttpError.notFound('run not found');
      if (!ACTIVE.has(run.status) || !run.node_id) {
        throw HttpError.conflict('the run has no live environment (it is not running on a node)', {
          reason: 'run_not_active',
        });
      }
      node = this.node(run.node_id);
      runId = run.id;
      // Taken over (task 490): the shell runs in a session container on the kept worktree, which outlives the agent's
      // container (stopped by the takeover) and resumed turns.
      session = run.takeover === true;
      network = this.network(run.project_id);
    } else {
      node = this.node(req.node!);
    }
    if ((this.deps.nodes.protocolOf(node.id) ?? 0) < TERMINAL_PROTOCOL) {
      throw HttpError.conflict(`node ${node.name} does not support terminals (protocol ${TERMINAL_PROTOCOL})`, {
        reason: 'node_unsupported',
      });
    }
    const terminal = {
      id: this.deps.newId(),
      kind: req.kind,
      run_id: runId,
      container: req.kind === 'container' ? req.container! : null,
      // A node shell (kind `node`, task 482) runs as the node's own user: no other user is accepted.
      user: req.user ?? null,
      cols: req.cols ?? 80,
      rows: req.rows ?? 24,
      idle_minutes: req.idle_minutes ?? TERMINAL_IDLE_MINUTES,
      ...(req.kind === 'container' && node.labels[ALLOW_UNMANAGED_LABEL] === 'true' ? { allow_unmanaged: true } : {}),
      ...(session ? { session: true } : {}),
      ...(network ? { network } : {}),
    };
    const res = (await this.deps.nodes.terminal(node.id, { type: 'terminal.open', terminal })) as NodeTerminal;
    return this.opened(node, res, actor, req.user ?? null);
  }

  private opened(node: Node, res: NodeTerminal, actor: string, user: string | null): Terminal {
    this.where.set(res.id, node.id);
    this.auditOpened(node, res, actor, user);
    return this.view(node, res);
  }

  private auditOpened(node: Node, res: NodeTerminal, actor: string, user: string | null): void {
    this.deps.events?.publish({
      type: 'terminal.opened',
      actor,
      ...(res.project_id ? { project_id: res.project_id } : {}),
      ...(res.run_id ? { run_id: res.run_id } : {}),
      node_id: node.id,
      summary:
        res.kind === 'workspace'
          ? `workspace terminal on ${res.branch ?? 'its branch'} on ${node.name}`
          : res.kind === 'node'
            ? `node shell on ${node.name}${res.root ? ' (root)' : ''}`
            : `terminal in ${res.container} on ${node.name}`,
      data: {
        terminal_id: res.id,
        kind: res.kind,
        container: res.container,
        user,
        ...(res.branch ? { branch: res.branch } : {}),
      },
    });
  }

  /**
   * Why a node takes no workspace terminal now (node settings `runtime.allowed_modes` and
   * `max_runs_per_mode.terminal`, task VM-134), or null.
   */
  private terminalRefusal(node: Node, project: { id: string; slug: string }): string | null {
    if (!nodeSetting(node.settings, 'runtime.allowed_modes').includes('terminal')) {
      return 'workspace terminals not allowed (node setting runtime.allowed_modes)';
    }
    // A required node mount of the terminal's scope the node reported missing (task VM-222, like runs: VM-226).
    const mount = requiredMountRefusal(node, terminalScope(project));
    if (mount) return mount;
    const cap = nodeSetting(node.settings, 'max_runs_per_mode.terminal');
    if (cap === null) return null;
    const open = [...this.workspaces.values()].filter((w) => w.node_id === node.id).length;
    return open >= cap ? `at its terminal limit (max_runs_per_mode.terminal ${cap})` : null;
  }

  private async openWorkspace(req: TerminalOpenRequest, actor: string): Promise<Terminal> {
    const project = this.deps.repos.projects.resolve(req.project!);
    if (!project) throw HttpError.notFound('project not found');
    let node: Node;
    if (req.node) {
      node = this.node(req.node);
      if ((this.deps.nodes.protocolOf(node.id) ?? 0) < TERMINAL_PROTOCOL) {
        throw HttpError.conflict(`node ${node.name} does not support terminals (protocol ${TERMINAL_PROTOCOL})`, {
          reason: 'node_unsupported',
        });
      }
      const refused = this.terminalRefusal(node, project);
      if (refused) throw HttpError.conflict(`node ${node.name}: ${refused}`, { reason: 'node_settings' });
    } else {
      const capable = this.capable()
        .filter((n) => n.status === 'ready')
        .sort((a, b) => a.name.localeCompare(b.name));
      const ready = capable.filter((n) => this.terminalRefusal(n, project) === null);
      if (!ready[0]) {
        const why = capable.map((n) => `${n.name}: ${this.terminalRefusal(n, project)}`).join('; ');
        throw HttpError.conflict(
          `no ready node ${capable.length ? `takes workspace terminals (${why})` : `supports terminals (protocol ${TERMINAL_PROTOCOL})`}`,
          { reason: 'node_unavailable' },
        );
      }
      node = ready[0];
    }
    // The terminal's provider account (task 496): node logins are locked and mounted by the node, vault-backed ones
    // reach the shell through the session env below.
    let account: { id: string; name: string; provider: Provider; node_login: boolean } | undefined;
    if (req.account) {
      const found = this.deps.repos.accounts?.get(req.account) ?? this.deps.repos.accounts?.getByName(req.account);
      if (!found) throw HttpError.notFound(`account ${req.account} not found`);
      if (found.allowed_projects.length > 0 && !found.allowed_projects.includes(project.id)) {
        throw new HttpError(403, 'forbidden', `account ${found.name} is not allowed for project ${project.slug}`);
      }
      account = { id: found.id, name: found.name, provider: found.provider, node_login: found.secret === null };
    }
    const repos = this.deps.repos.repos.list(project.id).map(runStartRepo);
    const id = this.deps.newId();
    const tokenName = terminalToken(id);
    let env: Record<string, string> = {};
    try {
      env = (await this.deps.git?.issue(project.id, project.slug, repos, tokenName)) ?? {};
    } catch (err) {
      // Best effort like runs: public repos still clone; a private one fails visibly on the node.
      this.deps.log?.('terminal git credentials could not be issued', {
        terminal_id: id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (account && !account.node_login) {
      env = { ...env, ...this.deps.accountEnv?.(account.id, project.id) };
    }
    if (this.deps.readProxy) env = { ...env, ...sessionReadProxyEnv(this.deps.readProxy, id, project.id) };
    // The node's mounts and env of scope mode `terminal` (task VM-222). Secret-backed env goes with the session env as
    // its lowest layer (only secrets scoped to the project); plain env and mounts go on the open message.
    const nodeMounts = runNodeMounts(node, terminalScope(project));
    if (nodeMounts.secret_env.length) {
      env = { ...this.deps.nodeSecretEnv?.(nodeMounts.secret_env, project.id), ...env };
    }
    const session: WorkspaceSession = {
      id,
      project_id: project.id,
      node_id: node.id,
      slug: project.slug,
      tokenName,
      env,
      opening: { actor, user: req.user ?? null },
    };
    this.workspaces.set(id, session);
    const branch = `vibem/term-${id.toLowerCase()}`;
    const terminal = {
      id,
      kind: 'workspace' as const,
      run_id: null,
      container: null,
      user: req.user ?? null,
      cols: req.cols ?? 80,
      rows: req.rows ?? 24,
      idle_minutes: req.idle_minutes ?? TERMINAL_IDLE_MINUTES,
      workspace: {
        project_id: project.id,
        project_slug: project.slug,
        branch,
        repos,
        memory_mb: req.memory_mb ?? WORKSPACE_TERMINAL_MEMORY_MB,
        ...(account ? { account } : {}),
        ...(nodeMounts.node_mounts ? { node_mounts: nodeMounts.node_mounts } : {}),
        ...(nodeMounts.node_env ? { node_env: nodeMounts.node_env } : {}),
      },
      network: this.network(project.id, true),
    };
    // Before the node hears of it (VM-2482): should its answer get lost, or this master restart, the terminal is known
    // when the node lists it, asks for its credentials or reports its end.
    this.deps.events?.publish({
      type: 'terminal.opening',
      actor,
      project_id: project.id,
      node_id: node.id,
      summary: `workspace terminal requested on ${node.name}`,
      data: { terminal_id: id, kind: 'workspace', user: req.user ?? null, branch },
    });
    let res: NodeTerminal;
    try {
      res = (await this.deps.nodes.terminal(node.id, { type: 'terminal.open', terminal })) as NodeTerminal;
    } catch (err) {
      // Without an answer it may still open: it keeps its tokens until the node's lists miss it for long.
      if (unanswered(err)) session.env = null;
      else this.endWorkspace(id);
      throw err;
    }
    session.env = null;
    delete session.opening;
    return this.opened(node, res, actor, req.user ?? null);
  }

  /**
   * The network of a container a node starts for a project's terminal (task 491): the project's dev network policy
   * like its dev runs (the prompt builder's "no network" narrows `full` to the allowlist the same way). The owner's
   * workspace terminals get full egress unless `terminal.network: project` (task 513); run terminals always follow
   * the project.
   */
  private network(projectId: string, workspace = false): TerminalNetwork {
    const project = this.deps.repos.projects.get(projectId);
    const config = resolveConfig({
      global: (this.deps.repos.config?.get()?.data ?? {}) as ConfigOverrides,
      project: (project?.config_overrides ?? {}) as ConfigOverrides,
    }).config;
    const configured = config.network.dev;
    const provider = this.deps.devProvider?.(projectId) ?? 'claude';
    if (workspace && config.terminal.network === 'full') {
      return { policy: 'full', allow: [...configured.allow], provider };
    }
    const policy =
      config.prompt_builder.dev.forbid.includes('network') && configured.policy === 'full'
        ? 'allowlist'
        : configured.policy;
    return { policy, allow: [...configured.allow], provider };
  }

  /**
   * A run ended (task 490): its terminals go — a session shell's container would otherwise idle on a worktree that is
   * no longer the run's. Best effort; a node that does not answer reaps them after their idle time.
   */
  async closeRun(runId: string, actor = 'system'): Promise<string[]> {
    const run = this.deps.repos.runs.get(runId);
    if (!run?.node_id || !this.capable().some((n) => n.id === run.node_id)) return [];
    let listed: NodeTerminal[];
    try {
      listed = await this.ask(run.node_id);
    } catch {
      return [];
    }
    const closed: string[] = [];
    for (const t of listed.filter((x) => x.run_id === runId)) {
      try {
        await this.close(t.id, actor);
        closed.push(t.id);
      } catch {
        // gone meanwhile
      }
    }
    return closed;
  }

  /** A workspace terminal ended: forget it and revoke its git tokens (best effort). */
  private endWorkspace(id: string): void {
    const s = this.workspaces.get(id);
    if (!s) return;
    this.workspaces.delete(id);
    this.deps.readProxy?.revoke(id);
    void this.deps.git?.revoke(s.slug, s.tokenName).catch((err: unknown) =>
      this.deps.log?.('terminal git tokens could not be revoked', {
        terminal_id: id,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }

  /**
   * The terminals of a node. Every `terminal.list` of the master goes through here: whoever asks, the answer also
   * brings the ends of workspace terminals, which are merged (task 495; a restarted master rebuilds the session from
   * the audit trail, task 498) and confirmed to the node with the next request.
   */
  private async ask(nodeId: string): Promise<NodeTerminal[]> {
    const ack = [...(this.unconfirmed.get(nodeId) ?? [])];
    const res = (await this.deps.nodes.terminal(nodeId, { type: 'terminal.list', ack })) as {
      terminals?: NodeTerminal[];
      ended?: TerminalReport[];
      kept?: TerminalReport[];
    };
    for (const report of ack) this.unconfirmed.get(nodeId)?.delete(report);
    for (const k of res.kept ?? []) {
      this.once(nodeId, k.report, () => {
        const s = this.recover(k.id, nodeId);
        if (s) this.kept(s, k.pushed ?? [], k.errors ?? []);
      });
    }
    for (const e of res.ended ?? []) {
      this.once(nodeId, e.report, () => {
        const s = this.recover(e.id, nodeId);
        if (s) this.ended(s, e.pushed ?? [], e.errors ?? [], s.closer ?? 'system');
      });
    }
    const terminals = res.terminals ?? [];
    this.track(nodeId, terminals);
    return terminals;
  }

  /** Handles a node's report unless this process did already, and has it confirmed; not when handling it fails. */
  private once(nodeId: string, report: string | undefined, handle: () => void): void {
    if (report === undefined) return handle();
    if (!this.seen.has(report)) {
      handle();
      this.seen.add(report);
      if (this.seen.size > SEEN_REPORTS) this.seen.delete(this.seen.values().next().value!);
    }
    const unconfirmed = this.unconfirmed.get(nodeId) ?? new Set();
    this.unconfirmed.set(nodeId, unconfirmed.add(report));
  }

  /** Follows a node's workspace terminals: takes on those of a previous master process, forgets lost ones. */
  private track(nodeId: string, terminals: readonly NodeTerminal[]): void {
    const live = new Set(terminals.map((t) => t.id));
    for (const t of terminals) {
      this.where.set(t.id, nodeId);
      if (t.kind !== 'workspace' || this.workspaces.has(t.id) || this.unknown.has(t.id)) continue;
      if (!this.recover(t.id, nodeId)) this.unknown.add(t.id);
    }
    const node = this.deps.repos.nodes.get(nodeId);
    for (const t of terminals) {
      // Open after all, though the answer to its opening got lost (VM-2482).
      const s = this.workspaces.get(t.id);
      if (!node || !s?.opening || s.env !== null) continue;
      this.auditOpened(node, t, s.opening.actor, s.opening.user);
      delete s.opening;
    }
    const now = this.deps.now?.() ?? Date.now();
    for (const s of [...this.workspaces.values()]) {
      // One with credentials to fetch is being prepared or salvaged: not listed yet.
      if (s.node_id !== nodeId || s.env !== null) continue;
      if (live.has(s.id)) delete s.missingSince;
      else if (now - (s.missingSince ??= now) >= TERMINAL_MISSING_MS) this.endWorkspace(s.id);
    }
  }

  /** Every terminal on the connected nodes (a node that fails to answer is left out). */
  async list(): Promise<Terminal[]> {
    const out: Terminal[] = [];
    for (const node of this.capable()) {
      try {
        for (const t of await this.ask(node.id)) out.push(this.view(node, t));
      } catch {
        // an outdated or busy node: its terminals are not listed this time
      }
    }
    return out;
  }

  async get(id: string): Promise<Terminal> {
    const found = (await this.list()).find((t) => t.id === id);
    if (!found) throw HttpError.notFound('terminal not found');
    return found;
  }

  /** The node holding a terminal (asks the nodes when the master does not know it). */
  async nodeOf(id: string): Promise<string> {
    const known = this.where.get(id);
    if (known) return known;
    await this.list();
    const found = this.where.get(id);
    if (!found) throw HttpError.notFound('terminal not found');
    return found;
  }

  /** The commands typed in a terminal's shell (task 497; bash terminals of nodes that support it, else none). */
  async history(id: string): Promise<{ lines: string[] }> {
    const nodeId = await this.nodeOf(id);
    try {
      const res = (await this.deps.nodes.terminal(nodeId, { type: 'terminal.history', id })) as { lines?: string[] };
      return { lines: res.lines ?? [] };
    } catch (err) {
      if (err instanceof HttpError && err.statusCode === 404) throw err;
      // An older node without terminal.history: no history rather than an error.
      return { lines: [] };
    }
  }

  async close(id: string, actor: string): Promise<{ ok: true }> {
    const nodeId = await this.nodeOf(id);
    // Before the wait: the end may also come as a report, now or after this request timed out.
    const workspace = this.recover(id, nodeId);
    if (workspace) workspace.closer = actor;
    const res = (await this.deps.nodes.terminal(nodeId, { type: 'terminal.close', id })) as {
      closed?: boolean;
      kept?: boolean;
    } & Omit<TerminalReport, 'id'>;
    this.where.delete(id);
    // Ended before: what it pushed comes as a report, its tokens stay until then.
    if (!res.closed) throw HttpError.notFound('terminal not found');
    const pushed = res.pushed ?? [];
    const errors = res.errors ?? [];
    this.once(nodeId, res.report, () => {
      if (workspace) {
        if (res.kept) this.kept(workspace, pushed, errors);
        else this.ended(workspace, pushed, errors, actor);
        return;
      }
      this.deps.events?.publish({
        type: 'terminal.closed',
        actor,
        node_id: nodeId,
        summary: `terminal ${id} closed`,
        data: { terminal_id: id, pushed, errors },
      });
    });
    return { ok: true };
  }

  /**
   * A workspace terminal ended (closed, shell exited, reaped): audit what it pushed, revoke its git tokens and — with
   * `terminal.merge: auto` (the default) — merge its branch into `merge_to` like a chat (decision 66, task 495).
   */
  private ended(s: WorkspaceSession, pushed: TerminalPush['pushed'], errors: string[], actor: string): void {
    this.endWorkspace(s.id);
    // Commits made outside the terminal branch (VM-2891) may be a dropped try: saved and named, never merged by themselves.
    const own = pushed.filter((p) => !isStrayBranch(p.branch));
    const auto = own.some((p) => p.commits > 0) && this.mergeMode(s.project_id) === 'auto' && this.deps.merge;
    this.deps.events?.publish({
      type: 'terminal.closed',
      actor,
      project_id: s.project_id,
      node_id: s.node_id,
      summary: pushed.length
        ? `terminal ${s.id} ended; pushed ${pushed.map((p) => `${p.branch} of ${p.repo} (${p.commits} commit${p.commits === 1 ? '' : 's'}${isStrayBranch(p.branch) ? ' made outside the terminal branch, not merged' : ''})`).join(', ')}${auto ? '; merging' : ''}`
        : `terminal ${s.id} ended`,
      data: { terminal_id: s.id, pushed, errors, merge: auto ? 'auto' : 'manual' },
    });
    if (auto) {
      try {
        this.deps.merge!({ id: s.id, project_id: s.project_id, node_id: s.node_id, pushed: own });
      } catch (err) {
        this.deps.log?.('terminal merge failed', {
          terminal_id: s.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /**
   * A node could not save all work of a closed or salvaged workspace terminal and keeps its checkout (VM-2274,
   * VM-2300). The terminal stays open in the audit trail, so the node's next try gets credentials again
   * ({@link adopt}); its tokens go until then. What was pushed merges when the terminal ends. The owner hears of it once.
   */
  private kept(s: WorkspaceSession, pushed: TerminalPush['pushed'], errors: string[]): void {
    this.endWorkspace(s.id);
    const inbox = this.deps.repos.inbox;
    const key = `terminal-kept:${s.id}`;
    if (!inbox || inbox.list({ project_id: s.project_id }).some((i) => i.dedup_key === key)) return;
    const title = `Work of terminal ${s.id} not saved yet`;
    const item = inbox.create({
      project_id: s.project_id,
      type: 'node',
      title,
      context: [
        `Node ${this.deps.repos.nodes.get(s.node_id)?.name ?? s.node_id} could not save all work of this workspace terminal when it ended:`,
        ...errors.map((e) => `- ${e}`),
        ...(pushed.length ? [`Pushed so far: ${pushed.map((p) => `${p.branch} of ${p.repo}`).join(', ')}.`] : []),
        'The checkout stays on the node, which tries again every hour and on its next start. 7 days after the first failure it is removed.',
      ]
        .join('\n')
        .slice(0, 20_000),
      created_by: 'system',
      dedup_key: key,
    });
    this.deps.events?.publish({
      type: 'inbox.created',
      actor: 'system',
      project_id: s.project_id,
      summary: title,
      data: item as unknown as JsonObject,
    });
  }

  private mergeMode(projectId: string): 'auto' | 'manual' {
    const project = this.deps.repos.projects.get(projectId);
    return resolveConfig({
      global: (this.deps.repos.config?.get()?.data ?? {}) as ConfigOverrides,
      project: (project?.config_overrides ?? {}) as ConfigOverrides,
    }).config.terminal.merge;
  }

  /**
   * Attaches to a terminal; `input` of the returned handle drops keystrokes while the terminal is not writable (a
   * run not taken over). Resolves once the node accepted the attach.
   */
  async attach(
    id: string,
    handlers: TunnelTerminalHandlers,
  ): Promise<TunnelTerminal & { readonly terminal: NodeTerminal }> {
    const nodeId = await this.nodeOf(id);
    const terminal = (await this.ask(nodeId)).find((t) => t.id === id);
    if (!terminal) {
      this.where.delete(id);
      throw HttpError.notFound('terminal not found');
    }
    const tunnel = await this.deps.nodes.tunnel(nodeId).terminal(id, handlers);
    return {
      terminal,
      input: (data) => {
        if (this.writable(terminal)) tunnel.input(data);
      },
      resize: (cols, rows) => tunnel.resize(cols, rows),
      ack: (bytes) => tunnel.ack(bytes),
      close: () => tunnel.close(),
    };
  }
}
