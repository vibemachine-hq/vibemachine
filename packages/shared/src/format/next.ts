/**
 * Compact text of `GET tasks/next` for agents (`vibem next`, SPEC §4.3): the task, its acceptance criteria, the
 * latest handoff and answered inbox items, in well under 2 KB for a typical task. Long fields are cut with a pointer
 * to the full object (`vibem task show <key>`).
 */
import type { TaskNext } from '../schemas/task.js';
import { isOpenAssumption } from '../constants.js';

const LIMITS = { title: 200, description: 700, acceptance: 200, acceptanceItems: 12, handoff: 500, answer: 200 };

function cut(text: string, max: number): string {
  const t = text.trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
}

const oneLine = (text: string) => text.replace(/\s*\n\s*/g, ' ');

export function formatTaskNext(next: TaskNext, opts: { mode?: string } = {}): string {
  const t = next.task;
  if (!t) return `No actionable task${opts.mode ? ` for ${opts.mode}` : ''}.${next.reason ? `\n${next.reason}` : ''}`;
  const lines: string[] = [];
  const meta = [t.status, `P${t.priority}`, t.type, ...(t.labels.length ? [t.labels.join(',')] : [])];
  lines.push(`${t.key} ${cut(oneLine(t.title), LIMITS.title)} (${meta.join(' · ')})`);
  if (t.attempts > 0) lines.push(`Attempt ${t.attempts + 1} of ${t.max_attempts}.`);
  if (t.description.trim()) lines.push('', cut(t.description, LIMITS.description));
  if (t.acceptance.length > 0) {
    lines.push('', 'Acceptance:');
    for (const a of t.acceptance.slice(0, LIMITS.acceptanceItems))
      lines.push(`- ${cut(oneLine(a), LIMITS.acceptance)}`);
    if (t.acceptance.length > LIMITS.acceptanceItems) {
      lines.push(`- … ${t.acceptance.length - LIMITS.acceptanceItems} more`);
    }
  }
  if (t.handoff?.trim()) lines.push('', `Handoff: ${cut(t.handoff, LIMITS.handoff)}`);
  const open = t.assumptions.filter(isOpenAssumption).length;
  if (open > 0) lines.push('', `Open assumptions: ${open}`);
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
    t.acceptance.length > LIMITS.acceptanceItems;
  if (truncated) lines.push('', `(cut; full task: vibem task show ${t.key} --json)`);
  return lines.join('\n');
}
