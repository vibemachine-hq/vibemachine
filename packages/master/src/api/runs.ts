import type { AccountHistory } from '../accounts/history.js';
import { projectCycles } from '../tasks/cycles.js';
import {
  API_PREFIX,
  CHAT_TITLE_MAX,
  filtersOf,
  resolveConfig,
  routes,
  windowCapacity,
  type ConfigOverrides,
  type RunMonitor,
  type RunMonitorSnapshot,
  type Run,
} from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { NodeService } from '../nodes/index.js';
import type { TranscriptService } from '../transcripts/index.js';
import { UsageInsights, type TaskCostService, type UsageService } from '../usage/index.js';
import { NodeUsageReporter } from '../usage/nodes.js';
import { controllerPermitted, ownerOrPermitted } from '../auth/allow-all.js';
import { projectRestriction } from '../auth/authorize.js';
import type { Grant } from '../auth/index.js';
import type { GlobalController, RunService, RunSummaries } from '../runs/index.js';
import { runSideRules } from '../runs/side-modes.js';
import { stopActorText } from '../runs/service.js';
import { actorOf } from './actor.js';
import { decodeCursor, defaultLimit, pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';
import { runLogText, type RunLogService } from '../runs/run-log.js';
import { assertReadsRun, auditTranscriptRead } from '../runs/read-scope.js';
import { pauseState } from '../projects/pause-points.js';
import { projectMemoryStats } from '../runs/memory-stats.js';
import { projectCycleStats } from '../runs/cycle-stats.js';
import { modelScorecard } from '../runs/model-scorecard.js';

const ACTIVE = new Set(['starting', 'running']);

/**
 * `GET /runs/:id/monitor` (SPEC §17.29, task 183): the node's snapshot of an active run merged with the transcript's
 * view of the agent, plus preview links for listening ports in the project's `preview.ports`: with a preview origin
 * suffix (task 271) the `preview-open` link (it mints the origin session and redirects), else the sandboxed path
 * (task 294).
 */
function offlineSnapshot(runId: string, error: string): RunMonitorSnapshot {
  return {
    run_id: runId,
    collected_at: new Date().toISOString(),
    container: null,
    processes: [],
    ports: [],
    children: [],
    error,
  };
}

export async function runMonitor(
  repos: Pick<Repositories, 'runs' | 'projects' | 'config' | 'nodes'>,
  nodes: Pick<NodeService, 'runMonitor'>,
  transcripts: Pick<TranscriptService, 'activity'>,
  runId: string,
  previewSuffix: () => string | null = () => null,
): Promise<RunMonitor> {
  const run = repos.runs.get(runId);
  if (!run) throw HttpError.notFound('run not found');
  if (!ACTIVE.has(run.status) || !run.node_id) {
    throw HttpError.conflict(`run ${run.id} is ${run.status}; the monitor needs an active run`, {
      reason: 'run_not_active',
    });
  }
  const node = repos.nodes.get(run.node_id);
  const snapshot = await nodes.runMonitor(run.node_id, run.id).catch((err: unknown) => {
    // A disconnected node is a normal state, not a failed request (task 355): answer with what the master knows
    // (the transcript's view of the agent) and say why the live part is missing.
    if (err instanceof HttpError && (err.details as { reason?: string } | undefined)?.reason === 'node_unavailable') {
      return offlineSnapshot(run.id, 'The node is not connected; live resources appear when it reconnects.');
    }
    throw err;
  });
  const project = repos.projects.get(run.project_id);
  const allowed = resolveConfig({
    global: (repos.config.get()?.data ?? {}) as ConfigOverrides,
    project: (project?.config_overrides ?? {}) as ConfigOverrides,
  }).config.preview.ports;
  const ports = [...new Set(snapshot.ports.map((p) => p.port))].filter((p) => allowed.includes(p));
  return {
    ...snapshot,
    node_id: run.node_id,
    node_name: node?.name ?? run.node_id,
    status: run.status,
    agent: transcripts.activity(run.id),
    previews: ((origin) =>
      ports.map((port) =>
        origin
          ? { port, path: `${API_PREFIX}/preview-open/${run.id}/${port}`, mode: 'origin' as const }
          : { port, path: `${API_PREFIX}/preview/${run.id}/${port}/`, mode: 'path' as const },
      ))(previewSuffix() !== null),
  };
}

/** A chat's title, from its first message (VM-2695); nothing for other runs. */
function chatTitle(events: Repositories['events'], run: Pick<Run, 'id' | 'mode'>): { title?: string | null } {
  if (run.mode !== 'chat') return {};
  return { title: events.openingText(run.id, CHAT_TITLE_MAX)?.replace(/\s+/g, ' ') ?? null };
}

/** Run routes: list/show/start/stop (task 267), transcript (task 39), monitor (task 183). */
export function registerRunRoutes(
  api: FastifyInstance,
  deps: RegisterDeps & {
    repos: Pick<
      Repositories,
      'runs' | 'projects' | 'config' | 'nodes' | 'pausePoints' | 'inbox' | 'events' | 'cycleStats' | 'accounts'
    >;
  },
  transcripts: TranscriptService,
  nodes?: NodeService,
  runs?: RunService,
  /** Preview origin suffix (task 271), read per request; null or absent = path mode. */
  previewSuffix?: () => string | null,
  /** `POST /runs/:id/summary` (task 54). */
  summaries?: RunSummaries,
  /** `GET|POST /controller` (task 77). */
  globalController?: GlobalController,
  /** `GET /runs/:id/log` (task VM-54). */
  runLog?: Pick<RunLogService, 'list'>,
): void {
  if (runs && summaries) {
    registerRoute(api, routes.writeRunSummary, deps, ({ params, body, principal }) => {
      const run = runs.load(params.id);
      const grant = principal?.grant;
      if (grant?.kind !== 'run' || grant.run !== run.id) {
        throw new HttpError(403, 'forbidden', 'only the run itself writes its summary');
      }
      summaries.write(run, body.text, { kind: 'run', actor: `run:${run.id}`, runId: run.id, mode: run.mode });
      // A test run ending with review tasks still waiting for it is told once to go on (task VM-511).
      const next = summaries.continuation(run);
      return { ok: true as const, ...(next ? { continue: next } : {}) };
    });
  }
  if (runs) {
    registerRoute(api, routes.writeRunVerdict, deps, ({ params, body, principal }) => {
      const run = runs.load(params.id);
      const grant = principal?.grant;
      if (grant?.kind !== 'run' || grant.run !== run.id) {
        throw new HttpError(403, 'forbidden', 'only the run itself gives its verdict');
      }
      return runs.verdict(run, body);
    });
    registerRoute(api, routes.listRuns, deps, ({ query, principal }) => {
      // Run tokens list every run of their project (VM-883, VM-1773; the guard decides `runs.read`).
      // A page without `filter[…]` is cut in SQL: reading every run with its JSON for 50 of them took over 100 ms (VM-3081).
      const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor, 2);
      const bounds = Object.values(query.filter ?? {}).some((f) => f !== undefined)
        ? {}
        : {
            limit: (query.limit ?? defaultLimit(principal)) + 1,
            ...(after ? { after: { created_at: String(after[0]), id: String(after[1]) } } : {}),
          };
      const items = runs.list(query, principal ? projectRestriction(principal.grant) : null, bounds);
      const page = pageList(items, query, principal, {
        filters: filtersOf(routes.listRuns),
        sort: (r) => [r.created_at, r.id],
        order: 'desc',
      });
      return { ...page, items: page.items.map((r) => ({ ...r, ...chatTitle(deps.repos.events, r) })) };
    });
    registerRoute(api, routes.getRunStats, deps, ({ query, principal }) =>
      runs.stats(query, principal ? projectRestriction(principal.grant) : null),
    );
    // Peak memory per mode and a suggested request/limit (task VM-442); controllers: their own project only.
    registerRoute(api, routes.getProjectMemoryStats, deps, ({ params, query, principal }) => {
      const project = deps.repos.projects.resolve(params.id);
      if (!project) throw HttpError.notFound('project not found');
      const restrict = principal ? projectRestriction(principal.grant) : null;
      if (restrict && restrict !== project.id) throw new HttpError(403, 'forbidden', 'another project');
      return projectMemoryStats(deps.repos.runs.list({ project_id: project.id }) as Run[], query.last);
    });
    // Work cycle measures over a window (task VM-1600); project tokens: their own project only.
    registerRoute(api, routes.getCycleStats, deps, ({ params, query, principal }) => {
      const project = deps.repos.projects.resolve(params.id);
      if (!project) throw HttpError.notFound('project not found');
      const restrict = principal ? projectRestriction(principal.grant) : null;
      if (restrict && restrict !== project.id) throw new HttpError(403, 'forbidden', 'another project');
      return projectCycleStats(deps.repos.cycleStats, project.id, {
        days: query.days,
        until: query.until,
        now: Date.now(),
      });
    });
    // Model scorecard (VM-1659): capacity is each account's measured 5 h window now.
    registerRoute(api, routes.getModelScorecard, deps, ({ params, query, principal }) => {
      const project = deps.repos.projects.resolve(params.id);
      if (!project) throw HttpError.notFound('project not found');
      const restrict = principal ? projectRestriction(principal.grant) : null;
      if (restrict && restrict !== project.id) throw new HttpError(403, 'forbidden', 'another project');
      const now = Date.now();
      return modelScorecard(deps.repos.cycleStats, project.id, {
        days: query.days,
        until: query.until,
        now,
        capacity: (id) => {
          const a = deps.repos.accounts.get(id);
          return a?.usage_windows ? windowCapacity(a, 'five_hour', now) : null;
        },
      });
    });
    // The filling and the testing work cycle (VM-1607).
    registerRoute(api, routes.getProjectCycle, deps, ({ params, principal }) => {
      const project = deps.repos.projects.resolve(params.id);
      if (!project) throw HttpError.notFound('project not found');
      const restrict = principal ? projectRestriction(principal.grant) : null;
      if (restrict && restrict !== project.id) throw new HttpError(403, 'forbidden', 'another project');
      return projectCycles(deps.repos as never, project.id);
    });
    registerRoute(api, routes.getRun, deps, ({ params, principal }) => {
      // A run token reads its own run and every run of its project (VM-883, VM-1773; a config layer's deny of
      // `runs.read` closes the others, VM-898).
      assertReadsRun(api.permissions, principal?.grant, params.id);
      const run = runs.load(params.id);
      // A worker run's summary lives on the run (VM-1925); only this read carries it.
      return {
        ...run,
        ...(run.mode === 'dev' ? { work_kind: runSideRules(deps.repos, run) ?? ('dev' as const) } : {}),
        summary: deps.repos.runs.summary(run.id),
        ...chatTitle(deps.repos.events, run),
      };
    });
    registerRoute(api, routes.getRunGit, deps, ({ params, principal }) => {
      // Like GET /runs/:id (VM-883).
      assertReadsRun(api.permissions, principal?.grant, params.id);
      return runs.gitStatus(runs.load(params.id));
    });
    registerRoute(api, routes.startRun, deps, ({ params, body, principal, request }) => {
      const project = deps.repos.projects.resolve(params.id);
      if (!project) throw HttpError.notFound('project not found');
      // Start anyway on taken resources: the owner's, or a controller's under allow_all (VM-290, audited).
      const trusted =
        body.force === true &&
        principal?.grant.kind === 'controller' &&
        // `runs.start` explicitly allowed opens it too, its deny closes it (VM-917).
        ownerOrPermitted(request, 'run started anyway (force)', 'runs.start', project.id);
      return runs.start(project, body, actorOf(principal), trusted ? { trusted } : {});
    });
    // What a start with this body would do (task VM-499: the task drawer's Start run confirm); same rules as the start.
    registerRoute(api, routes.previewRun, deps, ({ params, body, principal, request }) => {
      const project = deps.repos.projects.resolve(params.id);
      if (!project) throw HttpError.notFound('project not found');
      // Nothing starts, so no audit: the start itself audits a forced start.
      const trusted =
        body.force === true &&
        principal?.grant.kind === 'controller' &&
        controllerPermitted(request, 'runs.start', project.id);
      // A refusal the start answers with 409 is an expected state of the confirm (VM-1256, VM-616): 200 with it.
      return runs.preview(project, body, actorOf(principal), trusted ? { trusted } : {}).catch((err: unknown) => {
        if (err instanceof HttpError && err.statusCode === 409) {
          return { refused: { code: err.code, message: err.message, details: err.details } };
        }
        throw err;
      });
    });
    registerRoute(api, routes.getNextMode, deps, ({ params }) => {
      const project = deps.repos.projects.resolve(params.id);
      if (!project) throw HttpError.notFound('project not found');
      const pause = pauseState(deps.repos, project);
      return { ...runs.nextMode(project), ...(pause ? { pause } : {}) };
    });
    registerRoute(api, routes.stopRun, deps, ({ params, body, principal }) => {
      const run = runs.load(params.id);
      const actor = actorOf(principal);
      // "Finish and stop" (VM-1713): finish the current task, take no new one, end; and its cancel.
      if (body.cancel_finish === true) return runs.cancelFinish(run, actor);
      if (body.finish === true) {
        if (body.kill === true) throw HttpError.badRequest('finish and kill exclude each other');
        return runs.requestFinish(run, actor);
      }
      // A controller's or another run's stop is a soft stop (VM-1656): the run gets 2 minutes to commit and hand off.
      // The owner's (and a person's) stop and kill, and a run stopping itself, act at once.
      const soft = actor.startsWith('controller:') || (actor.startsWith('run:') && actor !== `run:${run.id}`);
      if (soft && run.status === 'running') {
        const kind = actor.startsWith('controller:') ? 'controller' : 'system';
        return runs.softStop(run, kind, actor, `stopped by ${stopActorText(actor)}`);
      }
      return runs.stop(run, actor, undefined, body.kill === true);
    });
    registerRoute(api, routes.takeoverRun, deps, ({ params, principal }) =>
      runs.takeover(runs.load(params.id), actorOf(principal)),
    );
    registerRoute(api, routes.releaseRun, deps, ({ params, principal }) =>
      runs.release(runs.load(params.id), actorOf(principal)),
    );
    registerRoute(api, routes.steerRun, deps, ({ params, body, principal }) =>
      runs.steer(runs.load(params.id), body.text, actorOf(principal), body.attachments ?? []),
    );
    const loadProject = (ref: string) => {
      const project = deps.repos.projects.resolve(ref);
      if (!project) throw HttpError.notFound('project not found');
      return project;
    };
    registerRoute(api, routes.getProjectController, deps, ({ params }) => {
      const run = runs.controllerOf(loadProject(params.id));
      if (!run) throw HttpError.notFound('the project has no controller session');
      return run;
    });
    registerRoute(api, routes.getProjectControllerPending, deps, ({ params }) =>
      runs.controllerPending(loadProject(params.id)),
    );
    registerRoute(api, routes.sayProjectController, deps, ({ params, body, principal }) =>
      runs.controllerSay(loadProject(params.id), body.text, actorOf(principal), body.attachments ?? []),
    );
    registerRoute(api, routes.startChat, deps, ({ params, body, principal }) => {
      const project = loadProject(params.id);
      // The global controller opens chats only in workshops (quick create, SPEC §17.34, task 328).
      if (principal && principal.grant.kind !== 'owner' && project.kind !== 'workshop') {
        throw new HttpError(403, 'forbidden', 'only the owner opens chats in products; controllers may in workshops');
      }
      return runs.startChat(project, body, actorOf(principal));
    });
    registerRoute(api, routes.refreshProjectController, deps, ({ params, principal }) =>
      runs.controllerRefresh(loadProject(params.id), actorOf(principal)),
    );
    registerRoute(api, routes.compactProjectController, deps, ({ params, body, principal }) =>
      runs.controllerCompact(loadProject(params.id), actorOf(principal), body.instructions),
    );
    registerRoute(api, routes.compactRun, deps, ({ params, body, principal }) =>
      runs.compact(runs.load(params.id), actorOf(principal), body.instructions),
    );
    if (globalController) {
      registerRoute(api, routes.refreshGlobalController, deps, ({ query, principal }) =>
        globalController.refresh(actorOf(principal), query.chat),
      );
      registerRoute(api, routes.getGlobalController, deps, ({ query }) => {
        const run = globalController.current(query.chat);
        if (!run) throw HttpError.notFound('the global controller has no session');
        return run;
      });
      registerRoute(api, routes.compactGlobalController, deps, ({ query, body, principal }) =>
        globalController.compact(actorOf(principal), body.instructions, query.chat),
      );
      registerRoute(api, routes.getGlobalControllerPending, deps, ({ query }) => {
        const project = globalController.project();
        return project
          ? runs.controllerPending(project, globalController.chatOf(query.chat))
          : { limited_until: null, items: [] };
      });
      registerRoute(api, routes.sayGlobalController, deps, ({ query, body, principal }) =>
        globalController.say(body.text, actorOf(principal), body.attachments ?? [], { chat: query.chat ?? null }),
      );
      // The global controller's chats (VM-2120).
      registerRoute(api, routes.getControllerChats, deps, () => globalController.chats());
      registerRoute(api, routes.createControllerChat, deps, ({ body, principal }) =>
        globalController.openChat(body, actorOf(principal)),
      );
      registerRoute(api, routes.patchControllerChat, deps, ({ params, body, principal }) =>
        globalController.patchChat(params.chat, body, actorOf(principal)),
      );
      registerRoute(api, routes.closeControllerChat, deps, ({ params, principal }) =>
        globalController.closeChat(params.chat, actorOf(principal)),
      );
    }
    registerRoute(api, routes.inputRun, deps, ({ params, body, principal }) =>
      // A controller at its usage limit holds the message for the reset (VM-659).
      runs.controllerInput(runs.load(params.id), body.text, actorOf(principal), body.attachments ?? []),
    );
    // Delivery of messages to interactive sessions (task VM-172).
    registerRoute(api, routes.getRunInputs, deps, ({ params }) => runs.inputs(runs.load(params.id)));
    registerRoute(api, routes.editRunInput, deps, ({ params, body, principal }) =>
      runs.editInput(
        runs.load(params.id),
        params.input_id,
        body.text,
        actorOf(principal),
        principal?.grant.kind === 'owner',
      ),
    );
    registerRoute(api, routes.removeRunInput, deps, ({ params, principal }) =>
      runs.removeInput(runs.load(params.id), params.input_id, actorOf(principal), principal?.grant.kind === 'owner'),
    );
    registerRoute(api, routes.stopRunTurn, deps, ({ params, principal }) =>
      runs.stopTurn(runs.load(params.id), actorOf(principal)),
    );
    registerRoute(api, routes.rerunRunInput, deps, ({ params, body, principal }) =>
      runs.rerunInput(
        runs.load(params.id),
        params.input_id,
        body.text,
        actorOf(principal),
        principal?.grant.kind === 'owner',
      ),
    );
    registerRoute(api, routes.controlRun, deps, ({ params, body, principal }) =>
      runs.control(runs.load(params.id), body, actorOf(principal)),
    );
    registerRoute(api, routes.pushRun, deps, ({ params, principal }) => {
      // A run token pushes only its own run (project confinement alone would let it push its siblings).
      if (principal?.grant.kind === 'run' && principal.grant.run !== params.id) {
        throw new HttpError(403, 'forbidden', 'a run token can only push its own run');
      }
      return runs.push(runs.load(params.id), actorOf(principal));
    });
  }
  registerRoute(api, routes.raiseRunGuard, deps, ({ params, body, principal }) => {
    // Only the run itself raises its guard (VM-445): siblings, controllers and the owner cannot.
    if (principal?.grant.kind !== 'run' || principal.grant.run !== params.id) {
      throw new HttpError(403, 'forbidden', 'only the run itself can raise its guard');
    }
    const guards = api.guards;
    if (!guards) throw new HttpError(409, 'conflict', 'guards are not enabled');
    return guards.raise(params.id, body.key, body.to, body.reason.trim());
  });
  registerRoute(api, routes.decideRunGuard, deps, ({ params, body, principal }) => {
    // The run's controller or the owner decides a guard hold (VM-1763); a controller only in its own project.
    const guards = api.guards;
    if (!guards) throw new HttpError(409, 'conflict', 'guards are not enabled');
    const grant = principal?.grant;
    const run = deps.repos.runs.get(params.id);
    if (!run) throw HttpError.notFound('run not found');
    if (grant?.kind === 'controller' && grant.project !== null && grant.project !== run.project_id) {
      throw new HttpError(403, 'forbidden', 'a project controller decides only the runs of its project');
    }
    const who = grant?.kind === 'owner' ? 'owner' : 'controller';
    return guards.decide(run.id, body, actorOf(principal), who);
  });
  registerRoute(api, routes.getRunActivity, deps, ({ params, principal }) => {
    // Like GET /runs/:id (VM-240, VM-883).
    assertReadsRun(api.permissions, principal?.grant, params.id);
    const run = deps.repos.runs.get(params.id);
    if (!run) throw HttpError.notFound('run not found');
    return { run_id: run.id, status: run.status, ...transcripts.activity(run.id) };
  });
  registerRoute(api, routes.getRunMonitor, deps, ({ params }) => {
    if (!nodes) throw new HttpError(503, 'unavailable', 'this master has no nodes');
    return runMonitor(deps.repos, nodes, transcripts, params.id, previewSuffix);
  });
  // Every run reads its own system log; other runs by `runs.read` (VM-883).
  registerRoute(api, routes.getRunLog, deps, ({ params, query, principal }) => {
    assertReadsRun(api.permissions, principal?.grant, params.id);
    if (!deps.repos.runs.get(params.id)) throw HttpError.notFound('run not found');
    const items = runLog?.list(params.id) ?? [];
    return { run_id: params.id, items, ...(query.format === 'text' ? { text: runLogText(items) } : {}) };
  });
  // Like the log; a read by another run is audited once per reader/run pair (VM-883).
  registerRoute(api, routes.getRunTranscript, deps, ({ params, query, principal }) => {
    assertReadsRun(api.permissions, principal?.grant, params.id);
    const page = transcripts.read(params.id, {
      ...(query.format ? { format: query.format } : {}),
      ...(query.after_seq !== undefined ? { afterSeq: query.after_seq } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });
    const run = deps.repos.runs.get(params.id);
    if (run) auditTranscriptRead(deps.repos, principal?.grant, run);
    return page;
  });
}

/** `GET /usage` (SPEC §17.8, task 157). */
export function registerUsageRoutes(
  api: FastifyInstance,
  deps: RegisterDeps & { repos: Pick<Repositories, 'usageInsights' | 'nodes' | 'nodeSamples'> },
  usage: UsageService,
  accountHistory?: Pick<AccountHistory, 'report'>,
  now?: () => number,
  taskCosts?: Pick<TaskCostService, 'costs'>,
): void {
  // A project token (controller:<project>, run) reads its own project only, also without `?project=` (VM-1283);
  // the route guard already refuses another project named in the query.
  const confined = <Q extends { project?: string | undefined }>(query: Q, principal: { grant: Grant } | null): Q => {
    const own = principal ? projectRestriction(principal.grant) : null;
    return own === null ? query : { ...query, project: own };
  };
  registerRoute(api, routes.getUsage, deps, ({ query, principal }) => usage.report(confined(query, principal)));
  // The Usage page's account section (task VM-1008).
  if (accountHistory) registerRoute(api, routes.getAccountUsage, deps, ({ query }) => accountHistory.report(query));
  // The Usage page's node section (task VM-1011).
  const nodeUsage = new NodeUsageReporter({ repos: deps.repos, ...(now ? { now } : {}) });
  registerRoute(api, routes.getNodeUsage, deps, ({ query }) => nodeUsage.report(query));
  // Usage insights (task VM-1007).
  const insights = new UsageInsights({ repos: deps.repos, period: (q) => usage.period(q) });
  registerRoute(api, routes.getUsageBreakdown, deps, ({ query, principal }) =>
    insights.breakdown(confined(query, principal)),
  );
  registerRoute(api, routes.getUsageEfficiency, deps, ({ query, principal }) =>
    insights.efficiency(confined(query, principal)),
  );
  // Task cost and outliers for the board (VM-1748).
  if (taskCosts)
    registerRoute(api, routes.getTaskCosts, deps, ({ params }) => {
      const project = deps.repos.projects.resolve(params.id);
      if (!project) throw HttpError.notFound('project not found');
      return taskCosts.costs(project);
    });
}
