/**
 * Terminals (SPEC §14.1, task 480), master side: terminals live on nodes (the node is the source of truth:
 * `terminal.list`); the master routes opens, closes and attaches, decides whether input is accepted, and audits.
 * A run's terminal accepts input only while the run is taken over (§6.6) — checked for every input frame, so a
 * release turns an attached terminal read-only at once. Plain container terminals are writable.
 */
import {
  API_PREFIX,
  TERMINAL_IDLE_MINUTES,
  type Node,
  type NodeTerminal,
  type Terminal,
  type TerminalOpenRequest,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import { ALLOW_UNMANAGED_LABEL } from '../nodes/docker-actions.js';
import type { NodeService } from '../nodes/index.js';
import { TERMINAL_PROTOCOL } from '../nodes/service.js';
import type { TunnelTerminal, TunnelTerminalHandlers } from '../nodes/tunnel.js';

export interface TerminalServiceDeps {
  repos: Pick<Repositories, 'nodes' | 'runs'>;
  nodes: Pick<NodeService, 'terminal' | 'connectedNodes' | 'protocolOf' | 'tunnel'>;
  events?: Pick<EventBus, 'publish'>;
  newId: () => string;
}

export const attachPath = (id: string) => `${API_PREFIX}/terminals/${id}/attach`;

const ACTIVE = new Set(['queued', 'starting', 'running', 'idle']);

export class TerminalService {
  private readonly where = new Map<string, string>();

  constructor(private readonly deps: TerminalServiceDeps) {}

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

  async open(req: TerminalOpenRequest, actor: string): Promise<Terminal> {
    let node: Node;
    let runId: string | null = null;
    if (req.kind === 'run') {
      const run = this.deps.repos.runs.get(req.run!.toUpperCase());
      if (!run) throw HttpError.notFound('run not found');
      if (!ACTIVE.has(run.status) || !run.node_id) {
        throw HttpError.conflict('the run has no live environment (it is not running on a node)', {
          reason: 'run_not_active',
        });
      }
      if (run.runtime === 'host') {
        throw HttpError.conflict('terminals into host-runtime runs come with the host terminals (task 482)', {
          reason: 'node_unsupported',
        });
      }
      node = this.node(run.node_id);
      runId = run.id;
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
      user: req.user ?? null,
      cols: req.cols ?? 80,
      rows: req.rows ?? 24,
      idle_minutes: req.idle_minutes ?? TERMINAL_IDLE_MINUTES,
      ...(req.kind === 'container' && node.labels[ALLOW_UNMANAGED_LABEL] === 'true' ? { allow_unmanaged: true } : {}),
    };
    const res = (await this.deps.nodes.terminal(node.id, { type: 'terminal.open', terminal })) as NodeTerminal;
    this.where.set(res.id, node.id);
    this.deps.events?.publish({
      type: 'terminal.opened',
      actor,
      ...(res.project_id ? { project_id: res.project_id } : {}),
      ...(res.run_id ? { run_id: res.run_id } : {}),
      node_id: node.id,
      summary: `terminal in ${res.container} on ${node.name}`,
      data: { terminal_id: res.id, kind: res.kind, container: res.container, user: req.user ?? null },
    });
    return this.view(node, res);
  }

  /** Every terminal on the connected nodes (a node that fails to answer is left out). */
  async list(): Promise<Terminal[]> {
    const out: Terminal[] = [];
    for (const node of this.capable()) {
      try {
        const res = (await this.deps.nodes.terminal(node.id, { type: 'terminal.list' })) as {
          terminals?: NodeTerminal[];
        };
        for (const t of res.terminals ?? []) {
          this.where.set(t.id, node.id);
          out.push(this.view(node, t));
        }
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

  async close(id: string, actor: string): Promise<{ ok: true }> {
    const nodeId = await this.nodeOf(id);
    const res = (await this.deps.nodes.terminal(nodeId, { type: 'terminal.close', id })) as { closed?: boolean };
    this.where.delete(id);
    if (!res.closed) throw HttpError.notFound('terminal not found');
    this.deps.events?.publish({
      type: 'terminal.closed',
      actor,
      node_id: nodeId,
      summary: `terminal ${id} closed`,
      data: { terminal_id: id },
    });
    return { ok: true };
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
    const listed = (await this.deps.nodes.terminal(nodeId, { type: 'terminal.list' })) as {
      terminals?: NodeTerminal[];
    };
    const terminal = listed.terminals?.find((t) => t.id === id);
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
