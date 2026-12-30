/**
 * Prompt and context assembly of a run (SPEC §6.3, task 46). Order stable → dynamic so prompt caching hits:
 *
 *   1. harness — the effective prompt of the run's mode (project override, else global; task 44)
 *      (+ the project's agent-editable `merge-rules` for merge runs, task 52)
 *   2. project rules — not repeated here: the node generates CLAUDE.md / AGENTS.md, which the CLIs load (task 45)
 *   3. project state — the current `state` memory entry, capped
 *   4. dynamic — this run, its task (acceptance, handoff), answered inbox items, relevant memory, the last summary of
 *      this mode — within `context.dynamic_budget_tokens`
 *
 * {@link assembleContext} is pure: the same inputs give the same prompt. It returns what was included and dropped
 * (the `run.context` event) with token estimates.
 */
import {
  formatApprovedDesigns,
  isOpenAssumption,
  requiredChecks,
  runPartLines,
  untrustedTaskBlock,
  untrustedTitle,
  type ApprovedDesign,
  type InboxItem,
  type Memory,
  type NodePlatforms,
  type PathCheckRule,
  type Task,
} from '@vibem/shared';

/** Rough token estimate (≈ 4 characters per token for English text and code). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Cap of the project state in the prompt (tokens); the state itself is limited to `STATE_MAX_CHARS`. */
export const STATE_CAP_TOKENS = 2_000;
/** Most relevant memory entries looked at. */
const MEMORY_MAX = 20;

/** What a run in a workshop (SPEC §17.34) should know about its files and attached repos (tasks 439, 442). */
export const WORKSHOP_NOTE =
  'This project is a workshop (chat-first, no autonomous loop). The workspace repo is its folder of files: what you ' +
  'change there is committed automatically after every turn, so keep notes, scripts and patches in it. Attached ' +
  'reference repos are fetched fresh from upstream before every chat and are read-only — changes to them are not ' +
  'kept; put tweaks to them as patches or scripts in the workspace. When the owner wants to repeat a procedure ' +
  'later, save it as a runbook: `vibem runbook add "<name>" --steps @<file> [--input <name>] --expect "<result>"` ' +
  '(steps with {{input}} placeholders; `vibem runbook ls` lists the existing ones).';

export type ContextSectionName =
  | 'harness'
  | 'merge_rules'
  | 'permissions'
  | 'state'
  | 'run'
  | 'task'
  | 'notices'
  | 'queue'
  | 'answers'
  | 'memory'
  | 'summary';

export interface ContextSection {
  name: ContextSectionName;
  tokens: number;
  /** Entities included (task key, inbox/memory ids). */
  ids: string[];
  truncated?: true;
}

export interface ContextInput {
  run: { id: string; mode: string };
  /** The project's checks by touched path (`verification.paths`, task VM-1745): a test run gets its queue's. */
  pathChecks?: readonly PathCheckRule[];
  /**
   * Work runs (task VM-84): the time limit and when it ends (from the dispatch), and the "no new task" margin — the
   * run context names the deadline so the agent can plan its tasks and hand over in time.
   */
  deadline?: { at: string; limit_minutes: number; min_minutes_for_new_task: number } | undefined;
  project: { name: string; slug: string; kind?: 'product' | 'workshop' };
  /**
   * The run's node (task VM-509): its name and the container platforms it runs (native + QEMU-emulated, from its
   * heartbeat's system facts; null = not reported), so the agent does not guess whether foreign-arch containers work.
   */
  node?: { name: string; platforms: NodePlatforms | null } | undefined;
  /**
   * The session's repos (task VM-153): listed in the run context with where they are and whether the platform merges
   * their agent branch after the run (code/workspace repos) or not (reference and read-only repos).
   */
  repos?: readonly { name: string; path: string; role: string; merge_to: string; readonly: boolean }[];
  /** Body of the mode's harness prompt; null → a minimal built-in instruction. */
  harness: string | null;
  mergeRules?: string | null;
  /**
   * The generated summary of the run's permissions (task VM-902, `permissionsSummary`): after the harness, in the
   * stable part (it only changes with the role's permissions).
   */
  permissions?: string | null;
  state: Memory | null;
  /** The run's task (its own or the next actionable one), with the answered inbox items linked to it. */
  task: Task | null;
  answers: readonly InboxItem[];
  /**
   * Dev runs (VM-218): the approved designs the task depends on — the run matches them (proposal folder, screenshot
   * artifacts).
   */
  designs?: readonly ApprovedDesign[];
  /**
   * Test runs (task 532): the other tasks in review to verify in this run, oldest first (already capped). Merge runs
   * (VM-327): the other merge tasks it claimed, merged in the same pass.
   */
  queue?: readonly Task[];
  /** Controllers (VM-340): the project's open tasks without a milestone (keys, newest first); none → no line. */
  noMilestone?: readonly string[];
  /**
   * Dev runs of a lane (task VM-882): the notices posted to the lane since its last merge, oldest first — heads-ups
   * from other runs (`vibem notice --lane`).
   */
  notices?: { lane: string; items: readonly { id: string; by: string; at: string; text: string }[] };
  /** Answered inbox items linked to each queued task, by task id (task VM-140). */
  queueAnswers?: ReadonlyMap<string, readonly InboxItem[]>;
  /** Candidate memory (decisions, facts, notes), any order; relevance and order are decided here. */
  memory: readonly Memory[];
  /** The last earlier run's summary of the mode (on the run for worker runs, VM-1925; memory otherwise). */
  lastSummary: Pick<Memory, 'id' | 'body'> | null;
  /**
   * Workshop chats (task 440): the last few chat summaries (newest first) instead of `lastSummary`, so a visit months
   * later starts with what happened before.
   */
  recentSummaries?: readonly Memory[];
  budgetTokens: number;
  stateCapTokens?: number;
}

export interface AssembledContext {
  prompt: string;
  tokens: number;
  sections: ContextSection[];
  /** Dynamic items left out for the budget (ids). */
  dropped: string[];
}

const FALLBACK_HARNESS =
  'Pick the next task with `vibem next`, implement it with its tests, commit to the current branch with clear ' +
  'messages and report with `vibem` (`vibem handoff`, `vibem summary`).';

/** Cuts `text` to about `tokens` tokens at a line break where possible. */
function truncate(text: string, tokens: number): string {
  const max = Math.max(0, tokens * 4 - 20);
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const nl = cut.lastIndexOf('\n');
  return `${(nl > max / 2 ? cut.slice(0, nl) : cut).trimEnd()}\n… (truncated)`;
}

/** The heading of a task's extra checks (VM-1746) in the run's task block. */
export const VERIFICATION_HEADING =
  'Verification (on top of the standard checks; report each one in the handoff: done, or not possible and why):';

function taskBlock(task: Task, designs: NonNullable<ContextInput['designs']> = []): string {
  // Untrusted external content (VM-844): the title and description only as quoted data under a notice.
  const title = task.untrusted ? '(untrusted external content, quoted below)' : task.title;
  const lines = [`## Your task: ${task.key} — ${title}`, `status ${task.status} · priority ${task.priority}`];
  if (task.untrusted) lines.push('', untrustedTaskBlock(task));
  else if (task.description.trim()) lines.push('', task.description.trim());
  if (task.acceptance.length) lines.push('', 'Acceptance:', ...task.acceptance.map((a) => `- ${a}`));
  // Extra checks on top of the standard verification (VM-1746): each one is reported in the handoff.
  if (task.verification?.trim()) lines.push('', VERIFICATION_HEADING, task.verification.trim());
  if (task.owner_check) lines.push('', ...runPartLines(task.key, task.owner_check));
  if (designs.length) lines.push('', formatApprovedDesigns(designs));
  if (task.handoff?.trim()) lines.push('', 'Handoff from the previous run:', task.handoff.trim());
  const open = task.assumptions.filter(isOpenAssumption);
  if (open.length) lines.push('', 'Open assumptions:', ...open.map((a) => `- ${a}`));
  return lines.join('\n');
}

/** A merge task's branch, base and repo (from its title, `Merge <branch> into <base> (<repo>)`, task 52). */
export function mergeTarget(t: Pick<Task, 'title'>): { branch: string; base: string; repo: string } | null {
  const m = /^Merge (\S+) into (\S+) \((.+)\)$/.exec(t.title);
  return m ? { branch: m[1]!, base: m[2]!, repo: m[3]! } : null;
}

/** The files a merge task's description lists (`Files the branch changes…`, task 52). */
export function mergeFiles(t: Pick<Task, 'description'>): string[] {
  const at = t.description.indexOf('Files the branch changes');
  if (at < 0) return [];
  const out: string[] = [];
  for (const line of t.description.slice(at).split('\n').slice(1)) {
    const m = /^- (.+)$/.exec(line);
    if (!m) break;
    if (!m[1]!.startsWith('… ')) out.push(m[1]!);
  }
  return out;
}

/** Files changed by more than one merge task's branch (same repo), with the tasks, sorted by path. */
export function sharedFiles(tasks: readonly Task[]): [string, string[]][] {
  const by = new Map<string, string[]>();
  for (const t of tasks) {
    const repo = mergeTarget(t)?.repo ?? '';
    for (const f of mergeFiles(t)) {
      const k = repo ? `${repo}:${f}` : f;
      by.set(k, [...(by.get(k) ?? []), t.key]);
    }
  }
  return [...by].filter(([, keys]) => keys.length > 1).sort(([a], [b]) => a.localeCompare(b));
}

/** One merge task of a merge run's batch (VM-327): branch, base, repo, how to see its diff stat, its files. */
function mergeLine(t: Task): string {
  const target = mergeTarget(t);
  const files = mergeFiles(t);
  const lines = [`- ${t.key} — ${t.title}`];
  if (target) {
    lines.push(
      `  Diff stat: \`git diff --stat origin/${target.base}...origin/${target.branch}\` (repo ${target.repo})`,
    );
  }
  if (files.length) lines.push(`  Files (${files.length}): ${clip(files.join(', '), 600)}`);
  return lines.join('\n');
}

/** A Playwright or Cypress spec file named in a handoff (`e2e/inbox.spec.ts`, `checkout.cy.ts`). */
const SPEC_FILE = /(?<![\w./-])(?:[\w.-]+\/)*[\w-]+(?:\.[\w-]+)*\.(?:spec|cy)\.[cm]?[jt]sx?(?![\w])/g;

/** e2e specs named in the tasks' handoffs (task VM-1031), each with the tasks naming it, in order of first mention. */
export function handoffSpecs(tasks: readonly Pick<Task, 'key' | 'handoff'>[]): [string, string[]][] {
  const specs = new Map<string, string[]>();
  for (const t of tasks) {
    for (const m of (t.handoff ?? '').matchAll(SPEC_FILE)) {
      const keys = specs.get(m[0]) ?? [];
      if (!keys.includes(t.key)) keys.push(t.key);
      specs.set(m[0], keys);
    }
  }
  return [...specs].slice(0, 40);
}

/** A task's checks by touched path (VM-1745) from the paths its merges recorded, or null when none applies. */
export function pathChecksLine(t: Pick<Task, 'key' | 'merged'>, rules: readonly PathCheckRule[]): string | null {
  const paths = Object.values(t.merged ?? {}).flatMap((m) => m.paths);
  const r = requiredChecks(rules, paths);
  const parts = [
    r.commands.length ? `run ${r.commands.map((c) => `\`${c}\``).join(', ')}` : '',
    r.e2e.length ? `e2e ${r.e2e.map((e) => `\`${e}\``).join(', ')}` : '',
  ].filter(Boolean);
  return parts.length ? `- ${t.key}: ${parts.join('; ')}` : null;
}

/** Most characters of a queued task's handoff and of each owner answer in the queue (task VM-140). */
const QUEUE_HANDOFF_CHARS = 800;
const QUEUE_ANSWER_CHARS = 300;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max).trimEnd()}…` : text);

/**
 * One review task of a test run's queue: key, title, its acceptance criteria in short, and (task VM-140) its latest
 * handoff and the owner's answers on it — clipped, so a long queue still fits the budget.
 */
function queueLine(t: Task, answers: readonly InboxItem[] = []): string {
  const acc = t.acceptance.map((a) => `  - ${clip(a, 200)}`);
  const lines = [`- ${t.key} — ${t.untrusted ? untrustedTitle(t.title) : t.title}`, ...acc.slice(0, 5)];
  // Extra checks (VM-1746): the test run checks them, and their report in the handoff, before it verifies.
  const verification = t.verification?.trim();
  if (verification) {
    lines.push(
      '  Verification (also check these; verify refuses checks the handoff does not report):',
      ...clip(verification, QUEUE_HANDOFF_CHARS)
        .split('\n')
        .map((l) => `    ${l}`),
    );
  }
  if (t.owner_check) lines.push(...runPartLines(t.key, t.owner_check).map((l) => `  ${clip(l, QUEUE_HANDOFF_CHARS)}`));
  const handoff = t.handoff?.trim();
  if (handoff) {
    lines.push(
      '  Handoff:',
      ...clip(handoff, QUEUE_HANDOFF_CHARS)
        .split('\n')
        .map((l) => `    ${l}`),
    );
  }
  if (answers.length) {
    lines.push('  Owner answers:', ...sortAnswers(answers).map((i) => `  ${clip(answerLine(i), QUEUE_ANSWER_CHARS)}`));
  }
  return lines.join('\n');
}

const sortAnswers = (items: readonly InboxItem[]) =>
  [...items].sort((a, b) => (a.answer?.at ?? '').localeCompare(b.answer?.at ?? '') || a.id.localeCompare(b.id));

function answerLine(i: InboxItem): string {
  const a = i.answer;
  const said = [a?.option, a?.text].filter(Boolean).join(': ');
  return `- ${i.title} → ${said || '(no text)'}`;
}

function memoryLine(m: Memory): string {
  const body = m.body.trim().replace(/\s+/g, ' ');
  return `- [${m.kind}] ${m.title}${body ? `: ${body.length > 400 ? `${body.slice(0, 400)}…` : body}` : ''}`;
}

/**
 * Memory relevant to the task: linked to it or sharing a label, newest first; without a task the newest entries.
 * Superseded and stale entries (VM-1595) never.
 */
export function relevantMemory(memory: readonly Memory[], task: Task | null): Memory[] {
  const labels = new Set(task?.labels.map((l) => l.toLowerCase()) ?? []);
  const score = (m: Memory) =>
    !task ? 1 : m.task_ids.includes(task.id) ? 3 : m.tags.some((t) => labels.has(t.toLowerCase())) ? 2 : 0;
  return memory
    .filter((m) => m.superseded_by === null && !m.stale_at && m.kind !== 'state' && m.kind !== 'run_summary')
    .map((m) => ({ m, s: score(m) }))
    .filter((x) => x.s > 0 || x.m.kind === 'decision')
    .sort((a, b) => b.s - a.s || b.m.created_at.localeCompare(a.m.created_at) || b.m.id.localeCompare(a.m.id))
    .slice(0, MEMORY_MAX)
    .map((x) => x.m);
}

/**
 * The run context's repo list (tasks VM-153, VM-806): agents push only this run's branch (through the master's git
 * proxy, which refuses everything else); the platform merges the agent branch of every code repo after the run, never
 * a reference or read-only one (their push URL stays `vibem-push-denied://…`).
 */
export function reposBlock(repos: NonNullable<ContextInput['repos']>): string {
  const lines = repos.map((r) => {
    const where = r.path === '.' || r.path === '' ? '.' : `${r.path.replace(/\/+$/, '')}/`;
    const merged = !r.readonly && r.role !== 'reference';
    return (
      `- ${r.name} \`${where}\` (${r.role}${r.readonly ? ', read-only' : ''}): ` +
      (merged
        ? `commit and push this run's branch; merged into ${r.merge_to} after the run`
        : 'not merged — changes here are lost; file a task or ask instead')
    );
  });
  return (
    "Repos (`git push` takes only this run's branch; never ask for other push access, push_allow changes or " +
    'hand-applied bundles — the platform merges your branch):\n' +
    lines.join('\n')
  );
}

/** The run context's node line (task VM-509): which container platforms the run's node runs. */
export function nodeLine(node: NonNullable<ContextInput['node']>): string {
  const p = node.platforms;
  const check =
    'check one with `docker run --rm --platform <platform> alpine uname -m`, then `docker pull -q alpine` (the ' +
    'classic image store replaces the native tag with the foreign image)';
  if (!p) return `Node: ${node.name} — container platforms not reported (an older node): ${check}.`;
  if (p.source === 'unknown' && !p.emulated.length) {
    return `Node: ${node.name} — runs containers for ${p.native} (native); emulation unknown (${p.note ?? 'not checked'}): ${check}.`;
  }
  const emulated = p.emulated.length
    ? `, ${p.emulated.join(', ')} under QEMU (test containers only; images you build or ship stay native)`
    : ' only — no QEMU emulation, foreign-architecture containers do not run here';
  return (
    `Node: ${node.name} — runs containers for ${p.native} (native)${emulated}.` +
    (p.note && p.emulated.length ? ` Note: ${p.note}.` : '') +
    ' Never register binfmt yourself.'
  );
}

/** How many keys the controller's "without a milestone" line names. */
const NO_MILESTONE_KEYS = 15;

/** The controller's line about open tasks without a milestone (VM-340). */
export function noMilestoneLine(keys: readonly string[]): string {
  const shown = keys.slice(0, NO_MILESTONE_KEYS).join(', ');
  const more = keys.length > NO_MILESTONE_KEYS ? `, … ${keys.length - NO_MILESTONE_KEYS} more` : '';
  return (
    `Open tasks without a milestone: ${keys.length} (${shown}${more}) — give each one ` +
    '(`vibem task set <key> --milestone <M…>`, `vibem milestone ls`).'
  );
}

/** The run context's deadline line (task VM-84). */
export function deadlineLine(d: NonNullable<ContextInput['deadline']>): string {
  const at = d.at.replace(/:\d\d(\.\d+)?Z$/, 'Z');
  return (
    `Time limit: ${d.limit_minutes} min — this run ends at ${at} (UTC; \`date -u\` shows the time now).` +
    (d.min_minutes_for_new_task > 0
      ? ` Take no new task with less than ${d.min_minutes_for_new_task} min left: finish, hand over, write the summary.`
      : '')
  );
}

export function assembleContext(input: ContextInput): AssembledContext {
  const parts: string[] = [];
  const sections: ContextSection[] = [];
  const add = (name: ContextSectionName, text: string, ids: string[] = [], truncated = false) => {
    parts.push(text.trim());
    sections.push({ name, tokens: estimateTokens(text), ids, ...(truncated ? { truncated: true as const } : {}) });
  };

  // Stable part.
  add('harness', input.harness?.trim() || FALLBACK_HARNESS);
  if (input.mergeRules?.trim()) add('merge_rules', input.mergeRules);
  if (input.permissions?.trim()) add('permissions', input.permissions);
  if (input.state?.body.trim()) {
    const cap = input.stateCapTokens ?? STATE_CAP_TOKENS;
    const body = input.state.body.trim();
    const text = `## Project state\n\n${truncate(body, cap)}`;
    add('state', text, [input.state.id], estimateTokens(body) > cap);
  }

  // Dynamic part, in priority order within the budget.
  let left = input.budgetTokens;
  const dropped: string[] = [];
  const run =
    `## Run context\n${input.run.mode} run ${input.run.id} of project "${input.project.name}" (${input.project.slug}).` +
    (input.deadline ? `\n${deadlineLine(input.deadline)}` : '') +
    (input.node ? `\n${nodeLine(input.node)}` : '') +
    (input.repos?.length ? `\n${reposBlock(input.repos)}` : '') +
    (input.project.kind === 'workshop' ? `\n${WORKSHOP_NOTE}` : '') +
    (input.noMilestone?.length ? `\n${noMilestoneLine(input.noMilestone)}` : '');
  add('run', run);
  left -= estimateTokens(run);

  if (input.task) {
    const full = taskBlock(input.task, input.designs);
    const fits = estimateTokens(full) <= left;
    // The task always goes in, cut to the budget (it is what the run is for).
    const text = fits ? full : truncate(full, Math.max(left, 200));
    add('task', text, [input.task.key], !fits);
    left -= estimateTokens(text);
  }

  const group = (name: ContextSectionName, title: string, items: readonly { id: string; line: string }[]): void => {
    const kept: { id: string; line: string }[] = [];
    let used = estimateTokens(title) + 2;
    for (const item of items) {
      const cost = estimateTokens(item.line) + 1;
      if (used + cost <= left) {
        kept.push(item);
        used += cost;
      } else dropped.push(item.id);
    }
    if (kept.length === 0) return;
    const text = `${title}\n${kept.map((k) => k.line).join('\n')}`;
    add(
      name,
      text,
      kept.map((k) => k.id),
    );
    left -= estimateTokens(text);
  };

  if (input.notices?.items.length) {
    group(
      'notices',
      `## Heads-ups for lane ${input.notices.lane} (since its last merge)`,
      input.notices.items.map((n) => ({
        id: n.id,
        line: `- Heads-up from ${n.by} (${n.at.slice(0, 16).replace('T', ' ')}Z): ${n.text.trim()}`,
      })),
    );
  }

  if (input.queue?.length && input.run.mode === 'merge') {
    const batch = [...(input.task ? [input.task] : []), ...input.queue];
    group(
      'queue',
      `## Merge these too — every pending branch, in one pass (${input.queue.length} more, ${batch.length} in all)`,
      input.queue.map((t) => ({ id: t.key, line: mergeLine(t) })),
    );
    const shared = sharedFiles(batch);
    if (shared.length) {
      group(
        'queue',
        '## Files more than one pending branch changes (plan these merges together)',
        shared.map(([file, keys]) => ({ id: file, line: `- ${file} — ${keys.join(', ')}` })),
      );
    }
  } else if (input.queue?.length) {
    group(
      'queue',
      `## Also in review — verify these in this run too (${input.queue.length}, oldest first)`,
      input.queue.map((t) => ({ id: t.key, line: queueLine(t, input.queueAnswers?.get(t.id)) })),
    );
  }
  if (input.run.mode === 'test') {
    // Dev runs leave e2e to test runs (task VM-1031) and name the specs their change needs in the handoff: listed from
    // the whole handoffs (the queue above clips them).
    const specs = handoffSpecs([...(input.task ? [input.task] : []), ...(input.queue ?? [])]);
    if (specs.length) {
      group(
        'queue',
        '## e2e specs the dev handoffs name — run them besides the full suites',
        specs.map(([spec, keys]) => ({ id: spec, line: `- ${spec} — ${keys.join(', ')}` })),
      );
    }
  }
  if (input.run.mode === 'test' && input.pathChecks?.length) {
    // Checks by touched path (VM-1745): per task the commands and e2e specs its merged paths need.
    const tasks = [...(input.task ? [input.task] : []), ...(input.queue ?? [])];
    group(
      'queue',
      '## Checks by touched path (`verification.paths`) — run these for the tasks you verify',
      tasks.flatMap((t) => {
        const line = pathChecksLine(t, input.pathChecks!);
        return line ? [{ id: `checks:${t.key}`, line }] : [];
      }),
    );
  }
  group(
    'answers',
    '## Owner answers on this task',
    sortAnswers(input.answers).map((i) => ({ id: i.id, line: answerLine(i) })),
  );
  const recent = (input.recentSummaries ?? []).filter((m) => m.body.trim());
  if (recent.length) {
    group(
      'summary',
      '## Earlier chats in this workshop (newest first; more: `vibem memory ls --kind run_summary`)',
      recent.map((m) => ({ id: m.id, line: `#### ${m.title} (${m.created_at.slice(0, 10)})\n${m.body.trim()}` })),
    );
  } else if (input.lastSummary?.body.trim()) {
    const s = input.lastSummary;
    group('summary', `## Last ${input.run.mode} run summary`, [{ id: s.id, line: s.body.trim() }]);
  }
  group(
    'memory',
    '## Relevant memory (more: `vibem memory search`)',
    relevantMemory(input.memory, input.task).map((m) => ({ id: m.id, line: memoryLine(m) })),
  );

  const prompt = `${parts.join('\n\n')}\n`;
  return { prompt, tokens: estimateTokens(prompt), sections, dropped };
}

const STOPWORDS = new Set(
  (
    'the and for with that this from into when then than have has had are was were will would should could must ' +
    'can not but all any each every some more most less only also just like such other them they their there ' +
    'what which while where who whom why how does done make makes made use uses used using add adds added new ' +
    'task run runs test tests owner agent file files code page pages show shows after before about over under ' +
    'same both again once still even very via per its it’s our your you yes none null true false todo fix bug'
  ).split(' '),
);

/**
 * Search terms of a task for the worktree code search (task 164): identifiers and words from title, labels,
 * acceptance and description — code-looking tokens (`camelCase`, `snake_case`, `a.b`, `path/x`, backticked) first,
 * then the most frequent plain words of ≥ 4 letters (title words count thrice), without stopwords; at most `max`,
 * deterministic (the search is case-insensitive).
 */
export function taskTerms(
  task: Pick<Task, 'title' | 'description' | 'acceptance' | 'labels'> | null,
  max = 8,
): string[] {
  if (!task) return [];
  const text = [task.title, task.title, task.title, ...task.labels, ...task.acceptance, task.description].join('\n');
  const code = new Map<string, number>();
  const words = new Map<string, number>();
  const bump = (m: Map<string, number>, k: string, at: number) => {
    if (!m.has(k)) m.set(k, at);
  };
  let at = 0;
  for (const m of text.matchAll(/`([^`\n]{3,64})`/g)) {
    const t = m[1]!.trim();
    if (/^[\w./-]+$/.test(t)) bump(code, t, at++);
  }
  for (const m of text.matchAll(/[A-Za-z_][\w./-]*\w/g)) {
    const t = m[0];
    if (t.length < 4 || t.length > 64) continue;
    const codeLike = /[a-z][A-Z]|_|\w\.\w|-\w+-/.test(t) && !/^https?/.test(t);
    if (codeLike) bump(code, t, at++);
    else if (t.length >= 4 && /^[A-Za-z]+$/.test(t) && !STOPWORDS.has(t.toLowerCase())) {
      const k = t.toLowerCase();
      words.set(k, (words.get(k) ?? 0) + 1);
    }
  }
  const out: string[] = [];
  for (const k of [...code.entries()].sort((a, b) => a[1] - b[1]).map(([k]) => k)) {
    if (!out.some((o) => o.toLowerCase() === k.toLowerCase())) out.push(k);
  }
  const ranked = [...words.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k]) => k);
  for (const k of ranked) if (!out.some((o) => o.toLowerCase() === k)) out.push(k);
  return out.slice(0, max);
}
