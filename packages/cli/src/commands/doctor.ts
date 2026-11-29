// `vibem doctor` (SPEC §17.37, API.md "/doctor"; task VM-122): run the self-test of the master and every node and
// print each check with its fix. When the master itself is down, `vibem-master doctor` runs the local checks.
import type { DoctorCheck, DoctorState } from '@vibem/shared';
import { doctorCheckLines, doctorSummary } from '@vibem/shared/light';
import type { Command } from '../command.js';

/** The checks `--node` keeps: that node's own (by name or id). */
export function nodeChecks(checks: DoctorCheck[], node: string | undefined): DoctorCheck[] {
  return node ? checks.filter((c) => c.node_name === node || c.node_id === node) : checks;
}

export const doctorCommands: Command[] = [
  {
    path: ['doctor'],
    summary: 'self-test of the master and every node: each check ok/warn/fail with a fix (exit 1 when one fails)',
    options: {
      last: { type: 'boolean', description: 'show the last report instead of running the checks now' },
      node: { type: 'string', value: '<name>', description: "only this node's checks" },
      problems: { type: 'boolean', description: 'only warnings and failures' },
    },
    async run(ctx) {
      const state: DoctorState = ctx.flag('last')
        ? await ctx.call('getDoctor', {})
        : await ctx.call('runDoctor', { body: {} });
      const report = state.report;
      const checks = report ? nodeChecks(report.checks, ctx.str('node')) : [];
      ctx.print(report ? { ...state, report: { ...report, checks } } : state, () =>
        report
          ? [
              ...doctorCheckLines(checks, { onlyProblems: ctx.flag('problems') }),
              ...(checks.length === 0 ? [`(no checks${ctx.str('node') ? ` for node ${ctx.str('node')}` : ''})`] : []),
              doctorSummary(report),
            ]
          : ['no self-test report yet: run `vibem doctor`'],
      );
      return checks.some((c) => c.status === 'fail') ? 1 : 0;
    },
  },
];
