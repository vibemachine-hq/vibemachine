// Runbook commands (SPEC §17.34, API.md "Runbooks"; task 456): repeatable procedures of a project, run as a chat.
import type { Runbook, RunbookInput, RunbookPatch } from '@vibem/shared';
import { UsageError, type Command, type OptionSpec } from '../command.js';
import type { Context } from '../context.js';
import { detail, line } from '../output.js';

const projectOpt: OptionSpec = { type: 'string', value: '<slug>', description: 'project (default $VIBEM_PROJECT)' };

const FIELD_OPTIONS: Record<string, OptionSpec> = {
  steps: {
    type: 'string',
    value: '<text|-|@file>',
    description: 'the steps as the agent should follow them; {{input}} placeholders (- = stdin, @file)',
  },
  input: {
    type: 'string',
    multiple: true,
    value: '<name[=default][:description]>',
    description: 'an input, e.g. ip or packages=com.tcl.ads:apps to remove (repeatable; replaces all on set)',
  },
  tool: { type: 'string', multiple: true, value: '<name>', description: 'a tool it needs (repeatable)' },
  device: { type: 'string', multiple: true, value: '<name>', description: 'a device it needs (repeatable)' },
  expect: { type: 'string', value: '<text>', description: 'the expected result' },
  policy: { type: 'string', value: '<ask|auto>', description: 'scheduled runs: ask first (default) or run' },
};

async function text(ctx: Context, value: string | undefined): Promise<string | undefined> {
  if (value === undefined) return undefined;
  if (value === '-') return (await ctx.io.readStdin()).replace(/\r?\n$/, '');
  if (value.startsWith('@')) return ctx.io.readFile(value.slice(1));
  return value;
}

/** `name[=default][:description]` → an input. */
function inputs(ctx: Context): RunbookInput[] | undefined {
  const raw = ctx.strs('input');
  if (raw.length === 0) return undefined;
  return raw.map((r) => {
    const m = /^([a-z][a-z0-9_]*)(?:=([^:]*))?(?::(.*))?$/.exec(r);
    if (!m) throw new UsageError(`--input: expected name[=default][:description], got ${r}`, ctx.command);
    return {
      name: m[1]!,
      ...(m[2] !== undefined ? { default: m[2] } : {}),
      ...(m[3] !== undefined && m[3].trim() ? { description: m[3].trim() } : {}),
    };
  });
}

function policy(ctx: Context): 'ask' | 'auto' | undefined {
  const p = ctx.str('policy');
  if (p === undefined) return undefined;
  if (p !== 'ask' && p !== 'auto') throw new UsageError('--policy must be ask or auto', ctx.command);
  return p;
}

const runbookLine = (r: Runbook): string =>
  line(
    r.id,
    r.name,
    r.inputs.length ? `inputs ${r.inputs.map((i) => i.name).join(',')}` : 'no inputs',
    r.policy,
    r.last_run_id ? `last run ${r.last_run_id.slice(-6)}${r.last_run_at ? '' : ' (running)'}` : 'never run',
  );

export const runbookCommands: Command[] = [
  {
    path: ['runbook', 'ls'],
    summary: "list a project's runbooks",
    list: true,
    options: { project: projectOpt },
    async run(ctx) {
      const id = ctx.project();
      await ctx.list((query) => ctx.call('listRunbooks', { params: { id }, query: query as never }), runbookLine);
    },
  },
  {
    path: ['runbook', 'show'],
    summary: 'show a runbook with its steps',
    args: [{ name: 'id', required: true }],
    async run(ctx) {
      const r = await ctx.call('getRunbook', { params: { id: ctx.arg('id') as string } });
      ctx.print(r, () => [
        ...detail([
          ['id', r.id],
          ['name', r.name],
          ['inputs', r.inputs.length ? String(r.inputs.length) : '—'],
          ['needs', [...r.requires.tools, ...r.requires.devices].join(', ') || '—'],
          ['expected', r.expected_result || '—'],
          ['policy', r.policy],
          ['last run', r.last_run_id ?? 'never'],
          ['version', String(r.version)],
        ]),
        ...inputLines(r.inputs),
        '',
        r.prompt,
      ]);
    },
  },
  {
    path: ['runbook', 'add'],
    summary: 'save a runbook: --steps <text|-|@file> [--input name[=default]] [--tool t] [--device d] [--expect text]',
    args: [{ name: 'name', required: true }],
    write: true,
    options: { project: projectOpt, ...FIELD_OPTIONS },
    async run(ctx) {
      const steps = await text(ctx, ctx.str('steps'));
      if (!steps?.trim()) throw new UsageError('--steps is required', ctx.command);
      const tools = ctx.strs('tool');
      const devices = ctx.strs('device');
      const ins = inputs(ctx);
      const pol = policy(ctx);
      const expect = ctx.str('expect');
      const r = await ctx.call('createRunbook', {
        params: { id: ctx.project() },
        body: {
          name: ctx.arg('name') as string,
          prompt: steps,
          ...(ins ? { inputs: ins } : {}),
          ...(tools.length || devices.length ? { requires: { tools, devices } } : {}),
          ...(expect !== undefined ? { expected_result: expect } : {}),
          ...(pol ? { policy: pol } : {}),
        },
      });
      ctx.print(r, () => [`saved ${r.id}  ${r.name}`]);
    },
  },
  {
    path: ['runbook', 'set'],
    summary: 'change a runbook (--input/--tool/--device replace their lists)',
    args: [{ name: 'id', required: true }],
    write: true,
    options: { name: { type: 'string', value: '<name>', description: 'new name' }, ...FIELD_OPTIONS },
    async run(ctx) {
      const body: RunbookPatch = {};
      const name = ctx.str('name');
      if (name !== undefined) body.name = name;
      const steps = await text(ctx, ctx.str('steps'));
      if (steps !== undefined) body.prompt = steps;
      const ins = inputs(ctx);
      if (ins) body.inputs = ins;
      const tools = ctx.strs('tool');
      const devices = ctx.strs('device');
      if (tools.length || devices.length) body.requires = { tools, devices };
      const expect = ctx.str('expect');
      if (expect !== undefined) body.expected_result = expect;
      const pol = policy(ctx);
      if (pol) body.policy = pol;
      if (Object.keys(body).length === 0) throw new UsageError('nothing to change', ctx.command);
      const r = await ctx.call('patchRunbook', { params: { id: ctx.arg('id') as string }, body });
      ctx.print(r, () => [`${r.name}: version ${r.version}`]);
    },
  },
  {
    path: ['runbook', 'rm'],
    summary: 'remove a runbook (its past runs and summaries stay)',
    args: [{ name: 'id', required: true }],
    async run(ctx) {
      const res = await ctx.call('deleteRunbook', { params: { id: ctx.arg('id') as string } });
      ctx.print(res, () => [`removed ${ctx.arg('id') as string}`]);
    },
  },
  {
    path: ['runbook', 'run'],
    summary: 'run a runbook now as a chat (--input name=value for its inputs); follow it with vibem run log <id>',
    args: [{ name: 'id', required: true }],
    options: {
      input: { type: 'string', multiple: true, value: '<name=value>', description: 'an input value (repeatable)' },
      node: { type: 'string', value: '<node>', description: 'run on this node' },
    },
    async run(ctx) {
      const values: Record<string, string> = {};
      for (const r of ctx.strs('input')) {
        const eq = r.indexOf('=');
        if (eq <= 0) throw new UsageError(`--input: expected name=value, got ${r}`, ctx.command);
        values[r.slice(0, eq)] = r.slice(eq + 1);
      }
      const node = ctx.str('node');
      const run = await ctx.call('runRunbook', {
        params: { id: ctx.arg('id') as string },
        body: { ...(Object.keys(values).length ? { inputs: values } : {}), ...(node ? { node } : {}) },
      });
      ctx.print(run, () => [`started chat ${run.id} (${run.status})`]);
    },
  },
];

/** One line per input: name, required or its default, description (task 461). */
export function inputLines(list: readonly RunbookInput[]): string[] {
  if (!list.length) return [];
  const width = Math.max(...list.map((i) => i.name.length));
  return [
    '',
    'Inputs:',
    ...list.map((i) => {
      const value = i.default !== undefined ? `= ${i.default === '' ? '(empty)' : i.default}` : 'required';
      return `  ${i.name.padEnd(width)}  ${value}${i.description ? ` — ${i.description}` : ''}`;
    }),
  ];
}
