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
  }
  return out;
}

/** The summary line of a report. */
export function doctorSummary(r: Pick<DoctorReport, 'status' | 'counts' | 'finished_at' | 'trigger'>): string {
  const { ok, warn, fail } = r.counts;
  return `self-test ${r.status === 'ok' ? 'passed' : r.status === 'warn' ? 'passed with warnings' : 'FAILED'}: ${fail} failing, ${warn} warning${warn === 1 ? '' : 's'}, ${ok} ok (${r.trigger}, ${r.finished_at})`;
}
