// Rights of run types and controllers (task VM-878, SPEC §12 "Rights of run types and controllers"; VM-803 proposal
// §4.1). An in-memory master, one token per role minted by the dispatcher exactly as a session gets it
// (NodeRunDispatcher.sessionEnv: `run:<id>` for dev/test/merge/research/design/chat runs, `controller:<project>` for the
// project controller, `controller:global` for the global controller), and one representative call per capability row.
//
// 1. The matrix block asserts today's answer of every row for all nine roles (`ok` = 2xx, else the status). A VM-803
//    task that changes a right (T-notes VM-879, T-filing VM-880, T-reads VM-883, T-images VM-884, T-actions VM-885,
//    T-scope VM-886 …) flips its cells here, in the same commit as the SPEC matrix.
// 2. The owner-only block must stay refused (403/404) for all nine roles: secrets, API tokens, inbox secret answers,
//    danger switches, controllers.*, permissions.*, gates, gate approvals, host exec and node runtime switches.
//
// Set VIBEM_RIGHTS_OUT=<file> to write the measured matrix as Markdown (the table under SPEC §12's matrix).
import { joinMaster, NodeAgent, nodeHello } from '@vibem/node';
import type { Node, Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { writeFileSync } from 'node:fs';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { NodeRunDispatcher } from '../src/runs/dispatch.js';
import { memoryDb } from './db.js';
import { listenOnTestPort } from './ports.js';

/**
 * `research` and `design` are runs recorded in those modes before VM-1839 (research and design tasks run as dev runs
 * now): they use the dev role (VM-1890) and keep their kind's task rules (VM-880/885).
 */
const RUN_ROLES = ['dev', 'test', 'ptest', 'merge', 'research', 'design', 'chat'] as const;
const ROLES = [...RUN_ROLES, 'pctl', 'gctl'] as const;
type Role = (typeof ROLES)[number];
type RunRole = (typeof RUN_ROLES)[number];
const MODE: Record<RunRole, 'dev' | 'test' | 'merge' | 'research' | 'design' | 'chat'> = {
  dev: 'dev',
  test: 'test',
  ptest: 'test',
  merge: 'merge',
  research: 'research',
  design: 'design',
  chat: 'chat',
};

let db: MasterDatabase;
let app: FastifyInstance;
/** The project every role works in; `ptest` works in `par` (workflow.max_merge_test_runs = 2 → role parallel_test). */
let project: Project;
let par: Project;
let other: Project;
let node: Node;
/** The internal project (the global controller's) and a session token as the dispatcher mints it (VM-893). */
let internal: Project;
let sessionToken: (run: { id: string; project_id: string }) => string;
const tok = {} as Record<Role | 'owner', string>;
/** Per role: its run (controllers: their controller run), tasks it holds and tasks it does not. */
interface Fixture {
  run: string;
  project: Project;
  own: Task;
  ownReady: Task;
  review: Task;
  ownerTask: Task;
  runDup: Task;
  original: Task;
  /** The parent of `own` (a related task, VM-886). */
  parent: Task;
  /** A task the role filed (`created_by` = its actor). */
  filed: Task;
  /** A dev run of the role's project that the stop/steer/read calls aim at. */
  target: string;
  /** VM-883: an ended run whose task_ids share `own` (a related run: an earlier attempt of a task the role holds). */
  related: string;
  /** VM-885: an owner-filed ready duplicate nobody holds, one an active peer run holds, an in-progress task the role
   * holds (to release) and one the peer holds. */
  ownerDup: Task;
  heldDup: Task;
  toRelease: Task;
  heldElse: Task;
  /** VM-2009: in-progress tasks the peer holds, for block and wait-owner by others. */
  heldBlock: Task;
  heldWait: Task;
}
const fx = {} as Record<Role, Fixture>;
let foreignRun = '';
/** VM-1773: a job of each fixture project and a global one. */
let projectJob: Record<string, string> = {};
let globalJob = '';
let approvalItem = '';
const foreignInbox = {} as Record<string, string>;
/** row → role → cell, for the Markdown output. */
const matrix = new Map<string, Partial<Record<Role, string>>>();

async function inject(secret: string, method: string, url: string, payload?: object) {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${secret}` },
    ...(payload ? { payload } : {}),
  });
  let body: { error?: { code?: string; message?: string } } = {};
  try {
    body = res.body ? (res.json() as typeof body) : {};
  } catch {
    // non-JSON body
  }
  return { status: res.statusCode, body };
}

async function ownerCall(method: string, url: string, payload?: object) {
  const r = await inject(tok.owner, method, url, payload);
  if (r.status >= 300) throw new Error(`setup ${method} ${url}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as never;
}

let seq = 0;
function task(
  p: Project,
  title: string,
  extra: Partial<Parameters<MasterDatabase['repos']['tasks']['create']>[0]> = {},
) {
  seq++;
  return db.repos.tasks.create({ project_id: p.id, title: `${title} ${seq}`, created_by: 'owner', ...extra });
}

const devRun = (p: Project) =>
  db.repos.runs.create({ project_id: p.id, mode: 'dev', provider: 'claude', model: 'm', effort: 'low' });

beforeAll(async () => {
  // Real time: the direct-mode dev phase gate (VM-1786) compares the runs' start with the real clock.
  db = memoryDb(Date.now());
  const tokens = new TokenService({ repos: db.repos });
  tok.owner = tokens.create({ scope: 'owner' }).secret;
  project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  par = db.repos.projects.create({ slug: 'par', name: 'Parallel' });
  other = db.repos.projects.create({ slug: 'blog', name: 'Blog' });
  // The global controller is the controller of the internal project (task 77).
  internal = db.repos.projects.create({ slug: 'vibem-internal', name: 'Internal', internal: true } as never);
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
  // Each role's token makes far more calls than the run rate allows in a burst (60, then 5/s): on a fast machine the last
  // tests got 429 instead of the right's answer (VM-3157). The rate itself is tested in guards.test.ts.
  const rate = { per_minute: 100_000, burst: 100_000 };
  await ownerCall('PATCH', '/config', { guards: { rate: { run: rate, controller: rate, owner: rate } } });
  node = db.repos.nodes.create({ name: 'pi', arch: 'arm64' });
  await ownerCall('PATCH', `/projects/${par.id}/config`, { workflow: { max_merge_test_runs: 2 } });
  // The old defaults (VM-1723 made lanes and 2 test sessions the default): one test session, lanes off.
  for (const p of [project, other]) {
    await ownerCall('PATCH', `/projects/${p.id}/config`, { workflow: { max_dev_runs: 1, max_merge_test_runs: 1 } });
  }
  // The cycle gate would answer 409 cycle_full to dev starts and hide the rights behind it.
  for (const p of [project, par]) {
    await ownerCall('PATCH', `/projects/${p.id}/config`, { cycle: { size: 100 } });
  }
  foreignRun = devRun(other).id;
  const job = (projectId: string | null) =>
    db.repos.jobs!.create({
      kind: projectId ? 'repo_sync' : 'gc',
      scope: projectId ? 'project' : 'global',
      project_id: projectId,
      created_by: 'owner',
    } as never).id;
  projectJob = { [project.id]: job(project.id), [par.id]: job(par.id) };
  globalJob = job(null);
  const targets = { [project.id]: devRun(project).id, [par.id]: devRun(par).id };
  // Tokens as a session gets them: the dispatcher's own sessionEnv.
  const dispatcher = new NodeRunDispatcher({
    repos: db.repos,
    nodes: { startRun: () => Promise.resolve(), stopRun: () => Promise.resolve(true) },
    runs: { end: () => undefined } as never,
    tokens,
  });
  sessionToken = (run) => dispatcher.sessionEnv({ ...run, node_id: node.id }).VIBEM_TOKEN!;
  for (const role of ROLES) {
    const p = role === 'ptest' ? par : project;
    const parent = task(p, `parent near ${role}`, { status: 'ready' });
    const own = task(p, `own of ${role}`, { status: 'in_progress', parent_id: parent.id });
    const ownReady = task(p, `own ready of ${role}`, { status: 'ready' });
    const review = task(p, `review for ${role}`, { status: 'review' });
    const ownerTask = task(p, `owner task near ${role}`, { status: 'ready', acceptance: ['works'] });
    const original = task(p, `original for ${role}`, { status: 'ready' });
    const peer = devRun(p);
    const runDup = task(p, `duplicate filed by a run near ${role}`, { status: 'ready', created_by: `run:${peer.id}` });
    const ownerDup = task(p, `owner-filed duplicate near ${role}`, { status: 'backlog' });
    const heldDup = task(p, `duplicate held by a peer near ${role}`, { status: 'ready' });
    const toRelease = task(p, `to release by ${role}`, { status: 'in_progress' });
    const heldElse = task(p, `held by a peer near ${role}`, { status: 'in_progress' });
    const heldBlock = task(p, `held by a peer, to block, near ${role}`, { status: 'in_progress' });
    const heldWait = task(p, `held by a peer, to send to the owner, near ${role}`, { status: 'in_progress' });
    db.repos.runs.update(peer.id, {
      status: 'running',
      task_ids: [heldDup.id, heldElse.id, heldBlock.id, heldWait.id],
    });
    const isRun = (RUN_ROLES as readonly string[]).includes(role);
    const run = db.repos.runs.create({
      project_id: role === 'gctl' ? internal.id : p.id,
      mode: isRun ? MODE[role as RunRole] : 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      task_ids: [own.id, ownReady.id, toRelease.id, ...(role === 'test' || role === 'ptest' ? [review.id] : [])],
    });
    const related = db.repos.runs.create({
      project_id: p.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      task_ids: [own.id],
    });
    db.repos.runs.update(related.id, { status: 'failed' });
    const filed = task(p, `filed by ${role}`, {
      status: 'backlog',
      created_by: isRun ? `run:${run.id}` : role === 'gctl' ? 'controller:global' : `controller:${p.id}`,
    });
    const env = dispatcher.sessionEnv({ id: run.id, project_id: run.project_id, node_id: node.id });
    tok[role] = env.VIBEM_TOKEN!;
    fx[role] = {
      run: run.id,
      project: p,
      own,
      ownReady,
      review,
      ownerTask,
      runDup,
      original,
      parent,
      filed,
      target: targets[p.id]!,
      related: related.id,
      ownerDup,
      heldDup,
      toRelease,
      heldElse,
      heldBlock,
      heldWait,
    };
  }
  // The scopes are the dispatcher's: run-scoped, project controller, global controller.
  expect(tokens.resolve(tok.dev)?.grant).toMatchObject({ kind: 'run', run: fx.dev.run });
  expect(tokens.resolve(tok.pctl)?.grant).toMatchObject({ kind: 'controller', project: project.id });
  expect(tokens.resolve(tok.gctl)?.grant).toMatchObject({ kind: 'controller', project: null });
  approvalItem = (
    (await ownerCall('POST', '/inbox', {
      type: 'approval',
      project_id: project.id,
      title: 'Deploy prod?',
      gate: 'publish',
      options: [
        { key: 'approve', label: 'Approve' },
        { key: 'reject', label: 'Reject' },
      ],
    })) as { id: string }
  ).id;
  for (const p of [project, par]) {
    foreignInbox[p.id] = (
      (await ownerCall('POST', '/inbox', { type: 'question', project_id: p.id, title: 'Owner note' })) as { id: string }
    ).id;
  }
});

afterAll(async () => {
  if (process.env.VIBEM_RIGHTS_OUT) {
    const lines = [
      `| row | ${ROLES.join(' | ')} |`,
      `|---|${ROLES.map(() => '---').join('|')}|`,
      ...[...matrix.entries()].map(([row, cells]) => `| ${row} | ${ROLES.map((r) => cells[r] ?? '').join(' | ')} |`),
    ];
    writeFileSync(process.env.VIBEM_RIGHTS_OUT, lines.join('\n') + '\n');
  }
  await app?.close();
  db?.close();
});

type Call = [method: string, url: string, payload?: object];
interface Row {
  /** Capability id of `packages/shared/src/permissions-catalog.ts` (SPEC §12 matrix) + what the call does. */
  row: string;
  /** Today's answer per role, in ROLES order: `ok` (2xx) or the status. */
  expect: string;
  call: (f: Fixture, r: Role) => Call;
}

/** One cell: `ok` for 2xx, else the status. */
const cell = (s: number) => (s < 300 ? 'ok' : String(s));

/**
 * Runs the rows row by row (roles in ROLES order) and compares every row's nine cells with its expectation in one
 * assertion, so a failure shows every changed row at once.
 */
async function check(rows: Row[]) {
  const actual: Record<string, string> = {};
  const expected: Record<string, string> = {};
  for (const { row, expect: want, call } of rows) {
    const cells: Partial<Record<Role, string>> = {};
    for (const r of ROLES) {
      const [method, url, payload] = call(fx[r], r);
      cells[r] = cell((await inject(tok[r], method, url, payload)).status);
    }
    matrix.set(row, cells);
    actual[row] = ROLES.map((r) => cells[r]).join(' ');
    expected[row] = want.trim().split(/\s+/).join(' ');
  }
  expect(actual).toEqual(expected);
}

//                     dev  test ptest merge res  des  chat pctl gctl
const ALL_OK = '       ok   ok   ok   ok   ok   ok   ok   ok   ok';
const CTL_ONLY = '     403  403  403  403  403  403  403  ok   ok';
const RUNS_ONLY = '    ok   ok   ok   ok   ok   ok   ok   403  403';
const GC_ONLY = '      403  403  403  403  403  403  403  403  ok';

describe('rights matrix of run types and controllers (today; VM-803 tasks flip their rows)', () => {
  const pid = (f: Fixture) => f.project.id;
  // The tasks rows run as three tests in order (about 270 requests: one test took over the 15 s budget under the
  // gate's load, VM-1948); later rows build on earlier writes (the revert row undoes the priority row's write).
  it('tasks: reads and edits', async () => {
    await check([
      { row: 'tasks.read: list project tasks', expect: ALL_OK, call: (f) => ['GET', `/projects/${pid(f)}/tasks`] },
      {
        row: 'projects.read_other: tasks of another project',
        expect: GC_ONLY,
        call: () => ['GET', `/projects/${other.id}/tasks`],
      },
      {
        row: 'tasks.edit: own task description',
        expect: ALL_OK,
        call: (f) => ['PATCH', `/tasks/${f.own.id}`, { description: 'own notes' }],
      },
      {
        // VM-886: related tasks (held or filed, their parent, subtasks, asking task) stay open to runs.
        row: 'tasks.edit: the parent of its own task (related)',
        expect: ALL_OK,
        call: (f, r) => ['PATCH', `/tasks/${f.parent.id}`, { description: `parent notes by ${r}` }],
      },
      {
        // VM-886: runs 403 with a hint to vibem task note (was every role).
        row: "tasks.edit: another's description (overwrite)",
        expect: CTL_ONLY,
        call: (f, r) => ['PATCH', `/tasks/${f.ownerTask.id}`, { description: `rewritten by ${r}` }],
      },
      {
        row: "tasks.edit: another's acceptance (overwrite)",
        expect: CTL_ONLY,
        call: (f, r) => ['PATCH', `/tasks/${f.ownerTask.id}`, { acceptance: [`changed by ${r}`] }],
      },
      {
        // VM-886: runs set the priority of tasks they filed only.
        row: "tasks.priority: another's priority",
        expect: CTL_ONLY,
        call: (f) => ['PATCH', `/tasks/${f.ownerTask.id}`, { priority: 0 }],
      },
      {
        row: 'tasks.priority: a task it filed',
        expect: ALL_OK,
        call: (f) => ['PATCH', `/tasks/${f.filed.id}`, { priority: 0 }],
      },
      {
        row: 'tasks.depends_on: its own task',
        expect: ALL_OK,
        call: (f) => ['PATCH', `/tasks/${f.own.id}`, { depends_on: [f.original.id] }],
      },
      {
        row: "tasks.depends_on: another's dependencies",
        expect: CTL_ONLY,
        call: (f) => ['PATCH', `/tasks/${f.ownerTask.id}`, { depends_on: [f.original.id] }],
      },
      {
        row: "tasks.set_status: another's status (PATCH)",
        expect: CTL_ONLY,
        call: (f) => ['PATCH', `/tasks/${f.ownerTask.id}`, { status: 'backlog', reason: 'rights test: parked' }],
      },
      {
        row: "tasks.allow_tasks: on another's task",
        expect: CTL_ONLY,
        call: (f) => ['PATCH', `/tasks/${f.ownerTask.id}`, { allow_tasks: true }],
      },
      {
        // VM-879: every role (was controllers only, no route).
        row: "tasks.note: note another's task",
        expect: ALL_OK,
        call: (f, r) => ['POST', `/tasks/${f.ownerTask.id}/notes`, { text: `evidence from ${r}` }],
      },
      {
        // VM-886: still 2xx for every role; a run's write appends a signed section to a handoff another run wrote
        // (contents: packages/master/test/task-scope.test.ts).
        row: 'tasks.handoff: write a handoff',
        expect: ALL_OK,
        call: (f, r) => ['POST', `/tasks/${f.review.id}/handoff`, { text: `written by ${r}` }],
      },
    ]);
  });

  it('tasks: start, review, verify, duplicates, release', async () => {
    await check([
      {
        row: 'tasks.start: own ready task',
        expect: 'ok 403 403 ok ok ok ok ok ok',
        call: (f) => ['POST', `/tasks/${f.ownReady.id}/start`, {}],
      },
      {
        row: 'tasks.review: own in_progress → review',
        expect: 'ok 403 403 ok ok ok ok ok ok',
        call: (f) => ['POST', `/tasks/${f.own.id}/review`, {}],
      },
      {
        // VM-885: merge runs start only merge tasks, research/design runs only their types (this one is a feature).
        row: 'tasks.start: a ready task it does not hold',
        expect: 'ok 403 403 403 403 403 ok ok ok',
        call: (f) => ['POST', `/tasks/${f.original.id}/start`, {}],
      },
      {
        row: 'tasks.verify: a review task',
        expect: '403 ok ok 403 403 403 403 ok ok',
        call: (f) => ['POST', `/tasks/${f.review.id}/verify`, {}],
      },
      {
        row: 'tasks.cancel_duplicate: a run-filed duplicate',
        expect: ALL_OK,
        call: (f) => [
          'POST',
          `/tasks/${f.runDup.id}/cancel`,
          { note: 'same as original', duplicate_of: f.original.key },
        ],
      },
      {
        // VM-885: any backlog/ready duplicate, whoever filed it (was controllers only); the owner gets a notice.
        row: 'tasks.cancel_duplicate: an owner-filed duplicate',
        expect: ALL_OK,
        call: (f) => [
          'POST',
          `/tasks/${f.ownerDup.id}/cancel`,
          { note: 'same as original', duplicate_of: f.original.key },
        ],
      },
      {
        row: 'tasks.cancel_duplicate: a duplicate another run holds',
        expect: CTL_ONLY,
        call: (f) => [
          'POST',
          `/tasks/${f.heldDup.id}/cancel`,
          { note: 'same as original', duplicate_of: f.original.key },
        ],
      },
      {
        // VM-885: every role gives back a task it holds (was nobody but controllers through reopen).
        row: 'tasks.release: own in_progress task',
        expect: ALL_OK,
        call: (f, r) => ['POST', `/tasks/${f.toRelease.id}/release`, { note: `released by ${r}` }],
      },
      {
        row: 'tasks.release: a task another run holds',
        expect: CTL_ONLY,
        call: (f, r) => ['POST', `/tasks/${f.heldElse.id}/release`, { note: `released by ${r}` }],
      },
      {
        // VM-2009: parking a task takes it from its holder: only the holder (or a controller) does it.
        row: 'tasks.block: a task another run holds',
        expect: '409 403 403 409 409 409 ok ok ok',
        call: (f) => ['POST', `/tasks/${f.heldBlock.id}/block`, { note: 'blocked by a sibling' }],
      },
      {
        row: 'tasks.wait_owner: a task another run holds',
        expect: '409 409 409 409 409 409 ok ok ok',
        call: (f) => [
          'POST',
          `/tasks/${f.heldWait.id}/wait-owner`,
          {
            owner_steps: [{ do: 'Open the page on a phone', look_for: 'no sideways scrolling', minutes: 2 }],
            place: 'Phone',
            verified_in: 'fixtures',
            evidence: 'unit tests of the page',
            left_for_owner: 'a real phone',
          },
        ],
      },
      {
        row: 'tasks.set_status: reopen',
        expect: CTL_ONLY,
        call: (f) => ['POST', `/tasks/${f.original.id}/reopen`, {}],
      },
    ]);
  });

  it('project files: every role reads them, only controllers change them (VM-3075)', async () => {
    const files = (f: Fixture) => `/projects/${f.project.id}/project-files`;
    await check([
      { row: 'project_files.read: list', expect: ALL_OK, call: (f) => ['GET', files(f)] },
      {
        row: 'project_files.write: add',
        expect: CTL_ONLY,
        call: (f, r) => ['POST', files(f), { entries: [{ path: `rights-${r}`, type: 'dir' }] }],
      },
      {
        row: 'project_files.write: remove',
        // Destructive: a controller's call waits for the owner's approval.
        expect: '403 403 403 403 403 403 403 409 409',
        call: (f, r) => ['DELETE', `${files(f)}?path=rights-${r}`],
      },
    ]);
  });

  it('builds: every role records them, only controllers remove one (VM-3139)', async () => {
    const image = { ref: 'registry.example.com/app:1' };
    const made: Partial<Record<Role, string>> = {};
    await check([
      {
        row: 'artifacts.create: record a build',
        expect: ALL_OK,
        call: (f, r) => ['POST', '/builds', { project: f.project.id, package: `app-${r}`, image }],
      },
      { row: 'artifacts.read: list builds', expect: ALL_OK, call: (f) => ['GET', `/builds?project=${f.project.id}`] },
      {
        row: 'artifacts.create: recommend a build',
        expect: ALL_OK,
        call: (f, r) => {
          made[r] = db.repos.builds.list({ project_id: f.project.id, package: `app-${r}` })[0]!.id;
          return ['PATCH', `/builds/${made[r]}`, { recommended: true }];
        },
      },
      {
        row: 'artifacts.create: record an installation',
        expect: ALL_OK,
        call: (_f, r) => ['POST', `/builds/${made[r]}/installs`, { kind: 'server', target: 'web-1' }],
      },
      { row: 'artifacts.delete: remove a build', expect: CTL_ONLY, call: (_f, r) => ['DELETE', `/builds/${made[r]}`] },
    ]);
  });

  it('tasks: filing and reverting (rows read the earlier tasks rows’ writes)', async () => {
    await check([
      {
        // VM-880: research and design runs file any type (as backlog unless their task allows ready follow-ups).
        row: 'tasks.create: a feature',
        expect: ALL_OK,
        call: (f, r) => ['POST', `/projects/${pid(f)}/tasks`, { title: `feature by ${r}`, type: 'feature' }],
      },
      {
        row: 'tasks.create: a P0 bug',
        expect: ALL_OK,
        // The roles file the same bug: past VM-1898's similar-task check (409 similar_tasks), this row tests the right.
        call: (f, r) => [
          'POST',
          `/projects/${pid(f)}/tasks`,
          { title: `bug by ${r}`, type: 'bug', priority: 0, not_duplicate: true },
        ],
      },
      {
        // VM-880: run tokens file in bulk too (create ops only; tasks.test.ts and research-link.test.ts check the rest).
        row: 'tasks.create_bulk: bulk file',
        expect: ALL_OK,
        call: (f, r) => [
          'POST',
          '/tasks/bulk',
          { ops: [{ op: 'create', project_id: pid(f), task: { title: `bulk by ${r}` } }] },
        ],
      },
      {
        // VM-886: the role's own last write on its filed task (the priority row above).
        row: 'tasks.revert_own: undo its own last write',
        expect: ALL_OK,
        call: (f) => ['POST', `/tasks/${f.filed.id}/revert`],
      },
      {
        row: 'tasks.history_revert: revert a task',
        expect: CTL_ONLY,
        call: (f) => ['POST', '/history/revert', { entity: 'task', id: f.review.id, version: 1 }],
      },
    ]);
  });

  it('tasks.revert_own refuses versions written by others', async () => {
    // The owner writes last on every role's owner task: nobody's own last write is the newest (VM-886).
    for (const r of ROLES) await ownerCall('PATCH', `/tasks/${fx[r].ownerTask.id}`, { title: `owner title ${r}` });
    await check([
      {
        row: 'tasks.revert_own: a task someone else wrote last',
        expect: '409 409 409 409 409 409 409 409 409',
        call: (f) => ['POST', `/tasks/${f.ownerTask.id}/revert`],
      },
    ]);
  });

  it('lanes, scheduler, runs', async () => {
    await check([
      { row: 'lanes.read: list', expect: ALL_OK, call: (f) => ['GET', `/projects/${pid(f)}/lanes`] },
      {
        // Controllers pass the rights check and meet the fixture: parallel lanes are off (workflow.max_dev_runs = 1).
        row: 'lanes.edit: open a lane',
        expect: '403 403 403 403 403 403 403 409 409',
        call: (f, r) => [
          'POST',
          `/projects/${pid(f)}/lanes`,
          { name: `lane ${r}`, owned_paths: [`src/${r}/**`], justification: 'rights test: independent paths' },
        ],
      },
      { row: 'scheduler: next (own mode)', expect: ALL_OK, call: (f) => ['GET', `/projects/${pid(f)}/tasks/next`] },
      {
        row: 'scheduler: next (another mode: merge)',
        expect: '403 403 403 ok 403 403 403 ok ok',
        call: (f) => ['GET', `/projects/${pid(f)}/tasks/next?mode=merge`],
      },
      {
        // Controllers: no node is connected — the preview answers 200 with the refusal (VM-1256).
        row: 'runs.start: start a run',
        expect: '403 403 403 403 403 403 403 ok ok',
        call: (f) => ['POST', `/projects/${pid(f)}/runs/preview`, { mode: 'dev' }],
      },
      // VM-883, VM-1773: every role lists and reads every run of its project (show, transcript, system log).
      { row: 'runs.read: list runs', expect: ALL_OK, call: (f) => ['GET', `/runs?project=${pid(f)}`] },
      { row: 'runs.read_own: show own run', expect: ALL_OK, call: (f) => ['GET', `/runs/${f.run}`] },
      { row: 'runs.read_own: system log of own run', expect: ALL_OK, call: (f) => ['GET', `/runs/${f.run}/log`] },
      { row: 'runs.read_own: own transcript', expect: ALL_OK, call: (f) => ['GET', `/runs/${f.run}/transcript`] },
      { row: 'runs.read: a related run', expect: ALL_OK, call: (f) => ['GET', `/runs/${f.related}`] },
      { row: 'runs.read: another run of the project', expect: ALL_OK, call: (f) => ['GET', `/runs/${f.target}`] },
      {
        row: 'runs.read: transcript of another run',
        expect: ALL_OK,
        call: (f) => ['GET', `/runs/${f.target}/transcript`],
      },
      { row: 'runs.read: system log of another run', expect: ALL_OK, call: (f) => ['GET', `/runs/${f.target}/log`] },
      // VM-1773: jobs of the project like runs; global jobs stay the owner's and the global controller's.
      { row: 'runs.read: jobs of the project', expect: ALL_OK, call: (f) => ['GET', `/jobs?project=${pid(f)}`] },
      {
        row: 'runs.read: job counts of the project',
        expect: ALL_OK,
        call: (f) => ['GET', `/jobs/stats?project=${pid(f)}`],
      },
      { row: 'runs.read: a job of the project', expect: ALL_OK, call: (f) => ['GET', `/jobs/${projectJob[pid(f)]}`] },
      {
        row: 'runs.read: log of a job of the project',
        expect: ALL_OK,
        call: (f) => ['GET', `/jobs/${projectJob[pid(f)]}/logs`],
      },
      { row: 'projects.read_other: a global job', expect: GC_ONLY, call: () => ['GET', `/jobs/${globalJob}`] },
      {
        row: 'projects.read_other: transcript of a run of another project',
        expect: GC_ONLY,
        call: () => ['GET', `/runs/${foreignRun}/transcript`],
      },
      {
        row: 'projects.read_other: a run of another project',
        expect: GC_ONLY,
        call: () => ['GET', `/runs/${foreignRun}`],
      },
      {
        // The project controller stops the target; the global controller then finds it ended (409).
        row: 'runs.stop: another run',
        expect: '403 403 403 403 403 403 403 ok 409',
        call: (f) => ['POST', `/runs/${f.target}/stop`, {}],
      },
      {
        row: 'runs.steer: another run',
        expect: '403 403 403 403 403 403 403 409 409',
        call: (f) => ['POST', `/runs/${f.target}/steer`, { text: 'rights test' }],
      },
      {
        row: 'controller.request: from its own run',
        expect: RUNS_ONLY,
        call: (f, r) => ['POST', `/runs/${f.run}/controller-request`, { summary: `rights test from ${r}` }],
      },
      {
        // VM-882: every role posts notices (no answer, no controller turn).
        row: 'notice.create: a heads-up',
        expect: ALL_OK,
        call: (f, r) => ['POST', `/projects/${f.project.id}/notices`, { text: `heads-up from ${r}` }],
      },
      {
        // VM-887: every role files deferred follow-ups (a backlog task with a trigger).
        row: 'followup.create: when its task merges',
        expect: ALL_OK,
        call: (f, r) => [
          'POST',
          `/projects/${f.project.id}/followups`,
          { title: `follow-up by ${r}`, when: `merged:${f.original.key}` },
        ],
      },
    ]);
  });

  it('memory, inbox, artifacts, search, activity', async () => {
    await check([
      { row: 'memory.read: search', expect: ALL_OK, call: (f) => ['GET', `/projects/${pid(f)}/memory`] },
      {
        row: 'memory.write: add a fact',
        expect: ALL_OK,
        call: (f, r) => ['POST', `/projects/${pid(f)}/memory`, { kind: 'fact', title: `fact by ${r}` }],
      },
      {
        row: 'memory.state: replace the project state',
        expect: CTL_ONLY,
        call: (f, r) => ['PUT', `/projects/${pid(f)}/state`, { body: `state by ${r}` }],
      },
      { row: 'inbox.read_own: list', expect: ALL_OK, call: (f) => ['GET', `/inbox?project=${pid(f)}`] },
      {
        row: 'inbox.create: ask a question',
        expect: ALL_OK,
        call: (f, r) => ['POST', '/inbox', { type: 'question', project_id: pid(f), title: `q by ${r}` }],
      },
      {
        row: 'inbox.create: an owner_task',
        expect: CTL_ONLY,
        call: (f, r) => ['POST', '/inbox', { type: 'owner_task', project_id: pid(f), title: `check by ${r}` }],
      },
      {
        // VM-1890: research/design runs use the dev role (they read the project inbox until then).
        row: 'inbox.read_project: an item it did not create',
        expect: '404 404 404 404 404 404 ok ok ok',
        call: (f) => ['GET', `/inbox/${foreignInbox[pid(f)]}`],
      },
      {
        // The project controller answers it; the global controller then finds it answered (409).
        row: "inbox.answer: another's question",
        expect: '403 403 403 403 403 403 403 ok 409',
        call: (f, r) => ['POST', `/inbox/${foreignInbox[pid(f)]}/answer`, { text: `answered by ${r}` }],
      },
      { row: 'artifacts.read: gallery', expect: ALL_OK, call: (f) => ['GET', `/gallery?project=${pid(f)}`] },
      { row: 'artifacts.read: list', expect: ALL_OK, call: (f) => ['GET', `/artifacts?project=${pid(f)}`] },
      {
        // VM-883: every role searches its project and reads its activity; other projects stay refused.
        row: 'activity.search: project search',
        expect: ALL_OK,
        call: (f) => ['GET', `/search?q=x&project=${pid(f)}`],
      },
      { row: 'activity.read: project activity', expect: ALL_OK, call: (f) => ['GET', `/activity?project=${pid(f)}`] },
      {
        row: 'projects.read_other: search another project',
        expect: GC_ONLY,
        call: () => ['GET', `/search?q=x&project=${other.id}`],
      },
      {
        row: 'projects.read_other: activity of another project',
        expect: GC_ONLY,
        call: () => ['GET', `/activity?project=${other.id}`],
      },
    ]);
  });

  // VM-3161: the small own actions of work runs (their rules: packages/master/src/runs/narrow-rights.test.ts). Without a
  // repo host the two that ask it end in an error after the right was granted.
  it('narrow rights: work runs have them, chats and controllers do not', async () => {
    const WORK_RUNS = 'ok ok ok ok ok ok 403 403 403';
    const reason = 'rights test of the narrow action';
    const made = {} as Record<Role, { memory: string; item: string; blocker: string; waits: string }>;
    for (const r of ROLES) {
      const p = fx[r].project.id;
      const post = async (url: string, body: object) =>
        ((await inject(tok[r], 'POST', url, body)).body as unknown as { id: string }).id;
      const waits = task(p === par.id ? par : project, `waits ${r}`, { status: 'in_progress' });
      const held = db.repos.runs.get(fx[r].run)!.task_ids;
      db.repos.runs.update(fx[r].run, { task_ids: [...held, waits.id] });
      const blocker = (await ownerCall('POST', `/projects/${p}/tasks`, {
        title: `Blocker number ${ROLES.indexOf(r)} of ${r}`,
        status: 'backlog',
        priority: 3,
        allow_duplicate: true,
      })) as { id: string };
      made[r] = {
        memory: await post(`/projects/${p}/memory`, { kind: 'fact', title: `entry of ${r}` }),
        item: await post('/inbox', { type: 'question', project_id: p, title: `Still needed by ${r}?` }),
        blocker: blocker.id,
        waits: waits.id,
      };
    }
    const WHAT = ['cable', 'printer', 'router', 'badge', 'camera', 'tablet', 'speaker', 'scanner', 'monitor'];
    await check([
      {
        row: 'memory.edit_own: change an entry it created',
        expect: WORK_RUNS,
        call: (_f, r) => ['POST', `/memory/${made[r].memory}/own`, { patch: { body: 'b' }, reason }],
      },
      {
        row: 'inbox.withdraw_own: withdraw its question',
        expect: WORK_RUNS,
        call: (_f, r) => ['POST', `/inbox/${made[r].item}/withdraw`, { reason }],
      },
      {
        row: 'inbox.owner_task: create an owner task',
        expect: WORK_RUNS,
        call: (f, r) => [
          'POST',
          `/runs/${f.run}/owner-task`,
          { title: `Connect the ${WHAT[ROLES.indexOf(r)]}`, steps: `${WHAT[ROLES.indexOf(r)]}`, reason },
        ],
      },
      {
        row: 'tasks.unblock: a backlog task its own waits for',
        expect: WORK_RUNS,
        call: (_f, r) => ['POST', `/tasks/${made[r].blocker}/unblock`, { for: made[r].waits, reason }],
      },
      {
        row: 'tasks.raise_red_gate: no repo host here',
        expect: '404 404 404 404 404 404 403 403 403',
        call: (_f, r) => ['POST', `/tasks/${made[r].blocker}/raise`, { check: 'Gate', reason }],
      },
      {
        row: 'integrations.ci_own_branch: no repo host here',
        expect: '404 404 404 404 404 404 403 403 403',
        call: (f) => ['POST', `/runs/${f.run}/ci`, { workflow: 'ci.yml', on: 'own_branch', reason }],
      },
      {
        row: 'integrations.ci_check: no repo host here',
        expect: '404 404 404 404 404 404 403 403 403',
        call: (f) => ['POST', `/runs/${f.run}/ci`, { workflow: 'ci.yml', on: 'integration', reason }],
      },
    ]);
  });

  it('config, prompts, nodes, repos', async () => {
    await check([
      { row: 'config.read: project config', expect: ALL_OK, call: (f) => ['GET', `/projects/${pid(f)}/config`] },
      {
        row: 'config.write: project config (modes.dev.effort)',
        expect: CTL_ONLY,
        call: (f) => ['PATCH', `/projects/${pid(f)}/config`, { modes: { dev: { effort: 'high' } } }],
      },
      { row: 'config.read_global: global config', expect: GC_ONLY, call: () => ['GET', '/config'] },
      {
        row: 'config.write_global: schedule.quiet_hours',
        expect: GC_ONLY,
        call: () => ['PATCH', '/config', { schedule: { quiet_hours: '22:00-07:00' } }],
      },
      {
        row: 'config.prompts: a prompt agents may not edit',
        expect: CTL_ONLY,
        call: (f) => ['PUT', `/projects/${pid(f)}/prompts/dev`, { body: 'rights test prompt' }],
      },
      { row: 'nodes.read: list', expect: ALL_OK, call: () => ['GET', '/nodes'] },
      { row: 'nodes.inspect: inventory', expect: GC_ONLY, call: () => ['GET', `/nodes/${node.id}/inventory`] },
      {
        // VM-884: runs pass the rights check too (their run's or an ended run's images); the image is not in the
        // inventory (404), the global controller's node is not connected (409).
        row: 'nodes.images_rm: remove an image',
        expect: '404 404 404 404 404 404 404 404 409',
        call: () => ['DELETE', `/nodes/${node.id}/images/${encodeURIComponent('vibem-test-x:dev')}`],
      },
      {
        // Runs: the volume is not in the inventory (404, VM-884). Controllers: a destructive call needs the owner's
        // confirmation (409 confirmation_required).
        row: 'nodes.volumes_rm: remove a volume',
        expect: '404 404 404 404 404 404 404 409 409',
        call: () => ['DELETE', `/nodes/${node.id}/volumes/vibem-test-x`],
      },
      {
        // The global controller: the node is not connected (409).
        row: 'nodes.exec: as the node user',
        expect: '403 403 403 403 403 403 403 403 409',
        call: () => ['POST', `/nodes/${node.id}/exec`, { command: 'id' }],
      },
      { row: 'repos.read: project repos', expect: CTL_ONLY, call: (f) => ['GET', `/projects/${pid(f)}/repos`] },
    ]);
  });
});

describe('owner-only actions stay refused for every run type and both controllers', () => {
  /** Every cell 403 or 404, for all nine roles. */
  async function refused(rows: { row: string; call: (f: Fixture, r: Role) => Call }[]) {
    const bad: string[] = [];
    for (const { row, call } of rows) {
      const cells: Partial<Record<Role, string>> = {};
      for (const r of ROLES) {
        const [method, url, payload] = call(fx[r], r);
        const res = await inject(tok[r], method, url, payload);
        cells[r] = cell(res.status);
        if (res.status !== 403 && res.status !== 404) {
          bad.push(`${row} / ${r}: ${res.status} ${res.body.error?.code ?? ''} ${res.body.error?.message ?? ''}`);
        }
      }
      matrix.set(`**owner-only** ${row}`, cells);
    }
    expect(bad).toEqual([]);
  }

  it('secrets, API tokens, inbox secret answers', async () => {
    await refused([
      { row: 'secrets.read_value: list secrets', call: () => ['GET', '/secrets'] },
      { row: 'secrets.write: create', call: () => ['POST', '/secrets', { name: 'X_TOKEN', value: 'value-1234' }] },
      { row: 'secrets.write: delete', call: () => ['DELETE', '/secrets/X_TOKEN'] },
      { row: 'tokens.manage: list', call: () => ['GET', '/tokens'] },
      { row: 'tokens.manage: mint an owner token', call: () => ['POST', '/tokens', { scope: 'owner', name: 'x' }] },
      { row: 'inbox.secret_answer: read', call: (f) => ['GET', `/inbox/${foreignInbox[f.project.id]}/secret`] },
      // VM-2209: the owner's login check of an account (it may turn a login invalid).
      { row: 'accounts.edit: check an account login', call: () => ['POST', '/accounts/claude-x/check-login'] },
    ]);
  });

  it('danger switches, controllers.*, permissions.*, gates, gate approvals', async () => {
    await refused([
      {
        row: 'safety.danger_switches: switch on',
        call: () => ['POST', '/config/danger', { switch: 'allow_all', on: true, password: 'x' }],
      },
      {
        row: 'permissions_presets.allow_all (global)',
        call: () => ['PATCH', '/config', { permissions_presets: { allow_all: '2099-01-01T00:00:00.000Z' } }],
      },
      {
        row: 'permissions_presets.allow_all (project)',
        call: (f) => [
          'PATCH',
          `/projects/${f.project.id}/config`,
          { permissions_presets: { allow_all: '2099-01-01T00:00:00.000Z' } },
        ],
      },
      {
        row: 'permissions.* (global)',
        call: () => ['PATCH', '/config', { permissions: { dev: { '*': 'allow' } } }],
      },
      {
        row: 'permissions.* (project)',
        call: (f) => ['PATCH', `/projects/${f.project.id}/config`, { permissions: { dev: { '*': 'allow' } } }],
      },
      { row: 'safety.gates_edit: gates (global)', call: () => ['PATCH', '/config', { gates: [] }] },
      {
        row: 'safety.gates_edit: gates (project)',
        call: (f) => ['PATCH', `/projects/${f.project.id}/config`, { gates: [] }],
      },
      {
        row: 'inbox.approve: answer a gate approval',
        call: () => ['POST', `/inbox/${approvalItem}/answer`, { option: 'approve' }],
      },
    ]);
  });

  it("host exec and a node's runtime switches", async () => {
    // A connected node (a real NodeAgent over a test port), so the global controller, which the route lets in, meets
    // the owner-only setting runtime.allow_host_exec (403 host_exec_not_allowed) and not "the node is not connected".
    const port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
    const master = `http://127.0.0.1:${port}`;
    const nodes = (app as unknown as { nodes: { createJoinToken(i: { name: string }): { secret: string } } }).nodes;
    const joined = await joinMaster({
      master,
      joinToken: nodes.createJoinToken({ name: 'hostbox' }).secret,
      name: 'hostbox',
      hello: nodeHello(),
    });
    const ran: string[] = [];
    const agent = new NodeAgent({
      master,
      token: joined.token,
      hello: () => nodeHello(),
      heartbeat: () => ({}),
      initialBackoffMs: 20,
      exec: (input) => {
        ran.push(input.command);
        return Promise.reject(new Error('the rights test never runs a command'));
      },
    });
    agent.start();
    try {
      const end = Date.now() + 10_000;
      while (agent.state !== 'connected') {
        if (Date.now() > end) throw new Error('hostbox did not connect');
        await new Promise((r) => setTimeout(r, 20));
      }
      await refused([
        {
          row: 'nodes.host_exec: exec as host (root)',
          call: () => ['POST', `/nodes/${joined.node.id}/exec`, { command: 'id', as: 'host' }],
        },
      ]);
      expect(ran).toEqual([]);
    } finally {
      agent.stop();
    }
    await refused([
      {
        row: 'nodes.update: runtime.allow_host_exec',
        call: () => ['PATCH', `/nodes/${node.id}`, { settings: { 'runtime.allow_host_exec': true } }],
      },
      {
        row: 'nodes.update: runtime.allow_full_access',
        call: () => ['PATCH', `/nodes/${node.id}`, { settings: { 'runtime.allow_full_access': true } }],
      },
      {
        row: 'nodes.update: runtime.allow_test_machines',
        call: () => ['PATCH', `/nodes/${node.id}`, { settings: { 'runtime.allow_test_machines': true } }],
      },
    ]);
  });
});

// VM-883 (VM-803 T-reads): what the reads return, beyond the status codes of the matrix.
describe('run reads: project runs and inbox, search and audit', () => {
  const ids = (body: unknown) => (body as { items: { id: string }[] }).items.map((i) => i.id);

  it('every run lists the runs of its project, never another project’s (VM-1773)', async () => {
    for (const r of RUN_ROLES) {
      const f = fx[r];
      const listed = ids((await inject(tok[r], 'GET', `/runs?project=${f.project.id}&limit=500`)).body);
      expect(listed, r).toContain(f.run);
      expect(listed, r).toContain(f.related);
      expect(listed, r).toContain(f.target);
      expect(listed, r).not.toContain(foreignRun);
      const own = ids((await inject(tok[r], 'GET', '/runs?limit=500')).body);
      expect(own, r).not.toContain(foreignRun);
    }
  });

  it('chat runs see every inbox item of the project; dev, test, merge (and research/design, VM-1890) runs do not', async () => {
    for (const r of RUN_ROLES) {
      const f = fx[r];
      const listed = ids((await inject(tok[r], 'GET', `/inbox?project=${f.project.id}&limit=500`)).body);
      const sees = r === 'chat';
      expect(listed.includes(foreignInbox[f.project.id]!), r).toBe(sees);
      // Secret answers stay owner-only (the owner-only block checks every role too).
      expect((await inject(tok[r], 'GET', `/inbox/${foreignInbox[f.project.id]}/secret`)).status, r).toBe(403);
    }
  });

  it('search shows run tokens only what they may read directly', async () => {
    const counts = async (r: Role) =>
      (
        (await inject(tok[r], 'GET', `/search?q=Owner+note&project=${fx[r].project.id}`)).body as unknown as {
          counts: Record<string, number>;
        }
      ).counts;
    // The owner's inbox item "Owner note": a chat sees it, dev has no inbox results at all.
    expect((await counts('chat')).inbox).toBeGreaterThan(0);
    expect((await counts('dev')).inbox).toBeUndefined();
    // VM-1773: run hits for every run, as it reads every run of the project.
    expect(Object.keys(await counts('dev')).sort()).toEqual(['memory', 'run', 'task']);
    // Without ?project= a run token searches its own project.
    const r = await inject(tok.dev, 'GET', '/search?q=Owner');
    expect(r.status).toBe(200);
  });

  it('activity without ?project= is confined to the run’s project', async () => {
    const r = await inject(tok.dev, 'GET', '/activity?limit=200');
    expect(r.status).toBe(200);
    const items = (r.body as unknown as { items: { project_id: string | null }[] }).items;
    expect(items.every((i) => i.project_id === project.id)).toBe(true);
  });

  it('a transcript read by another run is audited once per reader/run pair; own reads are not', async () => {
    const f = fx.research;
    for (let i = 0; i < 3; i++)
      expect((await inject(tok.research, 'GET', `/runs/${f.target}/transcript`)).status).toBe(200);
    const audit = (reader: string, target: string) =>
      db.repos.events.list({ type: 'run.read', run_id: target }).filter((e) => e.actor === `run:${reader}`);
    expect(audit(f.run, f.target)).toHaveLength(1);
    expect(audit(f.run, f.target)[0]).toMatchObject({ project_id: f.project.id, data: { reader: f.run } });
    await inject(tok.dev, 'GET', `/runs/${fx.dev.related}/transcript`);
    await inject(tok.dev, 'GET', `/runs/${fx.dev.related}/transcript`);
    expect(audit(fx.dev.run, fx.dev.related)).toHaveLength(1);
    await inject(tok.research, 'GET', `/runs/${f.run}/transcript`);
    expect(db.repos.events.list({ type: 'run.read', run_id: f.run })).toHaveLength(0);
    // Controllers are not audited per read (their reads are their job).
    await inject(tok.pctl, 'GET', `/runs/${fx.pctl.target}/transcript`);
    expect(audit(fx.pctl.run, fx.pctl.target)).toHaveLength(0);
  });

  it('an explicit deny of runs.read closes other runs and jobs but keeps the own log', async () => {
    // Runs resolve the layers live when they carry no permissions stamp (these fixtures have none).
    await ownerCall('PATCH', `/projects/${project.id}/config`, {
      permissions: { chat: { runs: { read: 'deny' } } },
    });
    try {
      expect((await inject(tok.chat, 'GET', `/runs/${fx.chat.target}/log`)).status).toBe(403);
      expect((await inject(tok.chat, 'GET', `/runs/${fx.chat.run}/log`)).status).toBe(200);
      expect((await inject(tok.chat, 'GET', `/runs?project=${project.id}`)).status).toBe(403);
    } finally {
      await ownerCall('PATCH', `/projects/${project.id}/config`, { permissions: { chat: null } });
    }
    await ownerCall('PATCH', `/projects/${project.id}/config`, { permissions: { dev: { runs: { read: 'deny' } } } });
    try {
      expect((await inject(tok.dev, 'GET', `/runs/${fx.dev.target}/log`)).status).toBe(403);
      expect((await inject(tok.dev, 'GET', `/runs/${fx.dev.target}/transcript`)).status).toBe(403);
      expect((await inject(tok.dev, 'GET', `/jobs/${projectJob[project.id]}/logs`)).status).toBe(403);
      expect((await inject(tok.dev, 'GET', `/runs/${fx.dev.run}/log`)).status).toBe(200);
    } finally {
      await ownerCall('PATCH', `/projects/${project.id}/config`, { permissions: { dev: null } });
    }
  });

  it("a chat of the global controller's project has chat rights in that project only, not the global controller's (VM-893)", async () => {
    // Owner decision pending (VM-893): such chats keep the `chat` role — a run token confined to the internal project.
    const chat = db.repos.runs.create({
      project_id: internal.id,
      mode: 'chat',
      provider: 'claude',
      model: 'm',
      effort: 'low',
    });
    const token = sessionToken(chat);
    const internalTask = task(internal, 'internal backlog item', { status: 'ready' });
    const otherTask = task(other, 'other project task', { status: 'ready' });
    // Its own project and the node list: yes.
    expect((await inject(token, 'GET', `/projects/${internal.id}/tasks`)).status).toBe(200);
    expect((await inject(token, 'GET', `/tasks/${internalTask.id}`)).status).toBe(200);
    expect((await inject(token, 'GET', '/nodes')).status).toBe(200);
    // Global reads stay the global controller's: other projects, registry usage, node inspection, the global config.
    expect([403, 404]).toContain((await inject(token, 'GET', `/projects/${other.id}/tasks`)).status);
    expect([403, 404]).toContain((await inject(token, 'GET', `/tasks/${otherTask.id}`)).status);
    expect((await inject(token, 'GET', '/registry/usage')).status).toBe(403);
    expect((await inject(token, 'GET', `/nodes/${node.id}/inventory`)).status).toBe(403);
    // Node history is node state (nodes.read, VM-1942): every role reads it.
    expect((await inject(token, 'GET', `/nodes/${node.id}/history`)).status).toBe(200);
    expect((await inject(token, 'GET', '/config')).status).toBe(403);
    // The global controller itself reads them.
    expect((await inject(tok.gctl, 'GET', `/projects/${other.id}/tasks`)).status).toBe(200);
    expect((await inject(tok.gctl, 'GET', '/registry/usage')).status).toBe(200);
  });
});
