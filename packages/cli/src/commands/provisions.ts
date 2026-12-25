// Provisioning sessions (SPEC §17.36, task 509; API.md "Nodes"): the owner starts, approves, rejects and cancels; the
// session's agent run inspects, proposes the plan, runs root commands through the probe and reports progress.
import type {
  ProvisionExecResult,
  ProvisionJoinResult,
  ProvisionPlanPropose,
  ProvisionSession,
  ProvisionStep,
} from '@vibem/shared';
import { UsageError, type Command } from '../command.js';
import { detail, line } from '../output.js';
import { shellLine } from './nodes.js';

function sessionLine(s: ProvisionSession): string {
  const steps = s.plan
    ? `${s.plan.steps.filter((x) => x.status === 'done').length}/${s.plan.steps.length} steps`
    : 'no plan';
  return line(s.id, s.status, `"${s.probe_name}"${s.probe_connected ? '' : ' (probe offline)'}`, steps);
}

function stepLine(s: ProvisionStep): string {
  const danger = s.danger.length ? ` [${s.danger.join(', ')}${s.approved_at ? ' approved' : ' needs approval'}]` : '';
  return `  ${s.id} ${s.status.padEnd(8)} ${s.title}${danger}`;
}

function sessionLines(s: ProvisionSession): string[] {
  return [
    ...detail([
      ['id', s.id],
      ['status', s.status],
      ['probe', `${s.probe_name} (${s.probe_id})${s.probe_connected ? '' : ', offline'}`],
      ['run', s.run_id ?? '—'],
      ['node', s.node_id ?? '—'],
      ['rejected', s.rejection ?? undefined],
      ['error', s.error ?? undefined],
    ]),
    ...(s.plan
      ? [
          `plan${s.plan.revision ? ` revision ${s.plan.revision}` : ''}${s.plan.approved_at ? ` (approved by ${s.plan.approved_by})` : ' (waiting for approval)'}: ${s.plan.summary}`,
          ...s.plan.steps.map(stepLine),
        ]
      : []),
    ...(s.report ? ['report:', s.report] : []),
  ];
}

export const provisionCommands: Command[] = [
  {
    path: ['provision', 'ls'],
    summary: 'list provisioning sessions (machines becoming nodes)',
    list: true,
    async run(ctx) {
      await ctx.list((query) => ctx.call('listProvisions', { query: query as never }), sessionLine);
    },
  },
  {
    path: ['provision', 'start'],
    summary: 'start a provisioning session on a probe (it may then run root commands for this session)',
    args: [{ name: 'probe-id', required: true }],
    options: {
      'no-agent': {
        type: 'boolean',
        description: 'do not start the provisioning agent (start it later: provision agent)',
      },
      node: { type: 'string', value: '<node>', description: 'node the agent session runs on' },
    },
    async run(ctx) {
      const s = await ctx.call('createProvision', {
        body: {
          probe_id: ctx.arg('probe-id')!,
          ...(ctx.flag('no-agent') ? { agent: false } : {}),
          ...(ctx.str('node') ? { node: ctx.str('node') } : {}),
        },
      });
      ctx.print(s, () => [
        sessionLine(s),
        ...(s.run_id ? [`agent run ${s.run_id}`] : []),
        ...(s.error ? [s.error] : []),
      ]);
    },
  },
  {
    path: ['provision', 'agent'],
    summary: "(re)start a session's provisioning agent (when none is running)",
    args: [{ name: 'id', required: true }],
    options: {
      node: { type: 'string', value: '<node>', description: 'node the agent session runs on' },
      force: {
        type: 'boolean',
        description: "start it anyway when the node's allocatable resources are taken (overcommit)",
      },
    },
    async run(ctx) {
      const s = await ctx.call('startProvisionAgent', {
        params: { id: ctx.arg('id')! },
        body: { ...(ctx.str('node') ? { node: ctx.str('node') } : {}), ...(ctx.flag('force') ? { force: true } : {}) },
      });
      ctx.print(s, () => [
        sessionLine(s),
        ...(s.run_id ? [`agent run ${s.run_id}`] : []),
        ...(s.error ? [s.error] : []),
      ]);
    },
  },
  {
    path: ['provision', 'join-token'],
    summary:
      'agent: a single-use node join token and the script that starts the node service (run it in the node step)',
    args: [{ name: 'id', required: true }],
    options: {
      name: { type: 'string', value: '<node-name>', description: "node name (default: the probe's name)" },
      out: {
        type: 'string',
        value: '<file>',
        description:
          'write the script (it holds the token) to this file, mode 0600, and print only the path, node and expiry; run it with `provision exec <id> --step <s> --file <file>`',
      },
    },
    async run(ctx) {
      const t = await ctx.call('createProvisionJoinToken', {
        params: { id: ctx.arg('id')! },
        body: ctx.str('name') ? { name: ctx.str('name') } : {},
      });
      const out = ctx.str('out');
      if (out !== undefined) {
        // Task VM-808: the token never reaches stdout (a controller's transcript), only the 0600 file.
        await ctx.io.writeFile(out, t.script.endsWith('\n') ? t.script : `${t.script}\n`, 0o600);
        const { script: _script, ...meta } = t;
        ctx.print({ ...meta, file: out }, () => [
          `wrote ${out} (mode 0600, holds the single-use token)`,
          `node ${t.node_name}, image ${t.image}, token expires ${t.expires_at}`,
          `run it as one \`vibem provision exec ${ctx.arg('id')!} --step <node step> --file ${out}\`, then delete the file`,
        ]);
        return;
      }
      ctx.print(t, () => [
        `node ${t.node_name}, image ${t.image}, token expires ${t.expires_at}`,
        'run the script below as one `vibem provision exec <id> --step <node step>` (it holds the single-use token):',
        t.script,
      ]);
    },
  },
  {
    path: ['provision', 'show'],
    summary: 'show a session: plan, step states, report (the agent: also the inventory with --json)',
    args: [{ name: 'id', required: true }],
    async run(ctx) {
      const s = await ctx.call('getProvision', { params: { id: ctx.arg('id')! } });
      ctx.print(s, () => sessionLines(s));
    },
  },
  {
    path: ['provision', 'plan'],
    summary:
      'agent: propose (or revise) the plan from a JSON file or - for stdin ({summary, steps:[{title, why, changes, danger?, rollback?}]})',
    args: [
      { name: 'id', required: true },
      { name: 'file', required: true },
    ],
    async run(ctx) {
      const file = ctx.arg('file')!;
      const raw = file === '-' ? await ctx.io.readStdin() : await ctx.io.readFile(file);
      let body: ProvisionPlanPropose;
      try {
        body = JSON.parse(raw) as ProvisionPlanPropose;
      } catch {
        throw new UsageError(`${file} is not valid JSON`);
      }
      const s = await ctx.call('proposeProvisionPlan', { params: { id: ctx.arg('id')! }, body });
      ctx.print(s, () => sessionLines(s));
    },
  },
  {
    path: ['provision', 'approve'],
    summary: 'approve the plan and, by id, dangerous steps (network/disk/kernel need --step each)',
    args: [{ name: 'id', required: true }],
    options: {
      step: {
        type: 'string',
        multiple: true,
        value: '<step-id>',
        description: 'a dangerous step to approve (repeatable)',
      },
      revision: {
        type: 'string',
        value: '<n>',
        description:
          'the plan revision you read (`provision show` prints it); required, except for a run’s own test machine',
      },
    },
    async run(ctx) {
      const revision = ctx.int('revision', { min: 1 });
      const s = await ctx.call('approveProvision', {
        params: { id: ctx.arg('id')! },
        body: { steps: ctx.strs('step'), ...(revision !== undefined ? { plan_revision: revision } : {}) },
      });
      ctx.print(s, () => sessionLines(s));
    },
  },
  {
    path: ['provision', 'retry'],
    summary: 'approve running a failed step again, or reopen a done one that does not work (the agent runs it again)',
    args: [
      { name: 'id', required: true },
      { name: 'step', required: true },
    ],
    async run(ctx) {
      const s = await ctx.call('retryProvisionStep', { params: { id: ctx.arg('id')!, step: ctx.arg('step')! } });
      ctx.print(s, () => sessionLines(s));
    },
  },
  {
    path: ['provision', 'reject'],
    summary: 'reject the proposed plan with a note (the agent revises it)',
    args: [
      { name: 'id', required: true },
      { name: 'note', required: true, rest: true },
    ],
    async run(ctx) {
      const note = (ctx.args.note as string[]).join(' ');
      const s = await ctx.call('rejectProvision', { params: { id: ctx.arg('id')! }, body: { note } });
      ctx.print(s, () => [sessionLine(s)]);
    },
  },
  {
    path: ['provision', 'exec'],
    summary:
      'agent: run a root command on the machine (`sh -c`); inspection needs no --step, changes run inside an approved step',
    args: [
      { name: 'id', required: true },
      { name: 'script', rest: true },
    ],
    options: {
      step: { type: 'string', value: '<step-id>', description: 'the approved plan step this command belongs to' },
      timeout: { type: 'string', value: '<seconds>', description: 'kill it after this long (default 300, max 3600)' },
      file: {
        type: 'string',
        value: '<file>',
        description:
          'read the script from a file instead (e.g. `provision join-token --out`: keeps the token off the command line)',
      },
      report: {
        type: 'boolean',
        description:
          'with --step: also mark the step done (exit 0) or failed after the command, the output tail as its note (VM-867: one call per step)',
      },
      note: {
        type: 'string',
        value: '<text>',
        description: "with --report: the step's note instead of the output tail",
      },
    },
    async run(ctx) {
      const words = (ctx.args.script as string[] | undefined) ?? [];
      const file = ctx.str('file');
      if (file !== undefined && words.length > 0)
        throw new UsageError('give the script or --file, not both', ctx.command);
      if (file === undefined && words.length === 0)
        throw new UsageError('missing <script> (or --file <file>)', ctx.command);
      const script = file !== undefined ? await ctx.io.readFile(file) : shellLine(words);
      const report = ctx.flag('report');
      const note = ctx.str('note');
      if (report && !ctx.str('step')) throw new UsageError('--report needs --step', ctx.command);
      if (note !== undefined && !report) throw new UsageError('--note needs --report', ctx.command);
      const timeout = ctx.int('timeout', { min: 1, max: 3600 });
      const r: ProvisionExecResult = await ctx.call('execProvision', {
        params: { id: ctx.arg('id')! },
        body: {
          command: { script },
          ...(ctx.str('step') ? { step: ctx.str('step') } : {}),
          ...(timeout !== undefined ? { timeout_s: timeout } : {}),
          ...(report ? { report: true } : {}),
          ...(note !== undefined ? { note } : {}),
        },
      });
      if (ctx.flag('json')) {
        ctx.print(r, () => []);
      } else {
        if (r.stdout) ctx.io.out(r.stdout.replace(/\n$/, ''));
        if (r.stderr) ctx.io.err(r.stderr.replace(/\n$/, ''));
        if (r.error) ctx.err(`error: ${r.error}`);
        if (r.timed_out) ctx.err('timed out');
        if (r.truncated) ctx.err('(output truncated)');
        if (r.step_status)
          ctx.err(`step ${ctx.str('step')!}: ${r.step_status}${r.step_note ? ` — ${r.step_note}` : ''}`);
      }
      return r.ok ? 0 : (r.exit_code ?? 1) || 1;
    },
  },
  {
    path: ['provision', 'join'],
    summary:
      'agent: start the node service in an approved step — the master mints the join token and runs the script itself (it never reaches you); the step is done once the node connected',
    args: [{ name: 'id', required: true }],
    options: {
      step: { type: 'string', value: '<step-id>', description: 'the approved node-service step' },
      name: { type: 'string', value: '<node-name>', description: "node name (default: the probe's name)" },
      timeout: {
        type: 'string',
        value: '<seconds>',
        description: 'time limit of the script (default 3600: it may pull the node image)',
      },
      wait: {
        type: 'string',
        value: '<seconds>',
        description: 'how long to wait for the node to connect afterwards (default 180, 0 = do not wait)',
      },
    },
    async run(ctx) {
      const step = ctx.str('step');
      if (!step) throw new UsageError('missing --step <step-id>', ctx.command);
      const timeout = ctx.int('timeout', { min: 1, max: 3600 });
      const wait = ctx.int('wait', { min: 0, max: 900 });
      const r: ProvisionJoinResult = await ctx.call('joinProvision', {
        params: { id: ctx.arg('id')! },
        body: {
          step,
          ...(ctx.str('name') ? { name: ctx.str('name') } : {}),
          ...(timeout !== undefined ? { timeout_s: timeout } : {}),
          ...(wait !== undefined ? { wait_s: wait } : {}),
        },
      });
      if (ctx.flag('json')) {
        ctx.print(r, () => []);
      } else {
        if (r.result.stdout) ctx.io.out(r.result.stdout.replace(/\n$/, ''));
        if (r.result.stderr) ctx.io.err(r.result.stderr.replace(/\n$/, ''));
        if (r.result.error) ctx.err(`error: ${r.result.error}`);
        if (r.result.timed_out) ctx.err('timed out');
        ctx.out(
          `node ${r.node_name}: ${r.connected ? 'connected' : r.node_id ? 'joined, not connected' : 'not joined'}; ` +
            `step ${step}: ${r.step_status}${r.step_note ? ` — ${r.step_note}` : ''}`,
        );
      }
      return r.step_status === 'done' ? 0 : 1;
    },
  },
  {
    path: ['provision', 'step'],
    summary: "agent: report a step's progress (running, done, failed, skipped)",
    args: [
      { name: 'id', required: true },
      { name: 'step', required: true },
      { name: 'status', required: true },
    ],
    options: { note: { type: 'string', value: '<text>', description: 'what happened' } },
    async run(ctx) {
      const status = ctx.arg('status')!;
      if (!['running', 'done', 'failed', 'skipped'].includes(status)) {
        throw new UsageError('status is one of running, done, failed, skipped');
      }
      const s = await ctx.call('updateProvisionStep', {
        params: { id: ctx.arg('id')!, step: ctx.arg('step')! },
        body: { status: status as 'running', ...(ctx.str('note') ? { note: ctx.str('note') } : {}) },
      });
      ctx.print(s, () => [sessionLine(s)]);
    },
  },
  {
    path: ['provision', 'finish'],
    summary: 'agent: the machine is joining, or the session ends done/failed with a report',
    args: [
      { name: 'id', required: true },
      { name: 'status', required: true },
    ],
    options: {
      report: { type: 'string', value: '<text|->', description: 'the report (- reads stdin)' },
      node: { type: 'string', value: '<node-id>', description: 'the node it became' },
    },
    async run(ctx) {
      const status = ctx.arg('status')!;
      if (!['joining', 'done', 'failed'].includes(status))
        throw new UsageError('status is one of joining, done, failed');
      const rep = ctx.str('report');
      const report = rep === '-' ? (await ctx.io.readStdin()).replace(/\r?\n$/, '') : rep;
      const s = await ctx.call('finishProvision', {
        params: { id: ctx.arg('id')! },
        body: {
          status: status as 'done',
          ...(report !== undefined ? { report } : {}),
          ...(ctx.str('node') ? { node_id: ctx.str('node') } : {}),
        },
      });
      ctx.print(s, () => [sessionLine(s)]);
    },
  },
  {
    path: ['provision', 'cancel'],
    summary: 'cancel a provisioning session (the probe stops accepting its commands)',
    args: [{ name: 'id', required: true }],
    async run(ctx) {
      const s = await ctx.call('cancelProvision', { params: { id: ctx.arg('id')! } });
      ctx.print(s, () => [sessionLine(s)]);
    },
  },
  {
    path: ['provision', 'rm'],
    summary: 'delete an ended provisioning session (done, failed or cancelled; task VM-182)',
    args: [{ name: 'id', required: true }],
    async run(ctx) {
      const res = await ctx.call('deleteProvision', { params: { id: ctx.arg('id')! } });
      ctx.print(res, () => [`provisioning session ${ctx.arg('id')!} deleted`]);
    },
  },
  {
    path: ['provision', 'clear'],
    summary: 'delete every cancelled and failed provisioning session (done ones stay)',
    async run(ctx) {
      const res = await ctx.call('clearProvisions', { body: {} });
      ctx.print(res, () => [`${res.deleted} ended provisioning session${res.deleted === 1 ? '' : 's'} deleted`]);
    },
  },
  {
    path: ['probe', 'rm'],
    summary:
      'remove a machine being added: cancel and delete its provisioning sessions and revoke its probe (task VM-182); ' +
      '--undo first runs the rollback of every executed step on the machine and uninstalls the probe (needs it online)',
    args: [{ name: 'probe', required: true }],
    options: {
      undo: {
        type: 'boolean',
        description: "undo on the machine: the executed steps' rollbacks, then the probe itself",
      },
    },
    async run(ctx) {
      // A probe id or its name.
      const ref = ctx.arg('probe')!;
      const probes = (await ctx.call('listProbes', { query: { limit: 500 } as never })).items;
      const hit = probes.find((p) => p.id === ref) ?? probes.filter((p) => p.name === ref);
      const probe = Array.isArray(hit) ? (hit.length === 1 ? hit[0] : undefined) : hit;
      if (!probe) {
        throw new UsageError(
          Array.isArray(hit) && hit.length > 1 ? `several probes are named "${ref}": use the id` : `no probe ${ref}`,
          ctx.command,
        );
      }
      const res = await ctx.call('deleteProbe', {
        params: { id: probe.id },
        query: (ctx.flag('undo') ? { undo: '1' } : {}) as never,
      });
      const failed = ctx.flag('undo') && (!res.uninstalled || res.rollback.some((r) => !r.ok));
      return ctx.printOutcome(res, failed, () => [
        `machine "${probe.name}" removed: ${res.sessions_deleted} provisioning session${res.sessions_deleted === 1 ? '' : 's'} deleted`,
        ...res.rollback.map((r) => `  rollback ${r.step_id} ${r.title}: ${r.ok ? 'ok' : `failed — ${r.error ?? ''}`}`),
        ...(ctx.flag('undo')
          ? [
              res.uninstalled
                ? 'probe uninstalled from the machine'
                : 'the probe could NOT be uninstalled: remove it by hand',
            ]
          : []),
      ]);
    },
  },
];
