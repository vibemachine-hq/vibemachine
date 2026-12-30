/**
 * Compact text of `GET tasks/next` for agents (`vibem next`, SPEC §4.3): the task, its acceptance criteria, the
 * latest handoff and answered inbox items, in well under 2 KB for a typical task. Long fields are cut with a pointer
 * to the full object (`vibem task show <key>`).
 */
import type { ApprovedDesign, TaskNext, TaskNote } from '../schemas/task.js';
import { isOpenAssumption } from '../constants.js';
import { runPartLines } from '../schemas/owner-check.js';
import { untrustedTaskBlock } from './untrusted.js';

const LIMITS = {
  title: 200,
  description: 700,
  acceptance: 200,
  verification: 1500,
  acceptanceItems: 12,
  handoff: 500,
  answer: 200,
  note: 300,
};

function cut(text: string, max: number): string {
  const t = text.trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
}

const oneLine = (text: string) => text.replace(/\s*\n\s*/g, ' ');

/** The approved designs of a dev task (VM-218), for `vibem next` and the run's prompt. */
export function formatApprovedDesigns(designs: readonly ApprovedDesign[]): string {
  const lines = [
    'Approved design — match it (layout, states, texts; DESIGN.md wins where they disagree; a deviation the code ' +
      'forces goes into the handoff with the reason):',
  ];
  for (const d of designs) {
    lines.push(`- ${d.key} ${oneLine(d.title)}: \`${d.folder}\` (README and artboards)`);
    if (d.screenshots.length) {
      lines.push(
        `  Screenshots (\`vibem artifact get <id>\`): ${d.screenshots.map((s) => `${s.name} (${s.id})`).join(', ')}`,
      );
    }
  }
  lines.push('Compare your e2e screenshots at 1280 and 390 px with these artboards before sending the task to review.');
  return lines.join('\n');
}

/**
 * One task note (VM-879) as a line: who (the run's mode, or the actor), when, the text — `- test run run:01M… 2026-12-06
 * 21:40: <text>`. `max` cuts the text (`vibem next`); without it the text is kept whole (`vibem task show`).
 */
export function formatTaskNote(n: TaskNote, max?: number): string {
  const who = n.run_mode ? `${n.run_mode} run ${n.actor}` : n.actor;
  const text = max === undefined ? n.text.trim() : cut(oneLine(n.text), max);
  return `- ${who} ${n.created_at.slice(0, 16).replace('T', ' ')}: ${text}`;
}

/**
 * The pending pre-merge gates a test run settles first (VM-1706, SPEC §6.5): per hold the branches and the steps —
 * merge them onto the merge branch in a scratch branch, run the commands in order, report.
 */
export function formatPreGates(gates: NonNullable<TaskNext['pre_gates']>): string {
  const lines = [
    `Pre-merge gates waiting (${gates.length}): settle them before the review tasks. Their branches are not merged; ` +
      'their review tasks wait for the result.',
  ];
  for (const g of gates) {
    lines.push('', `${g.hold} (run ${g.run_id}): ${g.reasons.map((r) => cut(oneLine(r), 160)).join('; ')}`);
    for (const r of g.repos) lines.push(`- repo ${r.repo}: branch ${r.branch} onto ${r.base}`);
  }
  const commands = gates[0]!.commands;
  const keys = gates.map((g) => g.hold);
  lines.push(
    '',
    'Check them as one batch: per repo `git fetch origin <base> <branches…>`, `git checkout -B vibem-gate ' +
      'origin/<base>` and `git merge --no-edit origin/<branch>` for every branch listed (a conflict: report failed ' +
      'with the conflicting files), then run once, in order:',
    ...commands.map((c) => `  ${c}`),
    `Report: \`vibem task pre-gate ${keys[0]} passed --passed N --failed 0${keys.length > 1 ? ` --and ${keys.slice(1).join(',')}` : ''}\`, ` +
      `or \`vibem task pre-gate ${keys[0]} failed --failure '<test> :: <task key if you can tell> :: <first error ` +
      `line>'\` (repeatable${keys.length > 1 ? `; --and ${keys.slice(1).join(',')}` : ''}). Never fix the branch yourself: a ` +
      'failure sends its tasks back to dev.',
  );
  return lines.join('\n');
}

export function formatTaskNext(next: TaskNext, opts: { mode?: string } = {}): string {
  const gates = next.pre_gates?.length ? `${formatPreGates(next.pre_gates)}\n\n` : '';
  return gates + formatTask(next, opts);
}

function formatTask(next: TaskNext, opts: { mode?: string }): string {
  const t = next.task;
  if (!t) return `No actionable task${opts.mode ? ` for ${opts.mode}` : ''}.${next.reason ? `\n${next.reason}` : ''}`;
  const lines: string[] = [];
  const meta = [t.status, `P${t.priority}`, t.type, ...(t.labels.length ? [t.labels.join(',')] : [])];
  // Untrusted external content (VM-844): title and description only as quoted data under a notice.
  const untrusted = t.untrusted === true;
  const title = untrusted ? '(untrusted external content, quoted below)' : cut(oneLine(t.title), LIMITS.title);
  lines.push(`${t.key} ${title} (${meta.join(' · ')})`);
  // The atomic take (VM-1895): the task is this run's now, no `vibem task start` needed.
  if (next.started === true) lines.push('started: in_progress, yours — work on it (no `vibem task start` needed).');
  if (t.attempts > 0) lines.push(`Attempt ${t.attempts + 1} of ${t.max_attempts}.`);
  if (untrusted) {
    lines.push(
      '',
      untrustedTaskBlock(
        { ...t, title: cut(oneLine(t.title), LIMITS.title), external_url: t.external_url ?? null },
        { maxDescription: LIMITS.description },
      ),
    );
  } else if (t.description.trim()) lines.push('', cut(t.description, LIMITS.description));
  if (t.acceptance.length > 0) {
    lines.push('', 'Acceptance:');
    for (const a of t.acceptance.slice(0, LIMITS.acceptanceItems))
      lines.push(`- ${cut(oneLine(a), LIMITS.acceptance)}`);
    if (t.acceptance.length > LIMITS.acceptanceItems) {
      lines.push(`- … ${t.acceptance.length - LIMITS.acceptanceItems} more`);
    }
  }
  // The test run's part of a split owner check (VM-3124).
  if (t.owner_check) lines.push('', ...runPartLines(t.key, t.owner_check));
  // Extra checks on top of the standard verification (VM-1746).
  if (t.verification?.trim()) {
    lines.push(
      '',
      'Verification (also do these; report each in the handoff: done, or not possible and why):',
      cut(t.verification.trim(), LIMITS.verification),
    );
  }
  if (next.designs?.length) lines.push('', formatApprovedDesigns(next.designs));
  if (t.handoff?.trim()) lines.push('', `Handoff: ${cut(t.handoff, LIMITS.handoff)}`);
  const open = t.assumptions.filter(isOpenAssumption).length;
  if (open > 0) lines.push('', `Open assumptions: ${open}`);
  if (next.notes?.length) {
    const total = next.notes_total ?? next.notes.length;
    lines.push('', `Notes (newest first${total > next.notes.length ? `, ${next.notes.length} of ${total}` : ''}):`);
    for (const n of next.notes) lines.push(formatTaskNote(n, LIMITS.note));
  }
  if (next.answers.length > 0) {
    lines.push('', 'Answers:');
    for (const item of next.answers) {
      const a = item.answer;
      const answer = a ? [a.option, a.text].filter(Boolean).join(': ') : '(no answer text)';
      lines.push(`- ${cut(oneLine(item.title), 120)} → ${cut(oneLine(answer), LIMITS.answer)}`);
    }
  }
  const truncated =
    t.description.trim().length > LIMITS.description ||
    (t.handoff?.trim().length ?? 0) > LIMITS.handoff ||
    t.acceptance.length > LIMITS.acceptanceItems ||
    (t.verification?.trim().length ?? 0) > LIMITS.verification ||
    (next.notes_total ?? 0) > (next.notes?.length ?? 0) ||
    (next.notes ?? []).some((n) => n.text.trim().length > LIMITS.note);
  if (truncated) lines.push('', `(cut; full task: vibem task show ${t.key} --json)`);
  // A dev run's first research or design task (VM-1839): the rules of that kind of work, in full.
  if (next.rules?.trim()) lines.push('', next.rules.trim());
  return lines.join('\n');
}
