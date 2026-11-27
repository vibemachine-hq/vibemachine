/**
 * Built-in browser sessions (SPEC §14.1, task 165), master side: sessions live on nodes (the node is the source of
 * truth: `browser.list`); the master remembers which node holds a session to route closes and the CDP proxy, and
 * rebuilds that map from the nodes after a restart.
 */
import {
  API_PREFIX,
  type BrowserOpenRequest,
  type BrowserSession,
  type Node,
  type NodeBrowserSession,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { NodeService } from '../nodes/index.js';
import { BROWSER_PROTOCOL } from '../nodes/service.js';

export const BROWSER_DEFAULTS = { memory_mb: 1024, idle_minutes: 30 } as const;

export interface BrowserServiceDeps {
  repos: Pick<Repositories, 'projects' | 'nodes'>;
  nodes: Pick<NodeService, 'browser' | 'connectedNodes' | 'protocolOf'>;
  newId: () => string;
}

export const cdpPath = (id: string) => `${API_PREFIX}/browsers/${id}/cdp`;

export class BrowserService {
  private readonly where = new Map<string, string>();

  constructor(private readonly deps: BrowserServiceDeps) {}

  private view(node: Pick<Node, 'id' | 'name'>, s: NodeBrowserSession): BrowserSession {
    return { ...s, node_id: node.id, node_name: node.name, cdp_path: cdpPath(s.id) };
  }

  private capable(): Node[] {
    return this.deps.nodes.connectedNodes().filter((n) => (this.deps.nodes.protocolOf(n.id) ?? 0) >= BROWSER_PROTOCOL);
  }

  async open(projectRef: string, req: BrowserOpenRequest): Promise<BrowserSession> {
    const project = this.deps.repos.projects.resolve(projectRef);
    if (!project) throw HttpError.notFound('project not found');
    let node: Node | undefined;
    if (req.node) {
      node = this.deps.repos.nodes.get(req.node) ?? this.deps.repos.nodes.getByName(req.node);
      if (!node) throw HttpError.notFound(`node ${req.node} not found`);
    } else {
      node = this.capable()[0];
      if (!node) {
        throw HttpError.conflict('no connected node supports browser sessions (protocol 15)', {
          reason: 'node_unavailable',
        });
      }
    }
    const session = {
      id: this.deps.newId(),
      project_id: project.id,
      persistent: req.persistent ?? false,
      memory_mb: req.memory_mb ?? BROWSER_DEFAULTS.memory_mb,
      idle_minutes: req.idle_minutes ?? BROWSER_DEFAULTS.idle_minutes,
    };
    const res = (await this.deps.nodes.browser(node.id, { type: 'browser.open', session })) as NodeBrowserSession;
    this.where.set(res.id, node.id);
    return this.view(node, res);
  }

  /** Every session on the connected nodes (a node that fails to answer is left out). */
  async list(): Promise<BrowserSession[]> {
    const out: BrowserSession[] = [];
    for (const node of this.capable()) {
      try {
        const res = (await this.deps.nodes.browser(node.id, { type: 'browser.list' })) as {
          sessions?: NodeBrowserSession[];
        };
        for (const s of res.sessions ?? []) {
          this.where.set(s.id, node.id);
          out.push(this.view(node, s));
        }
      } catch {
        // an outdated or busy node: its sessions are not listed this time
      }
    }
    return out;
  }

  /** The node holding a session (asks the nodes when the master does not know it). */
  async nodeOf(id: string): Promise<string> {
    const known = this.where.get(id);
    if (known) return known;
    await this.list();
    const found = this.where.get(id);
    if (!found) throw HttpError.notFound('browser session not found');
    return found;
  }

  async close(id: string): Promise<{ ok: true }> {
    const nodeId = await this.nodeOf(id);
    const res = (await this.deps.nodes.browser(nodeId, { type: 'browser.close', id })) as { closed?: boolean };
    this.where.delete(id);
    if (!res.closed) throw HttpError.notFound('browser session not found');
    return { ok: true };
  }
}
