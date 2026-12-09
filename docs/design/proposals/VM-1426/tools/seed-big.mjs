#!/usr/bin/env node
// VM-1426 design tool: adds a project at real VibeMachine scale (≈1,400 tasks, 33 lanes, 19 milestones, 300 runs,
// 300 memory entries, inbox items, repos, a pipeline, automations, runbooks) to a throwaway master database that
// `scripts/seed-ui.mjs` seeded first. Reads the shapes from JSON exports made with the vibem CLI (`vibem task ls
// --all --json` …) in <export-dir>; the exports are never committed. Uses the built master (`pnpm build` first).
//
//   node scripts/seed-ui.mjs <data-dir> && node docs/design/proposals/VM-1426/tools/seed-big.mjs <data-dir> <export-dir>
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');
const { createMasterDatabase } = await import(join(root, 'packages/master/dist/db/index.js'));
const { FileTranscriptStore } = await import(join(root, 'packages/master/dist/transcripts/store.js'));
const { ClaudeCodeAdapter } = await import(join(root, 'packages/agent-adapters/dist/claude.js'));

const [dir, exp] = process.argv.slice(2);
if (!dir || !exp) {
  console.error('usage: seed-big.mjs <data-dir> <export-dir>');
  process.exit(2);
}
const load = (name) => {
  const f = join(exp, `${name}.json`);
  return existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8')).items ?? []) : [];
};
const db = createMasterDatabase({ path: join(resolve(dir), 'vibemachine.db') });
const r = db.repos;
const now = Date.now();
const iso = (minAgo) => new Date(now - minAgo * 60_000).toISOString();
const ago = (t) => Math.max(1, Math.round((now - Date.parse(t)) / 60_000));

const node = r.nodes.list().find((n) => n.name === 'pi5-master') ?? r.nodes.list()[0];
const account = r.accounts.list().find((a) => a.provider === 'claude') ?? r.accounts.list()[0];

const project = r.projects.create({ slug: 'vibe-machine', name: 'VibeMachine', key_prefix: 'VM' });
r.preferences.put({ pinned_projects: [project.id, ...(r.preferences.get?.()?.pinned_projects ?? [])] });

// Milestones.
const msMap = new Map();
for (const m of load('milestones')) {
  const created = r.milestones.create({
    project_id: project.id,
    key: m.key,
    title: m.title,
    acceptance: m.acceptance,
    order: m.order,
    status: m.status,
  });
  msMap.set(m.id, created.id);
}

// Tasks in key order, so the keys match (VM-1 … VM-n).
const tasks = load('tasks').sort((a, b) => Number(a.key.split('-')[1]) - Number(b.key.split('-')[1]));
const taskMap = new Map();
for (const t of tasks) {
  const c = r.tasks.create({
    project_id: project.id,
    title: t.title,
    description: (t.description ?? '').slice(0, 4000),
    acceptance: t.acceptance ?? [],
    type: t.type,
    status: t.status,
    source: t.source,
    priority: t.priority,
    milestone_id: t.milestone_id ? (msMap.get(t.milestone_id) ?? null) : null,
    labels: t.labels ?? [],
    mode: t.mode,
    owner_review: t.owner_review,
    created_by: t.created_by,
  });
  taskMap.set(t.id, c.id);
  const patch = {};
  if (t.handoff) patch.handoff = t.handoff.slice(0, 3000);
  if (t.started_at) patch.started_at = t.started_at;
  if (t.done_at) patch.done_at = t.done_at;
  if (Object.keys(patch).length) {
    try {
      r.tasks.update(c.id, patch);
    } catch {
      /* fields the repo does not take */
    }
  }
}
// Parent links and dependencies once every task exists.
for (const t of tasks) {
  const patch = {};
  if (t.parent_id && taskMap.has(t.parent_id)) patch.parent_id = taskMap.get(t.parent_id);
  if (t.depends_on?.length) patch.depends_on = t.depends_on.map((d) => taskMap.get(d)).filter(Boolean);
  if (Object.keys(patch).length) {
    try {
      r.tasks.update(taskMap.get(t.id), patch);
    } catch {
      /* ignore */
    }
  }
}

// Lanes (closed ones closed again).
for (const l of load('lanes').sort((a, b) => a.created_at.localeCompare(b.created_at))) {
  const c = r.lanes.create({
    project_id: project.id,
    name: l.name,
    task_ids: (l.task_ids ?? []).map((id) => taskMap.get(id)).filter(Boolean),
    ordered: l.ordered,
    order_policy: l.order_policy,
    wait_for_merge: l.wait_for_merge,
    filter: null,
    owned_paths: l.owned_paths ?? [],
    model: l.model ?? null,
    node: null,
    justification: l.justification ?? '',
    created_by: l.created_by ?? 'controller',
  });
  if (l.status === 'closed') {
    r.lanes.update(c.id, { status: 'closed', closed_at: l.closed_at ?? iso(600), closed_reason: l.closed_reason ?? 'done' });
  }
}

// Runs (the latest 300) with usage; transcripts for the live ones.
const transcripts = new FileTranscriptStore(join(resolve(dir), 'transcripts'));
const fixtures = join(root, 'packages/agent-adapters/test/fixtures');
const claudeLines = readFileSync(join(fixtures, 'claude/tool-call.jsonl'), 'utf8')
  .split('\n')
  .filter((l) => l.trim());
const adapter = new ClaudeCodeAdapter();
const transcript = (runId, minAgo) =>
  transcripts.append(
    runId,
    claudeLines.map((line, i) => ({ seq: i + 1, at: iso(minAgo - i / 60), line, events: adapter.parse(line).slice(0, 64) })),
  );
for (const run of load('runs').reverse()) {
  const status = run.status === 'idle' ? 'idle' : run.status;
  const c = r.runs.create({
    project_id: project.id,
    mode: run.mode,
    provider: run.provider ?? 'claude',
    model: run.model ?? 'claude-opus-5-5',
    effort: run.effort ?? 'medium',
    status,
    node_id: node?.id ?? null,
    account_id: account?.id ?? null,
    task_ids: (run.task_ids ?? []).map((id) => taskMap.get(id)).filter(Boolean),
  });
  const live = ['running', 'starting', 'idle'].includes(status);
  r.runs.update(c.id, {
    started_at: run.started_at ?? run.created_at,
    ...(live ? {} : { ended_at: run.ended_at ?? run.started_at }),
    reason: run.reason ?? null,
    usage: run.usage ?? undefined,
    commits: run.commits ?? undefined,
    branches: run.branches ?? undefined,
  });
  if (live || run.mode === 'controller') transcript(c.id, ago(run.started_at ?? run.created_at));
}
// A few manual chats for the Chats tab.
for (const [title, minAgo] of [
  ['Why does the e2e step on the 8 GB board pick 3 workers?', 90],
  ['Draft the v0.5.0 release notes from CHANGELOG.md', 400],
  ['Explain the lane order policy stop vs skip', 1500],
]) {
  const c = r.runs.create({
    project_id: project.id,
    mode: 'chat',
    provider: 'claude',
    model: 'claude-sonnet-5-5',
    effort: 'medium',
    status: 'stopped',
    node_id: node?.id ?? null,
    account_id: account?.id ?? null,
    task_ids: [],
  });
  r.runs.update(c.id, { started_at: iso(minAgo), ended_at: iso(minAgo - 15) });
  r.events.append({
    type: 'run.input',
    project_id: project.id,
    actor: 'owner',
    run_id: c.id,
    summary: `chat ${c.id.slice(-6)}: started by owner: ${title}`,
    data: { text: title, started: true, mode: 'chat' },
  });
  transcript(c.id, minAgo);
}

// Memory.
for (const m of load('memory').reverse()) {
  r.memory.create({
    project_id: project.id,
    kind: m.kind,
    title: m.title,
    body: (m.body ?? '').slice(0, 6000),
    tags: m.tags ?? [],
    task_ids: (m.task_ids ?? []).map((id) => taskMap.get(id)).filter(Boolean),
    source: m.source ?? 'agent',
  });
}

// Inbox: the export's items, the open ones open (plus a few more to fill the tab).
for (const i of load('inbox')) {
  const c = r.inbox.create({
    project_id: project.id,
    type: i.type,
    title: i.title,
    context: (i.context ?? '').slice(0, 4000),
    options: i.options ?? [],
    default_option: i.default_option ?? null,
    recommended_option: i.recommended_option ?? null,
    urgency: i.urgency,
    blocking: i.blocking,
    task_ids: (i.task_ids ?? []).map((id) => taskMap.get(id)).filter(Boolean),
    created_by: i.created_by,
    gate: i.gate ?? null,
  });
  if (i.status !== 'open') {
    try {
      r.inbox.update(c.id, { status: i.status, answer: i.answer ?? null });
    } catch {
      /* ignore */
    }
  }
}

// Repos (no network: they are only shown).
r.repos.create({
  project_id: project.id,
  name: 'workspace',
  role: 'workspace',
  remote: 'https://github.com/vibemachine-hq/vibemachine.git',
  path: '.',
});
r.repos.create({
  project_id: project.id,
  name: 'internal',
  role: 'code',
  remote: 'https://github.com/vibemachine-hq/vibemachine-internal.git',
  path: 'internal',
});

// Pipelines from the export (best effort).
for (const p of load('pipelines')) {
  try {
    r.pipelines.create({
      project_id: project.id,
      name: p.name,
      description: p.description,
      enabled: p.enabled,
      triggers: p.triggers,
      rules: p.rules,
      vars: p.vars ?? {},
      secrets: p.secrets ?? [],
      steps: p.steps,
      rollback_steps: p.rollback_steps ?? [],
      created_by: 'owner',
    });
  } catch (e) {
    console.error('pipeline skipped:', e.message);
  }
}

// Automations and runbooks (plausible, not exported).
for (const a of [
  {
    name: 'Test after a dev session',
    when: { events: ['run.ended'], if: { 'data.run.mode': 'dev', 'data.run.status': 'succeeded' } },
    then: { kind: 'start_run', mode: 'test' },
  },
  {
    name: 'Failed merge run → inbox',
    when: { events: ['run.ended'], if: { 'data.run.mode': 'merge', 'data.run.status': ['failed', 'lost'] } },
    then: { kind: 'inbox', title: 'Merge run {{run_id}} failed', context: '{{data.reason}}', urgency: 'normal' },
  },
]) {
  try {
    r.automations.create({ project_id: project.id, ...a });
  } catch (e) {
    console.error('automation skipped:', e.message);
  }
}
for (const rb of [
  { name: 'Prune e2e screenshots older than 7 days', prompt: 'Remove /var/tmp/VibeMachine-shots/e2e/* older than 7 days and report the space freed.' },
  { name: 'Re-record the Gitea contract fixtures', prompt: 'Run the gitea contract with VIBEM_FIXTURES_RECORD=1 and commit the scrubbed fixtures.' },
]) {
  try {
    r.runbooks.create({ project_id: project.id, created_by: 'owner', ...rb });
  } catch (e) {
    console.error('runbook skipped:', e.message);
  }
}

console.log(
  `vibe-machine: ${tasks.length} tasks, ${msMap.size} milestones, ${load('lanes').length} lanes, ${load('runs').length} runs, ${load('memory').length} memory, ${load('inbox').length} inbox`,
);
