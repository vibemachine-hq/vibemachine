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
import { isOpenAssumption, type InboxItem, type Memory, type Task } from '@vibem/shared';

/** Rough token estimate (≈ 4 characters per token for English text and code). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Cap of the project state in the prompt (tokens); the state itself is limited to `STATE_MAX_CHARS`. */
export const STATE_CAP_TOKENS = 2_000;
/** Most relevant memory entries looked at. */
const MEMORY_MAX = 20;

export type ContextSectionName =
  'harness' | 'merge_rules' | 'state' | 'run' | 'task' | 'answers' | 'memory' | 'summary';

export interface ContextSection {
  name: ContextSectionName;
  tokens: number;
  /** Entities included (task key, inbox/memory ids). */
  ids: string[];
  truncated?: true;
}

export interface ContextInput {
  run: { id: string; mode: string };
  project: { name: string; slug: string };
  /** Body of the mode's harness prompt; null → a minimal built-in instruction. */
  harness: string | null;
  mergeRules?: string | null;
  state: Memory | null;
  /** The run's task (its own or the next actionable one), with the answered inbox items linked to it. */
  task: Task | null;
  answers: readonly InboxItem[];
  /** Candidate memory (decisions, facts, notes), any order; relevance and order are decided here. */
  memory: readonly Memory[];
  lastSummary: Memory | null;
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

function taskBlock(task: Task): string {
  const lines = [`## Your task: ${task.key} — ${task.title}`, `status ${task.status} · priority ${task.priority}`];
  if (task.description.trim()) lines.push('', task.description.trim());
  if (task.acceptance.length) lines.push('', 'Acceptance:', ...task.acceptance.map((a) => `- ${a}`));
  if (task.handoff?.trim()) lines.push('', 'Handoff from the previous run:', task.handoff.trim());
  const open = task.assumptions.filter(isOpenAssumption);
  if (open.length) lines.push('', 'Open assumptions:', ...open.map((a) => `- ${a}`));
  return lines.join('\n');
}

function answerLine(i: InboxItem): string {
  const a = i.answer;
  const said = [a?.option, a?.text].filter(Boolean).join(': ');
  return `- ${i.title} → ${said || '(no text)'}`;
}

function memoryLine(m: Memory): string {
  const body = m.body.trim().replace(/\s+/g, ' ');
  return `- [${m.kind}] ${m.title}${body ? `: ${body.length > 400 ? `${body.slice(0, 400)}…` : body}` : ''}`;
}

/** Memory relevant to the task: linked to it or sharing a label, newest first; without a task the newest entries. */
export function relevantMemory(memory: readonly Memory[], task: Task | null): Memory[] {
  const labels = new Set(task?.labels.map((l) => l.toLowerCase()) ?? []);
  const score = (m: Memory) =>
    !task ? 1 : m.task_ids.includes(task.id) ? 3 : m.tags.some((t) => labels.has(t.toLowerCase())) ? 2 : 0;
  return memory
    .filter((m) => m.superseded_by === null && m.kind !== 'state' && m.kind !== 'run_summary')
    .map((m) => ({ m, s: score(m) }))
    .filter((x) => x.s > 0 || x.m.kind === 'decision')
    .sort((a, b) => b.s - a.s || b.m.created_at.localeCompare(a.m.created_at) || b.m.id.localeCompare(a.m.id))
    .slice(0, MEMORY_MAX)
    .map((x) => x.m);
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
  if (input.state?.body.trim()) {
    const cap = input.stateCapTokens ?? STATE_CAP_TOKENS;
    const body = input.state.body.trim();
    const text = `## Project state\n\n${truncate(body, cap)}`;
    add('state', text, [input.state.id], estimateTokens(body) > cap);
  }

  // Dynamic part, in priority order within the budget.
  let left = input.budgetTokens;
  const dropped: string[] = [];
  const run = `## Run context\n${input.run.mode} run ${input.run.id} of project "${input.project.name}" (${input.project.slug}).`;
  add('run', run);
  left -= estimateTokens(run);

  if (input.task) {
    const full = taskBlock(input.task);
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

  group(
    'answers',
    '## Owner answers on this task',
    [...input.answers]
      .sort((a, b) => (a.answer?.at ?? '').localeCompare(b.answer?.at ?? '') || a.id.localeCompare(b.id))
      .map((i) => ({ id: i.id, line: answerLine(i) })),
  );
  if (input.lastSummary?.body.trim()) {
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
