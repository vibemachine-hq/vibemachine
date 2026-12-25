// `vibem doctor` (SPEC §17.37, API.md "/doctor"; task VM-122): run the self-test of the master and every node and
// print each check with its fix. When the master itself is down, `vibem-master doctor` runs the local checks.
import type {
  DiagnoseRequest,
  DiagnoseResult,
  DiagnosticsInspectResult,
  DoctorCheck,
  DoctorReport,
  DoctorState,
  FixPlanResult,
  ProbeExecResult,
} from '@vibem/shared';
import { ApiError, doctorCheckLines, doctorSummary } from '@vibem/shared/light';
import { UsageError, type Command } from '../command.js';
import type { Context } from '../context.js';

/** Counts and overall status of a set of checks (`--node`: that node's only; task VM-131). */
export function scopedCounts(checks: DoctorCheck[]): {
  counts: DoctorReport['counts'];
  status: DoctorReport['status'];
} {
  const counts = { ok: 0, warn: 0, fail: 0 };
  for (const c of checks) {
    if (c.status === 'fail') counts.fail++;
    else if (c.status === 'warn') counts.warn++;
    else counts.ok++;
  }
  return { counts, status: counts.fail ? 'fail' : counts.warn ? 'warn' : 'ok' };
}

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
      const node = ctx.str('node');
      // An unknown node is an error, before any self-test runs (task VM-131).
      if (node) {
        try {
          await ctx.call('getNode', { params: { id: node } });
        } catch (err) {
          if (err instanceof ApiError && err.status === 404) throw new UsageError(`unknown node ${node}`);
          throw err;
        }
      }
      const state: DoctorState = ctx.flag('last')
        ? await ctx.call('getDoctor', {})
        : await ctx.call('runDoctor', { body: {} });
      const report = state.report;
      const checks = report ? nodeChecks(report.checks, node) : [];
      // With --node the summary, the status and the exit are that node's, not the whole report's.
      const scoped = report && node ? { ...report, checks, ...scopedCounts(checks) } : report;
      ctx.print(scoped ? { ...state, report: scoped } : state, () =>
        scoped
          ? [
              ...doctorCheckLines(checks, { onlyProblems: ctx.flag('problems') }),
              ...(checks.length === 0 ? [`(no checks${node ? ` for node ${node}` : ''})`] : []),
              `${doctorSummary(scoped)}${node ? ` — node ${node}` : ''}`,
            ]
          : ['no self-test report yet: run `vibem doctor`'],
      );
      return checks.some((c) => c.status === 'fail') ? 1 : 0;
    },
  },
];

/** `title=command` of `--step` (the command runs as a shell script). */
export function parseStep(raw: string): { title: string; command: { script: string } } {
  const eq = raw.indexOf('=');
  const title = eq > 0 ? raw.slice(0, eq).trim() : '';
  const script = eq > 0 ? raw.slice(eq + 1).trim() : '';
  if (!title || !script) throw new UsageError(`--step needs "<title>=<command>", got ${JSON.stringify(raw)}`);
  return { title, command: { script } };
}

/** Words after `--`: one word is a shell script (`"journalctl -u docker | tail"`), several are an argv. */
export function commandOf(words: string[]): { script: string } | { argv: string[] } {
  return words.length === 1 ? { script: words[0]! } : { argv: words };
}

/** `DIAGNOSE_KINDS` of the shared schemas (that module loads zod; the CLI stays light). */
const DIAGNOSE_KINDS: readonly DiagnoseRequest['kind'][] = ['check', 'node', 'run', 'job'];

const target = {
  node: {
    type: 'string',
    value: '<name>',
    description: 'the node whose machine to use (through its probe; inspect without one: read-only through the node)',
  },
  probe: { type: 'string', value: '<id|name>', description: 'a probe directly (a machine without a node)' },
} as const;

/** `--via` of `diag inspect` (`DIAGNOSTICS_VIA`; the CLI bundle keeps zod schemas out). */
const VIA = ['auto', 'probe', 'node'] as const;

function targetOf(ctx: Context): { node?: string; probe?: string } {
  const node = ctx.str('node');
  const probe = ctx.str('probe');
  if (!node && !probe) throw new UsageError('give --node <name> or --probe <id>');
  return { ...(node ? { node } : {}), ...(probe ? { probe } : {}) };
}

export function execLines(r: ProbeExecResult): string[] {
  const out = [r.stdout.trimEnd(), r.stderr.trimEnd() ? `stderr:\n${r.stderr.trimEnd()}` : ''].filter(Boolean);
  const status = r.error ?? (r.timed_out ? 'timed out' : `exit ${r.exit_code ?? r.signal}`);
  return [...out, `(${status}${r.truncated ? ', output truncated' : ''})`];
}

doctorCommands.push(
  {
    path: ['diagnose'],
    summary:
      'Diagnose with controller: send the global controller a brief about a failing check, node, run or job (owner)',
    args: [
      { name: 'kind', required: true },
      { name: 'id', required: true },
    ],
    options: {
      node: { type: 'string', value: '<name|id>', description: 'the node of a node check (e.g. node.runtime)' },
      note: { type: 'string', value: '<text>', description: 'what you noticed' },
    },
    async run(ctx) {
      const kind = ctx.arg('kind') as DiagnoseRequest['kind'];
      if (!DIAGNOSE_KINDS.includes(kind)) {
        throw new UsageError(`kind is one of ${DIAGNOSE_KINDS.join(', ')}`);
      }
      const node = ctx.str('node');
      const note = ctx.str('note');
      const res: DiagnoseResult = await ctx.call('diagnose', {
        body: { kind, id: ctx.arg('id')!, ...(node ? { node_id: node } : {}), ...(note ? { note } : {}) },
      });
      ctx.print(res, () => [`sent to the global controller (session ${res.run_id}): vibem chat / Controller page`]);
    },
  },
  {
    path: ['diag', 'inspect'],
    summary:
      "run a reading command on a node's machine — as root through its probe, else read-only through the node with the host's / at /host: vibem diag inspect --node pi -- journalctl -u docker -n 100",
    args: [{ name: 'command', required: true, rest: true }],
    options: {
      ...target,
      timeout: { type: 'string', value: '<s>', description: 'seconds (default 60, max 300)' },
      via: {
        type: 'string',
        value: '<auto|probe|node>',
        description: 'probe = as root (needs one), node = read-only through the node (default auto: the probe if any)',
      },
    },
    async run(ctx) {
      const timeout = ctx.int('timeout', { min: 1, max: 300 });
      const via = ctx.str('via');
      if (via && !(VIA as readonly string[]).includes(via)) {
        throw new UsageError(`--via must be one of ${VIA.join(', ')}`);
      }
      const res = (await ctx.call('inspectMachine', {
        body: {
          ...targetOf(ctx),
          command: commandOf(ctx.args.command as string[]),
          ...(timeout ? { timeout_s: timeout } : {}),
          ...(via ? { via } : {}),
        },
      })) as DiagnosticsInspectResult;
      ctx.print(res, () => [
        ...(res.via === 'node'
          ? [`(read-only through node ${res.node_name}: not root, the host's / is at /host, no network)`]
          : []),
        ...execLines(res.result),
      ]);
      return res.result.ok ? 0 : 1;
    },
  },
  {
    path: ['diag', 'fix'],
    summary:
      "apply a fix plan as root on a node's machine (controllers: the owner approves it), then re-run the self-test",
    options: {
      ...target,
      reason: { type: 'string', value: '<text>', description: 'the cause and why the steps fix it (required)' },
      step: {
        type: 'string',
        multiple: true,
        value: '<title=command>',
        description: 'a step, in order (repeat); SSH/VPN/network/disk/bootloader steps go in a plan of their own',
      },
      'dry-run': { type: 'boolean', description: 'only check the plan: the probe and the dangers of each step' },
      'no-doctor': { type: 'boolean', description: 'do not re-run the self-test afterwards' },
    },
    async run(ctx) {
      const reason = ctx.str('reason');
      if (!reason) throw new UsageError('--reason is required');
      const steps = ctx.strs('step').map(parseStep);
      if (!steps.length) throw new UsageError('give at least one --step "<title>=<command>"');
      const res = (await ctx.call('applyFix', {
        body: {
          ...targetOf(ctx),
          reason,
          steps,
          ...(ctx.flag('no-doctor') ? { rerun_doctor: false } : {}),
          ...(ctx.flag('dry-run') ? { dry_run: true } : {}),
        },
      })) as FixPlanResult;
      if (ctx.flag('dry-run')) {
        ctx.print(res, () => [
          `nothing ran; the plan would run as root through probe "${res.probe_name}"`,
          ...res.steps.map(
            (s) => `- ${s.title}  ${s.command}${s.dangers.length ? `  (changes ${s.dangers.join(', ')})` : ''}`,
          ),
        ]);
        return 0;
      }
      ctx.print(res, () => [
        ...res.steps.map(
          (s) =>
            `${s.status === 'ok' ? '✓' : s.status === 'failed' ? '✗' : '-'} ${s.title}  ${s.command}${s.result && !s.result.ok ? `\n  ${execLines(s.result).join('\n  ')}` : ''}`,
        ),
        ...(res.doctor
          ? [doctorSummary(res.doctor), ...doctorCheckLines(res.doctor.checks, { onlyProblems: true })]
          : []),
      ]);
      return res.ok && res.doctor?.status !== 'fail' ? 0 : 1;
    },
  },
);
