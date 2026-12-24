// Runbook commands (SPEC §17.34, API.md "Runbooks"; task 456): repeatable procedures of a project, run as a chat.
import type { Runbook, RunbookInput, RunbookPatch, ServiceReservation } from '@vibem/shared';
import { UsageError, numberOf, type Command, type OptionSpec } from '../command.js';
import type { Context } from '../context.js';
import { idOrName } from './by-name.js';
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
    value: '<name[=default][: description]>',
    description:
      'an input, e.g. ip, url=http://10.0.0.5:8080 or packages=com.tcl.ads: apps to remove (repeatable; replaces all on set)',
  },
  tool: { type: 'string', multiple: true, value: '<name>', description: 'a tool it needs (repeatable)' },
  device: { type: 'string', multiple: true, value: '<name>', description: 'a device it needs (repeatable)' },
  'reserve-memory': {
    type: 'string',
    value: '<MB>',
    description: 'memory its test services need beside the run (heavy suites, VM-860): placement reserves it',
  },
  'reserve-pids': { type: 'string', value: '<n>', description: 'pids its test services need (per container cap too)' },
  'reserve-cpus': { type: 'string', value: '<n>', description: 'CPUs its test services need' },
  expect: { type: 'string', value: '<text>', description: 'the expected result' },
  policy: {
    type: 'string',
    value: '<ask|auto>',
    description: 'scheduled and triggered runs: ask first (default) or run',
  },
  'on-device': {
    type: 'string',
    value: '<device>',
    description: 'run (or ask to run) when this device comes online: its label, name or vendor:product[:serial]',
  },
};

/** `--reserve-memory/--reserve-pids/--reserve-cpus` (task VM-860), or undefined when none is given. */
export function reservation(ctx: Pick<Context, 'str' | 'command'>): ServiceReservation | undefined {
  const out: ServiceReservation = {};
  for (const [flag, key] of [
    ['reserve-memory', 'memory_mb'],
    ['reserve-pids', 'pids'],
    ['reserve-cpus', 'cpus'],
  ] as const) {
    const v = ctx.str(flag);
    if (v === undefined) continue;
    const n = numberOf(v);
    if (!Number.isFinite(n) || n < 0 || (key !== 'cpus' && !Number.isInteger(n))) {
      throw new UsageError(
        `--${flag}: expected a ${key === 'cpus' ? 'number' : 'whole number'}, got ${v}`,
        ctx.command,
      );
    }
    out[key] = n;
  }
  return Object.keys(out).length ? out : undefined;
}

/** `6144 MB, 4096 pids` of a runbook's reservation, or null. */
export function reservationText(r: ServiceReservation | undefined): string | null {
  if (!r) return null;
  const parts = [
    r.memory_mb ? `${r.memory_mb} MB` : '',
    r.pids ? `${r.pids} pids` : '',
    r.cpus ? `${r.cpus} CPUs` : '',
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : null;
}

async function text(ctx: Context, value: string | undefined): Promise<string | undefined> {
  if (value === undefined) return undefined;
  if (value === '-') return (await ctx.io.readStdin()).replace(/\r?\n$/, '');
  if (value.startsWith('@')) return ctx.io.readFile(value.slice(1));
  return value;
}

/**
 * `name[=default][: description]` → an input. In a default, a colon starts the description only when a space follows
 * it, so URLs and `ip:port` defaults keep their colons (task 465); without a default `name:description` works too.
 */
export function parseRunbookInput(r: string): RunbookInput | null {
  const m = /^([a-z][a-z0-9_]*)(.*)$/s.exec(r);
  if (!m) return null;
  const [, name, rest] = m as unknown as [string, string, string];
  let def: string | undefined;
  let desc: string | undefined;
  if (rest.startsWith('=')) {
    const body = rest.slice(1);
    const at = body.search(/:\s/);
    def = at < 0 ? body : body.slice(0, at);
    if (at >= 0) desc = body.slice(at + 1);
  } else if (rest.startsWith(':')) desc = rest.slice(1);
  else if (rest !== '') return null;
  return {
    name,
    ...(def !== undefined ? { default: def } : {}),
    ...(desc?.trim() ? { description: desc.trim() } : {}),
  };
}

function inputs(ctx: Context): RunbookInput[] | undefined {
  const raw = ctx.strs('input');
  if (raw.length === 0) return undefined;
  return raw.map((r) => {
    const parsed = parseRunbookInput(r);
    if (!parsed) throw new UsageError(`--input: expected name[=default][: description], got ${r}`, ctx.command);
    return parsed;
  });
}

function policy(ctx: Context): 'ask' | 'auto' | undefined {
  const p = ctx.str('policy');
  if (p === undefined) return undefined;
  if (p !== 'ask' && p !== 'auto') throw new UsageError('--policy must be ask or auto', ctx.command);
  return p;
}

const triggerText = (r: Runbook): string | null =>
  r.trigger?.kind === 'device_online' ? `when ${r.trigger.device} comes online` : null;

const runbookLine = (r: Runbook): string =>
  line(
    r.id,
    r.name,
    r.inputs.length ? `inputs ${r.inputs.map((i) => i.name).join(',')}` : 'no inputs',
    r.policy,
    ...(triggerText(r) ? [triggerText(r)!] : []),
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
      const r = await ctx.call('getRunbook', { params: { id: await idOrName(ctx, 'runbook') } });
      ctx.print(r, () => [
        ...detail([
          ['id', r.id],
          ['name', r.name],
          ['inputs', r.inputs.length ? String(r.inputs.length) : '—'],
          ['needs', [...r.requires.tools, ...r.requires.devices].join(', ') || '—'],
          ['reserves', reservationText(r.requires.resources) ?? '—'],
          ['expected', r.expected_result || '—'],
          ['policy', r.policy],
          ['trigger', triggerText(r) ?? '—'],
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
    summary:
      'save a runbook: --steps <text|-|@file> [--input name[=default]] [--tool t] [--device d] [--reserve-memory MB] [--reserve-pids n] [--expect text] [--on-device d]',
    args: [{ name: 'name', required: true }],
    write: 'unversioned',
    options: { project: projectOpt, ...FIELD_OPTIONS },
    async run(ctx) {
      const steps = await text(ctx, ctx.str('steps'));
      if (!steps?.trim()) throw new UsageError('--steps is required', ctx.command);
      const tools = ctx.strs('tool');
      const devices = ctx.strs('device');
      const ins = inputs(ctx);
      const pol = policy(ctx);
      const expect = ctx.str('expect');
      const onDevice = ctx.str('on-device');
      const reserve = reservation(ctx);
      const r = await ctx.call('createRunbook', {
        params: { id: ctx.project() },
        body: {
          name: ctx.arg('name') as string,
          prompt: steps,
          ...(ins ? { inputs: ins } : {}),
          ...(tools.length || devices.length || reserve
            ? { requires: { tools, devices, ...(reserve ? { resources: reserve } : {}) } }
            : {}),
          ...(expect !== undefined ? { expected_result: expect } : {}),
          ...(pol ? { policy: pol } : {}),
          ...(onDevice !== undefined ? { trigger: { kind: 'device_online' as const, device: onDevice } } : {}),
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
    options: {
      name: { type: 'string', value: '<name>', description: 'new name' },
      ...FIELD_OPTIONS,
      'no-trigger': { type: 'boolean', description: 'remove the device trigger' },
      'no-reserve': { type: 'boolean', description: 'drop the test-service reservation' },
    },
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
      // Only the list that was given: the master keeps the `requires` keys a patch leaves out (VM-2385).
      if (tools.length || devices.length) {
        body.requires = { ...(tools.length ? { tools } : {}), ...(devices.length ? { devices } : {}) };
      }
      const reserve = reservation(ctx);
      if (reserve && ctx.flag('no-reserve')) {
        throw new UsageError('--reserve-* and --no-reserve exclude each other', ctx.command);
      }
      if (reserve || ctx.flag('no-reserve')) body.requires = { ...body.requires, resources: reserve ?? null };
      const expect = ctx.str('expect');
      if (expect !== undefined) body.expected_result = expect;
      const pol = policy(ctx);
      if (pol) body.policy = pol;
      const onDevice = ctx.str('on-device');
      if (onDevice !== undefined && ctx.flag('no-trigger')) {
        throw new UsageError('--on-device and --no-trigger exclude each other', ctx.command);
      }
      if (onDevice !== undefined) body.trigger = { kind: 'device_online', device: onDevice };
      if (ctx.flag('no-trigger')) body.trigger = null;
      if (Object.keys(body).length === 0) throw new UsageError('nothing to change', ctx.command);
      const r = await ctx.call('patchRunbook', { params: { id: await idOrName(ctx, 'runbook') }, body });
      ctx.print(r, () => [`${r.name}: version ${r.version}`]);
    },
  },
  {
    path: ['runbook', 'rm'],
    summary: 'remove a runbook (its past runs and summaries stay)',
    args: [{ name: 'id', required: true }],
    write: true,
    async run(ctx) {
      const res = await ctx.call('deleteRunbook', { params: { id: await idOrName(ctx, 'runbook') } });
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
        params: { id: await idOrName(ctx, 'runbook') },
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
