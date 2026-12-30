import {
  TEST_NODE_RUN_LABEL,
  buildIdent,
  filtersOf,
  publishedImage,
  routes,
  type JsonObject,
  type Node,
  type Run,
  type NodeToolChange,
  type PruneRequest,
} from '@vibem/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import { HttpError } from '../errors.js';
import { DockerActionService, type DockerActionRequest, type NodeService } from '../nodes/index.js';
import type { EventBus } from '../events/index.js';
import type { JobService } from '../jobs/index.js';
import type { DeviceService } from '../nodes/devices.js';
import type { TestDeviceService } from '../nodes/test-devices.js';
import type { PruneParams } from '../nodes/prune.js';
import type { Principal } from '../auth/routes.js';
import type { InboxService } from '../inbox/service.js';
import { actorOf } from './actor.js';
import { sendJoinTokenToInbox, viaOwnerInbox } from './token-inbox.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';
import { TOOLS_PROTOCOL } from '../nodes/service.js';
import { autoUpdateState, refusedForProtocol, withUpdateJob, type MasterBuild } from '../nodes/auto-update.js';
import type { NodeUpdates } from '../nodes/node-update.js';
import { packagesUpdateJob } from '../nodes/packages-update.js';
import { ENDED_RUN_STATUSES } from '../runs/service.js';
import {
  conformanceEnabled,
  pinnedVersions,
  reportConformance,
  resolveToolOffers,
  toolUpdateJob,
} from '../tools/updates.js';
import { preinstallFailures, toolCatalog } from '../tools/preinstall.js';
import type { Repositories } from '../db/index.js';
import { nodeRunResources } from '../runs/resources.js';
import { nodeProblems } from '../nodes/problems.js';
import { NodeExecs } from '../nodes/exec.js';
import { bootstrapUrl, requestAddress, type BootstrapUrlInput, type RequestAddress } from '../nodes/bootstrap-url.js';
import { NODE_LOG_DEFAULT_TAIL, type NodeLogService } from '../nodes/node-log.js';
import type { NodeResourceHistory } from '../nodes/resource-history.js';
import type { LiveLogins } from '../auth/live-logins.js';
import { explicitPermission } from '../auth/permissions.js';
import { permissionOpens } from './owner-only.js';

/** `/nodes`, `/nodes/tokens`, `/nodes/join` and the node channel `/nodes/ws` (SPEC §3.3, API.md "Nodes"). */
export function registerNodeRoutes(
  api: FastifyInstance,
  deps: RegisterDeps & { repos: Pick<Repositories, 'config' | 'runs' | 'events' | 'jobs'> },
  nodes: NodeService,
  events?: EventBus,
  jobs?: JobService,
  /** The internal CA of the node channel (task 260); absent = no TLS. */
  ca?: () => { pem: string; fingerprint: string },
  /** The master's own build (node auto-update target, task VM-438); absent = no auto-update state. */
  build?: () => MasterBuild,
  /** The node's auto-update in flight (task VM-440). */
  autoUpdatePending?: (nodeId: string) => { version: string; commit: string; since: string } | null,
  /** Manual node updates (task VM-448); absent = no update state or route. */
  updates?: NodeUpdates,
  /** Commands on nodes (task VM-347); absent = no exec route. */
  execs?: NodeExecs,
  /** How new machines reach the master (task VM-408): the join command's address, picked like the bootstrap line. */
  address?: Omit<BootstrapUrlInput, keyof RequestAddress | 'certHosts'> & { certHosts?: () => string[] },
  /** The node agents' own logs (task VM-470); absent = empty logs. */
  logs?: NodeLogService,
  /** The owner's inbox: join tokens of the global controller go there (task VM-437); absent = 503 for it. */
  inbox?: () => InboxService | undefined,
  /** How placement counts a node's run memory (VM-1311, `runs_resources.memory`); absent = not shown. */
  memoryAccount?: (node: Node, active: readonly Run[]) => NonNullable<Node['runs_resources']>['memory'],
  /** "Finish and stop" of one run (VM-1713): a drain with `finish=1` asks it of each running task run on the node. */
  finishRun?: (run: Run, actor: string) => Promise<Run>,
  /** Ends the node channel with its token. */
  logins?: LiveLogins,
): void {
  const docker = new DockerActionService(nodes, events, api.permissions, deps.repos.runs);
  /** Enqueues a `docker.prune` job (task 247). */
  const prune = (nodeId: string, projectId: string | null, body: PruneRequest, principal: Principal | null) => {
    if (!jobs) throw new HttpError(503, 'unavailable', 'jobs are not available on this master');
    const params: PruneParams = {
      node_id: nodeId,
      project_id: projectId,
      containers: body.containers ?? true,
      images: body.images ?? true,
      volumes: body.volumes ?? false,
      dry_run: body.dry_run ?? true,
      ...(body.older_than_days ? { older_than_days: body.older_than_days } : {}),
      ...(body.only ? { only: body.only } : {}),
    };
    const { job } = jobs.enqueue({
      kind: 'docker.prune',
      scope: projectId ? 'project' : 'node',
      project_id: projectId,
      node_id: nodeId,
      params: params as unknown as JsonObject,
      max_attempts: 1,
      created_by: actorOf(principal),
    });
    return { job_id: job.id, job };
  };
  registerRoute(api, routes.pruneNode, deps, ({ params, body, principal }) =>
    prune(nodes.load(params.id).id, null, body, principal),
  );
  registerRoute(api, routes.pruneProject, deps, ({ params, body, principal }) => {
    const project = deps.repos.projects.resolve(params.id);
    if (!project) throw HttpError.notFound('project not found');
    let nodeId: string;
    if (body.node) nodeId = nodes.load(body.node).id;
    else {
      const inv = nodes.projectInventory(project.id);
      const ids = new Set([...inv.containers, ...inv.images, ...inv.volumes].map((o) => o.node_id));
      if (ids.size === 0) throw HttpError.conflict(`no node has containers, images or volumes of ${project.slug}`);
      if (ids.size > 1) throw HttpError.badRequest(`objects of ${project.slug} are on ${ids.size} nodes: pass node`);
      nodeId = [...ids][0]!;
    }
    return prune(nodeId, project.id, body, principal);
  });
  const act = (principal: Principal | null, req: DockerActionRequest) =>
    docker.perform(principal!.grant, actorOf(principal), req);
  const force = (q: { force?: 'true' | 'false' | undefined }) => (q.force === 'true' ? { force: true } : {});
  registerRoute(api, routes.getContainerLogs, deps, async ({ params, query, principal, reply }) => {
    const tail = query.tail !== undefined ? { tail: query.tail } : {};
    if (query.follow !== 'true') {
      return act(principal, { node: params.id, action: 'container.logs', target: params.container, ...tail });
    }
    // Streamed from the node over the tunnel (task 258); a client that goes away stops the node side.
    const f = await docker.followLogs(principal!.grant, { node: params.id, target: params.container, ...tail });
    reply.raw.once('close', () => f.body.destroy());
    reply
      .type('text/plain; charset=utf-8')
      .header('cache-control', 'no-store')
      .header('x-content-type-options', 'nosniff')
      .header('x-vibem-container', encodeURIComponent(f.name));
    return reply.send(f.body) as never;
  });
  // The node agent's own log (task VM-470): the stored buffer, or a live follow over the node channel.
  registerRoute(api, routes.getNodeLogs, deps, async ({ params, query, reply }) => {
    const node = nodes.load(params.id);
    if (query.follow !== 'true') {
      const why = nodes.nodeLogUnavailable(node.id);
      return {
        node_id: node.id,
        node_name: node.name,
        lines:
          logs?.list(node.id, {
            ...(query.tail ? { tail: query.tail } : {}),
            ...(query.level ? { level: query.level } : {}),
          }) ?? [],
        connected: nodes.connected(node.id),
        live: why === null,
        live_reason: why,
        received_at: logs?.receivedAt(node.id) ?? null,
      };
    }
    if (!logs) throw new HttpError(503, 'unavailable', 'node logs are not available on this master');
    const source = await nodes.followNodeLog(node.id, query.tail ?? NODE_LOG_DEFAULT_TAIL);
    const body = logs.redactStream(source, query.level);
    reply.raw.once('close', () => body.destroy());
    reply
      .type('application/x-ndjson; charset=utf-8')
      .header('cache-control', 'no-store')
      .header('x-content-type-options', 'nosniff');
    return reply.send(body) as never;
  });
  registerRoute(api, routes.inspectContainer, deps, ({ params, principal }) =>
    act(principal, { node: params.id, action: 'container.inspect', target: params.container }),
  );
  registerRoute(api, routes.stopContainer, deps, ({ params, principal }) =>
    act(principal, { node: params.id, action: 'container.stop', target: params.container }),
  );
  registerRoute(api, routes.restartContainer, deps, ({ params, principal }) =>
    act(principal, { node: params.id, action: 'container.restart', target: params.container }),
  );
  registerRoute(api, routes.removeContainer, deps, ({ params, query, principal }) =>
    act(principal, { node: params.id, action: 'container.rm', target: params.container, ...force(query) }),
  );
  registerRoute(api, routes.removeImage, deps, ({ params, query, principal }) =>
    act(principal, { node: params.id, action: 'image.rm', target: params.image, ...force(query) }),
  );
  registerRoute(api, routes.removeVolume, deps, ({ params, query, principal }) =>
    act(principal, { node: params.id, action: 'volume.rm', target: params.volume, ...force(query) }),
  );
  // Requests and live usage of the node's active runs (task 277), computed on read.
  // When each node entered its current status (its newest `node.status` event): the problems' `since` (task VM-469).
  const statusSince = (): Map<string, string> => {
    const out = new Map<string, string>();
    for (const e of deps.repos.events.list({ types: ['node.status'], limit: 500 })) {
      if (e.node_id && !out.has(e.node_id)) out.set(e.node_id, e.ts);
    }
    return out;
  };
  // The key of each run's first task (VM-704): the node's run rows name what they work on.
  const withTaskKeys = (
    rr: NonNullable<Node['runs_resources']>,
    active: readonly { id: string; task_ids: readonly string[] }[],
  ): NonNullable<Node['runs_resources']> => {
    const first = new Map(active.map((r) => [r.id, r.task_ids[0]]));
    return {
      ...rr,
      runs: rr.runs.map((r) => {
        const id = first.get(r.run_id);
        return { ...r, task_key: id ? (deps.repos.tasks.get(id)?.key ?? null) : null };
      }),
    };
  };
  const connectedAt = (id: string): string | null => {
    const at = nodes.helloAt(id);
    return at === null ? null : new Date(at).toISOString();
  };
  const withRuns = (node: Node, since: Map<string, string> = statusSince()): Node => {
    const active = (['queued', 'starting', 'running'] as const).flatMap((status) =>
      deps.repos.runs.list({ node_id: node.id, status }),
    );
    const live = nodes.liveBuild(node.id);
    const full: Node = {
      ...node,
      // Not `ready` before its agent connected once (VM-2375).
      status: nodes.shownStatus(node),
      runs_resources: withTaskKeys(
        { ...nodeRunResources(node, active), ...(memoryAccount ? { memory: memoryAccount(node, active) } : {}) },
        active,
      ),
      // The in-process node of a master+node master reports its memory as the master's (VM-600, VM-794).
      role: node.last_heartbeat?.agent_memory?.with_master ? 'master+node' : 'node',
      // The live connection (VM-26): its protocol and since when; null while not connected.
      protocol: nodes.protocolOf(node.id),
      connected_at: connectedAt(node.id),
      // The build it runs (VM-533): version + the commit of its hello.
      build: live ? buildIdent({ version: node.vibem_version, commit: live.commit }) : null,
      // Live from the node's hello (VM-257): the master stores no deploy targets.
      deploy_targets: nodes.deployTargetsInfo(node.id),
      // Auto-update target and state (task VM-438): the master's build, the node's hello and the image build jobs.
      ...(build
        ? {
            // follow_master (VM-1593): its node.update job is the update in flight, a failed one blocks the build.
            auto_update: withUpdateJob(
              {
                ...autoUpdateState({
                  node,
                  live,
                  refused: refusedForProtocol(node, nodes.mismatchOf(node.id)),
                  master: build(),
                }),
                in_progress: autoUpdatePending?.(node.id) ?? null,
              },
              updates?.latestJob(node.id) ?? null,
            ),
          }
        : {}),
      ...(updates ? { update: updates.state(node) } : {}),
    };
    return {
      ...full,
      problems: nodeProblems(full, {
        now: Date.now(),
        statusSince: since.get(node.id) ?? null,
        ...(build ? { masterVersion: build().version, masterCommit: build().commit } : {}),
      }),
    };
  };
  registerRoute(api, routes.listNodes, deps, ({ query, principal }) =>
    pageList(
      (() => {
        const since = statusSince();
        return nodes.list().map((n) => withRuns(n, since));
      })(),
      query,
      principal,
      {
        filters: filtersOf(routes.listNodes),
        sort: (n) => [n.name, n.id],
      },
    ),
  );
  registerRoute(api, routes.getNode, deps, ({ params }) => withRuns(nodes.load(params.id)));
  registerRoute(api, routes.updateNodeImage, deps, ({ params, body, principal }) => {
    if (!jobs || !updates) throw new HttpError(503, 'unavailable', 'node updates are not available on this master');
    return updates.enqueue(jobs, params.id, body, actorOf(principal));
  });
  registerRoute(api, routes.getNodeInventory, deps, ({ params }) => nodes.inventory(params.id));
  registerRoute(api, routes.getProjectContainers, deps, ({ params }) => {
    const project = deps.repos.projects.resolve(params.id);
    if (!project) throw HttpError.notFound('project not found');
    return nodes.projectInventory(project.id);
  });
  registerRoute(api, routes.wipeNodeAccounts, deps, ({ params }) => nodes.wipeAccounts(params.id));
  registerRoute(api, routes.nodeDiskGc, deps, ({ params, body }) => nodes.diskGc(params.id, body));
  registerRoute(api, routes.nodeDockerLeftovers, deps, ({ params, body, principal }) =>
    nodes.dockerLeftovers(params.id, body, actorOf(principal)),
  );
  registerRoute(api, routes.getNodeTools, deps, async ({ params }) => {
    const list = await nodes.tools(params.id);
    const failures = preinstallFailures(deps.repos, { id: list.node_id, name: list.node_name }, list.tools);
    return failures.length ? { ...list, failures } : list;
  });
  registerRoute(api, routes.getToolCatalog, deps, () => toolCatalog(deps.repos));
  registerRoute(api, routes.checkNodeTools, deps, ({ params, principal }) => {
    if (!jobs) throw new HttpError(503, 'unavailable', 'jobs are not available on this master');
    const node = nodes.load(params.id);
    nodes.connectionCheck(node.id, TOOLS_PROTOCOL, 'tool updates');
    const { job } = jobs.enqueue(toolUpdateJob(node.id, actorOf(principal)), { reuseActive: true });
    return { job_id: job.id, job };
  });
  // Update packages (task VM-489): tools + Nix of one node, or of every connected ready node.
  registerRoute(api, routes.updateNodePackages, deps, ({ params, body, principal }) => {
    if (!jobs) throw new HttpError(503, 'unavailable', 'jobs are not available on this master');
    const node = nodes.load(params.id);
    nodes.connectionCheck(node.id, TOOLS_PROTOCOL, 'package updates');
    const { job } = jobs.enqueue(packagesUpdateJob(node.id, actorOf(principal), body), { reuseActive: true });
    return { job_id: job.id, job };
  });
  registerRoute(api, routes.updateAllNodePackages, deps, ({ body, principal }) => {
    if (!jobs) throw new HttpError(503, 'unavailable', 'jobs are not available on this master');
    const queued = nodes
      .connectedNodes()
      .filter((n) => n.status === 'ready' && (nodes.protocolOf(n.id) ?? 0) >= TOOLS_PROTOCOL)
      .map((n) => jobs.enqueue(packagesUpdateJob(n.id, actorOf(principal), body), { reuseActive: true }).job);
    if (queued.length === 0) throw new HttpError(409, 'conflict', 'no ready node is connected');
    return { jobs: queued };
  });
  // A manual update/rollback resolves the tool's inbox offers the new current version made obsolete (task 286).
  const settleOffers = (change: NodeToolChange) => {
    if (deps.repos.inbox) {
      // Drift found by the update's conformance check (task 217) → inbox item.
      reportConformance(
        deps.repos as Pick<Repositories, 'inbox'>,
        events,
        { id: change.node_id, name: change.node_name },
        change,
      );
      resolveToolOffers(
        deps.repos as Pick<Repositories, 'inbox'>,
        events,
        { id: change.node_id, name: change.node_name },
        change.name,
        change.current,
      );
    }
    return change;
  };
  registerRoute(api, routes.updateNodeTool, deps, async ({ params, body, principal }) =>
    settleOffers(
      await nodes.changeTool(
        params.id,
        params.name,
        'update',
        body,
        actorOf(principal),
        pinnedVersions(deps.repos, params.name),
        conformanceEnabled(deps.repos),
      ),
    ),
  );
  registerRoute(api, routes.rollbackNodeTool, deps, async ({ params, body, principal }) =>
    settleOffers(await nodes.changeTool(params.id, params.name, 'rollback', body, actorOf(principal))),
  );
  // The owner-only runtime switches open to a role a config layer explicitly allows `nodes.update` (VM-917).
  registerRoute(api, routes.patchNode, deps, ({ params, body, ifMatch, principal, request }) =>
    nodes.patch(params.id, body, ifMatch, actorOf(principal), permissionOpens(request, 'nodes.update')),
  );
  // Commands on nodes (task VM-347): refusals come before a controller's root command asks the owner.
  registerRoute(
    api,
    routes.execNode,
    deps,
    ({ params, body, principal }) => {
      if (!execs) throw new HttpError(503, 'unavailable', 'commands on nodes are not available on this master');
      return execs.start(params.id, NodeExecs.input(body), actorOf(principal), body.wait);
    },
    {
      validate: ({ params, body, request }) => {
        // Root on the machine (`as: host`, VM-917): a config layer's explicit `nodes.host_exec` decides — deny → 403
        // even for the global controller, allow opens it to a role that reached the route by an explicit `nodes.exec`;
        // otherwise the owner and the global controller as before. The owner still confirms each controller call.
        if (body.as === 'host') {
          const grant = request.principal?.grant;
          const explicit = explicitPermission(request, 'nodes.host_exec');
          const legacy = grant?.kind === 'owner' || (grant?.kind === 'controller' && grant.project === null);
          if (!(explicit ?? legacy)) {
            throw new HttpError(403, 'forbidden', 'only the owner and the global controller run root commands', {
              reason: 'permission_denied',
              capability: 'nodes.host_exec',
            });
          }
        }
        execs?.check(params.id, NodeExecs.input(body));
      },
    },
  );
  // Cordon / uncordon (task VM-450): the owner's cordon stays until lifted; uncordon lifts any.
  registerRoute(api, routes.cordonNode, deps, ({ params, principal }) =>
    withRuns(nodes.cordon(params.id, actorOf(principal))),
  );
  registerRoute(api, routes.uncordonNode, deps, ({ params, principal }) =>
    withRuns(nodes.uncordon(params.id, actorOf(principal))),
  );
  // Drain (task VM-5): draining until its active runs ended, then cordoned (`drain`) until uncordoned.
  // With `finish=1` (VM-1713) each running task run on it finishes its current task and ends (no new one).
  registerRoute(api, routes.drainNode, deps, async ({ params, query, principal }) => {
    const actor = actorOf(principal);
    const drained = nodes.drain(params.id, actor);
    if (query.finish === true) {
      if (!finishRun) throw new HttpError(503, 'unavailable', 'this master cannot ask runs to finish');
      for (const run of deps.repos.runs.list({ node_id: drained.id, status: 'running' })) {
        if (run.stamps?.finish_request) continue;
        await finishRun(run, actor).catch(() => run); // a controller or chat session just keeps running
      }
    }
    return withRuns(drained);
  });
  // Remove a joined node, keeping its data on the machine (task VM-274): refused while it is connected with active runs.
  registerRoute(api, routes.deleteNode, deps, ({ params, query, principal, expectVersion }) => {
    const node = expectVersion(nodes.load(params.id));
    // A run removes only the node its own test machine joined as (task VM-535).
    if (principal?.grant.kind === 'run' && node.labels[TEST_NODE_RUN_LABEL] !== principal.grant.run) {
      throw new HttpError(403, 'forbidden', 'a run can only remove the node of its own test machine');
    }
    const active = deps.repos.runs
      .list({ node_id: node.id })
      .filter((r) => !ENDED_RUN_STATUSES.has(r.status) && r.status !== 'idle');
    if (active.length > 0 && nodes.connected(node.id)) {
      throw new HttpError(
        409,
        'conflict',
        `node ${node.name} has ${active.length} active run(s): ${active
          .slice(0, 5)
          .map((r) => r.id)
          .join(', ')} — stop them or drain the node first`,
        { reason: 'node_busy', runs: active.map((r) => r.id) },
      );
    }
    return nodes.remove(node.id, actorOf(principal), { wipe: query.wipe === true });
  });
  registerRoute(api, routes.addNodeMount, deps, ({ params, body, principal }) =>
    nodes.addMount(params.id, body, actorOf(principal)),
  );
  registerRoute(api, routes.removeNodeMount, deps, ({ params, principal }) =>
    nodes.removeMount(params.id, params.mount, actorOf(principal)),
  );
  registerRoute(api, routes.setNodeEnv, deps, ({ params, body, principal }) =>
    nodes.setEnv(params.id, params.name, body, actorOf(principal)),
  );
  registerRoute(api, routes.unsetNodeEnv, deps, ({ params, principal }) =>
    nodes.unsetEnv(params.id, params.name, actorOf(principal)),
  );
  registerRoute(api, routes.createNodeJoinToken, deps, ({ body, request, principal }) => {
    const ownerInbox = inbox?.();
    const toInbox = viaOwnerInbox(principal, ownerInbox);
    const fingerprint = ca ? ca().fingerprint : null;
    const where = bootstrapUrl({
      ...requestAddress(request),
      runMasterUrl: address?.runMasterUrl,
      publicHosts: address?.publicHosts ?? [],
      certHosts: address?.certHosts?.() ?? [],
      listenPort: address?.listenPort ?? 3100,
    });
    const created = {
      ...nodes.createJoinToken(body, actorOf(principal)),
      ca_fingerprint: fingerprint,
      // The node joins over the master's TLS on the same port when it has the internal CA (task 260).
      master_url: fingerprint ? where.origin.replace(/^http:/i, 'https:') : where.origin,
      master_url_warning: where.warning,
      // A master on a published release image (VM-1333): the node installs the same release with one line.
      release_tag: publishedImage(build?.().image)?.tag ?? null,
    };
    // The global controller never sees the token (task VM-437): it goes to the owner's inbox.
    return toInbox ? sendJoinTokenToInbox(ownerInbox, created, actorOf(principal)) : created;
  });
  registerRoute(api, routes.getNodeCa, deps, () => {
    if (!ca) throw HttpError.notFound('this master serves no TLS for nodes (VIBEM_NODE_TLS=0)');
    return ca();
  });
  registerRoute(api, routes.joinNode, deps, ({ body }) => nodes.join(body));

  const nodeIds = new WeakMap<FastifyRequest, string>();
  api.get(
    '/nodes/ws',
    {
      websocket: true,
      // Before the upgrade, so failures are plain HTTP errors in the API error format.
      preValidation: async (request) => {
        const grant = request.principal?.grant;
        if (!grant) {
          throw new HttpError(
            401,
            'unauthorized',
            request.invalidToken ? 'invalid or expired API token' : 'authentication required',
          );
        }
        if (grant.kind !== 'node') throw new HttpError(403, 'forbidden', 'the node channel needs a node token');
        nodeIds.set(request, grant.node);
      },
    },
    (socket: WebSocket, request) => {
      // TLS to us or to a trusted proxy (`request.protocol` honours X-Forwarded-Proto only from VIBEM_TRUSTED_PROXIES),
      // or a loopback peer (the in-process node): only then may session secrets use this channel (task 214).
      const secure = request.protocol === 'https' || isLoopback(request.ip);
      const nodeId = nodeIds.get(request) as string;
      const login = request.principal;
      const check = logins?.watch(socket, login, () => nodes.detach(nodeId, socket));
      // A socket closed for another reason (replaced, node removed) still delivers what its node had sent.
      const allowed = logins && (() => logins.alive(login) || check!());
      nodes.attach(nodeId, socket, { secure }, allowed);
    },
  );
}

/** 127.0.0.0/8, ::1 and their IPv4-mapped form. */
function isLoopback(ip: string): boolean {
  return ip === '::1' || /^(?:::ffff:)?127\./.test(ip);
}

/** `GET /nodes/:id/devices`, `PATCH /nodes/:id/devices/:dev` (task 518, SPEC §4.8). */
export function registerDeviceRoutes(api: FastifyInstance, deps: RegisterDeps, devices: DeviceService): void {
  registerRoute(api, routes.getNodeDevices, deps, ({ params }) => ({ items: devices.list(params.id) }));
  registerRoute(api, routes.patchNodeDevice, deps, ({ params, body, ifMatch, principal }) =>
    devices.patch(params.id, params.dev, body, actorOf(principal), ifMatch),
  );
}

/** `/test-devices` (task VM-3120, SPEC §4.8). */
export function registerTestDeviceRoutes(api: FastifyInstance, deps: RegisterDeps, devices: TestDeviceService): void {
  /** The project a run or project controller is confined to; undefined = every device. */
  const projectOf = (principal: Principal | null): string | undefined => {
    const grant = principal?.grant;
    return grant?.kind === 'run' || grant?.kind === 'controller' ? (grant.project ?? undefined) : undefined;
  };
  const runOf = (principal: Principal | null): string => {
    if (principal?.grant.kind !== 'run') throw new HttpError(403, 'forbidden', 'only a run can do this');
    return principal.grant.run;
  };
  registerRoute(api, routes.getTestDevices, deps, ({ principal }) => ({
    items: devices.list(projectOf(principal)),
  }));
  registerRoute(api, routes.getFoundTestDevices, deps, () => ({ items: devices.proposals() }));
  registerRoute(api, routes.createTestDevice, deps, ({ body, principal }) => devices.create(body, actorOf(principal)));
  registerRoute(api, routes.updateTestDevice, deps, ({ params, body, ifMatch, principal }) =>
    devices.patch(params.dev, body, actorOf(principal), ifMatch),
  );
  registerRoute(api, routes.deleteTestDevice, deps, ({ params, principal }) => {
    devices.delete(params.dev, actorOf(principal));
    return { ok: true as const };
  });
  registerRoute(api, routes.useTestDevice, deps, ({ params, body, principal }) =>
    devices.use(params.dev, body, actorOf(principal)),
  );
  registerRoute(api, routes.takeTestDevice, deps, ({ params, principal }) =>
    devices.take(params.dev, runOf(principal)),
  );
  registerRoute(api, routes.releaseTestDevice, deps, ({ params, principal }) =>
    devices.giveBack(params.dev, runOf(principal)),
  );
  registerRoute(api, routes.getTestDeviceConnection, deps, ({ params, principal }) =>
    devices.access(params.dev, runOf(principal)),
  );
  registerRoute(api, routes.reportTestDevice, deps, ({ params, body, principal }) =>
    devices.report(params.dev, runOf(principal), body),
  );
  registerRoute(api, routes.authorizeTestDevice, deps, ({ params, body, principal }) =>
    devices.authorize(params.dev, body, actorOf(principal)),
  );
}

/** `GET /nodes/:id/history` (task VM-310): the node's resource history buckets. */
export function registerNodeHistoryRoute(
  api: FastifyInstance,
  deps: RegisterDeps,
  nodes: Pick<NodeService, 'load'>,
  history: NodeResourceHistory,
): void {
  registerRoute(api, routes.getNodeHistory, deps, ({ params, query }) => history.list(nodes.load(params.id).id, query));
}
