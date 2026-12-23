/** Plain-text self-test report for `vibem doctor` and `vibem-master doctor` (SPEC §17.37, task VM-122); zod-free. */
import type { DoctorCheck, DoctorReport } from '../schemas/doctor.js';

const LABEL = { ok: 'ok  ', warn: 'WARN', fail: 'FAIL' } as const;

/** One line per check (`FAIL  pi · Node connection: … `), each warn/fail followed by its fix (`      fix: …`). */
export function doctorCheckLines(checks: readonly DoctorCheck[], opts: { onlyProblems?: boolean } = {}): string[] {
  const out: string[] = [];
  for (const c of checks) {
    if (opts.onlyProblems && c.status === 'ok') continue;
    const where = c.node_name && !c.title.includes(c.node_name) ? `${c.node_name} · ` : '';
    out.push(`${LABEL[c.status]}  ${where}${c.title}: ${c.detail}`);
    if (c.status !== 'ok' && c.fix) out.push(`      fix: ${c.fix}`);
    // An ok result may still offer something (check a login now, VM-2820).
    else if (c.status === 'ok' && c.action?.command) out.push(`      try: ${c.action.command}`);
  }
  return out;
}

/** How a trigger reads in summaries (`self-test (first start): …`, VM-415). */
export const DOCTOR_TRIGGER_TEXT: Record<DoctorReport['trigger'], string> = {
  manual: 'manual',
  daily: 'daily',
  upgrade: 'upgrade',
  fix: 'fix',
  first: 'first start',
};

/** `1 warning`, `2 warnings` (VM-415). */
export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The summary line of a report. */
export function doctorSummary(r: Pick<DoctorReport, 'status' | 'counts' | 'finished_at' | 'trigger'>): string {
  const { ok, warn, fail } = r.counts;
  return `self-test ${r.status === 'ok' ? 'passed' : r.status === 'warn' ? 'passed with warnings' : 'FAILED'}: ${fail} failing, ${plural(warn, 'warning')}, ${ok} ok (${DOCTOR_TRIGGER_TEXT[r.trigger]}, ${r.finished_at})`;
}
