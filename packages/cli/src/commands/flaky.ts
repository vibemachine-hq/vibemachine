// The flaky-test registry (task VM-1669, part of VM-1663): `vibem test flaky <file> <name>` reports a test that failed
// and passed on the rerun, `vibem test flakes` lists the project's records, `vibem test quarantine <file> <name>`
// (owner) quarantines one so the gate reports it without failing on it.
import type { FlakyTest } from '@vibem/shared';
import { UsageError, type Command, type OptionSpec } from '../command.js';
import type { Context } from '../context.js';
import { detail, line } from '../output.js';

const projectOpt: OptionSpec = {
  type: 'string',
  short: 'p',
  value: '<slug>',
  description: 'the project (default $VIBEM_PROJECT)',
};

/** One line of `vibem test flakes`. */
export const flakyLine = (t: FlakyTest) =>
  line(
    `×${t.occurrences}`,
    t.quarantined ? 'quarantined' : '',
    t.task_key ?? '-',
    t.last_seen_at.slice(0, 16).replace('T', ' '),
    `${t.file} › ${t.name}`,
  );

const ACTIONS: Record<string, string> = {
  recorded: 'recorded (the next occurrence files a task)',
  task_created: 'task filed',
  task_noted: 'noted on its task',
  task_reopened: 'its task was closed: a new task filed',
};

/** The record of a test, by file and name (the registry's key). */
async function recordOf(ctx: Context, project: string, file: string, name: string): Promise<FlakyTest> {
  // As the master stores it: repo-relative, forward slashes, no leading `./`.
  const f = file
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(\.\/)+/, '');
  // `contains`: an equality filter splits its value at commas ("any of"), and test names have them (VM-2385).
  let cursor: string | null = null;
  do {
    const page: { items: FlakyTest[]; next_cursor: string | null } = await ctx.call('listFlakyTests', {
      params: { id: project },
      query: { filter: { name: { contains: name } }, limit: 500, ...(cursor ? { cursor } : {}) } as never,
    });
    const t = page.items.find((i) => i.file === f && i.name === name);
    if (t) return t;
    cursor = page.next_cursor;
  } while (cursor);
  throw new UsageError(`no flaky test ${f} › ${name} in the registry (vibem test flakes lists them)`);
}

export const flakyCommands: readonly Command[] = [
  {
    path: ['test', 'flaky'],
    summary:
      'report a test that failed and passed on the rerun to the flaky-test registry: the second occurrence files one task (label flaky), later ones note it (VM-1669)',
    args: [
      { name: 'file', required: true },
      { name: 'name', required: true },
    ],
    options: {
      project: projectOpt,
      error: { type: 'string', value: '<text>', description: "the first attempt's error (- for stdin)" },
      run: { type: 'string', value: '<run-id>', description: 'the run that saw it (a run reports itself)' },
    },
    async run(ctx) {
      const project = ctx.str('project') ?? ctx.project();
      const raw = ctx.str('error');
      const error = raw === '-' ? await ctx.io.readStdin() : raw;
      const run = ctx.str('run');
      const r = await ctx.call('reportFlakyTest', {
        params: { id: project },
        body: {
          file: ctx.arg('file') as string,
          name: ctx.arg('name') as string,
          ...(error ? { error } : {}),
          ...(run ? { run_id: run } : {}),
        },
      });
      ctx.print(r, () => [
        ...detail([
          ['test', `${r.test.file} › ${r.test.name}`],
          ['occurrences', String(r.test.occurrences)],
          ['task', r.test.task_key ?? '-'],
          ['result', ACTIONS[r.action] ?? r.action],
          ...(r.test.quarantined ? [['quarantined', r.test.quarantine_reason ?? 'yes'] as [string, string]] : []),
        ]),
      ]);
    },
  },
  {
    path: ['test', 'flakes'],
    summary:
      "list the project's flaky-test registry, most recently seen first: occurrences, quarantine, task, last seen, file › name (VM-1669)",
    list: true,
    options: {
      project: projectOpt,
      quarantined: { type: 'boolean', description: 'only quarantined tests (what the gate tolerates)' },
    },
    async run(ctx) {
      const id = ctx.str('project') ?? ctx.project();
      const quarantined = ctx.flag('quarantined');
      await ctx.list(
        (query) => ctx.call('listFlakyTests', { params: { id }, query: query as never }),
        flakyLine,
        quarantined ? { filter: { quarantined: 'true' } } : {},
      );
    },
  },
  {
    path: ['test', 'quarantine'],
    summary:
      'owner: quarantine a flaky test (the gate still runs and reports it but does not fail on it), or lift it with --off (VM-1669)',
    args: [
      { name: 'file', required: true },
      { name: 'name', required: true },
    ],
    options: {
      project: projectOpt,
      off: { type: 'boolean', description: 'lift the quarantine' },
      reason: { type: 'string', short: 'm', value: '<text>', description: 'why (shown on the record and its task)' },
    },
    async run(ctx) {
      const project = ctx.str('project') ?? ctx.project();
      const t = await recordOf(ctx, project, ctx.arg('file') as string, ctx.arg('name') as string);
      const reason = ctx.str('reason');
      const off = ctx.flag('off');
      const next = await ctx.call('updateFlakyTest', {
        params: { id: project, fid: t.id },
        body: { quarantined: !off, ...(reason && !off ? { reason } : {}) },
      });
      ctx.print(next, () => [flakyLine(next)]);
    },
  },
];
