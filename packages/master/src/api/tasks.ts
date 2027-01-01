import {
  filtersOf,
  filterKinds,
  NEXT_NOTES_MAX,
  routes,
  TASK_FILTERS,
  type JsonObject,
  type Run,
  type Task,
  type TaskAction,
  type TaskIntegration,
  type TaskNextQuery,
} from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { InboxService } from '../inbox/service.js';
import type { LaneService } from '../lanes/service.js';
import { gateHoldRun, pendingPreGates, type IntegrateItem, type MergeService } from '../runs/merge.js';
import type { TaskService } from '../tasks/index.js';
import { linkedCards, TaskBoardReader } from '../tasks/board.js';
import type { FollowupService } from '../tasks/followups.js';
import type { OwnerCheckBuilds } from '../tasks/owner-check-build.js';
import { checkFinishRequest, checkRunDeadline } from '../tasks/deadline.js';
import { kindOfType, projectConfigOf, runSideRules, sideKindRules, sideRoutes } from '../runs/side-modes.js';
import { checkRunStepsReported, checkVerificationReported } from '../tasks/verification-gate.js';
import { checkBrowserEvidence, NO_BROWSER_PREFIX } from '../tasks/browser-gate.js';
import { checkContextGuard, checkReviewGate } from '../tasks/review-gate.js';
import { reviewChecks, shellCommands, type TranscriptReader } from '../tasks/path-checks.js';
import { approvedDesigns } from '../tasks/design-review.js';
import { actorOf } from './actor.js';
import { decodeCursor, defaultLimit, encodeCursor, pageList } from './list.js';

/** `ALPHA-12` → 12 (the per-project key number = the task's `seq`). */
const keyNumber = (key: string) => Number(key.slice(key.lastIndexOf('-') + 1));
/** Run statuses during which a dev run's review may merge per task (VM-1603). */
const RUN_ACTIVE = new Set(['starting', 'running', 'idle']);
/** How long a review waits for its per-task merge (VM-1603, proposal VM-1592 §4.1: ≤ 2 min). */
const INTEGRATE_WAIT_MS = 120_000;

/** `promise`, or 503 `merge_pending` after `ms` (the merge goes on in the queue and is recorded when it lands). */
async function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new HttpError(
            503,
            'merge_pending',
            'the merge waits behind other merges of the project; review again in a minute (merged repos are kept)',
          ),
        ),
      ms,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
import { registerRoute, type RegisterDeps, type RouteCall } from './register.js';

type ActionRoute = (typeof routes)[
  | 'startTask'
  | 'reviewTask'
  | 'verifyTask'
  | 'completeTask'
  | 'rejectTask'
  | 'blockTask'
  | 'reopenTask'
  | 'unreadyTask'
  | 'cancelTask'
  | 'releaseTask'];

/** Tasks API (API.md "Tasks and milestones"): CRUD, status actions per role, handoff, assumptions, bulk. */
export function registerTaskRoutes(
  api: FastifyInstance,
  deps: Omit<RegisterDeps, 'repos'> & {
    repos: RegisterDeps['repos'] & Partial<Pick<Repositories, 'lanes' | 'repos' | 'config'>>;
    now?: () => number;
    /** The task's open lane and place in it (VM-1046, `LaneService`); without it tasks carry no `lane`. */
    lanes?: Pick<LaneService, 'placement' | 'taskIdsOf'>;
    /** Per-task merge on review (task VM-1603); without it `integrate` is answered `skipped`. */
    merges?: Pick<MergeService, 'integrateTask'> & Partial<Pick<MergeService, 'settleGate'>>;
    /** How long a review waits for its per-task merge (default 2 min) before answering 503 `merge_pending`. */
    integrateWaitMs?: number;
    /** Why a task in review still waits for a test run (VM-3175, `DocumentReviews.blocker`). */
    testRunReason?: (task: Task) => string | null;
    /** A run's raw transcript pages (VM-1745: which required commands the run's log shows). */
    transcripts?: TranscriptReader;
  },
  service: TaskService,
  inbox?: Pick<InboxService, 'recordAssumption'>,
  builds?: Pick<OwnerCheckBuilds, 'afterWaitOwner'>,
  followups?: Pick<FollowupService, 'create' | 'list'>,
): void {
  const now = deps.now ?? Date.now;
  const project = (ref: string) => {
    const p = deps.repos.projects.resolve(ref);
    if (!p) throw HttpError.notFound('project not found');
    return p;
  };
  // A task with its open lane (VM-1046): runs see where a task stands before asking a controller to place it.
  const withLane = <T extends Task>(task: T): T => {
    const lane = deps.lanes?.placement(task);
    return lane ? { ...task, lane } : task;
  };
  const who = (principal: RouteCall<typeof routes.getTask>['principal']) =>
    service.actorFor(principal?.grant ?? null, actorOf(principal));

  // Sorted by key number (creation order); keyset cursor on it, so new tasks never shift a page.
  registerRoute(api, routes.listTasks, deps, ({ params, query, principal }) => {
    const p = project(params.id);
    const projectId = p.id;
    if (query.lane !== undefined) {
      if (!deps.lanes) throw new HttpError(400, 'validation_failed', 'lanes are not available', { field: 'lane' });
      const ids = deps.lanes.taskIdsOf(p, query.lane);
      return pageList(
        service.list(projectId, query).filter((t) => ids.has(t.id)),
        query,
        principal,
        { filters: filterKinds(TASK_FILTERS), sort: (t) => [keyNumber(t.key), t.id] },
      );
    }
    // Without in-memory filters the page comes straight from SQL in key order (task 295): a project with thousands
    // of tasks no longer loads them all per request. Cursors are the same `[key number, id]` as the generic path.
    if (!query.label && !query.q && Object.keys(query.filter ?? {}).length === 0) {
      const limit = query.limit ?? defaultLimit(principal);
      const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor, 2)[0];
      if (after !== undefined && typeof after !== 'number')
        throw new HttpError(400, 'validation_failed', 'invalid cursor');
      const rows = service.page(projectId, query, after, limit + 1);
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        items: page,
        next_cursor: rows.length > limit && last ? encodeCursor([keyNumber(last.key), last.id]) : null,
      };
    }
    return pageList(service.list(projectId, query), query, principal, {
      filters: filterKinds(TASK_FILTERS),
      sort: (t) => [keyNumber(t.key), t.id],
    });
  });
  const board = new TaskBoardReader(deps.repos, now);
  registerRoute(api, routes.getTaskBoard, deps, ({ params, query }) => board.read(project(params.id).id, query));
  registerRoute(api, routes.searchTasks, deps, ({ params, query }) => ({
    ids: deps.repos.tasks.idsWithText(project(params.id).id, query.q),
  }));
  registerRoute(api, routes.getLinkedTasks, deps, ({ params }) => {
    const task = deps.repos.tasks.resolve(params.id);
    if (!task) throw HttpError.notFound('task not found');
    return { items: linkedCards(deps.repos, task) };
  });
  /** What `next` gives the caller (`tasks/next`, and the atomic take of VM-1895 inside its transaction). */
  const nextAnswer = (
    projectRef: string,
    query: TaskNextQuery,
    principal: RouteCall<typeof routes.getNextTask>['principal'],
  ) => {
    const p = project(projectRef);
    const grant = principal?.grant;
    let mode = query.mode ?? 'dev';
    let runId: string | undefined;
    if (grant?.kind === 'run') {
      const run = deps.repos.runs.get(grant.run);
      // A pipeline agent step's run (VM-1190) works on its instruction, never on tasks.
      if (run?.pipeline_step) {
        return {
          task: null,
          answers: [],
          reason: `this run is the agent step ${run.pipeline_step.step} of pipeline ${run.pipeline_step.pipeline}: do its instruction and give a verdict (\`vibem verdict pass|fail -m <why>\`), take no tasks`,
        };
      }
      const own =
        run?.mode === 'test' || run?.mode === 'merge' || run?.mode === 'research' || run?.mode === 'design'
          ? run.mode
          : 'dev';
      if (query.mode && query.mode !== own) {
        throw new HttpError(403, 'forbidden', `a ${own} run picks ${own} work`, { mode: own });
      }
      mode = own;
      runId = grant.run;
    }
    // A lane's preview (VM-810): the dev task a run of that open lane would get.
    let lane: string | undefined;
    if (query.lane !== undefined) {
      const l =
        deps.repos.lanes?.getByKey(p.id, query.lane.toUpperCase()) ??
        [deps.repos.lanes?.get(query.lane)].find((x) => x?.project_id === p.id);
      if (!l) throw HttpError.notFound('lane not found');
      if (l.status !== 'open') throw HttpError.conflict(`lane ${l.key} is closed`, { reason: 'lane_closed' });
      if (mode !== 'dev') throw HttpError.conflict(`lane work is dev work (got ${mode})`, { reason: 'lane_mode' });
      if (runId && deps.repos.runs.get(runId)?.lane_id !== l.id) {
        throw new HttpError(403, 'forbidden', `a run picks the work of its own lane, not lane ${l.key}`);
      }
      lane = l.id;
    }
    const next = service.next(p.id, mode, {
      ...(runId ? { runId } : {}),
      ...(lane ? { lane } : {}),
      explain: true,
    });
    // Asked to "Finish and stop" (VM-1713): no new task, whatever else holds.
    if (runId) checkFinishRequest(deps.repos.runs.get(runId) ?? undefined, next.task?.id ?? null);
    // A dev run at a full review queue only finishes its own tasks (task VM-88).
    if (runId && mode === 'dev') {
      const run = deps.repos.runs.get(runId) ?? undefined;
      checkReviewGate(deps.repos, p, run, next.task?.id ?? null, now());
      // A session deep into its context window takes no new task (VM-1607).
      checkContextGuard(deps.repos, run, next.task?.id ?? null);
    }
    // Near its deadline a run takes no new task (task VM-84); its own ones it finishes.
    if (runId && next.task) {
      checkRunDeadline(deps.repos, p, deps.repos.runs.get(runId) ?? undefined, next.task.id, now());
    }
    // The task's notes (VM-879), newest first and capped: evidence other runs left on it.
    const notes = next.task ? service.notes(next.task, NEXT_NOTES_MAX) : { items: [], total: 0 };
    const withNotes = notes.total ? { ...next, notes: notes.items, notes_total: notes.total } : next;
    // Test work (VM-1706): pending pre-merge gates come with the answer, settled before the review tasks.
    const { repos: repoRows, config } = deps.repos;
    if (mode === 'test' && repoRows && config) {
      const all = { ...deps.repos, repos: repoRows, config };
      const gates = pendingPreGates(all, p.id, projectConfigOf(all, p.id).merge.pre_gate.commands);
      if (gates.length) return { ...withNotes, pre_gates: gates };
    }
    // A dev run's first research or design task (VM-1839): the rules of that kind of work come with it (a run that
    // holds a task has them in its prompt or got them here).
    let answer: typeof withNotes & { rules?: string } = withNotes;
    if (mode === 'dev' && runId && next.task && config) {
      const run = deps.repos.runs.get(runId);
      const cfg = projectConfigOf({ ...deps.repos, config }, p.id);
      const kind = kindOfType(sideRoutes(cfg), next.task.type);
      if (kind && run && run.task_ids.length === 0) {
        answer = { ...answer, rules: sideKindRules(kind, cfg) };
      }
    }
    // The approved designs the task depends on (VM-218): a dev run matches them.
    if (mode === 'dev' && next.task) {
      const designs = approvedDesigns(deps.repos, next.task);
      if (designs.length) return { ...answer, designs };
    }
    return answer;
  };
  registerRoute(api, routes.getNextTask, deps, ({ params, query, principal }) =>
    nextAnswer(params.id, query, principal),
  );
  // The atomic take (VM-1895, `vibem next --start`): choosing the task and starting it are one transaction, so a
  // second run asking at the same moment gets another task (or none), never the same one.
  registerRoute(api, routes.takeNextTask, deps, ({ params, body, principal }) => {
    if (principal?.grant?.kind !== 'run') {
      throw new HttpError(
        403,
        'forbidden',
        'only a run takes its next task; others use `vibem next` and `vibem task start`',
      );
    }
    return service.claimAtomically(() => {
      const answer = nextAnswer(params.id, body.lane ? { lane: body.lane } : {}, principal);
      if (!answer.task || answer.task.status !== 'ready') return { ...answer, started: false };
      // `next` already applied the run's start guards (finish request, review gate, context, deadline).
      const task = service.act(answer.task, 'start', who(principal));
      return { ...answer, task, started: true };
    });
  });
  registerRoute(api, routes.createTask, deps, (call) => {
    const { params, body, principal } = call;
    const { start, ...input } = body;
    const projectId = project(params.id).id;
    if (!start) return withLane(service.create(projectId, input, who(principal), undefined, { checkDuplicates: true }));
    // File and claim in one step (VM-1940): the task is created and started for this run in one transaction, with the
    // checks of a start (review queue, deadline, finish request, mode), so no other run is handed it in between.
    if (principal?.grant?.kind !== 'run') {
      throw new HttpError(400, 'bad_request', 'start is for runs: they file a task and start it for themselves', {
        field: 'start',
      });
    }
    return withLane(
      service.claimAtomically(() => {
        const created = service.create(projectId, input, who(principal), undefined, { checkDuplicates: true });
        return act(
          'start',
          { ...call, params: { id: created.id }, body: {} } as unknown as RouteCall<ActionRoute>,
          created,
        );
      }),
    );
  });
  registerRoute(api, routes.createRequest, deps, ({ params, body, principal }) =>
    service.request(project(params.id).id, body, who(principal)),
  );
  // Deferred follow-ups (task VM-887).
  registerRoute(api, routes.listFollowups, deps, ({ params, query, principal }) => {
    if (!followups) throw new HttpError(503, 'unavailable', 'follow-ups are not available');
    return pageList(followups.list(project(params.id).id, query.status), query, principal, {
      filters: filtersOf(routes.listFollowups),
      sort: (f) => [f.created_at, f.id],
    });
  });
  registerRoute(api, routes.addFollowup, deps, ({ params, body, principal }) => {
    if (!followups) throw new HttpError(503, 'unavailable', 'follow-ups are not available');
    return followups.create(project(params.id).id, body, who(principal));
  });
  registerRoute(api, routes.lookupTasks, deps, ({ query }) => ({ items: service.previews(query.keys) }));
  /** Why a task in review still waits for a test run although documents alone need none (VM-3175). */
  const withTestReason = (task: Task): Task => {
    const why = deps.testRunReason?.(task);
    return why ? { ...task, test_run_reason: why } : task;
  };
  registerRoute(api, routes.getTask, deps, ({ params }) => withTestReason(withLane(service.load(params.id))));
  // Writes honour `If-Match` (SPEC §17.1): `expectVersion` throws 409 version_conflict on a stale version.
  registerRoute(api, routes.updateTask, deps, ({ params, body, principal, expectVersion }) => {
    const updated = service.update(expectVersion(service.load(params.id)), body, who(principal));
    // The choice applies at once to a task in review (VM-3175): answer the task as it is now, or why it stays.
    return body.test_verification === undefined ? updated : withTestReason(service.load(updated.id));
  });
  registerRoute(api, routes.deleteTask, deps, ({ params, principal, expectVersion }) => {
    service.delete(expectVersion(service.load(params.id)), who(principal));
    return { ok: true as const };
  });

  /** One task action (start, review, verify, …) as its route runs it. */
  const act = (
    name: TaskAction,
    { params, body, principal, expectVersion }: RouteCall<ActionRoute>,
    loaded?: Task,
  ): Task => {
    const task = loaded ?? expectVersion(service.load(params.id));
    const grant = principal?.grant;
    // A repeated review or verify by the run holding the task (VM-1772) answers the task as it is.
    const repeated = service.repeatedAction(task, name, who(principal));
    if (repeated) return repeated;
    // A dev run at a full review queue (task VM-88) or near its deadline (task VM-84) starts no new task; its own
    // ones it finishes.
    if (name === 'start' && grant?.kind === 'run') {
      const run = deps.repos.runs.get(grant.run);
      checkFinishRequest(run ?? undefined, task.id);
      const project = deps.repos.projects.get(task.project_id);
      if (project) {
        checkReviewGate(deps.repos, project, run ?? undefined, task.id, now());
        checkRunDeadline(deps.repos, project, run ?? undefined, task.id, now());
      }
    }
    // A test run verifies a UI task only with a screenshot from the run, or says why not (task VM-161).
    let note = body.note;
    // A test run's `done` of a review closes it like verify: the same gates (VM-2009).
    const closesReview =
      name === 'done' &&
      grant?.kind === 'run' &&
      task.status === 'review' &&
      deps.repos.runs.get(grant.run)?.mode === 'test';
    if ((name === 'verify' || closesReview) && grant?.kind === 'run') {
      const noBrowser = (body as { no_browser?: boolean }).no_browser;
      const project = deps.repos.projects.get(task.project_id);
      if (project) {
        checkBrowserEvidence(deps.repos, project, deps.repos.runs.get(grant.run) ?? undefined, task, {
          noBrowser,
          note,
        });
      }
      // Extra checks of the task (VM-1746): each one reported in the handoff or the note before it is verified.
      checkVerificationReported(deps.repos.runs.get(grant.run) ?? undefined, task, note);
      checkRunStepsReported(deps.repos.runs.get(grant.run) ?? undefined, task, note);
      if (noBrowser && note) note = `${NO_BROWSER_PREFIX}${note.trim()}`;
    } else if (name === 'verify' && (body as { no_browser?: boolean }).no_browser) {
      // The owner and controllers pass no browser gate, but the history says why nobody looked (VM-2826).
      if (!note?.trim()) {
        throw HttpError.badRequest('no_browser needs a reason in note (-m/--message)', { field: 'note' });
      }
      note = `${NO_BROWSER_PREFIX}${note.trim()}`;
    }
    // Only `cancel` takes duplicate_of (task VM-243).
    const duplicateOf = (body as { duplicate_of?: string }).duplicate_of;
    // A dev run reviews a task it filed itself straight from ready (VM-881): the fix is committed, so start and
    // review happen in one step (the gate lets it through: the task is the run's own).
    if (name === 'review' && grant?.kind === 'run' && task.status === 'ready') {
      const run = deps.repos.runs.get(grant.run);
      const project = deps.repos.projects.get(task.project_id);
      if (run?.mode === 'dev' && task.created_by === `run:${run.id}` && project) {
        checkReviewGate(deps.repos, project, run, task.id, now());
        const started = service.act(task, 'start', who(principal));
        return service.act(started, 'review', who(principal), note);
      }
    }
    return service.act(task, name, who(principal), note, duplicateOf ? { duplicateOf } : {});
  };
  const action = (route: ActionRoute, name: TaskAction) =>
    registerRoute<ActionRoute>(api, route, deps, (call) => act(name, call));
  const review = (call: RouteCall<ActionRoute>, loaded?: Task) => act('review', call, loaded);
  /**
   * `review` with `integrate` (task VM-1603): a dev run's named commits merge into their merge branches first. A
   * conflict answers 409 `merge_conflict` and leaves the task in progress; merged repos are recorded on the task.
   */
  registerRoute(api, routes.reviewTask, deps, async (call) => {
    const items = call.body.integrate ?? [];
    if (items.length === 0) return review(call);
    const grant = call.principal?.grant;
    const run = grant?.kind === 'run' ? (deps.repos.runs.get(grant.run) as Run | undefined) : undefined;
    if (!run || run.mode !== 'dev' || !RUN_ACTIVE.has(run.status)) {
      throw new HttpError(400, 'bad_request', 'integrate is for active dev runs (vibem task review inside a run)', {
        field: 'integrate',
      });
    }
    const task = call.expectVersion(service.load(call.params.id));
    // A task another run holds merges nothing of this run's branch for it (VM-1893): 409 `taken_by_run` first.
    service.checkClaim(task, who(call.principal), 'review');
    // Only work that may go to review merges now; the review below answers the transition error otherwise.
    const own = task.status === 'ready' && task.created_by === `run:${run.id}`;
    // A review repeated by the run that holds the task (VM-1772) merges what is not merged yet: a first review that
    // moved the task on without its merge (no push seen yet, an error) is retried as the run was told to.
    const retry =
      task.status === 'review' && run.task_ids.includes(task.id) && items.some((i) => !task.merged?.[i.repo]);
    if (task.project_id !== run.project_id || (task.status !== 'in_progress' && !own && !retry)) return review(call);
    let integration: TaskIntegration[];
    // Research and design work (VM-1839) merges when the run ends, after its path guard (`write_paths`).
    const kind = runSideRules(deps.repos, run);
    if (!deps.merges || kind) {
      integration = items.map((i) => ({
        repo: i.repo,
        status: 'skipped' as const,
        message: kind
          ? `${kind} work merges when the run ends, once its path guard passed (only ${kind} write_paths)`
          : 'per-task merge is not available here; the work merges when the run ends',
      }));
    } else {
      integration = await within(
        deps.merges.integrateTask(run, task, items as IntegrateItem[]),
        deps.integrateWaitMs ?? INTEGRATE_WAIT_MS,
      );
    }
    const conflicts = integration.filter((i) => i.status === 'conflict');
    if (conflicts.length) {
      const first = conflicts[0]!;
      throw new HttpError(
        409,
        'merge_conflict',
        `${task.key}: ${conflicts.map((c) => `${c.repo}`).join(', ')} does not merge cleanly into its merge branch ` +
          `(another task merged first). Merge the merge branch into the run branch, resolve, re-run the tests of the ` +
          `touched files, commit, push and review again; repos merged already are kept.`,
        {
          repo: first.repo,
          files: first.files ?? [],
          conflicts: conflicts.map((c) => ({ repo: c.repo, files: c.files ?? [] })),
          integration,
        },
      );
    }
    // The merge record bumped the task's version: review the current one.
    const reviewed = review({ ...call, expectVersion: <T>(t: T) => t }, service.load(task.id));
    // Checks by touched path (VM-1745): what the merged paths require and what the run's log does not show.
    const read = deps.transcripts;
    const checks = reviewChecks(
      {
        global: deps.repos.config?.get()?.data as JsonObject | undefined,
        project: deps.repos.projects.get(task.project_id)?.config_overrides as JsonObject | undefined,
      },
      service.load(task.id),
      () => (read ? shellCommands(read, run.id) : []),
    );
    // A document-only task may be done already, without a test run (VM-2736): answer it as it is now.
    return { ...reviewed, ...service.load(task.id), integration, ...(checks ? { required_checks: checks } : {}) };
  });
  /**
   * The pre-merge gate's result on a gate hold task (task VM-1704): the owner, or a test run of the project. A
   * controller cannot pass a gate (it could merge what no test ran on); other runs neither.
   */
  registerRoute(api, routes.reportPreGate, deps, async (call) => {
    const task = service.load(call.params.id);
    const grant = call.principal?.grant;
    let by: Parameters<MergeService['settleGate']>[2];
    if (grant?.kind === 'run') {
      const run = deps.repos.runs.get(grant.run) as Run | undefined;
      if (!run || run.mode !== 'test' || run.project_id !== task.project_id || !RUN_ACTIVE.has(run.status)) {
        throw new HttpError(403, 'forbidden', 'only an active test run of the project (or the owner) reports a gate');
      }
      by = { kind: 'run', actor: `run:${run.id}`, runId: run.id, mode: 'test' };
    } else if (call.principal?.scope === 'owner') {
      by = { kind: 'owner', actor: 'owner' };
    } else {
      throw new HttpError(403, 'forbidden', 'only the owner or a test run reports a pre-merge gate');
    }
    if (!gateHoldRun(task)) {
      throw new HttpError(
        409,
        'conflict',
        `${task.key} is not a pending pre-merge gate hold (a backlog merge task labelled pre-gate)`,
      );
    }
    if (!deps.merges?.settleGate) throw new HttpError(503, 'unavailable', 'merging is not available here');
    const out = await deps.merges.settleGate(task, call.body, by);
    return {
      task: service.load(task.id),
      merges: out.merges.map((m) => ({
        repo: m.repo,
        base: m.base,
        status: m.result.status,
        ...('message' in m.result ? { message: m.result.message } : {}),
      })),
      rejected: out.rejected,
    };
  });
  action(routes.startTask, 'start');
  action(routes.verifyTask, 'verify');
  action(routes.completeTask, 'done');
  action(routes.rejectTask, 'reject');
  action(routes.blockTask, 'block');
  action(routes.reopenTask, 'reopen');
  action(routes.unreadyTask, 'unready');
  action(routes.cancelTask, 'cancel');
  action(routes.releaseTask, 'release');
  registerRoute(api, routes.waitOwner, deps, async ({ params, body, principal, expectVersion }) => {
    const actor = who(principal);
    const task = service.waitOwner(expectVersion(service.load(params.id)), body, actor);
    // From a running run: push its branch and tell the owner how to get the build (task VM-276).
    if (builds && actor.kind === 'run' && task.waiting_on) {
      await builds.afterWaitOwner(task, task.waiting_on, actor.runId).catch(() => null);
    }
    return task;
  });
  registerRoute(api, routes.writeHandoff, deps, ({ params, body, principal, expectVersion }) =>
    service.handoff(expectVersion(service.load(params.id)), body.text, who(principal)),
  );
  // Notes (task VM-879): append-only; the task's version is not checked (a note never collides with an edit).
  registerRoute(api, routes.addTaskNote, deps, ({ params, body, principal }) =>
    service.addNote(service.load(params.id), body.text, who(principal)),
  );
  registerRoute(api, routes.getTaskNotes, deps, ({ params }) => ({
    items: service.notes(service.load(params.id)).items,
  }));
  // Every assumption also becomes an `assumption` inbox item (task VM-97) when the inbox is wired: a card with a risk or
  // per `inbox.assumption_cards`, else recorded as confirmed (task VM-1621).
  registerRoute(api, routes.addAssumption, deps, ({ params, body, principal, expectVersion }) => {
    const task = expectVersion(service.load(params.id));
    return inbox
      ? inbox.recordAssumption(task, body.text, who(principal), {
          risky: body.risky === true,
          ...(body.risk ? { risk: body.risk } : {}),
        }).task
      : service.addAssumption(task, body.text, who(principal));
  });
  registerRoute(api, routes.bulkTasks, deps, ({ body, principal }) =>
    service.bulk(body.ops, principal?.grant ?? null, who(principal), { checkDuplicates: true }),
  );
}
