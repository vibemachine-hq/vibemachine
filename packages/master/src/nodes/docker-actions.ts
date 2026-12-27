/**
 * Container/image/volume actions (SPEC §17.28, task 233): authorisation against the node's last inventory report,
 * then a `docker.action` over the node channel. Rules:
 * - owner and global controllers: managed objects; unmanaged ones read-only (logs, inspect) unless the node opts in
 *   with the label `vibem.allow-unmanaged-control=true`;
 * - project controllers: managed objects labelled with their project;
 * - run tokens: containers of their own run (`vibem.run`); images and volumes its run built through its Docker proxy
 *   (`vibem.kind=test_stack`) or that an ended run of its project left behind (VM-884) — never a running run's, never
 *   unlabelled or another project's; chats only their own. An explicit `allow` of `nodes.images_rm`/`volumes_rm`
 *   widens it to the project's managed objects, a `deny` closes it.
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
import type { Readable } from 'node:stream';
import { VIBEM_LABELS } from '@vibem/shared';
import { TERMINAL_RUN_STATUSES, type Grant } from '../auth/tokens.js';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import type { NodeService } from './service.js';
import type { PermissionService } from '../auth/permissions.js';

/** Node label with which the owner allows actions on unmanaged objects of that node. */
export const ALLOW_UNMANAGED_LABEL = 'vibem.allow-unmanaged-control';

/** First node protocol with `logs.open` (task 258). */
export const LOGS_FOLLOW_PROTOCOL = 10;
/** Lines a follow starts with when the caller gives no `tail` (as the one-shot logs). */
const DEFAULT_LOG_TAIL = 200;

type Owned = { managed: boolean; project_id: string | null; kind?: string | null; labels?: Record<string, string> };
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
  /** Readable name: container name, first image tag (else 12-char id), volume name; else what the caller typed. */
  name: string;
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

/** First 12 hex digits of a Docker id (`sha256:` dropped), as `docker ps` shows it. */
const shortId = (id: string) => id.replace(/^sha256:/, '').slice(0, 12);

/** A node error with the resolved id (as Docker prints it, maybe `sha256:`-prefixed) replaced by the readable name. */
function readable(text: string, target: string, name: string): string {
  if (target === name) return text;
  const bare = target.replace(/^sha256:/, '');
  return text.split(target).join(name).split(bare).join(name);
}

export class DockerActionService {
  constructor(
    private readonly nodes: NodeService,
    private readonly events?: EventBus,
    /** `permissions.<role>` (task VM-898): a layer may give runs image/volume removal in their project. */
    private readonly permissions?: PermissionService,
    /** Runs, for a run token's image/volume removal (VM-884: its own run's or an ended run's); absent = own run only. */
    private readonly runs?: Pick<Repositories['runs'], 'get'>,
  ) {}

  /**
   * `GET …/logs?follow=true` (task 258): authorised like `container.logs`, then streamed from the node over the
   * tunnel (protocol ≥ 10). Resolves with the container's name and the log stream once the node opened it.
   */
  async followLogs(
    grant: Grant,
    req: { node: string; target: string; tail?: number },
  ): Promise<{ node_name: string; name: string; body: Readable }> {
    const node = this.nodes.load(req.node);
    const { found, target, name } = this.resolve(node, 'container', req.target);
    const allowUnmanaged = this.authorize(grant, node, 'container', { ...req, action: 'container.logs' }, found, true);
    this.nodes.connectionCheck(node.id, LOGS_FOLLOW_PROTOCOL, 'log follow');
    try {
      const body = await this.nodes.tunnel(node.id).logs({
        container: target,
        tail: req.tail ?? DEFAULT_LOG_TAIL,
        ...(allowUnmanaged ? { allowUnmanaged: true } : {}),
      });
      return { node_name: node.name, name, body };
    } catch (err) {
      if (err instanceof HttpError && err.statusCode === 404) {
        throw HttpError.notFound(`container not found on node ${node.name}`);
      }
      if (err instanceof HttpError) throw new HttpError(err.statusCode, err.code, readable(err.message, target, name));
      throw err;
    }
  }

  /** The inventory object a request refers to (id, unique id prefix, name/tag), with its id and readable name. */
  private resolve(node: Node, kind: Kind, ref: string) {
    const inv = this.nodes.inventory(node.id).inventory;
    let found: (Owned & { run_id?: string | null }) | undefined;
    let target = ref;
    let name = ref;
    if (inv) {
      if (kind === 'container') {
        const c = findContainer(inv.containers, ref);
        if (c) [found, target, name] = [c, c.id, c.name || shortId(c.id)];
      } else if (kind === 'image') {
        const i = findImage(inv.images, ref);
        if (i) [found, target, name] = [i, i.id, i.tags[0] ?? shortId(i.id)];
      } else {
        const v: InventoryVolume | undefined = inv.volumes.find((x) => x.name === ref);
        if (v) [found, target, name] = [v, v.name, v.name];
      }
    }
    return { found, target, name };
  }

  async perform(grant: Grant, actor: string, req: DockerActionRequest): Promise<DockerActionResponse> {
    const node = this.nodes.load(req.node);
    const kind = req.action.split('.')[0] as Kind;
    const { found, target, name } = this.resolve(node, kind, req.target);
    const readOnly = READ_ONLY.has(req.action);
    const allowUnmanaged = this.authorize(grant, node, kind, req, found, readOnly);
    if (req.action === 'image.rm' && !req.force) {
      // The node removes an image by its id, with every name it has: whoever named one of several must mean them all.
      const tags = findImage(this.nodes.inventory(node.id).inventory?.images ?? [], req.target)?.tags ?? [];
      if (tags.length > 1 && (tags.includes(req.target) || tags.includes(`${req.target}:latest`))) {
        throw HttpError.conflict(
          `image ${req.target} has ${tags.length} tags (${tags.join(', ')}): remove it by its id, or use --force`,
        );
      }
    }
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
      const text = readable(res.error?.message ?? 'the node could not perform the action', target, name);
      if (code === 'not_found') throw HttpError.notFound(`${kind} not found on node ${node.name}`);
      if (code === 'conflict') {
        if (req.action === 'container.rm' && /is running/i.test(text)) {
          throw HttpError.conflict(`container ${name} is running (use --force)`);
        }
        throw HttpError.conflict(text);
      }
      if (code === 'forbidden') {
        const hint = /not managed/.test(text)
          ? ` (read-only; set the node label ${ALLOW_UNMANAGED_LABEL}=true to allow)`
          : '';
        throw new HttpError(403, 'forbidden', `${text}${hint}`);
      }
      throw new HttpError(502, 'unavailable', text, { reason: code });
    }
    if (!readOnly) {
      this.events?.publish({
        type: 'docker.action',
        actor,
        ...(found?.project_id ? { project_id: found.project_id } : {}),
        node_id: node.id,
        // The readable name, as `vibem container ls` shows it (task 262); never a 64-hex id.
        summary: `${req.action.replace('.', ' ')} ${/^(sha256:)?[0-9a-f]{64}$/i.test(name) ? shortId(name) : name} on ${node.name}`,
        data: { node_id: node.id, action: req.action, target, name, force: req.force === true },
      });
    }
    return { node_id: node.id, node_name: node.name, action: req.action, target, name, result: res.result ?? {} };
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
      const cap = kind === 'image' ? 'nodes.images_rm' : kind === 'volume' ? 'nodes.volumes_rm' : null;
      if (cap) {
        const p = this.permissions;
        // An explicit allow: like a project controller's, managed objects of its own project; a deny throws its 403.
        if (p?.overrideFor(p.subjectOf(grant), cap)) {
          if (!found?.managed || found.project_id !== grant.project) throw unknown();
          return false;
        }
        this.authorizeRunCleanup(grant, kind, found, unknown);
        return false;
      }
      if (!found?.managed || found.project_id !== grant.project) throw unknown();
      if (found.run_id !== grant.run) {
        throw new HttpError(403, 'forbidden', 'run tokens may only act on containers of their own run');
      }
      return false;
    }
    throw new HttpError(403, 'forbidden', `this endpoint is not available to ${grant.kind} tokens`);
  }

  /**
   * The shipped scope of `nodes.images_rm`/`volumes_rm` for runs (VM-884, SPEC §12.1): an image or volume a run built
   * through its Docker proxy (`vibem.kind=test_stack` + `vibem.run`), of its own run or of an ended run of its project;
   * chats only their own.
   */
  private authorizeRunCleanup(
    grant: Extract<Grant, { kind: 'run' }>,
    kind: Kind,
    found: (Owned & { run_id?: string | null }) | undefined,
    unknown: () => HttpError,
  ): void {
    if (!found?.managed || found.project_id !== grant.project) throw unknown();
    const owner = found.labels?.[VIBEM_LABELS.run] ?? found.run_id ?? null;
    const what = `${kind}s`;
    if (!owner || found.kind !== 'test_stack') {
      throw new HttpError(
        403,
        'forbidden',
        `run tokens remove only ${what} a run built through its Docker proxy (labelled vibem.run, vibem.kind=test_stack)`,
      );
    }
    if (owner === grant.run) return;
    const self = this.runs?.get(grant.run);
    if (!self || self.mode === 'chat') {
      throw new HttpError(403, 'forbidden', `this session removes only the ${what} of its own run`);
    }
    const other = this.runs?.get(owner);
    if (!other || other.project_id !== grant.project) throw unknown();
    if (!TERMINAL_RUN_STATUSES.has(other.status)) {
      throw new HttpError(403, 'forbidden', `the ${kind} belongs to run ${owner}, which is still running`);
    }
  }
}
