// Failure diagnoses (task VM-1022, SPEC §6.4 "Failure diagnosis"): failed runs and merge problems the master sent to the controller, and
// the outcome the controller reports back (`vibem diagnosis done`), which the owner gets as one notice line.
import type { Diagnosis, DiagnosisOutcome } from '@vibem/shared';
// The light entry: the CLI bundle stays zod-free (task 227, VM-985).
import { DIAGNOSIS_OUTCOMES } from '@vibem/shared/light';
import { UsageError, type Command, type OptionSpec } from '../command.js';
import { detail, line } from '../output.js';

const projectOpt: OptionSpec = { type: 'string', value: '<slug>', description: 'project (default $VIBEM_PROJECT)' };

const diagnosisLine = (d: Diagnosis) =>
  line(
    d.id,
    d.status === 'done' ? `done: ${d.outcome ?? ''}${d.ref ? ` ${d.ref}` : ''}` : d.status,
    d.count > 1 ? `×${d.count}` : '',
    d.target === 'global' ? 'global' : '',
    d.title,
  );

export const diagnosisCommands: Command[] = [
  {
    path: ['diagnosis', 'ls'],
    summary:
      'list failure diagnoses of a project (failed runs and merge problems sent to the controller), newest first',
    list: true,
    options: { project: projectOpt },
    async run(ctx) {
      const id = ctx.project();
      await ctx.list((query) => ctx.call('listDiagnoses', { params: { id }, query: query as never }), diagnosisLine);
    },
  },
  {
    path: ['diagnosis', 'send'],
    summary: 'send a held failure diagnosis to its controller now (owner); its notice closes',
    args: [{ name: 'id', required: true }],
    async run(ctx) {
      const d = await ctx.call('sendDiagnosis', { params: { id: ctx.arg('id') as string } });
      ctx.print(d, () => [diagnosisLine(d)]);
    },
  },
  {
    path: ['diagnosis', 'done'],
    summary:
      "record a failure diagnosis' outcome: retry (flaky, retried once), reopen (task problem), fix (config fix " +
      'proposed to the owner), report (a platform-level cause: the facts for the owner), none, or bug (filed with ' +
      'your own bug-filing skill, --ref); the owner gets the note as one notice line',
    args: [{ name: 'id', required: true }],
    options: {
      outcome: { type: 'string', value: '<outcome>', description: DIAGNOSIS_OUTCOMES.join('|') },
      message: { type: 'string', short: 'm', value: '<text>', description: 'one line for the owner: cause and action' },
      ref: { type: 'string', value: '<KEY>', description: 'the filed bug or reopened task' },
    },
    async run(ctx) {
      const outcome = ctx.str('outcome');
      if (!outcome || !(DIAGNOSIS_OUTCOMES as readonly string[]).includes(outcome)) {
        throw new UsageError(`--outcome is required: ${DIAGNOSIS_OUTCOMES.join(', ')}`, ctx.command);
      }
      const note = ctx.str('message');
      if (!note) throw new UsageError('-m "<cause and what you did>" is required', ctx.command);
      const d = await ctx.call('reportDiagnosis', {
        params: { id: ctx.arg('id') as string },
        body: { outcome: outcome as DiagnosisOutcome, note, ...(ctx.str('ref') ? { ref: ctx.str('ref') } : {}) },
      });
      ctx.print(d, () => [
        ...detail([
          ['diagnosis', `${d.id}  ${d.title}`],
          ['outcome', `${d.outcome ?? ''}${d.ref ? ` (${d.ref})` : ''}: ${d.note ?? ''}`],
          ['seen', `${d.count}×, last ${d.last_seen_at}`],
          ['notice', d.notice_id ?? '-'],
        ]),
      ]);
    },
  },
];
