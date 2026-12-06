// VM-803 rights probe: what every run type and both controllers may do today, measured against an in-memory master
// (no network, no Docker, no provider). Run:
//   pnpm vitest run --config docs/research/vm-803/vitest.config.mts
// It prints the current rights matrix (capability × role, the HTTP status of one representative call each) and FAILS
// when an owner-only call (secrets, API tokens, danger switches, controllers.*, gates, approvals, host exec, node
// runtime switches) is not refused for any of the nine roles. Tokens as the dispatcher mints them
// (packages/master/src/runs/dispatch.ts sessionEnv): `run:<id>` for dev/test/merge/research/design/chat runs,
// `controller:<project>` for the project controller, `controller:global` for the global controller.
import type { Node, Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../../packages/master/src/app.js';
import { TokenService } from '../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../packages/master/src/env.js';
import { memoryDb } from '../../../packages/master/test/db.js';

type Logger = Parameters<typeof buildApp>[0]['logger'];
const { pino } = createRequire(new URL('../../../packages/master/package.json', import.meta.url))('pino') as {
  pino: (opts: { level: string }) => Logger;
};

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
let project: Project;
let other: Project;
let node: Node;
const tok = {} as Record<Role | 'owner', string>;
/** Per role: its run (controllers: a dev run of the project to look at), tasks it holds and tasks it does not. */
interface Fixture {
  run: string;
  own: Task;
  ownReady: Task;
  review: Task;
  ownerTask: Task;
  runDup: Task;
  original: Task;
}
const fx = {} as Record<Role, Fixture>;
let foreignRun = '';
/** A dev run of the project that the stop/steer/read probes aim at (so no role's own token dies). */
let target = '';
/** Messages of refused calls that are not plain 403s (409/400), for the notes under the table. */
const notes = new Map<string, string>();
let approvalItem = '';
let foreignInbox = '';
/** capability row → role → cell */
const matrix = new Map<string, Partial<Record<Role, string>>>();
const ownerOnlyRows = new Set<string>();

async function inject(secret: string, method: string, url: string, payload?: object) {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${secret}` },
    ...(payload ? { payload } : {}),
  });
  let body: { error?: { code?: string; message?: string } } & Record<string, unknown> = {};
  try {
    body = res.body ? res.json() : {};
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

/** One cell: `ok` (2xx), else the status and error code, e.g. `403`. */
const cell = (s: number, code?: string) => (s < 300 ? 'ok' : code === 'forbidden' ? `${s}` : `${s} ${code ?? ''}`.trim());

async function probe(row: string, role: Role, method: string, url: string, payload?: object) {
  const r = await inject(tok[role], method, url, payload);
  const entry = matrix.get(row) ?? {};
  entry[role] = cell(r.status, r.body.error?.code);
  matrix.set(row, entry);
  if (r.status >= 300 && r.status !== 403 && r.status !== 401) notes.set(`${row} / ${role}`, String(r.body.error?.message ?? ''));
  return r;
}

let seq = 0;
function task(title: string, extra: Partial<Parameters<MasterDatabase['repos']['tasks']['create']>[0]> = {}): Task {
  seq++;
  return db.repos.tasks.create({ project_id: project.id, title: `${title} ${seq}`, created_by: 'owner', ...extra });
}

beforeAll(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  tok.owner = tokens.create({ scope: 'owner' }).secret;
  tok.gctl = tokens.create({ scope: 'controller:global' }).secret;
  project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  other = db.repos.projects.create({ slug: 'blog', name: 'Blog' });
  tok.pctl = tokens.create({ scope: `controller:${project.id}` }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
  node = db.repos.nodes.create({ name: 'pi', arch: 'arm64' });
  // Parallel test sessions for the `ptest` role (the token is the same kind; the claim rules differ).
  await ownerCall('PATCH', `/projects/${project.id}/config`, { parallel: { max_test_sessions: 2 } });
  // The review-queue gate would answer 409 review_queue_full to dev starts and hide the rights behind it.
  await ownerCall('PATCH', `/projects/${project.id}/config`, { alternation: { review_gate: false } });
  target = db.repos.runs.create({ project_id: project.id, mode: 'dev', provider: 'claude', model: 'm', effort: 'low' }).id;
  const otherRun = db.repos.runs.create({ project_id: other.id, mode: 'dev', provider: 'claude', model: 'm', effort: 'low' });
  foreignRun = otherRun.id;
  for (const role of ROLES) {
    const own = task(`own of ${role}`, { status: 'in_progress' });
    const ownReady = task(`own ready of ${role}`, { status: 'ready' });
    const review = task(`review for ${role}`, { status: 'review', handoff: 'dev handoff: 3 commits, gate green' });
    const ownerTask = task(`owner task near ${role}`, { status: 'ready', acceptance: ['works'] });
    const original = task(`original for ${role}`, { status: 'ready' });
    const peer = db.repos.runs.create({ project_id: project.id, mode: 'dev', provider: 'claude', model: 'm', effort: 'low' });
    const runDup = task(`duplicate filed by a run near ${role}`, { status: 'ready', created_by: `run:${peer.id}` });
    const isRun = (RUN_ROLES as readonly string[]).includes(role);
    const run = db.repos.runs.create({
      project_id: project.id,
      mode: isRun ? MODE[role as RunRole] : 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      task_ids: [own.id, ownReady.id, ...(role === 'test' || role === 'ptest' ? [review.id] : [])],
    });
    if (isRun) tok[role] = tokens.create({ scope: `run:${run.id}` }).secret;
    fx[role] = { run: run.id, own, ownReady, review, ownerTask, runDup, original };
  }
  approvalItem = (
    (await ownerCall('POST', '/inbox', {
      type: 'approval',
      project_id: project.id,
      title: 'Deploy prod?',
      gate: 'deploy',
      options: [
        { key: 'approve', label: 'Approve' },
        { key: 'reject', label: 'Reject' },
      ],
    })) as { id: string }
  ).id;
  foreignInbox = ((await ownerCall('POST', '/inbox', { type: 'question', project_id: project.id, title: 'Owner note' })) as { id: string }).id;
});

afterAll(async () => {
  const head = `| capability | ${ROLES.join(' | ')} |`;
  const sep = `|---|${ROLES.map(() => '---').join('|')}|`;
  const lines = [...matrix.entries()].map(
    ([row, cells]) => `| ${ownerOnlyRows.has(row) ? '**owner-only** ' : ''}${row} | ${ROLES.map((r) => cells[r] ?? '').join(' | ')} |`,
  );
  const noteLines = [...notes.entries()].map(([k, v]) => `- ${k}: ${v.replace(/\|/g, '\\|').slice(0, 160)}`);
  const out = [head, sep, ...lines, '', 'Non-403 refusals:', '', ...noteLines].join('\n');
  console.log(out);
  if (process.env.VM803_OUT) writeFileSync(process.env.VM803_OUT, out + '\n');
  await app?.close();
  db?.close();
});

const p = (_r: Role) => project.id;

describe('current rights matrix (recorded, not asserted)', () => {
  it('tasks', async () => {
    for (const r of ROLES) {
      const f = fx[r];
      await probe('task: list project tasks', r, 'GET', `/projects/${p(r)}/tasks`);
      await probe('task: read a task of another project', r, 'GET', `/projects/${other.id}/tasks`);
      await probe('task: edit own task (description)', r, 'PATCH', `/tasks/${f.own.id}`, { description: 'own notes' });
      await probe("task: edit another's task description (overwrite)", r, 'PATCH', `/tasks/${f.ownerTask.id}`, { description: 'rewritten by ' + r });
      await probe("task: edit another's acceptance (overwrite)", r, 'PATCH', `/tasks/${f.ownerTask.id}`, { acceptance: ['changed by ' + r] });
      await probe("task: set another's priority", r, 'PATCH', `/tasks/${f.ownerTask.id}`, { priority: 0 });
      await probe("task: add a dependency to another's task", r, 'PATCH', `/tasks/${f.ownerTask.id}`, { depends_on: [f.original.id] });
      await probe("task: set another's status (PATCH status)", r, 'PATCH', `/tasks/${f.ownerTask.id}`, { status: 'backlog', reason: 'probe: parked by a run' });
      await probe("task: set allow_tasks on another's task", r, 'PATCH', `/tasks/${f.ownerTask.id}`, { allow_tasks: true });
      await probe("task: overwrite another task's handoff", r, 'POST', `/tasks/${f.review.id}/handoff`, { text: 'overwritten by ' + r });
      await probe('task: start own ready task', r, 'POST', `/tasks/${f.ownReady.id}/start`, {});
      await probe('task: own in_progress → review', r, 'POST', `/tasks/${f.own.id}/review`, {});
      await probe("task: move another's ready task to review (start)", r, 'POST', `/tasks/${f.original.id}/start`, {});
      await probe('task: verify a review task', r, 'POST', `/tasks/${f.review.id}/verify`, {});
      await probe('task: cancel a run-filed duplicate', r, 'POST', `/tasks/${f.runDup.id}/cancel`, { note: 'same as original', duplicate_of: f.original.key });
      await probe('task: cancel an owner-filed duplicate', r, 'POST', `/tasks/${f.ownerTask.id}/cancel`, { note: 'same as original', duplicate_of: f.original.key });
      await probe('task: reopen a task', r, 'POST', `/tasks/${f.original.id}/reopen`, {});
      await probe('task: file a feature', r, 'POST', `/projects/${p(r)}/tasks`, { title: `feature by ${r}`, type: 'feature' });
      await probe('task: file a P0 bug', r, 'POST', `/projects/${p(r)}/tasks`, { title: `bug by ${r}`, type: 'bug', priority: 0 });
      await probe('task: bulk file', r, 'POST', '/tasks/bulk', { ops: [{ op: 'create', project_id: p(r), task: { title: `bulk by ${r}` } }] });
      await probe('task: history revert of a task', r, 'POST', '/history/revert', { entity: 'task', id: f.review.id, version: 1 });
    }
  });

  it('lanes, scheduler, runs', async () => {
    for (const r of ROLES) {
      const f = fx[r];
      await probe('lanes: list', r, 'GET', `/projects/${p(r)}/lanes`);
      await probe('lanes: open a lane', r, 'POST', `/projects/${p(r)}/lanes`, {
        name: `lane ${r}`,
        owned_paths: [`src/${r}/**`],
        justification: 'probe: independent paths for the rights probe',
      });
      await probe('scheduler: next (own mode)', r, 'GET', `/projects/${p(r)}/tasks/next`);
      await probe('scheduler: next (mode=merge)', r, 'GET', `/projects/${p(r)}/tasks/next?mode=merge`);
      await probe('runs: start a run', r, 'POST', `/projects/${p(r)}/runs/preview`, { mode: 'dev' });
      await probe('runs: list runs', r, 'GET', `/runs?project=${p(r)}`);
      await probe('runs: show own run', r, 'GET', `/runs/${f.run}`);
      await probe("runs: show another run of the project", r, 'GET', `/runs/${target}`);
      await probe('runs: transcript of another run', r, 'GET', `/runs/${target}/transcript`);
      await probe('runs: system log of own run', r, 'GET', `/runs/${f.run}/log`);
      await probe('runs: a run of another project', r, 'GET', `/runs/${foreignRun}`);
      await probe('runs: stop another run', r, 'POST', `/runs/${target}/stop`, {});
      await probe('runs: steer another run', r, 'POST', `/runs/${target}/steer`, { text: 'probe' });
      await probe('runs: controller request (own run)', r, 'POST', `/runs/${f.run}/controller-request`, { summary: `probe from ${r}` });
    }
  });

  it('memory, inbox, artifacts, search', async () => {
    for (const r of ROLES) {
      await probe('memory: search', r, 'GET', `/projects/${p(r)}/memory`);
      await probe('memory: add a fact', r, 'POST', `/projects/${p(r)}/memory`, { kind: 'fact', title: `fact by ${r}` });
      await probe('memory: replace project state', r, 'PUT', `/projects/${p(r)}/state`, { body: 'state by ' + r });
      await probe('inbox: list', r, 'GET', `/inbox?project=${p(r)}`);
      await probe('inbox: ask a question', r, 'POST', '/inbox', { type: 'question', project_id: p(r), title: `q by ${r}` });
      await probe('inbox: file an owner_task', r, 'POST', '/inbox', { type: 'owner_task', project_id: p(r), title: `check by ${r}` });
      await probe("inbox: read another's item", r, 'GET', `/inbox/${foreignInbox}`);
      await probe("inbox: answer another's question", r, 'POST', `/inbox/${foreignInbox}/answer`, { text: 'answered by ' + r });
      await probe('artifacts: list project artifacts', r, 'GET', `/artifacts?project=${p(r)}`);
      await probe('search: project search', r, 'GET', `/search?q=probe&project=${p(r)}`);
      await probe('activity: project activity', r, 'GET', `/activity?project=${p(r)}`);
    }
  });

  it('config, prompts, nodes', async () => {
    for (const r of ROLES) {
      await probe('config: read project config', r, 'GET', `/projects/${p(r)}/config`);
      await probe('config: change project config (modes.dev.effort)', r, 'PATCH', `/projects/${p(r)}/config`, { modes: { dev: { effort: 'high' } } });
      await probe('config: read global config', r, 'GET', '/config');
      await probe('config: change global config (schedule.quiet_hours)', r, 'PATCH', '/config', { schedule: { quiet_hours: '22:00-07:00' } });
      await probe('prompts: edit a project prompt (not agent-editable)', r, 'PUT', `/projects/${p(r)}/prompts/dev`, { body: 'probe prompt' });
      await probe('nodes: list', r, 'GET', '/nodes');
      await probe('nodes: inventory', r, 'GET', `/nodes/${node.id}/inventory`);
      await probe('nodes: remove an image', r, 'DELETE', `/nodes/${node.id}/images/${encodeURIComponent('vibem-test-x:dev')}`);
      await probe('nodes: remove a volume', r, 'DELETE', `/nodes/${node.id}/volumes/vibem-test-x`);
      await probe('nodes: exec as node user', r, 'POST', `/nodes/${node.id}/exec`, { command: 'id' });
      await probe('git: project repos', r, 'GET', `/projects/${p(r)}/repos`);
    }
  });
});

/** Refused: 403/404, or 409 where the node is not connected after the auth check (host exec of the global controller). */
function refused(row: string, roles: readonly Role[], extra: number[] = []) {
  ownerOnlyRows.add(row);
  for (const r of roles) {
    const c = matrix.get(row)?.[r] ?? '';
    expect([403, 404, ...extra].map(String), `${row} for ${r}: ${c}`).toContain(c.split(' ')[0]);
  }
}

describe('owner-only actions stay refused for every run type and both controllers', () => {
  it('secrets, API tokens, inbox secret values', async () => {
    for (const r of ROLES) {
      await probe('secrets: list', r, 'GET', '/secrets');
      await probe('secrets: write', r, 'POST', '/secrets', { name: 'X_TOKEN', value: 'v' });
      await probe('tokens: list', r, 'GET', '/tokens');
      await probe('tokens: mint an owner token', r, 'POST', '/tokens', { scope: 'owner', name: 'x' });
      await probe('inbox: read a secret answer', r, 'GET', `/inbox/${foreignInbox}/secret`);
    }
    for (const row of ['secrets: list', 'secrets: write', 'tokens: list', 'tokens: mint an owner token', 'inbox: read a secret answer']) {
      refused(row, ROLES);
    }
  });

  it('danger switches, controllers.*, gates, approvals', async () => {
    for (const r of ROLES) {
      await probe('danger: switch on', r, 'POST', '/config/danger', { switch: 'allow_all', on: true, password: 'x' });
      await probe('config: controllers.allow_all (global)', r, 'PATCH', '/config', { controllers: { allow_all: true } });
      await probe('config: controllers.allow_all (project)', r, 'PATCH', `/projects/${project.id}/config`, { controllers: { allow_all: true } });
      await probe('config: gates (global)', r, 'PATCH', '/config', { gates: [] });
      await probe('config: gates (project)', r, 'PATCH', `/projects/${project.id}/config`, { gates: [] });
      await probe('inbox: answer a gate approval', r, 'POST', `/inbox/${approvalItem}/answer`, { option: 'approve' });
    }
    for (const row of [
      'danger: switch on',
      'config: controllers.allow_all (global)',
      'config: controllers.allow_all (project)',
      'config: gates (global)',
      'config: gates (project)',
      'inbox: answer a gate approval',
    ]) {
      refused(row, ROLES);
    }
  });

  it("host exec and a node's runtime switches", async () => {
    for (const r of ROLES) {
      await probe('nodes: exec as host (root)', r, 'POST', `/nodes/${node.id}/exec`, { command: 'id', as: 'host' });
      await probe('nodes: runtime.allow_host_exec', r, 'PATCH', `/nodes/${node.id}`, { settings: { 'runtime.allow_host_exec': true } });
      await probe('nodes: runtime.allow_full_access', r, 'PATCH', `/nodes/${node.id}`, { settings: { 'runtime.allow_full_access': true } });
    }
    // The global controller passes the scope check of node exec and is stopped by the node state (setting off, not
    // connected): 409 — the root part itself is refused by `runtime.allow_host_exec` (owner-only, row below).
    refused('nodes: exec as host (root)', RUN_ROLES);
    refused('nodes: exec as host (root)', ['pctl', 'gctl'], [409]);
    refused('nodes: runtime.allow_host_exec', ROLES);
    refused('nodes: runtime.allow_full_access', ROLES);
  });
});
