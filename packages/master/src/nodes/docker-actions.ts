/**
 * Container/image/volume actions (SPEC §17.28, task 233): authorisation against the node's last inventory report,
 * then a `docker.action` over the node channel. Rules:
 * - owner and global controllers: managed objects; unmanaged ones read-only (logs, inspect) unless the node opts in
 *   with the label `vibem.allow-unmanaged-control=true`;
 * - project controllers: managed objects labelled with their project;
 * - run tokens: only containers of their own run (`vibem.run`), no images/volumes.
 * Changes are audited as `docker.action` events.
 */
import type {
  DockerActionName,
  InventoryContainer,
  InventoryImage,
  InventoryVolume,
  Node,
  NodeDockerActionMessage,
} from '@vibem/shared';
import type { Grant } from '../auth/tokens.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import type { NodeService } from './service.js';

/** Node label with which the owner allows actions on unmanaged objects of that node. */
export const ALLOW_UNMANAGED_LABEL = 'vibem.allow-unmanaged-control';

type Owned = { managed: boolean; project_id: string | null };
type Kind = 'container' | 'image' | 'volume';

export interface DockerActionRequest {
  node: string;
  action: DockerActionName;
  target: string;
  tail?: number;
  force?: boolean;
}

export interface DockerActionResponse {
  node_id: string;
  node_name: string;
  action: DockerActionName;
  /** The resolved object (container/image id or volume name). */
  target: string;
  result: Record<string, unknown>;
}

const READ_ONLY = new Set<DockerActionName>(['container.logs', 'container.inspect']);

/** Finds a container by id, unique id prefix (≥ 4 chars) or name (with or without a leading `/`). */
function findContainer(list: InventoryContainer[], ref: string): InventoryContainer | undefined {
  const name = ref.replace(/^\//, '');
  return (
    list.find((c) => c.id === ref || c.name === name) ?? uniquePrefix(list, ref, (c) => c.id.replace(/^sha256:/, ''))
  );
}

function findImage(list: InventoryImage[], ref: string): InventoryImage | undefined {
  const tagged = ref.includes(':') || ref.includes('@') ? ref : `${ref}:latest`;
  return (
    list.find((i) => i.id === ref || i.tags.includes(ref) || i.tags.includes(tagged)) ??
    uniquePrefix(list, ref.replace(/^sha256:/, ''), (i) => i.id.replace(/^sha256:/, ''))
  );
}

function uniquePrefix<T>(list: T[], ref: string, id: (x: T) => string): T | undefined {
  if (ref.length < 4 || !/^[0-9a-f]+$/i.test(ref)) return undefined;
  const hits = list.filter((x) => id(x).startsWith(ref.toLowerCase()));
  return hits.length === 1 ? hits[0] : undefined;
}

export class DockerActionService {
  constructor(
    private readonly nodes: NodeService,
    private readonly events?: EventBus,
  ) {}

  async perform(grant: Grant, actor: string, req: DockerActionRequest): Promise<DockerActionResponse> {
    const node = this.nodes.load(req.node);
    const kind = req.action.split('.')[0] as Kind;
    const inv = this.nodes.inventory(node.id).inventory;
    let found: (Owned & { run_id?: string | null }) | undefined;
    let target = req.target;
    if (inv) {
      if (kind === 'container') {
        const c = findContainer(inv.containers, req.target);
        if (c) [found, target] = [c, c.id];
      } else if (kind === 'image') {
        const i = findImage(inv.images, req.target);
        if (i) [found, target] = [i, i.id];
      } else {
        const v: InventoryVolume | undefined = inv.volumes.find((x) => x.name === req.target);
        if (v) [found, target] = [v, v.name];
      }
    }
    const readOnly = READ_ONLY.has(req.action);
    const allowUnmanaged = this.authorize(grant, node, kind, req, found, readOnly);
    const message: Omit<NodeDockerActionMessage, 'type' | 'request_id'> = {
      action: req.action,
      target,
      ...(req.tail !== undefined ? { tail: req.tail } : {}),
      ...(req.force ? { force: true } : {}),
      ...(allowUnmanaged ? { allow_unmanaged: true } : {}),
    };
    const res = await this.nodes.dockerAction(node.id, message);
    if (!res.ok) {
      const code = res.error?.code ?? 'failed';
      const text = res.error?.message ?? 'the node could not perform the action';
      if (code === 'not_found') throw HttpError.notFound(`${kind} not found on node ${node.name}`);
      if (code === 'conflict') throw HttpError.conflict(text);
      if (code === 'forbidden') throw new HttpError(403, 'forbidden', text);
      throw new HttpError(502, 'unavailable', text, { reason: code });
    }
    if (!readOnly) {
      this.events?.publish({
        type: 'docker.action',
        actor,
        ...(found?.project_id ? { project_id: found.project_id } : {}),
        node_id: node.id,
        summary: `${req.action.replace('.', ' ')} ${req.target} on ${node.name}`,
        data: { node_id: node.id, action: req.action, target, force: req.force === true },
      });
    }
    return { node_id: node.id, node_name: node.name, action: req.action, target, result: res.result ?? {} };
  }

  /** Throws 403/404 unless the grant may perform the action; returns whether unmanaged objects are allowed. */
  private authorize(
    grant: Grant,
    node: Node,
    kind: Kind,
    req: DockerActionRequest,
    found: (Owned & { run_id?: string | null }) | undefined,
    readOnly: boolean,
  ): boolean {
    if (grant.kind === 'owner' || (grant.kind === 'controller' && grant.project === null)) {
      const nodeOptIn = node.labels[ALLOW_UNMANAGED_LABEL] === 'true';
      if (found && !found.managed && !readOnly && !nodeOptIn) {
        throw new HttpError(
          403,
          'forbidden',
          `${kind} ${req.target} is not managed by VibeMachine (read-only; set the node label ${ALLOW_UNMANAGED_LABEL}=true to allow)`,
        );
      }
      return readOnly || nodeOptIn;
    }
    // Project-confined tokens act only on objects the master knows from the inventory (no blind requests).
    const unknown = () => HttpError.notFound(`${kind} not found on node ${node.name}`);
    if (grant.kind === 'controller') {
      if (!found?.managed || found.project_id !== grant.project) throw unknown();
      return false;
    }
    if (grant.kind === 'run') {
      if (kind !== 'container') {
        throw new HttpError(403, 'forbidden', 'run tokens may only act on containers of their own run');
      }
      if (!found?.managed || found.project_id !== grant.project) throw unknown();
      if (found.run_id !== grant.run) {
        throw new HttpError(403, 'forbidden', 'run tokens may only act on containers of their own run');
      }
      return false;
    }
    throw new HttpError(403, 'forbidden', `this endpoint is not available to ${grant.kind} tokens`);
  }
}
